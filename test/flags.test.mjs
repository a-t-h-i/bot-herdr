// The `flag` board kind: a stable code on every flag, QA's PASS report naming the code clears it,
// Claude Code permission denials post flags, and Chat raises one toast per new open flag.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { collectNewFlagToasts } from "../mods/bot-herdr/threadview.js";

const tmp = mkdtempSync(join(tmpdir(), "bh-flags-"));
const APP = join(tmp, "app");
const PROJECT = join(tmp, "project");
const DATA = join(APP, "data", "bot-herdr");
const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
mkdirSync(PROJECT, { recursive: true });
process.env.BH_APP_HOME = APP;
process.env.XDG_CONFIG_HOME = join(tmp, "xdg");
const T = await import("../mods/bot-herdr/engine/lib/tasks.mjs");

const env = () => {
  const e = { ...process.env, BH_APP_HOME: APP, PATH: "" };
  for (const k of Object.keys(e)) if (k.startsWith("BH_") && k !== "BH_APP_HOME") delete e[k];
  delete e.HC_TERMINAL_ID;
  return e;
};
const bh = (...args) => spawnSync(process.execPath, [BH, ...args], { cwd: PROJECT, encoding: "utf8", timeout: 20000, env: env() });
const newTask = (title) => JSON.parse(bh("task", "new", title, "--no-git", "--json").stdout).id;

test("bh board post flag records an auto code, or the one given", () => {
  const id = newTask("Flag codes");
  const a = JSON.parse(bh("board", "post", id, "flag", "Lint is skipped", "--json").stdout);
  assert.equal(a.kind, "flag");
  assert.equal(a.code, `F-${a.n}`);
  const b = JSON.parse(bh("board", "post", id, "flag", "Odd retry", "--code", "RETRY-1", "--step", "2", "--json").stdout);
  assert.equal(b.code, "RETRY-1");
  assert.equal(b.step, 2);
});

test("a flag clears only on a later PASS whose report names its code", () => {
  const id = newTask("Flag clearance");
  const flag = T.post(PROJECT, id, { kind: "flag", text: "Deny refusal: Bash (rm -rf x)", from: "dev" });
  const open = () => T.openFlags(PROJECT, T.loadTask(PROJECT, id)).map((f) => f.code);
  assert.deepEqual(open(), [flag.code]);
  mkdirSync(join(PROJECT, "r"), { recursive: true });
  writeFileSync(join(PROJECT, "r", "cr.md"), `Still open: ${flag.code}`);
  writeFileSync(join(PROJECT, "r", "other.md"), "All good, nothing flagged.");
  writeFileSync(join(PROJECT, "r", "pass.md"), `Reviewed ${flag.code.toLowerCase()}: fine.`);
  T.recordGate(PROJECT, id, { verdict: "CHANGES_REQUIRED", file: "r/cr.md", summary: "changes", from: "qa" });
  assert.deepEqual(open(), [flag.code]);
  T.recordGate(PROJECT, id, { verdict: "PASS", file: "r/other.md", summary: "pass", from: "qa" });
  assert.deepEqual(open(), [flag.code]);
  T.recordGate(PROJECT, id, { verdict: "PASS", file: "r/pass.md", summary: "pass", from: "qa" });
  assert.deepEqual(open(), []);
  const [state] = T.flagStates(PROJECT, T.loadTask(PROJECT, id));
  assert.equal(state.clearedBy, "qa");
});

test("Claude Code permission_denials become flags on the agent's task", () => {
  const id = newTask("Denials");
  const fake = join(tmp, "deny-claude.mjs");
  writeFileSync(fake, `import { readFileSync } from "node:fs";
readFileSync(0, "utf8");
const out = (o) => console.log(JSON.stringify(o));
out({ type: "result", subtype: "success", result: "done", usage: {}, permission_denials: [{ tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "rm -rf build" } }] });
`);
  mkdirSync(DATA, { recursive: true });
  writeFileSync(join(DATA, "agents.json"), JSON.stringify({
    agents: [{ role: "dev", harness: "claude", model: "", effort: "" }],
    known: [{ key: "claude", name: "claude", run: [process.execPath, fake], installed: true }],
  }));
  const r = spawnSync(process.execPath, [BH, "agent", "dev", "--mode", "child", "--name", "dev-x", "--task", id, "--step", "1", "--", "go"], {
    cwd: PROJECT, input: "", encoding: "utf8", timeout: 20000, env: { ...env(), HC_TERMINAL_ID: "d1" },
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const flags = T.board(PROJECT, id).filter((e) => e.kind === "flag");
  assert.equal(flags.length, 1);
  assert.equal(flags[0].text, "Deny refusal: Bash (rm -rf build)");
  assert.equal(flags[0].step, 1);
});

test("collectNewFlagToasts raises one toast per unseen open flag", () => {
  const seen = new Set(["t1:1"]);
  const rows = [{ id: "t1", title: "Alpha", openFlags: [{ n: 1, text: "old" }, { n: 2, text: "new\nmore" }, { n: 3, text: "gone", cleared: true }] }];
  const toasts = collectNewFlagToasts(rows, seen);
  assert.deepEqual(toasts, [{ key: "t1:2", taskId: "t1", kind: "task", text: "Flag on Alpha: new" }]);
  assert.deepEqual(collectNewFlagToasts(rows, seen), []);
});

test("F-10 in a QA PASS clears F-10 and leaves F-1 open", () => {
  const id = newTask("Token boundary flags");
  T.post(PROJECT, id, { kind: "flag", text: "First flag", code: "F-1", from: "dev" });
  T.post(PROJECT, id, { kind: "flag", text: "Tenth flag", code: "F-10", from: "dev" });
  mkdirSync(join(PROJECT, "r"), { recursive: true });
  writeFileSync(join(PROJECT, "r", "f10.md"), "Reviewed F-10: benign.\n");
  T.recordGate(PROJECT, id, { verdict: "PASS", file: "r/f10.md", summary: "Cleared F-10", from: "qa" });
  assert.deepEqual(T.openFlags(PROJECT, T.loadTask(PROJECT, id)).map((f) => f.code), ["F-1"]);
});

test("worktree relative QA report clears openFlags when queried from main checkout", () => {
  const wtRepo = mkdtempSync(join(tmp, "wt-flags-"));
  const git = (...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: wtRepo, encoding: "utf8" });
  const bhAt = (cwd, args, extra = {}) => spawnSync(process.execPath, [BH, ...args], {
    cwd, encoding: "utf8", timeout: 20000, env: { ...env(), PATH: process.env.PATH, ...extra },
  });
  git("init", "-q", "-b", "main");
  writeFileSync(join(wtRepo, ".gitignore"), "/.bot-herdr/\n");
  writeFileSync(join(wtRepo, "a.txt"), "hello\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");

  const created = bhAt(wtRepo, ["task", "new", "Worktree flags", "--worktree", "--json"]);
  assert.equal(created.status, 0, created.stderr || created.stdout);
  const task = JSON.parse(created.stdout);
  T.post(wtRepo, task.id, { kind: "flag", text: "Worktree flag", code: "F-1", from: "dev" });

  const rel = `.bot-herdr/tasks/${task.id}/reports/qa.md`;
  mkdirSync(join(task.git.path, `.bot-herdr/tasks/${task.id}/reports`), { recursive: true });
  writeFileSync(join(task.git.path, rel), "# QA\n- F-1: audited benign.\n");
  const gated = bhAt(task.git.path, ["gate", task.id, "--verdict", "PASS", "--file", rel, "PASS"], { BH_ROLE: "review", BH_AGENT: "qa-1" });
  assert.equal(gated.status, 0, gated.stderr || gated.stdout);

  const summary = JSON.parse(bhAt(wtRepo, ["task", "list", "--summary", "--json"]).stdout);
  assert.deepEqual(summary.find((r) => r.id === task.id).openFlags, []);
  const shown = JSON.parse(bhAt(wtRepo, ["task", "show", task.id, "--json"]).stdout);
  assert.deepEqual(shown.openFlags, []);
});
