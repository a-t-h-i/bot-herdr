# Phase 2: engine core

Goal: give every piece of work a thread id the engine respects; store the conversation so
handovers can quote it; make `bh spawn` take validated Work Orders; add the Sub-Orchestrator; add
the resolution gate and the Main Orchestrator's ship queue. Engine only, plus the smallest UI
changes needed to keep things working. No new pages.

Branch: `refactor/phase-2-engine-core`. This phase is large: it may be split into two PRs at the
line marked **Split point**.

Read first: [00-audit.md](00-audit.md) sections 5.3 and 5.5.

Decisions used: #3 (Sub-Orchestrator card inherits), #4 (block sandboxed harnesses on orchestrator
roles), #5 (worktree default).

Words used below:

- **thread id**: the task id (`t-YYYYMMDD-xxxx`) for a Task, the goal id (`g-YYYYMMDD-xxxx`, Phase 3)
  for a Goal, and the fixed id `main` for the Main Chat.
- **lead**: the Sub-Orchestrator of one thread. **Main**: the Main Orchestrator.

---

## 2.1 Thread id plumbing

1. `engine/lib/tasks.mjs` `currentTask(root)`: if `process.env.BH_TASK` names an existing task,
   return it. Only when it is unset, fall back to today's rule. Same for a new `BH_THREAD`
   (set by `agent.mjs` for every lead and worker; equal to `BH_TASK` for tasks).
2. `engine/lib/agent.mjs` `runAgent()` (lines 889-897): also set `BH_THREAD` and
   `BH_ROLE = mode` (`main`, `sub`, `child`, `panel`, `review`). `bh spawn` passes `--thread` down
   through `team.agentArgv()` (add the flag there and to `bh agent`).
3. Replies: every `logReply()` entry gets `thread: process.env.BH_THREAD ?? null`
   (`agent.mjs` line 655, `bh.mjs` `case "reply"` line 1278). `feed.js` `logEntries()` keeps the field.
4. Questions: `engine/lib/ask.mjs` `ask()` stores `thread` (from `BH_THREAD` or `--thread`). `bh ask`
   accepts `--thread`. The UI groups open questions by `thread` (Phase 4).
5. Usage records (`T.recordUsage`, `DATA/usage/*.jsonl`): add `thread`.
6. Compact marker: `DATA/sessions/compact-pending.json` becomes
   `DATA/sessions/compact-pending/<lead key>.json` (one file per lead), so two leads finishing at
   once no longer overwrite each other. `agent.mjs` `compactIfPending()` reads only its own file.
7. `engine/lib/thread.mjs` `conversation()` (line 417): read
   `.bot-herdr/threads/<id>/conversation.jsonl` (2.2) instead of matching replies by agent name.
   Keep the name match only as a fallback for tasks created before this phase (no log file yet).

Tests: `test/project-scope.test.mjs` add: with `BH_TASK=t-a` set and a newer active `t-b`,
`bh task show` prints `t-a`. `test/thread-model.test.mjs` add: two tasks whose agents are both named
"Dev" never show each other's replies.

## 2.2 Conversation log per thread

New file per thread: `.bot-herdr/threads/<thread id>/conversation.jsonl`. One JSON object per line:

```json
{
  "n": 12,
  "at": "2026-12-07T10:00:00.000Z",
  "role": "user",
  "from": "You",
  "text": "Make the export button work on Safari.",
  "tools": [],
  "ref": null
}
```

- `role`: `"user" | "lead" | "worker" | "system"`. `lead` is Main for thread `main` and the
  Sub-Orchestrator for a task or goal.
- `tools`: for `lead` and `worker` turns, the turn's tool calls as one-line refs (2.3 rule 3), at
  most 20, oldest dropped first. Never the raw payload.
- `ref`: an optional pointer (`q-…` for an answered question, `#14` for a board entry).
- `n`: 1-based, assigned under `withLock(file)`.

New module `engine/lib/convo.mjs`:

```js
export function convoFile(root, threadId) // .bot-herdr/threads/<id>/conversation.jsonl
export function appendTurn(root, threadId, { role, from, text, tools = [], ref = null }) // returns the entry
export function readTurns(root, threadId, { since = 0, limit = 0 } = {}) // oldest first
```

Writers:

- `agent.mjs`: at the start of each turn, when the input came from the user (not a `[hc from=…]`
  report, not a brief update), `appendTurn(role "user")`; at the end, `appendTurn(role "lead" or
  "worker", text = the reply, tools = the turn's tool lines)`. Collect tool lines where
  `runner.mjs` `toolLine()` output is already produced for `activity`.
- New `bh say <thread> "<text>"` (person only, refused when `BH_AGENT` is set): the UI calls it when
  you send from a composer, so your message is in the log even when the lead runs as a CLI.
- `bh ask` answered: `appendTurn(role "system", text = the Q&A pairs verbatim, ref = q-id)`.

Main Chat history keeps its `localStorage` copy for drawing (fast), but the engine log is the
source of truth for handovers. On first start after this phase, nothing is migrated: the log starts
empty.

Tests: `test/convo.test.mjs` (new): append from two processes at once keeps `n` unique and
increasing; `readTurns({since})`; a 200 KB text is stored but truncated to 8,000 chars.

## 2.3 Handover documents

New module `engine/lib/handover.mjs`, replacing `agent.mjs` `handoff()` (line 371) and wrapping
`goal.mjs` `goalHandoff()`:

```js
export function buildHandover(root, { threadId, kind }) // kind: "kickoff" | "rotation" | "cycle"
```

Output (Markdown, every section present, "None." when empty):

```
## Handover: <title> (<thread id>, <kind>)
<one paragraph: the request in full for kickoff; for rotation and cycle, the state in two lines>

## Where things are
Branch bh/<name> · worktree <path> · base <sha7> · last bh check: passed at <time> on <sha7>
Steps: 1. <title> — done · 2. <title> — active (Dev) · …   (or milestones for a Goal)

## Decisions and rejected approaches
- <board entries of kind decision and rejected, verbatim, newest 10>

## Questions answered
- Q: <question> → A: <answer>   (every answered bh ask of this thread, verbatim)

## Recent Conversation Tail
**You** (10:02): <text>
**Lead** (10:04): <text> [edited src/route.js: +42 -18; bh check passed]
**You** (10:10): <text>
**Lead** (10:12): <text>

## Next
<for cycle: the next hypothesis; for rotation: the first unfinished step; for kickoff: "Plan the steps.">
```

Rules:

1. **Tail** = the last 2 `user` turns and the last 2 `lead` turns from `conversation.jsonl`, merged
   and sorted by `n` (so they interleave as they happened). Not two separate lists. If there are
   fewer, show what there is.
2. For a **kickoff**, the tail comes from thread `main` (what you said to Main before it started the
   task), filtered to the turns at or after the turn that asked for this work (`ref` on the task
   record: `task.from = { thread: "main", n }`, set by `bh task new --from-turn <n>`).
3. Collapse inside lead turns (function `collapse(text, tools)`):
   - a fenced code block longer than 12 lines → `[code: <lang>, <N> lines]`;
   - a line longer than 400 chars → its first 200 chars + ` …[+<N> chars]`;
   - a JSON object or array spanning more than 8 lines → `[json: <N> lines]`;
   - stack traces (3+ lines starting with `at ` or `File "`) → `[stack trace: <first line>]`;
   - the turn's `tools` are appended in square brackets, joined by `; `, max 6, then `; +N more`.
   User turns are never collapsed except the 400-char rule.
4. Whole document cap: 6,000 chars. If over, drop oldest decisions first, then shorten the request
   paragraph to 1,500 chars. Never drop the tail or answered questions.
5. A Goal's `cycle` handover adds `## Milestones` (Phase 3) and, for verification goals, the
   existing `goalHandoff()` criteria table under `## Criteria`.

New board kind `rejected` in `tasks.mjs` `BOARD_KINDS` (an approach tried and dropped, with why).
The Sub-Orchestrator role file tells leads to post one whenever they abandon an approach.

Callers:

- `agent.mjs` `compactIfPending()` → `buildHandover(root, { threadId, kind: "rotation" })`.
- Kickoff (2.5) → `kind: "kickoff"`.
- Goal cycles (Phase 3) → `kind: "cycle"`.
- `bh handover <thread> [--kind …]` prints it (for debugging and for leads on CLIs).

Tests: `test/handover.test.mjs` (new): interleaving (U1 L1 U2 L2 U3 L3 → tail is U2 L2 U3 L3 in
that order); collapse rules each with one case; cap behaviour; answered Q&A verbatim.

## 2.4 Work Orders in `bh spawn`

Schema (`engine/lib/workorder.mjs`), accepted as JSON or as Markdown with these `##` headings:

```json
{
  "objective": "Make the Safari export button call exportCsv().",
  "context_refs": ["mods/app/export.js:40-88 exportCsv", "mods/app/toolbar.js:12 onExport"],
  "write_scope": ["mods/app/toolbar.js", "test/toolbar.test.mjs"],
  "do_not_touch": ["mods/app/export.js", "package.json"],
  "steps": [
    "Open mods/app/toolbar.js and find onExport (line 12).",
    "Replace the window.open call with exportCsv(rows).",
    "Add one test in test/toolbar.test.mjs that clicks export and asserts exportCsv was called."
  ],
  "done_when": ["npm test -- test/toolbar.test.mjs passes", "bh check passes"],
  "wrong_looks_like": ["weakening or skipping a test", "@ts-ignore or eslint-disable", "editing export.js", "adding a dependency"],
  "stop_if": ["the same error twice in a row", "a file outside write_scope must change"]
}
```

Validation (`validateOrder(order)` returns `{ ok, errors: string[] }`):

- every field present; `objective` 1-2 sentences, at most 400 chars;
- `context_refs`, `write_scope`, `steps`, `done_when`, `stop_if` non-empty arrays of non-empty strings;
- `do_not_touch` and `wrong_looks_like` arrays (may be empty only if `--allow-empty-guards`);
- every `write_scope` entry is a path or glob inside the project, no `..`, not absolute;
- `write_scope` and `do_not_touch` do not overlap;
- at least one `done_when` line names a command in backticks or starting with a known runner
  (`npm`, `node`, `bh check`, `pytest`, `cargo`, `go test`), so it can be verified.

`bh spawn` changes (`engine/bh.mjs` `case "spawn"`, line 1306):

- New flag `--order <file>` (JSON or `.md`). For `mode === "child"` it is **required**: without it,
  exit 2 with `Work Order required: bh spawn <agent> --order order.json. Missing: objective, …`
  listing every missing field. The free-text brief argument is refused for child spawns.
- Panel, review and read-only roles (`scout`, `research`) may still pass a free-text brief, but must
  pass `--objective` and `--done-when` at least.
- The order is saved to `.bot-herdr/tasks/<task>/orders/<name>.json` and rendered into the first
  message under `## Work Order` (all eight sections, in schema order).
- The worker's child worktree is created as today; `write_scope` is enforced at merge time:
  `bh merge <name>` lists the child's changed files and refuses (`Not merged: <file> is outside the
  Work Order's write_scope`) unless `--allow-outside <file>` is given by the lead.
- `stop_if` is mirrored into the brief's `## Reporting` section: "When a stop_if trigger happens,
  post a `blocker` on the board with `--to <lead>` and end your turn."

Role files: `engine/roles/worker.md` gets a short "Your Work Order" section: follow `steps` in order,
touch only `write_scope`, check `done_when` before reporting, treat `wrong_looks_like` as forbidden,
and stop on `stop_if`. `engine/roles/orchestrator.md` and the new `sub-orchestrator.md` explain how to
write one (with the example above).

Tests: `test/workorder.test.mjs` (new): each missing field is named in the error; overlap and `..`
are refused; Markdown and JSON parse to the same object. `test/engine.test.mjs`: a child spawn
without `--order` exits 2 and starts nothing (`hc` stub not called).

## 2.5 The Sub-Orchestrator

### Role

- `mods/bot-herdr/roster.js` `ROLES`: add
  `{ role: "sub-orchestrator", name: "Sub-Orchestrator", aliases: ["sub", "thread-lead"], edits: true, does: "Leads one Task or Goal: plans its steps, writes Work Orders, runs the workers, checks and resolves it." }`.
- Roster entry gets `inherit: true` by default (decision #3): `team.findMember("sub-orchestrator")`
  fills `harness`, `model`, `effort`, `args` from the Orchestrator entry while `inherit` is true or a
  field is empty. Settings card in Phase 4.
- New `engine/roles/sub-orchestrator.md`. Content (write it plainly, about 120 lines):
  owns one thread; plans steps (`bh task steps`) or milestones; writes Work Orders; spawns workers
  with `bh spawn --order`; waits with `hc wait --children any`; merges workers with `bh merge`;
  runs `bh check` and QA by risk (`bh classify qa-risk`); commits with `bh task commit` (2.6);
  asks the user with `bh ask --thread <id>`; posts `rejected` and `decision` entries; resolves with
  `bh task resolve`; **never** touches `main`, never pushes, never edits another thread.
- `engine/roles/orchestrator.md` (260 lines) is rewritten as the **dispatcher and release manager**:
  answers small things itself; for anything sizeable runs `bh task new … --lead` (which starts a
  Sub-Orchestrator) instead of planning steps itself; reads ship notices and runs `bh ship`; never
  spawns workers for a thread that has a lead. Keep the triage rules (yours / task / plan) and the
  plan panel section.
- `team.mjs` `brief()`: `mode: "sub"` → global + sub-orchestrator role + tools + `childAgents()`
  (leads may spawn workers) + reporting to Main is replaced by "resolve with bh task resolve".
  Workers (`mode: "child"`) do **not** get `childAgents()` (today's rule, keep it).

### Start

`bh task new "<request>" --title T --lead [--from-turn N]` (and `bh goal new`, Phase 3):

1. creates the task as today, then the workspace (2.9 default worktree);
2. writes the kickoff handover to `.bot-herdr/threads/<id>/kickoff.md`;
3. starts the lead in the worktree:
   `hc run --bg --name lead-<short id> --cwd <worktree> -- node <bh> agent sub-orchestrator --mode sub --task <id> --thread <id> -- "<kickoff handover>"`;
4. labels the terminal `bot-herdr.thread=<id>` and `bot-herdr.role=sub` (`hc label`);
5. records `task.lead = { name, address, at }`.

`--lead` becomes the default for `bh task new` when called by Main (`BH_ROLE=main`); the user can
still run a task the old way with `--no-lead`.

### Guards

`engine/bh.mjs` new helper `refuseFor(roles, what)`:

- `bh ship …`: refused for `sub` and `child`.
- `bh task commit`, `bh task resolve`: refused for `child` and for any process whose `BH_THREAD`
  differs from the task id.
- `bh spawn --task X`: refused when `BH_THREAD` is set and differs from X.
- `bh board post X`: refused when `BH_THREAD` is set and differs from X (read stays allowed).

Tests: `test/guardrails.test.mjs` add one case per guard.

**Split point**: 2.1-2.5 can ship as PR 2a. 2.6-2.10 as PR 2b.

## 2.6 Commits on the thread branch

New `bh task commit <id> -m "<message>"` (lead only): in the task's worktree, `git add -A` limited to
paths not ignored, refuse when the current branch is not the task's branch, refuse when the index
contains files outside the union of the thread's merged Work Orders' `write_scope` (list them;
`--allow-outside` overrides), commit with the message plus a `Thread: <id>` trailer. Records
`task.commits[]`. This keeps git writes inside `bh`, which standard access already allows
(`runner.mjs` `standardCommands()`), so leads do not need full access.

## 2.7 Resolution gate

The current `bh task resolve <id>` (resolves all the user's comments) moves to
`bh task resolve <id> --all-comments`. `--comment <cid>` is unchanged (`plandoc.js` line 290 and
`work.js` line 771 already pass it). Update `engine/bh.mjs` lines 674-684 and the help text.

New bare form: `bh task resolve <id> --summary-file <resolution.md>`. It checks, in order, and
prints every failure (not just the first):

1. every step is `done`, or `skipped` with a non-empty `note`;
2. the newest `bh check` receipt (`T.checks(root, id)`) has `exit === 0` and `head` equal to the
   worktree's current `HEAD` and `diff` equal to `changeHash(cwd)` (no edits after the check);
3. QA: run `bh classify qa-risk` on the diff (cached on the task as `task.qa.risk`); when `medium`
   or `high`, the newest `bh gate` record must be `PASS` from an agent whose role is `qa`, for the
   same `head`;
4. `--summary-file` exists, is non-empty, and has `## What changed` and `## How it was checked`;
5. the worktree is clean (`git status --porcelain` empty: everything committed with `bh task commit`).

On success it writes `.bot-herdr/tasks/<id>/resolution.json`:

```json
{
  "task": "t-20261207-ab12",
  "at": "2026-12-07T11:00:00.000Z",
  "by": "lead-ab12",
  "branch": "bh/export-safari",
  "head": "3f2c1aa…",
  "base": "9d1e0b2…",
  "check": { "at": "…", "head": "3f2c1aa…", "exit": 0 },
  "qa": { "risk": "medium", "gate": { "verdict": "PASS", "from": "qa-1", "head": "3f2c1aa…" } },
  "summary": "<the file's text>",
  "stat": { "files": 4, "added": 120, "removed": 18 }
}
```

sets `task.status = "resolved"` (add `resolved` to `tasks.mjs` `STATUSES`; in `thread.mjs`
`taskState()` (line 172) add `if (task.status === "resolved") return "review";` right after the
`needsYou` line, so a resolved thread waiting to ship shows as Review), adds an entry to the ship queue (2.8) and notifies Main.

Tests: `test/resolve-gate.test.mjs` (new), in a temp git repo: each of the five checks fails alone
with its message; all pass → receipt written, status `resolved`, queue entry added.

## 2.8 Ship queue and `bh ship` (Main only)

Queue file: `.bot-herdr/ship/queue.json`, guarded by `withLock`:

```json
{ "items": [ { "thread": "t-…", "kind": "task", "milestone": null, "at": "…", "state": "ready", "note": null } ] }
```

`state`: `ready | shipping | shipped | reopened | failed`.

Notify on resolve:

1. Find Main's terminal: the live terminal labelled `bot-herdr.role=main` in this project
   (`agent.mjs` labels itself at start when `mode === "lead"` and the agent is the Orchestrator).
2. If found: `hc send <address> "[ship-ready <thread>] <title>: run bh ship <thread>"`. If Main is
   mid-turn, `agent.mjs` `enqueue()` queues it until the turn ends (existing behaviour); if idle, it
   starts a turn at once.
3. If not found (Main is closed): nothing else. The queue file holds it; `bh nav` reports
   `ship.ready` (the sidebar shows it on Chat in Phase 4); and `agent.mjs` `briefUpdate()` adds
   "Ship queue: N ready: <ids>" to Main's next turn whenever the queue has `ready` items.

`bh ship <thread>`:

1. Refuse unless `BH_ROLE` is `main` or unset (the user in a terminal).
2. Mark `shipping`. Read `resolution.json`; refuse if the branch head moved since.
3. Integration worktree: `git worktree add .bot-herdr/worktrees/ship-<id> <main branch>`, then in it
   `git merge --no-ff <thread branch> -m "Ship <title> (<id>)"`.
4. Conflict: `git merge --abort`, remove the integration worktree, mark `reopened`, set the task
   back to `active` with a board `blocker` listing the conflicting files, and `hc send` its lead
   (start a new lead with a rotation handover if it is gone). Stop.
5. Run `bh check --base <main head before merge>` in the integration worktree. Failed: same as 4,
   with the check output's last 40 lines on the board.
6. Passed: in the main checkout, `git merge --ff-only <integration head>` (refuse if the main
   checkout has uncommitted changes: mark `failed` with that reason, change nothing).
7. Push when Settings › Ship › Push after merge is on (default **on**, per the spec):
   `git push <remote> <main branch>`. A push failure marks `failed` with the reason; the local merge
   stays.
8. Clean up: keep a rollback ref `refs/bot-herdr/shipped/<id>` at the thread branch tip, remove the
   thread worktree and the integration worktree, delete the thread branch, kill the lead terminal
   (`hc kill`, `hc rm`), mark `shipped`, set the task `done`.
9. Post to Main Chat: `appendTurn(root, "main", { role: "system", text: "Shipped <title>: 4 files, +120 −18." })`.

Other commands: `bh ship list [--json]`, `bh ship reopen <thread> --reason R` (Main sends it back).

All git calls go through `W.runGit` so tests can stub them. Standard access already allows `bh`.

Tests: `test/ship.test.mjs` (new), temp repo with a bare remote: clean ship merges, pushes, removes
worktree and branch, keeps the rollback ref; a conflicting ship leaves `main` untouched and reopens
the task; a failing check leaves `main` untouched; dirty main checkout is refused.

## 2.9 Worktree by default (decision #5)

`engine/lib/core.mjs` `accessOf()`: when `saved.git` is unset, return `"worktree"` (was `"off"`).
`bh.mjs` `isolate()` (line 262): when the folder is not a git repo, or has no commit, fall back to
off and say so in one line (today's messages already exist). `--no-git` and Settings `Off` keep
working. Settings shows the new default (Phase 4 just relabels). Existing users who saved `off`
keep `off`.

Test: `test/worktree.test.mjs`: a fresh config in a git repo creates a worktree; `--no-git` does not.

## 2.10 `bh doctor` and the harness probe (decision #4)

New `engine/lib/doctor.mjs` and `bh doctor [--role R] [--json]`.

Probe for one harness + access level (`probeHarness(agent)`):

1. Write a token to a temp file name.
2. Run the harness one-shot (the same path `runner.mjs` uses for a headless turn) with the prompt:
   "Run exactly these two commands and nothing else, then reply DONE: `<bh> doctor --ping <token>` and
   `hc --version`."
3. `bh doctor --ping <token>` writes `DATA/doctor/<token>.json` with `{ bh: true, hc: <exit of hc --version> }`
   (it runs `hc --version` itself as a child, so the result does not depend on the model reporting it).
4. Pass when the file appears within 90 s with `bh: true` and `hc: 0`.
5. Cache by `harness|model|access|allow` hash in `DATA/doctor/cache.json` for 7 days.

Static rule before probing (cheap, always on): `codex` with access `standard` → "may not reach hc
from its sandbox", run the probe to confirm.

Where it is used:

- `bh doctor`: every roster role, one line each: `Orchestrator (codex, standard): can't run hc — pick
  Claude Code or full access for this role`.
- `bh team save` (Settings save): when the Orchestrator or Sub-Orchestrator role would use a
  harness whose cached probe failed, refuse with that line (exit 1). Unknown (never probed) → save,
  start the probe in the background, show the result in Settings (Phase 4). Worker roles: never
  refused, only reported.

Tests: `test/doctor.test.mjs` (new) with a stub harness command that runs the two commands
(passes) and one that does not (fails); cache hit skips the run.

## Done when (whole phase)

- Two leads can run at once in two worktrees; bare `bh` commands in each touch only their own task.
- `bh handover <id>` prints the format above with an interleaved 2+2 tail.
- `bh spawn` refuses a child without a valid Work Order and names the missing fields.
- `bh task resolve` blocks on each unmet condition and queues on success; Main gets a message, or
  the queue waits for it.
- `bh ship` merges through an integration worktree, never leaves `main` broken, pushes, cleans up.
- New tests pass with `npm test`; the UI typecheck passes.
