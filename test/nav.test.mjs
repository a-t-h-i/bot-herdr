// bh nav: the navigation's counts — open tasks and Goals by state, the Goals still in play, what
// needs the user first and today's spend — plus `bh goal progress` and the progress.md checks
// table it writes (carried from the old Home tests). Every folder is a temp one.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-nav-"));
const APP = join(tmp, "app");
const PROJECT = join(tmp, "project");
const EMPTY = join(tmp, "empty");
mkdirSync(PROJECT, { recursive: true });
mkdirSync(EMPTY, { recursive: true });
process.env.BH_APP_HOME = APP;
process.env.HC_TERMINAL_ID = "";
process.env.BH_AGENT = "";

after(() => {
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {}
});

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));

// herdr stands in as a script (`BH_HC`) that lists no terminals.
const HC = join(tmp, "hc.mjs");
writeFileSync(HC, `console.log(JSON.stringify({ hidden_finished: 0, terminals: [] }));\n`);
process.env.BH_HC = HC;

const env = () => ({ ...process.env, BH_APP_HOME: APP, XDG_CONFIG_HOME: join(tmp, "xdg"), BH_HC: HC, HC_TERMINAL_ID: "", BH_AGENT: "" });
const nowIso = () => new Date().toISOString();
const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString();

const T = await lib("lib/tasks.mjs");
const Q = await lib("lib/ask.mjs");
const N = await lib("lib/nav.mjs");
const MX = await lib("lib/metrics.mjs");
const TH = await lib("lib/thread.mjs");
const G = await lib("lib/goal-progress.mjs");

/** A task made and changed in one go, read back as stored. */
function task(title, steps, change = () => {}) {
  const made = T.newTask(PROJECT, { request: title, title, steps });
  T.updateTask(PROJECT, made.id, change);
  return T.loadTask(PROJECT, made.id);
}

const goal = (status, extra = {}) => ({ status, iteration: 0, criteria: [], sameErrorStreak: 0, awaitingQa: false, pendingAmendment: null, ...extra });

// Tasks: one working, one in QA review, one waiting on the user, one done.
const working = task("Wire the API", ["Build it"], (t) => T.moveStep(t, 1, "start", { agent: "dev-2" }));
const review = task("Page audit", ["Review the diff"], (t) => T.moveStep(t, 1, "start", { agent: "qa-1" }));
const blocked = task("Pick a database", ["Decide", "Migrate"], (t) => {
  T.moveStep(t, 1, "block", { agent: "dev-3", note: "Postgres or SQLite?" });
  t.comments = [{ id: "c1", step: null, quote: "", text: "Which one is cheaper?", at: nowIso(), open: true }];
});
const doneTask = task("Ship the tokens", ["Done"], (t) => {
  T.moveStep(t, 1, "done");
  T.setStatus(t, "done");
});

// Goals: running, paused (waiting), sleeping, needing the user (an amendment), and reached.
const runningGoal = task("Home page", ["Read stores", "Draw the list"], (t) => {
  T.moveStep(t, 1, "done");
  T.moveStep(t, 2, "start", { agent: "dev-1" });
  t.mode = "goal";
  t.goal = goal("running", {
    iteration: 2,
    maxSpendUsd: 12,
    sameErrorStreak: 1,
    criteria: [
      { id: "c1", kind: "file", text: "Home exists", verdict: "PASS" },
      { id: "c2", kind: "check", text: "bh check passes", verdict: "FAIL", evidence: "exit 1" },
      { id: "c3", kind: "qa", text: "QA passes it", verdict: null },
    ],
  });
});
const pausedGoal = task("Paused goal", ["Wait"], (t) => Object.assign(t, { mode: "goal", goal: goal("waiting") }));
const sleepingGoal = task("Sleeping goal", ["Nap"], (t) => Object.assign(t, { mode: "goal", status: "backlog", goal: goal("sleeping") }));
const askingGoal = task("Asking goal", ["Ask"], (t) => Object.assign(t, { mode: "goal", goal: goal("running", { pendingAmendment: { reason: "Drop c2?", by: "dev-1", at: nowIso() } }) }));
task("Reached goal", ["Done"], (t) => Object.assign(t, { mode: "goal", status: "done", goal: goal("reached") }));

Q.ask({ title: "Where should the cards live?", questions: [{ text: "Cards in Chat or Tasks?", options: [{ label: "Chat", meaning: "" }, { label: "Tasks", meaning: "" }] }], from: "t11", fromName: "dev-1", cwd: PROJECT });

// One open issue in the cache, one already triaged: only the open one is a need.
const issuesDir = join(PROJECT, ".bot-herdr", "issues");
mkdirSync(issuesDir, { recursive: true });
writeFileSync(join(issuesDir, "cache.json"), JSON.stringify({ repo: "a/b", fetchedAt: nowIso(), issues: [
  { number: 7, title: "Nav shows nothing", state: "open", author: "someone", updatedAt: nowIso() },
  { number: 8, title: "A declined wish", state: "open", author: "someone", updatedAt: nowIso() },
] }));
writeFileSync(join(issuesDir, "triage.json"), JSON.stringify({ 8: { decision: "decline", reason: "not ours", closed: true } }));

// Today's turns: one from the agent terminal, the same turn on the task, and one only on the task.
const today = { at: nowIso(), agent: "Dev", input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, costUsd: 0.5, ms: 60_000 };
mkdirSync(join(APP, "data", "bot-herdr", "usage"), { recursive: true });
writeFileSync(join(APP, "data", "bot-herdr", "usage", "t11.jsonl"), [
  JSON.stringify(today),
  JSON.stringify({ at: daysAgo(3), agent: "Dev", input: 100, output: 50, costUsd: 9, ms: 1000 }),
].join("\n"));
writeFileSync(join(PROJECT, ".bot-herdr", "tasks", runningGoal.id, "usage.jsonl"), [
  JSON.stringify(today),
  JSON.stringify({ at: nowIso(), agent: "QA", input: 200, output: 100, costUsd: 0.25, ms: 30_000 }),
].join("\n"));

// One corrupt task record: nav must count without it and log the skip.
mkdirSync(join(PROJECT, ".bot-herdr", "tasks", "t-20260101-bad"), { recursive: true });
writeFileSync(join(PROJECT, ".bot-herdr", "tasks", "t-20260101-bad", "task.json"), "{ not json");

const nav = N.navData(PROJECT, { terminals: [] });

test("nav: the payload has the contract's keys and nothing else", () => {
  assert.deepEqual(Object.keys(nav), ["command", "at", "tasks", "goals", "activeGoals", "ship", "needs", "today", "skipped"]);
  assert.equal(nav.command, "nav");
  assert.ok(!Number.isNaN(Date.parse(nav.at)));
  assert.deepEqual(nav.ship, { ready: 0 });
});

test("nav: tasks count by state, and a done task is not open", () => {
  assert.deepEqual(nav.tasks, { open: 3, needsYou: 1, review: 1, working: 1 });
  assert.ok([working, review, blocked, doneTask].every((t) => t.mode !== "goal"));
});

test("nav: goals count by state, and a reached Goal is not open", () => {
  assert.deepEqual(nav.goals, { open: 4, needsYou: 1, running: 1, sleeping: 1, paused: 1 });
});

test("nav: the Goals in play carry their state and heartbeat; a reached Goal is not among them", () => {
  const by = Object.fromEntries(nav.activeGoals.map((g) => [g.id, g]));
  assert.equal(nav.activeGoals.length, 4);
  // A legacy Goal reads as a WorkThread Goal: its iteration is its cycle, a quota wait a pause.
  assert.deepEqual(by[runningGoal.id], { id: runningGoal.id, title: "Home page", state: "running", heartbeat: "Running · cycle 2" });
  assert.deepEqual(by[pausedGoal.id], { id: pausedGoal.id, title: "Paused goal", state: "paused", heartbeat: "Paused · waiting" });
  assert.equal(by[sleepingGoal.id].heartbeat, "Sleeping");
  assert.equal(by[askingGoal.id].heartbeat, "Needs you");
});

test("nav: needs are ranked, questions and blockers before reviews and untriaged issues, each naming its thread", () => {
  const kinds = [...new Set(nav.needs.map((n) => n.kind))];
  assert.deepEqual(kinds, ["question", "blocker", "review", "issue"]);
  const comment = nav.needs.find((n) => n.kind === "question" && n.ref === "comment c1");
  assert.equal(comment.thread, blocked.id);
  assert.equal(comment.title, "Pick a database");
  assert.equal(nav.needs.find((n) => n.kind === "blocker").thread, blocked.id);
  assert.equal(nav.needs.find((n) => n.kind === "review").thread, review.id);
  assert.equal(nav.needs.find((n) => n.ref === "goal amendment").thread, askingGoal.id);
  assert.equal(nav.needs.find((n) => n.kind === "question" && n.ref.startsWith("q-")).from, "dev-1");
  assert.ok(nav.needs.some((n) => n.kind === "issue" && n.ref === "#7"));
  assert.ok(!nav.needs.some((n) => n.ref === "#8"), "a triaged issue is not a need");
  for (const n of nav.needs) for (const key of ["kind", "thread", "title", "text", "ref", "from", "at"]) assert.ok(key in n, key);
});

test("rankNeeds: question, blocker, review, approval, issue; newest first inside a kind; no text, no item", () => {
  const ranked = N.rankNeeds([
    { kind: "issue", text: "i", at: "2026-01-02" },
    { kind: "approval", text: "a", at: "2026-01-02" },
    { kind: "review", text: "r", at: "2026-01-02" },
    { kind: "blocker", text: "b", at: "2026-01-02" },
    { kind: "question", text: "old", at: "2026-01-01" },
    { kind: "question", text: "new", at: "2026-01-03" },
    { kind: "question", text: "", at: "2026-01-04" },
  ]);
  assert.deepEqual(ranked.map((n) => n.text), ["new", "old", "b", "r", "a", "i"]);
});

test("nav: today's spend is today only, each turn once, from the terminals and the tasks", () => {
  assert.deepEqual(nav.today, { costUsd: 0.75, tokens: 1800 });
  const spend = MX.todaySpend(new Date(), PROJECT);
  assert.equal(spend.window, "today");
  assert.equal(spend.turns, 2);
  assert.equal(MX.todaySpend(new Date()).costUsd, 0.5, "without a project only the terminals' turns count");
});

test("nav: a corrupt task record is skipped and logged, and the rest still counts", () => {
  assert.ok(nav.skipped.some((s) => s.id === "t-20260101-bad"));
  assert.match(readFileSync(join(APP, "data", "bot-herdr", "logs", "ui.jsonl"), "utf8"), /t-20260101-bad/);
});

test("nav: an empty project answers zero counts", () => {
  const empty = N.navData(EMPTY, { terminals: [] });
  assert.deepEqual(empty.tasks, { open: 0, needsYou: 0, review: 0, working: 0 });
  assert.deepEqual(empty.goals, { open: 0, needsYou: 0, running: 0, sleeping: 0, paused: 0 });
  assert.deepEqual(empty.activeGoals, []);
  assert.deepEqual(empty.ship, { ready: 0 });
  assert.ok(empty.needs.every((n) => n.kind === "question" && n.ref.startsWith("q-")), "only the app-wide ask store can reach an empty project");
  assert.deepEqual(empty.skipped, []);
});

test("bh nav --json answers through the command line, and plain bh nav prints text", () => {
  const run = spawnSync(process.execPath, [BH, "nav", "--json"], { cwd: PROJECT, encoding: "utf8", env: env() });
  assert.equal(run.status, 0, run.stderr);
  const json = JSON.parse(run.stdout);
  assert.equal(json.command, "nav");
  assert.deepEqual(json.tasks, nav.tasks);
  assert.deepEqual(json.goals, nav.goals);
  const text = spawnSync(process.execPath, [BH, "nav"], { cwd: PROJECT, encoding: "utf8", env: env() });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^Tasks: 3 open/);
  assert.equal(spawnSync(process.execPath, [BH, "home", "--json"], { cwd: PROJECT, encoding: "utf8", env: env() }).status === 0, false, "bh home is gone");
});

test("terminalName: spawn name, then a non-numeric tab title, then the address", () => {
  assert.equal(TH.terminalName({ address: "t60", name: "design-comments", where: "bot-herdr / Design" }), "design-comments");
  assert.equal(TH.terminalName({ address: "t63", where: "bot-herdr / Orchestrator" }), "Orchestrator");
  assert.equal(TH.terminalName({ address: "t70", where: "bot-herdr / 1" }), "t70");
});

test("goal progress: the goal row reads gate, milestone, elapsed, retries and the judge's reason", () => {
  writeFileSync(join(PROJECT, ".bot-herdr", "tasks", runningGoal.id, "iterations.jsonl"), `${JSON.stringify({
    n: 2, at: nowIso(), verdict: "FAIL", passed: ["c1"], failed: ["c2"], pendingQa: [], spendUsd: 0.75, lesson: "The button still overlaps the list",
  })}\n`);
  const progress = G.goalProgress(PROJECT, runningGoal.id);
  assert.equal(progress.command, "goal progress");
  assert.equal(progress.isGoal, true);
  assert.equal(progress.title, "Home page");
  assert.equal(progress.status, "running");
  assert.equal(progress.paused, false);
  assert.deepEqual(progress.milestone, { n: 2, total: 2, title: "Draw the list", status: "active" });
  assert.deepEqual(progress.gate, { passed: 1, total: 3, reached: false, best: 0 });
  assert.equal(progress.iteration, 2);
  assert.equal(progress.retries.used, 1);
  assert.equal(progress.retries.left, progress.retries.cap - 1);
  assert.equal(progress.lastReason, "The button still overlaps the list");
  assert.equal(progress.lastRound.verdict, "FAIL");
  assert.equal(progress.budget.spendUsd, 0.75);
  assert.equal(progress.budget.maxSpendUsd, 12);
  assert.equal(progress.criteria.length, 3);
  assert.ok(progress.workedMs >= 59_000 && progress.workedMs <= 61_000, "the overlapping turns count once");
  assert.match(progress.elapsed, /^(now|\d+[mhd])$/);
});

test("goal progress: a task that is not a Goal answers calmly instead of throwing", () => {
  const progress = G.goalProgress(PROJECT, doneTask.id);
  assert.equal(progress.isGoal, false);
  assert.equal(progress.task, doneTask.id);
  assert.match(progress.reason, /not a Goal/);
  const none = G.goalProgress(EMPTY);
  assert.equal(none.isGoal, false);
  assert.equal(none.task, null);
});

test("goal progress --sync writes the checks table from the Goal and keeps every hand-written section", () => {
  const file = join(PROJECT, ".bot-herdr", "tasks", runningGoal.id, "progress.md");
  writeFileSync(file, "# Progress\n\n## Milestone\nM2 tokens — in progress.\n\n## Checks\n\n| Check | Result |\n| --- | --- |\n| herdr-app check | pass (M1) |\n\n## QA\nM1: PASS.\n");
  const progress = G.goalProgress(PROJECT, runningGoal.id);
  const first = G.syncProgress(PROJECT, runningGoal.id, progress);
  assert.equal(first.synced, true);
  assert.equal(first.rows, 3);
  const synced = readFileSync(file, "utf8");
  assert.match(synced, /## Milestone\nM2 tokens — in progress\./);
  assert.match(synced, /## QA\nM1: PASS\./);
  assert.match(synced, /\| c1 · Home exists \| PASS \|/);
  assert.match(synced, /\| c3 · QA passes it \| not run yet \|/);
  assert.match(synced, /\| c2 · bh check passes \| FAIL — exit 1 \|/);
  assert.ok(!synced.includes("herdr-app check"), "the old rows are replaced, not appended");
  assert.equal(G.syncProgress(PROJECT, runningGoal.id, progress).synced, false, "a second sync changes nothing");
  assert.equal(readFileSync(file, "utf8"), synced);
});

test("the checks table sync: a document without a Checks section gains one, and a cell escapes a pipe", () => {
  const table = G.checksTable({ criteria: [{ id: "c1", text: "a | b", verdict: "PASS", evidence: null }] });
  assert.match(table, /\| c1 · a \\\| b \| PASS \|/);
  assert.match(G.replaceChecksTable("# Progress\n\n## QA\nPASS.\n", table), /## QA\nPASS\.\n\n## Checks\n\n\| Check \| Result \|/);
  const kept = G.replaceChecksTable("# P\n\n## Checks\n\nSome words first.\n\n| Check | Result |\n| --- | --- |\n| old | row |\n\nAfter.\n", table);
  assert.match(kept, /Some words first\./);
  assert.match(kept, /After\./);
  assert.ok(!kept.includes("| old | row |"));
  assert.match(kept, /\| c1 · a \\\| b \| PASS \|/);
  const crlf = G.replaceChecksTable("## Checks\r\n\r\n| Check | Result |\r\n| --- | --- |\r\n| old | row |\r\n\r\n## QA\r\nPASS.\r\n", table);
  assert.match(crlf, /^## Checks\r\n/);
  assert.match(crlf, /\r\n## QA\r\nPASS\./);
  assert.ok(!/[^\r]\n/.test(crlf), "a Windows file keeps its line endings");
});

test("nav: ship.ready counts the ship queue's ready entries only", async () => {
  const dir = join(tmp, "shipping");
  mkdirSync(dir, { recursive: true });
  const SHIP = await lib("lib/ship.mjs");
  const { navData } = await lib("lib/nav.mjs");
  SHIP.enqueueShip(dir, { thread: "t-20260101-aaaa" });
  SHIP.enqueueShip(dir, { thread: "t-20260101-bbbb" });
  SHIP.updateShipItem(dir, "t-20260101-bbbb", { state: "shipped" });
  assert.deepEqual(navData(dir, { terminals: [] }).ship, { ready: 1 });
});

test("nav: WorkThread Goals count by goal.state; needsYou takes a budget cap and a breaker's pause, not the user's", async () => {
  const dir = join(tmp, "workthread");
  mkdirSync(dir, { recursive: true });
  const WT = await lib("lib/workthread.mjs");
  const make = (title, patch) => {
    const t = WT.createThread(dir, { kind: "goal", title, request: title, goalOpts: { every: "30m" } });
    T.updateTask(dir, t.id, (x) => Object.assign(x.goal, patch));
    return t;
  };
  const running = make("Runs", { state: "running", cycle: 4 });
  const asleep = make("Sleeps", { state: "sleeping", nextWakeAt: new Date(Date.now() + 25 * 60_000).toISOString() });
  const capped = make("Capped", { state: "budgetCap" });
  const broke = make("Broke", { state: "paused", reason: "3 failures in a row", consecutiveFailures: 3 });
  make("Held", { state: "paused", reason: "the user's call" });
  make("Done", { state: "resolved" });
  assert.match(running.id, /^g-\d{8}-\w+$/, "a new Goal gets a g- id");
  const nav = N.navData(dir, { terminals: [] });
  assert.deepEqual(nav.goals, { open: 5, needsYou: 2, running: 1, sleeping: 1, paused: 1 });
  assert.deepEqual(nav.tasks, { open: 0, needsYou: 0, review: 0, working: 0 });
  const by = Object.fromEntries(nav.activeGoals.map((g) => [g.id, g]));
  assert.equal(by[running.id].heartbeat, "Running · cycle 4");
  assert.match(by[asleep.id].heartbeat, /^Sleeping · next in 2[45]m$/);
  assert.match(by[capped.id].heartbeat, /^Budget cap · \$\d+\.\d\d today$/);
  assert.equal(by[broke.id].state, "needsYou");
  assert.equal(nav.activeGoals.length, 5, "a resolved Goal is not in play");
});
