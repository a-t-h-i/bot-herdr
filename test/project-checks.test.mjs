// Project checks (.bot-herdr/checks/): bh check runs project-specific check scripts,
// records durations and per-check results, fails on non-zero exit with diagnostic output,
// and stays scoped to the current worktree without leaking from the main checkout.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-proj-checks-"));
const APP = join(tmp, "app");
mkdirSync(join(APP, "data", "bot-herdr"), { recursive: true });
writeFileSync(join(APP, "data", "bot-herdr", "config.json"), JSON.stringify({ classifier: { enabled: false } }));
process.env.BH_APP_HOME = APP;

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const IM = await import(new URL("../mods/bot-herdr/engine/lib/improve.mjs", import.meta.url));
const CLEAN = {
  BH_TASK: "",
  BH_AGENT: "",
  BH_PARENT: "",
  BH_LEAD: "",
  BH_STEP: "",
  BH_ROLE: "",
  BH_THREAD: "",
  BH_CHECK_TIMEOUT_MS: "",
  HC_TERMINAL_ID: "",
  BH_APP_HOME: APP,
  XDG_CONFIG_HOME: join(tmp, "xdg"),
};

const runBh = (args, cwd) => {
  const r = spawnSync(process.execPath, [BH, ...args], { cwd, encoding: "utf8", timeout: 60000, env: { ...process.env, ...CLEAN } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });

function write(dir, rel, text) {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

function repo(files = { "src/a.mjs": "export const a = 1;\n" }) {
  const dir = mkdtempSync(join(tmp, "proj-"));
  assert.equal(git(dir, "init", "-q", "-b", "main").status, 0);
  git(dir, "config", "commit.gpgsign", "false");
  for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
  git(dir, "add", "-A");
  assert.equal(git(dir, "commit", "-q", "-m", "init").status, 0);
  return dir;
}

test("bh check passes with a green .bot-herdr/checks/no_raw_sql.mjs and records ran and duration", () => {
  const dir = repo();
  write(dir, ".bot-herdr/checks/no_raw_sql.mjs", [
    'console.log("no raw SQL found");',
    "process.exitCode = 0;",
    "",
  ].join("\n"));

  const jsonRes = runBh(["check", "--no-task", "--json"], dir);
  assert.equal(jsonRes.code, 0, jsonRes.out + jsonRes.err);
  const receipt = JSON.parse(jsonRes.out);
  assert.equal(receipt.exit, 0);
  assert.equal(receipt.outcome, "pass");
  assert.equal(receipt.ran.projectChecks, 1);
  assert.equal(typeof receipt.durations.projectChecksMs, "number");
  assert.ok(receipt.durations.projectChecksMs >= 0);
  assert.equal(Array.isArray(receipt.projectChecks), true);
  assert.equal(receipt.projectChecks.length, 1);
  assert.equal(receipt.projectChecks[0].name, "no_raw_sql");
  assert.equal(receipt.projectChecks[0].file, ".bot-herdr/checks/no_raw_sql.mjs");
  assert.equal(receipt.projectChecks[0].exit, 0);
  assert.equal(typeof receipt.projectChecks[0].ms, "number");

  const textRes = runBh(["check", "--no-task"], dir);
  assert.equal(textRes.code, 0, textRes.out + textRes.err);
  assert.match(textRes.out, /## Project checks/);
  assert.match(textRes.out, /1 project check/);
});

test("bh check fails on non-zero .bot-herdr/checks/no_raw_sql.mjs, surfaces diagnostics and saves raw log", () => {
  const dir = repo();
  write(dir, ".bot-herdr/checks/no_raw_sql.mjs", [
    'console.error("Why this is wrong: Raw SQL string interpolation allows SQL injection.");',
    'console.error("What to do instead: Use parameterized queries with bound placeholders.");',
    "process.exitCode = 1;",
    "",
  ].join("\n"));

  const textRes = runBh(["check", "--no-task"], dir);
  assert.equal(textRes.code, 1, textRes.out + textRes.err);
  assert.match(textRes.out, /Raw SQL string interpolation allows SQL injection/);
  assert.match(textRes.out, /Use parameterized queries with bound placeholders/);
  const logFile = /Full log: (\.bot-herdr\/logs\/\S+\.log)/.exec(textRes.out)?.[1];
  assert.ok(logFile && existsSync(join(dir, logFile)), textRes.out);
  const rawLog = readFileSync(join(dir, logFile), "utf8");
  assert.match(rawLog, /Raw SQL string interpolation allows SQL injection/);
  assert.match(rawLog, /Use parameterized queries with bound placeholders/);

  const jsonRes = runBh(["check", "--no-task", "--json"], dir);
  assert.equal(jsonRes.code, 1);
  const receipt = JSON.parse(jsonRes.out);
  assert.equal(receipt.exit, 1);
  assert.equal(receipt.outcome, "fail");
  assert.equal(receipt.ran.projectChecks, 1);
  assert.equal(receipt.projectChecks[0].exit, 1);
  assert.match(receipt.projectChecks[0].out, /Raw SQL string interpolation/);
  assert.ok(receipt.logFile && existsSync(join(dir, receipt.logFile)));
});

test("drafted check saved via saveProjectCheck catches offending code in bh check and passes once fixed", () => {
  const dir = repo();
  const drafted = IM.draftCheckForMistake({
    name: "no_raw_sql",
    pattern: "RAW_SQL_CONCAT",
    whyWrong: "Concatenating user input into SQL enables injection.",
    fixInstead: "Pass parameters to db.query(sql, params).",
  });
  IM.saveProjectCheck(dir, drafted);

  write(dir, "src/query.mjs", 'export const q = "RAW_SQL_CONCAT";\n');
  const red = runBh(["check", "--no-task"], dir);
  assert.equal(red.code, 1, red.out + red.err);
  assert.match(red.out, /Concatenating user input into SQL enables injection/);
  assert.match(red.out, /Pass parameters to db\.query/);

  write(dir, "src/query.mjs", 'export const q = "SELECT 1";\n');
  const green = runBh(["check", "--no-task", "--json"], dir);
  assert.equal(green.code, 0, green.out + green.err);
  assert.equal(JSON.parse(green.out).projectChecks[0].exit, 0);
});

test("worktree bh check only runs checks present in that worktree, never leaking from main checkout", () => {
  const dir = repo();
  write(dir, ".bot-herdr/checks/main_fail.mjs", 'console.error("main only"); process.exitCode = 1;\n');
  const wt = join(dir, ".bot-herdr", "worktrees", "wt-isolated");
  assert.equal(git(dir, "worktree", "add", "-q", "-b", "wt-isolated", wt, "main").status, 0);

  const wtRes = runBh(["check", "--no-task", "--json"], wt);
  assert.equal(wtRes.code, 0, wtRes.out + wtRes.err);
  const receipt = JSON.parse(wtRes.out);
  assert.equal(receipt.ran.projectChecks ?? 0, 0);
  assert.equal(receipt.projectChecks, undefined);
});

test("cleanup", () => {
  rmSync(tmp, { recursive: true, force: true });
});
