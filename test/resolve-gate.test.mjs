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
  const r = spawnSync(process.execPath, [BH, ...args], { cwd, input, encoding: "utf8", timeout: 60000, env: { ...process.env, ...CLEAN, BH_APP_HOME: APP, BH_HC: STAND, BH_HC_LOG: LOG, BH_HC_LS: LS, ...extra } });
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
  assert.match(run(["task", "commit", id, "-m", "again"], wt, lead).err, /Nothing to commit/);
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

test("all five gates pass: resolution.json, status resolved, a ready ship entry, and Main told", async () => {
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
  const sent = hcCalls().slice(before).find((a) => a[0] === "send");
  assert.deepEqual(sent?.slice(0, 2), ["send", "t-main"]);
  assert.match(sent[2], new RegExp(`\\[ship-ready ${id}\\] Add b: run bh ship ${id}`));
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
  const made = run(["task", "commit", task.id, "-m", "Add b", "--allow-outside", "src/b.mjs"], dir, lead);
  assert.equal(made.code, 0, made.err);
  assert.ok(gitOut(dir, "ls-files", "--others", "--exclude-standard").includes(".bot-herdr/"), "the store stays untracked");
  const check = run(["check", "--task", task.id], dir);
  assert.equal(check.code, 0, check.err);
  const r = run(["task", "resolve", task.id, "--summary-file", "-", "--json"], dir, lead, SUMMARY);
  const x = JSON.parse(r.out);
  assert.equal(x.resolved, true, (x.failures ?? []).join("\n"));
});
