# orchestrator: what I know about this project

## Facts
- bh in an agent shell resolves to the installed mod (~/.config/herdr-app/mods/bot-herdr/engine/bh.mjs), not the repo copy.
- A writing child worktree branches from the task last commit, so uncommitted task work is not in it: spawn with --shared to build on uncommitted work.
- test/bench/baseline.mjs records brief sizes, bh latency and spawn-to-first-prompt time on an isolated temp project (node test/bench/baseline.mjs <out.json>); use it before and after performance work.
- bh metrics reads every usage record; a record's cost is Claude Code's reported total_cost_usd, so the Orchestrator's long resumed session dominates spend ($718 reported over 7 days as of 2026-11-20).
- Headless children (gemini/antigravity Dev and QA) often end their turn while a long check (bh check, npm test, ui-audit) runs in the background, and never report; brief them to run checks in the foreground, and if hc wait returns done without a report, hc send them to re-run in the foreground and finish.
- The team roster (each agent's harness and model) is the user's to change in Settings › Team; bh team save refuses the Orchestrator. When a harness runs out of quota, ask the user to switch it there, then watch bh team for the change.
- A child whose harness failed (for example on quota) can leave its worktree open, which blocks a new spawn of that agent. Check it has no changes, then run bh merge <name> --task <id> --drop before spawning again.
- Give every spawned child a short descriptive kebab-case --name (max 32 chars) describing what it works on (e.g. dev-update-user-interaction, never opaque codes like dev-p3s5) and require plain-English section summaries in reports and replies.
- bh ship runs the installed engine (~/.config/herdr-app/mods/bot-herdr); after changing ship.mjs, run the repo copy (node mods/bot-herdr/engine/bh.mjs ship) or reinstall first. A thread built on another thread's branch fails to ship once that branch is shipped and deleted: set its task.json git.from to main.
- bh task new (default branch mode) switches the shared project folder to the new task's branch even while another task is checked out there; with a thread already active, pass --worktree, and set task.json git.from to main if it branched from another task's branch.
- Ships made from other checkouts leave no task records in this repo's .bot-herdr/tasks, so history metrics (reverts, repeat fixes) must be computed from git (2026-12-12).

## Standards
- gpui-kit declares no rotate or transform and .loop() takes no delay: check mods/bot-herdr/gpui-kit.d.ts (npx tsc -p mods/bot-herdr/jsconfig.json) before using a style method.
- node --check and bh check miss a missing import in a mod file; herdr-app check mods/bot-herdr loads the mod and catches it (only for the first view it draws). Run it after every mod change.
- To catch undefined names in mod files (herdr-app check only renders the first view): npx -y -p typescript@5 tsc -p mods/bot-herdr/jsconfig.json --noEmit and read TS2304/TS2552 outside engine/ (engine hits are Node timers, false positives).

## Decisions
- Commits must never include the trailer 'Co-authored-by: Claude <noreply@anthropic.com>'
- Headless ask handling ends the turn only after the bh ask tool call has finished (its result event, or ACP tool_call_update completed), never at its start or permission request.
- Every finished task ends with a git commit and push to origin/main, then a rebuild and install into the herdr app (node install.mjs; herdr-app check must pass). From the user, 2026-11-11.

## History
