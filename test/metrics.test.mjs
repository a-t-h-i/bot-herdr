// `bh metrics`: per agent and for the team, over a window — who worked, how long, what it used and
// what it finished. Old records (no role) roll up by spawn name; the answer is board contract #4.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-metrics-"));
const APP = join(tmp, "app");
const PROJECT = join(tmp, "project");
mkdirSync(PROJECT, { recursive: true });
process.env.BH_APP_HOME = APP;
process.env.XDG_CONFIG_HOME = join(tmp, "xdg");
const M = await import(new URL("../mods/bot-herdr/engine/lib/metrics.mjs", import.meta.url));
const T = await import(new URL("../mods/bot-herdr/engine/lib/tasks.mjs", import.meta.url));

const agents = [
  { role: "orchestrator", name: "Orchestrator", harness: "claude" },
  { role: "dev", name: "Dev", harness: "claude" },
  { role: "design", name: "Design", harness: "claude" },
  { role: "qa", name: "QA", harness: "pi" },
  { role: "custom", name: "Advisor", harness: "claude" },
];
const now = new Date(2026, 10, 20, 12); // 20 Nov 2026, local noon
const at = (day, hour = 10) => new Date(2026, 10, day, hour).toISOString();
const record = (o) => ({ at: at(20), agent: "x", ms: 60000, reported: { tokens: true, cost: true }, ...o });
const byId = (answer, id) => answer.agents.find((a) => a.id === id);

test("old records without a role roll up by spawn name, longest roster id first", () => {
  const answer = M.metrics({
    records: [
      record({ agent: "dev-lean", input: 10, output: 5, costUsd: 0.01 }),
      record({ agent: "qa-gate2", input: 2, output: 1, costUsd: 0.02, ms: 120000 }),
      record({ agent: "advisor-panel", input: 3, output: 1, costUsd: 0.03, ms: 30000 }),
      record({ agent: "mystery-bot", input: 1, output: 1, costUsd: 0.04, ms: 10000 }),
      record({ agent: "design-polish", role: "design", input: 4, output: 4, costUsd: 0.04, ms: 5000 }),
    ],
    agents, window: "7d", now,
  });
  assert.deepEqual(answer.agents.map((a) => [a.id, a.name, a.role]), [
    ["qa", "QA", "qa"],
    ["dev", "Dev", "dev"],
    ["advisor", "Advisor", "advisor"],
    ["mystery-bot", "mystery-bot", "mystery-bot"],
    ["design", "Design", "design"],
  ]);
  assert.equal(byId(answer, "dev").turns, 1);
  assert.equal(byId(answer, "qa").timeMs, 120000);
});

test("the answer has exactly the contract's keys", () => {
  const answer = M.metrics({ records: [record({ agent: "dev-lean", task: "t-1", input: 1, output: 1, costUsd: 0.01 }), record({ agent: "qa-gate2", input: 1, output: 1, costUsd: 0.01 })], agents, window: "7d", now });
  assert.deepEqual(Object.keys(answer), ["window", "from", "to", "totals", "agents"]);
  assert.deepEqual(Object.keys(answer.totals), [
    "timeMs", "turns", "tokens", "costUsd", "tasks", "steps", "estimated",
    "completedTasks", "costPerCompletedTask", "cacheReadPerCompletedTask", "longGapTurnShare", "regretFreeShipRate",
  ]);
  assert.deepEqual(Object.keys(answer.agents[0]), ["id", "name", "role", "harness", "models", "timeMs", "turns", "tokens", "costUsd", "tasks", "steps", "estimated", "daily"]);
  assert.deepEqual(Object.keys(answer.agents[0].tokens), ["input", "output", "cacheRead", "cacheWrite"]);
  assert.deepEqual(Object.keys(answer.agents[0].estimated), ["tokens", "cost"]);
  assert.deepEqual(Object.keys(answer.agents[0].daily[0]), ["day", "timeMs", "turns"]);
  assert.equal(answer.totals.tasks, 1);
  assert.equal(answer.totals.turns, 2);
});

test("windows: from local midnight, today 1 day, 7 days, 30 days; all has no start and 30 bars", () => {
  const records = [
    record({ agent: "dev", at: at(20), ms: 60000 }),
    record({ agent: "dev", at: at(14, 23), ms: 30000 }),
    record({ agent: "dev", at: at(1), ms: 30000 }),
    record({ agent: "dev", at: at(21) /* tomorrow: outside every window */ }),
  ];
  const today = M.metrics({ records, agents, window: "today", now });
  assert.equal(today.window, "today");
  assert.equal(today.from, new Date(2026, 10, 20).toISOString());
  assert.equal(today.agents[0].daily.length, 1);
  assert.equal(today.agents[0].turns, 1);
  const week = M.metrics({ records, agents, window: "7d", now });
  assert.equal(week.from, new Date(2026, 10, 14).toISOString());
  assert.deepEqual(week.agents[0].daily.map((d) => d.day), ["2026-11-14", "2026-11-15", "2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20"]);
  assert.deepEqual(week.agents[0].daily.map((d) => d.turns), [1, 0, 0, 0, 0, 0, 1]);
  assert.equal(week.agents[0].turns, 2);
  const month = M.metrics({ records, agents, window: "30d", now });
  assert.equal(month.from, new Date(2026, 9, 22).toISOString());
  assert.equal(month.agents[0].turns, 3);
  const all = M.metrics({ records, agents, window: "all", now });
  assert.equal(all.from, null);
  assert.equal(all.agents[0].daily.length, 30);
  assert.equal(all.agents[0].turns, 3);
});

test("a step counts for its agent when it is done and finished inside the window", () => {
  const tasks = [{
    id: "t-1",
    steps: [
      { n: 1, agent: "dev-lean", status: "done", finished: at(20) },
      { n: 2, agent: "dev-lean", status: "active", finished: at(19) },
      { n: 3, agent: "qa-gate2", status: "done", finished: at(5) },
    ],
  }];
  const answer = M.metrics({
    records: [record({ agent: "dev-lean", task: "t-1" }), record({ agent: "qa-gate2", task: "t-1", at: at(19) })],
    tasks, agents, window: "7d", now,
  });
  assert.equal(byId(answer, "dev").steps, 1);
  assert.equal(byId(answer, "qa").steps, 0);
  assert.equal(answer.totals.steps, 1);
  assert.equal(answer.totals.tasks, 1); // one task, not one per agent
});

test("bh metrics --json prints it, and a task's copy of a global turn counts once", () => {
  const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
  const task = T.newTask(PROJECT, { request: "Metrics", steps: ["One"] });
  const rec = { at: at(20), agent: "dev-lean", role: "dev", harness: "claude", model: "m1", costUsd: 0.02, input: 10, output: 2, ms: 60000, task: task.id, reported: { tokens: true, cost: true } };
  const usage = join(APP, "data", "bot-herdr", "usage");
  mkdirSync(usage, { recursive: true });
  writeFileSync(join(usage, "dev-lean.jsonl"), JSON.stringify(rec) + "\n");
  writeFileSync(join(PROJECT, ".bot-herdr", "tasks", task.id, "usage.jsonl"), JSON.stringify(rec) + "\n");
  const r = spawnSync(process.execPath, [BH, "metrics", "--json", "--window", "all"], {
    cwd: PROJECT, encoding: "utf8", env: { ...process.env, BH_APP_HOME: APP, XDG_CONFIG_HOME: join(tmp, "xdg"), PATH: "" },
  });
  assert.equal(r.status, 0, r.stderr);
  const answer = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(answer), ["window", "from", "to", "totals", "agents"]);
  assert.equal(answer.agents.length, 1);
  assert.equal(answer.agents[0].id, "dev");
  assert.equal(answer.agents[0].name, "Dev");
  assert.equal(answer.agents[0].turns, 1);
  assert.equal(answer.totals.turns, 1);
  assert.equal(answer.totals.costUsd, 0.02);
  assert.equal(answer.agents[0].costUsd, 0.02);
});

test("a record named by the agent's display name joins that agent, case-insensitively", () => {
  const answer = M.metrics({
    records: [
      record({ agent: "Design", input: 10, output: 2, costUsd: 0.01, ms: 60000 }),
      record({ agent: "design-polish", role: "design", input: 5, output: 1, costUsd: 0.02, ms: 30000 }),
      record({ agent: "Orchestrator", input: 3, output: 1, costUsd: 0.03, ms: 20000 }),
      record({ agent: "QA", input: 1, output: 1, costUsd: 0.04, ms: 10000 }),
      record({ agent: "qa-gate2", input: 1, output: 1, costUsd: 0.02, ms: 10000 }),
    ],
    agents, window: "7d", now,
  });
  assert.deepEqual(answer.agents.map((a) => [a.id, a.name]), [["design", "Design"], ["orchestrator", "Orchestrator"], ["qa", "QA"]]);
  assert.equal(byId(answer, "design").turns, 2);
  assert.equal(byId(answer, "qa").turns, 2);
  assert.equal(byId(answer, "orchestrator").turns, 1);
});

test("unreported tokens and cost are null, not reported zeros", () => {
  const records = [{ at: at(20), agent: "dev", role: "dev", harness: "gemini", model: "gemini-4-neon-high", ms: 60000, reported: { tokens: false, cost: false } }];
  const answer = M.metrics({ records, agents, window: "today", now });
  assert.equal(answer.agents[0].tokens, null);
  assert.equal(answer.agents[0].costUsd, null);
  assert.deepEqual(answer.agents[0].estimated, { tokens: false, cost: false });
  assert.equal(answer.totals.tokens, null);
  assert.equal(answer.totals.costUsd, null);
});

test("reported tokens on an unpriced model: tokens are shown, cost is null", () => {
  const records = [{ at: at(20), agent: "dev", role: "dev", harness: "gemini", model: "unknown-model", input: 100, output: 10, ms: 60000, reported: { tokens: true, cost: false } }];
  const answer = M.metrics({ records, agents, window: "today", now });
  assert.deepEqual(answer.agents[0].tokens, { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 });
  assert.equal(answer.agents[0].costUsd, null);
  assert.equal(answer.totals.costUsd, null);
  assert.equal(answer.totals.tokens.input, 100);
});

test("bh metrics (plain) prints — for unreported tokens and cost, and exits 0", () => {
  const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
  const app = join(tmp, "app-plain");
  const project = join(tmp, "project-plain");
  mkdirSync(join(app, "data", "bot-herdr", "usage"), { recursive: true });
  mkdirSync(project, { recursive: true });
  const rec = { at: new Date().toISOString(), agent: "time-only", role: "time-only", harness: "gemini", model: "gemini-4-neon-high", ms: 60000, reported: { tokens: false, cost: false } };
  writeFileSync(join(app, "data", "bot-herdr", "usage", "time-only.jsonl"), JSON.stringify(rec) + "\n");
  const r = spawnSync(process.execPath, [BH, "metrics", "--window", "today"], {
    cwd: project, encoding: "utf8", env: { ...process.env, BH_APP_HOME: app, XDG_CONFIG_HOME: join(tmp, "xdg-plain"), PATH: "" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^time-only \(time-only\): 1 min, 1 turns, — tokens, —, 0 tasks, 0 steps$/m);
  assert.match(r.stdout, /^Totals: —\/done task, — cache-read\/done task, 0% >1h gaps$/m);
});

test("todaySpend and totalSpend filter by thread (its own turns or its task's)", () => {
  const dir = join(APP, "data", "bot-herdr", "usage");
  mkdirSync(dir, { recursive: true });
  const day = new Date(2026, 10, 25, 12);
  const rows = [
    { at: new Date(2026, 10, 25, 9).toISOString(), agent: "lead-a", thread: "g-20261125-aaa", costUsd: 1.5, input: 10 },
    { at: new Date(2026, 10, 25, 10).toISOString(), agent: "dev-a", task: "g-20261125-aaa", thread: null, costUsd: 0.5, input: 5 },
    { at: new Date(2026, 10, 24, 10).toISOString(), agent: "lead-a", thread: "g-20261125-aaa", costUsd: 2, input: 1 },
    { at: new Date(2026, 10, 25, 11).toISOString(), agent: "lead-b", thread: "g-20261125-bbb", costUsd: 4, input: 1 },
  ];
  writeFileSync(join(dir, "spend.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  assert.equal(M.todaySpend(day, null, { thread: "g-20261125-aaa" }).costUsd, 2);
  assert.equal(M.todaySpend(day, null, { thread: "g-20261125-aaa" }).turns, 2);
  assert.equal(M.totalSpend(null, { thread: "g-20261125-aaa" }).costUsd, 4);
  assert.equal(M.totalSpend(null, { thread: "g-20261125-bbb" }).costUsd, 4);
  assert.equal(M.todaySpend(day, null, { thread: "g-none" }).costUsd, 0);
  assert.equal(M.todaySpend(day).costUsd, 6);
});

test("totals compute completedTasks, cost/cacheRead per completed task, and mark mixed unreported cost estimated", () => {
  const tasks = [
    { id: "t-done-1", status: "done", updated: at(20, 11) },
    { id: "t-done-2", status: "done", finished: at(18, 9) },
    { id: "t-old", status: "done", updated: at(1, 9) },
    { id: "t-active", status: "active", updated: at(20, 11) },
  ];
  const exact = M.metrics({
    records: [
      record({ agent: "dev", role: "dev", input: 100, output: 50, cacheRead: 1200, costUsd: 1.5 }),
      record({ agent: "qa", role: "qa", input: 50, output: 25, cacheRead: 800, costUsd: 0.5 }),
    ],
    tasks, agents, window: "7d", now,
  });
  assert.equal(exact.totals.completedTasks, 2);
  assert.equal(exact.totals.costPerCompletedTask, 1);
  assert.equal(exact.totals.cacheReadPerCompletedTask, 1000);
  assert.equal(exact.totals.estimated.cost, false);

  const mixed = M.metrics({
    records: [
      record({ agent: "dev", role: "dev", input: 100, output: 50, cacheRead: 600, costUsd: 2 }),
      { at: at(20, 11), agent: "qa", role: "qa", harness: "gemini", model: "unpriced", ms: 60000, reported: { tokens: false, cost: false } },
    ],
    tasks, agents, window: "7d", now,
  });
  assert.equal(mixed.totals.completedTasks, 2);
  assert.equal(mixed.totals.costUsd, 2);
  assert.equal(mixed.totals.costPerCompletedTask, 1);
  assert.equal(mixed.totals.estimated.cost, true);
});

test("longGapTurnShare counts >1h gaps per agent and returns 0 under 2 valid records", () => {
  assert.equal(M.longGapTurnShare([]), 0);
  assert.equal(M.longGapTurnShare([{ at: at(20, 9), agent: "dev" }]), 0);
  assert.equal(M.longGapTurnShare([{ at: "not-a-date", agent: "dev" }, { at: at(20, 9), agent: "dev" }]), 0);
  const records = [
    { at: new Date(2026, 10, 20, 12, 0).toISOString(), agent: "dev" }, // +2h after 10:00 -> long gap
    { at: new Date(2026, 10, 20, 9, 0).toISOString(), agent: "dev" },
    { at: new Date(2026, 10, 20, 10, 0).toISOString(), agent: "dev" }, // exactly 1h -> not > 1h
    { at: new Date(2026, 10, 20, 9, 0).toISOString(), role: "qa" },
    { at: new Date(2026, 10, 20, 10, 30).toISOString(), role: "qa" }, // +1.5h -> long gap
    { at: "bad", agent: "dev" },
  ];
  assert.equal(M.longGapTurnShare(records), 0.4); // 2 long gaps / 5 valid turns
});

test("computeRegretFreeRate scores ships against reverts and overlapping fixes within 14 days", () => {
  assert.deepEqual(M.computeRegretFreeRate([]), { ships: 0, regrets: 0, rate: null });
  const day = (n) => new Date(Date.UTC(2026, 10, n, 12)).toISOString();
  const commits = [
    { hash: "1111111aaaa", date: day(1), subject: "Ship: feature A", files: ["src/a.mjs"] },
    { hash: "2222222bbbb", date: day(3), subject: "fix edge case in a", files: ["src/a.mjs"] }, // regret for A
    { hash: "3333333cccc", date: day(4), subject: "Ship: feature B", files: ["src/b.mjs"] },
    { hash: "4444444dddd", date: day(5), subject: "hotfix unrelated", files: ["src/other.mjs"] }, // no overlap -> not regret for B
    { hash: "5555555eeee", date: day(20), subject: "fix b late", files: ["src/b.mjs"] }, // >14d after day 4 -> not regret for B
    { hash: "6666666ffff", date: day(6), subject: "Ship: feature C", files: ["src/c.mjs"] },
    { hash: "77777770000", date: day(8), subject: 'Revert "Ship: feature C"', files: [] }, // regret by subject mention
    { hash: "88888881111", date: day(7), subject: "Ship: feature D", files: ["src/d.mjs"] },
    { hash: "99999992222", date: day(9), subject: "Revert 8888888", files: [] }, // regret by short hash
  ];
  assert.deepEqual(M.computeRegretFreeRate(commits), { ships: 4, regrets: 3, rate: 0.25 });
});

test("regretFreeShipRate reads a real git repo and returns null without throwing outside git", () => {
  const nonGit = mkdtempSync(join(tmpdir(), "bh-metrics-nongit-"));
  assert.equal(M.regretFreeShipRate(null), null);
  assert.equal(M.regretFreeShipRate(nonGit), null);
  assert.equal(M.regretFreeShipRate(nonGit, { git: () => { throw new Error("no git"); } }), null);

  const repoDir = mkdtempSync(join(tmpdir(), "bh-metrics-git-"));
  const runGit = (args, date) => {
    const env = date ? { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : process.env;
    const res = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repoDir, encoding: "utf8", env });
    assert.equal(res.status, 0, res.stderr);
  };
  runGit(["init", "-q", "-b", "main"]);
  writeFileSync(join(repoDir, "a.txt"), "1\n");
  runGit(["add", "a.txt"]);
  runGit(["commit", "-q", "-m", "Ship: alpha"], "2026-11-01T10:00:00Z");
  writeFileSync(join(repoDir, "a.txt"), "2\n");
  runGit(["add", "a.txt"]);
  runGit(["commit", "-q", "-m", "fix alpha"], "2026-11-03T10:00:00Z");
  writeFileSync(join(repoDir, "b.txt"), "1\n");
  runGit(["add", "b.txt"]);
  runGit(["commit", "-q", "-m", "Ship: beta"], "2026-11-05T10:00:00Z");

  assert.deepEqual(M.regretFreeShipRate(repoDir), { ships: 2, regrets: 1, rate: 0.5 });
  const answer = M.metrics({ records: [record({ agent: "dev", costUsd: 0.5 })], agents, window: "7d", now, root: repoDir });
  assert.deepEqual(answer.totals.regretFreeShipRate, { ships: 2, regrets: 1, rate: 0.5 });
});

test("regretFreeShipRate detects overlapping fixes after a real --no-ff Ship merge commit", () => {
  const repoDir = mkdtempSync(join(tmpdir(), "bh-metrics-merge-"));
  const runGit = (args, date) => {
    const env = date ? { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : process.env;
    const res = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repoDir, encoding: "utf8", env });
    assert.equal(res.status, 0, res.stderr);
  };
  runGit(["init", "-q", "-b", "main"]);
  writeFileSync(join(repoDir, "base.txt"), "base\n");
  runGit(["add", "base.txt"]);
  runGit(["commit", "-q", "-m", "init"], "2026-11-01T10:00:00Z");

  runGit(["checkout", "-q", "-b", "feat/one"]);
  writeFileSync(join(repoDir, "a.mjs"), "export const a = 1;\n");
  runGit(["add", "a.mjs"]);
  runGit(["commit", "-q", "-m", "implement feature 1"], "2026-11-02T09:00:00Z");

  runGit(["checkout", "-q", "main"]);
  runGit(["merge", "--no-ff", "-q", "feat/one", "-m", "Ship Feature 1 (t-20261102-aaaa)"], "2026-11-02T10:00:00Z");

  writeFileSync(join(repoDir, "a.mjs"), "export const a = 2;\n");
  runGit(["add", "a.mjs"]);
  runGit(["commit", "-q", "-m", "fix bug in feature 1"], "2026-11-04T10:00:00Z");

  assert.deepEqual(M.regretFreeShipRate(repoDir), { ships: 1, regrets: 1, rate: 0 });
});
