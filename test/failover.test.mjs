// Failover handoff includes the actions already taken during the failed turn.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-failover-"));
const APP = join(tmp, "app");
const DATA = join(APP, "data", "bot-herdr");
const PROJECT = join(tmp, "project");
mkdirSync(DATA, { recursive: true });
mkdirSync(PROJECT, { recursive: true });
process.env.BH_APP_HOME = APP;
process.env.XDG_CONFIG_HOME = join(tmp, "xdg");

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));

test("dirtyTreeHandoff lists up to the last 20 actions already taken in the failed turn", async () => {
  const { dirtyTreeHandoff } = await lib("lib/resilience.mjs");
  const many = Array.from({ length: 25 }, (_, i) => `Read src/file-${i + 1}.mjs`);
  const withActions = dirtyTreeHandoff({
    cwd: PROJECT,
    root: PROJECT,
    from: "claude:opus-1",
    to: "codex:gpt-5",
    reason: "quota exhausted",
    input: "finish the edit",
    actions: many,
  });
  assert.match(withActions, /### Actions already taken in the failed turn/);
  assert.doesNotMatch(withActions, /- Read src\/file-1\.mjs\b/, "keeps only the last 20 actions");
  assert.match(withActions, /- Read src\/file-6\.mjs\b/);
  assert.match(withActions, /- Read src\/file-25\.mjs\b/);

  const withoutActions = dirtyTreeHandoff({
    cwd: PROJECT,
    root: PROJECT,
    from: "claude:opus-1",
    to: "codex:gpt-5",
    reason: "quota exhausted",
    input: "finish the edit",
  });
  assert.doesNotMatch(withoutActions, /### Actions already taken in the failed turn/);
});

test("cross-harness failover passes turnTools into dirtyTreeHandoff", () => {
  const logFile = join(tmp, "failover-calls.jsonl");
  const fakeClaude = join(tmp, "fake-claude.mjs");
  const fakeCodex = join(tmp, "fake-codex.mjs");
  writeFileSync(fakeClaude, [
    'import { appendFileSync, readFileSync } from "node:fs";',
    `const logFile = ${JSON.stringify(logFile)};`,
    'appendFileSync(logFile, JSON.stringify({ harness: "claude", prompt: readFileSync(0, "utf8") }) + "\\n");',
    'console.log(JSON.stringify({ type: "system", subtype: "init" }));',
    'console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "src/api.mjs" } }] } }));',
    'console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "src/api.mjs" } }] } }));',
    'console.log(JSON.stringify({ type: "result", subtype: "success", result: "You\'ve hit your session limit — resets 9:00pm" }));',
  ].join("\n"));
  writeFileSync(fakeCodex, [
    'import { appendFileSync, readFileSync } from "node:fs";',
    `const logFile = ${JSON.stringify(logFile)};`,
    'const prompt = readFileSync(0, "utf8");',
    'appendFileSync(logFile, JSON.stringify({ harness: "codex", prompt }) + "\\n");',
    'console.log(JSON.stringify({ type: "thread.started", thread_id: "cx-1" }));',
    'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Codex took over cleanly" } }));',
    'console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));',
  ].join("\n"));
  writeFileSync(join(DATA, "agents.json"), JSON.stringify({
    agents: [{ role: "dev", harness: "claude", model: "opus-1", fallbacks: [{ harness: "codex", model: "gpt-5" }] }],
    known: [
      { key: "claude", name: "claude", run: [process.execPath, fakeClaude], installed: true },
      { key: "codex", name: "codex", run: [process.execPath, fakeCodex], installed: true },
    ],
  }));
  writeFileSync(join(DATA, "config.json"), JSON.stringify({ agents: { access: "standard" }, resilience: { fallbacks: [] } }));
  const r = spawnSync(process.execPath, [BH, "agent", "dev", "--", "implement endpoint"], {
    cwd: PROJECT, input: "", encoding: "utf8", timeout: 120000,
    env: { ...process.env, BH_APP_HOME: APP, HC_TERMINAL_ID: "fo1", PATH: "", BH_RETRY_BACKOFF_MS: "0,0,0" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(logFile));
  const calls = readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const codexCall = calls.find((c) => c.harness === "codex");
  assert.ok(codexCall, "fallback codex ran");
  assert.match(codexCall.prompt, /### Actions already taken in the failed turn/);
  assert.match(codexCall.prompt, /- Read src\/api\.mjs/);
  assert.match(codexCall.prompt, /- Edit src\/api\.mjs/);
});
