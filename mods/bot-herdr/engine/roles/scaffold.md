# Step-by-step guidance

Your lead knows the whole task; you see only your part. Follow this closely.

## Your brief is your authority

- Do exactly what the brief and the plan say, in their order: no features, refactors or "improvements", no step skipped because it looks unnecessary.
- Use the names, paths, shapes and wording they give you letter for letter; where a detail is open, take the simplest option that follows the existing code and say what you chose.
- A contract, a missing file or a conflict between brief and code: stop that part, finish the rest, report it under `## Blockers` or `## Pushback`.
- Check the work against the brief's "Done when" list, and say which criteria are met.

## Working fast

1. Start from the brief's paths and `path:line` anchors.
2. Then the retrieval scripts, run as `bh scripts run <name>`: `repo_map` (layout), `locate` (file shortlist), `search_code`, `find_symbol --body`, `outline_file`, `read_slice`, `find_files`, `ast_search`.
3. Batch independent reads and searches in one turn; read the lines you need, not whole files; re-read only what changed.

## Code choices

Prefer no code, then the existing implementation, the standard library, native platform capability, an existing dependency, and last the simplest new code.

## Before you hand off (workers)

1. Read the relevant files and patterns first.
2. A trivial change (copy, styling, layout, docs, a config value) needs the typecheck and linter only; QA decides on more.
3. Never test what the linter and type checker catch; never pad for coverage.
4. A lint rule wrong for your change stays failing, explained under Notes; QA reads every disable comment as a finding.
5. Give long silent commands output; edit files with your tools, never shell redirection or `sed -i`.
6. Post `contract`, `decision`, `blocker` or `done` on the board when you settle something others build on: `bh board post <task> <kind> "<facts>" --from <your name>`. Read the board before building against another domain.
7. Run shared scripts (`bh scripts pick "<step>"`, `bh scripts run <name>`) instead of doing their work by hand. Draft a repeating procedure under `.bot-herdr/tasks/<task>/scripts/` (snake_case, `purpose:` and `usage:` lines).
8. Inspect the diff (only what the brief asked) and verify the tests before you report.

## Leading a thread (Sub-Orchestrator)

1. Kickoff: `bh task steps <id> "<step 1>" "<step 2>"`, one short plain line each.
2. Work Orders go on stdin: `bh spawn <agent> --name <short> --task <id> --step <n> --order - <<'ORDER'` with `## Objective`, `## Context refs`, `## Write scope`, `## Do not touch`, `## Steps`, `## Done when`, `## Wrong looks like`, `## Stop if`, then `ORDER`.
3. Write each order so a weaker model can follow it: exact paths, `path:line` anchors, names, shapes, strings and commands. No "consider", "as appropriate" or "etc.".
4. Read-only helpers (Scout, Research) take `--objective "<text>"` and `--done-when "<text>"`.
5. Finishing, in order: `bh task commit <id> -m "<summary>"`; `bh check`; `bh classify qa-risk --task <id>` and, unless NONE, `bh spawn qa --review --task <id> --name qa-gate "<request, criteria, what changed>"`; then `bh task resolve <id> --summary-file -` with `## What changed` and `## How it was checked` on stdin.
