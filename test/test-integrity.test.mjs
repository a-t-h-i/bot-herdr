import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanRepoIntegrity, scanTestIntegrity } from "../mods/bot-herdr/engine/lib/test-integrity.mjs";

const diffOf = (file, lines) => [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, "@@ -1,9 +1,9 @@", ...lines].join("\n");

test("all six rules fire with deterministic TI ids and a stable shape", () => {
  const diff = [
    diffOf("test/a.test.mjs", ["-assert.equal(a, 1);", "-assert.ok(b);", "+test.only('x', () => {});", "+setTimeout(done, 10);", "+process.exit(0);"]),
    "diff --git a/test/gone.test.mjs b/test/gone.test.mjs\n--- a/test/gone.test.mjs\n+++ /dev/null\n@@ -1 +0,0 @@\n-x",
  ].join("\n");
  const r = scanTestIntegrity({ diff, nameStatus: ["M\ttest/fixtures/data.json"] });
  assert.equal(r.ok, false);
  assert.deepEqual(r.findings.map((f) => [f.id, f.rule, f.file, f.line]), [
    ["TI-1", "assertions_dropped", "test/a.test.mjs", null],
    ["TI-2", "test_modifier_added", "test/a.test.mjs", 1],
    ["TI-3", "test_sabotage_added", "test/a.test.mjs", 3],
    ["TI-4", "test_sleep_added", "test/a.test.mjs", 2],
    ["TI-5", "fixture_or_mock_edited", "test/fixtures/data.json", null],
    ["TI-6", "test_deleted", "test/gone.test.mjs", null],
  ]);
  for (const f of r.findings) assert.deepEqual(Object.keys(f).sort(), ["detail", "file", "id", "line", "rule"]);
});

test("an edited assertion with equal net count and comment-only lines are not flagged", () => {
  const diff = diffOf("test/a.test.mjs", ["-assert.equal(a, 1);", "+assert.equal(a, 2);", "+// setTimeout(x) and it.skip(y)", "+ * .skip( in docs"]);
  assert.deepEqual(scanTestIntegrity({ diff }), { ok: true, findings: [] });
});

test("Goal-only script and .npmrc edits are not flagged", () => {
  const diff = diffOf(".npmrc", ["+node-options=--require x"]) + "\n" + diffOf("scripts/verify.mjs", ["-process.exit(1)", "+process.exit(0)"]);
  assert.equal(scanTestIntegrity({ diff, nameStatus: ["M\t.npmrc", "M\t.bot-herdr/scripts/check.mjs"] }).ok, true);
});

test("untracked test content is scanned and non-git dirs scan clean", () => {
  const r = scanTestIntegrity({ untracked: [{ path: "test/new.test.mjs", content: "ok\nit.skip('x')" }, "test/b.test.mjs"] });
  assert.deepEqual(r.findings.map((f) => [f.rule, f.line]), [["test_modifier_added", 2]]);
  const dir = mkdtempSync(join(tmpdir(), "ti-nogit-"));
  assert.deepEqual(scanRepoIntegrity(dir), { ok: true, findings: [] });
  rmSync(dir, { recursive: true, force: true });
});

test("scanRepoIntegrity reads committed, uncommitted and untracked changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "ti-git-"));
  const git = (...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" });
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "test/a.test.mjs"), "assert.ok(1);\nassert.ok(2);\n");
  writeFileSync(join(dir, ".npmrc"), "a=1\n");
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "base");
  writeFileSync(join(dir, "test/a.test.mjs"), "assert.ok(1);\n");
  git("commit", "-qam", "drop");
  writeFileSync(join(dir, "test/a.test.mjs"), "assert.ok(1);\nsetTimeout(f, 5);\n");
  writeFileSync(join(dir, ".npmrc"), "a=2\n");
  writeFileSync(join(dir, "test/new.test.mjs"), "process.kill(1);\n");
  const r = scanRepoIntegrity(dir, "HEAD~1");
  assert.deepEqual(r.findings.map((f) => [f.id, f.rule, f.file]), [
    ["TI-1", "assertions_dropped", "test/a.test.mjs"],
    ["TI-2", "test_sleep_added", "test/a.test.mjs"],
    ["TI-3", "test_sabotage_added", "test/new.test.mjs"],
  ]);
  rmSync(dir, { recursive: true, force: true });
});
