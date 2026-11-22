// purpose: proves a Threads send handed to the Chat goes out exactly once, from the poll timer
//          alone (Chat page hidden) and when poll and render both drain, using the real
//          pages.js handOff/handedSince and chat.js Chat.prototype.drainHandoffs.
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

registerHooks({
  resolve: (spec, ctx, next) => (HOSTS.includes(spec) ? { url: `stub:${spec}`, shortCircuit: true } : next(spec, ctx)),
  load: (url, ctx, next) => (url.startsWith("stub:") ? { format: "module", source: stub(url.slice(5)), shortCircuit: true } : next(url, ctx)),
});

const pages = await import(pathToFileURL(join(mod, "pages.js")).href);
const { Chat } = await import(pathToFileURL(join(mod, "chat.js")).href);

const sent = [];
const chat = Object.assign(Object.create(Chat.prototype), {
  outAt: 0,
  answerAt: 0,
  composer: { sendContent: (content, files, _cx, o) => sent.push({ text: content.text, files, ...o }), sendText: (t) => sent.push({ text: t }) },
  submit: (q) => sent.push({ answer: q.id }),
});
const cx = {};

// Threads hands two messages over before the Chat's next poll (the Chat page is hidden).
pages.handOff(pages.OUTGOING, { text: "one @dev", content: { text: "one @dev", tokens: [] }, files: [{ name: "a.png", path: "/a.png" }], steer: true, from: "threads" });
pages.handOff(pages.OUTGOING, { text: "two", content: { text: "two", tokens: [] }, files: [], steer: false, from: "threads" });
pages.handOff(pages.ANSWERS, { q: { id: "q1" }, answers: [], dismissed: false });
chat.drainHandoffs(cx); // the poll timer
chat.drainHandoffs(cx); // the next poll
assert.equal(chat.handedNew(), false, "render schedules nothing more once drained");
chat.drainHandoffs(cx); // a render-scheduled drain after the poll took them
assert.deepEqual(sent.map((s) => s.text ?? s.answer), ["one @dev", "two", "q1"], "each handed message and answer goes out once, in order");
assert.equal(sent[0].steer, true);
assert.equal(sent[0].files[0].path, "/a.png");
assert.equal(sent[0].from, "threads");

// A Chat made later starts from the last `at`: nothing old goes out again.
const later = Object.assign(Object.create(Chat.prototype), { outAt: globalThis.__shared.get(pages.OUTGOING).at, answerAt: globalThis.__shared.get(pages.ANSWERS).at, composer: chat.composer, submit: chat.submit });
later.drainHandoffs(cx);
assert.equal(sent.length, 3, "a reloaded Chat sends nothing twice");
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
console.log("handoff_once: ok —", sent.length, "items, each once");
