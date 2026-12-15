// Unit tests for the status badge vocabulary and its shipped icon assets.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { register } from "node:module";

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
const FS = 'export * from "node:fs/promises"; export const exists = async () => false;';
const STUB = 'const fn = () => proxy; const proxy = new Proxy(fn, { get(_t, k) { return (k === "then" || typeof k === "symbol") ? undefined : (..._a) => proxy; }, apply() { return proxy; } });';
export async function resolve(spec, ctx, next) {
  return names.has(spec) ? { url: "stub:" + spec, shortCircuit: true } : next(spec, ctx);
}
export async function load(url, ctx, next) {
  if (!url.startsWith("stub:")) return next(url, ctx);
  const spec = url.slice(5);
  if (spec === "fs/promises") return { format: "module", source: FS, shortCircuit: true };
  const list = [...names.get(spec)].map((n) => "proxy as " + n).join(", ");
  return { format: "module", source: STUB + "\\nexport { " + list + " };", shortCircuit: true };
}
`;
register(`data:text/javascript,${encodeURIComponent(HOOK)}`);

const { BADGES, badgeKind } = await import("../mods/bot-herdr/badge.js");

test("badgeKind maps the listed statuses and leaves other states to the plain glyph", () => {
  assert.equal(badgeKind("done"), "completed");
  for (const status of ["working", "active", "now"]) assert.equal(badgeKind(status), "progress", status);
  for (const status of ["needsYou", "blocked"]) assert.equal(badgeKind(status), "blocked", status);
  for (const status of ["idle", "paused", "skipped"]) assert.equal(badgeKind(status), null, status);
  assert.equal(badgeKind(undefined), null);
});

test("badges carry their exact labels and shipped icons where they have one", () => {
  assert.equal(BADGES.completed.label, "Completed");
  assert.equal(BADGES.progress.label, "In Progress...");
  assert.equal(BADGES.blocked.label, "Blocked");
  assert.ok(BADGES.completed.icon, "completed badge has an icon");
  assert.ok(BADGES.blocked.icon, "blocked badge has an icon");
  assert.equal(BADGES.progress.icon, null);
  for (const badge of Object.values(BADGES)) {
    if (badge.icon) assert.equal(existsSync(`${MODS}/icons/${badge.icon}.svg`), true, `missing icon ${badge.icon}`);
  }
});

test("the plan sheet draws open questions from asked and shares Answer in Chat with the Plans row", () => {
  const plandoc = readFileSync(`${MODS}/plandoc.js`, "utf8");
  const plansview = readFileSync(`${MODS}/plansview.js`, "utf8");
  assert.match(plandoc, /export function openAsked/);
  assert.match(plandoc, /openAsked\(p\)/);
  assert.match(plandoc, /sectionLabel\(c, "Open questions"\)/);
  assert.match(plandoc, /export function answerInChatButton/);
  assert.match(plansview, /import \{[^}]*answerInChatButton[^}]*\} from "\.\/plandoc\.js"/);
  assert.doesNotMatch(plansview, /showPage\("chat"\)/);
});
