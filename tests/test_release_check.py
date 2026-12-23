"""release_check: parsing helpers and the PR guard report over a fake git/gh runner."""
import json

import pytest
from starlette.testclient import TestClient

import dashboard
import release_check as rc


class TestParsing:
    @pytest.mark.parametrize("subject,branch", [
        ("Merge pull request #671 from Panteon-norway/5627-product-search", "5627-product-search"),
        ("Merge branch '4107-serial-number' into qa-release", "4107-serial-number"),
        ("Merge remote-tracking branch 'origin/3627-loomis' into qa-release", "3627-loomis"),
        ("Merge 4054 In qa-release", "4054"),
        ("Merge branch 'master' into qa-release", None),
        ("Merge remote-tracking branch 'origin/qa-release' into qa-release", None),
        ("Merge branch 'qa-release' of https://github.com/Panteon-norway/duell-admin into qa-release", None),
        ("Fix typo", None),
    ])
    def test_merged_branch(self, subject, branch):
        assert rc.merged_branch(subject) == branch

    def test_task_ids(self):
        assert rc.task_id_from_branch("temp-4608-general-settings") == "4608"
        assert rc.task_id_from_branch("pos-settings-error-logs-fixes") is None
        assert rc.task_id_from_title("PROD: #6034 - BUG: x") == "6034"
        assert rc.task_id_from_title("PROD : 4128 event channel") == "4128"
        assert rc.pr_task_id({"title": "PROD: fix", "headRefName": "5749-bug"}) == "5749"

    def test_release_entry_normalizes_levels(self):
        body = " - #4128 - Event channel\n    - Implement UI as per figma\n        - Sub point here\n - #1 - Other\n"
        entry = rc.release_entry(body, "4128")
        assert entry["title"] == "Event channel"
        assert entry["bullets"] == [(1, "Implement UI as per figma"), (2, "Sub point here")]
        assert entry["indent_ok"] is False
        assert rc.release_entry("- #4128 - Event channel\n  - Added the form tabs\n", "4128")["indent_ok"] is True
        assert rc.release_entry(body, "999") is None


# ---- the guard report over a fake repo ---------------------------------------
LOG = "\n".join([
    "m4\x1fq3 b4\x1f2026-10-16T12:00:00+02:00\x1fMerge pull request #9 from Panteon-norway/2222-two",
    "m3\x1fq2 b3\x1f2026-10-15T12:00:00+02:00\x1fMerge branch 'hotfix-logs' into qa-release",
    "m2\x1fq1 b2\x1f2026-10-14T12:00:00+02:00\x1fMerge branch 'master' into qa-release",
    "m1\x1fq0 b1\x1f2026-10-13T12:00:00+02:00\x1fMerge remote-tracking branch 'origin/1111-one' into qa-release",
    "m0\x1fqx b0\x1f2026-10-12T12:00:00+02:00\x1fMerge branch '3333-shipped' into qa-release",
])


def _pr(number, title, branch, body, oid="tip", **extra):
    return {"number": number, "title": title, "headRefName": branch, "headRefOid": oid, "body": body,
            "isDraft": False, "createdAt": "2026-10-10T08:00:00Z", "reviewDecision": "", "mergeable": "MERGEABLE",
            "statusCheckRollup": [], "url": f"https://github.com/x/pull/{number}", "author": {"login": "dev"}, **extra}


def _gh_outputs():
    return {
        ("pr", "list", "--base", "qa-release", "--state", "open"): [
            _pr(10, "QA: 4444 four", "4444-four", "- #4444 - Four\n  - Added the fourth thing\n")],
        ("pr", "list", "--base", "master", "--state", "open"): [
            _pr(11, "PROD: #1111 - One", "1111-one", "- #1111 - One\n  - Changed the first screen\n", oid="b1"),
            _pr(12, "PROD: #5555 - Five", "5555-five", "- #5555 - Five\n  - Direct fix for five\n", oid="z9"),
            _pr(13, "PROD: quick css fix", "css-fix", "", oid="z8", isDraft=True),
            _pr(14, "PROD: #2222 - Two", "2222-two", "- #2222 - Two\n  - Updated the second report\n", oid="z7")],
        ("pr", "list", "--base", "qa-release", "--state", "merged"): [
            {"number": 9, "headRefName": "2222-two", "title": "QA: 2222", "body": "- #2222 - Two\n  - Updated the second report\n"}],
        ("pr", "list", "--base", "master", "--state", "merged"): [
            {"number": 7, "headRefName": "3333-shipped", "title": "PROD: #3333 - Shipped", "url": "https://github.com/x/pull/7"}],
        ("release", "list"): [{"tagName": "v1.0.3.1", "isDraft": False, "publishedAt": "2026-10-16T01:00:00Z"}],
    }


def _gh_pos_outputs():
    return {
        ("pr", "list", "--base", "qa-release", "--state", "open"): [
            _pr(1540, "QA: #9998 - Pos open", "9998-pos-open", "- #9998 - Pos open\n  - x\n")],
        ("pr", "list", "--base", "qa-release", "--state", "merged"): [
            {"number": 1530, "headRefName": "9999-Pos-work", "title": "QA: #9999 - Pos work", "url": "https://github.com/p/pull/1530"}],
    }


POS_HEADS = ["9999-Pos-work", "9998-pos-open", "master", "qa-release", "prod-release", "7001-shipped-direct", "7002-not-shipped"]
# branches GitHub reports as already merged into a base (compare status "behind")
COMPARE_BEHIND = {"prod-release": {"7001-shipped-direct"}, "qa-release": {"7001-shipped-direct"}}


def fake_runner(calls, pos_ok=True):
    gh = _gh_outputs()
    gh_pos = _gh_pos_outputs()

    def run(args, cwd, timeout):
        calls.append(tuple(args))
        args = tuple(args)
        is_pos = cwd.endswith("duell-pos")
        if args[:3] == ("git", "remote", "get-url"):
            if is_pos:
                return 0, "git@github.com:Panteon-norway/duell-pos.git\n", ""
            return 0, "https://github.com/Panteon-norway/duell-admin.git\n", ""
        if is_pos and not pos_ok:
            return 128, "", "fatal: pos is unreachable"
        if args[:2] == ("gh", "api"):
            branch = args[2].split("...")[-1]
            return 0, ("behind\n" if branch in COMPARE_BEHIND.get(args[2].split("/compare/")[1].split("...")[0], ()) else "diverged\n"), ""
        if is_pos and args == ("git", "ls-remote", "--heads", "origin"):
            return 0, "".join(f"abc\trefs/heads/{b}\n" for b in POS_HEADS), ""
        if args[0] == "gh" and "Panteon-norway/duell-pos" in args:
            for key, value in gh_pos.items():
                if args[1:1 + len(key)] == key:
                    return 0, json.dumps(value), ""
            return 0, "[]", ""
        if args[:2] == ("git", "fetch"):
            return 0, "", ""
        if args[:2] == ("git", "log"):
            return 0, LOG + "\n", ""
        if args == ("git", "ls-remote", "--heads", "origin"):
            heads = ["1111-one", "2222-two", "6666-six", "master", "qa-release", "development", "feature-without-ticket"]
            return 0, "".join(f"abc\trefs/heads/{b}\n" for b in heads), ""
        if args == ("git", "rev-list", "origin/master"):
            return 0, "b0\nb2\nmaster1\n", ""  # 3333-shipped (b0) is already in master
        if args[:3] == ("git", "rev-list", "--no-merges"):
            counts = {"z9": "2\n", "z7": "0\n"}  # z7 differs from QA only by merges of master
            return (0, counts[args[4]], "") if args[4] in counts else (128, "", "fatal: bad object")
        if args == ("git", "rev-list", "origin/master..origin/qa-release"):
            return 0, "m4\nm3\nm1\nb1\nb3\nb4\n", ""
        if args[0] == "gh":
            for key, value in gh.items():
                if args[1:1 + len(key)] == key:
                    return 0, json.dumps(value), ""
        return 1, "", f"unexpected {args}"
    return run


STATUSES = {
    "1111": {"issue_id": "1111", "title": "One", "stage_status": "Going live pending", "release_state": "qa approved", "qa_approved": True},
    "2222": {"issue_id": "2222", "title": "Two", "stage_status": "QA in progress", "release_state": "in qa", "qa_approved": False},
    "4444": {"issue_id": "4444", "title": "Four", "stage_status": "Testing", "release_state": "before qa", "qa_approved": False},
    "5555": {"issue_id": "5555", "title": "Five", "stage_status": "Testing", "release_state": "before qa", "qa_approved": False},
    # Not in any PR or on qa-release: only reached through extra_ids.
    "6666": {"issue_id": "6666", "title": "Six", "project_id": 16, "stage_status": "QA in progress", "release_state": "in qa", "qa_approved": False},
    "7777": {"issue_id": "7777", "title": "Seven", "project_id": 99, "stage_status": "QA in progress", "release_state": "in qa", "qa_approved": False},
    "9999": {"issue_id": "9999", "title": "Pos work", "project_id": 16, "stage_status": "QA in progress", "release_state": "in qa", "qa_approved": False},
    "9998": {"issue_id": "9998", "title": "Pos open", "project_id": 16, "stage_status": "QA in progress", "release_state": "in qa", "qa_approved": False},
    "7001": {"issue_id": "7001", "title": "Shipped without a PR", "project_id": 16, "stage_status": "Live", "release_state": "live", "qa_approved": True},
    "7002": {"issue_id": "7002", "title": "Live pending", "project_id": 16, "stage_status": "Going live pending", "release_state": "qa approved", "qa_approved": True},
    "8888": {"issue_id": "8888", "title": "Eight", "project_id": 16, "stage_status": "QA in progress", "release_state": "in qa", "qa_approved": False},
    "3333": {"issue_id": "3333", "title": "Shipped", "project_id": 16, "stage_status": "Live", "release_state": "live", "qa_approved": True},
}


@pytest.fixture
def repo(tmp_path):
    (tmp_path / ".git").mkdir()
    return str(tmp_path)


@pytest.fixture
def pos(tmp_path):
    """A duell-pos checkout (the fake runner recognises it by its folder name)."""
    path = tmp_path / "duell-pos"
    (path / ".git").mkdir(parents=True)
    return str(path)


def test_guard_report_is_read_only_and_covers_only_your_tickets(repo, pos):
    calls, looked_up = [], []

    def lookup(ids):
        looked_up.append(list(ids))
        return [STATUSES[i] for i in ids]

    report = rc.build_report(repo, status_lookup=lookup, runner=fake_runner(calls), pos_dir=pos, extra_ids=["6666", "2222"])
    assert looked_up == [["6666", "2222"]]  # one lookup, only your tickets: not 1111/4444/5555 of the open PRs
    assert set(report) == {"generated_at", "fetched", "repo", "repo_dir", "guard", "prs", "timeline_error"}
    rows = {r["issue_id"]: r for r in report["guard"]["rows"]}
    assert set(rows) == {"6666", "2222"}
    assert _sections(report)["2222"][rc.ADMIN]["checks"][0]["message"] == "On qa-release"  # merged into qa-release
    # Read-only: the only commands are these, and no release list, CI rollup or PR bodies are read.
    assert {c[:2] for c in calls} <= {("git", "remote"), ("git", "fetch"), ("git", "log"), ("git", "rev-list"), ("git", "ls-remote"), ("gh", "pr"), ("gh", "api")}
    gh_pr = [c for c in calls if c[:2] == ("gh", "pr")]
    assert gh_pr and all(c[2] == "list" and c[c.index("--json") + 1] == "number,headRefName,title,url" for c in gh_pr)


def test_tickets_on_qa_leaves_out_what_is_in_master():
    merges = [
        {"branch": "2222-two", "merged": "b4"},
        {"branch": "hotfix-logs", "merged": "b3"},  # no ticket number
        {"branch": "1212-master-merged-in", "merged": "b5"},  # its own commits are all in master
        {"branch": "3333-shipped", "merged": "b0"},  # the tip itself is in master
        {"branch": None, "merged": "b2"},
    ]
    asked = []

    def shipped(sha):
        asked.append(sha)
        return sha == "b5"

    assert rc.tickets_on_qa(merges, {"b0"}, shipped) == {"2222"}
    assert asked == ["b4", "b5"]  # never for a tip already in master or a branch without a ticket
    assert rc.tickets_on_qa(merges, {"b0"}) == {"2222", "1212"}


def _guard_report(repo, pos, extra, runner=None, **kwargs):
    return rc.build_report(repo, status_lookup=lambda ids: [STATUSES[i] for i in ids], runner=runner or fake_runner([]),
                           extra_ids=extra, project_ok=lambda pid: pid == 16, pos_dir=pos, **kwargs)


def _sections(report):
    return {r["issue_id"]: {s["repo"]: s for s in r["sections"]} for r in report["guard"]["rows"]}


def test_report_guard_checks_your_tickets_of_this_project(repo, pos):
    looked_up = []

    def lookup(ids):
        looked_up.append(list(ids))
        return [STATUSES[i] for i in ids]

    report = rc.build_report(repo, status_lookup=lookup, runner=fake_runner([]), pos_dir=pos,
                             extra_ids=["6666", "7777", "3333", "1111", "6666"], project_ok=lambda pid: pid == 16)
    assert looked_up == [["6666", "7777", "3333", "1111"]]  # one lookup, no duplicates
    rows = {r["issue_id"]: r for r in report["guard"]["rows"]}
    assert set(rows) == {"6666", "3333"}  # 7777 is another project, and 1111's project is unknown
    admin = _sections(report)["6666"][rc.ADMIN]
    assert rows["6666"]["level"] == "missing" and admin["checks"][0]["can_create"] is True and admin["checks"][0]["repo"] == rc.ADMIN
    assert _sections(report)["3333"][rc.ADMIN]["checks"][0]["pr"]["number"] == 7  # live: merged into master
    assert report["guard"]["counts"] == {"ok": 1, "warn": 0, "missing": 1}
    assert report["guard"]["rows"][0]["issue_id"] == "6666"  # worst first
    assert _guard_report(repo, pos, [])["guard"]["rows"] == []  # no tickets of yours: nothing is checked


def test_ticket_with_work_in_only_one_repo_is_not_red_in_the_other(repo, pos):
    report = _guard_report(repo, pos, ["9999"])
    row = {r["issue_id"]: r for r in report["guard"]["rows"]}["9999"]
    sections = _sections(report)["9999"]
    assert row["level"] == "ok" and row["summary"] == "PRs in place"
    assert sections[rc.POS]["level"] == "ok" and sections[rc.POS]["checks"][0]["pr"]["number"] == 1530
    assert sections[rc.POS]["branches"] == ["9999-Pos-work"]
    assert sections[rc.ADMIN]["level"] == "none" and "the work is in duell-pos" in sections[rc.ADMIN]["note"]
    assert sections[rc.ADMIN]["checks"] == []


def test_ticket_with_no_branch_or_pr_anywhere_is_highlighted_in_both(repo, pos):
    report = _guard_report(repo, pos, ["8888"])
    row = {r["issue_id"]: r for r in report["guard"]["rows"]}["8888"]
    sections = _sections(report)["8888"]
    assert row["level"] == "missing"
    assert row["summary"] == "No branch or PR with 8888 in its name in duell-admin or duell-pos"
    assert sections[rc.ADMIN]["level"] == sections[rc.POS]["level"] == "missing"
    assert not any(c["can_create"] for sec in sections.values() for c in sec["checks"])  # nothing to create a PR from


def test_branch_in_admin_without_a_pr_offers_create_there(repo, pos):
    report = _guard_report(repo, pos, ["6666"])
    sections = _sections(report)["6666"]
    check = sections[rc.ADMIN]["checks"][0]
    assert check["can_create"] is True and check["branches"] == ["6666-six"] and not check["no_branch"]
    assert sections[rc.POS]["level"] == "none"


def test_open_pr_only_in_pos_counts_as_work_there(repo, pos):
    STATUSES_BACKUP = STATUSES["9998"]
    report = _guard_report(repo, pos, ["9998"])
    sections = _sections(report)["9998"]
    assert sections[rc.POS]["level"] == "warn" and "still open" in sections[rc.POS]["checks"][0]["message"]
    assert sections[rc.ADMIN]["level"] == "none" and STATUSES_BACKUP


def test_pos_branch_merged_straight_into_prod_release_is_not_flagged(repo, pos):
    calls = []
    report = _guard_report(repo, pos, ["7001", "7002"], runner=fake_runner(calls))
    sections = _sections(report)
    assert sections["7001"][rc.POS]["level"] == "ok"
    assert [c["message"] for c in sections["7001"][rc.POS]["checks"]] == ["Already in prod-release"]
    # live pending, branch not merged anywhere and no PR: the Prod PR is what is missing, and it can be created
    prod = sections["7002"][rc.POS]["checks"][-1]
    assert (prod["base"], prod["level"], prod["can_create"]) == ("prod-release", "missing", True)
    api = [c for c in calls if c[:2] == ("gh", "api")]
    assert api and len(api) == len(set(api))  # each branch/base pair is asked once, even with the dry pass and the real one
    assert all(c[2].startswith("repos/Panteon-norway/duell-pos/compare/") for c in api)  # never for duell-admin


def test_unreadable_pos_is_reported_not_blamed(repo, pos):
    report = _guard_report(repo, pos, ["8888", "6666"], runner=fake_runner([], pos_ok=False))
    guard = report["guard"]
    assert "duell-pos" in guard["errors"] and "unreachable" in guard["errors"]["duell-pos"]
    sections = _sections(report)
    # 8888 has nothing in admin, but the work may be in the repo that couldn't be read: not "missing everywhere"
    assert sections["8888"][rc.POS]["level"] == "unknown" and sections["8888"][rc.ADMIN]["level"] == "none"
    row = {r["issue_id"]: r for r in guard["rows"]}["8888"]
    assert row["level"] == "warn" and "duell-pos" in row["summary"]
    assert {r["issue_id"]: r for r in guard["rows"]}["6666"]["level"] == "missing"  # admin side is still judged


def test_missing_pos_checkout_is_an_error_entry(repo, tmp_path):
    report = _guard_report(repo, str(tmp_path / "nope"), ["6666"])
    assert "No duell-pos checkout" in report["guard"]["errors"]["duell-pos"]
    assert report["guard"]["rows"][0]["level"] == "missing"  # duell-admin still checked


def test_report_prs_list_every_ticket_whatever_the_guard_keeps(repo, pos):
    report = _guard_report(repo, pos, ["9999", "6666", "3333", "7777"])
    prs = report["prs"]
    assert prs["9999"][rc.POS]["prs"]["qa-release"]["number"] == 1530 and prs["9999"][rc.POS]["prs"]["qa-release"]["state"] == "merged"
    assert prs["9999"][rc.POS]["branch"] is True and prs["9999"][rc.ADMIN] == {"prs": {"qa-release": None, "master": None}, "branch": False}
    assert prs["6666"][rc.ADMIN]["branch"] is True and not any(prs["6666"][rc.ADMIN]["prs"].values())
    assert prs["3333"][rc.ADMIN]["prs"]["master"]["number"] == 7
    assert "7777" in prs and "7777" not in {r["issue_id"] for r in report["guard"]["rows"]}  # another project: not judged, still listed
    unread = _guard_report(repo, pos, ["9999"], runner=fake_runner([], pos_ok=False))["prs"]["9999"]
    assert set(unread) == {rc.ADMIN}  # a repository that could not be read is left out, not "no PR"


def test_report_guard_keeps_the_button_when_branches_cannot_be_listed(repo, pos):
    inner = fake_runner([])

    def runner(args, cwd, timeout):
        if tuple(args)[:2] == ("git", "ls-remote") and not cwd.endswith("duell-pos"):
            return 128, "", "fatal: unable to access"
        return inner(args, cwd, timeout)

    report = _guard_report(repo, pos, ["8888"], runner=runner)
    check = _sections(report)["8888"][rc.ADMIN]["checks"][0]
    assert check["can_create"] is True and check["no_branch"] is False and check["message"] == "No PR into qa-release"


def test_report_guard_without_a_filter_keeps_every_extra(repo, pos):
    report = rc.build_report(repo, status_lookup=lambda ids: [STATUSES[i] for i in ids], runner=fake_runner([]),
                             extra_ids=["7777"], pos_dir=pos)
    assert "7777" in {r["issue_id"] for r in report["guard"]["rows"]}


def test_timeline_failure_keeps_git_side(repo):
    def lookup(ids):
        raise PermissionError("Panteon credentials rejected")

    report = rc.build_report(repo, status_lookup=lookup, runner=fake_runner([]), extra_ids=["6666"])
    assert report["timeline_error"] == "Panteon credentials rejected"
    assert report["guard"]["rows"] == [] and report["guard"]["timeline_error"] == "Panteon credentials rejected"


def test_no_fetch_skips_git_fetch(repo):
    calls = []
    rc.build_report(repo, status_lookup=None, fetch=False, runner=fake_runner(calls))
    assert not any(c[:2] == ("git", "fetch") for c in calls)


def test_rejects_other_repos(repo, tmp_path):
    def runner(args, cwd, timeout):
        return 0, "git@github.com:someone/else.git\n", ""
    with pytest.raises(rc.ReleaseCheckError, match="not a duell-admin checkout"):
        rc.build_report(repo, runner=runner)
    with pytest.raises(rc.ReleaseCheckError, match="No duell-admin checkout"):
        rc.build_report(str(tmp_path / "missing"), runner=runner)


def test_git_failure_raises(repo):
    def runner(args, cwd, timeout):
        if args[:2] == ("git", "fetch"):
            return 128, "", "fatal: could not read from remote\n"
        return fake_runner([])(args, cwd, timeout)
    with pytest.raises(rc.ReleaseCheckError, match="could not read from remote"):
        rc.build_report(repo, runner=runner)


# ---- dashboard endpoints ------------------------------------------------
@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setenv("PANTEON_BEARER_TOKEN", "tok")
    seen = {}

    def builder(repo_dir=None, status_lookup=None, **kwargs):
        seen["repo_dir"] = repo_dir
        return {"generated_at": "2026-10-16T12:00:00+02:00", "guard": {"rows": [], "checked": 0}}

    app = dashboard.create_app(user_id=135, base_dir=str(tmp_path), repo_dir="/x/duell-admin", release_builder=builder)
    client = TestClient(app, base_url="http://127.0.0.1:8765")
    client.seen = seen
    return client


def test_the_release_page_endpoints_are_gone(client):
    assert client.get("/api/release").status_code == 404
    assert client.get("/api/release/progress").status_code == 404
    assert client.post("/api/release", headers={"X-Timeline-Desk": "1"}).status_code in (404, 405)
    assert client.seen == {}


def test_guard_refresh_needs_header(client):
    assert client.post("/api/pr-guard").status_code == 403 and client.seen == {}
    response = client.post("/api/pr-guard", headers={"X-Timeline-Desk": "1"})
    assert response.status_code == 200 and response.json() == {"guard": {"rows": [], "checked": 0}, "generated_at": "2026-10-16T12:00:00+02:00"}
    assert client.seen["repo_dir"] == "/x/duell-admin"
    assert client.get("/api/pr-guard").json()["guard"]["checked"] == 0


def test_guard_errors_map_to_502(monkeypatch, tmp_path):
    def builder(**kwargs):
        raise rc.ReleaseCheckError("`gh` is not installed.")
    app = dashboard.create_app(user_id=135, base_dir=str(tmp_path), release_builder=builder)
    response = TestClient(app, base_url="http://127.0.0.1:8765").post("/api/pr-guard", headers={"X-Timeline-Desk": "1"})
    assert response.status_code == 502 and response.json()["error"] == "`gh` is not installed."


def test_web_files_revalidate(client):
    assert client.get("/").headers["cache-control"] == "no-cache"
    assert client.get("/static/app.js").headers["cache-control"] == "no-cache"


# ---- stage vs PR guard --------------------------------------------------
def _found(number, state, base="master"):
    return {"number": number, "url": f"https://github.com/x/pull/{number}", "title": "", "branch": "b", "state": state}


HAS_BRANCH = {"5000": ["5000-fix"]}


def _facts(prs=None, branches=None, on_qa=False):
    return {"pr_index": {"5000": prs} if prs else {}, "branch_index": branches, "on_qa": {"5000"} if on_qa else set()}


def _guard(state, qa=(), master=(), on_qa=False, branches=HAS_BRANCH, pos=None, errors=None):
    """The one ticket's row, with duell-admin's checks at row["checks"] (duell-pos is empty unless given)."""
    admin = _facts({"qa-release": list(qa), "master": list(master)}, branches, on_qa)
    ticket = {"issue_id": "5000", "title": "T", "release_state": state, "stage_status": "x"}
    result = rc.pr_guard([ticket], {rc.ADMIN: admin, rc.POS: pos if pos is not None else _facts(branches={})}, errors)
    if not result["rows"]:
        return None
    row = result["rows"][0]
    row["checks"] = row["sections"][0]["checks"]
    return row


class TestPrGuard:
    def test_before_qa_without_an_open_pr_is_left_out(self):
        result = rc.pr_guard([{"issue_id": "5000", "release_state": "before qa"}], {}, {})
        assert result == {"rows": [], "counts": {"ok": 0, "warn": 0, "missing": 0}, "checked": 0, "skipped": 1, "errors": {}}
        assert _guard("before qa") is None  # a branch in development: nothing to say yet
        assert _guard("before qa", qa=[_found(1, "merged")]) is None  # an earlier QA round is no reason either

    def test_before_qa_lists_an_open_pr_and_code_already_on_qa(self):
        row = _guard("before qa", qa=[_found(1, "open")])
        assert row["level"] == "ok"
        assert [c["message"] for c in row["checks"]] == ["PR #1 into qa-release is open"]
        row = _guard("before qa", master=[_found(2, "open")])  # straight to production
        assert row["level"] == "ok" and [c["base"] for c in row["checks"]] == ["master"]
        row = _guard("before qa", on_qa=True)
        assert row["level"] == "warn" and "still before QA" in row["summary"]
        assert not row["checks"][0]["can_create"]

    @pytest.mark.parametrize("state", ["in qa", "qa blocked"])
    def test_in_qa_needs_a_qa_pr(self, state):
        row = _guard(state)
        assert row["level"] == "missing" and row["summary"] == "duell-admin: No PR into qa-release"
        assert row["checks"][0]["can_create"] is True
        done = _guard(state, qa=[_found(1, "merged")])
        assert done["level"] == "ok"

    def test_create_needs_a_branch_with_the_ticket_number(self):
        none = _guard("in qa", branches={"4999": ["4999-x"]})  # other tickets' branches don't count
        assert none["level"] == "missing" and none["checks"] == []  # nowhere: both repos highlighted, nothing to create from
        assert none["summary"] == "No branch or PR with 5000 in its name in duell-admin or duell-pos"
        has = _guard("in qa")
        assert has["checks"][0]["can_create"] is True and has["checks"][0]["branches"] == ["5000-fix"]
        unknown = _guard("in qa", branches=None)  # not listed (offline): a branch is assumed, the draft checks again
        assert unknown["checks"][0]["can_create"] is True and unknown["summary"] == "duell-admin: No PR into qa-release"

    def test_a_later_pr_without_a_branch_cannot_be_created(self):
        # the QA PR is merged (so the ticket is known here), but the prod PR has no branch left to be made from
        row = _guard("qa approved", qa=[_found(1, "merged")], branches={})
        master = row["checks"][1]
        assert row["level"] == "missing" and master["no_branch"] is True and master["can_create"] is False
        assert master["message"] == "Live pending, but there is no PR into master, and no branch with 5000 in its name on GitHub yet"

    def test_in_qa_with_an_open_qa_pr_is_a_warning(self):
        row = _guard("in qa", qa=[_found(1, "open")])
        assert row["level"] == "warn" and "still open" in row["summary"]
        assert row["checks"][0]["can_create"] is False

    def test_merged_into_qa_release_by_git_counts(self):
        row = _guard("in qa", on_qa=True)
        assert row["level"] == "ok" and row["checks"][0]["message"] == "On qa-release"

    def test_live_pending_needs_a_prod_pr(self):
        row = _guard("qa approved", qa=[_found(1, "merged")])
        assert row["level"] == "missing"
        assert row["summary"] == "duell-admin: Live pending, but there is no PR into master"
        assert [c["base"] for c in row["checks"] if c["can_create"]] == ["master"]
        row = _guard("qa approved", qa=[_found(1, "merged")], master=[_found(2, "open")])
        assert row["level"] == "ok" and "Live pending: PR #2" in row["checks"][1]["message"]

    def test_qa_approved_without_any_qa_pr_flags_qa_release(self):
        row = _guard("qa approved", master=[_found(2, "open")])
        assert row["level"] == "missing" and row["checks"][0]["base"] == "qa-release" and row["checks"][0]["can_create"]

    def test_straight_to_master_waives_the_qa_pr(self):
        assert _guard("qa approved", master=[_found(2, "merged")])["level"] == "ok"

    def test_live_only_reports_a_pr_that_is_still_open(self):
        row = _guard("live", master=[_found(2, "merged")])
        assert row["level"] == "ok"
        row = _guard("live", master=[_found(2, "open")])
        assert row["level"] == "warn" and "isn't merged" in row["summary"]
        # a branch but no PR: it shipped some other way (a direct merge); nothing to create, not red
        row = _guard("live")
        assert row["level"] == "ok" and not row["checks"][0]["can_create"]
        assert row["checks"][0]["message"] == "No PR found; Timeline says it is live"
        # no branch or PR with its number anywhere (shipped under another name): left out, never "push a branch"
        assert _guard("live", branches={}) is None

    def test_merged_beats_open_and_rows_sort_worst_first(self):
        assert _guard("live", master=[_found(9, "open"), _found(3, "merged")])["checks"][0]["pr"]["number"] == 3
        facts = {rc.ADMIN: {"pr_index": {"1": {"qa-release": [_found(1, "merged")]}}, "branch_index": {"1": ["1-a"], "2": ["2-a"]}, "on_qa": set()},
                 rc.POS: _facts(branches={})}
        tickets = [{"issue_id": "1", "release_state": "in qa"}, {"issue_id": "2", "release_state": "in qa"}]
        assert [r["issue_id"] for r in rc.pr_guard(tickets, facts)["rows"]] == ["2", "1"]

    def test_duell_pos_uses_qa_release_for_qa_and_prod_release_for_production(self):
        pos = _facts({"qa-release": [_found(1530, "merged")], "prod-release": []}, {"5000": ["5000-Pos"]})
        row = _guard("qa approved", pos=pos, branches={})  # live pending: the Prod server still needs its PR
        section = row["sections"][1]
        assert [(c["base"], c["level"]) for c in section["checks"]] == [("qa-release", "ok"), ("prod-release", "missing")]
        assert section["checks"][1]["can_create"] is True and row["summary"] == "duell-pos: Live pending, but there is no PR into prod-release"
        done = _facts({"qa-release": [_found(1530, "merged")], "prod-release": [_found(1600, "open")]}, {"5000": ["5000-Pos"]})
        assert _guard("qa approved", pos=done, branches={})["level"] == "ok"
        live = _guard("live", pos=_facts({"prod-release": [_found(1600, "merged")]}, {"5000": ["5000-Pos"]}), branches={})
        assert live["level"] == "ok" and live["sections"][1]["checks"][0]["message"] == "PR #1600 merged into prod-release"
        assert row["sections"][0]["level"] == "none"

    def test_a_branch_already_merged_into_the_target_counts_without_a_pr(self):
        asked = []

        def contains(base, branch):
            asked.append((base, branch))
            return base == "prod-release"  # merged straight into prod-release, no PR ever opened

        pos = {**_facts({"qa-release": [_found(1530, "merged")]}, {"5000": ["5000-Pos"]}), "contains": contains}
        live = _guard("live", pos=pos, branches={})
        assert live["level"] == "ok" and live["sections"][1]["checks"][0]["message"] == "Already in prod-release"
        pending = _guard("qa approved", pos=pos, branches={})
        assert pending["level"] == "ok" and [c["message"] for c in pending["sections"][1]["checks"]] == ["PR #1530 merged into qa-release", "Already in prod-release"]
        assert ("qa-release", "5000-Pos") not in asked  # a merged PR already answers; GitHub isn't asked

    def test_a_branch_not_merged_yet_still_needs_its_pr(self):
        pos = {**_facts({}, {"5000": ["5000-Pos"]}), "contains": lambda base, branch: False}
        row = _guard("in qa", pos=pos, branches={})
        assert row["level"] == "missing" and row["sections"][1]["checks"][0]["can_create"] is True

    def test_pos_branch_without_pr_offers_create_in_pos(self):
        pos = _facts({"qa-release": [], "master": []}, {"5000": ["5000-Pos"]})
        row = _guard("in qa", pos=pos, branches={})
        check = row["sections"][1]["checks"][0]
        assert row["level"] == "missing" and check["can_create"] is True and check["repo"] == rc.POS
        assert row["summary"] == "duell-pos: No PR into qa-release"

    def test_pr_index_matches_open_and_merged_by_ticket(self):
        index = rc.build_pr_index(
            {"qa-release": [{"number": 1, "title": "QA: 5000 x", "headRefName": "5000-x"}], "master": []},
            {"qa-release": [], "master": [{"number": 2, "title": "PROD: #5000 x", "headRefName": "5000-x"},
                                          {"number": 3, "title": "no ticket", "headRefName": "css"}]})
        assert [(p["number"], p["state"]) for p in index["5000"]["qa-release"]] == [(1, "open")]
        assert [(p["number"], p["state"]) for p in index["5000"]["master"]] == [(2, "merged")]
        assert list(index) == ["5000"]

    def test_branch_index_from_ls_remote(self):
        text = "a\trefs/heads/6110-fix-x\nb\trefs/heads/temp-6110-y\nc\trefs/heads/6110\nd\trefs/heads/16110-z\ne\trefs/heads/master\nf\trefs/heads/misc-fix\n"
        assert rc.parse_branch_index(text) == {"6110": ["6110", "6110-fix-x", "temp-6110-y"], "16110": ["16110-z"]}


# ---- draft and create a PR ----------------------------------------------
def pr_runner(calls, branches=("5000-fix",), open_prs=None, other_prs=None, log="Fix the thing\nFix the thing\nAdd a test\n", ai=None,
              names="", env_diff="", entity_diffs=None, own=None, fork="f0rk", released=None, picked=(), holders=None,
              labels=("bug", "PROD", "QA", "STAG"), pr_view=None, files=None, base_prs=None):
    """
    `log` is the subjects in origin/<base>..origin/<head> (shas c0, c1, …); `own` the ones on the branch's own line
    (default: all); `released` the shas on a stage branch, {"<repo>:origin/<branch>": [sha, …]}; `picked` the shas
    `git cherry` finds a copy of upstream; `holders` the branches holding a sha, {sha: [branch, …]}; `labels` the
    repository's labels (None: `gh label list` fails); `files` what `git show <ref>:<path>` gives, {path: text}
    (any other path fails); `base_prs` the PRs `gh pr list` gives for one base, {(base, state): [pr, …]}, before
    `open_prs` / `other_prs`.
    """
    ai = ai or {}
    shas = [(f"c{i}", subject) for i, subject in enumerate(log.splitlines())]

    def run(args, cwd, timeout):
        args = tuple(args)
        calls.append(args)
        if args[:3] == ("git", "remote", "get-url"):
            name = "duell-pos" if cwd.endswith("duell-pos") else "duell-admin"
            return 0, f"git@github.com:Panteon-norway/{name}.git\n", ""
        if args[:3] == ("git", "ls-remote", "--heads"):
            lines = [f"abc\trefs/heads/{b}" for b in (*branches, "master", "55000-other", "qa-release")]
            return 0, "\n".join(lines) + "\n", ""
        if args[:2] == ("git", "fetch"):
            return 0, "", ""
        if args[:2] == ("git", "log"):
            return 0, "".join(f"{sha}\t{subject}\n" for sha, subject in shas), ""
        if args[:2] == ("git", "for-each-ref"):
            return 0, "".join(f"origin/{b}\n" for b in (holders or {}).get(args[3], ())) + "origin/HEAD\n", ""
        if args[:3] == ("git", "rev-list", "--count"):
            return 0, f"{len(shas)}\n", ""
        if args[:2] == ("git", "cherry"):
            return 0, f"{'-' if args[3] in picked else '+'} {args[3]}\n", ""
        if args[:2] == ("git", "rev-list") and len(args) == 3:  # every commit on a stage branch
            name = "duell-pos" if cwd.endswith("duell-pos") else "duell-admin"
            return 0, "".join(f"{sha}\n" for sha in (released or {}).get(f"{name}:{args[2]}", ())), ""
        if args[:2] == ("git", "rev-list"):
            return 0, "".join(f"{sha}\n" for sha, subject in shas if own is None or subject in own), ""
        if args[:2] == ("git", "rev-parse"):
            return 0, "t1p\n", ""
        if args[:2] == ("git", "merge-base"):
            return 0, f"{fork}\n", ""
        if args[:2] == ("git", "diff"):
            if "--name-status" in args:
                return 0, names, ""
            if "-U0" in args:
                return 0, env_diff, ""
            return 0, (entity_diffs or {}).get(args[-1], ""), ""
        if args[0].endswith("claude"):
            return ai.get("code", 0), ai.get("out", "- #5000 - Fix the thing\n  - Fixed the thing\n"), ai.get("err", "")
        if args[:3] == ("gh", "pr", "create"):
            return 0, "Creating pull request...\nhttps://github.com/Panteon-norway/duell-admin/pull/77\n", ""
        if args[:3] == ("gh", "label", "list"):
            if labels is None:
                return 1, "", "HTTP 502"
            return 0, json.dumps([{"name": name} for name in labels]), ""
        if args[:2] == ("git", "show"):
            path = args[2].split(":", 1)[1]
            return (0, (files or {})[path], "") if path in (files or {}) else (128, "", f"fatal: path '{path}' does not exist")
        if args[:3] == ("gh", "pr", "list"):
            state = args[args.index("--state") + 1]
            if base_prs and (args[args.index("--base") + 1], state) in base_prs:
                return 0, json.dumps(base_prs[(args[args.index("--base") + 1], state)]), ""
            if state == "open" and "body" not in args[-3]:
                return 0, json.dumps(open_prs or []), ""
            return 0, json.dumps((other_prs or {}).get(state, [])), ""
        if args[:3] == ("gh", "pr", "view"):
            return 0, json.dumps(pr_view if pr_view is not None else {
                "number": int(args[3]), "state": "OPEN", "headRefName": "5000-fix", "baseRefName": "qa-release",
                "url": f"https://github.com/Panteon-norway/duell-admin/pull/{args[3]}", "mergedAt": None,
            }), ""
        return 1, "", f"unexpected {args}"
    return run


class TestDuellPos:
    BODY = "- #5000 - x\n  - y\n"

    # duell-pos maps the same databases with annotations, from its bundles' Entity folders.
    NAMES = "\n".join(["M\tsrc/ClientBundle/Entity/Card.php", "A\tsrc/AdminBundle/Entity/Gadget.php",
                       "M\tshared/src/Entity/Client/Orders.php", "M\tsrc/ClientBundle/Controller/CardController.php"])
    DIFFS = {
        "src/ClientBundle/Entity/Card.php": '@@ -30,2 +30,5 @@ class Card\n+    /**\n+     * @ORM\\Column(name="card_note", type="string", length=64, nullable=true)\n+     */\n+    private $cardNote;\n',
        "src/AdminBundle/Entity/Gadget.php": '@@ -0,0 +1,9 @@\n+/**\n+ * @ORM\\Table(\n+ *     name="gadgets",\n+ *     options={"charset"="utf8"}\n+ * )\n+ */\n+class Gadget\n+{\n+    public function name() { return "x"; }\n',
    }
    CARD = '<?php\n/**\n * @ORM\\Table(name="card", options={"collate"="utf8_general_ci"})\n * @ORM\\Entity\n */\nclass Card {}\n'

    def pos_runner(self, calls, **kwargs):
        return pr_runner(calls, names=self.NAMES, entity_diffs=self.DIFFS, files={"src/ClientBundle/Entity/Card.php": self.CARD}, **kwargs)

    def test_draft_checks_the_pos_entities(self, pos):
        calls = []
        draft = rc.draft_pr(pos, "5000", "qa-release", "Fix", runner=self.pos_runner(calls), repo_name=rc.POS)
        assert draft["repo"] == rc.POS and draft["title"] == "QA: #5000 Fix" and draft["source"] == "commits"
        assert draft["analysis"]["entities"] == [  # duell-admin's folder and the controller are not duell-pos entities
            {"path": "src/ClientBundle/Entity/Card.php", "db": "Client DB", "status": "M", "table": "card"},
            {"path": "src/AdminBundle/Entity/Gadget.php", "db": "Admin DB", "status": "A", "table": "gadgets"}]
        assert ("git", "show", "origin/5000-fix:src/ClientBundle/Entity/Card.php") in calls  # the table is at the top
        assert all("duell-admin" not in " ".join(c) for c in calls if c[0] == "gh")

    def test_pos_bases_are_qa_release_and_prod_release(self, pos):
        with pytest.raises(ValueError, match="duell-pos can only go into qa-release or prod-release"):
            rc.draft_pr(pos, "5000", "master", "Fix", runner=pr_runner([]), repo_name=rc.POS)
        draft = rc.draft_pr(pos, "5000", "prod-release", "Fix", runner=pr_runner([]), repo_name=rc.POS)
        assert draft["title"] == "PROD: #5000 Fix" and draft["base"] == "prod-release" and draft["label"] == "PROD"
        with pytest.raises(ValueError, match="Unknown repository"):
            rc.draft_pr(pos, "5000", "qa-release", "Fix", runner=pr_runner([]), repo_name="duell-other")

    def test_create_targets_the_pos_repo(self, pos):
        calls = []
        result = rc.create_pr(pos, "5000", "qa-release", "5000-fix", "QA: #5000 x", self.BODY, runner=pr_runner(calls), repo_name=rc.POS)
        assert result["repo"] == rc.POS
        (create,) = [c for c in calls if c[:3] == ("gh", "pr", "create")]
        assert create[create.index("--repo") + 1] == "Panteon-norway/duell-pos"

    def test_the_checkout_must_be_pos(self, repo):
        with pytest.raises(rc.ReleaseCheckError, match="not a duell-pos checkout"):
            rc.create_pr(repo, "5000", "qa-release", "5000-fix", "QA: #5000 x", self.BODY, runner=pr_runner([]), repo_name=rc.POS)

    def test_ai_description_writes_sql_for_pos(self, pos):
        calls = []
        out = ("- #5000 - Fix\n  - Cards can have a note\n---SQL---\nCLIENT: ALTER TABLE card ADD card_note VARCHAR(64) DEFAULT NULL\n"
               "ADMIN: CREATE TABLE gadgets (id INT NOT NULL, PRIMARY KEY(id))\n")
        result = rc.ai_pr_body(pos, "5000", "qa-release", "5000-fix", "Fix", runner=self.pos_runner(calls, ai={"out": out}), repo_name=rc.POS)
        assert result["sql"] == 2 and result["warnings"] == []
        assert "- SQL changes (Client DB)" in result["body"] and "  - CREATE TABLE gadgets (id INT NOT NULL, PRIMARY KEY(id))" in result["body"]
        prompt = [c for c in calls if c[0].endswith("claude")][0][2]
        assert "=== src/ClientBundle/Entity/Card.php (Client DB, changed, table card) ===" in prompt
        assert "=== src/AdminBundle/Entity/Gadget.php (Admin DB, new file, mapping only, table gadgets) ===" in prompt
        assert "function name" not in prompt and "class Gadget" in prompt  # a new entity goes as its mapping only


class TestDraftAndCreate:
    def test_draft_from_commits(self, repo):
        calls = []
        draft = rc.draft_pr(repo, "5000", "qa-release", "Fix the thing", runner=pr_runner(calls))
        assert draft["title"] == "QA: #5000 Fix the thing"
        assert draft["body"] == "- #5000 - Fix the thing\n  - Fix the thing\n  - Add a test\n"  # duplicates dropped
        assert draft["source"] == "commits" and draft["branches"] == ["5000-fix"] and draft["head"] == "5000-fix"
        assert draft["existing"] == [] and draft["label"] == "QA"
        assert ("git", "log", "--no-merges", "--format=%H%x09%s", "origin/qa-release..origin/5000-fix") in calls
        assert ("git", "rev-list", "--first-parent", "--no-merges", "origin/5000-fix",
                "--not", "origin/qa-release", "origin/master", "origin/development") in calls
        assert ("git", "fetch", "--quiet", "origin", "5000-fix", "qa-release", "master", "development") in calls
        assert not any(c[:2] == ("git", "push") for c in calls)

    def test_draft_keeps_only_the_tickets_commits(self, repo):
        # The branch was made from the work base, so the range also holds other tickets' commits not promoted yet.
        log = ("TL #5000 Read the order number\nTL #6325 Added supplier field\nTL #5000 Merged in from a helper branch\n"
               "Unprefixed work on the branch\nTL #50001 Another ticket\nAdded translations\n")
        own = {"TL #5000 Read the order number", "Unprefixed work on the branch"}
        draft = rc.draft_pr(repo, "5000", "qa-release", "Fix", runner=pr_runner([], log=log, own=own))
        assert draft["body"] == ("- #5000 - Fix\n  - TL #5000 Read the order number\n"
                                 "  - TL #5000 Merged in from a helper branch\n  - Unprefixed work on the branch\n")

    def test_prod_draft_compares_with_production_and_the_work_base(self, pos):
        calls = []
        rc.draft_pr(pos, "5000", "prod-release", "Fix", runner=pr_runner(calls), repo_name=rc.POS)
        assert ("git", "rev-list", "--first-parent", "--no-merges", "origin/5000-fix",
                "--not", "origin/prod-release", "origin/v4-release") in calls  # qa-release is where its commits already are

    def test_prod_draft_reuses_the_qa_pr_entry(self, repo):
        other = {"merged": [{"number": 9, "title": "QA: 5000", "headRefName": "5000-fix",
                             "body": "- #5000 - Old title\n  - Changed the report\n    - Sub point\n"}]}
        draft = rc.draft_pr(repo, "5000", "master", "Fix the thing", runner=pr_runner([], other_prs=other))
        assert draft["title"] == "PROD: #5000 Fix the thing"
        assert draft["body"] == "- #5000 - Fix the thing\n  - Changed the report\n    - Sub point\n"
        assert draft["source"] == "PR #9"

    def test_draft_reports_an_open_pr_and_a_missing_branch(self, repo):
        draft = rc.draft_pr(repo, "5000", "master", "x", runner=pr_runner(
            [], branches=(), open_prs=[{"number": 5, "title": "PROD: #5000 x", "headRefName": "5000-fix", "url": "u"}]))
        assert draft["branches"] == [] and draft["head"] is None and [p["number"] for p in draft["existing"]] == [5]
        assert draft["body"] == "- #5000 - x\n"

    def test_branches_must_belong_to_the_ticket(self, repo):
        draft = rc.draft_pr(repo, "5000", "master", "x", runner=pr_runner([], branches=("5000-a", "temp-5000-b")))
        assert draft["branches"] == ["5000-a", "temp-5000-b"] and draft["head"] is None  # 55000-other is not #5000

    def test_create_runs_gh_pr_create_with_fixed_arguments(self, repo):
        calls = []
        body = "- #5000 - Fix the thing\n  - Fixed it\n"
        result = rc.create_pr(repo, "5000", "qa-release", "5000-fix", "QA: #5000 Fix the thing", body, runner=pr_runner(calls))
        assert result == {"url": "https://github.com/Panteon-norway/duell-admin/pull/77", "number": 77,
                          "base": "qa-release", "head": "5000-fix", "title": "QA: #5000 Fix the thing", "repo": "duell-admin",
                          "label": "QA", "warnings": []}
        create = [c for c in calls if c[:3] == ("gh", "pr", "create")]
        assert create == [("gh", "pr", "create", "--repo", "Panteon-norway/duell-admin", "--base", "qa-release",
                           "--head", "5000-fix", "--title", "QA: #5000 Fix the thing", "--body", body.strip(), "--label", "QA")]
        assert not any(c[0] == "git" and c[1] in ("push", "merge", "commit") for c in calls)
        assert not any(c[:3] == ("gh", "label", "create") for c in calls)

    @pytest.mark.parametrize("repo_name,base,expected", [
        (rc.ADMIN, "qa-release", "QA"), (rc.ADMIN, "master", "PROD"), (rc.POS, "qa-release", "QA"), (rc.POS, "prod-release", "PROD"),
    ])
    def test_create_labels_the_pr_by_its_base(self, repo, pos, repo_name, base, expected):
        calls = []
        checkout = pos if repo_name == rc.POS else repo
        result = rc.create_pr(checkout, "5000", base, "5000-fix", f"{rc.PR_PREFIX[base]}: #5000 x", "- #5000 - x\n  - y\n",
                              runner=pr_runner(calls), repo_name=repo_name)
        (create,) = [c for c in calls if c[:3] == ("gh", "pr", "create")]
        assert create[-2:] == ("--label", expected) and result["label"] == expected and result["warnings"] == []
        assert ("gh", "label", "list", "--limit", "200", "--json", "name", "--repo", rc.REPO_SPECS[repo_name]["slug"]) in calls

    def test_create_reuses_the_label_as_the_repo_spells_it(self, repo):
        calls = []
        result = rc.create_pr(repo, "5000", "master", "5000-fix", "PROD: #5000 x", "- #5000 - x\n  - y\n",
                              runner=pr_runner(calls, labels=("qa", "Prod")))
        (create,) = [c for c in calls if c[:3] == ("gh", "pr", "create")]
        assert create[-2:] == ("--label", "Prod") and result["label"] == "Prod"

    def test_create_leaves_a_missing_label_off_and_never_creates_it(self, repo):
        calls = []
        result = rc.create_pr(repo, "5000", "master", "5000-fix", "PROD: #5000 x", "- #5000 - x\n  - y\n",
                              runner=pr_runner(calls, labels=("bug", "QA")))
        (create,) = [c for c in calls if c[:3] == ("gh", "pr", "create")]
        assert "--label" not in create and result["label"] is None
        assert "has no PROD label" in result["warnings"][0]
        assert not any(c[:3] == ("gh", "label", "create") for c in calls)

    def test_create_passes_the_label_when_labels_cannot_be_read(self, repo):
        calls = []
        result = rc.create_pr(repo, "5000", "qa-release", "5000-fix", "QA: #5000 x", "- #5000 - x\n  - y\n",
                              runner=pr_runner(calls, labels=None))
        (create,) = [c for c in calls if c[:3] == ("gh", "pr", "create")]
        assert create[-2:] == ("--label", "QA") and result["warnings"] == []

    @pytest.mark.parametrize("kwargs,message", [
        ({"issue": "abc"}, "Issue ID must be a number"),
        ({"base": "development"}, "can only go into"),
        ({"title": "  "}, "Give the PR a title"),
        ({"body": "no entry"}, "needs a `- #5000 - <title>` entry"),
        ({"head": "someone-elses"}, "isn't one of #5000's branches"),
    ])
    def test_create_refuses_bad_input(self, repo, kwargs, message):
        args = {"issue": "5000", "base": "master", "head": "5000-fix", "title": "PROD: #5000 x", "body": "- #5000 - x\n  - y\n", **kwargs}
        calls = []
        with pytest.raises(ValueError, match=message):
            rc.create_pr(repo, args["issue"], args["base"], args["head"], args["title"], args["body"], runner=pr_runner(calls))
        assert not any(c[:3] == ("gh", "pr", "create") for c in calls)

    def test_create_refuses_when_the_branch_is_not_on_origin(self, repo):
        with pytest.raises(ValueError, match="Push it first"):
            rc.create_pr(repo, "5000", "master", "5000-fix", "PROD: #5000 x", "- #5000 - x\n  - y\n", runner=pr_runner([], branches=()))

    def test_create_refuses_a_duplicate(self, repo):
        calls = []
        runner = pr_runner(calls, open_prs=[{"number": 5, "title": "PROD: #5000 x", "headRefName": "5000-fix", "url": "u"}])
        with pytest.raises(ValueError, match="PR #5 into master is already open"):
            rc.create_pr(repo, "5000", "master", "5000-fix", "PROD: #5000 x", "- #5000 - x\n  - y\n", runner=runner)
        assert not any(c[:3] == ("gh", "pr", "create") for c in calls)

    def test_create_rejects_other_repos(self, repo):
        def runner(args, cwd, timeout):
            return 0, "git@github.com:someone/else.git\n", ""
        with pytest.raises(rc.ReleaseCheckError, match="not a duell-admin checkout"):
            rc.create_pr(repo, "5000", "master", "5000-fix", "PROD: #5000 x", "- #5000 - x\n  - y\n", runner=runner)


# ---- PR guard and PR endpoints -------------------------------------------
@pytest.fixture
def pr_client(monkeypatch, tmp_path):
    monkeypatch.setenv("PANTEON_BEARER_TOKEN", "tok")
    (tmp_path / ".git").mkdir()
    seen = {"builds": [], "calls": []}

    def builder(repo_dir=None, status_lookup=None, **kwargs):
        seen["builds"].append(kwargs)
        return {"generated_at": "2026-10-16T12:00:00+02:00",
                "guard": {"rows": [{"issue_id": "5000", "level": "missing"}], "counts": {"ok": 0, "warn": 0, "missing": 1},
                          "checked": 1, "skipped": 0}}

    config = {"claude": "claude",
              "repos": {"15033": {"id": 16, "name": "duell-admin", "path": "/x", "base": "master", "worktrees": "/x-wt"},
                        "999": {"id": 77, "name": "other-repo", "path": "/y", "base": "main", "worktrees": "/y-wt"}}}
    pos_path = tmp_path / "duell-pos"
    (pos_path / ".git").mkdir(parents=True)
    app = dashboard.create_app(user_id=135, base_dir=str(tmp_path), repo_dir=str(tmp_path), release_builder=builder,
                               work_config=lambda: config, pr_runner=pr_runner(seen["calls"]), pos_dir=str(pos_path),
                               pr_task_lookup=lambda issue: TASK)
    client = TestClient(app, base_url="http://127.0.0.1:8765")
    client.seen = seen
    return client


def test_pr_guard_is_cache_only(pr_client):
    assert pr_client.get("/api/pr-guard").json() == {"guard": None, "prs": None, "generated_at": None}
    pr_client.post("/api/pr-guard", headers={"X-Timeline-Desk": "1"})
    body = pr_client.get("/api/pr-guard").json()
    assert body["guard"]["counts"]["missing"] == 1 and body["generated_at"].startswith("2026-10-16")


def test_guard_build_gets_only_duell_admin_projects(pr_client, monkeypatch):
    import jira_board
    import task_events
    monkeypatch.setattr(task_events, "list_watchlist", lambda base_dir, active_only=False: [{"issue_number": 8001}])
    monkeypatch.setattr(jira_board, "board", lambda base_dir: {"cards": [{"issue_number": 8002}]})
    pr_client.post("/api/pr-guard", headers={"X-Timeline-Desk": "1"})
    kwargs = pr_client.seen["builds"][-1]
    assert {"8001", "8002"} <= set(kwargs["extra_ids"]) and set(kwargs) == {"pos_dir", "extra_ids", "project_ok"}
    assert kwargs["project_ok"](16) and kwargs["project_ok"]("16")
    assert not kwargs["project_ok"](77) and not kwargs["project_ok"](None)


def test_pr_draft_endpoint(pr_client):
    response = pr_client.get("/api/pr/draft", params={"issue": "5000", "base": "qa-release", "title": "Fix the thing"})
    assert response.status_code == 200
    body = response.json()
    assert body["title"] == "QA: #5000 Fix the thing" and body["head"] == "5000-fix"
    assert pr_client.get("/api/pr/draft", params={"issue": "x", "base": "master"}).status_code == 400
    assert pr_client.get("/api/pr/draft", params={"issue": "5000", "base": "main"}).status_code == 400


def test_pr_create_needs_the_header_and_creates_nothing_without_it(pr_client):
    payload = {"issue": "5000", "base": "master", "head": "5000-fix", "title": "PROD: #5000 x", "body": "- #5000 - x\n  - y\n"}
    assert pr_client.post("/api/pr/create", json=payload).status_code == 403
    assert not any(c[:3] == ("gh", "pr", "create") for c in pr_client.seen["calls"])


def test_pr_create_endpoint(pr_client):
    payload = {"issue": "5000", "base": "master", "head": "5000-fix", "title": "PROD: #5000 x", "body": "- #5000 - x\n  - y\n"}
    response = pr_client.post("/api/pr/create", json=payload, headers={"X-Timeline-Desk": "1"})
    assert response.status_code == 200 and response.json()["number"] == 77
    bad = pr_client.post("/api/pr/create", json={**payload, "head": "other"}, headers={"X-Timeline-Desk": "1"})
    assert bad.status_code == 400 and "isn't one of #5000's branches" in bad.json()["error"]
    assert pr_client.post("/api/pr/create", json={}, headers={"X-Timeline-Desk": "1"}).status_code == 400


def test_pr_status_returns_normalized_state_and_validates(repo):
    calls = []
    open_row = rc.pr_status(repo, rc.ADMIN, 973, runner=pr_runner(calls))
    assert open_row == {
        "repo": rc.ADMIN, "base": "qa-release", "number": 973, "state": "open",
        "url": "https://github.com/Panteon-norway/duell-admin/pull/973", "head": "5000-fix",
        "issue": "5000", "merged_at": None,
        "health": {"draft": False, "conflict": False, "review": None, "checks": None},
    }
    assert rc._pr_health({
        "isDraft": True,
        "mergeable": "CONFLICTING",
        "reviewDecision": "APPROVED",
        "statusCheckRollup": [
            {"name": "security/snyk", "description": "You have used your limit of private tests", "conclusion": "FAILURE"},
            {"name": "build", "conclusion": "SUCCESS"},
        ],
    }) == {"draft": True, "conflict": True, "review": "approved", "checks": "passing"}
    assert rc._pr_health({
        "reviewDecision": "CHANGES_REQUESTED",
        "statusCheckRollup": [{"name": "tests", "conclusion": "FAILURE"}],
    }) == {"draft": False, "conflict": False, "review": "changes_requested", "checks": "failed"}
    assert any(c[:4] == ("gh", "pr", "view", "973") for c in calls)

    merged_view = {
        "number": 1744, "state": "MERGED", "headRefName": "5916-Whitelabel-z-report-email",
        "baseRefName": "qa-release", "url": "https://github.com/Panteon-norway/duell-pos/pull/1744",
        "mergedAt": "2026-12-21T07:00:00Z",
    }
    merged_row = rc.pr_status(repo, rc.ADMIN, "1744", runner=pr_runner([], pr_view=merged_view))
    assert merged_row["state"] == "merged" and merged_row["issue"] == "5916" and merged_row["merged_at"] == "2026-12-21T07:00:00Z"

    closed_row = rc.pr_status(repo, rc.ADMIN, "1744", runner=pr_runner([], pr_view={**merged_view, "state": "CLOSED", "mergedAt": None}))
    assert closed_row["state"] == "closed" and closed_row["merged_at"] is None

    with pytest.raises(LookupError, match="not found"):
        rc.pr_status(repo, rc.ADMIN, "404", runner=pr_runner([], pr_view={}))
    with pytest.raises(ValueError, match="positive integer"):
        rc.pr_status(repo, rc.ADMIN, "abc", runner=pr_runner([]))
    with pytest.raises(ValueError, match="Unknown repository"):
        rc.pr_status(repo, "other", "1", runner=pr_runner([]))


def test_pr_status_endpoint(pr_client):
    r = pr_client.get("/api/pr/status", params={"repo": "duell-admin", "number": "973"})
    assert r.status_code == 200 and r.json()["number"] == 973 and r.json()["state"] == "open"
    pos_r = pr_client.get("/api/pr/status", params={"repo": "duell-pos", "number": "1744"})
    assert pos_r.status_code == 200 and pos_r.json()["repo"] == "duell-pos" and pos_r.json()["number"] == 1744
    assert pr_client.get("/api/pr/status", params={"repo": "duell-admin", "number": "nope"}).status_code == 400
    assert pr_client.get("/api/pr/status", params={"repo": "bad", "number": "1"}).status_code == 400


# ---- AI-written description ---------------------------------------------
class TestAiBody:
    def test_runs_claude_with_no_tools_and_only_title_and_commits(self, repo):
        calls = []
        result = rc.ai_pr_body(repo, "5000", "qa-release", "5000-fix", "Fix the thing", claude="/bin/claude", runner=pr_runner(calls))
        assert result["body"] == "- #5000 - Fix the thing\n  - Fixed the thing\n"
        assert (result["source"], result["commits"], result["sql"], result["warnings"]) == ("ai", 3, 0, [])  # commits, not subjects
        (call,) = [c for c in calls if c[0] == "/bin/claude"]
        assert call[1] == "-p" and call[3:5] == ("--tools", "")  # the prompt first, tools off
        assert "--no-session-persistence" in call and "--strict-mcp-config" in call
        prompt = call[2]
        assert "Ticket title: Fix the thing" in prompt and "- Fix the thing\n- Add a test" in prompt  # duplicates dropped
        diffs = [c for c in calls if c[:2] == ("git", "diff")]
        assert [c[2] for c in diffs] == ["--name-status"]  # nothing but the file list: no entity or env file changed
        assert not any(c[:3] == ("gh", "pr", "create") for c in calls)

    def test_only_the_tickets_commits_go_to_claude(self, pos):
        calls = []
        log = "TL #5000 Read the order number\nTL #6325 Added supplier field\nAdded translations\n"
        result = rc.ai_pr_body(pos, "5000", "qa-release", "5000-fix", "Fix", runner=pr_runner(
            calls, log=log, own={"TL #5000 Read the order number"}), repo_name=rc.POS)
        prompt = [c for c in calls if c[0].endswith("claude")][0][2]
        assert result["commits"] == 1 and "- TL #5000 Read the order number" in prompt
        assert "6325" not in prompt and "translations" not in prompt
        with pytest.raises(ValueError, match="no #5000 commits that aren't in qa-release"):
            rc.ai_pr_body(pos, "5000", "qa-release", "5000-fix", "Fix", runner=pr_runner(
                [], log="TL #6325 Added supplier field\nAdded translations\n", own=set()), repo_name=rc.POS)

    def test_answer_is_cleaned(self, repo):
        fenced = "```markdown\n- #5000 - Fix the thing\n  - Fixed the thing\n```\n"
        assert rc.ai_pr_body(repo, "5000", "master", "5000-fix", "Fix the thing", runner=pr_runner([], ai={"out": fenced}))["body"] == \
            "- #5000 - Fix the thing\n  - Fixed the thing\n"
        bare = "- Fixed the thing\n* Added a test\n"
        assert rc.ai_pr_body(repo, "5000", "master", "5000-fix", "Fix the thing", runner=pr_runner([], ai={"out": bare}))["body"] == \
            "- #5000 - Fix the thing\n  - Fixed the thing\n  - Added a test\n"

    def test_failures(self, repo):
        with pytest.raises(rc.ReleaseCheckError, match="`claude` failed: not logged in"):
            rc.ai_pr_body(repo, "5000", "master", "5000-fix", "x", runner=pr_runner([], ai={"code": 1, "err": "oops\nnot logged in\n"}))
        with pytest.raises(rc.ReleaseCheckError, match="empty description"):
            rc.ai_pr_body(repo, "5000", "master", "5000-fix", "x", runner=pr_runner([], ai={"out": "  \n"}))
        with pytest.raises(ValueError, match="nothing to describe"):
            rc.ai_pr_body(repo, "5000", "master", "5000-fix", "x", runner=pr_runner([], log=""))
        calls = []
        with pytest.raises(ValueError, match="isn't one of #5000's branches"):
            rc.ai_pr_body(repo, "5000", "master", "other", "x", runner=pr_runner(calls))
        assert not any(c[0].endswith("claude") for c in calls)


    def test_unknown_scope(self, repo):
        with pytest.raises(ValueError, match="Unknown description scope"):
            rc.ai_pr_body(repo, "5000", "master", "5000-fix", "x", runner=pr_runner([]), scope="everything")


# ---- the whole ticket: Timeline's task text and every commit of it --------
def _commit(sha, repo, message, when):
    return {"message": message, "url": f"https://github.com/Panteon-norway/{repo}/commit/{sha}", "sha": sha, "created_at": when}


TASK = {
    "task_meta": {"title": "Fix the thing", "description": "<p>Customers &amp; admins <b>need</b> it.</p><img src='/storage/x.png'>"},
    "comments": [{"author": "Kari", "created_at": "01.11.2026 10:00", "description": "Agreed: retry when the cache is down."}],
    "commits": [  # Timeline's own order is not trusted: sorted by date
        _commit("c0", "duell-admin", "Fix the thing", "05.10.2026 09:00"),  # one of this PR's (pr_runner's c0)
        _commit("aaa1111", "duell-admin", '<a href="https://timeline.panteon.no/x">TL #5000</a> Cache clients', "01.10.2026 09:00"),
        _commit("eee5555", "duell-admin", "TL #5000 Merge branch 'master' into 5000-fix", "02.10.2026 09:00"),
        _commit("bbb2222", "duell-pos", "TL #5000 Cache clients in the POS", "03.10.2026 09:00"),
        _commit("ccc3333", "duell-pos", "TL #5000 Show the cache state", "04.10.2026 09:00"),
        _commit("ddd4444", "duell-web", "TL #5000 Banner", "06.10.2026 09:00"),
    ],
}
RELEASED = {"duell-admin:origin/qa-release": ["aaa1111"], "duell-pos:origin/qa-release": ["bbb2222"]}


class TestTaskCommits:
    def test_every_commit_is_marked_against_the_prs_stage(self, repo, pos):
        calls = []
        result = rc.pr_commit_portions(repo, "5000", "qa-release", "5000-fix", runner=pr_runner(calls, released=RELEASED),
                                       task_lookup=lambda issue: TASK, repo_dirs={rc.POS: pos})
        assert [(c["sha"], c["repo"], c["state"]) for c in result["commits"]] == [
            ("aaa1111", "duell-admin", "released"), ("bbb2222", "duell-pos", "released"), ("ccc3333", "duell-pos", "pending"),
            ("c0", "duell-admin", "this_pr"), ("ddd4444", "duell-web", "unknown"),
            ("c2", "duell-admin", "this_pr"), ("c1", "duell-admin", "this_pr")]  # this PR's commits Timeline doesn't list
        assert result["commits"][0]["subject"] == "TL #5000 Cache clients"  # HTML dropped; the merge commit too
        assert result["counts"] == {"total": 7, "this_pr": 3, "pending": 1, "released": 2, "unknown": 1,
                                    "repos": {"duell-admin": 4, "duell-pos": 2, "duell-web": 1}}
        assert result["comments"] == 1 and result["stages"] == {"duell-admin": "qa-release", "duell-pos": "qa-release"}
        assert result["warnings"] == ["Some commits are in duell-web, which the desk doesn't read, so whether they are released is unknown."]
        assert result["ahead"] == 3
        assert ("git", "fetch", "--quiet", "origin", "qa-release", "prod-release") in calls  # duell-pos's, before reading them
        assert not any(c[0].endswith("claude") for c in calls)

    def test_a_pending_commit_names_the_branches_that_hold_it(self, repo, pos):
        runner = pr_runner([], released=RELEASED, holders={"ccc3333": ["tr-2213"]})
        result = rc.pr_commit_portions(repo, "5000", "qa-release", "5000-fix", runner=runner,
                                       task_lookup=lambda issue: TASK, repo_dirs={rc.POS: pos})
        pending = [c for c in result["commits"] if c["state"] == "pending"]
        assert [(c["sha"], c["branches"]) for c in pending] == [("ccc3333", ["tr-2213"])]  # origin/HEAD left out
        assert all("branches" not in c for c in result["commits"] if c["state"] != "pending")

    def test_a_branch_already_in_the_target_brings_nothing(self, repo):
        result = rc.pr_commit_portions(repo, "5000", "master", "5000-fix", runner=pr_runner([], log=""),
                                       task_lookup=lambda issue: TASK)
        assert result["ahead"] == 0 and result["counts"]["this_pr"] == 0

    def test_a_cherry_pick_on_the_stage_branch_counts_as_released(self, repo, pos):
        calls = []
        result = rc.pr_commit_portions(repo, "5000", "qa-release", "5000-fix", runner=pr_runner(calls, released=RELEASED, picked={"ccc3333"}),
                                       task_lookup=lambda issue: TASK, repo_dirs={rc.POS: pos})
        assert {c["sha"]: c["state"] for c in result["commits"]}["ccc3333"] == "released"
        assert ("git", "cherry", "origin/qa-release", "ccc3333", "ccc3333^") in calls  # only for the ones not on it by sha
        assert not any(c[:2] == ("git", "cherry") and c[3] in ("aaa1111", "bbb2222") for c in calls)

    def test_a_commit_already_on_production_is_released_for_a_qa_pr(self, repo, pos):
        released = {**RELEASED, "duell-pos:origin/prod-release": ["ccc3333"]}  # went to production without qa-release
        result = rc.pr_commit_portions(repo, "5000", "qa-release", "5000-fix", runner=pr_runner([], released=released),
                                       task_lookup=lambda issue: TASK, repo_dirs={rc.POS: pos})
        assert {c["sha"]: c["state"] for c in result["commits"]}["ccc3333"] == "released"

    def test_a_prod_pr_compares_with_each_repos_production_branch(self, repo, pos):
        calls = []
        released = {"duell-admin:origin/master": ["aaa1111"], "duell-pos:origin/qa-release": ["bbb2222", "ccc3333"]}
        result = rc.pr_commit_portions(repo, "5000", "master", "5000-fix", runner=pr_runner(calls, released=released),
                                       task_lookup=lambda issue: TASK, repo_dirs={rc.POS: pos})
        assert result["stages"] == {"duell-admin": "master", "duell-pos": "prod-release"}
        assert ("git", "rev-list", "origin/master") in calls and ("git", "rev-list", "origin/prod-release") in calls
        assert ("git", "rev-list", "origin/qa-release") not in calls  # on QA is not released for a PROD PR
        states = {c["sha"]: c["state"] for c in result["commits"]}
        assert states["aaa1111"] == "released" and states["bbb2222"] == states["ccc3333"] == "pending"

    def test_an_unreadable_repo_leaves_its_commits_unknown(self, repo, tmp_path):
        result = rc.pr_commit_portions(repo, "5000", "qa-release", "5000-fix", runner=pr_runner([], released=RELEASED),
                                       task_lookup=lambda issue: TASK, repo_dirs={rc.POS: str(tmp_path / "missing")})
        assert {c["sha"]: c["state"] for c in result["commits"] if c["repo"] == "duell-pos"} == {"bbb2222": "unknown", "ccc3333": "unknown"}
        assert any(w.startswith("Couldn't read duell-pos") for w in result["warnings"])

    def test_without_timeline_only_this_prs_commits_are_known(self, repo):
        def down(issue):
            raise PermissionError("Token expired")
        result = rc.pr_commit_portions(repo, "5000", "qa-release", "5000-fix", runner=pr_runner([]), task_lookup=down)
        assert result["counts"]["total"] == result["counts"]["this_pr"] == 3 and result["comments"] is None
        assert result["warnings"] == ["Couldn't read #5000 from Timeline: Token expired"]


class TestAiScopes:
    def run(self, repo, pos, scope, calls, lookup=lambda issue: TASK, **kwargs):
        result = rc.ai_pr_body(repo, "5000", "qa-release", "5000-fix", "Fix the thing", runner=pr_runner(calls, released=RELEASED, **kwargs),
                               scope=scope, task_lookup=lookup, repo_dirs={rc.POS: pos})
        return result, [c for c in calls if c[0].endswith("claude")][0][2]

    def test_full_task_sends_the_task_text_and_every_commit(self, repo, pos):
        result, prompt = self.run(repo, pos, "full", [])
        assert (result["scope"], result["commits"], result["comments"]) == ("full", 7, 1)
        assert result["counts"]["this_pr"] == 3 and result["counts"]["released"] == 2
        assert "Describe the WHOLE ticket" in prompt and "ONLY what the commits" not in prompt
        assert "<task_description>\nCustomers & admins need it.\n</task_description>" in prompt  # plain text, no image
        assert "--- 01.11.2026 10:00, Kari ---\nAgreed: retry when the cache is down." in prompt
        assert ("All commits of the ticket (6, oldest first, the application in brackets):\n"
                "- [duell-admin] TL #5000 Cache clients\n- [duell-pos] TL #5000 Cache clients in the POS\n"
                "- [duell-pos] TL #5000 Show the cache state\n- [duell-admin] Fix the thing\n- [duell-web] TL #5000 Banner\n"
                "- [duell-admin] Add a test\n") in prompt  # this PR's second "Fix the thing" is the same line
        assert "Merge branch" not in prompt

    def test_unreleased_only_describes_this_prs_commits(self, repo, pos):
        result, prompt = self.run(repo, pos, "unreleased", [])
        assert (result["scope"], result["commits"]) == ("unreleased", 3)
        assert "ONLY what the commits" in prompt and "1 to 6 bullets" in prompt
        assert "Commits in this pull request (newest first):\n- Fix the thing\n- Add a test\n" in prompt
        assert "Customers & admins need it." in prompt  # the task text is background
        assert "Cache clients" not in prompt and "[duell-pos]" not in prompt

    def test_full_task_needs_timeline(self, repo, pos):
        def down(issue):
            raise PermissionError("Token expired")
        calls = []
        with pytest.raises(ValueError, match="Full task needs the task from Timeline. Couldn't read #5000 from Timeline: Token expired"):
            self.run(repo, pos, "full", calls, lookup=down)
        assert not any(c[0].endswith("claude") for c in calls)

    def test_unreleased_goes_on_without_timeline(self, repo, pos):
        def down(issue):
            raise ConnectionError("offline")
        result, prompt = self.run(repo, pos, "unreleased", [], lookup=down)
        assert result["warnings"] == ["Couldn't read #5000 from Timeline: offline"] and result["comments"] is None
        assert "<task_description>" not in prompt

    def test_full_task_works_when_everything_is_released(self, repo, pos):
        result, prompt = self.run(repo, pos, "full", [], log="")  # nothing left for this PR to bring
        assert result["commits"] == 5 and result["counts"]["this_pr"] == 0

    def test_long_conversations_lose_their_middle(self):
        comments = [{"author": "A", "created_at": f"{i:02d}.11.2026", "description": f"comment {i} " + "x" * 3000} for i in range(1, 31)]
        text = rc.task_context({"task_meta": {"description": "d"}, "comments": comments})
        assert "(30 comments, oldest first)" in text and "comment 1 " in text and "comment 30 " in text
        assert "comments left out here) ---" in text and len(text) < rc.CONVERSATION_CHARS + rc.TASK_DESCRIPTION_CHARS + 500

    def test_plain_text(self):
        assert rc.plain_text("<p>One &amp; two</p><ul><li>a</li><li>b</li></ul>![shot](/x.png)<br>end") == "One & two\n- a\n- b\n\nend"


def test_pr_describe_endpoint(pr_client):
    payload = {"issue": "5000", "base": "master", "head": "5000-fix", "title": "Fix the thing"}
    assert pr_client.post("/api/pr/describe", json=payload).status_code == 403
    assert not any(c[0].endswith("claude") for c in pr_client.seen["calls"])
    response = pr_client.post("/api/pr/describe", json=payload, headers={"X-Timeline-Desk": "1"})
    assert response.status_code == 200 and response.json()["body"].startswith("- #5000 - Fix the thing")
    assert response.json()["scope"] == "unreleased"
    full = pr_client.post("/api/pr/describe", json={**payload, "scope": "full"}, headers={"X-Timeline-Desk": "1"})
    assert full.status_code == 200 and full.json()["scope"] == "full" and full.json()["comments"] == 1
    assert pr_client.post("/api/pr/describe", json={**payload, "scope": "x"}, headers={"X-Timeline-Desk": "1"}).status_code == 400
    assert pr_client.post("/api/pr/describe", json={}, headers={"X-Timeline-Desk": "1"}).status_code == 400


def test_pr_commits_endpoint(pr_client):
    response = pr_client.get("/api/pr/commits", params={"issue": "5000", "base": "qa-release", "head": "5000-fix"})
    assert response.status_code == 200
    assert response.json()["counts"]["this_pr"] == 3 and response.json()["comments"] == 1
    assert pr_client.get("/api/pr/commits", params={"issue": "5000", "base": "qa-release", "head": "other"}).status_code == 400
    assert not any(c[0].endswith("claude") for c in pr_client.seen["calls"])


# ---- environment and database changes of a branch ------------------------
ENV_DIFF = """--- a/.env.dist
+++ b/.env.dist
@@ -20,2 +20,6 @@
+ZENDESK_API_EMAIL=
+ZENDESK_API_URL="https://x.zendesk.com"
+# SERVER_PHP_PATH: php
-APP_LOCALE=en
+APP_LOCALE=nb
-OLD_FLAG=1
"""
ENTITY_DIFF = """diff --git a/shared/src/Entity/Client/Orders.php b/shared/src/Entity/Client/Orders.php
index 1..2 100644
--- a/shared/src/Entity/Client/Orders.php
+++ b/shared/src/Entity/Client/Orders.php
@@ -100,3 +100,6 @@ class Orders
+    #[ORM\Column(name: 'one_pager_type', type: 'string', length: 50, nullable: true)]
+    private ?string $onePagerType = null;
"""
NAMES = "\n".join([
    "M\t.env.dist", "M\tshared/src/Entity/Client/Orders.php", "M\tshared/src/Entity/Client/Product.php",
    "A\tshared/src/Entity/Admin/Gadget.php", "M\tbackoffice/src/Controller/OrderController.php", "M\tREADME.md"])
ENTITY_DIFFS = {
    "shared/src/Entity/Client/Orders.php": ENTITY_DIFF,
    "shared/src/Entity/Client/Product.php": "diff --git a/p b/p\nold mode 100755\nnew mode 100644\n",  # permissions only
    "shared/src/Entity/Admin/Gadget.php": "@@ -0,0 +1,5 @@\n+#[ORM\\Entity]\n+class Gadget {}\n",
}
# The changed entity at the head: its table is declared far above the changed column.
ENTITY_FILES = {"shared/src/Entity/Client/Orders.php": "<?php\n#[ORM\\Table(\n    name: 'orders',\n    options: ['charset' => 'utf8'],\n)]\nclass Orders {}\n"}


class TestBranchChanges:
    def test_parse_env_changes(self):
        assert rc.parse_env_changes(ENV_DIFF) == {"added": ["ZENDESK_API_EMAIL", "ZENDESK_API_URL"],
                                                  "changed": ["APP_LOCALE"], "removed": ["OLD_FLAG"]}

    def test_branch_changes_finds_env_and_mapping_changes_only(self, repo):
        calls = []
        runner = pr_runner(calls, names=NAMES, env_diff=ENV_DIFF, entity_diffs=ENTITY_DIFFS, files=ENTITY_FILES)
        changes = rc.branch_changes(rc.open_repo(repo, runner), "master", "5000-fix")
        assert changes["env"]["files"] == [".env.dist"] and changes["env"]["added"] == ["ZENDESK_API_EMAIL", "ZENDESK_API_URL"]
        assert [(e["path"], e["db"], e["status"], e["table"]) for e in changes["entities"]] == [
            ("shared/src/Entity/Client/Orders.php", "Client DB", "M", "orders"),  # read from the whole file at the head
            ("shared/src/Entity/Admin/Gadget.php", "Admin DB", "A", None)]  # Product.php: mode change only; controller: not an entity
        assert ("git", "diff", "--name-status", "--no-renames", "origin/master...origin/5000-fix") in calls
        assert ("git", "show", "origin/5000-fix:shared/src/Entity/Client/Orders.php") in calls
        assert not any(c[:2] == ("git", "show") and "Gadget" in c[2] for c in calls)  # a new file's table is in its diff
        assert not any("Controller" in " ".join(c) for c in calls)  # no other file's diff is read

    def test_branch_changes_start_at_the_fork_point(self, repo):
        calls = []
        rc.branch_changes(rc.open_repo(repo, pr_runner(calls, names=NAMES, env_diff=ENV_DIFF)), "qa-release", "5000-fix",
                          rc.shared_bases(rc.ADMIN, "qa-release"))
        assert ("git", "merge-base", "origin/5000-fix", "origin/qa-release", "origin/master", "origin/development") in calls
        assert ("git", "diff", "--name-status", "--no-renames", "f0rk..origin/5000-fix") in calls
        assert ("git", "diff", "-U0", "f0rk..origin/5000-fix", "--", ".env.dist") in calls
        calls = []  # the whole branch is already in a shared branch: back to the three-dot diff against the target
        rc.branch_changes(rc.open_repo(repo, pr_runner(calls, fork="t1p")), "qa-release", "5000-fix", ["qa-release", "master"])
        assert ("git", "diff", "--name-status", "--no-renames", "origin/qa-release...origin/5000-fix") in calls

    def test_entity_table(self):
        assert rc.entity_table("#[ORM\\Table(name: 'currency_settings')]\nclass CurrencySettings") == "currency_settings"
        assert rc.entity_table("#[ORM\\Table(\n    name: 'ingredient',\n    options: ['collate' => 'utf8'],\n)]") == "ingredient"
        assert rc.entity_table(' * @ORM\\Table(\n *     name="event_option",\n *     options={"charset"="utf8"},') == "event_option"
        assert rc.entity_table(' * @ORM\\Table(indexes={@ORM\\Index(name="idx_a", columns={"a"})}, name="card")') == "card"
        assert rc.entity_table("#[ORM\\Table('objects')]") == "objects"
        assert rc.entity_table("#[ORM\\Entity]\nclass Gadget {}") is None and rc.entity_table("") is None

    def test_mapping_only_keeps_the_mapping_of_a_new_entity(self):
        diff = "\n".join([
            "@@ -0,0 +1,30 @@", "+<?php", "+use Doctrine\\ORM\\Mapping as ORM;", "+use App\\Thing;",
            "+#[ORM\\Table(", "+    name: 'gadgets',", "+    options: ['charset' => 'utf8'],", "+)]", "+final class Gadget",
            "+{", "+    /** The name. */", "+    #[ORM\\Column(name: 'name', type: Types::STRING, length: 50)]",
            "+    private string $name = '';", "+    private $plain;", "+    public function getName(): string",
            "+    {", "+        return $this->name;", "+    }", "+}"])
        assert rc.mapping_only(diff).splitlines() == [
            "+use Doctrine\\ORM\\Mapping as ORM;", "+#[ORM\\Table(", "+    name: 'gadgets',", "+    options: ['charset' => 'utf8'],",
            "+)]", "+final class Gadget", "+    #[ORM\\Column(name: 'name', type: Types::STRING, length: 50)]",
            "+    private string $name = '';", "+    private $plain;"]

    def test_entity_prompt_marks_and_reports_what_is_cut_or_left_out(self, monkeypatch):
        monkeypatch.setattr(rc, "ENTITY_DIFF_FILE_CHARS", 60)
        monkeypatch.setattr(rc, "ENTITY_DIFF_CHARS", 250)  # the cut marker counts too
        line = "+    #[ORM\\Column(name: 'a', type: 'string')]\n"  # 46 characters
        entities = [
            {"path": "shared/src/Entity/Client/Small.php", "db": "Client DB", "status": "M", "table": "small", "diff": line},
            {"path": "shared/src/Entity/Client/Long.php", "db": "Client DB", "status": "A", "table": None, "diff": line * 3},
            {"path": "shared/src/Entity/Admin/Over.php", "db": "Admin DB", "status": "M", "table": "over", "diff": line * 2}]
        text, warnings = rc._entity_prompt(entities)
        assert "=== shared/src/Entity/Client/Small.php (Client DB, changed, table small) ===\n" + line in text
        assert "(Client DB, new file, mapping only, no ORM\\Table, so Doctrine's default table name Long) ===\n" + line + "(diff cut here: 92 more" in text
        assert "=== shared/src/Entity/Admin/Over.php (Admin DB): diff left out, too large; write nothing for it ===" in text
        assert [w.split(" ")[0] for w in warnings] == ["Long.php's", "Over.php"]
        assert "cut, so its SQL may be incomplete" in warnings[0] and "write its SQL yourself" in warnings[1]

    def test_sql_part_parsing(self):
        text = "CLIENT: ALTER TABLE orders ADD one_pager_type VARCHAR(50) DEFAULT NULL;\nADMIN: create table gadget (id INT)\n" \
               "client: drop table x\nCLIENT: SELECT 1\nsome chatter\nCLIENT: ALTER TABLE orders ADD one_pager_type VARCHAR(50) DEFAULT NULL\n"
        assert rc.parse_ai_sql(text) == {"CLIENT": ["ALTER TABLE orders ADD one_pager_type VARCHAR(50) DEFAULT NULL", "drop table x"],
                                         "ADMIN": ["create table gadget (id INT)"]}
        assert rc.split_ai_sql(text)[1] == ["CLIENT: SELECT 1", "some chatter"]

    def test_sql_over_several_lines_is_joined_and_nothing_is_lost_silently(self, monkeypatch):
        text = ("```sql\nCLIENT: CREATE TABLE payout (\n  id INT NOT NULL,\n  amount DECIMAL(10,2) DEFAULT NULL,\n  PRIMARY KEY(id)\n);\n```\n"
                "ADMIN: ALTER TABLE client ADD is_migrated TINYINT(1) DEFAULT 0 NOT NULL\n"
                "CLIENT: CREATE TABLE broken (\n  id INT NOT NULL,\n")
        found, skipped = rc.split_ai_sql(text)
        assert found == {"CLIENT": ["CREATE TABLE payout ( id INT NOT NULL, amount DECIMAL(10,2) DEFAULT NULL, PRIMARY KEY(id) )"],
                         "ADMIN": ["ALTER TABLE client ADD is_migrated TINYINT(1) DEFAULT 0 NOT NULL"]}
        assert skipped == ["CLIENT: CREATE TABLE broken ( id INT NOT NULL,"]  # never closed: the answer was cut off
        wide = "CLIENT: CREATE TABLE wide (" + ", ".join(f"column_{i} VARCHAR(255) DEFAULT NULL" for i in range(60)) + ")"
        assert len(wide) > 2000 and rc.split_ai_sql(wide)[0]["CLIENT"] == [wide[len("CLIENT: "):]]  # the old cap was 1000
        monkeypatch.setattr(rc, "SQL_MAX_CHARS", 100)
        assert rc.split_ai_sql(wide) == ({"CLIENT": [], "ADMIN": []}, [wide])

    def test_draft_adds_env_variables_with_empty_values(self, repo):
        draft = rc.draft_pr(repo, "5000", "master", "Fix", runner=pr_runner([], names=NAMES, env_diff=ENV_DIFF, entity_diffs=ENTITY_DIFFS))
        assert draft["body"].splitlines()[-10:] == [
            "", "---", "", "**Before release (not part of the release note)**", "",
            "- Environment variables (.env.dist), set before release",
            "  - ZENDESK_API_EMAIL=", "  - ZENDESK_API_URL=", "  - APP_LOCALE=", "  - OLD_FLAG (removed)"]
        assert [e["path"] for e in draft["analysis"]["entities"]] == ["shared/src/Entity/Client/Orders.php", "shared/src/Entity/Admin/Gadget.php"]
        assert "ZENDESK" not in str(rc.release_entry(draft["body"], "5000"))  # outside the release-note entry
        assert draft["notes_from"] == []

    def test_draft_from_an_earlier_pr_keeps_its_reviewed_text(self, repo):
        other = {"merged": [{"number": 9, "title": "QA: 5000", "headRefName": "5000-fix", "body": "- #5000 - T\n  - Changed the report\n"}]}
        draft = rc.draft_pr(repo, "5000", "master", "Fix", runner=pr_runner([], other_prs=other, names=NAMES, env_diff=ENV_DIFF))
        assert rc.release_entry(draft["body"], "5000")["bullets"] == [(1, "Changed the report")]
        assert "  - ZENDESK_API_EMAIL=" in draft["body"] and draft["notes_from"] == []  # the QA PR had no notes to carry


class TestBeforeReleaseNotes:
    """A PROD PR needs the SQL and environment variables its QA PRs listed after their release-note entry."""
    DESK = ("- #5000 - T\n  - Changed the report\n\n---\n\n**Before release (not part of the release note)**\n\n"
            "- Environment variables (.env.dist), set before release\n  - ZENDESK_API_EMAIL=me@x.no\n"
            "- SQL changes (Client DB)\n  - ALTER TABLE orders ADD one_pager_type VARCHAR(50) DEFAULT NULL\n")
    BY_HAND = ("- #5000 - T\n  - Fixed it\n\n# DB Changes\n\n## Admin\nCREATE TABLE gadget (\n    id INT NOT NULL\n);\n\n"
               "- #5001 - Another ticket\n  - Not ours\n")

    def test_before_release_reads_what_follows_the_entry(self):
        assert rc.before_release(self.DESK, "5000") == [
            "- Environment variables (.env.dist), set before release", "  - ZENDESK_API_EMAIL=me@x.no",
            "- SQL changes (Client DB)", "  - ALTER TABLE orders ADD one_pager_type VARCHAR(50) DEFAULT NULL"]
        assert rc.before_release(self.BY_HAND, "5000") == [  # stops at the next ticket's entry
            "# DB Changes", "", "## Admin", "CREATE TABLE gadget (", "    id INT NOT NULL", ");"]
        assert rc.before_release("- #5000 - T\n  - Only the entry\n", "5000") == []
        assert rc.before_release(self.DESK, "5999") == []

    def test_carried_notes_join_the_qa_prs_oldest_first(self):
        repeat = {"number": 12, "body": self.DESK}  # a later QA round repeating the same notes adds nothing
        round2 = {"number": 15, "body": "- #5000 - T\n  - More\n\n- SQL changes (Client DB)\n  - ALTER TABLE orders ADD paid TINYINT(1) DEFAULT 0\n"}
        assert rc.carried_notes([{"number": 9, "body": self.DESK}, repeat], "5000") == (rc.before_release(self.DESK, "5000"), [9])
        notes, numbers = rc.carried_notes([round2, {"number": 9, "body": self.DESK}, repeat], "5000")
        assert numbers == [9, 15]
        assert notes[:2] == ["From PR #9:", ""] and notes[notes.index("From PR #15:") - 1] == ""
        assert notes[-1] == "  - ALTER TABLE orders ADD paid TINYINT(1) DEFAULT 0"
        assert rc.carried_notes([{"number": 3, "body": "- #5000 - T\n  - x\n"}], "5000") == ([], [])

    def prod_draft(self, repo, qa_prs, base_prs=None, **kwargs):
        runner = pr_runner([], names=NAMES, env_diff=ENV_DIFF, entity_diffs=ENTITY_DIFFS, files=ENTITY_FILES,
                           base_prs={("qa-release", "merged"): qa_prs, ("qa-release", "open"): [], **(base_prs or {})}, **kwargs)
        return rc.draft_pr(repo, "5000", "master", "Fix", runner=runner)

    def test_prod_draft_carries_the_qa_notes(self, repo):
        draft = self.prod_draft(repo, [{"number": 9, "title": "QA: #5000 T", "headRefName": "5000-fix", "body": self.DESK}])
        lines = draft["body"].splitlines()
        assert lines[:2] == ["- #5000 - Fix", "  - Changed the report"] and draft["source"] == "PR #9"
        assert lines[lines.index("**Before release (not part of the release note)**") + 2:] == [
            "- Environment variables (.env.dist), set before release", "  - ZENDESK_API_EMAIL=me@x.no",
            "- SQL changes (Client DB)", "  - ALTER TABLE orders ADD one_pager_type VARCHAR(50) DEFAULT NULL",
            "",  # then the variables the QA PR didn't name yet
            "- Environment variables (.env.dist), set before release",
            "  - ZENDESK_API_URL=", "  - APP_LOCALE=", "  - OLD_FLAG (removed)"]
        assert draft["notes_from"] == [9] and rc.release_entry(draft["body"], "5000")["bullets"] == [(1, "Changed the report")]
        # Orders has its SQL in the notes; the new Gadget entity has none.
        assert len(draft["warnings"]) == 1 and "PR #9 have no SQL naming Gadget.php (Gadget, Admin DB)" in draft["warnings"][0]

    def test_qa_draft_carries_nothing(self, repo):
        runner = pr_runner([], names=NAMES, env_diff=ENV_DIFF, base_prs={
            ("master", "merged"): [{"number": 9, "title": "PROD: #5000 T", "headRefName": "5000-fix", "body": self.DESK}]})
        draft = rc.draft_pr(repo, "5000", "qa-release", "Fix", runner=runner)
        assert draft["notes_from"] == [] and "me@x.no" not in draft["body"] and "ALTER TABLE" not in draft["body"]

    def test_qa_prs_already_released_with_an_earlier_prod_pr_are_left_out(self, repo):
        old = {"number": 4, "title": "QA: #5000 T", "headRefName": "5000-fix", "mergedAt": "2026-03-01T10:00:00Z",
               "body": "- #5000 - T\n  - First\n\n- SQL changes (Client DB)\n  - ALTER TABLE orders ADD old_column INT\n"}
        new = {"number": 9, "title": "QA: #5000 T", "headRefName": "5000-fix", "mergedAt": "2026-12-01T10:00:00Z", "body": self.DESK}
        shipped = {("master", "merged"): [{"number": 5, "title": "PROD: #5000 T", "headRefName": "5000-fix", "mergedAt": "2026-03-05T10:00:00Z"}]}
        draft = self.prod_draft(repo, [new, old], base_prs=shipped)
        assert draft["notes_from"] == [9] and "old_column" not in draft["body"] and "one_pager_type" in draft["body"]
        assert self.prod_draft(repo, [new, old])["notes_from"] == [4, 9]  # never released: both rounds count

    def test_ai_on_a_prod_pr_says_the_qa_notes_are_replaced(self, repo):
        runner = pr_runner([], names=NAMES, env_diff=ENV_DIFF, entity_diffs=ENTITY_DIFFS, files=ENTITY_FILES, ai={"out": TestAiSql.SQL_OUT},
                           base_prs={("qa-release", "merged"): [{"number": 9, "title": "QA: #5000 T", "headRefName": "5000-fix", "body": self.DESK}]})
        result = rc.ai_pr_body(repo, "5000", "master", "5000-fix", "Fix the thing", runner=runner)
        assert len(result["warnings"]) == 1 and result["warnings"][0].startswith("PR #9 had Before release notes")


class TestAiSql:
    SQL_OUT = ("- #5000 - Fix the thing\n  - Added the one pager type to orders\n---SQL---\n"
               "CLIENT: ALTER TABLE orders ADD one_pager_type VARCHAR(50) DEFAULT NULL\n"
               "ADMIN: CREATE TABLE gadget (id INT AUTO_INCREMENT NOT NULL, PRIMARY KEY(id))\n")

    def run_ai(self, repo, out, calls=None, **kwargs):
        runner = pr_runner(calls if calls is not None else [], names=NAMES, env_diff=ENV_DIFF, entity_diffs=ENTITY_DIFFS,
                           files=ENTITY_FILES, ai={"out": out}, **kwargs)
        return rc.ai_pr_body(repo, "5000", "master", "5000-fix", "Fix the thing", runner=runner)

    def test_body_gets_env_variables_and_sql_sections(self, repo):
        calls = []
        result = self.run_ai(repo, self.SQL_OUT, calls)
        assert result["body"].splitlines() == [
            "- #5000 - Fix the thing", "  - Added the one pager type to orders",
            "", "---", "", "**Before release (not part of the release note)**", "",
            "- Environment variables (.env.dist), set before release",
            "  - ZENDESK_API_EMAIL=", "  - ZENDESK_API_URL=", "  - APP_LOCALE=", "  - OLD_FLAG (removed)",
            "- SQL changes (Client DB)", "  - ALTER TABLE orders ADD one_pager_type VARCHAR(50) DEFAULT NULL",
            "- SQL changes (Admin DB)", "  - CREATE TABLE gadget (id INT AUTO_INCREMENT NOT NULL, PRIMARY KEY(id))"]
        assert result["sql"] == 2 and result["warnings"] == []
        prompt = [c for c in calls if c[0].endswith("claude")][0][2]
        assert "one_pager_type" in prompt and "=== shared/src/Entity/Client/Orders.php (Client DB, changed, table orders) ===" in prompt
        assert "(Admin DB, new file, mapping only, no ORM\\Table, so Doctrine's default table name Gadget)" in prompt
        assert "OrderController" not in prompt and "ZENDESK" not in prompt  # env is read locally
        assert "use exactly that name, never one made from the class name" in prompt
        entry = rc.release_entry(result["body"], "5000")
        assert entry["indent_ok"] is True and entry["bullets"] == [(1, "Added the one pager type to orders")]  # nothing technical inside

    def test_none_and_missing_sql(self, repo):
        none = self.run_ai(repo, "- #5000 - T\n  - Did it\n---SQL---\nNONE\n")
        assert "SQL changes" not in none["body"]
        assert none["warnings"] == ["No SQL names the table of Orders.php (orders, Client DB), Gadget.php (Gadget, Admin DB): "
                                    "check whether their changes need any."]
        missing = self.run_ai(repo, "- #5000 - T\n  - Did it\n")
        assert "SQL changes" not in missing["body"] and missing["warnings"] == [
            "Entity files changed, but the AI wrote no SQL for them. Check the entity changes yourself."]

    def test_missing_table_and_lost_lines_are_warnings(self, repo):
        out = ("- #5000 - T\n  - Did it\n---SQL---\nCLIENT: ALTER TABLE online_payment_settings ADD x INT\n"  # the wrong table
               "ADMIN: CREATE TABLE gadget (\n  id INT NOT NULL,\n")  # cut off
        result = self.run_ai(repo, out)
        assert result["sql"] == 1 and "ALTER TABLE online_payment_settings ADD x INT" in result["body"]
        assert result["warnings"] == [
            "No SQL names the table of Orders.php (orders, Client DB), Gadget.php (Gadget, Admin DB): check whether their changes need any.",
            "1 line of the AI's SQL left out, not a complete CLIENT:/ADMIN: statement: ADMIN: CREATE TABLE gadget ( id INT NOT NULL, Check the SQL."]

    def test_no_entity_changes_means_no_sql_prompt(self, repo):
        calls = []
        runner = pr_runner(calls, names="M\tREADME.md\n", ai={"out": "- #5000 - T\n  - Did it\n---SQL---\nCLIENT: DROP TABLE orders\n"})
        result = rc.ai_pr_body(repo, "5000", "master", "5000-fix", "T", runner=runner)
        assert "SQL" not in result["body"] and result["warnings"] == []  # even if the model offers some
        assert "Entity file diffs" not in [c for c in calls if c[0].endswith("claude")][0][2]

    def test_unreadable_diff_is_a_warning_not_a_failure(self, repo):
        def runner(args, cwd, timeout):
            if args[:2] == ("git", "diff"):
                return 128, "", "fatal: bad revision"
            return pr_runner([])(args, cwd, timeout)
        result = rc.ai_pr_body(repo, "5000", "master", "5000-fix", "Fix the thing", runner=runner)
        assert result["body"].startswith("- #5000 - Fix the thing") and "Couldn't read the branch diff" in result["warnings"][0]


def test_pr_endpoints_pick_the_repository(pr_client):
    ok = pr_client.get("/api/pr/draft", params={"issue": "5000", "base": "qa-release", "title": "T", "repo": "duell-pos"})
    assert ok.status_code == 200 and ok.json()["repo"] == "duell-pos" and ok.json()["analysis"]["entities"] == []
    assert pr_client.get("/api/pr/draft", params={"issue": "5000", "base": "master", "repo": "duell-pos"}).status_code == 400
    assert pr_client.get("/api/pr/draft", params={"issue": "5000", "base": "master", "repo": "nope"}).status_code == 400
    payload = {"issue": "5000", "base": "qa-release", "head": "5000-fix", "title": "QA: #5000 x", "body": "- #5000 - x\n  - y\n", "repo": "duell-pos"}
    made = pr_client.post("/api/pr/create", json=payload, headers={"X-Timeline-Desk": "1"})
    assert made.status_code == 200 and made.json()["repo"] == "duell-pos"
    create = [c for c in pr_client.seen["calls"] if c[:3] == ("gh", "pr", "create")][-1]
    assert create[create.index("--repo") + 1] == "Panteon-norway/duell-pos"
    described = pr_client.post("/api/pr/describe", json={**payload, "title": "T"}, headers={"X-Timeline-Desk": "1"})
    assert described.status_code == 200 and described.json()["sql"] == 0
