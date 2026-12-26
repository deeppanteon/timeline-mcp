"""workflow: four buttons and a status read from what exists, against real git repos in tmp (no network, recording launcher)."""
import json
import os
import sqlite3
import subprocess
import sys
import time
from datetime import datetime

import pytest
from starlette.testclient import TestClient

import dashboard
import panteon_client as pc
import task_events
import work_session as ws
import workflow as wf

NOW = datetime(2026, 12, 24, 10, 0, 0)


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout


def make_repo(tmp_path, name, base):
    """An 'origin' with `base`, and a clone of it called `name`."""
    seed = tmp_path / f"{name}-seed"
    seed.mkdir()
    git(seed, "init", "-q", "-b", base)
    git(seed, "config", "user.email", "t@example.com")
    git(seed, "config", "user.name", "T")
    (seed / "a.txt").write_text("a\n")
    git(seed, "add", ".")
    git(seed, "commit", "-qm", "init")
    origin = tmp_path / f"{name}.git"
    git(tmp_path, "clone", "-q", "--bare", str(seed), str(origin))
    repo = tmp_path / name
    git(tmp_path, "clone", "-q", str(origin), str(repo))
    git(repo, "config", "user.email", "t@example.com")
    git(repo, "config", "user.name", "T")
    return repo


@pytest.fixture
def setup(tmp_path):
    """duell-admin (board 15033, base master) and duell-pos (other_repos, base v4-release), both in branch mode."""
    admin = make_repo(tmp_path, "duell-admin", "master")
    pos = make_repo(tmp_path, "duell-pos", "v4-release")
    config_file = tmp_path / "timeline-desk.json"
    config_file.write_text(json.dumps({
        "repos": {"15033": {"name": "duell-admin", "path": "duell-admin", "base": "master"}},
        "other_repos": [{"name": "duell-pos", "path": "duell-pos", "base": "v4-release"}],
        "claude": "/opt/node/bin/claude",
        "terminal": "gnome-terminal",
    }))
    launched = []
    base = tmp_path / "desk"
    base.mkdir()
    return {
        "tmp": tmp_path, "repo": admin, "pos": pos, "config": ws.load_config(str(config_file)), "base": str(base),
        "launched": launched, "launcher": lambda args, env: launched.append(args),
    }


OPEN: set = set()  # the session ids a terminal still has open
DESKTOP_OPEN: set = set()  # the session ids the Claude Desktop app has open
REAL_SESSION_HOLDERS = ws.session_holders  # the autouse fixture below replaces it


@pytest.fixture(autouse=True)
def environment(monkeypatch, tmp_path):
    """No chat is open unless a test puts its id in OPEN or DESKTOP_OPEN; Claude's session logs live in an empty folder."""
    OPEN.clear()
    DESKTOP_OPEN.clear()
    monkeypatch.setattr(wf.work_session, "session_holders",
                        lambda ids: {i: "desktop" if i in DESKTOP_OPEN else "terminal" for i in ids if i in OPEN | DESKTOP_OPEN})
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path / "claude-home"))


def docs(setup, issue="5001", repo="repo"):
    folder = setup[repo] / "timeline" / issue
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def view(setup, issue="5001", **kwargs):
    return wf.workflow_view(issue, setup["config"], setup["base"], **{"code": "15033", **kwargs})


def act(setup, kind, issue="5001", **kwargs):
    return wf.run_action(issue, kind, setup["config"], setup["base"], **{"code": "15033", "title": "New report",
                                                                         "launcher": setup["launcher"], "now": NOW, **kwargs})


def kinds(v):
    return [a["kind"] for a in v["actions"]]


def labels(v):
    return {a["kind"]: a["label"] for a in v["actions"]}


def claude_args(args):
    """What a recorded launch passes to claude (everything after the binary)."""
    return args[args.index("/opt/node/bin/claude") + 1:]


def flag(args, name):
    return args[args.index(name) + 1]


def write_session(tmp_path, session_id, entries, age=0):
    """A Claude Code session log, as Claude writes it once a chat has started."""
    folder = tmp_path / "claude-home" / "projects" / "-some-checkout"
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{session_id}.jsonl"
    path.write_text("".join(json.dumps(e) + "\n" for e in entries))
    when = time.time() - age
    os.utime(path, (when, when))


def assistant(*blocks):
    return {"type": "assistant", "message": {"content": list(blocks)}}


def tool_use(name="Bash", **args):
    return {"type": "tool_use", "id": "t1", "name": name, "input": args}


def sessions(setup, issue="5001"):
    conn = sqlite3.connect(pc.planner_db_path(setup["base"]))
    try:
        return conn.execute("SELECT kind, session_id, cwd, repos, branch, last_opened_at FROM workflow_sessions "
                            "WHERE issue_number = ? ORDER BY id", (issue,)).fetchall()
    finally:
        conn.close()


# ---- prompts -----------------------------------------------------------------------
def test_prompts_hold_only_fixed_text():
    admin = {"name": "duell-admin", "path": "/repos/duell-admin"}
    pos = {"name": "duell-pos", "path": "/repos/duell-pos"}
    for kind in wf.KINDS:
        prompt = wf.build_prompt(kind, "6034", [admin, pos], admin, {"duell-admin": "6034-x"})
        assert "#6034" in prompt and "Never commit, push" in prompt and wf.SKILLS_DIR in prompt
        assert "/repos/duell-admin/timeline/6034/" in prompt and "duell-pos (/repos/duell-pos, added to this chat" in prompt
        assert "result.json" not in prompt
    assert "timeline-intake" in wf.build_prompt("init", "6034", [admin], admin)
    assert "estimate.md" in wf.build_prompt("estimate", "6034", [admin], admin)
    again = wf.build_prompt("reestimate", "6034", [admin], admin)
    assert "re-estimate" in again and "get_task_conversation" in again and "what changed since the last one" in again
    work = wf.build_prompt("work", "6034", [admin], admin, {"duell-admin": "6034-x"})
    assert "branch `6034-x`" in work and "timeline-progress" in work and "Don't run tests, linters, syntax checks" in work
    assert "stop and wait" in work and "carry on in this chat" in work


# ---- status and buttons ------------------------------------------------------------
def test_nothing_yet(setup):
    v = view(setup)
    assert v["workflow"] is None and v["status"]["code"] == "not_started" and v["configured"]
    assert kinds(v) == ["init", "estimate", "work"]  # no Close without a workflow
    assert [a["kind"] for a in v["actions"] if a["primary"]] == ["init"]
    assert v["repos"] == {"available": ["duell-admin", "duell-pos"], "chosen": ["duell-admin"], "saved": False, "home": "duell-admin"}
    flow = v["flow"]
    assert {k: n["state"] for k, n in flow.items()} == {"init": "ready", "estimate": "ready", "reestimate": "locked",
                                                         "work": "ready", "end": "locked"}
    assert [a["kind"] for a in flow["init"]["actions"]] == ["init"] and flow["reestimate"]["actions"] == []
    assert [f["name"] for f in flow["init"]["files"]] == ["task.md", "analysis.md", "progress.md"]
    assert v["estimate"] is None and v["progress"] is None
    assert all(f["branch"] is None and f["error"] is None for f in v["code_facts"])


def test_status_comes_from_files_and_branches(setup):
    folder = docs(setup)
    (folder / "task.md").write_text("# t\n")  # task.md alone: Init is done
    v = view(setup)
    assert v["status"]["code"] == "initialized" and "init" not in kinds(v) and v["flow"]["init"]["state"] == "done"
    assert [f["present"] for f in v["flow"]["init"]["files"]] == [True, False, False]
    assert labels(v)["estimate"] == "Estimate" and [a["kind"] for a in v["actions"] if a["primary"]] == ["work"]
    (folder / "analysis.md").write_text("# a\n")
    (folder / "estimate.md").write_text("# e\nTotal: ~12h\n")
    v = view(setup)
    assert v["status"]["code"] == "estimated" and "estimate" not in kinds(v) and labels(v)["reestimate"] == "Re-estimate"
    assert v["flow"]["estimate"]["state"] == "done" and v["flow"]["reestimate"]["state"] == "ready"
    assert v["estimate"]["total"] == "~12h"
    assert [d["name"] for d in v["docs"]] == ["analysis.md", "estimate.md", "task.md"]
    git(setup["pos"], "branch", "5001-made-by-hand")  # work done by hand counts the same
    v = view(setup)
    assert v["status"]["code"] == "in_progress"
    assert v["repos"]["chosen"] == ["duell-admin", "duell-pos"]  # docs here, a branch there
    pos = next(f for f in v["code_facts"] if f["repo"] == "duell-pos")
    assert pos["branch"] == "5001-made-by-hand" and pos["checked_out"] is None and pos["ahead"] == 0


def test_docs_in_the_other_repo_make_it_home(setup):
    (docs(setup, repo="pos") / "analysis.md").write_text("# a\n")
    assert "init" in kinds(view(setup))  # no task.md yet
    (docs(setup, repo="pos") / "task.md").write_text("# t\n")
    v = view(setup)
    assert v["repos"]["chosen"] == ["duell-pos"] and v["repos"]["home"] == "duell-pos" and "init" not in kinds(v)
    assert wf.read_doc(setup["config"]["code_repos"]["duell-pos"], "5001", "analysis.md")["text"] == "# a\n"
    with pytest.raises(ValueError):
        wf.read_doc(setup["config"]["code_repos"]["duell-pos"], "5001", "../x.md")
    with pytest.raises(LookupError):
        wf.read_doc(setup["config"]["code_repos"]["duell-admin"], "5001", "analysis.md")


# ---- chats -------------------------------------------------------------------------
def test_init_opens_a_chat_in_the_main_checkout_without_a_branch(setup):
    result = act(setup, "init")
    assert result["resumed"] is False and result["path"] == str(setup["repo"]) and result["branches"] == {}
    args = setup["launched"][-1]
    assert args[0] == "gnome-terminal" and f"--working-directory={setup['repo']}" in args
    claude = claude_args(args)
    assert "timeline-intake" in claude[0] and flag(claude, "--session-id") == result["session_id"]
    assert flag(claude, "--name") == "#5001 · New report"
    assert json.loads(flag(claude, "--mcp-config"))["mcpServers"]["timeline-desk"]["env"]["PANTEON_TIMELINE_DIR"] == str(setup["repo"])
    assert "--add-dir" not in claude and "-p" not in claude
    assert git(setup["repo"], "branch", "--show-current").strip() == "master"
    v = view(setup)
    assert v["workflow"]["state"] == "open" and v["workflow"]["repos"] == ["duell-admin"] and v["repos"]["saved"]
    assert v["workflow"]["title"] == "New report" and "close" in kinds(v)
    assert [c["kind"] for c in v["chats"]] == ["init"] and v["chats"][0]["open"] is False
    assert [w["issue_number"] for w in task_events.list_watchlist(setup["base"], active_only=True)] == ["5001"]


def test_work_checks_out_the_branch_and_continue_resumes_the_same_chat(setup, tmp_path):
    first = act(setup, "work")
    assert first["branches"] == {"duell-admin": "5001-new-report"}
    assert git(setup["repo"], "branch", "--show-current").strip() == "5001-new-report"
    claude = claude_args(setup["launched"][-1])
    assert "branch `5001-new-report`" in claude[0] and flag(claude, "--session-id") == first["session_id"]
    v = view(setup)
    assert v["status"]["code"] == "in_progress" and labels(v)["work"] == "Start working"  # no session log yet: a new chat
    write_session(tmp_path, first["session_id"], [{"type": "user", "message": {"content": "go"}}])
    v = view(setup)
    assert labels(v)["work"] == "Continue working" and "work_new" in kinds(v)

    again = act(setup, "work")
    assert again["resumed"] and again["session_id"] == first["session_id"]
    claude = claude_args(setup["launched"][-1])
    assert claude[:2] == ["--resume", first["session_id"]] and "--session-id" not in claude
    rows = sessions(setup)
    assert len(rows) == 1 and rows[0][5] == NOW.isoformat()

    fresh = act(setup, "work_new")
    assert not fresh["resumed"] and fresh["session_id"] != first["session_id"] and len(sessions(setup)) == 2


def test_an_open_chat_blocks_its_button(setup, tmp_path):
    first = act(setup, "work")
    write_session(tmp_path, first["session_id"], [{"type": "user", "message": {"content": "go"}},
                                                  assistant({"type": "text", "text": "Done. Changed a.txt."})], age=30)
    OPEN.add(first["session_id"])
    v = view(setup)
    work = next(a for a in v["actions"] if a["kind"] == "work")
    assert work["blocked"] == wf.OPEN_CHAT
    assert v["status"]["code"] == "needs_you" and v["status"]["short"] == "In progress · you"
    assert v["chats"][0]["activity"]["state"] == "reply"
    with pytest.raises(ValueError, match="still open"):
        act(setup, "work")
    assert next(a for a in v["actions"] if a["kind"] == "estimate")["blocked"] == wf.OPEN_CHAT  # it would go into that chat
    listed = wf.list_workflows(setup["base"], setup["config"])
    assert listed[0]["status"]["code"] == "needs_you" and listed[0]["chat"]["kind"] == "work"


def test_shared_checkout_holds_one_task_at_a_time(setup):
    first = act(setup, "work", issue="5001")
    OPEN.add(first["session_id"])
    v = view(setup, issue="5002")
    work = next(a for a in v["actions"] if a["kind"] == "work")
    assert "#5001's work chat is still open" in work["blocked"]
    assert next(a for a in v["actions"] if a["kind"] == "init")["blocked"] is None
    with pytest.raises(ValueError, match="#5001"):
        act(setup, "work", issue="5002")
    act(setup, "init", issue="5002")  # init and estimate don't switch the checkout
    OPEN.clear()
    (setup["repo"] / "a.txt").write_text("changed\n")  # uncommitted work of #5001
    with pytest.raises(ws.WorkSessionError, match="uncommitted changes"):
        act(setup, "work", issue="5002")
    assert git(setup["repo"], "branch", "--show-current").strip() == "5001-new-report"


def test_both_repos_share_one_chat(setup):
    result = act(setup, "work", repos=["duell-pos", "duell-admin"])
    assert result["branches"] == {"duell-admin": "5001-new-report", "duell-pos": "5001-new-report"}
    assert git(setup["pos"], "branch", "--show-current").strip() == "5001-new-report"
    claude = claude_args(setup["launched"][-1])
    assert flag(claude, "--add-dir") == str(setup["pos"]) and result["path"] == str(setup["repo"])
    assert "duell-pos (" in claude[0] and "v4-release" not in claude[0]
    v = view(setup)
    assert v["workflow"]["repos"] == ["duell-admin", "duell-pos"]
    with pytest.raises(ValueError, match="No repo called"):
        act(setup, "estimate", repos=["nope"])


def test_close_and_reopen_change_only_the_status(setup):
    with pytest.raises(ValueError):
        act(setup, "close")  # nothing to close yet
    act(setup, "estimate")
    act(setup, "close")
    v = view(setup)
    assert v["status"]["code"] == "closed" and v["status"]["label"] == "Completed" and kinds(v) == ["reopen"]
    assert v["workflow"]["closed_at"] and v["flow"]["end"]["state"] == "done" and v["flow"]["estimate"]["state"] == "off"
    assert [a["kind"] for a in v["flow"]["end"]["actions"]] == ["reopen"]
    with pytest.raises(ValueError):
        act(setup, "work")
    assert wf.open_issues(setup["base"]) == []
    act(setup, "reopen")
    v = view(setup)
    assert v["workflow"]["state"] == "open" and v["workflow"]["closed_at"] is None and wf.open_issues(setup["base"]) == ["5001"]
    assert len(v["chats"]) == 1  # the estimate chat is still there


def test_a_failed_launch_saves_nothing(setup):
    def broken(args, env):
        raise OSError("no terminal")
    with pytest.raises(ws.WorkSessionError, match="Couldn't start Claude"):
        act(setup, "init", launcher=broken)
    assert view(setup)["workflow"] is None and wf.list_workflows(setup["base"], setup["config"]) == []


def test_steps_share_the_task_chat(setup, tmp_path):
    first = act(setup, "init")
    session = first["session_id"]
    write_session(tmp_path, session, [{"type": "user", "message": {"content": "go"}}])
    v = view(setup)
    assert labels(v)["init"] == "Continue init" and labels(v)["estimate"] == "Estimate"
    assert next(a for a in v["actions"] if a["kind"] == "estimate")["mode"] == "add"
    again = act(setup, "estimate")  # the next step goes into the same chat as a new message
    assert again["mode"] == "add" and again["session_id"] == session and again["resumed"]
    claude = claude_args(setup["launched"][-1])
    assert claude[0].startswith("Next step for task #5001 in this chat: Estimate.") and flag(claude, "--resume") == session
    assert "--session-id" not in claude and "--name" not in claude
    assert labels(view(setup))["estimate"] == "Continue estimate"  # already sent: reopen, no second message
    reopened = act(setup, "estimate")
    assert reopened["mode"] == "resume" and claude_args(setup["launched"][-1])[:2] == ["--resume", session]
    work = act(setup, "work")
    assert work["mode"] == "add" and work["session_id"] == session and work["branches"] == {"duell-admin": "5001-new-report"}
    assert "branch `5001-new-report`" in claude_args(setup["launched"][-1])[0]
    rows = sessions(setup)
    assert [r[0] for r in rows] == ["init", "estimate", "work"] and {r[1] for r in rows} == {session}
    v = view(setup)
    assert len(v["history"]) == 1 and [st["kind"] for st in v["history"][0]["steps"]] == ["init", "estimate", "work"]
    OPEN.add(session)
    v = view(setup)
    assert v["flow"]["work"]["state"] == "running" and v["flow"]["init"]["state"] == "ready"  # only the chat's current step is live
    assert all(a["blocked"] == wf.OPEN_CHAT for a in v["actions"] if a["kind"] in ("init", "estimate", "work"))
    OPEN.clear()
    fresh = act(setup, "work_new")
    assert fresh["mode"] == "new" and fresh["session_id"] != session
    (docs(setup) / "estimate.md").write_text("Total: ~8h\n")
    write_session(tmp_path, fresh["session_id"], [{"type": "user", "message": {"content": "go"}}])
    redo = act(setup, "reestimate")  # later steps go into the newest chat
    assert redo["mode"] == "add" and redo["session_id"] == fresh["session_id"]
    assert "re-estimate" in claude_args(setup["launched"][-1])[0]


def test_the_workflow_keeps_its_chat(setup, tmp_path):
    first = act(setup, "init")
    session = first["session_id"]
    assert view(setup)["workflow"]["session_id"] == session
    write_session(tmp_path, session, [{"type": "user", "message": {"content": "go"}}])
    # A stray newer chat of the task (from before one chat per task) doesn't take over: the stored one does.
    conn = sqlite3.connect(pc.planner_db_path(setup["base"]))
    conn.execute("INSERT INTO workflow_sessions (issue_number, kind, session_id, cwd, repos, started_at, last_opened_at, app) "
                 "VALUES ('5001', 'estimate', 'aaaaaaaa-0000-0000-0000-000000000000', ?, 'duell-admin', ?, ?, 'terminal')",
                 (str(setup["repo"]), NOW.isoformat(), NOW.isoformat()))
    conn.commit()
    conn.close()
    assert act(setup, "work")["session_id"] == session
    fresh = act(setup, "work_new")
    assert view(setup)["workflow"]["session_id"] == fresh["session_id"] != session  # New chat replaces it


def test_handover_errors_lose_terminal_colours(setup):
    setup["config"]["chats"] = "desktop"
    result = act(setup, "estimate", brief=lambda: None, now=datetime.now())
    files = wf.chat_files(setup["base"], result["session_id"])
    open(files["log"], "w").write("\x1b[0m\x1b[31mSession x is open in another terminal.\x1b[0m\r\n")
    open(files["exit"], "w").write("1\n")
    assert view(setup)["chats"][0]["error"] == "Session x is open in another terminal."
    DESKTOP_OPEN.add(result["session_id"])
    assert view(setup)["chats"][0]["error"] is None  # it's open in Desktop: the old failure doesn't matter


def test_a_step_reaches_a_desktop_chat(setup, tmp_path):
    setup["config"]["chats"] = "desktop"
    first = act(setup, "init", brief=lambda: BRIEF, now=datetime.now())
    session = first["session_id"]
    open(wf.chat_files(setup["base"], session)["exit"], "w").write("0\n")
    write_session(tmp_path, session, [{"type": "user", "message": {"content": "go"}}], age=3600)
    # Closed in Desktop: a background turn adds the step, then the chat is handed over again.
    added = act(setup, "estimate", now=datetime.now())
    launch = desktop_launch(setup["launched"][-1])
    first_turn = launch["first_turn"]
    assert added["mode"] == "add" and added["paste"] is None and launch["session"] == session
    assert first_turn[0] == "-p" and flag(first_turn, "--resume") == session and "--session-id" not in first_turn
    assert "Next step for task #5001 in this chat: Estimate." in first_turn[1] and "### Next step: Estimate" in first_turn[1]
    assert flag(first_turn, "--tools") == "Read"
    open(wf.chat_files(setup["base"], session)["exit"], "w").write("0\n")
    # Open in Desktop: nothing else may write to it, so the step comes back to paste while the chat comes to the front.
    DESKTOP_OPEN.add(session)
    work = act(setup, "work", now=datetime.now())
    assert work["mode"] == "add" and work["paste"].startswith("Next step for task #5001 in this chat: Start working.")
    assert desktop_launch(setup["launched"][-1])["first_turn"] == [] and desktop_launch(setup["launched"][-1])["focus_only"]
    assert [r[0] for r in sessions(setup)] == ["init", "estimate", "work"]


def test_chat_in_another_folder_gets_a_new_chat(setup, tmp_path):
    setup["config"]["code_repos"]["duell-admin"]["workspace"] = "worktree"
    first = act(setup, "init")  # the main checkout
    write_session(tmp_path, first["session_id"], [{"type": "user", "message": {"content": "go"}}])
    work = act(setup, "work")  # its own worktree: Claude can only resume a chat in the folder it ran in
    assert work["mode"] == "new" and work["session_id"] != first["session_id"] and work["path"] != str(setup["repo"])


def test_estimate_and_progress_summaries():
    text = """# Estimate - Task 5001: Report
_2026-12-25 · duell-pos_

## Estimate

Invoice list screen with search, filters and sorting [16h]
- Export the filtered list to CSV [6,5h]

Total: ~22.5h

## Manual vs AI summary

- Manual: ~22.5h (~3 working days, ~5 SP)
- AI-assisted: ~10h (~1.5 working days)
- With risk buffers: manual ~28h (~3.5 days), AI ~12h (~1.5 days)

Previous estimate (2026-12-20): ~18h manual, ~8h AI-assisted
"""
    e = wf.estimate_summary(text)
    assert e["points"] == [{"text": "Invoice list screen with search, filters and sorting", "hours": "16"},
                           {"text": "Export the filtered list to CSV", "hours": "6.5"}]
    assert e["total"] == "~22.5h" and e["manual"].startswith("~22.5h") and e["ai"].startswith("~10h")
    assert e["buffers"].startswith("manual ~28h") and e["previous"].startswith("Previous estimate (2026-12-20)")
    assert wf.estimate_summary("") == {"points": [], "total": None, "manual": None, "ai": None, "buffers": None, "previous": None}
    progress = """# Progress Log - Task 5001

## Work Log

| # | Date | Phase | What was done | Files changed |
|---|------|-------|---------------|---------------|
| 1 | 2026-12-20 | dev | Added the list | a.php |
| 2 | 2026-12-21 | dev | Added the export | b.php, c.js |

## Releases

| Release | Target | Date | Covers entries |
|---------|--------|------|----------------|
| 1 | qa | 2026-12-22 | 1-2 |
"""
    p = wf.progress_summary(progress)
    assert p["count"] == 2 and [r["n"] for r in p["rows"]] == [2, 1] and p["rows"][0]["files"] == "b.php, c.js"


def test_code_facts_list_changed_files_and_commits(setup):
    act(setup, "work")
    (setup["repo"] / "b.txt").write_text("b\n")
    git(setup["repo"], "add", "b.txt")
    git(setup["repo"], "commit", "-qm", "TL #5001: add b")
    (setup["repo"] / "a.txt").write_text("changed\n")
    (docs(setup) / "progress.md").write_text("## Work Log\n| 1 | 2026-12-24 | dev | Added b | b.txt |\n")
    v = view(setup)
    admin = next(f for f in v["code_facts"] if f["repo"] == "duell-admin")
    assert admin["dirty"] == 1 and admin["changed"] == [{"state": "M", "path": "a.txt"}]
    assert admin["ahead"] == 1 and admin["commits"][0]["subject"] == "TL #5001: add b" and admin["commits"][0]["author"] == "T"
    assert v["flow"]["work"]["state"] == "started" and v["progress"]["count"] == 1
    listed = wf.list_workflows(setup["base"], setup["config"])
    assert listed[0]["steps"] == {"init": False, "estimate": False, "work": True, "end": False}


# ---- chats in the Claude Desktop app -------------------------------------------------
BRIEF = {"task_id": 98765, "title": "New report", "description": "Show the totals per day.", "status": "open", "creator": "Peter"}


def desktop_launch(args):
    """A recorded desktop_command: (focus only, folder, session id, log, exit file, first turn)."""
    assert args[0] == "env" and args[1].startswith("FOCUS_ONLY=") and args[2:4] == ["bash", "-c"] and args[5] == "bash"
    return {"focus_only": args[1] == "FOCUS_ONLY=1", "path": args[6], "session": args[8], "log": args[9], "exit": args[10],
            "first_turn": args[11:]}


def test_desktop_chat_is_prepared_then_handed_over(setup, tmp_path):
    setup["config"]["chats"] = "desktop"
    result = act(setup, "init", brief=lambda: BRIEF, now=datetime.now())  # "preparing" lasts minutes from now
    assert result["app"] == "desktop" and not result["resumed"]
    launch = desktop_launch(setup["launched"][-1])
    assert launch["path"] == str(setup["repo"]) and launch["session"] == result["session_id"]
    first = launch["first_turn"]
    assert first[0] == "-p" and flag(first, "--session-id") == result["session_id"] and flag(first, "--tools") == "Read"
    assert flag(first, "--permission-mode") == "default" and "--strict-mcp-config" in first and "--mcp-config" not in first
    assert flag(first, "--name") == "#5001 · New report"  # the Desktop sidebar's title, not the folder's name
    prompt = first[1]
    assert "timeline-intake" in prompt and "briefing only" in prompt and "Say **go** to start." in prompt
    assert f"`{result['session_id']}`" in prompt and "98765" in prompt and "Show the totals" not in prompt  # task text stays in the file
    brief = setup["repo"] / "timeline" / "5001" / wf.BRIEF_NAME
    assert str(brief) in prompt and "Show the totals per day." in brief.read_text() and "# Task #5001: New report" in brief.read_text()
    v = view(setup)
    assert v["docs"] == [] and v["flow"]["init"]["state"] == "ready"  # the brief is not a task doc: Init isn't done
    chat = v["chats"][0]
    assert chat["app"] == "desktop" and chat["preparing"] and chat["open"] is False
    assert next(a for a in v["actions"] if a["kind"] == "init")["blocked"] == wf.PREPARING
    assert chat["command"].endswith(f"claude --desktop --resume {result['session_id']}")
    # The handover finished and Claude answered: the chat is active in Desktop, and its button never blocks.
    open(launch["exit"], "w").write("0\n")
    write_session(tmp_path, result["session_id"], [{"type": "user", "message": {"content": "brief"}},
                                                    assistant({"type": "text", "text": "Say go to start."})], age=30)
    v = view(setup)
    chat = v["chats"][0]
    assert not chat["preparing"] and chat["error"] is None and chat["open"] and chat["activity"]["state"] == "reply"
    assert v["status"]["code"] == "needs_you"
    init = next(a for a in v["actions"] if a["kind"] == "init")
    assert init["label"] == "Continue init" and init["blocked"] is None
    again = act(setup, "init", now=datetime.now())
    assert again["resumed"] and again["session_id"] == result["session_id"]
    launch = desktop_launch(setup["launched"][-1])
    assert launch["first_turn"] == [] and not launch["focus_only"]  # Continue only hands it over again


def test_desktop_handover_failure_and_timeout(setup):
    setup["config"]["chats"] = "desktop"
    result = act(setup, "estimate", brief=lambda: None, now=datetime.now())
    prompt = desktop_launch(setup["launched"][-1])["first_turn"][1]
    assert "couldn't be read from Timeline" in prompt and wf.BRIEF_NAME not in prompt
    files = wf.chat_files(setup["base"], result["session_id"])
    open(files["log"], "w").write("Error: Claude Desktop is not installed\n")
    open(files["exit"], "w").write("1\n")
    chat = view(setup)["chats"][0]
    assert not chat["preparing"] and "not installed" in chat["error"]
    os.remove(files["exit"])
    late = wf._handover({"session_id": result["session_id"], "last_opened_at": "2026-12-24T09:00:00"}, setup["base"], NOW)
    assert late["preparing"] is False and "didn't finish" in late["error"]


def test_an_active_desktop_chat_holds_the_shared_checkout(setup, tmp_path):
    setup["config"]["chats"] = "desktop"
    first = act(setup, "work", issue="5001", brief=lambda: BRIEF, now=datetime.now())
    open(wf.chat_files(setup["base"], first["session_id"])["exit"], "w").write("0\n")
    write_session(tmp_path, first["session_id"], [{"type": "user", "message": {"content": "go"}}], age=60)
    work = next(a for a in view(setup, issue="5002")["actions"] if a["kind"] == "work")
    assert "in Claude Desktop was active" in work["blocked"]
    write_session(tmp_path, first["session_id"], [{"type": "user", "message": {"content": "go"}}], age=wf.DESKTOP_ACTIVE_SECONDS + 60)
    assert next(a for a in view(setup, issue="5002")["actions"] if a["kind"] == "work")["blocked"] is None


def test_a_chat_open_in_desktop(setup, tmp_path):
    first = act(setup, "work")  # a terminal chat, handed to Desktop by hand later
    write_session(tmp_path, first["session_id"], [{"type": "user", "message": {"content": "go"}}], age=3600)
    DESKTOP_OPEN.add(first["session_id"])
    v = view(setup)
    chat = v["chats"][0]
    assert chat["held_by"] == "desktop" and chat["open"]
    assert next(a for a in v["actions"] if a["kind"] == "work")["blocked"] == wf.OPEN_IN_DESKTOP  # chats open in a terminal
    assert "is open in Claude Desktop" in next(a for a in view(setup, issue="5002")["actions"] if a["kind"] == "work")["blocked"]
    setup["config"]["chats"] = "desktop"
    work = next(a for a in view(setup)["actions"] if a["kind"] == "work")
    assert work["blocked"] is None and work["label"] == "Continue working"  # Continue brings it to the front
    again = act(setup, "work", now=datetime.now())
    assert again["resumed"] and again["app"] == "desktop" and again["focused"]
    launch = desktop_launch(setup["launched"][-1])
    assert launch["first_turn"] == [] and launch["focus_only"]  # open in Desktop: its link brings it to the front
    assert sessions(setup)[0][0] == "work" and len(sessions(setup)) == 1


def test_chat_name():
    assert wf.chat_name("5186", "Personalkollen  integration\n") == "#5186 · Personalkollen integration"
    assert wf.chat_name("7", "") == "#7"
    long = wf.chat_name("7", "word " * 40)
    assert len(long) == wf.CHAT_NAME_CHARS and long.endswith("…")


def test_chats_setting_is_checked(tmp_path):
    cfg = tmp_path / "c.json"
    cfg.write_text(json.dumps({"chats": "desktop"}))
    assert ws.load_config(str(cfg))["chats"] == "desktop"
    assert ws.load_config(str(tmp_path / "missing.json"))["chats"] == "terminal"
    cfg.write_text(json.dumps({"chats": "browser"}))
    with pytest.raises(ws.WorkSessionError):
        ws.load_config(str(cfg))
    with pytest.raises(ValueError):
        ws.desktop_command({"claude": "claude"}, "/tmp", "not-a-uuid; rm -rf /", "/tmp/l", "/tmp/e")


def test_desktop_command_runs_the_first_turn_then_hands_over(tmp_path):
    """Real bash and script, a stand-in claude: arguments arrive as they are, the handover gets a terminal."""
    calls = tmp_path / "calls.txt"
    fake = tmp_path / "claude"
    fake.write_text(f'#!/bin/bash\nprintf "%s|" "$@" >> {calls}; [ -t 1 ] && printf "TTY" >> {calls}; echo >> {calls}; exit 0\n')
    fake.chmod(0o755)
    folder = tmp_path / "repo dir"
    folder.mkdir()
    sid = "11111111-2222-3333-4444-555555555555"
    log, exitf = tmp_path / "chats" / "x.log", tmp_path / "chats" / "x.exit"
    cmd = ws.desktop_command({"claude": str(fake)}, str(folder), sid, str(log), str(exitf), ["-p", "hi $(touch pwned) 'q'", "--session-id", sid])
    subprocess.run(cmd, check=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    lines = calls.read_text().splitlines()
    assert lines[0] == f"-p|hi $(touch pwned) 'q'|--session-id|{sid}|"
    assert lines[1].startswith(f"--desktop|--resume|{sid}|") and lines[1].endswith("TTY")
    assert exitf.read_text().strip() == "0" and not (folder / "pwned").exists()


def test_desktop_command_falls_back_to_the_link(tmp_path):
    """A chat open anywhere makes `claude --desktop --resume` refuse; then Desktop's own link brings it to the front."""
    opened = tmp_path / "opened.txt"
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "xdg-open").write_text(f'#!/bin/bash\necho "$1" >> {opened}\n')
    (bin_dir / "xdg-open").chmod(0o755)
    fake = tmp_path / "claude"
    fake.write_text('#!/bin/bash\nprintf "\\033[31mSession $3 is open in another terminal. Run /desktop there instead.\\033[0m\\r\\n"; exit 1\n')
    fake.chmod(0o755)
    sid = "11111111-2222-3333-4444-555555555555"
    env = {**os.environ, "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}"}
    log, exitf = tmp_path / "x.log", tmp_path / "x.exit"
    subprocess.run(ws.desktop_command({"claude": str(fake)}, str(tmp_path), sid, str(log), str(exitf)), check=True, env=env,
                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    assert opened.read_text().strip() == ws.desktop_link(sid) and exitf.read_text().strip() == "0"
    assert "bringing it to the front" in log.read_text()
    opened.unlink()
    subprocess.run(ws.desktop_command({"claude": str(fake)}, str(tmp_path), sid, str(log), str(exitf), focus_only=True), check=True,
                   env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    assert opened.read_text().strip() == ws.desktop_link(sid) and exitf.read_text().strip() == "0"


# ---- what the terminal is doing ----------------------------------------------------
def test_terminal_activity_follows_the_session_log(tmp_path):
    sid = "11111111-2222-3333-4444-555555555555"
    assert wf.terminal_activity(sid)["state"] == "starting"  # no log yet

    prompt = {"type": "user", "message": {"content": "Panteon task #5001 …"}}
    write_session(tmp_path, sid, [prompt])
    assert wf.terminal_activity(sid)["state"] == "working"

    write_session(tmp_path, sid, [prompt, assistant(tool_use(command="git status"))], age=1)
    a = wf.terminal_activity(sid)
    assert a["state"] == "tool" and a["detail"] == "Bash: git status" and a["idle"] <= 3

    write_session(tmp_path, sid, [prompt, assistant(tool_use(command="git status"))], age=30)
    a = wf.terminal_activity(sid)
    assert a["state"] == "waiting" and "approve it in the terminal" in a["detail"] and a["idle"] >= 30

    write_session(tmp_path, sid, [prompt, assistant(tool_use("AskUserQuestion", question="Which tenant?"))], age=30)
    assert wf.terminal_activity(sid)["state"] == "question"

    result = {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]}}
    write_session(tmp_path, sid, [prompt, assistant(tool_use(command="ls")), result], age=30)
    assert wf.terminal_activity(sid)["state"] == "working"

    write_session(tmp_path, sid, [prompt, assistant({"type": "text", "text": "Done. Changed a.txt."})], age=1)
    assert wf.terminal_activity(sid)["state"] == "working"  # still writing, perhaps
    write_session(tmp_path, sid, [prompt, assistant({"type": "text", "text": "Done. Changed a.txt."})], age=30)
    assert wf.terminal_activity(sid)["state"] == "reply"

    # The Desktop app writes bookkeeping lines when it opens a chat: the age comes from the last message itself.
    stale = {**prompt, "timestamp": "2026-11-27T09:26:16.928Z"}
    write_session(tmp_path, sid, [stale, {"type": "permission-mode"}, {"type": "session-owner"}], age=0)
    a = wf.terminal_activity(sid)
    assert a["state"] == "idle" and a["idle"] > 86400


def test_session_holders_read_command_lines():
    import uuid as _uuid
    sid, desk, other = str(_uuid.uuid4()), str(_uuid.uuid4()), str(_uuid.uuid4())
    sleep = "import time; time.sleep(5)"
    terminal = subprocess.Popen([sys.executable, "-c", sleep, "--resume", sid])
    # The Desktop app's own Claude Code lives under …/Claude/claude-code/<version>/ and resumes with --resume=<id>.
    desktop = subprocess.Popen([sys.executable, "-c", sleep, "/home/u/.config/Claude/claude-code/2.1.284/claude", f"--resume={desk}"])
    try:
        assert REAL_SESSION_HOLDERS([sid, desk, other]) == {sid: "terminal", desk: "desktop"}
    finally:
        for proc in (terminal, desktop):
            proc.kill()
            proc.wait()
    assert REAL_SESSION_HOLDERS([sid]) == {} and REAL_SESSION_HOLDERS([]) == {}


# ---- the old schema ----------------------------------------------------------------
def test_old_step_workflows_become_chats(tmp_path):
    path = tmp_path / "database" / "timeline_task.db"
    path.parent.mkdir()
    conn = sqlite3.connect(path)
    conn.executescript("""
        CREATE TABLE workflows (issue_number TEXT PRIMARY KEY, code TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', repo TEXT NOT NULL,
            branch TEXT, worktree TEXT, step TEXT NOT NULL, state TEXT NOT NULL, qa_round INTEGER NOT NULL DEFAULT 0,
            started_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE workflow_runs (id INTEGER PRIMARY KEY, issue_number TEXT NOT NULL, step TEXT NOT NULL, session_id TEXT NOT NULL,
            cwd TEXT NOT NULL, prompt TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT);
        CREATE TABLE workflow_events (id INTEGER PRIMARY KEY, issue_number TEXT NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL);
        CREATE TABLE qa_findings (id INTEGER PRIMARY KEY, issue_number TEXT NOT NULL);
        CREATE TABLE workflow_permissions (id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL);
        CREATE TABLE jira_cards (issue_number TEXT PRIMARY KEY, pr_created INTEGER NOT NULL DEFAULT 0);  -- schema 14 checks it always
        INSERT INTO workflows VALUES ('5186', '15033', 'P', 'duell-admin', '5186-p', NULL, 'develop', 'active', 0, '2026-11-20T13:57:48', '2026-12-23T10:03:46');
        INSERT INTO workflows VALUES ('6212', '15033', 'V', 'duell-admin', '6212-v', NULL, 'develop', 'stopped', 0, '2026-11-23T10:51:23', '2026-12-01T11:14:16');
        INSERT INTO workflow_runs VALUES (4, '5186', 'intake', 'a', '/r', '', '2026-11-20T13:58:01', '2026-11-20T14:00:00');
        INSERT INTO workflow_runs VALUES (7, '5186', 'develop', 'b', '/r', '', '2026-11-23T13:43:30', NULL);
        INSERT INTO workflow_runs VALUES (8, '5186', 'unblock', 'c', '/r', '', '2026-11-24T13:43:30', NULL);
        INSERT INTO workflow_runs VALUES (9, '6212', 'estimate', 'd', '/r', '', '2026-11-23T10:54:16', NULL);
        PRAGMA user_version = 21;
    """)
    conn.close()
    conn = pc._open_planner_db(str(tmp_path), create=False)
    try:
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        assert {"workflows", "workflow_sessions"} <= tables
        assert not tables & {"workflow_runs", "workflow_events", "qa_findings", "workflow_permissions", "workflows_v22"}
        assert conn.execute("SELECT issue_number, repos, state, closed_at FROM workflows ORDER BY issue_number").fetchall() == [
            ("5186", "duell-admin", "open", None), ("6212", "duell-admin", "closed", "2026-12-01T11:14:16")]
        assert conn.execute("SELECT id, issue_number, kind, session_id, branch, last_opened_at FROM workflow_sessions ORDER BY id").fetchall() == [
            (4, "5186", "init", "a", None, "2026-11-20T14:00:00"), (7, "5186", "work", "b", "5186-p", "2026-11-23T13:43:30"),
            (9, "6212", "estimate", "d", None, "2026-11-23T10:54:16")]
    finally:
        conn.close()


# ---- dashboard endpoints -----------------------------------------------------------
@pytest.fixture
def client(setup, monkeypatch):
    monkeypatch.setenv("PANTEON_BEARER_TOKEN", "tok")
    calls = []

    def statuses(ids, headers):
        calls.extend(ids)
        return [{"issue_id": i, "title": "From Timeline", "project_id": 16, "stages": {}} if i != "404"
                else {"issue_id": i, "error": "not found"} for i in ids]
    monkeypatch.setattr(pc, "get_task_statuses", statuses)
    setup["config"]["repos"]["15033"]["id"] = 16
    app = dashboard.create_app(user_id=135, base_dir=setup["base"], work_config=lambda: setup["config"],
                               work_launcher=setup["launcher"], claude_home=str(setup["tmp"] / "claude-home"))
    test_client = TestClient(app, base_url="http://127.0.0.1:8765")
    test_client.calls = calls
    return test_client


def test_workflow_endpoints(client, setup):
    h = {"X-Timeline-Desk": "1"}
    v = client.get("/api/workflow/5001").json()  # opened by URL: the board comes from the project id
    assert v["workflow"] is None and v["code"] == "15033" and v["title"] == "From Timeline"
    assert client.get("/api/workflows").json() == {"workflows": []}
    assert client.post("/api/workflow/5001/action", json={"kind": "work"}).status_code == 403  # no header
    r = client.post("/api/workflow/5001/action", json={"kind": "work", "repos": ["duell-admin"]}, headers=h)
    assert r.status_code == 200, r.text
    v = r.json()
    assert v["done"]["branches"] == {"duell-admin": "5001-from-timeline"} and v["workflow"]["title"] == "From Timeline"
    calls = len(client.calls)
    v = client.get("/api/workflow/5001").json()
    assert v["status"]["code"] == "in_progress" and len(client.calls) == calls  # a workflow with a title: no Timeline call
    listed = client.get("/api/workflows").json()["workflows"]
    assert [(w["issue"], w["state"], w["repos"]) for w in listed] == [("5001", "open", ["duell-admin"])]
    (docs(setup) / "task.md").write_text("# T\n")
    assert client.get("/api/workflow/5001/doc/task.md?repo=duell-admin").json()["text"] == "# T\n"
    assert client.get("/api/workflow/5001/doc/task.md?repo=nope").status_code == 400
    assert client.get("/api/workflow/5001/doc/x.md?repo=duell-admin").status_code == 404
    r = client.post("/api/workflow/5001/action", json={"kind": "close"}, headers=h)
    assert r.json()["status"]["code"] == "closed"
    assert client.post("/api/workflow/5001/action", json={"kind": "work"}, headers=h).status_code == 400
    assert client.post("/api/workflow/5001/action", json={"kind": "dance"}, headers=h).status_code == 400
    about = client.get("/api/about").json()
    assert [b["key"] for b in about["workflow_buttons"]] == ["init", "estimate", "reestimate", "work", "work_new", "close", "reopen"]
    assert next(b for b in about["workflow_buttons"] if b["key"] == "close")["label"] == "Complete workflow"
    assert "workflow_steps" not in about
    assert client.get("/api/work/config").json()["code_repos"] == ["duell-admin", "duell-pos"]


def test_unknown_task_reports_timeline_error(client):
    v = client.get("/api/workflow/404?code=15033").json()
    assert v["workflow"] is None and "not found" in v["timeline_error"]
