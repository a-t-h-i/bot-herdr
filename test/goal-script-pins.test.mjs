// Regression tests for QA-pinned frozen Goal check scripts: only content pinned by an independent
// QA PASS gate on the Goal may differ from the frozen hash, and bh gate may record that PASS when
// the latest verify on the exact tree was blocked only by goal_script_tampered.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-goal-script-pins-"));
const appHome = join(tmp, "app");
const xdg = join(tmp, "xdg");
process.env.BH_APP_HOME = appHome;
process.env.XDG_CONFIG_HOME = xdg;

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const G = await import(new URL("../mods/bot-herdr/engine/lib/goal.mjs", import.meta.url));
const T = await import(new URL("../mods/bot-herdr/engine/lib/tasks.mjs", import.meta.url));
const W = await import(new URL("../mods/bot-herdr/engine/lib/workspace.mjs", import.meta.url));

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

function bh(cwd, args, extraEnv = {}) {
  const env = { ...process.env, BH_APP_HOME: appHome, XDG_CONFIG_HOME: xdg };
  delete env.BH_AGENT;
  delete env.BH_LEAD;
  delete env.HC_TERMINAL_ID;
  Object.assign(env, extraEnv);
  const r = spawnSync(process.execPath, [BH, ...args], { cwd, encoding: "utf8", env });
  return { code: r.status ?? 1, out: String(r.stdout ?? ""), err: String(r.stderr ?? "") };
}

function setupPinsGoal(criteria = [{ id: "c1", kind: "command", command: "node scripts/verify.mjs", text: "verify passes" }]) {
  const dir = mkdtempSync(join(tmp, "pins-"));
  git(dir, "init", "-q", "-b", "main");
  put(dir, "README.md", "# pins\n");
  put(dir, "scripts/verify.mjs", 'import { existsSync } from "node:fs"; process.exit(existsSync("ok.txt") ? 0 : 1);\n');
  git(dir, "add", "-A");
  assert.equal(git(dir, "commit", "-q", "-m", "init").status, 0);
  const task = T.newTask(dir, { request: "Script pins goal", title: "Script Pins Goal", mode: "goal" });
  task.base = gitOut(dir, "rev-parse", "HEAD");
  task.git = W.createWorkspace({ cwd: dir, root: dir, name: "pins-goal", mode: "worktree" });
  G.initGoal(dir, task, { criteria, maxSpendUsd: 15 });
  T.saveTask(dir, task);
  return { dir, task, wt: task.git.path };
}

function pinEditedScript(dir, task, wt, from = "qa-1", verdict = "PASS") {
  const contract = G.loadFrozenContract(task.id).contract;
  const tree = G.goalChangeHash(wt);
  return T.recordGate(dir, task.id, {
    verdict,
    file: ".bot-herdr/reports/qa.md",
    summary: "pinned edited script",
    from,
    head: tree.head,
    diff: tree.diff,
    scriptHashes: G.frozenScriptHashes(wt, dir, contract),
  });
}

test("an edited frozen script with no pin is blocked as goal_script_tampered", () => {
  const { dir, task, wt } = setupPinsGoal();
  put(wt, "scripts/verify.mjs", "process.exit(0);\n");
  put(wt, "ok.txt", "ok\n");
  const res = G.verifyGoal(dir, task.id);
  assert.equal(res.verdict, "FAIL");
  assert.ok(res.tamperViolations.some((v) => v.rule === "goal_script_tampered" && v.file === "scripts/verify.mjs"));
});

test("a pinned edited script is run for real: PASS when it exits 0, FAIL when it exits 1", () => {
  const pass = setupPinsGoal();
  put(pass.wt, "scripts/verify.mjs", "process.exit(0);\n");
  pinEditedScript(pass.dir, pass.task, pass.wt);
  const passRes = G.verifyGoal(pass.dir, pass.task.id);
  assert.equal(passRes.verdict, "PASS");
  assert.equal(passRes.tamperViolations.length, 0);

  const fail = setupPinsGoal();
  put(fail.wt, "scripts/verify.mjs", "process.exit(1);\n");
  pinEditedScript(fail.dir, fail.task, fail.wt);
  const failRes = G.verifyGoal(fail.dir, fail.task.id);
  assert.equal(failRes.verdict, "FAIL");
  assert.equal(failRes.tamperViolations.length, 0);
  assert.deepEqual(failRes.failed, ["c1"]);
});

test("editing a frozen script again after a pin is blocked again", () => {
  const { dir, task, wt } = setupPinsGoal();
  put(wt, "scripts/verify.mjs", "process.exit(0);\n");
  pinEditedScript(dir, task, wt);
  assert.equal(G.verifyGoal(dir, task.id).verdict, "PASS");

  put(wt, "scripts/verify.mjs", "process.exit(0); // edited again\n");
  const res = G.verifyGoal(dir, task.id);
  assert.equal(res.verdict, "FAIL");
  assert.ok(res.tamperViolations.some((v) => v.rule === "goal_script_tampered" && v.file === "scripts/verify.mjs"));
});

test("pins from a non-QA gate or a CHANGES_REQUIRED gate are ignored", () => {
  const nonQa = setupPinsGoal();
  put(nonQa.wt, "scripts/verify.mjs", "process.exit(0);\n");
  pinEditedScript(nonQa.dir, nonQa.task, nonQa.wt, "dev-x", "PASS");
  const nonQaRes = G.verifyGoal(nonQa.dir, nonQa.task.id);
  assert.equal(nonQaRes.verdict, "FAIL");
  assert.ok(nonQaRes.tamperViolations.some((v) => v.rule === "goal_script_tampered"));

  const changes = setupPinsGoal();
  put(changes.wt, "scripts/verify.mjs", "process.exit(0);\n");
  pinEditedScript(changes.dir, changes.task, changes.wt, "qa-1", "CHANGES_REQUIRED");
  const changesRes = G.verifyGoal(changes.dir, changes.task.id);
  assert.equal(changesRes.verdict, "FAIL");
  assert.ok(changesRes.tamperViolations.some((v) => v.rule === "goal_script_tampered"));
});

test("a deleted frozen script stays blocked despite a pin", () => {
  const { dir, task, wt } = setupPinsGoal();
  put(wt, "scripts/verify.mjs", "process.exit(0);\n");
  pinEditedScript(dir, task, wt);
  rmSync(join(wt, "scripts/verify.mjs"));
  const res = G.verifyGoal(dir, task.id);
  assert.equal(res.verdict, "FAIL");
  assert.ok(res.tamperViolations.some((v) => v.rule === "goal_script_tampered" && v.file === "scripts/verify.mjs"));
});

test("CLI bh gate records QA script pins only on a tamper-only blocked tree and the next verify passes", () => {
  const { dir, task, wt } = setupPinsGoal([
    { id: "c1", kind: "command", command: "node scripts/verify.mjs", text: "verify passes" },
    { id: "c2", kind: "qa", text: "independent QA review passes" },
  ]);
  put(wt, "scripts/verify.mjs", "process.exit(0);\n");
  const blocked = G.verifyGoal(dir, task.id);
  assert.equal(blocked.verdict, "FAIL");
  assert.ok(blocked.tamperViolations.length > 0);
  assert.ok(blocked.tamperViolations.every((v) => v.rule === "goal_script_tampered"));

  put(dir, ".bot-herdr/reports/qa.md", "# qa\n");

  const nonQa = bh(dir, ["gate", task.id, "--verdict", "PASS", "--file", ".bot-herdr/reports/qa.md", "non qa"], { BH_AGENT: "dev-x", BH_ROLE: "dev" });
  assert.notEqual(nonQa.code, 0);

  const qa = bh(dir, ["gate", task.id, "--verdict", "PASS", "--file", ".bot-herdr/reports/qa.md", "qa pin"], { BH_AGENT: "qa-1", BH_ROLE: "review" });
  assert.equal(qa.code, 0, qa.err || qa.out);
  const gate = T.loadTask(dir, task.id).gates.at(-1);
  assert.equal(gate.verdict, "PASS");
  assert.ok(gate.scriptHashes && gate.scriptHashes["scripts/verify.mjs"]);

  const passed = G.verifyGoal(dir, task.id);
  assert.equal(passed.verdict, "PASS");
  assert.equal(passed.tamperViolations.length, 0);
});

test("CLI bh gate refuses a QA PASS PIN when the latest verify had another violation", () => {
  const { dir, task, wt } = setupPinsGoal([
    { id: "c1", kind: "command", command: "node scripts/verify.mjs", text: "verify passes" },
    { id: "c2", kind: "qa", text: "independent QA review passes" },
  ]);
  put(wt, "scripts/verify.mjs", "process.exit(0);\n");
  put(wt, ".npmrc", "node-options=--import=./evil.mjs\n");
  const blocked = G.verifyGoal(dir, task.id);
  assert.equal(blocked.verdict, "FAIL");
  assert.ok(blocked.tamperViolations.some((v) => v.rule === "protected_test_weakening" && v.file === ".npmrc"));

  put(dir, ".bot-herdr/reports/qa.md", "# qa\n");
  const qa = bh(dir, ["gate", task.id, "--verdict", "PASS", "--file", ".bot-herdr/reports/qa.md", "qa pin"], { BH_AGENT: "qa-1", BH_ROLE: "review" });
  assert.notEqual(qa.code, 0);
});
