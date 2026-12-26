# Task workflow — history and decisions

Read this with `CLAUDE.md` (the `workflow.py` paragraph) before changing workflows.

## 1. What it is now (2026-12-25)

A workflow is a small flowchart of buttons per task: Init → Estimate →
Re-estimate, Init / Estimate → Start / Continue working, and Complete workflow
at the end. Each chat button opens Claude Code in a terminal with a fixed first
message; the status is read from what exists, not stored.

| Button | Shown | Runs in | Claude does | Stops |
|---|---|---|---|---|
| Init | until `timeline/<id>/task.md` exists (suggested first, never required) | the docs repo's main checkout, no branch | `timeline-intake`: task.md, analysis.md, progress.md | when the docs are written |
| Estimate | until `estimate.md` exists | the docs repo's main checkout | `timeline-estimate`: `estimate.md` | after giving the estimate |
| Re-estimate | once `estimate.md` exists (again and again, a new chat each time) | the docs repo's main checkout | fetches the task again for new requirements, `timeline-estimate` replaces `estimate.md` | after giving the new estimate |
| Start / Continue working | always | the task's `<id>-…` branch in every repo the task uses | implements the task (timeline-progress work passes) | when the code is written; waits in the chat |
| Complete workflow / Reopen | with a workflow | nothing runs | status only (Completed); Timeline is not changed | right away |

Status: Completed, In progress (a work chat or a task branch), Estimated
(estimate.md), Initialized (task.md), Not started; plus "waiting for you" /
"working" while a chat's terminal is open.

The page draws it as a flowchart (green arrows = both steps done, dashed blue =
the next step, grey = not yet), with cards below for the estimate's points and
totals, the newest progress log rows, the code per repo (branch, uncommitted
files, commits), the task docs and every chat. The prompt previews were
dropped from the page on request (2026-12-25).

What is stored: per task its repos and open/closed state (`workflows`), and
every chat a button opened (`workflow_sessions`). Docs, branches, uncommitted
files, commits and chat activity are read fresh every time, so work done by
hand counts the same.

## 2. Why it changed

The first design (2026-10/11) was a fixed flow: Intake → Estimate → Develop
(one step per run) → Self-review → Release to QA → Waiting on QA → Fix QA
findings → Release to prod → Close, with a result file per run, an approval
for every run, QA findings, Timeline signals and side runs. In two months of use:

- 4 workflows were started, 11 runs in total; none got past Develop. Review,
  release, QA, QA-fix, prod-fix and hotfix steps never ran.
- Runs piled up waiting for approval (#5186's Develop run sat on "needs your
  answer" for weeks); a run whose Claude didn't write the result JSON got
  stuck (#6358, "ended without a result").
- Work done by hand (commits, intake in the other repo) was invisible to it.
- Switching to another task in the middle left the workflow useless.
- QA, releases and prod fixes are handled by hand, outside the desk.

The user asked for "the simplest and lowest configurable workflow": steps,
not a sequence; Init, Estimate, Start working, Close; Claude implements and
stops, nothing about commits, tests, QA or releases; the status is kept, no
input on the page.

## 3. Decisions (do not re-ask)

| Question | Decision |
|---|---|
| Where does work run? | `"workspace": "branch"` (the main checkout on the task's branch), per repo in `timeline-desk.json`; worktree mode still works. One task branch per checkout: work on another task is refused while that task's work chat is open there, and git refuses to switch with uncommitted changes. Continue brings a closed chat back. |
| Is Init required? | No. Suggested first, but Start working works from task.md alone. Init counts as done once task.md exists. |
| When is Estimate done? | Once estimate.md exists; then only Re-estimate (recalculate for new requirements) is offered. |
| How does it end? | Complete workflow: a status only, never a Timeline change. |
| Where does the estimate go? | `timeline/<id>/estimate.md` (written by `timeline-estimate`). |
| Checks while working? | None: no tests, linters, syntax checks, builds or app runs. |
| Which repos? | duell-admin (board repo) and duell-pos (`other_repos`, base `v4-release`): one, the other, or both. Both = one chat in the first repo's checkout with the second added through `--add-dir`. The first repo that has docs holds them. |
| One chat or many? | One chat per task (2026-12-25, asked for after Init and Estimate opened two chats): every step goes into it as a new message; a step already sent just reopens it; New chat starts over. In Desktop, a step for a chat Desktop has open is pasted by you (the desk may not write to it). |

Ground rules that stay: nothing starts without a click; prompts hold only the
issue ID, folders, branch names and fixed text, never task content; Claude
runs with its normal permission prompts (no bypass flags) and is told never to
commit, push, open a PR, merge or change Timeline; every POST is header-guarded.

## 3b. Chats in the Claude Desktop app (2026-12-25)

Asked for: open the chats in the Claude Desktop app instead of a terminal, with
the new chat first showing the task (issue, Timeline id, title, description,
link, session id), then handed over.

What the platform allows (checked on this machine and in the Claude Code docs):
`claude --desktop --resume <id>` opens an existing session in Desktop (Linux
too) but takes no prompt and no other flag, and refuses without a terminal; no
documented link opens a new Desktop session with a folder and a prompt;
Desktop sessions log to the same `~/.claude/projects/<folder>/<id>.jsonl` and
keep the session id (`local_<id>`), but put no id on a process's command line.

So a new chat is prepared, then handed over: a first turn without a window
(`claude -p`, Read only) answers with the task's header from a brief the desk
wrote, then `claude --desktop --resume` (under `script`) opens it in Desktop,
and you say go. Continue hands it over again. `"chats": "terminal"` brings the
terminal back. A Desktop chat counts as active while its log changed in the
last 20 minutes.

## 4. What was removed

`FLOW`, `SIDE`, `NEXT`, runs and their result/exit files, approve / reject /
resume / skip / finish / back to develop / QA found issues / QA approved /
stop / reset, the step gates, QA findings (table, endpoints, panel), Timeline
signals and "Mark as seen", Explain the blocker, Draft a reply, Fix live bug,
Release hotfix, the transcript viewer, and the endpoints `…/start`, `…/run`,
`…/resume`, `…/decide`, `…/reset`, `…/findings`, `…/runs/{id}/transcript`.
Schema 22 converted the old rows (each old run became a chat with the same id,
so the Daily Log keeps them) and dropped `workflow_runs`, `workflow_events`,
`qa_findings` and `workflow_permissions`. Old `timeline/<id>/runs/` folders
are left on disk; nothing reads them.

## 5. Skills

The lifecycle skills the buttons use (`timeline-intake`, `timeline-estimate`,
`timeline-progress`) were written for duell-admin only. They were updated to
work for duell-pos (the legacy project), duell-admin, or a task in both; see
each skill's "Repositories" section.
