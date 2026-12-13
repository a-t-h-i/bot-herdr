// failure_digest: a compact digest of a failing log, its CLI, and how bh check uses it (raw log saved under .bot-herdr/logs/).

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-digest-"));
const APP = join(tmp, "app");
mkdirSync(join(APP, "data", "bot-herdr"), { recursive: true });
writeFileSync(join(APP, "data", "bot-herdr", "config.json"), JSON.stringify({ classifier: { enabled: false } }));
process.env.BH_APP_HOME = APP;

const ENGINE = fileURLToPath(new URL("../mods/bot-herdr/engine/", import.meta.url));
const BH = join(ENGINE, "bh.mjs");
const SCRIPT = join(ENGINE, "scripts", "failure_digest.mjs");
const { digestLog, saveCheckLog } = await import(new URL("../mods/bot-herdr/engine/scripts/failure_digest.mjs", import.meta.url));
const CLEAN = { BH_TASK: "", BH_AGENT: "", BH_PARENT: "", BH_LEAD: "", BH_STEP: "", BH_ROLE: "", BH_THREAD: "", BH_CHECK_TIMEOUT_MS: "", HC_TERMINAL_ID: "", BH_APP_HOME: APP, XDG_CONFIG_HOME: join(tmp, "xdg") };
const run = (args, cwd, input) => spawnSync(process.execPath, args, { cwd, input, encoding: "utf8", timeout: 120000, env: { ...process.env, ...CLEAN } });
const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });

function project(files) {
  const dir = mkdtempSync(join(tmp, "proj-"));
  git(dir, "init", "-q");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

const LOG = [
  "✖ adds numbers (3.2ms)",
  "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
  "src/a.mjs:4:7 error Unexpected thing",
].join("\n");

test("digestLog finds failing tests, file:line and assertion messages", () => {
  const dir = project({ "src/a.mjs": "export const a = 1;\n" });
  const d = digestLog(LOG, { root: dir, exit: 1 });
  assert.deepEqual(d.failing, ["adds numbers"]);
  assert.match(d.summary, /## Failing tests\n- adds numbers/);
  assert.match(d.summary, /src\/a\.mjs\n {2}4: error Unexpected thing/);
  assert.match(d.summary, /AssertionError \[ERR_ASSERTION\]: Expected values/);
});

test("digestLog caps a 500-line log at maxLines with a truncation marker", () => {
  const log = Array.from({ length: 250 }, (_, i) => `✖ test ${i}\nError: broke ${i}`).join("\n");
  const lines = digestLog(log, { exit: 1 }).summary.split("\n");
  assert.equal(lines.length, 40);
  assert.equal(lines.at(-1), "... (truncated; see full log)");
  assert.ok(digestLog(log, { maxLines: 10 }).summary.split("\n").length <= 10);
});

test("saveCheckLog writes under the main store's .bot-herdr/logs/ with a relative posix path", () => {
  const dir = project({ "a.txt": "a\n" });
  const rel = saveCheckLog(join(dir, ".bot-herdr", "worktrees", "ship-x"), "ship x/1", "raw");
  assert.match(rel, /^\.\.\/\.\.\/logs\/|^\.bot-herdr\/logs\//);
  const own = saveCheckLog(dir, "check", "raw text");
  assert.match(own, /^\.bot-herdr\/logs\/[\w-]+-check\.log$/);
  assert.equal(readFileSync(join(dir, own), "utf8"), "raw text");
});

test("the CLI digests piped stdin and answers --help", () => {
  const dir = project({ "src/a.mjs": "export const a = 1;\n" });
  const piped = run([SCRIPT], dir, LOG);
  assert.equal(piped.status, 0, piped.stderr);
  assert.match(piped.stdout, /## Digest: .*1 failing test/);
  const help = run([SCRIPT, "--help"], dir);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /usage:/);
});

const failingProject = (body) => project({
  "package.json": JSON.stringify({ name: "p", private: true, scripts: { test: "node --test tests/a.test.mjs" } }),
  "lib/a.mjs": "export const a = 1;\n",
  "lib/thing.mjs": "export const x = 1;\n",
  "tests/a.test.mjs": ["// covers lib/a.mjs", 'import { test } from "node:test";', 'import assert from "node:assert/strict";', body, ""].join("\n"),
});

test("a red bh check prints a compact digest and the full log path, and records logFile", () => {
  const body = Array.from({ length: 60 }, (_, i) => `test("bad ${i}", () => assert.equal(${i}, -1));`).join("\n");
  const dir = failingProject(body);
  writeFileSync(join(dir, "lib", "thing.mjs"), "export const x = 2;\n");
  const r = run([BH, "check", "--no-task"], dir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const digest = r.stdout.slice(r.stdout.indexOf("## Digest:"), r.stdout.indexOf("\nFull log:"));
  assert.ok(digest.split("\n").length <= 40, digest);
  const logFile = /Full log: (\.bot-herdr\/logs\/\S+\.log)/.exec(r.stdout)?.[1];
  assert.ok(logFile && existsSync(join(dir, logFile)), r.stdout);
  const json = JSON.parse(run([BH, "check", "--no-task", "--json"], dir).stdout);
  assert.match(json.logFile, /^\.bot-herdr\/logs\//);
});

test("a timed-out bh check says so with the full log path", () => {
  const dir = failingProject('test("slow", async () => { await new Promise((r) => setTimeout(r, 20000)); });');
  writeFileSync(join(dir, "lib", "thing.mjs"), "export const x = 2;\n");
  const r = run([BH, "check", "--no-task", "--suite-timeout", "2"], dir);
  assert.match(r.stdout, /timed out after 2 s/);
  const logFile = /Check timed out after 2 s\. Full log: (\.bot-herdr\/logs\/\S+\.log)/.exec(r.stdout)?.[1];
  assert.ok(logFile && existsSync(join(dir, logFile)), r.stdout);
});
