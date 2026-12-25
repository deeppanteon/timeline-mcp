"""The Daily Log (daily_log.py): Claude session import, ticket matching, git, timesheets, the laptop's times, blocks,
actual work, overlaps, the plan, checks, corrections and its endpoints. No network: Timeline calls are faked, git runs
against temporary repositories and the system journal is a fake runner."""
import datetime as dt
import json
import os
import subprocess

import pytest
from starlette.testclient import TestClient

import daily_log as dl
import dashboard
import panteon_client as pc

DAY = dt.date(2026, 12, 21)      # a Monday
NOW = dt.datetime(2026, 12, 23, 17, 40)
OPTS = {"work_from": 540, "work_to": 1050, "target": 480, "lunch": 30, "break": 10, "prompt_tickets": True,
        "ignore_projects": set(), "me": "Me"}


@pytest.fixture(autouse=True)
def no_checkouts(monkeypatch, tmp_path):
    # Never read the developer's real checkouts or Claude logs.
    monkeypatch.setenv("DUELL_ADMIN_DIR", str(tmp_path / "no-admin"))
    monkeypatch.setenv("DUELL_POS_DIR", str(tmp_path / "no-pos"))
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path / "no-claude"))


def _line(ts, kind="assistant", text=None, branch="6110-fix", cwd="/w/duell-admin", **extra):
    entry = {"type": kind, "timestamp": ts, "cwd": cwd, "gitBranch": branch, "sessionId": "s1", **extra}
    if text is not None:
        entry["message"] = {"content": text}
    return json.dumps(entry)


def _sig(key, start, ticket=None, end=None, src="git", repo="duell-admin", what="x", **extra):
    return {"key": key, "src": src, "day": DAY, "start": start, "end": end, "ticket": ticket, "how": None,
            "repo": repo, "what": what, "housekeeping": src in dl.HOUSEKEEPING_SOURCES, **extra}


class TestSettings:
    def test_defaults(self):
        s = dl.settings({"me": " Me "})
        assert (s["work_from"], s["work_to"], s["target"], s["prompt_tickets"], s["me"]) == (540, 1050, 480, True, "Me")
        assert (s["lunch"], s["break"]) == (30, 10)

    def test_custom_and_invalid(self):
        s = dl.settings({"daily_log": {"work_hours": "08:00-16:00", "target_hours": 8, "prompt_tickets": False,
                                       "ignore_projects": ["scratch-*"]}})
        assert (s["work_from"], s["work_to"], s["target"], s["prompt_tickets"]) == (480, 960, 480, False)
        assert s["ignore_projects"] == {"scratch-*"}
        with pytest.raises(ValueError):
            dl.settings({"daily_log": {"work_hours": "17:00-09:00"}})
        with pytest.raises(ValueError):
            dl.settings({"daily_log": {"work_hours": "nine to five"}})
        with pytest.raises(ValueError):
            dl.settings({"daily_log": {"lunch_minutes": "half an hour"}})


class TestClaudeSessions:
    def test_prompts_tickets_and_tool_results(self):
        lines = [
            _line("2026-12-21T04:00:00Z", "user", "Look at #6110 and https://timeline.panteon.no/tasks#/list/1/edit/5186"),
            _line("2026-12-21T04:01:00Z", "user", [{"type": "tool_result", "content": "#9999"}]),
            _line("2026-12-21T04:02:00Z", "user", "<command-name>/clear</command-name> #7777"),
            _line("2026-12-21T04:03:00Z", "progress"),
            "not json",
        ]
        points = dl.read_session(lines)
        assert len(points) == 3
        assert points[0]["prompt"] and points[0]["tickets"] == ["6110", "5186"]
        assert not points[1]["prompt"] and not points[2]["prompt"]

    def test_stretches_split_on_pause_and_branch(self):
        lines = [_line("2026-12-21T04:00:00Z", "user", "go"), _line("2026-12-21T04:10:00Z"),
                 _line("2026-12-21T04:40:00Z"),                       # 30 min pause: new stretch
                 _line("2026-12-21T04:45:00Z", branch="master")]       # branch change: new stretch
        stretches = dl.session_stretches(dl.read_session(lines))
        assert len(stretches) == 3
        assert stretches[0]["prompts"] == 1
        assert stretches[0]["ended_at"] - stretches[0]["started_at"] == dt.timedelta(minutes=10)
        assert stretches[1]["ended_at"] - stretches[1]["started_at"] == dt.timedelta(minutes=1)  # a lone line
        assert stretches[2]["branch"] == "master"

    def test_import_once_and_again_when_changed(self, tmp_path):
        home = tmp_path / "claude"
        folder = home / "projects" / "-w-duell-admin"
        folder.mkdir(parents=True)
        log = folder / "abc.jsonl"
        log.write_text("\n".join([_line("2026-12-21T04:00:00Z", "user", "about #6110"), _line("2026-12-21T04:05:00Z")]))
        roots = [("/w/duell-admin", "duell-admin")]
        assert dl.import_claude(str(tmp_path), str(home), roots)["imported"] == 1
        assert dl.import_claude(str(tmp_path), str(home), roots)["imported"] == 0
        with open(log, "a") as fh:
            fh.write("\n" + _line("2026-12-21T05:00:00Z"))
        assert dl.import_claude(str(tmp_path), str(home), roots)["spans"] == 2
        conn = pc._open_planner_db(str(tmp_path), create=False)
        rows = conn.execute("SELECT seq, project, branch, prompt_ticket FROM daylog_claude_spans ORDER BY seq").fetchall()
        conn.close()
        assert rows == [(0, "duell-admin", "6110-fix", "6110"), (1, "duell-admin", "6110-fix", None)]
        log.unlink()  # Claude deletes old logs: the copy stays
        dl.import_claude(str(tmp_path), str(home), roots)
        conn = pc._open_planner_db(str(tmp_path), create=False)
        assert conn.execute("SELECT COUNT(*) FROM daylog_claude_spans").fetchone()[0] == 2
        conn.close()

    def test_ticket_resolution_order(self):
        span = {"session_id": "s", "branch": "6110-fix", "cwd": "/w/duell-admin-5186", "prompt_ticket": "4542"}
        assert dl.resolve_span_ticket(span, {"s": "1234"}) == ("1234", "workflow run")
        assert dl.resolve_span_ticket(span, {}) == ("6110", "branch")
        assert dl.resolve_span_ticket({**span, "branch": "v4-release"}, {}, known={"5186"}) == ("5186", "folder")
        prompt_only = {"session_id": "s", "branch": "master", "cwd": "/w/x", "prompt_ticket": "113,4542", "session_ticket": None}
        assert dl.resolve_span_ticket(prompt_only, {}, known={"4542"}) == ("4542", "your prompt")
        assert dl.resolve_span_ticket(prompt_only, {}, known={"9"}) == (None, None)
        assert dl.resolve_span_ticket(prompt_only, {}, use_prompts=False) == (None, None)
        # A date in a scratch folder's name is not a ticket.
        assert dl.resolve_span_ticket({"session_id": "s", "branch": "HEAD", "cwd": "/t/scratch-2026-12-23"}, {}, known={"6110"}) == (None, None)


def _git(path, *args, env=None):
    subprocess.run(["git", *args], cwd=path, check=True, capture_output=True, env={**os.environ, **(env or {})})


def _commit(path, message, when, email="me@example.com"):
    stamp = f"{when}+05:30"
    env = {"GIT_AUTHOR_DATE": stamp, "GIT_COMMITTER_DATE": stamp, "GIT_AUTHOR_EMAIL": email, "GIT_AUTHOR_NAME": "X",
           "GIT_COMMITTER_EMAIL": email, "GIT_COMMITTER_NAME": "X"}
    with open(os.path.join(path, "f.txt"), "a") as fh:
        fh.write(message + "\n")
    _git(path, "add", ".", env=env)
    _git(path, "commit", "-q", "-m", message, env=env)


class TestGit:
    def test_commits_tickets_and_window(self, tmp_path):
        repo = str(tmp_path / "repo")
        os.makedirs(repo)
        _git(repo, "init", "-q", "-b", "master")
        _commit(repo, "base", "2026-12-01T10:00:00")
        _commit(repo, "TL #5186 fix the report", "2026-12-21T10:00:00")
        _commit(repo, "tidy up", "2026-12-21T11:00:00")
        _commit(repo, "someone else", "2026-12-21T11:30:00", email="other@example.com")
        _git(repo, "checkout", "-q", "-b", "6110-rounding")
        _commit(repo, "round lines", "2026-12-21T12:00:00")
        _commit(repo, "linked in timeline", "2026-12-21T13:00:00")
        sha = subprocess.run(["git", "rev-parse", "HEAD"], cwd=repo, capture_output=True, text=True).stdout.strip()
        config = {"git_authors": ["me@example.com"], "repos": {}}
        commits, errors = dl.git_commits(config, {"duell-admin": repo}, DAY, DAY, linked={sha: "4242"})
        assert errors == {}
        got = {c["subject"]: (c["ticket"], c["how"]) for c in commits}
        assert got == {"TL #5186 fix the report": ("5186", "TL # in the message"), "tidy up": (None, None),
                       "round lines": ("6110", "branch"), "linked in timeline": ("4242", "Timeline commit link")}
        assert {c["at"].date() for c in commits} == {DAY}

    def test_missing_email_is_an_error_not_a_crash(self, tmp_path):
        repo = str(tmp_path / "repo")
        os.makedirs(repo)
        _git(repo, "init", "-q")
        runner = lambda args, cwd, timeout: (1, "", "") if args[:3] == ["git", "config", "user.email"] else (0, "", "")
        commits, errors = dl.git_commits({"repos": {}}, {"duell-admin": repo}, DAY, DAY, runner)
        assert commits == [] and "duell-admin" in errors


class _Resp:
    def __init__(self, data):
        self.data = data

    def json(self):
        return self.data


def _sheet(day, ident, spent="02:00:00", status="submitted", entries=()):
    return {"id": ident, "timesheet_date": day, "spent_time": spent, "workflow_status": status, "submitted": "x",
            "employee": {"name": "Me"}, "time_entries": list(entries)}


def _entry(ident, start, end, issue, spent=None):
    return {"id": ident, "fromTime": start, "toTime": end, "spent": spent or "01:00:00.00000",
            "task": {"issue_number": issue, "title": f"Task {issue}", "support": 0}, "project": {"code": 15033},
            "type": {"title": "Feature"}, "description": "never stored"}


class TestTimesheets:
    def test_parse_slots_keeps_no_description(self):
        slots = dl.parse_slots(_sheet("2026-12-21", 1, entries=[_entry(7, "09:30:00", "10:55:00", 5916, "01:25:00.00000")]))
        assert slots == [{"id": 7, "start": "09:30", "end": "10:55", "minutes": 85, "issue_number": "5916",
                          "title": "Task 5916", "type": "Feature", "project_code": "15033", "support": 0}]

    def test_sync_reads_changed_days_and_drops_removed(self, tmp_path, monkeypatch):
        listing = [_sheet("2026-12-21", 1), _sheet("2026-12-22", 2)]
        details = {1: _sheet("2026-12-21", 1, entries=[_entry(10, "09:00", "11:00", 6110)]),
                   2: _sheet("2026-12-22", 2, entries=[_entry(20, "13:00", "14:00", 5186)])}
        calls = []

        def fake_get(url, headers, context=""):
            calls.append(url)
            if "/api/timesheets?" in url:
                return _Resp({"data": listing, "meta": {"last_page": 1}})
            return _Resp({"data": details[int(url.rsplit("/", 1)[1])]})
        monkeypatch.setattr(pc, "_api_get", fake_get)
        base = str(tmp_path)
        first = dl.sync_timesheets({}, base, dt.date(2026, 12, 9), dt.date(2026, 12, 23), "Me", today=dt.date(2026, 12, 23))
        assert first == {"days": 2, "read": 2, "removed": 0}
        calls.clear()
        again = dl.sync_timesheets({}, base, dt.date(2026, 12, 9), dt.date(2026, 12, 23), "Me", today=dt.date(2026, 12, 23))
        assert again["read"] == 0 and len(calls) == 1  # nothing changed: only the list
        listing[:] = [_sheet("2026-12-21", 1, spent="03:00:00")]
        third = dl.sync_timesheets({}, base, dt.date(2026, 12, 9), dt.date(2026, 12, 23), "Me", today=dt.date(2026, 12, 23))
        assert third == {"days": 1, "read": 1, "removed": 1}
        conn = pc._open_planner_db(base, create=False)
        assert conn.execute("SELECT day, issue_number FROM daylog_slots").fetchall() == [("2026-12-21", "6110")]
        conn.close()


class TestBlocks:
    def test_points_estimate_and_join(self):
        blocks = dl.build_blocks([_sig("a", 600, "6110"), _sig("b", 620, "6110"), _sig("c", 700, "6110")], {}, [])
        assert [(b["start"], b["end"], b["est"]) for b in blocks] == [(590, 625, True), (690, 705, True)]

    def test_span_measured_and_none_grouped_by_repo(self):
        blocks = dl.build_blocks([_sig("s", 540, "6110", end=600, src="claude"), _sig("g", 610, "6110"),
                                  _sig("n", 700, None, repo="duell-pos")], {}, [])
        assert [(b["ticket"], b["start"], b["end"], b["est"]) for b in blocks] == [
            ("6110", 540, 615, False), ("none:duell-pos", 690, 705, True)]

    def test_housekeeping_only_widens_a_block_of_its_ticket(self):
        signals = [_sig("s", 540, "6110", end=570, src="claude"),
                   _sig("j", 590, "6110", src="jira"),        # 20 minutes after the session: widens it
                   _sig("k", 600, "5186", src="jira"),        # a card moved, no work on it: no block
                   _sig("p", 900, "6110", src="pr")]          # far from any work on 6110: no block
        blocks = dl.build_blocks(signals, {}, [])
        assert [(b["ticket"], b["start"], b["end"], b["signals"]) for b in blocks] == [("6110", 540, 595, ["s", "j"])]

    def test_fixes_and_entries(self):
        blocks = dl.build_blocks([_sig("a", 600, "6110"), _sig("z", 900, "5186")], {}, [])
        key_a, key_z = blocks[0]["key"], blocks[1]["key"]
        fixes = {f"block:{key_a}": {"action": "edit", "start": "09:00", "end": "10:30", "issue_number": "4542", "note": "n"},
                 f"block:{key_z}": {"action": "hide"}}
        entry = {"key": "m:1", "source": "manual", "kind": "meeting", "issue_number": None, "start": "13:00", "end": "13:30"}
        blocks = dl.build_blocks([_sig("a", 600, "6110"), _sig("z", 900, "5186")], fixes, [entry])
        assert [(b["ticket"], b["start"], b["end"], b.get("edited")) for b in blocks] == [
            ("4542", 540, 630, True), ("meeting", 780, 810, False)]

    def test_actual_work_follows_your_entries_and_not_work(self):
        blocks = dl.build_blocks([_sig("c", 540, "6402", end=660, src="claude")], {}, [
            {"key": "m:1", "source": "manual", "kind": "ticket", "issue_number": "6110", "start": "10:00", "end": "10:30"},
            {"key": "m:2", "source": "manual", "kind": dl.ERASE, "issue_number": None, "start": "10:30", "end": "10:45"}])
        pieces = dl.final_blocks(blocks)
        assert [(p["ticket"], p["start"], p["end"]) for p in pieces] == [("6402", 540, 600), ("6110", 600, 630), ("6402", 645, 660)]
        assert pieces[0]["whole"] == {"start": 540, "end": 660}


def _dt(day, hh, mm=0):
    return dt.datetime.combine(day, dt.time(hh, mm))


class TestPower:
    def test_boots_minus_sleep(self):
        boots = [(_dt(DAY, 9), _dt(DAY, 18))]
        sleeps = [(_dt(DAY, 12), "sleep"), (_dt(DAY, 12, 30), "wake")]
        assert dl.power_stretches(boots, sleeps, _dt(DAY, 0)) == [(_dt(DAY, 9), _dt(DAY, 12)), (_dt(DAY, 12, 30), _dt(DAY, 18))]
        # woke up at 09:32 from a sleep that started before the window: on from then
        boots = [(_dt(dt.date(2026, 12, 18), 19), _dt(DAY, 19))]
        assert dl.power_stretches(boots, [(_dt(DAY, 9, 32), "wake")], _dt(DAY, 0)) == [(_dt(DAY, 9, 32), _dt(DAY, 19))]

    def test_boots_from_json_or_table(self):
        stamp = int(_dt(DAY, 9, 38).timestamp() * 1_000_000)
        out = json.dumps([{"index": 0, "boot_id": "x", "first_entry": stamp, "last_entry": stamp + 3_600_000_000}])
        assert dl._boots(out) == [(_dt(DAY, 9, 38), _dt(DAY, 10, 38))]
        table = "  -1 2690286c Mon 2026-12-21 09:38:06 IST Mon 2026-12-21 18:54:24 IST\n"
        assert dl._boots(table) == [(dt.datetime(2026, 12, 21, 9, 38, 6), dt.datetime(2026, 12, 21, 18, 54, 24))]

    def runner(self, calls, fail=False):
        def run(args, cwd, timeout):
            calls.append(args)
            if fail:
                return 1, "", "No journal files were found."
            if "--list-boots" in args:
                first = int(_dt(DAY, 9, 40).timestamp() * 1_000_000)
                return 0, json.dumps([{"first_entry": first, "last_entry": first + 9 * 3_600_000_000}]), ""
            lines = [{"__REALTIME_TIMESTAMP": str(int(_dt(DAY, h, m).timestamp() * 1_000_000)), "MESSAGE": msg}
                     for h, m, msg in ((13, 0, "Performing sleep operation 'suspend'..."),
                                       (13, 40, "System returned from sleep operation 'suspend'."),
                                       (13, 41, "Successfully thawed unit 'user.slice'."))]
            return 0, "\n".join(json.dumps(x) for x in lines), ""
        return run

    def test_read_import_and_refresh(self, tmp_path):
        base, calls = str(tmp_path), []
        assert dl.read_power(self.runner(calls), DAY) == [(_dt(DAY, 9, 40), _dt(DAY, 13)), (_dt(DAY, 13, 40), _dt(DAY, 18, 40))]
        assert all(a[0] == "journalctl" and "--no-pager" in a for a in calls)
        now = _dt(DAY, 19)
        dl.refresh_power(base, self.runner(calls), now)
        collected = dl.collect(DAY, DAY, {"repos": {}}, base, {}, opts=OPTS)
        assert collected["power"] == [(_dt(DAY, 9, 40), _dt(DAY, 13)), (_dt(DAY, 13, 40), _dt(DAY, 18, 40))]
        assert collected["syncs"]["laptop"]["detail"] == "2 stretches"
        calls.clear()
        dl.refresh_power(base, self.runner(calls), now + dt.timedelta(minutes=5))   # read 5 minutes ago: not again
        assert calls == []
        dl.refresh_power(base, self.runner(calls, fail=True), now + dt.timedelta(minutes=30))
        syncs = dl.collect(DAY, DAY, {"repos": {}}, base, {}, opts=OPTS)["syncs"]["laptop"]
        assert "No journal files" in syncs["error"] and syncs["synced_at"]   # the last good read stays


class TestFrame:
    def frame(self, power, pieces=(), now_minute=None, day=DAY):
        return dl.day_frame(day, now_minute, power, list(pieces), OPTS)

    def test_laptop_start_end_away_and_evening(self):
        power = [(_dt(DAY, 9, 44), _dt(DAY, 12, 50)), (_dt(DAY, 13, 20), dt.datetime(2026, 12, 21, 18, 56, 30)), (_dt(DAY, 22, 59), _dt(DAY, 23, 59))]
        f = self.frame(power)
        assert (dl.clock(f["start"]), dl.clock(f["end"]), f["source"]) == ("09:44", "18:57", "laptop")
        assert f["away"] == [[770, 800]] and f["extra"] == [[1379, 1439]]

    def test_on_through_midnight_uses_your_first_work(self):
        power = [(_dt(dt.date(2026, 12, 20), 20), _dt(DAY, 18))]
        f = self.frame(power, [{"ticket": "6110", "start": 575, "end": 600}])
        assert (f["start"], f["end"]) == (575, 1080)

    def test_today_ends_now_and_fallbacks(self):
        f = self.frame([(_dt(DAY, 9, 40), _dt(DAY, 15))], now_minute=13 * 60)
        assert (f["start"], f["end"]) == (580, 780)
        pieces = [{"ticket": "6110", "start": 570, "end": 700}, {"ticket": "none:x", "start": 1420, "end": 1425}]
        f = self.frame([], pieces)
        assert (f["start"], f["end"], f["source"]) == (570, 700, "activity")   # the late session isn't the day
        f = self.frame([])
        assert (f["start"], f["end"], f["source"]) == (540, 1050, "hours")


def _p(ticket, start, end, kind="auto"):
    return {"ticket": ticket, "start": start, "end": end, "kind": kind}


class TestOverlaps:
    def test_only_two_tickets_overlap_and_the_time_goes_to_neither(self):
        pieces = [_p("6402", 600, 700), _p("6480", 660, 720), _p("none:duell-migration", 600, 640), _p("meeting", 690, 700)]
        ovs = dl.overlaps(pieces, set())
        assert [(o["id"], o["start"], o["end"], o["tickets"], o["kept"]) for o in ovs] == [("ov-11:00", 660, 700, ["6402", "6480"], False)]
        assert dl.ticket_minutes(pieces, ovs) == {"6402": 60, "6480": 20}
        assert dl.overlaps(pieces, {"ov-11:00"})[0]["kept"]
        assert dl.overlaps([_p("6402", 600, 700), _p("6480", 697, 720)], set()) == []   # 3 minutes: not an overlap


class TestPlan:
    def test_rows_default_edited_short_and_order(self):
        pieces = [_p("6402", 600, 700), _p("5186", 540, 590), _p("5704", 800, 812)]
        minutes = {"6402": 100, "5186": 50, "5704": 12}
        saved = {"5186": {"minutes": 0, "at": None}, "6327": {"minutes": 45, "at": 900}, "6402": {"minutes": 150, "at": None}}
        rows, short = dl.plan_rows(pieces, minutes, saved, {"6402": "Cache"}, {"6327": "Support"})
        assert [(r["ticket"], r["minutes"], r["default"], r["edited"]) for r in rows] == [
            ("6402", 150, 100, True), ("6327", 45, 0, True)]
        assert rows[0]["title"] == "Cache" and rows[1]["type"] == "Support"
        assert [(r["ticket"], r["actual"]) for r in short] == [("5186", 50), ("5704", 12)]   # taken out, short touch

    def test_segments_follow_the_work(self):
        pieces = [_p("6402", 570, 690), _p("5186", 700, 740), _p("6402", 960, 1110)]
        rows = [{"ticket": "6402", "minutes": 300, "at": 570}, {"ticket": "5186", "minutes": 40, "at": 700},
                {"ticket": "6327", "minutes": 45, "at": None}]
        # 6402's 300 minutes split 120:150 over its morning and afternoon; 6327 has no work: last
        assert dl.plan_segments(rows, pieces) == [("6402", 135), ("5186", 40), ("6402", 165), ("6327", 45)]
        tiny = [_p("6402", 570, 690), _p("6402", 960, 970)]
        assert dl.plan_segments([{"ticket": "6402", "minutes": 120, "at": 570}], tiny) == [("6402", 120)]

    def test_lay_out_chunks_breaks_and_lunch(self):
        laid = dl.lay_out([("6402", 135), ("5186", 40), ("6480", 90), ("6402", 215)], 585, 780, None, OPTS)
        got = [(s["kind"], s.get("ticket"), dl.clock(s["start"]), dl.clock(s["end"])) for s in laid["slots"]]
        assert got == [("slot", "6402", "09:45", "10:55"), ("slot", "6402", "11:05", "12:10"),
                       ("slot", "5186", "12:20", "13:00"), ("lunch", None, "13:00", "13:30"),
                       ("slot", "6480", "13:30", "15:00"), ("slot", "6402", "15:10", "17:00"), ("slot", "6402", "17:10", "18:55")]
        assert sum(s["minutes"] for s in laid["slots"] if s["kind"] == "slot") == 480

    def test_lunch_splits_a_long_slot_and_breaks_shrink_to_fit(self):
        laid = dl.lay_out([("6402", 240)], 540, 720, None, {**OPTS, "lunch": 30})
        assert [(dl.clock(s["start"]), dl.clock(s["end"]), s["kind"]) for s in laid["slots"]] == [
            ("09:00", "11:00", "slot"), ("11:10", "12:00", "slot"), ("12:00", "12:30", "lunch"), ("12:30", "13:40", "slot")]
        loose = dl.lay_out([("6402", 120), ("5186", 120), ("6480", 120)], 540, 780, None, OPTS)
        tight = dl.lay_out([("6402", 120), ("5186", 120), ("6480", 120)], 540, 780, 930, OPTS)
        assert loose["end"] == 940 and tight["end"] == 935   # 10-minute breaks would end after the laptop went off

    def test_lunch_time(self):
        frame = {"away": []}
        assert dl.lunch_time([_p("6402", 540, 760), _p("6402", 800, 900)], frame) == 760   # the pause 12:40-13:20
        assert dl.lunch_time([_p("6402", 540, 900), _p("break", 735, 765, kind="manual")], frame) == 735
        assert dl.lunch_time([_p("6402", 540, 900)], {"away": [[790, 830]]}) == 790
        assert dl.lunch_time([_p("6402", 540, 900)], frame) == dl.LUNCH_DEFAULT


def _view(signals=(), slots=(), timesheets=None, fixes=(), entries=(), recurring=(), day=DAY, now=NOW, plans=(),
          rules=(), power=(), reviews=None, plan_slots=()):
    collected = {"signals": [dict(s) for s in signals], "slots": [{**s, "day": day} for s in slots],
                 "timesheets": timesheets or {}, "entries": list(entries), "recurring": list(recurring),
                 "fixes": list(fixes), "reviews": reviews or {}, "titles": {"6110": "Rounding"}, "syncs": {}, "errors": {},
                 "plans": list(plans), "rules": list(rules), "power": list(power), "slot_types": {"6110": "Feature"},
                 "plan_slots": list(plan_slots)}
    return dl.day_view(day, collected, OPTS, now)


def _slot(ident, start, end, issue, minutes=None):
    return {"id": ident, "start": start, "end": end, "minutes": minutes if minutes is not None else dl.minutes_of(end) - dl.minutes_of(start),
            "issue_number": issue, "title": f"Task {issue}", "type": "Feature", "project_code": "15033", "support": 0}


def _fix(target, action, **extra):
    return {"day": DAY.isoformat(), "target": target, "action": action, "issue_number": None, "start": None, "end": None,
            "note": None, "created_at": "2026-12-21T18:00:00", **extra}


SUBMITTED = {DAY.isoformat(): {"day": DAY.isoformat(), "id": 1, "status": "submitted", "submitted": "x", "spent_minutes": 480}}


class TestDayView:
    def test_plan_from_actual_work(self):
        power = [(_dt(DAY, 9, 44), _dt(DAY, 18, 56))]
        signals = [_sig("a", 585, "6110", end=705, src="claude"), _sig("b", 720, None, end=760, src="claude", repo="duell-pos"),
                   _sig("c", 840, "5186", end=900, src="claude")]
        view = _view(signals, power=power)
        assert (view["frame"]["source"], view["target"], view["plan"]["start"]) == ("laptop", 480, 585)
        assert [(r["ticket"], r["actual"], r["minutes"]) for r in view["plan"]["rows"]] == [("6110", 120, 120), ("5186", 60, 60)]
        assert view["plan"]["total"] == 180 and view["plan"]["left"] == 300
        assert view["totals"] == {"actual": 220, "tickets": 180, "extra": 40, "logged": 0, "laptop": 552}
        slot = view["plan"]["slots"][0]
        assert (slot["ticket"], slot["title"], slot["type"], slot["start"]) == ("6110", "Rounding", "Feature", 585)

    def test_overlap_shown_not_decided(self):
        signals = [_sig("a", 600, "6110", end=700, src="claude"), _sig("b", 660, "5186", end=715, src="claude")]
        view = _view(signals)
        assert [o["id"] for o in view["overlaps"]] == ["ov-11:00"]
        assert {r["ticket"]: r["actual"] for r in view["plan"]["rows"]} == {"6110": 60}
        assert [(r["ticket"], r["actual"]) for r in view["plan"]["short"]] == [("5186", 15)]   # what is left of it
        kept = _view(signals, fixes=[_fix("check:ov-11:00", "dismiss")])
        assert kept["overlaps"][0]["kept"] and kept["corrections"][0]["text"].startswith("Kept as is: 11:00–11:40")

    def test_checks_only_what_matters(self):
        signals = [_sig("a", 540, "6110", end=780, src="claude"), _sig("b", 800, "5186", end=860, src="claude")]
        view = _view(signals)
        assert [c["id"] for c in view["checks"]] == ["nots", "miss:6110", "miss:5186"] and view["status"] == "no_timesheet"
        draft = {DAY.isoformat(): {**SUBMITTED[DAY.isoformat()], "status": "draft", "submitted": None}}
        view = _view(signals, [_slot(1, "09:00", "17:00", "6110")], draft)
        assert [c["id"] for c in view["checks"]] == ["draft", "miss:5186"] and view["status"] == "draft"
        # logged on another time, longer than the work, in other slots: none of that is a problem
        view = _view(signals, [_slot(1, "13:00", "17:00", "5186"), _slot(2, "09:00", "13:00", "6110")], SUBMITTED)
        assert view["checks"] == [] and view["status"] == "ok"
        view = _view(signals, [_slot(1, "09:00", "12:00", "6110"), _slot(2, "12:00", "13:00", "5186")], SUBMITTED)
        assert [c["id"] for c in view["checks"]] == ["short"] and view["status"] == "short"
        kept = _view(signals, fixes=[_fix("check:miss:5186", "dismiss", note="logged under #6110"), _fix("check:nots", "dismiss"),
                                     _fix("check:p-gap-09:00", "dismiss"), _fix("logged:6110", "logged")])   # from the old page
        assert [c["id"] for c in kept["checks"]] == ["miss:6110"]
        assert [d["id"] for d in kept["dismissed"]] == ["miss:5186", "nots"] and kept["dismissed"][0]["note"] == "logged under #6110"
        assert len(kept["corrections"]) == 2

    def test_today_has_no_checks_until_slots(self):
        today = NOW.date()
        sig = {**_sig("c", 540, "6110", end=600, src="claude"), "day": today}
        view = _view([sig], day=today)
        assert view["checks"] == [] and view["status"] == "today" and view["now"] == "17:40"
        view = _view([sig], [_slot(1, "09:00", "09:30", "5186")], day=today)
        assert [c["id"] for c in view["checks"]] == ["miss:6110"]

    def test_day_off_and_own_target(self):
        signals = [_sig("a", 540, "6110", end=780, src="claude")]
        off = _view(signals, reviews={DAY.isoformat(): {"reviewed_at": None, "note": "", "target": None, "off": True}})
        assert off["off"] and off["status"] == "off" and off["checks"] == [] and off["plan"]["rows"] == []
        half = _view(signals, reviews={DAY.isoformat(): {"reviewed_at": None, "note": "", "target": 240, "off": False}})
        assert half["target"] == 240 and half["plan"]["left"] == 0
        assert any(c["undo"] == {"day": True} for c in half["corrections"])
        quiet = _view([], power=[(_dt(DAY, 19, 32), _dt(DAY, 19, 40))])   # the laptop on for a moment, nothing else
        assert quiet["off"] and quiet["status"] == "off"

    def test_rules_assignments_and_plan_rows(self):
        signals = [_sig("a", 600, None, end=660, src="claude", repo="timeline-mcp"), _sig("b", 700, None, end=760, src="claude", repo="duell-pos")]
        rules = [{"id": 1, "field": "repo", "value": "timeline-mcp", "target": "other", "created_at": "x"}]
        view = _view(signals, rules=rules, fixes=[_fix("event:b", "assign", issue_number="6110")],
                     plans=[{"day": DAY.isoformat(), "issue_number": "6110", "minutes": 90, "at": None}])
        assert [(p["ticket"], p["start"]) for p in view["pieces"]] == [("other", 600), ("6110", 700)]
        assert view["signals"][0]["how"] == "your rule (repo timeline-mcp)"
        assert view["rules"][0]["text"] == "Repo timeline-mcp is Other work"
        assert [(r["ticket"], r["minutes"], r["edited"]) for r in view["plan"]["rows"]] == [("6110", 90, True)]
        assert {c["text"] for c in view["corrections"]} >= {"Plan: #6110 1h 30m"}


    def test_plan_laid_out_by_hand(self):
        signals = [_sig("a", 585, "6110", end=705, src="claude"), _sig("c", 840, "5186", end=900, src="claude")]
        by_hand = [{"day": DAY.isoformat(), "kind": "slot", "issue_number": "6110", "start": 600, "end": 720},
                   {"day": DAY.isoformat(), "kind": "lunch", "issue_number": None, "start": 720, "end": 750},
                   {"day": DAY.isoformat(), "kind": "slot", "issue_number": "6110", "start": 750, "end": 840},
                   {"day": DAY.isoformat(), "kind": "slot", "issue_number": "6327", "start": 840, "end": 885}]
        view = _view(signals, plan_slots=by_hand)
        plan = view["plan"]
        assert plan["manual"] and [(s["kind"], s["ticket"], s["start"]) for s in plan["slots"]] == [
            ("slot", "6110", 600), ("lunch", None, 720), ("slot", "6110", 750), ("slot", "6327", 840)]
        assert [(r["ticket"], r["minutes"]) for r in plan["rows"]] == [("6110", 210), ("6327", 45)]
        assert [r["ticket"] for r in plan["short"]] == ["5186"]       # worked on, not in your slots
        assert plan["total"] == 255 and plan["left"] == 225 and plan["end"] == 885
        assert view["corrections"][-1] == {"text": "Plan laid out by hand (4 slots)", "at": None, "undo": {"auto": True}}


class TestCorrections:
    def test_entries_repeat_on_workdays_only(self, tmp_path):
        base = str(tmp_path)
        dl.add_entry(base, "2026-12-21", "meeting", None, "09:15", "09:30", "Stand-up", repeat=True)
        dl.add_entry(base, "2026-12-21", "ticket", "6110", "13:00", "14:00", "by hand")
        with pytest.raises(ValueError):
            dl.add_entry(base, "2026-12-21", "ticket", None, "13:00", "14:00")
        with pytest.raises(ValueError):
            dl.add_entry(base, "2026-12-21", "meeting", None, "14:00", "13:00")
        collected = dl.collect(dt.date(2026, 12, 18), dt.date(2026, 12, 27), {"repos": {}}, base, {}, opts=OPTS)
        def entries(day):
            return [(e["key"][0], e["kind"], e["start"]) for e in dl.entries_for(day, collected["entries"], collected["recurring"], {})]
        assert entries(dt.date(2026, 12, 18)) == []                              # before it started
        assert entries(DAY) == [("m", "ticket", "13:00"), ("r", "meeting", "09:15")]
        assert entries(dt.date(2026, 12, 22)) == [("r", "meeting", "09:15")]
        assert entries(dt.date(2026, 12, 26)) == []                              # Saturday

    def test_repeating_entry_skip_edit_and_stop(self, tmp_path):
        base = str(tmp_path)
        key = dl.add_entry(base, "2026-12-21", "meeting", None, "09:15", "09:30", "Stand-up", repeat=True)
        dl.update_entry(base, key, "2026-12-22", "meeting", None, "09:00", "09:45", "long one")
        dl.delete_entry(base, key, "2026-12-23")
        dl.stop_repeating(base, key, "2026-12-25")
        collected = dl.collect(DAY, dt.date(2026, 12, 28), {"repos": {}}, base, {}, opts=OPTS)

        def times(day):
            fixes = {f["target"]: f for f in collected["fixes"] if f["day"] == day.isoformat()}
            return [(e["start"], e["end"]) for e in dl.entries_for(day, collected["entries"], collected["recurring"], fixes)]
        assert times(DAY) == [("09:15", "09:30")]
        assert times(dt.date(2026, 12, 22)) == [("09:00", "09:45")]
        assert times(dt.date(2026, 12, 23)) == []
        assert times(dt.date(2026, 12, 24)) == [("09:15", "09:30")]
        assert times(dt.date(2026, 12, 28)) == []

    def test_final_cuts_entries_joins_erases_and_clears(self, tmp_path):
        base = str(tmp_path)
        dl.add_entry(base, "2026-12-21", "meeting", None, "09:00", "12:00", "workshop")
        dl.add_entry(base, "2026-12-21", "meeting", None, "09:15", "09:30", "Stand-up", repeat=True)
        dl.set_final(base, "2026-12-21", "09:20", "10:00", "#6110")
        dl.set_final(base, "2026-12-21", "10:00", "10:30", "6110")       # touches the last one: joined
        dl.set_final(base, "2026-12-21", "13:00", "13:30", "Code review")
        dl.set_final(base, "2026-12-21", "14:00", "14:30", "not work")
        with pytest.raises(ValueError):
            dl.set_final(base, "2026-12-21", "14:00", "15:00", "lunch")
        with pytest.raises(ValueError):
            dl.set_final(base, "2026-12-21", "14:00", "15:00", "")

        def entries(day=DAY):
            collected = dl.collect(day, day, {"repos": {}}, base, {}, opts=OPTS)
            fixes = {f["target"]: f for f in collected["fixes"] if f["day"] == day.isoformat()}
            got = dl.entries_for(day, collected["entries"], collected["recurring"], fixes)
            return sorted((e["start"], e["end"], e["issue_number"] or e["kind"], e["source"]) for e in got)
        assert entries() == [("09:00", "09:20", "meeting", "manual"),      # the workshop, split around your final
                             ("09:15", "09:20", "meeting", "manual"),      # the stand-up's day copy, what is left of it
                             ("09:20", "10:30", "6110", "manual"),
                             ("10:30", "12:00", "meeting", "manual"),
                             ("13:00", "13:30", "review", "manual"),
                             ("14:00", "14:30", dl.ERASE, "manual")]
        assert entries(dt.date(2026, 12, 22)) == [("09:15", "09:30", "meeting", "repeating")]   # other days untouched
        dl.clear_final(base, "2026-12-21", "09:00", "10:00")
        assert entries()[:2] == [("10:00", "10:30", "6110", "manual"), ("10:30", "12:00", "meeting", "manual")]

    def test_fix_validation_and_review(self, tmp_path):
        base = str(tmp_path)
        with pytest.raises(ValueError):
            dl.set_fix(base, "2026-12-21", "logged:6110", "hide")
        with pytest.raises(ValueError):
            dl.set_fix(base, "2026-12-21", "drop table", "hide")
        with pytest.raises(ValueError):
            dl.set_fix(base, "2026-12-21", "event:git:abc", "assign", issue="six")
        dl.set_fix(base, "2026-12-21", "event:git:abc", "assign", issue="Release notes")
        dl.set_fix(base, "2026-12-21", "block:a|none:duell-pos|claude:s:1", "edit", issue="meeting", start="10:00", end="11:00")
        dl.set_review(base, "2026-12-21", reviewed=True, now=NOW)
        dl.set_review(base, "2026-12-21", note="quiet day")
        collected = dl.collect(DAY, DAY, {"repos": {}}, base, {}, opts=OPTS)
        assert {f["target"]: f["issue_number"] for f in collected["fixes"]} == {
            "event:git:abc": "release", "block:a|none:duell-pos|claude:s:1": "meeting"}
        assert collected["reviews"]["2026-12-21"] == {"reviewed_at": NOW.isoformat(timespec="seconds"), "note": "quiet day",
                                                      "target": None, "off": False}

    def test_assign_rules_plan_and_day(self, tmp_path):
        base = str(tmp_path)
        assert dl.assign_events(base, "2026-12-21", ["claude:s:0", "claude:s:1", "claude:s:0"], "#6402") == 3
        with pytest.raises(ValueError):
            dl.assign_events(base, "2026-12-21", [], "6402")
        with pytest.raises(ValueError):
            dl.assign_events(base, "2026-12-21", ["has space"], "6402")
        dl.add_rule(base, "repo", "timeline-mcp", "other")
        dl.add_rule(base, "repo", "timeline-mcp", "Learning")        # the same repo again: replaced
        dl.add_rule(base, "branch", "v4-release", "6402")
        with pytest.raises(ValueError):
            dl.add_rule(base, "folder", "x", "6402")
        dl.set_plan(base, "2026-12-21", "#6402", 123)                 # on a 5-minute mark
        dl.set_plan(base, "2026-12-21", "6327", 45, at="15:30")
        dl.set_plan(base, "2026-12-21", "6327", 60)                   # keeps its place
        with pytest.raises(ValueError):
            dl.set_plan(base, "2026-12-21", "6402", -5)
        dl.set_day(base, "2026-12-21", target=240)
        dl.set_day(base, "2026-12-21", off=True)
        collected = dl.collect(DAY, DAY, {"repos": {}}, base, {}, opts=OPTS)
        assert sorted(f["target"] for f in collected["fixes"]) == ["event:claude:s:0", "event:claude:s:1"]
        assert [(r["field"], r["value"], r["target"]) for r in collected["rules"]] == [
            ("repo", "timeline-mcp", "learning"), ("branch", "v4-release", "6402")]
        assert sorted((p["issue_number"], p["minutes"], p["at"]) for p in collected["plans"]) == [("6327", 60, 930), ("6402", 125, None)]
        assert collected["reviews"]["2026-12-21"]["target"] == 240 and collected["reviews"]["2026-12-21"]["off"]
        dl.reset_plan(base, "2026-12-21", "6402")
        dl.delete_rule(base, collected["rules"][0]["id"])
        dl.set_day(base, "2026-12-21", target=None, off=False)
        collected = dl.collect(DAY, DAY, {"repos": {}}, base, {}, opts=OPTS)
        assert [p["issue_number"] for p in collected["plans"]] == ["6327"] and len(collected["rules"]) == 1
        assert collected["reviews"]["2026-12-21"]["target"] is None and not collected["reviews"]["2026-12-21"]["off"]
        dl.reset_plan(base, "2026-12-21")
        assert dl.collect(DAY, DAY, {"repos": {}}, base, {}, opts=OPTS)["plans"] == []

    def test_plan_slots_replace_sync_minutes_and_clear(self, tmp_path):
        base = str(tmp_path)
        slots = [{"kind": "slot", "ticket": "#6402", "start": 572, "end": "11:00"}, {"kind": "lunch", "start": "13:00", "end": "13:30"},
                 {"kind": "slot", "ticket": "6402", "start": 810, "end": 900}, {"kind": "slot", "ticket": "6327", "start": 900, "end": 945}]
        dl.set_plan_slots(base, "2026-12-21", slots, out=["5186"])
        collected = dl.collect(DAY, DAY, {"repos": {}}, base, {}, opts=OPTS)
        assert [(x["kind"], x["issue_number"], x["start"], x["end"]) for x in collected["plan_slots"]] == [
            ("slot", "6402", 570, 660), ("lunch", None, 780, 810), ("slot", "6402", 810, 900), ("slot", "6327", 900, 945)]
        assert sorted((p["issue_number"], p["minutes"]) for p in collected["plans"]) == [("5186", 0), ("6327", 45), ("6402", 180)]
        for bad in ([{"kind": "slot", "ticket": "6402", "start": 600, "end": 660}, {"kind": "slot", "ticket": "1", "start": 650, "end": 700}],
                    [{"kind": "slot", "start": 600, "end": 660}], [{"kind": "nap", "start": 600, "end": 660}],
                    [{"kind": "lunch", "start": 700, "end": 700}], "nope"):
            with pytest.raises(ValueError):
                dl.set_plan_slots(base, "2026-12-21", bad)
        dl.clear_plan_slots(base, "2026-12-21")                       # Auto layout: the minutes stay
        collected = dl.collect(DAY, DAY, {"repos": {}}, base, {}, opts=OPTS)
        assert collected["plan_slots"] == [] and len(collected["plans"]) == 3
        dl.set_plan_slots(base, "2026-12-21", slots)
        dl.reset_plan(base, "2026-12-21")                             # Reset: minutes and layout
        collected = dl.collect(DAY, DAY, {"repos": {}}, base, {}, opts=OPTS)
        assert collected["plan_slots"] == [] and collected["plans"] == []


class TestCollect:
    def test_reads_my_timeline_events_jira_and_spans(self, tmp_path):
        base = str(tmp_path)
        conn = pc._open_planner_db(base, create=True)
        with conn:
            conn.execute("INSERT INTO task_events (id, issue_number, occurred_at, kind, field_name, employee, raw) VALUES "
                         "(1, '6110', '2026-12-21T10:00:00', 'comment', 'Comment Added', 'Me', '{}'), "
                         "(2, '6110', '2026-12-21T10:05:00', 'comment', 'Comment Added', 'Someone', '{}')")
            conn.execute("INSERT INTO daylog_tl_events (id, issue_number, occurred_at, kind, field_name, url) VALUES "
                         "(3, '5186', '2026-12-21T11:00:00', 'commit', 'Commit Added', 'https://g/x/commit/abcdef1234')")
            conn.execute("INSERT INTO jira_events (issue_number, title, from_status, to_status, occurred_at) VALUES "
                         "('6110', 'Rounding', 'To Do', 'In Progress', '2026-12-21T09:00:00')")
            conn.execute("INSERT INTO daylog_claude_spans (session_id, seq, started_at, ended_at, project, cwd, branch, "
                         "prompt_ticket, prompts) VALUES ('s', 0, '2026-12-20T23:30:00', '2026-12-21T00:30:00', "
                         "'duell-admin', '/w', '6110-fix', NULL, 1), ('t', 0, '2026-12-21T12:00:00', "
                         "'2026-12-21T12:30:00', 'scratch-1', '/t', 'HEAD', NULL, 1)")
        conn.close()
        opts = {**OPTS, "ignore_projects": {"scratch-*"}}
        collected = dl.collect(DAY, DAY, {"repos": {}}, base, {}, opts=opts)
        got = sorted((s["src"], s["start"], s.get("end"), s["ticket"]) for s in collected["signals"])
        assert got == [("claude", 0, 30, "6110"), ("jira", 540, None, "6110"), ("timeline", 600, None, "6110"),
                       ("timeline", 660, None, "5186")]


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setenv("PANTEON_BEARER_TOKEN", "tok")
    synced, powered = [], []

    def fake_sync(headers, config, base_dir, repo_dir, pos_dir, runner=None, home=None, force_day=None):
        synced.append(force_day)
        return {"claude": {"sessions": 0}}
    app = dashboard.create_app(user_id=135, base_dir=str(tmp_path), daylog_sync=fake_sync, daylog_power=powered.append,
                               work_config=lambda: {"repos": {}, "me": "Me", "git_authors": []})
    c = TestClient(app, base_url="http://127.0.0.1:8765")
    c.synced, c.powered = synced, powered
    return c


H = {"X-Timeline-Desk": "1"}


class TestDailyLogHttp:
    def test_view_and_bad_day(self, client):
        data = client.get("/api/daylog?day=2026-12-21").json()
        assert data["day"] == "2026-12-21" and data["checks"] == [] and data["pieces"] == []
        assert data["status"] == "off" and data["plan"]["rows"] == [] and client.powered
        assert client.get("/api/daylog?day=21.12.2026").status_code == 400
        assert client.get("/api/daylog?day=2999-01-01").status_code == 400

    def test_changes_need_the_header(self, client):
        assert client.post("/api/daylog/entry", json={"day": "2026-12-21"}).status_code == 403
        assert client.post("/api/daylog/sync", json={}).status_code == 403
        assert client.post("/api/daylog/batch", json={"day": "2026-12-21", "changes": []}).status_code == 403
        assert client.post("/api/daylog/nope", json={}, headers=H).status_code == 404

    def test_entry_round_trip(self, client):
        body = {"day": "2026-12-21", "kind": "ticket", "issue": "6110", "start": "10:00", "end": "11:00", "note": "call"}
        data = client.post("/api/daylog/entry", json=body, headers=H).json()
        assert [(p["ticket"], p["start"], p["end"]) for p in data["pieces"]] == [("6110", 600, 660)]
        assert [c["id"] for c in data["checks"]] == ["nots", "miss:6110"]
        key = data["entries"][0]["key"]
        data = client.post("/api/daylog/entry-delete", json={"day": "2026-12-21", "key": key}, headers=H).json()
        assert data["pieces"] == []
        bad = client.post("/api/daylog/entry", json={**body, "end": "09:00"}, headers=H)
        assert bad.status_code == 400 and "end time" in bad.json()["error"]

    def test_final_round_trip(self, client):
        body = {"day": "2026-12-21", "start": "09:50", "end": "11:00", "value": "#6402"}
        data = client.post("/api/daylog/final", json=body, headers=H).json()
        assert [(e["issue_number"], e["start"], e["end"]) for e in data["entries"]] == [("6402", "09:50", "11:00")]
        assert [(r["ticket"], r["minutes"]) for r in data["plan"]["rows"]] == [("6402", 70)]
        bad = client.post("/api/daylog/final", json={**body, "value": "lunch"}, headers=H)
        assert bad.status_code == 400 and "ticket number" in bad.json()["error"]
        data = client.post("/api/daylog/final-clear", json=body, headers=H).json()
        assert data["entries"] == []
        assert client.post("/api/daylog/final", json=body).status_code == 403

    def test_plan_day_rule_and_batch(self, client):
        day = "2026-12-21"
        data = client.post("/api/daylog/batch", json={"day": day, "changes": [
            {"action": "final", "start": "09:30", "end": "11:30", "value": "6402"},
            {"action": "plan", "issue": "6402", "minutes": 300},
            {"action": "plan", "issue": "6327", "minutes": 45, "at": "15:00"},
            {"action": "rule-add", "field": "repo", "value": "timeline-mcp", "target": "other"},
        ]}, headers=H).json()
        assert [(r["ticket"], r["minutes"]) for r in data["plan"]["rows"]] == [("6402", 300), ("6327", 45)]
        assert data["plan"]["left"] == 135 and data["rules"][0]["text"] == "Repo timeline-mcp is Other work"
        data = client.post("/api/daylog/day", json={"day": day, "target": 360}, headers=H).json()
        assert data["target"] == 360 and data["plan"]["left"] == 15
        data = client.post("/api/daylog/plan-reset", json={"day": day}, headers=H).json()
        assert [(r["ticket"], r["minutes"]) for r in data["plan"]["rows"]] == [("6402", 120)]
        data = client.post("/api/daylog/rule-delete", json={"day": day, "id": data["rules"][0]["id"]}, headers=H).json()
        assert data["rules"] == []
        bad = client.post("/api/daylog/batch", json={"day": day, "changes": [{"action": "batch", "changes": []}]}, headers=H)
        assert bad.status_code == 400
        bad = client.post("/api/daylog/batch", json={"day": day, "changes": [{"action": "plan", "issue": "x", "minutes": 5}]}, headers=H)
        assert bad.status_code == 400

    def test_plan_slots_round_trip(self, client):
        day = "2026-12-21"
        client.post("/api/daylog/final", json={"day": day, "start": "09:30", "end": "11:30", "value": "6402"}, headers=H)
        data = client.post("/api/daylog/plan-slots", json={"day": day, "slots": [
            {"kind": "slot", "ticket": "6402", "start": 570, "end": 690}, {"kind": "lunch", "start": 720, "end": 750},
            {"kind": "slot", "ticket": "6402", "start": 750, "end": 900}]}, headers=H).json()
        assert data["plan"]["manual"] and data["plan"]["total"] == 270 and data["plan"]["left"] == 210
        bad = client.post("/api/daylog/plan-slots", json={"day": day, "slots": [
            {"kind": "slot", "ticket": "6402", "start": 570, "end": 690}, {"kind": "lunch", "start": 600, "end": 630}]}, headers=H)
        assert bad.status_code == 400 and "overlap" in bad.json()["error"]
        data = client.post("/api/daylog/plan-auto", json={"day": day}, headers=H).json()
        assert not data["plan"]["manual"] and data["plan"]["total"] == 270   # laid out again, same minutes

    def test_assign_and_keep_as_is(self, client):
        data = client.post("/api/daylog/assign", json={"day": "2026-12-21", "keys": ["claude:s:0"], "value": "6402"}, headers=H).json()
        assert data["corrections"][0]["undo"] == {"fix": "event:claude:s:0"}
        data = client.post("/api/daylog/fix", json={"day": "2026-12-21", "target": "check:miss:6402", "action": "dismiss",
                                                     "note": "logged under #6110"}, headers=H).json()
        assert data["dismissed"][0]["note"] == "logged under #6110"

    def test_review_note_and_sync(self, client):
        data = client.post("/api/daylog/review", json={"day": "2026-12-21", "note": "ok"}, headers=H).json()
        assert data["review"]["note"] == "ok"
        data = client.post("/api/daylog/sync", json={"day": "2026-12-21"}, headers=H).json()
        assert data["sync"] == {"claude": {"sessions": 0}} and client.synced == [dt.date(2026, 12, 21)]

    def test_weeks_in_the_page(self, client):
        data = client.get("/api/daylog?day=2026-12-21").json()
        days = [w["day"] for w in data["weeks"]]
        assert days == sorted(days, reverse=True) and all(dt.date.fromisoformat(d).weekday() < 5 for d in days)
        assert set(data["weeks"][0]) == {"day", "status", "open", "start", "end", "actual", "logged", "target", "missed"}
        assert data["earlier"] == []
