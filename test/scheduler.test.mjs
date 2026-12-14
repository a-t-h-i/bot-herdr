// Phase 3.5: the plain-Node wake scheduler. One instance per machine (DATA/wake.lock, stale only when
// its pid is dead or it went 2 minutes without a refresh); a 30 s tick reaps exited leads, lifts budget
// caps at midnight, checks breakers and wakes Goals whose trigger is due; event writers keep 7 days.
// Everything runs on a fake clock with an in-process hc stand-in.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-wake-"));
const APP = join(tmp, "app");
const DATA = join(APP, "data", "bot-herdr");
mkdirSync(DATA, { recursive: true });
process.env.BH_APP_HOME = APP;
writeFileSync(join(DATA, "config.json"), JSON.stringify({ agents: { access: "standard" }, classifier: { enabled: false } }));

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));
const SCH = await lib("lib/scheduler.mjs");
const K = await lib("lib/knowledge.mjs");
const QR = await lib("lib/quota-retry.mjs");
const SHIP = await lib("lib/ship.mjs");
const T = await lib("lib/tasks.mjs");
const TH = await lib("lib/thread.mjs");
const WT = await lib("lib/workthread.mjs");

const STAND = join(tmp, "fake-hc.mjs");
writeFileSync(STAND, 'if (process.argv[2] === "ls") process.stdout.write(JSON.stringify({ terminals: [] }));\n');
const CLEAN = { BH_TASK: "", BH_AGENT: "", BH_PARENT: "", BH_STEP: "", BH_ROLE: "", BH_THREAD: "", BH_SPAWN_DEPTH: "", HC_TERMINAL_ID: "" };
const run = (args, cwd, extra = {}) => {
  const r = spawnSync(process.execPath, [BH, ...args], { cwd, encoding: "utf8", timeout: 60000, env: { ...process.env, ...CLEAN, BH_APP_HOME: APP, BH_HC: STAND, BH_NO_BG_PROBE: "1", ...extra } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
const gitOut = (cwd, ...args) => String(git(cwd, ...args).stdout ?? "").trim();

const T0 = Date.parse("2026-12-08T10:00:00.000Z");
const MIN = 60000;

/** An hc stand-in: records calls; `ls` lists `terminals`; `run` starts a lead at t-lead. */
function fakeHc(terminals = []) {
  const calls = [];
  const hc = (args) => {
    calls.push(args);
    if (args[0] === "ls") return { code: 0, out: JSON.stringify({ terminals }), err: "" };
    return { code: 0, out: args[0] === "run" ? "t-lead\n" : "", err: "" };
  };
  return { hc, calls, runs: () => calls.filter((c) => c[0] === "run") };
}

function project() {
  const dir = mkdtempSync(join(tmp, "proj-"));
  mkdirSync(join(dir, ".bot-herdr"), { recursive: true });
  return dir;
}

/** A Goal with `goal` fields on top of the defaults (state sleeping unless given). */
function goal(dir, fields = {}, goalOpts = {}) {
  const g = WT.createThread(dir, { kind: "goal", title: "Keep it green", goalOpts });
  return T.updateTask(dir, g.id, (t) => {
    Object.assign(t.goal, { state: "sleeping", ...fields });
    t.stage = t.goal.state;
    return t;
  });
}

const tick = (dir, hc, nowMs, extra = {}) => SCH.tick({ nowMs, hc, projects: [{ root: dir }], polls: false, openQuestions: [], ...extra });
const goalOf = (dir, id) => T.loadTask(dir, id).goal;
const lockFile = () => join(DATA, "wake.lock");

test("the wake lock: one holder; a second live instance is refused; stale only when the pid is dead or 2 minutes old", () => {
  const alive = () => true;
  const first = SCH.acquireWakeLock({ pid: 101, nowMs: T0, isAlive: alive });
  assert.equal(first.ok, true);
  assert.deepEqual(Object.keys(first.lock).sort(), ["pid", "startedAt", "updatedAt"]);
  assert.equal(SCH.acquireWakeLock({ pid: 202, nowMs: T0 + MIN, isAlive: alive }).ok, false);
  assert.equal(SCH.refreshWakeLock({ pid: 101, nowMs: T0 + MIN }), true);
  assert.equal(SCH.refreshWakeLock({ pid: 202, nowMs: T0 + MIN }), false);
  // Refreshed at T0+1m: still fresh at T0+3m, stale after T0+3m.
  assert.equal(SCH.acquireWakeLock({ pid: 202, nowMs: T0 + 3 * MIN, isAlive: alive }).ok, false);
  assert.equal(SCH.acquireWakeLock({ pid: 202, nowMs: T0 + 3 * MIN + 1, isAlive: alive }).ok, true);
  // A dead pid frees it at once.
  assert.equal(SCH.acquireWakeLock({ pid: 303, nowMs: T0 + 3 * MIN + 2, isAlive: (pid) => pid !== 202 }).ok, true);
  assert.equal(SCH.releaseWakeLock({ pid: 202 }), false);
  assert.equal(SCH.releaseWakeLock({ pid: 303 }), true);
  assert.equal(existsSync(lockFile()), false);
  // Only ESRCH is dead: this process is alive, a huge pid is not.
  assert.equal(SCH.pidAlive(process.pid), true);
  assert.equal(SCH.pidAlive(2 ** 30), false);
});

test("runScheduler: a second instance returns at once; --once ticks and releases the lock", async () => {
  writeFileSync(lockFile(), JSON.stringify({ pid: 999, startedAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString() }));
  const skipped = await SCH.runScheduler({ once: true, pid: 1, clock: () => T0 + MIN, isAlive: () => true, hc: fakeHc().hc, projects: [], polls: false, openQuestions: [] });
  assert.equal(skipped.ticks, 0);
  assert.match(skipped.skipped, /pid 999/);
  const ran = await SCH.runScheduler({ once: true, pid: 1, clock: () => T0 + 5 * MIN, isAlive: () => true, hc: fakeHc().hc, projects: [], polls: false, openQuestions: [] });
  assert.equal(ran.ticks, 1);
  assert.equal(existsSync(lockFile()), false);
  // A loop stops when its lock is taken over.
  let ticks = 0;
  const lost = await SCH.runScheduler({ pid: 2, clock: () => T0, isAlive: () => true, hc: fakeHc().hc, projects: [], polls: false, openQuestions: [], sleep: async () => writeFileSync(lockFile(), JSON.stringify({ pid: 3, updatedAt: new Date(T0).toISOString() })), onTick: () => ticks++ });
  assert.equal(lost.lost, true);
  assert.equal(ticks, 1);
  SCH.releaseWakeLock({ pid: 3 });
});

test("bh wake run: a second instance exits 0 at once; --once runs one tick and frees the lock", () => {
  const dir = project();
  writeFileSync(lockFile(), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }));
  const second = run(["wake", "run", "--once"], dir);
  assert.equal(second.code, 0, second.err);
  assert.match(second.out, /Not started: another wake scheduler/);
  SCH.releaseWakeLock({ pid: process.pid });
  const once = run(["wake", "run", "--once", "--json"], dir);
  assert.equal(once.code, 0, once.err);
  assert.equal(JSON.parse(once.out).ticks, 1);
  assert.equal(existsSync(lockFile()), false);
});

test("continuous: a sleeping Goal with no lead wakes into cycle n+1 from a cycle handover; a busy lead is left alone", async () => {
  const dir = project();
  const g = goal(dir, { cycle: 2 });
  const { hc, runs } = fakeHc();
  const report = await tick(dir, hc, T0);
  assert.deepEqual(report.woke.map((w) => [w.id, w.cycle]), [[g.id, 3]]);
  assert.equal(runs().length, 1);
  const prompt = runs()[0].at(-1);
  assert.match(prompt, /\[wake cycle 3\] continuous/);
  assert.match(prompt, /cycle/i);
  assert.equal(goalOf(dir, g.id).state, "running");
  assert.equal(goalOf(dir, g.id).cycle, 3);
  // Running with a live lead: nothing more.
  const busy = fakeHc([{ address: "t-lead", name: "x", state: "working", labels: { "bot-herdr.thread": g.id, "bot-herdr.role": "sub" } }]);
  assert.equal((await tick(dir, busy.hc, T0 + MIN)).woke.length, 0);
  // Sleeping with a working lead: not interrupted.
  T.updateTask(dir, g.id, (t) => void (t.goal.state = "sleeping"));
  assert.equal((await tick(dir, busy.hc, T0 + 2 * MIN)).woke.length, 0);
});

test("interval: wakes only once nextWakeAt has passed (or when it is unset while sleeping)", async () => {
  const dir = project();
  const g = goal(dir, { nextWakeAt: new Date(T0 + 30 * MIN).toISOString() }, { every: "30m" });
  const { hc } = fakeHc();
  assert.equal((await tick(dir, hc, T0 + 29 * MIN)).woke.length, 0);
  const due = await tick(dir, hc, T0 + 30 * MIN);
  assert.equal(due.woke[0].id, g.id);
  assert.match(due.woke[0].reason, /every 30m/);
  const unset = goal(dir, { nextWakeAt: null }, { every: "2h" });
  // The first Goal's lead now runs (mid-cycle): only the unset one wakes.
  const led = fakeHc([{ address: "t-lead", name: "lead", state: "working", labels: { "bot-herdr.thread": g.id, "bot-herdr.role": "sub" } }]);
  assert.deepEqual((await tick(dir, led.hc, T0 + 31 * MIN)).woke.map((w) => w.id), [unset.id]);
});

test("event: each matching event wakes the Goal once; other kinds and events before the Goal never do", async () => {
  const dir = project();
  SCH.writeEvent(dir, "git-push", { head: "old" }, { nowMs: Date.now() - 10 * MIN });
  const g = goal(dir, {}, { on: "git-push,test-fail" });
  const { hc, runs } = fakeHc();
  const now = Date.now();
  assert.equal((await tick(dir, hc, now)).woke.length, 0);
  SCH.writeEvent(dir, "issue-new", { number: 1 }, { nowMs: now + 1000 });
  assert.equal((await tick(dir, hc, now + 2000)).woke.length, 0);
  const ev = SCH.writeEvent(dir, "test-fail", { source: "bh check" }, { nowMs: now + 3000 });
  const woke = await tick(dir, hc, now + 4000);
  assert.equal(woke.woke.length, 1);
  assert.match(runs()[0].at(-1), /\[wake cycle 1\] test-fail/);
  assert.deepEqual(goalOf(dir, g.id).eventCursor, { ms: ev.ms, ids: [ev.id] });
  T.updateTask(dir, g.id, (t) => void (t.goal.state = "sleeping"));
  assert.equal((await tick(dir, hc, now + 5000)).woke.length, 0);
});

test("Goals in shipping, needsYou, paused, resolved or archived are never woken", async () => {
  const dir = project();
  for (const state of ["shipping", "needsYou", "paused", "resolved", "archived"]) goal(dir, { state });
  const { hc, runs } = fakeHc();
  const report = await tick(dir, hc, T0);
  assert.equal(report.woke.length, 0);
  assert.equal(runs().length, 0);
});

test("a budgetCap Goal lifts at local midnight (then wakes); the same day it stays capped", async () => {
  const dir = project();
  const today = new Date(2026, 11, 8, 23, 0);
  const g = goal(dir, { state: "budgetCap", budgetCapDate: WT.localYYYYMMDD(today) }, { maxDailyUsd: 1 });
  T.recordUsage(dir, g.id, { at: today.toISOString(), agent: "lead", thread: g.id, costUsd: 2 });
  const { hc } = fakeHc();
  const same = await tick(dir, hc, today.getTime());
  assert.equal(same.woke.length, 0);
  assert.equal(goalOf(dir, g.id).state, "budgetCap");
  const next = new Date(2026, 11, 9, 0, 5);
  const after = await tick(dir, hc, next.getTime());
  assert.deepEqual(after.reset, [g.id]);
  assert.deepEqual(after.woke.map((w) => w.id), [g.id]);
});

test("breakers trip before a wake: the state is saved and no lead starts", async () => {
  const dir = project();
  const g = goal(dir, { consecutiveFailures: 3 });
  const asked = goal(dir);
  const { hc, runs } = fakeHc();
  const report = await tick(dir, hc, T0, { openQuestions: [{ id: "q1", thread: asked.id }] });
  assert.deepEqual(report.tripped.map((t) => [t.id, t.state]).sort(), [[asked.id, "needsYou"], [g.id, "paused"]].sort());
  assert.equal(runs().length, 0);
  assert.equal(goalOf(dir, g.id).state, "paused");
  assert.equal(goalOf(dir, g.id).breaker, true);
});

test("reaps exited lead terminals whose Goal sleeps or thread finished; live or mid-cycle ones stay", () => {
  const dir = project();
  const asleep = goal(dir, { state: "sleeping" });
  const mid = goal(dir, { state: "running" });
  const term = (address, thread, state) => ({ address, name: address, state, labels: { "bot-herdr.thread": thread, "bot-herdr.role": "sub" } });
  T.updateTask(dir, asleep.id, (t) => void (t.lead = { name: "a", address: "t-a" }));
  const { hc, calls } = fakeHc();
  const reaped = SCH.reapDeadLeads(dir, { hc, terminals: [term("t-a", asleep.id, "exited"), term("t-b", mid.id, "exited"), term("t-c", asleep.id, "idle")] });
  assert.deepEqual(reaped, ["t-a"]);
  assert.deepEqual(calls.filter((c) => c[0] === "rm"), [["rm", "t-a"]]);
  assert.equal(T.loadTask(dir, asleep.id).lead, null);
});

test("events: kept 7 days then pruned; state.json is never an event", () => {
  const dir = project();
  const old = SCH.writeEvent(dir, "git-push", {}, { nowMs: T0 - 8 * 86400000 });
  const fresh = SCH.writeEvent(dir, "git-push", {}, { nowMs: T0 - 86400000 });
  const twin = SCH.writeEvent(dir, "git-push", {}, { nowMs: T0 - 86400000 });
  assert.notEqual(twin.id, fresh.id);
  writeFileSync(join(DATA, "events", SHIP.projectHash(dir), "state.json"), "{}");
  assert.deepEqual(SCH.readEvents(dir, { nowMs: T0 }).map((e) => e.id), [fresh.id, twin.id]);
  assert.deepEqual(SCH.pruneEvents(dir, { nowMs: T0 }), [old.id]);
  const left = readdirSync(join(DATA, "events", SHIP.projectHash(dir)));
  assert.equal(left.includes(`${old.id}.json`), false);
  assert.equal(left.includes("state.json"), true);
});

test("git-push poller: ls-remote every 10 min without prompts; an event only when the remote main moved", () => {
  const dir = project();
  let sha = "aaa";
  const seen = [];
  const fakeGit = (cwd, args, opts = {}) => {
    seen.push({ args, opts });
    if (args[0] === "remote") return { code: 0, out: "origin\n" };
    if (args[0] === "branch") return { code: 0, out: "main\n" };
    return { code: 0, out: `${sha}\trefs/heads/main\n` };
  };
  assert.equal(SCH.pollGitPush(dir, { nowMs: T0, git: fakeGit }), null);
  const ls = seen.find((s) => s.args[0] === "ls-remote");
  assert.deepEqual(ls.args, ["ls-remote", "origin", "refs/heads/main"]);
  assert.equal(ls.opts.env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(ls.opts.timeout, 15000);
  sha = "bbb";
  assert.equal(SCH.pollGitPush(dir, { nowMs: T0 + 5 * MIN, git: fakeGit }), null);
  const ev = SCH.pollGitPush(dir, { nowMs: T0 + 10 * MIN, git: fakeGit });
  assert.equal(ev.kind, "git-push");
  assert.equal(ev.head, "bbb");
  assert.equal(SCH.pollGitPush(dir, { nowMs: T0 + 20 * MIN, git: fakeGit }), null);
});

test("issue-new poller: every 15 min for a GitHub repo; the first look records, later new issues are events", async () => {
  const dir = project();
  let issues = [{ number: 1, title: "one" }];
  const fetchIssues = async () => ({ issues });
  const detectRepo = () => ({ full: "acme/widget" });
  assert.deepEqual(await SCH.pollNewIssues(dir, { nowMs: T0, fetchIssues, detectRepo }), []);
  issues = [...issues, { number: 2, title: "two" }];
  assert.deepEqual(await SCH.pollNewIssues(dir, { nowMs: T0 + 10 * MIN, fetchIssues, detectRepo }), []);
  const made = await SCH.pollNewIssues(dir, { nowMs: T0 + 15 * MIN, fetchIssues, detectRepo });
  assert.deepEqual(made.map((e) => [e.kind, e.number]), [["issue-new", 2]]);
  const none = await SCH.pollNewIssues(project(), { nowMs: T0, fetchIssues, detectRepo: () => { throw new Error("no repo"); } });
  assert.deepEqual(none, []);
});

test("a failing post-merge check in bh ship writes a test-fail event", () => {
  const dir = mkdtempSync(join(tmp, "repo-"));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "one\n");
  writeFileSync(join(dir, ".gitignore"), "/.bot-herdr/\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  const task = JSON.parse(run(["task", "new", "Change a", "--worktree", "--json"], dir).out);
  writeFileSync(join(task.git.path, "a.txt"), "two\n");
  git(task.git.path, "commit", "-qam", "change a");
  T.updateTask(dir, task.id, (t) => T.setStatus(t, "resolved"));
  writeFileSync(join(dir, ".bot-herdr", "tasks", task.id, "resolution.json"), JSON.stringify({ thread: task.id, head: gitOut(task.git.path, "rev-parse", "HEAD"), branch: task.git.branch, noGit: false }));
  SHIP.enqueueShip(dir, { thread: task.id });
  const r = SHIP.shipThread(dir, task.id, { hc: fakeHc().hc, runCheck: () => ({ exit: 1, out: "1 failed" }), push: false });
  assert.equal(r.ok, false);
  const events = SCH.readEvents(dir).filter((e) => e.kind === "test-fail");
  assert.equal(events.length, 1);
  assert.equal(events[0].source, "bh ship");
  assert.equal(events[0].thread, task.id);
});

test("bh wake start is idempotent: it starts bh-wake once, labelled role=wake; a live one or a held lock stops it", () => {
  const first = fakeHc();
  const started = SCH.startWakeDaemon({ hc: first.hc, nowMs: T0 });
  assert.equal(started.started, true);
  const runCall = first.runs()[0];
  assert.deepEqual(runCall.slice(0, 4), ["run", "--bg", "--name", "bh-wake"]);
  assert.deepEqual(runCall.slice(-3), [BH, "wake", "run"]);
  assert.deepEqual(first.calls.find((c) => c[0] === "label"), ["label", "t-lead", "bot-herdr.role=wake"]);
  const live = fakeHc([{ address: "t9", name: "bh-wake", state: "idle", labels: { "bot-herdr.role": "wake" } }]);
  assert.equal(SCH.startWakeDaemon({ hc: live.hc, nowMs: T0 }).reason, "running");
  assert.equal(live.runs().length, 0);
  writeFileSync(lockFile(), JSON.stringify({ pid: 4242, updatedAt: new Date(T0).toISOString() }));
  const locked = fakeHc();
  assert.equal(SCH.startWakeDaemon({ hc: locked.hc, nowMs: T0 + MIN, isAlive: () => true }).reason, "locked");
  assert.equal(locked.runs().length, 0);
  SCH.releaseWakeLock({ pid: 4242 });
});

test("an exited lead terminal is treated as dead by wakeThread and mid-cycle scheduler recovery", async () => {
  const dir = project();
  const g = goal(dir, { state: "running", cycle: 1 });
  const exited = [{ address: "t-dead", name: TH.leadName(g.id), state: "exited", labels: { "bot-herdr.thread": g.id, "bot-herdr.role": "sub" } }];
  T.updateTask(dir, g.id, (t) => void (t.lead = { name: TH.leadName(g.id), address: "t-dead" }));
  const direct = fakeHc(exited);
  const woke = TH.wakeThread(dir, g.id, { message: "[wake cycle 2] recover", kind: "cycle", hc: direct.hc });
  assert.equal(woke.woke, true);
  assert.equal(direct.runs().length, 1);
  assert.equal(direct.calls.some((c) => c[0] === "send"), false, "never hc send to an exited lead");
  const sched = fakeHc(exited);
  const report = await tick(dir, sched.hc, T0);
  assert.deepEqual(report.woke.map((w) => [w.id, w.cycle]), [[g.id, 2]]);
  assert.equal(sched.runs().length, 1);
  assert.equal(sched.calls.some((c) => c[0] === "send"), false);
});

test("quota-reset auto-retry via scheduler.tick: fires once from handover, deletes entry, and skips stale threads", async () => {
  const dir = project();
  const task = T.newTask(dir, { request: "Resume after quota", steps: ["One"] });
  const runningGoal = goal(dir, { state: "running", cycle: 1 });
  const pausedTask = T.newTask(dir, { request: "Paused" });
  T.updateTask(dir, pausedTask.id, (t) => T.setStatus(t, "paused"));
  const doneTask = T.newTask(dir, { request: "Done" });
  T.updateTask(dir, doneTask.id, (t) => T.setStatus(t, "done"));
  const archivedTask = T.newTask(dir, { request: "Archived" });
  T.updateTask(dir, archivedTask.id, (t) => void (t.archived = true));
  const breakerGoal = goal(dir, { state: "running", cycle: 1 });

  for (const id of [task.id, runningGoal.id, pausedTask.id, doneTask.id, archivedTask.id, breakerGoal.id]) {
    QR.scheduleQuotaRetry(dir, id, { resetAtMs: T0 + 5 * MIN, nowMs: T0 });
  }

  // Before wakeAt (T0 + 6m): nothing fires and entries stay pending.
  const before = fakeHc();
  const early = await tick(dir, before.hc, T0 + 5 * MIN, { openQuestions: [{ id: "q1", thread: breakerGoal.id }] });
  assert.equal(early.quotaRetries.length, 0);
  assert.ok(QR.readQuotaRetries(dir).pending[task.id]);

  // At wakeAt (T0 + 6m): fires due eligible retries once via handover and deletes all due entries.
  const dueHc = fakeHc();
  const due = await tick(dir, dueHc.hc, T0 + 6 * MIN, { openQuestions: [{ id: "q1", thread: breakerGoal.id }] });
  assert.deepEqual(due.quotaRetries.map((r) => r.threadId).sort(), [runningGoal.id, task.id].sort());
  assert.equal(due.woke.length, 0, "Goal woken by quota retry is not double-woken by considerGoal in the same tick");
  assert.equal(dueHc.runs().length, 2);
  for (const runCall of dueHc.runs()) {
    assert.match(runCall.at(-1), /\[quota-retry\] Quota cooldown elapsed; continue from handover\./);
  }
  assert.deepEqual(QR.readQuotaRetries(dir).pending, {}, "fired and skipped entries are deleted immediately");

  // Second tick 30s later must not refire.
  const afterHc = fakeHc([{ address: "t-lead", name: TH.leadName(runningGoal.id), state: "working", labels: { "bot-herdr.thread": runningGoal.id, "bot-herdr.role": "sub" } }]);
  const second = await tick(dir, afterHc.hc, T0 + 6 * MIN + 30_000, { openQuestions: [{ id: "q1", thread: breakerGoal.id }] });
  assert.equal(second.quotaRetries.length, 0);
  assert.equal(afterHc.runs().length, 0);
});

test("runWeeklyMaintenance: folds & flags >90d Facts, prunes >30d briefs/sessions keeping fresh files, and throttles to 7 days", () => {
  const dir = project();
  const dataDir = mkdtempSync(join(tmp, "maint-data-"));
  const briefsDir = join(dataDir, "briefs");
  const sessionsDir = join(dataDir, "sessions");
  const subDir = join(sessionsDir, "compact-pending");
  mkdirSync(briefsDir, { recursive: true });
  mkdirSync(subDir, { recursive: true });

  const oldBrief = join(briefsDir, "old.txt");
  const freshBrief = join(briefsDir, "fresh.txt");
  const oldSession = join(sessionsDir, "old.json");
  const freshSession = join(sessionsDir, "fresh.json");
  const nestedFile = join(subDir, "marker.json");
  for (const f of [oldBrief, freshBrief, oldSession, freshSession, nestedFile]) writeFileSync(f, "x");

  const nowMs = Date.parse("2026-12-14T00:00:00Z");
  const oldDate = new Date(nowMs - 31 * 86400000);
  const freshDate = new Date(nowMs - 5 * 86400000);
  utimesSync(oldBrief, oldDate, oldDate);
  utimesSync(oldSession, oldDate, oldDate);
  utimesSync(nestedFile, oldDate, oldDate);
  utimesSync(freshBrief, freshDate, freshDate);
  utimesSync(freshSession, freshDate, freshDate);

  K.write(dir, "dev", [
    "# dev: what I know",
    "",
    "## Facts",
    "- Duplicate entry (source: a.mjs) [2026-12-01]",
    "- Duplicate entry (source: a.mjs) [2026-12-01]",
    "- Ancient fact (source: b.mjs) [2026-01-01]",
    "- Recent fact (source: c.mjs) [2026-12-01]",
    "",
  ].join("\n"));

  const first = SCH.runWeeklyMaintenance(dir, { nowMs, dataDir });
  assert.equal(first.skipped, false);
  assert.equal(first.flaggedStaleFacts, 1);
  assert.deepEqual(first.prunedFiles.sort(), [oldBrief, oldSession].sort());
  assert.equal(existsSync(oldBrief), false);
  assert.equal(existsSync(oldSession), false);
  assert.equal(existsSync(freshBrief), true);
  assert.equal(existsSync(freshSession), true);
  assert.equal(existsSync(nestedFile), true, "subdirectories are never pruned");

  const md = K.read(dir, "dev");
  assert.equal((md.match(/Duplicate entry/g) ?? []).length, 1);
  assert.match(md, /Ancient fact \(source: b\.mjs\) \[2026-01-01\] \[stale >90d\]/);
  assert.match(md, /Recent fact \(source: c\.mjs\) \[2026-12-01\]$/m);

  // Within 7 days: throttled / skipped.
  const withinWeek = SCH.runWeeklyMaintenance(dir, { nowMs: nowMs + 6 * 86400000, dataDir });
  assert.equal(withinWeek.skipped, true);
  assert.equal(withinWeek.flaggedStaleFacts, 0);
  assert.deepEqual(withinWeek.prunedFiles, []);

  // After 7 days: runs again.
  const nextWeek = SCH.runWeeklyMaintenance(dir, { nowMs: nowMs + 7 * 86400000, dataDir });
  assert.equal(nextWeek.skipped, false);
});
