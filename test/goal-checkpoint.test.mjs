// Phase 3.6: safe cycle checkpoints and 65% context rotation. `bh goal checkpoint` ends a Goal's cycle
// (cycles.jsonl, a cycle handover, the failure count, sleep and the next wake) and leaves
// stop-after-turn.json; it never kills a terminal. The lead's agent logs its reply and usage first,
// then takes the file, forgets its lead and exits 0. A thread lead whose turn filled 65% of the
// model's context is told once to checkpoint (a Goal) or rotates in place (a Task).

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-checkpoint-"));
const APP = join(tmp, "app");
const DATA = join(APP, "data", "bot-herdr");
const PROJECT = join(tmp, "project");
mkdirSync(join(PROJECT, ".bot-herdr"), { recursive: true });
mkdirSync(DATA, { recursive: true });
process.env.BH_APP_HOME = APP;
process.env.XDG_CONFIG_HOME = join(tmp, "xdg");
writeFileSync(join(DATA, "config.json"), JSON.stringify({ agents: { access: "standard" }, classifier: { enabled: false } }));

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));
const T = await lib("lib/tasks.mjs");
const WT = await lib("lib/workthread.mjs");
const { readJsonl } = await lib("lib/core.mjs");

const HC_LOG = join(tmp, "hc.log");
const STAND = join(tmp, "fake-hc.mjs");
writeFileSync(STAND, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(HC_LOG)}, JSON.stringify(process.argv.slice(2)) + "\\n");\nif (process.argv[2] === "ls") process.stdout.write(JSON.stringify({ terminals: [] }));\n`);
const hcCalls = () => (existsSync(HC_LOG) ? readFileSync(HC_LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

// A fake Claude Code: logs each call; "BIG" on the prompt's last line reports 140k input tokens (70% of 200k);
// "CHECKPOINT <id>" runs bh goal checkpoint itself, as a Goal lead would, mid-turn.
const CALLS = join(tmp, "claude-calls.jsonl");
const FAKE = join(tmp, "claude.mjs");
writeFileSync(FAKE, `import { appendFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const argv = process.argv.slice(2);
const prompt = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(CALLS)}, JSON.stringify({ argv, prompt }) + "\\n");
const cp = /CHECKPOINT (g-\\S+)/.exec(prompt);
let text = "ok: " + prompt.trim().split("\\n").pop();
if (cp) {
  const r = spawnSync(process.execPath, [${JSON.stringify(BH)}, "goal", "checkpoint", cp[1], "--result", "progress", "--next", "try the cache"], { encoding: "utf8" });
  text = "checkpointed " + r.status + " " + (r.stderr || "").trim();
}
const input = prompt.trim().split("\\n").pop().includes("BIG") ? 140000 : 1000;
console.log(JSON.stringify({ type: "result", subtype: "success", result: text, total_cost_usd: 0.01, usage: { input_tokens: input, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }));
`);
writeFileSync(join(DATA, "agents.json"), JSON.stringify({
  agents: [{ role: "orchestrator", harness: "claude", model: "claude-test" }, { role: "dev", harness: "claude" }],
  known: [{ key: "claude", name: "claude", run: [process.execPath, FAKE], installed: true }],
}));

const CLEAN = { BH_TASK: "", BH_AGENT: "", BH_PARENT: "", BH_STEP: "", BH_ROLE: "", BH_THREAD: "", BH_SPAWN_DEPTH: "", HC_TERMINAL_ID: "" };
const env = (extra = {}) => ({ ...process.env, ...CLEAN, BH_APP_HOME: APP, XDG_CONFIG_HOME: join(tmp, "xdg"), BH_HC: STAND, BH_NO_BG_PROBE: "1", ...extra });
const run = (args, extra = {}, input = "") => {
  const r = spawnSync(process.execPath, [BH, ...args], { cwd: PROJECT, input, encoding: "utf8", timeout: 120000, env: env(extra) });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
/** The thread's lead, run headless: `first` as its first message, then each stdin line. */
const lead = (id, first, input = "") => run(["agent", "sub-orchestrator", "--mode", "sub", "--task", id, "--thread", id, "--", first], {}, input);
const calls = () => (existsSync(CALLS) ? readFileSync(CALLS, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

function goal(fields = {}, goalOpts = {}) {
  const g = WT.createThread(PROJECT, { kind: "goal", title: "Faster builds", goalOpts });
  return T.updateTask(PROJECT, g.id, (t) => {
    Object.assign(t.goal, { state: "running", ...fields });
    t.lead = { name: "lead", address: "t-lead" };
    t.stage = t.goal.state;
    return t;
  });
}
const threadFile = (id, name) => join(PROJECT, ".bot-herdr", "threads", id, name);
const goalOf = (id) => T.loadTask(PROJECT, id).goal;

test("bh goal checkpoint: cycles.jsonl, handover-<cycle>.md, progress resets failures, interval sets nextWakeAt, stop file; no hc kill", () => {
  const g = goal({ cycle: 2, consecutiveFailures: 1 }, { every: "30m" });
  const summary = join(tmp, "summary.md");
  writeFileSync(summary, "Cut the build by 20%.\n");
  const before = Date.now();
  const r = run(["goal", "checkpoint", g.id, "--result", "progress", "--next", "cache the deps", "--summary-file", summary, "--json"], { BH_ROLE: "sub", BH_THREAD: g.id });
  assert.equal(r.code, 0, r.err);
  const res = JSON.parse(r.out);
  assert.equal(res.cycle, 2);
  assert.equal(res.state, "sleeping");
  const cycles = readJsonl(join(PROJECT, ".bot-herdr", "tasks", g.id, "cycles.jsonl"));
  assert.equal(cycles.length, 1);
  assert.deepEqual({ ...cycles[0], at: null }, { cycle: 2, at: null, result: "progress", next: "cache the deps", summary: "Cut the build by 20%." });
  const after = goalOf(g.id);
  assert.equal(after.consecutiveFailures, 0);
  assert.equal(after.lastCycle.result, "progress");
  const wake = Date.parse(after.nextWakeAt);
  assert.ok(wake >= before + 30 * 60000 && wake <= Date.now() + 30 * 60000);
  const handover = readFileSync(threadFile(g.id, "handover-2.md"), "utf8");
  assert.match(handover, /cache the deps/);
  assert.ok(existsSync(threadFile(g.id, "stop-after-turn.json")));
  assert.equal(hcCalls().some((c) => c[0] === "kill"), false, "a checkpoint never kills a terminal");
  assert.equal(existsSync(join(PROJECT, ".bot-herdr", "goals", `${g.id}.claim.json`)), false, "the claim is released");
});

test("bh goal checkpoint: failed and no-progress count up and trip the breaker; blocked waits for you; guards hold", () => {
  const g = goal({ consecutiveFailures: 0 }, { maxFailures: 2 });
  const as = { BH_ROLE: "sub", BH_THREAD: g.id };
  const cp = (result) => JSON.parse(run(["goal", "checkpoint", g.id, "--result", result, "--next", "n", "--json"], as).out);
  assert.equal(cp("failed").consecutiveFailures, 1);
  assert.equal(goalOf(g.id).nextWakeAt, null, "continuous: no interval wake");
  const tripped = cp("no-progress");
  assert.equal(tripped.consecutiveFailures, 2);
  assert.equal(tripped.state, "paused");
  assert.equal(goalOf(g.id).breaker, true);
  assert.equal(WT.breakerPaused(T.loadTask(PROJECT, g.id)), true);
  const other = goal();
  assert.equal(JSON.parse(run(["goal", "checkpoint", other.id, "--result", "blocked", "--next", "which db?", "--json"], { BH_ROLE: "sub", BH_THREAD: other.id }).out).state, "needsYou");
  assert.match(run(["goal", "checkpoint", g.id, "--result", "progress", "--next", "n"], { BH_ROLE: "child" }).err, /not for a child/);
  assert.match(run(["goal", "checkpoint", g.id, "--result", "progress", "--next", "n"], { BH_ROLE: "sub", BH_THREAD: other.id }).err, /you work on thread/);
  assert.notEqual(run(["goal", "checkpoint", g.id, "--result", "maybe", "--next", "n"], as).code, 0);
  assert.notEqual(run(["goal", "checkpoint", g.id, "--result", "progress"], as).code, 0);
});

test("the lead logs its reply and usage first, then takes stop-after-turn.json, forgets its lead and exits 0", () => {
  rmSync(CALLS, { force: true });
  const g = goal({ cycle: 1 });
  const r = lead(g.id, `CHECKPOINT ${g.id}`, "never sent\n");
  assert.equal(r.code, 0, r.err);
  const all = calls();
  assert.equal(all.length, 1, "no turn runs after the checkpoint");
  assert.match(all[0].prompt, /CHECKPOINT/);
  // The checkpoint the lead ran mid-turn succeeded.
  assert.match(r.out, /checkpointed 0/);
  // Reply and usage were logged.
  const convo = readJsonl(threadFile(g.id, "conversation.jsonl"));
  assert.ok(convo.some((e) => e.role === "lead" && /checkpointed 0/.test(e.text)));
  const usage = readdirSync(join(DATA, "usage")).flatMap((f) => readJsonl(join(DATA, "usage", f))).filter((u) => u.thread === g.id);
  assert.equal(usage.length, 1);
  assert.equal(usage[0].costUsd, 0.01);
  // Then the stop: file gone, lead cleared, the Goal asleep.
  assert.equal(existsSync(threadFile(g.id, "stop-after-turn.json")), false);
  assert.equal(T.loadTask(PROJECT, g.id).lead, null);
  assert.equal(goalOf(g.id).state, "sleeping");
  assert.equal(hcCalls().some((c) => c[0] === "kill"), false);
});

test("65% context: a Goal lead is told once to checkpoint", () => {
  rmSync(CALLS, { force: true });
  const g = goal();
  const r = lead(g.id, "BIG one", "BIG two\n");
  assert.equal(r.code, 0, r.err);
  const warns = calls().filter((c) => c.prompt.includes("Context is 65% full: finish this step, then run bh goal checkpoint."));
  assert.equal(warns.length, 1);
  assert.equal(calls().length, 3);
});

test("65% context: a Task lead rotates in place: the next turn is a new conversation opening with a rotation handover", () => {
  rmSync(CALLS, { force: true });
  const task = WT.createThread(PROJECT, { kind: "task", title: "Refactor auth", request: "Refactor auth" });
  const r = lead(task.id, "BIG first", "small second\nsmall third\n");
  assert.equal(r.code, 0, r.err);
  const [first, second, third] = calls();
  assert.ok(second, "the second turn ran");
  assert.equal(second.argv.includes("--resume"), false, "a new conversation");
  assert.match(second.prompt, new RegExp(task.id));
  assert.match(second.prompt, /## Next/);
  assert.match(second.prompt, /small second/);
  assert.equal(first.prompt.includes("## Next"), false);
  // A small turn keeps the new conversation going.
  assert.equal(third.argv.includes("--resume"), true);
  assert.equal(third.prompt.includes("## Next"), false);
  assert.equal(hcCalls().some((c) => c[0] === "kill"), false);
});

test("a child worker on a Goal thread ignores stop-after-turn.json, leaves task.lead intact and finishes its turns", () => {
  rmSync(CALLS, { force: true });
  const g = goal({ cycle: 1 });
  const stopFile = threadFile(g.id, "stop-after-turn.json");
  mkdirSync(threadFile(g.id, ""), { recursive: true });
  writeFileSync(stopFile, JSON.stringify({ at: new Date().toISOString(), cycle: 1 }));
  const r = run(["agent", "dev", "--mode", "child", "--task", g.id, "--thread", g.id, "--", "turn one"], {}, "turn two\n");
  assert.equal(r.code, 0, r.err);
  assert.equal(calls().length, 2, "child worker ran both turns instead of exiting early");
  assert.equal(existsSync(stopFile), true, "stop-after-turn.json stays for the Goal lead");
  assert.deepEqual(T.loadTask(PROJECT, g.id).lead, { name: "lead", address: "t-lead" });
});
