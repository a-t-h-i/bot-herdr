## Summary
Flat top bar with seven labelled tabs (Ctrl+1..7), the Terminals page, the follow toast, one row of thread tabs, needs-you only on Home and the Home spend link are all done.
Blocked: the Chat page as its own view. Chat stays drawn inside Threads, reached from the Chat tab, Ctrl+2 and Ctrl+Shift+M.

## Changes
- pages.js: PAGES is home, chat, threads, agents, terminals, library, settings, all labelled (`gear` dropped). `showPage("terminals")` switches only the stage, so the top bar stays. Every other id selects the pages stack. `activePage()` returns "terminals" while the stage shows the panes. `showAgentsTab` and the `terminals` WHERE entry are removed. `chat` still maps to threads (see Blockers).
- switch.js: renders all seven tabs; the gear and icon-only render are gone. They fit by `tabfit.js fitStyle` (drop icons, then shrink padding) and never wrap or hide. `follow()` never calls showPage. Off the Terminals page, outside HOLD, it posts a `notify` "Open its terminal" (info, timeout 5000). Its action is `layout.select {stack:"stage", child:"terminals"}`, which is the one command `showPage("terminals")` runs. The previous toast is closed first (`closeOverlay(lastId)`), so they never stack.
- tabfit.js: new pure `fitStyle(labels, room, styles, {gap, icon})` built on `fitTabs`.
- toast.js and composer.js: when toast.js hands a notification to the composer (Threads page), it now passes `action` and `timeout`. Before, the composer dropped the action. It shows as an "Open" button for the given duration.
- rowkeys.js: DESTINATIONS has 7 entries, so Ctrl+1..7. keymap.js: the Ctrl+1..7 row and a Ctrl+Shift+M row. The "Ctrl+1..5" comments are updated (home, agents, threads, library, settings).
- agents.js: SUB_TABS and the Fleet | Terminals control are removed. Agents shows only the fleet. The terminals strip keeps only Tile / Single pane, aligned right.
- threadview.js: SUB_TABS is Conversation, Plan, Steps, Board, Changes, Iterations (`goal: true`). Added `threadTabs(goal)`, `LIST_ORDER` (no needsYou) and `groupOf` (needsYou rows go to Working). `groupThreads` uses them.
- threads.js: the pinned Orchestrator row is removed, so J/K start at row 0. One row of tabs, with Iterations only for a Goal. Board and Iterations use `work.taskBoardTab` and `work.taskIterationsTab`. The Plan tab shows the plan document plus the task's Comments (`work.taskCommentsTab`). Steps, Board and Iterations share `taskBody`. The filter chips use groups, so there is no "Needs you" chip.
- work.js: the detail tab row is removed (`taskDetailTabs`, `taskPlanTab`, `openFullPlan`, `detailTab` state, `detailTabCounts` import). Expand/Collapse all stays as `stepsToolbar`. `taskTabBody` shows steps only. The empty Comments line no longer mentions "the bar below".
- home.js: the spend line is a link (role link, label, tooltip, Enter/Space via `activates`, hover fill) to `showPage("metrics")`.
- main.js: view comments updated. RECIPE.md: intro, What you see, How it behaves and Done when describe the new structure.

## Design choices
- tab fit order: icons + 16px pad → no icons 16px → 12px → 8px
- Threads icon: page-tasks; Chat icon: page-chat; Terminals icon: page-terminals
- needs-you threads in the list: grouped with Working, amber ◆ glyph kept
- composer toast action label: "Open"

## Brief Check
1. PAGES order and labels, Settings labelled, Ctrl+1..7, `?` map: **met**.
2. Old ids still route: chat and tasks/plans → threads, terminals → stage, knowledge/learning/scripts/issues → library sub-tab, metrics → settings usage. Terminals selects the stage child, all others the pages stack: **met**, except that `chat` does not yet open its own page (Blockers).
3. Chat page: **not met** (Blockers). The pinned row is removed, J/K start at the first thread, and Ctrl+Shift+M still opens the chat.
4. Agents has no SUB_TABS; Terminals keeps the top bar plus the tile strip: **met**.
5. follow(): toast instead of jump, 5 s, replaces the last one: **met**. Not run live: the auto-dismiss relies on herdr honouring `timeout`, and the replace on the notify id being the overlay id that `closeOverlay` takes.
6. One row of thread tabs, Iterations only for a Goal, work.js second row removed, Comments inside Plan, "Full plan" deleted: **met**. `grep -rn "Full plan" mods/bot-herdr --include=*.js` → nothing.
7. Needs-you group removed from Threads; Home tab keeps its badge: **met**.
8. Home spend → Settings › Usage: **met**.
9. RECIPE.md updated: **met**.

Plan acceptance checked by reading code only (no live app): top bar of seven plus Ctrl+1..7 (PAGES and DESTINATIONS), Terminals full screen and no Agents sub-tab, the sidebar toast, one row of sub-tabs with no "Full plan", and old route ids (WHERE plus the showPage terminals branch). "Composer one click from cold start" is met through Chat tab → Threads' Orchestrator chat. "Answering removes it on the next poll" was not changed.

## Verification
- `npx -y -p typescript@5 tsc -p mods/bot-herdr/jsconfig.json --noEmit`: 0 errors outside engine/ (no TS2304/TS2552).
- `herdr-app check mods/bot-herdr`: check passed.
- `bh check`: FAIL. Its typecheck "cannot run (typescript is not installed)" in this worktree; the npx tsc above is clean. 689 tests pass, 4 fail, 1 skipped. All 4 pin the old structure and need the Orchestrator's test update:
  - test/rowkeys.test.mjs "view-local Ctrl+1..5…" (Ctrl+2 now chat, Ctrl+6/7 valid)
  - test/threads-view.test.mjs "the thread list groups by state with Needs you first…" and "search and the one state filter…" (needsYou now grouped with Working)
  - test/threads-view.test.mjs "breadcrumb and sub-tabs" (SUB_TABS now adds Board, Iterations)
- `bh ui-audit --json` (run from worktree engine): topLevelDestinations 5 (target 5), selectionStyles 1, renderErrors {} (0), pass true. Destinations are counted from the layout's pages stack, which I may not edit. It becomes 6 or 7 once the `chat` child is added, depending on how the Terminals stage is counted.

## Blockers
- **Chat page can't be lifted out of Threads cleanly.** Threads keeps its own `Chat` instance: its thread Conversation, `editGoal` and typing guards all use `this.chat.composer`. A second Chat block in the layout would mean two Chat instances. Each would save the same `feed`/`seen` storage, send every OUTGOING message twice, and poll questions twice. Sharing one instance doesn't work either: `cx.notify()` from its timers only redraws the view that created it (gpui-kit.d.ts:403). The fix needs a decision. Either Threads' conversation gets its own Composer that hands sends to the Chat page, or Chat keys persistence and OUTGOING to one owner.
- Once that is decided: add layouts/bot-herdr.json pages child `{id:"chat", content:{mod:"bot-herdr", props:{view:"chat"}}}` after home (board contract #1) and update the install.mjs check. Then in pages.js, delete the `chat: ["threads"]` WHERE line and the OPEN_THREAD line in showPage. Also widen chat.js:676 `returned` to `page === "chat"`.

## Knowledge Proposals
- herdr `notify({action:{name,args}})`: toast.js runs it with `run(name,args)`, so a layout command such as `layout.select` works as a toast action. Composer handoffs must carry action and timeout or the action is lost.
- ui-audit topLevelDestinations counts the layout's pages stack, not PAGES.
