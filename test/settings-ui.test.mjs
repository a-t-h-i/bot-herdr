// Settings › Agents and General (Section 4.7): the Sub-Orchestrator's "Same as Orchestrator" switch,
// the leads' doctor line, Git isolation's default and Ship's Push after merge.

import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MODS = fileURLToPath(new URL("../mods/bot-herdr", import.meta.url));

// settings.js imports gpui and herdr, which only herdr's runtime has: they become callable stubs
// whose names come from the sources, as in test/feed-items.test.mjs.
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
const ANY = "const any = (v) => new Proxy(function () {}, { get: (t, k) => (k === 'then' || typeof k === 'symbol') ? undefined : v, apply: () => v, construct: () => v });";
const FS = 'export * from "node:fs/promises"; export const exists = async () => false;';
export async function resolve(spec, ctx, next) {
  return names.has(spec) ? { url: "stub:" + spec, shortCircuit: true } : next(spec, ctx);
}
export async function load(url, ctx, next) {
  if (!url.startsWith("stub:")) return next(url, ctx);
  const spec = url.slice(5);
  if (spec === "fs/promises") return { format: "module", source: FS, shortCircuit: true };
  const list = [...names.get(spec)].map((n) => "v as " + n).join(", ");
  return { format: "module", source: ANY + "\\nconst v = any(function () {});\\nexport { " + list + " };", shortCircuit: true };
}
`;
register(`data:text/javascript,${encodeURIComponent(HOOK)}`);
const S = await import("../mods/bot-herdr/settings.js");
const { roster } = await import("../mods/bot-herdr/roster.js");

const SRC = readFileSync(`${MODS}/settings.js`, "utf8");

test("the Sub-Orchestrator follows the Orchestrator until its switch is turned off", () => {
  const list = roster([]);
  const at = list.findIndex((a) => a.role === "orchestrator");
  const sub = list[at + 1];
  assert.equal(sub.role, "sub-orchestrator", "the Sub-Orchestrator's card comes right after the Orchestrator's");
  assert.equal(S.subOrchestratorInherits(sub), true);
  assert.equal(S.subOrchestratorInherits({ ...sub, inherit: false }), false);
  assert.equal(S.subOrchestratorInherits({ ...list[at], inherit: true }), false, "only the Sub-Orchestrator inherits");
  assert.equal(S.subOrchestratorInherits(roster([{ role: "sub-orchestrator", inherit: false }])[1]), false);
});

test("the doctor line reads loading, unprobed, passed and failed", () => {
  assert.equal(S.doctorStatusSummary(undefined).state, "loading");
  assert.deepEqual(S.doctorStatusSummary(null), { state: "unprobed", text: "Doctor: not probed yet" });
  assert.equal(S.doctorStatusSummary([]).state, "unprobed");
  assert.deepEqual(S.doctorStatusSummary([{ ok: true, harness: "claude", model: "opus", cached: true }]),
    { state: "pass", text: "Doctor: passed on claude opus, cached" });
  const fail = S.doctorStatusSummary([{ ok: false, harness: "codex", model: "", cached: false, error: "hc not found" }]);
  assert.deepEqual(fail, { state: "fail", text: "Doctor: failed on codex — hc not found" });
});

test("a team save refusal shows on the lead it names only", () => {
  const problem = "Couldn't save the team for the agents: Not saved: sub-orchestrator on codex failed its doctor probe (x).";
  assert.equal(S.leadSaveError(problem, "sub-orchestrator"), problem);
  assert.equal(S.leadSaveError(problem, "orchestrator"), null);
  assert.equal(S.leadSaveError("Not saved: orchestrator on pi failed its doctor probe (y).", "orchestrator") !== null, true);
  assert.equal(S.leadSaveError(null, "orchestrator"), null);
});

test("Git isolation defaults to a worktree and Ship pushes after merge unless turned off", () => {
  assert.deepEqual(S.GIT_ISOLATION_OPTIONS, [["worktree", "Worktree (default)"], ["branch", "Branch"], ["off", "Off"]]);
  assert.equal(S.gitIsolationOf({}), "worktree");
  assert.equal(S.gitIsolationOf(null), "worktree");
  assert.equal(S.gitIsolationOf({ git: "off" }), "off");
  assert.equal(S.shipPushOf({}), true);
  assert.equal(S.shipPushOf({ shipPush: false }), false);
});

test("settings.js keeps its grids and never asks the doctor from render", () => {
  for (const re of [/bh-general-grid/, /bh-resilience-grid/, /settingsGridColumns/, /"Git isolation"/, /"Push after merge"/, /"Same as Orchestrator"/, /"Retest"/]) assert.match(SRC, re);
  assert.doesNotMatch(SRC, /"Git per task"/);
  assert.doesNotMatch(SRC, /k\.git \?\? "off"/);
  // bh doctor runs from one place (askDoctor), reached from loadDoctor only: never from a render.
  assert.equal(SRC.match(/\["doctor",/g)?.length, 1);
  assert.equal(SRC.match(/askDoctor\(/g)?.length, 2, "askDoctor is defined once and called once");
  const render = SRC.slice(SRC.indexOf("  render(cx) {"), SRC.indexOf("  tabs(c, section) {"));
  assert.doesNotMatch(render, /loadDoctor|askDoctor/, "render reads the doctor status; it never asks for it");
  assert.match(SRC, /"--fresh"/);
});
