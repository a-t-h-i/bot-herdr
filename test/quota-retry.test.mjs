// One-shot quota-reset auto-retry: earliest reset across primary + fallbacks + 60s buffer,
// strict one-shot deletion before wake, skip & cleanup for paused/done/archived/breaker-held
// threads, cancellation on manual wake/pause/resolve/archive/resilience-reset, and 3-retry
// no-progress cap with a board flag warning and reset on real progress.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-quota-retry-"));
const APP = join(tmp, "app");
const DATA = join(APP, "data", "bot-herdr");
mkdirSync(DATA, { recursive: true });
process.env.BH_APP_HOME = APP;
writeFileSync(join(DATA, "config.json"), JSON.stringify({ agents: { access: "standard" }, classifier: { enabled: false } }));

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));
const QR = await lib("lib/quota-retry.mjs");
const RZ = await lib("lib/resilience.mjs");
const SCH = await lib("lib/scheduler.mjs");
const SHIP = await lib("lib/ship.mjs");
const T = await lib("lib/tasks.mjs");
const WT = await lib("lib/workthread.mjs");

const STAND = join(tmp, "fake-hc.mjs");
writeFileSync(STAND, [
  'if (process.argv[2] === "ls") process.stdout.write(JSON.stringify({ terminals: [] }));',
  'else if (process.argv[2] === "run") process.stdout.write("t-lead\\n");',
].join("\n") + "\n");

const CLEAN = { BH_TASK: "", BH_AGENT: "", BH_PARENT: "", BH_STEP: "", BH_ROLE: "", BH_THREAD: "", BH_SPAWN_DEPTH: "", HC_TERMINAL_ID: "" };
const run = (args, cwd, extra = {}, input = undefined) => {
  const r = spawnSync(process.execPath, [BH, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 60000,
    input,
    env: { ...process.env, ...CLEAN, BH_APP_HOME: APP, BH_HC: STAND, BH_NO_BG_PROBE: "1", BH_NO_AUTO_SHIP: "1", ...extra },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

const SUMMARY = "## What changed\nUpdated notes.\n\n## How it was checked\nRan checks.\n";
const T0 = Date.parse("2026-12-12T10:00:00.000Z");
const MIN = 60_000;

function project() {
  const dir = mkdtempSync(join(tmp, "proj-"));
  mkdirSync(join(dir, ".bot-herdr"), { recursive: true });
  return dir;
}

function makeGoal(dir, fields = {}, goalOpts = {}) {
  const g = WT.createThread(dir, { kind: "goal", title: "Keep green", goalOpts });
  return T.updateTask(dir, g.id, (t) => {
    Object.assign(t.goal, { state: "running", ...fields });
    t.stage = t.goal.state;
    return t;
  });
}

test("earliestChainResetAt picks earliest future reset across primary + all fallbacks and adds 60s buffer", () => {
  const primary = { harness: "claude", model: "opus" };
  const fallbacks = [
    { harness: "claude", model: "sonnet" },
    { harness: "codex", model: "gpt-5" },
  ];
  const cooldowns = [
    { key: "claude:opus", harness: "claude", model: "opus", until: new Date(T0 + 45 * MIN).toISOString() },
    { key: "claude:sonnet", harness: "claude", model: "sonnet", until: new Date(T0 + 12 * MIN).toISOString() },
    { key: "codex:gpt-5", harness: "codex", model: "gpt-5", until: new Date(T0 + 90 * MIN).toISOString() },
    // Unrelated harness with earlier reset must be ignored.
    { key: "gemini:pro", harness: "gemini", model: "pro", until: new Date(T0 + 2 * MIN).toISOString() },
    // Expired cooldown in chain must be ignored.
    { key: "claude:opus", harness: "claude", model: "opus", until: new Date(T0 - 5 * MIN).toISOString() },
  ];
  const picked = QR.earliestChainResetAt({
    primary,
    fallbacks,
    cooldowns,
    fallbackResetAt: new Date(T0 + 90 * MIN).toISOString(),
    nowMs: T0,
  });
  assert.equal(picked.earliestResetAtMs, T0 + 12 * MIN);
  assert.equal(picked.wakeAtMs, T0 + 12 * MIN + QR.QUOTA_RETRY_BUFFER_MS);

  // When primary resets earliest (earlier than last fallback), primary wins.
  const primaryWins = QR.earliestChainResetAt({
    primary,
    fallbacks,
    cooldowns: [
      { key: "claude:opus", until: new Date(T0 + 8 * MIN).toISOString() },
      { key: "codex:gpt-5", until: new Date(T0 + 120 * MIN).toISOString() },
    ],
    fallbackResetAt: new Date(T0 + 120 * MIN).toISOString(),
    nowMs: T0,
  });
  assert.equal(primaryWins.earliestResetAtMs, T0 + 8 * MIN);
  assert.equal(primaryWins.wakeAtMs, T0 + 8 * MIN + QR.QUOTA_RETRY_BUFFER_MS);

  // No future reset returns nulls.
  const none = QR.earliestChainResetAt({
    primary,
    fallbacks,
    cooldowns: [{ key: "claude:opus", until: new Date(T0 - 1000).toISOString() }],
    fallbackResetAt: null,
    nowMs: T0,
  });
  assert.deepEqual(none, { earliestResetAtMs: null, wakeAtMs: null });
});

test("scheduleQuotaRetry ignores main and schedules one-shot entries for Task and Goal threads", () => {
  const dir = project();
  assert.equal(QR.scheduleQuotaRetry(dir, "main", { resetAtMs: T0 + 10 * MIN, nowMs: T0 }).scheduled, false);
  const task = T.newTask(dir, { request: "Fix bug", steps: ["Step 1"] });
  const sched = QR.scheduleQuotaRetry(dir, task.id, { resetAtMs: T0 + 10 * MIN, reason: "quota hit", nowMs: T0 });
  assert.equal(sched.scheduled, true);
  assert.equal(sched.capped, false);
  assert.equal(sched.entry.wakeAt, new Date(T0 + 11 * MIN).toISOString());
  assert.equal(sched.entry.earliestResetAt, new Date(T0 + 10 * MIN).toISOString());
  assert.equal(QR.readQuotaRetries(dir).pending[task.id].threadId, task.id);
});

test("fireDueQuotaRetries deletes entry before waking (even if wake throws) and skips ineligible threads", () => {
  const dir = project();
  const activeTask = T.newTask(dir, { request: "Active task", steps: ["One"] });
  const throwingTask = T.newTask(dir, { request: "Throws on wake", steps: ["One"] });
  const pausedTask = T.newTask(dir, { request: "Paused task", steps: ["One"] });
  T.updateTask(dir, pausedTask.id, (t) => T.setStatus(t, "paused"));
  const doneTask = T.newTask(dir, { request: "Done task", steps: ["One"] });
  T.updateTask(dir, doneTask.id, (t) => T.setStatus(t, "done"));
  const archivedTask = T.newTask(dir, { request: "Archived task", steps: ["One"] });
  T.updateTask(dir, archivedTask.id, (t) => void (t.archived = true));
  const blockedGoal = makeGoal(dir, { state: "running" });
  const okGoal = makeGoal(dir, { state: "running" });

  for (const id of [activeTask.id, throwingTask.id, pausedTask.id, doneTask.id, archivedTask.id, blockedGoal.id, okGoal.id, "t-20261212-gone"]) {
    QR.scheduleQuotaRetry(dir, id, { resetAtMs: T0 + 5 * MIN, nowMs: T0 });
  }

  const wakes = [];
  const res = QR.fireDueQuotaRetries(dir, {
    nowMs: T0 + 6 * MIN,
    openQuestions: [{ id: "q1", thread: blockedGoal.id }],
    wake: (root, id, opts) => {
      // Entry must already be deleted on disk BEFORE wake runs.
      assert.equal(QR.readQuotaRetries(root).pending[id], undefined, `entry ${id} deleted before wake`);
      if (id === throwingTask.id) throw new Error("hc unavailable");
      wakes.push({ id, ...opts });
      return { id, woke: true };
    },
  });

  assert.deepEqual(res.fired.map((f) => f.threadId).sort(), [activeTask.id, okGoal.id].sort());
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].id, throwingTask.id);
  assert.deepEqual(
    res.skipped.map((s) => s.threadId).sort(),
    [archivedTask.id, blockedGoal.id, doneTask.id, pausedTask.id, "t-20261212-gone"].sort(),
  );
  assert.deepEqual(QR.readQuotaRetries(dir).pending, {}, "all due entries deleted, including skipped and errored");

  const taskWake = wakes.find((w) => w.id === activeTask.id);
  const goalWake = wakes.find((w) => w.id === okGoal.id);
  assert.equal(taskWake.handoverKind, "rotation");
  assert.equal(goalWake.handoverKind, "cycle");
  assert.equal(taskWake.message, "[quota-retry] Quota cooldown elapsed; continue from handover.");

  // A second call does not refire anything.
  const second = QR.fireDueQuotaRetries(dir, { nowMs: T0 + 7 * MIN, openQuestions: [], wake: () => { throw new Error("must not refire"); } });
  assert.equal(second.fired.length, 0);
  assert.equal(second.errors.length, 0);
});

test("3-retry no-progress cap posts a flag warning and refuses further scheduling; progress resets counter", () => {
  const dir = project();
  const task = T.newTask(dir, { request: "Stuck on quota", steps: ["Step 1", "Step 2"] });

  // Simulate 3 consecutive quota holds + retries without progress (with Held notes & lead changes).
  for (let i = 1; i <= 3; i++) {
    const tNow = T0 + i * 10 * MIN;
    T.post(dir, task.id, { kind: "note", text: `Held: claude: quota exhausted (#${i})`, from: "dev" });
    const sched = QR.scheduleQuotaRetry(dir, task.id, { resetAtMs: tNow + 5 * MIN, nowMs: tNow });
    assert.equal(sched.scheduled, true, `attempt ${i} should schedule`);
    assert.equal(sched.entry.attemptsWithoutProgress, i - 1);
    const fired = QR.fireDueQuotaRetries(dir, {
      nowMs: tNow + 6 * MIN,
      wake: () => {
        // Simulate startLead mutating task.lead (which bumps task.updated) without real work.
        T.updateTask(dir, task.id, (t) => void (t.lead = { name: `lead-${i}`, address: `t-${i}` }));
        return { id: task.id, woke: true };
      },
    });
    assert.equal(fired.fired.length, 1);
    assert.equal(fired.fired[0].attemptsWithoutProgress, i);
  }

  // 4th attempt with no progress is capped and posts a kind:"flag" board warning.
  const capped = QR.scheduleQuotaRetry(dir, task.id, { resetAtMs: T0 + 50 * MIN, nowMs: T0 + 40 * MIN });
  assert.deepEqual(capped, { scheduled: false, capped: true, attemptsWithoutProgress: 3 });
  assert.equal(QR.readQuotaRetries(dir).pending[task.id], undefined);
  const flags = T.board(dir, task.id, { kinds: ["flag"] });
  assert.equal(flags.length, 1);
  assert.match(flags[0].text, /Quota auto-retry paused after 3 consecutive retries without progress/);

  // Real progress #1: completing a step resets the counter and allows scheduling again.
  T.updateTask(dir, task.id, (t) => T.moveStep(t, 1, "done"));
  const afterStep = QR.scheduleQuotaRetry(dir, task.id, { resetAtMs: T0 + 60 * MIN, nowMs: T0 + 55 * MIN });
  assert.equal(afterStep.scheduled, true);
  assert.equal(afterStep.capped, false);
  assert.equal(afterStep.entry.attemptsWithoutProgress, 0);

  // Real progress #2: recording a check also changes the marker and resets count after retries.
  QR.fireDueQuotaRetries(dir, { nowMs: T0 + 62 * MIN, wake: () => ({ id: task.id, woke: true }) });
  assert.equal(QR.readQuotaRetries(dir).counts[task.id].attemptsWithoutProgress, 1);
  T.recordCheck(dir, task.id, { at: new Date(T0 + 63 * MIN).toISOString(), head: null, diff: "clean", exit: 0 });
  const afterCheck = QR.scheduleQuotaRetry(dir, task.id, { resetAtMs: T0 + 70 * MIN, nowMs: T0 + 65 * MIN });
  assert.equal(afterCheck.scheduled, true);
  assert.equal(afterCheck.entry.attemptsWithoutProgress, 0);
});

test("cancellations: manual wake, pause, resolve, archive, and bh resilience reset clear pending retries", () => {
  const dir = project();

  // 1. Manual wake: bh task wake, bh thread wake, bh goal wake
  const tWake = T.newTask(dir, { request: "Task wake" });
  QR.scheduleQuotaRetry(dir, tWake.id, { resetAtMs: T0 + 10 * MIN, nowMs: T0 });
  assert.equal(run(["task", "wake", tWake.id], dir).code, 0);
  assert.equal(QR.readQuotaRetries(dir).pending[tWake.id], undefined);

  const thWake = T.newTask(dir, { request: "Thread wake" });
  QR.scheduleQuotaRetry(dir, thWake.id, { resetAtMs: T0 + 10 * MIN, nowMs: T0 });
  assert.equal(run(["thread", "wake", thWake.id], dir).code, 0);
  assert.equal(QR.readQuotaRetries(dir).pending[thWake.id], undefined);

  const gWake = makeGoal(dir, { state: "sleeping" });
  QR.scheduleQuotaRetry(dir, gWake.id, { resetAtMs: T0 + 10 * MIN, nowMs: T0 });
  assert.equal(run(["goal", "wake", gWake.id], dir).code, 0);
  assert.equal(QR.readQuotaRetries(dir).pending[gWake.id], undefined);

  // 2. Pause: bh task status paused, bh goal pause, bh resilience pause
  const tPause = T.newTask(dir, { request: "Task pause" });
  QR.scheduleQuotaRetry(dir, tPause.id, { resetAtMs: T0 + 10 * MIN, nowMs: T0 });
  assert.equal(run(["task", "status", tPause.id, "paused"], dir).code, 0);
  assert.equal(QR.readQuotaRetries(dir).pending[tPause.id], undefined);

  const gPause = makeGoal(dir, { state: "running" });
  QR.scheduleQuotaRetry(dir, gPause.id, { resetAtMs: T0 + 10 * MIN, nowMs: T0 });
  assert.equal(run(["goal", "pause", gPause.id], dir).code, 0);
  assert.equal(QR.readQuotaRetries(dir).pending[gPause.id], undefined);

  const rPause = T.newTask(dir, { request: "Resilience pause" });
  QR.scheduleQuotaRetry(dir, rPause.id, { resetAtMs: T0 + 10 * MIN, nowMs: T0 });
  assert.equal(run(["resilience", "pause", "--task", rPause.id], dir).code, 0);
  assert.equal(QR.readQuotaRetries(dir).pending[rPause.id], undefined);

  // 3. Resolve: bh task resolve
  const tResolve = JSON.parse(run(["task", "new", "Resolve me", "--no-git", "--json"], dir).out);
  T.recordCheck(dir, tResolve.id, { at: new Date().toISOString(), head: null, diff: "x", exit: 0 });
  QR.scheduleQuotaRetry(dir, tResolve.id, { resetAtMs: T0 + 10 * MIN, nowMs: T0 });
  const resolved = run(["task", "resolve", tResolve.id, "--summary-file", "-", "--json"], dir, { BH_ROLE: "sub", BH_THREAD: tResolve.id }, SUMMARY);
  assert.equal(resolved.code, 0, resolved.out + resolved.err);
  assert.equal(QR.readQuotaRetries(dir).pending[tResolve.id], undefined);

  // 4. Archive: bh task archive and SHIP.archiveGoal
  const tArchive = T.newTask(dir, { request: "Archive task" });
  QR.scheduleQuotaRetry(dir, tArchive.id, { resetAtMs: T0 + 10 * MIN, nowMs: T0 });
  assert.equal(run(["task", "archive", tArchive.id], dir).code, 0);
  assert.equal(QR.readQuotaRetries(dir).pending[tArchive.id], undefined);

  const gArchive = makeGoal(dir, { state: "running" });
  QR.scheduleQuotaRetry(dir, gArchive.id, { resetAtMs: T0 + 10 * MIN, nowMs: T0 });
  SHIP.archiveGoal(dir, gArchive.id, { hc: () => ({ code: 0, out: JSON.stringify({ terminals: [] }), err: "" }) });
  assert.equal(QR.readQuotaRetries(dir).pending[gArchive.id], undefined);

  // 5. Cooldown clear: bh resilience reset cancels all pending quota retries
  const tReset1 = T.newTask(dir, { request: "Reset 1" });
  const tReset2 = T.newTask(dir, { request: "Reset 2" });
  RZ.recordCooldown({ harness: "claude", model: "opus", until: new Date(Date.now() + 10 * MIN).toISOString() });
  QR.scheduleQuotaRetry(dir, tReset1.id, { resetAtMs: T0 + 10 * MIN, nowMs: T0 });
  QR.scheduleQuotaRetry(dir, tReset2.id, { resetAtMs: T0 + 20 * MIN, nowMs: T0 });
  assert.equal(run(["resilience", "reset"], dir).code, 0);
  assert.deepEqual(QR.readQuotaRetries(dir).pending, {});
});

test("agent quota hold schedules retry at earliest chain reset + 60s for task threads and skips main", () => {
  const dir = project();
  const fake = (name, resetIso) => {
    const file = join(tmp, `${name}.mjs`);
    writeFileSync(file, [
      'import { readFileSync } from "node:fs";',
      'readFileSync(0, "utf8");',
      `process.stderr.write("Usage limit reached. Try again at ${resetIso}\\n");`,
      'process.exitCode = 1;',
    ].join("\n") + "\n");
    return file;
  };

  const now = Date.now();
  const primaryReset = new Date(now + 10 * MIN).toISOString();
  const fallbackReset = new Date(now + 40 * MIN).toISOString();
  const claudeExe = fake("fake-claude-limit", primaryReset);
  const codexExe = fake("fake-codex-limit", fallbackReset);

  writeFileSync(join(DATA, "config.json"), JSON.stringify({
    agents: { access: "standard" },
    classifier: { enabled: false },
    resilience: { fallbacks: [{ harness: "codex", model: "gpt-5" }] },
  }));
  writeFileSync(join(DATA, "agents.json"), JSON.stringify({
    agents: [
      { id: "orchestrator", name: "Main", role: "main", lead: true, harness: "claude", model: "opus-1" },
      { id: "sub-orchestrator", name: "Sub", role: "sub", harness: "claude", model: "opus-1" },
    ],
    known: [
      { key: "claude", name: "Claude Code", installed: true, run: [process.execPath, claudeExe] },
      { key: "codex", name: "Codex", installed: true, run: [process.execPath, codexExe] },
    ],
  }));

  // Main thread must NOT schedule a quota retry.
  RZ.clearCooldowns();
  const mainRun = run(["agent", "orchestrator", "--mode", "lead", "--", "hello"], dir);
  assert.equal(mainRun.code, 0, mainRun.err);
  assert.deepEqual(QR.readQuotaRetries(dir).pending, {});

  // Task thread schedules at primary's earlier resetAt + 60s (NOT fallback's later resetAt).
  RZ.clearCooldowns();
  const task = T.newTask(dir, { request: "Hold task" });
  const subRun = run(["agent", "sub-orchestrator", "--mode", "sub", "--task", task.id, "--thread", task.id, "--", "work"], dir);
  assert.equal(subRun.code, 0, subRun.err);
  const entry = QR.readQuotaRetries(dir).pending[task.id];
  assert.ok(entry, "quota retry scheduled for task thread");
  const expectedPrimaryMs = Date.parse(primaryReset);
  const actualResetMs = Date.parse(entry.earliestResetAt);
  // Reset parser may truncate sub-second ms; compare within 2 seconds.
  assert.ok(Math.abs(actualResetMs - expectedPrimaryMs) <= 2000, `expected primary reset (${primaryReset}), got ${entry.earliestResetAt}`);
  assert.equal(Date.parse(entry.wakeAt) - actualResetMs, QR.QUOTA_RETRY_BUFFER_MS);
  const boardNotes = T.board(dir, task.id, { kinds: ["note"] });
  assert.ok(boardNotes.some((n) => /Auto-retry scheduled for/.test(n.text)), "held note includes scheduled auto-retry time");
  assert.ok(readFileSync(QR.quotaRetriesFile(dir), "utf8").includes(task.id));
});

test("scheduleQuotaRetry registers plain Task projects so default SCH.tick() wakes and clears them", async () => {
  rmSync(join(DATA, "projects.json"), { force: true });
  assert.deepEqual(WT.registeredProjects(), []);

  const dir = project();
  const task = T.newTask(dir, { request: "Plain task quota wake", steps: ["Step 1"] });
  assert.equal(WT.registeredProjects().some((p) => p.root === dir), false, "newTask alone does not register project");

  const sched = QR.scheduleQuotaRetry(dir, task.id, { resetAtMs: T0 + 2 * MIN, reason: "quota hit", nowMs: T0 });
  assert.equal(sched.scheduled, true);
  assert.equal(WT.registeredProjects().some((p) => p.root === dir), true, "scheduleQuotaRetry registered plain Task project");

  const hcCalls = [];
  const fakeHc = (args) => {
    hcCalls.push(args);
    if (args[0] === "ls") return { code: 0, out: JSON.stringify({ terminals: [] }), err: "" };
    if (args[0] === "run") return { code: 0, out: "t-plain-wake\n", err: "" };
    return { code: 0, out: "", err: "" };
  };

  // Call SCH.tick() WITHOUT passing `projects` so discovery relies on DATA/projects.json.
  const report = await SCH.tick({ nowMs: T0 + 4 * MIN, hc: fakeHc, polls: false, openQuestions: [] });
  assert.equal(report.errors.length, 0, JSON.stringify(report.errors));
  assert.equal(report.quotaRetries.length, 1);
  assert.equal(report.quotaRetries[0].threadId, task.id);
  assert.equal(report.quotaRetries[0].woke, true);
  assert.equal(QR.readQuotaRetries(dir).pending[task.id], undefined, "pending retry deleted after tick wake");
  assert.equal(hcCalls.some((a) => a[0] === "run"), true, "fakeHc spawned wake lead");
});

test("repeated holds after reaching the 3-retry cap deduplicate board flag warnings until progress or cancelQuotaRetry resets the streak", () => {
  const dir = project();
  const task = T.newTask(dir, { request: "Dedup cap flag", steps: ["Step 1", "Step 2"] });

  const burnThree = (baseMs) => {
    for (let i = 1; i <= 3; i++) {
      const tNow = baseMs + i * 10 * MIN;
      const sched = QR.scheduleQuotaRetry(dir, task.id, { resetAtMs: tNow + 5 * MIN, nowMs: tNow });
      assert.equal(sched.scheduled, true);
      const fired = QR.fireDueQuotaRetries(dir, { nowMs: tNow + 6 * MIN, wake: () => ({ id: task.id, woke: true }) });
      assert.equal(fired.fired.length, 1);
    }
  };

  // First 3-retry streak without progress: 4th posts one flag, 5th does not duplicate it.
  burnThree(T0);
  const fourth = QR.scheduleQuotaRetry(dir, task.id, { resetAtMs: T0 + 50 * MIN, nowMs: T0 + 45 * MIN });
  assert.deepEqual(fourth, { scheduled: false, capped: true, attemptsWithoutProgress: 3 });
  assert.equal(T.board(dir, task.id, { kinds: ["flag"] }).length, 1);

  const fifth = QR.scheduleQuotaRetry(dir, task.id, { resetAtMs: T0 + 60 * MIN, nowMs: T0 + 55 * MIN });
  assert.deepEqual(fifth, { scheduled: false, capped: true, attemptsWithoutProgress: 3 });
  assert.equal(T.board(dir, task.id, { kinds: ["flag"] }).length, 1, "5th call in same streak must not duplicate flag");

  // Progress resets streak: a later 3-retry no-progress streak posts a new flag once.
  T.updateTask(dir, task.id, (t) => T.moveStep(t, 1, "done"));
  burnThree(T0 + 100 * MIN);
  const cappedAgain = QR.scheduleQuotaRetry(dir, task.id, { resetAtMs: T0 + 150 * MIN, nowMs: T0 + 145 * MIN });
  assert.equal(cappedAgain.capped, true);
  assert.equal(T.board(dir, task.id, { kinds: ["flag"] }).length, 2, "new streak after progress posts a new flag");
  QR.scheduleQuotaRetry(dir, task.id, { resetAtMs: T0 + 160 * MIN, nowMs: T0 + 155 * MIN });
  assert.equal(T.board(dir, task.id, { kinds: ["flag"] }).length, 2, "still deduplicated within second streak");

  // cancelQuotaRetry also resets the streak and allows a fresh cap flag if hit again.
  QR.cancelQuotaRetry(dir, task.id);
  burnThree(T0 + 200 * MIN);
  const cappedThird = QR.scheduleQuotaRetry(dir, task.id, { resetAtMs: T0 + 250 * MIN, nowMs: T0 + 245 * MIN });
  assert.equal(cappedThird.capped, true);
  assert.equal(T.board(dir, task.id, { kinds: ["flag"] }).length, 3, "new streak after cancelQuotaRetry posts a new flag");
});
