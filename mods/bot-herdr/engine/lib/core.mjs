// Where things live and the small helpers every command uses.
//
// The engine sits in the mod: <app home>/mods/bot-herdr/engine. What belongs to the user
// (the roster, settings, replies, questions) is kept under <app home>/data/bot-herdr. What
// belongs to a project (tasks, plans, knowledge, scripts) is kept in the project, in .bot-herdr/.

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ENGINE = dirname(dirname(fileURLToPath(import.meta.url)));
export const BH = join(ENGINE, "bh.mjs");

/** The app home an engine really belongs to: the root when it sits inside a herdr app checkout
    (settings.json or layouts/, and no package.json — a repo engine belongs to the user's home,
    not the checkout), else null. */
export function appHomeRoot(engine) {
  const root = resolve(engine, "..", "..", "..");
  if (existsSync(join(root, "package.json"))) return null;
  return existsSync(join(root, "settings.json")) || existsSync(join(root, "layouts")) ? root : null;
}

/** herdr's app home: BH_APP_HOME wins, then an engine inside a herdr app checkout, then the
    user's HERDR_APP_HOME or ~/.config/herdr-app. */
export const APP_HOME = process.env.BH_APP_HOME
  || appHomeRoot(ENGINE)
  || process.env.HERDR_APP_HOME
  || join(homedir(), ".config", "herdr-app");
export const DATA = join(APP_HOME, "data", "bot-herdr");

/**
 * How agents run (Settings → How agents run): headless (the default) or as their CLI, and what
 * they may do without asking: standard (the default) or full, plus commands the user allowed.
 */
export function accessOf() {
  const cfg = readJson(join(DATA, "config.json"), {}) ?? {};
  const saved = cfg.agents ?? {};
  return {
    access: saved.access === "full" ? "full" : "standard",
    allow: Array.isArray(saved.allow) ? saved.allow.map((x) => String(x).trim()).filter(Boolean) : [],
    headless: saved.headless !== false,
    // Settings → Git isolation: a new task's own worktree (the default), or branch, or neither.
    git: ["off", "branch", "worktree"].includes(saved.git) ? saved.git : "worktree",
    // Settings → Repo history: .bot-herdr/ committed and pushed with the project, unless turned off.
    repoHistory: saved.repoHistory !== false,
    // Settings → Ship → Push after merge: `bh ship` pushes main to its remote, unless turned off.
    shipPush: saved.shipPush !== false && cfg.ship?.pushAfterMerge !== false,
  };
}

/**
 * The compaction marker one lead consumes: a task or goal thread's own, or a project's Main
 * (`main-<12 hex of the project folder>`), so concurrent leads never overwrite each other's.
 */
export function compactMarkerPath(root, thread = null) {
  const key = thread && thread !== "main"
    ? String(thread).replace(/[\\/]/g, "_")
    : `main-${createHash("sha1").update(String(root).replace(/\\/g, "/").toLowerCase()).digest("hex").slice(0, 12)}`;
  return join(DATA, "sessions", "compact-pending", `${key}.json`);
}

/** The command an agent types to run bh. */
export const bhCommand = () => `node "${BH.replace(/\\/g, "/")}"`;

/**
 * The git work tree around `cwd` (a task's own worktree stays itself: its files are there), else
 * `cwd`. A walk up looking for `.git` finds the same folder as `git rev-parse --show-toplevel`,
 * without starting git: a folder with `.git` is the root, and so is a worktree's `.git` file.
 */
export function projectRoot(cwd = process.cwd()) {
  const start = resolve(cwd);
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return start;
  }
}

/**
 * The project's .bot-herdr folder (made on first use), or a path inside it. A task's worktree
 * (.bot-herdr/worktrees/<branch>) keeps its tasks and plans in the project it was made from.
 */
export function store(root, ...parts) {
  const inWorktree = /^(.*?)[\\/]\.bot-herdr[\\/]worktrees[\\/]/.exec(`${root}/`);
  return join(inWorktree ? inWorktree[1] : root, ".bot-herdr", ...parts);
}

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function readJson(path, fallback = null) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

/** Writes JSON whole or not at all (a temporary file, then a rename). */
export function writeJson(path, value) {
  ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, path);
}

export function writeText(path, text) {
  ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

export function readText(path, fallback = "") {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return fallback;
  }
}

export function appendJsonl(path, value) {
  ensureDir(dirname(path));
  appendFileSync(path, JSON.stringify(value) + "\n");
}

const SLEEP = new Int32Array(new SharedArrayBuffer(4)); // for Atomics.wait: a synchronous sleep
const LOCK_WAIT_MS = 30_000; // well past a stale lock's age, so contention or a killed command never fails the next
const LOCK_STALE_MS = 10_000;
// On Windows a lock file another process is deleting makes an exclusive create fail with EPERM
// (or EACCES); EBUSY is what a delete of a file still open comes back as. All mean "held, wait".
const HELD = new Set(["EEXIST", "EPERM", "EACCES"]);
const BUSY = new Set(["EPERM", "EBUSY", "EACCES"]);

/**
 * Runs `fn` holding `<path>.lock`, so two commands never read-modify-write one file at once. The
 * lock is a file made exclusively and stamped with this command's token; it is removed only while
 * it still carries that token, and a lock older than 10 s (its holder died) is cleared by one
 * waiter at a time under a `<lock>.takeover` mutex. Returns what `fn` returned.
 */
export function withLock(path, fn) {
  const lock = `${path}.lock`;
  ensureDir(dirname(lock));
  const token = `${process.pid} ${randomUUID()}`;
  const until = performance.now() + LOCK_WAIT_MS; // monotonic: a suspend never eats the wait
  let fd;
  while (fd === undefined) {
    try {
      fd = take(lock, token);
    } catch (e) {
      if (!HELD.has(e.code)) throw e;
      if (clearStaleLock(lock)) continue;
      if (performance.now() >= until) throw new Error(`bh: ${path} is locked by another command; try again`);
      Atomics.wait(SLEEP, 0, 0, 10 + Math.floor(Math.random() * 30)); // jitter: waiters never retry in lockstep
    }
  }
  try {
    return fn();
  } finally {
    closeSync(fd);
    release(lock, token);
  }
}

/** Makes `<lock>` and stamps it; a write that fails closes and removes it rather than leaving it behind. */
function take(lock, token) {
  const fd = openSync(lock, "wx");
  try {
    writeFileSync(fd, token);
    return fd;
  } catch (e) {
    closeSync(fd);
    try {
      unlinkSync(lock);
    } catch {}
    throw e;
  }
}

/** Removes the lock while it is still ours; a delete another process is holding open is retried for 1 s. */
function release(lock, token) {
  const until = performance.now() + 1000;
  for (;;) {
    try {
      if (readFileSync(lock, "utf8") !== token) return; // taken over: not ours to remove
      unlinkSync(lock);
      return;
    } catch (e) {
      if (e.code === "ENOENT" || !BUSY.has(e.code) || performance.now() >= until) return;
      Atomics.wait(SLEEP, 0, 0, 25);
    }
  }
}

/**
 * Clears a lock older than 10 s from a dead command, one waiter at a time: it must hold
 * `<lock>.takeover` first, so two waiters can never rename each other's fresh lock. The lock is
 * renamed away and its token compared; a fresh lock renamed by mistake is given back. True when
 * there is no lock left to wait for.
 */
function clearStaleLock(lock) {
  const guard = `${lock}.takeover`;
  let fd;
  try {
    fd = openSync(guard, "wx");
  } catch (e) {
    if (!HELD.has(e.code)) return false;
    removeIfOld(guard); // a cleaner that died never blocks the next one
    return false;
  }
  try {
    let token;
    try {
      token = readFileSync(lock, "utf8");
    } catch {
      return true; // gone already: try to create it at once
    }
    if (Date.now() - statSync(lock).mtimeMs < staleAfter(token)) return false;
    const stale = `${lock}.${process.pid}.${randomUUID().slice(0, 8)}.stale`;
    renameSync(lock, stale);
    if (readFileSync(stale, "utf8") !== token) {
      // Not the file we inspected: give it back, but a link fails when another waiter took the lock,
      // so never replace a fresh holder's lock with this one.
      try {
        linkSync(stale, lock);
      } catch {}
      try {
        unlinkSync(stale);
      } catch {}
      return false;
    }
    unlinkSync(stale);
    return true;
  } catch {
    return false;
  } finally {
    closeSync(fd);
    try {
      unlinkSync(guard);
    } catch {}
  }
}

/**
 * How old a lock must be to clear. A lock whose stamped holder still runs never is: the wall clock
 * jumps across a suspend (Android, laptops) by hours, so age alone would clear a live holder mid-write.
 */
function staleAfter(token) {
  const pid = Number(/^(\d+) /.exec(token)?.[1]);
  return pid && pid !== process.pid && alive(pid) ? Infinity : LOCK_STALE_MS;
}

/** Whether a process runs: signal 0 checks without sending; EPERM means it runs as another user. */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** Removes a file older than the stale age: a takeover mutex whose holder died must not block forever. */
function removeIfOld(file) {
  try {
    if (Date.now() - statSync(file).mtimeMs >= LOCK_STALE_MS) unlinkSync(file);
  } catch {}
}

export function readJsonl(path) {
  return readText(path).split("\n").filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

export function listDir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export const exists = existsSync;

export const now = () => new Date().toISOString();

/** A short, sortable id: a prefix, the date and a random tail. */
export function newId(prefix) {
  const d = new Date();
  const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  return `${prefix}-${day}-${Math.random().toString(36).slice(2, 6)}`;
}

/** A title from a request's first words, when no one gave one. */
export function titleFrom(text, words = 6) {
  const clean = String(text ?? "").replace(/[`*_#>[\]()]/g, " ").replace(/\s+/g, " ").trim();
  const picked = clean.split(" ").slice(0, words).join(" ");
  return (picked.charAt(0).toUpperCase() + picked.slice(1)).replace(/[.,;:!?-]+$/, "") || "Untitled";
}

/**
 * Arguments: `--flag value`, `--flag=value`, bare `--flag` (true), repeated flags collect into
 * arrays when `many` names them, and `-m <message>` is `--message`. Everything else is positional.
 */
export const BOOLEANS = ["json", "all", "review", "multi", "force", "on", "off"];

export function parseArgs(argv, many = [], booleans = BOOLEANS) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      rest.push(...argv.slice(i + 1));
      break;
    }
    if (a === "-m" && argv[i + 1] !== undefined) {
      flags.message = argv[++i];
      continue;
    }
    const m = /^--([a-z][\w-]*)(?:=(.*))?$/i.exec(a);
    if (!m) {
      rest.push(a);
      continue;
    }
    const key = m[1];
    let value = m[2];
    if (value === undefined) value = !booleans.includes(key) && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    if (many.includes(key)) (flags[key] ??= []).push(value);
    else flags[key] = value;
  }
  return { flags, rest };
}

/**
 * Text from `--data` (URI-encoded, what the mod passes: no quoting trouble on any OS), else
 * `--file`, else the positional words, else stdin when it is piped.
 */
export function bodyText(flags, rest) {
  if (typeof flags.data === "string") return decodeURIComponent(flags.data);
  if (typeof flags.file === "string") return readFileSync(flags.file, "utf8");
  if (rest.length) return rest.join(" ");
  if (!process.stdin.isTTY) {
    try {
      return readFileSync(0, "utf8");
    } catch {
      return "";
    }
  }
  return "";
}

/** The terminal this command runs in (herdr-core sets it), or null outside one. */
export const myAddress = () => process.env.HC_TERMINAL_ID || null;

export function sh(cmd, args, opts = {}) {
  try {
    return { code: 0, out: execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, ...opts }), timedOut: false, signal: null };
  } catch (e) {
    const timedOut = Boolean(e.code === "ETIMEDOUT" || e.signal === "SIGTERM" || e.signal === "SIGKILL");
    return { code: e.status ?? 1, out: String(e.stdout ?? ""), err: String(e.stderr ?? e.message ?? ""), timedOut, signal: e.signal ?? null };
  }
}

export class UsageError extends Error {}
export function need(value, usage) {
  if (value === undefined || value === null || value === "" || value === true) throw new UsageError(usage);
  return value;
}
