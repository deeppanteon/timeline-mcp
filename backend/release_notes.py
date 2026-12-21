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

A draft release (not published yet, the release being prepared) is listed too, but it is on no server, so it never
counts in where a ticket stands: a ticket only shows which drafts name it.

Read-only: `gh api repos/<slug>/releases` with fixed arguments through the injectable runner (no shell, no
checkout, no git fetch), and nothing is written to GitHub or Timeline. Timeline is read through the injected
`subscribed()` and `status_lookup(ids)`, as in release_coverage. The one local write is the ignore list
(`release_ignored` in the planner SQLite file): tickets you took off the page by hand, applied to the report on
every read (`apply_ignored`), so ignoring needs no rebuild. The Coverage page keeps its own list (`coverage_ignored`)
through the same functions (`page="coverage"`).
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
LEVEL_ORDER = ["missing", "warn", "wait", "info"]
STAGE_LABEL = {"before qa": "Before QA", "in qa": "In QA", "qa blocked": "QA blocked", "qa approved": "QA approved",
               "live": "Live"}

_QA_TAG = re.compile(r"-qa\b", re.IGNORECASE)
# A ticket entry: a top-level bullet starting with the ticket number, also as `TL #id` or in bold (`**#id - …**`).
_NAME_DAY = re.compile(r"\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b")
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


def planned_day(name: str) -> Optional[str]:
    """The day in a release's name (the team writes `Release note dd.mm.yyyy vX`), as an ISO date; None without one."""
    for day, month, year in _NAME_DAY.findall(name or ""):
        try:
            return dt.date(int(year), int(month), int(day)).isoformat()
        except ValueError:
            continue
    return None


def shape_release(raw: Dict[str, Any], repo_name: str) -> Optional[Dict[str, Any]]:
    """
    One GitHub release as the page shows it; None for one without a date. A draft is not published, so it is on no
    server yet: it has `draft`, no `published_at`, and `planned_for`, the day in its name (the release it is being
    prepared for). Drafts are shown, never counted in where a ticket stands.
    """
    draft = bool(raw.get("draft"))
    created = raw.get("created_at")
    published = None if draft else raw.get("published_at") or created
    if not (published or (draft and created)):
        return None
    tag = raw.get("tag_name") or ""
    url = raw.get("html_url") or ""
    blocks = parse_note(raw.get("body") or "")
    return {
        "repo": repo_name,
        "id": raw.get("id"),
        "tag": tag,
        "name": raw.get("name") or tag,
        "kind": release_kind(raw),
        "draft": draft,
        "published_at": published,
        "created_at": created,
        "planned_for": planned_day(raw.get("name") or "") if draft else None,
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


def _draft_ref(release: Dict[str, Any]) -> Dict[str, Any]:
    return {k: release[k] for k in ("repo", "id", "tag", "kind", "draft", "upcoming", "created_at", "planned_for", "url")}


def mark_upcoming(drafts: List[Dict[str, Any]], per_repo: Dict[str, List[Dict[str, Any]]]) -> None:
    """
    Sets `upcoming` on each draft: the newest draft of its repository and kind whose tag no published release has. That
    is the release being prepared; the team deploys first and publishes the note after, so a ticket it lists may already
    be live. Older drafts are leftovers: listed, never used to explain a flag.
    """
    published = {(r["repo"], r["tag"]) for rs in per_repo.values() for r in rs}
    newest: Dict[tuple, Dict[str, Any]] = {}
    for d in sorted(drafts, key=lambda r: r["created_at"], reverse=True):
        if (d["repo"], d["kind"]) not in newest and (d["repo"], d["tag"]) not in published:
            newest[(d["repo"], d["kind"])] = d
    for d in drafts:
        d["upcoming"] = newest.get((d["repo"], d["kind"])) is d


def _upcoming(ticket: Dict[str, Any], kind: str) -> Dict[str, Dict[str, Any]]:
    """{repository: draft} of the ticket's upcoming drafts of `kind` (see mark_upcoming)."""
    return {d["repo"]: d for d in ticket.get("drafts") or [] if d.get("upcoming") and d["kind"] == kind}


def _draft_cite(draft: Dict[str, Any]) -> str:
    day = f" for {dt.date.fromisoformat(draft['planned_for']).strftime('%d.%m.%Y')}" if draft.get("planned_for") else ""
    return f"{draft['tag']}{day}"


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
    return {"issue": issue, "title": note_title, "state": state, "repos": repos, "timeline": None, "plan": None, "flags": []}


# ---- compared with Timeline ------------------------------------------------
def _day(iso: Optional[str]) -> str:
    stamp = _parse_time(iso)
    return stamp.strftime("%d.%m.%Y") if stamp else "?"


def _cite(ref: Dict[str, Any]) -> str:
    return f"{ref['tag']} of {_day(ref['published_at'])}"


def _flag(key: str, level: str, text: str) -> Dict[str, str]:
    return {"key": key, "level": level, "text": text}


def stage_label(stage: Optional[str], timeline: Optional[Dict[str, Any]] = None) -> str:
    """Timeline's release state as words, with its own stage name in brackets when that says more: Before QA (QA pending)."""
    label = STAGE_LABEL.get(stage or "", stage or "")
    detail = str((timeline or {}).get("stage_status") or "").strip()
    return f"{label} ({detail})" if detail and detail.lower() != label.lower() else label


def note_flags(ticket: Dict[str, Any], stage: Optional[str], newest_qa: Dict[str, Dict[str, Any]],
               complete: bool = True, timeline: Optional[Dict[str, Any]] = None) -> List[Dict[str, str]]:
    """
    Where the release notes and Timeline disagree, as [{key, level, text}]: `missing` = red, `warn` = amber, `wait` =
    as it should be until someone else acts (on QA, Timeline waits for a tester to start QA), `info` = worth knowing.
    `stage` is Timeline's release state (None when it was not read), `timeline` its row (stage name and stages).
    `newest_qa` is each repository's newest QA release. Without `complete` (a repository could not be read) nothing
    is concluded from a ticket being absent from the notes. An upcoming draft that lists the ticket (`ticket["drafts"]`,
    mark_upcoming) explains what it would publish: Live while only on QA (or long on QA) when the production draft of
    that repository lists it, In QA but not in the newest QA release (or released while Timeline is not Live: a new QA
    round) when a QA draft does, QA approved but in no note when any does. Only reports; nothing is changed.
    """
    label = stage_label(stage, timeline)
    repos = ticket["repos"]
    dropped = {n: r for n, r in repos.items() if r["state"] == "dropped"}
    on_qa = {n: r for n, r in repos.items() if r["state"] == "on_qa"}
    prod_draft, qa_draft = _upcoming(ticket, "prod"), _upcoming(ticket, "qa")
    flags = []
    for name, row in dropped.items():
        lead = (f"{name}: listed in QA release {_cite(row['last_qa'])}, missing from {_cite(row['gone_in'])} "
                "and in no production release since")
        if name in prod_draft:
            lead += f" (the draft production release {_draft_cite(prod_draft[name])} lists it, not published yet)"
        if stage == "before qa":
            flags.append(_flag("dropped", "warn", f"{lead}. Timeline is back to {label}: make sure it is meant to come back."))
        elif stage == "live":
            flags.append(_flag("dropped", "missing", f"{lead}, but Timeline says Live."))
        else:
            says = f" Timeline says {label}." if stage else ""
            flags.append(_flag("dropped", "missing", f"{lead}: it is neither on QA nor on production.{says}"))
    if complete and stage in ("in qa", "qa blocked") and not on_qa and not dropped and not qa_draft:
        newest = ", ".join(f"{n} {_cite(r)}" for n, r in newest_qa.items())
        text = f"Timeline says {label}, but the newest QA release{'s' if len(newest_qa) > 1 else ''} ({newest}) do{'' if len(newest_qa) > 1 else 'es'} not list it."
        if ticket["state"] == "released":
            last = max((r["last_prod"] for r in repos.values() if r["last_prod"]), key=lambda r: r["published_at"])
            text += f" It went to production in {last['repo']} {_cite(last)}."
        flags.append(_flag("qa_not_in_release", "missing" if stage == "in qa" else "warn", text))
    if complete and stage == "qa approved" and ticket["state"] == "none" and not prod_draft and not qa_draft:
        flags.append(_flag("approved_not_in_release", "missing",
                           f"Timeline says {label}, but no release note lists it: not in the newest QA release and "
                           "never in a production release."))
    if stage == "live" and on_qa:
        for name, row in on_qa.items():
            if name in prod_draft:
                continue  # deployed, its production note not published yet
            flags.append(_flag("live_only_on_qa", "warn", f"Timeline says Live, but {name} lists it in the current QA "
                                                          f"release {_cite(row['last_qa'])} and in no production release since."))
    said = {f["key"] for f in flags}
    if ticket["state"] == "released" and stage and stage != "live" and "qa_not_in_release" not in said and not qa_draft:
        last = max((r["last_prod"] for r in repos.values()), key=lambda r: r["published_at"])
        flags.append(_flag("released_not_live", "warn",
                           f"Released to production in {last['repo']} {_cite(last)}, but Timeline says {label}."))
    if stage == "before qa" and on_qa:
        waiting = pc.waiting_for_qa(timeline)
        for name, row in on_qa.items():
            listed = f"{name} lists it in the current QA release {_cite(row['last_qa'])}"
            if waiting:
                flags.append(_flag("awaiting_qa", "wait", f"{listed}. Timeline says {label}: development is done and the "
                                                          "code is on the QA server, waiting for a tester to start QA."))
            else:
                flags.append(_flag("on_qa_before_qa", "warn", f"{listed}, but Timeline is still {label}."))
    if stage != "live":
        for name, row in on_qa.items():
            if name in prod_draft:
                continue  # on its way to production
            if (row["days_on_qa"] or 0) >= LONG_ON_QA_DAYS or row["qa_rounds"] >= LONG_ON_QA_ROUNDS:
                flags.append(_flag("long_on_qa", "info",
                                   f"On QA in {name} since {_cite(row['since'])}: {row['qa_rounds']} QA releases and "
                                   f"{row['days_on_qa']} days, not on production yet."))
    return flags


def _until(days: int) -> str:
    return "today" if days == 0 else "tomorrow" if days == 1 else f"in {days} days"


def plan_flags(ticket: Dict[str, Any], plan: Optional[Dict[str, Any]], per_repo: Dict[str, List[Dict[str, Any]]],
               label: str) -> List[Dict[str, str]]:
    """
    The ticket against the release date set on Timeline's Roadmap (`plan`, pc.planned_release), shaped like
    note_flags but kept apart from them (in `plan["flags"]`): a decided release date is its own list on the page, not a
    mismatch. All are checks (`warn`): the date passed and a production release since then did not list it
    (`release_missed`) or none has been published since in its repositories (`release_late`); or the date is near
    (`soon`) and Timeline is not QA approved yet (`release_not_ready`). A passed date is fine while the upcoming
    production draft lists it. `label` is Timeline's stage in words.
    """
    if not plan:
        return []
    planned = dt.date.fromisoformat(plan["date"])
    when = planned.strftime("%d.%m.%Y")
    if plan["state"] == "late":
        if _upcoming(ticket, "prod"):
            return []  # the production release being prepared lists it
        names = [n for n in (ticket["repos"] or per_repo) if n in per_repo]
        since = sorted((r for n in names for r in per_repo[n] if r["kind"] == "prod"
                        and (_parse_time(r["published_at"]) or dt.datetime.min.replace(tzinfo=dt.timezone.utc)).date() >= planned),
                       key=lambda r: r["published_at"])
        if any(ticket["issue"] in r["tickets"] for r in since):
            return []  # it went out with a release after the date, and is on QA again for more
        ago = -plan["days"]
        if since:
            return [_flag("release_missed", "warn", f"Planned for production on {when} (Timeline's Roadmap), but the "
                                                       f"production release {since[0]['repo']} {_cite(since[0])} does not "
                                                       f"list it{', nor does any after it' if len(since) > 1 else ''}.")]
        return [_flag("release_late", "warn", f"Planned for production on {when} (Timeline's Roadmap), {ago} day"
                                              f"{'' if ago == 1 else 's'} ago, and no production release of "
                                              f"{' or '.join(names) or 'either repository'} has been published since.")]
    if plan["soon"] and plan["state"] in ("dev", "blocked", "on_qa"):
        on_qa = any(r["state"] == "on_qa" for r in ticket["repos"].values())
        return [_flag("release_not_ready", "warn", f"Planned for production on {when} ({_until(plan['days'])}), but "
                                                   f"Timeline says {label}" + ("." if on_qa else ", and no current QA release lists it."))]
    return []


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
    Every release of both repositories published in the last `days`, newest first after the drafts (`draft`, created
    in that period: shown with `mine`, never counted in a ticket's state or flags; each ticket lists those that name it
    in `drafts`), and the tickets you are subscribed
    to (`subscribed()`, issue numbers) with where the notes put them and where they disagree with Timeline
    (`status_lookup(ids)`, get_task_statuses rows). If `subscribed` raises so does the build (an unknown list must not
    become "every ticket"); without it every ticket the notes list is included. A repository GitHub cannot be read for
    is listed in `errors`; a Timeline failure sets `timeline_error` and keeps the notes side. Tickets Timeline reports
    closed are left out.
    """
    step = progress or (lambda _text: None)
    now = now or dt.datetime.now(dt.timezone.utc)
    now = now if now.tzinfo else now.replace(tzinfo=dt.timezone.utc)
    today = now.astimezone().date()  # the Roadmap's dates are local days
    since = now - dt.timedelta(days=days)
    mine: Optional[List[str]] = None
    if subscribed:
        step("Reading the tickets you are subscribed to in Timeline")
        mine = sorted({str(i) for i in subscribed()}, key=int)
    per_repo: Dict[str, List[Dict[str, Any]]] = {}
    drafts: List[Dict[str, Any]] = []  # shown, but on no server yet: never part of where a ticket stands
    errors: Dict[str, str] = {}
    for name, spec in REPO_SPECS.items():
        step(f"Reading the releases of {name} from GitHub")
        try:
            shaped = [r for r in (shape_release(r, name) for r in fetch_releases(spec["slug"], runner, since)) if r]
        except ReleaseCheckError as exc:
            errors[name] = str(exc)
            continue
        per_repo[name] = sorted((r for r in shaped if not r["draft"]), key=lambda r: r["published_at"])
        drafts.extend(r for r in shaped if r["draft"])
    issues = mine if mine is not None else sorted({i for rs in per_repo.values() for r in rs for i in r["tickets"]}, key=int)
    drafts.sort(key=lambda r: r["created_at"], reverse=True)
    mark_upcoming(drafts, per_repo)
    tickets = [ticket_row(issue, per_repo, now) for issue in issues]
    for t in tickets:
        t["drafts"] = [_draft_ref(d) for d in drafts if t["issue"] in d["tickets"]]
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
            t["timeline"] = {k: row.get(k) for k in ("release_state", "task_status", "stage_status", "project_id", "stages",
                                                     "release_date")}
            stage = row.get("release_state")
        t["unread"] = sorted(errors)
        t["flags"] = note_flags(t, stage, newest_qa, complete=not errors, timeline=t["timeline"])
        t["plan"] = pc.planned_release(t["timeline"], t["state"] == "released", today)
        if t["plan"]:  # "not listed" needs every repository read
            t["plan"]["flags"] = [] if errors else plan_flags(t, t["plan"], per_repo, stage_label(stage, t["timeline"]))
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
    for r in drafts:
        r["current"] = False
        r["mine"] = [i for i in r["tickets"] if i in wanted]
    releases = drafts + releases  # drafts first, newest first: the releases being prepared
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
# Each page keeps its own list: ignoring a ticket on Releases does not hide it on Coverage, and the other way round.
IGNORE_NOTE_MAX = 500
IGNORE_TABLES = {"releases": "release_ignored", "coverage": "coverage_ignored"}


def _ignore_table(page: str) -> str:
    if page not in IGNORE_TABLES:
        raise ValueError(f"No ignore list for page {page!r}.")
    return IGNORE_TABLES[page]


def ignored_tickets(base_dir: Optional[str] = None, page: str = "releases") -> Dict[str, Dict[str, Any]]:
    """{ticket: {title, note, ignored_at}} of the tickets taken off `page` (no file is created)."""
    table = _ignore_table(page)
    conn = pc._open_planner_db(base_dir, create=False)
    if conn is None:
        return {}
    try:
        return {r[0]: {"title": r[1] or "", "note": r[2] or "", "ignored_at": r[3]}
                for r in conn.execute(f"SELECT issue_number, title, note, ignored_at FROM {table}")}
    finally:
        conn.close()


def ignore_ticket(base_dir: Optional[str], issue: Any, note: Any = "", title: Any = "",
                  now: Optional[dt.datetime] = None, page: str = "releases") -> None:
    """Takes a ticket off `page` (again: replaces its note). `note` says why, for later."""
    table = _ignore_table(page)
    issue = str(issue or "").strip().lstrip("#")
    if not re.fullmatch(r"\d{1,7}", issue):
        raise ValueError("Issue ID must be a number.")
    stamp = (now or dt.datetime.now(dt.timezone.utc)).replace(microsecond=0, tzinfo=None).isoformat()
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            conn.execute(f"INSERT OR REPLACE INTO {table} (issue_number, title, note, ignored_at) VALUES (?, ?, ?, ?)",
                         (issue, str(title or "").strip()[:300], str(note or "").strip()[:IGNORE_NOTE_MAX], stamp))
    finally:
        conn.close()


def unignore_ticket(base_dir: Optional[str], issue: Any, page: str = "releases") -> None:
    """Brings a ticket back to `page`; one that is not ignored there is a LookupError."""
    table = _ignore_table(page)
    issue = str(issue or "").strip()
    conn = pc._open_planner_db(base_dir, create=False)
    if conn is None:
        raise LookupError(f"#{issue} is not on the ignore list.")
    try:
        with conn:
            if not conn.execute(f"DELETE FROM {table} WHERE issue_number = ?", (issue,)).rowcount:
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
