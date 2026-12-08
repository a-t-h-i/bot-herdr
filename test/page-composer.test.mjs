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
  assert.match(c, /bh\(\["thread", "wake", this\.threadKey, "--message", payload\]/);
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
