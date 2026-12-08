// The unified WorkThread: one record shape for Tasks and Goals, still stored as
// .bot-herdr/tasks/<id>/task.json. `kind` is "task" or "goal" (a legacy `mode: "goal"` reads as a
// finite Goal with one milestone); `stage` is a Task's planning → running → review → shipping →
// done, and a Goal's `goal.state`. Reading never rewrites a record: normalizeThread returns a copy
// with every default filled, so older records keep working unchanged on disk.

import { join } from "node:path";
import { DATA, exists, now, readJson, store, withLock, writeJson } from "./core.mjs";
import { canonicalProjectDir } from "./ask.mjs";
import * as T from "./tasks.mjs";
import * as P from "./plans.mjs";
import * as team from "./team.mjs";
import * as TH from "./thread.mjs";

export const THREAD_ID_RE = /^[tg]-\d{8}-\w+$/;
export const TASK_STAGES = ["planning", "running", "review", "shipping", "done"];
export const GOAL_STATES = ["running", "sleeping", "shipping", "needsYou", "budgetCap", "paused", "resolved", "archived"];
export const MILESTONE_STATES = ["pending", "active", "shipping", "shipped", "skipped"];
export const TRIGGER_EVENTS = ["git-push", "test-fail", "issue-new"];
export const LEGACY_MILESTONE = "Pass all DONE criteria";

const asList = (value) => (Array.isArray(value) ? value : []);

/**
 * Whether a record is a Goal: its `kind`, or the legacy `mode` (G.initGoal and older code set only
 * `mode: "goal"` on a record made as a task); never the id prefix.
 */
export function isGoalThread(rec) {
  if (!rec || typeof rec !== "object") return false;
  return rec.kind === "goal" || rec.mode === "goal";
}

/** `30m`, `2h`, `1d` (or `45s`) in milliseconds; null when it is not one. */
export function parseDurationMs(spec) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([smhd])\s*$/i.exec(String(spec ?? ""));
  if (!m) return null;
  const unit = { s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2].toLowerCase()];
  const ms = Number(m[1]) * unit;
  return ms > 0 ? ms : null;
}

/** `Title :: done when` as a milestone (numbered `n`); the done-when part is optional. */
export function parseMilestone(spec, n) {
  const [title, ...rest] = String(spec ?? "").split("::");
  const name = title.trim();
  if (!name) throw new Error(`A milestone needs a title: "<title> :: <done when>".`);
  return { n, title: name, status: "pending", doneWhen: rest.join("::").trim(), shippedAt: null };
}

/** The trigger a Goal wakes on: every interval, continuously, or on events. */
function triggerOf({ every = null, on = null } = {}) {
  if (on) {
    const events = String(on).split(",").map((e) => e.trim()).filter(Boolean);
    const bad = events.filter((e) => !TRIGGER_EVENTS.includes(e));
    if (!events.length || bad.length) throw new Error(`--on takes ${TRIGGER_EVENTS.join(", ")}${bad.length ? `; not ${bad.join(", ")}` : ""}.`);
    return { kind: "event", every: null, events };
  }
  if (every) {
    if (!parseDurationMs(every)) throw new Error(`--every takes a duration like 30m, 2h or 1d, not ${every}.`);
    return { kind: "interval", every: String(every).trim(), events: [] };
  }
  // --continuous, or no trigger given: the Goal runs its next cycle as soon as the last one ends.
  return { kind: "continuous", every: null, events: [] };
}

const numberOr = (value, fallback) => (value === undefined || value === null || value === "" || !Number.isFinite(Number(value)) ? fallback : Number(value));

/** A new Goal object with the spec's defaults; `opts` overrides (milestones as "title :: doneWhen" strings). */
export function defaultGoal(opts = {}) {
  const type = opts.type === "perpetual" ? "perpetual" : "finite";
  const milestones = asList(opts.milestones).map((m, i) => (typeof m === "string" ? parseMilestone(m, i + 1) : { ...m, n: i + 1 }));
  if (milestones.length && !milestones.some((m) => m.status === "active")) milestones[0].status = "active";
  return {
    type,
    objective: String(opts.objective ?? "").trim(),
    milestones,
    trigger: triggerOf(opts),
    limits: {
      maxDailyUsd: numberOr(opts.maxDailyUsd, 5),
      maxSpendUsd: numberOr(opts.maxSpendUsd, type === "perpetual" ? 0 : 15),
      maxConsecutiveFailures: numberOr(opts.maxFailures, 3),
      pauseOnAmbiguity: opts.pauseOnAmbiguity !== false,
    },
    state: "running",
    reason: null,
    budgetCapDate: null,
    nextWakeAt: null,
    cycle: 0,
    consecutiveFailures: 0,
    verify: null,
    lastCycle: null,
  };
}

/** A legacy Goal's `status` as a Goal `state` (and why, when it is paused). */
function legacyState(g) {
  if (g.pendingAmendment) return ["needsYou", null];
  const map = { running: ["running", null], waiting: ["paused", g.reason || "waiting"], paused: ["paused", g.reason || "paused"], stopped: ["paused", g.reason || "stopped"], reached: ["resolved", null], sleeping: ["sleeping", null] };
  return map[g.status] ?? ["running", null];
}

/** The legacy frozen DONE contract (criteria, digest) as `goal.verify`, or null when there is none. */
function legacyVerify(g) {
  if (g.verify) return g.verify;
  if (!g.contractDigest && !asList(g.criteria).length) return null;
  return { contractDigest: g.contractDigest ?? null, criteria: asList(g.criteria), maxSpendUsd: g.maxSpendUsd ?? null };
}

/** A Goal object with every field the WorkThread shape has, legacy fields kept as they were. */
function normalizeGoal(g, task) {
  const base = defaultGoal({ type: g.type, maxSpendUsd: g.limits?.maxSpendUsd ?? g.maxSpendUsd });
  const [legacy, why] = g.state ? [g.state, g.reason ?? null] : legacyState(g);
  const milestones = asList(g.milestones).length ? g.milestones : [{ n: 1, title: LEGACY_MILESTONE, status: legacy === "resolved" ? "shipped" : "active", doneWhen: "", shippedAt: null }];
  return {
    ...base,
    ...g,
    type: g.type === "perpetual" ? "perpetual" : "finite",
    milestones,
    trigger: { ...base.trigger, ...(g.trigger ?? {}) },
    limits: { ...base.limits, ...(g.limits ?? {}) },
    state: task.archived && !g.state ? "archived" : legacy,
    reason: g.reason ?? why,
    cycle: Number(g.cycle ?? g.iteration ?? 0),
    consecutiveFailures: Number(g.consecutiveFailures ?? 0),
    verify: legacyVerify(g),
  };
}

/** A Task's stage from its status, when the record has none of its own. */
function taskStage(rec) {
  if (TASK_STAGES.includes(rec.stage)) return rec.stage;
  if (rec.status === "done" || rec.status === "abandoned") return "done";
  if (rec.status === "resolved") return "shipping";
  return "running";
}

/** A copy of the record with `kind`, `stage` and (for a Goal) the full `goal` shape; null stays null. */
export function normalizeThread(rec) {
  if (!rec || typeof rec !== "object") return rec;
  if (!isGoalThread(rec)) return { ...rec, kind: "task", stage: taskStage(rec) };
  const goal = normalizeGoal(rec.goal && typeof rec.goal === "object" ? rec.goal : {}, rec);
  return { ...rec, kind: "goal", mode: "goal", goal, stage: goal.state };
}

// ── Project registry ─────────────────────────────────────────────────────────────────────

const projectsFile = () => join(DATA, "projects.json");

/** Every project a thread was made in (DATA/projects.json), oldest first. */
export function registeredProjects() {
  const list = readJson(projectsFile(), []);
  return Array.isArray(list) ? list.filter((p) => p && typeof p.root === "string") : [];
}

/** Adds the project to DATA/projects.json once (the wake scheduler reads it). Never throws. */
export function registerProject(root) {
  try {
    const dir = canonicalProjectDir(root);
    const file = projectsFile();
    return withLock(file, () => {
      const list = registeredProjects();
      if (list.some((p) => canonicalProjectDir(p.root).toLowerCase() === dir.toLowerCase())) return false;
      writeJson(file, [...list, { root: dir, at: now() }]);
      return true;
    });
  } catch {
    return false;
  }
}

// ── Lifecycle ────────────────────────────────────────────────────────────────────────────

/**
 * A new thread saved as task.json: a Goal gets a g- id and a `goal` object (from `opts.goal`, else
 * defaults), a Task a t- id and `stage` (default "running"; a planning Task waits in the backlog).
 */
export function createThread(root, opts = {}) {
  const kind = opts.kind === "goal" ? "goal" : "task";
  const stage = kind === "goal" ? undefined : TASK_STAGES.includes(opts.stage) ? opts.stage : "running";
  const goal = kind === "goal" ? { ...defaultGoal(opts.goalOpts ?? {}), ...(opts.goal ?? {}) } : null;
  const task = T.newTask(root, {
    request: opts.request ?? opts.title ?? "",
    title: opts.title,
    plan: opts.plan ?? null,
    track: opts.track ?? (kind === "goal" ? "goal" : "full"),
    by: opts.by ?? null,
    steps: opts.steps ?? [],
    mode: kind,
    goal,
    github: opts.github ?? null,
    kind,
    stage: kind === "goal" ? goal.state : stage,
    status: stage === "planning" ? "backlog" : "active",
  });
  registerProject(root);
  return task;
}

/** Starts the thread's lead (Sub-Orchestrator) with `prompt`; see thread.mjs startLead. */
export function startLead(root, rec, prompt, opts = {}) {
  const task = typeof rec === "string" ? T.loadTask(root, rec) : rec;
  return TH.startLead(root, task, prompt, opts);
}

/** Stops and removes the thread's live lead terminal; its conversation.jsonl stays. Never throws. */
export function stopLead(rec, hc = team.hc) {
  try {
    const lead = rec.lead ?? {};
    const mine = (t) => (t.labels?.["bot-herdr.thread"] === rec.id && t.labels?.["bot-herdr.role"] === "sub") || (lead.address && t.address === lead.address) || (lead.name && t.name === lead.name);
    const live = TH.liveTerminals(hc).find((t) => t.state !== "finished" && t.state !== "exited" && mine(t));
    if (!live) return false;
    hc(["kill", live.address]);
    hc(["rm", live.address]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Wakes a thread (an id or its record): a live lead gets the message, a gone one starts from a
 * handover. `handoverKind` (or `kind`) picks the handover; a Goal defaults to `cycle`.
 */
export function wakeThread(root, rec, { message = "", reason = "", kind = null, handoverKind = null, hc = team.hc } = {}) {
  const id = typeof rec === "string" ? rec : rec?.id;
  if (!id) throw new Error("wakeThread needs a thread id or record.");
  const words = [reason ? `[wake] ${reason}` : "", message].filter(Boolean).join("\n");
  return TH.wakeThread(root, id, { message: words, kind: handoverKind ?? kind ?? null, hc });
}

// ── State and heartbeat ──────────────────────────────────────────────────────────────────

const minutesUntil = (at, nowMs) => Math.max(0, Math.ceil(((Date.parse(at ?? "") || nowMs) - nowMs) / 60000));

function sleepingText(g, nowMs) {
  if (g.trigger?.kind === "interval" && g.nextWakeAt) return `Sleeping · next in ${minutesUntil(g.nextWakeAt, nowMs)}m`;
  if (g.trigger?.kind === "event" && asList(g.trigger.events).length) return `Sleeping · waiting for ${g.trigger.events.join(", ")}`;
  return "Sleeping";
}

const shippingMilestone = (g) => asList(g.milestones).find((m) => m.status === "shipping")?.n ?? asList(g.milestones).find((m) => m.status === "active")?.n ?? "";

/** A Goal's one-line heartbeat (spec 3.6); "" for a Task. */
export function heartbeatText(rec, { now: at = Date.now(), todayUsd = null } = {}) {
  const t = normalizeThread(rec);
  if (!t || t.kind !== "goal") return "";
  const g = t.goal;
  const nowMs = at instanceof Date ? at.getTime() : Number(at) || Date.now();
  const texts = {
    running: () => `Running · cycle ${g.cycle}`,
    sleeping: () => sleepingText(g, nowMs),
    shipping: () => `Shipping milestone ${shippingMilestone(g)}…`,
    needsYou: () => "Needs you",
    budgetCap: () => `Budget cap · $${Number(todayUsd ?? g.limits.maxDailyUsd).toFixed(2)} today`,
    paused: () => `Paused · ${g.reason || "paused"}`,
    resolved: () => "Resolved",
    archived: () => "Archived",
  };
  return (texts[g.state] ?? texts.running)();
}

/**
 * The thread's UI state (one of the seven, from thread.mjs taskState over the normalized record, so a
 * Goal's state counts) and its heartbeat. `planState` decides a planning Task (its plan's state).
 */
export function threadState(rec, { now: at = Date.now(), todayUsd = null, planState = null } = {}) {
  const t = normalizeThread(rec);
  const heartbeat = heartbeatText(t, { now: at, todayUsd });
  if (t.kind === "task" && t.stage === "planning") return { state: planState ?? "idle", heartbeat };
  return { state: TH.taskState(t), heartbeat };
}

/** Whether a Goal's pause came from a circuit breaker (failures cap), not the user. */
export function breakerPaused(rec) {
  const t = normalizeThread(rec);
  if (t?.kind !== "goal" || t.goal.state !== "paused") return false;
  return Boolean(t.goal.breaker) || (t.goal.limits.maxConsecutiveFailures > 0 && t.goal.consecutiveFailures >= t.goal.limits.maxConsecutiveFailures);
}

// ── Plans fold into planning Tasks ───────────────────────────────────────────────────────

const migrationsFile = (root) => store(root, "migrations.json");

/**
 * Once per project (.bot-herdr/migrations.json { plansFolded: true }): every unarchived plan with no
 * Task of its own gets a `stage: "planning"` Task (`plan: <id>`), and the plan names it.
 */
export function migratePlans(root) {
  const file = migrationsFile(root);
  if (readJson(file, {})?.plansFolded) return { folded: [] };
  if (!exists(store(root))) return { folded: [] };
  return withLock(file, () => {
    const done = readJson(file, {}) ?? {};
    if (done.plansFolded) return { folded: [] };
    const folded = P.listPlans(root).filter((p) => !linkedTask(root, p)).map((p) => foldPlan(root, p));
    writeJson(file, { ...done, plansFolded: true, plansFoldedAt: now() });
    return { folded };
  });
}

function linkedTask(root, plan) {
  if (!plan.task) return null;
  try {
    return T.loadTask(root, plan.task);
  } catch {
    return null;
  }
}

function foldPlan(root, plan) {
  const task = createThread(root, { kind: "task", stage: "planning", plan: plan.id, title: plan.title, request: plan.idea || plan.title });
  const full = P.loadPlan(root, plan.id);
  full.task = task.id;
  P.savePlan(root, full);
  return { plan: plan.id, task: task.id };
}
