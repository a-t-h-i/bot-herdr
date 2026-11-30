## Summary
PASS. The two first-gate majors are fixed and reproduce clean; every acceptance criterion is met, with `bh check`, `tsc`, the full test suite, `herdr-app check`, `ui-audit`, `handoff_once.mjs` and two extra behavioural probes passing.
One minor, not live-confirmed: the Chat and Threads composers keep separate "last note" cursors for one shared notification slot, so a toast taken on one can replay when the other next renders.

## Changes
None. Review only; no implementation file was edited.

## Findings
- **[minor] A herdr notification can be taken twice, once by each composer.** `toast.js:33-39` writes one `TOAST_KEY`; `composer.js:191` seeds each Composer's `noteAt` at init and `composer.js:891-895` advances only that instance's cursor, never clearing the shared slot. The Chat page and the Threads Conversation page now have separate composers (introduced by the Chat split), so with both alive a note taken on one has `at > noteAt` on the other. Repro if the hidden copy does not re-render: use Chat, then open a Threads Conversation, pick an agent in herdr's sidebar (toast shows), then open Chat → the same "Open its terminal" toast can show again. Not blocking: a single fix is a shared "taken at" marker or clearing `TOAST_KEY` in `takeNotes`.
- **[info] `topLevelDestinations` still reads 6, not 7** (`ui-audit.mjs` `destinationsOf` counts only the `pages` stack; Terminals is the `stage` child). This is the known pre-existing minor in the brief; the counter is a ceiling and the drawn bar has seven.
- **[info] `fitStyle` has no repository test** (previous minor, unchanged). I measured it instead: see Verification.

## Brief Check
- **1. Seven labelled tabs, Ctrl+1..7, narrowest fit, no wrap: met.** `pages.js:13` PAGES has Home, Chat, Threads, Agents, Terminals, Library, Settings; `rowkeys.js:30` DESTINATIONS matches; `keymap.js:19` lists Ctrl+1..7. Fit measured with the real `textWidth`/`fitStyle`: tightest style needs 369 px, and at a 480 px bar with the window buttons the room is ~374 px, so no label is hidden and the bar is one non-wrapping `h_flex` (switch.js:335-364). The audit renders `switch` with no error.
- **2. Old route ids still route: met.** `pages.js:34-44` WHERE maps tasks/plans→threads, knowledge/learning/scripts/issues→library sub-tabs, metrics→settings/usage; `chat` and `terminals` are real destinations in `showPage` (pages.js:157-170).
- **3. Chat own page; Threads send exactly once, never-opened and restart: met.** `node .../handoff_once.mjs .` → "ok — 7 items, each once (hidden, late start, restart, fresh install)". Cold-start seeding verified with the real `startRequestAt` + `Threads.follow`: fresh request opens the task, a 60 s old request does not, a request written after init still opens.
- **4. Terminals full screen with top bar; Agents no sub-tabs: met.** Terminals is the layout `stage` child; `agents.js` no longer draws Fleet | Terminals (only the Tile control strip), `showPage("terminals")` selects the stage (pages.js:158-160).
- **5. Sidebar never switches; toast 5 s, replaces not stacks: met on a page.** `switch.js:282-297` only calls `notify` with `timeout: 5000` and closes the previous overlay; it never runs `showPage`. New gating verified: `toast.js` `composerDrawn()` hands over on Chat and Threads-Conversation, and draws herdr's own toast on Home, the Threads list and other tabs. Repeated identical "Open its terminal" pushes reuse one queued toast (`toasts.js` push) with duration 5000. Cross-page replay is the minor above.
- **6. One row of thread tabs, Iterations only for a Goal, Comments in Plan, no "Full plan": met.** `threadview.js:22-33` SUB_TABS is Conversation | Plan | Steps | Board | Changes (+ Iterations for a goal); `threads.js:906-916` Plan body contains Comments; no "Full plan" string remains outside the RECIPE sentence saying it is gone.
- **7. Needs-you only Home, badge kept, spend line → Settings › Usage: met.** `threadview.js:36-39` folds needsYou into Working; `home.js:71-80` publishes the Home count; `switch.js:364` badges only Home; `home.js:319-338` opens `showPage("metrics")` → Settings › Usage.
- **8. Grey-fill selection only: met.** `ui-audit` selectionStyles 1, detail `tab:accent-text+grey-fill` and `segmented:accent-text+grey-fill`; no underline/outline/pill style in the result.
- **9. No t21-td97 feature unreachable: met.** Audit `features` all present (threads, goalRow, home needs-you, live summary, peek, approval card, diff review, view modes); Board/Iterations/Comments reachable from the thread's tabs and the plan sheet.
- **10. ui-audit: met (with the known 6).** `pass: true`, `renderErrors: {}`, `selectionStyles: 1`, `failures: []`, `topLevelDestinations: 6` (brief's known minor).
- **11. First-gate fixes: all four addressed.**
  - Toast swallowed on Threads list — **PASS**: gating probe shows home/list/plan/terminals hand off false (herdr toast drawn), Chat and Threads-Conversation true.
  - Cold-start Chat task link — **PASS**: fresh OPEN_TASK opens via the real `follow`; old does not.
  - CHAT_ALIVE restart race — **PASS**: a beat from a previous run reads not alive; a stale beat reads not alive; same-run fresh reads alive (`handoff_once` section 6).
  - HANDOFF_KEPT 20→100 — **PASS**: `pages.js:56`.

## Verification
- `node ~/.config/herdr-app/mods/bot-herdr/engine/bh.mjs check` — PASS (lint/typecheck/tests; the changed-file pass reported no targeted checker, so the two direct checks below are the evidence).
- `node_modules/.bin/tsc -p mods/bot-herdr/jsconfig.json --noEmit` — exit 0, no output.
- `timeout 600 node --test test/*.test.mjs` — 693 pass, 0 fail, 1 skipped.
- `~/.local/bin/herdr-app check mods/bot-herdr` — "check passed".
- `node mods/bot-herdr/engine/bh.mjs ui-audit --json` — pass true, renderErrors {}, selectionStyles 1, failures [], topLevelDestinations 6 (known).
- `node .bot-herdr/tasks/t-20261122-cdxn/scripts/handoff_once.mjs .` — ok: 7 items, each once (hidden, late start, restart, fresh install).
- `node /tmp/opencode/toastgate.mjs` — toast gating home=false, chat=true, threads-list=false, terminals=false, threads-conversation=true, threads-plan=false; cold-start follow opens t-cold, ignores old, opens after-init t-later.
- `node /tmp/opencode/tabfit.mjs` — seven labels need 481 px at roomiest style and 369 px at tightest; all fit at 480 px and above.
- `node -e` on `toasts.js` — three identical "Open its terminal" pushes: same toast, waiting 0, duration 5000, action kept.

## Knowledge Proposals
- One shared notification slot (`TOAST_KEY`) with one cursor per consuming composer is not exactly-once: a page switch can replay the last note. Prefer a single taken marker (or clear the slot after taking) when two composers are live.

## Script Proposals
- Add the two `/tmp` probes to `.bot-herdr/tasks/t-20261122-cdxn/scripts/handoff_once.mjs` (or a test) so the toast-gating branches and the `startRequestAt`→`follow` path stay covered permanently.

## Blockers
None.
