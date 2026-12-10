# bot-herdr Refactor & Goals Plan (Final)

This is the execution plan for refactoring `bot-herdr`: removing dead UI surfaces, introducing the
5-item navigation, building the 3-tier Main Orchestrator / Sub-Orchestrator / Worker engine,
upgrading handovers, enforcing Work Orders, adding the resolution + ship gate, unifying Tasks and
Goals on one `WorkThread` runtime, and shipping a single shared multiline composer with the GPUI
focus bug fixed.

Written against `main` at `6bc70ad` (2026-11-25). Line numbers were checked against that commit;
always search for the quoted symbol/code if `main` has moved.

## Execution Order

1. **Section 00 (Codebase Audit):** Current architecture and root causes. Read before any phase.

2. **Phase 1 (`refactor/phase-1-cleanup-nav`):** Untrack runtime files, delete Home / Agents + Graph /
   sidebar Threads / inline chat threads, ship 5-item sidebar + spend footer, prevent Composer ID
   collisions.

3. **Phase 2 (`refactor/phase-2-engine-core`):** Thread IDs everywhere, deduplicated conversation
   log, upgraded 2+2 handovers, validated Work Orders in `bh spawn`, Sub-Orchestrator role +
   `bh thread wake`, `bh task commit`, resolution gate, `bh ship` queue, worktree default, `bh doctor`.
   (May split into PR 2a \[2.1–2.5\] and PR 2b \[2.6–2.10\].)

4. **Phase 3 (`refactor/phase-3-workthread-goals`):** Unified `WorkThread` record for Tasks & Goals,
   Plans folded into `planning` stage, `bh goal` milestones + per-milestone ship, Node wake scheduler
   (`bh wake run`), safe cycle checkpoints / context rotation, circuit breakers, heartbeats.
   (May split into PR 3a \[3.1–3.4\] and PR 3b \[3.5–3.7\].)

5. **Phase 4 (`refactor/phase-4-ui`):** Focus owner (`focus.js`), per-thread Composer registry,
   master-detail Tasks & Goals pages, unified `ThreadPane` + thread-scoped Questions drawer, Main
   Chat launch cards + `ship.ready` badge, `/goal` routing, `Ctrl+K` quick jump, Settings additions,
   `work.js` split & deletion. (Split into PR 4a \[4.1–4.4\] and PR 4b \[4.5–4.8\].)

## Rules & Self-Modification Safety Protocol

Because `bot-herdr` may execute this plan against its own repository, these rules are mandatory:

* **NEVER run `node install.mjs` inside a task or PR.** Modifying `~/.config/herdr-app/` while the
  host `bot-herdr` session is running will corrupt the active Orchestrator/UI. Only the human user
  runs `git pull && node install.mjs --switch` on Windows after reviewing and merging a PR.

* **NEVER delete runtime files from disk in Phase 1.1.** Use `git rm -r -q --cached` only; the
  currently running `bot-herdr` session is actively writing to `.bot-herdr/tasks/`.

* **Test against the worktree's engine, not app home.** All tests and CLI checks must invoke the
  worktree's `mods/bot-herdr/engine/bh.mjs`, never `~/.config/herdr-app/mods/bot-herdr/engine/bh.mjs`.

* **One phase (or split PR) per branch.** Do not start the next phase until the previous PR is
  merged and verified.

* **Checks per phase:** `npm test` and `npx tsc -p mods/bot-herdr/jsconfig.json` must pass with zero
  errors. Keep Node 20 compatibility (do NOT use Node 22-only APIs such as `path.matchesGlob`).

* **Naming & git hygiene:** Never write the old app's name anywhere (`test/engine.test.mjs` greps for
  it). Author commits as `a-t-h-i` with the user's account email; no `Co-Authored-By` lines.

* **Security defaults:** Default access stays `standard`. Agents must retain child-spawning ability
  and accurate briefs.

* **Deletion discipline:** Whenever a step deletes a file or symbol, delete every import/reference and
  verify with `git grep -n "<name>"` before moving on.

* **Code wins on conflict:** If the repo differs from a quoted detail below, stop, log the
  discrepancy, and verify against the live code before editing.

## Locked Decisions

| \# | Decision | Used in | 
| ----- | ----- | ----- | 
| 1 | **Plans fold into Tasks** as `stage: "planning"` inside a Task Thread. Library keeps Knowledge, Learning, Scripts, Issues. | Phases 1, 3, 4 | 
| 2 | **Both finite and perpetual Goals**, with **per-milestone `ready-to-merge` shipping** through the same resolution gate + `bh ship` queue without closing the Goal. | Phase 3 | 
| 3 | **Dedicated `Sub-Orchestrator` card in Settings** defaulting to `inherit: true` ("Same as Orchestrator") until overridden. | Phases 2, 4 | 
| 4 | **Block incompatible harnesses on Orchestrator / Sub-Orchestrator on save** (when cached `bh` + `hc` probe fails); warn only for workers and in `bh doctor`. | Phases 2, 4 | 
| 5 | **`worktree` is default Git isolation** inside git repos with >= 1 commit (`--no-git` and Settings `Off` remain manual overrides). | Phases 2, 4 | 
| 6 | **Inline Slack-style chat threads are removed** in favor of Task/Goal launch cards + full Threads. | Phases 1, 4 | 
| 7 | **Agents page & Agents Graph view are removed completely.** Per-thread agents are a simple list inside each Thread; raw panes stay in `Terminals`. | Phases 1, 4 | 
| 8 | **Sub-Orchestrators stop at `Resolved`; Main Orchestrator merges and pushes** via `bh ship`. | Phases 2, 3 | 

# 00. Codebase Audit Summary

Checked against `main` at `6bc70ad`. `UI` = `mods/bot-herdr/*.js` (GPUI native JS); `engine` =
`mods/bot-herdr/engine/` (Node CLIs); `DATA` = `<app home>/data/bot-herdr/`; `.bot-herdr/` =
per-project store.

## 0.1 Cleanup Blast Radius

* **Layout (`layouts/bot-herdr.json`):** `pages` stack currently has `home`, `threads`, `agents`,
  `library`, `settings`; `stage` holds `pages` and `terminals`. `install.mjs` migrates layouts;
  `test/install.test.mjs` (lines 120–212) and `test/learning-view.test.mjs` (lines 209, 229) pin IDs.

* **Home:** `mods/bot-herdr/home.js`, `engine/lib/home.mjs`, `bh.mjs` `case "home"` (line 1067),
  `main.js` (`VIEWS.home`, `MAIN_PAGES`), `pages.js`, `sidebar.js`, `signals.js` (`HOME_NEEDS`,
  `needsYouCount`, `needsYouIds`, `withHomeCount`), `rowkeys.js`, `keymap.js`, `switch.js` `goal()`
  (line 263), `ui-audit-spec.mjs` (line 601), `test/home.test.mjs`. Keep `todaySpend()` and
  `rankNeeds()` (relocate them).

* **Agents + Graph:** `mods/bot-herdr/agents.js`, `agentsgraph.js`, `agentsgraphlayout.js`,
  `test/agents-graph.test.mjs`, `main.js` (`VIEWS.agents`, `isMainPage()` line 187), `pages.js`
  (`showAgentsTab()`, `WHERE.terminals = ["agents","terminals"]`), `sidebar.js`, `rowkeys.js`,
  `keymap.js`. Keep Settings › Agents (`settings.js`) and `signals.js` tile helpers.

* **Sidebar Threads:** `sidebar.js` lines 98–118 (`bh-side-threads`, `threadRow()`, `end()`).
  `threads.js` currently hosts both Main Chat and Task threads; Phase 1 splits `chat.js` onto its own
  page and moves `threads.js` -> `workpage.js`.

* **Inline Chat Threads (`chat.js` from `6bc70ad`):** `threadTo`, `threadBoxes`, `threadItems`,
  `kidsOpen`, `kidsHeights`, `threadMessage`, `threadReply` (line 1268), `threadKid`, `replyTo`,
  `threadBox`, `sendThread`, `feed.js` `threadFilter`/`threadMessages`, `test/feed-thread.test.mjs`.

* **Duplicate UI islands:** `work.js` (2,884 lines) duplicates Tasks, Plans, and Knowledge; both
  `threads.js` (line 72) and `library.js` (line 49) instantiate `new Work()`.

* **Runtime files tracked in git:** `.bot-herdr/tasks/` (55.8 MB), `.bot-herdr/tmp/`, `reports/`,
  `plans/`, `knowledge/archive/`, and `data/bot-herdr/` (64 files). Caused by `workspace.mjs`
  `applyRepoHistory` (`git add -f .bot-herdr`) being enabled by default.

## 0.2 GPUI Focus Bug Root Causes

1. **Feed steals focus on mouse-down:** `chat.js` line 769 binds `#bh-feed` `on_mouse_down("left")`
   to `foldBox()` -> `this.handle.focus()`. Clicks on inputs inside the feed bubble up and lose focus
   immediately.

2. **Feed is focusable:** `look.js` `foldRegion()` (line 361) gives `#bh-feed` `tab_index(0)`.

3. **Render-time and cross-view focus theft:** `chat.js` `renderFrame()` (lines 677–681) calls
   `.focus()` during render; `chat.js` init (line 246) focuses after 300ms; `pages.js` `sendFromChat()`
   calls `showPage("chat")`; `threads.js` `follow()` (lines 309–312) jumps back to Main Chat on any
   `FOCUS` stamp change.

4. **Shared composer instance:** `threads.js` renders `this.chat.composer` inside threads—sharing one
   draft, attachment list, and target across Main Chat and all threads.

5. **Duplicate GPUI IDs & keybindings:** Every `Composer` calls `cx.bind_keys([...])` (`composer.js`
   line 263) and renders hard-coded `.id("bc")`, `.id("bc-box")`, colliding when multiple composers
   are mounted in the `pages` stack.

## 0.3 Engine Isolation Gaps

* No engine-side user message log exists (`chat.js` only writes `localStorage`).

* `T.currentTask(root)` ignores `BH_TASK`, causing concurrent leads to cross-contaminate bare `bh`
  commands.

* `thread.mjs` `conversation()` merges replies by agent *name*, leaking replies across parallel
  threads that both spawn `Dev`.

* `ask.mjs` questions lack a `thread` field.

* `DATA/sessions/compact-pending.json` is a single global file overwritten by concurrent leads.

* `agent.mjs` drives Goals inside Main Orchestrator's process (`maybeContinueGoal`), limiting the
  system to one Goal at a time.

* `bh task resolve` currently resolves comments; `bh merge` merges child worktrees into the task
  worktree (keep `bh merge` for child -> task, move comment resolution to `--all-comments`, name Main
  Orchestrator's merge+push command `bh ship`).

# Phase 1: Cleanup & Navigation

**Branch:** `refactor/phase-1-cleanup-nav` (1 PR)

**Goal:** Untrack runtime artifacts, fix `repoHistory`, delete Home / Agents + Graph / sidebar
Threads / inline chat threads, ship the 5-item sidebar with badges and spend footer, and prevent
Composer GPUI ID collisions across mounted pages.

## 1.1 Untrack Runtime Files & Fix `repoHistory`

Commit this step separately first so the rest of the PR diff stays clean.

1. Update root `.gitignore`:

```
# bot-herdr runtime state (never commit)
/data/bot-herdr/
/.bot-herdr/*
!/.bot-herdr/knowledge/
/.bot-herdr/knowledge/*
!/.bot-herdr/knowledge/*.md

```

Remove redundant `.bot-herdr/tasks/*/shots/` and `data/bot-herdr/logs/` lines.
2. Run (NEVER delete from disk):

```
git rm -r -q --cached .bot-herdr data/bot-herdr
git add .gitignore .bot-herdr/knowledge/

```

3. Verify `git ls-files .bot-herdr data` lists only `.bot-herdr/knowledge/{design,dev,orchestrator,qa,research}.md`.

4. Commit: `Stop tracking runtime files under .bot-herdr and data`.

5. Update `engine/lib/workspace.mjs` (`applyRepoHistory`, `trackHistory`, `untrackHistory`):

   * `HISTORY_PATHS` -> `[".bot-herdr/knowledge", ".gitignore"]`.

   * `trackHistory()`: write the ignore block above via `setHistoryBlock(file, "knowledge")`. Stage
     with plain `git add -- .gitignore` and, if `.bot-herdr/knowledge` exists on disk,
     `git add -- .bot-herdr/knowledge/` (do **NOT** use `-f` or shell globs, so `.gitignore` rules
     are respected and empty directories never error).

   * `untrackHistory()`: write the block ignoring all of `.bot-herdr/`.

6. Update `mods/bot-herdr/settings.js` (line 1154): labels `[["on", "Knowledge pushed"], ["off", "Local only"]]`;
   hint: `"Only .bot-herdr/knowledge/*.md is committed; tasks, threads and logs stay local."`

7. Update `test/repo-history.test.mjs`: verify `applyRepoHistory({ on: true })` stages only
   `.bot-herdr/knowledge/*.md` and `.gitignore`, ignoring `.bot-herdr/tasks/*` and handling an empty
   `knowledge/` dir without error.

## 1.2 Delete Home

* **Delete:** `mods/bot-herdr/home.js`, `test/home.test.mjs`.

* **Relocate, then delete `engine/lib/home.mjs`:**

  * Move `todaySpend()` + `projectUsage()` -> `engine/lib/metrics.mjs` (export `todaySpend`).

  * Move `rankNeeds()` + `*Needs()` helpers -> new `engine/lib/nav.mjs` (step 1.5).

  * Delete `engine/lib/home.mjs` and its unused functions (`runningGoals`, `fleetAgents`, `homeData`,
    `runHomeCli`, etc.).

* **Edit:**

  * `mods/bot-herdr/main.js`: remove `Home` import, `VIEWS.home`, `"home"` in `MAIN_PAGES`, comment.

  * `engine/bh.mjs`: remove `case "home"` (line 1067), import, and help text.

  * `mods/bot-herdr/switch.js` `goal()` (line 262): read `activeGoals` from `bh nav --json` (step 1.5)
    instead of `bh home`.

  * `mods/bot-herdr/signals.js`: delete `HOME_NEEDS`, `needsYouCount`, `needsYouIds`, `withHomeCount`.

  * `mods/bot-herdr/keymap.js`: delete `home` rows.

  * `engine/lib/ui-audit-spec.mjs` (line 601), `ui-audit-fixtures.mjs`, `ui-audit-baseline.json`:
    remove `homeNeedsYou` / `home*` entries.

## 1.3 Delete Agents Page & Graph View

* **Delete:** `mods/bot-herdr/agents.js`, `mods/bot-herdr/agentsgraph.js`,
  `mods/bot-herdr/agentsgraphlayout.js`, `test/agents-graph.test.mjs`.

* **Edit:**

  * `main.js`: remove `Agents` import, `VIEWS.agents`, `"agents"` from `MAIN_PAGES`, and the
    `isMainPage()` `agents`/`terminals` special case (line 187).

  * `pages.js`: remove `showAgentsTab()`.

  * `keymap.js`: delete `agents` row.

  * Keep `settings.js` Agents roster section and `signals.js` tile helpers.

## 1.4 Layout, Navigation & Routing

* **`layouts/bot-herdr.json`:** Replace `pages` stack children with:

```
"children": [
  { "id": "chat",     "type": "block", "content": { "mod": "bot-herdr", "props": { "view": "chat" } } },
  { "id": "tasks",    "type": "block", "content": { "mod": "bot-herdr", "props": { "view": "tasks" } } },
  { "id": "goals",    "type": "block", "content": { "mod": "bot-herdr", "props": { "view": "goals" } } },
  { "id": "library",  "type": "block", "content": { "mod": "bot-herdr", "props": { "view": "library" } } },
  { "id": "settings", "type": "block", "content": { "mod": "bot-herdr", "props": { "view": "settings" } } }
]

```

Set `"active": "chat"`. Keep `stage` holding `pages` and `terminals`.

* **Icons:** Add `mods/bot-herdr/icons/page-goals.svg` (flag icon matching `page-tasks.svg` stroke).
  Delete `icons/page-home.svg` once unreferenced.

* **`pages.js`:**

  * `PAGES` = `chat`, `tasks`, `goals`, `library`, `settings`.

  * `WHERE`: `chat: ["chat"]`, `terminals: ["terminals"]` (stage only), `plans: ["tasks"]`,
    `threads: ["tasks"]`, `knowledge|learning|scripts|issues` unchanged, `metrics: ["settings","usage"]`.

  * `showPage(id)`: `"terminals"` selects `stage -> terminals` without changing `pages`; all other IDs
    select `stage -> pages` and activate `id`. Remove `OPEN_THREAD` write for `chat`.

  * `shownPlace()`: return `"terminals"` when stage shows terminals, else `activePage()`.

  * Add `openWork(kind, id)` writing `OPEN_WORK = "bot-herdr.open-work"` `{ kind, id, at }` and
    navigating to `kind === "goal" ? "goals" : "tasks"`. Keep `openThread(id, kind)` as a thin wrapper
    that resolves `kind` from cached thread metadata when omitted (never rely solely on ID prefix,
    since a `t-` plan task can convert to a Goal).

  * `sendFromChat()` must **NOT** call `showPage("chat")`—only write `OUTGOING` (Chat stays mounted
    in the stack and processes it in place).

* **`main.js`:** Register `chat: Chat`, `tasks: WorkPage`, `goals: WorkPage`. Update `MAIN_PAGES`.

* **`install.mjs`:** In `migrateLayout`, map `home -> chat`, `threads -> chat`, `agents -> tasks`;
  exclude `["home","threads","agents"]` from `carryOwnPages`. Update `test/install.test.mjs` and
  `test/learning-view.test.mjs`.

* **`rowkeys.js` & `keymap.js`:** `DESTINATIONS = ["chat", "tasks", "goals", "terminals", "library"]`
  (`Ctrl+1`..`Ctrl+5`). Settings stays in the footer without a number shortcut.

## 1.5 `bh nav` CLI

Create `engine/lib/nav.mjs` and wire `case "nav"` in `engine/bh.mjs`. `bh nav --json` returns:

```
{
  "at": "2026-12-07T10:00:00.000Z",
  "tasks": { "open": 3, "needsYou": 1, "review": 0, "working": 2 },
  "goals": { "open": 1, "needsYou": 0, "running": 1, "sleeping": 0, "paused": 0 },
  "activeGoals": [ { "id": "t-…", "title": "…", "state": "running", "heartbeat": "Running" } ],
  "ship": { "ready": 0 },
  "needs": [ { "kind": "question", "thread": "t-…", "text": "…", "ref": "q-…" } ],
  "today": { "costUsd": 1.23, "tokens": 48200 }
}

```

* `tasks` and `goals` count rows from `listThreads()` (until Phase 3, `mode === "goal"` counts as
  goal; everything else counts as task).

* `activeGoals` feeds `switch.js` `goal()` (`Ctrl+.`).

* `ship.ready` returns `0` in Phase 1 and reads `.bot-herdr/ship/queue.json` starting in Phase 2.

* `needs` uses relocated `rankNeeds()` with `thread` attached.

* `today` uses `todaySpend(new Date(), root)` from `metrics.mjs`.

* Add `test/nav.test.mjs`.

## 1.6 Sidebar, Chat Page Split & Safe Placeholder `WorkPage`

* **Rewrite `mods/bot-herdr/sidebar.js`:**

  * `PLACES` = Chat, Tasks, Goals, Terminals, Library.

  * Delete the sidebar Threads section (lines 98–118), `threadRow()`, `end()`, hover/arm state, and
    unused imports.

  * Poll `bh nav --json` every 10s.

  * Badges:

    * Chat: `ship.ready` in `c.textMuted` when `> 0`.

    * Tasks: `tasks.needsYou` in `c.stateNeedsYou` when `> 0`, else `tasks.review` in `c.textMuted`
      when `> 0`.

    * Goals: `goals.needsYou` in `c.stateNeedsYou` when `> 0`.

  * Add flexible spacer (`div().flex_1()`).

  * Footer above Settings: `Today $1.23 · 48k tokens` (`TYPE_SCALE.metadata`, `c.textMuted`, truncated,
    non-clickable; hidden in narrow rail mode, shown in Settings icon tooltip instead).

* **Standalone Chat (`chat.js`):** Update `activePage() === "threads"` checks to `"chat"`.

* **Prevent Composer GPUI ID Collisions Now (pulled forward from Phase 4):**

  * In `composer.js`, guard `cx.bind_keys([...])` with a module-level `let keysBound = false`.

  * Accept `key` in `Composer` constructor (default `"main"`) and prefix all `bc` / `bc-*` element IDs
    with `-${key}` so Chat, Tasks, and Goals never collide while mounted together in the `pages` stack.

* **Placeholder `WorkPage`:** `git mv mods/bot-herdr/threads.js mods/bot-herdr/workpage.js`. Rename
  class to `WorkPage`, filter `rows()` by `props.view` (`tasks` vs `goals`), delete `ORCHESTRATOR` /
  `chatPage` / `this.chat` plumbing, and create its own `new Composer({ key: props.view, ... })`
  instead of sharing Chat's composer. Update `test/m6-ui.test.mjs` and `test/render-resilience.test.mjs`.

## 1.7 Remove Inline Threads from Main Chat

* **`chat.js`:** Delete `threadTo`, `threadBoxes`, `threadItems`, `threadMessage`, `threadReply`,
  `threadKid`, `replyTo`, `threadBox`, `sendThread`. Restore folded child-report grouping from
  `6bc70ad^` (`kids`, `kidsHead`, `kidsBody`, `kidReport`) with zero text inputs inside `#bh-feed`.
  Drop `threadFilter` from `items()`.

* **`feed.js`:** Delete `threadFilter` and `threadMessages`.

* **Tests:** Delete `test/feed-thread.test.mjs`; move any `groupChildren` assertions to
  `test/feed-items.test.mjs`.

## 1.8 Phase 1 Verification

* Update `test/rowkeys.test.mjs`, `test/keymap.test.mjs` (rename `threads` context to `work`),
  `test/install.test.mjs` (assert layout `pages` IDs are exactly
  `["chat","tasks","goals","library","settings"]`), `test/learning-view.test.mjs`.

* Run `npm test` and `npx tsc -p mods/bot-herdr/jsconfig.json`.

* Verify `git grep -n -e home.js -e agents.js -e agentsgraph -e 'view: "home"' -e HOME_NEEDS -e threadFilter -e "Reply in thread"`
  returns zero hits outside `docs/`.

* Verify `git ls-files .bot-herdr data` lists only the 5 knowledge `.md` files.

# Phase 2: Engine Core

**Branch:** `refactor/phase-2-engine-core` (may split at **PR 2a / 2b**)

**Goal:** Enforce thread ID isolation across all engine commands, add a deduplicated per-thread
conversation log, upgrade handovers with an interleaved 2+2 conversation tail, enforce validated
Work Orders in `bh spawn`, introduce the Sub-Orchestrator role + `bh thread wake`, add `bh task commit`,
implement the resolution receipt gate, build Main's `bh ship` merge/push queue, make `worktree`
the default, and add `bh doctor`.

## 2.1 Thread ID Plumbing

* **`engine/lib/tasks.mjs` `currentTask(root)`:** If `process.env.BH_TASK` names an existing task,
  return it immediately; only fall back to newest-active when unset. Support `BH_THREAD` identically.

* **`engine/lib/agent.mjs` `runAgent()`:** Export `BH_THREAD` and `BH_ROLE` (`main | sub | child | panel | review`).
  Add `--thread` to `team.agentArgv()`, `bh agent`, and `bh spawn`.

* **Replies (`agent.mjs`, `bh.mjs` `case "reply"`, `feed.js`):** Record `thread: process.env.BH_THREAD ?? null`
  on every reply entry.

* **Questions (`ask.mjs`, `bh ask`):** Accept `--thread` (default `BH_THREAD ?? null`) and store `thread`
  on each question record.

* **Usage (`T.recordUsage`, `DATA/usage/*.jsonl`):** Record `thread` on every usage row.

* **Per-Lead Compact Markers:** Move `DATA/sessions/compact-pending.json` to
  `DATA/sessions/compact-pending/<lead key>.json` so concurrent leads never overwrite each other.

* **`engine/lib/thread.mjs` `conversation()`:** Read `.bot-herdr/threads/<id>/conversation.jsonl`
  (step 2.2) instead of matching agent replies by name. Retain name-matching only as a read fallback
  for legacy tasks that have no `conversation.jsonl`.

* **Tests:** Extend `test/project-scope.test.mjs` (`BH_TASK` isolation) and `test/thread-model.test.mjs`
  (two parallel tasks both spawning `Dev` never leak replies).

## 2.2 Deduplicated Conversation Log (`engine/lib/convo.mjs`)

Store per-thread turns in `.bot-herdr/threads/<threadId>/conversation.jsonl`:

```
{
  "n": 12,
  "at": "2026-12-07T10:00:00.000Z",
  "role": "user",
  "from": "You",
  "text": "Make the export button work on Safari.",
  "tools": [],
  "ref": null
}

```

* `role`: `"user" | "lead" | "worker" | "system"`.

* `tools`: 1-line tool call summaries (max 20 per turn, oldest dropped; never raw payloads).

* `n`: 1-based monotonic sequence assigned under `withLock(file)`. Truncate single texts > 8,000 chars.

* API: `convoFile(root, threadId)`, `appendTurn(root, threadId, entry)`,
  `readTurns(root, threadId, { since, limit })`.

**Deterministic Deduplication (Fixes Double-Logging Between UI & Headless Agents):**

1. Add `bh say <threadId> "<text>" --json` (refused when `BH_AGENT` is set): appends `role: "user"`
   and prints `{ "n": 12 }`.

2. When the UI composer sends a message, it calls `bh say` first to obtain `n`, and prefixes the
   `hc send` payload with `[bh-turn:<n>] `.

3. When `agent.mjs` receives input:

   * If it starts with `[bh-turn:<n>] `, strip the prefix before sending to the harness and **do NOT**
     re-log the user turn (it was already written by `bh say`).

   * Otherwise, if the input is a user message typed directly in the terminal (not `[hc from=…]`,
     not a brief update, not `[ship-ready …]`, not `[wake …]`), call `appendTurn(role: "user")`.

4. At turn end, `agent.mjs` appends `role: "lead"` (for `main`/`sub`) or `"worker"` with collected
   1-line tool refs from `runner.mjs` `toolLine()`.

5. When `bh answer` resolves a `bh ask` question, append `role: "system"` with the verbatim Q&A
   pairs and `ref: <q-id>`.

6. Add `test/convo.test.mjs` (concurrent locks, `since`, truncation, `[bh-turn:<n>]` dedupe).

## 2.3 Handover Documents (`engine/lib/handover.mjs`)

Replaces `agent.mjs` `handoff()` and wraps `goal.mjs` `goalHandoff()`.
API: `buildHandover(root, { threadId, kind, sourceThread, sinceTurn })` (`kind`: `"kickoff" | "rotation" | "cycle"`).

Markdown structure (every section present; `"None."` if empty):

* `## Handover: <title> (<thread id>, <kind>)` — full request (kickoff) or 2-line state summary.

* `## Where things are` — branch, worktree path, base sha7, last `bh check` status/sha7, steps or milestones.

* `## Decisions and rejected approaches` — newest 10 `decision` and `rejected` board entries verbatim.

* `## Questions answered` — every answered `bh ask` Q&A pair for this thread verbatim.

* `## Recent Conversation Tail` — last 2 `user` turns + last 2 `lead` turns merged and sorted by `n`
  (chronological interleaved order, NEVER separate buckets).

* `## Next` — kickoff: `"Plan the steps."`; rotation: first unfinished step; cycle: `--next` hypothesis.

Rules:

1. **Kickoff tail source:** Automatically pull the last 2 `user` + last 2 `lead` turns from
   `sourceThread = "main"` at task/goal creation time (optional `--since-turn <n>` if explicitly
   filtering out an unrelated earlier topic; never require the LLM to guess turn numbers).

2. **Collapse lead noise (`collapse(text, tools)`):**

   * Fenced code block > 12 lines -> `[code: <lang>, <N> lines]`.

   * Line > 400 chars -> first 200 chars + ` …[+<N> chars]`.

   * JSON object/array > 8 lines -> `[json: <N> lines]`.

   * Stack trace (3+ `at ` or `File "` lines) -> `[stack trace: <first line>]`.

   * Append up to 6 `tools` refs in `[…]` joined by `; ` (plus `; +N more`).

   * User turns keep full intent (only apply the 400-char single-line cap).

3. **Total cap:** 6,000 chars. Trim oldest decisions first, then shorten request paragraph to 1,500 chars.
   Never drop the conversation tail or answered questions.

4. Add `"rejected"` to `tasks.mjs` `BOARD_KINDS`.

5. Add `bh handover <threadId> [--kind kickoff|rotation|cycle]` CLI command.

6. Add `test/handover.test.mjs` (interleaving order, all collapse rules, cap, verbatim Q&A).

## 2.4 Validated Work Orders in `bh spawn` (`engine/lib/workorder.mjs`)

Required schema (accepted as JSON or Markdown with matching `##` headings):

* `objective`: 1–2 sentences, <= 400 chars.

* `context_refs`: non-empty string array (exact files/symbols/lines already located).

* `write_scope`: non-empty string array of project-relative paths/globs (no `..`, no absolute paths).

* `do_not_touch`: string array (no overlap with `write_scope`; empty allowed only with `--allow-empty-guards`).

* `steps`: non-empty ordered mechanical steps detailed enough for a weaker model to follow without drifting.

* `done_when`: non-empty string array; at least one line must name a verifiable command (backticked or
  starting with `npm`, `node`, `bh check`, `pytest`, `cargo`, `go test`, `npx`).

* `wrong_looks_like`: string array of forbidden shortcuts (empty allowed only with `--allow-empty-guards`).

* `stop_if`: non-empty string array of hard escalation triggers.

`bh spawn` enforcement (`engine/bh.mjs`):

* Accept `--order <file>` OR **`--order -` (read JSON/Markdown from stdin)** so leads never have to
  create untracked files inside their git worktree.

* Mandatory for all editing `mode === "child"` spawns: missing/invalid fields exit 2 and list every
  missing or invalid field without calling `hc`.

* Read-only/panel/review spawns (`scout`, `research`) may pass free-text briefs if `--objective` and
  `--done-when` are provided.

* Persist accepted order to `.bot-herdr/tasks/<id>/orders/<name>.json` and render all 8 sections
  under `## Work Order` in the worker's first message.

* Mirror `stop_if` into the worker brief's `## Reporting` section ("On any `stop_if` trigger, post a
  `blocker` on `bh board` with `--to <lead>` and stop immediately").

* **Scope enforcement in `bh merge`:** Implement a small pure-JS Node-20-compatible glob matcher in
  `workorder.mjs` (do NOT use Node 22 `path.matchesGlob`). `bh merge <name>` refuses files outside
  the worker's `write_scope` unless `--allow-outside <file>` is passed by the lead.

* Update `engine/roles/worker.md` with Work Order adherence rules.

* Add `test/workorder.test.mjs` and extend `test/engine.test.mjs`.

## 2.5 Sub-Orchestrator Role & `bh thread wake`

* **`mods/bot-herdr/roster.js`:** Add `sub-orchestrator` role (`aliases: ["sub", "thread-lead"]`,
  `edits: true`, `inherit: true`). `team.findMember("sub-orchestrator")` inherits `harness`, `model`,
  `effort`, and `args` from `orchestrator` while `inherit` is true or a field is empty.

* **New `engine/roles/sub-orchestrator.md` (\~120 lines):** Owns one Task or Goal thread; plans steps
  or milestones; writes detailed Work Orders (`bh spawn --order -`); waits via `hc wait --children any`;
  merges workers via `bh merge`; follows the exact finish sequence (`bh task commit` -> `bh check` ->
  QA gate -> `bh task resolve` or `bh goal milestone ready`); posts `decision`/`rejected` board notes;
  uses `bh ask --thread <id>` when blocked on user decisions; **never** touches `main`, merges to
  `main`, pushes, or modifies another thread.

* **Rewrite `engine/roles/orchestrator.md`:** Slim down to Chief of Staff / Dispatcher + Release
  Manager. Answers small questions directly; spawns Tasks (`bh task new --lead`) and Goals
  (`bh goal new`); processes `[ship-ready]` notifications via `bh ship`; never micromanages worker
  steps on a thread that has a lead.

* **`team.mjs` `brief()`:** Support `mode: "sub"` (gets `childAgents()`, scoped to its thread,
  reports completion via `bh task resolve` / `bh goal milestone ready`).

* **Lead startup (`bh task new ... --lead`):** Default `--lead` when `BH_ROLE=main` (`--no-lead`
  override). Creates workspace, writes kickoff handover to `.bot-herdr/threads/<id>/kickoff.md`,
  logs a `system` launch entry with `ref: <id>` to thread `main`'s `conversation.jsonl`, starts
  `hc run --bg --name lead-<shortId> --cwd <worktree> -- node <bh> agent sub-orchestrator --mode sub --task <id> --thread <id> -- "<kickoff>"`,
  labels terminal `bot-herdr.thread=<id>` and `bot-herdr.role=sub`, stores `task.lead`.

* **New `bh thread wake <id> [--message "<text>"]` (aliases: `bh task wake`, `bh goal wake`):**
  If the lead terminal is alive, sends `--message` (if provided) via `hc send`. If the lead is gone,
  builds a `rotation` (or `cycle` for goals) handover—appending `--message` at the end if provided—
  and starts a fresh lead terminal with it in one atomic boot (no boot-time `hc send` race).

* **Role Guards (`engine/bh.mjs` `refuseFor`):**

  * `bh ship`: refused for `sub` and `child`.

  * `bh task commit`, `bh task resolve`: refused for `child` and whenever `BH_THREAD !== <id>`.

  * `bh spawn --task X`, `bh board post X`: refused when `BH_THREAD` is set and `!== X`.

* Add guard tests to `test/guardrails.test.mjs`.

*(Optional PR Split Point: 2.1–2.5 as PR 2a; 2.6–2.10 as PR 2b.)*

## 2.6 Thread Commits (`bh task commit`)

* `bh task commit <id> -m "<message>" [--allow-outside <file>]` (lead only, inside task worktree):

  * Verifies current branch equals `task.git.branch` (never `main`).

  * Stages non-ignored worktree changes (`git add -A`).

  * Checks staged paths against the union of the thread's merged Work Orders' `write_scope` (refuses
    out-of-scope files unless `--allow-outside` is explicitly passed, e.g., when the Sub-Orchestrator
    fixed a merge conflict or edited a file without a worker).

  * Commits with `Thread: <id>` trailer and appends commit info to `task.commits[]`.

  * Runs through `bh` so `standard` access needs no raw git write permissions.

## 2.7 Resolution Receipt Gate (`bh task resolve`)

* Move old comment resolution to `bh task resolve <id> --all-comments` (keep `--comment <cid>`).

* **Mandatory Lead Finish Order** (documented in `sub-orchestrator.md`):

  1. Merge all worker worktrees (`bh merge`)

  2. Commit on thread branch (`bh task commit`)

  3. Run `bh check` (records clean working tree + new commit `HEAD`)

  4. Run QA child agent if `bh classify qa-risk` is `medium` or `high` (records `bh gate PASS` on `HEAD`)

  5. Run `bh task resolve <id> --summary-file -` (or `--summary-file <path>`)

* `bh task resolve <id> --summary-file <file|->` validates ALL 5 gates and reports every failure:

  1. All steps are `done`, or `skipped` with a non-empty `note`.

  2. Latest `bh check` receipt has `exit === 0`, `head === current HEAD`, and clean diff hash.

  3. If `qa-risk` is `medium` or `high`, newest `bh gate` record is `PASS` from role `qa` on the exact
     same `HEAD`.

  4. Summary input is non-empty and contains `## What changed` and `## How it was checked`.

  5. Worktree is clean (`git status --porcelain` empty; skipped for `--no-git` tasks).

* On pass: writes `.bot-herdr/tasks/<id>/resolution.json`, sets `task.status = "resolved"` (add
  `"resolved"` to `STATUSES`; `thread.mjs` `taskState()` maps `"resolved"` -> `"review"`), appends a
  `ready` entry to `.bot-herdr/ship/queue.json`, and notifies Main.

* Add `test/resolve-gate.test.mjs`.

## 2.8 Ship Queue & `bh ship` (Main Orchestrator Only)

* Queue file: `.bot-herdr/ship/queue.json` (locked via `withLock`), items
  `{ thread, kind, milestone, at, state: "ready|shipping|shipped|reopened|failed", note }`.

* **Main Notification:** Locate live terminal labelled `bot-herdr.role=main` in this project. If
  alive, `hc send <addr> "[ship-ready <thread>] <title>: run bh ship <thread>"`. If closed, queue
  holds it, `bh nav` reports `ship.ready`, and `agent.mjs` `briefUpdate()` prepends
  `"Ship queue: N ready: <ids>"` on Main's next turn.

* **`bh ship <thread>`** (guarded by `withLock(".bot-herdr/ship/ship.lock")`, refused if `BH_ROLE`
  is `sub` or `child`):

  1. Mark `shipping`. Read `resolution.json`.

  2. **`--no-git` task path:** Skip git merge/worktree steps; mark `shipped`, set task `done`, kill
     lead terminal (history remains in `conversation.jsonl`), post `"Shipped <title>."` to Main Chat.

  3. **Git task path:** Verify `resolution.head === branch HEAD`. If push is enabled and remote
     exists, run `git fetch <remote> <main>` (`GIT_TERMINAL_PROMPT=0`, 15s timeout) and fail cleanly
     if local `main` is diverged from remote.

  4. Create integration worktree `.bot-herdr/worktrees/ship-<id>` on `<main>` and run
     `git merge --no-ff <thread branch> -m "Ship <title> (<id>)"`.

  5. **On conflict or post-merge `bh check` failure:** Abort merge, remove integration worktree, mark
     `reopened`, set task `active`, post a `blocker` on the thread's board with conflicting files or
     last 40 lines of check output, and wake/notify the lead via `bh thread wake <id> --message ...`.

  6. **On pass:** In main checkout, verify clean working tree (refuse & mark `failed` if dirty) and
     run `git merge --ff-only <integration head>`.

  7. If Settings › Ship › Push after merge is on (default **on**), run `git push <remote> <main>`.
     Push failure marks `failed` with reason while keeping the local merge.

  8. Save rollback ref `refs/bot-herdr/shipped/<id>`, remove thread + integration worktrees, delete
     thread branch, stop/remove lead terminal (thread history stays in `conversation.jsonl`), mark
     `shipped`, set task `done`.

  9. Append `role: "system"` `"Shipped <title>: <N> files, +<A> −<R>."` to thread `main` and write a
     `git-push` event file (used by Phase 3).

* Also add `bh ship list [--json]` and `bh ship reopen <thread> --reason "<R>"`.

* Update `engine/lib/nav.mjs` to populate `ship.ready` from `queue.json`.

* Add `test/ship.test.mjs`.

## 2.9 Worktree Default

* `engine/lib/core.mjs` `accessOf()`: default `git` to `"worktree"` when `saved.git` is unset (users
  who explicitly saved `"off"` keep `"off"`). Keep `--no-git` and non-repo fallback intact.

* Add test in `test/worktree.test.mjs`.

## 2.10 `bh doctor` & Harness Probe (`engine/lib/doctor.mjs`)

* `bh doctor [--role <R>] [--fresh] [--json]` + internal `bh doctor --ping <token>`:

  * Probe runs one headless turn with a single command prompt:
    `"Run exactly this command and reply DONE: <bh> doctor --ping <token>"`.

  * `--ping` executes `hc --version` itself and writes `DATA/doctor/<token>.json` with
    `{ bh: true, hc: <exitCode> }`.

  * Pass = file appears within 90s with `bh: true && hc === 0`.

  * Cache by `harness|model|access|allow` hash in `DATA/doctor/cache.json` for 7 days (`--fresh`
    bypasses cache).

  * Static warning for `codex` + `standard` sandbox.

* `bh team save`: refuse (exit 1 with actionable message) if `orchestrator` or `sub-orchestrator` is
  assigned a harness whose cached probe failed. If unprobed, save and trigger background probe. Never
  block worker roles.

* Add `test/doctor.test.mjs`.

# Phase 3: Unified `WorkThread` & Long-Horizon Goals Runtime

**Branch:** `refactor/phase-3-workthread-goals` (may split at **PR 3a / 3b**)

**Goal:** Unify Tasks and Goals onto one `WorkThread` lifecycle, fold Plans into `stage: "planning"`,
add finite & perpetual Goals with per-milestone shipping, replace Main's in-process Goal loop with
the plain-Node `bh wake run` scheduler, and implement safe cycle checkpoints, context rotation,
circuit breakers, and heartbeats.

## 3.1 Unified `WorkThread` Record (`engine/lib/workthread.mjs`)

Keep storage in `.bot-herdr/tasks/<id>/task.json` with backward-compatible defaults:

* `kind`: `"task" | "goal"` (default `"task"`; legacy `mode: "goal"` reads as `kind: "goal"`,
  `goal.type: "finite"`).

* `stage`: Task = `"planning" | "running" | "review" | "shipping" | "done"`; Goal mirrors `goal.state`.

* IDs: new Goals get `g-YYYYMMDD-xxxx`, Tasks get `t-YYYYMMDD-xxxx`. Update ID regexes in `bh.mjs`
  (lines 623, 895, 1045) to `/^[tg]-\d{8}-\w+$/`. Always determine kind from `record.kind`, never
  solely from the ID prefix.

* `goal` object:

  * `type`: `"finite" | "perpetual"`

  * `milestones`: `[{ n, title, status: "pending|active|shipping|shipped|skipped", doneWhen, shippedAt }]`

  * `trigger`: `{ kind: "continuous|interval|event", every, events: ["git-push"|"test-fail"|"issue-new"] }`

  * `limits`: `{ maxDailyUsd: 5, maxSpendUsd: 15 (0 for perpetual), maxConsecutiveFailures: 3, pauseOnAmbiguity: true }`

  * `state`: `"running" | "sleeping" | "shipping" | "needsYou" | "budgetCap" | "paused" | "resolved" | "archived"`

  * `budgetCapDate`: `"YYYY-MM-DD"` (local date when daily cap tripped)

  * `nextWakeAt`, `cycle`, `consecutiveFailures`, `verify` (legacy frozen DONE contract), `lastCycle`.

* Shared lifecycle exports in `workthread.mjs`: `createThread`, `startLead`, `stopLead`, `wakeThread`,
  `threadState`, `migratePlans`. Wire `thread.mjs` `taskState()` and `listThreads()` (including `kind`
  and `heartbeat`) through it.

## 3.2 Plans as Task `planning` Stage

* `bh plan new "<idea>"` creates a Task with `stage: "planning"` and `plan: <planId>`, plus the plan
  draft directory as today.

* `bh plan task <id> [--as goal]` transitions that *same* Task from `planning` to `running` (or
  converts `kind` to `"goal"` when `--as goal`), starts its lead with a kickoff handover containing
  the plan's `## Steps`, and does not create a duplicate Task record.

* `migratePlans(root)` (guarded by `.bot-herdr/migrations.json`, invoked once by `bh nav` / `bh thread list`)
  wraps existing unarchived standalone plans in `planning` Tasks. `listThreads()` stops emitting
  standalone plan rows.

* Update `test/plans-page.test.mjs`, `test/task-plan-delete.test.mjs`, and `test/thread-model.test.mjs`.

## 3.3 `bh goal` CLI

Add/extend commands (keeping existing `status|verify|log|progress|propose-amend|approve-amend|reject-amend`
working for `goal.verify` goals):

* `bh goal new "<objective>" --title T [--finite|--perpetual] [--milestone "<title> :: <doneWhen>"]... [--every 30m|2h|1d|--continuous|--on git-push,test-fail,issue-new] [--max-daily-usd N] [--max-spend-usd N] [--max-failures N] [--no-pause-on-ambiguity] [--verify-criteria <file>]`

* `bh goal list [--json]`, `bh goal show <id> [--json]`

* `bh goal milestone <id> add "<title> :: <doneWhen>" | ready <n> --summary-file <file|-> | skip <n> --reason R`

* `bh goal checkpoint <id> --result progress|no-progress|failed|blocked --next "<hypothesis>" [--summary-file <file|->]`

* `bh goal wake <id> [--reason R] [--message M]`

* `bh goal pause|resume|archive <id> [--reason R]`

Git isolation is required for all Goals.

## 3.4 Milestones & Per-Milestone Shipping

* Goal leads work one active milestone at a time.

* `bh goal milestone <id> ready <n> --summary-file <file|->` runs the Phase 2 resolution gate
  (checks 2–5, plus check 1 scoped to that milestone's steps), sets `milestone.status = "shipping"`
  and **`goal.state = "shipping"`** (preventing the scheduler from waking the Goal and dirtying its
  worktree during merge), and enqueues `{ thread, kind: "goal", milestone: n }` in `ship/queue.json`.

* `bh ship <goalId>` for a milestone item:

  * Merges, checks, and pushes `main` exactly like a Task.

  * If **more milestones remain** or **`type === "perpetual"`**: keeps the Goal's worktree & branch,
    fast-forwards/merges `main` back into the Goal branch, marks the milestone `shipped`, advances the
    next milestone (if any), and sets `goal.state = "sleeping"` (or `"running"` if continuous).

  * If **`type === "finite"` and last milestone shipped**: sets `goal.state = "resolved"`, stops lead,
    removes worktree & branch, keeps rollback ref.

* `bh goal archive <id>` stops the lead, removes worktree & branch, keeps rollback ref, sets `archived`.

* Add `test/goal-milestones.test.mjs`.

*(Optional PR Split Point: 3.1–3.4 as PR 3a; 3.5–3.7 as PR 3b.)*

## 3.5 Plain-Node Wake Scheduler (`engine/lib/scheduler.mjs` + `bh wake run`)

* **Single-instance daemon:** Started once on app boot (if no live terminal labelled
  `bot-herdr.role=wake`): `hc run --bg --name bh-wake -- node <bh> wake run`.

* **Windows-safe lock:** `DATA/wake.lock` stores `{ pid, startedAt, updatedAt }`. Scheduler refreshes
  `updatedAt` every 30s. A lock is stale only if PID is dead **or** `updatedAt` is > 2 minutes old.
  Second instance exits immediately.

* **UI visibility:** Any terminal labelled `bot-herdr.role=wake` is filtered out of UI agent lists,
  working shimmers, and thread agent tabs.

* **Project registry:** `DATA/projects.json` updated automatically by `createThread()`.

* **30-second tick loop:**

  1. Reap any exited/dead lead terminals whose threads already finished or slept.

  2. For each project, scan Goals in `running`, `sleeping`, or `budgetCap` (checking midnight reset).

  3. Skip Goals in `shipping`, `needsYou`, `paused`, `resolved`, `archived`.

  4. Check circuit breakers first (step 3.6).

  5. Evaluate wake condition (`continuous` when idle/gone & not blocked; `interval` when
     `now >= nextWakeAt`; `event` when unseen event in `DATA/events/<projectHash>/` matches).

  6. Wake via `wakeThread(root, goal, { handoverKind: "cycle", message: "[wake cycle <n+1>] <reason>" })`,
     incrementing `cycle` and setting `goal.state = "running"`.

* **Event writers** (7-day retention):

  * `git-push`: `git ls-remote <remote> <main>` every 10 min with `GIT_TERMINAL_PROMPT=0` and 15s
    timeout (never blocks on auth), plus written by `bh ship`.

  * `test-fail`: written by `bh check` on main checkout failures and `bh ship` post-merge failures.

  * `issue-new`: every 15 min via `github.mjs` `fetchIssues` for linked repos.

* **Delete Main's in-process Goal loop from `agent.mjs`:** Remove `maybeContinueGoal`,
  `scheduleGoalWait`, `ensureGoalClaim`, `releaseGoalDriver`, `goalWaitTimer` (lines \~700–830). Move
  `acquireGoalClaim` / `releaseGoalClaim` into `bh goal verify` and `bh goal checkpoint`.

* Add `test/scheduler.test.mjs` (fake clock + stub `hc`).

## 3.6 Safe Cycle Checkpoints, Context Rotation, Breakers & Heartbeats

**CRITICAL — No Process Self-Kill:**
Never call `hc kill` on the active lead terminal synchronously from a child CLI command (`bh goal checkpoint`)
or mid-turn inside `agent.mjs`. Doing so kills the parent harness before it logs its reply or token usage.

* **`bh goal checkpoint` (safe handoff):**

  1. Appends cycle entry to `.bot-herdr/tasks/<id>/cycles.jsonl` and updates `goal.lastCycle`.

  2. Writes cycle handover (`buildHandover(kind: "cycle")`) to `.bot-herdr/threads/<id>/handover-<cycle>.md`.

  3. Updates `consecutiveFailures` (+1 on `failed` / `no-progress`, 0 on `progress`).

  4. Sets `goal.state = "sleeping"` and computes `nextWakeAt` (for `interval`).

  5. Writes `.bot-herdr/threads/<id>/stop-after-turn.json` and exits `0` cleanly.

  6. At the very end of the turn—**after** `agent.mjs` logs the reply to `conversation.jsonl` and
     records token spend to `usage.jsonl`—`agent.mjs` checks for `stop-after-turn.json`, deletes it,
     clears `goal.lead`, and exits `0` cleanly. (Scheduler reaps the exited terminal.)

* **65% Context Rotation (`engine/context-windows.json`):**

  * Editable prefix map (`"claude-": 200000`, `"gpt-5": 400000`, fallback `128000`).

  * After each `sub` lead turn, compute `used = turnInputTokens / contextWindow(model)`. When `>= 0.65`:

    * **Goal lead:** Enqueue once: `"Context is 65% full: finish this step, then run bh goal checkpoint."`

    * **Task lead (in-place rotation, zero process kill):** Build `rotation` handover, reset the
      harness `sessionId = null` inside `agent.mjs`, and inject the rotation handover as the context
      prefix of the next turn in the same terminal.

* **Hard Circuit Breakers** (checked by scheduler before wake AND by `bh spawn` `guardSpawn()`):

  * **Daily spend** (`todaySpend(now, root, { thread }) >= maxDailyUsd`): sets `budgetCap` +
    `budgetCapDate = localYYYYMMDD(now)`. Scheduler resets to `sleeping` when `localYYYYMMDD(now) !== budgetCapDate`
    or user raises cap.

  * **Total spend** (`maxSpendUsd > 0 && totalSpend >= maxSpendUsd`): sets `budgetCap`; clears when
    user raises cap.

  * **Consecutive failures** (`>= maxConsecutiveFailures`): sets `paused` with reason; clears on
    `bh goal resume` (resets counter).

  * **Ambiguity** (unanswered `bh ask --thread <id>` with `pauseOnAmbiguity`): sets `needsYou`;
    clears on `bh answer` (which wakes the Goal).

* **Heartbeat Strings (`threadState()`):**

  * `running`: `Running · cycle <n>`

  * `sleeping`: `Sleeping · next in <X>m` (interval) | `Sleeping · waiting for <events>` (event) | `Sleeping` (continuous)

  * `shipping`: `Shipping milestone <n>…`

  * `needsYou`: `Needs you`

  * `budgetCap`: `Budget cap · $<X> today`

  * `paused`: `Paused · <reason>`

  * `resolved`: `Resolved`

* Update `bh nav` so `goals.needsYou` counts `needsYou`, `budgetCap`, and breaker-`paused`.

* Add `test/goal-breakers.test.mjs` and `test/goal-checkpoint.test.mjs`.

## 3.7 Legacy `mode: "goal"` Compatibility

* Read legacy `mode: "goal"` records as `kind: "goal"`, `type: "finite"`, one milestone
  (`"Pass all DONE criteria"`), and `goal.verify` holding the frozen contract.

* Keep `goal.mjs` contract, anti-tamper audit, git ratchet, and amendment flows intact; update
  `test/goal*.test.mjs` to the lead-driven flow without weakening any anti-tamper assertion.

# Phase 4: Tasks & Goals UI, Unified Thread View & Shared Composer

**Branch:** `refactor/phase-4-ui` (Split into **PR 4a \[4.1–4.4\]** and **PR 4b \[4.5–4.8\]**)

**Design constraints:** Claude-style light & dark themes, orange accent, radii outer `12` / controls
`10` / nested `8`, thin 1-line rows, no agent icons or coloured dots beside names (names keep agent
colour), no glyphs before thread titles (title colour = state via `look.js` `threadTone`), max 2
card nesting levels, reduced-motion aware.

## 4.1 Focus Owner (`mods/bot-herdr/focus.js`)

* Shared state `FOCUS_TARGET = "bot-herdr.focus-target"` `{ route, threadId, field, at }`.

* Exports: `setFocusTarget({ route, threadId, field })`, `focusTarget()`, `mayFocus(route, threadId)`.

* **Hard Rules:**

  1. Never call `.focus()` synchronously inside `render()` / `renderFrame()`. Focus only inside event
     handlers or a `cx.timer.after(1, …)` scheduled from a handler or from a new `FOCUS_TARGET.at`.

  2. Always gate `.focus()` on `mayFocus(myRoute, myThreadId)`.

  3. Delete old `FOCUS` stamp (`pages.js` line 42). Update `pages.js` `showPage()` and `openWork()`
     to write `FOCUS_TARGET`. Update `ctrl-shift-m` to target the active route + open thread.

* **Fix Audit 0.2 Causes 1–3:**

  * `chat.js`: remove render-time `.focus()` (lines 677–681) and 300ms init timer (line 246). Watch
    `FOCUS_TARGET.at` and schedule `cx.timer.after(1, () => this.composer.focus())` only when
    `mayFocus("chat", "main")`.

  * `chat.js` `#bh-feed` (line 769): replace `.on_mouse_down("left", foldBox)` with `.on_click(...)`
    that folds only when `!this.composer.focused && focusTarget().field !== "input"`. Never steal
    focus from an active input inside the feed.

  * `look.js`: remove `tab_index(0)` from `foldRegion()` (move `Esc` fold to composer key handler);
    export `keepPress` (`.on_mouse_down("left", (_e, cx) => cx.stop_propagation())`) and wrap every
    `Input`/`Textarea` inside scrolling regions with it.

* Add `test/focus.test.mjs` including a source-level tripwire test failing if any `mods/bot-herdr/*.js`
  calls `.focus()` directly inside `render`/`renderFrame` outside `timer.after`.

## 4.2 Per-Thread Composer Registry (`mods/bot-herdr/composers.js`)

* Exports: `composerFor(threadKey)`, `openComposer(threadKey, cx, opts)` (call from init/click
  handlers, never render), `closeComposer(threadKey)` (only when draft is empty).

* **`composer.js` updates:**

  * Keep Phase 1's module-level `keysBound` guard and `key`-prefixed IDs (`bc-${key}`, `bc-box-${key}`,
    etc., covering all \~40 element IDs).

  * Add `opts.target` (`() => address | null`) and `opts.agents` (`() => [...]`). Plain messages go to
    `target()`; `@mentions` resolve only among `opts.agents()`; `/stop` interrupts `target()`.

  * If `target()` is null (stopped/sleeping lead), call
    `bh thread wake <threadKey> --message "<text>"` (which logs and delivers the message atomically
    on boot) instead of racing `hc send`.

  * When `target()` is alive, call `bh say <threadKey> "<text>" --json` first and prefix the `hc send`
    payload with `[bh-turn:<n>] ` (Phase 2.2 dedupe).

  * Cap multiline growth at `maxRows = 10` in `textRows()` with `.overflow_y_scroll()` above 10 rows.
    Verify `Enter` sends and `Shift+Enter` inserts newline & expands height.

  * Key `pageComposer()` comment boxes as `comment-${threadKey}`.

* Wire `chat.js` to `openComposer("main", cx, …)`.

* Extend `test/page-composer.test.mjs` (disjoint IDs, `maxRows = 10`, single `bind_keys`, `enter` vs
  `shift-enter` bindings).

## 4.3 Master-Detail Tasks & Goals Pages (`mods/bot-herdr/workpage.js`)

* One `WorkPage` view (`props.view = "tasks" | "goals"`):

  * **Left pane (300px, collapses to back-arrow under 900px wide):** Search input + `[ + ]` button,
    grouped rows from `bh thread list --json --kind task|goal` ordered by `Needs you`, `Review`,
    `Running`, `Sleeping` (goals), `Paused`, `Done`.

    * Task row: title (state colour) / `2/5 steps · Running`.

    * Goal row: title (state colour) / `Milestone 2 of 4 · Sleeping · next in 42m`.

  * **`[ + ]` button:** Opens Main Chat composer prefilled with `/task ` or `/goal `. Add `/goal`
    command parsing to `mods/bot-herdr/route.js` alongside `/task` and `/plan`.

  * Keep `J`/`K`/`Enter`/`Space` list keys and `peek.js`.

  * Selecting a row calls `openComposer(id, cx, …)` and `setFocusTarget({ route, threadId: id })`.

  * **Right pane:** Renders `ThreadPane` for the selected thread.

## 4.4 Unified Thread View (`mods/bot-herdr/threadpane.js`)

Moved from `workpage.js` / `work.js`. Shared by Tasks and Goals.

* **Header (44px):** Title (state colour) · branch/worktree chip (`bh/<branch>`, tooltip = full path) ·
  spend/context pill (`$0.42 · 38% context`) · actions:

  * Task: `Pause` / `Resume`, `Resolve` (sends wrap-up & resolve instruction to the Sub-Orchestrator;
    if lead is stopped, offers manual `bh task resolve` override showing gate failures inline),
    `Reopen` when resolved.

  * Goal: `Pause` / `Resume`, `Wake now`, `Archive` (2-step confirm).

* **Tabs (`switch.js` segmented):** `Plan` (only when `stage === "planning"`, via `plandoc.js`),
  `Conversation`, `Steps` (Task) or `Milestones` (Goal), `Changes` (`diffreview.js`), `Agents`.

* **Conversation tab:** Reads `.bot-herdr/threads/<id>/conversation.jsonl` via `bh thread show` plus
  board notes and approvals. Lead & user turns render as chat bubbles; worker turns fold into single
  expandable activity rows (`Dev · Step 2 · Read src/route.js · 14s`). Keep `Summary / Normal / Verbose`
  (`V`) and `threadmap.js` fork map.

* **Steps / Milestones tab:** Relocated step cards from `work.js` (keeping `tasksview.js`/`steps.js`)
  or milestone rows with `doneWhen` criteria and shipped timestamps.

* **Changes tab:** Diff against `git.base` via `diffreview.js`.

* **Agents tab (Simple List, NO Graph):** Thread-scoped agents (`bh thread show` + live terminals
  labelled `bot-herdr.thread=<id>`, excluding `role=wake`). Columns: name (agent colour, no icon/dot),
  status, current activity line, `Open terminal`, `CLI` (`/cli`).

* **4.4b Thread-Scoped Questions Drawer (`drawer.js`):**

  * Mount `drawer.js` directly above `ThreadPane`'s composer filtered to open questions where
    `q.thread === this.threadId`.

  * Update `chat.js` to filter its questions drawer to `q.thread == null || q.thread === "main"`.

  * Answering a question in a Goal thread clears `needsYou` and wakes the Goal automatically.

* **Footer Composer:** `composerFor(id)` with placeholder `"Message the lead · @ a worker · /stop"`.

* Extend `test/threads-view.test.mjs`; point `test/m6-ui.test.mjs` and `test/render-resilience.test.mjs`
  at `threadpane.js`.

*(PR Split Point: 4.1–4.4 as PR 4a; 4.5–4.8 as PR 4b.)*

## 4.5 Main Chat Launch Cards

* `chat.js` polls `main`'s `conversation.jsonl` for `system` turns carrying `ref: <threadId>` and
  inserts one `{ kind: "launch", thread, at }` feed item per ID.

* Render compact launch card (radius 8, `c.fill`, 1px `c.edge`, zero inputs):
  `<Title (state colour)> · <2/5 steps · Running>   [Open thread ->]` (clicking calls
  `openWork(kind, id)`).

* Render `Shipped …` system turns as quiet 1-line notes.

* Add test cases in `test/feed-items.test.mjs`.

## 4.6 `Ctrl+K` Quick Jump (`mods/bot-herdr/jump.js`)

* Bind `ctrl-k` -> `bot-herdr.jump` in `keys.json` and wire `switch.js` to open dialog view `jump`.

* Dialog owns focus on open (`cx.timer.after(1, …)`). Searches Tasks, Goals, and Library (knowledge,
  scripts, learning guides, issues), max 8 per group, title matches ranked first, `J`/`K`/arrows +
  `Enter` to open, `Esc` to close.

* Export pure ranking helper and add `test/jump.test.mjs`; add `Ctrl+K` row to `keymap.js`.

## 4.7 Settings Additions (`mods/bot-herdr/settings.js`)

* **Sub-Orchestrator Card** right after Orchestrator: toggle `Same as Orchestrator` (`inherit: true`
  by default; toggling off exposes harness/model/effort controls).

* **Doctor Status Line** on both Orchestrator and Sub-Orchestrator cards from
  `bh doctor --role <role> --json`, plus a small `Retest` action (`bh doctor --role <role> --fresh`)
  and inline `c.danger` error display if `bh team save` refuses an incompatible harness.

* **General › Git isolation:** Labels `Worktree (default)`, `Branch`, `Off`.

* **General › Ship:** `Push after merge` toggle (default on).

## 4.8 Split & Delete `work.js`

1. Extract Knowledge methods from `work.js` into new `mods/bot-herdr/knowledge.js` (`export class Knowledge`);
   wire `library.js` (line 49) to `new Knowledge()`.

2. Move any remaining Plan helpers needed by the `Plan` tab into `plandoc.js`.

3. Delete `mods/bot-herdr/work.js`, remove `VIEWS.work` from `main.js`, update all imports and
   source-reading tests (`test/round5.test.mjs`, `goal-ui`, `chat-ui`, `resilience-ui`, `tasks-ui`,
   `improve`).

4. Verify `git grep -n -e "work.js" -e "new Work" -e "THREAD_SHOWN" -e "OPEN_THREAD" -e "FOCUS\b"`
   returns zero hits.

5. Run `npm test` and `npx tsc -p mods/bot-herdr/jsconfig.json`.