import json
import subprocess
from datetime import datetime, timedelta

import pytest
from starlette.testclient import TestClient

import attention
import dashboard
import panteon_client as pc

ME = "Deep Panara"


class Clock:
    def __init__(self, start):
        self.at = start

    def __call__(self):
        return self.at

    def tick(self, **delta):
        self.at += timedelta(**delta)


class FakeNotifier:
    def __init__(self):
        self.on, self.private, self.binary = True, False, "/usr/bin/notify-send"
        self.sent = []
        self.last = {"ok": None, "at": None, "detail": ""}

    def send(self, title, body, critical=False):
        self.sent.append((title, body, critical))
        self.last = {"ok": True, "at": 0, "detail": "sent"}
        return True, "sent"


class FakeProc:
    pid = 999999

    def __init__(self, out="", rc=0, hang=False):
        self.out, self.returncode, self.hang = out, rc, hang

    def communicate(self, timeout=None):
        if self.hang:
            raise subprocess.TimeoutExpired("agy", timeout)
        return self.out, ""

    def kill(self):
        self.returncode = -9


def desk(base):
    conn = pc._open_planner_db(str(base), create=True)
    conn.execute("INSERT INTO watchlist (issue_number, task_id, code, title, active, added_at) VALUES (?,?,?,?,1,?)",
                 ("4214", 1, "15033", "Invoice basis reference", "2026-12-01T00:00:00"))
    conn.commit()
    return conn


def add_event(conn, eid, at, kind, field, old=None, new=None, who="Peter Hamre", body=None, issue="4214"):
    conn.execute("INSERT INTO task_events (id, issue_number, occurred_at, kind, field_name, old_value, new_value, employee, body, raw) "
                 "VALUES (?,?,?,?,?,?,?,?,?, '{}')", (eid, issue, at, kind, field, old, new, who, body))
    conn.commit()


@pytest.fixture
def setup(tmp_path):
    clock = Clock(datetime(2026, 12, 26, 10, 40))
    watched = []
    lists = {"value": {"4214": {"title": "Invoice basis reference", "code": "15033"}}}
    notifier = FakeNotifier()
    att = attention.Attention(
        base_dir=str(tmp_path), user_id=111, config=lambda: {"me": ME}, subscribed=lambda: lists["value"],
        notifier=notifier, agent=attention.Agent(env={}), now=clock, active_hours=None,
        watch=lambda issue, code, title, base: watched.append(issue), env={"TIMELINE_ATTENTION": "1"})
    conn = desk(tmp_path)
    return att, conn, clock, notifier, watched, lists


def events(att):
    return [i for i in att.overview()["items"] if i["type"] == "event"]


def test_classify_status_covers_qa_paths():
    assert attention.classify_status("QA in progress", "Development in progress")[:3] == ("qa.finding", "qa", "critical")
    assert attention.classify_status("QA in progress", "Going live pending")[0] == "qa.approved"
    assert attention.classify_status("QA in progress", "Going live pending")[4] == "Create PR (PROD)"
    assert attention.classify_status("QA in progress", "QA in discussion")[0] == "qa.discussion"
    assert attention.classify_status("Development pending", "Blocked")[:3] == ("blocked", "tickets", "critical")
    assert attention.classify_status("Going live pending", "QA in progress")[0] == "reopened"
    assert attention.classify_status("Going live pending", "Completed")[0] == "status.live"
    assert attention.classify_status("QA pending", "QA in progress")[0] == "qa.started"
    assert attention.classify_status("RSD pending", "Estimate pending")[0] == "estimate.needed"
    assert attention.classify_status("Something", "Brand new status")[0] == "stage.changed"


def test_mentions_use_name_and_first_name():
    patterns = attention.mention_patterns(ME)
    assert attention.mentions("Hi @Deep can you check", patterns)
    assert attention.mentions("ping @deep panara", patterns)
    assert not attention.mentions("Deeply nested issue", ["@Deep"])


def test_first_cycle_is_a_baseline_then_new_rows_become_events(setup):
    att, conn, clock, notifier, _, _ = setup
    add_event(conn, 100, "2026-12-20T10:00:00", "comment", "Comment Added", body="old")
    att.cycle()
    assert events(att) == []
    add_event(conn, 101, "2026-12-26T10:42:00", "status", "Status", "QA in progress", "Development in progress")
    clock.tick(minutes=2)
    found = att.cycle()
    assert len(found["created"]) == 1
    (event,) = events(att)
    assert (event["kind"], event["level"], event["action"]) == ("qa.finding", "critical", "Fix the QA finding")
    assert event["issue"] == "4214" and "Peter Hamre" in event["line"]
    assert notifier.sent and notifier.sent[0][2] is True


def test_history_from_before_a_task_was_watched_is_silent(setup, tmp_path):
    att, conn, clock, _, _, _ = setup
    att.cycle()
    conn.execute("INSERT INTO watchlist (issue_number, task_id, code, title, active, added_at) VALUES ('5990',2,'15033','Export',1,'2026-12-26T10:00:00')")
    conn.commit()
    add_event(conn, 200, "2026-12-01T09:00:00", "comment", "Comment Added", body="backfilled", issue="5990")
    add_event(conn, 201, "2026-12-26T10:30:00", "comment", "Comment Added", body="fresh", issue="5990")
    att.cycle()
    assert [e["line"] for e in events(att)] == ["fresh"]


def test_reply_mention_and_own_comment_resolution(setup):
    att, conn, clock, _, _, _ = setup
    att.cycle()
    add_event(conn, 300, "2026-12-26T09:00:00", "comment", "Comment Added", who=ME, body="moved to QA")
    add_event(conn, 301, "2026-12-26T10:00:00", "comment", "Comment Added", who="Per Olsen", body="does it cover the old export?")
    add_event(conn, 302, "2026-12-26T10:05:00", "comment", "Comment Added", who="Kari", body="@Deep please look")
    att.cycle()
    kinds = {e["kind"]: e for e in events(att)}
    assert kinds["comment.reply"]["level"] == "high"
    assert kinds["comment.mention"]["action"] == "Answer the mention"
    assert kinds["comment.own"]["state"] == "info"
    add_event(conn, 303, "2026-12-26T10:20:00", "comment", "Comment Added", who=ME, body="answered")
    att.cycle()
    states = {e["kind"]: e["state"] for e in events(att) if e["kind"] in ("comment.reply", "comment.mention")}
    assert states == {"comment.reply": "resolved", "comment.mention": "resolved"}


def test_back_to_qa_resolves_the_finding(setup):
    att, conn, clock, _, _, _ = setup
    att.cycle()
    add_event(conn, 400, "2026-12-26T10:00:00", "status", "Status", "QA in progress", "Development in progress")
    att.cycle()
    add_event(conn, 401, "2026-12-26T12:00:00", "status", "Status", "Development in progress", "QA pending", who=ME)
    att.cycle()
    finding = next(e for e in events(att) if e["kind"] == "qa.finding")
    assert finding["state"] == "resolved" and "QA pending" in finding["resolved_reason"]


def test_subscribed_baseline_then_new_ticket_is_followed(setup):
    att, conn, clock, _, watched, lists = setup
    att.cycle()
    lists["value"] = {**lists["value"], "6412": {"title": "VAT split", "code": "15033", "support": False}}
    clock.tick(minutes=5)
    att.cycle()  # inside SUBSCRIBED_MINUTES: not read again
    assert not [e for e in events(att) if e["kind"] == "task.new"]
    clock.tick(minutes=11)
    att.cycle()
    new = [e for e in events(att) if e["kind"] == "task.new"]
    assert len(new) == 1 and new[0]["issue"] == "6412" and watched == ["6412"]


def test_coverage_flags_fold_and_resolve(setup):
    att, conn, clock, _, _, _ = setup
    flag = {"key": "qa_not_on_qa", "level": "warn", "text": "2 commits not on QA."}
    report = {"generated_at": "a", "tickets": [{"issue": "6395", "title": "TLS", "state": "partial", "flags": [flag], "repos": {}}]}
    att.coverage = lambda: (report, 1.0)
    att.cycle()
    report = {**report, "generated_at": "b"}
    att.coverage = lambda: (report, 2.0)
    att.cycle()
    (ev,) = [e for e in events(att) if e["kind"] == "code.not_on_qa"]
    assert ev["count"] == 2 and ev["state"] == "open"
    att.coverage = lambda: ({"generated_at": "c", "tickets": [{"issue": "6395", "flags": [], "state": "on_qa", "repos": {}}]}, 3.0)
    att.cycle()
    (ev,) = [e for e in events(att) if e["kind"] == "code.not_on_qa"]
    assert ev["state"] == "resolved"


def test_pr_check_needs_new_and_merged(setup):
    att, conn, clock, _, _, _ = setup
    guard = {"generated_at": "g1", "guard": {"rows": [{"issue_id": "5627", "level": "missing", "summary": "duell-admin: no PR into master"}]},
             "prs": {"5627": {"duell-admin": {"prs": {"qa-release": {"number": 790, "state": "merged"}, "master": None}}}}}
    att.guard = lambda: guard
    att.cycle()
    assert [e["kind"] for e in events(att)] == ["pr.needed"]
    guard = {"generated_at": "g2", "guard": {"rows": []},
             "prs": {"5627": {"duell-admin": {"prs": {"qa-release": {"number": 790, "state": "merged"}, "master": {"number": 801, "state": "open"}}}}}}
    att.guard = lambda: guard
    att.cycle()
    kinds = {e["kind"]: e for e in events(att)}
    assert kinds["pr.needed"]["state"] == "resolved" and kinds["pr.created"]["title"].startswith("PR #801")
    guard = {**guard, "generated_at": "g3", "prs": {"5627": {"duell-admin": {"prs": {"master": {"number": 801, "state": "merged"}}}}}}
    att.guard = lambda: guard
    att.cycle()
    assert any(e["kind"] == "pr.merged" for e in events(att))


def test_many_new_events_become_one_grouped_popup_and_critical_reminds(setup):
    att, conn, clock, notifier, _, _ = setup
    att.cycle()
    for i in range(5):
        add_event(conn, 500 + i, f"2026-12-26T10:4{i}:00", "status", "Status", "QA in progress", "Development in progress", issue="4214")
    att.cycle()
    assert len(notifier.sent) == 1 and notifier.sent[0][0].startswith("5 new events")
    clock.tick(minutes=31)
    att.cycle()
    assert any(t.startswith("Still open") for t, _, _ in notifier.sent)


def test_quiet_hours_send_nothing(setup):
    att, conn, clock, notifier, _, _ = setup
    att.active_hours = (7, 19)
    clock.at = datetime(2026, 12, 26, 22, 0)  # a Saturday night
    att.cycle()
    add_event(conn, 600, "2026-12-26T21:59:00", "status", "Status", "QA in progress", "Development in progress")
    att.cycle()
    assert notifier.sent == [] and events(att)


def test_kill_switch_stops_and_resumes(setup):
    att, conn, clock, _, _, _ = setup
    att.stop()
    assert att.stopped() and att.cycle() == {"stopped": True}
    att.resume()
    assert not att.stopped() and "created" in att.cycle()


def test_agent_brief_ok_and_breaker_after_failures(setup, tmp_path):
    att, conn, clock, _, _, _ = setup
    answer = json.dumps({"result": json.dumps({"summary": "QA found 3 issues", "points": ["a", "b"], "next_step": "Continue working"})})
    att.agent = attention.Agent(env={"ATTENTION_AGENT": "agy"}, binary="/usr/bin/agy", popen=lambda *a, **k: FakeProc(answer), timeout=5)
    att.cycle()
    add_event(conn, 700, "2026-12-26T10:42:00", "status", "Status", "QA in progress", "Development in progress")
    result = att.cycle()
    assert result["briefs"] and result["briefs"][0]["status"] == "ok"
    event = next(e for e in events(att) if e["kind"] == "qa.finding")
    detail = att.event_detail(event["id"])
    assert detail["event"]["data"]["brief"]["next_step"] == "Continue working"
    assert detail["runs"] and detail["runs"][0]["status"] == "ok"
    att.agent = attention.Agent(env={"ATTENTION_AGENT": "agy"}, binary="/usr/bin/agy", popen=lambda *a, **k: FakeProc(hang=True), timeout=1)
    for i in range(3):
        add_event(conn, 710 + i, f"2026-12-26T10:5{i}:00", "comment", "Comment Added", who="Kari", body=f"@Deep {i}")
        att.cycle()
    health = {h["name"]: h for h in att.overview()["health"]}
    assert health["Agent"]["state"] == "bad" and "paused" in health["Agent"]["detail"]


def test_parse_agent_output_variants():
    good = {"summary": "s", "points": ["p"], "next_step": "n"}
    assert attention.parse_agent_output(json.dumps(good))["summary"] == "s"
    assert attention.parse_agent_output(json.dumps({"response": json.dumps(good)}))["next_step"] == "n"
    assert attention.parse_agent_output("text before " + json.dumps(good) + " after")["points"] == ["p"]
    assert attention.parse_agent_output("no json here") is None


def test_snooze_wakes_up_and_done(setup):
    att, conn, clock, _, _, _ = setup
    att.cycle()
    add_event(conn, 800, "2026-12-26T10:00:00", "comment", "Comment Added", who="Kari", body="@Deep look")
    att.cycle()
    event = events(att)[0]
    att.act(event["id"], "snooze", 30)
    assert events(att)[0]["state"] == "snoozed"
    clock.tick(minutes=31)
    att.cycle()
    assert events(att)[0]["state"] == "open"
    att.act(event["id"], "done")
    assert events(att)[0]["state"] == "done"


def test_schedule_lists_jobs_reminders_and_hours(setup):
    att, conn, clock, _, _, _ = setup
    att.active_hours = (7, 19)
    clock.at = datetime(2026, 12, 28, 10, 0)  # a Monday
    att.cycle()
    kinds = {i["type"] for i in att.schedule()["items"]}
    assert {"job", "hours"} <= kinds
    titles = [i["title"] for i in att.schedule()["items"]]
    assert "Subscribed tickets check" in titles and "Active hours end" in titles


def test_api_reads_and_guards_writes(setup, tmp_path):
    att, conn, clock, _, _, _ = setup
    att.cycle()
    add_event(conn, 900, "2026-12-26T10:00:00", "status", "Status", "QA in progress", "Development in progress")
    att.cycle()
    client = TestClient(dashboard.create_app(base_dir=str(tmp_path), attention_engine=att), base_url="http://127.0.0.1:8765")
    body = client.get("/api/attention").json()
    assert body["enabled"] and body["needs"][0]["action"] == "Fix the QA finding"
    event_id = next(i["id"] for i in body["items"] if i["type"] == "event")
    assert client.get(f"/api/attention/event/{event_id}").json()["event"]["kind"] == "qa.finding"
    assert client.post(f"/api/attention/event/{event_id}/done").status_code == 403
    assert client.post(f"/api/attention/event/{event_id}/done", headers={"X-Timeline-Desk": "1"}).json()["event"]["state"] == "done"
    assert client.post("/api/attention/stop", headers={"X-Timeline-Desk": "1"}).json()["stopped"] is True
    assert client.post("/api/attention/resume", headers={"X-Timeline-Desk": "1"}).json()["stopped"] is False
    assert client.get("/api/attention/schedule").status_code == 200


def test_disabled_by_default():
    assert attention.enabled({}) is False
    assert attention.enabled({"TIMELINE_ATTENTION": "1"}) is True


def test_run_job_runs_one_part_and_records_it(setup, tmp_path):
    att, conn, clock, notifier, _, _ = setup
    att.cycle()
    add_event(conn, 1000, "2026-12-26T10:45:00", "status", "Status", "QA in progress", "Development in progress")
    res = att.run_job("timeline")
    assert res["status"] == "ok" and len(res["created"]) == 1
    run = att.run_detail(res["run"])
    assert run["run"]["trigger"] == "Run tab" and run["run"]["kind"] == "timeline" and run["events"][0]["kind"] == "qa.finding"
    jobs = {j["name"]: j for j in att.jobs()["jobs"]}
    assert jobs["timeline"]["last_run"] == res["run"] and jobs["timeline"]["ok"] is True
    assert att.run_job("popup")["output"]["sent"] is True and notifier.sent[-1][0].startswith("Test pop-up")
    answer = json.dumps({"summary": "s", "points": ["p"], "next_step": "n"})
    att.agent = attention.Agent(env={}, binary="/usr/bin/agy", popen=lambda *a, **k: FakeProc(answer), timeout=5)
    agent = att.run_job("agent")
    assert agent["status"] == "ok" and agent["output"]["answer"]["next_step"] == "n" and agent["output"]["agent_on"] is False
    with pytest.raises(ValueError):
        att.run_job("nope")


def test_run_job_respects_the_kill_switch(setup):
    att, conn, clock, notifier, _, _ = setup
    att.stop()
    with pytest.raises(ValueError):
        att.run_job("subscribed")
    assert att.run_job("popup")["status"] == "ok"


def test_run_job_api_is_guarded(setup, tmp_path):
    att, conn, clock, notifier, _, _ = setup
    client = TestClient(dashboard.create_app(base_dir=str(tmp_path), attention_engine=att), base_url="http://127.0.0.1:8765")
    assert {j["name"] for j in client.get("/api/attention/jobs").json()["jobs"]} == set(attention.RUNNABLE)
    assert client.post("/api/attention/job/popup").status_code == 403
    assert client.post("/api/attention/job/popup", headers={"X-Timeline-Desk": "1"}).json()["status"] == "ok"
    assert client.post("/api/attention/job/nope", headers={"X-Timeline-Desk": "1"}).status_code == 400
