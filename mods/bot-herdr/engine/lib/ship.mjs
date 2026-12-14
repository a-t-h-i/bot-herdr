// bh ship: Main's merge-and-push queue. A thread lead's `bh task resolve` puts a resolved thread
// here (.bot-herdr/ship/queue.json) and tells Main; `bh ship <thread>` merges it into main in an
// integration worktree, checks it there, fast-forwards main, pushes, and cleans the thread up. A
// conflict or a failing check reopens the thread and wakes its lead instead.

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { BH, accessOf, exists, now, readJson, sh, store, withLock, writeJson } from "./core.mjs";
import { canonicalProjectDir } from "./ask.mjs";
import * as convo from "./convo.mjs";
import { cleanupThreadHandovers } from "./handover.mjs";
import { recentShipRegrets } from "./metrics.mjs";
import { cancelQuotaRetry } from "./quota-retry.mjs";
import * as T from "./tasks.mjs";
import * as team from "./team.mjs";
import { wakeThread } from "./thread.mjs";
import { linkModules, unlinkModules } from "./workspace.mjs";
import { parseDurationMs, stopLead } from "./workthread.mjs";
import { writeEvent } from "./scheduler.mjs";
import { testEnv } from "../scripts/lib/common.mjs";
import { digestLog, saveCheckLog } from "../scripts/failure_digest.mjs";

export const SHIP_STATES = ["ready", "shipping", "shipped", "reopened", "failed"];
export const shipQueueFile = (root) => store(root, "ship", "queue.json");
export const autoShipFile = (root) => store(root, "ship", "auto.json");
const claimFile = (root) => store(root, "ship", "ship.lock");
export const rollbackRef = (id) => `refs/bot-herdr/shipped/${id}`;

/** The project checkout that owns `root`: a bot-herdr worktree maps to the folder before `/.bot-herdr/worktrees/`. */
export function shipRoot(root) {
  const inWorktree = /^(.*?)[\\/]\.bot-herdr[\\/]worktrees[\\/]/.exec(`${root}/`);
  return inWorktree ? inWorktree[1] : root;
}

/** The events folder key for a project: 12 hex of its canonical folder (Phase 3's event triggers read it). */
export const projectHash = (root) => createHash("sha1").update(canonicalProjectDir(root).replace(/\\/g, "/").toLowerCase()).digest("hex").slice(0, 12);

const git = (cwd, args, opts = {}) => sh("git", args, { cwd, windowsHide: true, ...opts });
const gitOut = (cwd, args) => git(cwd, args).out.trim();
const firstLine = (r) => String(r.err || r.out || "").split("\n").find((l) => l.trim())?.trim().replace(/^(fatal|error):\s*/i, "") || "git failed";
const noPrompt = () => ({ ...process.env, GIT_TERMINAL_PROMPT: "0" });

/** The repo's own git identity, or bot-herdr's when the repo has none (a fresh test repo). */
export function gitIdentity(cwd) {
  const set = (key) => gitOut(cwd, ["config", key]);
  return set("user.name") && set("user.email") ? [] : ["-c", "user.name=bot-herdr", "-c", "user.email=bot-herdr@localhost"];
}

/** What `git status --porcelain` lists in `cwd`, bot-herdr's own .bot-herdr/ files aside. */
export function dirtyFiles(cwd) {
  const r = git(cwd, ["status", "--porcelain"]);
  if (r.code !== 0) return [`(git status failed: ${firstLine(r)})`];
  return r.out.split("\n").filter((l) => l.trim()).map((l) => l.slice(3).replace(/^"|"$/g, "")).filter((f) => !f.startsWith(".bot-herdr/"));
}

// ── The queue ────────────────────────────────────────────────────────────────────────────

export function readShipQueue(root) {
  const list = readJson(shipQueueFile(root), []);
  return Array.isArray(list) ? list.filter((x) => x && typeof x.thread === "string") : [];
}

export const readyShipItems = (root) => readShipQueue(root).filter((x) => x.state === "ready");

/** Puts a thread (or a Goal milestone) on the queue as ready, replacing its earlier entry. */
export function enqueueShip(root, { thread, kind = "task", milestone = null, note = "" }) {
  const file = shipQueueFile(root);
  return withLock(file, () => {
    const item = { thread, kind, milestone, at: now(), state: "ready", note };
    const others = readShipQueue(root).filter((x) => !(x.thread === thread && (x.milestone ?? null) === milestone));
    writeJson(file, [...others, item]);
    return item;
  });
}

/**
 * Changes a thread's newest queue entry (made when the thread was never queued). With `milestone`
 * (a Goal milestone's number, or null for the thread itself) only that entry matches.
 */
export function updateShipItem(root, thread, patch, { milestone } = {}) {
  const file = shipQueueFile(root);
  return withLock(file, () => {
    const list = readShipQueue(root);
    const same = (x) => x.thread === thread && (milestone === undefined || (x.milestone ?? null) === milestone);
    let item = list.findLast(same);
    if (!item) list.push((item = { thread, kind: milestone == null ? "task" : "goal", milestone: milestone ?? null, at: now(), state: "ready", note: "" }));
    Object.assign(item, patch, { updatedAt: now() });
    writeJson(file, list);
    return item;
  });
}

// ── Main ─────────────────────────────────────────────────────────────────────────────────

function terminalsOf(r) {
  if (r.code !== 0) return [];
  try {
    const parsed = JSON.parse(r.out);
    const list = Array.isArray(parsed) ? parsed : parsed?.terminals;
    return Array.isArray(list) ? list.filter((t) => t && typeof t === "object") : [];
  } catch {
    return [];
  }
}

const isMain = (t) => t.labels?.["bot-herdr.role"] === "main";
const isLive = (t) => t.state !== "finished" && t.state !== "exited";
const sameProject = (root, t) => !t.cwd || canonicalProjectDir(t.cwd).toLowerCase() === canonicalProjectDir(root).toLowerCase();

/** This project's live Main terminal (labelled `bot-herdr.role=main`), or null. */
export function findMainTerminal(root, hc = team.hc) {
  const labelled = terminalsOf(hc(["ls", "--label", "bot-herdr.role=main", "--json"], { timeout: 2000 })).filter((t) => !t.labels || isMain(t));
  const pool = labelled.length ? labelled : terminalsOf(hc(["ls", "--all", "--json"], { timeout: 2000 })).filter(isMain);
  return pool.find((t) => isLive(t) && sameProject(root, t)) ?? null;
}

/** Tells a live Main a thread is ready to ship; a closed Main finds it in the queue instead. Never throws. */
export function notifyMain(root, task, hc = team.hc) {
  try {
    const main = findMainTerminal(root, hc);
    const address = main ? main.address || main.name : null;
    if (!address) return { notified: false, address: null };
    const r = hc(["send", address, `[ship-ready ${task.id}] ${task.title}: run bh ship ${task.id}`]);
    return { notified: r.code === 0, address };
  } catch {
    return { notified: false, address: null };
  }
}

// ── Shipping ─────────────────────────────────────────────────────────────────────────────

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/**
 * One `bh ship` at a time per project: a PID claim file (ship.lock) taken under withLock, since a
 * ship outlives withLock's 10 s stale-lock age. A claim whose process died is taken over.
 */
function exclusiveShip(root, fn) {
  const file = claimFile(root);
  const token = randomUUID();
  withLock(file, () => {
    const held = readJson(file, null);
    if (held?.pid && alive(held.pid)) throw new Error(`Another bh ship is running (pid ${held.pid}, since ${held.at}); try again when it finishes.`);
    writeJson(file, { pid: process.pid, at: now(), token });
  });
  try {
    return fn();
  } finally {
    withLock(file, () => {
      if (readJson(file, null)?.token === token) rmSync(file, { force: true });
    });
  }
}

/**
 * `bh ship <thread>`: { ok, state, … }. `runCheck(cwd, main)` stands in for the post-merge
 * `bh check` ({ exit, out }); `push` overrides Settings → Ship → Push after merge; `runInstall`
 * and `install` control the post-land install/smoke hook for bot-herdr repos.
 */
export function shipThread(root, threadId, { hc = team.hc, runCheck = null, push = null, runInstall = null, install = true } = {}) {
  root = shipRoot(root);
  return exclusiveShip(root, () => {
    const task = T.loadTask(root, threadId);
    const resolution = readJson(store(root, "tasks", task.id, "resolution.json"), null);
    if (!resolution) return { ok: false, state: null, reason: `${task.id} has no resolution.json: its lead runs bh task resolve first.` };
    const ms = milestoneOf(resolution);
    const ship = { id: task.id, milestone: ms ?? undefined };
    if (isShipped(root, task.id, ms)) return { ok: false, state: "shipped", skipped: true, reason: `${task.id} already shipped` };
    updateShipItem(root, task.id, { state: "shipping", note: "" }, { milestone: ship.milestone });
    if (!task.git || resolution.noGit) return ms == null ? shipNoGit(root, task, resolution, hc) : failed(root, ship, `${task.id} has no git isolation: a Goal milestone ships from its own branch.`);
    return shipGit(root, task, resolution, { hc, runCheck, push, runInstall, install, ship });
  });
}

/** Whether the queue already has this thread (or Goal milestone) shipped: a second drain leaves it alone. */
const isShipped = (root, thread, milestone) => readShipQueue(root).findLast((x) => x.thread === thread && (x.milestone ?? null) === milestone)?.state === "shipped";

/** The Goal milestone a resolution ships, or null for a whole thread. */
const milestoneOf = (resolution) => (resolution?.kind === "goal" && resolution.milestone != null ? Number(resolution.milestone) : null);

function failed(root, ship, reason, extra = {}) {
  updateShipItem(root, ship.id, { state: "failed", note: reason }, { milestone: ship.milestone });
  return { ok: false, state: "failed", reason, ...extra };
}

/** Marks the thread shipped and done, and says so in Main's conversation. */
function finish(root, task, text, ship = { id: task.id }) {
  updateShipItem(root, task.id, { state: "shipped", note: "" }, { milestone: ship.milestone });
  T.updateTask(root, task.id, (t) => T.setStatus(t, "done"));
  cleanupThreadHandovers(root, task.id);
  convo.appendTurn(root, "main", { role: "system", from: "ship", text, tools: [], ref: task.id });
}

function shipNoGit(root, task, resolution, hc) {
  stopLead(task, hc);
  finish(root, task, formatShipChatNote(root, task, { resolution, noGit: true }));
  return { ok: true, state: "shipped", noGit: true };
}

/** The rollback ref a ship saves: the thread's, or `<id>-m<n>` for a Goal milestone. */
const shipRef = (ship) => rollbackRef(ship.milestone == null ? ship.id : `${ship.id}-m${ship.milestone}`);

const CO_AUTHORED_BY = /^\s*co-authored-by\s*:/im;

function checkNoCoAuthoredBy(root, main, branch) {
  if (!branch) return "";
  const r = git(root, ["log", "--format=%B", `${main}..${branch}`]);
  if (r.code !== 0) return "";
  if (CO_AUTHORED_BY.test(r.out)) {
    return `Ship refused: branch ${branch} contains a commit with a Co-authored-by trailer, which is disallowed by project Decision. Remove the Co-authored-by trailer and resolve again.`;
  }
  return "";
}

function shipGit(root, task, resolution, { hc, runCheck, push, runInstall, install, ship }) {
  const main = mainBranchOf(root, task);
  const stale = staleResolution(root, task, resolution);
  if (stale) return failed(root, ship, stale);
  const trailerErr = checkNoCoAuthoredBy(root, main, task.git.branch);
  if (trailerErr) return failed(root, ship, trailerErr);
  const remote = (push ?? accessOf().shipPush) ? remoteOf(root) : null;
  const diverged = remote ? remoteDivergence(root, remote, main) : "";
  if (diverged) return failed(root, ship, diverged);
  const merged = integrate(root, task, main, runCheck);
  if (!merged.ok) return merged.reopen ? reopened(root, ship, merged.reason, hc) : failed(root, ship, merged.reason);
  const beforeMain = gitOut(root, ["rev-parse", "--verify", "-q", main]);
  const refused = land(root, task, main, merged, shipRef(ship));
  dropWorktree(root, merged.path);
  if (refused) return failed(root, ship, refused);
  const pushError = remote ? pushMain(root, remote, main) : "";
  if (pushError) {
    // The local merge, rollback ref and thread branch stay for a retry; no lead is left behind.
    if (ship.milestone == null) stopLead(task, hc);
    return failed(root, ship, pushError, { localMerged: true, head: merged.head, rollback: shipRef(ship) });
  }
  const installErr = maybeInstallAfterShip(root, task, beforeMain, merged, { hc, runInstall, install, ship });
  if (installErr) return installErr;
  if (ship.milestone != null) return shippedMilestone(root, task, main, merged, { hc, ship, resolution });
  dropThread(root, task);
  return shipped(root, task, main, merged, hc, resolution);
}

function defaultInstall(root, beforeMain) {
  const extra = { FORCE_COLOR: "0" };
  if (process.env.BH_APP_HOME) extra.BH_APP_HOME = process.env.BH_APP_HOME;
  if (process.env.HERDR_APP_HOME) extra.HERDR_APP_HOME = process.env.HERDR_APP_HOME;
  if (!extra.HERDR_APP_HOME && process.env.BH_APP_HOME) extra.HERDR_APP_HOME = process.env.BH_APP_HOME;
  const args = [join(root, "install.mjs"), "--skip-tools", "--allow-older", ...(beforeMain ? ["--rollback-ref", beforeMain] : [])];
  const r = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", timeout: 120000, env: testEnv(process.env, extra), windowsHide: true });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
  return { ok: !r.error && r.status === 0, exit: r.status ?? 1, out: r.error ? `${r.error.message}${out ? `\n${out}` : ""}` : out };
}

function installAfterShip(root, beforeMain, { runInstall } = {}) {
  return runInstall ? runInstall({ root, beforeMain }) : defaultInstall(root, beforeMain);
}

function maybeInstallAfterShip(root, task, beforeMain, merged, { hc, runInstall, install, ship }) {
  if (install === false || !exists(join(root, "install.mjs")) || !exists(join(root, "mods", "bot-herdr", "engine", "bh.mjs"))) return null;
  const inst = installAfterShip(root, beforeMain, { runInstall });
  if (inst?.ok) return null;
  if (ship.milestone == null) stopLead(task, hc);
  const detail = String(inst?.out || inst?.error || "install/smoke failed").trim();
  const restored = Boolean(inst?.rolledBack) || /\brollback\s+restored\b/i.test(detail);
  const sha = beforeMain ? beforeMain.slice(0, 7) : "";
  const rollbackNote = restored
    ? (sha ? ` Rollback restored against ${sha}.` : " Rollback restored.")
    : (sha ? ` Rollback attempted against ${sha} (check output above).` : " Check install/rollback output above.");
  const msg = `Post-ship install/smoke failed for ${task.title}: ${detail}.${rollbackNote}`;
  convo.appendTurn(root, "main", { role: "system", from: "ship", text: msg, tools: [], ref: task.id });
  return failed(root, ship, msg, { localMerged: true, head: merged.head, rollback: shipRef(ship), installFailed: true });
}

/** The branch the thread ships into: the one it was made from, else the checkout's, else main. */
function mainBranchOf(root, task) {
  const from = String(task.git?.from ?? "");
  return (from && !from.startsWith("detached") ? from : "") || gitOut(root, ["branch", "--show-current"]) || "main";
}

function staleResolution(root, task, resolution) {
  const head = gitOut(root, ["rev-parse", "--verify", "-q", task.git.branch]);
  if (head && head === resolution.head) return "";
  return `${task.git.branch} is at ${head ? head.slice(0, 7) : "nothing"}, not the resolved ${String(resolution.head ?? "none").slice(0, 7)}: its lead resolves it again.`;
}

function remoteOf(root) {
  const names = gitOut(root, ["remote"]).split("\n").map((x) => x.trim()).filter(Boolean);
  return names.includes("origin") ? "origin" : names[0] ?? null;
}

/** Why main can't ship over its remote (fetch failed, or local main is behind), or "". */
function remoteDivergence(root, remote, main) {
  const fetched = git(root, ["fetch", remote, main], { env: noPrompt(), timeout: 15000 });
  if (fetched.code !== 0) return `git fetch ${remote} ${main} failed: ${firstLine(fetched)}`;
  const [, behind] = gitOut(root, ["rev-list", "--left-right", "--count", `${main}...${remote}/${main}`]).split(/\s+/).map(Number);
  return behind > 0 ? `${main} is ${behind} commit(s) behind ${remote}/${main}: bring ${main} up to date, then bh ship again.` : "";
}

/** The thread merged onto main in .bot-herdr/worktrees/ship-<id> and checked there: { ok, path, head, stat } or why not. */
function integrate(root, task, main, runCheck) {
  const path = store(root, "worktrees", `ship-${task.id}`);
  dropWorktree(root, path);
  const added = git(root, ["worktree", "add", "--detach", path, main]);
  if (added.code !== 0) return { ok: false, reason: `could not make the integration worktree: ${firstLine(added)}` };
  linkModules(root, path);
  const merge = git(path, [...gitIdentity(path), "merge", "--no-ff", task.git.branch, "-m", `Ship ${task.title} (${task.id})`]);
  if (merge.code !== 0) return conflictOf(root, path, merge);
  const check = runCheck ? runCheck(path, main) : defaultCheck(path, main);
  if (Number(check?.exit ?? 1) !== 0) return checkFailed(root, path, task, main, check);
  const head = gitOut(path, ["rev-parse", "HEAD"]);
  return { ok: true, path, head, stat: statOf(gitOut(path, ["diff", "--shortstat", `${main}..${head}`])) };
}

/** A red or timed-out post-merge check: the raw log saved under the main store (it outlives the worktree), then why. */
function checkFailed(root, path, task, main, check) {
  const raw = String(check?.out ?? "");
  const logFile = saveCheckLog(root, `ship-${task.id}`, raw);
  dropWorktree(root, path);
  if (checkTimedOut(check)) {
    const sec = TIMED_OUT_SEC.exec(raw)?.[1] ?? check?.timeoutSec;
    return { ok: false, reopen: false, timedOut: true, logFile, reason: `The post-merge bh check timed out on ${main}${sec ? ` (timed out after ${sec} s)` : ""}. Full log: ${logFile}` };
  }
  const { summary } = digestLog(raw, { root, exit: check?.exit, maxLines: 40 });
  writeEvent(root, "test-fail", { source: "bh ship", thread: task.id, branch: main, out: summary, logFile });
  return { ok: false, reopen: true, logFile, reason: `The post-merge bh check failed on ${main}:\n${summary}\nFull log: ${logFile}` };
}

function conflictOf(root, path, merge) {
  const files = gitOut(path, ["diff", "--name-only", "--diff-filter=U"]).split("\n").filter(Boolean);
  git(path, ["merge", "--abort"]);
  dropWorktree(root, path);
  if (!files.length) return { ok: false, reason: `the ship merge failed: ${firstLine(merge)}` };
  return { ok: false, reopen: true, reason: `Shipping hit merge conflicts with main in: ${files.join(", ")}. Merge main into the thread branch, fix them, commit, check and resolve again.` };
}

const TIMED_OUT = /timed out after \d+ s/i;
const TIMED_OUT_SEC = /timed out after (\d+) s/i;

/** A check that ran out of time says nothing about the code: unknown, never red. */
const checkTimedOut = (check) => Boolean(check?.timedOut || Number(check?.exit) === 124 || TIMED_OUT.test(String(check?.out ?? "")));

/** The post-merge `bh check` against main, in the integration worktree and tied to no task. */
function defaultCheck(cwd, main) {
  // BH_APP_HOME stays only because `bh check` reads its settings from it; the test runs below it strip it.
  const env = testEnv(process.env, { FORCE_COLOR: "0", ...(process.env.BH_APP_HOME ? { BH_APP_HOME: process.env.BH_APP_HOME } : {}) });
  const r = spawnSync(process.execPath, [BH, "check", "--base", main, "--no-task", "--full"], { cwd, encoding: "utf8", timeout: 1_800_000, env, windowsHide: true });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const timedOut = Boolean(r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM" || r.signal === "SIGKILL" || r.status === 124 || TIMED_OUT.test(out));
  return { exit: r.status ?? 1, timedOut, out };
}

/** `+1 −1` numbers from `git diff --shortstat`. */
function statOf(text) {
  const m = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(String(text ?? ""));
  return { files: Number(m?.[1] ?? 0), added: Number(m?.[2] ?? 0), removed: Number(m?.[3] ?? 0) };
}

/** Main's checkout fast-forwarded to the integration head, with a rollback ref; why not, or "". */
function land(root, task, main, merged, ref = rollbackRef(task.id)) {
  const dirty = dirtyFiles(root);
  if (dirty.length) return `main checkout is dirty (${dirty.slice(0, 5).join(", ")})`;
  if (gitOut(root, ["branch", "--show-current"]) !== main) {
    const out = git(root, ["checkout", "-q", main]);
    if (out.code !== 0) return `could not check out ${main}: ${firstLine(out)}`;
  }
  const ff = git(root, ["merge", "--ff-only", merged.head]);
  if (ff.code !== 0) return `${main} could not fast-forward to ${merged.head.slice(0, 7)}: ${firstLine(ff)}`;
  git(root, ["update-ref", ref, merged.head]);
  return "";
}

function dropWorktree(root, path) {
  unlinkModules(path);
  if (exists(path)) git(root, ["worktree", "remove", "--force", path]);
  git(root, ["worktree", "prune"]);
  if (exists(path)) rmSync(path, { recursive: true, force: true });
}

/** The thread worktree goes, and the thread branch (the rollback ref keeps its work). */
function dropThread(root, task) {
  if (task.git.mode === "worktree" && task.git.path) dropWorktree(root, task.git.path);
  git(root, ["branch", "-D", task.git.branch]);
}

function pushMain(root, remote, main) {
  const r = git(root, ["push", remote, main], { env: { ...noPrompt(), BH_SHIP_PUSH: "1" }, timeout: 30000 });
  return r.code === 0 ? "" : `git push ${remote} ${main} failed (the merge is kept locally): ${firstLine(r)}`;
}

/** The `git-push` event Phase 3's event triggers read (DATA/events/<projectHash>/). */
function pushEvent(root, main, head, thread, milestone = null) {
  writeEvent(root, "git-push", { branch: main, head, thread, ...(milestone == null ? {} : { milestone }) });
}

function shipped(root, task, main, merged, hc, resolution = null) {
  const { head, stat } = merged;
  stopLead(task, hc);
  finish(root, task, formatShipChatNote(root, task, { stat, resolution }));
  pushEvent(root, main, head, task.id);
  return { ok: true, state: "shipped", head, stat, rollback: rollbackRef(task.id) };
}

// ── Goal milestones ──────────────────────────────────────────────────────────────────────

const OPEN_MILESTONE = (m) => m.status !== "shipped" && m.status !== "skipped";

/** Whether the Goal goes on after milestone `n` ships: another open milestone, or a perpetual Goal. */
function goalGoesOn(task, n) {
  const milestones = Array.isArray(task.goal?.milestones) ? task.goal.milestones : [];
  return task.goal?.type === "perpetual" || milestones.some((m) => m.n !== n && OPEN_MILESTONE(m));
}

/**
 * A Goal milestone landed on main. More to do: the Goal keeps its worktree and branch, main comes
 * back into its branch, the next milestone starts and the Goal sleeps (runs, when continuous). The
 * last milestone of a finite Goal resolves it: its lead stops and its worktree and branch go.
 */
function shippedMilestone(root, task, main, merged, { hc, ship, resolution = null }) {
  const n = ship.milestone;
  const last = !goalGoesOn(task, n);
  if (last) {
    git(root, ["update-ref", rollbackRef(task.id), merged.head]);
    stopLead(task, hc);
    dropThread(root, task);
    cleanupThreadHandovers(root, task.id);
  } else {
    const synced = syncGoalBranch(root, task, main);
    if (synced) T.post(root, task.id, { kind: "note", text: `Main did not come back into ${task.git.branch}: ${synced}`, from: "ship" });
  }
  T.updateTask(root, task.id, (t) => advanceGoal(t, n, last));
  updateShipItem(root, task.id, { state: "shipped", note: "" }, { milestone: n });
  const { stat, head } = merged;
  const text = formatShipChatNote(root, task, { stat, milestone: n, resolution, resolved: last });
  convo.appendTurn(root, "main", { role: "system", from: "ship", text, tools: [], ref: task.id });
  pushEvent(root, main, head, task.id, n);
  return { ok: true, state: "shipped", milestone: n, resolved: last, head, stat, rollback: shipRef(ship) };
}

/** Main (now holding the milestone) brought back into the Goal's branch; why not, or "". */
function syncGoalBranch(root, task, main) {
  const cwd = task.git.mode === "worktree" && task.git.path && exists(task.git.path) ? task.git.path : null;
  if (!cwd) {
    const moved = git(root, ["branch", "-f", task.git.branch, main]);
    return moved.code === 0 ? "" : firstLine(moved);
  }
  if (git(cwd, ["merge", "--ff-only", main]).code === 0) return "";
  const merged = git(cwd, [...gitIdentity(cwd), "merge", "--no-edit", main]);
  if (merged.code === 0) return "";
  git(cwd, ["merge", "--abort"]);
  return firstLine(merged);
}

/** Milestone `n` shipped on the record: the next pending one starts, and the Goal sleeps, runs or resolves. */
function advanceGoal(t, n, last) {
  const g = t.goal;
  const milestone = (g.milestones ?? []).find((m) => m.n === n);
  if (milestone) Object.assign(milestone, { status: "shipped", shippedAt: now() });
  if (last) {
    Object.assign(g, { state: "resolved", nextWakeAt: null });
    t.stage = "resolved";
    return T.setStatus(t, "done");
  }
  const next = (g.milestones ?? []).find((m) => m.status === "pending");
  if (next && !(g.milestones ?? []).some((m) => m.status === "active")) next.status = "active";
  const kind = g.trigger?.kind ?? "continuous";
  const every = kind === "interval" ? parseDurationMs(g.trigger.every) : null;
  Object.assign(g, { state: kind === "continuous" ? "running" : "sleeping", nextWakeAt: every ? new Date(Date.now() + every).toISOString() : null });
  t.stage = g.state;
  return T.setStatus(t, "active");
}

/** A milestone sent back to its lead: active again, the Goal running. */
function reopenMilestone(t, n) {
  const milestone = (t.goal?.milestones ?? []).find((m) => m.n === n);
  if (milestone) milestone.status = "active";
  if (t.goal) t.goal.state = "running";
  t.stage = "running";
  return T.setStatus(t, "active");
}

/**
 * `bh goal archive`: the lead stops, a rollback ref keeps the branch's work, the worktree and branch
 * go, and the Goal is archived (out of the lists). Returns { archived, rollback }.
 */
export function archiveGoal(root, id, { hc = team.hc } = {}) {
  const task = T.loadTask(root, id);
  stopLead(task, hc);
  const branch = task.git?.branch ?? null;
  const head = branch ? gitOut(root, ["rev-parse", "--verify", "-q", branch]) : "";
  if (head) git(root, ["update-ref", rollbackRef(task.id), head]);
  if (branch) dropThread(root, task);
  T.updateTask(root, id, (t) => {
    t.goal = { ...(t.goal ?? {}), state: "archived", nextWakeAt: null };
    t.stage = "archived";
    t.archived = true;
    if (t.status === "active") T.setStatus(t, "paused");
  });
  cleanupThreadHandovers(root, id);
  cancelQuotaRetry(root, id);
  return { archived: id, rollback: head ? rollbackRef(task.id) : null, head: head || null };
}

function reopened(root, ship, reason, hc) {
  reopenShip(root, ship.id, reason, { hc, milestone: ship.milestone });
  return { ok: false, state: "reopened", reason };
}

/**
 * Sends a thread back to its lead: queue entry reopened, task active, a blocker on its board, its
 * lead woken. A Goal milestone (`milestone`) goes back to active and the Goal to running.
 */
export function reopenShip(root, threadId, reason, { hc = team.hc, milestone } = {}) {
  const item = updateShipItem(root, threadId, { state: "reopened", note: reason }, { milestone });
  T.updateTask(root, threadId, (t) => (milestone == null ? T.setStatus(t, "active") : reopenMilestone(t, milestone)));
  T.post(root, threadId, { kind: "blocker", text: reason, from: "ship" });
  let woke;
  try {
    woke = wakeThread(root, threadId, { message: `Reopened: ${reason}`, hc });
  } catch (e) {
    woke = { error: e.message };
  }
  return { ...item, woke };
}

// ── Auto-ship state, circuit breaker, note formatting, queue drain ───────────────────────

const EM_DASH = /\u2014/g;
const STRIP_AGENT_ENV = ["BH_AGENT", "BH_ROLE", "BH_THREAD", "BH_TASK", "BH_PARENT", "BH_STEP", "BH_SPAWN_DEPTH", "HC_TERMINAL_ID"];

export function readAutoShip(root) {
  return {
    paused: false,
    reason: "",
    pausedAt: null,
    resumedAt: null,
    regrets: 0,
    window: 10,
    regrettedHashes: [],
    acknowledgedRegrets: [],
    ...(readJson(autoShipFile(root), {}) ?? {}),
  };
}

export function pauseAutoShip(root, reason, { regrets = 0, window = 10, regrettedHashes = [] } = {}) {
  const file = autoShipFile(root);
  return withLock(file, () => {
    const next = {
      ...readAutoShip(root),
      paused: true,
      reason: String(reason ?? ""),
      pausedAt: now(),
      regrets,
      window,
      regrettedHashes: [...regrettedHashes],
    };
    writeJson(file, next);
    return next;
  });
}

export function resumeAutoShip(root, { commits = null, git = null, acknowledgedHashes = null } = {}) {
  const file = autoShipFile(root);
  return withLock(file, () => {
    const cur = readAutoShip(root);
    const hashes = acknowledgedHashes ?? recentShipRegrets(root, { limit: 10, windowDays: 14, commits, git }).regrettedHashes;
    const acknowledgedRegrets = [...new Set([...(cur.acknowledgedRegrets ?? []), ...(hashes ?? [])].filter(Boolean))];
    const next = { ...cur, paused: false, reason: "", resumedAt: now(), acknowledgedRegrets };
    writeJson(file, next);
    return next;
  });
}

export function checkAutoShipGate(root, { commits = null, git = null } = {}) {
  const auto = readAutoShip(root);
  if (auto.paused) {
    return { ok: false, paused: true, newlyPaused: false, reason: auto.reason || "Auto-ship is paused.", regrets: auto.regrets ?? 0, window: auto.window ?? 10 };
  }
  const r = recentShipRegrets(root, { limit: 10, windowDays: 14, commits, git, acknowledgedHashes: auto.acknowledgedRegrets });
  if (r.exceeded) {
    const reason = `Auto-ship paused: ${r.regrets} of the last ${r.ships} ships needed a revert or repeat fix within 14 days (limit: 1 in ${r.window}). Run bh ship resume when ready to continue.`;
    pauseAutoShip(root, reason, { regrets: r.regrets, window: r.window, regrettedHashes: r.regrettedHashes });
    convo.appendTurn(root, "main", { role: "system", from: "ship", text: reason, tools: [], ref: null });
    return { ok: false, paused: true, newlyPaused: true, reason, regrets: r.regrets, window: r.window, regrettedHashes: r.regrettedHashes };
  }
  return { ok: true, paused: false, newlyPaused: false, regrets: r.regrets, window: r.window, ships: r.ships };
}

function cleanNoteLine(text, max = 120) {
  const clean = String(text ?? "").replace(EM_DASH, "-").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > max ? `${clean.slice(0, max - 3).trimEnd()}...` : clean;
}

function sectionFirstLine(markdown, heading) {
  const re = new RegExp(`^\\s*##\\s+${heading}\\b[^\\n]*\\n([\\s\\S]*?)(?=^\\s*##\\s+|$)`, "im");
  const match = re.exec(String(markdown ?? ""));
  if (!match) return "";
  for (const raw of match[1].split(/\r?\n/)) {
    const line = raw.trim().replace(/^[-*]\s+/, "").trim();
    if (line && !line.startsWith("#")) return cleanNoteLine(line, 120);
  }
  return "";
}

function checkedSummary(resolution, noGit) {
  const parts = [];
  const check = resolution?.check;
  if (check) {
    const pass = Number(check.counts?.pass);
    const total = Number(check.counts?.total);
    const ranTests = Number(check.ran?.tests);
    if (Number.isFinite(pass) && Number.isFinite(total) && total > 0) parts.push(`${pass}/${total} tests pass`);
    else if (Number.isFinite(ranTests) && ranTests > 0) parts.push(`${ranTests} test(s) pass`);
    else parts.push("bh check pass");
  }
  if (resolution?.gate?.verdict) parts.push(`QA ${resolution.gate.verdict}`);
  if (parts.length) return parts.join(", ");
  const fromSummary = sectionFirstLine(resolution?.summary, "How it was checked");
  return fromSummary || (noGit ? "" : "post-merge check pass");
}

const withPeriod = (s) => (/[.!?]$/.test(s) ? s : `${s}.`);

export function formatShipChatNote(root, task, { stat = null, milestone = null, resolution = null, resolved = false, noGit = false } = {}) {
  const title = cleanNoteLine(task?.title || task?.id || "task", 120);
  const head = `Shipped ${title}${milestone != null ? ` milestone ${milestone}` : ""}${stat ? `: ${stat.files} files, +${stat.added} −${stat.removed}` : ""}${resolved ? ". The Goal is resolved" : ""}.`;
  const changed = sectionFirstLine(resolution?.summary, "What changed");
  const checked = checkedSummary(resolution, noGit);
  const cost = `Cost: $${Number(T.totalsOf(root, task).spendUsd || 0).toFixed(2)}.`;
  const parts = [head];
  if (changed) parts.push(withPeriod(changed));
  if (checked) parts.push(withPeriod(`Checked: ${checked}`));
  parts.push(cost);
  return parts.join(" ");
}

const shipKey = (item) => `${item.thread}#${item.milestone ?? ""}`;
const oldestFirst = (a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0);

function nextReadyShipItem(root, attempted) {
  return readyShipItems(root).filter((item) => !attempted.has(shipKey(item))).sort(oldestFirst)[0] ?? null;
}

/** Ships one queue item; `{ busy: true }` when another `bh ship` holds the lock, a failure entry when it throws. */
function shipOne(root, item, opts) {
  try {
    return shipThread(root, item.thread, opts);
  } catch (e) {
    const reason = e?.message ?? String(e);
    return /Another bh ship is running/.test(reason) ? { busy: true } : { ok: false, state: "failed", reason };
  }
}

export function drainShipQueue(root, { hc = team.hc, runCheck = null, push = null, runInstall = null, install = true, commits = null, git = null } = {}) {
  root = shipRoot(root);
  const attempted = new Set();
  const out = { shipped: [], failed: [], reopened: [] };
  for (let item = nextReadyShipItem(root, attempted); item; item = nextReadyShipItem(root, attempted)) {
    const gate = checkAutoShipGate(root, { commits, git });
    if (!gate.ok) return { ok: false, paused: true, newlyPaused: gate.newlyPaused, reason: gate.reason, regrets: gate.regrets, ...out, busy: false };
    attempted.add(shipKey(item));
    const res = shipOne(root, item, { hc, runCheck, push, runInstall, install });
    if (res.busy) return { ok: true, busy: true, paused: false, ...out };
    if (res.skipped) continue;
    const entry = { thread: item.thread, milestone: item.milestone ?? null, ...res };
    (res.ok ? out.shipped : res.state === "reopened" ? out.reopened : out.failed).push(entry);
    // Main was merged locally but not pushed (or installed): later items must not stack on it.
    if (res.installFailed || res.localMerged) break;
  }
  return { ok: out.failed.length === 0, paused: false, busy: false, ...out };
}

function cleanAutoShipEnv() {
  const env = { ...process.env };
  for (const key of STRIP_AGENT_ENV) delete env[key];
  return env;
}

export function triggerAutoShip(root, { spawnFn = spawn, noPush = false, noInstall = false } = {}) {
  if (process.env.BH_NO_AUTO_SHIP === "1") return { triggered: false, reason: "disabled" };
  try {
    const args = [BH, "ship", "drain", ...(noPush ? ["--no-push"] : []), ...(noInstall ? ["--no-install"] : [])];
    const child = spawnFn(process.execPath, args, { cwd: shipRoot(root), detached: true, stdio: "ignore", env: cleanAutoShipEnv(), windowsHide: true });
    child?.on?.("error", () => {});
    child?.unref?.();
    return { triggered: true, pid: child?.pid ?? null };
  } catch (e) {
    return { triggered: false, reason: e?.message ?? String(e) };
  }
}
