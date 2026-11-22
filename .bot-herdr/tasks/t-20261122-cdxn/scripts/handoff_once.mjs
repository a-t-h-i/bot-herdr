// purpose: proves a Threads send handed to the Chat goes out exactly once, from the poll timer
//          alone (Chat page hidden) and when poll and render both drain; that a Chat started
//          after two Threads sends sends both once; and that a restart with a saved cursor
//          resends nothing — using the real pages.js handOff/handedSince/chatAlive and chat.js
//          handoffCursor and Chat.prototype.drainHandoffs.
// usage: node .bot-herdr/tasks/t-20261122-cdxn/scripts/handoff_once.mjs <worktree>
import { registerHooks } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const root = process.argv[2] ?? process.cwd();
const mod = join(root, "mods", "bot-herdr");
const HOSTS = ["herdr", "gpui-kit", "gpui-base", "fs/promises"];

/** Every name the mod imports from a host module, so the stub can export it. */
function namesFrom(host) {
  const names = new Set();
  const re = new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*"${host}"`, "g");
  for (const f of readdirSync(mod).filter((n) => n.endsWith(".js"))) {
    for (const m of readFileSync(join(mod, f), "utf8").matchAll(re)) {
      for (const part of m[1].split(",")) {
        const name = part.trim().split(/\s+as\s+/)[0].trim();
        if (name) names.add(name);
      }
    }
  }
  return [...names];
}

const stub = (host) => {
  const lines = namesFrom(host).filter((n) => !["shared", "setShared"].includes(n)).map((n) => `export const ${n} = new Proxy(function(){}, { get: (t, k) => k === "prototype" ? {} : (() => ({})), apply: () => ({}) , construct: () => ({}) });`);
  if (host === "herdr") lines.push("const S = globalThis.__shared ??= new Map(); export const shared = (k) => S.get(k) ?? null; export const setShared = (k, v) => S.set(k, JSON.parse(JSON.stringify(v)));");
  return lines.join("\n");
};

// The Chat copy's localStorage: its handoff cursor survives a restart through it.
const store = new Map();
Object.defineProperty(globalThis, "localStorage", { value: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) }, configurable: true });

registerHooks({
  resolve: (spec, ctx, next) => (HOSTS.includes(spec) ? { url: `stub:${spec}`, shortCircuit: true } : next(spec, ctx)),
  load: (url, ctx, next) => (url.startsWith("stub:") ? { format: "module", source: stub(url.slice(5)), shortCircuit: true } : next(url, ctx)),
});

const pages = await import(pathToFileURL(join(mod, "pages.js")).href);
const { Chat, handoffCursor } = await import(pathToFileURL(join(mod, "chat.js")).href);
const { startRequestAt } = await import(pathToFileURL(join(mod, "threads.js")).href);

const sent = [];
const composer = { sendContent: (content, files, _cx, o) => sent.push({ text: content.text, files, ...o }), sendText: (t) => sent.push({ text: t }) };
const submit = (q) => sent.push({ answer: q.id });
/** A Chat as its init makes it: cursors from handoffCursor (saved by an earlier run, else seeded). */
const startChat = () => Object.assign(Object.create(Chat.prototype), { outAt: handoffCursor("outAt", pages.OUTGOING), answerAt: handoffCursor("answerAt", pages.ANSWERS), composer, submit });
const texts = () => sent.map((s) => s.text ?? s.answer);
const cx = {};

// 1. First ever run: what was handed over while a Chat ran before (not early) is not replayed.
pages.handOff(pages.OUTGOING, { text: "old history", from: "threads" });
assert.equal(pages.chatAlive(), false, "no Chat has said it runs");
const first = startChat();
first.drainHandoffs(cx);
assert.deepEqual(texts(), [], "a fresh install does not replay history");

// 2. Hidden Chat: two messages and an answer handed over before its next poll.
pages.handOff(pages.OUTGOING, { text: "one @dev", content: { text: "one @dev", tokens: [] }, files: [{ name: "a.png", path: "/a.png" }], steer: true, from: "threads" });
pages.handOff(pages.OUTGOING, { text: "two", content: { text: "two", tokens: [] }, files: [], steer: false, from: "threads" });
pages.handOff(pages.ANSWERS, { q: { id: "q1" }, answers: [], dismissed: false });
first.drainHandoffs(cx); // the poll timer
first.drainHandoffs(cx); // the next poll
assert.equal(first.handedNew(), false, "render schedules nothing more once drained");
first.drainHandoffs(cx); // a render-scheduled drain after the poll took them
assert.deepEqual(texts(), ["one @dev", "two", "q1"], "each handed message and answer goes out once, in order");
assert.equal(sent[0].steer, true);
assert.equal(sent[0].files[0].path, "/a.png");
assert.equal(sent[0].from, "threads");

// 3. Restart with a saved cursor: nothing resent.
startChat().drainHandoffs(cx);
assert.equal(sent.length, 3, "a restarted Chat sends nothing twice");

// 4. Chat not running (the app opened on Home): two Threads sends, then the Chat starts.
pages.handOff(pages.OUTGOING, { text: "three", content: { text: "three", tokens: [] }, files: [], from: "threads", early: !pages.chatAlive() });
pages.handOff(pages.OUTGOING, { text: "four", content: { text: "four", tokens: [] }, files: [], from: "threads", early: !pages.chatAlive() });
const late = startChat();
late.drainHandoffs(cx);
late.drainHandoffs(cx);
assert.deepEqual(texts().slice(3), ["three", "four"], "both sends made before the Chat started go out once");
startChat().drainHandoffs(cx);
assert.equal(sent.length, 5, "and a restart after that resends neither");

// 5. Fresh install, Chat never opened: the early sends go out once, the history before them does not.
store.clear();
globalThis.__shared.clear();
pages.handOff(pages.OUTGOING, { text: "history", from: "threads" });
pages.handOff(pages.OUTGOING, { text: "five", from: "threads", early: true });
pages.handOff(pages.OUTGOING, { text: "six", from: "threads", early: true });
startChat().drainHandoffs(cx);
assert.deepEqual(texts().slice(5), ["five", "six"], "a fresh install sends what Threads handed over before Chat first showed");
startChat().drainHandoffs(cx);
assert.equal(sent.length, 7, "once");

// 6. Heartbeat: a fresh beat reads alive, a stale one does not, and a beat from a previous run does not.
globalThis.__shared.set(pages.CHAT_ALIVE, { run: pages.currentRunId(), at: Date.now() });
assert.equal(pages.chatAlive(), true);
assert.equal(pages.chatAlive(Date.now() + 60000), false, "a Chat that stopped beating counts as not running");
globalThis.__shared.set(pages.CHAT_ALIVE, { run: "an-earlier-run", at: Date.now() });
assert.equal(pages.chatAlive(), false, "a beat from a previous run reads as not alive");

// 7. Cold start (item 2): a start request written moments ago is honoured when the page starts.
const now = Date.now();
const fresh = { id: "t-cold", at: now };
assert.equal(startRequestAt(fresh, now), now - 1, "a fresh request is one ahead: the first follow opens it");
assert.ok(fresh.at > startRequestAt(fresh, now), "a fresh request is still new when followed");
const edge = { id: "t-edge", at: now - 5000 };
assert.ok(edge.at > startRequestAt(edge, now), "at the window edge the request is still new");
const past = { id: "t-past", at: now - 5001 };
assert.ok(!(past.at > startRequestAt(past, now)), "past the window it counts as already seen");
const old = { id: "t-old", at: now - 60000 };
assert.ok(!(old.at > startRequestAt(old, now)), "an old request counts as already seen");
assert.equal(startRequestAt(null, now), 0, "no request reads as the default");

// The Chat's composer queues handed content behind a send in flight, then sends each once.
const { Composer } = await import(pathToFileURL(join(mod, "composer.js")).href);
const out = [];
const box = Object.assign(Object.create(Composer.prototype), { outboxQueue: [], sending: true, dispatchContent: (c, f, o) => out.push([c.text, f.length, o.steer, typeof o.bounce]) });
box.sendContent({ text: "one", tokens: [] }, [{ path: "/a" }], cx, { steer: true, from: "threads" });
box.sendText("two", cx);
assert.equal(out.length, 0, "nothing goes while a send is in flight");
box.sending = false;
box.flushOutbox(cx);
box.flushOutbox(cx);
box.flushOutbox(cx);
assert.deepEqual(out, [["one", 1, true, "function"], ["two", 0, undefined, "undefined"]]);
console.log("handoff_once: ok —", sent.length, "items, each once (hidden, late start, restart, fresh install)");
