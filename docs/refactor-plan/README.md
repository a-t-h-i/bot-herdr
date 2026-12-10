# bot-herdr refactor and Goals plan

This folder is the plan for the refactor described in the handoff spec (cleanup, new navigation,
3-tier Main Orchestrator / Sub-Orchestrator / Worker split, Work Orders, merge gate, Goals engine,
one shared composer). It is a plan only: no feature code changes in this branch.

It was written against `main` at `6bc70ad` (2026-11-25). Every file path, line number and command
below was checked against that commit. If `main` has moved, re-check a line number before you edit
by it; search for the quoted code instead of trusting the number.

## How to use it

Read in this order:

1. [00-audit.md](00-audit.md): what the code does today, answering the spec's audit checklist
   (section 5). Read it before any phase. Every later step points back here.
2. [01-phase1-cleanup-nav.md](01-phase1-cleanup-nav.md): delete Home, Agents + Graph, sidebar
   Threads, inline chat threads; untrack runtime files; new 5-item sidebar with badges and the spend
   footer.
3. [02-phase2-engine-core.md](02-phase2-engine-core.md): thread ids everywhere, handover upgrade,
   Work Orders in `bh spawn`, Sub-Orchestrator, resolution gate and the merge queue.
4. [03-phase3-thread-goals-runtime.md](03-phase3-thread-goals-runtime.md): one `WorkThread` record
   for Tasks and Goals, the wake scheduler, cycle checkpoints, circuit breakers, heartbeat states.
5. [04-phase4-ui-composer.md](04-phase4-ui-composer.md): Tasks and Goals pages (list + thread), the
   thread view, the shared composer and the focus fix, Ctrl+K.

Each phase file has: goal, files to delete / change / add (exact paths), schemas, migration steps,
tests to add or change, and a "done when" list. A phase is one PR. Do the phases in order: later
phases assume the earlier ones landed.

## Rules for whoever builds this (human or model)

- One phase per branch and PR. Do not start a phase until the previous PR is merged.
- Never write the old app's name anywhere (code, comments, docs). `test/engine.test.mjs` greps for it.
- Commits are authored as `a-t-h-i` with the user's own account email. No `Co-Authored-By` lines.
- Checks per phase: `npm test` (engine and pure view tests) plus
  `npx tsc -p mods/bot-herdr/jsconfig.json` (the UI typecheck `bh check` already runs). No browser
  tests. herdr itself cannot run in the cloud: the user checks UI phases on Windows
  (`git pull`, then `node install.mjs --switch`) and sends a screenshot if something looks wrong.
- Default access stays `standard`. Never make agents run with permissions off by default.
- Agents must still be able to start child agents, and their briefs must say exactly how.
- When a step says "delete", delete the file and every import of it. Then run
  `git grep -n "<name>"` and fix every hit before moving on.
- When the plan and the code disagree, the code wins: stop, write down what you found under the
  phase's "Notes from the build" heading, and ask before guessing.

## Open decisions (spec section 4)

These need the user's answer before the phase that uses them. Each has a recommendation; the plan
is written for the recommended answer and says what changes if the answer is different.

| # | Question | Recommendation | Used in |
|---|----------|----------------|---------|
| 1 | Plans: Library tab, or a `planning` stage inside a Task thread? | **Decided 2026-12-07: fold into Tasks.** A plan becomes a Task thread in `planning` stage; plan line comments, questions and execution stay in one thread. Library keeps Knowledge, Scripts, Issues, Learning. | Phase 1 (nav), Phase 3 (stage), Phase 4 (UI) |
| 2 | Finite and perpetual Goals? Per-milestone merges? | **Decided 2026-12-07: both kinds**, and **yes** to per-milestone `ready-to-merge` signals. A finite Goal resolves on its last milestone; a perpetual one runs until archived. Each finished milestone goes through the same resolution gate and merge queue without closing the Goal. | Phase 3 |
| 3 | Sub-Orchestrator card in Settings, or always share the Main one? | **Decided 2026-12-07: own card that inherits.** A `Sub-Orchestrator` card in Settings › Agents whose harness, model and effort default to "Same as Orchestrator" until changed. | Phase 2 (engine), Phase 4 (Settings card) |
| 4 | Warn or block sandboxed harnesses on orchestrator roles? | **Decided 2026-12-07: block on save, warn in `bh doctor`.** Settings refuses to put a harness that fails the `bh` + `hc` probe on the Orchestrator or Sub-Orchestrator role, and says why. `bh doctor` reports the same for every role. Worker roles are only warned. | Phase 2 |
| 5 | Worktree by default for Tasks and Goals in git repos? | **Decided 2026-12-07: yes.** Default `worktree` inside a git repo with at least one commit; `--no-git` and Settings `Off` stay as manual overrides; `branch` stays available. | Phase 2 |

## Things the audit found that change the spec slightly

Short list; details are in [00-audit.md](00-audit.md).

- There is no `feed.jsonl`. The Main Chat feed lives in the UI's `localStorage` (`chat.js` `load`/`save`
  of the key `feed`), and the engine never sees user messages. Agents' replies are in
  `<app home>/data/bot-herdr/replies/<terminal>.jsonl`. The handover's "last 2 user + last 2
  orchestrator messages" therefore needs a new per-thread log the engine writes
  (`.bot-herdr/threads/<id>/conversation.jsonl`, Phase 2).
- There is no Sub-Orchestrator today. The one Orchestrator runs every task itself and spawns
  workers. Goals today are a "verification loop" mode of a task (`task.mode = "goal"`, frozen DONE
  criteria, git ratchet) that the Main Orchestrator drives inside its own process (`agent.mjs`
  `maybeContinueGoal`), and only one Goal can be driven per project at a time (the PID claim in
  `engine/lib/goal.mjs`).
- `bh task resolve` already exists and means "resolve the user's comments". `bh merge` already exists
  and means "merge a child worker's worktree into the task's tree". The plan keeps `bh merge` for
  that, frees `bh task resolve` for the new gate (comments move to `--comment <cid>` / `--all-comments`),
  and names the Main Orchestrator's queue `bh ship`.
- `.bot-herdr/` is committed on purpose today: Settings › Repo history (`repoHistory`, on by default)
  commits and pushes the whole folder (`engine/lib/workspace.mjs` `applyRepoHistory`). Untracking
  without changing that setting would bring the files straight back. Phase 1 narrows it to
  `.bot-herdr/knowledge/*.md` only.
- `data/bot-herdr/` (64 files: replies, sessions, briefs, activity, usage, tool caches) is also
  committed runtime state from agents that ran with this checkout as the app home. It goes too.
- Untracking does not make the repo smaller to clone: the pack is 38.5 MB because of history.
  Shrinking it needs a history rewrite (`git filter-repo`) and a force-push to `main`. The plan does
  not do that; it is listed as an optional follow-up for the user to decide.
- The composer already does Enter to send and Shift+Enter for a new line, and grows with the text
  (`composer.js` uses `TextareaState`, binds `enter` to `bot_herdr_send`). Part D is mostly about
  sharing one implementation and fixing focus, not building multiline from scratch.
