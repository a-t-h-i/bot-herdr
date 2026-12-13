// The test suite in two tiers: `fast` (what `bh check` runs) is every test file not listed below;
// `slow` is the subprocess-heavy files, run with bounded concurrency so a busy machine stays usable.
// usage: node test/run-tier.mjs fast|slow|all

import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Files that spawn many real processes or take over 8 s alone (measured 2026-12-12). */
export const SLOW_TESTS = Object.freeze([
  "chat-engine.test.mjs",
  "compact.test.mjs",
  "convo.test.mjs",
  "engine.test.mjs",
  "goal-checkpoint.test.mjs",
  "goal-contracts.test.mjs",
  "goal-milestones.test.mjs",
  "guardrails.test.mjs",
  "headless.test.mjs",
  "improve-safety.test.mjs",
  "improve.test.mjs",
  "mockup-browser.test.mjs",
  "mockup-questions.test.mjs",
  "resilience.test.mjs",
  "resolve-gate.test.mjs",
  "round5.test.mjs",
  "ship.test.mjs",
  "skills-classifier.test.mjs",
  "store.test.mjs",
  "task-plan-delete.test.mjs",
  "tasks-contracts.test.mjs",
  "verify.test.mjs",
  "worktree.test.mjs",
]);

const DIR = fileURLToPath(new URL(".", import.meta.url));

/** Every test file, by name. */
export const allTests = () => readdirSync(DIR).filter((f) => f.endsWith(".test.mjs")).sort();

/** The files of one tier: `slow` is the list above, `fast` everything else. */
export const tierFiles = (tier) => allTests().filter((f) => SLOW_TESTS.includes(f) === (tier === "slow"));

/** Runs one tier under node --test and returns its exit code. */
function runTier(tier) {
  const files = tierFiles(tier).map((f) => `test/${f}`);
  const args = ["--test", ...(tier === "slow" ? ["--test-concurrency=4"] : []), ...files];
  const r = spawnSync(process.execPath, args, { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: "inherit" });
  return r.status ?? 1;
}

// Under node --test (bh check runs every changed test/ file) it is a module, not the CLI.
if (process.argv[1] === fileURLToPath(import.meta.url) && !process.env.NODE_TEST_CONTEXT) {
  const mode = process.argv[2];
  if (!["fast", "slow", "all"].includes(mode)) {
    console.error("usage: node test/run-tier.mjs fast|slow|all");
    process.exit(2);
  }
  const tiers = mode === "all" ? ["fast", "slow"] : [mode];
  // Both tiers run even when the first fails, so one run reports every failure.
  const codes = tiers.map(runTier);
  process.exit(codes.some((c) => c !== 0) ? 1 : 0);
}
