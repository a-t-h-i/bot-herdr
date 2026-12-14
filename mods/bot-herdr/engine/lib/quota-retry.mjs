// One-shot quota-reset auto-retry for Task and Goal threads.
// When a turn is held on quota with no healthy fallback left, a single retry is scheduled for
// earliestResetAt + 60s across the primary and fallback chain. `bh-wake` fires due entries once
// from a handover and deletes each entry under lock before waking. Retries without progress cap
// at 3 consecutive attempts with a board flag warning.

import { exists, readJson, store, withLock, writeJson } from "./core.mjs";
import { cooldownKey } from "./resilience.mjs";
import * as T from "./tasks.mjs";
import * as team from "./team.mjs";
import { runGit, taskCwd } from "./workspace.mjs";
import * as WT from "./workthread.mjs";

export const QUOTA_RETRY_BUFFER_MS = 60_000;
export const MAX_QUOTA_RETRIES_WITHOUT_PROGRESS = 3;

const SKIP_TASK_STATUSES = new Set(["paused", "done", "abandoned", "resolved"]);
const SKIP_GOAL_STATES = new Set(["paused", "resolved", "archived", "needsYou", "budgetCap", "shipping"]);

const iso = (ms) => new Date(ms).toISOString();
const isPlain = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));

/** Store path for pending quota retries and no-progress retry counters. */
export const quotaRetriesFile = (root) => store(root, "quota-retries.json");

/** Parses a timestamp (ms, Date, or ISO string) into finite epoch ms, or null. */
function toMs(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

/** Normalizes a primary/fallback candidate into a `harness:model` cooldown key, or null. */
function candidateKey(item) {
  if (!item) return null;
  if (typeof item === "string") {
    const trimmed = item.trim();
    if (!trimmed) return null;
    return trimmed.includes(":") ? trimmed : cooldownKey(trimmed, "");
  }
  if (typeof item === "object" && item.harness) {
    return cooldownKey(String(item.harness).trim(), String(item.model ?? "").trim());
  }
  return null;
}

/** Whether a board entry is a quota hold/failover note or auto-retry flag (not task progress). */
function isQuotaBoardEntry(entry) {
  const text = String(entry?.text ?? "").trim();
  if (entry?.kind === "note") return /^(Held:|Failover\b|Quota\b)/i.test(text);
  if (entry?.kind === "flag") return /^Quota auto-retry/i.test(text);
  return false;
}

/** Current git HEAD in the task's working directory, or "nogit" when unavailable. */
function taskHead(root, task) {
  try {
    return runGit(taskCwd(task, root), ["rev-parse", "HEAD"]) || "nogit";
  } catch {
    return "nogit";
  }
}

/**
 * Compact deterministic progress marker for a thread: git HEAD in taskCwd (if git),
 * completed step count, check count, non-quota board count, and gate count.
 * Real work changes the marker while repeated quota holds/wakes leave it identical.
 */
export function progressMarkerFor(root, threadId) {
  let task;
  try {
    task = T.loadTask(root, threadId);
  } catch {
    return "missing";
  }
  const head = taskHead(root, task);
  const doneSteps = (task.steps ?? []).filter((s) => s.status === "done" || s.status === "skipped").length;
  const checksCount = T.checks(root, threadId).length;
  const boardCount = T.board(root, threadId).filter((e) => !isQuotaBoardEntry(e)).length;
  const gatesCount = (task.gates ?? []).length;
  return `head=${head}|steps=${doneSteps}|checks=${checksCount}|board=${boardCount}|gates=${gatesCount}`;
}

/**
 * Finds the earliest future cooldown reset across `primary` + every entry in `fallbacks`
 * (plus `fallbackResetAt`), and adds `QUOTA_RETRY_BUFFER_MS` (60s) for `wakeAtMs`.
 */
export function earliestChainResetAt({ primary, fallbacks = [], cooldowns = [], fallbackResetAt = null, nowMs = Date.now() } = {}) {
  const keys = new Set([primary, ...(Array.isArray(fallbacks) ? fallbacks : [])].map(candidateKey).filter(Boolean));
  const list = Array.isArray(cooldowns) ? cooldowns : Object.values(cooldowns ?? {});
  const times = [];
  for (const cd of list) {
    const key = cd?.key ?? candidateKey(cd);
    if (!key || (keys.size > 0 && !keys.has(key))) continue;
    const ms = toMs(cd?.until);
    if (ms !== null && ms > nowMs) times.push(ms);
  }
  const fbMs = toMs(fallbackResetAt);
  if (fbMs !== null && fbMs > nowMs) times.push(fbMs);
  const earliestResetAtMs = times.length ? Math.min(...times) : null;
  return { earliestResetAtMs, wakeAtMs: earliestResetAtMs ? earliestResetAtMs + QUOTA_RETRY_BUFFER_MS : null };
}

/** Reads `{ pending, counts }` from `.bot-herdr/quota-retries.json` safely. */
export function readQuotaRetries(root) {
  const saved = readJson(quotaRetriesFile(root), null);
  return {
    pending: isPlain(saved?.pending) ? { ...saved.pending } : {},
    counts: isPlain(saved?.counts) ? { ...saved.counts } : {},
  };
}

/**
 * Schedules a one-shot quota-reset retry for `threadId`, or pauses auto-retry with a board
 * `flag` warning once `MAX_QUOTA_RETRIES_WITHOUT_PROGRESS` consecutive retries saw no progress.
 */
export function scheduleQuotaRetry(root, threadId, { resetAtMs, reason = "", progressMarker = null, nowMs = Date.now() } = {}) {
  if (!root || !threadId || threadId === "main") return { scheduled: false, capped: false, entry: null };
  const marker = progressMarker ?? progressMarkerFor(root, threadId);
  const file = quotaRetriesFile(root);
  const result = withLock(file, () => {
    const data = readQuotaRetries(root);
    const prev = data.counts[threadId] ?? {};
    const attempts = prev.progressMarker && prev.progressMarker !== marker ? 0 : Number(prev.attemptsWithoutProgress ?? 0);
    if (attempts >= MAX_QUOTA_RETRIES_WITHOUT_PROGRESS) {
      const alreadyFlagged = Boolean(prev.progressMarker === marker && prev.capFlagPosted);
      delete data.pending[threadId];
      data.counts[threadId] = { attemptsWithoutProgress: attempts, progressMarker: marker, capFlagPosted: true };
      writeJson(file, data);
      return { scheduled: false, capped: true, postFlag: !alreadyFlagged, attemptsWithoutProgress: attempts };
    }
    const baseResetMs = toMs(resetAtMs) ?? nowMs;
    const wakeAtMs = baseResetMs + QUOTA_RETRY_BUFFER_MS;
    const entry = {
      threadId,
      wakeAt: iso(wakeAtMs),
      earliestResetAt: iso(baseResetMs),
      scheduledAt: iso(nowMs),
      attemptsWithoutProgress: attempts,
      progressMarker: marker,
      reason: String(reason ?? ""),
    };
    data.pending[threadId] = entry;
    data.counts[threadId] = { attemptsWithoutProgress: attempts, progressMarker: marker, capFlagPosted: false };
    writeJson(file, data);
    return { scheduled: true, capped: false, entry };
  });
  if (result.scheduled) {
    try {
      WT.registerProject(root);
    } catch {}
  }
  if (result.capped && result.postFlag) {
    try {
      T.post(root, threadId, {
        kind: "flag",
        text: `Quota auto-retry paused after ${MAX_QUOTA_RETRIES_WITHOUT_PROGRESS} consecutive retries without progress`,
        from: "quota-retry",
      });
    } catch {}
  }
  return result.capped
    ? { scheduled: false, capped: true, attemptsWithoutProgress: result.attemptsWithoutProgress }
    : result;
}

/** Cancels a pending quota retry for `threadId` (and resets its counter when `resetCount` is true). */
export function cancelQuotaRetry(root, threadId, { resetCount = true } = {}) {
  if (!root || !threadId) return { cancelled: false };
  const file = quotaRetriesFile(root);
  if (!exists(file)) return { cancelled: false };
  return withLock(file, () => {
    const data = readQuotaRetries(root);
    const hadPending = Object.hasOwn(data.pending, threadId);
    const hadCount = Object.hasOwn(data.counts, threadId);
    if (hadPending) delete data.pending[threadId];
    if (resetCount && hadCount) delete data.counts[threadId];
    if (hadPending || (resetCount && hadCount)) writeJson(file, data);
    return { cancelled: hadPending };
  });
}

/** Cancels all pending quota retries for `root` (and clears counts when `resetCount` is true). */
export function cancelAllQuotaRetries(root, { resetCount = true } = {}) {
  if (!root) return { cancelled: 0 };
  const file = quotaRetriesFile(root);
  if (!exists(file)) return { cancelled: 0 };
  return withLock(file, () => {
    const data = readQuotaRetries(root);
    const count = Object.keys(data.pending).length;
    const hadCounts = Object.keys(data.counts).length > 0;
    if (count > 0 || (resetCount && hadCounts)) {
      writeJson(file, { pending: {}, counts: resetCount ? {} : data.counts });
    }
    return { cancelled: count };
  });
}

/** Claims all due entries under lock and immediately deletes them from `pending`. */
function claimDueEntries(root, file, nowMs) {
  return withLock(file, () => {
    const data = readQuotaRetries(root);
    const due = [];
    let changed = false;
    for (const [id, entry] of Object.entries(data.pending)) {
      const wakeMs = toMs(entry?.wakeAt);
      if (wakeMs !== null && wakeMs <= nowMs) {
        due.push(entry);
        delete data.pending[id];
        changed = true;
      }
    }
    if (changed) writeJson(file, data);
    return due;
  });
}

/** Loads the thread and returns `{ task, skipReason }` for whether a due retry may wake it. */
function checkRetryTarget(root, threadId, { nowMs, openQuestions }) {
  let task = null;
  try {
    task = T.loadTask(root, threadId);
  } catch {
    return { task: null, skipReason: "missing" };
  }
  if (task.archived) return { task, skipReason: "archived" };
  if (SKIP_TASK_STATUSES.has(task.status)) return { task, skipReason: task.status };
  if (!WT.isGoalThread(task)) return { task, skipReason: null };
  const norm = WT.normalizeThread(task);
  const gState = norm.goal?.state;
  if (SKIP_GOAL_STATES.has(gState)) return { task, skipReason: `goal ${gState}` };
  const breakers = WT.checkGoalBreakers(root, norm, { now: new Date(nowMs), openQuestions });
  if (!breakers.ok) return { task, skipReason: breakers.reason || `breaker ${breakers.state}` };
  return { task, skipReason: null };
}

/** Increments (or resets to 1 on progress) the stored no-progress retry count for `entry`. */
function bumpRetryCount(root, file, entry) {
  const currentMarker = progressMarkerFor(root, entry.threadId);
  const progressed = Boolean(entry.progressMarker && currentMarker !== entry.progressMarker);
  const nextAttempts = progressed ? 1 : Number(entry.attemptsWithoutProgress ?? 0) + 1;
  const nextMarker = progressed ? currentMarker : (entry.progressMarker ?? currentMarker);
  withLock(file, () => {
    const data = readQuotaRetries(root);
    data.counts[entry.threadId] = { attemptsWithoutProgress: nextAttempts, progressMarker: nextMarker, capFlagPosted: false };
    writeJson(file, data);
  });
  return nextAttempts;
}

/**
 * Fires all due one-shot quota retries for `root`. Each due entry is deleted under lock
 * BEFORE `wake` is called so a thrown wake or subsequent tick never fires it twice.
 */
export function fireDueQuotaRetries(root, { nowMs = Date.now(), hc = team.hc, wake = WT.wakeThread, openQuestions = null } = {}) {
  const file = quotaRetriesFile(root);
  if (!exists(file)) return { fired: [], skipped: [], errors: [] };
  const due = claimDueEntries(root, file, nowMs);
  const fired = [];
  const skipped = [];
  const errors = [];
  for (const entry of due) {
    const { task, skipReason } = checkRetryTarget(root, entry.threadId, { nowMs, openQuestions });
    if (skipReason) {
      skipped.push({ threadId: entry.threadId, reason: skipReason });
      continue;
    }
    const attemptsWithoutProgress = bumpRetryCount(root, file, entry);
    try {
      const woke = wake(root, entry.threadId, {
        message: "[quota-retry] Quota cooldown elapsed; continue from handover.",
        handoverKind: WT.isGoalThread(task) ? "cycle" : "rotation",
        hc,
      });
      fired.push({ threadId: entry.threadId, attemptsWithoutProgress, wakeAt: entry.wakeAt, woke: Boolean(woke?.woke) });
    } catch (e) {
      errors.push({ root, id: entry.threadId, error: e.message });
    }
  }
  return { fired, skipped, errors };
}
