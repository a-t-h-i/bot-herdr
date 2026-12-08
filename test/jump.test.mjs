// Ctrl+K Quick Jump (jump.js): the pure ranking over Tasks, Goals and the Library. herdr and gpui
// only exist in the app, so their imports are answered by do-nothing stubs here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MODS = fileURLToPath(new URL("../mods/bot-herdr", import.meta.url));
const HOOK = `
import { readdirSync, readFileSync } from "node:fs";
const MODS = ${JSON.stringify(MODS)};
const BARE = ["gpui-kit", "gpui-base", "herdr"];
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
const STUB = 'const fn = () => proxy; const proxy = new Proxy(fn, { get(_t, k) { return (k === "then" || typeof k === "symbol") ? undefined : (..._a) => proxy; }, apply() { return proxy; } });';
export async function resolve(spec, ctx, next) {
  return names.has(spec) ? { url: "stub:" + spec, shortCircuit: true } : next(spec, ctx);
}
export async function load(url, ctx, next) {
  if (!url.startsWith("stub:")) return next(url, ctx);
  const list = [...names.get(url.slice(5))].map((n) => "proxy as " + n).join(", ");
  return { format: "module", source: STUB + "\\nexport { " + list + " };", shortCircuit: true };
}
`;
register(`data:text/javascript,${encodeURIComponent(HOOK)}`);
const { rankJumpItems, jumpOrder } = await import("../mods/bot-herdr/jump.js");

const items = (n, kind = "task") => Array.from({ length: n }, (_, i) => ({ kind, id: `${kind}-${i}`, title: `Item ${i}`, subtitle: "" }));
const titles = (group) => group.items.map((i) => i.title);

test("an empty query lists each group's first eight, in order, and drops empty groups", () => {
  const out = rankJumpItems("", [
    { id: "tasks", label: "Tasks", items: items(12) },
    { id: "goals", label: "Goals", items: [] },
    { id: "library", label: "Library", items: items(3, "library") },
  ]);
  assert.deepEqual(out.map((g) => g.id), ["tasks", "library"]);
  assert.equal(out[0].items.length, 8);
  assert.deepEqual(titles(out[0]).slice(0, 2), ["Item 0", "Item 1"]);
  assert.equal(out[1].items.length, 3);
  assert.equal(rankJumpItems("item", [{ id: "t", items: items(20) }])[0].items.length, 8);
  assert.equal(rankJumpItems("", [{ id: "t", items: items(5) }], { maxPerGroup: 2 })[0].items.length, 2);
});

test("title matches rank ahead of subtitle, id and body matches; prefix ahead of mid-title", () => {
  const out = rankJumpItems("deploy", [{ id: "tasks", items: [
    { id: "a", title: "Fix the login page", subtitle: "deploy blocked" },
    { id: "b", title: "Retry deploy script" },
    { id: "c", title: "Notes", body: "how we deploy" },
    { id: "d", title: "Deploy to staging" },
    { id: "e", title: "Unrelated" },
    { id: "deploy-9", title: "Something else" },
  ] }]);
  assert.deepEqual(out[0].items.map((i) => i.id), ["d", "b", "a", "c", "deploy-9"]);
});

test("ties keep their listed order, and matching ignores case and surrounding spaces", () => {
  const out = rankJumpItems("  ALPHA ", [{ id: "g", items: [
    { id: "1", title: "alpha one" },
    { id: "2", title: "Alpha two" },
    { id: "3", title: "the ALPHA" },
  ] }]);
  assert.deepEqual(out[0].items.map((i) => i.id), ["1", "2", "3"]);
});

test("Tasks, Goals and Library rank separately and keep their order; jumpOrder walks them in turn", () => {
  const out = rankJumpItems("plan", [
    { id: "tasks", label: "Tasks", items: [{ kind: "task", id: "t-1", title: "Plan the release" }] },
    { id: "goals", label: "Goals", items: [{ kind: "goal", id: "g-1", title: "Ship", subtitle: "plan ready" }, { kind: "goal", id: "g-2", title: "Nope" }] },
    { id: "library", label: "Library", items: [{ kind: "library", sub: "learning", id: "learning:x", title: "How planning works" }] },
  ]);
  assert.deepEqual(out.map((g) => [g.id, g.label, g.items.length]), [["tasks", "Tasks", 1], ["goals", "Goals", 1], ["library", "Library", 1]]);
  assert.deepEqual(jumpOrder(out).map((i) => i.id), ["t-1", "g-1", "learning:x"]);
  assert.deepEqual(rankJumpItems("zzz", [{ id: "tasks", items: items(4) }]), []);
});

test("hostile input answers as no results, never a throw", () => {
  for (const bad of [null, undefined, {}, "junk", 7, true, [null, 7, "x"], [{ id: "t", items: "junk" }], [{ id: "t", items: [null, 3, { title: {} }] }]]) {
    assert.doesNotThrow(() => rankJumpItems("a", bad));
    assert.ok(Array.isArray(rankJumpItems("a", bad)));
  }
  for (const q of [null, undefined, 42, {}, []]) assert.doesNotThrow(() => rankJumpItems(q, [{ id: "t", items: items(2) }]));
  assert.equal(rankJumpItems(null, [{ id: "t", items: items(2) }])[0].items.length, 2);
  assert.deepEqual(rankJumpItems("a", [{ id: "t", items: [{ title: { x: 1 }, subtitle: ["a"] }] }]), []);
});

test("the dialog focuses its box from a timer, and main.js registers jump without the old Work view", () => {
  const jump = readFileSync(`${MODS}/jump.js`, "utf8");
  assert.match(jump, /cx\.timer\.after\(1, \(\) => this\.input\.focus\(\)\)/);
  assert.match(jump, /keepPress\(Input\.new\(this\.input\)/);
  const main = readFileSync(`${MODS}/main.js`, "utf8");
  assert.match(main, /import \{ Jump \} from "\.\/jump\.js";/);
  assert.match(main, /\bjump: Jump\b/);
  assert.doesNotMatch(main, /work\.js|\bWork\b|"work"/);
  assert.ok(readdirSync(MODS).includes("jump.js"));
});
