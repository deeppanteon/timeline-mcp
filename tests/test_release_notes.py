"""release_notes: parsing GitHub release notes and comparing your tickets with Timeline, over a fake gh runner."""
import datetime as dt
import json

import pytest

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
        assert rn.shape_release(_release("v1", "2026-12-01", ["1111"], draft=True), "duell-admin") is None
        shaped = rn.shape_release(_release("v1", "2026-12-01", ["1111", "2222", "1111"], html_url="javascript:alert(1)"), "duell-admin")
        assert shaped["url"] == "" and shaped["tickets"] == ["1111", "2222"] and shaped["kind"] == "prod"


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


def _flags(issue, stage, complete=True):
    return [(f["key"], f["level"]) for f in rn.note_flags(rn.ticket_row(issue, {"duell-admin": ADMIN}, NOW), stage, NEWEST, complete)]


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

    def test_agreeing_tickets_have_no_flags(self):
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
