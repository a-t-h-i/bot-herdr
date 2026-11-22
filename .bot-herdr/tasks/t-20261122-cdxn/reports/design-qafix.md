# QA gate fixes — t-20261122-cdxn (design-qafix)

## Summary
Fixed the four QA findings on the QA gate's task branch (intuitive-navigation): herdr-toast handoff gating, cold-start open requests, the CHAT_ALIVE restart race, and HANDOFF_KEPT. All checks pass; handoff_once.mjs extended for items 2 and 3.

## Changes
- mods/bot-herdr/toast.js — hand off the herdr toast only when a composer can show it: `composerDrawn()` = activePage "chat", or Threads with a thread open on Conversation (`threadComposerDrawn()` from threads.js). The setShared TOAST_KEY payload (action + timeout) is unchanged.
- mods/bot-herdr/threads.js — added `liveThreads` (the live Threads view, set in init) and `threadComposerDrawn()`; added `startRequestAt(request, now)` (window `START_REQ_MS` = 5000): a start request written within the window is one ahead so the first `follow()` opens it, older ones count as already seen; Threads.init seeds `openAt`/`taskAt` (OPEN_THREAD/OPEN_TASK) and `bouncedAt` (BOUNCED) through it.
- mods/bot-herdr/pages.js — HANDOFF_KEPT 20 → 100; `chatAlive()` now compares the beat's `run` with `currentRunId()` (module state, one id per app start).
- mods/bot-herdr/chat.js — the Chat's beat now writes `{ run: currentRunId(), at }` to CHAT_ALIVE.
- .bot-herdr/tasks/t-20261122-cdxn/scripts/handoff_once.mjs — heartbeat test updated for the {run, at} beat plus a previous-run case; new section asserting the cold-start request rule (`startRequestAt`: fresh is new, window edge is new, past the edge and old are seen, none is 0).

## Brief Check
QA item 1 — toast.js:29 handed every herdr notification to the composer while activePage() === "threads" (Threads list and non-Conversation tabs, incl. the "Open its terminal" follow toast).
- Met. `composerDrawn()` (toast.js:16) gates the handoff; the herdr toast now stays unless the Chat page shows or Threads has a thread open on Conversation (`openTab() === "conversation"`); the handoff payload with action/timeout is kept.

QA item 2 — cold-start open requests: chat.js:88-92 openFeedLink writes OPEN_TASK then showPage("tasks"); Threads init seeded taskAt from the just-written value, so follow() saw `at > taskAt` false and the task never opened.
- Met. Threads.init seeds `taskAt`/`openAt` via `startRequestAt(..., Date.now())` (threads.js:171-172): a write ≤ 5 s old is honoured once (cursor is one ahead); older writes read as already seen. Checked every other `{id, at}` request read in init (grep `shared( … at in init`): the request reads are openAt/taskAt/bouncedAt, all seeded; Work's render-time read has no seen-cursor (opens any write), the Composer's noteAt is a take-in stamp, not a request.

QA item 3 — "Sent when Chat opens" skipped after restart: CHAT_ALIVE persisted, so for ~45 s after a restart `chatAlive()` read true before the Chat ran.
- Met. The beat now carries `run: currentRunId()`; `chatAlive()` returns false for a beat whose run differs (pages.js:72-75). `handToChat`'s `early` flag (threads.js:322) is therefore true on cold start, so the "Sent when Chat opens" toast shows.

QA item 4 — HANDOFF_KEPT 20 drops the oldest silently.
- Met. Raised to 100 (pages.js:56).

## Verification
- `npx -y -p typescript@5 tsc -p mods/bot-herdr/jsconfig.json --noEmit` — exit 0, no output.
- `~/.local/bin/herdr-app check mods/bot-herdr` — pass (check passed: mods/bot-herdr).
- `node --test test/*.test.mjs` — 693 pass, 0 fail, 1 skipped.
- `bh check` — pass.
- `node .bot-herdr/tasks/t-20261122-cdxn/scripts/handoff_once.mjs .` — ok, 7 items, each once (hidden, late start, restart, fresh install; plus new cold-start and previous-run beats).
- Live app not driven (no screenshots).

## Knowledge Proposals
- Cold-start requests: a page that opens requests via `setShared(key, { id, at })` must seed its "already seen" cursor in init through `startRequestAt()` (threads.js:62) so a write before the page started is still honoured once.

## Script Proposals
- None.

## Pushback
- Observation (not in scope, left as is): the Composer seeds `noteAt` from a possibly-stale herdr toast (composer.js:191, `takeNotes` at 892-898), so a toast handed over before the Composer inits is still swallowed on the Chat page during the cold-start window — pre-existing, and worth a note for the Orchestrator.
