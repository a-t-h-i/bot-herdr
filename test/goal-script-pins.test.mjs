// Regression tests for QA-pinned frozen Goal check scripts: only content pinned by an independent
// QA PASS gate on the Goal may differ from the frozen hash, and bh gate may record that PASS when
// the latest verify on the exact tree was blocked only by goal_script_tampered.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
  for (const key of ["BH_AGENT", "BH_LEAD", "HC_TERMINAL_ID", "BH_ROLE", "BH_THREAD", "BH_TASK", "BH_STEP", "BH_PARENT", "BH_SPAWN_DEPTH", "BH_NAME", "BH_OUT"]) delete env[key];
  Object.assign(env, extraEnv);
  const r = spawnSync(process.execPath, [BH, ...args], { cwd, encoding: "utf8", env });
  return { code: r.status ?? 1, out: String(r.stdout ?? ""), err: String(r.stderr ?? "") };
}

const cleanHeadHash = (head) => createHash("sha1").update(`${head}\n`).digest("hex");
const pinsCriteria = [
  { id: "c1", kind: "command", command: "node scripts/verify.mjs", text: "verify passes" },
  { id: "c2", kind: "qa", text: "independent QA review passes" },
];

function setupPinsGoal(
  criteria = [{ id: "c1", kind: "command", command: "node scripts/verify.mjs", text: "verify passes" }],
  { gitignore = "", scriptPath = "scripts/verify.mjs", script = 'import { existsSync } from "node:fs"; process.exit(existsSync("ok.txt") ? 0 : 1);\n' } = {},
) {
  const dir = mkdtempSync(join(tmp, "pins-"));
  git(dir, "init", "-q", "-b", "main");
  put(dir, "README.md", "# pins\n");
  put(dir, scriptPath, script);
  if (gitignore) put(dir, ".gitignore", gitignore);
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

test("CLI milestone ready refuses a tamper-only pinned tree until verify supplies fresh PASS receipts", () => {
  const { dir, task, wt } = setupPinsGoal(pinsCriteria);
  put(wt, "scripts/verify.mjs", "process.exit(0);\n");
  git(wt, "add", "-A");
  assert.equal(git(wt, "commit", "-q", "-m", "tamper script").status, 0);
  const blocked = G.verifyGoal(dir, task.id);
  assert.equal(blocked.verdict, "FAIL");
  assert.ok(blocked.tamperViolations.length > 0);
  assert.ok(blocked.tamperViolations.every((v) => v.rule === "goal_script_tampered"));

  put(dir, ".bot-herdr/reports/qa.md", "# qa\n");
  const qa = bh(dir, ["gate", task.id, "--verdict", "PASS", "--file", ".bot-herdr/reports/qa.md", "qa pin"], { BH_AGENT: "qa-1", BH_ROLE: "review" });
  assert.equal(qa.code, 0, qa.err || qa.out);
  const head = gitOut(wt, "rev-parse", "HEAD");
  T.recordCheck(dir, task.id, { at: new Date().toISOString(), head, diff: cleanHeadHash(head), exit: 0, timedOut: false, outcome: "pass", ran: { tests: 1, typecheck: 1 }, command: "probe" });
  put(dir, "summary.md", "## What changed\nx\n## How it was checked\ny\n");
  const summary = join(dir, "summary.md");
  const ready = bh(dir, ["goal", "milestone", task.id, "ready", "1", "--no-auto-ship", "--summary-file", summary]);
  assert.notEqual(ready.code, 0);
  assert.match(`${ready.out}${ready.err}`, /fresh PASS receipts/);
  assert.notEqual(T.loadTask(dir, task.id).stage, "shipping");

  const verified = G.verifyGoal(dir, task.id);
  assert.equal(verified.verdict, "PASS");
});

test("CLI bh gate refuses a QA PASS pin after a gitignored .npmrc is added post-verify", () => {
  const { dir, task, wt } = setupPinsGoal(pinsCriteria, { gitignore: ".npmrc\n" });
  put(wt, "scripts/verify.mjs", "process.exit(0);\n");
  const blocked = G.verifyGoal(dir, task.id);
  assert.equal(blocked.verdict, "FAIL");
  assert.ok(blocked.tamperViolations.length > 0);
  assert.ok(blocked.tamperViolations.every((v) => v.rule === "goal_script_tampered"));

  put(wt, ".npmrc", "node-options=--import=./evil.mjs\n");
  put(dir, ".bot-herdr/reports/qa.md", "# qa\n");
  const before = T.loadTask(dir, task.id).gates?.length ?? 0;
  const qa = bh(dir, ["gate", task.id, "--verdict", "PASS", "--file", ".bot-herdr/reports/qa.md", "qa pin"], { BH_AGENT: "qa-1", BH_ROLE: "review" });
  assert.notEqual(qa.code, 0);
  assert.match(qa.err, /fresh PASS receipts/);
  assert.equal(T.loadTask(dir, task.id).gates?.length ?? 0, before);
});

test("an intermediate-milestone QA PASS gate with an extra violation stores no scriptHashes and verify stays blocked", () => {
  const { dir, task, wt } = setupPinsGoal(pinsCriteria);
  put(wt, "scripts/verify.mjs", "process.exit(0);\n");
  put(wt, ".npmrc", "node-options=--import=./evil.mjs\n");
  const m2 = bh(dir, ["goal", "milestone", task.id, "add", "M2 :: two"]);
  assert.equal(m2.code, 0, m2.err || m2.out);
  put(dir, ".bot-herdr/reports/qa.md", "# qa\n");
  const qa = bh(dir, ["gate", task.id, "--verdict", "PASS", "--milestone", "1", "--file", ".bot-herdr/reports/qa.md", "milestone pin"], { BH_AGENT: "qa-1", BH_ROLE: "review" });
  assert.equal(qa.code, 0, qa.err || qa.out);
  const gate = T.loadTask(dir, task.id).gates.at(-1);
  assert.equal(gate.milestone, 1);
  assert.equal(gate.scriptHashes, undefined);
  const res = G.verifyGoal(dir, task.id);
  assert.equal(res.verdict, "FAIL");
  assert.ok(res.tamperViolations.some((v) => v.rule === "goal_script_tampered"));
  assert.ok(res.tamperViolations.some((v) => v.rule === "protected_test_weakening" && v.file === ".npmrc"));
});

test("an intermediate-milestone QA PASS gate with only a tampered script stores no scriptHashes", () => {
  const { dir, task, wt } = setupPinsGoal(pinsCriteria);
  put(wt, "scripts/verify.mjs", "process.exit(0);\n");
  const m2 = bh(dir, ["goal", "milestone", task.id, "add", "M2 :: two"]);
  assert.equal(m2.code, 0, m2.err || m2.out);
  put(dir, ".bot-herdr/reports/qa.md", "# qa\n");
  const qa = bh(dir, ["gate", task.id, "--verdict", "PASS", "--milestone", "1", "--file", ".bot-herdr/reports/qa.md", "milestone pin"], { BH_AGENT: "qa-1", BH_ROLE: "review" });
  assert.equal(qa.code, 0, qa.err || qa.out);
  const gate = T.loadTask(dir, task.id).gates.at(-1);
  assert.equal(gate.scriptHashes, undefined);
  const res = G.verifyGoal(dir, task.id);
  assert.equal(res.verdict, "FAIL");
  assert.ok(res.tamperViolations.some((v) => v.rule === "goal_script_tampered"));
});

test("a frozen shared script swapped after a tamper-only blocked verify refuses the QA PASS pin", () => {
  const criteria = [
    { id: "c1", kind: "command", command: "bh scripts run verify", text: "verify passes" },
    { id: "c2", kind: "qa", text: "independent QA review passes" },
  ];
  const { dir, task, wt } = setupPinsGoal(criteria, {
    gitignore: "/.bot-herdr/*\n",
    scriptPath: ".bot-herdr/scripts/verify.mjs",
    script: "process.exit(1);\n",
  });
  put(dir, ".bot-herdr/scripts/verify.mjs", "process.exit(2);\n");
  const blocked = G.verifyGoal(dir, task.id);
  assert.equal(blocked.verdict, "FAIL");
  assert.ok(blocked.tamperViolations.length > 0);
  assert.ok(blocked.tamperViolations.every((v) => v.rule === "goal_script_tampered"));

  put(dir, ".bot-herdr/scripts/verify.mjs", "process.exit(0);\n");
  const tree = G.goalChangeHash(wt);
  assert.equal(tree.head, blocked.head);
  assert.equal(tree.diff, blocked.diff);
  const contract = G.loadFrozenContract(task.id).contract;
  assert.equal(G.tamperOnlyBlock(dir, T.loadTask(dir, task.id), wt, contract), false);

  put(dir, ".bot-herdr/reports/qa.md", "# qa\n");
  const before = (T.loadTask(dir, task.id).gates ?? []).length;
  const qa = bh(dir, ["gate", task.id, "--verdict", "PASS", "--file", ".bot-herdr/reports/qa.md", "qa pin"], { BH_AGENT: "qa-1", BH_ROLE: "review" });
  assert.notEqual(qa.code, 0);
  assert.equal((T.loadTask(dir, task.id).gates ?? []).length, before);
  const res = G.verifyGoal(dir, task.id);
  assert.equal(res.verdict, "FAIL");
  assert.ok(res.tamperViolations.some((v) => v.rule === "goal_script_tampered" && v.file === ".bot-herdr/scripts/verify.mjs"));
});

test("a PASS gate with no from stores no script pin verify accepts", () => {
  const { dir, task, wt } = setupPinsGoal(pinsCriteria);
  put(wt, "scripts/verify.mjs", "process.exit(0);\n");
  const blocked = G.verifyGoal(dir, task.id);
  assert.equal(blocked.verdict, "FAIL");
  assert.ok(blocked.tamperViolations.length > 0);

  put(dir, ".bot-herdr/reports/qa.md", "# qa\n");
  const gate = bh(dir, ["gate", task.id, "--verdict", "PASS", "--file", ".bot-herdr/reports/qa.md", "human pin"]);
  assert.equal(gate.code, 0, gate.err || gate.out);
  const gateRow = (T.loadTask(dir, task.id).gates ?? []).at(-1);
  assert.equal(gateRow?.from, null);
  const res = G.verifyGoal(dir, task.id);
  assert.equal(res.verdict, "FAIL");
  assert.ok(res.tamperViolations.some((v) => v.rule === "goal_script_tampered" && v.file === "scripts/verify.mjs"));
});
