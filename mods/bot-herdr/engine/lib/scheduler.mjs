// The wake scheduler: one plain-Node daemon per machine (`bh wake run`, started once as the hidden
// `bh-wake` terminal) that wakes Goals. Every 30 s it reaps lead terminals that already exited, lifts
// budget caps at local midnight, checks each Goal's circuit breakers, and wakes the Goals whose
// trigger is due (continuous, interval or event) from a cycle handover. It also writes the events
// Goals wait for (git-push, issue-new; bh check and bh ship write test-fail) and prunes them after
// seven days. A Windows-safe lock (DATA/wake.lock) keeps a second instance from starting.

import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { BH, DATA, exists, now, readJson, sh, store, withLock, writeJson } from "./core.mjs";
import * as Q from "./ask.mjs";
import * as GH from "./github.mjs";
import * as K from "./knowledge.mjs";
import * as T from "./tasks.mjs";
import * as team from "./team.mjs";
import { liveTerminals, parseHcAddress, probeTerminals } from "./thread.mjs";
import { drainShipQueue, projectHash, readyShipItems } from "./ship.mjs";
import { fireDueQuotaRetries } from "./quota-retry.mjs";
import * as WT from "./workthread.mjs";

export const WAKE_LOCK_STALE_MS = 120000;
export const TICK_MS = 30000;
export const EVENT_RETENTION_MS = 7 * 86400000;
export const WEEKLY_MAINTENANCE_MS = 7 * 86400000;
export const STALE_FACT_DAYS = 90;
export const DATA_PRUNE_DAYS = 30;
export const GIT_PUSH_EVERY_MS = 10 * 60000;
export const ISSUES_EVERY_MS = 15 * 60000;
export const WAKE_NAME = "bh-wake";

const GONE = ["finished", "exited"];
const IDLE = ["idle", "done"];
// Goals in shipping, needsYou, paused, resolved or archived are skipped: only these may wake.
const WAKEABLE = ["running", "sleeping"];
const iso = (ms) => new Date(ms).toISOString();
const gitRun = (cwd, args, opts = {}) => sh("git", args, { cwd, windowsHide: true, ...opts });

// ── Single-instance lock ─────────────────────────────────────────────────────────────────

export const wakeLockPath = () => join(DATA, "wake.lock");

/** Whether a process is alive: only ESRCH means dead (EPERM is someone else's live process). */
export function pidAlive(pid) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (e) {
    return e.code !== "ESRCH";
  }
}

/** The lock another live scheduler holds (refreshed within 2 minutes), or null. */
export function heldWakeLock({ pid = process.pid, nowMs = Date.now(), isAlive = pidAlive } = {}) {
  const held = readJson(wakeLockPath(), null);
  if (!held?.pid || held.pid === pid) return null;
  const fresh = nowMs - (Date.parse(held.updatedAt ?? "") || 0) <= WAKE_LOCK_STALE_MS;
  return fresh && isAlive(held.pid) ? held : null;
}

/** Takes DATA/wake.lock: { ok: true, lock } or { ok: false, held } while another live scheduler has it. */
export function acquireWakeLock({ pid = process.pid, nowMs = Date.now(), isAlive = pidAlive } = {}) {
  const file = wakeLockPath();
  return withLock(file, () => {
    const held = heldWakeLock({ pid, nowMs, isAlive });
    if (held) return { ok: false, held };
    const mine = readJson(file, null);
    const lock = { pid, startedAt: mine?.pid === pid ? mine.startedAt : iso(nowMs), updatedAt: iso(nowMs) };
    writeJson(file, lock);
    return { ok: true, lock };
  });
}

/** Stamps the lock's updatedAt; false when the lock is no longer this process's. */
export function refreshWakeLock({ pid = process.pid, nowMs = Date.now() } = {}) {
  const file = wakeLockPath();
  return withLock(file, () => {
    const held = readJson(file, null);
    if (held?.pid !== pid) return false;
    writeJson(file, { ...held, updatedAt: iso(nowMs) });
    return true;
  });
}

/** Removes the lock when it is this process's. */
export function releaseWakeLock({ pid = process.pid } = {}) {
  const file = wakeLockPath();
  return withLock(file, () => {
    if (readJson(file, null)?.pid !== pid) return false;
    rmSync(file, { force: true });
    return true;
  });
}

// ── Events ───────────────────────────────────────────────────────────────────────────────

const eventsDir = (root) => join(DATA, "events", projectHash(root));
const stateFile = (root) => join(eventsDir(root), "state.json");
const EVENT_FILE = /^(\d+)-.+\.json$/;

/** Writes one event (`DATA/events/<projectHash>/<ms>-<kind>.json`) and returns it with its id. */
export function writeEvent(root, kind, payload = {}, { nowMs = Date.now() } = {}) {
  const dir = eventsDir(root);
  let id = `${nowMs}-${kind}`;
  for (let n = 2; exists(join(dir, `${id}.json`)); n++) id = `${nowMs}-${kind}-${n}`;
  const event = { ...payload, kind, at: iso(nowMs), project: root };
  writeJson(join(dir, `${id}.json`), event);
  return { ...event, id, ms: nowMs };
}

/** Event files with their id and time, oldest first; unreadable ones are left out. */
function eventFiles(root) {
  const dir = eventsDir(root);
  if (!exists(dir)) return [];
  return readdirSync(dir)
    .map((name) => ({ name, m: EVENT_FILE.exec(name) }))
    .filter((x) => x.m)
    .map((x) => ({ file: join(dir, x.name), id: x.name.slice(0, -5), ms: Number(x.m[1]) }))
    .sort((a, b) => a.ms - b.ms || a.id.localeCompare(b.id));
}

/** The project's events from the last seven days, oldest first. */
export function readEvents(root, { nowMs = Date.now() } = {}) {
  return eventFiles(root)
    .filter((e) => e.ms >= nowMs - EVENT_RETENTION_MS)
    .map((e) => ({ ...(readJson(e.file, null) ?? {}), id: e.id, ms: e.ms }))
    .filter((e) => typeof e.kind === "string");
}

/** Deletes events older than seven days; returns the ids removed. */
export function pruneEvents(root, { nowMs = Date.now() } = {}) {
  const old = eventFiles(root).filter((e) => e.ms < nowMs - EVENT_RETENTION_MS);
  for (const e of old) rmSync(e.file, { force: true });
  return old.map((e) => e.id);
}

const readPollState = (root) => readJson(stateFile(root), {}) ?? {};
const savePollState = (root, patch) => withLock(stateFile(root), () => writeJson(stateFile(root), { ...readPollState(root), ...patch }));

function pruneOldFiles(dir, cutoffMs) {
  if (!exists(dir)) return [];
  const pruned = [];
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = join(dir, entry.name);
    try {
      if (statSync(file).mtimeMs < cutoffMs) {
        rmSync(file, { force: true });
        pruned.push(file);
      }
    } catch {}
  }
  return pruned;
}

/** Weekly maintenance: fold knowledge + flag >90d Facts, and prune >30d regular files in DATA/briefs and DATA/sessions. */
export function runWeeklyMaintenance(root, { nowMs = Date.now(), dataDir = DATA, intervalMs = WEEKLY_MAINTENANCE_MS, staleFactDays = STALE_FACT_DAYS, pruneDays = DATA_PRUNE_DAYS } = {}) {
  const st = readPollState(root);
  if (st.weeklyMaintenanceAt && nowMs - st.weeklyMaintenanceAt < intervalMs) {
    return { skipped: true, folded: [], flaggedStaleFacts: 0, prunedFiles: [] };
  }
  const folded = K.foldAll(root, { flagOlderThanDays: staleFactDays, nowMs });
  const cutoffMs = nowMs - pruneDays * 86400000;
  const prunedFiles = [
    ...pruneOldFiles(join(dataDir, "briefs"), cutoffMs),
    ...pruneOldFiles(join(dataDir, "sessions"), cutoffMs),
  ];
  savePollState(root, { weeklyMaintenanceAt: nowMs });
  return {
    skipped: false,
    folded,
    flaggedStaleFacts: folded.reduce((n, r) => n + (r.flaggedStaleFacts ?? 0), 0),
    prunedFiles,
  };
}

function remoteOf(root, git) {
  const names = String(git(root, ["remote"]).out ?? "").split("\n").map((x) => x.trim()).filter(Boolean);
  return names.includes("origin") ? "origin" : names[0] ?? null;
}

/** The remote main's head by `git ls-remote` (no prompt, 15 s), or null. */
function remoteHead(root, git, remote, branch) {
  const r = git(root, ["ls-remote", remote, `refs/heads/${branch}`], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 15000 });
  return r.code === 0 ? String(r.out ?? "").trim().split(/\s+/)[0] || null : null;
}

/** Every 10 min: a `git-push` event when the remote main moved since the last look (the first look only records it). */
export function pollGitPush(root, { nowMs = Date.now(), git = gitRun, intervalMs = GIT_PUSH_EVERY_MS } = {}) {
  const st = readPollState(root);
  if (st.gitPushAt && nowMs - st.gitPushAt < intervalMs) return null;
  const remote = remoteOf(root, git);
  const branch = String(git(root, ["branch", "--show-current"]).out ?? "").trim() || "main";
  const sha = remote ? remoteHead(root, git, remote, branch) : null;
  savePollState(root, { gitPushAt: nowMs, ...(sha ? { gitPushSha: sha } : {}) });
  if (!sha || !st.gitPushSha || sha === st.gitPushSha) return null;
  return writeEvent(root, "git-push", { branch, head: sha, remote, source: "ls-remote" }, { nowMs });
}

/** Every 15 min, for a GitHub repo: an `issue-new` event per open issue not seen before (the first look only records them). */
export async function pollNewIssues(root, { nowMs = Date.now(), fetchIssues = GH.fetchIssues, detectRepo = GH.detectRepo, intervalMs = ISSUES_EVERY_MS } = {}) {
  const st = readPollState(root);
  if (st.issuesAt && nowMs - st.issuesAt < intervalMs) return [];
  savePollState(root, { issuesAt: nowMs });
  try {
    detectRepo(root);
  } catch {
    return [];
  }
  const { issues = [] } = await fetchIssues(root, { state: "open" });
  const seen = Array.isArray(st.issuesSeen) ? st.issuesSeen : null;
  const numbers = issues.map((i) => Number(i.number)).filter(Number.isInteger);
  savePollState(root, { issuesSeen: [...new Set([...(seen ?? []), ...numbers])].slice(-500) });
  if (!seen) return [];
  return issues.filter((i) => !seen.includes(Number(i.number))).map((i) => writeEvent(root, "issue-new", { number: i.number, title: i.title ?? "" }, { nowMs }));
}

// ── Leads ────────────────────────────────────────────────────────────────────────────────

/** Whether a thread no longer needs its lead: a finished Task, or a Goal that is not mid-cycle. */
function threadAtRest(task) {
  const t = WT.normalizeThread(task);
  if (t.kind === "goal") return !["running", "shipping"].includes(t.goal.state);
  return t.archived || ["done", "abandoned"].includes(t.status) || t.stage === "done";
}

/** Removes the exited lead terminals whose threads are done or asleep (hc rm); returns their addresses. */
export function reapDeadLeads(root, { hc = team.hc, terminals = null } = {}) {
  const reaped = [];
  for (const term of (terminals ?? liveTerminals(hc)).filter((x) => GONE.includes(x.state) && x.labels?.["bot-herdr.role"] === "sub")) {
    const id = term.labels?.["bot-herdr.thread"];
    let task = null;
    try {
      task = id ? T.loadTask(root, id) : null;
    } catch {}
    if (!task || !threadAtRest(task)) continue;
    hc(["rm", term.address]);
    if (task.lead?.address === term.address || task.lead?.name === term.name) T.updateTask(root, id, (t) => void (t.lead = null));
    reaped.push(term.address);
  }
  return reaped;
}

/** The thread's lead terminal (labelled, or the one the record names), or null. */
function leadOf(task, terminals) {
  const lead = task.lead ?? {};
  const leadAddr = parseHcAddress(lead.address);
  const mine = (x) => (x.labels?.["bot-herdr.thread"] === task.id && x.labels?.["bot-herdr.role"] === "sub") || (leadAddr && x.address === leadAddr) || (lead.name && x.name === lead.name);
  const all = terminals.filter(mine);
  return all.find((x) => !GONE.includes(x.state)) ?? null;
}

// ── Goals ────────────────────────────────────────────────────────────────────────────────

/** The events a sleeping event-triggered Goal has not seen yet, oldest first. */
function unseenEvents(rec, events) {
  const g = rec.goal;
  if (g.trigger?.kind !== "event") return [];
  const cursor = g.eventCursor ?? { ms: Date.parse(rec.created ?? "") || 0, ids: [] };
  const kinds = Array.isArray(g.trigger.events) ? g.trigger.events : [];
  return events.filter((e) => kinds.includes(e.kind) && (e.ms > cursor.ms || (e.ms === cursor.ms && !(cursor.ids ?? []).includes(e.id))));
}

/** Why the Goal wakes now (its trigger is due), or null. */
function wakeReason(rec, lead, fresh, nowMs) {
  const g = rec.goal;
  if (g.state === "running") return lead ? null : "its lead is gone mid-cycle";
  if (lead && !IDLE.includes(lead.state)) return null; // busy or blocked: never interrupted
  if (g.trigger?.kind === "interval") return !g.nextWakeAt || nowMs >= Date.parse(g.nextWakeAt) ? `every ${g.trigger.every}` : null;
  if (g.trigger?.kind === "event") return fresh.length ? `${fresh.map((e) => e.kind).join(", ")} (${fresh.at(-1).id})` : null;
  return "continuous";
}

/** The cursor past the events this wake consumed. */
function cursorAfter(fresh) {
  const last = fresh.at(-1);
  return { ms: last.ms, ids: fresh.filter((e) => e.ms === last.ms).map((e) => e.id) };
}

/** Restores a Goal's pre-wake state if waking its lead failed. */
function restoreGoalWake(root, id, prev) {
  T.updateTask(root, id, (t) => {
    t.goal = { ...WT.normalizeThread(t).goal, ...t.goal, state: prev.state, cycle: prev.cycle, nextWakeAt: prev.nextWakeAt, reason: prev.reason };
    if (prev.eventCursor === undefined) delete t.goal.eventCursor;
    else t.goal.eventCursor = prev.eventCursor;
    t.stage = prev.stage;
  });
}

/** Wakes one Goal (cycle n+1): saves the new state before waking, restoring it on failure. */
function wakeGoal(root, rec, reason, fresh, hc) {
  const prev = {
    state: rec.goal.state,
    cycle: Number(rec.goal.cycle ?? 0),
    nextWakeAt: rec.goal.nextWakeAt ?? null,
    reason: rec.goal.reason ?? null,
    eventCursor: rec.goal.eventCursor,
    stage: rec.stage ?? rec.goal.state,
  };
  const cycle = prev.cycle + 1;
  T.updateTask(root, rec.id, (t) => {
    t.goal = { ...WT.normalizeThread(t).goal, ...t.goal, state: "running", cycle, nextWakeAt: null, reason: null, ...(fresh.length ? { eventCursor: cursorAfter(fresh) } : {}) };
    t.stage = "running";
  });
  try {
    const woke = WT.wakeThread(root, rec, { handoverKind: "cycle", message: `[wake cycle ${cycle}] ${reason}`, hc });
    return { id: rec.id, cycle, reason, woke: woke.woke };
  } catch (err) {
    restoreGoalWake(root, rec.id, prev);
    throw err;
  }
}

/** One Goal through the tick's steps: midnight reset, skip, breakers, trigger, wake. */
function considerGoal(root, task, ctx, report) {
  let rec = WT.normalizeThread(task);
  if (rec.goal.state === "budgetCap") {
    const reset = WT.maybeResetDailyBudget(root, rec, new Date(ctx.nowMs));
    if (!reset) return;
    rec = WT.normalizeThread(reset);
    report.reset.push(rec.id);
  }
  if (!WAKEABLE.includes(rec.goal.state)) return;
  const breakers = WT.checkGoalBreakers(root, rec, { now: new Date(ctx.nowMs), openQuestions: ctx.questions });
  if (!breakers.ok) return void report.tripped.push({ id: rec.id, state: breakers.state, reason: breakers.reason });
  const fresh = unseenEvents(rec, ctx.events);
  const reason = wakeReason(rec, leadOf(rec, ctx.terminals), fresh, ctx.nowMs);
  if (reason) report.woke.push(wakeGoal(root, rec, reason, fresh, ctx.hc));
}

/** Every Goal of a project that may wake: running, sleeping or budgetCap. */
const projectGoals = (root) => T.listTasks(root, { all: true }).filter(WT.isGoalThread).filter((t) => !t.archived);

async function pollEvents(root, opts, report) {
  try {
    const push = pollGitPush(root, { nowMs: opts.nowMs, git: opts.git });
    if (push) report.events.push(push.id);
    for (const e of await pollNewIssues(root, { nowMs: opts.nowMs, fetchIssues: opts.fetchIssues, detectRepo: opts.detectRepo })) report.events.push(e.id);
  } catch (e) {
    report.errors.push({ root, error: `events: ${e.message}` });
  }
}

/** One project's turn of the tick. */
async function tickProject(root, opts, report) {
  report.reaped.push(...reapDeadLeads(root, { hc: opts.hc, terminals: opts.terminals }));
  if (opts.polls) await pollEvents(root, opts, report);
  pruneEvents(root, { nowMs: opts.nowMs });
  try {
    const maint = runWeeklyMaintenance(root, { nowMs: opts.nowMs, dataDir: opts.dataDir ?? DATA });
    if (!maint.skipped) report.maintenance.push({ root, ...maint });
  } catch (e) {
    report.errors.push({ root, error: `maintenance: ${e.message}` });
  }
  if (!opts.skipShip && readyShipItems(root).length > 0) {
    try {
      report.ship.push({ root, ...drainShipQueue(root, { hc: opts.hc, ...opts.shipOpts }) });
    } catch (e) {
      report.errors.push({ root, error: `ship: ${e.message}` });
    }
  }
  const retries = fireDueQuotaRetries(root, { nowMs: opts.nowMs, hc: opts.hc, openQuestions: opts.questions });
  report.quotaRetries.push(...retries.fired);
  report.errors.push(...retries.errors);
  const retriedIds = new Set(retries.fired.map((r) => r.threadId));
  const ctx = { ...opts, events: readEvents(root, { nowMs: opts.nowMs }) };
  for (const task of projectGoals(root)) {
    if (retriedIds.has(task.id)) continue;
    try {
      considerGoal(root, task, ctx, report);
    } catch (e) {
      report.errors.push({ root, id: task.id, error: e.message });
    }
  }
}

/**
 * One 30-second tick over every registered project (DATA/projects.json). `hc`, `git`,
 * `fetchIssues`, `detectRepo` and `openQuestions` stand in for the real ones in tests; `polls: false`
 * skips the git-push and issue pollers.
 */
export async function tick({ nowMs = Date.now(), hc = team.hc, git = gitRun, fetchIssues = GH.fetchIssues, detectRepo = GH.detectRepo, openQuestions = null, projects = null, polls = true, dataDir = DATA, skipShip = false, shipOpts = {} } = {}) {
  const report = { at: iso(nowMs), reaped: [], reset: [], tripped: [], woke: [], quotaRetries: [], events: [], maintenance: [], ship: [], errors: [] };
  const probe = probeTerminals(hc);
  if (!probe.ok) {
    report.errors.push({ root: null, error: `hc ls failed (lead status unknown): ${probe.error}` });
    return report;
  }
  const opts = { nowMs, hc, git, fetchIssues, detectRepo, polls, dataDir, skipShip, shipOpts, terminals: probe.terminals, questions: openQuestions ?? Q.openQuestions() };
  for (const { root } of projects ?? WT.registeredProjects()) {
    if (!exists(store(root, "tasks"))) continue;
    try {
      await tickProject(root, opts, report);
    } catch (e) {
      report.errors.push({ root, error: e.message });
    }
  }
  return report;
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `bh wake run`: takes the lock (a second instance returns at once, { ok: true, skipped }), then
 * ticks every 30 s until the lock is no longer its own; `once` runs one tick. The lock is released on the way out.
 */
export async function runScheduler({ once = false, pid = process.pid, clock = () => Date.now(), isAlive = pidAlive, sleep = sleepMs, tickMs = TICK_MS, onTick = null, ...rest } = {}) {
  const got = acquireWakeLock({ pid, nowMs: clock(), isAlive });
  if (!got.ok) return { ok: true, skipped: `another wake scheduler (pid ${got.held.pid}) is running`, ticks: 0 };
  let ticks = 0;
  try {
    while (refreshWakeLock({ pid, nowMs: clock() })) {
      const report = await tick({ ...rest, nowMs: clock() });
      ticks++;
      onTick?.(report);
      if (once) return { ok: true, ticks, report };
      await sleep(tickMs);
    }
    return { ok: true, ticks, lost: true };
  } finally {
    releaseWakeLock({ pid });
  }
}

/**
 * `bh wake start`: starts the hidden `bh-wake` terminal (hc run --bg, labelled bot-herdr.role=wake)
 * unless one is live or a live scheduler holds the lock. Idempotent.
 */
export function startWakeDaemon({ hc = team.hc, nowMs = Date.now(), isAlive = pidAlive } = {}) {
  const terminals = liveTerminals(hc);
  const live = terminals.find((x) => !GONE.includes(x.state) && (x.labels?.["bot-herdr.role"] === "wake" || x.name === WAKE_NAME));
  if (live) return { started: false, reason: "running", address: live.address };
  const held = heldWakeLock({ pid: -1, nowMs, isAlive });
  if (held) return { started: false, reason: "locked", pid: held.pid };
  for (const old of terminals.filter((x) => x.name === WAKE_NAME)) hc(["rm", old.address]);
  const r = hc(["run", "--bg", "--name", WAKE_NAME, "--", process.execPath, BH, "wake", "run"]);
  if (r.code !== 0) throw new Error(`hc run failed: ${(r.err || r.out).trim()}`);
  const address = String(r.out ?? "").trim().split("\n").pop().trim() || null;
  hc(["label", address || WAKE_NAME, "bot-herdr.role=wake"]);
  return { started: true, address, at: now() };
}
