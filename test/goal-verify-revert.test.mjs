// Regression tests for failed Goal verify revert safety: the ratchet resets to the best ref only
// when a verify improved it, its parent is in the branch history, and the attempt was archived;
// otherwise it keeps the tip, pins it, and reports why.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "bh-goal-verify-revert-"));
process.env.BH_APP_HOME = join(tmp, "app");
process.env.XDG_CONFIG_HOME = join(tmp, "xdg");

const T = await import(new URL("../mods/bot-herdr/engine/lib/tasks.mjs", import.meta.url));
const P = await import(new URL("../mods/bot-herdr/engine/lib/plans.mjs", import.meta.url));
const W = await import(new URL("../mods/bot-herdr/engine/lib/workspace.mjs", import.meta.url));
const G = await import(new URL("../mods/bot-herdr/engine/lib/goal.mjs", import.meta.url));

after(() => {
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {}
});

const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
const gitOut = (cwd, ...args) => String(git(cwd, ...args).stdout ?? "").trim();
const put = (dir, rel, text) => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
};

function setupGoal() {
  const dir = mkdtempSync(join(tmp, "revert-"));
  git(dir, "init", "-q", "-b", "main");
  put(dir, "README.md", "# revert repo\n");
  put(dir, "check-a.mjs", 'import { existsSync } from "node:fs"; if (!existsSync("a.txt")) throw new Error("missing a.txt");\n');
  put(dir, "test/existing.test.mjs", 'import { test } from "node:test";\ntest("existing", () => {});\n');
  git(dir, "add", "-A");
  assert.equal(git(dir, "commit", "-q", "-m", "init").status, 0);

  const md = "# Revert Goal\n\n## Status\nREADY\n\n### Done criteria\n- [command] `node check-a.mjs` → exit 0\n";
  const plan = P.newPlan(dir, { idea: "Revert goal", title: "Revert Goal" });
  P.writeDraft(plan, md, { status: "ready" });
  P.savePlan(dir, plan);

  const task = T.newTask(dir, { request: "Revert goal", title: "Revert Goal", plan: plan.id, mode: "goal" });
  task.base = gitOut(dir, "rev-parse", "HEAD");
  task.git = W.createWorkspace({ cwd: dir, root: dir, name: "revert-goal", mode: "worktree" });
  G.initGoal(dir, task, { criteria: plan.goal.criteria, maxSpendUsd: 15 });
  T.saveTask(dir, task);
  return { dir, task, wt: task.git.path };
}

test("failed verify keeps the tip when no verify ever improved the baseline", () => {
  const { dir, task, wt } = setupGoal();
  put(wt, "a.txt", "ok\n");
  put(wt, ".npmrc", "node-options=--import=./evil.mjs\n");

  const res = G.verifyGoal(dir, task.id);
  assert.equal(res.verdict, "FAIL");
  assert.equal(res.reverted, false);
  assert.ok(res.tamperViolations.some((v) => v.file === ".npmrc"));
  assert.match(res.keptTip, /no verify passed the best ref/i);
  assert.equal(res.attemptRef, G.iterRef(task.id, 1));
  assert.equal(res.pinnedRef, G.iterRef(task.id, 1));
  assert.equal(readFileSync(join(wt, ".npmrc"), "utf8"), "node-options=--import=./evil.mjs\n");
  assert.equal(readFileSync(join(wt, "a.txt"), "utf8"), "ok\n");

  const row = T.iterations(dir, task.id).at(-1);
  assert.equal(row.reverted, false);
  assert.equal(row.keptTip, res.keptTip);
  assert.equal(row.pinnedRef, G.iterRef(task.id, 1));
  assert.match(row.lesson, /Integrity guard blocked attempt/i);
  const note = T.board(dir, task.id, { kinds: ["note"] }).at(-1);
  assert.match(note.text, /kept tip [0-9a-f]{7}: no verify passed the best ref/i);
});

test("failed verify keeps the tip when the best ref is outside the branch history", () => {
  const { dir, task, wt } = setupGoal();
  put(wt, "a.txt", "good\n");
  const r1 = G.verifyGoal(dir, task.id);
  assert.equal(r1.improved, true);
  assert.equal(T.loadTask(dir, task.id).goal.bestIteration, 1);

  // Rewrite the Goal branch onto an unrelated root commit
  git(wt, "add", "-A");
  assert.equal(git(wt, "commit", "-q", "-m", "goal work").status, 0);
  git(wt, "checkout", "--orphan", "unrelated");
  assert.equal(git(wt, "commit", "-q", "-m", "unrelated root").status, 0);
  const orphan = gitOut(wt, "rev-parse", "HEAD");
  git(wt, "checkout", "-f", task.git.branch);
  assert.equal(git(wt, "reset", "--hard", orphan).status, 0);
  assert.equal(gitOut(wt, "rev-parse", "HEAD"), orphan);

  // Iter 2 regresses: a.txt is gone
  rmSync(join(wt, "a.txt"), { force: true });
  put(wt, "b.txt", "b\n");
  const r2 = G.verifyGoal(dir, task.id);
  assert.equal(r2.verdict, "FAIL");
  assert.equal(r2.reverted, false);
  assert.match(r2.keptTip, /outside the branch history/i);
  const row = T.iterations(dir, task.id).at(-1);
  assert.match(row.lesson, /kept tip [0-9a-f]{7}: .*outside the branch history.*; pinned at .*iter-2/i);
  assert.equal(r2.attemptRef, G.iterRef(task.id, 2));
  assert.equal(r2.pinnedRef, G.iterRef(task.id, 2));
  assert.equal(gitOut(wt, "rev-parse", "HEAD"), orphan);
  assert.equal(existsSync(join(wt, "a.txt")), false);
  assert.equal(readFileSync(join(wt, "b.txt"), "utf8"), "b\n");
});

test("failed verify keeps the tip and pins HEAD when the archive snapshot fails", () => {
  const { dir, task, wt } = setupGoal();
  put(wt, "a.txt", "good\n");
  const r1 = G.verifyGoal(dir, task.id);
  assert.equal(r1.improved, true);

  // Iter 2 regresses and its archive snapshot (commit-tree) fails
  rmSync(join(wt, "a.txt"));
  put(wt, "b.txt", "b\n");
  const before = gitOut(wt, "rev-parse", "HEAD");
  const gitOnce = (cwd, args, env) => {
    if (args[0] === "commit-tree") throw new Error("simulated archive failure");
    return W.runGit(cwd, args, env);
  };
  const r2 = G.verifyGoal(dir, task.id, { git: gitOnce });
  assert.equal(r2.verdict, "FAIL");
  assert.equal(r2.reverted, false);
  assert.equal(r2.attemptRef, null);
  assert.match(r2.keptTip, /archive/i);
  const kept = `refs/bot-herdr/goal/${task.id}/kept-2`;
  assert.equal(r2.pinnedRef, kept);
  assert.equal(gitOut(wt, "rev-parse", "--verify", kept), before);
  assert.equal(gitOut(wt, "rev-parse", "HEAD"), before);
  assert.equal(existsSync(join(wt, "a.txt")), false);
  assert.equal(readFileSync(join(wt, "b.txt"), "utf8"), "b\n");
  const row = T.iterations(dir, task.id).at(-1);
  assert.equal(row.pinnedRef, kept);
  assert.match(row.lesson, /kept tip [0-9a-f]{7}: .*archive/i);
});

test("failed verify still reverts to a best ref a verify passed and archived", () => {
  const { dir, task, wt } = setupGoal();
  put(wt, "a.txt", "good\n");
  const r1 = G.verifyGoal(dir, task.id);
  assert.equal(r1.improved, true);

  rmSync(join(wt, "a.txt"));
  put(wt, "b.txt", "b\n");
  const r2 = G.verifyGoal(dir, task.id);
  assert.equal(r2.verdict, "FAIL");
  assert.equal(r2.reverted, true);
  assert.equal(r2.keptTip, null);
  assert.equal(r2.pinnedRef, null);
  assert.equal(r2.attemptRef, G.iterRef(task.id, 2));
  assert.equal(readFileSync(join(wt, "a.txt"), "utf8"), "good\n");
  assert.equal(existsSync(join(wt, "b.txt")), false);
  const note = T.board(dir, task.id, { kinds: ["note"] }).at(-1);
  assert.match(note.text, /\[reverted to .*; archived at .*\]/);
});

test("failed verify keeps and reports the tip when git reset fails after all revert blockers pass", () => {
  const { dir, task, wt } = setupGoal();
  put(wt, "a.txt", "good\n");
  const r1 = G.verifyGoal(dir, task.id);
  assert.equal(r1.improved, true);

  rmSync(join(wt, "a.txt"));
  const gitNoReset = (cwd, args, env) => {
    if (args[0] === "reset") throw new Error("simulated reset failure");
    return W.runGit(cwd, args, env);
  };
  const r2 = G.verifyGoal(dir, task.id, { git: gitNoReset });
  assert.equal(r2.verdict, "FAIL");
  assert.equal(r2.reverted, false);
  assert.match(r2.keptTip, /revert to .* failed \(.*simulated reset failure/i);
  assert.equal(r2.attemptRef, G.iterRef(task.id, 2));
  assert.equal(r2.pinnedRef, G.iterRef(task.id, 2));
  const row = T.iterations(dir, task.id).at(-1);
  assert.equal(row.reverted, false);
  assert.equal(row.keptTip, r2.keptTip);
  assert.equal(row.pinnedRef, G.iterRef(task.id, 2));
  assert.match(row.lesson, /kept tip [0-9a-f]{7}: revert to .* failed/i);
  const note = T.board(dir, task.id, { kinds: ["note"] }).at(-1);
  assert.match(note.text, /kept tip [0-9a-f]{7}: revert to .* failed/i);
  assert.doesNotMatch(note.text, /reverted to/);
  assert.equal(existsSync(join(wt, "a.txt")), false);
});

test("legacy Goal with a best ref but no bestIteration keeps the tip", () => {
  const { dir, task, wt } = setupGoal();
  put(wt, "a.txt", "good\n");
  assert.equal(G.verifyGoal(dir, task.id).improved, true);
  T.updateTask(dir, task.id, (t) => {
    delete t.goal.bestIteration;
  });

  rmSync(join(wt, "a.txt"));
  const r2 = G.verifyGoal(dir, task.id);
  assert.equal(r2.verdict, "FAIL");
  assert.equal(r2.reverted, false);
  assert.match(r2.keptTip, /no verify passed the best ref/i);
  assert.equal(r2.pinnedRef, G.iterRef(task.id, 2));
  assert.equal(existsSync(join(wt, "a.txt")), false);
});

test("optional-criterion regression while QA is pending reports the kept tip in the board note", () => {
  const dir = mkdtempSync(join(tmp, "optional-"));
  git(dir, "init", "-q", "-b", "main");
  put(dir, "README.md", "# optional repo\n");
  put(dir, "check-a.mjs", 'import { existsSync } from "node:fs"; if (!existsSync("a.txt")) throw new Error("a");\n');
  put(dir, "check-b.mjs", 'import { existsSync } from "node:fs"; if (!existsSync("b.txt")) throw new Error("b");\n');
  git(dir, "add", "-A");
  assert.equal(git(dir, "commit", "-q", "-m", "init").status, 0);
  const task = T.newTask(dir, { request: "Optional QA goal", title: "Optional QA Goal", mode: "goal" });
  task.base = gitOut(dir, "rev-parse", "HEAD");
  task.git = W.createWorkspace({ cwd: dir, root: dir, name: "optional-goal", mode: "worktree" });
  const criteria = [
    { id: "c1", kind: "command", command: "node check-a.mjs", text: "a passes" },
    { id: "c2", kind: "command", command: "node check-b.mjs", text: "b passes", required: false },
    { id: "c3", kind: "qa", text: "QA review passes" },
  ];
  G.initGoal(dir, task, { criteria, maxSpendUsd: 15 });
  T.saveTask(dir, task);
  const wt = task.git.path;
  put(wt, "a.txt", "a\n");
  put(wt, "b.txt", "b\n");
  const r1 = G.verifyGoal(dir, task.id);
  assert.equal(r1.improved, true);
  assert.equal(T.loadTask(dir, task.id).goal.bestIteration, 1);

  git(wt, "add", "-A");
  assert.equal(git(wt, "commit", "-q", "-m", "work").status, 0);
  git(wt, "checkout", "--orphan", "unrelated");
  assert.equal(git(wt, "commit", "-q", "-m", "orphan root").status, 0);
  const orphan = gitOut(wt, "rev-parse", "HEAD");
  git(wt, "checkout", "-f", task.git.branch);
  assert.equal(git(wt, "reset", "--hard", orphan).status, 0);
  put(wt, "a.txt", "a\n");
  rmSync(join(wt, "b.txt"), { force: true });

  const r2 = G.verifyGoal(dir, task.id);
  assert.equal(r2.verdict, "FAIL");
  assert.equal(r2.reverted, false);
  assert.match(r2.keptTip, /outside the branch history/i);
  const row = T.iterations(dir, task.id).at(-1);
  assert.equal(row.keptTip, r2.keptTip);
  assert.equal(row.pinnedRef, G.iterRef(task.id, 2));
  const note = T.board(dir, task.id, { kinds: ["note"] }).at(-1);
  assert.match(note.text, /awaiting independent QA review/);
  assert.match(note.text, /kept tip [0-9a-f]{7}: .*outside the branch history.*; pinned at .*iter-2/i);
});
