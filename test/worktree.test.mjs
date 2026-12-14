// One worktree per writing child: a Dev or Design child gets its own checkout and branch, its
// work reaches the task's tree only through `bh merge`, and readers and reviews stay shared.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-worktree-"));
const APP = join(tmp, "app");
mkdirSync(join(APP, "data", "bot-herdr"), { recursive: true });
process.env.BH_APP_HOME = APP;
process.env.XDG_CONFIG_HOME = join(tmp, "xdg");
writeFileSync(join(APP, "data", "bot-herdr", "agents.json"), JSON.stringify({
  agents: [{ role: "dev", harness: "claude" }, { role: "scout", harness: "claude" }, { role: "qa", harness: "claude" }],
  known: [],
}));

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));

const LOG = join(tmp, "hc.jsonl");
const STAND = join(tmp, "fake-hc.mjs");
writeFileSync(STAND, "import { appendFileSync } from \"node:fs\";\nappendFileSync(process.env.BH_HC_LOG, JSON.stringify(process.argv.slice(2)) + \"\\n\");\n");
// A valid Work Order: every editing spawn needs one (bh spawn --order).
const ORDER = join(tmp, "order.json");
writeFileSync(ORDER, JSON.stringify({ objective: "Change src.", context_refs: ["src/a.mjs"], write_scope: ["src/**"], do_not_touch: ["package.json"], steps: ["Edit src/a.mjs."], done_when: ["`node --test` passes"], wrong_looks_like: ["Editing outside src/"], stop_if: ["src/a.mjs is missing"] }));

/** Runs bh with the hc stand-in, whose calls are captured. */
const run = (args, cwd, env = {}) => {
  const r = spawnSync(process.execPath, [BH, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, BH_APP_HOME: APP, XDG_CONFIG_HOME: join(tmp, "xdg"), HC_TERMINAL_ID: "", BH_AGENT: "", BH_PARENT: "", BH_STEP: "", BH_HC: STAND, BH_HC_LOG: LOG, ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
const gitOut = (cwd, ...args) => git(cwd, ...args).stdout.trim();
const rev = (cwd) => gitOut(cwd, "rev-parse", "HEAD");

/** Same folder, whatever Windows' 8.3 short name (git reports the long one) or the drive's case. */
const sameDir = (a, b) => {
  try {
    return realpathSync.native(a).toLowerCase() === realpathSync.native(b).toLowerCase();
  } catch {
    return false;
  }
};

/** A git project with one commit holding src/a.mjs. */
function repo() {
  const dir = mkdtempSync(join(tmp, "proj-"));
  assert.equal(git(dir, "init", "-q", "-b", "main").status, 0);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.mjs"), "export const a = 1;\n");
  git(dir, "add", "-A");
  assert.equal(git(dir, "commit", "-q", "-m", "init").status, 0);
  return dir;
}

/** The last hc call's `--cwd`, i.e. where the child was started. */
function cwdOf(r) {
  const calls = readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const argv = calls.at(-1);
  return argv[argv.indexOf("--cwd") + 1];
}

test("a writing child gets its own worktree; a scout and a review stay in the task's tree", async () => {
  const T = await lib("lib/tasks.mjs");
  const dir = repo();
  const task = T.newTask(dir, { request: "Worktree", steps: ["One"] });
  const base = rev(dir);
  const d = run(["spawn", "dev", "--order", ORDER, "--task", task.id, "--name", "dev-1", "build it"], dir);
  assert.equal(d.code, 0, d.err);
  assert.match(d.out, /works in its own worktree/);
  const child = T.loadTask(dir, task.id).children[0];
  assert.ok(sameDir(child.path, join(dir, ".bot-herdr", "worktrees", `${task.id}-dev-1`)), child.path);
  assert.equal(child.branch, `bh/${task.id}-dev-1`);
  assert.deepEqual([child.agent, child.step, child.state, child.base], ["Dev", null, "open", base]);
  assert.ok(existsSync(child.path));
  assert.ok(sameDir(cwdOf(d), child.path), cwdOf(d));
  const s = run(["spawn", "scout", "--task", task.id, "--name", "scout-1", "read it"], dir);
  assert.equal(s.code, 0, s.err);
  assert.ok(sameDir(cwdOf(s), dir), cwdOf(s));
  const afterScout = T.loadTask(dir, task.id).children;
  assert.equal(afterScout.filter((c) => c.branch).length, 1);
  const scout = afterScout.find((c) => c.name === "scout-1");
  assert.ok(scout && !scout.branch && !scout.path);
  const r = run(["spawn", "qa", "--review", "--task", task.id, "--name", "qa-gate", "review it"], dir);
  assert.equal(r.code, 0, r.err);
  assert.ok(sameDir(cwdOf(r), dir), cwdOf(r));
});

test("bh merge stages the child's change in the task's tree, records the stat and removes the worktree", async () => {
  const T = await lib("lib/tasks.mjs");
  const dir = repo();
  const task = T.newTask(dir, { request: "Merge", steps: ["One"] });
  assert.equal(run(["spawn", "dev", "--order", ORDER, "--task", task.id, "--step", "1", "--name", "dev-1", "build"], dir).code, 0);
  const child = T.loadTask(dir, task.id).children[0];
  writeFileSync(join(child.path, "src", "a.mjs"), "export const a = 2;\n");
  writeFileSync(join(child.path, "src", "b.mjs"), "export const b = 1;\n");
  const m = run(["merge", "dev-1", "--task", task.id], dir);
  assert.equal(m.code, 0, m.err);
  assert.match(m.out, /Merged dev-1: 2 files, \+2 −1/);
  assert.deepEqual(gitOut(dir, "diff", "--cached", "--name-only").split("\n").sort(), ["src/a.mjs", "src/b.mjs"]);
  assert.ok(!existsSync(child.path));
  assert.equal(gitOut(dir, "branch", "--list", child.branch), "");
  const merged = T.loadTask(dir, task.id).children[0];
  assert.equal(merged.state, "merged");
  assert.deepEqual(merged.stat, { files: 2, added: 2, removed: 1 });
  assert.ok(merged.mergedAt);
  const entry = T.board(dir, task.id).at(-1);
  assert.deepEqual([entry.kind, entry.step], ["done", 1]);
  assert.match(entry.text, /^Merged dev-1: 2 files, \+2 −1$/);
});

test("bh merge refuses when the task's tree has uncommitted changes to the same file", async () => {
  const T = await lib("lib/tasks.mjs");
  const dir = repo();
  const task = T.newTask(dir, { request: "Clash", steps: ["One"] });
  assert.equal(run(["spawn", "dev", "--order", ORDER, "--task", task.id, "--name", "dev-1", "build"], dir).code, 0);
  const child = T.loadTask(dir, task.id).children[0];
  writeFileSync(join(child.path, "src", "a.mjs"), "export const a = 2;\n");
  writeFileSync(join(dir, "src", "a.mjs"), "export const a = 3;\n");
  const m = run(["merge", "dev-1", "--task", task.id], dir);
  assert.equal(m.code, 1, m.out + m.err);
  assert.match(m.err, /Not merged: the task's tree has uncommitted changes to src\/a\.mjs/);
  assert.equal(readFileSync(join(dir, "src", "a.mjs"), "utf8"), "export const a = 3;\n");
  assert.ok(existsSync(child.path));
  assert.equal(T.loadTask(dir, task.id).children[0].state, "open");
});

test("bh merge refuses a committed change it cannot merge cleanly", async () => {
  const T = await lib("lib/tasks.mjs");
  const dir = repo();
  const task = T.newTask(dir, { request: "Conflict", steps: ["One"] });
  assert.equal(run(["spawn", "dev", "--order", ORDER, "--task", task.id, "--name", "dev-1", "build"], dir).code, 0);
  const child = T.loadTask(dir, task.id).children[0];
  writeFileSync(join(child.path, "src", "a.mjs"), "export const a = 2;\n");
  writeFileSync(join(dir, "src", "a.mjs"), "export const a = 9;\n");
  git(dir, "add", "-A");
  assert.equal(git(dir, "commit", "-q", "-m", "the other change").status, 0);
  const m = run(["merge", "dev-1", "--task", task.id], dir);
  assert.equal(m.code, 1);
  assert.match(m.err, /conflicts/);
  assert.equal(readFileSync(join(dir, "src", "a.mjs"), "utf8"), "export const a = 9;\n");
  assert.equal(T.loadTask(dir, task.id).children[0].state, "open");
});

test("a second open worktree for the same agent is refused; --drop discards one", async () => {
  const T = await lib("lib/tasks.mjs");
  const dir = repo();
  const task = T.newTask(dir, { request: "Drop", steps: ["One"] });
  assert.equal(run(["spawn", "dev", "--order", ORDER, "--task", task.id, "--name", "dev-1", "one"], dir).code, 0);
  const second = run(["spawn", "dev", "--order", ORDER, "--task", task.id, "--name", "dev-2", "two"], dir);
  assert.equal(second.code, 1);
  assert.match(second.err, /Dev already has an open worktree dev-1: merge or drop it first/);
  const child = T.loadTask(dir, task.id).children[0];
  const d = run(["merge", "dev-1", "--task", task.id, "--drop"], dir);
  assert.equal(d.code, 0, d.err);
  assert.match(d.out, /Dropped dev-1/);
  assert.ok(!existsSync(child.path));
  assert.equal(gitOut(dir, "branch", "--list", child.branch), "");
  assert.equal(T.loadTask(dir, task.id).children[0].state, "dropped");
});

test("bh check inside a child's worktree checks it against the child's base", async () => {
  const T = await lib("lib/tasks.mjs");
  const dir = repo();
  const task = T.newTask(dir, { request: "Check", steps: ["One"] });
  assert.equal(run(["spawn", "dev", "--order", ORDER, "--task", task.id, "--name", "dev-1", "build"], dir).code, 0);
  const child = T.loadTask(dir, task.id).children[0];
  // A commit in the task's tree after the child started is not part of its change.
  writeFileSync(join(dir, "src", "later.mjs"), "export const later = 1;\n");
  git(dir, "add", "-A");
  assert.equal(git(dir, "commit", "-q", "-m", "later").status, 0);
  writeFileSync(join(child.path, "src", "a.mjs"), "export const a = 2;\n");
  const c = run(["check"], child.path);
  assert.equal(c.code, 0, c.err);
  assert.match(c.out, /Changed: 1 file\(s\)/);
  assert.equal(T.checks(dir, task.id).at(-1).base, child.base);
});

test("Section 2.9: git isolation defaults to a worktree; an explicit off, --no-git and a folder outside git still work", async () => {
  const cfg = join(APP, "data", "bot-herdr", "config.json");
  const { accessOf } = await lib("lib/core.mjs");
  const before = existsSync(cfg) ? readFileSync(cfg, "utf8") : null;
  const isolation = (git) => writeFileSync(cfg, JSON.stringify({ agents: { access: "standard", ...(git ? { git } : {}) }, classifier: { enabled: false } }));
  const newTask = (cwd, ...extra) => JSON.parse(run(["task", "new", "Isolation", ...extra, "--json"], cwd, { BH_ROLE: "", BH_THREAD: "", BH_TASK: "" }).out);
  try {
    isolation(null);
    assert.equal(accessOf().git, "worktree", "unset means worktree");
    const dir = repo();
    const made = newTask(dir);
    assert.equal(made.git.mode, "worktree");
    assert.ok(existsSync(made.git.path));
    assert.equal(newTask(dir, "--no-git").git ?? null, null, "--no-git still bypasses isolation");
    const outside = newTask(mkdtempSync(join(tmp, "plain-")));
    assert.equal(outside.git ?? null, null);
    assert.match(outside.isolation, /not a git repository/, "a folder outside git falls back to working in place");
    isolation("off");
    assert.equal(accessOf().git, "off", "an explicit off stays off");
    assert.equal(newTask(dir).git ?? null, null);
  } finally {
    if (before === null) writeFileSync(cfg, "{}");
    else writeFileSync(cfg, before);
  }
});

test("bh task commit refuses Co-authored-by trailers (case-insensitive) without committing", () => {
  const dir = repo();
  const task = JSON.parse(run(["task", "new", "Trailer guard", "--worktree", "--json"], dir, { BH_ROLE: "", BH_THREAD: "", BH_TASK: "" }).out);
  const wt = task.git.path;
  const beforeHead = rev(wt);
  writeFileSync(join(wt, "src", "a.mjs"), "export const a = 42;\n");

  for (const trailer of ["Co-authored-by: Bot <bot@example.com>", "co-authored-by: Bot <bot@example.com>", "CO-AUTHORED-BY: Bot <bot@example.com>"]) {
    const r = run(
      ["task", "commit", task.id, "-m", `Update a\n\n${trailer}`],
      wt,
      { BH_ROLE: "sub", BH_THREAD: task.id }
    );
    assert.notEqual(r.code, 0);
    assert.match(r.err, /Co-authored-by trailers are disallowed/);
    assert.equal(rev(wt), beforeHead, "HEAD must not move when commit is refused");
  }
});
