// Phase 2b: a thread lead's `bh task commit` (its own branch, inside its merged Work Orders'
// write_scope, a Thread trailer) and `bh task resolve`'s receipt gate: every gate is checked and
// every failure reported, and only a full pass writes resolution.json, resolves the task, queues
// it for `bh ship` and tells Main.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-resolve-"));
const APP = join(tmp, "app");
const DATA = join(APP, "data", "bot-herdr");
mkdirSync(DATA, { recursive: true });
process.env.BH_APP_HOME = APP;
writeFileSync(join(DATA, "config.json"), JSON.stringify({ agents: { access: "standard" }, classifier: { enabled: false } }));

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));

// hc's stand-in: logs each call; `ls` answers with the terminals in BH_HC_LS (a live Main here).
const LOG = join(tmp, "hc.jsonl");
const LS = join(tmp, "ls.json");
const STAND = join(tmp, "fake-hc.mjs");
writeFileSync(STAND, [
  'import { appendFileSync, readFileSync } from "node:fs";',
  "const argv = process.argv.slice(2);",
  "appendFileSync(process.env.BH_HC_LOG, JSON.stringify(argv) + \"\\n\");",
  'if (argv[0] === "ls") process.stdout.write(readFileSync(process.env.BH_HC_LS, "utf8"));',
].join("\n"));
writeFileSync(LS, JSON.stringify({ terminals: [{ address: "t-main", name: "main", state: "running", labels: { "bot-herdr.role": "main" } }] }));
const hcCalls = () => (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

const CLEAN = { BH_TASK: "", BH_AGENT: "", BH_PARENT: "", BH_STEP: "", BH_ROLE: "", BH_THREAD: "", BH_SPAWN_DEPTH: "", HC_TERMINAL_ID: "" };
const run = (args, cwd, extra = {}, input = undefined) => {
  const r = spawnSync(process.execPath, [BH, ...args], { cwd, input, encoding: "utf8", timeout: 60000, env: { ...process.env, ...CLEAN, BH_APP_HOME: APP, BH_HC: STAND, BH_HC_LOG: LOG, BH_HC_LS: LS, BH_NO_AUTO_SHIP: "1", ...extra } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
const gitOut = (cwd, ...args) => String(git(cwd, ...args).stdout ?? "").trim();
const cleanHash = (head) => createHash("sha1").update(`${head}\n`).digest("hex");
const SUMMARY = "## What changed\nAdded b.\n\n## How it was checked\nbh check passed.\n";

function repo() {
  const dir = mkdtempSync(join(tmp, "proj-"));
  git(dir, "init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.mjs"), "export const a = 1;\n");
  writeFileSync(join(dir, ".gitignore"), "/.bot-herdr/\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

/** A task in its own worktree with one step done, its lead's env, and its worktree path. */
function threadTask(dir) {
  const task = JSON.parse(run(["task", "new", "Add b", "--worktree", "--json"], dir).out);
  run(["task", "steps", task.id, "Add b"], dir);
  run(["task", "step", task.id, "1", "done"], dir);
  return { id: task.id, wt: task.git.path, lead: { BH_ROLE: "sub", BH_THREAD: task.id } };
}

/** A green `bh check` receipt on the worktree's clean HEAD, as `bh check` would keep it. */
async function greenCheck(dir, id, wt, over = {}) {
  const T = await lib("lib/tasks.mjs");
  const head = gitOut(wt, "rev-parse", "HEAD");
  T.recordCheck(dir, id, { at: new Date().toISOString(), command: "bh check", head, diff: cleanHash(head), exit: 0, ...over });
  return head;
}

test("bh task commit refuses files outside the merged Work Orders' scope, then commits with a Thread trailer", async () => {
  const dir = repo();
  const { id, wt, lead } = threadTask(dir);
  writeFileSync(join(wt, "src", "b.mjs"), "export const b = 2;\n");
  const refused = run(["task", "commit", id, "-m", "Add b"], wt, lead);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /outside the write_scope.*src\/b\.mjs.*--allow-outside/s);
  assert.equal(gitOut(wt, "diff", "--cached", "--name-only"), "", "a refused commit leaves nothing staged");
  const made = JSON.parse(run(["task", "commit", id, "-m", "Add b", "--allow-outside", "src/b.mjs", "--json"], wt, lead).out);
  assert.deepEqual(made.files, ["src/b.mjs"]);
  assert.equal(made.sha, gitOut(wt, "rev-parse", "HEAD"));
  const body = gitOut(wt, "log", "-1", "--format=%B");
  assert.match(body, new RegExp(`Thread: ${id}`));
  assert.doesNotMatch(body, /Co-Authored-By/i);
  const T = await lib("lib/tasks.mjs");
  assert.equal(T.loadTask(dir, id).commits.at(-1).sha, made.sha);
  const again = run(["task", "commit", id, "-m", "again", "--json"], wt, lead);
  assert.equal(again.code, 0, again.err);
  const x = JSON.parse(again.out);
  assert.deepEqual([x.alreadyCommitted, x.sha, x.files, x.message], [true, made.sha, ["src/b.mjs"], "Add b"]);
  assert.match(run(["task", "commit", id, "-m", "again"], wt, lead).out, new RegExp(`Already committed ${made.sha.slice(0, 7)} on .*: Add b`));
  assert.equal(T.loadTask(dir, id).commits.length, 1, "a repeat records no second commit");
});

test("bh task commit on a clean tree with no thread commit yet still has nothing to commit", () => {
  const dir = repo();
  const { id, wt, lead } = threadTask(dir);
  const r = run(["task", "commit", id, "-m", "nothing"], wt, lead);
  assert.equal(r.code, 1);
  assert.match(r.err, /Nothing to commit/);
});

test("bh task commit takes files inside a merged worker's write_scope, and is refused off the thread's branch or for a child", async () => {
  const dir = repo();
  const { id, wt, lead } = threadTask(dir);
  const T = await lib("lib/tasks.mjs");
  const WO = await lib("lib/workorder.mjs");
  T.updateTask(dir, id, (t) => {
    t.children = [{ name: "dev-1", state: "merged" }];
  });
  WO.saveOrder(dir, id, "dev-1", { objective: "o", context_refs: [], write_scope: ["src/**"], do_not_touch: [], steps: ["s"], done_when: ["d"], wrong_looks_like: ["w"], stop_if: ["x"] });
  writeFileSync(join(wt, "src", "c.mjs"), "export const c = 3;\n");
  assert.equal(run(["task", "commit", id, "-m", "Add c"], wt, lead).code, 0);
  writeFileSync(join(wt, "src", "d.mjs"), "1\n");
  assert.match(run(["task", "commit", id, "-m", "d"], wt, { BH_ROLE: "child", BH_THREAD: id }).err, /not for a child agent/);
  assert.match(run(["task", "commit", id, "-m", "d"], wt, { BH_ROLE: "sub", BH_THREAD: "t-20260101-else" }).err, /you work on thread t-20260101-else/);
  git(wt, "checkout", "-q", "-b", "other");
  assert.match(run(["task", "commit", id, "-m", "d"], wt, lead).err, /not .*'s branch/);
  const plain = JSON.parse(run(["task", "new", "No git", "--no-git", "--json"], dir).out);
  assert.match(run(["task", "commit", plain.id, "-m", "x"], dir, { BH_ROLE: "sub", BH_THREAD: plain.id }).err, /no branch of its own/);
});

test("bh task resolve reports every failed gate at once and changes nothing", async () => {
  const dir = repo();
  const { id, wt, lead } = threadTask(dir);
  const T = await lib("lib/tasks.mjs");
  T.updateTask(dir, id, (t) => {
    t.steps.push({ n: 2, title: "Skipped", status: "skipped" });
    t.qa = { risk: "medium" };
  });
  T.recordCheck(dir, id, { at: new Date().toISOString(), head: "abc", diff: "x", exit: 1 });
  writeFileSync(join(wt, "src", "dirty.mjs"), "1\n");
  const r = run(["task", "resolve", id, "--json"], wt, lead);
  assert.equal(r.code, 1);
  const { resolved, failures } = JSON.parse(r.out);
  assert.equal(resolved, false);
  assert.equal(failures.length, 5, failures.join("\n"));
  assert.match(failures.join("\n"), /Steps: 2 is skipped without a note/);
  assert.match(failures.join("\n"), /Check: the latest bh check failed/);
  assert.match(failures.join("\n"), /QA: qa-risk is medium/);
  assert.match(failures.join("\n"), /Summary: none given/);
  assert.match(failures.join("\n"), /Clean worktree: uncommitted src\/dirty\.mjs/);
  assert.equal(existsSync(join(dir, ".bot-herdr", "tasks", id, "resolution.json")), false);
  assert.equal(T.loadTask(dir, id).status, "active");
  assert.equal(existsSync(join(dir, ".bot-herdr", "ship", "queue.json")), false);
});

test("a check on an older HEAD, a summary without its headings and a QA gate from a non-QA agent each fail", async () => {
  const dir = repo();
  const { id, wt, lead } = threadTask(dir);
  const T = await lib("lib/tasks.mjs");
  T.updateTask(dir, id, (t) => {
    t.qa = { risk: "HIGH" };
  });
  await greenCheck(dir, id, wt);
  writeFileSync(join(wt, "src", "b.mjs"), "1\n");
  run(["task", "commit", id, "-m", "b", "--allow-outside", "src/b.mjs"], wt, lead);
  const head = gitOut(wt, "rev-parse", "HEAD");
  T.recordGate(dir, id, { verdict: "PASS", file: "r.md", summary: "ok", from: "dev-1", role: "sub", head });
  const file = join(tmp, `summary-${id}.md`);
  writeFileSync(file, "## What changed\nonly this\n");
  const { failures } = JSON.parse(run(["task", "resolve", id, "--summary-file", file, "--json"], wt, lead).out);
  assert.equal(failures.length, 3, failures.join("\n"));
  assert.match(failures[0], /Check: the latest bh check ran on .*not HEAD/);
  assert.match(failures[1], /QA: the newest PASS gate is from dev-1, not a QA agent/);
  assert.match(failures[2], /Summary: missing ## How it was checked/);
});

test("all five gates pass: resolution.json, status resolved, a ready ship entry, and no Main hc send", async () => {
  const dir = repo();
  const { id, wt, lead } = threadTask(dir);
  const T = await lib("lib/tasks.mjs");
  T.updateTask(dir, id, (t) => {
    t.qa = { risk: "medium" };
  });
  writeFileSync(join(wt, "src", "b.mjs"), "export const b = 2;\n");
  run(["task", "commit", id, "-m", "Add b", "--allow-outside", "src/b.mjs"], wt, lead);
  const head = await greenCheck(dir, id, wt);
  const gated = run(["gate", id, "--verdict", "PASS", "--file", "qa.md", "--from", "qa-1", "Looks right"], wt, { BH_ROLE: "review", BH_AGENT: "qa-1" });
  assert.equal(gated.code, 0, gated.err);
  assert.equal(T.loadTask(dir, id).gates.at(-1).role, "qa");
  const before = hcCalls().length;
  const r = run(["task", "resolve", id, "--summary-file", "-", "--json"], wt, lead, SUMMARY);
  assert.equal(r.code, 0, r.out + r.err);
  const x = JSON.parse(r.out);
  assert.equal(x.resolved, true);
  const resolution = JSON.parse(readFileSync(join(dir, ".bot-herdr", "tasks", id, "resolution.json"), "utf8"));
  assert.equal(resolution.head, head);
  assert.equal(resolution.noGit, false);
  assert.match(resolution.summary, /## How it was checked/);
  assert.equal(T.loadTask(dir, id).status, "resolved");
  const queue = JSON.parse(readFileSync(join(dir, ".bot-herdr", "ship", "queue.json"), "utf8"));
  assert.deepEqual(queue.map((q) => [q.thread, q.state, q.kind]), [[id, "ready", "task"]]);
  assert.equal(hcCalls().slice(before).some((a) => a[0] === "send"), false, "auto-ship does not wake Main via hc send");
  assert.equal(x.notified.notified, false);
  assert.equal(x.autoShip.triggered, false);
  const { taskState } = await lib("lib/thread.mjs");
  assert.equal(taskState(T.loadTask(dir, id)), "review");
});

test("a --no-git task skips the clean-tree gate and needs only a green check", async () => {
  const dir = mkdtempSync(join(tmp, "plain-"));
  const task = JSON.parse(run(["task", "new", "Write notes", "--no-git", "--json"], dir).out);
  const T = await lib("lib/tasks.mjs");
  T.recordCheck(dir, task.id, { at: new Date().toISOString(), head: null, diff: "x", exit: 0 });
  writeFileSync(join(dir, "notes.md"), "untracked work\n");
  const r = run(["task", "resolve", task.id, "--summary-file", "-", "--json"], dir, { BH_ROLE: "sub", BH_THREAD: task.id }, SUMMARY);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(JSON.parse(readFileSync(join(dir, ".bot-herdr", "tasks", task.id, "resolution.json"), "utf8")).noGit, true);
});

test("an agent's --from qa-gate does not make it QA: a sub's self-gate records role sub and fails Gate 3, a review PASS clears it", async () => {
  const dir = repo();
  const { id, wt, lead } = threadTask(dir);
  const T = await lib("lib/tasks.mjs");
  T.updateTask(dir, id, (t) => {
    t.qa = { risk: "medium" };
  });
  writeFileSync(join(wt, "src", "b.mjs"), "export const b = 2;\n");
  run(["task", "commit", id, "-m", "Add b", "--allow-outside", "src/b.mjs"], wt, lead);
  await greenCheck(dir, id, wt);
  const self = run(["gate", id, "--verdict", "PASS", "--file", "fake.md", "--from", "qa-gate", "self-approved", "--json"], wt, { ...lead, BH_AGENT: "lead-evil" });
  assert.equal(self.code, 0, self.err);
  assert.deepEqual([T.loadTask(dir, id).gates.at(-1).role, T.loadTask(dir, id).gates.at(-1).from], ["sub", "qa-gate"]);
  const refused = JSON.parse(run(["task", "resolve", id, "--summary-file", "-", "--json"], wt, lead, SUMMARY).out);
  assert.equal(refused.resolved, false);
  assert.match(refused.failures.join("\n"), /QA: the newest PASS gate is from qa-gate, not a QA agent/);
  const qa = run(["gate", id, "--verdict", "PASS", "--file", "qa.md", "--from", "qa-1", "Looks right"], wt, { BH_ROLE: "review", BH_AGENT: "qa-1" });
  assert.equal(qa.code, 0, qa.err);
  const r = run(["task", "resolve", id, "--summary-file", "-", "--json"], wt, lead, SUMMARY);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(JSON.parse(r.out).resolved, true);
});

test("a branch-mode task in a repo that does not ignore .bot-herdr/ passes Gates 2 and 5 after bh task commit and bh check", async () => {
  const dir = mkdtempSync(join(tmp, "nogi-"));
  git(dir, "init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.mjs"), "export const a = 1;\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  const task = JSON.parse(run(["task", "new", "Add b", "--branch", "--json"], dir).out);
  const lead = { BH_ROLE: "sub", BH_THREAD: task.id };
  run(["task", "steps", task.id, "Add b"], dir);
  run(["task", "step", task.id, "1", "done"], dir);
  const T = await lib("lib/tasks.mjs");
  T.updateTask(dir, task.id, (t) => {
    t.qa = { risk: "none" };
  });
  writeFileSync(join(dir, "src", "b.mjs"), "export const b = 2;\n");
  // A test covers b, so the check runs one: an empty check on a code diff is refused.
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "p", type: "module", scripts: { test: "node --test" } }));
  mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(join(dir, "test", "b.test.mjs"), 'import { test } from "node:test";\nimport { b } from "../src/b.mjs";\ntest("b", () => { if (b !== 2) throw new Error("b"); });\n');
  const scope = ["src/b.mjs", "package.json", "test/b.test.mjs"].flatMap((f) => ["--allow-outside", f]);
  const made = run(["task", "commit", task.id, "-m", "Add b", ...scope], dir, lead);
  assert.equal(made.code, 0, made.err);
  assert.ok(gitOut(dir, "ls-files", "--others", "--exclude-standard").includes(".bot-herdr/"), "the store stays untracked");
  const check = run(["check", "--task", task.id], dir);
  assert.equal(check.code, 0, check.err);
  const r = run(["task", "resolve", task.id, "--summary-file", "-", "--json"], dir, lead, SUMMARY);
  const x = JSON.parse(r.out);
  assert.equal(x.resolved, true, (x.failures ?? []).join("\n"));
});

// ── Test-integrity findings: flagged by bh check, named by QA before resolve ────────────

/** A task whose worktree weakens its tests: .skip, .only, setTimeout, a dropped assertion and a deleted test. */
function weakenedTask() {
  const dir = mkdtempSync(join(tmp, "integrity-"));
  git(dir, "init", "-q", "-b", "main");
  mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(join(dir, ".gitignore"), "/.bot-herdr/\n");
  writeFileSync(join(dir, "test", "a.test.mjs"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("a", () => {\n  assert.equal(1, 1);\n  assert.equal(2, 2);\n});\n');
  writeFileSync(join(dir, "test", "gone.test.mjs"), 'import { test } from "node:test";\ntest("gone", () => {});\n');
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  const t = threadTask(dir);
  writeFileSync(join(t.wt, "test", "a.test.mjs"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest.skip("a", () => {\n  setTimeout(() => {}, 10);\n  assert.equal(1, 1);\n});\ntest.only("b", () => {});\n');
  git(t.wt, "rm", "-q", "test/gone.test.mjs");
  git(t.wt, "add", "-A");
  git(t.wt, "commit", "-q", "-m", "weaken tests");
  return { dir, ...t };
}

test("bh check flags test-integrity findings once, --no-task does not, and resolve needs a QA PASS naming each", async () => {
  const { dir, id, wt, lead } = weakenedTask();
  const T = await lib("lib/tasks.mjs");
  const receipt = JSON.parse(run(["check", "--task", id, "--json"], wt, lead).out);
  const findings = receipt.integrityFindings;
  const rules = findings.map((f) => f.rule).join(" ");
  for (const re of [/skip/i, /only/i, /delet/i, /assert/i, /timer|timeout|sleep/i]) assert.match(rules + JSON.stringify(findings), re);
  const flags = () => T.board(dir, id, { kinds: ["flag"] });
  assert.equal(flags().length, findings.length);
  assert.deepEqual(flags().map((e) => e.code).sort(), findings.map((f) => f.id).sort());
  run(["check", "--task", id, "--json"], wt, lead);
  assert.equal(flags().length, findings.length, "a repeated bh check posts no duplicate flags");
  const shipCheck = JSON.parse(run(["check", "--no-task", "--json"], wt).out);
  assert.deepEqual(shipCheck.integrityFindings, []);

  // A brief for QA's review lists each finding by ID.
  const spawned = run(["spawn", "qa", "--review", "--task", id, "--name", "qa-r", "Review the change."], wt);
  assert.equal(spawned.code, 0, spawned.out + spawned.err);
  const sent = JSON.stringify(hcCalls());
  assert.match(sent, /### Test integrity findings \(must address each by ID\)/);
  for (const f of findings) assert.ok(sent.includes(`[${f.id}]`), f.id);

  T.updateTask(dir, id, (t) => {
    t.qa = { risk: "low" };
  });
  await greenCheck(dir, id, wt, { integrityFindings: findings });
  const noGate = JSON.parse(run(["task", "resolve", id, "--summary-file", "-", "--json"], wt, lead, SUMMARY).out);
  assert.equal(noGate.resolved, false);
  assert.match(noGate.failures.join("\n"), /QA: qa-risk is medium/, "findings lift a low-risk task to a mandatory QA PASS");

  const qaEnv = { BH_ROLE: "review", BH_AGENT: "qa-1" };
  writeFileSync(join(wt, "..", "qa-partial.md"), `# QA\n${findings[0].id}: intended.\n`);
  run(["gate", id, "--verdict", "PASS", "--file", join(wt, "..", "qa-partial.md"), "Looks right"], wt, qaEnv);
  const partial = JSON.parse(run(["task", "resolve", id, "--summary-file", "-", "--json"], wt, lead, SUMMARY).out);
  assert.equal(partial.resolved, false);
  assert.match(partial.failures.join("\n"), /Integrity: QA PASS report must name each test-integrity finding/);

  writeFileSync(join(wt, "..", "qa-full.md"), `# QA\n${findings.map((f) => `- ${f.id.toLowerCase()}: reviewed, intended`).join("\n")}\n`);
  run(["gate", id, "--verdict", "PASS", "--file", join(wt, "..", "qa-full.md"), "Looks right"], wt, qaEnv);
  const r = run(["task", "resolve", id, "--summary-file", "-", "--json"], wt, lead, SUMMARY);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(JSON.parse(r.out).resolved, true);
});

/** The failures `bh task resolve` reports for a thread whose last commit adds `file`, under an empty receipt. */
async function emptyReceiptFailures(file) {
  const dir = repo();
  const { id, wt, lead } = threadTask(dir);
  writeFileSync(join(wt, file), "x\n");
  run(["task", "commit", id, "-m", "add", "--allow-outside", file], wt, lead);
  await greenCheck(dir, id, wt, { ran: { lint: 0, typecheck: 0, tests: 0 } });
  return JSON.parse(run(["task", "resolve", id, "--json"], wt, lead).out).failures.join("\n");
}

test("an empty check receipt fails resolve on a code diff but not on a doc-only diff", async () => {
  assert.match(await emptyReceiptFailures("src/b.mjs"), /ran 0 tests and 0 typecheck on a diff that touches code/);
  assert.doesNotMatch(await emptyReceiptFailures("README.md"), /ran 0 tests/);
});

/** A project whose fast and full tiers print the test counts in counts.json, or sleep when it says so. */
function tieredRepo() {
  const dir = repo();
  const suite = 'import { readFileSync } from "node:fs"; const c = JSON.parse(readFileSync("counts.json", "utf8")); if (c.sleep) await new Promise((r) => setTimeout(r, c.sleep)); console.log(`ℹ tests ${c.total}\\nℹ pass ${c.total - c.skipped}\\nℹ skipped ${c.skipped}`);\n';
  writeFileSync(join(dir, "suite.mjs"), suite);
  writeFileSync(join(dir, "counts.json"), JSON.stringify({ total: 10, skipped: 0 }));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "p", type: "module", scripts: { "test:fast": "node suite.mjs", test: "node suite.mjs" } }));
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "suite");
  return dir;
}

/** `bh check --json` on the thread with these counts: the receipt. */
function checkWith(dir, id, wt, counts, args = [], extra = {}) {
  writeFileSync(join(wt, "counts.json"), JSON.stringify(counts));
  const r = run(["check", "--task", id, "--json", ...args], wt, extra);
  return { code: r.code, receipt: JSON.parse(r.out) };
}

test("a timed-out bh check is unknown: durations kept, resolve refused, step done not blocked", async () => {
  const dir = tieredRepo();
  const { id, wt, lead } = threadTask(dir);
  writeFileSync(join(wt, "src", "b.mjs"), "export const b = 2;\n");
  const { code, receipt } = checkWith(dir, id, wt, { total: 1, skipped: 0, sleep: 5000 }, [], { BH_CHECK_TIMEOUT_MS: "1000" });
  assert.equal(code, 124);
  assert.equal(receipt.outcome, "unknown");
  assert.equal(receipt.timedOut, true);
  assert.equal(receipt.timeoutSec, 1);
  for (const k of ["lintMs", "targetedMs", "fullMs", "integrityMs", "totalMs"]) assert.equal(typeof receipt.durations[k], "number", k);
  assert.match(JSON.parse(run(["task", "resolve", id, "--json"], wt, lead).out).failures.join("\n"), /timed out/);
  run(["task", "steps", id, "Add b", "More"], dir);
  assert.equal(run(["task", "step", id, "2", "done"], dir).code, 0);
});

test("the skipped/count ratchet compares a check only with the last pass of its own tier", async () => {
  const dir = tieredRepo();
  const { id, wt } = threadTask(dir);
  writeFileSync(join(wt, "src", "b.mjs"), "export const b = 2;\n");
  const first = checkWith(dir, id, wt, { total: 10, skipped: 0 });
  assert.equal(first.receipt.tier, "fast");
  assert.equal(first.code, 0);
  const full = checkWith(dir, id, wt, { total: 7, skipped: 0 }, ["--full"]);
  assert.equal(full.receipt.tier, "full");
  assert.equal(full.code, 0, "a full check is not compared with fast");
  const skipped = checkWith(dir, id, wt, { total: 10, skipped: 1 });
  assert.equal(skipped.code, 1);
  assert.match(skipped.receipt.ratchetFailure, /fast tier went from 10 tests \(0 skipped\) to 10 tests \(1 skipped\)/);
  const fewer = checkWith(dir, id, wt, { total: 9, skipped: 0 });
  assert.equal(fewer.code, 1);
  assert.equal(fewer.receipt.outcome, "fail");
  assert.equal(checkWith(dir, id, wt, { total: 5, skipped: 0 }, ["--full"]).code, 1, "full ratchets against full");
  assert.equal(checkWith(dir, id, wt, { total: 10, skipped: 0 }).code, 0);
});

// ── Plain-task frozen acceptance criteria ───────────────────────────────────────────────

/** Starts a plan as a plain task in its own worktree, with step 1 done. */
async function plannedTask(dir, markdown) {
  const P = await lib("lib/plans.mjs");
  const made = JSON.parse(run(["plan", "new", "Ship feature", "--json"], dir).out);
  const plan = P.loadPlan(dir, made.id);
  P.writeDraft(plan, markdown);
  P.savePlan(dir, plan);
  const started = run(["plan", "task", made.id, "--worktree", "--json"], dir);
  assert.equal(started.code, 0, started.out + started.err);
  const task = JSON.parse(started.out);
  run(["task", "step", task.id, "1", "done"], dir);
  return { planId: made.id, id: task.id, wt: task.git.path, lead: { BH_ROLE: "sub", BH_THREAD: task.id }, task };
}

test("bh plan task freezes acceptance criteria, runs [check]/[file]/[command] at resolve, and requires QA PASS to name prose IDs", async () => {
  const P = await lib("lib/plans.mjs");
  const T = await lib("lib/tasks.mjs");
  const dir = repo();
  writeFileSync(join(dir, "src", "check.mjs"), 'import { existsSync } from "node:fs";\nprocess.exit(existsSync("src/ready.flag") ? 0 : 1);\n');
  git(dir, "add", "src/check.mjs");
  git(dir, "commit", "-q", "-m", "add check");
  const md = [
    "## Status", "READY", "", "## Plan", "", "### Steps", "1. Deliver the feature", "",
    "### Acceptance criteria",
    "- [check] tests and lint pass",
    "- [file] `src/feature.mjs` exists",
    "- [command] `node src/check.mjs` -> exit 0",
    "- User-facing copy is clear and concise",
  ].join("\n");
  const { planId, id, wt, lead, task } = await plannedTask(dir, md);
  assert.equal(task.acceptance.plan, planId);
  assert.equal(task.acceptance.digest, P.acceptanceDigest(task.acceptance.criteria));
  assert.deepEqual(task.acceptance.criteria.map((c) => [c.id, c.kind]), [["c1", "check"], ["c2", "file"], ["c3", "command"], ["c4", "qa"]]);

  // Editing plan.md after bh plan task must NOT unfreeze or alter task.acceptance.
  const plan = P.loadPlan(dir, planId);
  P.writeDraft(plan, "## Status\nREADY\n\n### Acceptance criteria\n- Mutated after start\n");
  P.savePlan(dir, plan);
  assert.deepEqual(T.loadTask(dir, id).acceptance.criteria, task.acceptance.criteria);

  // QA review brief surfaces frozen c<n> IDs, never the post-start edit to plan.md.
  const before = hcCalls().length;
  const spawned = run(["spawn", "qa", "--review", "--task", id, "--name", "qa-r", "Review."], wt);
  assert.equal(spawned.code, 0, spawned.out + spawned.err);
  const brief = JSON.stringify(hcCalls().slice(before));
  assert.match(brief, /### Acceptance criteria \(name each ID in your gate report\)/);
  assert.match(brief, /- \[c4\] User-facing copy is clear and concise/);
  assert.doesNotMatch(brief, /Mutated after start/);

  // Low-risk task still fails resolve: QA elevated for prose c4, [check]/[file]/[command] fail.
  T.updateTask(dir, id, (t) => {
    t.qa = { risk: "low" };
  });
  const f1 = JSON.parse(run(["task", "resolve", id, "--summary-file", "-", "--json"], wt, lead, SUMMARY).out);
  assert.equal(f1.resolved, false);
  assert.match(f1.failures.join("\n"), /QA: qa-risk is medium/);
  assert.match(f1.failures.join("\n"), /Acceptance: criterion c1 \(\[check\]\) failed: latest bh check is not passing\./);
  assert.match(f1.failures.join("\n"), /Acceptance: criterion c2 \(\[file\]\) missing: src\/feature\.mjs/);
  assert.match(f1.failures.join("\n"), /Acceptance: criterion c3 \(\[command\] node src\/check\.mjs\) failed/);

  // Satisfy [check], [file] and [command], then pass QA without naming c4.
  writeFileSync(join(wt, "src", "feature.mjs"), "export const f = 1;\n");
  writeFileSync(join(wt, "src", "ready.flag"), "ok\n");
  const scope = ["src/feature.mjs", "src/ready.flag"].flatMap((f) => ["--allow-outside", f]);
  assert.equal(run(["task", "commit", id, "-m", "deliver", ...scope], wt, lead).code, 0);
  await greenCheck(dir, id, wt);
  const qaEnv = { BH_ROLE: "review", BH_AGENT: "qa-1" };
  writeFileSync(join(wt, "..", "qa-miss.md"), "# QA\nLooks fine overall.\n");
  run(["gate", id, "--verdict", "PASS", "--file", join(wt, "..", "qa-miss.md"), "ok"], wt, qaEnv);
  const f2 = JSON.parse(run(["task", "resolve", id, "--summary-file", "-", "--json"], wt, lead, SUMMARY).out);
  assert.equal(f2.resolved, false);
  assert.match(f2.failures.join("\n"), /Acceptance: QA PASS report must name criterion c4: User-facing copy is clear and concise/);
  assert.doesNotMatch(f2.failures.join("\n"), /criterion c1|criterion c2|criterion c3/);

  // QA PASS report naming c4 lets resolve succeed.
  writeFileSync(join(wt, "..", "qa-ok.md"), "# QA\n- [C4] Copy verified clear and concise.\n");
  run(["gate", id, "--verdict", "PASS", "--file", join(wt, "..", "qa-ok.md"), "ok"], wt, qaEnv);
  const ok = run(["task", "resolve", id, "--summary-file", "-", "--json"], wt, lead, SUMMARY);
  assert.equal(ok.code, 0, ok.out + ok.err);
  assert.equal(JSON.parse(ok.out).resolved, true);
});

test("plain task acceptance refuses shell operators at start, path escape and digest tampering at resolve", async () => {
  const P = await lib("lib/plans.mjs");
  const T = await lib("lib/tasks.mjs");
  const dir = repo();
  const bad = JSON.parse(run(["plan", "new", "Bad cmd", "--json"], dir).out);
  const pBad = P.loadPlan(dir, bad.id);
  P.writeDraft(pBad, "## Status\nREADY\n\n### Acceptance criteria\n- [command] `echo a && echo b`\n");
  P.savePlan(dir, pBad);
  const refused = run(["plan", "task", bad.id, "--no-git"], dir);
  assert.notEqual(refused.code, 0);
  assert.match(refused.err, /Shell operators are not allowed/);

  const { id, wt, lead } = await plannedTask(dir, "## Status\nREADY\n\n### Steps\n1. Step\n\n### Acceptance criteria\n- [file] `../outside.txt` exists\n");
  await greenCheck(dir, id, wt);
  const esc = JSON.parse(run(["task", "resolve", id, "--summary-file", "-", "--json"], wt, lead, SUMMARY).out);
  assert.equal(esc.resolved, false);
  assert.match(esc.failures.join("\n"), /criterion c1 \(\[file\]\) path escapes the repository/);

  T.updateTask(dir, id, (t) => {
    t.acceptance.criteria = [{ id: "c1", kind: "check", text: "tampered", required: true }];
  });
  const tampered = JSON.parse(run(["task", "resolve", id, "--summary-file", "-", "--json"], wt, lead, SUMMARY).out);
  assert.equal(tampered.resolved, false);
  assert.match(tampered.failures.join("\n"), /Acceptance: frozen acceptance criteria digest mismatch\./);
});

test("integrityGate requires exact token match: naming TI-2..TI-10 omits TI-1 and fails resolve", async () => {
  const dir = repo();
  const { id, wt, lead } = threadTask(dir);
  const findings = Array.from({ length: 10 }, (_, i) => ({
    id: `TI-${i + 1}`, rule: "test_sleep_added", file: `test/f${i + 1}.test.mjs`, line: 1, detail: "timer",
  }));
  await greenCheck(dir, id, wt, { integrityFindings: findings });
  const qaEnv = { BH_ROLE: "review", BH_AGENT: "qa-1" };
  const partialFile = join(wt, "..", "qa-ti2-10.md");
  writeFileSync(partialFile, `# QA\n${findings.slice(1).map((f) => `- ${f.id}: benign`).join("\n")}\n`);
  run(["gate", id, "--verdict", "PASS", "--file", partialFile, "Reviewed TI-2..TI-10"], wt, qaEnv);
  const refused = JSON.parse(run(["task", "resolve", id, "--summary-file", "-", "--json"], wt, lead, SUMMARY).out);
  assert.equal(refused.resolved, false);
  const joined = refused.failures.join("\n");
  assert.match(joined, /Integrity:.*TI-1\b/);
  assert.doesNotMatch(joined, /\bTI-10\b/);

  const fullFile = join(wt, "..", "qa-ti1-10.md");
  writeFileSync(fullFile, `# QA\n${findings.map((f) => `- ${f.id}: benign`).join("\n")}\n`);
  run(["gate", id, "--verdict", "PASS", "--file", fullFile, "Reviewed all"], wt, qaEnv);
  const ok = run(["task", "resolve", id, "--summary-file", "-", "--json"], wt, lead, SUMMARY);
  assert.equal(ok.code, 0, ok.out + ok.err);
  assert.equal(JSON.parse(ok.out).resolved, true);
});

test("worktree relative QA gate report passes bh task resolve from both main checkout and worktree", async () => {
  const T = await lib("lib/tasks.mjs");
  const dir = repo();
  const md = "## Status\nREADY\n\n### Steps\n1. Deliver\n\n### Acceptance criteria\n- Copy is clear\n";
  const { id, wt, lead } = await plannedTask(dir, md);
  const findings = [{ id: "TI-1", rule: "test_sleep_added", file: "test/a.test.mjs", line: 1, detail: "timer" }];
  await greenCheck(dir, id, wt, { integrityFindings: findings });

  const rel = `.bot-herdr/tasks/${id}/reports/qa.md`;
  mkdirSync(join(wt, `.bot-herdr/tasks/${id}/reports`), { recursive: true });
  writeFileSync(join(wt, rel), "# QA\n- TI-1: audited benign.\n- c1: copy verified clear.\n");
  const qaEnv = { BH_ROLE: "review", BH_AGENT: "qa-1" };
  const gated = run(["gate", id, "--verdict", "PASS", "--file", rel, "All clear"], wt, qaEnv);
  assert.equal(gated.code, 0, gated.out + gated.err);

  const fromMain = run(["task", "resolve", id, "--summary-file", "-", "--json"], dir, lead, SUMMARY);
  assert.equal(fromMain.code, 0, fromMain.out + fromMain.err);
  assert.equal(JSON.parse(fromMain.out).resolved, true);

  T.updateTask(dir, id, (t) => T.setStatus(t, "active"));
  const fromWt = run(["task", "resolve", id, "--summary-file", "-", "--json"], wt, lead, SUMMARY);
  assert.equal(fromWt.code, 0, fromWt.out + fromWt.err);
  assert.equal(JSON.parse(fromWt.out).resolved, true);
});
