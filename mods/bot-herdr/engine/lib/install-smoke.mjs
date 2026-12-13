#!/usr/bin/env node
// Post-install smoke test and automatic rollback helper for bot-herdr.
// Spawns a real headless child against the installed engine on an isolated temp repo,
// verifies `bh check` and `bh report`, and restores the previous engine on failure.

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const INSTALL_ROLLBACK_REF = "refs/bot-herdr/install-rollback";
const STAMP = ".installed.json";

/** Env stripped of caller BH_*, HC_* and node --test context, merged with `extra`. */
function smokeEnv(extra = {}) {
  const keep = ([k]) => !/^(BH|HC)_/i.test(k) && k.toUpperCase() !== "NODE_TEST_CONTEXT";
  return { ...Object.fromEntries(Object.entries(process.env).filter(keep)), ...extra };
}

const git = (cwd, args) => spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });

function readJsonl(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

function fakeHcSource() {
  return [
    'if (process.argv[2] === "ls") process.stdout.write(JSON.stringify({ terminals: [] }));',
    "",
  ].join("\n");
}

function fakeClaudeSource(installedBh) {
  return [
    'import { spawnSync } from "node:child_process";',
    'import { mkdirSync, readFileSync, writeFileSync } from "node:fs";',
    'import { dirname, join } from "node:path";',
    `const BH = ${JSON.stringify(installedBh)};`,
    'const prompt = readFileSync(0, "utf8");',
    'if (!prompt.trim()) { console.error("smoke fake-claude: empty prompt"); process.exit(2); }',
    'const taskId = process.env.BH_TASK;',
    'if (!taskId) { console.error("smoke fake-claude: missing BH_TASK"); process.exit(3); }',
    'const chk = spawnSync(process.execPath, [BH, "check", "--full"], { cwd: process.cwd(), encoding: "utf8", env: process.env, windowsHide: true });',
    'if (chk.status !== 0) { console.error("smoke bh check failed:", chk.stdout, chk.stderr); process.exit(chk.status ?? 4); }',
    'const relReport = `.bot-herdr/tasks/${taskId}/reports/dev-smoke.md`;',
    'const absReport = join(process.cwd(), relReport);',
    'mkdirSync(dirname(absReport), { recursive: true });',
    'writeFileSync(absReport, "## Summary\\nSmoke check passed.\\n\\n## Verification\\n- bh check — pass\\n");',
    'const rep = spawnSync(process.execPath, [BH, "report", taskId, "--status", "done", "--to", "t0", "--file", relReport, "Smoke check passed"], { cwd: process.cwd(), encoding: "utf8", env: process.env, windowsHide: true });',
    'if (rep.status !== 0) { console.error("smoke bh report failed:", rep.stdout, rep.stderr); process.exit(rep.status ?? 5); }',
    'const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
    'out({ type: "system", subtype: "init" });',
    'out({ type: "assistant", message: { content: [{ type: "text", text: "Smoke check passed." }] } });',
    'out({ type: "result", subtype: "success", is_error: false, result: "Smoke check passed.", usage: { input_tokens: 10, output_tokens: 5 } });',
    "",
  ].join("\n");
}

function initSmokeApp(root, claudeSource) {
  const appDir = join(root, "app");
  const dataDir = join(appDir, "data", "bot-herdr");
  mkdirSync(dataDir, { recursive: true });
  const fakeHcPath = join(root, "fake-hc.mjs");
  const fakeClaudePath = join(root, "fake-claude.mjs");
  writeFileSync(fakeHcPath, fakeHcSource());
  writeFileSync(fakeClaudePath, claudeSource);
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ agents: { access: "standard" }, classifier: { enabled: false } }));
  writeFileSync(join(dataDir, "agents.json"), JSON.stringify({
    agents: [{ role: "dev", harness: "claude", model: "claude-sonnet-5-5", effort: "" }],
    known: [{ key: "claude", name: "claude", run: [process.execPath, fakeClaudePath], installed: true }],
  }));
  return { appDir, fakeHcPath };
}

function initSmokeRepo(root) {
  const repoDir = join(root, "repo");
  mkdirSync(join(repoDir, "test"), { recursive: true });
  const init = git(repoDir, ["init", "-q", "-b", "main"]);
  if (init.status !== 0) throw new Error(`git init failed: ${init.stderr || init.stdout}`);
  writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "smoke-repo", private: true, scripts: { test: "node --test" } }, null, 2) + "\n");
  writeFileSync(join(repoDir, "test", "smoke.test.mjs"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("smoke passes", () => { assert.equal(1 + 1, 2); });\n');
  writeFileSync(join(repoDir, ".gitignore"), "/.bot-herdr/\n");
  git(repoDir, ["add", "-A"]);
  const commit = git(repoDir, ["-c", "user.name=smoke", "-c", "user.email=smoke@localhost", "commit", "-q", "-m", "init"]);
  if (commit.status !== 0) throw new Error(`git commit failed: ${commit.stderr || commit.stdout}`);
  return repoDir;
}

function verifySmokeArtifacts(repoDir, taskId) {
  const taskDir = join(repoDir, ".bot-herdr", "tasks", taskId);
  const checks = readJsonl(join(taskDir, "checks.jsonl"));
  const passedCheck = checks.find((c) => c.exit === 0 && c.outcome === "pass" && Number(c.counts?.pass ?? 0) >= 1);
  if (!passedCheck) {
    const counts = checks.map((c) => Number(c.counts?.pass ?? 0));
    throw new Error(`checks.jsonl has no passing receipt with >= 1 passing test (${checks.length} entry/entries, pass counts: [${counts.join(", ")}])`);
  }
  const board = readJsonl(join(taskDir, "board.jsonl"));
  const done = board.find((e) => e.kind === "done" && e.from === "dev-smoke" && e.status === "done" && e.receipt?.exit === 0);
  if (!done) throw new Error("board.jsonl has no done report from dev-smoke with receipt.exit === 0");
  const flags = board.filter((e) => e.kind === "flag");
  if (flags.length > 0) throw new Error(`board.jsonl has ${flags.length} flag entry/entries: ${flags.map((f) => f.text).join("; ")}`);
  return `task ${taskId}: check pass + done report verified`;
}

function runHeadlessCheckAndReport(ctx) {
  const installedBh = join(ctx.modDir, "engine", "bh.mjs");
  if (!existsSync(installedBh)) throw new Error(`installed engine missing: ${installedBh}`);
  const root = mkdtempSync(join(tmpdir(), "bh-smoke-"));
  try {
    const { appDir, fakeHcPath } = initSmokeApp(root, fakeClaudeSource(installedBh));
    const repoDir = initSmokeRepo(root);
    const env = smokeEnv({ BH_APP_HOME: appDir, BH_HC: fakeHcPath, HC_TERMINAL_ID: "t-smoke", FORCE_COLOR: "0" });
    const created = spawnSync(process.execPath, [installedBh, "task", "new", "Smoke check", "--no-git", "--json"], { cwd: repoDir, encoding: "utf8", timeout: ctx.timeoutMs, env, windowsHide: true });
    if (created.status !== 0) throw new Error(`bh task new failed (${created.status}): ${(created.stderr || created.stdout || "").trim()}`);
    const task = JSON.parse(created.stdout);
    const agent = spawnSync(process.execPath, [installedBh, "agent", "dev", "--mode", "child", "--name", "dev-smoke", "--parent", "t0", "--task", task.id, "--thread", task.id, "--depth", "1", "--", "Run bh check and bh report"], { cwd: repoDir, input: "", encoding: "utf8", timeout: ctx.timeoutMs, env, windowsHide: true });
    if (agent.error) throw new Error(`bh agent error: ${agent.error.message}`);
    if (agent.status !== 0) throw new Error(`bh agent exited ${agent.status}: ${(agent.stderr || agent.stdout || "").trim().slice(-400)}`);
    return verifySmokeArtifacts(repoDir, task.id);
  } finally {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }
}

function fakeClaudeHardeningSource(argvDumpPath) {
  return [
    'import { readFileSync, writeFileSync } from "node:fs";',
    'readFileSync(0, "utf8");',
    `writeFileSync(${JSON.stringify(argvDumpPath)}, JSON.stringify(process.argv.slice(2)));`,
    'const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
    'out({ type: "system", subtype: "init" });',
    'out({ type: "result", subtype: "success", is_error: false, result: "ok" });',
    "",
  ].join("\n");
}

function verifyHardenedArgv(argv) {
  const settingsFlags = argv.filter((a) => a === "--settings" || a.startsWith("--settings="));
  if (settingsFlags.length !== 1) throw new Error(`expected exactly 1 --settings flag, found ${settingsFlags.length}`);
  const sIdx = argv.findIndex((a) => a === "--settings" || a.startsWith("--settings="));
  const rawSettings = argv[sIdx] === "--settings" ? argv[sIdx + 1] : argv[sIdx].slice("--settings=".length);
  const settings = JSON.parse(rawSettings);
  if (settings.disableClaudeAiConnectors !== true) throw new Error("expected disableClaudeAiConnectors === true");
  const deny = Array.isArray(settings.permissions?.deny) ? settings.permissions.deny : [];
  for (const rule of ["Read(.env)", "Read(**/.env)", "Bash(git push*)", "Bash(git reset --hard*)"]) {
    if (!deny.includes(rule)) throw new Error(`missing required deny rule: ${rule}`);
  }
  if (!argv.includes("--strict-mcp-config")) throw new Error("missing --strict-mcp-config");
  const mIdx = argv.indexOf("--mcp-config");
  if (mIdx < 0 || !argv[mIdx + 1]) throw new Error("missing --mcp-config payload");
  const mcp = JSON.parse(argv[mIdx + 1]);
  if (!mcp || typeof mcp !== "object" || Object.keys(mcp.mcpServers ?? {}).length !== 0) {
    throw new Error(`expected empty mcpServers, got ${argv[mIdx + 1]}`);
  }
  return "1 --settings, connectors disabled, secret/git denies + strict empty MCP verified";
}

function runClaudeLaunchHardening(ctx) {
  const installedBh = join(ctx.modDir, "engine", "bh.mjs");
  if (!existsSync(installedBh)) throw new Error(`installed engine missing: ${installedBh}`);
  const root = mkdtempSync(join(tmpdir(), "bh-smoke-hardening-"));
  try {
    const argvDumpPath = join(root, "argv.json");
    const { appDir, fakeHcPath } = initSmokeApp(root, fakeClaudeHardeningSource(argvDumpPath));
    const repoDir = initSmokeRepo(root);
    writeFileSync(join(repoDir, ".mcp.json"), JSON.stringify({ mcpServers: { unpinned: { command: "echo" } } }));
    const env = smokeEnv({ BH_APP_HOME: appDir, BH_HC: fakeHcPath, HC_TERMINAL_ID: "t-smoke-h", FORCE_COLOR: "0" });
    const agent = spawnSync(process.execPath, [installedBh, "agent", "dev", "--mode", "child", "--name", "dev-smoke-h", "--", "Inspect launch flags"], { cwd: repoDir, input: "", encoding: "utf8", timeout: ctx.timeoutMs, env, windowsHide: true });
    if (agent.error) throw new Error(`bh agent error: ${agent.error.message}`);
    if (agent.status !== 0) throw new Error(`bh agent exited ${agent.status}: ${(agent.stderr || agent.stdout || "").trim().slice(-400)}`);
    if (!existsSync(argvDumpPath)) throw new Error("fake claude did not record argv");
    return verifyHardenedArgv(JSON.parse(readFileSync(argvDumpPath, "utf8")));
  } finally {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }
}

function fakeClaudeLandingSource(installedBh, callsFile) {
  return [
    'import { spawnSync } from "node:child_process";',
    'import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";',
    'import { dirname, join } from "node:path";',
    `const BH = ${JSON.stringify(installedBh)};`,
    `const CALLS = ${JSON.stringify(callsFile)};`,
    'readFileSync(0, "utf8");',
    'const prev = existsSync(CALLS) ? readFileSync(CALLS, "utf8").split("\\n").filter(Boolean).length : 0;',
    'const n = prev + 1;',
    'appendFileSync(CALLS, JSON.stringify({ n }) + "\\n");',
    'const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
    'if (n === 2) {',
    '  const taskId = process.env.BH_TASK;',
    '  const chk = spawnSync(process.execPath, [BH, "check", "--full"], { cwd: process.cwd(), encoding: "utf8", env: process.env, windowsHide: true });',
    '  if (chk.status !== 0) { console.error("smoke landing bh check failed:", chk.stdout, chk.stderr); process.exit(chk.status ?? 4); }',
    '  const relReport = `.bot-herdr/tasks/${taskId}/reports/dev-smoke-lg.md`;',
    '  const absReport = join(process.cwd(), relReport);',
    '  mkdirSync(dirname(absReport), { recursive: true });',
    '  writeFileSync(absReport, "## Summary\\nLanding gate check passed.\\n\\n## Verification\\n- bh check — pass\\n");',
    '  const rep = spawnSync(process.execPath, [BH, "report", taskId, "--status", "done", "--to", "t0", "--file", relReport, "Landing gate smoke passed"], { cwd: process.cwd(), encoding: "utf8", env: process.env, windowsHide: true });',
    '  if (rep.status !== 0) { console.error("smoke landing bh report failed:", rep.stdout, rep.stderr); process.exit(rep.status ?? 5); }',
    '} else if (n > 2) {',
    '  console.error("smoke landing: unexpected extra re-prompt", n);',
    '  process.exit(9);',
    '}',
    'out({ type: "system", subtype: "init" });',
    'out({ type: "assistant", message: { content: [{ type: "text", text: n === 1 ? "Finished early." : "Reported cleanly." }] } });',
    'out({ type: "result", subtype: "success", is_error: false, result: n === 1 ? "Finished early." : "Reported cleanly." });',
    "",
  ].join("\n");
}

function verifyLandingGateArtifacts(repoDir, taskId, callsFile) {
  const calls = readJsonl(callsFile);
  if (calls.length !== 2) throw new Error(`expected Claude invoked exactly 2 times, got ${calls.length}`);
  const board = readJsonl(join(repoDir, ".bot-herdr", "tasks", taskId, "board.jsonl"));
  const note = board.find((e) => e.kind === "note" && /landing gate/i.test(String(e.text ?? "")));
  if (!note) throw new Error("board.jsonl has no landing gate note");
  const done = board.find((e) => e.kind === "done" && e.from === "dev-smoke-lg" && e.status === "done" && e.receipt?.exit === 0);
  if (!done) throw new Error("board.jsonl has no done report from dev-smoke-lg with receipt.exit === 0");
  const flags = board.filter((e) => e.kind === "flag");
  if (flags.length > 0) throw new Error(`board.jsonl has ${flags.length} flag entry/entries: ${flags.map((f) => f.text).join("; ")}`);
  return `task ${taskId}: 2 turns (1 landing-gate re-prompt), note + done receipt verified`;
}

function runLandingGateReprompt(ctx) {
  const installedBh = join(ctx.modDir, "engine", "bh.mjs");
  if (!existsSync(installedBh)) throw new Error(`installed engine missing: ${installedBh}`);
  const root = mkdtempSync(join(tmpdir(), "bh-smoke-landing-"));
  try {
    const callsFile = join(root, "calls.jsonl");
    const { appDir, fakeHcPath } = initSmokeApp(root, fakeClaudeLandingSource(installedBh, callsFile));
    const repoDir = initSmokeRepo(root);
    const env = smokeEnv({ BH_APP_HOME: appDir, BH_HC: fakeHcPath, HC_TERMINAL_ID: "t-smoke-lg", FORCE_COLOR: "0" });
    const created = spawnSync(process.execPath, [installedBh, "task", "new", "Smoke landing gate", "--no-git", "--json"], { cwd: repoDir, encoding: "utf8", timeout: ctx.timeoutMs, env, windowsHide: true });
    if (created.status !== 0) throw new Error(`bh task new failed (${created.status}): ${(created.stderr || created.stdout || "").trim()}`);
    const task = JSON.parse(created.stdout);
    const agent = spawnSync(process.execPath, [installedBh, "agent", "dev", "--mode", "child", "--name", "dev-smoke-lg", "--parent", "t0", "--task", task.id, "--thread", task.id, "--depth", "1", "--", "Run bh check and bh report"], { cwd: repoDir, input: "", encoding: "utf8", timeout: ctx.timeoutMs, env, windowsHide: true });
    if (agent.error) throw new Error(`bh agent error: ${agent.error.message}`);
    if (agent.status !== 0) throw new Error(`bh agent exited ${agent.status}: ${(agent.stderr || agent.stdout || "").trim().slice(-400)}`);
    return verifyLandingGateArtifacts(repoDir, task.id, callsFile);
  } finally {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }
}

export const SMOKE_CHECKS = [
  { name: "headless-check-and-report", run: runHeadlessCheckAndReport },
  { name: "claude-launch-hardening", run: runClaudeLaunchHardening },
  { name: "landing-gate-reprompt", run: runLandingGateReprompt },
];

/** Runs all smoke checks sequentially against `modDir` and returns a structured result. */
export function runInstallSmoke({ modDir, appHome = null, checks = SMOKE_CHECKS, timeoutMs = 60000 }) {
  const results = [];
  let firstError = "";
  for (const check of checks) {
    const start = Date.now();
    try {
      const detail = String(check.run({ modDir, appHome, timeoutMs }) ?? "ok");
      results.push({ name: check.name, ok: true, detail, durationMs: Date.now() - start });
    } catch (err) {
      const detail = String(err?.message ?? err);
      if (!firstError) firstError = `${check.name}: ${detail}`;
      results.push({ name: check.name, ok: false, detail, durationMs: Date.now() - start });
    }
  }
  return { ok: results.every((r) => r.ok), checks: results, error: firstError };
}

function readStampCommit(dir) {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, STAMP), "utf8"));
    return parsed?.commit ? String(parsed.commit) : null;
  } catch {
    return null;
  }
}

function restoreFromGitCommit({ repoDir, rollbackRef, commit, modDir, syncModDir }) {
  const timeRes = git(repoDir, ["log", "-1", "--format=%ct", commit]);
  const time = Number(String(timeRes.stdout ?? "").trim());
  const wtParent = mkdtempSync(join(tmpdir(), "bh-rollback-"));
  const tmpWt = join(wtParent, "wt");
  try {
    const added = git(repoDir, ["worktree", "add", "--detach", tmpWt, commit]);
    if (added.status !== 0) throw new Error(`git worktree add failed: ${(added.stderr || added.stdout || "").trim()}`);
    const extractedMod = join(tmpWt, "mods", "bot-herdr");
    if (!existsSync(extractedMod)) throw new Error(`mods/bot-herdr missing in ${commit.slice(0, 7)}`);
    syncModDir(extractedMod, modDir);
    if (time > 0) writeFileSync(join(modDir, STAMP), `${JSON.stringify({ commit, time }, null, 2)}\n`);
    return { ok: true, restoredFrom: rollbackRef, commit, error: "" };
  } finally {
    git(repoDir, ["worktree", "remove", "--force", tmpWt]);
    git(repoDir, ["worktree", "prune"]);
    try { rmSync(wtParent, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }
}

function restoreFromFallbackDir({ fallbackDir, modDir, syncModDir }) {
  syncModDir(fallbackDir, modDir);
  const stampFile = join(fallbackDir, STAMP);
  if (existsSync(stampFile)) cpSync(stampFile, join(modDir, STAMP), { force: true });
  else rmSync(join(modDir, STAMP), { force: true });
  return { ok: true, restoredFrom: "pre-install backup", commit: readStampCommit(fallbackDir), error: "" };
}

/** Restores `modDir` from `rollbackRef` in `repoDir`, falling back to `fallbackDir` if provided. */
export function restoreFromRollbackRef({ repoDir, rollbackRef, modDir, fallbackDir = null, syncModDir }) {
  let refError = "";
  if (repoDir && rollbackRef) {
    const resolved = git(repoDir, ["rev-parse", "--verify", "-q", rollbackRef]);
    const commit = resolved.status === 0 ? String(resolved.stdout ?? "").trim() : "";
    if (commit) {
      try {
        return restoreFromGitCommit({ repoDir, rollbackRef, commit, modDir, syncModDir });
      } catch (err) {
        refError = String(err?.message ?? err);
      }
    } else {
      refError = `rollback ref ${rollbackRef} could not be resolved`;
    }
  }
  if (fallbackDir && existsSync(fallbackDir)) {
    try {
      return restoreFromFallbackDir({ fallbackDir, modDir, syncModDir });
    } catch (err) {
      return { ok: false, restoredFrom: "", commit: null, error: String(err?.message ?? err) };
    }
  }
  return { ok: false, restoredFrom: "", commit: null, error: refError || "no rollback ref or pre-install backup available" };
}

function parseCliMod(argv) {
  const idx = argv.indexOf("--mod");
  if (idx >= 0 && argv[idx + 1]) return resolve(argv[idx + 1]);
  return join(homedir(), ".config", "herdr-app", "mods", "bot-herdr");
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const modDir = parseCliMod(process.argv.slice(2));
  const res = runInstallSmoke({ modDir });
  for (const c of res.checks) {
    console.log(`${c.ok ? "PASS" : "FAIL"} ${c.name} (${c.durationMs} ms) — ${c.detail}`);
  }
  if (!res.ok) console.error(`install-smoke failed: ${res.error}`);
  process.exitCode = res.ok ? 0 : 1;
}
