// The Plans page's pure helpers (plansview.js) and where the page sits: between Tasks and Goals,
// with showPage("plans") landing on it. gpui and herdr only exist in the app, so they are stubbed.

import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MODS = fileURLToPath(new URL("../mods/bot-herdr", import.meta.url));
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
const STUB = "const fn = () => proxy; const proxy = new Proxy(fn, { get(_t, k) { return (k === 'then' || typeof k === 'symbol') ? undefined : (..._a) => proxy; }, apply() { return proxy; } });";
const FS = 'export * from "node:fs/promises"; export const exists = async () => false;';
const SPECIAL = new Set(["shared", "setShared", "run", "layout", "settings", "readTextFile"]);
const HERDR_STUB = STUB + \`
const store = new Map();
globalThis.__bhRuns = globalThis.__bhRuns || [];
const shared = (k) => store.get(k) ?? null;
const setShared = (k, v) => { store.set(k, v); };
const run = (...a) => { globalThis.__bhRuns.push(a); };
const layout = () => null;
const settings = () => ({ zoom: 1 });
const readTextFile = async () => null;
export { shared, setShared, run, layout, settings, readTextFile };
\`;
export async function resolve(spec, ctx, next) {
  return names.has(spec) ? { url: "stub:" + spec, shortCircuit: true } : next(spec, ctx);
}
export async function load(url, ctx, next) {
  if (!url.startsWith("stub:")) return next(url, ctx);
  const spec = url.slice(5);
  if (spec === "fs/promises") return { format: "module", source: FS, shortCircuit: true };
  if (spec === "herdr") {
    const list = [...names.get(spec)].filter((n) => !SPECIAL.has(n)).map((n) => "proxy as " + n).join(", ");
    return { format: "module", source: HERDR_STUB + "export { " + list + " };", shortCircuit: true };
  }
  const list = [...names.get(spec)].map((n) => "proxy as " + n).join(", ");
  return { format: "module", source: STUB + "export { " + list + " };", shortCircuit: true };
}
`;
register(`data:text/javascript,${encodeURIComponent(HOOK)}`);
const { planStatusWord, planRows, openAsked, planWork, recordKind } = await import("../mods/bot-herdr/plansview.js");
const { PAGES, showPage } = await import("../mods/bot-herdr/pages.js");

test("planStatusWord names the three plan states and capitalises anything else", () => {
  assert.equal(planStatusWord("grilling"), "Grilling");
  assert.equal(planStatusWord("ready"), "Ready");
  assert.equal(planStatusWord("task"), "Started");
  assert.equal(planStatusWord("archived"), "Archived");
  assert.equal(planStatusWord("weird"), "Weird");
  assert.equal(planStatusWord(""), "");
  assert.equal(planStatusWord(null), "");
});

test("planRows sorts newest updated first, shapes each row, and drops rows without an id", () => {
  const rows = planRows([
    { id: "p-old", title: "Old", status: "task", round: 2, task: "t-1", goal: { maxSpendUsd: 15 }, updated: "2026-01-01T00:00:00.000Z" },
    { title: "No id", status: "ready", updated: "2026-01-04T00:00:00.000Z" },
    null,
    { id: "", title: "Blank id", status: "ready", updated: "2026-01-05T00:00:00.000Z" },
    { id: "p-new", title: "New", status: "grilling", round: 4, task: null, goal: null, updated: "2026-01-03T00:00:00.000Z" },
  ]);
  assert.deepEqual(rows.map((r) => r.id), ["p-new", "p-old"]);
  assert.deepEqual(rows[0], {
    id: "p-new", title: "New", status: "grilling", word: "Grilling", round: 4, task: null, goal: null,
  });
  assert.equal(rows[1].word, "Started");
  assert.equal(rows[1].task, "t-1");
  assert.deepEqual(rows[1].goal, { maxSpendUsd: 15 });
  assert.deepEqual(planRows(null), []);
  assert.deepEqual(planRows("junk"), []);
});

test("openAsked keeps only the open question sets and flattens each set's question texts", () => {
  const out = openAsked({
    asked: [
      { id: "q-open", title: "Open set", status: "open", questions: [{ text: "Which layout?" }, "Plain text", { text: "" }] },
      { id: "q-answered", title: "Answered set", status: "answered", questions: [{ text: "Done?" }] },
      { id: "q-empty", title: "Empty open set", status: "open", questions: [] },
    ],
  });
  assert.deepEqual(out, [
    { id: "q-open", title: "Open set", questions: ["Which layout?", "Plain text"] },
    { id: "q-empty", title: "Empty open set", questions: [] },
  ]);
  assert.deepEqual(openAsked(null), []);
  assert.deepEqual(openAsked({}), []);
});

test("a started plan routes by its thread kind, not its goal criteria configuration", () => {
  const taskWithCriteria = {
    id: "p-task", status: "task", task: "t-task", goal: { criteria: [{ id: "c1", text: "bh check" }] },
  };
  const goalPlan = { id: "p-goal", status: "task", task: "g-goal", goal: null };
  assert.equal(recordKind({ kind: "task", goal: { criteria: [] } }), "task");
  assert.equal(recordKind({ kind: "goal" }), "goal");
  assert.equal(recordKind({ mode: "goal" }), "goal");
  assert.equal(recordKind(null), "task");

  assert.deepEqual(planWork(taskWithCriteria, { "t-task": "task" }, {}), {
    target: "t-task", kind: "task", label: "Open task",
  });
  const taskRecord = recordKind({ kind: "task", goal: { criteria: [{ id: "c1" }] } });
  assert.equal(planWork(taskWithCriteria, {}, { "t-task": taskRecord }).label, "Open task");
  assert.deepEqual(planWork(goalPlan, { "g-goal": "goal" }, {}), {
    target: "g-goal", kind: "goal", label: "Open goal",
  });
  assert.equal(planWork(taskWithCriteria, {}, {}).label, "Open task", "unknown defaults to task");
  assert.equal(planWork({ status: "ready", task: null, goal: null }, {}, {}), null);
});

test("pages.js puts Plans between Tasks and Goals, and showPage('plans') selects that page", () => {
  const ids = PAGES.map((p) => p.id);
  const at = (id) => ids.indexOf(id);
  assert.ok(at("tasks") > -1 && at("plans") > at("tasks") && at("goals") > at("plans"), "plans sits between tasks and goals");
  assert.equal(PAGES.find((p) => p.id === "plans").icon, "page-plans");
  assert.equal(PAGES.find((p) => p.id === "plans").label, "Plans");

  globalThis.__bhRuns.length = 0;
  showPage("plans");
  const selects = globalThis.__bhRuns.filter((a) => a[0] === "layout.select").map((a) => a[1]);
  assert.deepEqual(selects, [
    { stack: "stage", child: "pages" },
    { stack: "pages", child: "plans" },
  ]);
});
