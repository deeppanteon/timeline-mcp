---
name: timeline-intake
description: Register a new Duell timeline task and produce its initial analysis, for work in duell-admin (the new project), duell-pos (the legacy project) or both. Creates timeline/{task-id}/task.md, analysis.md, and progress.md from the timeline MCP or the user's description, with impact analysis, DB change analysis and references to the other project. Estimating is left to timeline-estimate. Use when Claude is asked to start/register/create a new task, run intake, analyze a ticket before work begins, or set up a timeline folder. Fires once per task — for logging work or reporting status afterwards use `timeline-progress`.
argument-hint: <task-id>
---

# Timeline Intake

**Announce this skill.** The first line of your reply must be:

`🧩 Skill: timeline-intake`

followed by a blank line. If you use more than one skill in a reply, add one such line per skill, in the order you used them. Never write this line for a skill you did not actually load.

Phase 1 of the timeline lifecycle: `timeline-intake` -> `timeline-progress` (repeats) -> `timeline-release` (repeats).

Create the task record and its analysis. Do not implement code, and do not create `release-note.md` or `qa-plan.md`.

Create only these files:

```text
timeline/{task-id}/task.md
timeline/{task-id}/analysis.md
timeline/{task-id}/progress.md
```

Ask for a task ID when missing. Never guess a task ID.

If `timeline/{task-id}/analysis.md` already exists, intake has already run: stop and say so — hand off to `timeline-progress` rather than overwriting an in-flight task's files.

A folder without `analysis.md` has not been through intake — a task fetch (the timeline MCP, the dashboard, `my-day`) or `task-spec` may have left `task.md` or `spec.md` there. Carry on: the fetch below refreshes `task.md`, read an existing `spec.md` as input for `analysis.md` and leave it in place, and never overwrite an existing `progress.md`.

## Input

If the timeline MCP is connected, fetch the task with `mcp__timeline-mcp__get_task_conversation` — it produces `timeline/{task-id}/task.md`. Verify the file exists afterwards and do not overwrite an MCP-fetched `task.md` with the template below.

Otherwise extract from the user message:

- Task ID: numeric or alphanumeric, such as `5384` or `DUEL-291`.
- Title: short feature or bug title.
- Description: full requirement text after the title.

If any field is missing, ask before proceeding.

## Repositories

A task's code is in **duell-admin** (the new project: Symfony 8, PHP 8.5), **duell-pos** (the legacy project: Symfony 2.8, PHP 5.6), or **both**. They are sibling checkouts (`../duell-pos` from duell-admin, `../duell-admin` from duell-pos) and share the same databases (`kasse_admin` and the tenant `kasse_client_*` DBs).

Decide which before researching, in this order:

1. The repos the user, or the Timeline desk's prompt, names for the task.
2. Where the code the task describes lives: search both checkouts for the module, screen, command or API it names. Legacy-only areas (the POS app, AngularJS screens, old crons, the old API) mean duell-pos; a module already migrated means duell-admin; a fix to a ported module often needs both.
3. The checkout you are in. Tell them apart by layout: duell-admin has `backoffice/`, `shared/`, `api/`, `cron/`; duell-pos has `app/console` and `src/*Bundle/`.

Say which you picked in one line, and why, when it was not named. The docs go in `timeline/{task-id}/` of the checkout you run in; never write a second copy in the other repo.

## Research

Before writing `analysis.md`, search the code of the task's repo(s) with 2-3 representative keywords from the title and description.

**duell-admin:**

- `backoffice/src/Controller/` (route attributes on the controllers)
- `shared/src/` — services, `shared/src/Repository/`, `shared/src/Entity/{Client,Admin}/`
- `backoffice/assets/js/`, `backoffice/templates/`
- `api/src/`, `cron/src/Command/`, `cron/migrations/`

**duell-pos:**

- `src/{AdminBundle,ClientBundle,PosBundle,KasseBundle,ApiBundle}/Controller/`
- `src/{ClientBundle,AdminBundle}/Entity/` (Doctrine annotations) and `src/*Bundle/Repository/`
- `src/*Bundle/Resources/views/` (Twig), `src/{PosBundle,AdminBundle}/Resources/public/js/{controller,service,directive}/` (AngularJS), `src/ClientBundle/Resources/public/`
- `src/{ClientBundle,KasseBundle}/Command/` (crons and console commands), `src/ApiBundle/`
- `app/config/` (`routing.yml`, `config.yml`, `services.yml`) and `app/Resources/translations/messages.{en,no}.xliff`

Also look at the other project when it holds a counterpart: for duell-admin work, the legacy code it ports or mirrors; for duell-pos work, whether duell-admin already has the module (and whether the same fix is needed there). Read the most relevant controller, entity, repository, template, JS, or command files found. Base analysis on actual code, not assumptions.

For the **DB Change Analysis** section specifically, check the live database with the `db-access` skill before declaring a table, column, or index "new" — it owns DB credentials and the tenant→DB registry, for both repos. Something already present on some tenants is a partial migration, not a fresh schema change, and that distinction changes both the plan and the estimate. duell-admin ships schema changes as migrations in `cron/migrations/`; duell-pos has none: its schema changes are SQL from `php5.6 app/console doctrine:schema:update --dump-sql --em=client` (or `--em=admin`), applied by hand.

## Estimation

Intake does not estimate. `timeline-estimate` owns every number — it classifies the work type, sizes against the closest analog, and splits manual vs AI-assisted hours. Intake has none of that method, so a table of hours written here would be invented.

Leave `analysis.md`'s Time Analysis section as the not-estimated stub below. When the user wants a number, they run `timeline-estimate {task-id}`, which writes `timeline/{task-id}/estimate.md` and points this section at it.

**Never invoke `timeline-estimate` from intake.** The dependency runs one way only: `timeline-estimate` calls intake when a task has no `analysis.md`. Calling back would loop.

## task.md (only when not fetched via MCP)

```markdown
# Task {task-id}: {Title}

**ID:** {task-id}
**Title:** {Title}
**Date Created:** {today YYYY-MM-DD}
**Status:** In Analysis

## Description

{Full description exactly as user provided}

## Acceptance Criteria

{Derived from description. Mark inferred items with `[inferred]`.}

## Open Questions

{Ambiguities needing clarification, or "None."}
```

`Status` moves through `In Analysis` -> `In Progress` -> `Ready for QA` -> `In QA` -> `Ready for Prod` -> `Live`, with `Reopened` when a released task comes back. Intake sets `In Analysis` and never advances it — `timeline-progress` owns every later transition.

## progress.md

Create the skeleton only. `timeline-progress` appends work-log rows; `timeline-release` appends release rows.

```markdown
# Progress Log - Task {task-id}

## Work Log

_Appended by `timeline-progress`. Phase is one of: dev, qa-fix, prod-fix._

| # | Date | Phase | What was done | Files changed |
|---|------|-------|---------------|---------------|

## Releases

_Appended by `timeline-release`. "Covers entries" scopes each release note._

| Release | Target | Date | Covers entries |
|---------|--------|------|----------------|

## Changes Made

_File edits, migrations, config changes._

## Blockers

_None._
```

The numbered `#` column is what makes incremental release notes possible: each release records the last work-log entry it covered, so the next release note describes only what came after it. Never renumber existing rows.

## analysis.md

```markdown
# Analysis - Task {task-id}: {Title}

**Analyzed:** {today YYYY-MM-DD}
**Repositories:** {duell-admin | duell-pos | duell-admin + duell-pos}

_With both repositories, start every item below with the repo it is in, e.g. `duell-pos: src/ClientBundle/Controller/ReportController.php`._

---

## Impact Analysis

### Backend - Controllers
{Controllers needing new actions or modification. Include paths and route notes.}

### Backend - Services / Repositories
{Shared services and repositories affected.}

### Backend - Entities
{Entities read or written. Note new fields/entities if likely.}

### Frontend - JS
{duell-admin: JS entry files in backoffice/assets/js. duell-pos: AngularJS controllers, services and directives under src/*Bundle/Resources/public/js.}

### Frontend - Templates
{Twig templates affected.}

### Routes
{New or changed routes: duell-admin route attributes (with expose flag needs); duell-pos app/config/routing.yml and the bundle's routing.}

### Translations
{Likely translation keys.}

---

## DB Change Analysis

### New Tables
{Likely tables, schema sketch, nullable/FK notes, or None.}

### Column Additions
{Likely columns, types, or None.}

### Migrations
{duell-admin: expected migration count/location in cron/migrations. duell-pos: no migrations; the schema-update SQL to record and run by hand. Or None.}

### Index / Constraint Changes
{Indexes, unique constraints, FKs, or None.}

---

## Time Analysis

_Not estimated. Run `timeline-estimate {task-id}`: it writes estimate.md next to this file._

### Risk Factors
{Estimate risks.}

### Dependencies
{Dependencies or None.}

---

## Legacy Reference

{duell-admin task: the matching legacy (duell-pos) paths, or "No direct legacy equivalent found - implement from description only."
duell-pos task: whether duell-admin already has this module, and whether the change is needed there too, or "Legacy only - no duell-admin counterpart."}

---

## Recommended Implementation Order

1. {step}
2. {step}
3. {step}

_This order minimizes blocked work and allows incremental testing._
```

`timeline-progress` keeps this file current when scope changes during the task — it is a living document, not a snapshot.

## Output

After writing files, print:

```text
Task {task-id} registered -> timeline/{task-id}/

FILES CREATED:
  timeline/{task-id}/task.md
  timeline/{task-id}/analysis.md
  timeline/{task-id}/progress.md

IMPACT ANALYSIS
{summary from analysis.md}

DB CHANGE ANALYSIS
{summary from analysis.md}

REPOSITORIES
{duell-admin | duell-pos | both, and why}

OPEN QUESTIONS
{from task.md}

NEXT: timeline-progress {task-id}
```

## Constraints

- Do not implement code.
- Do not create `release-note.md` or `qa-plan.md`.
- Do not overwrite a task that already has `analysis.md`, or an existing `progress.md`.
- Do not invent acceptance criteria the description does not support — mark derived ones `[inferred]`.
- Do not declare a schema change "new" without checking the live DB via `db-access`.
- Do not create a branch or switch branches; intake only writes `timeline/{task-id}/`.
- In duell-pos, follow its `CLAUDE.md` / `AGENTS.md`: `php5.6` for every console command, never bare `php`.
