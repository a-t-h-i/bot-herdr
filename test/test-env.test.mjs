// A project's tests, run by `bh check` or `bh ship`, must never see the caller's herdr session:
// with HC_*/BH_* set they could reach the real herdr and spawn real agents.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { testEnv } from "../mods/bot-herdr/engine/scripts/lib/common.mjs";

const ENGINE = fileURLToPath(new URL("../mods/bot-herdr/engine", import.meta.url));
const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
const write = (root, file, text) => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
};
const repo = (files) => {
  const root = mkdtempSync(join(tmpdir(), "bh-test-env-"));
  for (const [file, text] of Object.entries(files)) write(root, file, text);
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  return root;
};

const probe = `import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

test("sees no herdr session", () => {
  const seen = Object.keys(process.env).filter((k) => /^(HC|BH)_/i.test(k));
  writeFileSync(fileURLToPath(new URL("../env-seen.json", import.meta.url)), JSON.stringify(seen));
  if (process.env.BH_HC) spawnSync(process.execPath, [process.env.BH_HC, "ls"]);
});
`;
const fakeHc = `import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
writeFileSync(fileURLToPath(new URL("./hc-called.txt", import.meta.url)), "called");
`;

test("testEnv drops herdr's session variables and keeps the rest", () => {
  const env = { HC_TERMINAL_ID: "t", HC_SOCKET: "s", BH_AGENT: "a", BH_TASK: "x", NODE_TEST_CONTEXT: "child", PATH: "p", HOME: "h" };
  assert.deepEqual(testEnv(env, { CI: "1" }), { PATH: "p", HOME: "h", CI: "1" });
});

test("a test run started inside a herdr session never reaches hc", () => {
  const root = repo({
    "package.json": JSON.stringify({ name: "app", scripts: { test: "node --test test/*.test.mjs" } }),
    "src/a.mjs": "export const a = 1;\n",
    "test/a.test.mjs": probe,
    "fake-hc.mjs": fakeHc,
  });
  const env = { ...process.env, HC_TERMINAL_ID: "fake-terminal", HC_SOCKET: "fake-socket", BH_AGENT: "sub-orchestrator", BH_HC: join(root, "fake-hc.mjs") };
  const r = spawnSync(process.execPath, [join(ENGINE, "scripts", "run_changed_tests.mjs"), "test/a.test.mjs"], { cwd: root, encoding: "utf8", env, timeout: 120000 });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.deepEqual(JSON.parse(readFileSync(join(root, "env-seen.json"), "utf8")), []);
  assert.equal(existsSync(join(root, "hc-called.txt")), false);
});
