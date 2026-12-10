# Phase 4: Tasks and Goals pages, the thread view, the shared composer

Goal: the real Tasks and Goals pages (list on the left, thread on the right, like Claude Code
Desktop), one thread view for both, one composer implementation used by Main Chat and every
thread with the focus bug gone for good, launch cards in Main Chat, Ctrl+K quick jump, and the
Settings additions from Phase 2.

Branch: `refactor/phase-4-ui`. Two PRs: **4a** (focus, composer registry, thread view, pages) and
**4b** (launch cards, Ctrl+K, Settings, `work.js` split).

Read first: [00-audit.md](00-audit.md) section 5.2 (the focus causes). Every rule in "What the
shared composer must do" is a requirement here.

UI checks: `npx tsc -p mods/bot-herdr/jsconfig.json` and `npm test` (pure view-model tests). No
browser tests. The user checks on Windows after each PR.

Design rules that still apply (project notes): Claude-style light and dark only; orange accent;
radii outer 12, controls 10, nested 8; thin one-line rows; no agent icons and no coloured dots by
names (names keep agent colour); no glyph before thread titles, title colour = state
(`look.js` `threadTone`); max two card nesting levels; springy motion that respects reduced motion;
nothing may say the old app's name.

---

## 4.1 Focus owner: `mods/bot-herdr/focus.js` (new)

```js
// One place decides who may take the keyboard.
export const FOCUS_TARGET = "bot-herdr.focus-target"; // shared: { route, threadId, field, at }

export function setFocusTarget({ route, threadId = null, field = "composer" })  // writes FOCUS_TARGET
export function focusTarget()                                                   // reads it
export function mayFocus(route, threadId)  // true only when the target's route and threadId match
```

Rules (put them in the file's header comment too):

1. A view calls `.focus()` on anything only inside an event handler, or in one
   `cx.timer.after(1, …)` scheduled from a handler or from a change it saw in `FOCUS_TARGET`
   (compare `at` with the last one it handled). **Never inside `render`.**
2. Before focusing, check `mayFocus(myRoute, myThreadId)`.
3. `pages.js` `showPage(id)` sets `FOCUS_TARGET = { route: id, threadId: <open thread for that
   page or null>, field: "composer" }`. Opening a thread sets it with that thread id.
4. The old `FOCUS` stamp (`pages.js` line 42) is deleted. `keys.json` `ctrl-shift-m` (command
   `focus`) becomes `setFocusTarget({ route: shownPlace(), threadId: <open one> })` so it focuses the
   composer of the page you are on, not always Main Chat.

Changes that this forces (audit 5.2 causes 1-3):

- `chat.js`: delete lines 677-681 (focus in `renderFrame`) and line 246 (focus 300 ms after init).
  Replace with a `FOCUS_TARGET` watcher: in `renderFrame`, if `focusTarget().at > this.focusAt` and
  `mayFocus("chat", "main")`, schedule `cx.timer.after(1, () => this.composer.focus())` and store
  `at`. (Scheduling from render is allowed; calling `focus()` in render is not.)
- `chat.js` feed (line 769): replace `.on_mouse_down("left", foldBox)` with `.on_click(...)` that
  folds only when `!this.composer.focused && !this.typingCount` (nothing editable has the keyboard).
  `foldBox()` no longer calls `this.handle.focus()` unless the composer is folded **and** no input in
  the feed has focus.
- `look.js` `foldRegion()`: drop `tab_index(0)` from the feed (keep `role("log")` and the label). Esc
  to fold moves to the composer's own key handler.
- Every `Input` / `Textarea` drawn inside a scrolling region gets a wrapper with
  `.on_mouse_down("left", (_e, cx) => cx.stop_propagation())` (reuse `chat.js` `keepPress`, export it
  from `look.js` as `keepPress`).

Tests: `test/focus.test.mjs` (new, pure): `mayFocus` matches only route + thread; stale `at` is
ignored. And a source-level guard in the same file: read every `mods/bot-herdr/*.js`, find each
`render(` / `renderFrame(` method body, and fail if it contains `.focus()` not wrapped in
`timer.after`. (Simple regex over the method text is enough; it is a tripwire, not a parser.)

## 4.2 One composer per thread: `mods/bot-herdr/composers.js` (new)

```js
// threadKey: "main" for Main Chat, else the task or goal id.
export function composerFor(threadKey)            // the existing one, or null (never creates during render)
export function openComposer(threadKey, cx, opts) // creates once (call from a handler or init), returns it
export function closeComposer(threadKey)          // drops it when the thread is closed and its draft is empty
```

`opts` = `{ placeholder, target: () => address | null, agents: () => [...], onSent }`.

Changes in `composer.js`:

1. `cx.bind_keys([...])` (line 263) runs once per app: guard with a module-level `let keysBound = false`.
2. The constructor takes `key` (the thread key). Every element id is prefixed:
   `.id(\`bc-${key}\`)`, `bc-box-${key}`, `bc-tools-${key}`, `bc-pane-${key}`, … (search the file for
   `.id("bc` and `.id(\`bc`; 40-odd ids). Key contexts stay `BotHerdr`, `BotHerdrMenu`,
   `BotHerdrPane`: actions dispatch to the nearest one, which is this instance's.
3. Send target: today `send()` routes through `route.js` `plan()` to the space's Orchestrator
   (`orchestratorOf`). Add `this.target` (from `opts.target`). When set, a message without an
   `@mention` goes to `this.target()`; `@name` resolves only among `opts.agents()` (the thread's own
   agents). `/stop` interrupts `this.target()`. When the target is null (lead not running), the send
   runs `bh task wake <id>` / `bh goal wake <id>` first, which restarts the lead with a rotation
   handover, then sends.
4. Every send also runs `bh say <threadKey> "<text>"` (Phase 2 2.2) so the engine log has your turn.
5. Max height: add `this.maxRows = 10`. `textRows()` (line 1620) returns `Math.min(maxRows, …)`, and
   the textarea gets `.overflow_y_scroll()` when the text needs more rows. Enter sends and
   Shift+Enter inserts a newline already (`enter` → `bot_herdr_send`; the textarea's own Shift+Enter
   inserts); keep both and add a test that the binding list has `enter` but not `shift-enter`.
6. `pageComposer()` (line 2679) stays for comment boxes (plan line comments, task comments). They get
   keys too: `openComposer(\`comment-${threadKey}\`, …)`.

Main Chat: `chat.js` init uses `openComposer("main", cx, { target: () => orchestratorOf(...)?.address })`.

Tests: `test/page-composer.test.mjs` extend: two composers have no id in common; `textRows` caps at
10; bindings are installed once when two are made.

## 4.3 Tasks and Goals pages: `mods/bot-herdr/workpage.js`

Replaces the Phase 1 placeholder. One class `WorkPage`, `props.view` = `"tasks"` or `"goals"`.

Layout (master-detail, like Claude Code Desktop):

```
┌ list 300px ─────────────┬ thread (rest) ─────────────────────────────────────┐
│ Search            [ + ] │ Header: title · branch badge · $ pill · Pause …   │
│ NEEDS YOU               │ Tabs: Conversation | Steps (Milestones) | Changes | Agents
│  Fix Safari export      │                                                    │
│  2/5 steps · Running    │ Timeline …                                         │
│ RUNNING                 │                                                    │
│  …                      │ [ composer ]                                       │
└─────────────────────────┴────────────────────────────────────────────────────┘
```

- List: rows from `bh thread list --json --kind task|goal` (add `--kind` to `thread.mjs`
  `runThreadCli`). Group by state (needs you, review, running, sleeping (goals), paused, done).
  Task row: title (state colour) on line 1; `2/5 steps · Running` on line 2. Goal row: title;
  `Milestone 2 of 4 · Sleeping · next in 42m` (heartbeat from Phase 3). `+` starts a new one: it
  opens the Main Chat composer with `/task ` or `/goal ` typed (the Main Orchestrator creates it, as
  the spec says). J/K/Enter/Space work as in today's `threads.js` (`listKeys`). Peek stays
  (`peek.js`).
- Under 900px wide the list collapses to a back-arrow header on the thread (one pane at a time).
- Selecting a row calls `openComposer(id, cx, …)` (in the click handler) and `setFocusTarget({ route,
  threadId: id })`.

## 4.4 The thread view: `mods/bot-herdr/threadpane.js` (new)

Moved out of today's `threads.js` (`threadPage`, `conversationBody`, `entry`, `machineEntry`,
`goalRow`, `planBody`, `stepsBody`, Changes / diff code, approvals, fork, review comments). One
class `ThreadPane` used by both pages.

**Header** (one row, 44px): title (state colour, truncated) · git badge (`bh/<branch>` in a nested
8px-radius chip; worktree icon when `git.mode === "worktree"`; tooltip: path) · context/spend pill
(`$0.42 · 38% context`; spend from `bh thread show` cost, context from the lead's last turn usage,
Phase 3) · actions on the right: Task: `Pause` / `Resume`, `Resolve` (runs `bh task resolve`
dialog: asks for the summary, shows gate failures inline), `Reopen` when resolved. Goal: `Pause` /
`Resume`, `Wake now`, `Archive` (two-step confirm, `plandoc.js` `arm`/`armed`).

**Tabs** (segmented, `switch.js` `segmented`): `Conversation`, `Steps` (Task) or `Milestones`
(Goal), `Changes`, `Agents`. A planning-stage Task also shows `Plan` first (decision #1;
`plandoc.js` draws it as today).

**Conversation**: entries from `.bot-herdr/threads/<id>/conversation.jsonl` (via `bh thread show`,
which now reads it, Phase 2 2.1 step 7) plus board entries and approvals. Lead and user turns as
chat bubbles; worker actions folded into one activity row per worker turn:
`Dev · Step 2 · Read src/route.js · 14s` (from the turn's `tools` list: first tool line, step from
the Work Order, duration from the turn timestamps). Click unfolds the tool lines. Summary / Normal /
Verbose (`V`) stays.

**Steps / Milestones**: the step cards from `work.js` `taskStepsTab` / `stepCard*` moved into
`threadpane.js` (with `tasksview.js` / `steps.js` helpers unchanged). Milestones: one row each,
status word, `doneWhen` lines, shipped time.

**Changes**: today's Changes body and `diffreview.js` (diff against `git.base`).

**Agents**: rows of the thread's agents only: from `bh thread show` `agents` plus live terminals
labelled `bot-herdr.thread=<id>`. Row: name (agent colour, no icon, no dot) · status word · current
activity line · `Open terminal` (calls `openTerminal(address)`) · `CLI` for headless agents (sends
`/cli` to it). No graph.

**Composer** at the foot: `composerFor(id)`, placeholder `Message the lead · @ a worker · /stop`.

Delete after the move: `threads.js` (already moved in Phase 1), `threadmap.js` only if the fork map
is dropped (keep it: it draws in the Conversation tab when a thread was forked).

Tests: `test/threads-view.test.mjs` extend `threadview.js` models: activity row text from a turn,
heartbeat text, header pill text. `test/m6-ui.test.mjs` and `render-resilience` point at
`threadpane.js`.

## 4.5 Launch cards in Main Chat

- When Main starts a task or goal, `bh task new --lead` / `bh goal new` append a `system` turn to
  thread `main` with `ref: <thread id>` (Phase 2 2.2).
- `chat.js` reads the `main` log's `system` entries with a `ref` every poll (`POLL_MS`) and inserts
  a feed entry `{ kind: "launch", thread: id, at }` once per id.
- Drawing (`chat.js` `launchCard(c, e)`): one row, nested radius 8, `c.fill`, 1px `c.edge`:
  `Fix Safari export · 2/5 steps · Running   Open thread →`. Title in state colour; the middle
  updates from `bh nav`/`bh thread list` data the chat already polls; `Open thread →` calls
  `openWork(kind, id)`. No input inside the card.
- `Shipped …` system turns draw as a quiet one-line note under the card.

Tests: `test/feed-items.test.mjs`: a `system` turn with `ref` becomes exactly one launch entry even
after repeated polls; a ref to a deleted thread draws as `(removed)`.

## 4.6 Ctrl+K quick jump: `mods/bot-herdr/jump.js` (new)

- `keys.json` global: `"ctrl-k": "bot-herdr.jump"`. `switch.js` `nextCommand` loop:
  `else if (command === "jump") openJump()`.
- `openJump()` opens a dialog view (`{ "view": "jump" }`, registered in `main.js` `VIEWS`, opened the
  way `pick.js` dialogs are). One search input (focused in its own init via `cx.timer.after(1, …)`;
  this is a dialog, it owns focus while open), then results: Tasks, Goals, Library (knowledge files,
  scripts, learning guides, issues), max 8 per group, J/K or arrows, Enter opens, Esc closes.
- Data: `bh thread list --json`, `bh knowledge list --json`, `bh scripts --json`,
  `bh learn list --json`, `bh issues list --json` (cached for the dialog's life).
- Matching: case-insensitive substring over title and id, title hits first.

Tests: `test/jump.test.mjs` (pure ranking function in `jump.js` exported separately).
`keymap.js` adds `row("global", ["Ctrl+K"], "Jump to a task, goal or Library item")`.

## 4.7 Settings additions

`mods/bot-herdr/settings.js`:

- Agents: a **Sub-Orchestrator** card after the Orchestrator card. Top row: switch
  `Same as Orchestrator` (on by default = roster `inherit: true`). Off shows the usual harness /
  model / effort controls. Under it, a status line from `bh doctor --role sub-orchestrator --json`:
  `Can run bh and hc` or the failure line. Same status line on the Orchestrator card.
- Saving a roster that `bh team save` refuses (decision #4) shows the refusal line under the card in
  `c.danger` and keeps the previous value.
- General › Git isolation: options `Worktree (default)`, `Branch`, `Off`.
- General › Ship: `Push after merge` on/off (Phase 2 2.8), hint "Main merges resolved threads into
  main, checks, then pushes."
- Repo history labels from Phase 1.

## 4.8 Split `work.js` (2,884 lines) and finish the cleanup

After 4.3-4.4 nothing routes to `work.js`'s Tasks or Plans views.

1. Move the Knowledge view (`work.js` knowledge methods: `syncKnowHandles`, `adoptKnowledge`,
   `pickAgent`, `deleteEntry`, `deleteKnowledgeNote`, `pushKnowUndo`, `undoKnowledgeDelete`,
   `cardHandles`, `saveKnowledge`, `editNote`, and the knowledge part of `render`) to a new
   `mods/bot-herdr/knowledge.js` exporting `Knowledge`. `library.js` line 49 uses `new Knowledge()`.
2. Move the plan parts that the thread's Plan tab still needs (`plansView` helpers that are not in
   `plandoc.js`) into `plandoc.js`.
3. Move step-card drawing into `threadpane.js` (4.4).
4. Delete `work.js`. Update `main.js` (`VIEWS.work`), `doc.js`, `steps.js`, `signals.js`,
   `tasksview.js`, `skillsview.js`, `library.js` imports (see `git grep -n "work.js"`), and tests
   `test/round5.test.mjs`, `goal-ui`, `chat-ui`, `resilience-ui`, `tasks-ui`, `improve` that read its
   source.
5. `git grep -n -e "work.js" -e "new Work" -e "THREAD_SHOWN" -e "OPEN_THREAD" -e "FOCUS\b"`: no hits.

## Done when

- Tasks and Goals pages show a list and a thread side by side; the thread has header, tabs and its
  own composer.
- Typing in a thread's composer, a comment box, the review box or the fork box keeps the caret.
  Clicking around the feed, ticking timers and other pages never take it. Switching threads keeps
  each thread's draft.
- A message in a thread goes to that thread's lead; `@worker` reaches that thread's worker only.
- Main Chat shows launch cards, no inline threads.
- Ctrl+K finds tasks, goals and Library items.
- `work.js` is gone; `npm test` and the UI typecheck pass; the user confirms on Windows.
