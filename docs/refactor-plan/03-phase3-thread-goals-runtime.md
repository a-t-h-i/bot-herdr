# Phase 3: one WorkThread engine for Tasks and Goals

Goal: Tasks and Goals are the same record and the same lead lifecycle; Goals add milestones, wake
triggers, cycle checkpoints, circuit breakers and heartbeat states. Plans become the `planning`
stage of a Task (decision #1). Engine only; the pages come in Phase 4.

Branch: `refactor/phase-3-workthread-goals`. One PR (split at **Split point** if it grows past
~2,500 changed lines).

Read first: [00-audit.md](00-audit.md) section 5.4, and Phase 2 (this phase builds on its leads,
handovers, resolution gate and ship queue).

Decisions used: #1 (Plans into Tasks), #2 (finite + perpetual Goals, per-milestone ship).

---

## 3.1 The WorkThread record

Keep the store where it is (`.bot-herdr/tasks/<id>/task.json`, `engine/lib/tasks.mjs`), so nothing
on disk moves. Add fields; old records read with defaults.

```json
{
  "id": "g-20261207-k3p9",
  "kind": "goal",
  "stage": "running",
  "title": "Keep CI green",
  "request": "Watch CI and fix flaky tests.",
  "status": "active",
  "lead": { "name": "lead-k3p9", "address": "t7q", "at": "…" },
  "git": { "mode": "worktree", "branch": "bh/keep-ci-green", "path": "…", "base": "…" },
  "steps": [],
  "goal": {
    "type": "perpetual",
    "milestones": [
      { "n": 1, "title": "Find the three flakiest tests", "status": "shipped", "doneWhen": ["…"], "shippedAt": "…" },
      { "n": 2, "title": "Fix test/route.test.mjs timing", "status": "active", "doneWhen": ["…"] }
    ],
    "trigger": { "kind": "interval", "every": "2h", "events": [] },
    "limits": { "maxDailyUsd": 5, "maxSpendUsd": 0, "maxConsecutiveFailures": 3, "pauseOnAmbiguity": true },
    "state": "sleeping",
    "nextWakeAt": "2026-12-07T13:00:00.000Z",
    "cycle": 7,
    "consecutiveFailures": 0,
    "verify": null,
    "lastCycle": { "n": 7, "at": "…", "result": "progress", "hypothesis": "…", "spendUsd": 0.42 }
  }
}
```

Field rules:

- `kind`: `"task" | "goal"`. Default `"task"`. A record with the old `mode: "goal"` reads as
  `kind: "goal"`, `goal.type: "finite"`, `goal.verify` = the old frozen-contract block (see 3.7).
- `stage` (Task): `"planning" | "running" | "review" | "shipping" | "done"`. A Task made from
  `bh task new --plan-first` starts in `planning`; otherwise `running`. `review` = resolved and in the
  ship queue; `shipping` while `bh ship` runs.
- `stage` (Goal): mirrors `goal.state` for list sorting.
- Ids: new Goals get `g-` ids (`newId("g")`); Tasks keep `t-`. Every place that tests
  `/^t-\d{8}-\w+$/` (`bh.mjs` lines 623, 895, 1045) changes to `/^[tg]-\d{8}-\w+$/`.
- `goal.state`: `"running" | "sleeping" | "needsYou" | "budgetCap" | "paused" | "resolved" | "archived"`.

Module: new `engine/lib/workthread.mjs` holding the shared lifecycle so Tasks and Goals call the
same functions:

```js
export function createThread(root, { kind, request, title, plan = null, goal = null, from = null })
export function startLead(root, thread, { handoverKind = "kickoff" })   // Phase 2 lead start, moved here
export function stopLead(root, thread)                                   // hc kill + hc rm, clears thread.lead
export function rotateLead(root, thread, { kind = "rotation" })          // stopLead, buildHandover, startLead
export function threadState(thread)                                      // replaces thread.mjs taskState for both kinds
```

`engine/lib/thread.mjs` `taskState()` and `goalRow()` call `threadState()`. `listThreads()` returns
`kind` and, for goals, `heartbeat` (3.6).

## 3.2 Plans as the `planning` stage (decision #1)

Today a plan is its own record (`.bot-herdr/plans/<id>/`, `engine/lib/plans.mjs`) that becomes a
task with `bh plan task`. Change:

1. `bh plan new "<idea>"` creates a **Task** with `stage: "planning"` and `plan: <plan id>`, then the
   plan record as today (the plan record keeps the draft, line comments, seats and questions).
   The Task thread is the one you open; the plan is its Plan tab.
2. `bh plan task <id>` no longer creates a second task: it moves the linked task from `planning` to
   `running` and starts its lead with a kickoff handover that includes the plan's `## Steps`.
   `--as goal` converts the record to `kind: "goal"` (3.3) instead of `mode: "goal"`.
3. Existing plans with no task: a one-time migration (`migratePlans(root)` in `workthread.mjs`, run
   by `bh nav` and `bh thread list` once per project, guarded by `.bot-herdr/migrations.json`)
   creates a `planning` Task for each plan that is not archived and has no task.
4. `thread.mjs` `planRow()` / `showPlan()` are kept for reading the plan inside the task; plans no
   longer appear as their own rows in `listThreads()`.

Tests: `test/plans-page.test.mjs` and `test/task-plan-delete.test.mjs` updated; new case in
`test/thread-model.test.mjs`: after `bh plan new`, `bh thread list` has one row of kind task, stage
planning, and no plan row.

## 3.3 `bh goal new` and the goal commands

```
bh goal new "<objective>" --title T
           [--finite | --perpetual]                      (default: --finite)
           [--milestone "<title> :: <done when>"]…       (finite goals need at least one)
           [--every 30m|2h|1d | --continuous | --on git-push,test-fail,issue-new]
           [--max-daily-usd 5] [--max-spend-usd 0] [--max-failures 3] [--no-pause-on-ambiguity]
           [--verify-criteria <file>]                    (optional: the old frozen DONE contract)
bh goal list [--json]
bh goal show <id> [--json]
bh goal milestone <id> add "<title> :: <done when>" | ready <n> | skip <n> --reason R
bh goal checkpoint <id> --result progress|no-progress|failed|blocked --next "<hypothesis>" [--summary-file F]
bh goal wake <id> [--reason R]          (the user, or the scheduler, wakes it now)
bh goal pause|resume|archive <id> [--reason R]
```

Keep the existing `bh goal status|verify|log|progress|propose-amend|approve-amend|reject-amend`
working for goals that have `goal.verify` set (3.7).

Defaults: `trigger` = `interval 2h` for perpetual, `continuous` for finite. `maxDailyUsd` = 5.
`maxSpendUsd` = 15 for finite (today's `DEFAULT_MAX_SPEND_USD`), 0 (no total cap) for perpetual.
`maxConsecutiveFailures` = 3. `pauseOnAmbiguity` = true. Git isolation is required (as today).

`bh goal new` = `createThread(kind "goal")` + workspace + `startLead(kickoff)`.

## 3.4 Milestones and per-milestone ship (decision #2)

- The goal lead works one milestone at a time (`status: active`).
- When a milestone's `doneWhen` holds, the lead runs
  `bh goal milestone <id> ready <n> --summary-file resolution.md`. This runs the **same resolution
  gate** as `bh task resolve` (Phase 2 2.7, checks 2-5; check 1 becomes "this milestone's steps are
  done") and adds a ship-queue item with `kind: "goal"`, `milestone: n`.
- `bh ship <goal id>` (Phase 2 2.8) with a milestone item: merges and pushes as for a task, but in
  step 8 it does **not** remove the goal's worktree or branch and does not kill the lead. Instead it
  fast-forwards the goal branch to the new `main` in the goal worktree (`git merge --ff-only main`;
  if not possible, `git merge main` and a board note) and marks the milestone `shipped`.
- **Finite**: when the last milestone is shipped, the goal becomes `resolved`, the lead is stopped
  and the worktree and branch are cleaned up as for a task.
- **Perpetual**: never resolves by itself. `bh goal archive` stops it (lead stopped, worktree and
  branch removed, rollback ref kept).

Tests: `test/goal-milestones.test.mjs` (new): finite with two milestones resolves only after the
second ships; perpetual stays `sleeping` after a ship; a milestone ship keeps the worktree and
fast-forwards the branch.

## 3.5 Wake scheduler (plain Node, never a looping model)

New `engine/lib/scheduler.mjs` and `bh wake run` (a long-running Node process, no model inside).

Start and single instance:

- The mod starts it once per app start: `chat.js` init (or `main.js` once) checks for a live
  terminal labelled `bot-herdr.role=wake`; if none, runs
  `hc run --bg --name bh-wake -- node <bh> wake run` and labels it.
- `bh wake run` takes `DATA/wake.lock` (pid + start time; a dead pid is stale and replaced). A second
  copy exits at once with "already running (pid N)".
- Projects: `DATA/projects.json` lists project roots; `createThread()` adds its root.

Loop (every 30 s, `setInterval`, unref'd timers off):

1. For each project, list goals with `goal.state` in `running`, `sleeping`.
2. **Due?**
   - `continuous`: due when the lead is gone or idle and the last checkpoint result was not
     `blocked`.
   - `interval`: due when `now >= nextWakeAt`.
   - `event`: due when a new event for this project is in `DATA/events/` (below) and the goal lists
     that event kind.
3. **Breakers first** (3.6). A tripped breaker sets the state and does not wake.
4. **Wake**: if the lead terminal is alive and idle (herdr agent status `idle`), `hc send <address>
   "[wake cycle <n+1>] <reason>"`. If it is alive and working, skip (it will checkpoint). If it is
   gone, `startLead(root, goal, { handoverKind: "cycle" })` with the cycle handover (Phase 2 2.3) as
   its first message. Set `goal.state = "running"`, `cycle += 1`.

Event sources (each writes `DATA/events/<project hash>/<at>-<kind>.json` `{ kind, at, detail }`):

- `git-push`: the scheduler runs `git ls-remote <remote> <main branch>` every 10 minutes per project
  that has an event goal, and records a change of the hash. `bh ship` also writes one after its push.
- `test-fail`: `bh check` writes one when it fails on the main checkout (not in a thread worktree),
  and `bh ship` writes one when its post-merge check fails.
- `issue-new`: every 15 minutes, `engine/lib/github.mjs` `fetchIssues` (already used by
  `bh issues fetch`) for projects with a linked repo; a new open issue number writes one.
- Events older than 7 days are deleted by the scheduler.

The scheduler never calls a model. All waking is `hc send` or `hc run`.

Remove from `agent.mjs`: `maybeContinueGoal`, `scheduleGoalWait`, `ensureGoalClaim`,
`releaseGoalDriver`, `goalWaitTimer` (lines ~700-830). The Main Orchestrator no longer drives goals.
Keep `G.next()` / `buildRoundPrompt()` for verify-type goals: the goal **lead** calls them through
`bh goal verify` inside its cycle.

Goal claims are already one file per goal (`goal.mjs` `goalClaimFile`, line 508). Move the
`acquireGoalClaim` / `releaseGoalClaim` calls from `agent.mjs` into the lead's `bh goal verify` and
`bh goal checkpoint` so only that goal's lead holds its claim. `activeGoalClaim(root)` (line 521)
answers "is any goal being driven"; grep its callers before changing it and keep any use that
blocks `bh improve apply` while a goal runs.

Tests: `test/scheduler.test.mjs` (new), with a fake clock and a stub `hc`: interval goal wakes at
`nextWakeAt` and not before; continuous goal re-wakes after a checkpoint; event goal wakes on a new
event file only once; a second `bh wake run` exits; a gone lead is restarted with a cycle handover.

## 3.6 Cycles, checkpoints, breakers, heartbeat

### Cycle end and rotation

- A cycle ends when the lead runs `bh goal checkpoint <id> --result … --next "…"`. The command:
  1. records `lastCycle` and appends it to `.bot-herdr/tasks/<id>/cycles.jsonl`;
  2. writes the cycle handover (`buildHandover(kind "cycle")`, with `## Milestones` and the `--next`
     hypothesis) to `.bot-herdr/threads/<id>/handover-<cycle>.md`;
  3. updates `consecutiveFailures` (+1 on `failed` or `no-progress`, reset to 0 on `progress`);
  4. sets `goal.state = "sleeping"` and `nextWakeAt` (interval) or leaves it for the scheduler
     (continuous / event);
  5. calls `stopLead()` so the next cycle starts in a fresh session (clean rotation). The lead's
     brief says the checkpoint is its last command of the cycle.
- **Context rotation at 60-70%**: `agent.mjs`, after each turn of a `sub` lead, computes
  `used = turn input tokens / contextWindow(model)`. `contextWindow` comes from a new
  `engine/context-windows.json` (model id prefix → tokens, e.g. `"claude-": 200000`,
  `"gpt-5": 400000`, fallback 128000) that the user can edit. When `used >= 0.65`:
  - Goal lead: enqueue "Context is 65% full: finish this step, then run bh goal checkpoint." once.
  - Task lead: `rotateLead(kind "rotation")` at the end of the turn (handover, fresh session, same
    terminal name).

### Hard circuit breakers (checked by the scheduler before every wake, and by `bh spawn`)

| Breaker | Rule | State set | Clears when |
|---------|------|-----------|-------------|
| Daily spend | sum of today's usage records with `thread = <id>` ≥ `maxDailyUsd` | `budgetCap` | next local midnight (scheduler resets to `sleeping`) or the user raises the limit |
| Total spend | total usage ≥ `maxSpendUsd` (when > 0) | `budgetCap` | the user raises the limit |
| Failures | `consecutiveFailures` ≥ `maxConsecutiveFailures` | `paused` (reason "3 failed cycles in a row") | `bh goal resume` (resets the count) |
| Ambiguity | the lead ran `bh ask --thread <id>` and it is unanswered, with `pauseOnAmbiguity` | `needsYou` | the answer arrives (`bh answer` wakes the goal) |

`bh spawn --task <goal id>` checks the daily and total caps too (extend `guardSpawn()`), so a cycle
cannot overspend mid-way.

### Heartbeat

`threadState()` for goals returns `heartbeat`:

| State | Text in the Goals list |
|-------|------------------------|
| running | `Running · cycle 7` |
| sleeping | `Sleeping · next in 42m` (interval), `Sleeping · waiting for git push` (event), `Sleeping` (continuous between cycles) |
| needsYou | `Needs you` |
| budgetCap | `Budget cap · $5.00 today` |
| paused | `Paused · 3 failed cycles` (the reason) |
| resolved | `Resolved` |

`bh nav` (Phase 1) counts `goals.running`, `goals.sleeping`, `goals.needsYou` (includes
`budgetCap` and `paused`-by-breaker so the sidebar badge shows).

Tests: `test/goal-breakers.test.mjs` (new): each breaker trips and clears as in the table;
`test/goal-checkpoint.test.mjs` (new): checkpoint writes handover and cycles.jsonl, updates the
failure count, stops the lead.

**Split point**: 3.1-3.4 as PR 3a; 3.5-3.7 as PR 3b.

## 3.7 Old goal tasks and the verification loop

- Records with `mode: "goal"`: read as `kind: "goal"`, `type: "finite"`, one milestone
  "Pass all DONE criteria" whose `doneWhen` is "bh goal verify passes", and `goal.verify` = the old
  contract fields (`criteria`, `iteration`, `maxSpendUsd`, `status`). No file is rewritten until the
  record is next saved.
- `bh goal verify` keeps working and, when all criteria pass, marks that milestone `ready` through
  the resolution gate.
- `goal.mjs` loses the driver parts only; contract, audit, ratchet and amendments stay.
- Update `test/goal.test.mjs`, `goal-loop`, `goal-safety`, `goal-contracts`, `goal-qa-adversarial`
  to the new driver (the lead calls `bh goal verify`; no Orchestrator loop). Do not weaken any
  anti-tamper assertion.

## Done when

- `bh goal new … --perpetual --every 2h` creates a goal, starts its lead, and after a checkpoint
  the scheduler wakes it again two hours later with a fresh session and a cycle handover.
- Two goals and two tasks can run at once.
- A finite goal ships each milestone and resolves after the last; a perpetual one keeps going.
- Each breaker trips and shows the right heartbeat.
- `bh plan new` makes a `planning` Task; there are no separate plan rows.
- `npm test` passes, including the updated goal suites.
