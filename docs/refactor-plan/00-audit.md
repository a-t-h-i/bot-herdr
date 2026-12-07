# 00. Codebase audit (spec section 5)

Checked against `main` at `6bc70ad`. Paths are from the repo root. `UI` means
`mods/bot-herdr/*.js` (the GPUI mod, JS run by herdr desktop). `engine` means
`mods/bot-herdr/engine/` (Node CLIs: `bh`, `bh agent`). `DATA` means
`<app home>/data/bot-herdr/` (`engine/lib/core.mjs` `DATA`). `.bot-herdr/` is the per-project store
(`engine/lib/core.mjs` `store(root, …)`).

Size today: UI and engine are about 38,800 lines of JS (`work.js` 2,884, `composer.js` 2,701,
`settings.js` 1,864, `bh.mjs` 1,705, `goal.mjs` 1,385, `chat.js` 1,364). `test/` has 95 files.

---

## 5.1 Cleanup blast radius

### Layout: `layouts/bot-herdr.json`

The `pages` stack (inside `stage`) has five blocks: `home`, `threads`, `agents`, `library`,
`settings`. `stage` has a second child `terminals` (herdr's own panes). `sidebar` › `nav` is the
`sidebar` view. `topbar` › `switch` is the top bar. `status` is the status bar.

`install.mjs` ships this layout and migrates an installed one (`migrateLayout`, `carryOwnPages`,
`carryActivePage`). Tests pin the current page ids: `test/install.test.mjs` lines 120-212 and
`test/learning-view.test.mjs` lines 209 and 229.

### Home

| What | Where |
|------|-------|
| View | `mods/bot-herdr/home.js` (483 lines) |
| Registered | `main.js` line 44 import, `VIEWS.home`, `MAIN_PAGES` (line 169), header comment line 4 |
| Page | `pages.js` `PAGES` (line 14), `layouts/bot-herdr.json` block `home` |
| Sidebar row and badge | `sidebar.js` `PLACES` (line 26), `needsYou()` reads `OPEN_COUNTS.home` / `HOME_NEEDS` |
| Signals it publishes | `signals.js` `HOME_NEEDS`, `needsYouCount`, `needsYouIds`, `withHomeCount`; written by `home.js` lines 70-79 and also by `agents.js` lines 119-120 |
| Keys | `rowkeys.js` `DESTINATIONS` (line 30, Ctrl+2), `keymap.js` rows `home` (lines 20-22) |
| CLI | `bh home [--json]`: `engine/bh.mjs` `case "home"` (line 1067) and help text; `engine/lib/home.mjs` (245 lines: `homeData`, `todaySpend`, `runningGoals`, `rankNeeds`, `fleetAgents`) |
| Other callers of `bh home` | `switch.js` `goal()` (line 263) reads `fleet.goals` for Ctrl+. |
| Tests | `test/home.test.mjs`; `test/rowkeys.test.mjs`; `test/keymap.test.mjs` (line 48 context list); `test/install.test.mjs`; `test/learning-view.test.mjs` |
| Audit | `engine/lib/ui-audit-spec.mjs` line 601 (`homeNeedsYou`), `ui-audit-fixtures.mjs` |

Keep from Home: `todaySpend()` (moves to the sidebar footer) and the needs-you ranking (feeds the
Tasks/Goals badges). Everything else goes.

### Agents page and the Graph

| What | Where |
|------|-------|
| View | `mods/bot-herdr/agents.js` (553 lines: team board, List / Graph switch, Tile button, bench) |
| Graph | `mods/bot-herdr/agentsgraph.js` (262), `mods/bot-herdr/agentsgraphlayout.js` (264: chains, moving dots, bench grid) |
| Registered | `main.js` line 46, `VIEWS.agents`, `MAIN_PAGES`, `isMainPage()` special case (line 187) |
| Page | `pages.js` `PAGES`, `WHERE.terminals = ["agents","terminals"]`, `showAgentsTab()` |
| Sidebar | `sidebar.js` `PLACES` row `agents`, its working-count badge |
| Keys | `rowkeys.js` `DESTINATIONS`, `keymap.js` row `agents` |
| Tests | `test/agents-graph.test.mjs` (only the graph); `test/rowkeys.test.mjs`; `test/keymap.test.mjs` |

Note: Terminals is reached through `showPage("terminals")` → `WHERE.terminals = ["agents", "terminals"]`,
which selects the `agents` page under the `terminals` stage. Removing Agents means Terminals needs
its own mapping (Phase 1 step 1.4).

### Sidebar Threads

`sidebar.js` lines 98-118 (the `bh-side-threads` list, `SHOWN = 12`, "All threads"), `threadRow()`
(Close / Delete on hover), `end()`. It reads `bh thread list` every 10 s.

The Threads page itself (`threads.js`, 1,047 lines) is also the home of the Main Chat today: the
sidebar's Chat opens `threads` with the `orchestrator` thread id (`pages.js` `WHERE.chat`,
`OPEN_THREAD`). So "remove Threads" is really "split `threads.js`": the Chat becomes its own page and
the thread view moves under Tasks / Goals. Related: `threadview.js` (pure models, keep),
`threadmap.js` (fork map, keep for the thread view), `peek.js` (keep for list peeks),
`diffreview.js` and `approvalcard.js` (keep, the thread view uses them).

Tests: `test/threads-view.test.mjs` (pure models, keep and extend), `test/m6-ui.test.mjs`
(reads `threads.js` source), `test/render-resilience.test.mjs`.

### Inline Slack-style threads in Main Chat

All in `chat.js`, added by `6bc70ad`:

- State: `threadTo`, `threadBoxes`, `threadItems` (lines 222-224), `kidsOpen`, `kidsHeights`.
- Drawing: `kids()`, `kidsHead()` ("View thread / Hide thread"), `kidsBody()`, `threadMessage()`,
  `threadReply()` (the "Reply in thread…" input, line 1268), `measureKids()`.
- Actions: `openKids()`, `replyTo()`, `threadKid()`, `threadBox()`, `sendThread()`.
- Feed helpers: `feed.js` `threadFilter()` (line 116), `threadMessages()` (line 125), and the
  `groupChildren()` call in `chat.js` `items()` (line 863).
- Tests: `test/feed-thread.test.mjs`.

`groupChildren` itself predates the inline threads (child reports folded into one row). Keep the
grouping, replace the inline-thread drawing with launch cards (Phase 4).

### Duplicate UI / state islands

- `work.js` (2,884 lines) is three pages in one view: Tasks (list + detail with Steps, Iterations,
  Board, Comments, Plan tabs), Plans (idea, questions, draft, rail), Knowledge. It holds three
  `pageComposer` instances (`inlineComposer`, `planComposer`, `taskComposer`, lines 355-377).
- `threads.js` creates its own `Work` (line 72) only to draw the Steps tab (`work.taskStepsTab`).
- `library.js` creates another `Work` for the Knowledge sub-tab (line 49).
- `tasksview.js`, `steps.js` are pure helpers for `work.js` (keep).

So the Tasks data is drawn in two places (Threads › Steps through `work.js`, and the old Tasks tab
inside `work.js` that nothing routes to any more), and Knowledge is a `work.js` tab hosted by Library.

### `bh board` scoping

`bh board post|read <task>` already takes a task id (`engine/bh.mjs` line 699). The leak is
elsewhere: many commands fall back to `T.currentTask(root)` ("the newest active task",
`engine/lib/tasks.mjs` line 226) when no id is given: `bh task show`, `bh check`, `bh goal …`,
`bh gate`, `bh scripts` records. With two Sub-Orchestrators running, a bare command in one thread
reads or writes the other's task. `agent.mjs` already sets `BH_TASK` for an agent started with
`--task` (line 894), but `currentTask()` ignores it. Fix in Phase 2.

### Runtime artifacts in git

| Path | Files | Size | Notes |
|------|-------|------|-------|
| `.bot-herdr/tasks/` | 538 | 55.8 MB | task dumps, reports, briefs, GIF frames (`t-20261112-8jkz/gif/all` alone is 234 PNGs) |
| `.bot-herdr/tmp/` | 79 | 2.0 MB | scratch |
| `.bot-herdr/reports/` | 7 | 0.2 MB | |
| `.bot-herdr/plans/` | 12 | 36 KB | |
| `.bot-herdr/knowledge/*.md` | 5 | 13 KB | **keep** (design, dev, orchestrator, qa, research) |
| `.bot-herdr/knowledge/archive/` | 52 | 91 KB | old folds; untrack |
| `data/bot-herdr/` | 64 | 0.3 MB | replies, sessions, briefs, activity, usage, tool caches: all runtime |

Why they are tracked: Settings › Repo history (`accessOf().repoHistory`, default **on**) runs
`applyRepoHistory` (`engine/lib/workspace.mjs` lines 166-216) which `git add -f .bot-herdr` and
pushes. Shared scripts are not under `.bot-herdr/` here; they live in `mods/bot-herdr/engine/scripts/`
and stay tracked.

The pack is 38.5 MB; untracking does not shrink history (see README).

---

## 5.2 The GPUI focus bug: root cause

Symptom: a secondary text input (the "Reply in thread…" box in Main Chat, and at times the
composer inside an open thread) shows a caret for a moment or not at all, and typing goes elsewhere.

### Cause 1 (the main one): the feed steals focus on mouse-down

`chat.js` line 769: the whole feed (`#bh-feed`) has
`.on_mouse_down("left", (_e, cx) => this.foldBox(cx))`. `foldBox()` (line 662) sets
`composer.expanded = false` and calls `this.handle.focus()` (line 665): it moves focus to the chat
page's own focus handle so typing can unfold the slim composer.

The inline reply `Input` is drawn **inside** `#bh-feed` (`kidsBody` → `threadReply`, line 1290). A
press on it focuses the input, then the event bubbles to `#bh-feed`, whose handler immediately takes
focus back. The input never keeps it.

`foldBox` bails out only when `this.commenting` is set (line 663). That is why the reply-comment box
(which sets `commenting`) works and the thread reply box does not. Nothing on the reply box calls
`cx.stop_propagation()` on mouse-down (compare `keepPress` at line 136, used for selectable text).

### Cause 2: the feed is itself a focus target

`look.js` `foldRegion()` (line 361) gives the feed `tab_index(0)` and a key handler. A focusable
ancestor plus a mouse-down handler that focuses something else is a fight GPUI resolves in bubble
order, so the result depends on where in the row you click.

### Cause 3: focus is set from render and from cross-view stamps

- `chat.js` `renderFrame()` lines 677-681 calls `this.composer.focus()` during render whenever the
  shared `FOCUS` stamp changed or the page just came back (`returned`).
- `chat.js` init line 246 focuses the composer 300 ms after start.
- `pages.js` `showPage("chat")` writes `FOCUS` (line 119). `sendFromChat()` (line 163) calls
  `showPage("chat")`, and `wakeGoal` / `startPlanTask` / `startPlanGoal` call `sendFromChat`. So a
  Resume on a Goal inside a thread sends the user back to Main Chat and moves the caret there.
- `threads.js` `follow()` lines 309-312: any change of `FOCUS` re-opens the Orchestrator chat,
  closing the thread you were in.

Any of these can fire while a thread input is focused and take the keyboard away.

### Cause 4: one composer instance is drawn in two places

`threads.js` owns a `Chat` (line 69) and the open thread's Conversation draws **that chat's composer**
(`conversationBody`, lines 751-782: `const composer = this.chat.composer` … `composer.render(...)`).
So Main Chat and every thread share one `TextareaState`, one draft, one attachment list, one open
pane, and one send target: a message typed in a thread goes to the space's Orchestrator, not to
that thread. `editGoal()` (line 852) also writes into that shared box.

### Cause 5: every composer instance re-binds the same keys and reuses the same ids

`Composer.init` calls `cx.bind_keys([...])` (`composer.js` line 263) for context `BotHerdr > Input`
every time one is made (Chat + three `pageComposer`s in each `Work` + one in `plandoc.js`). Every
composer draws `.id("bc")` and `.id("bc-box")`. Two composers under one parent share ids, and GPUI
keys element state (including focus and hover) by id path.

### What the shared composer must do (used in Phase 4)

1. No ancestor of an input may call `focus()` from `on_mouse_down`. Folding the composer on a feed
   press happens on `on_click` of empty feed space only, and only when the press did not start on a
   focusable child (check `cx.focused()` or a `pressedInput` flag set by the input's own mouse-down
   with `stop_propagation`).
2. Focus is only ever moved in event handlers or one `cx.timer.after(1, …)` scheduled from a
   handler, never inside `render`.
3. One focus owner per screen: `focus.js` keeps `activeFocusTarget = { route, threadId, field }`.
   A view may call `focus()` only when its `route` and `threadId` match the active one. The `FOCUS`
   stamp carries `{ route, threadId, at }` instead of a bare time.
4. One `Composer` instance per thread id (a `Map<threadId, Composer>` owned by the router), never a
   shared one. Each instance gets a unique id prefix: `bc-${threadKey}`, `bc-box-${threadKey}`.
5. `cx.bind_keys` runs once per app (module-level guard), not per instance.

---

## 5.3 Handover and brief pipeline

| Piece | Where | What it does |
|-------|-------|--------------|
| Agent brief | `engine/lib/team.mjs` `brief()` (line 108) | role files from `engine/roles/*.md`, tools, child-agent rules (lead only, `childAgents()` line 176), reporting contract (`reportSection()` line 71), worktree, knowledge, user instructions |
| Brief for CLI (non-headless) agents | `team.writeTemplate()` → hc template; `mods/bot-herdr/brief.js` (`teamBrief`, `orchestratorBrief`) for agents started from the composer |
| Brief file for headless agents | `engine/lib/agent.mjs` `runAgent()` writes `DATA/briefs/<key>.md` |
| Brief updates between turns | `agent.mjs` `briefUpdate()`: board entries since last turn, new comments, step changes |
| Handover today ("Handoff") | `agent.mjs` `handoff(marker)` (line 371): task title, `done`, one line per step. Used by `compactIfPending()` when Claude Code cannot compact or for other harnesses |
| Goal handover | `engine/lib/goal.mjs` `goalHandoff()` (line 1357): criteria verdicts, last lesson, tree |
| Trigger | `DATA/sessions/compact-pending.json`, written by `bh task status done`, `bh plan task`, and every Goal round |
| Spawn message | `engine/bh.mjs` `case "spawn"` (line 1306): free-text brief + "(You are … Your task is …)" + suggested scripts |

How turns are stored:

- **User messages to the Main Orchestrator**: only in the UI. `chat.js` keeps the feed in
  `localStorage` (`load("feed")` line 191, `save("feed")` line 272, keep 300). The engine never sees
  them, and there is no `feed.jsonl`.
- **Agent replies**: `DATA/replies/<terminal key>.jsonl` (one JSON per turn: `at, kind, name, text`),
  written by `agent.mjs` (line 655) and `bh reply`. Keyed by terminal address, not by task.
- **Tool calls**: not stored. `runner.mjs` `toolLine()` turns them into a one-line activity string
  written to `DATA/activity/<key>.json` (only the latest line).
- **Thread conversation in the UI**: `engine/lib/thread.mjs` `conversation()` (line 417) merges the
  replies of agents whose **names** match the task's agents, the user's task comments and the task
  board, sorted by time. Matching by name means two threads that both use "Dev" can show each
  other's replies.

Consequence: the "last 2 user + last 2 orchestrator messages" tail cannot be built from what is
stored today. Phase 2 adds `.bot-herdr/threads/<id>/conversation.jsonl`, written by the engine for
both sides.

---

## 5.4 Goals plumbing that already exists

A Goal today is a Task with `mode: "goal"` (`tasks.mjs` `newTask`, line 231) started by
`bh plan task <id> --as goal --max-spend N` (`bh.mjs` line 851-880, git isolation required).

- `engine/lib/goal.mjs` (1,385 lines): frozen DONE contract in `DATA/goals/<task>.json`, criteria
  verification (`verifyGoal`), anti-tamper audit, git ratchet refs
  (`refs/bot-herdr/goal/<task>/best`, `iter-<n>`), Gap Ledger (`iterations.jsonl`), amendments
  (propose / approve / reject, user only), states `running | waiting | paused | reached | stopped`,
  spend ceiling (`DEFAULT_MAX_SPEND_USD = 15`), `next()` deciding the next round,
  `buildRoundPrompt()`, `goalHandoff()`, single-driver PID claims (`acquireGoalClaim`).
- `engine/lib/goal-progress.mjs`: the goal row (gate, elapsed, retries left, judge's reason).
- CLI: `bh goal status|verify|log|progress|pause|resume|stop|recover|propose-amend|approve-amend|reject-amend`.
- Driver: the **Main Orchestrator's** `bh agent` process (`agent.mjs` lines 700-830:
  `maybeContinueGoal`, `scheduleGoalWait`, `ensureGoalClaim`). It drives only `T.currentTask()` when
  that is a goal, so one Goal at a time, and only while the Orchestrator's terminal is open.
- Waiting: `scheduleGoalWait()` uses `setTimeout` (5 s to 30 min) inside that process.
- UI: `threads.js` `goalRow()` (Pause / Resume / Edit / Clear), `work.js` `goalCriteriaStrip()`,
  `taskIterationsTab()`, `tasksview.js` `GOAL_START_PRESETS`, `switch.js` Ctrl+. (`keys.json`
  `ctrl-.` → `bot-herdr.goal`).
- Tests: `test/goal.test.mjs`, `goal-loop`, `goal-safety`, `goal-contracts`, `goal-qa-adversarial`,
  `goal-ui`.

Missing against the spec: wake triggers (interval / event), a Goal that outlives one task, milestones,
per-goal daily spend, consecutive-failure breaker as a per-goal setting, the heartbeat states
(`Sleeping · next in Xm`, `Budget Cap`), its own Sub-Orchestrator, and running more than one at once.
The verification loop (criteria, ratchet, anti-tamper) is good and is kept as the "verify" step of a
Goal cycle.

---

## 5.5 Running several leads at once

What exists:

- `bh spawn` starts an agent with `hc run --bg --name <name> --cwd <cwd>` (`bh.mjs` line 1388), or
  `bh agent` headless (`team.agentArgv`). Each is its own herdr terminal and its own OS process, so
  several can run at once.
- Task workspace: `bh task new --worktree` (or Settings › Git isolation) calls
  `W.createWorkspace()` (`workspace.mjs` line 222): branch `bh/<name>` and a worktree under
  `.bot-herdr/worktrees/<branch>`. Default is **off** (`core.mjs` `accessOf().git`).
- Child worktrees: an editing child gets its own worktree off the task tree
  (`W.createChildWorktree`), merged back with `bh merge <name> --task <id>` (staged, uncommitted).
- Spawn limits and budgets: `bh.mjs` `guardSpawn()` (line 299), `engine/lib/resilience.mjs`.

Isolation gaps for concurrent Sub-Orchestrators:

1. `currentTask()` fallback (see 5.1). Must honour `BH_TASK`.
2. Replies are keyed by terminal, and thread conversations match agents by name (5.3).
3. Questions (`engine/lib/ask.mjs`) store `from` (terminal address) and optional `plan`, no task or
   thread id. `bh answer` sends the answers with `hc send <from>`, which is fine for routing, but the
   UI cannot tell which thread a question belongs to.
4. Usage: `DATA/usage/<key>.jsonl` per terminal plus `.bot-herdr/tasks/<id>/usage.jsonl` per task.
   Per-goal daily spend needs the task-side file (exists) plus a thread id on each record.
5. The Goal driver lives in the Main Orchestrator's process (5.4).
6. The compact marker `DATA/sessions/compact-pending.json` is one file per app home: two leads
   finishing together overwrite each other's marker.

How the Main Orchestrator can be woken: messages reach a headless `bh agent` through its terminal
(`hc send <address> "<text>"` → stdin → `enqueue()`, `agent.mjs` lines 877-930). When it is mid-turn,
`enqueue` queues the message and prints "(Queued: it goes after this turn.)"; when idle, the turn
starts at once. When the Orchestrator is not running at all, nothing receives it. Phase 2's merge
queue uses exactly this, plus a file so nothing is lost when the Orchestrator is closed.
