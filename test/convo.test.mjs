// A thread's conversation log (.bot-herdr/threads/<id>/conversation.jsonl): turns numbered under a
// lock (concurrent writers never share an n), `since` and `limit` reads, truncation, and the
// `[bh-turn:<n>]` prefix that keeps a message `bh say` already logged from being logged twice.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-convo-"));
const APP = join(tmp, "app");
const PROJECT = join(tmp, "project");
mkdirSync(PROJECT, { recursive: true });
process.env.BH_APP_HOME = APP;
process.env.XDG_CONFIG_HOME = join(tmp, "xdg");

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const CONVO = new URL("../mods/bot-herdr/engine/lib/convo.mjs", import.meta.url);
const convo = await import(CONVO);

const ENV = (extra = {}) => ({ ...process.env, BH_APP_HOME: APP, XDG_CONFIG_HOME: join(tmp, "xdg"), HC_TERMINAL_ID: "", BH_AGENT: "", BH_TASK: "", BH_THREAD: "", BH_ROLE: "", ...extra });
const run = (args, input = "", extra = {}) => spawnSync(process.execPath, [BH, ...args], { cwd: PROJECT, input, encoding: "utf8", timeout: 20000, env: ENV(extra) });

test("turns are numbered from 1, kept whole, and read back after `since` and within `limit`", () => {
  const a = convo.appendTurn(PROJECT, "t-20261207-read", { role: "user", from: "You", text: "First" });
  const b = convo.appendTurn(PROJECT, "t-20261207-read", { role: "lead", from: "lead", text: "Second", tools: ["Read a.mjs"], ref: "x" });
  convo.appendTurn(PROJECT, "t-20261207-read", { role: "system", from: "Questions", text: "Third" });
  assert.deepEqual([a.n, b.n], [1, 2]);
  assert.deepEqual(Object.keys(b), ["n", "at", "role", "from", "text", "tools", "ref"]);
  assert.ok(existsSync(join(PROJECT, ".bot-herdr", "threads", "t-20261207-read", "conversation.jsonl")));
  assert.deepEqual(convo.readTurns(PROJECT, "t-20261207-read", { since: 1 }).map((t) => t.text), ["Second", "Third"]);
  assert.deepEqual(convo.readTurns(PROJECT, "t-20261207-read", { limit: 1 }).map((t) => t.n), [3]);
  assert.deepEqual(convo.readTurns(PROJECT, "t-20261207-none"), []);
});

test("a long text is cut to 8,000 characters and tools keep the newest 20, one line each", () => {
  const t = convo.appendTurn(PROJECT, "t-20261207-trunc", { role: "worker", from: "dev", text: "x".repeat(9000), tools: Array.from({ length: 25 }, (_, i) => `tool\n${i}`) });
  assert.equal(t.text.length, convo.TEXT_LIMIT);
  assert.equal(t.tools.length, 20);
  assert.equal(t.tools[0], "tool 5");
  assert.equal(t.tools.at(-1), "tool 24");
});

test("an unknown role or a thread id that could escape the store is refused", () => {
  assert.throws(() => convo.appendTurn(PROJECT, "t-1", { role: "boss", text: "x" }), /role/);
  assert.throws(() => convo.appendTurn(PROJECT, "../x", { role: "user", text: "x" }), /thread id/);
});

test("concurrent writers never share a turn number", async () => {
  const writer = join(tmp, "writer.mjs");
  writeFileSync(writer, `const c = await import(${JSON.stringify(CONVO.href)});\nfor (let i = 0; i < 5; i++) c.appendTurn(process.argv[2], "t-20261207-race", { role: "worker", from: process.argv[3], text: "w" + i });\n`);
  const one = (name) => new Promise((resolve) => spawn(process.execPath, [writer, PROJECT, name], { env: ENV(), stdio: "ignore" }).on("close", resolve));
  await Promise.all(["a", "b", "c", "d"].map(one));
  const ns = convo.readTurns(PROJECT, "t-20261207-race").map((t) => t.n).sort((x, y) => x - y);
  assert.deepEqual(ns, Array.from({ length: 20 }, (_, i) => i + 1));
});

test("stripTurnPrefix takes off [bh-turn:<n>] and says its number", () => {
  assert.deepEqual(convo.stripTurnPrefix("[bh-turn:12] Make it work"), { n: 12, text: "Make it work" });
  assert.deepEqual(convo.stripTurnPrefix("Make it work"), { n: null, text: "Make it work" });
  assert.deepEqual(convo.stripTurnPrefix(" [bh-turn:3] late"), { n: null, text: " [bh-turn:3] late" });
});

test("bh say logs the user's turn and prints its n; an agent may not", () => {
  const r = run(["say", "t-20261207-say", "Hello there", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { n: 1 });
  assert.equal(run(["say", "t-20261207-say", "Again"]).stdout.trim(), "Turn 2.");
  const refused = run(["say", "t-20261207-say", "Sneaky"], "", { BH_AGENT: "dev" });
  assert.equal(refused.status, 1);
  assert.deepEqual(convo.readTurns(PROJECT, "t-20261207-say").map((t) => [t.role, t.from, t.text]), [["user", "You", "Hello there"], ["user", "You", "Again"]]);
});

// ── The agent terminal: a prefixed message is not logged twice ──────────────────────────────

const FAKE = join(tmp, "claude.mjs");
const CALLS = join(tmp, "calls.jsonl");
writeFileSync(FAKE, `import { appendFileSync, readFileSync } from "node:fs";
const prompt = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(CALLS)}, JSON.stringify({ prompt }) + "\\n");
console.log(JSON.stringify({ type: "result", subtype: "success", result: "ok: " + prompt.trim().split("\\n").pop() }));
`);
mkdirSync(join(APP, "data", "bot-herdr"), { recursive: true });
writeFileSync(join(APP, "data", "bot-herdr", "agents.json"), JSON.stringify({
  agents: [{ role: "orchestrator", harness: "claude" }, { role: "dev", harness: "claude" }],
  known: [{ key: "claude", name: "claude", run: [process.execPath, FAKE], installed: true }],
}));
const prompts = () => (existsSync(CALLS) ? readFileSync(CALLS, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).prompt) : []);

test("a [bh-turn:<n>] message reaches the harness without its prefix and is logged once; a typed one is logged", () => {
  const said = JSON.parse(run(["say", "main", "Ship the export", "--json"]).stdout);
  const r = run(["agent", "orchestrator", "--mode", "lead", "--", `[bh-turn:${said.n}] Ship the export`]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(prompts().at(-1).endsWith("Ship the export"));
  assert.ok(!prompts().at(-1).includes("[bh-turn:"), "the prefix never reaches the harness");
  assert.equal(run(["agent", "orchestrator", "--mode", "lead"], "Typed by hand\n").status, 0);
  assert.equal(run(["agent", "orchestrator", "--mode", "lead"], "<hc from=\"t9\">a report</hc>\n").status, 0);
  const turns = convo.readTurns(PROJECT, "main").map((t) => [t.role, t.text]);
  assert.equal(turns.filter(([, text]) => text === "Ship the export").length, 1, "logged once, by bh say");
  assert.ok(turns.some(([role, text]) => role === "user" && text === "Typed by hand"));
  assert.ok(!turns.some(([role, text]) => role === "user" && text.includes("a report")), "a child's report is not the user's turn");
  assert.ok(turns.some(([role, text]) => role === "lead" && text === "ok: Ship the export"));
});

test("a child logs its reply as a worker turn in its task's thread, never its spawner's brief", () => {
  const r = run(["agent", "dev", "--mode", "child", "--name", "dev-1", "--task", "t-20261207-kid", "--", "The brief from the lead"]);
  assert.equal(r.status, 0, r.stderr);
  const turns = convo.readTurns(PROJECT, "t-20261207-kid");
  assert.deepEqual(turns.map((t) => [t.role, t.from]), [["worker", "dev-1"]]);
});
