// `bh window open`: a separate herdr-app window per space, with its own light app home linked
// back to the main one. No real window is ever launched: openWindow takes fake io seams.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  WINDOWS_SUBDIR, WINDOW_META, linkDir, normalizeFolderPath, openWindow, prepareWindowHome, resolveBaseAppHome,
  resolveHerdrAppBin, windowHomeFor, windowLaunchEnv,
} from "../mods/bot-herdr/engine/lib/window.mjs";

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const readJ = (p) => JSON.parse(readFileSync(p, "utf8"));
const writeJ = (p, v) => writeFileSync(p, JSON.stringify(v));

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "bh-window-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A base app home with what a real one holds. */
function baseHome(t) {
  const base = join(tempDir(t), "app");
  for (const d of ["mods/bot-herdr", "layouts", "themes", "data/bot-herdr"]) mkdirSync(join(base, d), { recursive: true });
  writeFileSync(join(base, "mods", "bot-herdr", "main.js"), "// mod");
  writeFileSync(join(base, "data", "bot-herdr", "config.json"), "{}");
  writeJ(join(base, "settings.json"), { zoom: 1 });
  writeJ(join(base, "keys.json"), {});
  writeJ(join(base, "update-notes.json"), { last_run: "1.0.0" });
  writeJ(join(base, "view.json"), { active: "sp-a", spaces: ["sp-a", "sp-b"], tabs: { x: 1 }, recent: ["r"] });
  writeJ(join(base, "window.json"), { bounds: [100, 50, 800, 600], state: "maximized" });
  writeJ(join(base, "shared.json"), {
    theme: "dark", layout: "herdr", "bot-herdr.agents": ["dev"], "bot-herdr.headless": true, "bot-herdr.toast": "hi", "bot-herdr.focus": "t1",
  });
  return base;
}

const isLink = (p) => lstatSync(p).isSymbolicLink();
const same = (a, b) => assert.equal(realpathSync(a).toLowerCase(), realpathSync(b).toLowerCase());

test("normalizeFolderPath: slashes, trailing slashes, roots and case", () => {
  assert.equal(normalizeFolderPath("C:\\Users\\Me\\Proj\\", "win32"), "c:/users/me/proj");
  assert.equal(normalizeFolderPath("C:\\", "win32"), "c:/");
  assert.equal(normalizeFolderPath("C:", "win32"), "c:/");
  assert.equal(normalizeFolderPath("/home/Me/Proj//", "linux"), "/home/Me/Proj");
  assert.equal(normalizeFolderPath("/", "linux"), "/");
  assert.equal(normalizeFolderPath("", "linux"), "");
});

test("resolveHerdrAppBin: override, PATH, platform defaults, bare name", () => {
  const none = () => false;
  assert.equal(resolveHerdrAppBin({ env: { HERDR_APP_BIN: " /x/herdr-app " }, exists: none }), "/x/herdr-app");
  const onPath = resolveHerdrAppBin({ env: { Path: "C:\\a;C:\\b" }, platform: "win32", exists: (f) => f === "C:\\b\\herdr-app.exe" });
  assert.equal(onPath, "C:\\b\\herdr-app.exe");
  const winDefault = resolveHerdrAppBin({ env: { LOCALAPPDATA: "C:\\L" }, platform: "win32", exists: (f) => f === "C:\\L\\herdr-app\\herdr-app.exe" });
  assert.equal(winDefault, "C:\\L\\herdr-app\\herdr-app.exe");
  const mac = "/Users/me/Applications/Herdr.app/Contents/MacOS/herdr-app";
  assert.equal(resolveHerdrAppBin({ env: {}, platform: "darwin", home: "/Users/me", exists: (f) => f === mac }), mac);
  assert.equal(resolveHerdrAppBin({ env: {}, platform: "linux", home: "/h", exists: (f) => f === "/h/.local/bin/herdr-app" }), "/h/.local/bin/herdr-app");
  assert.equal(resolveHerdrAppBin({ env: { PATH: "/usr/bin" }, platform: "linux", home: "/h", exists: none }), "herdr-app");
});

test("resolveBaseAppHome unwinds a window home by its meta file and by its path", (t) => {
  const base = baseHome(t);
  const win = windowHomeFor(base, { spaceId: "sp-a" });
  mkdirSync(win, { recursive: true });
  writeJ(join(win, WINDOW_META), { baseHome: base });
  assert.equal(resolveBaseAppHome({ appHome: win, env: {} }), resolve(base));
  const bare = join(base, WINDOWS_SUBDIR, "no-meta");
  assert.equal(resolveBaseAppHome({ appHome: bare, env: {} }), resolve(base));
  assert.equal(resolveBaseAppHome({ env: { BH_APP_HOME: base } }), resolve(base));
  writeJ(join(win, WINDOW_META), { baseHome: join(base, "moved-away") });
  assert.equal(resolveBaseAppHome({ appHome: win, env: {} }), resolve(base), "a stale meta falls back to the path");
});

test("windowHomeFor is deterministic, sits under cache (not data) and sanitizes ids", () => {
  const a = windowHomeFor("/b", { spaceId: "sp4d0b", platform: "linux" });
  assert.equal(a, join("/b", WINDOWS_SUBDIR, "sp4d0b"));
  assert.doesNotMatch(a, /data[\\/]bot-herdr/);
  const remote = windowHomeFor("/b", { spaceId: "vps/sp 1", platform: "linux" });
  assert.match(remote, /vps-sp-1-[0-9a-f]{8}$/);
  assert.equal(remote, windowHomeFor("/b", { spaceId: "vps/sp 1", platform: "linux" }));
  assert.match(windowHomeFor("/b", { spaceId: "..", platform: "linux" }), /space-[0-9a-f]{8}$/);
  assert.match(windowHomeFor("/b", { spaceId: "x".repeat(65) }), /x{40}-[0-9a-f]{8}$/);
  const f1 = windowHomeFor("/b", { folder: "C:\\Proj\\", platform: "win32" });
  assert.equal(f1, windowHomeFor("/b", { folder: "c:/proj", platform: "win32" }));
  assert.match(f1, /folder-[0-9a-f]{16}$/);
});

test("windowLaunchEnv keeps the shared core, home and user BH_* settings, drops the caller's terminal and agent task", () => {
  const env = windowLaunchEnv("/base", "/win", {
    HOME: "/h", HC_SOCKET: "/s", PATH: "/p", HC_TERMINAL_ID: "t1", HC_SESSION: "x", BH_AGENT: "dev", BH_ROLE: "sub", BH_THREAD: "th", HERDR_APP_HOME: "/old",
    BH_TASK: "t", BH_STEP: "2", BH_PARENT: "p", BH_SPAWN_DEPTH: "1", BH_LEAD: "l", BH_NAME: "n",
    BH_BROWSER: "/chrome", BH_OUT: "/o",
  });
  assert.deepEqual(env, { HOME: "/h", HC_SOCKET: "/s", PATH: "/p", BH_BROWSER: "/chrome", HERDR_APP_HOME: "/win", BH_APP_HOME: "/base" });
});

test("prepareWindowHome links shared folders, copies configs and seeds its own state", (t) => {
  const base = baseHome(t);
  const win = windowHomeFor(base, { spaceId: "sp-b" });
  const made = prepareWindowHome({ baseHome: base, winHome: win, spaceId: "sp-b", folder: "/p" });
  assert.deepEqual(made, { appHome: win, baseHome: base, dataLinked: true });
  for (const d of ["mods", "layouts", "themes", join("data", "bot-herdr")]) {
    assert.ok(isLink(join(win, d)), `${d} is a link`);
    same(join(win, d), join(base, d));
  }
  assert.equal(existsSync(join(win, "icons")), false);
  assert.equal(existsSync(join(win, "herdr-app.sock")), false);
  for (const f of ["view.json", "shared.json", "window.json"]) assert.equal(isLink(join(win, f)), false);
  assert.deepEqual(readJ(join(win, "update-notes.json")), { last_run: "1.0.0" });
  assert.deepEqual(readJ(join(win, "settings.json")), { zoom: 1 });
  assert.deepEqual(readJ(join(win, "view.json")), { active: "sp-b", spaces: ["sp-a", "sp-b"], tabs: { x: 1 }, recent: ["r"] });
  const shared = readJ(join(win, "shared.json"));
  assert.equal(shared.layout, "bot-herdr");
  assert.equal(shared["frame.welcomed"], "finished");
  assert.deepEqual(shared["bot-herdr.agents"], ["dev"]);
  assert.equal("bot-herdr.toast" in shared, false);
  assert.equal("bot-herdr.focus" in shared, false);
  assert.deepEqual(readJ(join(win, "window.json")), { bounds: [132, 82, 800, 600], state: "normal" });
  assert.equal(readJ(join(win, WINDOW_META)).baseHome, base);
  // No cycle: the window homes are not reachable through the linked data folder.
  assert.deepEqual(readdirSync(join(win, "data", "bot-herdr")), ["config.json"]);
});

test("prepareWindowHome re-runs safely, keeps window.json and refreshes the roster", (t) => {
  const base = baseHome(t);
  const win = windowHomeFor(base, { spaceId: "sp-b" });
  prepareWindowHome({ baseHome: base, winHome: win, spaceId: "sp-b" });
  writeJ(join(win, "window.json"), { bounds: [5, 5, 10, 10], state: "normal" });
  const shared = readJ(join(win, "shared.json"));
  writeJ(join(win, "shared.json"), { ...shared, mine: 1, "bot-herdr.picked": "x", "bot-herdr.agents": ["stale"] });
  writeJ(join(base, "shared.json"), { ...readJ(join(base, "shared.json")), "bot-herdr.agents": ["dev", "qa"] });
  const again = prepareWindowHome({ baseHome: base, winHome: win, spaceId: "sp-b" });
  assert.equal(again.dataLinked, true);
  assert.deepEqual(readJ(join(win, "window.json")), { bounds: [5, 5, 10, 10], state: "normal" });
  const next = readJ(join(win, "shared.json"));
  assert.equal(next.mine, 1);
  assert.deepEqual(next["bot-herdr.agents"], ["dev", "qa"]);
  assert.equal("bot-herdr.picked" in next, false);
  assert.equal(readFileSync(join(base, "mods", "bot-herdr", "main.js"), "utf8"), "// mod");
});

test("linkDir replaces a stale link without touching what it pointed at", (t) => {
  const dir = tempDir(t);
  const old = join(dir, "old");
  const fresh = join(dir, "fresh");
  mkdirSync(old);
  mkdirSync(fresh);
  writeFileSync(join(old, "keep.txt"), "keep");
  const dst = join(dir, "link");
  symlinkSync(old, dst, process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(linkDir(fresh, dst), { linked: true, copied: false });
  same(dst, fresh);
  assert.equal(readFileSync(join(old, "keep.txt"), "utf8"), "keep");
  assert.deepEqual(linkDir(fresh, dst), { linked: true, copied: false });
});

test("data/bot-herdr that cannot be linked is not copied: dataLinked false, BH_APP_HOME carries it", (t) => {
  const base = baseHome(t);
  const win = windowHomeFor(base, { spaceId: "sp-c" });
  const link = (src, dst, opts) => (opts.allowCopyFallback ? linkDir(src, dst, opts) : linkDir(src, join(win, "data", "nope", "x"), opts));
  const made = prepareWindowHome({ baseHome: base, winHome: win, spaceId: "sp-c", link });
  assert.equal(made.dataLinked, false);
  assert.equal(existsSync(join(win, "data", "bot-herdr")), false);
  assert.equal(windowLaunchEnv(base, win, {}).BH_APP_HOME, base);
});

/** Fake herdr-app: which homes answer `status`, what `ls` lists, and every call made. */
function fakeIo({ running = {}, spaces = [], made = { space: "sp-new" }, spacesByHome = null } = {}) {
  const calls = [];
  return {
    calls,
    resolveBin: () => "herdr-app",
    status: (bin, env) => running[env.HERDR_APP_HOME] ?? null,
    listSpaces: (bin, env) => (calls.push(["ls", env.HERDR_APP_HOME]), spacesByHome ? (spacesByHome[env.HERDR_APP_HOME] ?? null) : spaces),
    createSpace: (bin, payload, env) => (calls.push(["new", payload, env.HERDR_APP_HOME]), made),
    selectSpace: (bin, id, env) => calls.push(["select", id, env.HERDR_APP_HOME]),
    launchDetached: (bin, env, cwd) => calls.push(["launch", env.HERDR_APP_HOME, cwd, env.HC_TERMINAL_ID, env.BH_AGENT]),
  };
}

test("openWindow launches a new window detached with a clean env", (t) => {
  const base = baseHome(t);
  const io = fakeIo();
  const env = { BH_APP_HOME: base, HC_TERMINAL_ID: "t1", BH_AGENT: "dev" };
  const r = openWindow({ spaceId: "sp-b", env, io });
  const win = windowHomeFor(base, { spaceId: "sp-b" });
  assert.deepEqual(r, { ok: true, action: "launched", spaceId: "sp-b", folder: null, created: false, appHome: win, baseHome: base, dataLinked: true });
  assert.deepEqual(io.calls, [["launch", win, base, undefined, undefined]]);
});

test("openWindow brings forward an open window, selecting the space when it drifted", (t) => {
  const base = baseHome(t);
  const win = windowHomeFor(base, { spaceId: "sp-b" });
  prepareWindowHome({ baseHome: base, winHome: win, spaceId: "sp-b" });
  const io = fakeIo({ running: { [win]: { space: "sp-a" } } });
  const r = openWindow({ spaceId: "sp-b", env: { BH_APP_HOME: base }, io });
  assert.equal(r.action, "focused");
  assert.equal(r.appHome, win);
  assert.equal(r.dataLinked, true);
  assert.deepEqual(io.calls.map((c) => c[0]), ["select", "launch"]);
  const io2 = fakeIo({ running: { [win]: { space: "sp-b" } } });
  openWindow({ spaceId: "sp-b", env: { BH_APP_HOME: base }, io: io2 });
  assert.deepEqual(io2.calls.map((c) => c[0]), ["launch"]);
});

test("openWindow from a second window focuses the main window when it shows the space", (t) => {
  const base = baseHome(t);
  const caller = windowHomeFor(base, { spaceId: "sp-a" });
  const io = fakeIo({ running: { [base]: { space: "sp-b" } } });
  const r = openWindow({ spaceId: "sp-b", env: { BH_APP_HOME: base, HERDR_APP_HOME: caller }, io });
  assert.deepEqual(r, { ok: true, action: "focused", spaceId: "sp-b", folder: null, created: false, appHome: base, baseHome: base, dataLinked: true });
  assert.deepEqual(io.calls, [["launch", base, base, undefined, undefined]]);
});

test("openWindow --folder reuses a local space on that folder, else makes one without focus", (t) => {
  const base = baseHome(t);
  const proj = join(tempDir(t), "Proj");
  mkdirSync(proj);
  const spaces = [{ id: "sp-remote", folder: proj, machine: "vps" }, { id: "sp-local", folder: `${proj}/`.toUpperCase(), machine: null }];
  const reuse = openWindow({ folder: proj, env: { BH_APP_HOME: base }, io: fakeIo({ spaces }), platform: "win32" });
  assert.equal(reuse.spaceId, "sp-local");
  assert.equal(reuse.created, false);
  const io = fakeIo({ spaces: [{ id: "sp-remote", folder: proj, machine: "vps" }] });
  const made = openWindow({ folder: proj, name: "Proj", env: { BH_APP_HOME: base }, io });
  assert.equal(made.spaceId, "sp-new");
  assert.equal(made.created, true);
  assert.equal(made.folder, proj);
  assert.deepEqual(io.calls.find((c) => c[0] === "new"), ["new", { folder: proj, focus: false, name: "Proj" }, base]);
  assert.deepEqual(io.calls.at(-1).slice(0, 3), ["launch", windowHomeFor(base, { spaceId: "sp-new" }), proj]);
});

test("openWindow --folder from a second window makes the space in the base home and seeds from it", (t) => {
  const base = baseHome(t);
  const caller = windowHomeFor(base, { spaceId: "sp-a" });
  const proj = tempDir(t);
  const io = fakeIo({ spaces: [] });
  const r = openWindow({ folder: proj, env: { BH_APP_HOME: base, HERDR_APP_HOME: caller }, io });
  assert.equal(io.calls.find((c) => c[0] === "new")[2], base);
  assert.equal(r.spaceId, "sp-new");
  const view = readJ(join(r.appHome, "view.json"));
  assert.equal(view.active, "sp-new");
  assert.deepEqual(view.spaces, ["sp-a", "sp-b"]);
});

test("openWindow --folder seeds view.json from the window that made the space when the base does not answer", (t) => {
  const base = baseHome(t);
  const caller = windowHomeFor(base, { spaceId: "sp-a" });
  mkdirSync(caller, { recursive: true });
  writeJ(join(caller, "view.json"), { active: "sp-a", spaces: ["sp-a", "sp-new"] });
  const proj = tempDir(t);
  const io = fakeIo({ spacesByHome: { [caller]: [] } });
  const r = openWindow({ folder: proj, env: { BH_APP_HOME: base, HERDR_APP_HOME: caller }, io });
  assert.equal(io.calls.find((c) => c[0] === "new")[2], caller);
  const view = readJ(join(r.appHome, "view.json"));
  assert.equal(view.active, "sp-new");
  assert.deepEqual(view.spaces, ["sp-a", "sp-new"]);
});

test("openWindow --space from a second window seeds view.json from the window that lists the space", (t) => {
  const base = baseHome(t);
  const caller = windowHomeFor(base, { spaceId: "sp-a" });
  mkdirSync(caller, { recursive: true });
  writeJ(join(caller, "view.json"), { active: "sp-a", spaces: ["sp-a", "sp-b", "sp-c"] });
  const io = fakeIo({ spacesByHome: { [caller]: [{ id: "sp-c", folder: "/x", machine: null }] } });
  const r = openWindow({ spaceId: "sp-c", env: { BH_APP_HOME: base, HERDR_APP_HOME: caller }, io });
  assert.equal(r.action, "launched");
  assert.deepEqual(readJ(join(r.appHome, "view.json")), { active: "sp-c", spaces: ["sp-a", "sp-b", "sp-c"] });
});

test("openWindow --space from a second window seeds from the base when the caller does not list it", (t) => {
  const base = baseHome(t);
  const caller = windowHomeFor(base, { spaceId: "sp-a" });
  mkdirSync(caller, { recursive: true });
  writeJ(join(caller, "view.json"), { active: "sp-a", spaces: ["sp-a", "sp-b", "sp-c"] });
  const io = fakeIo({ spacesByHome: { [caller]: [] } });
  const r = openWindow({ spaceId: "sp-b", env: { BH_APP_HOME: base, HERDR_APP_HOME: caller }, io });
  const view = readJ(join(r.appHome, "view.json"));
  assert.equal(view.active, "sp-b");
  assert.deepEqual(view.spaces, ["sp-a", "sp-b"]);
});

test("openWindow --folder reuses a space only the second window has", (t) => {
  const base = baseHome(t);
  const caller = windowHomeFor(base, { spaceId: "sp-a" });
  mkdirSync(caller, { recursive: true });
  writeJ(join(caller, "view.json"), { active: "sp-a", spaces: ["sp-a", "sp-b", "sp-c"] });
  const proj = join(tempDir(t), "proj");
  mkdirSync(proj);
  const io = fakeIo({ spacesByHome: { [base]: [], [caller]: [{ id: "sp-c", folder: proj, machine: null }] } });
  const r = openWindow({ folder: proj, env: { BH_APP_HOME: base, HERDR_APP_HOME: caller }, io });
  assert.equal(r.spaceId, "sp-c");
  assert.equal(r.created, false);
  assert.equal(io.calls.some((c) => c[0] === "new"), false);
});

test("openWindow: a missing folder fails plainly; a remote space's folder falls back to a safe cwd", (t) => {
  const base = baseHome(t);
  assert.throws(() => openWindow({ folder: join(base, "missing"), env: { BH_APP_HOME: base }, io: fakeIo() }), /is not a folder/);
  assert.throws(() => openWindow({ env: {}, io: fakeIo() }), /space or a folder/);
  const io = fakeIo();
  const r = openWindow({ spaceId: "vps/sp-9", folder: join(base, "only-on-vps"), env: { BH_APP_HOME: base }, io });
  assert.equal(r.action, "launched");
  assert.equal(io.calls.at(-1)[2], base);
});

test("bh window: usage errors and JSON failures", (t) => {
  const base = baseHome(t);
  const env = { ...process.env, BH_APP_HOME: base, HERDR_APP_BIN: join(base, "no-herdr-app") };
  delete env.BH_AGENT;
  const run = (...args) => spawnSync(process.execPath, [BH, "window", ...args], { env, encoding: "utf8", timeout: 30000 });
  assert.equal(run().status, 2);
  assert.equal(run("open").status, 2);
  const bad = run("open", "--folder", join(base, "missing"), "--json");
  assert.equal(bad.status, 1);
  const body = JSON.parse(bad.stdout);
  assert.equal(body.ok, false);
  assert.match(body.error, /is not a folder/);
  delete env.HERDR_APP_HOME;
  const missingBin = run("open", "--space", "sp-b", "--json");
  assert.equal(missingBin.status, 1);
  const missing = JSON.parse(missingBin.stdout);
  assert.equal(missing.ok, false);
  assert.match(missing.error, /herdr-app was not found/);
  const help = spawnSync(process.execPath, [BH, "help"], { env, encoding: "utf8", timeout: 30000 });
  assert.match(help.stdout, /bh window open \[--space <id>\] \[--folder <path>\] \[--name <name>\]/);
});
