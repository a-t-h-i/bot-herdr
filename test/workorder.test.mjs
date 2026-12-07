// Work Orders: parsed from JSON or Markdown, validated field by field (every problem listed, not
// the first), rendered for the worker, kept per worker, and enforced by `bh spawn` (exit 2, no hc)
// and `bh merge` (files outside write_scope refused unless --allow-outside names them).

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-order-"));
const APP = join(tmp, "app");
mkdirSync(join(APP, "data", "bot-herdr"), { recursive: true });
process.env.BH_APP_HOME = APP;
process.env.XDG_CONFIG_HOME = join(tmp, "xdg");
writeFileSync(join(APP, "data", "bot-herdr", "agents.json"), JSON.stringify({ agents: [{ role: "dev", harness: "claude" }, { role: "scout", harness: "claude" }], known: [] }));

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));
const WO = await lib("lib/workorder.mjs");
const T = await lib("lib/tasks.mjs");

const LOG = join(tmp, "hc.jsonl");
const STAND = join(tmp, "fake-hc.mjs");
writeFileSync(STAND, "import { appendFileSync } from \"node:fs\";\nappendFileSync(process.env.BH_HC_LOG, JSON.stringify(process.argv.slice(2)) + \"\\n\");\n");
const hcCalls = () => (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const run = (args, cwd, { input = "", env = {} } = {}) => {
  const r = spawnSync(process.execPath, [BH, ...args], { cwd, input, encoding: "utf8", timeout: 30000, env: { ...process.env, BH_APP_HOME: APP, XDG_CONFIG_HOME: join(tmp, "xdg"), HC_TERMINAL_ID: "", BH_AGENT: "", BH_PARENT: "", BH_STEP: "", BH_TASK: "", BH_THREAD: "", BH_ROLE: "", BH_SPAWN_DEPTH: "", BH_HC: STAND, BH_HC_LOG: LOG, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });

const GOOD = {
  objective: "Make the export button work on Safari.",
  context_refs: ["src/a.mjs:1"],
  write_scope: ["src/**"],
  do_not_touch: ["package.json"],
  steps: ["Change a to 2 in src/a.mjs."],
  done_when: ["`node --test` passes"],
  wrong_looks_like: ["Editing package.json"],
  stop_if: ["src/a.mjs is missing"],
};

const MARKDOWN = `## Objective
Make the export button work on Safari.

## Context Refs
- src/a.mjs:1

## Write scope
- src/**

## do_not_touch
- package.json

## Steps
1. Change a to 2 in src/a.mjs.

## Done when
- npm test passes

## Wrong looks like
- Editing package.json

## Stop if
- src/a.mjs is missing
`;

// ── Globs ────────────────────────────────────────────────────────────────────────────────

test("matchGlob: **, *, ?, {a,b}, exact paths, folders, and Windows separators", () => {
  assert.ok(WO.matchGlob("src/lib/a.mjs", "src/**"));
  assert.ok(WO.matchGlob("src/a.mjs", "src/**/*.mjs"));
  assert.ok(WO.matchGlob("src/x/y/a.mjs", "src/**/*.mjs"));
  assert.ok(!WO.matchGlob("src/x/a.mjs", "src/*.mjs"), "* stays inside one folder");
  assert.ok(WO.matchGlob("src/a1.mjs", "src/a?.mjs"));
  assert.ok(WO.matchGlob("test/a.test.mjs", "{src,test}/*.mjs"));
  assert.ok(WO.matchGlob("src\\a.mjs", "./src/a.mjs"));
  assert.ok(WO.matchGlob("docs/guide/x.md", "docs/"));
  assert.ok(WO.matchGlob("docs/guide/x.md", "docs/guide"));
  assert.ok(!WO.matchGlob("docs-old/x.md", "docs"));
  assert.ok(!WO.matchGlob("srcx/a.mjs", "src/**"));
  assert.ok(!WO.matchGlob("src/a.mjs.bak", "src/a.mjs"));
});

// ── Parsing and validation ───────────────────────────────────────────────────────────────

test("an order parses from JSON or Markdown headings (any case, spaces or underscores) to the same fields", () => {
  const fromMd = WO.parseOrder(MARKDOWN);
  assert.equal(fromMd.objective, GOOD.objective);
  assert.deepEqual(fromMd.write_scope, ["src/**"]);
  assert.deepEqual(fromMd.context_refs, ["src/a.mjs:1"]);
  assert.deepEqual(fromMd.steps, ["Change a to 2 in src/a.mjs."]);
  assert.deepEqual(WO.parseOrder(JSON.stringify(GOOD)), GOOD);
  assert.ok(WO.validateOrder(fromMd).ok);
  assert.ok(WO.validateOrder(GOOD).ok);
});

test("validation lists every missing or invalid field at once", () => {
  const v = WO.validateOrder({ objective: "x".repeat(401), write_scope: ["../out", "/abs", "C:/win", "src/**"], do_not_touch: ["src/a.mjs"], done_when: ["it works"] });
  assert.equal(v.ok, false);
  const text = v.errors.join("\n");
  for (const want of [/objective: 401 characters/, /context_refs: missing/, /steps: missing/, /stop_if: missing/, /wrong_looks_like: missing/, /write_scope: \.\.\/out/, /write_scope: \/abs/, /write_scope: C:\/win/, /do_not_touch: src\/a\.mjs overlaps write_scope src\/\*\*/, /done_when: no line names a command/]) assert.match(text, want);
});

test("empty guard lists need --allow-empty-guards; other lists are never allowed empty", () => {
  const bare = { ...GOOD, do_not_touch: [], wrong_looks_like: [] };
  assert.deepEqual(WO.validateOrder(bare).errors.map((e) => e.split(":")[0]), ["do_not_touch", "wrong_looks_like"]);
  assert.ok(WO.validateOrder(bare, { allowEmptyGuards: true }).ok);
  assert.ok(!WO.validateOrder({ ...GOOD, steps: [] }, { allowEmptyGuards: true }).ok);
});

test("renderOrder writes all eight sections under ## Work Order; checkWriteScope names files outside", () => {
  const text = WO.renderOrder(GOOD);
  assert.match(text, /^## Work Order/);
  for (const h of ["Objective", "Context refs", "Write scope", "Do not touch", "Steps", "Done when", "Wrong looks like", "Stop if"]) assert.match(text, new RegExp(`### ${h}\\n`));
  assert.match(text, /### Steps\n1\. Change a to 2/);
  assert.deepEqual(WO.checkWriteScope(["src/a.mjs", "package.json", "README.md"], ["src/**"], ["README.md"]), { ok: false, outside: ["package.json"] });
  assert.deepEqual(WO.checkWriteScope(["src/a.mjs"], ["src/**"]), { ok: true, outside: [] });
});

test("orders are kept per task and worker", () => {
  const root = mkdtempSync(join(tmp, "store-"));
  WO.saveOrder(root, "t-20261207-keep", "dev-1", GOOD);
  WO.saveOrder(root, "t-20261207-keep", "dev-2", { ...GOOD, write_scope: ["test/**"] });
  assert.deepEqual(WO.loadOrder(root, "t-20261207-keep", "dev-1").write_scope, ["src/**"]);
  assert.equal(WO.loadOrder(root, "t-20261207-keep", "nobody"), null);
  assert.deepEqual(WO.loadAllOrders(root, "t-20261207-keep").map((x) => x.name), ["dev-1", "dev-2"]);
  assert.throws(() => WO.saveOrder(root, "../x", "dev", GOOD));
});

// ── bh spawn and bh merge ────────────────────────────────────────────────────────────────

function repo() {
  const dir = mkdtempSync(join(tmp, "proj-"));
  git(dir, "init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.mjs"), "export const a = 1;\n");
  writeFileSync(join(dir, "package.json"), "{}\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

test("an editing spawn without a valid order exits 2, lists every problem, and starts nothing", () => {
  const dir = repo();
  const task = T.newTask(dir, { request: "Orders", steps: ["One"] });
  const before = hcCalls().length;
  const none = run(["spawn", "dev", "--task", task.id, "--name", "dev-1", "go"], dir);
  assert.equal(none.code, 2, none.err);
  assert.match(none.err, /order: missing/);
  const bad = join(tmp, "bad.json");
  writeFileSync(bad, JSON.stringify({ objective: "Half an order" }));
  const partial = run(["spawn", "dev", "--task", task.id, "--name", "dev-1", "--order", bad, "go"], dir);
  assert.equal(partial.code, 2);
  for (const field of ["context_refs", "write_scope", "steps", "done_when", "stop_if", "do_not_touch", "wrong_looks_like"]) assert.match(partial.err, new RegExp(`${field}: missing`));
  assert.equal(hcCalls().length, before, "hc is never called");
  assert.deepEqual(T.loadTask(dir, task.id).children ?? [], [], "no worktree was made");
});

test("an order read from stdin is kept, rendered into the first message, and its write_scope recorded", () => {
  const dir = repo();
  const task = T.newTask(dir, { request: "Orders", steps: ["One"] });
  const r = run(["spawn", "dev", "--task", task.id, "--name", "dev-1", "--order", "-"], dir, { input: MARKDOWN });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(WO.loadOrder(dir, task.id, "dev-1").write_scope, ["src/**"]);
  assert.deepEqual(T.loadTask(dir, task.id).children[0].writeScope, ["src/**"]);
  const first = hcCalls().at(-1).at(-1);
  assert.match(first, /## Work Order\n\n### Objective\nMake the export button work on Safari\./);
  assert.match(first, /### Stop if\n- src\/a\.mjs is missing/);
});

test("a read-only spawn takes a free-text brief with --objective and --done-when", () => {
  const dir = repo();
  const task = T.newTask(dir, { request: "Orders", steps: ["One"] });
  const r = run(["spawn", "scout", "--task", task.id, "--name", "scout-1", "--objective", "Find the export code.", "--done-when", "Paths listed.", "read it"], dir);
  assert.equal(r.code, 0, r.err);
  assert.match(hcCalls().at(-1).at(-1), /^## Objective\nFind the export code\.\n\n## Done when\nPaths listed\.\n\nread it/);
});

test("bh merge refuses files outside the worker's write_scope unless --allow-outside names each one", () => {
  const dir = repo();
  const task = T.newTask(dir, { request: "Scope", steps: ["One"] });
  const order = join(tmp, "good.json");
  writeFileSync(order, JSON.stringify(GOOD));
  assert.equal(run(["spawn", "dev", "--task", task.id, "--name", "dev-1", "--order", order, "go"], dir).code, 0);
  const child = T.loadTask(dir, task.id).children[0];
  writeFileSync(join(child.path, "src", "a.mjs"), "export const a = 2;\n");
  writeFileSync(join(child.path, "package.json"), "{\"x\":1}\n");
  const refused = run(["merge", "dev-1", "--task", task.id], dir);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /outside its write_scope: package\.json/);
  assert.equal(readFileSync(join(dir, "src", "a.mjs"), "utf8"), "export const a = 1;\n", "the task's tree is unchanged");
  const merged = run(["merge", "dev-1", "--task", task.id, "--allow-outside", "package.json"], dir);
  assert.equal(merged.code, 0, merged.err);
  assert.match(readFileSync(join(dir, "src", "a.mjs"), "utf8"), /a = 2;/); // git may check it out with CRLF
});
