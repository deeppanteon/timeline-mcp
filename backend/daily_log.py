"""
The Daily Log: a rough sketch of each day, in order, next to what you logged in Timeline's timesheet. Built from every
trace your work leaves, corrected by you, and turned into an 8-hour plan you hand out yourself. Timeline is never
written to.

Sources (all of them yours):
- The laptop: when it was on, from the system journal (`journalctl --list-boots` and systemd-sleep), copied into
  `daylog_power` because the journal is cleaned up. The first start or wake-up of a day is the day's start, the last
  shutdown or sleep its end (today: now).
- Claude Code sessions: the session logs under <CLAUDE_CONFIG_DIR or ~/.claude>/projects/*/*.jsonl. Per line only
  the time, folder, git branch and line type are read, plus (with `prompt_tickets`) the ticket numbers written in
  your own prompts; no conversation text is stored. Claude Code deletes its logs after 30 days, so `import_claude`
  copies the active stretches into SQLite (`daylog_claude_spans`) on every sync.
- git: your non-merge commits on every branch of the configured checkouts (read live, never fetched).
- Timeline: your own events (comments, status, fields, commit links) on watched tasks (`task_events`) and on every
  other ticket you touched in the last TIMELINE_TASK_DAYS days (`daylog_tl_events`).
- The desk: Jira board moves (`jira_events`), workflow runs (`workflow_runs`), your pull requests (`gh`, `daylog_prs`).
- Timeline's timesheet: GET /api/timesheets?fromDate&toDate (one row per day) and GET /api/timesheets/{id} (its
  slots: from, to, task, type), copied into `daylog_timesheets` / `daylog_slots`. Read only.
- Your corrections, all local: entries (a ticket, an activity or "not work" over a stretch of time), assigned or
  hidden events, remembered rules for work without a ticket, the plan's minutes per ticket and a day's target.

A day (`day_view`, pure) has three versions that are never mixed: Tracked (blocks built from the events: a Claude
stretch counts start to end, a single event LEAD_MINUTES before and TAIL_MINUTES after; Jira moves, status changes and
pull requests only widen a block of their ticket, they never make one), Actual work (Tracked with your entries on top:
`final_blocks`) and Timeline (the slots). The plan lays the minutes you hand each ticket out in order from the day's
start: slots of at most MAX_SLOT minutes, breaks between them, lunch, all on 5-minute marks. Overlapping work on two
tickets is shown, never decided: that time goes to neither ticket until you change it. The checks are few: no
timesheet, a draft, less than the target logged, and a ticket with CHECK_MINUTES of actual work that isn't in the
timesheet.
"""
import datetime as dt
import fnmatch
import glob
import json
import os
import re
import sqlite3
import tempfile
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Set, Tuple
from urllib.parse import urlencode

import requests

import panteon_client as pc
import release_check
import task_events

LEAD_MINUTES = 10         # a single event counts this long before it ...
TAIL_MINUTES = 5          # ... and this long after (an estimate)
JOIN_MINUTES = 30         # pieces of one ticket at most this far apart become one block
IDLE_MINUTES = 15         # a pause this long ends a Claude stretch (a terminal left open over lunch is not work)
CHECK_MINUTES = 30        # a ticket with this much actual work that isn't in the timesheet is a check
OVERLAP_MINUTES = 5       # two tickets at once for this long are an overlap you decide
SYNC_DAYS = 14            # each sync reads the timesheets (and the laptop's times) of this many days back
TIMELINE_TASK_DAYS = 7    # tickets touched in this many days get their Timeline events read
TIMELINE_RECHECK_MINUTES = 30
MAX_SYNC_TASKS = 40
EARLIER_DAYS = 14         # how far back "earlier days with open checks" looks
SYNC_MINUTES = 60         # background sync in the active hours ...
SYNC_OFF_HOURS_MINUTES = 180  # ... and outside them (Claude logs must be copied before Claude deletes them)
POWER_REFRESH_MINUTES = 10    # opening the page reads the laptop's times again when they are older than this
AWAY_MINUTES = 120        # the laptop off (or asleep) this long splits a day; the longest part is the work day
STEP = 5                  # the plan's times are on 5-minute marks
MIN_PLAN_MINUTES = 20     # a ticket with less actual work starts outside the plan (a short touch)
MAX_SLOT = 120            # a plan slot is at most this long
MIN_SLOT = 15             # a shorter piece of a ticket's time joins its biggest stretch
SEGMENT_JOIN = 45         # pieces of one ticket at most this far apart are one stretch of work in the plan
LUNCH_WINDOW = (12 * 60 + 30, 14 * 60 + 30)   # where lunch is looked for; without a gap there it is at 13:00
LUNCH_DEFAULT = 13 * 60
LUNCH_REACH = 45          # lunch goes on the slot boundary nearest its time, or splits the slot farther than this
TIMESHEET_URL = f"{pc.BASE_URL}/timesheet#/add"

KINDS = {"ticket": "Ticket", "meeting": "Meeting", "support": "Call", "tickets": "Managing tickets",
         "release": "Release notes", "review": "Code review", "knowledge": "Knowledge sharing",
         "learning": "Learning", "monitoring": "Cron monitoring", "messages": "Messages", "other": "Other work",
         "break": "Break / personal"}
ERASE = "none"            # an entry of this kind says "not work": it hides the tracked work under it
SOURCES = {"claude": "Claude", "git": "Git", "timeline": "Timeline", "workflow": "Workflow", "jira": "Jira",
           "pr": "Pull request", "manual": "Added by you"}
HOUSEKEEPING_SOURCES = {"jira", "pr", "workflow"}   # and Timeline status or field changes: managing a ticket
SHARED_BRANCHES = {"master", "main", "development", "qa-release", "prod-release", "v4-release", "HEAD"}
FIX_ACTIONS = {"edit", "hide", "assign", "logged", "dismiss"}
RULE_FIELDS = {"repo": "Repo", "branch": "Branch"}

_CLOCK = re.compile(r"^([01]?\d|2[0-3]):([0-5]\d)(?::\d\d(?:\.\d+)?)?$")
_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_PROMPT_TICKET = re.compile(r"(?:#|/edit/|\bTL\s*#?\s*|\b(?:task|ticket|issue)\s*#?\s*)(\d{3,6})\b", re.IGNORECASE)
_SKIP_PROMPT = re.compile(r"^\s*<(command-|local-command|system-reminder|task-notification|bash-)")
_COMMIT_SHA = re.compile(r"/commit/([0-9a-f]{7,40})", re.IGNORECASE)
_SUBJECT_ID = re.compile(r"TL\s*#\s*(\d{3,6})\b", re.IGNORECASE)
_TAGS = re.compile(r"<[^>]+>")
_sync_lock = threading.Lock()
_ref_cache: Dict[Tuple[str, str], Tuple[Optional[str], float]] = {}


# --------------------------------------------------------------------------- #
# Small helpers
# --------------------------------------------------------------------------- #
def settings(config: Dict[str, Any]) -> Dict[str, Any]:
    """The Daily Log's settings from timeline-desk.json's "daily_log" (all optional) and "me"."""
    raw = config.get("daily_log") or {}
    hours = str(raw.get("work_hours") or "09:00-17:30")
    start, _, end = hours.partition("-")
    try:
        work_from, work_to = minutes_of(start), minutes_of(end)
    except ValueError:
        raise ValueError(f'"daily_log.work_hours" must look like 09:00-17:30, not {hours!r}.')
    if work_to <= work_from:
        raise ValueError('"daily_log.work_hours" must end after it starts.')
    try:
        target = round(float(raw.get("target_hours", 8)) * 60)
        lunch = int(raw.get("lunch_minutes", 30))
        pause = int(raw.get("break_minutes", 10))
    except (TypeError, ValueError):
        raise ValueError('"daily_log.target_hours", "lunch_minutes" and "break_minutes" must be numbers.')
    return {
        "work_from": work_from, "work_to": work_to, "target": target,
        "lunch": max(0, min(lunch, 120)), "break": max(0, min(pause, 30)),
        "prompt_tickets": raw.get("prompt_tickets", True) is not False,
        "ignore_projects": {str(p) for p in raw.get("ignore_projects") or []},
        "me": (config.get("me") or "").strip() or None,
    }


def minutes_of(clock: Any) -> int:
    """"09:30", "9:30" or "09:30:00" as minutes after midnight."""
    m = _CLOCK.match(str(clock or "").strip())
    if not m:
        raise ValueError(f"{clock!r} is not a time like 09:30.")
    return int(m.group(1)) * 60 + int(m.group(2))


def clock(minutes: int) -> str:
    minutes = max(0, min(int(round(minutes)), 24 * 60))
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


def duration(minutes: int) -> str:
    minutes = int(round(minutes))
    if minutes <= 0:
        return "0m"
    hours, rest = divmod(minutes, 60)
    return (f"{hours}h {rest:02d}m" if rest else f"{hours}h") if hours else f"{rest}m"


def parse_day(value: Any) -> dt.date:
    text = str(value or "").strip()
    if not _DAY.match(text):
        raise ValueError("The day must look like 2026-12-23.")
    return dt.date.fromisoformat(text)


def local_time(value: Any) -> Optional[dt.datetime]:
    """An ISO time (with Z, an offset, or naive = already local) as a naive local datetime; None if unreadable."""
    try:
        stamp = dt.datetime.fromisoformat(str(value).strip().replace(" ", "T", 1))
    except (TypeError, ValueError):
        return None
    return stamp.astimezone().replace(tzinfo=None) if stamp.tzinfo else stamp


def _hms_minutes(value: Any) -> Optional[int]:
    """Timeline's "01:25:00.00000" / "07:55:00" as minutes."""
    m = re.match(r"^(\d+):(\d{2})", str(value or ""))
    return int(m.group(1)) * 60 + int(m.group(2)) if m else None


def _now(now: Optional[dt.datetime]) -> dt.datetime:
    return now or dt.datetime.now()


def _stamp(now: Optional[dt.datetime]) -> str:
    return _now(now).isoformat(timespec="seconds")


def _issue(value: Any) -> str:
    text = str(value or "").strip().lstrip("#")
    if not text.isdigit():
        raise ValueError("A ticket is its issue number, like 6110.")
    return text


def _short(text: Any, limit: int = 70) -> str:
    text = re.sub(r"\s+", " ", _TAGS.sub(" ", str(text or ""))).strip()
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def task_from_branch(branch: Optional[str]) -> Optional[str]:
    """The ticket number in a branch or folder name (`6110-fix-x`, `duell-admin-5186`), never for shared branches."""
    if not branch or branch in SHARED_BRANCHES:
        return None
    return release_check.task_id_from_branch(branch)


def claude_home(home: Optional[str] = None) -> str:
    return home or os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")


def repo_dirs(config: Dict[str, Any], repo_dir: Optional[str] = None, pos_dir: Optional[str] = None) -> Dict[str, str]:
    """{repo name: checkout} for duell-admin, duell-pos and every repo in timeline-desk.json that exists here."""
    dirs = {"duell-admin": repo_dir or release_check.default_repo_dir("duell-admin"),
            "duell-pos": pos_dir or release_check.default_repo_dir("duell-pos")}
    for repo in (config.get("repos") or {}).values():
        if repo.get("name") and repo.get("path"):
            dirs.setdefault(repo["name"], repo["path"])
    return {name: path for name, path in dirs.items() if os.path.exists(os.path.join(path, ".git"))}


def project_roots(config: Dict[str, Any], dirs: Dict[str, str]) -> List[Tuple[str, str]]:
    """(folder, repo name) pairs, longest folder first: a repo's checkout and its worktrees folder."""
    roots = []
    for name, path in dirs.items():
        roots += [(os.path.normpath(path), name), (os.path.normpath(path) + "-worktrees", name)]
    for repo in (config.get("repos") or {}).values():
        if repo.get("worktrees") and repo.get("name"):
            roots.append((os.path.normpath(repo["worktrees"]), repo["name"]))
    return sorted(set(roots), key=lambda r: -len(r[0]))


def project_of(cwd: Optional[str], roots: Sequence[Tuple[str, str]]) -> str:
    cwd = os.path.normpath(cwd) if cwd else ""
    for folder, name in roots:
        if cwd == folder or cwd.startswith(folder + os.sep):
            return name
    return os.path.basename(cwd) if cwd else ""


# --------------------------------------------------------------------------- #
# Claude Code sessions
# --------------------------------------------------------------------------- #
def _prompt_text(entry: Dict[str, Any]) -> Optional[str]:
    """The text you typed in a `user` line, or None for tool results, commands and reminders."""
    if entry.get("type") != "user" or entry.get("isMeta"):
        return None
    content = (entry.get("message") or {}).get("content")
    if isinstance(content, str):
        texts = [content]
    elif isinstance(content, list):
        texts = [str(b.get("text") or "") for b in content if isinstance(b, dict) and b.get("type") == "text"]
    else:
        return None
    text = "\n".join(t for t in texts if t.strip() and not _SKIP_PROMPT.match(t))
    return text or None


def prompt_tickets(text: str) -> List[str]:
    """Ticket numbers written as #6110, TL #6110, task 6110 or a Timeline /edit/6110 link."""
    return _PROMPT_TICKET.findall(text or "")


def read_session(lines: Iterable[str]) -> List[Dict[str, Any]]:
    """
    The moments of one session log, oldest first: {at (local), cwd, branch, prompt (you typed), tickets (numbers
    in what you typed)}. Only `user` and `assistant` lines count; their text is not kept.
    """
    points = []
    for line in lines:
        if '"timestamp"' not in line:
            continue
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if not isinstance(entry, dict) or entry.get("type") not in ("user", "assistant"):
            continue
        at = local_time(entry.get("timestamp"))
        if at is None:
            continue
        text = _prompt_text(entry)
        points.append({"at": at, "cwd": entry.get("cwd") or "", "branch": entry.get("gitBranch") or "",
                       "prompt": text is not None, "tickets": prompt_tickets(text) if text else []})
    return sorted(points, key=lambda p: p["at"])


def session_stretches(points: List[Dict[str, Any]], idle: int = IDLE_MINUTES) -> List[Dict[str, Any]]:
    """Active stretches: a pause over `idle` minutes, a new folder or a new branch starts the next one."""
    stretches: List[Dict[str, Any]] = []
    for p in points:
        cur = stretches[-1] if stretches else None
        if (cur and (p["at"] - cur["ended_at"]).total_seconds() <= idle * 60
                and p["cwd"] == cur["cwd"] and p["branch"] == cur["branch"]):
            cur["ended_at"] = p["at"]
        else:
            cur = {"started_at": p["at"], "ended_at": p["at"], "cwd": p["cwd"], "branch": p["branch"],
                   "prompts": 0, "tickets": Counter()}
            stretches.append(cur)
        cur["prompts"] += 1 if p["prompt"] else 0
        cur["tickets"].update(p["tickets"])
    for s in stretches:  # a lone line still took a moment
        if s["ended_at"] - s["started_at"] < dt.timedelta(minutes=1):
            s["ended_at"] = s["started_at"] + dt.timedelta(minutes=1)
    return stretches


def _numbers(counts: Counter, limit: int = 5) -> Optional[str]:
    """The numbers you wrote most often, as "6110,113" (checked against known tickets when the day is read)."""
    return ",".join(n for n, _ in counts.most_common(limit)) or None


def import_claude(base_dir: Optional[str], home: Optional[str] = None, roots: Sequence[Tuple[str, str]] = (),
                  now: Optional[dt.datetime] = None) -> Dict[str, Any]:
    """
    Copies the active stretches of every Claude Code session whose log changed since the last import into
    `daylog_claude_spans` (a session's rows are replaced). Rows stay after Claude deletes its log.
    Returns {"files", "imported", "spans"}.
    """
    files = sorted(glob.glob(os.path.join(claude_home(home), "projects", "*", "*.jsonl")))
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        known = {r[0]: (r[1], r[2]) for r in conn.execute("SELECT path, size, mtime FROM daylog_claude_files")}
        imported = spans = 0
        for path in files:
            try:
                stat = os.stat(path)
            except OSError:
                continue
            if known.get(path) == (stat.st_size, stat.st_mtime):
                continue
            try:
                with open(path, encoding="utf-8", errors="replace") as fh:
                    points = read_session(fh)
            except OSError:
                continue
            session = os.path.splitext(os.path.basename(path))[0]
            stretches = session_stretches(points)
            whole = Counter()
            for s in stretches:
                whole.update(s["tickets"])
            session_ticket = _numbers(whole)
            with conn:
                conn.execute("DELETE FROM daylog_claude_spans WHERE session_id = ?", (session,))
                for seq, s in enumerate(stretches):
                    conn.execute(
                        "INSERT INTO daylog_claude_spans (session_id, seq, started_at, ended_at, project, cwd, branch, "
                        "prompt_ticket, session_ticket, prompts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (session, seq, s["started_at"].isoformat(timespec="seconds"),
                         s["ended_at"].isoformat(timespec="seconds"), project_of(s["cwd"], roots), s["cwd"],
                         s["branch"], _numbers(s["tickets"]), session_ticket,
                         s["prompts"]))
                conn.execute("INSERT OR REPLACE INTO daylog_claude_files (path, size, mtime, session_id, imported_at) "
                             "VALUES (?, ?, ?, ?, ?)", (path, stat.st_size, stat.st_mtime, session, _stamp(now)))
            imported += 1
            spans += len(stretches)
        total = conn.execute("SELECT COUNT(DISTINCT session_id) FROM daylog_claude_spans").fetchone()[0]
    finally:
        conn.close()
    return {"files": len(files), "imported": imported, "spans": spans, "sessions": total}


def resolve_span_ticket(span: Dict[str, Any], workflow_sessions: Dict[str, str], use_prompts: bool = True,
                        known: Optional[Set[str]] = None) -> Tuple[Optional[str], Optional[str]]:
    """
    (ticket, how) for a Claude stretch: its workflow run, its branch, its folder, then the numbers in your prompts
    (the stretch's own first, then the session's). A number from a prompt counts only when it is a known ticket
    (`known`), so a PR number or a year in a prompt is not taken for one.
    """
    if span.get("session_id") in workflow_sessions:
        return workflow_sessions[span["session_id"]], "workflow run"
    found = task_from_branch(span.get("branch"))
    if found:
        return found, "branch"
    found = task_from_branch(os.path.basename(span.get("cwd") or ""))
    if found and (known is None or found in known):  # a worktree folder; never a date in a scratch folder's name
        return found, "folder"
    if use_prompts:
        for field, how in (("prompt_ticket", "your prompt"), ("session_ticket", "your prompts in this session")):
            for number in (span.get(field) or "").split(","):
                if number and (known is None or number in known):
                    return number, how
    return None, None


def branch_tickets(dirs: Dict[str, str], runner: Callable = release_check._subprocess_runner) -> Set[str]:
    """Every ticket number that has a branch (local or on origin) in one of the checkouts."""
    found: Set[str] = set()
    for path in dirs.values():
        try:
            out = _git(runner, path, "git", "for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes")
        except release_check.ReleaseCheckError:
            continue
        for ref in out.split():
            number = task_from_branch(ref.split("/", 1)[1] if ref.startswith("origin/") else ref)
            if number:
                found.add(number)
    return found


# --------------------------------------------------------------------------- #
# git
# --------------------------------------------------------------------------- #
def _git(runner: Callable, path: str, *args: str, timeout: int = 60) -> str:
    code, out, err = runner(list(args), path, timeout)
    if code != 0:
        detail = (err or out).strip().splitlines()
        raise release_check.ReleaseCheckError(f"`{' '.join(args[:3])}` failed: {detail[-1] if detail else code}")
    return out


def git_authors(config: Dict[str, Any], path: str, runner: Callable) -> List[str]:
    if config.get("git_authors"):
        return list(config["git_authors"])
    try:
        email = _git(runner, path, "git", "config", "user.email").strip()
    except release_check.ReleaseCheckError:
        return []
    return [email] if email else []


def _ticket_branch(runner: Callable, path: str, sha: str) -> Optional[str]:
    """The first branch holding `sha` whose name carries a ticket number (cached once found)."""
    key = (path, sha)
    found, at = _ref_cache.get(key, (None, 0.0))
    if found or (key in _ref_cache and time.monotonic() - at < 600):  # a miss is asked again after 10 minutes
        return found
    try:
        out = _git(runner, path, "git", "for-each-ref", "--contains", sha, "--format=%(refname:short)",
                   "refs/heads", "refs/remotes", timeout=30)
    except release_check.ReleaseCheckError:
        return None
    for ref in out.split():
        found = task_from_branch(ref.split("/", 1)[1] if ref.startswith("origin/") else ref)
        if found:
            _ref_cache[key] = (found, time.monotonic())
            return found
    _ref_cache[key] = (None, time.monotonic())
    return None


def shared_line(runner: Callable, path: str, since: dt.date) -> Set[str]:
    """Commits made on a shared branch (master, v4-release, qa-release, …): its first-parent line since `since`.
    Every branch started later also holds them, so for these a holding branch says nothing about the ticket."""
    try:
        refs = _git(runner, path, "git", "for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes").split()
    except release_check.ReleaseCheckError:
        return set()
    shared = [r for r in refs if (r.split("/", 1)[1] if r.startswith("origin/") else r) in SHARED_BRANCHES - {"HEAD"}]
    if not shared:
        return set()
    try:
        out = _git(runner, path, "git", "rev-list", "--first-parent", f"--since={since.isoformat()}T00:00:00", *shared,
                   timeout=60)
    except release_check.ReleaseCheckError:
        return set()
    return set(out.split())


def git_commits(config: Dict[str, Any], dirs: Dict[str, str], start: dt.date, end: dt.date,
                runner: Callable = release_check._subprocess_runner,
                linked: Optional[Dict[str, str]] = None) -> Tuple[List[Dict[str, Any]], Dict[str, str]]:
    """
    Your non-merge commits authored from `start` to `end` (both days) on any branch of each checkout, and the
    repos that couldn't be read. Ticket: Timeline's own link of the sha (`linked`), `TL #N` in the subject; a commit
    made on a shared branch (`shared_line`) has none; otherwise the branch git reached it by, then any branch that
    holds it. A commit rebased onto another branch counts once.
    """
    linked = linked or {}
    commits: List[Dict[str, Any]] = []
    errors: Dict[str, str] = {}
    for name, path in dirs.items():
        authors = git_authors(config, path, runner)
        if not authors:
            errors[name] = "no git user.email"
            continue
        args = ["git", "log", "--branches", "--remotes", "--no-merges", "--source",
                f"--since={start.isoformat()}T00:00:00", "--format=%H%x1f%aI%x1f%S%x1f%s"]
        try:
            out = _git(runner, path, *args, *[f"--author={a}" for a in authors], timeout=120)
        except release_check.ReleaseCheckError as exc:
            errors[name] = str(exc)
            continue
        seen: Set[Tuple[str, str]] = set()
        shared: Optional[Set[str]] = None
        for line in out.splitlines():
            parts = line.split("\x1f")
            if len(parts) < 4:
                continue
            sha, when, ref, subject = parts[0], parts[1], parts[2], "\x1f".join(parts[3:])
            at = local_time(when)
            if at is None or not (start <= at.date() <= end) or (when, subject) in seen:
                continue
            seen.add((when, subject))
            branch = re.sub(r"^refs/(heads|remotes/origin)/", "", ref)
            m = _SUBJECT_ID.search(subject)
            ticket, how = (linked[sha], "Timeline commit link") if sha in linked else (
                (m.group(1), "TL # in the message") if m else (None, None))
            if not ticket:
                if shared is None:
                    shared = shared_line(runner, path, start - dt.timedelta(days=1))
                if sha not in shared:
                    ticket, how = task_from_branch(branch), "branch"
                    if not ticket:
                        ticket, how = _ticket_branch(runner, path, sha), "a branch holding it"
            commits.append({"sha": sha, "at": at, "repo": name, "branch": branch, "subject": subject,
                            "ticket": ticket, "how": how if ticket else None})
    return commits, errors


# --------------------------------------------------------------------------- #
# The laptop: when it was on (system journal)
# --------------------------------------------------------------------------- #
_JOURNAL_STAMP = re.compile(r"(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})")


def _from_us(value: Any) -> Optional[dt.datetime]:
    try:
        return dt.datetime.fromtimestamp(int(value) / 1_000_000)
    except (TypeError, ValueError, OverflowError, OSError):
        return None


def _journal(runner: Callable, *args: str) -> str:
    code, out, err = runner(["journalctl", *args, "--no-pager"], tempfile.gettempdir(), 30)
    if code != 0:
        detail = (err or out).strip().splitlines()
        raise release_check.ReleaseCheckError(f"journalctl failed: {detail[-1] if detail else code}")
    return out


def _boots(out: str) -> List[Tuple[dt.datetime, dt.datetime]]:
    """Each boot's first and last journal entry, from `--list-boots -o json` (or its table, on an older systemd)."""
    try:
        rows = json.loads(out)
        boots = [(_from_us(r.get("first_entry")), _from_us(r.get("last_entry"))) for r in rows if isinstance(r, dict)]
    except ValueError:
        boots = []
        for line in out.splitlines():
            stamps = _JOURNAL_STAMP.findall(line)
            if len(stamps) >= 2:
                boots.append((dt.datetime.fromisoformat(stamps[0]), dt.datetime.fromisoformat(stamps[1])))
    return [(a, b) for a, b in boots if a and b and b >= a]


def power_stretches(boots: List[Tuple[dt.datetime, dt.datetime]], sleeps: List[Tuple[dt.datetime, str]],
                    since: dt.datetime) -> List[Tuple[dt.datetime, dt.datetime]]:
    """
    The laptop's on-stretches since `since`: each boot from its first to its last journal entry, minus the time it
    slept (`sleeps`: (time, "sleep" | "wake"), a wake-up without its sleep slept since before `since`). Pure.
    """
    off: List[Tuple[dt.datetime, dt.datetime]] = []
    asleep: Optional[dt.datetime] = None
    for at, what in sorted(sleeps):
        if what == "sleep":
            asleep = at
        elif what == "wake":
            off.append((asleep or since, at))
            asleep = None
    if asleep is not None:
        off.append((asleep, dt.datetime.max))
    out = []
    for a, b in sorted(boots):
        if b < since:
            continue
        pieces = [(max(a, since), b)]
        for x, y in off:
            pieces = [p for s, e in pieces for p in ((s, min(e, x)), (max(s, y), e)) if p[1] > p[0]]
        out += [p for p in pieces if p[1] - p[0] >= dt.timedelta(minutes=1)]
    return out


def read_power(runner: Callable, since: dt.date) -> List[Tuple[dt.datetime, dt.datetime]]:
    """When the laptop was on since `since`, read from the system journal (read only, no shell)."""
    start = dt.datetime.combine(since, dt.time())
    boots = _boots(_journal(runner, "--list-boots", "-o", "json"))
    sleeps: List[Tuple[dt.datetime, str]] = []
    out = _journal(runner, "-t", "systemd-sleep", "--since", start.isoformat(sep=" "), "-o", "json",
                   "--output-fields=MESSAGE")
    for line in out.splitlines():
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        at, message = _from_us(entry.get("__REALTIME_TIMESTAMP")), str(entry.get("MESSAGE") or "")
        if at and "Performing sleep operation" in message:
            sleeps.append((at, "sleep"))
        elif at and "returned from sleep operation" in message:
            sleeps.append((at, "wake"))
    return power_stretches(boots, sleeps, start)


def import_power(base_dir: Optional[str], runner: Callable, now: Optional[dt.datetime] = None) -> Dict[str, Any]:
    """Copies the laptop's on-stretches of the last SYNC_DAYS days into `daylog_power` (older rows stay)."""
    since = _now(now).date() - dt.timedelta(days=SYNC_DAYS)
    stretches = read_power(runner, since)
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            conn.execute("DELETE FROM daylog_power WHERE end >= ?", (since.isoformat(),))
            for a, b in stretches:
                conn.execute("INSERT OR REPLACE INTO daylog_power (start, end) VALUES (?, ?)",
                             (a.isoformat(timespec="seconds"), b.isoformat(timespec="seconds")))
    finally:
        conn.close()
    return {"stretches": len(stretches)}


def refresh_power(base_dir: Optional[str], runner: Callable = release_check._subprocess_runner,
                  now: Optional[dt.datetime] = None) -> None:
    """Reads the laptop's times again when the last read is older than POWER_REFRESH_MINUTES (a wake-up from sleep
    doesn't wake the hourly sync). Never raises: a failure is recorded as the source's error."""
    conn = pc._open_planner_db(base_dir, create=False)
    last = None
    if conn is not None:
        try:
            row = conn.execute("SELECT synced_at FROM daylog_syncs WHERE source = 'laptop'").fetchone()
            last = local_time(row[0]) if row and row[0] else None
        finally:
            conn.close()
    if last and (_now(now) - last).total_seconds() < POWER_REFRESH_MINUTES * 60:
        return
    try:
        result = import_power(base_dir, runner, now)
        _record(base_dir, "laptop", now, detail=f"{result['stretches']} stretches")
    except Exception as exc:  # no journal here, no permission: the day falls back to your first and last activity
        _record(base_dir, "laptop", now, error=str(exc) or exc.__class__.__name__)


# --------------------------------------------------------------------------- #
# Timeline: your events on tickets you touched, your timesheets
# --------------------------------------------------------------------------- #
def _is_me(name: Any, me: Optional[str]) -> bool:
    return bool(me) and str(name or "").strip().lower() == me.strip().lower()


def sync_timeline_events(headers: Dict[str, str], base_dir: Optional[str], me: Optional[str], issues: Sequence[str],
                         now: Optional[dt.datetime] = None) -> Dict[str, Any]:
    """
    Reads the timeline of each ticket in `issues` that isn't watched (watched tasks are synced by the heartbeat) and
    wasn't read in the last TIMELINE_RECHECK_MINUTES, and keeps your own events. One request per ticket (two the
    first time, to learn its internal id). Returns {"tasks", "new_events", "errors"}.
    """
    if not me:
        return {"tasks": 0, "new_events": 0, "errors": {}, "skipped": 'Set "me" in timeline-desk.json.'}
    stamp = _now(now)
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        watched = {r[0] for r in conn.execute("SELECT issue_number FROM watchlist WHERE active = 1")}
        known = {r[0]: (r[1], r[2]) for r in conn.execute("SELECT issue_number, task_id, checked_at FROM daylog_tasks")}
    finally:
        conn.close()

    def due(issue: str) -> bool:
        checked = local_time(known.get(issue, (None, None))[1])
        return checked is None or (stamp - checked).total_seconds() >= TIMELINE_RECHECK_MINUTES * 60

    todo = [i for i in dict.fromkeys(issues) if i not in watched and due(i)][:MAX_SYNC_TASKS]

    def fetch(issue: str) -> Dict[str, Any]:
        try:
            task_id, title = known.get(issue, (None, None))[0], None
            if not task_id:
                raw = pc.get_task_by_issue(issue, headers)
                task_id, title = pc.extract_task_id_from_data(raw), pc.extract_task_meta(raw).get("title")
            return {"issue": issue, "task_id": task_id, "title": title, "items": pc.get_task_timeline(task_id, headers)}
        except PermissionError:
            raise
        except requests.HTTPError as exc:
            code = exc.response.status_code if exc.response is not None else None
            return {"issue": issue, "error": "not found in Timeline" if code in (404, 422) else f"HTTP {code}"}
        except (requests.RequestException, ValueError, KeyError) as exc:
            return {"issue": issue, "error": str(exc) or exc.__class__.__name__}

    with ThreadPoolExecutor(max_workers=4) as pool:
        fetched = list(pool.map(fetch, todo))
    result = {"tasks": len(todo), "new_events": 0, "errors": {}}
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            for got in fetched:
                issue = got["issue"]
                if "error" in got:
                    result["errors"][issue] = got["error"]
                    conn.execute("INSERT INTO daylog_tasks (issue_number, checked_at, last_error) VALUES (?, ?, ?) "
                                 "ON CONFLICT(issue_number) DO UPDATE SET checked_at = excluded.checked_at, "
                                 "last_error = excluded.last_error", (issue, _stamp(now), got["error"]))
                    continue
                before = conn.total_changes
                for item in got["items"]:
                    event = task_events.parse_event(item, issue)
                    if not event or not _is_me(event["employee"], me):
                        continue
                    conn.execute("INSERT OR IGNORE INTO daylog_tl_events (id, issue_number, occurred_at, kind, "
                                 "field_name, old_value, new_value, url) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                                 (event["id"], issue, event["occurred_at"], event["kind"], event["field_name"],
                                  event["old_value"], event["new_value"], event["url"]))
                result["new_events"] += conn.total_changes - before
                conn.execute("INSERT INTO daylog_tasks (issue_number, task_id, title, checked_at, last_error) "
                             "VALUES (?, ?, ?, ?, NULL) ON CONFLICT(issue_number) DO UPDATE SET task_id = "
                             "excluded.task_id, title = COALESCE(excluded.title, title), checked_at = "
                             "excluded.checked_at, last_error = NULL",
                             (issue, got["task_id"], got["title"], _stamp(now)))
    finally:
        conn.close()
    return result


def fetch_timesheet_list(headers: Dict[str, str], start: dt.date, end: dt.date) -> List[Dict[str, Any]]:
    """Your timesheets from `start` to `end` (one row per day, without slots), following the pages."""
    rows: List[Dict[str, Any]] = []
    for page in range(1, 11):
        query = urlencode({"sort": "id|desc", "fromDate": start.isoformat(), "toDate": end.isoformat(), "page": page})
        data = pc._api_get(f"{pc.BASE_URL}/api/timesheets?{query}", headers, context=" when reading your timesheets").json()
        rows += [r for r in data.get("data") or [] if isinstance(r, dict)]
        if page >= int((data.get("meta") or {}).get("last_page") or 1):
            break
    return rows


def fetch_timesheet(headers: Dict[str, str], timesheet_id: Any) -> Dict[str, Any]:
    url = f"{pc.BASE_URL}/api/timesheets/{int(timesheet_id)}"
    return pc._api_get(url, headers, context=" when reading a timesheet").json().get("data") or {}


def parse_slots(timesheet: Dict[str, Any]) -> List[Dict[str, Any]]:
    """A timesheet's slots: {id, start, end, minutes, issue_number, title, type, project_code, support}. Descriptions
    are not kept."""
    slots = []
    for entry in timesheet.get("time_entries") or []:
        if not isinstance(entry, dict) or not isinstance(entry.get("id"), int):
            continue
        try:
            start, end = minutes_of(entry.get("fromTime")), minutes_of(entry.get("toTime"))
        except ValueError:
            continue
        task = entry.get("task") if isinstance(entry.get("task"), dict) else {}
        project = entry.get("project") if isinstance(entry.get("project"), dict) else {}
        kind = entry.get("type") if isinstance(entry.get("type"), dict) else {}
        spent = _hms_minutes(entry.get("spent"))
        slots.append({
            "id": entry["id"], "start": clock(start), "end": clock(end),
            "minutes": spent if spent is not None else max(0, end - start),
            "issue_number": str(task["issue_number"]) if task.get("issue_number") else None,
            "title": task.get("title") or "", "type": kind.get("title") or "",
            "project_code": str(project.get("code") or "") or None, "support": 1 if task.get("support") else 0,
        })
    return slots


def _submitted(row: Dict[str, Any]) -> bool:
    return bool(row.get("submitted")) or str(row.get("workflow_status") or "").lower() in ("submitted", "approved", "billed")


def sync_timesheets(headers: Dict[str, str], base_dir: Optional[str], start: dt.date, end: dt.date,
                    me: Optional[str] = None, today: Optional[dt.date] = None, force_day: Optional[dt.date] = None,
                    now: Optional[dt.datetime] = None) -> Dict[str, Any]:
    """
    Copies your timesheets from `start` to `end`: one list request, then the slots of each day that is new, changed
    (spent time, status or submit time), today or `force_day`. A stored day Timeline no longer lists is removed.
    """
    rows = fetch_timesheet_list(headers, start, end)
    if me and any(_is_me((r.get("employee") or {}).get("name"), me) for r in rows):
        rows = [r for r in rows if _is_me((r.get("employee") or {}).get("name"), me)]
    today = today or _now(now).date()
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        stored = {r[0]: r[1:] for r in conn.execute(
            "SELECT day, id, status, submitted, spent_minutes FROM daylog_timesheets WHERE day BETWEEN ? AND ?",
            (start.isoformat(), end.isoformat()))}
    finally:
        conn.close()
    listed: Dict[str, Dict[str, Any]] = {}
    for r in rows:
        day = str(r.get("timesheet_date") or "")[:10]
        if _DAY.match(day) and isinstance(r.get("id"), int):
            listed.setdefault(day, r)
    wanted = []
    for day, r in listed.items():
        now_row = (r["id"], r.get("workflow_status"), r.get("submitted"), _hms_minutes(r.get("spent_time")))
        if (stored.get(day) != now_row or day == today.isoformat()
                or (force_day is not None and day == force_day.isoformat())):
            wanted.append(day)
    details = {day: fetch_timesheet(headers, listed[day]["id"]) for day in wanted}
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            for day in set(stored) - set(listed):
                conn.execute("DELETE FROM daylog_timesheets WHERE day = ?", (day,))
                conn.execute("DELETE FROM daylog_slots WHERE day = ?", (day,))
            for day, data in details.items():
                r = listed[day]
                conn.execute("INSERT OR REPLACE INTO daylog_timesheets (day, id, status, submitted, spent_minutes, "
                             "read_at) VALUES (?, ?, ?, ?, ?, ?)",
                             (day, r["id"], r.get("workflow_status"), r.get("submitted"),
                              _hms_minutes(r.get("spent_time")), _stamp(now)))
                conn.execute("DELETE FROM daylog_slots WHERE day = ?", (day,))
                for s in parse_slots(data):
                    conn.execute("INSERT OR REPLACE INTO daylog_slots (id, day, start, end, minutes, issue_number, "
                                 "title, type, project_code, support) VALUES (:id, :day, :start, :end, :minutes, "
                                 ":issue_number, :title, :type, :project_code, :support)", {**s, "day": day})
    finally:
        conn.close()
    return {"days": len(listed), "read": len(details), "removed": len(set(stored) - set(listed))}


def sync_prs(dirs: Dict[str, str], base_dir: Optional[str], runner: Callable = release_check._subprocess_runner,
             now: Optional[dt.datetime] = None) -> Dict[str, Any]:
    """Your 40 newest pull requests per repo (`gh pr list --author @me`), kept for their creation time."""
    saved, errors = 0, {}
    for name, path in dirs.items():
        try:
            out = _git(runner, path, "gh", "pr", "list", "--author", "@me", "--state", "all", "--limit", "40",
                       "--json", "number,title,headRefName,createdAt,url", timeout=release_check.GH_TIMEOUT)
            prs = json.loads(out or "[]")
        except (release_check.ReleaseCheckError, ValueError) as exc:
            errors[name] = str(exc)
            continue
        conn = pc._open_planner_db(base_dir, create=True)
        try:
            with conn:
                for pr in prs:
                    at = local_time(pr.get("createdAt"))
                    if at is None or not isinstance(pr.get("number"), int):
                        continue
                    ticket = task_from_branch(pr.get("headRefName")) or release_check.task_id_from_title(pr.get("title"))
                    conn.execute("INSERT OR REPLACE INTO daylog_prs (repo, number, title, branch, created_at, ticket, "
                                 "url) VALUES (?, ?, ?, ?, ?, ?, ?)",
                                 (name, pr["number"], pr.get("title") or "", pr.get("headRefName") or "",
                                  at.isoformat(timespec="seconds"), ticket, pr.get("url")))
                    saved += 1
        finally:
            conn.close()
    return {"prs": saved, "errors": errors}


def _record(base_dir: Optional[str], source: str, now: Optional[dt.datetime], error: Optional[str] = None,
            detail: Optional[str] = None) -> None:
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            if error:  # keep the time of the last good sync
                conn.execute("INSERT INTO daylog_syncs (source, error) VALUES (?, ?) ON CONFLICT(source) DO UPDATE "
                             "SET error = excluded.error", (source, error))
            else:
                conn.execute("INSERT OR REPLACE INTO daylog_syncs (source, synced_at, error, detail) VALUES (?, ?, NULL, ?)",
                             (source, _stamp(now), detail))
    finally:
        conn.close()


def sync(headers: Dict[str, str], config: Dict[str, Any], base_dir: Optional[str] = None,
         repo_dir: Optional[str] = None, pos_dir: Optional[str] = None,
         runner: Callable = release_check._subprocess_runner, home: Optional[str] = None,
         now: Optional[dt.datetime] = None, force_day: Optional[dt.date] = None,
         with_prs: bool = True) -> Dict[str, Any]:
    """
    One sync, one at a time: copy Claude's new session stretches, read your timesheets and the laptop's times of the
    last SYNC_DAYS days, your pull requests, and your Timeline events on every ticket touched in the last TIMELINE_TASK_DAYS days. A
    source that fails is recorded (`daylog_syncs`) and the others still run.
    """
    with _sync_lock:
        opts = settings(config)
        dirs = repo_dirs(config, repo_dir, pos_dir)
        stamp = _now(now)
        today = stamp.date()
        done: Dict[str, Any] = {}
        steps: List[Tuple[str, Callable[[], Any], Callable[[Any], str]]] = [
            ("claude", lambda: import_claude(base_dir, home, project_roots(config, dirs), now),
             lambda r: f"{r['sessions']} sessions copied"),
            ("timesheets", lambda: sync_timesheets(headers, base_dir, today - dt.timedelta(days=SYNC_DAYS), today,
                                                   opts["me"], today, force_day, now),
             lambda r: f"{r['days']} of the last {SYNC_DAYS} days"),
        ]
        steps.append(("laptop", lambda: import_power(base_dir, runner, now), lambda r: f"{r['stretches']} stretches"))
        if with_prs:
            steps.append(("prs", lambda: sync_prs(dirs, base_dir, runner, now), lambda r: f"{r['prs']} pull requests"))
        for source, step, describe in steps:
            try:
                done[source] = step()
                _record(base_dir, source, now, detail=describe(done[source]))
            except Exception as exc:  # one failing source must not stop the others
                done[source] = {"error": str(exc) or exc.__class__.__name__}
                _record(base_dir, source, now, error=done[source]["error"])
        try:
            since = today - dt.timedelta(days=TIMELINE_TASK_DAYS)
            collected = collect(since, today, config, base_dir, dirs, runner, opts)
            latest: Dict[str, dt.date] = {}
            for issue, day in ([(s.get("ticket"), s["day"]) for s in collected["signals"]]
                               + [(s.get("issue_number"), s["day"]) for s in collected["slots"]]):
                if issue and (issue not in latest or day > latest[issue]):
                    latest[issue] = day
            touched = sorted(latest, key=lambda i: latest[i], reverse=True)  # the most recent first
            done["timeline"] = sync_timeline_events(headers, base_dir, opts["me"], touched, now)
            read = done["timeline"]["tasks"]
            _record(base_dir, "timeline", now, error=done["timeline"].get("skipped"),
                    detail=f"{read} ticket{'s' if read != 1 else ''} read" if read else "up to date")
        except Exception as exc:
            done["timeline"] = {"error": str(exc) or exc.__class__.__name__}
            _record(base_dir, "timeline", now, error=done["timeline"]["error"])
        return done


# --------------------------------------------------------------------------- #
# Reading a range of days
# --------------------------------------------------------------------------- #
def _event_text(kind: str, field: Optional[str], old: Optional[str], new: Optional[str]) -> str:
    if kind == "comment":
        return "Comment added"
    if kind == "commit":
        return "Commit linked to the task"
    if kind == "status":
        return f"Status · {_short(old, 30) or '–'} → {_short(new, 30) or '–'}"
    return f"{field or 'Field'} → {_short(new, 40) or '(empty)'}"


def _minute(at: dt.datetime) -> int:
    return at.hour * 60 + at.minute


def _split_days(start_at: dt.datetime, end_at: dt.datetime) -> Iterable[Tuple[dt.date, int, int]]:
    """A span as (day, start minute, end minute) pieces, cut at midnight."""
    day = start_at.date()
    while day <= end_at.date():
        a = _minute(start_at) if day == start_at.date() else 0
        b = _minute(end_at) if day == end_at.date() else 24 * 60
        if b > a or (day == start_at.date() == end_at.date()):
            yield day, a, max(b, a + 1)
        day += dt.timedelta(days=1)


def collect(start: dt.date, end: dt.date, config: Dict[str, Any], base_dir: Optional[str] = None,
            dirs: Optional[Dict[str, str]] = None, runner: Callable = release_check._subprocess_runner,
            opts: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """
    Everything stored or readable for the days `start`..`end`: signals (every event with its day, minutes, ticket,
    how the ticket was found and whether it only manages a ticket: `housekeeping`), timesheets, slots, the latest
    slot type per ticket, entries, repeating entries, fixes, reviews (with a day's target or day off), plan rows,
    rules, the laptop's on-stretches, titles and the sync state. Reads SQLite and local git only.
    """
    opts = opts or settings(config)
    dirs = repo_dirs(config) if dirs is None else dirs
    first, last = start.isoformat(), (end + dt.timedelta(days=1)).isoformat()
    signals: List[Dict[str, Any]] = []
    out: Dict[str, Any] = {"signals": signals, "slots": [], "timesheets": {}, "entries": [], "recurring": [],
                           "fixes": [], "reviews": {}, "titles": {}, "syncs": {}, "errors": {}, "plans": [],
                           "plan_slots": [], "rules": [], "power": [], "slot_types": {}}
    conn = pc._open_planner_db(base_dir, create=False)
    linked: Dict[str, str] = {}
    if conn is not None:
        try:
            me = opts["me"]
            tl_rows = []
            if me:
                tl_rows = conn.execute(
                    "SELECT id, issue_number, occurred_at, kind, field_name, old_value, new_value, url FROM task_events "
                    "WHERE occurred_at >= ? AND occurred_at < ? AND kind != 'created' AND LOWER(TRIM(employee)) = ?",
                    (first, last, me.lower())).fetchall()
            tl_rows += conn.execute(
                "SELECT id, issue_number, occurred_at, kind, field_name, old_value, new_value, url FROM daylog_tl_events "
                "WHERE occurred_at >= ? AND occurred_at < ?", (first, last)).fetchall()
            seen_ids: Set[int] = set()
            for ev_id, issue, at_text, kind, field, old, new, url in tl_rows:
                at = local_time(at_text)
                if at is None or ev_id in seen_ids:
                    continue
                seen_ids.add(ev_id)
                m = _COMMIT_SHA.search(url or "")
                if kind == "commit" and m:
                    linked[m.group(1)] = str(issue)
                signals.append({"key": f"tl:{ev_id}", "src": "timeline", "day": at.date(), "start": _minute(at),
                                "end": None, "ticket": str(issue), "how": "Timeline task", "repo": None,
                                "what": _event_text(kind, field, old, new), "sha": m.group(1) if m else None,
                                "housekeeping": kind not in ("comment", "commit")})
            for issue, title in conn.execute("SELECT issue_number, title FROM watchlist").fetchall():
                out["titles"][str(issue)] = title
            for issue, title in conn.execute("SELECT issue_number, title FROM jira_cards").fetchall():
                out["titles"].setdefault(str(issue), title)
            for issue, title in conn.execute("SELECT issue_number, title FROM daylog_tasks WHERE title IS NOT NULL"):
                out["titles"].setdefault(str(issue), title)
            for ev_id, issue, title, old, new, at_text in conn.execute(
                    "SELECT id, issue_number, title, from_status, to_status, occurred_at FROM jira_events "
                    "WHERE occurred_at >= ? AND occurred_at < ?", (first, last)).fetchall():
                at = local_time(at_text)
                if at:
                    out["titles"].setdefault(str(issue), title)
                    signals.append({"key": f"jira:{ev_id}", "src": "jira", "day": at.date(), "start": _minute(at),
                                    "end": None, "ticket": str(issue), "how": "Jira card", "repo": None,
                                    "what": f"Jira card · {old or 'added'} → {new}", "housekeeping": True})
            workflow_sessions = {}
            for run_id, issue, step, session, started in conn.execute(
                    "SELECT id, issue_number, step, session_id, started_at FROM workflow_runs").fetchall():
                if session:
                    workflow_sessions[session] = str(issue)
                at = local_time(started)
                if at and start <= at.date() <= end:
                    signals.append({"key": f"wf:{run_id}", "src": "workflow", "day": at.date(), "start": _minute(at),
                                    "end": None, "ticket": str(issue), "how": "workflow run", "repo": None,
                                    "what": f"Workflow run started · {step.replace('_', ' ')}", "housekeeping": True})
            known = branch_tickets(dirs, runner) | {str(s["ticket"]) for s in signals if s.get("ticket")}
            for table in ("watchlist", "jira_cards", "daylog_tasks", "daylog_slots", "daylog_prs", "task_events", "daylog_tl_events"):
                column = "ticket" if table == "daylog_prs" else "issue_number"
                known |= {str(r[0]) for r in conn.execute(f"SELECT DISTINCT {column} FROM {table}") if r[0]}
            latest = conn.execute("SELECT data FROM snapshots ORDER BY taken_at DESC LIMIT 1").fetchone()
            if latest:
                try:
                    known |= {str(k) for k in (json.loads(latest[0]).get("tasks") or {})}
                except (ValueError, AttributeError):
                    pass
            for row in conn.execute(
                    "SELECT session_id, seq, started_at, ended_at, project, cwd, branch, prompt_ticket, session_ticket, "
                    "prompts FROM daylog_claude_spans WHERE ended_at >= ? AND started_at < ?", (first, last)).fetchall():
                span = dict(zip(("session_id", "seq", "started_at", "ended_at", "project", "cwd", "branch",
                                 "prompt_ticket", "session_ticket", "prompts"), row))
                if any(fnmatch.fnmatch(span["project"] or "", p) for p in opts["ignore_projects"]):
                    continue
                a, b = local_time(span["started_at"]), local_time(span["ended_at"])
                if a is None or b is None:
                    continue
                ticket, how = resolve_span_ticket(span, workflow_sessions, opts["prompt_tickets"], known)
                what = "Claude session" + (f" on {span['branch']}" if span["branch"] and span["branch"] != "HEAD" else "")
                for day, s_min, e_min in _split_days(a, b):
                    if start <= day <= end:
                        signals.append({"key": f"claude:{span['session_id']}:{span['seq']}", "src": "claude",
                                        "day": day, "start": s_min, "end": e_min, "ticket": ticket, "how": how,
                                        "repo": span["project"], "what": what, "prompts": span["prompts"],
                                        "session": span["session_id"], "branch": span["branch"] or None})
            for repo, number, title, branch, created, ticket, url in conn.execute(
                    "SELECT repo, number, title, branch, created_at, ticket, url FROM daylog_prs "
                    "WHERE created_at >= ? AND created_at < ?", (first, last)).fetchall():
                at = local_time(created)
                if at:
                    signals.append({"key": f"pr:{repo}:{number}", "src": "pr", "day": at.date(), "start": _minute(at),
                                    "end": None, "ticket": ticket, "how": "pull request branch" if ticket else None,
                                    "repo": repo, "what": f"Pull request #{number} opened · {_short(title, 50)}",
                                    "housekeeping": True})
            for row in conn.execute("SELECT day, id, status, submitted, spent_minutes, read_at FROM daylog_timesheets "
                                    "WHERE day BETWEEN ? AND ?", (first, end.isoformat())).fetchall():
                out["timesheets"][row[0]] = dict(zip(("day", "id", "status", "submitted", "spent_minutes", "read_at"), row))
            for row in conn.execute("SELECT id, day, start, end, minutes, issue_number, title, type, project_code, "
                                    "support FROM daylog_slots WHERE day BETWEEN ? AND ? ORDER BY day, start",
                                    (first, end.isoformat())).fetchall():
                slot = dict(zip(("id", "day", "start", "end", "minutes", "issue_number", "title", "type",
                                 "project_code", "support"), row))
                slot["day"] = dt.date.fromisoformat(slot["day"])
                out["slots"].append(slot)
                if slot["issue_number"] and slot["title"]:
                    out["titles"][slot["issue_number"]] = slot["title"]
            for row in conn.execute("SELECT id, day, kind, issue_number, start, end, note FROM daylog_entries "
                                    "WHERE day BETWEEN ? AND ?", (first, end.isoformat())).fetchall():
                out["entries"].append(dict(zip(("id", "day", "kind", "issue_number", "start", "end", "note"), row)))
            for row in conn.execute("SELECT id, kind, issue_number, start, end, note, from_day, until_day "
                                    "FROM daylog_recurring").fetchall():
                out["recurring"].append(dict(zip(("id", "kind", "issue_number", "start", "end", "note", "from_day",
                                                  "until_day"), row)))
            for row in conn.execute("SELECT day, target, action, issue_number, start, end, note, created_at "
                                    "FROM daylog_fixes WHERE day BETWEEN ? AND ?", (first, end.isoformat())).fetchall():
                out["fixes"].append(dict(zip(("day", "target", "action", "issue_number", "start", "end", "note",
                                              "created_at"), row)))
            for day, reviewed_at, note, target, off in conn.execute(
                    "SELECT day, reviewed_at, note, target, off FROM daylog_days WHERE day BETWEEN ? AND ?",
                    (first, end.isoformat())).fetchall():
                out["reviews"][day] = {"reviewed_at": reviewed_at, "note": note or "", "target": target, "off": bool(off)}
            for issue, kind in conn.execute("SELECT issue_number, type FROM daylog_slots WHERE issue_number IS NOT NULL "
                                            "AND type != '' ORDER BY day, start").fetchall():
                out["slot_types"][str(issue)] = kind
            for row in conn.execute("SELECT day, issue_number, minutes, at FROM daylog_plan WHERE day BETWEEN ? AND ?",
                                    (first, end.isoformat())).fetchall():
                out["plans"].append(dict(zip(("day", "issue_number", "minutes", "at"), row)))
            for row in conn.execute("SELECT day, kind, issue_number, start, end FROM daylog_plan_slots "
                                    "WHERE day BETWEEN ? AND ? ORDER BY day, start", (first, end.isoformat())).fetchall():
                out["plan_slots"].append(dict(zip(("day", "kind", "issue_number", "start", "end"), row)))
            for row in conn.execute("SELECT id, field, value, target, created_at FROM daylog_rules ORDER BY id").fetchall():
                out["rules"].append(dict(zip(("id", "field", "value", "target", "created_at"), row)))
            for a_text, b_text in conn.execute("SELECT start, end FROM daylog_power WHERE end >= ? AND start < ? "
                                               "ORDER BY start", (first, last)).fetchall():
                a, b = local_time(a_text), local_time(b_text)
                if a and b:
                    out["power"].append((a, b))
            for source, synced_at, error, detail in conn.execute(
                    "SELECT source, synced_at, error, detail FROM daylog_syncs").fetchall():
                out["syncs"][source] = {"synced_at": synced_at, "error": error, "detail": detail}
        finally:
            conn.close()
    commits, errors = git_commits(config, dirs, start, end, runner, linked)
    out["errors"].update({f"git {name}": text for name, text in errors.items()})
    out["git_repos"] = sorted(dirs)
    for c in commits:
        signals.append({"key": f"git:{c['sha']}", "src": "git", "day": c["at"].date(), "start": _minute(c["at"]),
                        "end": None, "ticket": c["ticket"], "how": c["how"], "repo": c["repo"],
                        "what": f"Commit · {_short(c['subject'], 60)}", "sha": c["sha"], "branch": c["branch"]})
    signals.sort(key=lambda s: (s["day"], s["start"], s["key"]))
    return out


# --------------------------------------------------------------------------- #
# One day: blocks, rows, checks (pure)
# --------------------------------------------------------------------------- #
def key_of(ticket: Optional[str], repo: Optional[str] = None) -> str:
    """The row a block belongs to: a ticket number, a manual kind, or `none:<repo>` for work without a ticket."""
    return ticket if ticket else f"none:{repo or ''}"


def is_ticket(key: Optional[str]) -> bool:
    return bool(key) and str(key).isdigit()


def label_of(key: str) -> str:
    if is_ticket(key):
        return f"#{key}"
    if key == ERASE:
        return "Not work"
    if key.startswith("none:"):
        return f"No ticket · {key[5:]}" if key[5:] else "No ticket"
    return KINDS.get(key, key)


def _union(intervals: Iterable[Tuple[int, int]]) -> List[List[int]]:
    merged: List[List[int]] = []
    for a, b in sorted(intervals):
        if merged and a <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    return merged


def _total(intervals: Iterable[Sequence[int]]) -> int:
    return sum(b - a for a, b in intervals)


def _minus(span: Tuple[int, int], cover: List[List[int]]) -> List[Tuple[int, int]]:
    """The parts of `span` not inside the (merged) `cover`."""
    parts, cursor = [], span[0]
    for a, b in cover:
        if b <= cursor or a >= span[1]:
            continue
        if a > cursor:
            parts.append((cursor, a))
        cursor = max(cursor, b)
    if cursor < span[1]:
        parts.append((cursor, span[1]))
    return parts


def build_blocks(signals: List[Dict[str, Any]], fixes: Dict[str, Dict[str, Any]],
                 entries: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """
    Auto blocks from the (visible) signals of one day, per row key; then your fixes (edit or hide a block); then your
    entries (manual and repeating) as blocks of their own. A housekeeping signal (a Jira move, a status change, a pull
    request) never makes a block: it only widens a block of its ticket that is at most JOIN_MINUTES away.
    """
    groups: Dict[str, List[Tuple[int, int, Dict[str, Any]]]] = {}
    chores: List[Tuple[str, int, int, Dict[str, Any]]] = []
    for s in signals:
        if s.get("hidden"):
            continue
        a, b = (s["start"], s["end"]) if s.get("end") is not None else (s["start"] - LEAD_MINUTES, s["start"] + TAIL_MINUTES)
        key, a, b = key_of(s.get("ticket"), s.get("repo")), max(0, a), min(24 * 60, b)
        if s.get("housekeeping"):
            chores.append((key, a, b, s))
        else:
            groups.setdefault(key, []).append((a, b, s))
    blocks: List[Dict[str, Any]] = []
    for key, items in groups.items():
        current: Optional[Dict[str, Any]] = None
        for a, b, s in sorted(items, key=lambda x: (x[0], x[1])):
            if current and a - current["end"] <= JOIN_MINUTES:
                current["end"] = max(current["end"], b)
                current["signals"].append(s["key"])
                current["measured"] = current["measured"] or s.get("end") is not None
                current["sources"].add(s["src"])
            else:
                current = {"kind": "auto", "ticket": key, "start": a, "end": b, "signals": [s["key"]],
                           "measured": s.get("end") is not None, "sources": {s["src"]}}
                blocks.append(current)
    for key, a, b, s in sorted(chores, key=lambda c: (c[1], c[2])):
        near = [x for x in blocks if x["ticket"] == key and a - x["end"] <= JOIN_MINUTES and x["start"] - b <= JOIN_MINUTES]
        if near:
            x = min(near, key=lambda x: max(0, a - x["end"], x["start"] - b))
            x["start"], x["end"] = min(x["start"], a), max(x["end"], b)
            x["signals"].append(s["key"])
            x["sources"].add(s["src"])
    out = []
    for b in blocks:
        b["key"] = f"a|{b['ticket']}|{b['signals'][0]}"
        b["est"] = not b.pop("measured")
        b["sources"] = sorted(b["sources"])
        b["orig"] = {"start": b["start"], "end": b["end"], "ticket": b["ticket"]}
        fix = fixes.get(f"block:{b['key']}")
        if fix and fix["action"] == "hide":
            continue
        if fix and fix["action"] == "edit":
            b.update(start=minutes_of(fix["start"]), end=minutes_of(fix["end"]),
                     ticket=fix["issue_number"] or b["ticket"], note=fix.get("note") or "", edited=True)
        out.append(b)
    for e in entries:
        out.append({"kind": e["source"], "key": e["key"], "ticket": e["issue_number"] if e["kind"] == "ticket" else e["kind"],
                    "start": minutes_of(e["start"]), "end": minutes_of(e["end"]), "note": e.get("note") or "",
                    "signals": [], "sources": ["manual"], "est": False, "entry": e["key"],
                    "edited": bool(e.get("edited"))})
    return sorted(out, key=lambda b: (b["start"], b["end"], b["key"]))


ENTRY_KINDS = ("manual", "repeating")


def final_blocks(blocks: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """
    Actual work: your entries as they are, and the tracked blocks only where no entry of yours covers them. A block
    cut by an entry keeps its key and gets `whole`, its full span; a block an entry covers completely is left out.
    A "not work" entry (ERASE) covers like any entry and is itself left out.
    """
    cover = _union((b["start"], b["end"]) for b in blocks if b.get("kind") in ENTRY_KINDS)
    if not cover:
        return blocks
    out = []
    for b in blocks:
        if b.get("kind") in ENTRY_KINDS:
            if b["ticket"] != ERASE:
                out.append(b)
            continue
        for a, z in _minus((b["start"], b["end"]), cover):
            out.append(b if (a, z) == (b["start"], b["end"])
                       else {**b, "start": a, "end": z, "whole": {"start": b["start"], "end": b["end"]}})
    return sorted(out, key=lambda b: (b["start"], b["end"], b["key"]))


def entries_for(day: dt.date, entries: List[Dict[str, Any]], recurring: List[Dict[str, Any]],
                fixes: Dict[str, Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Your entries of `day`: the manual ones and each repeating entry that applies (weekdays from its first day),
    with that day's fix (edit or hide) applied to a repeating one."""
    out = [{**e, "key": f"m:{e['id']}", "source": "manual"} for e in entries if str(e["day"]) == day.isoformat()]
    if day.weekday() < 5:
        for r in recurring:
            if r["from_day"] <= day.isoformat() and (not r["until_day"] or day.isoformat() <= r["until_day"]):
                e = {**r, "key": f"r:{r['id']}", "source": "repeating", "day": day.isoformat()}
                fix = fixes.get(f"entry:r:{r['id']}")
                if fix and fix["action"] == "hide":
                    continue
                if fix and fix["action"] == "edit":
                    e.update(start=fix["start"], end=fix["end"], note=fix.get("note") or e["note"], edited=True,
                             issue_number=fix["issue_number"] or e["issue_number"])
                out.append(e)
    return out


def _check(cid: str, level: str, text: str, sub: str = "", issue: Optional[str] = None, **extra: Any) -> Dict[str, Any]:
    return {"id": cid, "level": level, "text": text, "sub": sub, "issue": issue, **extra}


def _round_step(minute: float) -> int:
    return int(round(minute / STEP) * STEP)


# --------------------------------------------------------------------------- #
# One day: its frame, actual work and overlaps (pure)
# --------------------------------------------------------------------------- #
def day_frame(day: dt.date, now_minute: Optional[int], power: Sequence[Tuple[dt.datetime, dt.datetime]],
              pieces: List[Dict[str, Any]], opts: Dict[str, Any]) -> Dict[str, Any]:
    """
    The day's start and end. From the laptop: its on-stretches on `day` (cut at midnight; today up to now), split
    where it was off or asleep AWAY_MINUTES or longer; the longest part is the work day, the others are `extra` (an
    evening session) and the short pauses inside it `away`. A stretch running through midnight says nothing about the
    start (or the end), so your first (last) piece of work is used there. Without laptop times: your first and last
    piece of work, else your working hours. {start, end, source: laptop | activity | hours, on, away, extra}
    """
    lo = dt.datetime.combine(day, dt.time())
    hi = lo + dt.timedelta(days=1)
    stretches = []
    for a, b in power:
        a, b = max(a, lo), min(b, hi)
        if b > a:
            stretches.append((int((a - lo).total_seconds() // 60), int(-(-(b - lo).total_seconds() // 60))))
    if now_minute is not None:
        stretches = [(a, min(b, now_minute)) for a, b in stretches if a < now_minute]
    on = [(a, b) for a, b in _union(stretches) if b - a >= 5]   # not the minute after midnight of last night's session

    def split(spans: List[Tuple[int, int]]) -> List[List[Tuple[int, int]]]:
        groups = [[spans[0]]]
        for a, b in spans[1:]:
            if a - groups[-1][-1][1] >= AWAY_MINUTES:
                groups.append([(a, b)])
            else:
                groups[-1].append((a, b))
        return groups
    work = [(a, b) for a, b in _union((p["start"], p["end"]) for p in pieces if p["ticket"] != "break")]
    if work:  # your work, without an evening session hours after the day
        work = max(split(work), key=_total)
    first = work[0][0] if work else None
    last = work[-1][1] if work else None
    if on:
        groups = split(on)
        main = max(groups, key=_total)
        start, end = main[0][0], main[-1][1]
        if start == 0 and first:
            start = first
        if end >= 24 * 60 and last is not None and now_minute is None:
            end = last
        return {"start": start, "end": max(start, end), "source": "laptop", "on": [list(x) for x in on],
                "away": [[x[1], y[0]] for x, y in zip(main, main[1:])],
                "extra": [[g[0][0], g[-1][1]] for g in groups if g is not main]}
    if first is not None:
        end = max(last, now_minute) if now_minute is not None else last
        return {"start": first, "end": end, "source": "activity", "on": [], "away": [], "extra": []}
    return {"start": opts["work_from"], "end": opts["work_to"], "source": "hours", "on": [], "away": [], "extra": []}


def overlaps(pieces: List[Dict[str, Any]], kept: Set[str]) -> List[Dict[str, Any]]:
    """
    Stretches where two tickets were worked on at once for OVERLAP_MINUTES or longer, joined when they touch. Only
    ticket numbers count: work without a ticket and activities are extra time, so they can't take a ticket's time.
    {id: ov-HH:MM, start, end, tickets, kept (you said: keep both)}
    """
    tickets = [p for p in pieces if is_ticket(p["ticket"])]
    spans = []
    for i, a in enumerate(tickets):
        for b in tickets[i + 1:]:
            lo, hi = max(a["start"], b["start"]), min(a["end"], b["end"])
            if a["ticket"] != b["ticket"] and hi - lo >= OVERLAP_MINUTES:
                spans.append((lo, hi, {a["ticket"], b["ticket"]}))
    merged: List[Dict[str, Any]] = []
    for lo, hi, both in sorted(spans, key=lambda x: (x[0], x[1])):
        if merged and lo <= merged[-1]["end"]:
            merged[-1]["end"] = max(merged[-1]["end"], hi)
            merged[-1]["tickets"] |= both
        else:
            merged.append({"start": lo, "end": hi, "tickets": set(both)})
    for m in merged:
        m["id"] = f"ov-{clock(m['start'])}"
        m["tickets"] = sorted(m["tickets"], key=int)
        m["kept"] = m["id"] in kept
    return merged


def ticket_minutes(pieces: List[Dict[str, Any]], overlap: List[Dict[str, Any]]) -> Dict[str, int]:
    """Actual minutes per ticket: the union of its pieces without the time it overlaps another ticket (that time goes
    to neither ticket until you change it)."""
    cut = _union((o["start"], o["end"]) for o in overlap)
    out = {}
    for ticket in {p["ticket"] for p in pieces if is_ticket(p["ticket"])}:
        own = _union((p["start"], p["end"]) for p in pieces if p["ticket"] == ticket)
        out[ticket] = sum(_total(_minus((a, b), cut)) for a, b in own)
    return out


# --------------------------------------------------------------------------- #
# The plan: the minutes you hand each ticket, laid out in order (pure)
# --------------------------------------------------------------------------- #
def lunch_time(pieces: List[Dict[str, Any]], frame: Dict[str, Any]) -> int:
    """When lunch was: a break you entered, else the longest pause of 15 minutes or more (no work, or the laptop
    asleep) inside LUNCH_WINDOW, else LUNCH_DEFAULT."""
    lo, hi = LUNCH_WINDOW
    breaks = [(p["start"], p["end"]) for p in pieces if p["ticket"] == "break" and p["end"] > lo and p["start"] < hi]
    if breaks:
        return _round_step(min(breaks)[0])
    work = _union((p["start"], p["end"]) for p in pieces if p["ticket"] != "break")
    gaps = [(x[1], y[0]) for x, y in zip(work, work[1:])] + [tuple(x) for x in frame.get("away") or []]
    best = None
    for a, b in gaps:
        a, b = max(a, lo), min(b, hi)
        if b - a >= 15 and (best is None or b - a > best[1] - best[0]):
            best = (a, b)
    return _round_step(best[0]) if best else LUNCH_DEFAULT


def plan_rows(pieces: List[Dict[str, Any]], minutes: Dict[str, int], saved: Dict[str, Dict[str, Any]],
              titles: Dict[str, str], types: Dict[str, str]) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """
    The plan's tickets in the order you first worked on them (a ticket you added without work at its `at`, else
    last): each starts with its actual minutes on 5-minute marks (`default`) until you give it your own (`edited`).
    A ticket with less than MIN_PLAN_MINUTES of work, or one you set to 0, is in the second list (short touches).
    """
    first: Dict[str, int] = {}
    for p in pieces:
        if is_ticket(p["ticket"]):
            first[p["ticket"]] = min(first.get(p["ticket"], p["start"]), p["start"])

    def order(t: str) -> Tuple[int, str]:
        at = first.get(t, (saved.get(t) or {}).get("at"))
        return (at if at is not None else 24 * 60, t)
    rows, short = [], []
    for t in sorted(set(minutes) | set(saved), key=order):
        actual = minutes.get(t, 0)
        default = _round_step(actual) if actual >= MIN_PLAN_MINUTES else 0
        mine = saved.get(t)
        item = {"ticket": t, "title": titles.get(t, ""), "type": types.get(t, ""), "actual": actual,
                "default": default, "minutes": mine["minutes"] if mine else default, "edited": mine is not None,
                "at": first.get(t, mine.get("at") if mine else None)}
        if item["minutes"] > 0:
            rows.append(item)
        elif actual > 0:
            short.append(item)
    return rows, short


def plan_segments(rows: List[Dict[str, Any]], pieces: List[Dict[str, Any]]) -> List[Tuple[str, int]]:
    """
    Each plan row's minutes spread over its stretches of actual work (pieces at most SEGMENT_JOIN apart) in
    proportion to their length; a share under MIN_SLOT joins the ticket's biggest stretch. In time order, touching
    shares of one ticket joined: [(ticket, minutes)].
    """
    parts: List[Tuple[int, str, int]] = []
    for r in rows:
        stretches: List[List[int]] = []
        for a, b in _union((p["start"], p["end"]) for p in pieces if p["ticket"] == r["ticket"]):
            if stretches and a - stretches[-1][1] <= SEGMENT_JOIN:
                stretches[-1][1], stretches[-1][2] = b, stretches[-1][2] + b - a
            else:
                stretches.append([a, b, b - a])
        if not stretches:
            parts.append((r["at"] if r.get("at") is not None else 24 * 60, r["ticket"], r["minutes"]))
            continue
        whole = sum(x[2] for x in stretches)
        shares = [_round_step(r["minutes"] * x[2] / whole) for x in stretches]
        big = max(range(len(stretches)), key=lambda i: stretches[i][2])
        shares = [0 if i != big and share < MIN_SLOT else share for i, share in enumerate(shares)]
        shares[big] = max(0, shares[big] + r["minutes"] - sum(shares))
        parts += [(stretches[i][0], r["ticket"], share) for i, share in enumerate(shares) if share > 0]
    out: List[List[Any]] = []
    for _, ticket, share in sorted(parts, key=lambda x: (x[0], x[1])):
        if out and out[-1][0] == ticket:
            out[-1][1] += share
        else:
            out.append([ticket, share])
    return [(t, m) for t, m in out]


def lay_out(segments: List[Tuple[str, int]], start: int, lunch_at: int, end_by: Optional[int],
            opts: Dict[str, Any]) -> Dict[str, Any]:
    """
    The plan's slots from `start`: each stretch in near-equal chunks of at most MAX_SLOT minutes, opts["break"]
    minutes between slots and lunch on the slot boundary nearest `lunch_at` (a slot is split there when no boundary
    is within LUNCH_REACH). When the plan would end after `end_by` (the laptop went off), breaks shrink to STEP.
    {slots: [{kind: slot | lunch, ticket, start, end, minutes}], end}
    """
    chunks = []
    for ticket, minutes in segments:
        n = max(1, -(-minutes // MAX_SLOT))
        sizes = [_round_step(minutes / n)] * n
        sizes[-1] += minutes - sum(sizes)
        chunks += [[ticket, size] for size in sizes if size > 0]
    if not chunks:
        return {"slots": [], "end": None}

    def build(pause: int) -> Tuple[List[Dict[str, Any]], int]:
        items = [list(c) for c in chunks]
        after = None
        if opts["lunch"]:
            ends, t = [], start
            for _, m in items:
                ends.append(t + m)
                t += m + pause
            near = min(((abs(e - lunch_at), i) for i, e in enumerate(ends[:-1])), default=None)
            if near is None or near[0] > LUNCH_REACH:
                t = start
                for i, (ticket, m) in enumerate(items):
                    cut = _round_step(lunch_at) - t
                    if MIN_SLOT <= cut <= m - MIN_SLOT:
                        items[i:i + 1] = [[ticket, cut], [ticket, m - cut]]
                        near = (0, i)
                        break
                    t += m + pause
            if near is not None and near[0] <= LUNCH_REACH:
                after = near[1]
        slots, t = [], start
        for i, (ticket, m) in enumerate(items):
            slots.append({"kind": "slot", "ticket": ticket, "start": t, "end": t + m, "minutes": m})
            t += m
            if i == after:
                slots.append({"kind": "lunch", "start": t, "end": t + opts["lunch"], "minutes": opts["lunch"]})
                t += opts["lunch"]
            elif i < len(items) - 1:
                t += pause
        return slots, t
    slots, end = build(opts["break"])
    if end_by is not None and end > end_by and opts["break"] > STEP:
        slots, end = build(STEP)
    return {"slots": slots, "end": end}


# --------------------------------------------------------------------------- #
# Checks and the day's state (pure)
# --------------------------------------------------------------------------- #
def build_checks(day: dt.date, today: dt.date, minutes: Dict[str, int], active: bool, slots: List[Dict[str, Any]],
                 timesheet: Optional[Dict[str, Any]], target: int, off: bool, titles: Dict[str, str]) -> List[Dict[str, Any]]:
    """
    The few things worth fixing: a past day with work and no timesheet (`nots`) or a draft (`draft`), less than the
    day's target logged (`short`), and a ticket with CHECK_MINUTES of actual work that isn't in the timesheet
    (`miss:<issue>`; today only once the timesheet has slots). Where and how long a slot is never matters.
    """
    if off:
        return []
    checks = []
    past = day < today
    logged = sum(s["minutes"] for s in slots)
    if past and active:
        if timesheet is None:
            checks.append(_check("nots", "missing", "No timesheet in Timeline for this day"))
        elif not _submitted(timesheet):
            checks.append(_check("draft", "warn", "Timesheet not submitted",
                                 f"Timeline has it as {timesheet.get('status') or 'a draft'}."))
        if timesheet is not None and logged < target - STEP:
            checks.append(_check("short", "warn", f"{duration(logged)} logged of {duration(target)}"))
    if past or slots:
        logged_on = {s["issue_number"] for s in slots if s["issue_number"]}
        for ticket, m in sorted(minutes.items(), key=lambda x: (-x[1], x[0])):
            if m >= CHECK_MINUTES and ticket not in logged_on:
                checks.append(_check(f"miss:{ticket}", "missing", f"#{ticket}: {duration(m)} of work, not in your timesheet",
                                     titles.get(ticket, ""), ticket, minutes=m))
    return checks


def day_status(day: dt.date, today: dt.date, off: bool, active: bool, checks: List[Dict[str, Any]]) -> str:
    """off, today, nothing (the laptop was on, no work, no timesheet), no_timesheet, draft, missed (a ticket with
    work isn't in the timesheet), short (less than the target logged) or ok."""
    if off:
        return "off"
    if day == today:
        return "today"
    if not active:
        return "nothing"
    ids = [c["id"] for c in checks]
    for state, found in (("no_timesheet", "nots" in ids), ("draft", "draft" in ids),
                         ("missed", any(i.startswith("miss:") for i in ids)), ("short", "short" in ids)):
        if found:
            return state
    return "ok"


def _fix_text(fix: Dict[str, Any], signals: Dict[str, Dict[str, Any]], checks: Dict[str, Dict[str, Any]]) -> str:
    target, action = fix["target"], fix["action"]
    kind, _, rest = target.partition(":")
    if kind == "block":
        original = rest.split("|")[1] if rest.count("|") >= 2 else rest
        label = label_of(original)
        if action == "hide":
            return f"Hid a block of {label}"
        moved = f" to {label_of(fix['issue_number'])}" if fix.get("issue_number") and fix["issue_number"] != original else ""
        return f"Changed a block of {label} to {fix['start']}–{fix['end']}{moved}" + (f" · {fix['note']}" if fix.get("note") else "")
    if kind == "event":
        s = signals.get(rest)
        what = f"{clock(s['start'])} {s['what']}" if s else rest
        return f"Hid {what}" if action == "hide" else f"Assigned {what} to {label_of(fix['issue_number'])}"
    if kind == "logged":
        return f"Marked #{rest} as logged in Timeline"
    if kind == "check":
        c = checks.get(rest)
        text = c["text"] if c else rest
        return f"Kept as is: {text} · {fix['note']}" if fix.get("note") else f"Kept as is: {text}"
    if kind == "entry":
        return "Skipped a repeating entry on this day" if action == "hide" else f"Changed a repeating entry to {fix['start']}–{fix['end']}"
    return f"{action} {target}"


def _obsolete(target: str) -> bool:
    """A correction of a check this page no longer has (the old per-period verdicts, "I logged it"): kept in the
    database, left out of the page."""
    if target.startswith("logged:"):
        return True
    if target.startswith("check:"):
        cid = target[6:]
        return not (cid in ("nots", "draft", "short") or cid.startswith(("miss:", "ov-")))
    return False


def _apply_rules(s: Dict[str, Any], rules: List[Dict[str, Any]]) -> None:
    """A remembered rule gives work without a ticket its ticket or activity: by repo or by branch."""
    if s.get("ticket") or s.get("hidden"):
        return
    for r in rules:
        if (r["field"] == "repo" and s.get("repo") == r["value"]) or (r["field"] == "branch" and s.get("branch") == r["value"]):
            s.update(ticket=r["target"], how=f"your rule ({RULE_FIELDS[r['field']].lower()} {r['value']})", rule=r["id"])
            return


def rule_text(r: Dict[str, Any]) -> str:
    return f"{RULE_FIELDS.get(r['field'], r['field'])} {r['value']} is {label_of(r['target'])}"


def day_view(day: dt.date, collected: Dict[str, Any], opts: Dict[str, Any], now: dt.datetime) -> Dict[str, Any]:
    """The whole page for one day, from `collect` output (pure apart from reading `collected`)."""
    today = now.date()
    iso = day.isoformat()
    fixes = {f["target"]: f for f in collected["fixes"] if f["day"] == iso and not _obsolete(f["target"])}
    dismissed = {t.partition(":")[2]: f for t, f in fixes.items() if t.startswith("check:")}
    rules = collected.get("rules") or []
    signals = []
    for s in collected["signals"]:
        if s["day"] != day:
            continue
        s = dict(s)
        fix = fixes.get(f"event:{s['key']}")
        if fix and fix["action"] == "hide":
            s["hidden"] = True
        elif fix and fix["action"] == "assign":
            s.update(ticket=fix["issue_number"], how="assigned by you", assigned=True)
        _apply_rules(s, rules)
        signals.append(s)
    entries = entries_for(day, collected["entries"], collected["recurring"], fixes)
    tracked = build_blocks(signals, fixes, [])
    pieces = final_blocks(build_blocks(signals, fixes, entries))
    slots = [s for s in collected["slots"] if s["day"] == day]
    titles, types = collected["titles"], collected.get("slot_types") or {}
    review = collected["reviews"].get(iso) or {"reviewed_at": None, "note": "", "target": None, "off": False}
    timesheet = collected["timesheets"].get(iso)
    if timesheet:
        timesheet = {**timesheet, "is_submitted": _submitted(timesheet)}
    now_minute = _minute(now) if day == today else None
    frame = day_frame(day, now_minute, collected.get("power") or [], pieces, opts)
    overlap = overlaps(pieces, set(dismissed))
    minutes = ticket_minutes(pieces, overlap)
    active = bool(pieces or slots)
    off_by_you = bool(review.get("off"))
    laptop = (frame["end"] - frame["start"] - _total(frame["away"])) if frame["source"] == "laptop" else None
    off = off_by_you or (not active and (laptop or 0) < 120)   # no work, no timesheet, the laptop barely on
    target = 0 if off else (review["target"] if review.get("target") is not None else opts["target"])
    saved = {p["issue_number"]: p for p in collected.get("plans") or [] if p["day"] == iso}
    by_hand = [] if off else sorted((x for x in collected.get("plan_slots") or [] if x["day"] == iso), key=lambda x: x["start"])
    if by_hand:  # laid out by hand: the slots are the plan, a ticket's minutes are its slots
        laid_slots = [{"kind": x["kind"], "ticket": x["issue_number"], "start": x["start"], "end": x["end"],
                       "minutes": x["end"] - x["start"]} for x in by_hand]
        totals: Dict[str, int] = {}
        for x in laid_slots:
            if x["kind"] == "slot":
                totals[x["ticket"]] = totals.get(x["ticket"], 0) + x["minutes"]
        rows, short = plan_rows(pieces, minutes, {t: {"minutes": totals.get(t, 0), "at": None} for t in set(minutes) | set(totals)},
                                titles, types)
        laid = {"slots": laid_slots, "end": max(x["end"] for x in laid_slots)}
    else:
        rows, short = plan_rows(pieces, minutes, saved, titles, types) if not off else ([], [])
        laid = lay_out(plan_segments(rows, pieces), _round_step(frame["start"]), lunch_time(pieces, frame),
                       None if day >= today else frame["end"], opts)
    for s in laid["slots"]:
        if s["kind"] == "slot":
            s.update(title=titles.get(s["ticket"], ""), type=types.get(s["ticket"], ""))
    planned = sum(r["minutes"] for r in rows)
    all_checks = build_checks(day, today, minutes, active, slots, timesheet, target, off, titles)
    checks = [c for c in all_checks if c["id"] not in dismissed]
    work = _union((p["start"], p["end"]) for p in pieces if p["ticket"] != "break")
    actual = _total(work)

    by_key = {s["key"]: s for s in signals}
    by_check = {c["id"]: c for c in all_checks} | {o["id"]: {"id": o["id"], "text": f"{clock(o['start'])}–{clock(o['end'])} "
                                                       f"{' and '.join(label_of(t) for t in o['tickets'])} at once"} for o in overlap}
    corrections = [{"text": _fix_text(f, by_key, by_check), "at": f["created_at"], "undo": {"fix": t}} for t, f in fixes.items()]
    for e in entries:
        what = label_of(e["issue_number"] if e["kind"] == "ticket" else e["kind"])
        if e["source"] == "manual":
            text = f"Not work {e['start']}–{e['end']}" if e["kind"] == ERASE else f"Your work: {what} {e['start']}–{e['end']}"
            corrections.append({"text": text + (f" · {e['note']}" if e.get("note") else ""), "at": None, "undo": {"entry": e["key"]}})
        else:
            corrections.append({"text": f"Repeats every workday: {what} {e['start']}–{e['end']}" + (f" · {e['note']}" if e.get("note") else ""),
                                "at": None, "undo": {"stop": e["key"]}})
    if by_hand:
        corrections.append({"text": f"Plan laid out by hand ({len(by_hand)} slots)", "at": None, "undo": {"auto": True}})
    else:
        for t, p in saved.items():
            corrections.append({"text": f"Plan: {label_of(t)} {duration(p['minutes']) if p['minutes'] else 'taken out'}",
                                "at": None, "undo": {"plan": t}})
    if off_by_you or review.get("target") is not None:
        corrections.append({"text": "Day off" if off_by_you else f"Day target {duration(review['target'])}",
                            "at": None, "undo": {"day": True}})
    issues = ({p["ticket"] for p in pieces if is_ticket(p["ticket"])} | {s["issue_number"] for s in slots if s["issue_number"]}
              | {s["ticket"] for s in signals if is_ticket(s.get("ticket"))} | {r["ticket"] for r in rows + short})
    return {
        "day": iso, "today": today.isoformat(), "weekend": day.weekday() >= 5,
        "now": clock(now_minute) if now_minute is not None else None,
        "frame": frame, "target": target, "default_target": opts["target"], "off": off, "off_by_you": off_by_you,
        "work": {"from": opts["work_from"], "to": opts["work_to"]},
        "signals": [{k: v for k, v in s.items() if k != "day"} for s in signals],
        "tracked": tracked, "pieces": pieces, "overlaps": overlap,
        "slots": [{k: v for k, v in s.items() if k != "day"} for s in slots],
        "timesheet": timesheet, "timesheet_url": TIMESHEET_URL,
        "totals": {"actual": actual, "tickets": sum(minutes.values()), "extra": max(0, actual - sum(minutes.values())),
                   "logged": sum(s["minutes"] for s in slots), "laptop": laptop},
        "plan": {"rows": rows, "short": short, "slots": laid["slots"], "start": _round_step(frame["start"]),
                 "manual": bool(by_hand), "break": opts["break"],
                 "end": laid["end"], "total": planned, "left": target - planned,
                 "after": max(0, frame["end"] - laid["end"]) if laid["end"] is not None and day < today and frame["source"] == "laptop" else 0},
        "checks": checks, "open": len(checks), "status": day_status(day, today, off, active, checks),
        "dismissed": [{**by_check.get(cid, {"id": cid, "text": cid}), "note": f.get("note")} for cid, f in dismissed.items()],
        "rules": [{**r, "text": rule_text(r)} for r in rules],
        "corrections": corrections, "entries": entries,
        "review": {"note": review.get("note") or "", "reviewed_at": review.get("reviewed_at")},
        "titles": {i: titles[i] for i in issues if i in titles},
        "kinds": [[k, v] for k, v in KINDS.items()],
    }


def daily_log(day: Optional[Any], config: Dict[str, Any], base_dir: Optional[str] = None,
              repo_dir: Optional[str] = None, pos_dir: Optional[str] = None,
              runner: Callable = release_check._subprocess_runner, now: Optional[dt.datetime] = None,
              power: Optional[Callable[[Optional[str]], Any]] = None) -> Dict[str, Any]:
    """The page: the day (default today), the last EARLIER_DAYS days one line each, and the earlier workdays that
    still have open checks. Reads SQLite and local git; `power` (the dashboard passes `refresh_power`) may read the
    laptop's times again first."""
    stamp = _now(now)
    today = stamp.date()
    chosen = parse_day(day) if day else today
    if chosen > today:
        raise ValueError("That day hasn't happened yet.")
    if power is not None:
        power(base_dir)
    opts = settings(config)
    dirs = repo_dirs(config, repo_dir, pos_dir)
    start = min(chosen, today - dt.timedelta(days=EARLIER_DAYS))
    collected = collect(start, today, config, base_dir, dirs, runner, opts)
    view = day_view(chosen, collected, opts, stamp)

    def line(d: dt.date, dv: Dict[str, Any]) -> Dict[str, Any]:
        f = dv["frame"]
        return {"day": d.isoformat(), "status": dv["status"], "open": dv["open"],
                "start": f["start"] if f["source"] == "laptop" else None, "end": f["end"] if f["source"] == "laptop" else None,
                "actual": dv["totals"]["actual"], "logged": dv["totals"]["logged"], "target": dv["target"],
                "missed": sum(1 for c in dv["checks"] if c["id"].startswith("miss:"))}
    earlier, weeks = [], []
    for back in range(0, EARLIER_DAYS + 1):
        d = today - dt.timedelta(days=back)
        dv = view if d == chosen else day_view(d, collected, opts, stamp)
        if d.weekday() < 5 or dv["pieces"] or dv["slots"]:  # a weekend shows only when you worked or logged on it
            weeks.append(line(d, dv))
        if back and dv["open"]:
            earlier.append({"day": d.isoformat(), "open": dv["open"]})
    if chosen < today - dt.timedelta(days=EARLIER_DAYS):
        weeks.append(line(chosen, view))
    view["earlier"] = earlier
    view["weeks"] = weeks
    view["sources"] = {"syncs": collected["syncs"], "errors": collected["errors"], "git_repos": collected["git_repos"],
                       "me": opts["me"], "prompt_tickets": opts["prompt_tickets"]}
    return view


# --------------------------------------------------------------------------- #
# Your corrections (local only)
# --------------------------------------------------------------------------- #
def _times(start: Any, end: Any) -> Tuple[str, str]:
    a, b = minutes_of(start), minutes_of(end)
    if b <= a:
        raise ValueError("The end time must be after the start time.")
    return clock(a), clock(b)


def _kind_issue(kind: Any, issue: Any) -> Tuple[str, Optional[str]]:
    kind = str(kind or "ticket")
    if kind not in KINDS:
        raise ValueError(f"Kind must be one of {', '.join(KINDS)}.")
    return kind, (_issue(issue) if kind == "ticket" else None)


def add_entry(base_dir: Optional[str], day: Any, kind: Any, issue: Any, start: Any, end: Any, note: Any = "",
              repeat: bool = False, now: Optional[dt.datetime] = None) -> str:
    """A manual entry for one day, or (with `repeat`) one that repeats every workday from that day."""
    d = parse_day(day)
    kind, issue = _kind_issue(kind, issue)
    a, b = _times(start, end)
    note = str(note or "").strip()[:300]
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            if repeat:
                cur = conn.execute("INSERT INTO daylog_recurring (kind, issue_number, start, end, note, from_day, "
                                   "created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", (kind, issue, a, b, note, d.isoformat(), _stamp(now)))
                return f"r:{cur.lastrowid}"
            cur = conn.execute("INSERT INTO daylog_entries (day, kind, issue_number, start, end, note, created_at) "
                               "VALUES (?, ?, ?, ?, ?, ?, ?)", (d.isoformat(), kind, issue, a, b, note, _stamp(now)))
            return f"m:{cur.lastrowid}"
    finally:
        conn.close()


def _entry_key(key: Any) -> Tuple[str, int]:
    m = re.match(r"^([mr]):(\d+)$", str(key or ""))
    if not m:
        raise ValueError("Unknown entry.")
    return m.group(1), int(m.group(2))


def update_entry(base_dir: Optional[str], key: Any, day: Any, kind: Any, issue: Any, start: Any, end: Any,
                 note: Any = "", now: Optional[dt.datetime] = None) -> None:
    """Changes a manual entry; for a repeating one only this day's copy changes."""
    d = parse_day(day)
    kind_, issue_ = _kind_issue(kind, issue)
    a, b = _times(start, end)
    note = str(note or "").strip()[:300]
    which, ident = _entry_key(key)
    if which == "r":
        set_fix(base_dir, d, f"entry:r:{ident}", "edit", issue_, a, b, note, now)
        return
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            if not conn.execute("UPDATE daylog_entries SET kind = ?, issue_number = ?, start = ?, end = ?, note = ? "
                                "WHERE id = ?", (kind_, issue_, a, b, note, ident)).rowcount:
                raise LookupError("That entry no longer exists.")
    finally:
        conn.close()


def delete_entry(base_dir: Optional[str], key: Any, day: Any, now: Optional[dt.datetime] = None) -> None:
    """Deletes a manual entry; a repeating one is only skipped on this day."""
    which, ident = _entry_key(key)
    if which == "r":
        set_fix(base_dir, parse_day(day), f"entry:r:{ident}", "hide", now=now)
        return
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            conn.execute("DELETE FROM daylog_entries WHERE id = ?", (ident,))
    finally:
        conn.close()


def stop_repeating(base_dir: Optional[str], key: Any, day: Any) -> None:
    """A repeating entry stops from `day` on (it is deleted when that is its first day)."""
    which, ident = _entry_key(key)
    if which != "r":
        raise ValueError("Only a repeating entry can stop repeating.")
    d = parse_day(day)
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            row = conn.execute("SELECT from_day FROM daylog_recurring WHERE id = ?", (ident,)).fetchone()
            if not row:
                return
            if row[0] >= d.isoformat():
                conn.execute("DELETE FROM daylog_recurring WHERE id = ?", (ident,))
                conn.execute("DELETE FROM daylog_fixes WHERE target = ?", (f"entry:r:{ident}",))
            else:
                conn.execute("UPDATE daylog_recurring SET until_day = ? WHERE id = ?",
                             ((d - dt.timedelta(days=1)).isoformat(), ident))
    finally:
        conn.close()


def _final_value(value: Any, erase: bool = True) -> Tuple[str, Optional[str]]:
    """A value for a stretch of time: a ticket number (with or without #), an activity by its key or its label, or
    (with `erase`) "none" / "not work"."""
    text = str(value or "").strip()
    if text.lstrip("#").strip().isdigit():
        return "ticket", _issue(text.lstrip("#").strip())
    names = {k: k for k in KINDS} | {label.lower(): k for k, label in KINDS.items()}
    if erase:
        names |= {ERASE: ERASE, "not work": ERASE}
    kind = names.get(text.lower())
    if not kind or kind == "ticket":
        raise ValueError(f"Write a ticket number or one of: {', '.join(k for k in KINDS if k != 'ticket')}.")
    return kind, None


def _value_key(value: Any) -> str:
    """A ticket number or an activity's key, for an assigned event or a rule."""
    kind, issue = _final_value(value, erase=False)
    return issue or kind


def _cut_entries(conn: sqlite3.Connection, d: dt.date, a: int, b: int, now: Optional[dt.datetime]) -> None:
    """Takes [a, b) out of your entries of day `d`: a manual entry is shortened or split in two; a repeating one is
    skipped on that day and what is left of it becomes manual entries of that day."""
    day = d.isoformat()

    def insert(kind: str, issue: Optional[str], x: int, y: int, note: Optional[str]) -> None:
        conn.execute("INSERT INTO daylog_entries (day, kind, issue_number, start, end, note, created_at) "
                     "VALUES (?, ?, ?, ?, ?, ?, ?)", (day, kind, issue, clock(x), clock(y), note or "", _stamp(now)))
    for ident, kind, issue, start, end, note in conn.execute(
            "SELECT id, kind, issue_number, start, end, note FROM daylog_entries WHERE day = ?", (day,)).fetchall():
        span = (minutes_of(start), minutes_of(end))
        if span[1] <= a or span[0] >= b:
            continue
        rest = _minus(span, [[a, b]])
        if not rest:
            conn.execute("DELETE FROM daylog_entries WHERE id = ?", (ident,))
            continue
        conn.execute("UPDATE daylog_entries SET start = ?, end = ? WHERE id = ?", (clock(rest[0][0]), clock(rest[0][1]), ident))
        for x, y in rest[1:]:
            insert(kind, issue, x, y, note)
    if d.weekday() >= 5:
        return
    for ident, kind, issue, start, end, note in conn.execute(
            "SELECT id, kind, issue_number, start, end, note FROM daylog_recurring WHERE from_day <= ? "
            "AND (until_day IS NULL OR ? <= until_day)", (day, day)).fetchall():
        fix = conn.execute("SELECT action, issue_number, start, end, note FROM daylog_fixes WHERE day = ? AND target = ?",
                           (day, f"entry:r:{ident}")).fetchone()
        if fix and fix[0] == "hide":
            continue
        if fix and fix[0] == "edit":
            issue, start, end, note = fix[1] or issue, fix[2], fix[3], fix[4] or note
        span = (minutes_of(start), minutes_of(end))
        if span[1] <= a or span[0] >= b:
            continue
        conn.execute("INSERT OR REPLACE INTO daylog_fixes (day, target, action, issue_number, start, end, note, "
                     "created_at) VALUES (?, ?, 'hide', NULL, NULL, NULL, NULL, ?)", (day, f"entry:r:{ident}", _stamp(now)))
        for x, y in _minus(span, [[a, b]]):
            insert(kind, issue, x, y, note)


def set_final(base_dir: Optional[str], day: Any, start: Any, end: Any, value: Any, note: Any = "",
              now: Optional[dt.datetime] = None) -> str:
    """
    The final word on [start, end) of a day (a time log row's Final field): a ticket number or a kind. It replaces
    whatever your entries said about that time and is kept as one manual entry, joined with a manual entry of the
    same value that touches it. Returns the entry's key.
    """
    d = parse_day(day)
    kind, issue = _final_value(value)
    a, b = (minutes_of(x) for x in _times(start, end))
    note = str(note or "").strip()[:300]
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            _cut_entries(conn, d, a, b, now)
            touching = conn.execute("SELECT id, start, end, note FROM daylog_entries WHERE day = ? AND kind = ? "
                                    "AND issue_number IS ? AND (end = ? OR start = ?) ORDER BY start",
                                    (d.isoformat(), kind, issue, clock(a), clock(b))).fetchall()
            for ident, s, e, n in touching:
                a, b = min(a, minutes_of(s)), max(b, minutes_of(e))
                note = note or n or ""
                conn.execute("DELETE FROM daylog_entries WHERE id = ?", (ident,))
            cur = conn.execute("INSERT INTO daylog_entries (day, kind, issue_number, start, end, note, created_at) "
                               "VALUES (?, ?, ?, ?, ?, ?, ?)", (d.isoformat(), kind, issue, clock(a), clock(b), note, _stamp(now)))
            return f"m:{cur.lastrowid}"
    finally:
        conn.close()


def clear_final(base_dir: Optional[str], day: Any, start: Any, end: Any, now: Optional[dt.datetime] = None) -> None:
    """Clears the final word on [start, end): your entries leave that time, so the suggestion counts there again."""
    d = parse_day(day)
    a, b = (minutes_of(x) for x in _times(start, end))
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            _cut_entries(conn, d, a, b, now)
    finally:
        conn.close()


_TARGET = re.compile(r"^(block:a\|\S+|event:\S+|check:\S+|logged:\d+|entry:r:\d+)$")


def set_fix(base_dir: Optional[str], day: Any, target: Any, action: Any, issue: Any = None, start: Any = None,
            end: Any = None, note: Any = "", now: Optional[dt.datetime] = None) -> None:
    """
    One correction of a day (replaces an earlier one of the same thing): edit or hide a block (`block:<key>`), hide an
    event or assign it a ticket (`event:<key>`), "I logged it" (`logged:<issue>`), dismiss or explain a check
    (`check:<id>`), or change or skip one day of a repeating entry (`entry:r:<id>`).
    """
    d = parse_day(day)
    target, action = str(target or ""), str(action or "")
    if not _TARGET.match(target) or action not in FIX_ACTIONS:
        raise ValueError("Unknown correction.")
    kind = target.split(":", 1)[0]
    allowed = {"block": {"edit", "hide"}, "event": {"hide", "assign"}, "logged": {"logged"},
               "check": {"dismiss"}, "entry": {"edit", "hide"}}[kind]
    if action not in allowed:
        raise ValueError(f"A {kind} can't be {action}ed.")
    issue_, a, b = None, None, None
    if action == "assign":
        issue_ = _value_key(issue)
    if action == "edit":
        a, b = _times(start, end)
        issue_ = None if issue in (None, "") or not str(issue).lstrip("#").isdigit() else _issue(issue)
        if kind == "block" and issue not in (None, "") and issue_ is None:
            issue_ = str(issue) if str(issue) in KINDS else None
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            conn.execute("INSERT OR REPLACE INTO daylog_fixes (day, target, action, issue_number, start, end, note, "
                         "created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                         (d.isoformat(), target, action, issue_, a, b, str(note or "").strip()[:300] or None, _stamp(now)))
    finally:
        conn.close()


_EVENT_KEY = re.compile(r"^\S{1,200}$")


def assign_events(base_dir: Optional[str], day: Any, keys: Any, value: Any, now: Optional[dt.datetime] = None) -> int:
    """Gives many events of one day a ticket or an activity at once (a whole Claude session, all work without a
    ticket in a repo). Each is an ordinary `event:<key>` fix, so each can be undone on its own."""
    d = parse_day(day)
    keys = [str(k) for k in (keys or [])]
    if not keys or len(keys) > 500 or not all(_EVENT_KEY.match(k) for k in keys):
        raise ValueError("Pick the events to assign.")
    target = _value_key(value)
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            for key in dict.fromkeys(keys):
                conn.execute("INSERT OR REPLACE INTO daylog_fixes (day, target, action, issue_number, start, end, note, "
                             "created_at) VALUES (?, ?, 'assign', ?, NULL, NULL, NULL, ?)",
                             (d.isoformat(), f"event:{key}", target, _stamp(now)))
    finally:
        conn.close()
    return len(keys)


def add_rule(base_dir: Optional[str], field: Any, value: Any, target: Any, now: Optional[dt.datetime] = None) -> None:
    """Remembers that work without a ticket in a repo (or on a branch) is a ticket or an activity, from now on and on
    every day shown (a rule for the same repo or branch replaces the old one)."""
    field, value = str(field or ""), str(value or "").strip()
    if field not in RULE_FIELDS or not value or len(value) > 200:
        raise ValueError("A rule needs a repo or a branch.")
    target = _value_key(target)
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            conn.execute("INSERT INTO daylog_rules (field, value, target, created_at) VALUES (?, ?, ?, ?) "
                         "ON CONFLICT(field, value) DO UPDATE SET target = excluded.target, created_at = excluded.created_at",
                         (field, value, target, _stamp(now)))
    finally:
        conn.close()


def delete_rule(base_dir: Optional[str], rule_id: Any) -> None:
    try:
        ident = int(rule_id)
    except (TypeError, ValueError):
        raise ValueError("Unknown rule.")
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            conn.execute("DELETE FROM daylog_rules WHERE id = ?", (ident,))
    finally:
        conn.close()


def _plan_minutes(value: Any) -> int:
    try:
        minutes = int(round(float(value)))
    except (TypeError, ValueError):
        raise ValueError("Minutes must be a number.")
    if not 0 <= minutes <= 16 * 60:
        raise ValueError("Minutes must be between 0 and 16 hours.")
    return _round_step(minutes)


def set_plan(base_dir: Optional[str], day: Any, issue: Any, minutes: Any, at: Any = None,
             now: Optional[dt.datetime] = None) -> None:
    """Your minutes for a ticket in a day's plan (0 takes it out). `at` (HH:MM) places a ticket without work."""
    d, issue, minutes = parse_day(day), _issue(issue), _plan_minutes(minutes)
    at_minute = minutes_of(at) if at not in (None, "") else None
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            conn.execute("INSERT INTO daylog_plan (day, issue_number, minutes, at, updated_at) VALUES (?, ?, ?, ?, ?) "
                         "ON CONFLICT(day, issue_number) DO UPDATE SET minutes = excluded.minutes, "
                         "at = COALESCE(excluded.at, at), updated_at = excluded.updated_at",
                         (d.isoformat(), issue, minutes, at_minute, _stamp(now)))
    finally:
        conn.close()


def reset_plan(base_dir: Optional[str], day: Any, issue: Any = None) -> None:
    """Back to the plan's own minutes: for one ticket, or (without `issue`) for the whole day, layout included."""
    d = parse_day(day)
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            if issue in (None, ""):
                conn.execute("DELETE FROM daylog_plan WHERE day = ?", (d.isoformat(),))
                conn.execute("DELETE FROM daylog_plan_slots WHERE day = ?", (d.isoformat(),))
            else:
                conn.execute("DELETE FROM daylog_plan WHERE day = ? AND issue_number = ?", (d.isoformat(), _issue(issue)))
    finally:
        conn.close()


def _slot_minute(value: Any) -> int:
    """A plan slot's time: minutes after midnight or "HH:MM", on a 5-minute mark."""
    try:
        minute = minutes_of(value) if isinstance(value, str) and ":" in value else int(round(float(value)))
    except (TypeError, ValueError):
        raise ValueError("A slot's time must be minutes or HH:MM.")
    if not 0 <= minute <= 24 * 60:
        raise ValueError("A slot must be inside the day.")
    return min(24 * 60, _round_step(minute))


def set_plan_slots(base_dir: Optional[str], day: Any, slots: Any, out: Any = None) -> None:
    """
    A day's plan laid out by hand: the slots (a ticket's, or lunch) replace the automatic layout, and each ticket's
    minutes in `daylog_plan` become its slots' total (tickets in `out` get 0: taken out), so Auto layout lays out the
    same minutes again. An empty list goes back to the automatic layout of your actual time. Slots may not overlap.
    """
    d = parse_day(day)
    if not isinstance(slots, list) or len(slots) > 80:
        raise ValueError("Send the plan's slots as a list (at most 80).")
    items = []
    for x in slots:
        if not isinstance(x, dict) or x.get("kind", "slot") not in ("slot", "lunch"):
            raise ValueError("A slot is a ticket's or lunch.")
        a, b = _slot_minute(x.get("start")), _slot_minute(x.get("end"))
        if b <= a:
            raise ValueError("A slot must end after it starts.")
        kind = x.get("kind", "slot")
        items.append((a, b, kind, _issue(x.get("ticket")) if kind == "slot" else None))
    items.sort()
    if any(y[0] < x[1] for x, y in zip(items, items[1:])):
        raise ValueError("Two slots of the plan overlap.")
    totals: Dict[str, int] = {}
    for a, b, kind, ticket in items:
        if ticket:
            totals[ticket] = totals.get(ticket, 0) + b - a
    gone = [_issue(t) for t in (out or []) if str(t).lstrip("#").isdigit()]
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            conn.execute("DELETE FROM daylog_plan_slots WHERE day = ?", (d.isoformat(),))
            conn.execute("DELETE FROM daylog_plan WHERE day = ?", (d.isoformat(),))
            if not items:
                return
            for seq, (a, b, kind, ticket) in enumerate(items):
                conn.execute("INSERT INTO daylog_plan_slots (day, seq, kind, issue_number, start, end) VALUES (?, ?, ?, ?, ?, ?)",
                             (d.isoformat(), seq, kind, ticket, a, b))
            for ticket, minutes in {**{t: 0 for t in gone}, **totals}.items():
                conn.execute("INSERT INTO daylog_plan (day, issue_number, minutes, at, updated_at) VALUES (?, ?, ?, NULL, ?)",
                             (d.isoformat(), ticket, minutes, _stamp(None)))
    finally:
        conn.close()


def clear_plan_slots(base_dir: Optional[str], day: Any) -> None:
    """Back to the automatic layout, keeping each ticket's minutes."""
    d = parse_day(day)
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            conn.execute("DELETE FROM daylog_plan_slots WHERE day = ?", (d.isoformat(),))
    finally:
        conn.close()


_UNSET = object()


def set_day(base_dir: Optional[str], day: Any, target: Any = _UNSET, off: Any = _UNSET) -> None:
    """A day's own target in minutes (None: back to the default) and/or whether it is a day off."""
    d = parse_day(day)
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            conn.execute("INSERT OR IGNORE INTO daylog_days (day) VALUES (?)", (d.isoformat(),))
            if target is not _UNSET:
                value = None if target in (None, "") else _plan_minutes(target)
                conn.execute("UPDATE daylog_days SET target = ? WHERE day = ?", (value, d.isoformat()))
            if off is not _UNSET:
                conn.execute("UPDATE daylog_days SET off = ? WHERE day = ?", (1 if off else None, d.isoformat()))
    finally:
        conn.close()


def remove_fix(base_dir: Optional[str], day: Any, target: Any) -> None:
    d = parse_day(day)
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            conn.execute("DELETE FROM daylog_fixes WHERE day = ? AND target = ?", (d.isoformat(), str(target or "")))
    finally:
        conn.close()


def set_review(base_dir: Optional[str], day: Any, reviewed: Optional[bool] = None, note: Optional[str] = None,
               now: Optional[dt.datetime] = None) -> None:
    """Marks a day reviewed (or not) and/or saves its note; what isn't passed stays."""
    d = parse_day(day)
    conn = pc._open_planner_db(base_dir, create=True)
    try:
        with conn:
            conn.execute("INSERT OR IGNORE INTO daylog_days (day) VALUES (?)", (d.isoformat(),))
            if reviewed is not None:
                conn.execute("UPDATE daylog_days SET reviewed_at = ? WHERE day = ?",
                             (_stamp(now) if reviewed else None, d.isoformat()))
            if note is not None:
                conn.execute("UPDATE daylog_days SET note = ? WHERE day = ?", (str(note)[:4000], d.isoformat()))
    finally:
        conn.close()
