// A plan or task comment written in a page's box keeps its attachments: their paths go with the text.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { messageText, mentionRows, plan } from "../mods/bot-herdr/route.js";

test("a page composer sends attached file paths with the comment, as the chat does", () => {
  const src = readFileSync(fileURLToPath(new URL("../mods/bot-herdr/composer.js", import.meta.url)), "utf8");
  assert.match(src, /const text = messageText\(comp\.input\.value\(\)\.trim\(\), comp\.files\.map\(\(f\) => f\.path\)\);/);
  assert.equal(messageText("Like this", ["C:/p/mock.png"]), "Like this\nC:/p/mock.png");
  assert.equal(messageText("", ["C:/p/mock.png"]), "C:/p/mock.png");
});

// ── Per-thread composers (composers.js) and the box's keys ─────────────────────────────────────

import { register } from "node:module";
import { readdirSync } from "node:fs";

const MODS = fileURLToPath(new URL("../mods/bot-herdr", import.meta.url));
const src = (name) => readFileSync(`${MODS}/${name}`, "utf8");

// composer.js imports gpui and herdr, which only the app has: they become callable stubs (the
// names come from the sources, as in feed-items.test.mjs).
const HOOK = `
import { readdirSync, readFileSync } from "node:fs";
const MODS = ${JSON.stringify(MODS)};
const BARE = ["gpui-kit", "gpui-base", "herdr", "fs/promises"];
const names = new Map(BARE.map((s) => [s, new Set()]));
for (const f of readdirSync(MODS)) {
  if (!f.endsWith(".js")) continue;
  const src = readFileSync(MODS + "/" + f, "utf8");
  for (const m of src.matchAll(/import\\s+\\{([\\s\\S]*?)\\}\\s*from\\s*["']([^"']+)["']/g)) {
    if (!names.has(m[2])) continue;
    for (const part of m[1].split(",")) {
      const name = part.trim().split(/\\s+as\\s+/)[0].trim();
      if (name) names.get(m[2]).add(name);
    }
  }
}
// One proxy answering every call and property with itself, so init() runs through.
const SELF = "const v = new Proxy(function () {}, { get: (t, k) => (k === 'then' || typeof k === 'symbol') ? undefined : v, apply: () => v, construct: () => v });";
const FS = 'export * from "node:fs/promises"; export const exists = async () => false;';
export async function resolve(spec, ctx, next) {
  return names.has(spec) ? { url: "stub:" + spec, shortCircuit: true } : next(spec, ctx);
}
export async function load(url, ctx, next) {
  if (!url.startsWith("stub:")) return next(url, ctx);
  const spec = url.slice(5);
  if (spec === "fs/promises") return { format: "module", source: FS, shortCircuit: true };
  const list = [...names.get(spec)].map((n) => "v as " + n).join(", ");
  return { format: "module", source: SELF + "\\nexport { " + list + " };", shortCircuit: true };
}
`;
register(`data:text/javascript,${encodeURIComponent(HOOK)}`);
const { composerFor, openComposer, closeComposer } = await import("../mods/bot-herdr/composers.js");
const { Composer } = await import("../mods/bot-herdr/composer.js");
const { SIZE, rowsFor } = await import("../mods/bot-herdr/look.js");

/** A view context: timers that can be cancelled, counted. */
const fakeCx = () => {
  const cx = { started: 0, cancelled: 0, bound: 0 };
  const task = () => ({ cancel: () => { cx.cancelled++; } });
  return Object.assign(cx, {
    timer: { every: () => { cx.started++; return task(); }, after: () => task() },
    spawn: () => task(),
    bind_keys: () => { cx.bound++; },
    focus_handle: () => ({ focus() {} }),
    notify() {},
  });
};

test("composers: one per thread, kept with its draft, its ids its own; a box with a draft stays open", () => {
  assert.equal(composerFor("t-20261208-aaaa"), null);
  const cx = fakeCx();
  const a = openComposer("t-20261208-aaaa", cx, { target: () => null, agents: () => [], placeholder: "Message the lead" });
  const b = openComposer("g-20261208-bbbb", cx, { target: () => "t9" });
  assert.equal(composerFor("t-20261208-aaaa"), a);
  assert.notEqual(a, b);
  assert.equal(a.threadKey, "t-20261208-aaaa");
  assert.equal(a.placeholder, "Message the lead");
  assert.equal(a.id("bc-box"), "bc-box-t-20261208-aaaa");
  assert.notEqual(a.id("bc-box"), b.id("bc-box"));
  // Opening again keeps the same box and moves its clocks to the new caller (the old ones stop).
  const before = cx.cancelled;
  assert.equal(openComposer("t-20261208-aaaa", cx, {}), a);
  assert.equal(cx.cancelled - before, 2);
  a.text = "half a thought";
  assert.equal(closeComposer("t-20261208-aaaa"), false);
  assert.equal(composerFor("t-20261208-aaaa"), a);
  a.text = "";
  assert.equal(closeComposer("t-20261208-aaaa"), true);
  assert.equal(composerFor("t-20261208-aaaa"), null);
  assert.equal(closeComposer("never-opened"), true);
});

test("a thread's box sends to its lead, @ reaches its agents, and a sleeping lead is woken instead", () => {
  const cx = fakeCx();
  const lead = { address: "t5", status: "working", space: "s1" };
  let up = "t5";
  const comp = openComposer("t-20261208-cccc", cx, { target: () => up, agents: () => [lead] });
  comp.live = () => [lead, { address: "t6", status: "idle", space: "s1" }];
  assert.equal(comp.target(), lead);
  assert.deepEqual(comp.reachable(), [lead]);
  assert.equal(comp.sleeping(), false);
  up = null;
  assert.equal(comp.target(), null);
  assert.equal(comp.sleeping(), true);
  up = "t-gone";
  assert.deepEqual(comp.target(), { address: "t-gone", status: null });
  // Main and page boxes never wake a thread.
  const main = new Composer({ key: "main", threadKey: "main" });
  main.configure({ target: () => null });
  assert.equal(main.sleeping(), false);
  closeComposer("t-20261208-cccc");
});

test("composer ids are disjoint: every element id goes through this.id, and page boxes key by thread", () => {
  const c = src("composer.js");
  assert.doesNotMatch(c, /(?<!this)\.id\(["`]bc/);
  assert.equal(new Composer({ key: "main" }).id("bc"), "bc-main");
  assert.equal(new Composer({ key: "comment-t-1" }).id("bc"), "bc-comment-t-1");
  assert.match(c, /key: key \|\| \(threadKey \? `comment-\$\{threadKey\}` : `page\$\{\+\+pageComposers\}`\)/);
  assert.doesNotMatch(c.slice(c.indexOf("export function pageComposer")), /work\.js/);
});

test("the box grows to 10 lines, then scrolls", () => {
  assert.equal(SIZE.maxRows, 10);
  assert.equal(rowsFor(Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"), 600), 10);
  const c = src("composer.js");
  assert.match(c, /\.when\(rows >= SIZE\.maxRows, \(el\) => el\.overflow_y_scroll\(\)\)/);
});

test("keys: bound once for every composer; Enter sends, Shift+Enter is the text box's newline, Esc folds", () => {
  const all = readdirSync(MODS).filter((f) => f.endsWith(".js")).map((f) => (src(f).match(/cx\.bind_keys\(/g) ?? []).length);
  assert.equal(all.reduce((a, b) => a + b, 0), 1);
  const c = src("composer.js");
  assert.match(c, /if \(!keysBound\) try \{\s*cx\.bind_keys\(\[/);
  assert.match(c, /keysBound = true;/);
  const keys = c.slice(c.indexOf("cx.bind_keys(["), c.indexOf("]);", c.indexOf("cx.bind_keys([")));
  assert.match(keys, /\{ keystroke: "enter", action: "bot_herdr_send", context: "BotHerdr > Input" \}/);
  assert.doesNotMatch(keys, /shift-enter/);
  // The text box's own submit on a Shift+Enter is not a send.
  assert.match(c, /this\.input\.on\("submit", \(e, cx\) => \{\s*if \(e\?\.shift \|\| e\?\.secondary\) return;/);
  // Esc folds with no pane up; the pane's own Esc comes later, so it wins while one is.
  const fold = keys.indexOf('{ keystroke: "escape", action: "bot_herdr_fold", context: "BotHerdr > Input" }');
  const close = keys.indexOf('{ keystroke: "escape", action: "bot_herdr_close", context: "BotHerdrPane > Input" }');
  assert.ok(fold > 0 && close > fold);
  assert.match(c, /\.on_action\("bot_herdr_fold", \(_e, cx\) => this\.fold\(cx\)\)/);
  // Two composers bind nothing twice.
  const cx = fakeCx();
  openComposer("t-20261208-dddd", cx, {});
  openComposer("t-20261208-eeee", cx, {});
  assert.equal(cx.bound, 0);
  closeComposer("t-20261208-dddd");
  closeComposer("t-20261208-eeee");
});

test("a message to a thread's lead is logged with bh say and tagged; a sleeping lead gets bh thread wake", () => {
  const c = src("composer.js");
  assert.match(c, /bh\(\["say", this\.threadKey, text, "--json"\]/);
  assert.match(c, /`\[bh-turn:\$\{n\}\] `/);
  assert.match(c, /bh\(\["thread", "wake", this\.threadKey, "--message", payload, "--log-user"\]/);
  assert.match(c, /if \(this\.sleeping\(target\) && /);
  const chat = src("chat.js");
  assert.match(chat, /this\.composer = openComposer\("main", cx, \{/);
  assert.doesNotMatch(chat, /new Composer\(/);
});

test("scoped thread composers resolve real worker @mentions and @all without leaking roster starts or smart routing", async () => {
  const cx = fakeCx();
  const workers = [
    { address: "t1", name: "lead-abcd", space: "s1", status: "idle" },
    { address: "t2", name: "dev-fix-login", space: null, status: "working" },
  ];
  const comp = openComposer("t-20261208-ffff", cx, { target: () => "t1", agents: () => workers });
  comp.live = () => workers;
  comp.space = () => ({ id: "s1" });
  comp.known = [{ key: "dev", name: "Dev", installed: true, run: ["claude"] }];
  comp.children = () => [{ address: "t9", name: "other-kid", parent: "t0" }];
  const mctx = comp.mentionContext();
  assert.deepEqual(mctx.known, []);
  assert.deepEqual(mctx.children, []);
  const rows = mentionRows("", mctx);
  assert.deepEqual(rows.map((r) => [r.id, r.name]), [["agent:t1", "lead-abcd"], ["agent:t2", "dev-fix-login"], ["all", "all"]]);
  assert.equal(rows.some((r) => r.kind === "start"), false);
  const sent = plan({ text: "@all ping", tokens: [] }, { agents: comp.reachable(), known: [], space: "s1", target: "t1" });
  assert.deepEqual(sent.steps.map((s) => s.address), ["t1", "t2"]);
  // Smart routing never hijacks plain messages in a thread composer, and async refocus checks mayRefocus().
  let rerouted = false;
  const ran = [];
  comp.reroute = async () => { rerouted = true; return null; };
  comp.runStep = async (step) => { ran.push(step); };
  const tasks = [];
  const spawnCx = { ...cx, spawn: (fn) => tasks.push(fn(cx)) };
  comp.dispatchContent({ text: "continue step 2", tokens: [] }, [], { fromInput: false }, spawnCx);
  await Promise.all(tasks);
  assert.equal(rerouted, false);
  assert.deepEqual(ran.map((s) => s.address), ["t1"]);
  const c = src("composer.js");
  assert.match(c, /if \(plain && !this\.scope\?\.target && shared\(ROUTING_KEY\)\)/);
  assert.match(c, /if \(fromInput && this\.mayRefocus\(\)\) this\.input\.focus\(\);/);
  closeComposer("t-20261208-ffff");
});

// ── Opening a space or folder in a new bot-herdr window ───────────────────────────────────────

test("findSpaceByFolder matches a local space across slash styles, trailing slashes and Windows case", async () => {
  const { findSpaceByFolder } = await import("../mods/bot-herdr/composer.js");
  const list = [
    { id: "far", folder: "C:/Code/app", machine: "box" },
    { id: "app", folder: "C:\\Code\\App\\" },
    { id: "root", folder: "/" },
    { id: "unix", folder: "/home/me/proj" },
  ];
  assert.equal(findSpaceByFolder(list, "C:\\Code\\App", "windows")?.id, "app");
  assert.equal(findSpaceByFolder(list, "c:/code/app/", "windows")?.id, "app");
  assert.equal(findSpaceByFolder(list, "c:/code/app", "linux"), null);
  assert.equal(findSpaceByFolder(list, "/home/me/proj//", "linux")?.id, "unix");
  assert.equal(findSpaceByFolder(list, "/", "linux")?.id, "root");
  assert.equal(findSpaceByFolder([{ id: "d", folder: "C:/" }], "C:\\", "windows")?.id, "d");
  // A remote space on the same path is never this machine's folder.
  assert.equal(findSpaceByFolder([list[0]], "C:/Code/app", "windows"), null);
  assert.equal(findSpaceByFolder(list, "", "windows"), null);
});

test("windowOpenArgs passes --space and --folder only when given", async () => {
  const { windowOpenArgs } = await import("../mods/bot-herdr/composer.js");
  assert.deepEqual(windowOpenArgs({ spaceId: "s1", folder: "C:/p" }), ["window", "open", "--space", "s1", "--folder", "C:/p", "--json"]);
  assert.deepEqual(windowOpenArgs({ folder: "C:/p" }), ["window", "open", "--folder", "C:/p", "--json"]);
  assert.deepEqual(windowOpenArgs({ spaceId: "s1" }), ["window", "open", "--space", "s1", "--json"]);
});

test("a failed bh window open shows its reason as an error toast", async () => {
  const { windowOpenError } = await import("../mods/bot-herdr/composer.js");
  assert.equal(windowOpenError({ code: 1, stdout: '{"ok":false,"error":"No such folder."}', stderr: "" }), "No such folder.");
  assert.equal(windowOpenError({ code: 1, stdout: "", stderr: "\n  spawn failed\nstack" }), "spawn failed");
  assert.equal(windowOpenError({ code: 1, stdout: "", stderr: "" }), "");
  const c = src("composer.js");
  const launch = c.slice(c.indexOf("  launchNewWindow("), c.indexOf("  openSpaceNewWindow("));
  assert.match(launch, /bh\(windowOpenArgs\(\{ spaceId, folder \}\), \{ cwd \}\)/);
  assert.match(launch, /this\.say\(windowOpenError\(r\) \|\| "Couldn't open a new window\.", cx, "error"\)/);
});

test("space rows switch in place; their new-window button stops the click and never selects", () => {
  const c = src("composer.js");
  const row = c.slice(c.indexOf("  spaceRow("), c.indexOf("  switchSpace("));
  assert.match(row, /\.on_click\(\(_e, cx\) => this\.switchSpace\(s, cx\)\)/);
  assert.match(row, /\.child\(this\.spaceNewWindowButton\(c, s\)\)/);
  const sw = c.slice(c.indexOf("  switchSpace("), c.indexOf("  spaceNewWindowButton("));
  assert.match(sw, /hold\(\);\s*run\("space\.select", \{ id: s\.id \}\);/);
  const btn = c.slice(c.indexOf("  spaceNewWindowButton("), c.indexOf("  paneView("));
  assert.match(btn, /this\.id\(`bc-sp-win-\$\{s\.id\}`\)/);
  assert.match(btn, /ICON\("external-link"\)/);
  assert.match(btn, /\.tooltip\("Open in new window"\)/);
  assert.match(btn, /\.accessibility_label\(`Open \$\{s\.name\} in new window`\)/);
  assert.match(btn, /\.on_mouse_down\("left", \(_e, cx\) => cx\.stop_propagation\(\)\)/);
  assert.match(btn, /\.on_click\(\(_e, cx\) => \{\s*cx\.stop_propagation\(\);\s*this\.openSpaceNewWindow\(s, cx\);/);
  assert.doesNotMatch(btn, /space\.select|hold\(\)/);
  assert.match(c, /\.children\(shown\.map\(\(s, i\) => this\.spaceRow\(c, s, i, shown\.length, current\)\)\)/);
});

test("space rows' Close Project arms on the first click and closes on the second", () => {
  const c = src("composer.js");
  const row = c.slice(c.indexOf("  spaceRow("), c.indexOf("  switchSpace("));
  const winAt = row.indexOf(".child(this.spaceNewWindowButton(c, s))");
  const closeAt = row.indexOf(".child(this.spaceCloseButton(c, s))");
  assert.ok(winAt >= 0 && closeAt > winAt, "close button sits in the row after the new-window button");
  const btn = c.slice(c.indexOf("  spaceCloseButton("), c.indexOf("  closeSpace("));
  assert.match(btn, /return actionButton\(c, this\.id\(`bc-sp-close-\$\{s\.id\}`\), label/);
  assert.match(btn, /armed \? "Confirm close" : "Close Project"/);
  assert.match(btn, /tone: armed \? "danger" : "secondary"/);
  assert.match(btn, /\.on_mouse_down\("left", \(_e, cx\) => cx\.stop_propagation\(\)\)/);
  assert.match(btn, /cx\.stop_propagation\(\);\s*this\.closeSpace\(s, cx\);/);
  const close = c.slice(c.indexOf("  closeSpace("), c.indexOf("  spaceNewWindowButton("));
  assert.match(close, /if \(this\.closeArm !== s\.id\) \{\s*this\.closeArm = s\.id;\s*cx\.notify\(\);\s*return;\s*\}/);
  assert.match(close, /hold\(\);\s*run\("space\.close", \{ id: s\.id \}\);/);
  const disarm = c.slice(c.indexOf("  disarmClose("), c.indexOf("  spaceCloseButton("));
  assert.match(disarm, /this\.closeArm = null/);
  for (const fn of ["switchSpace", "openSpaceNewWindow", "openSpace"]) {
    const start = c.indexOf(`  ${fn}(`);
    assert.match(c.slice(start, c.indexOf("\n  }", start)), /this\.disarmClose\(\)/, `${fn} disarms the close button`);
  }
  const focus = c.slice(c.indexOf("  setFocused("), c.indexOf("  /** At rest:"));
  assert.match(focus, /if \(!on\) this\.disarmClose\(\);/);
  const closeEsc = c.slice(c.indexOf("  close(cx) {"), c.indexOf("  move(by, cx) {"));
  assert.match(closeEsc, /if \(this\.disarmClose\(\)\) return cx\.notify\(\);/);
  const foldEsc = c.slice(c.indexOf("  fold(cx) {"), c.indexOf("  /** A key typed while folded"));
  assert.match(foldEsc, /if \(this\.disarmClose\(\)\) return cx\.notify\(\);/);
});

test("Open in new window leaves this chat's space alone and closes the pane", () => {
  const comp = openComposer("t-20261209-win1", fakeCx(), {});
  const launched = [];
  comp.launchNewWindow = (opts) => launched.push(opts);
  comp.pane = "space";
  comp.openSpaceNewWindow({ id: "s2", folder: "C:/p" }, fakeCx());
  assert.equal(comp.pane, null);
  assert.deepEqual(launched.map(({ spaceId, folder }) => [spaceId, folder]), [["s2", "C:/p"]]);
  comp.openSpaceNewWindow({ id: "s3", folder: "/srv", machine: "box" }, fakeCx());
  assert.equal(launched[1].folder, null);
  const c = src("composer.js");
  const body = c.slice(c.indexOf("  openSpaceNewWindow("), c.indexOf("  openBrowseNewWindow("));
  assert.doesNotMatch(body, /space\.select|space\.new|hold\(\)/);
  closeComposer("t-20261209-win1");
});

test("the browser's New window reuses an open space on that folder, else passes the folder", () => {
  const comp = openComposer("t-20261209-win2", fakeCx(), {});
  const launched = [];
  comp.launchNewWindow = (opts) => launched.push(opts);
  comp.allSpaces = () => [{ id: "s9", folder: "/home/me/proj" }];
  comp.browse = { purpose: "open", folders: true, path: "/home/me/proj", selected: new Set() };
  comp.pane = "attach";
  comp.openBrowseNewWindow(fakeCx());
  assert.equal(comp.browse, null);
  assert.equal(comp.pane, null);
  comp.browse = { purpose: "open", folders: true, path: "/home/me", selected: new Set(["/home/me/new"]) };
  comp.openBrowseNewWindow(fakeCx());
  assert.deepEqual(launched.map(({ spaceId, folder, cwd }) => [spaceId, folder, cwd]), [
    [findLocal(comp, "/home/me/proj"), "/home/me/proj", "/home/me/proj"],
    [null, "/home/me/new", "/home/me/new"],
  ]);
  const c = src("composer.js");
  const body = c.slice(c.indexOf("  openBrowseNewWindow("), c.indexOf("  /** A typed path"));
  assert.doesNotMatch(body, /space\.new|space\.select|hold\(\)/);
  closeComposer("t-20261209-win2");
});
const findLocal = (comp, folder) => comp.allSpaces().find((s) => s.folder === folder)?.id ?? null;

test("the browser footer's New window is secondary and only there to open a folder", () => {
  const c = src("composer.js");
  const foot = c.slice(c.indexOf('this.id("bc-browse-hidden")'), c.indexOf("return { h, body: body.id("));
  assert.match(foot, /\.when\(b\.purpose === "open" && Boolean\(b\.path\), \(el\) => el\.child\(actionButton\(c, this\.id\("bc-browse-new-window"\), "New window",/);
  assert.match(foot, /tone: "secondary", tooltip: "Open in a new bot-herdr window"/);
  assert.equal((foot.match(/tone: "primary"|primary\(/g) ?? []).length, 1);
  assert.ok(foot.indexOf("bc-browse-new-window") < foot.indexOf("bc-browse-attach"));
});
