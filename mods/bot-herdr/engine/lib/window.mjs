// A second herdr-app window for one space (`bh window open`). Each window gets its own light
// HERDR_APP_HOME under <base>/cache/bot-herdr-windows/<key>: its own socket, view, window bounds
// and shared prefs, with the mods, layouts, themes and data/bot-herdr linked back to the base
// home. Terminals stay shared because HC_SOCKET and HOME are left alone, so herdr-core is one.
// The homes sit beside cache/bot-herdr-bin, never inside data/bot-herdr: linking data back would
// otherwise make a cycle. Nothing here imports install.mjs: installed mods do not carry it.

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, lstatSync, realpathSync, rmdirSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, resolve, win32 } from "node:path";
import { APP_HOME, ensureDir, readJson, writeJson } from "./core.mjs";
import { resolveFolder } from "./files.mjs";

export const WINDOWS_SUBDIR = join("cache", "bot-herdr-windows");
export const WINDOW_META = ".bot-herdr-window.json";

const SHARED_DIRS = ["mods", "layouts", "themes", "icons"];
const LINKED_CONFIGS = ["settings.json", "keys.json", "programs.json"];
const COPIED_CONFIGS = ["update-notes.json", "seen.json", "installed.json"];
const ROSTER_KEYS = ["bot-herdr.agents", "bot-herdr.headless", "bot-herdr.routing", "bot-herdr.orchestrator"];
const TRANSIENT_KEYS = [
  "bot-herdr.toast", "bot-herdr.lightbox", "bot-herdr.open-thread", "bot-herdr.thread-shown", "bot-herdr.open-task",
  "bot-herdr.open-work", "bot-herdr.outgoing", "bot-herdr.focus", "bot-herdr.hold", "bot-herdr.picked", "bot-herdr.pick-refresh",
];
const CALLER_ONLY_ENV = [
  "HC_SESSION", "HC_RUNTIME", "HC_SCOPE", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET",
  "BH_AGENT", "BH_ROLE", "BH_THREAD", "BH_TASK", "BH_STEP", "BH_PARENT", "BH_SPAWN_DEPTH", "BH_LEAD", "BH_NAME", "BH_OUT",
];
const ASK_TIMEOUT_MS = 10000;

/** One spelling per folder: forward slashes, no trailing slash but on a root, lower case on Windows. */
export function normalizeFolderPath(folder, platform = process.platform) {
  const text = String(folder ?? "").trim();
  if (!text) return "";
  let path = text.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!path || /^[A-Za-z]:$/.test(path)) path += "/";
  return platform === "win32" ? path.toLowerCase() : path;
}

/** The `herdr-app` to run: HERDR_APP_BIN, then PATH, then the usual install folders, else the bare name. */
export function resolveHerdrAppBin({ env = process.env, platform = process.platform, home = homedir(), exists = existsSync } = {}) {
  const override = String(env.HERDR_APP_BIN ?? "").trim();
  if (override) return override;
  const found = [...pathCandidates(env, platform), ...defaultBins(env, platform, home)].find((file) => exists(file));
  return found ?? "herdr-app";
}

function pathCandidates(env, platform) {
  const P = platform === "win32" ? win32 : posix;
  const suffixes = platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  const dirs = String(env.PATH ?? env.Path ?? "").split(P.delimiter).filter(Boolean);
  return dirs.flatMap((dir) => suffixes.map((suffix) => P.join(dir, `herdr-app${suffix}`)));
}

function defaultBins(env, platform, home) {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || win32.join(home, "AppData", "Local");
    return [win32.join(local, "Programs", "herdr-app", "herdr-app.exe"), win32.join(local, "herdr-app", "herdr-app.exe")];
  }
  const mac = platform === "darwin"
    ? ["/Applications/Herdr.app/Contents/MacOS/herdr-app", posix.join(home, "Applications", "Herdr.app", "Contents", "MacOS", "herdr-app")]
    : [];
  return [...mac, posix.join(home, ".local", "bin", "herdr-app")];
}

/** The main app home, even when asked from a window this module opened: windows never nest. */
export function resolveBaseAppHome({ appHome = null, env = process.env } = {}) {
  const start = resolve(appHome || env.BH_APP_HOME || APP_HOME);
  const meta = existsSync(start) ? readJson(join(start, WINDOW_META), null) : null;
  if (typeof meta?.baseHome === "string" && meta.baseHome && existsSync(meta.baseHome)) return resolve(meta.baseHome);
  const nested = /^(.*?)[\\/]cache[\\/]bot-herdr-windows[\\/]/.exec(start);
  return resolve(nested ? nested[1] : start);
}

/** Where one space's (or folder's) window keeps its home, the same every time. */
export function windowHomeFor(baseHome, { spaceId = null, folder = null, platform = process.platform } = {}) {
  return join(baseHome, WINDOWS_SUBDIR, windowKey(spaceId, folder, platform));
}

const sha1 = (text) => createHash("sha1").update(String(text)).digest("hex");

function windowKey(spaceId, folder, platform) {
  if (!spaceId) return `folder-${sha1(normalizeFolderPath(folder, platform)).slice(0, 16)}`;
  const id = String(spaceId);
  if (/^[A-Za-z0-9._-]{1,64}$/.test(id) && !/^\.+$/.test(id)) return id;
  const slug = id.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|-+$/g, "").slice(0, 40) || "space";
  return `${slug}-${sha1(id).slice(0, 8)}`;
}

/** The window's environment: its own app home, the base home for bh, none of the caller's terminal or agent task; user BH_* settings stay. */
export function windowLaunchEnv(baseHome, winHome, env = process.env) {
  const next = { ...env };
  for (const key of CALLER_ONLY_ENV) delete next[key];
  return { ...next, HERDR_APP_HOME: winHome, BH_APP_HOME: baseHome };
}

/** Whether dst is already a link (symlink or junction) to src. */
function linksTo(src, dst, platform) {
  try {
    if (!lstatSync(dst).isSymbolicLink()) return false;
    const same = (p) => (platform === "win32" ? realpathSync(p).toLowerCase() : realpathSync(p));
    return same(dst) === same(src);
  } catch {
    return false;
  }
}

/** Removes dst only when it is a link; what it points at is never touched. */
function dropLink(dst) {
  let stat;
  try {
    stat = lstatSync(dst);
  } catch {
    return;
  }
  if (!stat.isSymbolicLink()) return;
  try {
    unlinkSync(dst);
  } catch {
    rmdirSync(dst);
  }
}

/** Links a folder (a junction on Windows: no admin needed), else copies it when allowed. */
export function linkDir(src, dst, { platform = process.platform, allowCopyFallback = true } = {}) {
  if (linksTo(src, dst, platform)) return { linked: true, copied: false };
  dropLink(dst);
  try {
    symlinkSync(resolve(src), dst, platform === "win32" ? "junction" : "dir");
    return { linked: true, copied: false };
  } catch {
    if (!allowCopyFallback) return { linked: false, copied: false };
    cpSync(src, dst, { recursive: true });
    return { linked: false, copied: true };
  }
}

/** Shares one config file: a copy on Windows or when asked, else a symlink (a copy when that fails). */
export function shareConfigFile(src, dst, { platform = process.platform, alwaysCopy = false } = {}) {
  if (!existsSync(src)) return "skipped";
  if (alwaysCopy || platform === "win32") return copyOver(src, dst);
  if (linksTo(src, dst, platform)) return "linked";
  dropLink(dst);
  try {
    symlinkSync(resolve(src), dst);
    return "linked";
  } catch {
    return copyOver(src, dst);
  }
}

function copyOver(src, dst) {
  dropLink(dst); // never write through a link into the base home's file
  copyFileSync(src, dst);
  return "copied";
}

/** The window's own view.json: the spaces and tabs of the home that holds this space, showing it. */
export function seedViewJson(viewHome, winHome, spaceId) {
  const base = readJson(join(viewHome, "view.json"), {}) ?? {};
  writeJson(join(winHome, "view.json"), { ...base, active: spaceId });
}

/** The window's own shared.json: the base's prefs and roster, its own state, no one-shot keys. */
export function seedSharedJson(baseHome, winHome) {
  const base = readJson(join(baseHome, "shared.json"), {}) ?? {};
  const next = { ...base, ...(readJson(join(winHome, "shared.json"), {}) ?? {}) };
  for (const key of ROSTER_KEYS) {
    if (key in base) next[key] = base[key];
    else delete next[key];
  }
  for (const key of TRANSIENT_KEYS) delete next[key];
  writeJson(join(winHome, "shared.json"), { ...next, layout: "bot-herdr", "frame.welcomed": "finished" });
}

/** The window's bounds: kept once it has them, else the base window's moved down and right a little. */
export function seedWindowJson(baseHome, winHome) {
  if (existsSync(join(winHome, "window.json"))) return;
  const base = readJson(join(baseHome, "window.json"), null);
  if (!base || typeof base !== "object") return;
  const next = { ...base };
  if (Array.isArray(base.bounds) && base.bounds.length >= 2) next.bounds = [base.bounds[0] + 32, base.bounds[1] + 32, ...base.bounds.slice(2)];
  if (base.state === "maximized") next.state = "normal";
  writeJson(join(winHome, "window.json"), next);
}

/** Builds (or refreshes) one window's home; its socket is never linked, so it is its own window. */
export function prepareWindowHome({ baseHome, winHome, spaceId, folder = null, viewHome = baseHome, platform = process.platform, link = linkDir }) {
  ensureDir(join(winHome, "data"));
  ensureDir(join(baseHome, "data", "bot-herdr"));
  linkSharedDirs(baseHome, winHome, platform, link);
  const data = link(join(baseHome, "data", "bot-herdr"), join(winHome, "data", "bot-herdr"), { platform, allowCopyFallback: false });
  for (const name of LINKED_CONFIGS) shareConfigFile(join(baseHome, name), join(winHome, name), { platform, alwaysCopy: false });
  for (const name of COPIED_CONFIGS) shareConfigFile(join(baseHome, name), join(winHome, name), { platform, alwaysCopy: true });
  seedViewJson(viewHome, winHome, spaceId);
  seedSharedJson(baseHome, winHome);
  seedWindowJson(baseHome, winHome);
  writeJson(join(winHome, WINDOW_META), { baseHome, spaceId, folder, updatedAt: new Date().toISOString() });
  return { appHome: winHome, baseHome, dataLinked: Boolean(data?.linked) };
}

function linkSharedDirs(baseHome, winHome, platform, link) {
  for (const name of SHARED_DIRS) {
    if (existsSync(join(baseHome, name))) link(join(baseHome, name), join(winHome, name), { platform, allowCopyFallback: true });
  }
}

/** Opens a window on a space (or a folder's space), or brings forward the one already showing it. */
export function openWindow({ spaceId = null, folder = null, name = null, appHome = null, env = process.env, platform = process.platform, io = defaultWindowIo() } = {}) {
  if (!spaceId && !folder) throw new Error("Name a space or a folder to open in a new window.");
  const baseHome = resolveBaseAppHome({ appHome, env });
  const ctx = { env, platform, io, name, baseHome, callerHome: env.HERDR_APP_HOME || baseHome, folder: targetFolder(spaceId, folder), created: false };
  ctx.bin = io.resolveBin(env, platform);
  ctx.spaceId = spaceId || spaceForFolder(ctx);
  ctx.winHome = windowHomeFor(baseHome, { spaceId: ctx.spaceId, folder: ctx.folder, platform });
  return focusBaseWindow(ctx) ?? focusOwnWindow(ctx) ?? launchWindow(ctx);
}

/** The folder to open, resolved; opening by folder needs it to be a folder on this machine. */
function targetFolder(spaceId, folder) {
  if (!folder) return null;
  const path = resolveFolder(folder);
  if (!spaceId && !isDirectory(path)) throw new Error(`${path} is not a folder on this machine.`);
  return path;
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

const homeEnv = (ctx, home) => windowLaunchEnv(ctx.baseHome, home, ctx.env);

/** The local space already on this folder, else a new one made in the open window without switching to it. */
function spaceForFolder(ctx) {
  const homes = [...new Set([ctx.baseHome, ctx.callerHome])];
  const listings = homes.map((home) => ({ home, spaces: ctx.io.listSpaces(ctx.bin, homeEnv(ctx, home)) })).filter((x) => Array.isArray(x.spaces));
  const existing = existingFolderSpace(ctx, listings);
  if (existing) return existing;
  const home = listings[0]?.home ?? ctx.callerHome;
  ctx.spaceHome = home;
  const made = ctx.io.createSpace(ctx.bin, { folder: ctx.folder, focus: false, ...(ctx.name ? { name: ctx.name } : {}) }, homeEnv(ctx, home));
  ctx.created = true;
  const id = made?.space ?? made?.id ?? matchFolder(ctx.io.listSpaces(ctx.bin, homeEnv(ctx, home)), ctx.folder, ctx.platform);
  if (!id) throw new Error(`herdr-app made no space for ${ctx.folder}.`);
  return String(id);
}

/** The first answering home's space on this folder, remembering which home holds it. */
function existingFolderSpace(ctx, listings) {
  for (const { home, spaces } of listings) {
    const id = matchFolder(spaces, ctx.folder, ctx.platform);
    if (!id) continue;
    ctx.spaceHome = home;
    return id;
  }
  return null;
}

function matchFolder(spaces, folder, platform) {
  const want = normalizeFolderPath(folder, platform);
  const hit = (Array.isArray(spaces) ? spaces : []).find((s) => s && !s.machine && normalizeFolderPath(s.folder, platform) === want);
  return hit ? String(hit.id) : null;
}

/** From a second window: the main window already shows this space, so it comes forward instead. */
function focusBaseWindow(ctx) {
  if (normalizeFolderPath(ctx.callerHome, ctx.platform) === normalizeFolderPath(ctx.baseHome, ctx.platform)) return null;
  const env = homeEnv(ctx, ctx.baseHome);
  if (ctx.io.status(ctx.bin, env)?.space !== ctx.spaceId) return null;
  ctx.io.launchDetached(ctx.bin, env, ctx.baseHome);
  return result(ctx, "focused", ctx.baseHome, true);
}

/** This space's window is already open: show the space there and bring it forward. */
function focusOwnWindow(ctx) {
  const env = homeEnv(ctx, ctx.winHome);
  const status = ctx.io.status(ctx.bin, env);
  if (!status) return null;
  if (status.space !== ctx.spaceId) ctx.io.selectSpace(ctx.bin, ctx.spaceId, env);
  ctx.io.launchDetached(ctx.bin, env, ctx.baseHome);
  const dataLinked = linksTo(join(ctx.baseHome, "data", "bot-herdr"), join(ctx.winHome, "data", "bot-herdr"), ctx.platform);
  return result(ctx, "focused", ctx.winHome, dataLinked);
}

/** The home whose view.json holds this space: a space made in a second window lives only there. */
function viewHomeFor(ctx) {
  if (ctx.spaceHome) return ctx.spaceHome;
  if (normalizeFolderPath(ctx.callerHome, ctx.platform) === normalizeFolderPath(ctx.baseHome, ctx.platform)) return ctx.baseHome;
  const spaces = ctx.io.listSpaces(ctx.bin, homeEnv(ctx, ctx.callerHome));
  return Array.isArray(spaces) && spaces.some((s) => String(s?.id) === ctx.spaceId) ? ctx.callerHome : ctx.baseHome;
}

function launchWindow(ctx) {
  const { dataLinked } = prepareWindowHome({ baseHome: ctx.baseHome, winHome: ctx.winHome, spaceId: ctx.spaceId, folder: ctx.folder, viewHome: viewHomeFor(ctx), platform: ctx.platform });
  const cwd = ctx.folder && existsSync(ctx.folder) ? ctx.folder : ctx.baseHome;
  ctx.io.launchDetached(ctx.bin, homeEnv(ctx, ctx.winHome), cwd);
  return result(ctx, "launched", ctx.winHome, dataLinked);
}

function result(ctx, action, appHome, dataLinked) {
  return { ok: true, action, spaceId: ctx.spaceId, folder: ctx.folder, created: ctx.created, appHome, baseHome: ctx.baseHome, dataLinked };
}

/** The real seams: `herdr-app` asked through its CLI, and the window started detached. */
export function defaultWindowIo() {
  return {
    resolveBin: (env, platform) => resolveHerdrAppBin({ env, platform }),
    status: (bin, env) => answered(askJson(bin, ["status"], env)),
    listSpaces: (bin, env) => askJson(bin, ["ls"], env)?.spaces ?? null,
    createSpace: (bin, payload, env) => doCommand(bin, "space.new", payload, env),
    selectSpace: (bin, id, env) => doCommand(bin, "space.select", { id }, env),
    launchDetached,
  };
}

/** A `herdr-app` answer as JSON, or null when no window answers on that home. */
function askJson(bin, args, env) {
  try {
    return JSON.parse(execFileSync(bin, args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: ASK_TIMEOUT_MS, windowsHide: true }));
  } catch {
    return null;
  }
}

const answered = (answer) => (answer && !answer.error ? answer : null);

/** Runs `herdr-app do`; an empty answer on exit 0 is success ({}), a failed run or {error} throws. */
function doCommand(bin, command, payload, env) {
  let text;
  try {
    text = execFileSync(bin, ["do", command, JSON.stringify(payload)], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: ASK_TIMEOUT_MS, windowsHide: true });
  } catch (e) {
    const why = firstLine(e.stderr) || firstLine(e.stdout) || e.message;
    throw new Error(`herdr-app could not run ${command}: ${why}`);
  }
  const answer = String(text ?? "").trim() ? parseAnswer(text) : {};
  if (answer?.error) throw new Error(`herdr-app could not run ${command}: ${answer.error}`);
  return answer ?? {};
}

const firstLine = (text) => String(text ?? "").split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";

function parseAnswer(text) {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/** Starts the window detached; a herdr-app that cannot be found is an error, not a silent launch. */
function launchDetached(bin, env, cwd) {
  if (bin === "herdr-app" || !existsSync(bin)) throw new Error(`herdr-app was not found (${bin}). Install Herdr, or set HERDR_APP_BIN to its path.`);
  const child = spawn(bin, [], { env, cwd, detached: true, stdio: "ignore", windowsHide: false });
  child.on("error", () => {}); // a missing binary must not crash bh after it has answered
  child.unref();
}
