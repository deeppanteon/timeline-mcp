# Attention agent — plan

_Drafted 2026-12-26 · status: **plan only, nothing built yet**._
Read with `CLAUDE.md` (Dashboard, `task_events.py`, `timeline_socket.py` paragraphs) and
`docs/workflow-roadmap.md` (why the old workflow signals were removed).

## 1. Goal and ground rules

**Goal:** the Desk watches Timeline for you, tells you right away when something needs you, and keeps
reminding you until it is handled, so nothing is forgotten. That covers a new task for you (subscribed,
assigned, added to the planner) with its priority, urgency and deadline; QA findings and QA approvals;
new comments and replies; status, stage and deadline changes. Later phases automate more of the daily
work, one step at a time.

**Ground rules (Phases 0–3):**

- **Read only towards Timeline.** It never posts a comment, changes a stage or status, or edits a task.
- **No code changes in work repos.** It never touches duell-admin or duell-pos, creates a branch or worktree,
  commits, pushes or opens a PR. Git and GitHub are only read, and only from Phase 2.
- **Local only.** Data stays in `database/timeline_task.db` on this machine. Nothing goes to an outside
  service unless you decide to add one (§10).
- **Code finds the changes; Antigravity explains them.** The Desk's existing scheduler detects changes.
  The Antigravity agent (`agy`) is called only when there is something new to classify, summarise or rank.
- **Nothing waits on you.** No runs, approvals or result files. Items only ever get *more* visible until you
  ack, snooze, or they resolve on their own.

## 2. How this differs from what was removed on 2026-12-25

`docs/workflow-roadmap.md` §4 lists features removed with the old workflow: *QA findings (table, endpoints,
panel), Timeline signals and "Mark as seen", Explain the blocker, Draft a reply*. They failed because they
were steps **inside a workflow run**. A run had to be started, waited for approval, and got stuck
(#5186, #6358). QA work also happened outside the Desk, so the runs never saw it.

This plan avoids each of those problems:

| Old (removed) | This plan |
|---|---|
| Signals only for tasks with a workflow run | Every task you are subscribed to or have in the planner |
| Something only happened when you opened the Desk | Pushes a desktop notification and digests |
| Approval gates, run results, stuck states | No approvals. An item is open → acked / snoozed / resolved automatically |
| Drafted replies inside a run | Drafts are Phase 3, optional, and only produced when you ask for one |

The workflow page itself is **not** changed by this plan. The decisions in `workflow-roadmap.md` §3 stay.

## 3. What already exists and gets reused

| Piece | Where | What it gives us |
|---|---|---|
| Background scheduler | `run_snapshot_scheduler` (`dashboard.py`), `SCHEDULE` | Heartbeat every 3 min: `now` planner (1 call, `planner_fingerprint`) + each watched task's timeline. Full planner check every 15 min or on a fingerprint change; stage lookups on a change or hourly. Active hours: weekdays `TIMELINE_ACTIVE_HOURS` (7-19); outside them, once an hour. ±10% jitter |
| Request pacing and log | `_pace` (`PANTEON_MIN_REQUEST_GAP_MS`, 200 ms), `logs/timeline-requests-*.jsonl` | Bursts spread out; every call logged without credentials |
| Live socket | `timeline_socket.py` | `newComment` `{comment, taskId, token}` wakes the scheduler (active hours, 2 s debounce, ≥ 15 s apart). Only `newComment` seen so far (1,486 events since 28 Oct) |
| Planner snapshots and diff | `save_planner_snapshot`, `diff_planner_snapshots` (`snapshots`, `checks` tables) | Added / removed / moved / changed deadline, stage or status; `with_stages` adds `stages`, `release_state`, `qa_approved` |
| Stage model | `TASK_STAGES`, `STAGE_PROGRESS` (0 not started, 1 skipped, 2 in progress, 3 blocked, 4 done), `release_state`, `planned_release` (`RELEASE_SOON_DAYS` 3) | QA blocked (= QA finding), QA approved, release date near or late |
| Task event history | `task_events.py`: `watchlist`, `task_events`, `sync_watchlist(issues=…)` | Each watched task's Timeline events, copied by global id. Kinds seen in the DB: `comment` 111, `field` 55, `status` 54, `commit` 33, `created` 14. 14 tasks watched today |
| Your subscribed tasks | `my_subscribed_issues` (`task_events.py:200`) via `fetch_project_tasks` | The open tasks you are subscribed to (every tab and Support, per project in `timeline-desk.json`) |
| "Someone replied to you" | `today_activity` (`dashboard.py:271`), `after_me`, `"me"` in `timeline-desk.json` | Someone else commented after your last comment or commit |
| Roadmap, timesheets | `roadmap_releases`, Daily Log (`/api/timesheets`) | Release dates; missing or short timesheet days |
| MCP server | `server.py`, `_run_client` | Where the new inbox tools are added; already registered in Claude Code and agy |
| Precedent for a tool-less LLM call with task text | Create PR's "have Claude word it" (`claude -p` with every tool off) | The same safety pattern for triage |

## 4. What is missing

| Need | Today | To add |
|---|---|---|
| Every task you're subscribed to gets watched | Only by hand, or once a workflow starts (14 tasks) | **Auto-watch** subscribed + planner tasks, in tiers (§5.1) |
| Turn changes into "needs you" items | Changes are stored but nobody is told | `attention.py`: events → items, score, dedupe, auto-resolve |
| Tell you | Only when you open the Desk | `notify.py`: `notify-send` + digests |
| Remind until handled | Nothing | Item states + re-remind ladder |
| Understand a comment (QA finding vs question vs FYI) | Nothing | `agent_triage.py`: `agy -p`, JSON out, no tools |
| Ask the agent "what needs me?" | Nothing | Inbox MCP tools + an Attention page + an agy plugin |
| agy can reach the MCP server | Was broken: agy's `timeline` entry pointed to `timeline-mcp/server.py` (moved to `backend/`) | ✅ Fixed 2026-12-26 (Phase 0, step 1) |
| MCP inbox tools read the Desk's database | `planner_db_path()` resolves against `PANTEON_TIMELINE_DIR` or the client's cwd, so an MCP client in another project doesn't see the Desk's DB | Inbox tools open `<repo root>/database/timeline_task.db`, located one directory up from `backend/` as `.env` is. **Don't** set `PANTEON_TIMELINE_DIR` for MCP clients: it would move `task.md` exports out of the project, and the Workflows page and the intake skills rely on them being there |

## 5. Design

```
Timeline (READ ONLY) ── REST ──► run_snapshot_scheduler ◄── wake ── timeline_socket (newComment)
                                   │ planner snapshots · sync_watchlist(tiers) · stage rows
                                   ▼
                     snapshots / task_events / status rows  (existing tables)
                                   │ new rows since cursor
                                   ▼
                     attention.detect → events → attention_items (score, dedupe, resolve)
                         │ only new items                     │ clock
                         ▼                                    ▼
                agent_triage (agy -p, no tools)      reminders: ladder · digests · quiet hours
                         └──────────────┬─────────────────────┘
                                        ▼
                     notify.py (notify-send · digest .md)   Attention page   MCP inbox tools
```

### 5.1 Coverage: auto-watch in tiers

- Once per full check (15 min): `my_subscribed_issues` + planner tasks → `watch_task` for any not yet watched.
  Add a `source` column to `watchlist` (`manual` / `workflow` / `auto`). An auto-watched task that
  leaves your subscriptions is unwatched again; a manual one is never touched.
- **Tiers**, using `sync_watchlist(issues=…)`, which already accepts a subset:
  - **Hot**, every heartbeat (3 min): planner Now; in QA or QA blocked; QA approved and not live; activity in the
    last 48 h; deadline ≤ 3 days.
  - **Warm**, every full check (15 min): the rest of planner Next.
  - **Cold**, hourly: other subscribed open tasks.
- **Socket:** today a push only wakes the scheduler. Phase 1 also passes `taskId`, so the matching watched task
  (its `task_id` is stored) is synced right away whatever its tier.
- **Budget:** at most N timeline calls per heartbeat (config). Overflow moves to the next cycle and is
  logged. The Phase 0 count of subscribed tasks sets N.

### 5.2 Change detection → events (`attention.detect`, pure functions)

Each pass reads only rows newer than a stored cursor: the `task_events` rowid, the last planner snapshot
id, and status rows by read time. Each change becomes an event with a **dedupe key**, so it is reported
exactly once.

| Event | From (existing data) | Base urgency |
|---|---|---|
| `task.new_for_me` | first sighting in subscribed list or planner (`diff_planner_snapshots` added) | high |
| `planner.moved_to_now` | planner diff, moved | high |
| `qa.blocked` (**QA finding**) | `stage_qa` → 3 (blocked) | critical |
| `qa.approved` | `stage_qa` → 4 (done), `qa_approved` | high |
| `qa.started` | `stage_qa` → 2 | normal |
| `stage.changed` | other `stage_*` changes | normal |
| `status.reopened` / `status.closed` | `task_events` kind `status` | high / low |
| `comment.new` (not by you) | `task_events` kind `comment`, author ≠ `me` | normal |
| `comment.reply_to_me` | same rule as `after_me` | high |
| `comment.mention` / question to you | comment text has your name; triage confirms | high |
| `deadline.set` / `deadline.changed` | `task_events` kind `field` (deadline), planner diff | high |
| `deadline.approaching` (3 d, 1 d, today) / `deadline.overdue` | clock + `deadline_flag` | high → critical |
| `release.date_near` (≤ 3 d, not QA approved) | `planned_release` | high |
| `timesheet.missing` | Daily Log checks, at end of day | normal |
| `system.auth_expiring` (≤ 14 d) / `system.auth_failed` | `check_auth`, any 401/403 | critical |

### 5.3 Attention items, scoring, reminders (`attention.py`)

- **One item per task and topic.** Later events update the same item instead of adding a new one.
- **Score** = event base + modifiers: planner Now +20 · overdue +40 / due today +30 / ≤ 3 d +20 ·
  support task +15 · author is QA +15 · asks you something +20 · reopened +20.
  Bands: **≥ 70 critical**, 40–69 high, 20–39 normal, < 20 low. Rules set a floor (QA blocked is always at
  least high). Triage may move the band one step, with a reason.
- **States:** `open → seen → acked`, `snoozed(until)`, or `resolved` automatically when you comment after it,
  the stage moves on, the deadline is met, or the task closes.
- **Re-remind ladder:** critical every 30 min until acked; high at the next digest and then daily; normal and low
  in digests only. Deadlines at T-3 d, T-1 d, the morning of the day, then daily while overdue.
- **Quiet hours** are outside `TIMELINE_ACTIVE_HOURS`: no pop-ups then, and the items lead the next morning's
  digest.
- Pure functions with `now` / `today` passed in, like the rest of the code, so tests don't depend on the date.

### 5.4 Antigravity triage (`agent_triage.py`)

- Runs once per pass and **only when there are new items**, with all of them in one call (capped per call and
  per hour).
- Called through an injectable `runner` with a fixed argument list and no shell, as `release_check.py` does:
  ```bash
  agy -p "<fixed instructions + new items as quoted JSON>" \
      --output-format json --json-schema <schema> \
      --settings <locked-down settings> --sandbox --print-timeout 120s
  ```
- Locked-down settings: no terminal (overrides the global `terminalExecutionPolicy: AlwaysProceed`), no file
  writes, no MCP tools. Never `--dangerously-skip-permissions`.
- **Output (schema-checked), per item:** `category` (qa_finding | qa_approval | question_to_me |
  change_request | blocker | fyi), `band`, `one_line`, `what_to_do`.
- **Fallback:** on error, timeout or invalid JSON, send the rule-based text. An alert is never dropped or delayed
  because of triage.
- **Task text goes into this prompt** (comments are what's being classified). That differs from the workflow
  ground rule *"prompts never hold task content"*. It is safe for the same reason Create PR's "have Claude
  word it" is: the call has no tools. See decision §10.1.

### 5.5 Notifications (`notify.py`)

- `notify-send` through a fixed argument list. Critical items use `--urgency=critical` (they stay on screen),
  with an *Open in Timeline* action.
- **Digests** at 09:30 / 13:00 / 17:00 / 18:30 (configurable). Saved to `timeline/digests/<date>-<slot>.md`
  (gitignored with `timeline/`), with a notification that opens the Attention page.
- **Examples:**
  - `🆕 #6412 is new for you · HIGH · due Fri 2 Jan (3 d) · Estimate pending — "Add VAT split to Z-report"`
  - `🔴 QA finding on #4214 — Kari (QA): invoice reference empty on credit notes → reply or fix needed`
  - `✅ #6395 QA approved — next: PROD PR before release 05.01`
  - `💬 #4214: Per replied to you and asks whether the fix covers old invoices`
  - `⏰ #6395 is due tomorrow and still in Development`

### 5.6 Inbox: Desk page, endpoints, MCP tools

- **Attention page** (or a block at the top of Today): open items by band, with ack / snooze / open-task buttons.
  Uses `textContent` only, like every page.
- **Endpoints:** `GET /api/attention`, `POST /api/attention/{id}/ack`, `POST /api/attention/{id}/snooze`. The
  POSTs require the `X-Timeline-Desk: 1` header (existing rule). They change only our database, never
  Timeline.
- **MCP tools** in `server.py`, through `_run_client`: `get_attention_inbox(band?, state?)`,
  `ack_attention_item(id)`, `snooze_attention_item(id, until)`, `catch_up(issue)` (everything stored since
  you last acked that task). They always open the Desk's database at the repo root, whatever the client's cwd is
  (§4).
- **Help page:** add the page to `web/help.js` and `PAGE_SOURCES`. Add the new intervals to `SCHEDULE`, so
  `/api/about` shows them (existing rule).

### 5.7 Antigravity plugin

A `.agy-plugin/` wrapper next to `gemini-extension.json`, `.codex-plugin/` and `.cursor-plugin/` (checked with
`agy plugin validate`), carrying the MCP server and skills `attention-inbox` ("what needs me?") and
`catch-up <issue>`, next to the existing `my-day`. You then ask in Antigravity: "what needs my attention?",
"snooze 6395 until Monday", "catch me up on 4214".

### 5.8 Storage: schema 25 in `_open_planner_db`

- `attention_items`: id, issue, topic, band, score, title, summary, what_to_do, category, state, snooze_until,
  created_at, updated_at, resolved_reason, last_notified_at, notify_count, dedupe keys.
- `attention_notifications`: item, channel, sent_at, ok.
- `attention_cursors`: name → last processed rowid, snapshot id or time.
- `watchlist.source`: `manual` / `workflow` / `auto`. Existing rows become `manual`, or `workflow` when the task
  has a workflow.

### 5.9 Files

| File | Change |
|---|---|
| `backend/attention.py` (new) | detect, score, resolve, ladder, digests (pure functions) |
| `backend/agent_triage.py` (new) | agy call, schema, fallback, injectable runner |
| `backend/notify.py` (new) | notify-send, digest files, injectable runner |
| `backend/panteon_client.py` | schema 25 |
| `backend/task_events.py` | auto-watch, `source`, tier selection |
| `backend/dashboard.py` | scheduler hook after each heartbeat or full check; endpoints; `SCHEDULE` |
| `backend/timeline_socket.py` | pass `taskId` with the wake |
| `backend/server.py` | inbox MCP tools |
| `web/app.js`, `web/help.js` | Attention page, `PAGE_SOURCES`, Help text |
| `tests/test_attention.py`, `test_agent_triage.py`, `test_notify.py` | no network; `now` passed in |
| `.env.example`, `README.md`, `CLAUDE.md` | new settings and a paragraph per new module |

### 5.10 Settings

Env vars, in the existing `TIMELINE_*` style:

- `TIMELINE_ATTENTION=1`: **off by default**, so colleagues who install the plugin get no notifications.
- `TIMELINE_NOTIFY=desktop|off`
- `TIMELINE_TRIAGE=agy|off`
- `TIMELINE_DIGEST_TIMES=09:30,13:00,17:00,18:30`
- `TIMELINE_WATCH_BUDGET`

In `timeline-desk.json`, an `"attention"` block: `qa_people` (names), band thresholds, per-event on/off.

## 6. Read-only guarantees, checked rather than just promised

1. The attention code makes **no Timeline call of its own**. It reads only what the scheduler already stored,
   and the scheduler only reads (GET plus the `subscribed_by` list query). A test asserts that `attention.py`,
   `agent_triage.py` and `notify.py` never import `requests`.
2. agy runs with no tools, no terminal and no writes, from the repo root, never from a work repo.
3. No `git` or `gh` in Phase 1. From Phase 2, only reading commands through the existing `runner` pattern.
4. The request log can be audited: only the methods and paths already used by the Desk.

## 7. What you can do right now, without new code

- In Claude or Antigravity, once agy is fixed: `get_my_day(save=false)`, `get_task_statuses`,
  `get_task_conversation`, or the existing `my-day` skill.
- Quick win (planner only): a systemd user timer at 09:30 / 13:00 / 17:00 runs the `my-day` brief through
  `agy -p` and shows it with `notify-send`. It doesn't see comments, QA results or non-planner tasks;
  Phase 1 closes those gaps.

## 8. Phases

### Phase 0: checks and fixes (½–1 day)

1. ✅ (2026-12-26) Fixed agy's MCP entry to point at `backend/server.py`, with no env var (see §4 for why not
   `PANTEON_TIMELINE_DIR`):
   ```bash
   agy mcp add timeline /home/deep.panara@hs.local/projects/important/timeline-mcp/.venv/bin/python /home/deep.panara@hs.local/projects/important/timeline-mcp/backend/server.py
   ```
2. Count your subscribed tasks (`my_subscribed_issues`). That gives the auto-watch request budget.
3. From `task_events`, list comment and status authors, to name the QA people and check `me` matching.
4. Socket: does `newComment` fire for all tasks or only yours? Compare its times with stored `comment`
   events; payload logging stays off, because `token` may be a credential.
5. Check whether Timeline has a **notifications endpoint** (the bell: "added you", "mentioned you"). If it
   exists, it becomes the main source for `task.new_for_me` and mentions.
6. Headless agy test with the locked-down settings: JSON comes back, and a blocked action fails closed and
   doesn't hang. Check time and quota with `agy usage`.

**Exit:** findings appended to this file; the event list and budget fixed.

### Phase 1: "See and remember" (roughly 3–4 days), read only

Auto-watch tiers, socket `taskId`, `attention.py`, schema 25, `notify.py`, digests, ack / snooze /
auto-resolve, Attention page, endpoints, MCP tools, agy triage with fallback, Help page, tests.

**Exit criteria:**
- Within one heartbeat (≤ 3 min in active hours) of a new comment, stage change or QA result on a subscribed
  task, you get a notification.
- A new subscribed task arrives as "new for you" with priority, deadline and stage.
- Every open item is in each digest until it is acked or resolved.
- The request log shows only the calls the Desk already makes.

### Phase 2: "Understand and connect" (read only)

- Deeper triage: what is asked of you; **commitments you made** in your own comments ("I'll check tomorrow")
  become reminders.
- More sources: GitHub review requests and failed CI on your PRs; the PR guard's missing PR for QA-approved
  tickets; Coverage and Releases mismatches; Claude Meetings action items.
- Prepared context: for a new task, fetch `task.md` into `timeline/<id>/`, ready when you start.

### Phase 3: "Prepare drafts" (optional, only when you ask)

Draft a reply to a QA finding or question, a timesheet plan, an estimate or a release-note entry. Each is ready
to copy; nothing is posted. Kept on request only, so it doesn't repeat the removed "Draft a reply" step.

### Phase 4: "Act with one click" (later; each action approved by you)

Post a reply, start a workflow, create a PR. Every write path is added separately, behind your click.

### Phase 5: "Autopilot for low-risk work" (later)

Auto-ack noise, weekly review, and only actions you have approved many times.

## 9. Risks

| Risk | Handling |
|---|---|
| More Timeline calls from auto-watching (the logs already show 85,340 timeline calls and 41,257 taskbyissue calls since 28 Oct) | Tiers, budget per heartbeat, socket-targeted syncs, `_pace` |
| Notification fatigue | Bands, one item per task and topic, quiet hours, digests for normal and low |
| agy slow, failing or out of quota | Only for new items, batched and capped; rule-based fallback |
| Prompt injection via comment text | Triage has no tools; items are passed as quoted data; rules set the urgency floor |
| Token expiry | Alert at 14 days and on any 401/403 |
| Laptop asleep | On wake, the scheduler's full check plus id-based event copy; nothing is skipped |
| Colleagues get surprise notifications | `TIMELINE_ATTENTION` is off by default |

## 10. Decisions needed

1. **Triage prompt with task text:** accept it, given no tools (as with Create PR)? Otherwise triage only sees
   event types and titles, and comment classification is off.
2. **Auto-watch scope:** all subscribed tasks, or only planner tasks plus tasks with activity in the last N days?
3. **Phone alerts:** desktop only (default), or also a phone channel? A phone channel sends task text off this
   machine.
4. **QA people:** who counts as QA?
5. **Digest times:** 09:30 / 13:00 / 17:00 / 18:30, or different?
6. **Quick win (§7):** set it up now, while Phase 1 is built?
