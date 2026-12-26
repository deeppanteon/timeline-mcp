# Attention agent — not covered yet

_A backlog of situations the attention agent does **not** handle after Phase 1, kept here so we can plan them
when they're needed. Started 2026-12-26. The plan itself is `docs/attention-agent-plan.md`._

Columns: **Why** it isn't covered · **Needs** what it would take · **When** the earliest phase it fits
(— means it depends on Timeline or something outside our control) · **Priority** (you decide: H / M / L).

## A. Timeline: things we can't see or don't watch

| # | Situation | Why | Needs | When | Priority |
|---|---|---|---|---|---|
| A1 | **Who** added you as a subscriber | Timeline records no subscriber-change event; we only see the task appear in your list (plus its creator) | Timeline logging it, or per-task subscriber snapshots compared over time (still no "who") | — | |
| A2 | Changes on tasks you're neither subscribed to nor have in your planner (mentions excepted, see the plan) | Not in your lists, so they're not watched | Watch them by hand, or a rule like "tasks I commented on in the last N days" | 2 | |
| A3 | Projects not in `timeline-desk.json` (only duell-admin, id 16, is set up) | Only configured projects are read | Add the project (e.g. where duell-pos tasks live) to `timeline-desk.json` | 1 (config only) | |
| A4 | Timeline's "assign status" (`/api/project/change-task-assign-status` exists in the web app) | Not checked whether "assigned" differs from "subscribed" | A read-only probe of a task's assign fields | 2 | |
| A5 | Status changes the moment they happen | Timeline pushes only `newComment`; status is polled | Timeline pushing status events | — (today 3 / 15 / 60 min by tier) | |
| A6 | Edited comments | An edit keeps the same event id, so it looks unchanged | Store a hash of each comment's text and re-check hot tasks | 2 | |
| A7 | Deleted comments | Our copy keeps them | Compare stored ids with Timeline's list on each sync | 2 | |
| A8 | What an image or attachment in a comment shows | Only linked | The agent reading images (more cost, privacy) | 3 | |
| A9 | Priority order changes inside the same planner period | Deliberately not a change (existing rule) | A rule for "moved to the top of Now" | 2 | |
| A10 | Timeline's own e-mail notifications | Not read | Mail access (outside this project) | — | |
| A11 | Timeline posting to Slack channels (`/api/project/slack-channels` exists) | Slack isn't read | Slack access | — | |

## B. Delivery: when and where you're told

| # | Situation | Why | Needs | When | Priority |
|---|---|---|---|---|---|
| B1 | Alerts on your phone | Desktop only; a phone channel sends task text off this machine | A channel you approve (ntfy self-hosted, Slack DM, Telegram, agy remote-control) | 2 | |
| B2 | Alerts while the laptop is off or asleep | The Desk runs on your laptop | An always-on host (server or cloud), which moves data off this machine | — | |
| B3 | Pop-ups outside working hours (weekdays 07–19) | Quiet hours by design; changes go into the morning digest | A per-kind "break through quiet hours" setting (e.g. for SQS/cron critical) | 1b | |
| B4 | Do-not-disturb / meeting awareness | GNOME do-not-disturb may hide pop-ups | Read your calendar or DND state, hold until after the meeting | 3 | |

## C. Other sources not read yet

| # | Situation | Why | Needs | When | Priority |
|---|---|---|---|---|---|
| C1 | GitHub: review requested from you, PR comments, CI failed on your PR | Not in Phase 1 | `gh` read-only (`gh pr list`, `gh api` GET) | 2 | |
| C2 | Jira board column vs Timeline stage mismatches as alerts | Shown on pages, not alerted | Rule on the Desk's own Jira board data | 2 | |
| C3 | Meeting action items assigned to you | Not read | Claude Meetings connector | 2 | |
| C4 | Promises in your own comments ("I'll check tomorrow") | Needs the agent to pull them out | Triage extension + reminder | 2 | |
| C5 | Releases page mismatches (notes vs Timeline) as alerts | Shown on the page only | Rule on the cached Releases report | 2 | |
| C6 | **Cron jobs** (missed, failed, too long) | **Where results can be read isn't known yet** (no run log in duell-admin; jobs are scheduled outside the repo) | Your answer: where you check today (server logs, a DB table, CloudWatch, Slack, e-mail) | 1b once known | |
| C7 | SQS: message *contents* (why a message failed) | Reading messages changes their visibility; we never call `ReceiveMessage` | A read-only copy elsewhere (e.g. DLQ archived to logs) | — | |
| C8 | Other AWS signals (Lambda errors, RDS, ECS task stops, CloudWatch alarms) | Not asked for yet | Read-only CloudWatch alarms API | 2 | |
| C9 | E-mail inbox | Not read | Mail access | — | |

## D. Actions (deliberately later)

| # | Situation | Why | When |
|---|---|---|---|
| D1 | Draft a reply to a QA finding or question | Only on request, to avoid repeating the removed "Draft a reply" step | 3 |
| D2 | Draft the day's timesheet plan, an estimate or a release-note entry | Only on request | 3 |
| D3 | Post a reply, change a status, move a Jira card, open a PR | Writes; each behind your click | 4 |
| D4 | Mark noisy items done automatically, weekly review | Only for actions you approved many times | 5 |
| D5 | Redrive a DLQ, restart a stuck consumer, re-run a cron job | Writes to production systems; never automatic | — (manual) |

## F. Desk changes kept out on purpose (the agent edits no existing file)

| # | Situation | Why | When |
|---|---|---|---|
| F1 | The Desk's socket wakes its heartbeat for every company comment (~93 % not yours) | Fixing it means editing `timeline_socket.py` / `dashboard.py`; the attention service has its own filtered connection | A separate small Desk change, any time |
| F2 | Attention items inside the Desk (a tab, a "Needs you" line on Today) | Would edit `web/app.js` and `dashboard.py` | Only after the attention service has proven itself, as a separate reviewed merge |
| F3 | The Desk watching all your subscribed tasks in tiers | Would edit `task_events.py` and the scheduler; the attention service reads the unwatched ones itself (~150–200 extra reads an hour) | Together with F2, if ever |

## E. Limits that stay even after the work is done

- Status is polled, not pushed (A5): hot tasks ≤ 3 min, warm ≤ 15 min, cold ≤ 60 min.
- Coverage-based checks ("is the fix on the QA server?") only see commits that carry the ticket number in the
  branch or message and are pushed to GitHub, and the Coverage report rebuilds hourly.
- Mentions on tasks outside your lists rely on the live socket being connected.
- Everything stops while the laptop is off (B2).
