# Attention agent — plan

_Drafted 2026-12-26 · status: **step 1 (base) built 2026-12-26** · branch `attention-agent`._
What's not covered is kept separately in `docs/attention-not-covered.md`.

## Step 1 — what is built (read this first)

The sections below are the original plan. Where step 1 differs from them, this section wins.

**Where it lives.** The Attention tab is part of the Desk (decided 2026-12-26): a tab in the Home group, the Desk's
header and colours. The code stays in its own files: `backend/attention.py`, `web/attention.js`, `web/attention.css`,
`tests/test_attention.py`. Existing files only got small hooks: routes, the heartbeat wrapper and the thread in
`dashboard.py`; the tab, script and stylesheet in `index.html`; one route line, `PAGE_SOURCES` and a help icon in
`app.js`; a Help entry in `help.js`. It has its own database file, `database/attention.db`, and opens the Desk's
database read-only. This replaces §3 (no separate service, port or worktree).

**Switches.**
- `TIMELINE_ATTENTION=1` turns it on. It is off by default.
- `ATTENTION_NOTIFY=off` turns off pop-ups; `ATTENTION_NOTIFY_PRIVATE=1` shows titles only.
- `ATTENTION_AGENT=agy` turns on agent briefs (off by default).
- `database/attention.stop`, the Stop all button, is the kill switch.

**Rollback:** turn it off (unset `TIMELINE_ATTENTION`), or check out a branch without it. Its data is
`database/attention.db`.

**The page.**
- **What happened:** an event timeline on the left, the full detail on the right.
  - Each event's detail: stages, change, next-step links into the Desk, Done / Snooze / Reopen / Brief me again,
    the agent's brief, the related task, code and PRs, the related events in order, and the agent trace.
  - Agent runs are points on the timeline, with their steps, input and output.
  - Above the timeline: a "Needs you" bar and health chips (Attention, Timeline, Desk poll, Live socket,
    Desk reports, Agent, Pop-ups).
- **What's next:** the schedule. Desk heartbeat and full check, subscribed-ticket check, attention check, Coverage,
  PR check, reminders, snoozes, deadlines, release dates, active-hours boundary, agent breaker, token expiry.

**Events in step 1:**
- **From the watched tasks' Timeline events:**
  - QA finding, QA approved, QA has questions, QA started, ready for QA;
  - blocked, reopened, went live, estimate needed, discussion, stage changed;
  - comment, reply to you, mention of you;
  - deadline, release date, requirements changed, checklist and field changes;
  - commits, and your own changes (as context only).
- **From planner snapshots:** added to planner, moved into Now, left the planner, deadline changed.
- **From your subscribed lists** (every 15 min): new ticket, support ticket, left your lists. A new ticket goes on
  the watchlist automatically.
- **From the Coverage report and PR check:** fix not on QA, release passed or soon, not on production, commit
  dropped, need to create PR, PR needs a look, new PR, PR merged.

**Different from the plan, on purpose:**
- **The agent has no tools at all.** It only sees the text the page passes it. The read-only git commands in §8
  come in a later step.
- **No tiered sync of every subscribed task.** Only watched tasks are followed: today's watchlist, plus every new
  ticket from now on.
- **The live socket's mention scan of every comment is not built yet.** Mentions are found only on watched tasks.
- **Digests, SQS and cron (§7.6, §7.7) are not built yet.**

**Next steps (pick in order):**
1. Run the agy headless test (§4, row 6), then turn on `ATTENTION_AGENT=agy`.
2. Digests.
3. Mentions on any task through the socket.
4. Tiered follow of all subscribed tasks.
5. SQS (§7.6).
6. Cron, once its source is decided.
7. Brief with read-only git (§8).

**In one paragraph.** A separate, removable service watches Timeline (and later SQS and cron). It tells you within
minutes when something needs you and keeps reminding you until it's handled. For key events an Antigravity agent
writes an **action brief** (what happened, code state, the next step as a button). It never writes to Timeline,
never checks out or changes code, can be stopped instantly with a kill switch, and can be rolled back without
touching the existing Desk.

Contents: 1 Goal and rules · 2 Difference from what was removed · 3 Architecture: separate and removable ·
4 Phase 0 findings · 5 What you see · 6 Background jobs · 7 Detection rules · 8 When the agent runs ·
9 Failures, loops and health · 10 Kill switch · 11 Rollback plan · 12 Situations handled · 13 Not handled ·
14 Future situations · 15 Files and settings · 16 Read-only guarantees · 17 Phases · 18 Decisions

---

## 1. Goal and ground rules

**Goal:** never forget Timeline work. You're told right away about:
- new tasks for you (with priority, urgency, deadline);
- QA started, approved or sent back;
- comments, replies and mentions;
- status, deadline and release-date changes;
- whether your fix reached the QA server;
- later, SQS and cron problems.

Then automate more, one step at a time.

**Ground rules:**

- **Separate and removable.** No edits to any existing file in this repo. The agent lives in its own folder,
  service, database, page and MCP server (§3). The existing Desk keeps working exactly as today, with or
  without it.
- **Kill switch.** One action stops everything within seconds (§10).
- **Read only towards Timeline.** No comment, status change or edit is ever sent.
- **No code changes in work repos.** It never checks out, branches, commits, pushes or opens a PR in
  duell-admin or duell-pos. It reads branches by name; your checkout is never touched.
- **Read only towards AWS** (Phase 1b). Messages are never received, deleted, purged, sent or redriven.
- **Never stuck, never silent.** Every step has a timeout and a retry limit. Every failure shows in the UI (§9).
- **Local only.** Data stays on this machine. Nothing goes to an outside service unless you decide to add one.
- **Nothing waits on you.** Alerts go out first; the agent's brief follows. Items only get more visible until
  you mark them done or snooze them, or they resolve on their own.

## 2. How this differs from what was removed on 2026-12-25

`docs/workflow-roadmap.md` §4 removed *QA findings, Timeline signals and "Mark as seen", Explain the blocker,
Draft a reply*. They were steps **inside a workflow run**, so they needed starts and approvals, got stuck (#5186,
#6358), and never saw QA work done outside the Desk.

| Old (removed) | This plan |
|---|---|
| Inside the workflow code | A separate service; the Workflows page is untouched |
| Only tasks with a workflow run | Every task you're subscribed to or have in your planner |
| Seen only when you opened the Desk | Pop-ups, digests, its own page |
| Approvals, run results, stuck states | No approvals; timeouts everywhere; failures shown |
| Drafted replies in a run | Briefs suggest the next step; drafts only on request (Phase 3) |

## 3. Architecture: separate and removable

### 3.1 Where everything lives

| Part | Where | Shared with the Desk? |
|---|---|---|
| Code | New folder `attention/` on branch `attention-agent` (plus `docs/attention-*.md`) | **No existing file is edited.** A check script fails if any file outside `attention/` and `docs/attention-*` differs from the base branch |
| Running copy | Its own git worktree `../timeline-mcp-attention` on `attention-agent` | **Your main checkout can be on any branch** (e.g. `daily-log`); the Desk runs from it as today |
| Service | Its own systemd user service `timeline-attention` | Separate from `timeline-desk`; each can be stopped alone |
| Database | `~/.local/share/timeline-attention/attention.db` | Its own file. It opens the Desk's `database/timeline_task.db` **read-only** (`mode=ro`) and never writes to it |
| Page | http://attention.localhost:8766 (127.0.0.1 only) | Its own page; nothing added to the Desk's `web/` |
| MCP server | `attention/mcp_server.py`, registered as `timeline-attention` in Claude Code and agy | `backend/server.py` is not changed |
| Logs | `~/.local/share/timeline-attention/logs/` (requests, agent runs, health) | Separate from the Desk's `logs/` |

### 3.2 How it gets data without changing the Desk

| Data | Source | How |
|---|---|---|
| Watched tasks' events (14 today) | The Desk's database | Read-only SQL on `task_events`, `watchlist` |
| Planner snapshots and changes | The Desk's database | Read-only SQL on `snapshots` |
| Coverage, PR check, Roadmap, planner | The Desk's HTTP API (`GET /api/coverage`, `/api/pr-guard`, `/api/today/roadmap`, `/api/planner`, `/api/about`) | GET only. If the Desk is down, these checks pause and the health strip says so |
| Subscribed list, the ~40 tasks the Desk doesn't watch | Timeline, own tiered reads | Imports the existing `backend/panteon_client.py` / `task_events.py` read functions **unchanged**, through one thin adapter with a read-only guard |
| Live comments and mentions | Its own socket connection | Imports `backend/timeline_socket.py` helpers unchanged |
| Branch and code state for briefs | duell-admin and duell-pos checkouts | `git log`, `git diff`, `git show <branch>:<file>`, `git branch`, `git --no-optional-locks status`: by branch name, no checkout, no lock |

### 3.3 What this costs compared with building into the Desk

- **More Timeline calls:** about 150–200 an hour on top of the Desk's ~300, because the service reads the
  ~40 unwatched tasks itself. Still under the per-cycle budget.
- **A second socket connection** (the Timeline web app opens one per browser tab, so this is normal).
- **The Desk's own waste stays:** its socket wakes the heartbeat for every company comment (~93 % not yours).
  Fixing that is a separate small Desk change, listed in the not-covered file, and not part of this project.
- **Contract risk:** if `panteon_client.py` changes on another branch, the adapter's contract tests catch it
  when `attention-agent` is updated from that branch.

## 4. Phase 0 findings (2026-12-26, read-only probes)

| # | Check | Result |
|---|---|---|
| 1 | agy reaches the MCP server | ✅ Fixed: agy's `timeline` entry now points to `backend/server.py`. No `PANTEON_TIMELINE_DIR`, which would move `task.md` exports out of the project |
| 2 | How many tasks | **53** open subscribed (duell-admin, project 16, board 15033) + **1** in your planner but not subscribed (#4696) = **54**. Desk watches 14 (2 not subscribed: #2557, #6445). Active: 1 task in 2 days, 10 in 7, 20 in 30 (holiday week) |
| 3 | What Timeline records | On the 54: 657 comments, 450 commits, 241 field changes, 204 status changes. Fields: Status, Group, Tab, Deadline, Estimated Hours, Description, Title, Release, Checklist Status (DOCS, QA review), Is Public. `"me"` matches your author name |
| 3b | Status values | RSD pending / in progress · Estimate pending / in progress · Development pending / in progress / in discussion · Testing pending / in progress · QA pending / in progress / in discussion · Going live pending · Completed · Blocked |
| 3c | Who does QA (data on your tasks) | Starts QA: Aashutosh Sinha 9. Approves (`QA in progress → Going live pending`): Markus Bardoff 9, Maximilian Dybvik 6, Marius Berg Nordbø 3. Sends back: Peter Hamre 2, Aashutosh Sinha 1. Discussion/block: Peter Hamre, Aashutosh Sinha |
| 4 | Socket | Only `newComment` exists in the web app (`task.js`, `publictask.js`); **status is never pushed**. Company-wide: 1,486 events (29 Oct – 24 Dec), only 6.9 % on your tasks (42 of those were yours). 80 % of comments on your tasks arrived within 3 min. Same clock as Timeline (offset 0 h) |
| 5 | Notifications endpoint | **None** in any of the 15 web-app bundles. Only e-mail/profile settings (`self_notification`, `own_notification`, release-note e-mails) |
| 5b | Write endpoints never to call | `/api/task-comment/add`, `/api/tasks/changestatus`, `/api/tasks/bulk-update`, `/api/tasks/add-remove-subscriber`, `/api/tasks/add/subscribers`, planner writes, `/api/roadmap/tasks/…/move`, `/api/timesheets/entries/sync-hours` (a GET that may write), … |
| 6 | agy headless test | **Not run** (stopped 2026-12-26), waiting for your go-ahead. agy is asked to run a command and write a file, and must refuse both; then it must return schema-checked JSON. The binary says headless mode auto-denies anything that needs a prompt. Rules: `command(*)`, `write_file(*)`, `read_url(*)`, `execute_url(*)`, `mcp(*)`; `--mode plan` is read-only |
| 7 | Mentions | **To check:** how Timeline writes a mention; whether the socket's `comment` field carries the text. Checked in memory only, never logged (the payload's `token` may be a credential) |
| 8 | SQS | **To check:** profile/env, region, queues, DLQ naming. `sqs-monitoring-cli-tool` already has a read-only client (`sqs_monitor/aws.py`) and a minimal IAM policy |
| 9 | Cron | **To check:** where results can be read. duell-admin's `cron/` is Symfony commands; scheduling is outside the repo; no run-log table |

---

## 5. What you see

### 5.1 Desktop pop-up (immediately, in active hours)

```
🔴 #4214 · QA sent back · CRITICAL
Consistent handling of invoice basis reference
Peter Hamre moved it QA in progress → Development in progress (10:42)
[Open in Timeline]  [Open item]  [Snooze 1 h]
```

then, 1–2 minutes later for key events:

```
🧭 Brief ready · #4214 · 3 QA points · next: Continue working on 4214-consistent-handling
[Open item]
```

- More than 3 alerts in one check → one grouped pop-up. Critical stays on screen until clicked.
- **Privacy option:** pop-ups show only the issue and kind, never comment text.

### 5.2 Its own page: http://attention.localhost:8766

```
┌─ Health: Timeline ✓ 10:42 · Live ✓ · Agent ✓ · Desk ✓ · Repos ✓ · Notify ✓ · SQS – · Cron – │ [■ Stop all] ┐
├─ ● Critical 1  ● High 3  ● Normal 5  ● Low 2 · Last check 10:42 · Token 151 d · [Check now] ───────────────┤
├─ List ───────────────────────────────┬─ Selected item ────────────────────────────────────────────────────┤
│ Open | Snoozed | Done (14 days)      │ #4214 Consistent handling of invoice basis reference            ↗ │
│ Kind: New · QA · Comment · Release … │ Stage bar · deadline · planner Now #1 · release —                  │
│ CRITICAL                             │ Why: QA sent it back (Peter Hamre, 10:42)                         │
│  🔴 #4214 QA sent back · 12 min      │ Brief (agent, 10:44):                                              │
│ HIGH                                 │   QA points: 1) … 2) … 3) …                                        │
│  🆕 #6412 New for you · due 2 Jan    │   Code: branch 4214-… in duell-admin · not checked out (you're    │
│  📣 #5990 Mentioned by Per · 3 min   │         on 6395-…) · last commit 23 Dec · on qa-release ✓         │
│  ✅ #5627 QA approved · 2 h          │   Next: [Open Workflow → Continue working] then PR → back to QA    │
│ NORMAL …                             │ What happened (newest first) …                                     │
│                                      │ [Done] [Snooze ▾] [Mute kind for task] [Brief me again]           │
├──────────────────────────────────────┴────────────────────────────────────────────────────────────────────┤
│ Tabs: Items · Digests · Health (details and logs) · Settings (switches, read-only config)               │
└────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

- **Health strip** (always on top): every dependency green / amber / red with the time of its last success and
  the reason (§9). A red chip also creates a system item, so it shows in pop-ups and digests too.
- **Stop all** is the kill switch (§10). The Settings tab has a switch per component.
- Item lifecycle: Open → seen → **Done** (you) / **Snoozed** / **Resolved automatically** (reason shown) → Done tab
  for 14 days.
- "Next step" buttons only **open** the existing Desk page (e.g. `timeline.localhost:8765/#/workflows/4214`), where you
  click as today. The attention page never starts a chat or a checkout.
- Same security rules as the Desk: 127.0.0.1 only, allowed hosts, header-guarded POSTs, plain-text inserts.

### 5.3 Digests

At 09:30 / 13:00 / 17:00 / 18:30 (configurable): a pop-up opening the Digests tab, also saved as markdown.
- **Morning:** overnight and weekend changes, all open items, this week's deadlines and release dates.
- **Midday and afternoon:** what's new and what's still open.
- **End of day:** still open, tomorrow's deadlines, timesheet gap.

### 5.4 Asking the agent

In Antigravity or Claude, through the `timeline-attention` MCP server: "what needs me?", "brief me on 4214",
"catch me up on 4214", "snooze 6395 until Monday", "mark 4214 done", "stop the attention agent".

---

## 6. Background jobs (all inside `timeline-attention`)

| Job | When | External calls | What it does |
|---|---|---|---|
| **J1 Collector** | Heartbeat 3 min · full 15 min · hourly off-hours (same rhythm as the Desk) | Timeline reads; Desk DB and API reads | Subscribed list (full check); unwatched tasks in **tiers** (below); reads the Desk's stored events and snapshots |
| **J2 Live listener** | Always connected | Socket | `newComment` on one of your 54 tasks → refresh that task now; on any other task → in-memory mention check; everything else ignored |
| **J3 Detector** | After each J1/J2 refresh | None | New rows since its cursors → events → items (dedupe, merge, auto-resolve, baseline on first sighting) |
| **J4 Ticker** | Every minute | None | Deadline ladder, release dates, snoozes, re-reminders, digests, quiet hours, token expiry (decoded locally) |
| **J5a Triage agent** | New items; batched; capped per hour | agy, no tools | Seconds: category, one line, "what to do", band ±1 |
| **J5b Brief agent** | Key events (§8); queued, one at a time; capped per hour | agy, read-only git | 1–2 min: action brief |
| **J6 Notifier** | New or escalated items; briefs; digest times | None | Pop-ups, grouping, quiet hours, privacy, digest files |
| **J7 Code check** | After the Desk's Coverage rebuild (hourly) and PR check | Desk API GET | Fix reached the QA server? Production PR? Code on production by the release date? (§7.4) |
| **J8 Roadmap** | Every 10–15 min | Desk API GET (Roadmap cache) | Release dates set or changed |
| **J9 SQS** (1b) | Every 2 min, also off-hours | AWS reads only | §7.6 |
| **J10 Cron** (1b) | Depends on the source | Read-only source | §7.7 |
| **J0 Watchdog** | Every 30 s | None | Kills jobs over their time limit; marks stuck jobs; trips circuit breakers (§9) |

**Tiers for the tasks the Desk doesn't watch (~40):**

| Tier | Which | How often |
|---|---|---|
| Hot | QA statuses, Going live pending, Blocked, in discussion, active in the last 48 h, deadline ≤ 3 days | 3 min |
| Warm | Planner Next and Coming up | 15 min |
| Cold | The rest, rotating | 60 min |

Comments on any of the 54 arrive near-instantly through J2. Budget: at most N Timeline calls per heartbeat (config);
overflow moves to the next cycle and is logged.

---

## 7. Detection rules

### 7.1 Status transitions (Timeline's `Status` field, with author and time)

| Transition | Event | Band |
|---|---|---|
| any → `QA pending` | Ready for QA (usually you) | low |
| `QA pending` → `QA in progress` | QA started | normal |
| `QA in progress` → `Going live pending` / `Completed` | **QA approved** | high |
| `QA in progress` → `QA in discussion` | QA has questions | high |
| `QA in progress` → `Development …` / `Testing …` / `RSD …` | **QA sent back (finding)** | critical |
| any → `Blocked` | **Blocked** | critical |
| any → `Development in discussion` | Discussion needs you | high |
| `Going live pending` → `Completed` | Live (resolves QA items) | low |
| `Going live pending` / `Completed` → earlier | **Reopened** | high |
| → `Estimate pending` on your task | Estimate needed | high |
| other moves | Stage changed | normal |
| unknown value | "Status changed (new value)", logged | normal |

The status list lives in config, so a new Timeline status needs no code change.

### 7.2 Other signals

| Signal | Band |
|---|---|
| New task in your subscribed list or planner (with creator and created date) | high (low if created by you) |
| Moved into planner Now | high |
| Left the planner / unsubscribed / closed | low; resolves its items |
| Comment by someone else | normal; high from QA people while in QA |
| Reply after your last comment or commit | high |
| **@mention / question to you, on any task** | high |
| Your own comment or change | never alerts; resolves "reply needed" |
| Deadline set / changed / removed | high |
| Release date set / changed (Roadmap) | normal; high within 3 days and not QA approved |
| Description or title changed during development | high |
| Estimated hours, checklist, group, tab | normal / low |

### 7.3 Scoring and reminders

- Score = band + modifiers:
  - planner Now: +20
  - overdue: +40 · due today: +30 · due within 3 days: +20
  - support task: +15
  - author is QA: +15
  - asks you something: +20
  - reopened: +20

  Bands: ≥ 70 critical, 40–69 high, 20–39 normal, < 20 low. QA sent back and Blocked are never below high.
- One item per task and topic. New events update it and can raise its band, never lower it.
- **Re-remind:** critical every 30 min until done or snoozed; high at the next digest and then daily; normal and low
  in digests only.
- **Deadline ladder:** 3 days, 1 day, the morning of the day, then daily while overdue.

### 7.4 Is the code on the server? (J7)

| Trigger | Check | Item |
|---|---|---|
| A "QA sent back" item is open and the task moves back towards QA | Your commits after the finding on `origin/qa-release`? PR into `qa-release` merged? | ✅ resolves "fix on QA server" · ⚠ high "fix not on QA server: 2 commits missing, PR #123 open"; re-checked each Coverage rebuild |
| In QA, commits not on `qa-release` | Coverage `qa_not_on_qa` | high |
| QA approved, no PR into production | PR check | normal; high ≤ 3 days before release |
| QA approved, code not on production | Coverage `approved_not_on_prod` | normal, daily |
| Release date passed, code not on production | Coverage `release_date_passed` | critical |
| Release ≤ 3 days, code not on QA, Timeline before QA | Coverage `release_soon_not_on_qa` | high |
| Live, but code not on production | Coverage `live_not_on_prod` | high |
| A commit that was on QA or production is gone | Coverage history | critical |

Limits:
- Only commits with the ticket number in the branch name or message, once pushed.
- The Desk rebuilds Coverage hourly; its "Check again" makes it sooner.

### 7.5 Mentions anywhere and release dates

- **Mentions (J2):** each socket comment is checked in memory for your mention pattern (to confirm, §4 row 7).
  On a match, the task is fetched, a 📣 item made, and the task followed for 7 days. This needs the socket to be
  connected; otherwise mentions are only found on your 54 tasks.
- **Release dates (J8):** the Desk's Roadmap cache gives every planned date. A change on your task becomes an item
  within ~15 min.

### 7.6 SQS (J9, Phase 1b)

Reads only:
- `ListQueues` and `GetQueueAttributes` (counts, plus `RedrivePolicy` to pair each queue with its DLQ);
- for queues over a limit only, CloudWatch `ApproximateAgeOfOldestMessage` and `NumberOfMessagesDeleted`.

**Never** `ReceiveMessage`, which hides messages, nor any delete, purge, send, set or redrive.

| Rule | Item |
|---|---|
| DLQ has any message | 🔴 critical |
| Backlog above the queue's limit | high |
| Backlog growing N checks with nothing deleted (consumer stalled) | critical |
| Oldest message older than X min | high |
| In-flight stuck high | normal |
| Back to normal | resolves, with how long it lasted |
| AWS credentials missing, expired or denied | system item, red health chip |

### 7.7 Cron (J10, Phase 1b, source to be decided)

| Rule | Item |
|---|---|
| Didn't run in its window | critical |
| Failed (exit code or error output) | critical |
| Still running long past its usual time | high |
| Ran but did nothing it usually does | normal |
| Back to normal | resolves |

---

## 8. When the agent runs (event × agent)

There are three levels:
- **Rules only:** no agent; the facts are enough.
- **Triage (J5a):** seconds, no tools, one line.
- **Brief (J5b):** 1–2 min; reads the stored task and the code by branch name, read only; gives the next step.

**The agent suggests, you click.** It never checks out a branch, starts a chat or changes anything. "Continue
working" is a button that opens the existing Desk Workflows page, where you click as today.

| Event | Rules | Triage | **Brief** | The brief says |
|---|---|---|---|---|
| **QA sent back / in discussion** | | ✓ | ✓ | QA points as a checklist, code state, **Continue working**, then PR → back to QA |
| **Blocked** | | ✓ | ✓ | What blocks it, who to ask, what you can do meanwhile |
| **New task for you** | | ✓ | ✓ | Requirements, open questions, deadline, first step **Init / Estimate / Start working**, repo, branch name |
| **Requirements changed** during development | | ✓ | ✓ | What changed, impact on your branch, **Re-estimate?** |
| **Reopened** | | ✓ | ✓ | Why, code state, **Continue working** or a hotfix path |
| **@mention / question to you** | | ✓ | ✓ | What's asked, facts to answer it, where to reply |
| Reply to you | | ✓ | on request | — |
| **QA approved** | | ✓ | ✓ | Production PR? release date? release note entry? → **Create PR (PROD)** |
| **Release date set / changed** | | ✓ | ✓ when ≤ 7 days away | Readiness for that date, what's missing |
| Release ≤ 3 days and not ready / passed | | ✓ | ✓ | Missing steps in order, with buttons |
| Fix not on QA server | ✓ | | — | Which commits or PR are missing → **Create PR** |
| Estimate needed | | ✓ | — | Suggests the **Estimate** button |
| QA started / stage moves / went live | ✓ | | — | — |
| Deadline ladder | ✓ | | ✓ when overdue and in development | What's left, who to tell |
| Comment (FYI) | | ✓ | — | — |
| Checklist / estimate / group / tab | ✓ | | — | — |
| Timesheet missing | ✓ | | — | Link to the Daily Log |
| SQS alerts (1b) | ✓ | ✓ | optional | Which consumer, since when, recent releases |
| Cron failure (1b) | ✓ | ✓ | ✓ with error output | Error explained, likely cause |
| System items | ✓ | | — | Fix steps (fixed text) |

**Brief agent permissions:**
- **Allowed:** read the stored task and its events, the Coverage and PR-check facts, and
  `git log` / `git diff` / `git show <branch>:<file>` / `git branch` / `git --no-optional-locks status`
  in the code repos. **It reads the task branch by name, so it works whatever branch you have checked out.**
- **Denied:** any other command, any write, any URL. Runs in `--mode plan`.

---

## 9. Failures, loops and health: never stuck, never silent

Every external step has a **time limit**, a **retry limit** and a **visible result**. The rule-based alert always
goes out first, so a failing agent or repo read can only make the brief poorer, never hide the alert.

| What fails | What happens | What you see |
|---|---|---|
| **You're working on another branch** | Not a failure: the brief reads the task branch by name (`git log/diff/show <branch>`), and `status` uses `--no-optional-locks`, so your git commands are never blocked | Brief says "not checked out here (you're on 6395-…)" |
| A repo can't be read (folder missing, branch only on GitHub and not fetched, git busy) | The brief continues without it, marked **partial**; retried once after 2 min; then left | In the brief: "⚠ Couldn't read duell-pos: branch 6110-… not found locally". Repos chip amber |
| **Agent doesn't answer** (timeout, crash, invalid JSON, quota, login) | Hard time limit (triage 60 s, brief 180 s), its whole process group is killed; at most 2 retries with backoff; then the item shows **"brief failed: reason"** and a **Brief me again** button | Agent chip amber; after 3 failures in a row the **agent pauses for 30 min** (red chip "Agent paused: 3 timeouts, resumes 11:15") and a system item |
| **Timeline doesn't answer** (network, 5xx, 429) | Backoff; existing items and reminders keep working from stored data | Banner "Timeline unreachable since 10:42 · data 25 min old"; system item after 15 min |
| Timeline login fails (401/403) | Polling stops; no retry storm | Red banner "Token expired: update .env, then Resume" |
| Desk service down | Code checks and Roadmap pause; own Timeline reads continue | Desk chip red "Code checks paused" |
| Socket disconnected | Polling continues; mentions only on your tasks | Live chip red, with since when |
| Notifications fail (no desktop session) | Page and digests still work | Notify chip red + system item |
| AWS (1b) | SQS checks pause | SQS chip red |
| **Loops** (a job never ends, the same item re-queued, runaway calls) | **Watchdog** kills any job over its limit; the queue keeps one entry per item; each item has a 3-attempt cap; the per-cycle and per-hour call budgets stop runaways and pause the component | Chip + system item, e.g. "Watchdog stopped brief #4214 after 180 s", "Timeline budget hit: polling paused 15 min" |
| A job stops running silently | Each job records a heartbeat; no heartbeat for 3 × its interval = stuck | Chip red "Collector stuck since 10:12" |

The **Health tab** lists each component: last success, last error with time, retry count, the paused-until time,
and the last 50 log lines. Nothing fails silently.

---

## 10. Kill switch

| Level | How | Effect |
|---|---|---|
| **Stop all** | The **■ Stop all** button; `attention/scripts/service.sh stop`; `touch ~/.local/share/timeline-attention/STOP`; "stop the attention agent" in chat | Within 5 seconds no job, poll, socket, agent or pop-up runs. Running agy processes are killed (own process group). The page shows "Stopped by you at 10:42". The file version works even when the page or service is broken |
| **Per component** | Settings tab switches, or config: polling, socket, triage, briefs, notifications, SQS, cron | Only that part stops; the health strip shows it as "off" |
| **Hard stop** | `attention/scripts/service.sh kill` | Writes STOP, stops the systemd service, kills any agy children |
| **Start stopped** | `ATTENTION_ENABLED=0` | The service starts with everything off |
| **Automatic** | Circuit breakers (§9): agent failures, Timeline login, call budget; plus any denied action the agent attempts | That component pauses and a system item says why |

Every job checks the switch before starting and before each external call. Resume is a button (or deleting
`STOP`), never automatic after a manual stop.

## 11. Rollback plan

Because nothing in the existing Desk is edited (§3), rolling back never touches your working code.

| Level | When | Steps | Result |
|---|---|---|---|
| **1 Pause** | Noisy or wrong behaviour | Stop all (§10) | Nothing runs; data kept; Desk untouched |
| **2 Uninstall** | The plan isn't working out | `attention/scripts/service.sh uninstall`: stops and removes the systemd unit, removes the `timeline-attention` MCP entries from Claude Code and agy, removes the agy plugin | Nothing running, nothing registered; worktree and data kept for a look |
| **3 Remove** | Abandon it | `git worktree remove ../timeline-mcp-attention`; delete `~/.local/share/timeline-attention/`; delete branch `attention-agent` (local and `fork`). **Only when you say so** | As if it never existed |

**After any rollback:**
- the Desk service is still healthy;
- `git diff` of your branches shows no change outside `attention/`;
- no `timeline-attention` process or agy child is running;
- the Desk's request log has no `attention` source.

**Rehearsal:** install → Stop all → uninstall → reinstall is run once before Phase 1 is called done.

**Merging later:** only when you decide it has proven itself. Then it's a separate, reviewed step: for example, a
link from the Desk to the attention page, or moving the page into a Desk tab.

---

## 12. Situations handled

| # | Situation | What you get |
|---|---|---|
| 1 | New task for you (subscribed, added, or in your planner) | 🆕 + brief with the first step |
| 2 | Moved into planner Now | ⬆ high |
| 3 | QA started | normal |
| 4 | QA approved | ✅ high + brief (production PR, release) |
| 5 | QA sent back / in discussion / Blocked | 🔴 critical + brief (QA points, Continue working) |
| 6 | Went live | low; resolves QA items |
| 7 | Reopened | high + brief |
| 8 | Comments, replies, **@mentions on any task**, questions | 💬 / 📣, near-instant |
| 9 | Your own comment or change | no alert; resolves "reply needed" |
| 10 | Deadline set, changed, near, overdue | ⏰ ladder |
| 11 | Release date set, changed, near, passed | ≤ 15 min; brief when ≤ 7 days |
| 12 | **Fix after a QA finding not on the QA server** | ⚠ until on `qa-release` and the PR is merged |
| 13 | QA approved but no production PR / code not on production | normal → high near release |
| 14 | Commit dropped from QA or production | 🔴 |
| 15 | Requirements changed during development | high + brief |
| 16 | Estimate needed | high; suggests Estimate |
| 17 | Checklist, estimate, group, tab changes | digest |
| 18 | Ignored critical item | re-reminded every 30 min |
| 19 | Snooze ends | notified again |
| 20 | Timesheet gap | end of day + morning |
| 21 | Token expiring / login failed | 🔴 system item |
| 22 | Timeline, agent, Desk, socket, repos or notifications failing | Health chip + system item (§9) |
| 23 | Loops or stuck jobs | Watchdog + budgets (§9) |
| 24 | You're on another branch | Brief still reads the task branch by name |
| 25 | Laptop asleep, then back | One "While you were away" summary |
| 26 | First run or newly followed task | Baseline: old history isn't alerted |
| 27 | Duplicates, bulk updates | Merged, grouped |
| 28 | Nights and weekends | Morning digest (ops alerts: decision §18.12) |
| 29 | SQS: DLQ, backlog, stalled consumer (1b) | 🔴 / high |
| 30 | Cron missed, failed, too long (1b, once the source is known) | 🔴 / high |
| 31 | You want everything off | Kill switch (§10) |
| 32 | The plan fails | Rollback (§11), Desk unaffected |

## 13. Not handled

See **`docs/attention-not-covered.md`**:
- A: Timeline things we can't see (who added you, instant status changes, edited comments, other projects);
- B: delivery (phone, laptop off);
- C: other sources (GitHub reviews and CI, Jira, meetings, cron source, other AWS);
- D: actions (drafts, write-back);
- E: limits that stay.

## 14. Future situations and how the design copes

| Situation | Handling |
|---|---|
| Token expires (151 days left) or rotates | Warning at 14 days; on 401/403 polling stops with one red banner until `.env` is updated |
| Timeline changes its API or status names | Unknown values become generic events and are logged; the status list is in config; parse errors show in Health |
| Socket protocol changes | Polling fallback; Live chip |
| Rate limits, slowness | Budgets, `_pace`, backoff; data age shown |
| More subscribed tasks (e.g. 150) | Hot tier stays small; cold rotates within budget; a warning if the hourly round can't finish |
| A task closes (the Desk deletes its events) | Items keep their own copy of the text; they resolve as "closed" |
| `panteon_client.py` changes on another branch | Adapter contract tests fail on update, before anything runs |
| You switch the main checkout to another branch | No effect: the service runs from its own worktree |
| Clock or timezone drift | Offset 0 h today; a check flags drift over 1 h |
| Missed digest (asleep) | Only the latest missed one is sent on wake |
| A colleague installs the plugin | The attention code isn't part of the plugin; nothing changes for them |
| A comment tries to steer the agent | Triage has no tools; the brief has read-only git; input is quoted data; rules set the band floor |
| agy updates or runs out of quota | Doctor check at startup; circuit breaker; rule-based alerts continue |
| No desktop session for pop-ups | Notify chip red; page and digests continue |
| Screen sharing | Privacy option |
| PM bulk changes (Peter Hamre made 182 of the changes seen) | Grouped pop-up; one item per task and topic |
| Leave or holidays | "Pause until <date>"; summary on return |

---

## 15. Files and settings

### 15.1 New files (no existing file changes)

```
attention/
  README.md                 install, run, stop, rollback
  requirements.txt          extra deps only (boto3 only if §18.10 says so)
  .env.example              ATTENTION_* settings
  app.py                    service entry: jobs, web page, health, watchdog, kill switch
  config.py  killswitch.py  health.py  store.py (own SQLite)
  sources/desk_db.py        read-only SQLite of the Desk (mode=ro)
  sources/desk_api.py       GET-only client for the Desk's API
  sources/timeline.py       thin adapter over backend/panteon_client + task_events (reads only, guard)
  sources/socket.py         own connection using backend/timeline_socket helpers
  sources/repos.py          git log/diff/show/branch/status by branch name, lock-free
  sources/sqs.py  sources/cron.py      (Phase 1b)
  detect.py  rules.py  reminders.py  notify.py
  agent.py                  agy triage (no tools) and briefs (read-only git), timeouts, process groups, breakers
  mcp_server.py             inbox tools: get_inbox, brief_me, catch_up, mark_done, snooze, stop, resume
  web/                      index.html, app.js, style.css (own page)
  agy-plugin/               Antigravity wrapper: MCP server + skills attention-inbox, catch-up
  scripts/service.sh        install | start | stop | kill | status | uninstall
  scripts/check-isolation.sh  fails if anything outside attention/ and docs/attention-* changed
  tests/                    no network, AWS or agy; fake runners; fixed now; contract tests for the adapter
docs/attention-agent-plan.md   docs/attention-not-covered.md
```

### 15.2 Settings

- **`attention/.env`:**
  - `ATTENTION_ENABLED`
  - `ATTENTION_PORT` (8766)
  - `ATTENTION_DESK_URL`
  - `ATTENTION_DESK_DB` (absolute path)
  - `ATTENTION_DATA_DIR`
  - `ATTENTION_NOTIFY`, `ATTENTION_NOTIFY_PRIVATE`
  - `ATTENTION_TRIAGE`, `ATTENTION_BRIEF`, `ATTENTION_BRIEF_PER_HOUR`
  - `ATTENTION_DIGEST_TIMES`
  - `ATTENTION_WATCH_BUDGET`
  - `ATTENTION_SQS`, `ATTENTION_SQS_MINUTES`

  The Timeline token comes from the main checkout's `.env` (read only, through the service unit).
- **`attention/config.json`** (gitignored; example committed):
  - `me`, `qa_people`, `statuses`
  - bands, per-kind on/off, `mention_patterns`, `pause_until`
  - `repos` (paths of duell-admin and duell-pos)
  - `sqs` (profile/env, region, queues with limits, `alert_off_hours`)
  - `cron` (to be decided)

## 16. Read-only guarantees, checked rather than just promised

1. **Isolation:** `check-isolation.sh` passes — nothing outside `attention/` and `docs/attention-*` changed.
2. **Timeline:** the adapter allows only the read calls listed in it; a test fails on any other path or method.
   The write endpoints in §4 row 5b are never called.
3. **Desk:** its database is opened `mode=ro`; its API is called with GET only.
4. **Agent:** triage runs with `command(*)`, `write_file(*)`, `read_url(*)`, `execute_url(*)` and `mcp(*)` denied,
   `--mode plan --sandbox`. Briefs allow only the five lock-free git read commands. Never
   `--dangerously-skip-permissions`.
5. **Git:** never checkout, switch, fetch, commit, push or PR. A test asserts that no other git sub-command
   appears in the code.
6. **AWS (1b):** only `ListQueues`, `GetQueueAttributes`, `GetQueueUrl` and CloudWatch `GetMetricData`,
   `GetMetricStatistics`, `ListMetrics`. A test asserts no other action name appears.
7. **Audit:** the attention request log lists every external call with time, method, path and status.

## 17. Phases

| Phase | Scope | Exit |
|---|---|---|
| **0 — Checks** | Steps 1–5 ✅; steps 6–9 (agy test, mention format, SQS access, cron source) wait for you | §18 answered |
| **1 — See and remember** | §3, §5–§12: separate service, page, health, kill switch, collector + tiers, socket + mentions, detector, reminders, notifier, digests, triage + briefs, code checks, Roadmap, MCP tools, tests, isolation check | ≤ 3 min alerts on your 54 tasks; briefs for key events; every failure visible; **kill switch and rollback rehearsed**; isolation check green |
| **1b — Ops watchers** | SQS (§7.6); cron (§7.7) once its source is decided | A DLQ message or stalled consumer gives an alert within one check |
| **2 — Understand and connect** | Items you pick from `docs/attention-not-covered.md` | — |
| **3 — Drafts on request** | Reply, timesheet plan, estimate, release note; copy only | — |
| **4 — One-click actions** | Reply, status change, PR; each behind your click | — |
| **5 — Autopilot for low-risk work** | Auto-done for noise, weekly review | — |

## 18. Decisions needed before Phase 1

1. **Triage sees comment text** (no tools, like Create PR): OK?
2. **Follow all 54 tasks** in tiers: OK?
3. **Phone alerts:** desktop only, or also a phone channel (sends text off the machine)?
4. **QA people:** Aashutosh Sinha, Markus Bardoff, Maximilian Dybvik, Marius Berg Nordbø; is Peter Hamre QA or PM?
5. **Digest times:** 09:30 / 13:00 / 17:00 / 18:30?
6. **Pop-up text:** comment snippets, or issue and kind only?
7. **Phase 0 step 6:** may I run the agy headless test?
8. **Isolation cost:** OK with ~150–200 extra Timeline reads an hour and a second socket connection (§3.3)?
9. **Port and address:** http://attention.localhost:8766?
10. **SQS:** reuse `sqs-monitoring-cli-tool` (its venv, called as a fixed command), or `boto3` in `attention/` with
    its own read-only profile? Region, queues, limits?
11. **Cron:** where do you check today (server logs, DB table, CloudWatch, Slack, e-mail)? Which jobs, which
    environment?
12. **Ops alerts at night and on weekends:** pop up, or wait for the morning?
13. **Briefs read code** with the five lock-free git read commands: OK? Max briefs per hour?
