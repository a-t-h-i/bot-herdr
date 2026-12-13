#!/usr/bin/env node
// Installs bot-herdr into the Herdr app's home: the mod, the "bot-herdr" layout (Herdr's main
// layout with a Chat page and a Settings page beside the terminals) and its light and dark
// themes, and the chat's key (ctrl+shift+m). Then checks the mod with `herdr-app check` if it can.
//
//   node install.mjs            install (keeps your layout and your own keys)
//   node install.mjs --force    also replace the layout file
//   node install.mjs --switch   then switch the open window to the layout
//   node install.mjs --skip-tools   don't download the bundled rg, fd and ast-grep
//   node install.mjs --allow-older  install even when this copy is older than the installed one
//   node install.mjs --no-smoke     skip the post-install headless smoke test
//   node install.mjs --rollback-ref <ref>  git ref or commit to restore if check or smoke fails
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { ensureTools } from "./mods/bot-herdr/engine/lib/install-tools.mjs";
import { installPrePushHook } from "./mods/bot-herdr/engine/lib/git-guard.mjs";
import { INSTALL_ROLLBACK_REF, restoreFromRollbackRef, runInstallSmoke } from "./mods/bot-herdr/engine/lib/install-smoke.mjs";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * The `herdr-app` to run: HERDR_APP_BIN when set, then the first herdr-app on PATH, then the usual
 * per-user install folder (a GUI app's installer does not always put it on the PATH of a shell).
 */
export function resolveHerdrAppBin() {
  const override = String(process.env.HERDR_APP_BIN ?? "").trim();
  if (override) return override;
  const suffixes = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  const dirs = String(process.env.PATH ?? process.env.Path ?? "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const file = join(dir, `herdr-app${suffix}`);
      if (existsSync(file)) return file;
    }
  }
  const local = join(homedir(), ".local", "bin", "herdr-app");
  return existsSync(local) ? local : "herdr-app";
}

const hasHomePage = (text) => String(text ?? "").includes('"id": "home"');

// Layouts written before the first redesign (its "home" page is what marked one; the shipped
// layout has none now, so shouldMigrateRedesignLayout is false for it): these helpers merged the
// pages the redesign added into an installed layout, and a layout from that era may still be on a
// machine. `runInstall` now ships the whole structure through `installLayout`/`migrateLayout`, so
// they stay exported for those older layouts (and the tests that pin their behaviour).

/**
 * Whether an installed layout predates the redesign: the repo layout has a "home" page and the
 * installed one does not. Its own layout is kept before the repo's replaces it.
 */
export function shouldMigrateRedesignLayout(repoLayoutText, installedLayoutText) {
  return hasHomePage(repoLayoutText) && !hasHomePage(installedLayoutText);
}

/** Finds a layout node by id anywhere in the layout tree. */
function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

/**
 * Non-destructively ensures the "issues" block sits right after "plans" in pages.children and
 * bumps the top-bar "switch" block width from 600 to 680 if still at the old default.
 * Returns whether the layout changed.
 */
export function ensureIssuesPage(root) {
  const pages = findNode(root, "pages");
  if (!pages || !Array.isArray(pages.children)) return false;
  let changed = false;
  if (!pages.children.some((c) => c?.id === "issues")) {
    const block = { id: "issues", type: "block", content: { mod: "bot-herdr", props: { view: "issues" } } };
    const plansIdx = pages.children.findIndex((c) => c?.id === "plans");
    if (plansIdx >= 0) pages.children.splice(plansIdx + 1, 0, block);
    else pages.children.push(block);
    changed = true;
  }
  const sw = findNode(root, "switch");
  if (sw?.size?.px === 600) {
    sw.size.px = 680;
    changed = true;
  }
  return changed;
}

/**
 * Non-destructively ensures the "learning" block sits right after "knowledge" in pages.children
 * and widens the top-bar "switch" to 760 from a 600 or 680 default. A width the user chose
 * already (800, say) is kept. Returns whether the layout changed.
 */
export function ensureLearningPage(root) {
  const pages = findNode(root, "pages");
  if (!pages || !Array.isArray(pages.children)) return false;
  let changed = false;
  if (!pages.children.some((c) => c?.id === "learning")) {
    const block = { id: "learning", type: "block", content: { mod: "bot-herdr", props: { view: "learning" } } };
    const knowledgeIdx = pages.children.findIndex((c) => c?.id === "knowledge");
    if (knowledgeIdx >= 0) pages.children.splice(knowledgeIdx + 1, 0, block);
    else pages.children.push(block);
    changed = true;
  }
  const sw = findNode(root, "switch");
  if (sw?.size?.px === 600 || sw?.size?.px === 680) {
    sw.size.px = 760;
    changed = true;
  }
  return changed;
}

/** The file in the installed mod that says which commit it came from. */
export const STAMP = ".installed.json";

/** This checkout's commit and its time ({ commit, time } in seconds), or null outside git. */
export function sourceStamp(dir, git = (args) => spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true })) {
  try {
    const r = git(["log", "-1", "--format=%H %ct"]);
    const [commit, time] = String(r?.stdout ?? "").trim().split(/\s+/);
    return (r?.status ?? 1) === 0 && commit && Number(time) > 0 ? { commit, time: Number(time) } : null;
  } catch {
    return null;
  }
}

/** The stamp of the installed mod, or null when it has none. */
export function readStamp(mod) {
  try {
    const got = JSON.parse(readFileSync(join(mod, STAMP), "utf8"));
    return got && Number(got.time) > 0 ? { commit: String(got.commit ?? ""), time: Number(got.time) } : null;
  } catch {
    return null;
  }
}

/** Why installing `source` over `installed` would go back in time, or "" when it would not. */
export function olderThanInstalled(source, installed) {
  if (!source || !installed || source.commit === installed.commit || source.time >= installed.time) return "";
  const when = (t) => new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ");
  return `This copy (${source.commit.slice(0, 7)}, ${when(source.time)}) is older than the installed bot-herdr (${installed.commit.slice(0, 7)}, ${when(installed.time)}).`;
}

const LOCK_ERRORS = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);
const KEEP_ON_SYNC = new Set([STAMP, join("engine", "bin")]);
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Removes a stale entry, retrying Windows locks and leaving still-locked leftovers for later. */
function removeStale(path) {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (err) {
    if (!LOCK_ERRORS.has(err?.code)) throw err;
  }
}

/** Removes entries in `dest` missing from `src`, keeping install-managed paths intact. */
function pruneStale(src, dest, rel = "") {
  for (const entry of readdirSync(dest, { withFileTypes: true })) {
    const childRel = rel ? join(rel, entry.name) : entry.name;
    if (KEEP_ON_SYNC.has(childRel)) continue;
    const srcPath = join(src, entry.name);
    const destPath = join(dest, entry.name);
    if (!existsSync(srcPath)) removeStale(destPath);
    else if (entry.isDirectory()) pruneStale(srcPath, destPath, childRel);
  }
}

/** Syncs `src` into `dest` in place so Herdr never sees the mod folder vanish mid-install. */
export function syncModDir(src, dest) {
  mkdirSync(dest, { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try {
      cpSync(src, dest, { recursive: true, force: true });
      break;
    } catch (err) {
      if (!LOCK_ERRORS.has(err?.code) || attempt >= 4) throw err;
      sleepSync(150 * (attempt + 1));
    }
  }
  pruneStale(src, dest);
}

function resolveAppHome() {
  if (process.env.HERDR_APP_HOME || process.env.BH_APP_HOME) {
    return process.env.HERDR_APP_HOME || process.env.BH_APP_HOME;
  }
  const candidates = [
    join(homedir(), ".config", "herdr-app"),
    process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "herdr-app") : null,
    process.platform === "win32" && process.env.APPDATA ? join(process.env.APPDATA, "herdr-app") : null,
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p))
    || (process.platform === "win32" && process.env.APPDATA ? join(process.env.APPDATA, "herdr-app") : null)
    || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "herdr-app");
}

function parseInstallArgs(argv) {
  const flags = new Set();
  let rollbackRef = "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--rollback-ref" && argv[i + 1]) { rollbackRef = argv[++i]; continue; }
    if (arg.startsWith("--rollback-ref=")) { rollbackRef = arg.slice("--rollback-ref=".length); continue; }
    flags.add(arg);
  }
  return { flags, rollbackRef };
}

function prepareRollback(repoDir, mod, explicitRollbackRef) {
  let rollbackRef = explicitRollbackRef;
  if (!rollbackRef) {
    const prevStamp = readStamp(mod);
    if (prevStamp?.commit) {
      const check = spawnSync("git", ["rev-parse", "--verify", "-q", prevStamp.commit], { cwd: repoDir, encoding: "utf8", windowsHide: true });
      if (check.status === 0) {
        spawnSync("git", ["update-ref", INSTALL_ROLLBACK_REF, prevStamp.commit], { cwd: repoDir, encoding: "utf8", windowsHide: true });
        rollbackRef = INSTALL_ROLLBACK_REF;
      }
    }
  }
  let backupParent = null;
  let backupDir = null;
  if (existsSync(mod)) {
    backupParent = mkdtempSync(join(tmpdir(), "bh-install-backup-"));
    backupDir = join(backupParent, "mod");
    cpSync(mod, backupDir, { recursive: true, force: true });
  }
  return { rollbackRef, backupParent, backupDir };
}

async function installMod(repoDir, appHome, flags, ensureToolsFn = ensureTools) {
  const mod = join(appHome, "mods", "bot-herdr");
  const source = sourceStamp(repoDir);
  const older = olderThanInstalled(source, readStamp(mod));
  if (older && !flags.has("--allow-older")) {
    console.error(older);
    console.error("Nothing was installed. Run `git pull` here first, or pass --allow-older to install this copy anyway.");
    return { ok: false, mod, error: older };
  }
  syncModDir(join(repoDir, "mods", "bot-herdr"), mod);
  if (source) writeFileSync(join(mod, STAMP), `${JSON.stringify(source, null, 2)}\n`);
  console.log(`mod      ${mod}`);
  if (!flags.has("--skip-tools")) {
    const tools = await ensureToolsFn({ modDir: mod, cacheDir: join(appHome, "cache", "bot-herdr-bin") });
    console.log(`tools    ${tools.map((t) => `${t.tool} ${t.status}`).join(", ")}`);
  }
  return { ok: true, mod };
}

function installThemes(repoDir, appHome) {
  const themeDir = join(appHome, "themes");
  mkdirSync(themeDir, { recursive: true });
  const themes = readdirSync(join(repoDir, "themes")).filter((name) => name.endsWith(".json")).sort();
  for (const name of themes) cpSync(join(repoDir, "themes", name), join(themeDir, name));
  console.log(`themes   ${themeDir} ${themes.join(", ")}`);
}

function shipLayout(repoDir, appHome, flags) {
  const layout = join(appHome, "layouts", "bot-herdr.json");
  const shipped = installLayout({ file: layout, target: join(repoDir, "layouts", "bot-herdr.json"), force: flags.has("--force") });
  if (shipped.action === "kept" && shipped.reason) console.log(`layout   kept your ${layout} (${shipped.reason})`);
  else if (shipped.action === "kept") console.log(`layout   ${layout} is current`);
  else console.log(`layout   ${layout}${shipped.backup ? ` (your old one is kept as ${basename(shipped.backup)})` : ""}`);
}

function readJsonOrNull(file, fallback) {
  if (!existsSync(file)) return fallback;
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch { return null; }
}

function mergeKeySection(target, bindings) {
  let added = 0;
  for (const [key, action] of Object.entries(bindings)) {
    if (target[key] === undefined) { target[key] = action; added++; }
    else if (target[key] !== action) console.log(`keys     ${key} is already ${JSON.stringify(target[key])}; bind ${action} yourself`);
  }
  return added;
}

function mergeKeys(repoDir, appHome) {
  const keysFile = join(appHome, "keys.json");
  const ours = JSON.parse(readFileSync(join(repoDir, "keys.json"), "utf8"));
  const keys = readJsonOrNull(keysFile, {});
  if (!keys) return console.error(`keys     ${keysFile} isn't valid JSON; left alone. Add: ${JSON.stringify(ours)}`);
  let added = 0;
  for (const [section, bindings] of Object.entries(ours)) {
    keys[section] ??= {};
    added += mergeKeySection(keys[section], bindings);
  }
  if (!added) return;
  writeFileSync(keysFile, JSON.stringify(keys, null, 2) + "\n");
  console.log(`keys     added ${added} to ${keysFile}`);
}

function mergePrograms(repoDir, appHome) {
  const programsFile = join(appHome, "programs.json");
  const extra = JSON.parse(readFileSync(join(repoDir, "programs.json"), "utf8")).programs;
  const programs = readJsonOrNull(programsFile, { programs: {} });
  if (!programs) return console.error(`programs ${programsFile} isn't valid JSON; left alone`);
  programs.programs ??= {};
  const added = [];
  for (const [key, entry] of Object.entries(extra)) {
    const mine = programs.programs[key];
    if (!mine) { programs.programs[key] = entry; added.push(key); }
    else if (!mine.run) { mine.run = entry.run; added.push(key); }
  }
  if (!added.length) return;
  writeFileSync(programsFile, JSON.stringify(programs, null, 2) + "\n");
  console.log(`programs added ${added.join(", ")} to ${programsFile}`);
}

function checkModInstall(mod, checkMod) {
  const herdrApp = resolveHerdrAppBin();
  const check = checkMod ? checkMod(mod) : spawnSync(herdrApp, ["check", mod], { stdio: "inherit" });
  if (check?.error) {
    console.log(`check    ${herdrApp} isn't runnable; run: herdr-app check ` + mod);
    return { ok: true, herdrApp };
  }
  if (check?.status !== 0) {
    const why = check?.signal ? `signal ${check.signal}` : `exit ${check?.status ?? 1}`;
    return { ok: false, herdrApp, error: `herdr-app check failed with ${why}` };
  }
  return { ok: true, herdrApp };
}

function switchLayout(herdrApp, flags) {
  if (flags.has("--switch")) spawnSync(herdrApp, ["do", "layout.switch", "--name", "bot-herdr"], { stdio: "inherit" });
  else console.log('switch   herdr-app do layout.switch --name bot-herdr   (or ctrl+shift+l)');
}

function rollbackOnFailure({ repoDir, rollbackRef, mod, backupDir, error, smoke }) {
  const restored = restoreFromRollbackRef({ repoDir, rollbackRef, modDir: mod, fallbackDir: backupDir, syncModDir });
  console.error(`install  failed: ${error}`);
  if (restored.ok) {
    const sha = restored.commit ? ` (${restored.commit.slice(0, 7)})` : "";
    console.error(`rollback restored previous engine from ${restored.restoredFrom}${sha}`);
  } else {
    console.error(`rollback could not restore previous engine: ${restored.error}`);
  }
  return { ok: false, mod, rolledBack: restored.ok, restoredFrom: restored.restoredFrom, commit: restored.commit, error, smoke };
}

export async function runInstall(argv = process.argv.slice(2), deps = {}) {
  const { flags, rollbackRef: explicitRollbackRef } = parseInstallArgs(argv);
  const repoDir = deps.repoDir ?? here;
  const appHome = deps.appHome ?? resolveAppHome();
  const runSmoke = deps.runSmoke ?? runInstallSmoke;
  const checkMod = deps.checkMod ?? null;
  const ensureToolsFn = deps.ensureTools ?? ensureTools;
  const installPrePush = deps.installPrePushHook ?? installPrePushHook;
  if (!existsSync(appHome)) {
    const error = `No Herdr app home at ${appHome}. Open Herdr once, or set HERDR_APP_HOME.`;
    console.error(error);
    return { ok: false, mod: null, error };
  }
  const mod = join(appHome, "mods", "bot-herdr");
  const { rollbackRef, backupParent, backupDir } = prepareRollback(repoDir, mod, explicitRollbackRef);
  try {
    const installed = await installMod(repoDir, appHome, flags, ensureToolsFn);
    if (!installed.ok) return { ok: false, mod: installed.mod, error: installed.error };
    installThemes(repoDir, appHome);
    shipLayout(repoDir, appHome, flags);
    mergeKeys(repoDir, appHome);
    mergePrograms(repoDir, appHome);
    const checked = checkModInstall(mod, checkMod);
    const smoke = !checked.ok || flags.has("--no-smoke") ? null : await runSmoke({ modDir: mod, appHome });
    if (!checked.ok || (smoke && !smoke.ok)) {
      const error = !checked.ok ? checked.error : `smoke failed: ${smoke.error}`;
      return rollbackOnFailure({ repoDir, rollbackRef, mod, backupDir, error, smoke });
    }
    if (smoke) {
      const totalMs = smoke.checks.reduce((sum, c) => sum + (c.durationMs || 0), 0);
      console.log(`smoke    passed (${smoke.checks.length} check(s), ${totalMs} ms)`);
    }
    try { installPrePush(repoDir); } catch { /* best-effort outside git */ }
    switchLayout(checked.herdrApp, flags);
    return { ok: true, mod, smoke };
  } finally {
    if (backupParent) try { rmSync(backupParent, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }
}

// ── The redesign's layout migration ───────────────────────────────────────────────────────
//
// The redesign's layout holds five destinations — Chat, Tasks, Goals, Library (Knowledge |
// Learning | Scripts | Issues) and Settings behind the gear, with Usage inside it — where the
// old one held eleven (the page tabs, Orchestrator, Files, Changes and Metrics) and the first
// redesign held Home, Threads and Agents. `migrateLayout(old, target)` maps an installed layout
// onto the shipped one without losing anything the person chose: their theme and window keys, the
// sizes of the nodes both layouts share, the active page when the redesign kept it (Home and
// Threads open the chat, Agents opens Tasks), and any page of their own that the
// redesign does not replace. The installed file is backed up first (timestamped) by `backupLayout`.

/** Window choices a person makes, carried over as they are: a migration is not a restyle. */
const APPEARANCE_KEYS = ["theme", "titlebar", "toast", "traffic_lights", "background", "terminal_padding", "divider"];

/** Nodes whose geometry is the person's (the rail, the panel, the bars), not the redesign's. */
// ("agents" is left out: it named a sidebar block once and names a page now.)
// Not "switch": it is the top bar's only child now and fills it, so an old width would pin it short.
const SHARED_SIZES = ["sidebar", "brand", "sidebar-lists", "spaces", "sidebar-footer", "topbar", "panel", "status"];

/** The old destinations the redesign replaces: its new pages hold what these held. */
const LEGACY_PAGES = new Set(["home", "threads", "chat", "tasks", "plans", "issues", "knowledge", "learning", "scripts", "metrics", "usage", "settings", "approvals", "review", "files", "changes", "agents", "library", "terminals"]);

/** A deep copy of layout JSON, so neither layout keeps a reference the other can change. */
const cloneLayout = (value) => JSON.parse(JSON.stringify(value));

/** A layout as an object (an object is copied, text is parsed); null when it cannot be read. */
function parseLayout(value) {
  if (value && typeof value === "object") return cloneLayout(value);
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** Carries the person's window keys from the old layout onto the new one. Returns whether it changed. */
function carryAppearance(target, old) {
  let changed = false;
  for (const key of APPEARANCE_KEYS) {
    if (old[key] === undefined || JSON.stringify(old[key]) === JSON.stringify(target[key])) continue;
    target[key] = cloneLayout(old[key]);
    changed = true;
  }
  return changed;
}

/** Carries the geometry of every node both layouts share (its size, min and max). */
function carrySize(target, old) {
  let changed = false;
  for (const id of SHARED_SIZES) {
    const from = findNode(old, id);
    const to = findNode(target, id);
    if (!from || !to) continue;
    for (const key of ["size", "min", "max"]) {
      if (from[key] === undefined || JSON.stringify(from[key]) === JSON.stringify(to[key])) continue;
      to[key] = cloneLayout(from[key]);
      changed = true;
    }
  }
  return changed;
}

/** Keeps a page the person added that the redesign does not replace, after the new pages. */
function carryOwnPages(target, old) {
  const next = findNode(target, "pages");
  const previous = findNode(old, "pages");
  if (!Array.isArray(next?.children) || !Array.isArray(previous?.children)) return false;
  const known = new Set(next.children.map((child) => child?.id));
  const kept = previous.children.filter((child) => child?.id && !known.has(child.id) && !LEGACY_PAGES.has(child.id));
  if (!kept.length) return false;
  next.children = [...next.children, ...kept.map(cloneLayout)];
  return true;
}

/** Where an old page's work lives now: Home and Threads became the chat, Agents became Tasks. */
const MOVED_PAGES = { home: "chat", threads: "chat", agents: "tasks" };

/** Keeps the page the person was on (or where it moved), when the redesign has it; else the redesign's own. */
function carryActivePage(target, old) {
  const next = findNode(target, "pages");
  const active = findNode(old, "pages")?.active;
  const page = MOVED_PAGES[active] ?? active;
  if (!next || !page || next.active === page) return false;
  if (!next.children?.some((child) => child?.id === page)) return false;
  next.active = page;
  return true;
}

/**
 * An existing layout mapped onto the redesign's layout: the target's structure, carrying the
 * person's own choices (see the section comment). Idempotent — migrating the result again changes
 * nothing — and never destructive: it only returns the layout to write, and null when the target
 * itself cannot be read, so a caller keeps the installed file rather than replacing it with junk.
 */
export function migrateLayout(old, target) {
  const next = parseLayout(target);
  if (!next) return null;
  const previous = parseLayout(old);
  if (!previous) return next;
  carryAppearance(next, previous);
  carrySize(next, previous);
  carryOwnPages(next, previous);
  carryActivePage(next, previous);
  return next;
}

/** A backup's name: `<layout>.<UTC stamp>.bak`, never the same one twice. */
export function layoutBackupPath(file, at = new Date()) {
  const stamp = at.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  let path = `${file}.${stamp}.bak`;
  for (let n = 2; existsSync(path); n++) path = `${file}.${stamp}-${n}.bak`;
  return path;
}

/** Copies an installed layout beside itself with a timestamp; "" when there is no file yet. */
export function backupLayout(file, { at = new Date(), copy = cpSync } = {}) {
  if (!existsSync(file)) return "";
  const path = layoutBackupPath(file, at);
  copy(file, path);
  return path;
}

/** A file's text, or null when it cannot be read. */
function readTextOrNull(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Whether two layout texts hold the same layout, whatever their spacing. */
function sameLayoutText(a, b) {
  try {
    return JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b));
  } catch {
    return false;
  }
}

/**
 * Puts the shipped layout where Herdr reads it, without losing the one that was there:
 *  - nothing installed: writes it ("created");
 *  - an installed layout: migrates it onto the shipped structure (migrateLayout) and keeps the old
 *    file beside it with a timestamp ("migrated") — an unreadable one is replaced, still backed up;
 *  - --force: replaces the structure too, backed up ("replaced");
 *  - already current: writes nothing and makes no backup ("kept").
 * Returns { action, backup, reason }, where backup is "" when there was nothing to back up.
 */
export function installLayout({ file, target, force = false, at = new Date() }) {
  const shipped = readTextOrNull(target);
  if (!shipped) return { action: "kept", backup: "", reason: "the shipped layout could not be read" };
  const installed = readTextOrNull(file);
  const next = installed === null || force ? shipped : JSON.stringify(migrateLayout(installed, shipped) ?? JSON.parse(shipped), null, 2) + "\n";
  if (installed !== null && sameLayoutText(next, installed)) return { action: "kept", backup: "" };
  mkdirSync(dirname(file), { recursive: true });
  const backup = installed === null ? "" : backupLayout(file, { at });
  writeFileSync(file, next);
  return { action: installed === null ? "created" : force ? "replaced" : "migrated", backup };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const res = await runInstall();
  if (!res.ok) process.exitCode = 1;
}
