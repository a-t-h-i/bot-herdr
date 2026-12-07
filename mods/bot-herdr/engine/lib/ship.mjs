// bh ship: Main's merge-and-push queue. A thread lead's `bh task resolve` puts a resolved thread
// here (.bot-herdr/ship/queue.json) and tells Main; `bh ship <thread>` merges it into main in an
// integration worktree, checks it there, fast-forwards main, pushes, and cleans the thread up. A
// conflict or a failing check reopens the thread and wakes its lead instead.

import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { BH, DATA, accessOf, exists, now, readJson, sh, store, withLock, writeJson } from "./core.mjs";
import { canonicalProjectDir } from "./ask.mjs";
import * as convo from "./convo.mjs";
import * as T from "./tasks.mjs";
import * as team from "./team.mjs";
import { liveTerminals, wakeThread } from "./thread.mjs";
import { tail } from "../scripts/lib/common.mjs";

export const SHIP_STATES = ["ready", "shipping", "shipped", "reopened", "failed"];
export const shipQueueFile = (root) => store(root, "ship", "queue.json");
const claimFile = (root) => store(root, "ship", "ship.lock");
export const rollbackRef = (id) => `refs/bot-herdr/shipped/${id}`;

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

/** Changes a thread's newest queue entry (made when the thread was never queued). */
export function updateShipItem(root, thread, patch) {
  const file = shipQueueFile(root);
  return withLock(file, () => {
    const list = readShipQueue(root);
    let item = list.findLast((x) => x.thread === thread);
    if (!item) list.push((item = { thread, kind: "task", milestone: null, at: now(), state: "ready", note: "" }));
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

/** Stops and removes the thread's lead terminal when it is alive; its conversation.jsonl stays. */
function stopLead(task, hc) {
  try {
    const lead = task.lead ?? {};
    const mine = (t) => (t.labels?.["bot-herdr.thread"] === task.id && t.labels?.["bot-herdr.role"] === "sub") || (lead.address && t.address === lead.address) || (lead.name && t.name === lead.name);
    const live = liveTerminals(hc).find((t) => isLive(t) && mine(t));
    if (!live) return false;
    hc(["kill", live.address]);
    hc(["rm", live.address]);
    return true;
  } catch {
    return false;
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
 * `bh check` ({ exit, out }); `push` overrides Settings → Ship → Push after merge.
 */
export function shipThread(root, threadId, { hc = team.hc, runCheck = null, push = null } = {}) {
  return exclusiveShip(root, () => {
    const task = T.loadTask(root, threadId);
    const resolution = readJson(store(root, "tasks", task.id, "resolution.json"), null);
    if (!resolution) return { ok: false, state: null, reason: `${task.id} has no resolution.json: its lead runs bh task resolve first.` };
    updateShipItem(root, task.id, { state: "shipping", note: "" });
    if (!task.git || resolution.noGit) return shipNoGit(root, task, hc);
    return shipGit(root, task, resolution, { hc, runCheck, push });
  });
}

function failed(root, id, reason, extra = {}) {
  updateShipItem(root, id, { state: "failed", note: reason });
  return { ok: false, state: "failed", reason, ...extra };
}

/** Marks the thread shipped and done, and says so in Main's conversation. */
function finish(root, task, text) {
  updateShipItem(root, task.id, { state: "shipped", note: "" });
  T.updateTask(root, task.id, (t) => T.setStatus(t, "done"));
  convo.appendTurn(root, "main", { role: "system", from: "ship", text, tools: [], ref: task.id });
}

function shipNoGit(root, task, hc) {
  stopLead(task, hc);
  finish(root, task, `Shipped ${task.title}.`);
  return { ok: true, state: "shipped", noGit: true };
}

function shipGit(root, task, resolution, { hc, runCheck, push }) {
  const id = task.id;
  const main = mainBranchOf(root, task);
  const stale = staleResolution(root, task, resolution);
  if (stale) return failed(root, id, stale);
  const remote = (push ?? accessOf().shipPush) ? remoteOf(root) : null;
  const diverged = remote ? remoteDivergence(root, remote, main) : "";
  if (diverged) return failed(root, id, diverged);
  const merged = integrate(root, task, main, runCheck);
  if (!merged.ok) return merged.reopen ? reopened(root, id, merged.reason, hc) : failed(root, id, merged.reason);
  const refused = land(root, task, main, merged);
  if (refused) {
    dropWorktree(root, merged.path);
    return failed(root, id, refused);
  }
  dropWorktree(root, merged.path);
  const pushError = remote ? pushMain(root, remote, main) : "";
  if (pushError) {
    // The local merge, rollback ref and thread branch stay for a retry; no lead is left behind.
    stopLead(task, hc);
    return failed(root, id, pushError, { localMerged: true, head: merged.head, rollback: rollbackRef(id) });
  }
  dropThread(root, task);
  return shipped(root, task, main, merged, hc);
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
  const merge = git(path, [...gitIdentity(path), "merge", "--no-ff", task.git.branch, "-m", `Ship ${task.title} (${task.id})`]);
  if (merge.code !== 0) return conflictOf(root, path, merge);
  const check = runCheck ? runCheck(path, main) : defaultCheck(path, main);
  if (Number(check?.exit ?? 1) !== 0) {
    dropWorktree(root, path);
    return { ok: false, reopen: true, reason: `The post-merge bh check failed on ${main}:\n${tail(String(check?.out ?? ""), 40)}` };
  }
  const head = gitOut(path, ["rev-parse", "HEAD"]);
  return { ok: true, path, head, stat: statOf(gitOut(path, ["diff", "--shortstat", `${main}..${head}`])) };
}

function conflictOf(root, path, merge) {
  const files = gitOut(path, ["diff", "--name-only", "--diff-filter=U"]).split("\n").filter(Boolean);
  git(path, ["merge", "--abort"]);
  dropWorktree(root, path);
  if (!files.length) return { ok: false, reason: `the ship merge failed: ${firstLine(merge)}` };
  return { ok: false, reopen: true, reason: `Shipping hit merge conflicts with main in: ${files.join(", ")}. Merge main into the thread branch, fix them, commit, check and resolve again.` };
}

/** The post-merge `bh check` against main, in the integration worktree and tied to no task. */
function defaultCheck(cwd, main) {
  const env = { ...process.env, FORCE_COLOR: "0" };
  for (const key of ["BH_TASK", "BH_THREAD", "BH_STEP", "NODE_TEST_CONTEXT"]) delete env[key];
  const r = spawnSync(process.execPath, [BH, "check", "--base", main, "--no-task"], { cwd, encoding: "utf8", timeout: 900000, env, windowsHide: true });
  return { exit: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** `+1 −1` numbers from `git diff --shortstat`. */
function statOf(text) {
  const m = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(String(text ?? ""));
  return { files: Number(m?.[1] ?? 0), added: Number(m?.[2] ?? 0), removed: Number(m?.[3] ?? 0) };
}

/** Main's checkout fast-forwarded to the integration head, with a rollback ref; why not, or "". */
function land(root, task, main, merged) {
  const dirty = dirtyFiles(root);
  if (dirty.length) return `main checkout is dirty (${dirty.slice(0, 5).join(", ")})`;
  if (gitOut(root, ["branch", "--show-current"]) !== main) {
    const out = git(root, ["checkout", "-q", main]);
    if (out.code !== 0) return `could not check out ${main}: ${firstLine(out)}`;
  }
  const ff = git(root, ["merge", "--ff-only", merged.head]);
  if (ff.code !== 0) return `${main} could not fast-forward to ${merged.head.slice(0, 7)}: ${firstLine(ff)}`;
  git(root, ["update-ref", rollbackRef(task.id), merged.head]);
  return "";
}

function dropWorktree(root, path) {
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
  const r = git(root, ["push", remote, main], { env: noPrompt(), timeout: 30000 });
  return r.code === 0 ? "" : `git push ${remote} ${main} failed (the merge is kept locally): ${firstLine(r)}`;
}

function shipped(root, task, main, merged, hc) {
  const { head, stat } = merged;
  stopLead(task, hc);
  finish(root, task, `Shipped ${task.title}: ${stat.files} files, +${stat.added} −${stat.removed}.`);
  writeJson(join(DATA, "events", projectHash(root), `${Date.now()}-git-push.json`), { kind: "git-push", at: now(), project: root, branch: main, head, thread: task.id });
  return { ok: true, state: "shipped", head, stat, rollback: rollbackRef(task.id) };
}

function reopened(root, id, reason, hc) {
  reopenShip(root, id, reason, { hc });
  return { ok: false, state: "reopened", reason };
}

/** Sends a thread back to its lead: queue entry reopened, task active, a blocker on its board, its lead woken. */
export function reopenShip(root, threadId, reason, { hc = team.hc } = {}) {
  const item = updateShipItem(root, threadId, { state: "reopened", note: reason });
  T.updateTask(root, threadId, (t) => T.setStatus(t, "active"));
  T.post(root, threadId, { kind: "blocker", text: reason, from: "ship" });
  let woke;
  try {
    woke = wakeThread(root, threadId, { message: `Reopened: ${reason}`, hc });
  } catch (e) {
    woke = { error: e.message };
  }
  return { ...item, woke };
}
