// Phase 3.6: a Goal's four hard circuit breakers. Daily spend → budgetCap until the next local day
// (or a raised cap); total spend → budgetCap until the cap is raised; failures in a row → paused until
// `bh goal resume`; an open question on the Goal → needsYou until `bh answer`, which wakes it. Spawning
// inside a held Goal is refused, and `bh nav` counts all three as needing you.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-breakers-"));
const APP = join(tmp, "app");
const DATA = join(APP, "data", "bot-herdr");
mkdirSync(DATA, { recursive: true });
process.env.BH_APP_HOME = APP;
writeFileSync(join(DATA, "config.json"), JSON.stringify({ agents: { access: "standard" }, classifier: { enabled: false } }));

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));
const T = await lib("lib/tasks.mjs");
const WT = await lib("lib/workthread.mjs");
const Q = await lib("lib/ask.mjs");
const N = await lib("lib/nav.mjs");

// An hc stand-in that logs every call (one JSON argv per line) and lists no terminals.
const LOG = join(tmp, "hc.log");
const STAND = join(tmp, "fake-hc.mjs");
writeFileSync(STAND, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(LOG)}, JSON.stringify(process.argv.slice(2)) + "\\n");\nif (process.argv[2] === "ls") process.stdout.write(JSON.stringify({ terminals: [] }));\nif (process.argv[2] === "run") process.stdout.write("t-lead\\n");\n`);
const hcCalls = () => (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const ORDER = join(tmp, "order.json");
writeFileSync(ORDER, JSON.stringify({ objective: "Change src.", context_refs: ["src/a.mjs"], write_scope: ["src/**"], do_not_touch: ["package.json"], steps: ["Edit src/a.mjs."], done_when: ["`node --test` passes"], wrong_looks_like: ["Editing outside src/"], stop_if: ["src/a.mjs is missing"] }));

const CLEAN = { BH_TASK: "", BH_AGENT: "", BH_PARENT: "", BH_STEP: "", BH_ROLE: "", BH_THREAD: "", BH_SPAWN_DEPTH: "", HC_TERMINAL_ID: "" };
const run = (args, cwd, extra = {}) => {
  const r = spawnSync(process.execPath, [BH, ...args], { cwd, encoding: "utf8", timeout: 60000, env: { ...process.env, ...CLEAN, BH_APP_HOME: APP, BH_HC: STAND, BH_NO_BG_PROBE: "1", ...extra } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

function project() {
  const dir = mkdtempSync(join(tmp, "proj-"));
  mkdirSync(join(dir, ".bot-herdr"), { recursive: true });
  return dir;
}

function goal(dir, fields = {}, goalOpts = {}) {
  const g = WT.createThread(dir, { kind: "goal", title: "Guarded", goalOpts: { every: "30m", ...goalOpts } });
  return T.updateTask(dir, g.id, (t) => {
    Object.assign(t.goal, { state: "sleeping", ...fields });
    t.stage = t.goal.state;
    return t;
  });
}

const spend = (dir, id, at, costUsd) => T.recordUsage(dir, id, { at: at.toISOString(), agent: `lead-${at.getTime()}`, thread: id, costUsd });
const goalOf = (dir, id) => T.loadTask(dir, id).goal;
const setLimits = (dir, id, limits) => T.updateTask(dir, id, (t) => Object.assign(t.goal.limits, limits));

test("daily spend trips budgetCap with today's local date; a new local day or a raised cap lifts it", () => {
  const dir = project();
  const g = goal(dir, {}, { maxDailyUsd: 2, maxSpendUsd: 100 });
  const day = new Date(2026, 11, 8, 15, 0);
  spend(dir, g.id, day, 2.5);
  const res = WT.checkGoalBreakers(dir, g.id, { now: day, openQuestions: [] });
  assert.equal(res.ok, false);
  assert.equal(res.state, "budgetCap");
  assert.equal(res.todayUsd, 2.5);
  assert.equal(goalOf(dir, g.id).state, "budgetCap");
  assert.equal(goalOf(dir, g.id).budgetCapDate, WT.localYYYYMMDD(day));
  assert.equal(WT.localYYYYMMDD(day), "2026-12-08");
  // Same day: still capped.
  assert.equal(WT.maybeResetDailyBudget(dir, g.id, new Date(2026, 11, 8, 23, 59)), null);
  // Local midnight: sleeping again.
  const reset = WT.maybeResetDailyBudget(dir, g.id, new Date(2026, 11, 9, 0, 1));
  assert.equal(reset.goal.state, "sleeping");
  assert.equal(reset.goal.budgetCapDate, null);
  // Capped again the same day, then the user raises the cap above what it spent.
  WT.checkGoalBreakers(dir, g.id, { now: day, openQuestions: [] });
  assert.equal(goalOf(dir, g.id).state, "budgetCap");
  setLimits(dir, g.id, { maxDailyUsd: 10 });
  assert.equal(WT.maybeResetDailyBudget(dir, g.id, day).goal.state, "sleeping");
  assert.equal(WT.checkGoalBreakers(dir, g.id, { now: day, openQuestions: [] }).ok, true);
});

test("total spend trips budgetCap; midnight does not lift it, raising the total cap does", () => {
  const dir = project();
  const g = goal(dir, {}, { maxDailyUsd: 0, maxSpendUsd: 3 });
  spend(dir, g.id, new Date(2026, 11, 1, 10), 2);
  spend(dir, g.id, new Date(2026, 11, 8, 10), 1.5);
  const res = WT.checkGoalBreakers(dir, g.id, { now: new Date(2026, 11, 8, 12), openQuestions: [] });
  assert.equal(res.state, "budgetCap");
  assert.match(res.reason, /total spend \$3\.50/);
  assert.equal(WT.maybeResetDailyBudget(dir, g.id, new Date(2026, 11, 9, 1)), null);
  setLimits(dir, g.id, { maxSpendUsd: 20 });
  assert.equal(WT.maybeResetDailyBudget(dir, g.id, new Date(2026, 11, 9, 1)).goal.state, "sleeping");
});

test("failures in a row pause the Goal as a breaker; bh goal resume clears it and resets the count", () => {
  const dir = project();
  const g = goal(dir, { consecutiveFailures: 3 }, { maxFailures: 3 });
  const res = WT.checkGoalBreakers(dir, g.id, { openQuestions: [] });
  assert.equal(res.state, "paused");
  assert.equal(goalOf(dir, g.id).breaker, true);
  assert.equal(WT.breakerPaused(T.loadTask(dir, g.id)), true);
  const r = run(["goal", "resume", g.id, "--json"], dir);
  assert.equal(r.code, 0, r.err);
  assert.equal(goalOf(dir, g.id).state, "running");
  assert.equal(goalOf(dir, g.id).consecutiveFailures, 0);
  assert.equal(WT.checkGoalBreakers(dir, g.id, { openQuestions: [] }).ok, true);
});

test("an open question on the Goal holds it in needsYou; bh answer clears it and wakes the Goal", () => {
  const dir = project();
  const g = goal(dir);
  const mine = (text) => Q.ask({ title: "Which?", questions: [{ seat: null, text, options: [{ label: "A", meaning: "", recommended: false, mockup: null }], multi: false }], from: "t-lead", cwd: dir, thread: g.id });
  const q1 = mine("First?");
  const q2 = mine("Second?");
  const res = WT.checkGoalBreakers(dir, g.id);
  assert.equal(res.state, "needsYou");
  assert.equal(goalOf(dir, g.id).state, "needsYou");
  // pauseOnAmbiguity off: questions don't hold a Goal.
  const free = goal(dir, {}, { pauseOnAmbiguity: false });
  Q.ask({ title: "Q", questions: [{ seat: null, text: "?", options: [], multi: false }], from: "t-lead", cwd: dir, thread: free.id });
  assert.equal(WT.checkGoalBreakers(dir, free.id).ok, true);
  const answers = encodeURIComponent(JSON.stringify([{ picks: ["A"], text: "" }]));
  // One answered, one still open: the Goal keeps waiting.
  assert.equal(run(["answer", q1.id, "--data", answers], dir).code, 0);
  assert.equal(goalOf(dir, g.id).state, "needsYou");
  const before = hcCalls().filter((c) => c[0] === "run").length;
  const r = run(["answer", q2.id, "--data", answers, "--json"], dir);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).goal.id, g.id);
  assert.equal(goalOf(dir, g.id).state, "running");
  const runs = hcCalls().filter((c) => c[0] === "run");
  assert.equal(runs.length, before + 1, "the Goal's lead starts");
  assert.match(runs.at(-1).at(-1), /answered your question/);
});

test("guardSpawn refuses a worker inside a held Goal and saves the tripped state", () => {
  const dir = project();
  const g = goal(dir, { consecutiveFailures: 5 }, { maxFailures: 3 });
  const r = run(["spawn", "dev", "--order", ORDER, "--task", g.id, "--name", "dev-1", "go"], dir);
  assert.equal(r.code, 1, r.out);
  assert.match(r.err, /is held \(paused\): 5 failed cycles in a row/);
  assert.equal(goalOf(dir, g.id).state, "paused");
  assert.equal(hcCalls().filter((c) => c[0] === "run" && c.includes("dev-1")).length, 0);
  const capped = goal(dir, { state: "budgetCap", budgetCapDate: WT.localYYYYMMDD() }, { maxDailyUsd: 1 });
  spend(dir, capped.id, new Date(), 2);
  const held = run(["spawn", "dev", "--order", ORDER, "--task", capped.id, "--name", "dev-2", "go"], dir);
  assert.equal(held.code, 1);
  assert.match(held.err, /budgetCap/);
});

test("bh nav: goals.needsYou counts needsYou, budgetCap and a breaker's pause; budgetCap shows today's spend", () => {
  const dir = project();
  const needs = goal(dir, { state: "needsYou" });
  const capped = goal(dir, { state: "budgetCap", budgetCapDate: WT.localYYYYMMDD() });
  spend(dir, capped.id, new Date(), 1.25);
  const broke = goal(dir, { state: "paused", breaker: true, reason: "3 failed cycles in a row" });
  goal(dir, { state: "paused", reason: "the user's call" });
  const nav = N.navData(dir, { terminals: [] });
  assert.equal(nav.goals.needsYou, 3);
  assert.equal(nav.goals.paused, 1);
  const by = Object.fromEntries(nav.activeGoals.map((x) => [x.id, x]));
  assert.equal(by[needs.id].heartbeat, "Needs you");
  assert.equal(by[capped.id].heartbeat, "Budget cap · $1.25 today");
  assert.equal(by[broke.id].heartbeat, "Paused · 3 failed cycles in a row");
});
