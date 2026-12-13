// Step 10 concurrency & lead fencing tests: barrier-synchronized spawn cap reservation,
// failed spawn cleanup, stale-lead refusal across mutating commands, Goal checkpoint --cycle
// fencing with save-before-wake verification, and failed hc ls treated as unknown.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-conc-"));
const APP = join(tmp, "app");
const DATA = join(APP, "data", "bot-herdr");
mkdirSync(DATA, { recursive: true });
process.env.BH_APP_HOME = APP;
process.env.XDG_CONFIG_HOME = join(tmp, "xdg");

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));
const P = await lib("lib/plans.mjs");
const RZ = await lib("lib/resilience.mjs");
const SCH = await lib("lib/scheduler.mjs");
const T = await lib("lib/tasks.mjs");
const TH = await lib("lib/thread.mjs");
const WT = await lib("lib/workthread.mjs");
const { readJson } = await lib("lib/core.mjs");

const ORDER = join(tmp, "order.json");
writeFileSync(ORDER, JSON.stringify({
  objective: "Edit src/a.mjs.",
  context_refs: ["src/a.mjs"],
  write_scope: ["src/**"],
  do_not_touch: ["package.json"],
  steps: ["Update src/a.mjs."],
  done_when: ["node --test passes"],
  wrong_looks_like: ["Editing outside src/"],
  stop_if: ["src/a.mjs is missing"],
}));

// Event-driven barrier stand-in for hc (uses fs.watch on a barrier directory; zero timers).
const BARRIER_HC = join(tmp, "barrier-hc.mjs");
writeFileSync(BARRIER_HC, `
import { existsSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";

const cmd = process.argv[2];
if (cmd === "ls") {
  if (process.env.BH_FAKE_LS_FAIL) {
    process.stderr.write(process.env.BH_FAKE_LS_FAIL + "\\n");
    process.exitCode = 1;
  } else {
    process.stdout.write(process.env.BH_FAKE_LS_OUT || JSON.stringify({ terminals: [] }));
  }
} else if (cmd === "run") {
  const dir = process.env.BH_BARRIER_DIR;
  if (dir) {
    writeFileSync(join(dir, "arrived"), process.argv.slice(2).join(" "));
    const release = join(dir, "release");
    if (!existsSync(release)) {
      await new Promise((resolve) => {
        const w = watch(dir, () => {
          if (existsSync(release)) {
            w.close();
            resolve();
          }
        });
        if (existsSync(release)) {
          w.close();
          resolve();
        }
      });
    }
  }
  if (process.env.BH_FAKE_RUN_FAIL) {
    process.stderr.write(process.env.BH_FAKE_RUN_FAIL + "\\n");
    process.exitCode = 1;
  } else {
    process.stdout.write(process.env.BH_FAKE_RUN_OUT || JSON.stringify({ address: "t-spawned" }) + "\\n");
  }
}
`);

const CLEAN = {
  BH_TASK: "",
  BH_AGENT: "",
  BH_PARENT: "",
  BH_STEP: "",
  BH_ROLE: "",
  BH_THREAD: "",
  BH_SPAWN_DEPTH: "",
  HC_TERMINAL_ID: "",
};

const envOf = (extra = {}) => ({
  ...process.env,
  ...CLEAN,
  BH_APP_HOME: APP,
  XDG_CONFIG_HOME: join(tmp, "xdg"),
  BH_HC: BARRIER_HC,
  BH_NO_BG_PROBE: "1",
  ...extra,
});

function runSync(args, cwd, extra = {}, input = undefined) {
  const r = spawnSync(process.execPath, [BH, ...args], { cwd, input, encoding: "utf8", timeout: 60000, env: envOf(extra) });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function runAsync(args, cwd, extra = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BH, ...args], { cwd, env: envOf(extra), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += String(d); });
    child.stderr.on("data", (d) => { err += String(d); });
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

function waitForFile(dir, name) {
  const target = join(dir, name);
  if (existsSync(target)) return Promise.resolve();
  return new Promise((resolve) => {
    const w = watch(dir, () => {
      if (existsSync(target)) {
        w.close();
        resolve();
      }
    });
    if (existsSync(target)) {
      w.close();
      resolve();
    }
  });
}

const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
const gitOut = (cwd, ...args) => String(git(cwd, ...args).stdout ?? "").trim();

function repo() {
  const dir = mkdtempSync(join(tmp, "proj-"));
  assert.equal(git(dir, "init", "-q", "-b", "main").status, 0);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.mjs"), "export const a = 1;\n");
  writeFileSync(join(dir, ".gitignore"), "/.bot-herdr/\n");
  git(dir, "add", "-A");
  assert.equal(git(dir, "commit", "-q", "-m", "init").status, 0);
  return dir;
}

function setConfig(guardrails = {}) {
  writeFileSync(join(DATA, "config.json"), JSON.stringify({
    agents: { access: "standard" },
    classifier: { enabled: false },
    resilience: { autonomy: "guarded", fallbacks: [], guardrails },
  }));
}

test("Test 1: spawn cap race with barrier counts all child kinds and cleans up failed spawns", async () => {
  const dir = repo();
  setConfig({ maxConcurrentSpawns: 2 });
  assert.equal(RZ.RESILIENCE_DEFAULTS.guardrails.maxConcurrentSpawns, 6);

  const task = T.newTask(dir, { request: "Race test", steps: ["Step 1"] });
  T.updateTask(dir, task.id, (t) => {
    t.children = [{ name: "seed-wt", agent: "Design", branch: "bh/seed-wt", state: "open" }];
  });

  const barrierDir = mkdtempSync(join(tmp, "barrier-1-"));
  const arrived = waitForFile(barrierDir, "arrived");

  // Launch two concurrent read-only spawns (scout + qa --review) when 1 of 2 slots is already taken.
  const p1 = runAsync(["spawn", "scout", "--task", task.id, "--name", "scout-race", "Explore src"], dir, {
    BH_BARRIER_DIR: barrierDir,
    BH_FAKE_RUN_OUT: JSON.stringify({ address: "t-scout-1" }) + "\n",
  });
  const p2 = runAsync(["spawn", "qa", "--review", "--task", task.id, "--name", "qa-race", "Review src"], dir, {
    BH_BARRIER_DIR: barrierDir,
    BH_FAKE_RUN_OUT: JSON.stringify({ address: "t-qa-1" }) + "\n",
  });

  // Wait until the winner enters hc run (holding a `starting` reservation) and the loser is refused.
  await arrived;
  const firstDone = await Promise.race([p1.then((r) => ({ who: "p1", r })), p2.then((r) => ({ who: "p2", r }))]);
  assert.equal(firstDone.r.code, 1, "the second concurrent spawn must be refused while the first is starting");
  assert.match(firstDone.r.err, /2 child agents are already working \(the limit is 2\)/);

  const midChildren = T.loadTask(dir, task.id).children ?? [];
  assert.equal(midChildren.filter((c) => c.state === "starting").length, 1, "winner holds an active starting reservation at the barrier");

  // Release the barrier so the winner finishes hc run and promotes starting -> open.
  writeFileSync(join(barrierDir, "release"), "go");
  const [r1, r2] = await Promise.all([p1, p2]);
  const results = [r1, r2];
  assert.equal(results.filter((r) => r.code === 0).length, 1, "exactly one concurrent spawn succeeds");
  assert.equal(results.filter((r) => r.code === 1).length, 1, "exactly one concurrent spawn is refused");

  const afterChildren = T.loadTask(dir, task.id).children ?? [];
  assert.equal(afterChildren.filter((c) => c.state === "starting").length, 0, "zero starting records left behind");
  const winner = afterChildren.find((c) => c.name === "scout-race" || c.name === "qa-race");
  assert.ok(winner, "winning read-only spawn is recorded on task.children");
  assert.equal(winner.state, "open");
  assert.match(winner.address, /^t-(?:scout|qa)-1$/);

  // While the winner terminal is live, a third spawn (including taskless --panel) is refused by the cap.
  const plan = P.newPlan(dir, { idea: "Panel idea" });
  const liveLs = JSON.stringify({ terminals: [{ address: winner.address, name: winner.name, state: "running" }] });
  const capped = runSync(["spawn", "dev", "--panel", plan.id, "--name", "panel-x", "Advise"], dir, { BH_FAKE_LS_OUT: liveLs });
  assert.equal(capped.code, 1);
  assert.match(capped.err, /2 child agents are already working \(the limit is 2\)/);

  // Reporting from the non-worktree winner frees its slot immediately (state -> done).
  const repFile = join(dir, "rep.md");
  writeFileSync(repFile, "# Report\n");
  const reported = runSync(["report", task.id, "--file", repFile, "--from", winner.name, "Done"], dir);
  assert.equal(reported.code, 0, reported.err);
  assert.equal(T.loadTask(dir, task.id).children.find((c) => c.name === winner.name).state, "done");

  // Taskless --panel spawn now succeeds and writes to spawns.json, occupying the 2nd slot.
  const panel = runSync(["spawn", "dev", "--panel", plan.id, "--name", "panel-ok", "Advise"], dir, {
    BH_FAKE_RUN_OUT: JSON.stringify({ address: "t-panel-1" }) + "\n",
  });
  assert.equal(panel.code, 0, panel.err);
  const standalone = readJson(RZ.activeSpawnsFile(dir), []);
  assert.equal(standalone.length, 1);
  assert.equal(standalone[0].state, "open");
  assert.equal(standalone[0].address, "t-panel-1");

  // Once the panel's terminal finishes, probeTerminals frees its slot automatically.
  const finishedLs = JSON.stringify({ terminals: [{ address: "t-panel-1", name: "panel-ok", state: "finished" }] });
  // Failed hc run on an editing worktree spawn cleans up BOTH its starting record and its child worktree.
  const failedWt = runSync(["spawn", "dev", "--order", ORDER, "--task", task.id, "--name", "dev-fail", "Implement"], dir, {
    BH_FAKE_LS_OUT: finishedLs,
    BH_FAKE_RUN_FAIL: "boom: hc run crashed",
  });
  assert.equal(failedWt.code, 1);
  assert.match(failedWt.err, /hc run failed: boom/);
  const finalChildren = T.loadTask(dir, task.id).children ?? [];
  assert.equal(finalChildren.some((c) => c.name === "dev-fail"), false, "failed spawn removes its starting reservation");
  assert.equal(finalChildren.some((c) => c.state === "starting"), false, "no starting reservations left");
  const wtPath = join(dir, ".bot-herdr", "worktrees", `${task.id}-dev-fail`);
  assert.equal(existsSync(wtPath), false, "failed spawn removes its child worktree directory");
  assert.equal(gitOut(dir, "branch", "--list", `*${task.id}-dev-fail*`), "", "failed spawn deletes its child branch");
});

test("Test 2: stale-lead refusal with barrier and legacy JSON lead address normalization", async () => {
  const dir = repo();
  setConfig({ maxConcurrentSpawns: 6 });

  const task = JSON.parse(runSync(["task", "new", "Fenced task", "--worktree", "--json"], dir).out);
  const wt = task.git.path;
  runSync(["task", "steps", task.id, "Do work"], dir);
  runSync(["task", "step", task.id, "1", "done"], dir);

  // Seed lead A as the initial recorded lead and spawn a child worktree to exercise bh merge.
  T.updateTask(dir, task.id, (t) => {
    t.lead = { name: "lead-old", address: "t-old", startedAt: new Date().toISOString() };
  });
  const spawnedChild = runSync(["spawn", "dev", "--order", ORDER, "--task", task.id, "--name", "dev-m", "Work"], wt, {
    BH_ROLE: "sub",
    BH_THREAD: task.id,
    HC_TERMINAL_ID: "t-old",
    BH_FAKE_RUN_OUT: JSON.stringify({ address: "t-child-m" }) + "\n",
  });
  assert.equal(spawnedChild.code, 0, spawnedChild.err);

  // Synchronize lead A and lead B handover via a barrier: lead A enters while t-old, then lead B takes over.
  const handoffDir = mkdtempSync(join(tmp, "barrier-2-"));
  const leadAStarted = waitForFile(handoffDir, "lead-a-ready");
  const leadBTookOver = waitForFile(handoffDir, "lead-b-recorded");

  const leadATask = (async () => {
    assert.equal(T.loadTask(dir, task.id).lead.address, "t-old");
    writeFileSync(join(handoffDir, "lead-a-ready"), "1");
    await leadBTookOver;
    const staleEnv = { BH_ROLE: "sub", BH_THREAD: task.id, HC_TERMINAL_ID: "t-old" };
    writeFileSync(join(wt, "src", "b.mjs"), "export const b = 2;\n");
    return {
      commit: runSync(["task", "commit", task.id, "-m", "stale", "--allow-outside", "src/b.mjs"], wt, staleEnv),
      merge: runSync(["merge", "dev-m", "--task", task.id, "--drop"], wt, staleEnv),
      resolve: runSync(["task", "resolve", task.id], wt, staleEnv),
      spawn: runSync(["spawn", "scout", "--task", task.id, "--name", "scout-stale", "Read"], wt, staleEnv),
    };
  })();

  const leadBTask = (async () => {
    await leadAStarted;
    // Simulate lead B taking over with a legacy JSON blob in task.lead.address to test normalization too.
    T.updateTask(dir, task.id, (t) => {
      t.lead = { name: "lead-new", address: JSON.stringify({ address: "t-new", name: "lead-new" }), startedAt: new Date().toISOString() };
    });
    writeFileSync(join(handoffDir, "lead-b-recorded"), "1");
  })();

  const [stale] = await Promise.all([leadATask, leadBTask]);
  for (const [cmd, r] of Object.entries(stale)) {
    assert.equal(r.code, 1, `stale lead must be refused on ${cmd}`);
    assert.match(r.err, /lead t-old is stale \(recorded lead is t-new\)/, `${cmd} error names both leads`);
  }

  // Lead B (matching normalized legacy JSON address t-new) is allowed on all four commands.
  const freshEnv = { BH_ROLE: "sub", BH_THREAD: task.id, HC_TERMINAL_ID: "t-new" };
  assert.equal(runSync(["merge", "dev-m", "--task", task.id, "--drop"], wt, freshEnv).code, 0);
  assert.equal(runSync(["task", "commit", task.id, "-m", "fresh commit", "--allow-outside", "src/b.mjs"], wt, freshEnv).code, 0);
  assert.equal(runSync(["spawn", "scout", "--task", task.id, "--name", "scout-fresh", "Read"], wt, freshEnv).code, 0);
  const resAttempt = runSync(["task", "resolve", task.id, "--json"], wt, freshEnv);
  assert.doesNotMatch(resAttempt.err, /is stale/);
  assert.equal(JSON.parse(resAttempt.out).resolved, false, "lead B reaches the resolve gates instead of stale refusal");

  // When recorded lead is cleared, any sub-lead carrying an HC_TERMINAL_ID is refused.
  T.updateTask(dir, task.id, (t) => { t.lead = null; });
  const noLead = runSync(["spawn", "scout", "--task", task.id, "--name", "scout-none", "Read"], wt, freshEnv);
  assert.equal(noLead.code, 1);
  assert.match(noLead.err, /has no active recorded lead/);

  // Goal mutating commands (bh goal checkpoint, bh goal milestone ready) are also fenced to the recorded lead.
  const goal = WT.createThread(dir, { kind: "goal", title: "Fenced goal", goalOpts: { milestones: ["M1 :: done"] } });
  T.updateTask(dir, goal.id, (t) => {
    t.lead = { name: "lead-g", address: "t-g-new", startedAt: new Date().toISOString() };
  });
  const staleGoalEnv = { BH_ROLE: "sub", BH_THREAD: goal.id, HC_TERMINAL_ID: "t-g-old" };
  const staleCp = runSync(["goal", "checkpoint", goal.id, "--result", "progress", "--next", "n"], dir, staleGoalEnv);
  assert.equal(staleCp.code, 1);
  assert.match(staleCp.err, /lead t-g-old is stale \(recorded lead is t-g-new\)/);
  const staleMs = runSync(["goal", "milestone", goal.id, "ready", "1"], dir, staleGoalEnv);
  assert.equal(staleMs.code, 1);
  assert.match(staleMs.err, /lead t-g-old is stale \(recorded lead is t-g-new\)/);

  // startLead cleans JSON hc run output so task.lead.address is always a plain terminal address.
  assert.equal(TH.parseHcAddress('{"address":"t18b","name":"lead-1"}\n'), "t18b");
  assert.equal(TH.parseHcAddress("t18b\n"), "t18b");
  const lead = TH.startLead(dir, T.loadTask(dir, task.id), "kickoff", {
    hc: (args) => (args[0] === "ls"
      ? { code: 0, out: JSON.stringify({ terminals: [] }), err: "" }
      : { code: 0, out: JSON.stringify({ address: "t-clean-99" }) + "\n", err: "" }),
  });
  assert.equal(lead.address, "t-clean-99");
  assert.equal(T.loadTask(dir, task.id).lead.address, "t-clean-99");
});

test("Test 3: Goal wake saves state before waking and bh goal checkpoint --cycle fences stale cycles", async () => {
  const dir = repo();
  setConfig();
  const g = WT.createThread(dir, { kind: "goal", title: "Cycle fencing", goalOpts: { every: "30m" } });
  T.updateTask(dir, g.id, (t) => {
    Object.assign(t.goal, { state: "sleeping", cycle: 1 });
    t.stage = "sleeping";
  });

  // Deterministic synchronous barrier inside hc run: inspect task.json BEFORE hc run returns.
  let seenDuringRun = null;
  const inspectingHc = (args) => {
    if (args[0] === "ls") return { code: 0, out: JSON.stringify({ terminals: [] }), err: "" };
    if (args[0] === "run") {
      const disk = T.loadTask(dir, g.id);
      seenDuringRun = { cycle: disk.goal.cycle, state: disk.goal.state, stage: disk.stage };
      return { code: 0, out: JSON.stringify({ address: "t-goal-2" }) + "\n", err: "" };
    }
    return { code: 0, out: "", err: "" };
  };

  const report = await SCH.tick({
    nowMs: Date.parse("2026-12-13T10:00:00.000Z"),
    hc: inspectingHc,
    projects: [{ root: dir }],
    polls: false,
    openQuestions: [],
  });
  assert.equal(report.woke.length, 1);
  assert.deepEqual(seenDuringRun, { cycle: 2, state: "running", stage: "running" }, "cycle and running state are persisted before hc run executes");

  // Stale --cycle 1 is refused without modifying cycles.jsonl, task.json, handover, or stop-after-turn.json.
  const leadEnv = { BH_ROLE: "sub", BH_THREAD: g.id, HC_TERMINAL_ID: "t-goal-2" };
  const staleCp = runSync(["goal", "checkpoint", g.id, "--cycle", "1", "--result", "progress", "--next", "old"], dir, leadEnv);
  assert.equal(staleCp.code, 1);
  assert.match(staleCp.err, new RegExp(`Stale cycle: checkpoint is for cycle 1, but Goal ${g.id} is on cycle 2`));
  assert.equal(existsSync(join(dir, ".bot-herdr", "tasks", g.id, "cycles.jsonl")), false);
  assert.equal(existsSync(join(dir, ".bot-herdr", "threads", g.id, "stop-after-turn.json")), false);
  assert.equal(T.loadTask(dir, g.id).goal.state, "running");

  // Invalid --cycle values are rejected as UsageError.
  for (const bad of ["-1", "abc", "1.5"]) {
    const r = runSync(["goal", "checkpoint", g.id, "--cycle", bad, "--result", "progress", "--next", "n"], dir, leadEnv);
    assert.equal(r.code, 2, `--cycle ${bad} exits 2`);
    assert.match(r.err, /--cycle must be a non-negative integer/);
  }

  // Matching --cycle 2 succeeds cleanly.
  const okCp = runSync(["goal", "checkpoint", g.id, "--cycle", "2", "--result", "progress", "--next", "next step", "--json"], dir, leadEnv);
  assert.equal(okCp.code, 0, okCp.err);
  const parsed = JSON.parse(okCp.out);
  assert.equal(parsed.cycle, 2);
  assert.equal(parsed.state, "sleeping");

  // If wakeThread fails during wakeGoal, the pre-wake Goal state is restored cleanly.
  const failingRunHc = (args) => {
    if (args[0] === "ls") return { code: 0, out: JSON.stringify({ terminals: [] }), err: "" };
    if (args[0] === "run") return { code: 1, out: "", err: "hc run exploded" };
    return { code: 0, out: "", err: "" };
  };
  T.updateTask(dir, g.id, (t) => { t.lead = null; t.goal.nextWakeAt = null; });
  const failedTick = await SCH.tick({
    nowMs: Date.parse("2026-12-13T11:00:00.000Z"),
    hc: failingRunHc,
    projects: [{ root: dir }],
    polls: false,
    openQuestions: [],
  });
  assert.equal(failedTick.woke.length, 0);
  assert.equal(failedTick.errors.length, 1);
  assert.equal(T.loadTask(dir, g.id).goal.cycle, 2, "failed wake restores previous cycle");
  assert.equal(T.loadTask(dir, g.id).goal.state, "sleeping", "failed wake restores previous state");
});

test("Test 4: failed hc ls is treated as unknown, never as no lead", async () => {
  const dir = repo();
  setConfig({ maxConcurrentSpawns: 1 });
  const g = WT.createThread(dir, { kind: "goal", title: "Probe safety" });
  T.updateTask(dir, g.id, (t) => {
    Object.assign(t.goal, { state: "running", cycle: 1 });
    t.lead = { name: "lead-live", address: "t-live", startedAt: new Date().toISOString() };
    t.children = [{ name: "scout-active", agent: "Scout", mode: "child", address: "t-s1", state: "open" }];
    t.stage = "running";
  });

  const calls = [];
  const failingLsHc = (args) => {
    calls.push(args);
    if (args[0] === "ls") return { code: 1, out: "", err: "daemon unreachable" };
    return { code: 0, out: "t-dup\n", err: "" };
  };

  const probe = TH.probeTerminals(failingLsHc);
  assert.equal(probe.ok, false);
  assert.match(probe.error, /daemon unreachable/);

  // scheduler.tick records an error and does NOT start a second lead or reap.
  calls.length = 0;
  const report = await SCH.tick({
    nowMs: Date.parse("2026-12-13T12:00:00.000Z"),
    hc: failingLsHc,
    projects: [{ root: dir }],
    polls: false,
    openQuestions: [],
  });
  assert.equal(report.woke.length, 0);
  assert.equal(report.reaped.length, 0);
  assert.equal(report.errors.length, 1);
  assert.match(report.errors[0].error, /hc ls failed \(lead status unknown\): daemon unreachable/);
  assert.equal(calls.some((c) => c[0] === "run" || c[0] === "rm"), false, "never starts a duplicate lead or reaps on failed ls");

  // wakeThread refuses to start a second lead when task.lead exists and hc ls fails.
  calls.length = 0;
  assert.throws(
    () => TH.wakeThread(dir, g.id, { hc: failingLsHc }),
    /Cannot verify lead status \(hc ls failed: daemon unreachable\): refusing to start a second lead/,
  );
  assert.equal(calls.some((c) => c[0] === "run"), false, "wakeThread never runs hc run when ls failed");

  // Malformed JSON from hc ls is also treated as unknown (probe.ok === false).
  const badJsonHc = () => ({ code: 0, out: "{not-json", err: "" });
  assert.equal(TH.probeTerminals(badJsonHc).ok, false);

  // Failed hc ls during bh spawn does NOT drop active non-worktree slots.
  const capped = runSync(["spawn", "scout", "--task", g.id, "--name", "scout-2", "Explore"], dir, {
    BH_FAKE_LS_FAIL: "daemon unreachable",
  });
  assert.equal(capped.code, 1);
  assert.match(capped.err, /1 child agents are already working \(the limit is 1\)/);
});

test("Test 5: non-worktree children (--review, --shared) do not block editing worktree spawns of the same role", () => {
  const dir = repo();
  setConfig({ maxConcurrentSpawns: 6 });
  const task = T.newTask(dir, { request: "Non-worktree collision test", steps: ["Step 1"] });

  const qaReview = runSync(["spawn", "qa", "--review", "--task", task.id, "--name", "qa-rev", "Review src"], dir, {
    BH_FAKE_RUN_OUT: JSON.stringify({ address: "t-qa-rev" }) + "\n",
  });
  assert.equal(qaReview.code, 0, qaReview.err);

  const qaEdit1 = runSync(["spawn", "qa", "--order", ORDER, "--task", task.id, "--name", "qa-edit-1", "Write tests"], dir, {
    BH_FAKE_RUN_OUT: JSON.stringify({ address: "t-qa-edit-1" }) + "\n",
  });
  assert.equal(qaEdit1.code, 0, qaEdit1.err);

  const qaEdit2 = runSync(["spawn", "qa", "--order", ORDER, "--task", task.id, "--name", "qa-edit-2", "More tests"], dir);
  assert.equal(qaEdit2.code, 1);
  assert.match(qaEdit2.err, /QA already has an open worktree qa-edit-1: merge or drop it first/);

  const devShared = runSync(["spawn", "dev", "--shared", "--order", ORDER, "--task", task.id, "--name", "dev-sh", "Shared work"], dir, {
    BH_FAKE_RUN_OUT: JSON.stringify({ address: "t-dev-sh" }) + "\n",
  });
  assert.equal(devShared.code, 0, devShared.err);

  const devEdit1 = runSync(["spawn", "dev", "--order", ORDER, "--task", task.id, "--name", "dev-wt-1", "Isolated work"], dir, {
    BH_FAKE_RUN_OUT: JSON.stringify({ address: "t-dev-wt-1" }) + "\n",
  });
  assert.equal(devEdit1.code, 0, devEdit1.err);

  const devEdit2 = runSync(["spawn", "dev", "--order", ORDER, "--task", task.id, "--name", "dev-wt-2", "Second worktree"], dir);
  assert.equal(devEdit2.code, 1);
  assert.match(devEdit2.err, /Dev already has an open worktree dev-wt-1: merge or drop it first/);
});

test("Test 6: invalid --step fails before reserving a slot or creating a worktree", () => {
  const dir = repo();
  setConfig({ maxConcurrentSpawns: 6 });
  const task = T.newTask(dir, { request: "Invalid step test", steps: ["Only step"] });

  const bad = runSync(["spawn", "dev", "--order", ORDER, "--task", task.id, "--name", "dev-bad-step", "--step", "999", "Work"], dir);
  assert.equal(bad.code, 1);
  assert.match(bad.err, new RegExp(`Task ${task.id} has no step 999`));

  const children = T.loadTask(dir, task.id).children ?? [];
  assert.equal(children.some((c) => c.name === "dev-bad-step"), false, "no open or starting child record left behind");
  const wtPath = join(dir, ".bot-herdr", "worktrees", `${task.id}-dev-bad-step`);
  assert.equal(existsSync(wtPath), false, "no worktree directory created");
  assert.equal(gitOut(dir, "branch", "--list", `*${task.id}-dev-bad-step*`), "", "no child branch created");
});
