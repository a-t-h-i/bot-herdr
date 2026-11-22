## Summary
The Chat's handoff cursors (outAt/answerAt) are now saved in its own localStorage, so a Chat that starts late sends everything handed over before it, and a restart resends nothing.
herdr has no way to start a hidden stack child without showing it, so a Threads send made while Chat isn't running shows the toast "Sent when Chat opens" with an "Open Chat" button. Nothing is dropped.

## Changes
- mods/bot-herdr/chat.js — new exported `handoffCursor(key, list)`: uses the saved cursor if there is one. On a first-ever run it seeds from the shared `at` (no history replayed), but starts before the first `early` item. Init uses it for outAt/answerAt. `drainHandoffs` saves each cursor as it moves forward. Chat writes the `CHAT_ALIVE` heartbeat at init and every `CHAT_BEAT_MS`.
- mods/bot-herdr/pages.js — `CHAT_ALIVE`, `CHAT_BEAT_MS` (20s), `chatAlive(now)` (a beat younger than 45s counts as alive). `sendFromChat` marks its item `early` when no Chat is running. The OUTGOING doc now lists `early`.
- mods/bot-herdr/threads.js — `handToChat` marks the item `early` when no Chat is running, and in that case shows the toast "Sent when Chat opens" with { label: "Open Chat", run: showPage("chat") }.
- .bot-herdr/tasks/t-20261122-cdxn/scripts/handoff_once.mjs — extended (cases below).

## Brief Check
- Durable cursor, not seeded from shared; first run seeds from shared `at`: met (`handoffCursor`, script cases 1, 3, 4). One addition: on a first run, items flagged `early` (handed over while no Chat ran) are not skipped. Without this, a fresh install where the user sends from Threads before ever opening Chat would still lose that message, and the toast's promise would be false (script case 5).
- Chat running before anything is handed to it, without moving the page: not possible, see Blockers. Fallback toast done.
- Exactly-once, script covers late start after two Threads sends and restart with a saved cursor: met.
- tsc has no TS2304/TS2552 outside engine/: met (exit 0, 0 matches).
- `herdr-app check mods/bot-herdr`: met ("check passed").
- `node --test test/*.test.mjs`: met (694 tests, 693 pass, 1 skipped, 0 fail).
- Script passes: met.

## Verification
- `node .bot-herdr/tasks/t-20261122-cdxn/scripts/handoff_once.mjs .` — ok. Cases: (1) first run doesn't replay old items; (2) a hidden Chat sends 2 messages + 1 answer once each, through repeated poll and render drains, with steer/files/from kept; (3) a restart with the saved cursor resends nothing; (4) Chat not running, two Threads sends, then Chat starts: both go once, and a later restart resends neither; (5) fresh install, never opened: the early sends go once, the earlier history doesn't; (6) a fresh heartbeat reads alive and a 60s-old one doesn't; plus the earlier composer queue case.
- `npx -y -p typescript@5 tsc -p mods/bot-herdr/jsconfig.json --noEmit` — exit 0.
- `~/.local/bin/herdr-app check mods/bot-herdr` — check passed.
- `node --test test/*.test.mjs` — 693 pass, 1 skipped, 0 fail.
- `bh check` — PASS (typecheck + 694 tests).

## Blockers
- herdr cannot start a hidden stack child without showing it. AGENTS.md:896 says "A copy starts the first time it shows". The only command that affects a stack child is `layout.select`, which shows it. Starting Chat from Switch would mean selecting chat and then selecting back, which flashes the Chat page and steals focus (Chat focuses its composer at 300ms). So I didn't do it; the toast fallback covers this case. Moving Chat out of the stack (for example into an always-shown 0-size block) would be a layout or architecture change and needs approval.

## Notes
- The heartbeat is rewritten every 20s, not on every poll, because every `setShared` re-renders all mods.
- Answers can't be handed over while Chat isn't running: Threads' question cards come from the Chat's shared QUESTIONS, so they only exist once it runs. No toast is needed there.
- What's left is at-most-once: the cursor is saved when an item is taken. If the app quits while that item is still in the Chat composer's in-flight queue, the item is gone. This was already true before this change.

## Knowledge Proposals
- herdr cannot start a stack child without showing it (`layout.select` is the only way). Anything that needs a hidden page's copy running must handle "not started yet": keep a durable cursor and tell the user when they act while it isn't running.
