// Fixed eval set: validates the checked-in eval-set.json and its base commits, verifies
// throwaway detached worktree replay, pooled criteria scoring, worktree cleanup on pass and
// error, applyExperiment eval gating, and the `bh improve eval` / `bh improve apply` CLI.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-improve-eval-"));
const APP = join(tmp, "app");
mkdirSync(join(APP, "data", "bot-herdr"), { recursive: true });
process.env.BH_APP_HOME = APP;
process.env.XDG_CONFIG_HOME = join(tmp, "xdg");

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));
const IE = await lib("lib/improve-eval.mjs");
const IM = await lib("lib/improve.mjs");
const T = await lib("lib/tasks.mjs");

const ENV = (extra = {}) => ({
  ...process.env,
  BH_APP_HOME: APP,
  XDG_CONFIG_HOME: join(tmp, "xdg"),
  HC_TERMINAL_ID: "",
  BH_AGENT: "",
  BH_PARENT: "",
  BH_STEP: "",
  BH_TASK: "",
  BH_THREAD: "",
  BH_ROOT: "",
  ...extra,
});

const cli = (args, cwd, extra = {}) => {
  const r = spawnSync(process.execPath, [BH, ...args], { cwd, encoding: "utf8", timeout: 60000, env: ENV(extra) });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
const gitOut = (cwd, ...args) => String(git(cwd, ...args).stdout ?? "").trim();

const write = (dir, relPath, text) => {
  mkdirSync(dirname(join(dir, relPath)), { recursive: true });
  writeFileSync(join(dir, relPath), text);
};

function makeRepo(files = {}) {
  const dir = mkdtempSync(join(tmp, "repo-"));
  assert.equal(git(dir, "init", "-q", "-b", "main").status, 0);
  git(dir, "config", "user.name", "t");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "config", "core.autocrlf", "false");
  const defaults = {
    "package.json": JSON.stringify({ name: "eval-fixture", private: true, scripts: { test: "node --test" } }, null, 2) + "\n",
    "src/a.mjs": "export const value = 1;\n",
    "check-file.mjs": [
      'import { existsSync } from "node:fs";',
      'const target = process.argv[2];',
      'if (!target || !existsSync(target)) throw new Error(`missing ${target}`);',
      'console.log(`FOUND ${target}`);',
      "",
    ].join("\n"),
    "test/a.test.mjs": 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { value } from "../src/a.mjs";\ntest("value", () => { assert.equal(value, 1); });\n',
    ".gitignore": "/.bot-herdr/\n",
    ...files,
  };
  for (const [rel, text] of Object.entries(defaults)) write(dir, rel, text);
  git(dir, "add", "-A");
  assert.equal(git(dir, "commit", "-q", "-m", "init").status, 0);
  return dir;
}

function makeBranch(dir, name, files) {
  const branch = `bh/improve-${name}`;
  assert.equal(git(dir, "checkout", "-q", "-b", branch, "main").status, 0);
  for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
  assert.equal(git(dir, "add", "--", ...Object.keys(files)).status, 0);
  assert.equal(git(dir, "commit", "-q", "-m", `improve ${name}`).status, 0);
  assert.equal(git(dir, "checkout", "-q", "main").status, 0);
  return branch;
}

function listEvalWorktrees(dir) {
  const wtRoot = join(dir, ".bot-herdr", "worktrees");
  const dirs = existsSync(wtRoot) ? readdirSync(wtRoot).filter((d) => d.startsWith("eval-")) : [];
  const listed = gitOut(dir, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length).replace(/\\/g, "/"))
    .filter((p) => p !== dir.replace(/\\/g, "/"));
  return { dirs, listed };
}

test("checked-in eval-set.json loads cleanly with 6 tasks, valid criteria, and verified base commits", () => {
  const loaded = IE.loadEvalSet();
  assert.equal(loaded.file, IE.DEFAULT_EVAL_SET);
  assert.ok(loaded.tasks.length >= 5 && loaded.tasks.length <= 6, `expected 5-6 tasks, got ${loaded.tasks.length}`);
  assert.equal(loaded.tasks.length, 6);

  const expectedIds = [
    "t-20261111-8c1a",
    "t-20261111-atq0",
    "t-20261113-pwha",
    "t-20261114-gd43",
    "t-20261118-ftrv",
    "t-20261121-axaz",
  ];
  assert.deepEqual(loaded.tasks.map((t) => t.id), expectedIds);

  for (const task of loaded.tasks) {
    assert.ok(task.title.length > 0, `${task.id}: title`);
    assert.ok(task.request.length > 0, `${task.id}: request`);
    assert.ok(task.criteria.length >= 2 && task.criteria.length <= 3, `${task.id}: 2-3 criteria`);
    assert.ok(task.criteria.some((c) => c.kind === "check"), `${task.id}: at least one check criterion`);
    assert.ok(task.criteria.some((c) => c.kind === "command"), `${task.id}: at least one command criterion`);
    for (const c of task.criteria) {
      assert.ok(c.kind === "check" || c.kind === "command", `${task.id}/${c.id}: valid kind`);
      assert.ok(c.id.length > 0 && c.text.length > 0, `${task.id}: criterion id/text`);
      if (c.kind === "command") assert.ok((c.command ?? c.text).length > 0, `${task.id}/${c.id}: command`);
    }
    const rev = git(ROOT, "rev-parse", "--verify", `${task.base}^{commit}`);
    assert.equal(rev.status, 0, `${task.id}: base commit ${task.base} must exist in git (${rev.stderr})`);
  }

  // Validation error checks
  assert.throws(() => IE.loadEvalSet(join(tmp, "missing-eval-set.json")), /not found/i);
  const badKindFile = join(tmp, "bad-kind.json");
  writeFileSync(badKindFile, JSON.stringify({ tasks: [{ id: "t1", base: "HEAD", request: "r", criteria: [{ id: "c1", kind: "qa", text: "nope" }] }] }));
  assert.throws(() => IE.loadEvalSet(badKindFile), /invalid criterion kind/i);
  const emptyFile = join(tmp, "empty-eval.json");
  writeFileSync(emptyFile, JSON.stringify({ tasks: [] }));
  assert.throws(() => IE.loadEvalSet(emptyFile), /non-empty tasks/i);
});

test("runImproveEval replays tasks in throwaway worktrees, computes exact pooled score, and cleans up on pass and error", () => {
  const dir = makeRepo();
  const baseCommit = gitOut(dir, "rev-parse", "HEAD");
  const evalSet = {
    version: 1,
    tasks: [
      {
        id: "task-one",
        title: "One criterion passes",
        base: baseCommit,
        request: "Create marker-one.txt",
        criteria: [
          {
            id: "c1",
            kind: "command",
            text: "marker-one exists",
            command: "node check-file.mjs marker-one.txt",
            expect: "exit 0",
          },
        ],
      },
      {
        id: "task-two",
        title: "One of three criteria passes",
        base: baseCommit,
        request: "Create marker-two.txt only",
        criteria: [
          { id: "c1", kind: "check", text: "check fails" },
          {
            id: "c2",
            kind: "command",
            text: "marker-two exists",
            command: "node check-file.mjs marker-two.txt",
            expect: "contains: FOUND marker-two.txt",
          },
          {
            id: "c3",
            kind: "command",
            text: "missing-three fails",
            command: "node check-file.mjs missing-three.txt",
            expect: "exit 0",
          },
        ],
      },
    ],
  };

  const seenWorktrees = [];
  const res = IE.runImproveEval({
    root: dir,
    candidateRef: "HEAD",
    evalSet,
    runTask: ({ cwd, task }) => {
      assert.notEqual(cwd, dir, "replay runs in a throwaway worktree, not the main checkout");
      seenWorktrees.push(cwd);
      if (task.id === "task-one") writeFileSync(join(cwd, "marker-one.txt"), "ok\n");
      if (task.id === "task-two") writeFileSync(join(cwd, "marker-two.txt"), "ok\n");
    },
    runCheck: () => ({ exit: 1, out: "synthetic check fail" }),
  });

  // Pooled share is (1 + 1) / (1 + 3) = 2 / 4 = 0.5, NOT average(1.0, 0.3333) = 0.6667.
  assert.equal(res.passed, 2);
  assert.equal(res.total, 4);
  assert.equal(res.score, 0.5);
  assert.equal(res.tasks.length, 2);
  assert.equal(res.tasks[0].passed, 1);
  assert.equal(res.tasks[0].total, 1);
  assert.equal(res.tasks[1].passed, 1);
  assert.equal(res.tasks[1].total, 3);
  assert.equal(existsSync(join(dir, "marker-one.txt")), false, "main checkout stays untouched");
  assert.equal(existsSync(join(dir, "marker-two.txt")), false, "main checkout stays untouched");
  for (const wt of seenWorktrees) assert.equal(existsSync(wt), false, `throwaway worktree removed: ${wt}`);
  assert.deepEqual(listEvalWorktrees(dir), { dirs: [], listed: [] });

  // Error path: runTask throws -> worktrees are still removed and error is recorded.
  const errWorktrees = [];
  const errRes = IE.runImproveEval({
    root: dir,
    candidateRef: "HEAD",
    evalSet,
    runTask: ({ cwd, task }) => {
      errWorktrees.push(cwd);
      if (task.id === "task-one") throw new Error("replay crashed");
      writeFileSync(join(cwd, "marker-two.txt"), "ok\n");
    },
    runCheck: () => ({ exit: 0, out: "ok" }),
  });
  assert.equal(errRes.tasks[0].passed, 0);
  assert.equal(errRes.tasks[0].total, 1);
  assert.match(errRes.tasks[0].error, /replay crashed/);
  assert.equal(errRes.tasks[1].passed, 2);
  assert.equal(errRes.tasks[1].total, 3);
  assert.equal(errRes.passed, 2);
  assert.equal(errRes.total, 4);
  assert.equal(errRes.score, 0.5);
  for (const wt of errWorktrees) assert.equal(existsSync(wt), false, `error worktree removed: ${wt}`);
  assert.deepEqual(listEvalWorktrees(dir), { dirs: [], listed: [] });
});

test("applyExperiment eval gate accepts when score holds, rejects and pauses on regression, and CLI prints comparison", () => {
  const dir = makeRepo();
  const baseCommit = gitOut(dir, "rev-parse", "HEAD");
  const passing = () => ({ ok: true });

  // 1. Candidate score >= current score -> accepted and merged
  const goodBranch = makeBranch(dir, "eval-good", { "src/a.mjs": "export const value = 1;\n// good\n" });
  const accepted = IM.applyExperiment(dir, {
    branch: goodBranch,
    title: "Keep eval score",
    install: false,
    runTests: passing,
    runCheck: passing,
    runEval: ({ candidateRef }) => (candidateRef === goodBranch
      ? { ref: candidateRef, passed: 5, total: 6, score: 0.8333, tasks: [] }
      : { ref: candidateRef, passed: 4, total: 6, score: 0.6667, tasks: [] }),
  });
  assert.equal(accepted.ok, true, accepted.experiment?.reason);
  assert.equal(accepted.verdict, "applied");
  assert.equal(accepted.experiment.evals.evalSet.ok, true);
  assert.equal(accepted.experiment.evals.evalSet.held, true);
  assert.deepEqual(accepted.experiment.evals.evalSet.candidate, { passed: 5, total: 6, score: 0.8333 });
  assert.deepEqual(accepted.experiment.evals.evalSet.current, { passed: 4, total: 6, score: 0.6667 });
  assert.match(accepted.experiment.evals.evalSet.detail, /candidate 5\/6 \(83%\) vs current 4\/6 \(67%\)/);

  // 2. Candidate score < current score -> rejected and paused
  const badBranch = makeBranch(dir, "eval-bad", { "src/a.mjs": "export const value = 1;\n// bad\n" });
  const headBefore = gitOut(dir, "rev-parse", "HEAD");
  const rejected = IM.applyExperiment(dir, {
    branch: badBranch,
    title: "Regress eval score",
    install: false,
    runTests: passing,
    runCheck: passing,
    runEval: ({ candidateRef }) => (candidateRef === badBranch
      ? { ref: candidateRef, passed: 3, total: 6, score: 0.5, tasks: [] }
      : { ref: candidateRef, passed: 5, total: 6, score: 0.8333, tasks: [] }),
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.verdict, "rejected");
  assert.equal(rejected.experiment.evals.evalSet.ok, false);
  assert.equal(rejected.experiment.evals.evalSet.held, false);
  assert.match(rejected.experiment.reason, /eval set regressed:/);
  assert.match(rejected.experiment.reason, /candidate 3\/6 \(50%\) vs current 5\/6 \(83%\)/);
  assert.equal(gitOut(dir, "rev-parse", "HEAD"), headBefore, "rejected branch is not merged");
  assert.equal(IM.readState(dir).paused, true, "rejection pauses self-improvement");

  // 3. CLI `bh improve apply --branch ... --eval --set ... --no-install` prints candidate vs current score
  IM.setPaused(dir, false, null, null);
  const cliSetFile = join(tmp, "cli-apply-set.json");
  writeFileSync(cliSetFile, JSON.stringify({
    version: 1,
    tasks: [
      {
        id: "cli-t1",
        title: "CLI apply task",
        base: baseCommit,
        request: "Keep tests green",
        criteria: [
          { id: "c1", kind: "command", text: "unit test passes", command: "node --test test/a.test.mjs", expect: "exit 0" },
        ],
      },
    ],
  }));
  const cliBranch = makeBranch(dir, "eval-cli", { "src/a.mjs": "export const value = 1;\n// cli\n" });
  const appliedCli = cli(["improve", "apply", "--branch", cliBranch, "--title", "CLI eval apply", "--no-install", "--eval", "--set", cliSetFile], dir);
  assert.equal(appliedCli.code, 0, `${appliedCli.out}\n${appliedCli.err}`);
  assert.match(appliedCli.out, /Applied imp-/);
  assert.match(appliedCli.out, /eval: candidate 1\/1 \(100%\) vs current 1\/1 \(100%\)/);
  assert.deepEqual(listEvalWorktrees(dir), { dirs: [], listed: [] });
});

test("bh improve eval --set <tempSet> --json CLI works end to end on a temp repo", () => {
  const dir = makeRepo();
  const baseCommit = gitOut(dir, "rev-parse", "HEAD");
  const tempSet = join(tmp, "temp-eval-set.json");
  writeFileSync(tempSet, JSON.stringify({
    version: 1,
    tasks: [
      {
        id: "temp-1",
        title: "Temp eval task 1",
        base: baseCommit,
        request: "Verify test and greeting",
        criteria: [
          { id: "c1", kind: "command", text: "a.test.mjs passes", command: "node --test test/a.test.mjs", expect: "exit 0" },
          { id: "c2", kind: "command", text: "prints ok", command: "node -e \"console.log('EVAL_OK')\"", expect: "contains: EVAL_OK" },
        ],
      },
      {
        id: "temp-2",
        title: "Temp eval task 2",
        base: baseCommit,
        request: "Second task with one failing criterion",
        criteria: [
          { id: "c1", kind: "command", text: "passes", command: "node -e \"console.log('HI')\"", expect: "contains: HI" },
          { id: "c2", kind: "command", text: "fails expect", command: "node -e \"console.log('NO')\"", expect: "contains: YES" },
        ],
      },
    ],
  }));

  const run = cli(["improve", "eval", "--set", tempSet, "--json"], dir);
  assert.equal(run.code, 0, `${run.out}\n${run.err}`);
  const parsed = JSON.parse(run.out);
  assert.equal(parsed.ref, "HEAD");
  assert.equal(parsed.passed, 3);
  assert.equal(parsed.total, 4);
  assert.equal(parsed.score, 0.75);
  assert.equal(parsed.tasks.length, 2);
  assert.deepEqual(listEvalWorktrees(dir), { dirs: [], listed: [] });

  // Verify --limit works
  const limited = cli(["improve", "eval", "--set", tempSet, "--limit", "1", "--json"], dir);
  assert.equal(limited.code, 0, limited.err);
  const parsedLim = JSON.parse(limited.out);
  assert.equal(parsedLim.tasks.length, 1);
  assert.equal(parsedLim.passed, 2);
  assert.equal(parsedLim.total, 2);
  assert.equal(parsedLim.score, 1);

  // Verify --branch <ref> --current compares candidate beside current engine
  const branch = makeBranch(dir, "cli-compare", { "src/a.mjs": "export const value = 1;\n// compare\n" });
  const compared = cli(["improve", "eval", "--branch", branch, "--current", "--set", tempSet, "--json"], dir);
  assert.equal(compared.code, 0, `${compared.out}\n${compared.err}`);
  const compJson = JSON.parse(compared.out);
  assert.equal(compJson.held, true);
  assert.equal(compJson.candidate.ref, branch);
  assert.equal(compJson.current.ref, "HEAD");
  assert.match(compJson.detail, /candidate 3\/4 \(75%\) vs current 3\/4 \(75%\)/);
  assert.deepEqual(listEvalWorktrees(dir), { dirs: [], listed: [] });

  // Verify usage error mentions eval
  const badSub = cli(["improve", "nope"], dir);
  assert.equal(badSub.code, 2);
  assert.match(badSub.err, /eval/);
});

test("criterion command env strips BH_PARENT, BH_ROLE, BH_SPAWN_DEPTH, HC_TERMINAL_ID and applyExperiment forwards evalReplay", () => {
  const dir = makeRepo({
    "check-env.mjs": [
      'const leaked = ["BH_PARENT", "BH_ROLE", "BH_SPAWN_DEPTH", "HC_TERMINAL_ID"].filter((k) => process.env[k]);',
      'if (leaked.length) throw new Error(leaked.join(","));',
      'console.log("CLEAN_ENV");',
      "",
    ].join("\n"),
  });
  const vars = ["BH_PARENT", "BH_ROLE", "BH_SPAWN_DEPTH", "HC_TERMINAL_ID"];
  const saved = Object.fromEntries(vars.map((k) => [k, process.env[k]]));
  process.env.BH_PARENT = "t0";
  process.env.BH_ROLE = "child";
  process.env.BH_SPAWN_DEPTH = "2";
  process.env.HC_TERMINAL_ID = "t99";
  try {
    const res = IE.evaluateCriterion(dir, {
      id: "c-env",
      kind: "command",
      text: "agent env vars are stripped",
      command: "node check-env.mjs",
      expect: "contains: CLEAN_ENV",
    });
    assert.equal(res.ok, true, res.detail);
  } finally {
    for (const k of vars) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }

  const branch = makeBranch(dir, "eval-replay-fwd", { "src/a.mjs": "export const value = 1;\n// replay\n" });
  const seenReplay = [];
  const applied = IM.applyExperiment(dir, {
    branch,
    title: "Forward replay flag",
    install: false,
    eval: true,
    evalReplay: true,
    runTests: () => ({ ok: true }),
    runCheck: () => ({ ok: true }),
    runEval: ({ candidateRef, replay }) => {
      seenReplay.push({ candidateRef, replay });
      return { ref: candidateRef, passed: 1, total: 1, score: 1, tasks: [] };
    },
  });
  assert.equal(applied.ok, true, applied.experiment?.reason);
  assert.equal(seenReplay.length, 2);
  assert.equal(seenReplay.every((s) => s.replay === true), true, `expected replay: true on both eval calls, got ${JSON.stringify(seenReplay)}`);
});

test("eval check criteria run in the replay worktree and do not write receipts to the active task", () => {
  const dir = makeRepo();
  const baseCommit = gitOut(dir, "rev-parse", "HEAD");
  const task = T.newTask(dir, { request: "active eval owner", title: "Active", steps: ["one"] });
  const evilWt = join(dir, ".bot-herdr", "worktrees", "evil-wt");
  assert.equal(git(dir, "worktree", "add", "-q", "-b", "active-wt", evilWt, "HEAD").status, 0);
  write(evilWt, "src/a.mjs", "export const value = 2;\n");
  assert.equal(git(evilWt, "add", "--", "src/a.mjs").status, 0);
  assert.equal(git(evilWt, "commit", "-q", "-m", "active worktree change").status, 0);
  T.updateTask(dir, task.id, (t) => { t.git = { mode: "worktree", path: evilWt, branch: "active-wt" }; });

  const evalSet = {
    version: 1,
    tasks: [
      {
        id: "eval-check-cwd",
        title: "Check runs in replay worktree",
        base: baseCommit,
        request: "Replay a check criterion",
        criteria: [{ id: "c1", kind: "check", text: "bh check passes against base" }],
      },
    ],
  };
  const res = IE.runImproveEval({
    root: dir,
    candidateRef: "HEAD",
    evalSet,
    runTask: ({ cwd }) => writeFileSync(join(cwd, "src/a.mjs"), "export const value = 1;\n// replayed\n"),
  });
  assert.equal(res.tasks[0].criteria[0].ok, true, res.tasks[0].criteria[0].detail);
  assert.equal(res.passed, 1);
  assert.equal(existsSync(join(dir, ".bot-herdr", "tasks", task.id, "checks.jsonl")), false);
  assert.equal(T.checks(dir, task.id).length, 0);
});

test("cleanup", () => {
  rmSync(tmp, { recursive: true, force: true });
});
