"""
Release notes: the GitHub releases of duell-admin and duell-pos, the tickets each note lists, and where the
tickets you are subscribed to stand by those notes, compared with their Timeline stage (the Releases page).

The team publishes a release for every deploy. A QA release (a pre-release, tag `…-qa`) each time the QA
server is updated, listing every ticket on it: a ticket that has not gone to production yet is listed
again in the next QA release. A production release lists what went to production. Each ticket is a
top-level `- #id - title` bullet with its changes as sub-bullets. So, per repository, a ticket is:

- on QA: listed in the newest QA release (its QA round started after its last production release);
- released: listed in a production release, and in no QA release after it;
- dropped: listed in a QA release, missing from a newer QA release, and in no production release since.
  It left QA without reaching production, the undefined state this page exists to catch.

Read-only: `gh api repos/<slug>/releases` with fixed arguments through the injectable runner (no shell, no
checkout, no git fetch), and nothing is written to GitHub or Timeline. Timeline is read through the injected
`subscribed()` and `status_lookup(ids)`, as in release_coverage. The one local write is the ignore list
(`release_ignored` in the planner SQLite file): tickets you took off the page by hand, applied to the report on
every read (`apply_ignored`), so ignoring needs no rebuild.
"""
import datetime as dt
import json
import re
import tempfile
from typing import Any, Callable, Dict, List, Optional

import panteon_client as pc
from release_check import GH_TIMEOUT, REPO_SPECS, ReleaseCheckError, Runner, _subprocess_runner

RELEASE_DAYS = 365  # how far back releases are read
MAX_PAGES = 10  # of 100 releases each; duell-pos has releases back to 2017, the window stops long before that
# On QA this long (days) or through this many QA releases without a production release is pointed out (info, not a
# mismatch): QA that drags on is often QA waiting for work that is not on QA yet (#6193).
LONG_ON_QA_DAYS = 14
LONG_ON_QA_ROUNDS = 3
STATE_ORDER = ["dropped", "on_qa", "released", "none"]
LEVEL_ORDER = ["missing", "warn", "info"]
STAGE_LABEL = {"before qa": "Before QA", "in qa": "In QA", "qa blocked": "QA blocked", "qa approved": "QA approved",
               "live": "Live"}

_QA_TAG = re.compile(r"-qa\b", re.IGNORECASE)
# A ticket entry: a top-level bullet starting with the ticket number, also as `TL #id` or in bold (`**#id - …**`).
_ENTRY = re.compile(r"^ ?[-*]\s+(?:\*\*)?\s*(?:TL\s*)?#\s*(\d{3,6})\b[\s:\u2013\u2014-]*(.*?)\s*(?:\*\*)?\s*$")


# ---- parsing ---------------------------------------------------------------
def _dedent(lines: List[str]) -> str:
    while lines and not lines[0].strip():
        lines = lines[1:]
    while lines and not lines[-1].strip():
        lines = lines[:-1]
    cut = min((len(line) - len(line.lstrip(" ")) for line in lines if line.strip()), default=0)
    return "\n".join(line[cut:].rstrip() for line in lines)


def parse_note(body: str) -> List[Dict[str, Any]]:
    """
    A release note as blocks, in order: a ticket entry ({issue, title, text}, `text` its sub-bullets, dedented) or
    the other top-level lines with what is under them ({issue: None, title: "", text}). Only top-level bullets
    (indent 0, or a stray single space) are entries, so a ticket named inside another entry's text is not listed.
    """
    blocks: List[Dict[str, Any]] = []
    for line in (body or "").replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        line = line.expandtabs(2)
        indent = len(line) - len(line.lstrip(" "))
        entry = _ENTRY.match(line) if indent <= 1 else None
        if entry:
            blocks.append({"issue": entry.group(1), "title": entry.group(2), "lines": []})
        elif blocks and (indent >= 2 or not line.strip() or blocks[-1]["issue"] is None):
            blocks[-1]["lines"].append(line)
        elif line.strip():
            blocks.append({"issue": None, "title": "", "lines": [line]})
    for block in blocks:
        block["text"] = _dedent(block.pop("lines"))
    return [b for b in blocks if b["issue"] or b["text"]]


def release_kind(raw: Dict[str, Any]) -> str:
    """`qa` for a QA release (a pre-release, or a `-qa` tag), else `prod`."""
    return "qa" if raw.get("prerelease") or _QA_TAG.search(raw.get("tag_name") or "") else "prod"


def shape_release(raw: Dict[str, Any], repo_name: str) -> Optional[Dict[str, Any]]:
    """One GitHub release as the page shows it; None for a draft (not published) or one without a date."""
    published = raw.get("published_at") or raw.get("created_at")
    if raw.get("draft") or not published:
        return None
    tag = raw.get("tag_name") or ""
    url = raw.get("html_url") or ""
    blocks = parse_note(raw.get("body") or "")
    return {
        "repo": repo_name,
        "tag": tag,
        "name": raw.get("name") or tag,
        "kind": release_kind(raw),
        "published_at": published,
        "url": url if url.startswith("https://github.com/") else "",
        "target": raw.get("target_commitish") or "",
        "blocks": blocks,
        "tickets": list(dict.fromkeys(b["issue"] for b in blocks if b["issue"])),
    }


# ---- GitHub ----------------------------------------------------------------
def _parse_time(text: Optional[str]) -> Optional[dt.datetime]:
    try:
        stamp = dt.datetime.fromisoformat(str(text).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    return stamp if stamp.tzinfo else stamp.replace(tzinfo=dt.timezone.utc)


def _gh_api(runner: Runner, path: str) -> Any:
    """`gh api <path>` as JSON, from the temp dir (no checkout needed). A timeout gets one retry, as in gh_json."""
    for attempt in (1, 2):
        code, out, err = runner(["gh", "api", path], tempfile.gettempdir(), GH_TIMEOUT)
        if code == 0:
            try:
                return json.loads(out or "null")
            except ValueError:
                raise ReleaseCheckError(f"`gh api {path}` did not answer with JSON.")
        detail = (err or out).strip().splitlines()
        message = detail[-1] if detail else f"exit {code}"
        if attempt == 2 or "timed out" not in message:
            raise ReleaseCheckError(f"`gh api {path.split('?')[0]}` failed: {message}")


def fetch_releases(slug: str, runner: Runner = _subprocess_runner, since: Optional[dt.datetime] = None,
                   max_pages: int = MAX_PAGES) -> List[Dict[str, Any]]:
    """The raw releases of `slug` published since `since`, 100 per page, newest first as GitHub lists them."""
    found: List[Dict[str, Any]] = []
    for page in range(1, max_pages + 1):
        rows = _gh_api(runner, f"repos/{slug}/releases?per_page=100&page={page}")
        if not isinstance(rows, list):
            raise ReleaseCheckError(f"GitHub answered the release list of {slug} with something else than a list.")
        found.extend(rows)
        stamps = [s for s in (_parse_time(r.get("published_at") or r.get("created_at")) for r in rows) if s]
        if len(rows) < 100 or (since and stamps and min(stamps) < since):
            break
    if since is None:
        return found
    return [r for r in found if (_parse_time(r.get("published_at") or r.get("created_at")) or since) >= since]


# ---- a ticket in the notes -------------------------------------------------
def _ref(release: Dict[str, Any]) -> Dict[str, Any]:
    return {k: release[k] for k in ("repo", "tag", "kind", "published_at", "url")}


def ticket_trail(issue: str, releases: List[Dict[str, Any]], now: Optional[dt.datetime] = None) -> Optional[Dict[str, Any]]:
    """
    Where one repository's release notes put the ticket; `releases` are that repository's, oldest first. None when no
    note lists it. {state, last_qa, last_prod, since (on QA: first QA release of its unbroken run up to the newest),
    qa_rounds, days_on_qa, gone_in (dropped: the first QA release without it), title, text (its entry in the newest
    note that lists it), trail: every release that lists it plus the QA releases in between that skipped it}.
    """
    hits = [r for r in releases if issue in r["tickets"]]
    if not hits:
        return None
    qa = [r for r in releases if r["kind"] == "qa"]
    prods = [r for r in hits if r["kind"] == "prod"]
    last_prod = prods[-1] if prods else None
    after = [r for r in qa if not last_prod or r["published_at"] > last_prod["published_at"]]  # QA since it shipped
    listed = [r for r in after if issue in r["tickets"]]
    row: Dict[str, Any] = {"state": "released", "since": None, "qa_rounds": 0, "days_on_qa": None, "gone_in": None}
    end = last_prod
    if listed and after[-1] is listed[-1]:
        run = []
        for release in reversed(after):
            if issue not in release["tickets"]:
                break
            run.append(release)
        started = _parse_time(run[-1]["published_at"])
        now = now or dt.datetime.now(dt.timezone.utc)
        row.update(state="on_qa", since=_ref(run[-1]), qa_rounds=len(run),
                   days_on_qa=(now - started).days if started else None)
        end = after[-1]
    elif listed:
        gone = next(r for r in after if r["published_at"] > listed[-1]["published_at"])
        row.update(state="dropped", gone_in=_ref(gone))
        end = gone
    qa_hits = [r for r in hits if r["kind"] == "qa"]
    row["last_qa"] = _ref(qa_hits[-1]) if qa_hits else None
    row["last_prod"] = _ref(last_prod) if last_prod else None
    # A QA release that skipped it only counts while a QA round is open (listed on QA, not shipped since).
    row["trail"], open_round = [], False
    for release in releases:
        if release["published_at"] > end["published_at"]:
            break
        if issue in release["tickets"]:
            row["trail"].append(dict(_ref(release), listed=True))
            open_round = release["kind"] == "qa"
        elif open_round and release["kind"] == "qa":
            row["trail"].append(dict(_ref(release), listed=False))
    entry = next(b for b in hits[-1]["blocks"] if b["issue"] == issue)
    row["title"], row["text"] = entry["title"], entry["text"]
    return row


def ticket_row(issue: str, per_repo: Dict[str, List[Dict[str, Any]]], now: Optional[dt.datetime] = None) -> Dict[str, Any]:
    """The ticket over both repositories; its `state` is the most pressing one of the repositories that list it."""
    repos = {}
    for name, releases in per_repo.items():
        trail = ticket_trail(issue, releases, now)
        if trail:
            repos[name] = trail
    state = min((r["state"] for r in repos.values()), key=STATE_ORDER.index, default="none")
    note_title = next((r["title"] for r in repos.values() if r["title"]), "")
    return {"issue": issue, "title": note_title, "state": state, "repos": repos, "timeline": None, "flags": []}


# ---- compared with Timeline ------------------------------------------------
def _day(iso: Optional[str]) -> str:
    stamp = _parse_time(iso)
    return stamp.strftime("%d.%m.%Y") if stamp else "?"


def _cite(ref: Dict[str, Any]) -> str:
    return f"{ref['tag']} of {_day(ref['published_at'])}"


def _flag(key: str, level: str, text: str) -> Dict[str, str]:
    return {"key": key, "level": level, "text": text}


def note_flags(ticket: Dict[str, Any], stage: Optional[str], newest_qa: Dict[str, Dict[str, Any]],
               complete: bool = True) -> List[Dict[str, str]]:
    """
    Where the release notes and Timeline disagree, as [{key, level, text}]: `missing` = red, `warn` = amber, `info` =
    worth knowing. `stage` is Timeline's release state (None when it was not read). `newest_qa` is each repository's
    newest QA release. Without `complete` (a repository could not be read) nothing is concluded from a ticket being
    absent from the notes. Only reports; nothing is changed.
    """
    label = STAGE_LABEL.get(stage or "", stage or "")
    repos = ticket["repos"]
    dropped = {n: r for n, r in repos.items() if r["state"] == "dropped"}
    on_qa = {n: r for n, r in repos.items() if r["state"] == "on_qa"}
    flags = []
    for name, row in dropped.items():
        lead = (f"{name}: listed in QA release {_cite(row['last_qa'])}, missing from {_cite(row['gone_in'])} "
                "and in no production release since")
        if stage == "before qa":
            flags.append(_flag("dropped", "warn", f"{lead}. Timeline is back before QA: make sure it is meant to come back."))
        elif stage == "live":
            flags.append(_flag("dropped", "missing", f"{lead}, but Timeline says Live."))
        else:
            says = f" Timeline says {label}." if stage else ""
            flags.append(_flag("dropped", "missing", f"{lead}: it is neither on QA nor on production.{says}"))
    if complete and stage in ("in qa", "qa blocked") and not on_qa and not dropped:
        newest = ", ".join(f"{n} {_cite(r)}" for n, r in newest_qa.items())
        text = f"Timeline says {label}, but the newest QA release{'s' if len(newest_qa) > 1 else ''} ({newest}) do{'' if len(newest_qa) > 1 else 'es'} not list it."
        if ticket["state"] == "released":
            last = max((r["last_prod"] for r in repos.values() if r["last_prod"]), key=lambda r: r["published_at"])
            text += f" It went to production in {last['repo']} {_cite(last)}."
        flags.append(_flag("qa_not_in_release", "missing" if stage == "in qa" else "warn", text))
    if complete and stage == "qa approved" and ticket["state"] == "none":
        flags.append(_flag("approved_not_in_release", "missing",
                           "Timeline says QA approved, but no release note lists it: not in the newest QA release and "
                           "never in a production release."))
    if stage == "live" and on_qa:
        for name, row in on_qa.items():
            flags.append(_flag("live_only_on_qa", "warn", f"Timeline says Live, but {name} lists it in the current QA "
                                                          f"release {_cite(row['last_qa'])} and in no production release since."))
    said = {f["key"] for f in flags}
    if ticket["state"] == "released" and stage and stage != "live" and "qa_not_in_release" not in said:
        last = max((r["last_prod"] for r in repos.values()), key=lambda r: r["published_at"])
        flags.append(_flag("released_not_live", "warn",
                           f"Released to production in {last['repo']} {_cite(last)}, but Timeline says {label}."))
    if stage == "before qa" and on_qa:
        for name, row in on_qa.items():
            flags.append(_flag("on_qa_before_qa", "warn", f"{name} lists it in the current QA release "
                                                          f"{_cite(row['last_qa'])}, but Timeline is still before QA."))
    if stage != "live":
        for name, row in on_qa.items():
            if (row["days_on_qa"] or 0) >= LONG_ON_QA_DAYS or row["qa_rounds"] >= LONG_ON_QA_ROUNDS:
                flags.append(_flag("long_on_qa", "info",
                                   f"On QA in {name} since {_cite(row['since'])}: {row['qa_rounds']} QA releases and "
                                   f"{row['days_on_qa']} days, not on production yet."))
    return flags


def _rank(ticket: Dict[str, Any]) -> tuple:
    levels = [LEVEL_ORDER.index(f["level"]) for f in ticket["flags"]]
    return (min(levels, default=len(LEVEL_ORDER)), STATE_ORDER.index(ticket["state"]), -int(ticket["issue"]))


# ---- the report --------------------------------------------------------------
def build_release_notes(
    runner: Runner = _subprocess_runner,
    now: Optional[dt.datetime] = None,
    days: int = RELEASE_DAYS,
    status_lookup: Optional[Callable[[List[str]], List[Dict[str, Any]]]] = None,
    subscribed: Optional[Callable[[], Any]] = None,
    progress: Optional[Callable[[str], None]] = None,
) -> Dict[str, Any]:
    """
    Every release of both repositories published in the last `days`, newest first, and the tickets you are subscribed
    to (`subscribed()`, issue numbers) with where the notes put them and where they disagree with Timeline
    (`status_lookup(ids)`, get_task_statuses rows). If `subscribed` raises so does the build (an unknown list must not
    become "every ticket"); without it every ticket the notes list is included. A repository GitHub cannot be read for
    is listed in `errors`; a Timeline failure sets `timeline_error` and keeps the notes side. Tickets Timeline reports
    closed are left out.
    """
    step = progress or (lambda _text: None)
    now = now or dt.datetime.now(dt.timezone.utc)
    now = now if now.tzinfo else now.replace(tzinfo=dt.timezone.utc)
    since = now - dt.timedelta(days=days)
    mine: Optional[List[str]] = None
    if subscribed:
        step("Reading the tickets you are subscribed to in Timeline")
        mine = sorted({str(i) for i in subscribed()}, key=int)
    per_repo: Dict[str, List[Dict[str, Any]]] = {}
    errors: Dict[str, str] = {}
    for name, spec in REPO_SPECS.items():
        step(f"Reading the releases of {name} from GitHub")
        try:
            shaped = (shape_release(r, name) for r in fetch_releases(spec["slug"], runner, since))
            per_repo[name] = sorted((r for r in shaped if r), key=lambda r: r["published_at"])
        except ReleaseCheckError as exc:
            errors[name] = str(exc)
    issues = mine if mine is not None else sorted({i for rs in per_repo.values() for r in rs for i in r["tickets"]}, key=int)
    tickets = [ticket_row(issue, per_repo, now) for issue in issues]
    timeline_error = None
    rows: Dict[str, Dict[str, Any]] = {}
    if status_lookup and tickets:
        step(f"Checking the Timeline status of {len(tickets)} tickets")
        try:
            rows = {str(r["issue_id"]): r for r in status_lookup([t["issue"] for t in tickets])}
        except Exception as exc:  # auth or network: the notes are still worth showing
            timeline_error = str(exc) or exc.__class__.__name__
    closed = {i for i, r in rows.items() if not r.get("error") and r.get("task_status") == "closed"}
    tickets = [t for t in tickets if t["issue"] not in closed]
    newest_qa = {name: [r for r in rs if r["kind"] == "qa"][-1] for name, rs in per_repo.items() if any(r["kind"] == "qa" for r in rs)}
    for t in tickets:
        row = rows.get(t["issue"])
        stage = None
        if row and not row.get("error"):
            t["title"] = row.get("title") or t["title"]
            t["timeline"] = {k: row.get(k) for k in ("release_state", "task_status", "stage_status", "project_id", "stages")}
            stage = row.get("release_state")
        t["unread"] = sorted(errors)
        t["flags"] = note_flags(t, stage, newest_qa, complete=not errors)
    tickets.sort(key=_rank)
    wanted = {t["issue"] for t in tickets}
    releases = []
    for name, rs in per_repo.items():
        newest = {kind: next((r for r in reversed(rs) if r["kind"] == kind), None) for kind in ("qa", "prod")}
        for r in rs:
            r["current"] = r is newest[r["kind"]]
            r["mine"] = [i for i in r["tickets"] if i in wanted]
            releases.append(r)
    releases.sort(key=lambda r: r["published_at"], reverse=True)
    return {
        "generated_at": now.replace(microsecond=0, tzinfo=None).isoformat(),
        "since": since.date().isoformat(),
        "days": days,
        "releases": releases,
        "tickets": tickets,
        "newest_qa": {name: _ref(r) for name, r in newest_qa.items()},
        "errors": errors,
        "timeline_error": timeline_error,
        "closed": sorted(closed, key=int),
        "subscribed_only": mine is not None,
    }


# ---- the ignore list -----------------------------------------------------------
IGNORE_NOTE_MAX = 500


def ignored_tickets(base_dir: Optional[str] = None) -> Dict[str, Dict[str, Any]]:
    """{ticket: {title, note, ignored_at}} of the tickets taken off the Releases page (no file is created)."""
    conn = pc._open_planner_db(base_dir, create=False)
    if conn is None:
        return {}
    try:
        return {r[0]: {"title": r[1] or "", "note": r[2] or "", "ignored_at": r[3]}
                for r in conn.execute("SELECT issue_number, title, note, ignored_at FROM release_ignored")}
    finally:
        conn.close()


def ignore_ticket(base_dir: Optional[str], issue: Any, note: Any = "", title: Any = "",
                  now: Optional[dt.datetime] = None) -> None:
    """Takes a ticket off the Releases page (again: replaces its note). `note` says why, for later."""
    issue = str(issue or "").strip().lstrip("#")
    if not re.fullmatch(r"\d{1,7}", issue):
        raise ValueError("Issue ID must be a number.")
    stamp = (now or dt.datetime.now(dt.timezone.utc)).replace(microsecond=0, tzinfo=None).isoformat()
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            conn.execute("INSERT OR REPLACE INTO release_ignored (issue_number, title, note, ignored_at) VALUES (?, ?, ?, ?)",
                         (issue, str(title or "").strip()[:300], str(note or "").strip()[:IGNORE_NOTE_MAX], stamp))
    finally:
        conn.close()


def unignore_ticket(base_dir: Optional[str], issue: Any) -> None:
    """Brings a ticket back to the Releases page; one that is not ignored is a LookupError."""
    issue = str(issue or "").strip()
    conn = pc._open_planner_db(base_dir, create=False)
    if conn is None:
        raise LookupError(f"#{issue} is not on the ignore list.")
    try:
        with conn:
            if not conn.execute("DELETE FROM release_ignored WHERE issue_number = ?", (issue,)).rowcount:
                raise LookupError(f"#{issue} is not on the ignore list.")
    finally:
        conn.close()


def apply_ignored(report: Optional[Dict[str, Any]], ignored: Dict[str, Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """
    The report as the page shows it: ignored tickets leave `tickets` (so Mismatches and My tickets) and every
    release's `mine`, and are listed in `ignored`, newest first, each with its row and `ignored` (title, note,
    ignored_at). An ignored ticket the report has no row for (no longer subscribed, or closed) gets a bare row with
    `absent`, so it can still be brought back. The cached report itself is not changed.
    """
    if report is None:
        return None
    rows = {t["issue"]: t for t in report.get("tickets", [])}
    out = dict(report)
    out["tickets"] = [t for t in report.get("tickets", []) if t["issue"] not in ignored]
    out["releases"] = [{**r, "mine": [i for i in r["mine"] if i not in ignored]} if set(r.get("mine", [])) & set(ignored) else r
                       for r in report.get("releases", [])]
    out["ignored"] = [
        {**(rows.get(issue) or {"issue": issue, "title": entry["title"], "state": "none", "repos": {}, "flags": [], "absent": True}),
         "ignored": entry}
        for issue, entry in sorted(ignored.items(), key=lambda kv: (kv[1]["ignored_at"], int(kv[0])), reverse=True)
    ]
    return out
