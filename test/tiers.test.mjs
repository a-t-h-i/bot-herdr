// The test tiers: every test file runs in exactly one of them, and the suite timeouts bh check uses.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SLOW_TESTS, allTests, tierFiles } from "./run-tier.mjs";

test("every test file belongs to exactly one tier", () => {
  const fast = tierFiles("fast");
  const slow = tierFiles("slow");
  assert.deepEqual([...fast, ...slow].sort(), allTests());
  assert.equal(fast.filter((f) => slow.includes(f)).length, 0);
  assert.ok(fast.includes("tiers.test.mjs"));
});

test("every slow test exists on disk, once", () => {
  for (const f of SLOW_TESTS) assert.ok(existsSync(fileURLToPath(new URL(f, import.meta.url))), f);
  assert.equal(new Set(SLOW_TESTS).size, SLOW_TESTS.length);
});

test("the suite timeouts: fast at least 5 min, full at least 15 min and longer than fast", () => {
  // Read from source: importing bh.mjs would run the CLI.
  const src = readFileSync(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url), "utf8");
  const value = (name) => Number(new RegExp(`export const ${name} = ([\\d_]+);`).exec(src)?.[1].replace(/_/g, ""));
  const fast = value("FAST_SUITE_TIMEOUT_MS");
  const full = value("FULL_SUITE_TIMEOUT_MS");
  assert.ok(fast >= 300_000, `fast ${fast}`);
  assert.ok(full >= 900_000 && full > fast, `full ${full}`);
});

test("package.json runs the tiers", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(scripts["test:fast"], "node test/run-tier.mjs fast");
  assert.equal(scripts["test:slow"], "node test/run-tier.mjs slow");
  assert.equal(scripts.test, "node test/run-tier.mjs all");
});
