# Phase 1: cleanup and navigation

Goal: delete Home, Agents + Graph, sidebar Threads and the inline chat threads; stop tracking
runtime files; ship the new sidebar (Chat, Tasks, Goals, Terminals, Library, then the spend footer
and Settings). Tasks and Goals are **placeholder pages** in this phase that reuse today's thread
list filtered by kind; the real master-detail pages come in Phase 4.

Branch: `refactor/phase-1-cleanup-nav`. One PR.

Read first: [00-audit.md](00-audit.md) sections 5.1 and 5.2.

Decision used: #1 (Plans fold into Tasks). If the user picks "Plans stay in Library" instead, step
1.6 adds a `plans` Library sub-tab (the `work.js` Plans view) and Tasks filters plans out.

---

## 1.1 Untrack runtime files

Do this first, in its own commit, so the diff of the rest of the phase is readable.

1. Edit `.gitignore` (repo root). Add:
   ```
   # bot-herdr runtime state (never commit)
   /data/bot-herdr/
   /.bot-herdr/*
   !/.bot-herdr/knowledge/
   /.bot-herdr/knowledge/*
   !/.bot-herdr/knowledge/*.md
   ```
   and remove the now-redundant line `.bot-herdr/tasks/*/shots/` and `data/bot-herdr/logs/`.
2. Run:
   ```
   git rm -r -q --cached .bot-herdr data/bot-herdr
   git add .bot-herdr/knowledge/*.md .gitignore
   ```
3. Check: `git ls-files .bot-herdr data` must print exactly the five
   `.bot-herdr/knowledge/{design,dev,orchestrator,qa,research}.md` files.
4. Commit: `Stop tracking runtime files under .bot-herdr and data`.

Do **not** delete the files on disk; the user's running app may still read them.

### Make Repo history match

Today Settings › Repo history `on` force-adds all of `.bot-herdr/` (`engine/lib/workspace.mjs`
`trackHistory`, line 176). Change it so `on` means "knowledge only":

- `engine/lib/workspace.mjs`:
  - `HISTORY_PATHS` → `[".bot-herdr/knowledge", ".gitignore"]`.
  - `trackHistory()`: write the ignore block from step 1 (a new `setHistoryBlock(file, "knowledge")`
    that replaces `setHistoryEntry`), then `add -f -- .bot-herdr/knowledge/*.md .gitignore`.
    Never add `.bot-herdr/tasks`, `tmp`, `reports`, `plans`, `worktrees`, `threads`.
  - `untrackHistory()`: write the block with `.bot-herdr/` fully ignored (today's behaviour).
  - `headTracksHistory()`: unchanged.
- `mods/bot-herdr/settings.js` line 1154: labels become `[["on", "Knowledge pushed"], ["off", "Local only"]]`;
  the hint when on: `"Only .bot-herdr/knowledge/*.md is committed; tasks, threads and logs stay local."`
- `engine/lib/core.mjs` `accessOf()`: no change (default stays on, which now means knowledge only).

Tests: extend `test/repo-history.test.mjs`: after `applyRepoHistory({on:true})` in a temp repo with
`.bot-herdr/tasks/x/a.json` and `.bot-herdr/knowledge/dev.md`, `git ls-files` lists only the
knowledge file and `.gitignore`.

Optional follow-up (not in this PR, the user decides): rewrite history with `git filter-repo
--path .bot-herdr/tasks --path .bot-herdr/tmp --path data/bot-herdr --invert-paths` and force-push
`main` to cut the clone from 38.5 MB. Everyone with a clone must re-clone after.

---

## 1.2 Delete Home

Delete files:

- `mods/bot-herdr/home.js`
- `test/home.test.mjs`

Move, then delete:

- `engine/lib/home.mjs`: move `todaySpend()` and its helper `projectUsage()` to
  `engine/lib/metrics.mjs` (export `todaySpend`). Move `rankNeeds()` and the `*Needs()` helpers it
  uses (`openAskQuestions`, `threadNeeds`, `reviewNeeds`, `questionNeeds`, `approvalNeeds`, `issueNeeds`) to a new
  `engine/lib/nav.mjs` (see 1.5). Then delete `home.mjs`. `runningGoals`, `fleetAgents`,
  `headerText`, `homeText`, `homeData`, `runHomeCli` are deleted with it.

Edit:

- `mods/bot-herdr/main.js`: remove the `Home` import, `home` from `VIEWS`, `"home"` from
  `MAIN_PAGES`, the `{ "view": "home" }` header comment line.
- `engine/bh.mjs`: remove `case "home"` (line 1067), its import, and the `bh home` help line
  (replace the "Redesign foundation" help block heading with "Threads").
- `mods/bot-herdr/switch.js` `goal()` (line 262): read `bh nav --json` (1.5) `goals` instead of
  `bh home`.
- `mods/bot-herdr/signals.js`: delete `HOME_NEEDS`, `needsYouCount`, `needsYouIds`,
  `withHomeCount`. Keep `OPEN_COUNTS`, `arrivedIds`, `newlyDone`.
- `mods/bot-herdr/keymap.js`: delete the three `home` rows.
- `engine/lib/ui-audit-spec.mjs`: delete the `homeNeedsYou` entry (line 601) and any fixture for it
  in `ui-audit-fixtures.mjs`; update `ui-audit-baseline.json` by running `bh ui-audit --baseline write`
  only if the audit can run here, otherwise remove the `home*` keys by hand.

## 1.3 Delete Agents and the Graph

Delete files:

- `mods/bot-herdr/agents.js`
- `mods/bot-herdr/agentsgraph.js`
- `mods/bot-herdr/agentsgraphlayout.js`
- `test/agents-graph.test.mjs`

Edit:

- `main.js`: remove `Agents` import, `VIEWS.agents`, `"agents"` from `MAIN_PAGES`, the
  `isMainPage()` special case for `agents`/`terminals` (line 187), the header comment line.
- `pages.js`: remove `showAgentsTab()`. `WHERE.terminals` changes in 1.4.
- `keymap.js`: delete the `agents` row.
- `signals.js`: keep `isTiledLayout`, `withTiledPanes`, `tileAddresses` (the top bar's Tile button
  in `switch.js` uses them).
- Settings › Agents (the roster section in `settings.js`) is **not** the Agents page: keep it.

## 1.4 Layout and page ids

`layouts/bot-herdr.json`, the `pages` stack becomes (order matters, it is the stack order):

```json
"children": [
  { "id": "chat",     "type": "block", "content": { "mod": "bot-herdr", "props": { "view": "chat" } } },
  { "id": "tasks",    "type": "block", "content": { "mod": "bot-herdr", "props": { "view": "tasks" } } },
  { "id": "goals",    "type": "block", "content": { "mod": "bot-herdr", "props": { "view": "goals" } } },
  { "id": "library",  "type": "block", "content": { "mod": "bot-herdr", "props": { "view": "library" } } },
  { "id": "settings", "type": "block", "content": { "mod": "bot-herdr", "props": { "view": "settings" } } }
]
```

and `"active": "chat"`. The `stage` stack keeps `pages` and `terminals` as today.

`pages.js`:

- `PAGES` = chat, tasks, goals, library, settings (with icons `page-chat`, `page-tasks`,
  `page-goals`, `page-library`, `page-settings`). `icons/page-tasks.svg` exists. Add
  `icons/page-goals.svg` (copy the stroke style of `page-tasks.svg`; a flag). Delete
  `icons/page-home.svg` once nothing uses it.
- `WHERE`: `chat: ["chat"]`, `terminals: ["terminals"]` (stage only), `plans: ["tasks"]`,
  `threads: ["tasks"]` (old links land on Tasks), `knowledge|learning|scripts|issues` unchanged,
  `metrics: ["settings","usage"]`.
- `showPage(id)`: `terminals` selects `stage → terminals` and leaves `pages` as it is; every other id
  selects `stage → pages` and then the page. Remove the `OPEN_THREAD` write for `chat`.
- `shownPlace()`: returns `"terminals"` when the stage shows terminals, else `activePage()`.
- `openThread(id)` is replaced by `openWork(kind, id)` (`kind` = `"task" | "goal"`), which writes
  `OPEN_WORK = "bot-herdr.open-work"` `{ kind, id, at }` and shows that page. Keep `openThread` as a
  thin wrapper that looks up the kind (ids starting `g-` are goals after Phase 3; until then every
  id is a task) so old callers keep working.
- `sendFromChat()` must **not** call `showPage("chat")` any more (audit 5.2 cause 3). It only writes
  `OUTGOING`. The Main Chat sends it whether it is on screen or not (it is always mounted: a stack
  keeps hidden children alive).

`main.js`: register `chat: Chat` (exists), `tasks: WorkPage` and `goals: WorkPage` (new, 1.6).
`MAIN_PAGES` = `chat, tasks, goals, library, settings, work, issues, learning, scripts, metrics`.

`install.mjs`: `migrateLayout` maps old page ids to new ones before carrying the active page:
`home → chat`, `threads → chat`, `agents → tasks`. `carryOwnPages` keeps any page id the user added
that is not in `["home","threads","agents"]`. Update `test/install.test.mjs` (lines 120-212) and
`test/learning-view.test.mjs` (lines 209, 229) to the new five ids.

`rowkeys.js` `DESTINATIONS` = `["chat", "tasks", "goals", "terminals", "library"]` (Ctrl+1..5).
Settings has no number (it is in the footer). `keymap.js` `views` row text:
`"Chat, Tasks, Goals, Terminals, Library: the sidebar's order"`, keys Ctrl+1..Ctrl+5.

## 1.5 `bh nav`: one call for the sidebar

New `engine/lib/nav.mjs` and `case "nav"` in `bh.mjs`. `bh nav --json` returns:

```json
{
  "at": "2026-12-07T10:00:00.000Z",
  "tasks": { "open": 3, "needsYou": 1, "review": 0, "working": 2 },
  "goals": { "open": 1, "needsYou": 0, "running": 1, "sleeping": 0, "paused": 0 },
  "needs": [ { "kind": "question", "thread": "t-…", "text": "…", "ref": "q-…" } ],
  "today": { "costUsd": 1.23, "tokens": 48200 }
}
```

- `tasks.*` and `goals.*` count rows from `listThreads()` (`engine/lib/thread.mjs`). Until Phase 3,
  a task with `mode === "goal"` counts as a goal, every other task or plan as a task.
- `needs` is `rankNeeds(...)` moved from `home.mjs`, each item carrying its thread id.
- `today` is `todaySpend(new Date(), root)` from `metrics.mjs`.
- Plain text output: `Tasks 3 (1 needs you) · Goals 1 · Today $1.23 · 48k tokens`.

Test: `test/nav.test.mjs` (new): a temp project with one active task with an open question, one
goal-mode task, and a usage record for today; assert the JSON above. Reuse the fixture helpers from
`test/home.test.mjs` before deleting it.

## 1.6 Sidebar

Rewrite `mods/bot-herdr/sidebar.js`:

- `PLACES` = Chat (`page-chat`), Tasks (`page-tasks`), Goals (`page-goals`), Terminals
  (`page-terminals`), Library (`page-library`).
- Delete the threads list block (lines 98-118), `threadRow()`, `end()`, `hovered`, `armed`,
  `ending`, `problem`, `threads()`, `needsYou()`, and the imports of `threadRows`, `groupThreads`,
  `drawnOrder`, `bh`, `THREAD_SHOWN`, `openThread`.
- `load()` calls `bhJson(["nav"])` every 10 s (keep `REFRESH_MS`).
- Badges, drawn by `row()` as today (`count`, `countTone`):
  - Tasks: `tasks.needsYou` in `c.stateNeedsYou` when > 0; else `tasks.review` in `c.textMuted`
    when > 0; else nothing.
  - Goals: `goals.needsYou` in `c.stateNeedsYou` when > 0; else nothing.
  - Nothing on Chat, Terminals, Library.
- A flexible spacer (`div().flex_1()`) where the threads list was.
- Footer, above the Settings row, inside the same bordered foot: one line,
  `Today $1.23 · 48k tokens`, `TYPE_SCALE.metadata`, `c.textMuted`, truncated, no icon, not
  clickable. Hidden in the rail (narrow) layout; in the rail the Settings icon's tooltip says the
  line instead. Format tokens with `numbers.js` `compact()`.
- Settings row as today.

Main Chat page: `chat.js` becomes a page of its own (`view: "chat"`) instead of living in
`threads.js`. It already is a full view (`VIEWS.chat`); only its `activePage() === "threads"` checks
change to `"chat"` (`renderFrame`, line 679).

Tasks / Goals placeholder (this phase only): new `mods/bot-herdr/workpage.js` exporting `WorkPage`.
It reuses the list half of `threads.js` (`listPage`, `filterBar`, `listBody`, `threadRow`) and the
open-thread half (`threadPage`, conversation, plan, steps, changes, peek), filtered by
`props.view` (`tasks` shows rows whose kind is task or plan, `goals` rows whose task `mode` is
goal). The simplest safe way: `git mv mods/bot-herdr/threads.js mods/bot-herdr/workpage.js`, rename
the class, add the kind filter in `rows()`, and delete the `ORCHESTRATOR` / `chatPage` / `this.chat`
parts (the chat is its own page now). Its conversation composer is replaced in Phase 4; until then
it keeps a **separate** `Composer` per page (`new Composer({...})` in `init`), never the chat's.

Delete `mods/bot-herdr/threads.js` (moved). Update `test/m6-ui.test.mjs` and
`test/render-resilience.test.mjs` to read `workpage.js`.

## 1.7 Remove inline threads from Main Chat

`mods/bot-herdr/chat.js`:

- Delete `threadTo`, `threadBoxes`, `threadItems` (lines 222-224) and the methods `threadMessage`,
  `threadReply`, `threadKid`, `replyTo`, `threadBox`, `sendThread`.
- `kidsHead` / `kidsBody` go back to the simple folded group of child reports (the version before
  `6bc70ad`: `git show 6bc70ad^:mods/bot-herdr/chat.js`, `kids`, `kidsHead`, `kidsBody`,
  `kidReport`). No input inside the feed.
- `items()` (line 863): `groupChildren(mine, (e) => this.childEntry(e, byAddress))` (drop
  `threadFilter`).
- `feed.js`: delete `threadFilter` and `threadMessages`.
- Delete `test/feed-thread.test.mjs`; move any `groupChildren` assertions in it to
  `test/feed-items.test.mjs`.

Launch cards replace these in Phase 4; between the phases child reports show as the folded group.

## 1.8 Library

`mods/bot-herdr/library.js`: sub-tabs stay Knowledge, Learning, Scripts, Issues. With decision #1
(Plans into Tasks) nothing else changes here. The `Work` instance it makes for Knowledge stays until
Phase 4 splits `work.js`.

## 1.9 Test and check list

- Deleted: `test/home.test.mjs`, `test/agents-graph.test.mjs`, `test/feed-thread.test.mjs`.
- Changed: `test/rowkeys.test.mjs` (DESTINATIONS), `test/keymap.test.mjs` (contexts become
  `["global","views","threads"]`; rename the `threads` rows' context to `work` in `keymap.js` and
  here), `test/install.test.mjs`, `test/learning-view.test.mjs`, `test/m6-ui.test.mjs`,
  `test/render-resilience.test.mjs`, `test/repo-history.test.mjs`.
- New: `test/nav.test.mjs`, and a layout test in `test/install.test.mjs`: the shipped layout's
  `pages` ids are exactly `["chat","tasks","goals","library","settings"]`.
- Run `npm test` and `npx tsc -p mods/bot-herdr/jsconfig.json`.
- Run `git grep -n -e home.js -e agents.js -e agentsgraph -e "view: \"home\"" -e HOME_NEEDS -e threadFilter -e "Reply in thread"`:
  no hits outside `docs/`.

## Done when

- Sidebar shows Chat, Tasks, Goals, Terminals, Library, a spacer, the `Today` line, Settings.
- Ctrl+1..5 open those five. The app opens on Chat.
- Tasks and Goals open lists (placeholder) and a thread opens on click.
- No Home, Agents, Graph or sidebar threads anywhere. No input inside the Main Chat feed.
- `git ls-files .bot-herdr data` lists only the five knowledge files.
- `npm test` and the UI typecheck pass. The user installs on Windows and confirms the sidebar.
