// The focus owner (focus.js): one shared target says which box may take the keyboard, pages write
// it when they come up, and no view focuses a box while it is drawn.

import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MODS = fileURLToPath(new URL("../mods/bot-herdr", import.meta.url));
const modSrc = (name) => readFileSync(`${MODS}/${name}`, "utf8");

// herdr only exists in the app: here its shared values live in a Map and its calls are recorded.
const HOOK = `
const HERDR = \`
const store = new Map();
export const calls = [];
export const shared = (k) => store.get(k) ?? null;
export const setShared = (k, v) => { store.set(k, v); };
export const run = (...a) => { calls.push(a); };
export const layout = () => null;
\`;
export async function resolve(spec, ctx, next) {
  return spec === "herdr" ? { url: "stub:herdr", shortCircuit: true } : next(spec, ctx);
}
export async function load(url, ctx, next) {
  return url === "stub:herdr" ? { format: "module", source: HERDR, shortCircuit: true } : next(url, ctx);
}
`;
register(`data:text/javascript,${encodeURIComponent(HOOK)}`);
const { FOCUS_TARGET, ROUTE_THREADS, setFocusTarget, focusTarget, mayFocus, setRouteThread, routeThread } = await import("../mods/bot-herdr/focus.js");
const { showPage, openWork, openThread } = await import("../mods/bot-herdr/pages.js");
const herdr = await import("herdr");

test("focus target: empty before anything asks, then the last route, thread and field with a fresh stamp", () => {
  assert.equal(FOCUS_TARGET, "bot-herdr.focus-target");
  assert.deepEqual(focusTarget(), { route: null, threadId: null, field: "composer", at: 0 });
  assert.equal(mayFocus("chat", "main"), false);
  const t = setFocusTarget({ route: "tasks", threadId: "t-20261208-abcd" });
  assert.equal(t.field, "composer");
  assert.ok(t.at > 0);
  assert.deepEqual(herdr.shared(FOCUS_TARGET), t);
  assert.equal(mayFocus("tasks", "t-20261208-abcd"), true);
  assert.equal(mayFocus("tasks", "t-20261208-zzzz"), false);
  assert.equal(mayFocus("chat", "main"), false);
});

test("an input holding the keyboard stops every box from taking it", () => {
  setFocusTarget({ route: "chat", threadId: "main", field: "input" });
  assert.equal(mayFocus("chat", "main"), false);
  setFocusTarget({ route: "chat", threadId: "main", field: "composer" });
  assert.equal(mayFocus("chat", "main"), true);
});

test("showPage and openWork name the focus target: Chat's box is main, a work page's its thread", () => {
  showPage("chat");
  assert.deepEqual({ ...focusTarget(), at: 0 }, { route: "chat", threadId: "main", field: "composer", at: 0 });
  showPage("library");
  assert.equal(focusTarget().route, "library");
  assert.equal(focusTarget().threadId, null);
  openWork("goal", "g-20261208-abcd");
  assert.deepEqual({ ...focusTarget(), at: 0 }, { route: "goals", threadId: "g-20261208-abcd", field: "composer", at: 0 });
  openWork("task", null);
  assert.deepEqual({ ...focusTarget(), at: 0 }, { route: "tasks", threadId: null, field: "composer", at: 0 });
  // A goal id not listed yet opens on Goals; a task id on Tasks.
  openThread("g-20261208-wxyz");
  assert.equal(focusTarget().route, "goals");
  openThread("t-20261208-wxyz");
  assert.equal(focusTarget().route, "tasks");
});

test("the old FOCUS stamp and OPEN_THREAD are gone, and ctrl+shift+m targets the page on screen", () => {
  for (const f of readdirSync(MODS).filter((f) => f.endsWith(".js"))) {
    assert.doesNotMatch(modSrc(f), /\bFOCUS\b|OPEN_THREAD/, f);
  }
  const sw = modSrc("switch.js");
  assert.match(sw, /if \(command === "focus"\) focusHere\(\);/);
  const here = sw.slice(sw.indexOf("function focusHere()"), sw.indexOf("export function stateView"));
  assert.match(here, /activeStage\(\) === "terminals" \? "chat"/);
  assert.match(here, /routeThread\(page\)/);
  assert.match(here, /setFocusTarget\(\{ route: page, threadId, field: "composer" \}\)/);
});

test("routeThread remembers the open thread on Tasks/Goals so Ctrl+Shift+M reaches it after showPage or auto-select", () => {
  assert.equal(ROUTE_THREADS, "bot-herdr.route-threads");
  assert.equal(routeThread("tasks"), null);
  setRouteThread("tasks", "t-20261208-open");
  assert.equal(routeThread("tasks"), "t-20261208-open");
  // showPage("tasks") clears focusTarget().threadId to null; focusHere falls back to routeThread("tasks").
  showPage("tasks");
  assert.equal(focusTarget().threadId, null);
  const resolved = focusTarget().route === "tasks" && focusTarget().threadId ? focusTarget().threadId : routeThread("tasks");
  setFocusTarget({ route: "tasks", threadId: resolved, field: "composer" });
  assert.equal(mayFocus("tasks", "t-20261208-open"), true);
  setRouteThread("tasks", null);
  assert.equal(routeThread("tasks"), null);
  // WorkPage and ThreadPane record routeThread and mark field: "input" on inline/search inputs.
  const wp = modSrc("workpage.js");
  assert.match(wp, /setRouteThread\(this\.view, id\)/);
  assert.match(wp, /setRouteThread\(this\.view, null\)/);
  assert.match(wp, /setFocusTarget\(\{ route: this\.view, threadId: null, field: "composer" \}\)/);
  assert.match(wp, /field: "input"/);
  const tp = modSrc("threadpane.js");
  assert.match(tp, /setFocusTarget\(\{ route: this\.owner\.route, threadId: this\.threadId, field: "input" \}\)/);
});

test("foldRegion is no tab stop and folds on no key; keepPress lives in look.js alone", () => {
  const look = modSrc("look.js");
  const region = look.slice(look.indexOf("export function foldRegion"), look.indexOf("export const keepPress"));
  assert.doesNotMatch(region, /tab_index|on_key_down/);
  assert.match(look, /export const keepPress = \(el\) => el\.on_mouse_down\("left", \(_e, cx\) => cx\.stop_propagation\(\)\);/);
  const chat = modSrc("chat.js");
  assert.doesNotMatch(chat, /const keepPress =/);
  assert.match(chat, /import \{[^}]*\bkeepPress\b[^}]*\} from "\.\/look\.js"/);
  assert.match(chat, /keepPress\(Input\.new\(this\.commentBox\(/);
});

test("Main Chat focuses only from a timer after a new target, gated by mayFocus; the feed folds on click", () => {
  const chat = modSrc("chat.js");
  const watch = chat.slice(chat.indexOf("  watchFocus(cx) {"), chat.indexOf("  space() {"));
  assert.match(watch, /cx\.timer\.after\(1, \(\) => \{\s*if \(mayFocus\("chat", "main"\)\) this\.composer\.focus\(\);/);
  assert.doesNotMatch(chat, /timer\.after\(300, \(\) => this\.composer\.focus\(\)\)/);
  assert.match(chat, /\.on_click\(\(_e, cx\) => this\.foldBox\(cx\)\), "Conversation"\)/);
  const fold = chat.slice(chat.indexOf("  foldBox(cx) {"), chat.indexOf("  render(cx) {"));
  assert.match(fold, /if \(this\.composer\.focused \|\| focusTarget\(\)\.field === "input"\) return;/);
});

/** The body of every `render(…) {` / `renderFrame(…) {` method in a source, by brace count. */
function renderBodies(src) {
  const out = [];
  for (const m of src.matchAll(/^\s+(render|renderFrame)\([^)]*\)\s*\{/gm)) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    for (; i < src.length && depth > 0; i++) {
      if (src[i] === "{") depth++;
      else if (src[i] === "}") depth--;
    }
    out.push({ name: m[1], body: src.slice(start, i - 1) });
  }
  return out;
}

/** The text with every `timer.after(…)` call taken out (focusing from there is allowed). */
function withoutTimers(body) {
  let out = "";
  let i = 0;
  for (;;) {
    const at = body.indexOf("timer.after(", i);
    if (at < 0) return out + body.slice(i);
    out += body.slice(i, at);
    let depth = 0;
    let j = at + "timer.after".length;
    for (; j < body.length; j++) {
      if (body[j] === "(") depth++;
      else if (body[j] === ")" && --depth === 0) break;
    }
    i = j + 1;
  }
}

test("tripwire: no mods/bot-herdr/*.js calls .focus() inside render or renderFrame outside timer.after", () => {
  const hits = [];
  for (const f of readdirSync(MODS).filter((f) => f.endsWith(".js"))) {
    for (const { name, body } of renderBodies(modSrc(f))) {
      if (/\.focus\(\)/.test(withoutTimers(body))) hits.push(`${f} ${name}()`);
    }
  }
  assert.deepEqual(hits, []);
  // The tripwire itself catches one.
  const bad = "class X {\n  render(cx) {\n    this.box.focus();\n    return 1;\n  }\n}";
  assert.equal(/\.focus\(\)/.test(withoutTimers(renderBodies(bad)[0].body)), true);
  const ok = "class X {\n  render(cx) {\n    cx.timer.after(1, () => { this.box.focus(); });\n  }\n}";
  assert.equal(/\.focus\(\)/.test(withoutTimers(renderBodies(ok)[0].body)), false);
});
