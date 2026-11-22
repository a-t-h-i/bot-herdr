## Summary
The Chat tab now opens its own Chat page, the one `Chat` instance. Threads has its own `Composer`, and its sends and answers are handed to that Chat through shared handoff lists.
The Chat sends each item once from its poll timer, even while hidden. 4 existing tests pin the old layout or Threads' embedded chat and need the Orchestrator to update them.

## Changes
- `layouts/bot-herdr.json`: pages stack child `{id:"chat", type:"block", content:{mod:"bot-herdr", props:{view:"chat"}}}` right after "home".
- `install.mjs`: `shouldMigrateRedesignLayout` now asks that the pages stack hold every one of `NEWEST_PAGES = ["home","chat"]` (`hasNewestPages` replaces `hasHomePage`). `installLayout`/`migrateLayout` already ship the target structure, so an installed layout gains the chat page on install.
- `pages.js`:
  - Removed `chat: ["threads"]` from WHERE and the OPEN_THREAD line for chat in `showPage`.
  - OUTGOING is now a list, `{ at, items:[{ at, text, content?, files?, steer?, from? }] }`, keeping the newest 20, so two sends written before the Chat's next poll can't overwrite each other. `handOff(key, item)` writes it and `handedSince(key, since)` reads it.
  - New keys: `QUESTIONS` (the Chat's open question sets), `ANSWERS` (answers given on another page's cards) and `BOUNCED` (a handed-off send that failed, for the page that wrote it).
  - `sendFromChat` uses `handOff`.
- `chat.js`:
  - `drainHandoffs(cx)` runs from the poll timer and from renderFrame (through `cx.timer.after(1)` when `handedNew()`). `outAt`/`answerAt` advance before each send, so nothing goes twice.
  - `shareQuestions()` publishes the open sets after each read and drop.
  - `returned` is now `page === "chat"`.
- `composer.js`:
  - `sendContent(content, files, cx, {steer, from})` queues on the existing `outboxQueue` behind any send in flight, keeping the mention chips (tokens), attachments and Ctrl+Enter steer.
  - `flushOutbox` takes both strings and these items. `dispatchContent` takes a `bounce` callback, called on a plan error or a failed send, which posts to BOUNCED.
  - `clearBox()` is extracted from dispatchContent's reset.
- `threads.js`:
  - `this.chat` is gone. The Composer is created with an `answered` hook, and `dispatchContent` is replaced on that instance by `handToChat`. That keeps the composer's own @ menu, attachments, the busy-target queue, steer, `/` commands (planned in the Chat) and the send animation.
  - `answerViaChat` posts ANSWERS. `chatQuestions()` draws the Chat's sets and hides ones answered here until the Chat drops them.
  - `takeBounced` puts a failed send back in an empty box and shows the error toast. Before, a failed send was put back in the box; this keeps that.
  - The typing guards, Esc and editGoal use `this.composer`. `openThread("orchestrator")` now opens the Chat page.
  - Removed: `chatPage`, and the FOCUS→open-Orchestrator branch in `follow` (the Chat page takes FOCUS itself).
- `RECIPE.md`: the Chat page bullet names the one Chat and the handoff.

## Brief Check
- The Chat tab, Ctrl+2 and Ctrl+Shift+M open the Chat page: met. `showPage("chat")` selects the pages child "chat" with no WHERE alias, and switch.js still routes "focus"/"chat" to `showPage("chat")`.
- Only one Chat exists, Threads uses its own Composer and its sends go through OUTGOING: met (threads.js init and `handToChat`).
- Every Threads composer feature kept (mentions, attachments, answering, focus): met.
  - Mentions and attachments travel as `content` and `files`.
  - Answering goes through QUESTIONS and ANSWERS.
  - Focus: the box focuses after a send and on editGoal, and the typing guards cover it.
  - Failure restore goes through BOUNCED.
- OUTGOING drained from the poll timer as well as renderFrame, never twice: met (verified below).
- Persistence and question polling only in the one Chat: met. Threads reads the published list and does not poll.
- tsc has no TS2304/TS2552 outside engine/: met (exit 0, no errors at all).
- `herdr-app check mods/bot-herdr`: met ("check passed: mods/bot-herdr").
- `bh check`: not met. 4 failing tests, all pinning the old behaviour (listed under Blockers). Its typecheck step reports "cannot run (typescript is not installed)" in this worktree; the npx tsc above covers it.
- `bh ui-audit --json`:
  - topLevelDestinations: 6, target 7. The counter counts the blocks in the `pages` stack (now 6). Terminals lives in the `stage` stack, so it isn't counted, and the counter is a ceiling, so 6 passes.
  - selectionStyles: 1 (tab and segmented are both accent-text+grey-fill).
  - renderErrors: {} (none).
- Exactly-once with the Chat page hidden: verified, see Verification.

## Verification
- `npx -y -p typescript@5 tsc -p mods/bot-herdr/jsconfig.json --noEmit`: exit 0, no diagnostics.
- `~/.local/bin/herdr-app check mods/bot-herdr`: check passed.
- `node --test test/*.test.mjs`: 4 failed, all expected (see Blockers); the rest pass.
- `node mods/bot-herdr/engine/bh.mjs ui-audit --json`: the figures above. The installed bh's ui-audit can't find install.mjs relative to its own folder, so the worktree's engine was used.
- `node .bot-herdr/tasks/t-20261122-cdxn/scripts/handoff_once.mjs .`: ok. It loads the real `pages.js`, `chat.js` and `composer.js` with herdr, gpui and fs stubbed, then:
  - writes two Threads sends (one with an @mention, an attachment and steer) and one answer before any poll;
  - runs `Chat.prototype.drainHandoffs` from two timer polls, checks `handedNew()` is false afterwards, then runs a render-scheduled drain;
  - asserts each message and the answer went out exactly once, in order, with files, steer and `from` intact;
  - starts a second Chat from the stored `at` and asserts it sends nothing again;
  - checks the Chat composer's `sendContent` waits behind a send in flight, then dispatches each queued item once with its bounce callback.
  - Not verified in the live app: whether herdr runs a hidden stack child's timers. The brief's design assumes it does.

## Blockers
Tests the Orchestrator needs to update (test/ is theirs):
- `test/install.test.mjs:212` (installLayout…), plus the same list at `:143` and `:177`: expects pages `[home, threads, agents, library, settings, …]`. Add "chat" after "home".
- `test/issues-view.test.mjs:238`: the same pages list. Add "chat".
- `test/learning-view.test.mjs:229` (and the order check at `:209`): the same list. Add "chat".
- `test/render-resilience.test.mjs:414`: asserts `safeRender(this.chat, cx` in threads.js. Threads no longer holds a Chat; the Chat page draws through main.js's boundary. Drop the assertion, or point it at the chat page.

## Knowledge Proposals
- Cross-page handoffs (OUTGOING, ANSWERS, BOUNCED) are append lists `{at, items}` written with `pages.js` `handOff` and read with `handedSince(key, sinceAt)`. A single `{text, at}` value loses a message when two are written before the reader's next poll.
- Threads' composer sends nothing itself: its `dispatchContent` hands content, files and steer to the one Chat, which sends from its poll, even while hidden.

## Script Proposals
- `.bot-herdr/tasks/t-20261122-cdxn/scripts/handoff_once.mjs`: loads mod files in Node with herdr, gpui-kit, gpui-base and fs/promises stubbed (export names collected from the mod's imports), to run real class methods without the app. It could become a shared `mod_harness` script.
