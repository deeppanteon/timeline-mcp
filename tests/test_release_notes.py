"""release_notes: parsing GitHub release notes and comparing your tickets with Timeline, over a fake gh runner."""
import datetime as dt
import json

import pytest

import panteon_client as pc
import release_notes as rn
from release_check import ReleaseCheckError

NOW = dt.datetime(2026, 12, 4, 12, 0, tzinfo=dt.timezone.utc)


def _release(tag, day, tickets, prerelease=None, repo_url="https://github.com/Panteon-norway/duell-admin", body=None, **extra):
    kind_qa = tag.endswith("-qa") if prerelease is None else prerelease
    return {
        "tag_name": tag, "name": f"{'QA ' if kind_qa else ''}Release note {tag}", "prerelease": kind_qa, "draft": False,
        "published_at": f"{day}T06:00:00Z", "created_at": f"{day}T05:00:00Z", "html_url": f"{repo_url}/releases/tag/{tag}",
        "target_commitish": "qa-release" if kind_qa else "master",
        "body": body if body is not None else "\r\n".join(f"- #{t} - Ticket {t}\r\n  - What changed in {t}" for t in tickets),
        **extra,
    }


def _shaped(repo, releases):
    return sorted((rn.shape_release(r, repo) for r in releases), key=lambda r: r["published_at"])


def fake_runner(pages, calls=None, fail=None):
    """`pages` maps a repo slug to its releases (newest first, as GitHub lists them); 100 per page."""
    def run(args, cwd, timeout):
        if calls is not None:
            calls.append(list(args))
        assert args[:2] == ["gh", "api"]
        path = args[2]
        slug, query = path[len("repos/"):].split("/releases?")
        if fail and slug in fail:
            return 1, "", fail[slug]
        page = int(query.split("&page=")[1])
        rows = pages.get(slug, [])[(page - 1) * 100: page * 100]
        return 0, json.dumps(rows), ""
    return run


# ---- parsing -------------------------------------------------------------------------------------------
class TestParsing:
    def test_entries_and_their_changes(self):
        body = ("- #5780 - [PRI2] NXT no auth\r\n  - Reused the token\r\n    - and the company data\r\n"
                " - #6291 - Strip spaces\r\n"  # a stray single space is still a top-level entry
                "- TL #5431 BUG: CRM: Missing time in log.\r\n"
                "* **#5403 - RDS: Proxy for Live**\r\n"
                "- #6361 Stock report optimization\r\n  - See also #1234 for the background\r\n")
        blocks = rn.parse_note(body)
        assert [(b["issue"], b["title"]) for b in blocks] == [
            ("5780", "[PRI2] NXT no auth"), ("6291", "Strip spaces"), ("5431", "BUG: CRM: Missing time in log."),
            ("5403", "RDS: Proxy for Live"), ("6361", "Stock report optimization")]
        assert blocks[0]["text"] == "- Reused the token\n  - and the company data"  # dedented, nesting kept
        assert blocks[4]["text"] == "- See also #1234 for the background"  # a ticket named in the text is not an entry

    def test_other_top_level_lines_are_kept_as_their_own_blocks(self):
        body = "- #5844 - Slow query\n  - Faster\n- Hotfixes\n  - Superadmin cleanup\n- **Database:**\n  - Client DB: yes\n\n- #4558 - Receipt PDF"
        blocks = rn.parse_note(body)
        assert [b["issue"] for b in blocks] == ["5844", None, "4558"]
        assert blocks[1]["text"] == "- Hotfixes\n  - Superadmin cleanup\n- **Database:**\n  - Client DB: yes"

    def test_kind_and_shape(self):
        assert rn.release_kind({"tag_name": "v1.0.4.1-qa", "prerelease": False}) == "qa"
        assert rn.release_kind({"tag_name": "v1.0.1.6-qa-1", "prerelease": False}) == "qa"
        assert rn.release_kind({"tag_name": "v1.0.4.0-1", "prerelease": False}) == "prod"
        assert rn.release_kind({"tag_name": "v2", "prerelease": True}) == "qa"
        shaped = rn.shape_release(_release("v1", "2026-12-01", ["1111", "2222", "1111"], html_url="javascript:alert(1)"), "duell-admin")
        assert shaped["url"] == "" and shaped["tickets"] == ["1111", "2222"] and shaped["kind"] == "prod"


    def test_a_draft_is_shaped_with_the_day_in_its_name(self):
        raw = _release("v2.2.5.4", "2026-12-14", ["6405"], draft=True, published_at=None, id=481531088,
                       name="Draft Release note 15.12.2026 v2.2.5.4")
        shaped = rn.shape_release(raw, "duell-pos")
        assert shaped["draft"] and shaped["published_at"] is None and shaped["created_at"] == "2026-12-14T05:00:00Z"
        assert shaped["planned_for"] == "2026-12-15" and shaped["id"] == 481531088 and shaped["tickets"] == ["6405"]
        assert rn.shape_release({**raw, "name": "Draft 31.02.2026"}, "duell-pos")["planned_for"] is None  # no such day
        assert rn.shape_release({**raw, "created_at": None}, "duell-pos") is None
        published = rn.shape_release(_release("v1", "2026-12-01", ["1111"], name="Release note 01.12.2026 v1"), "duell-pos")
        assert not published["draft"] and published["planned_for"] is None


# ---- GitHub ---------------------------------------------------------------------------------------------
class TestFetch:
    def test_pages_until_the_window_is_passed(self):
        newest = [_release(f"v{i}", (NOW - dt.timedelta(days=i)).date().isoformat(), ["1111"]) for i in range(250)]
        calls = []
        rows = rn.fetch_releases("o/r", fake_runner({"o/r": newest}, calls), since=NOW - dt.timedelta(days=120))
        assert len(calls) == 2  # page 2 already reaches back past the window: page 3 is never asked for
        assert len(rows) == 120 and all(c[:2] == ["gh", "api"] for c in calls)

    def test_a_failure_says_which_call(self):
        with pytest.raises(ReleaseCheckError, match="gh api repos/o/r/releases"):
            rn.fetch_releases("o/r", fake_runner({}, fail={"o/r": "HTTP 404: Not Found"}))

    def test_a_timeout_gets_one_retry(self):
        answers = [(1, "", "`gh api` timed out after 60s."), (0, "[]", "")]
        assert rn.fetch_releases("o/r", lambda args, cwd, timeout: answers.pop(0)) == [] and not answers


# ---- a ticket in the notes ------------------------------------------------------------------------------
ADMIN = _shaped("duell-admin", [
    _release("v1-qa", "2026-11-05", ["1001", "1002", "1003", "1005"]),
    _release("v1", "2026-11-10", ["1001", "1006"]),  # 1006 went straight to production
    _release("v2-qa", "2026-11-19", ["1002", "1003", "1004", "1005"]),
    _release("v2", "2026-11-24", ["1002"]),
    _release("v3-qa", "2026-11-26", ["1003", "1004", "1002"]),  # 1002 is back for a second round; 1005 is gone
    _release("v4-qa", "2026-12-03", ["1003", "1002"]),  # 1004 gone too
])


class TestTrail:
    def test_released(self):
        row = rn.ticket_trail("1001", ADMIN, NOW)
        assert row["state"] == "released" and row["last_prod"]["tag"] == "v1" and row["last_qa"]["tag"] == "v1-qa"
        assert [(r["tag"], r["listed"]) for r in row["trail"]] == [("v1-qa", True), ("v1", True)]
        assert row["title"] == "Ticket 1001" and row["text"] == "- What changed in 1001"

    def test_on_qa_counts_its_unbroken_run(self):
        row = rn.ticket_trail("1003", ADMIN, NOW)
        assert row["state"] == "on_qa" and row["since"]["tag"] == "v1-qa" and row["qa_rounds"] == 4
        assert row["days_on_qa"] == 29

    def test_dropped_names_the_first_qa_release_without_it(self):
        row = rn.ticket_trail("1004", ADMIN, NOW)
        assert row["state"] == "dropped" and row["last_qa"]["tag"] == "v3-qa" and row["gone_in"]["tag"] == "v4-qa"
        assert [(r["tag"], r["listed"]) for r in row["trail"]] == [("v2-qa", True), ("v3-qa", True), ("v4-qa", False)]

    def test_a_second_qa_round_after_production(self):
        row = rn.ticket_trail("1002", ADMIN, NOW)
        assert row["state"] == "on_qa" and row["since"]["tag"] == "v3-qa" and row["qa_rounds"] == 2
        assert row["last_prod"]["tag"] == "v2"

    def test_skipped_qa_releases_only_count_while_on_qa(self):
        releases = _shaped("duell-admin", [
            _release("a-qa", "2026-10-01", ["1111"]), _release("b-qa", "2026-10-08", []), _release("c-qa", "2026-10-15", ["1111"]),
            _release("d", "2026-10-20", ["1111"]), _release("e-qa", "2026-10-22", []), _release("f-qa", "2026-10-29", ["1111"])])
        row = rn.ticket_trail("1111", releases, NOW)
        # b-qa skipped it while it was on QA (shown); e-qa came after it shipped (not shown)
        assert [(r["tag"], r["listed"]) for r in row["trail"]] == [
            ("a-qa", True), ("b-qa", False), ("c-qa", True), ("d", True), ("f-qa", True)]

    def test_not_listed_and_the_ticket_row(self):
        assert rn.ticket_trail("9999", ADMIN, NOW) is None
        assert rn.ticket_row("9999", {"duell-admin": ADMIN}, NOW)["state"] == "none"
        pos = _shaped("duell-pos", [_release("p1", "2026-11-12", ["1005"])])
        row = rn.ticket_row("1005", {"duell-admin": ADMIN, "duell-pos": pos}, NOW)
        assert row["state"] == "dropped" and set(row["repos"]) == {"duell-admin", "duell-pos"}  # the more pressing one


# ---- compared with Timeline -------------------------------------------------------------------------------
NEWEST = {"duell-admin": rn._ref(ADMIN[-1])}


def _flags(issue, stage, complete=True, timeline=None):
    return [(f["key"], f["level"]) for f in rn.note_flags(rn.ticket_row(issue, {"duell-admin": ADMIN}, NOW), stage, NEWEST, complete,
                                                          timeline=timeline)]


def _timeline(stage_status, release_state="before qa", **stages):
    return {"release_state": release_state, "stage_status": stage_status, "stages": stages}


class TestFlags:
    def test_dropped_is_red_unless_timeline_is_back_in_development(self):
        assert _flags("1004", "in qa") == [("dropped", "missing")]
        assert _flags("1004", "qa approved") == [("dropped", "missing")]
        assert _flags("1004", "live") == [("dropped", "missing")]
        assert _flags("1004", None) == [("dropped", "missing")]
        assert _flags("1004", "before qa") == [("dropped", "warn")]
        text = rn.note_flags(rn.ticket_row("1004", {"duell-admin": ADMIN}, NOW), "in qa", NEWEST)[0]["text"]
        assert "v3-qa of 26.11.2026" in text and "v4-qa of 03.12.2026" in text and "In QA" in text

    def test_in_qa_but_not_in_the_newest_qa_release(self):
        assert _flags("9999", "in qa") == [("qa_not_in_release", "missing")]
        assert _flags("9999", "qa blocked") == [("qa_not_in_release", "warn")]
        flags = rn.note_flags(rn.ticket_row("1001", {"duell-admin": ADMIN}, NOW), "in qa", NEWEST)
        assert [f["key"] for f in flags] == ["qa_not_in_release"]  # not also "released, not live"
        assert "went to production in duell-admin v1 of 10.11.2026" in flags[0]["text"]

    def test_nothing_is_concluded_from_absence_when_a_repo_was_not_read(self):
        assert _flags("9999", "in qa", complete=False) == []
        assert _flags("9999", "qa approved", complete=False) == []

    def test_approved_released_and_stage_behind(self):
        assert _flags("9999", "qa approved") == [("approved_not_in_release", "missing")]
        assert _flags("1001", "qa approved") == [("released_not_live", "warn")]
        assert _flags("1006", "before qa") == [("released_not_live", "warn")]
        assert _flags("1002", "before qa") == [("on_qa_before_qa", "warn")]
        assert _flags("1002", "live") == [("live_only_on_qa", "warn")]

    def test_on_qa_while_timeline_waits_for_qa_to_start_is_not_a_check(self):
        # #4840: development and testing done, code on the QA server, QA not started yet (not in the developer's hands)
        pending = _timeline("QA pending", Development="done", Testing="done", QA="not started")
        assert _flags("1002", "before qa", timeline=pending) == [("awaiting_qa", "wait")]
        text = rn.note_flags(rn.ticket_row("1002", {"duell-admin": ADMIN}, NOW), "before qa", NEWEST, timeline=pending)[0]["text"]
        assert "Before QA (QA pending)" in text and "waiting for a tester to start QA" in text
        assert _flags("1002", "before qa", timeline=_timeline("Testing completed")) == [("awaiting_qa", "wait")]
        # the stages alone say it when the stage name is something else
        assert _flags("1002", "before qa", timeline=_timeline("", Development="done", Testing="skipped", QA="not started")) == [
            ("awaiting_qa", "wait")]

    def test_on_qa_while_timeline_is_still_in_development_is_a_check_with_the_stage_in_brackets(self):
        dev = _timeline("Development in progress", Development="in progress", Testing="not started", QA="not started")
        assert _flags("1002", "before qa", timeline=dev) == [("on_qa_before_qa", "warn")]
        text = rn.note_flags(rn.ticket_row("1002", {"duell-admin": ADMIN}, NOW), "before qa", NEWEST, timeline=dev)[0]["text"]
        assert text.endswith("but Timeline is still Before QA (Development in progress).")
        assert not pc.waiting_for_qa(_timeline("QA pending", release_state="in qa"))
        assert not pc.waiting_for_qa(None)

    def test_stage_label_adds_timelines_own_stage_name_only_when_it_says_more(self):
        assert rn.stage_label("before qa", {"stage_status": "QA pending"}) == "Before QA (QA pending)"
        assert rn.stage_label("live", {"stage_status": "Live"}) == "Live"
        assert rn.stage_label("in qa") == "In QA" and rn.stage_label(None) == ""

    def test_agreeing_tickets_have_no_flags(self):
        assert _flags("1003", "in qa", timeline=_timeline("QA in progress", release_state="in qa")) == [("long_on_qa", "info")]

        for issue, stage in [("1001", "live"), ("1002", "in qa"), ("1002", "qa approved"), ("9999", "before qa"), ("9999", "live")]:
            assert _flags(issue, stage) == [], (issue, stage)

    def test_long_on_qa_is_information(self):
        assert _flags("1003", "in qa") == [("long_on_qa", "info")]

    def test_long_on_qa_starts_at_three_qa_releases_or_two_weeks(self):
        def on_qa(days, rounds):
            row = {"state": "on_qa", "since": rn._ref(ADMIN[0]), "last_qa": rn._ref(ADMIN[-1]), "last_prod": None,
                   "qa_rounds": rounds, "days_on_qa": days, "gone_in": None}
            ticket = {"state": "on_qa", "repos": {"duell-admin": row}}
            return [f["key"] for f in rn.note_flags(ticket, "in qa", NEWEST)]
        assert on_qa(13, 2) == []
        assert on_qa(14, 2) == ["long_on_qa"]  # two weeks
        assert on_qa(9, 3) == ["long_on_qa"]  # carried through three QA releases (#6193: 3 releases, 15 days)
        assert on_qa(40, 5) == ["long_on_qa"] and _flags("1003", "live") == [("live_only_on_qa", "warn")]  # live: said otherwise


# ---- the release date on Timeline's Roadmap -----------------------------------------------------------------
TODAY = dt.date(2026, 12, 4)


def _plan_flags(issue, release_state, release_date, stage_status=""):
    timeline = {"release_state": release_state, "release_date": release_date, "stage_status": stage_status, "stages": {}}
    ticket = rn.ticket_row(issue, {"duell-admin": ADMIN}, NOW)
    plan = pc.planned_release(timeline, ticket["state"] == "released", TODAY)
    return rn.plan_flags(ticket, plan, {"duell-admin": ADMIN}, rn.stage_label(release_state, timeline))


class TestPlanFlags:
    def test_a_production_release_after_the_date_left_it_out(self):
        flags = _plan_flags("1003", "qa approved", "2026-11-20")
        assert [(f["key"], f["level"]) for f in flags] == [("release_missed", "warn")]  # a check, never a mismatch
        assert flags[0]["text"] == ("Planned for production on 20.11.2026 (Timeline's Roadmap), but the production release "
                                    "duell-admin v2 of 24.11.2026 does not list it.")

    def test_no_production_release_since_the_date(self):
        flags = _plan_flags("1003", "qa approved", "2026-11-28")
        assert [(f["key"], f["level"]) for f in flags] == [("release_late", "warn")]
        assert "6 days ago, and no production release of duell-admin has been published since" in flags[0]["text"]

    def test_it_went_out_after_the_date_and_came_back_for_more(self):
        assert _plan_flags("1002", "in qa", "2026-11-22") == []  # v2 of 24.11 lists it; it is on QA again since

    def test_a_near_date_that_is_not_ready(self):
        flags = _plan_flags("1003", "in qa", "2026-12-06", "QA in progress")
        assert [(f["key"], f["level"]) for f in flags] == [("release_not_ready", "warn")]
        assert flags[0]["text"] == "Planned for production on 06.12.2026 (in 2 days), but Timeline says In QA (QA in progress)."
        off_qa = _plan_flags("9999", "before qa", "2026-12-05", "Development in progress")[0]["text"]
        assert "(tomorrow), but Timeline says Before QA (Development in progress), and no current QA release lists it." in off_qa

    def test_ready_released_or_far_off_is_fine(self):
        assert _plan_flags("1003", "qa approved", "2026-12-06") == []  # QA approved: ready
        assert _plan_flags("1003", "in qa", "2026-12-20") == []  # not near yet
        assert _plan_flags("1001", "live", "2026-11-01") == []  # released
        assert _plan_flags("1003", "in qa", None) == []  # no date set


# ---- the report ---------------------------------------------------------------------------------------------
POS_URL = "https://github.com/Panteon-norway/duell-pos"


def _pages():
    admin = [_release("v1-qa", "2026-11-05", ["1001", "1004"]), _release("v1", "2026-11-10", ["1001"]),
             _release("v2-qa", "2026-11-19", ["1003"]), _release("old", "2025-06-01", ["1001"])]
    pos = [_release("p1-qa", "2026-11-26", ["1004", "2000"], repo_url=POS_URL)]
    return {"Panteon-norway/duell-admin": sorted(admin, key=lambda r: r["published_at"], reverse=True),
            "Panteon-norway/duell-pos": pos}


STATUS = {
    "1001": {"issue_id": "1001", "title": "Shipped one", "release_state": "live", "task_status": "open", "project_id": 16, "stages": {}},
    "1003": {"issue_id": "1003", "title": "", "release_state": "before qa", "task_status": "open", "project_id": 16, "stages": {}},
    "1004": {"issue_id": "1004", "title": "Lost one", "release_state": "in qa", "task_status": "open", "project_id": 16, "stages": {}},
    "1005": {"issue_id": "1005", "title": "Closed one", "release_state": "live", "task_status": "closed"},
    "1006": {"issue_id": "1006", "error": "not found"},
}


class TestReport:
    def build(self, **kwargs):
        args = dict(runner=fake_runner(_pages()), now=NOW, subscribed=lambda: {"1001", 1003, "1004", "1005", "1006"},
                    status_lookup=lambda ids: [STATUS[i] for i in ids])
        args.update(kwargs)
        return rn.build_release_notes(**args)

    def test_releases_newest_first_with_your_tickets_marked(self):
        steps = []
        report = self.build(progress=steps.append)
        assert [r["tag"] for r in report["releases"]] == ["p1-qa", "v2-qa", "v1", "v1-qa"]  # "old" is outside the window
        by_tag = {r["tag"]: r for r in report["releases"]}
        assert by_tag["v2-qa"]["current"] and by_tag["v1"]["current"] and by_tag["p1-qa"]["current"] and not by_tag["v1-qa"]["current"]
        assert by_tag["p1-qa"]["mine"] == ["1004"] and by_tag["p1-qa"]["tickets"] == ["1004", "2000"]
        assert by_tag["p1-qa"]["repo"] == "duell-pos" and by_tag["p1-qa"]["url"].startswith(POS_URL)
        assert report["newest_qa"]["duell-admin"]["tag"] == "v2-qa" and report["since"] == "2025-12-04"
        assert report["subscribed_only"] and report["errors"] == {} and report["timeline_error"] is None
        assert steps[0].startswith("Reading the tickets you are subscribed to")

    def test_only_subscribed_tickets_closed_ones_left_out_worst_first(self):
        report = self.build()
        assert [t["issue"] for t in report["tickets"]] == ["1004", "1003", "1001", "1006"]
        assert report["closed"] == ["1005"]
        lost = report["tickets"][0]
        assert lost["title"] == "Lost one" and lost["state"] == "dropped"  # the more pressing of its two repos
        assert lost["repos"]["duell-pos"]["state"] == "on_qa"  # p1-qa is duell-pos's newest QA release
        assert lost["repos"]["duell-admin"]["state"] == "dropped" and lost["flags"][0]["key"] == "dropped"
        assert report["tickets"][1]["flags"][0]["key"] == "on_qa_before_qa"
        assert report["tickets"][1]["title"] == "Ticket 1003"  # Timeline gave no title: the note's
        assert report["tickets"][2]["flags"] == [] and report["tickets"][3]["timeline"] is None

    def test_the_timeline_row_reaches_the_flags(self):
        status = {**STATUS, "1003": {**STATUS["1003"], "stage_status": "QA pending"}}
        report = self.build(status_lookup=lambda ids: [status[i] for i in ids])
        waiting = next(t for t in report["tickets"] if t["issue"] == "1003")
        assert [(f["key"], f["level"]) for f in waiting["flags"]] == [("awaiting_qa", "wait"), ("long_on_qa", "info")]
        assert waiting["timeline"]["stage_status"] == "QA pending"

    def test_the_roadmap_release_date_reaches_the_ticket(self):
        status = {**STATUS, "1003": {**STATUS["1003"], "release_state": "qa approved", "release_date": "2026-11-12"}}
        report = self.build(status_lookup=lambda ids: [status[i] for i in ids])
        t = next(t for t in report["tickets"] if t["issue"] == "1003")
        assert t["timeline"]["release_date"] == "2026-11-12" and t["plan"]["state"] == "late"
        assert [f["key"] for f in t["plan"]["flags"]] == ["release_late"]  # v1 of 10.11 came before the date, none since
        assert not any(f["key"].startswith("release_") for f in t["flags"])  # its own list, not a mismatch
        assert next(t for t in report["tickets"] if t["issue"] == "1001")["plan"] is None

    def test_a_timeline_failure_keeps_the_notes(self):
        def broken(ids):
            raise PermissionError("token expired")
        report = self.build(status_lookup=broken)
        assert report["timeline_error"] == "token expired" and len(report["releases"]) == 4
        assert all(t["timeline"] is None for t in report["tickets"])
        assert [f["key"] for f in report["tickets"][0]["flags"]] == ["dropped"]  # the notes alone still say it

    def test_an_unreadable_repo_is_listed_not_fatal(self):
        report = self.build(runner=fake_runner(_pages(), fail={"Panteon-norway/duell-pos": "HTTP 403"}))
        assert "duell-pos" in report["errors"] and {r["repo"] for r in report["releases"]} == {"duell-admin"}
        assert all(t["unread"] == ["duell-pos"] for t in report["tickets"])

    def test_a_draft_is_listed_but_never_counted(self):
        pages = _pages()
        draft = _release("v2", "2026-12-02", ["1003", "1004"], draft=True, published_at=None, id=7,
                         name="Draft Release note 05.12.2026 v2")
        pages["Panteon-norway/duell-admin"].insert(0, draft)
        report = self.build(runner=fake_runner(pages))
        first = report["releases"][0]
        assert first["draft"] and first["tag"] == "v2" and not first["current"] and first["mine"] == ["1003", "1004"]
        assert [r["tag"] for r in report["releases"][1:]] == ["p1-qa", "v2-qa", "v1", "v1-qa"]
        by_issue = {t["issue"]: t for t in report["tickets"]}
        assert by_issue["1003"]["state"] == "on_qa" and by_issue["1004"]["state"] == "dropped"  # as without the draft
        assert [(d["tag"], d["planned_for"]) for d in by_issue["1003"]["drafts"]] == [("v2", "2026-12-05")]
        assert by_issue["1001"]["drafts"] == [] and report["newest_qa"]["duell-admin"]["tag"] == "v2-qa"
        assert rn.apply_ignored(report, {"1003": {"title": "", "note": "", "ignored_at": "2026-12-04T10:00:00"}})["releases"][0]["mine"] == ["1004"]

    def test_an_upcoming_draft_explains_what_it_will_publish(self):
        pages = _pages()
        status = {**STATUS, "1003": {**STATUS["1003"], "release_state": "live", "release_date": "2026-11-12"},
                  "1001": {**STATUS["1001"], "release_state": "in qa"}}
        drafts = [_release("v3", "2026-12-03", ["1003"], draft=True, published_at=None, id=9, name="Draft Release note 05.12.2026 v3"),
                  _release("v2", "2026-12-01", ["1001"], draft=True, published_at=None, id=8),  # older: a leftover
                  _release("v3-qa", "2026-12-02", ["1001"], draft=True, published_at=None, id=7)]
        pages["Panteon-norway/duell-admin"][:0] = drafts
        report = self.build(runner=fake_runner(pages), status_lookup=lambda ids: [status[i] for i in ids])
        by_tag = {r["tag"]: r for r in report["releases"] if r["draft"]}
        assert by_tag["v3"]["upcoming"] and not by_tag["v2"]["upcoming"] and by_tag["v3-qa"]["upcoming"]
        live = next(t for t in report["tickets"] if t["issue"] == "1003")
        assert live["state"] == "on_qa" and live["flags"] == []  # deployed, its production note not published yet
        assert live["plan"]["state"] == "live" and live["drafts"][0]["upcoming"]
        in_qa = next(t for t in report["tickets"] if t["issue"] == "1001")
        assert in_qa["flags"] == []  # In QA, and the QA release being prepared lists it
        pages["Panteon-norway/duell-admin"].pop(2)  # without the QA draft the leftover production draft explains nothing
        report = self.build(runner=fake_runner(pages), status_lookup=lambda ids: [status[i] for i in ids])
        assert [f["key"] for f in next(t for t in report["tickets"] if t["issue"] == "1001")["flags"]] == ["qa_not_in_release"]
        without = self.build(status_lookup=lambda ids: [status[i] for i in ids])
        assert [f["key"] for f in next(t for t in without["tickets"] if t["issue"] == "1003")["flags"]] == ["live_only_on_qa"]

    def test_an_upcoming_draft_with_the_same_tag_as_a_published_release_is_a_leftover(self):
        drafts = [{**rn.shape_release(_release("v1", "2026-12-01", [], draft=True, published_at=None, id=1), "duell-admin")},
                  {**rn.shape_release(_release("v9-qa", "2026-11-01", [], draft=True, published_at=None, id=2), "duell-admin")}]
        rn.mark_upcoming(drafts, {"duell-admin": _shaped("duell-admin", [_release("v1", "2026-12-02", [])])})
        assert [d["upcoming"] for d in drafts] == [False, True]

    def test_an_unknown_subscription_list_fails_the_build(self):
        def broken():
            raise ValueError("No Timeline project is set up.")
        with pytest.raises(ValueError):
            self.build(subscribed=broken)

    def test_without_a_subscription_list_every_listed_ticket_is_included(self):
        report = self.build(subscribed=None, status_lookup=None)
        assert sorted(t["issue"] for t in report["tickets"]) == ["1001", "1003", "1004", "2000"]
        assert not report["subscribed_only"]


# ---- the ignore list -----------------------------------------------------------
def test_ignore_list_round_trip(tmp_path):
    base = str(tmp_path)
    assert rn.ignored_tickets(base) == {}
    assert not (tmp_path / "database").exists()  # reading creates nothing
    rn.ignore_ticket(base, "#6110", "went live with another ticket", "Omit taxCode", now=NOW)
    assert rn.ignored_tickets(base) == {"6110": {"title": "Omit taxCode", "note": "went live with another ticket",
                                                  "ignored_at": "2026-12-04T12:00:00"}}
    rn.ignore_ticket(base, "6110", "", "Omit taxCode", now=NOW + dt.timedelta(hours=1))  # again: replaces the note
    assert rn.ignored_tickets(base)["6110"]["note"] == "" and rn.ignored_tickets(base)["6110"]["ignored_at"] == "2026-12-04T13:00:00"
    with pytest.raises(ValueError):
        rn.ignore_ticket(base, "6110; DROP")
    rn.unignore_ticket(base, "6110")
    assert rn.ignored_tickets(base) == {}
    with pytest.raises(LookupError):
        rn.unignore_ticket(base, "6110")


def test_apply_ignored_moves_tickets_and_keeps_the_report():
    report = {
        "tickets": [{"issue": "6110", "title": "Omit taxCode", "state": "dropped", "flags": [{"level": "missing"}]},
                    {"issue": "5116", "title": "Staging", "state": "on_qa", "flags": []}],
        "releases": [{"tag": "v2.2.5.3-qa", "mine": ["6110", "5116"]}, {"tag": "v1.0.4.1-qa", "mine": ["5116"]}],
    }
    ignored = {"6110": {"title": "Omit taxCode", "note": "not a mismatch", "ignored_at": "2026-12-04T10:00:00"},
               "4000": {"title": "Old one", "note": "", "ignored_at": "2026-12-03T10:00:00"}}
    shown = rn.apply_ignored(report, ignored)
    assert [t["issue"] for t in shown["tickets"]] == ["5116"]
    assert [r["mine"] for r in shown["releases"]] == [["5116"], ["5116"]]
    assert shown["releases"][1] is report["releases"][1]  # untouched releases are not copied
    first, second = shown["ignored"]  # newest first
    assert first["issue"] == "6110" and first["state"] == "dropped" and first["ignored"]["note"] == "not a mismatch"
    # a ticket the report has no row for (unsubscribed or closed) still shows, so it can be brought back
    assert second == {"issue": "4000", "title": "Old one", "state": "none", "repos": {}, "flags": [], "absent": True,
                      "ignored": ignored["4000"]}
    assert [t["issue"] for t in report["tickets"]] == ["6110", "5116"] and report["releases"][0]["mine"] == ["6110", "5116"]
    assert "ignored" not in report
    assert rn.apply_ignored(None, ignored) is None
    assert rn.apply_ignored(report, {})["ignored"] == []


def test_coverage_keeps_its_own_ignore_list(tmp_path):
    base = str(tmp_path)
    rn.ignore_ticket(base, "6110", "not a mismatch", "Omit taxCode", now=NOW)
    rn.ignore_ticket(base, "4542", "reverted on purpose", "Stock", now=NOW, page="coverage")
    assert list(rn.ignored_tickets(base)) == ["6110"]  # Releases' list
    assert rn.ignored_tickets(base, page="coverage") == {"4542": {"title": "Stock", "note": "reverted on purpose",
                                                                  "ignored_at": "2026-12-04T12:00:00"}}
    with pytest.raises(LookupError):
        rn.unignore_ticket(base, "6110", page="coverage")  # ignored on Releases only
    rn.unignore_ticket(base, "4542", page="coverage")
    assert rn.ignored_tickets(base, page="coverage") == {} and list(rn.ignored_tickets(base)) == ["6110"]
    with pytest.raises(ValueError):
        rn.ignored_tickets(base, page="planner; DROP")
