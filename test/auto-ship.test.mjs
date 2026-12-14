// Step 22 (Ship in code): resolved tasks and Goal milestones ship automatically in FIFO order
// with zero Orchestrator turns, pause auto-ship when >1 of the last 10 ships regretted within
// 14 days (user-only `bh ship resume`), and post one concise Chat note per ship covering what
// changed, how it was checked, and cost.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-auto-ship-"));
const APP = join(tmp, "app");
const DATA = join(APP, "data", "bot-herdr");
mkdirSync(DATA, { recursive: true });
process.env.BH_APP_HOME = APP;
writeFileSync(join(DATA, "config.json"), JSON.stringify({ agents: { access: "standard", shipPush: false }, classifier: { enabled: false } }));

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));
const SHIP = await lib("lib/ship.mjs");
const T = await lib("lib/tasks.mjs");
const M = await lib("lib/metrics.mjs");
const SCH = await lib("lib/scheduler.mjs");
const convo = await lib("lib/convo.mjs");

const LOG = join(tmp, "hc.jsonl");
const LS = join(tmp, "ls.json");
const STAND = join(tmp, "fake-hc.mjs");
writeFileSync(STAND, [
  'import { appendFileSync, readFileSync } from "node:fs";',
  "const argv = process.argv.slice(2);",
  'appendFileSync(process.env.BH_HC_LOG, JSON.stringify(argv) + "\\n");',
  'if (argv[0] === "ls") process.stdout.write(readFileSync(process.env.BH_HC_LS, "utf8"));',
].join("\n") + "\n");
writeFileSync(LS, JSON.stringify({ terminals: [{ address: "t-main", name: "main", state: "running", labels: { "bot-herdr.role": "main" } }] }));

const hcCalls = () => (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const CLEAN = { BH_TASK: "", BH_AGENT: "", BH_PARENT: "", BH_STEP: "", BH_ROLE: "", BH_THREAD: "", BH_SPAWN_DEPTH: "", HC_TERMINAL_ID: "" };
const run = (args, cwd, extra = {}, input = undefined) => {
  const r = spawnSync(process.execPath, [BH, ...args], {
    cwd,
    input,
    encoding: "utf8",
    timeout: 60000,
    env: { ...process.env, ...CLEAN, BH_APP_HOME: APP, BH_HC: STAND, BH_HC_LOG: LOG, BH_HC_LS: LS, BH_NO_BG_PROBE: "1", BH_NO_AUTO_SHIP: "1", ...extra },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
const gitOut = (cwd, ...args) => String(git(cwd, ...args).stdout ?? "").trim();
const cleanHash = (head) => createHash("sha1").update(`${head}\n`).digest("hex");
const green = () => ({ exit: 0, out: "all good" });
const EM_DASH = "\u2014";

function fakeHc(terminals = []) {
  const calls = [];
  const hc = (args) => {
    calls.push(args);
    return { code: 0, out: args[0] === "ls" ? JSON.stringify({ terminals }) : "", err: "" };
  };
  return { hc, calls };
}

function repo() {
  const dir = mkdtempSync(join(tmp, "proj-"));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "base.txt"), "init\n");
  writeFileSync(join(dir, ".gitignore"), "/.bot-herdr/\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

function resolvedThread(dir, { title, file, content, summary, check = null, gate = null, spendUsd = 0, queuedAt = null }) {
  const task = JSON.parse(run(["task", "new", title, "--worktree", "--json"], dir).out);
  const wt = task.git.path;
  writeFileSync(join(wt, file), content);
  git(wt, "add", file);
  git(wt, "commit", "-q", "-m", title);
  const head = gitOut(wt, "rev-parse", "HEAD");
  if (spendUsd > 0) T.recordUsage(dir, task.id, { at: new Date().toISOString(), agent: "dev", costUsd: spendUsd, ms: 5000 });
  T.updateTask(dir, task.id, (t) => T.setStatus(t, "resolved"));
  writeFileSync(
    join(dir, ".bot-herdr", "tasks", task.id, "resolution.json"),
    JSON.stringify({ thread: task.id, head, branch: task.git.branch, noGit: false, summary, check, gate }),
  );
  SHIP.enqueueShip(dir, { thread: task.id });
  if (queuedAt) SHIP.updateShipItem(dir, task.id, { at: queuedAt });
  return { id: task.id, wt, branch: task.git.branch, head };
}

after(() => {
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {}
});

test("bh task resolve never calls hc send to Main and triggerAutoShip spawns detached bh ship drain with clean env", () => {
  const dir = repo();
  const task = JSON.parse(run(["task", "new", "Quiet ship", "--worktree", "--json"], dir).out);
  const wt = task.git.path;
  const lead = { BH_ROLE: "sub", BH_THREAD: task.id, BH_AGENT: "lead-1" };
  writeFileSync(join(wt, "x.txt"), "hello\n");
  git(wt, "add", "x.txt");
  git(wt, "commit", "-q", "-m", "Add x");
  const head = gitOut(wt, "rev-parse", "HEAD");
  T.recordCheck(dir, task.id, { at: new Date().toISOString(), command: "bh check", head, diff: cleanHash(head), exit: 0, counts: { pass: 3, total: 3 } });

  const before = hcCalls().length;
  const summary = "## What changed\nAdded x.txt.\n\n## How it was checked\n3 tests passed.\n";
  const res = run(["task", "resolve", task.id, "--summary-file", "-", "--json"], wt, lead, summary);
  assert.equal(res.code, 0, res.out + res.err);
  const parsed = JSON.parse(res.out);
  assert.equal(parsed.resolved, true);
  assert.equal(parsed.notified.notified, false);
  assert.equal(hcCalls().slice(before).some((a) => a[0] === "send"), false, "zero Orchestrator turns on resolve");

  // Verify triggerAutoShip spawn args, env stripping, and unref()
  const prevEnv = {
    BH_NO_AUTO_SHIP: process.env.BH_NO_AUTO_SHIP,
    BH_AGENT: process.env.BH_AGENT,
    BH_ROLE: process.env.BH_ROLE,
    BH_THREAD: process.env.BH_THREAD,
    BH_TASK: process.env.BH_TASK,
    HC_TERMINAL_ID: process.env.HC_TERMINAL_ID,
  };
  delete process.env.BH_NO_AUTO_SHIP;
  process.env.BH_AGENT = "lead-1";
  process.env.BH_ROLE = "sub";
  process.env.BH_THREAD = task.id;
  process.env.BH_TASK = task.id;
  process.env.HC_TERMINAL_ID = "t-99";
  try {
    let captured = null;
    let unrefCalled = false;
    const out = SHIP.triggerAutoShip(dir, {
      noPush: true,
      noInstall: true,
      spawnFn: (cmd, args, opts) => {
        captured = { cmd, args, opts };
        return { pid: 4242, unref: () => { unrefCalled = true; } };
      },
    });
    assert.deepEqual(out, { triggered: true, pid: 4242 });
    assert.equal(unrefCalled, true);
    assert.equal(captured.cmd, process.execPath);
    assert.deepEqual(captured.args, [BH, "ship", "drain", "--no-push", "--no-install"]);
    assert.equal(captured.opts.detached, true);
    assert.equal(captured.opts.stdio, "ignore");
    assert.equal(captured.opts.cwd, dir);
    for (const k of ["BH_AGENT", "BH_ROLE", "BH_THREAD", "BH_TASK", "HC_TERMINAL_ID"]) {
      assert.equal(captured.opts.env[k], undefined, `${k} must be stripped`);
    }
    assert.equal(captured.opts.env.BH_APP_HOME, APP);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("drainShipQueue ships multiple threads in FIFO order and posts one concise Chat note with changes, checks, and cost", () => {
  const dir = repo();
  const second = resolvedThread(dir, {
    title: "Second feature",
    file: "second.txt",
    content: "two\n",
    summary: "## What changed\nAdded second.txt.\n\n## How it was checked\nUnit tests passed.\n",
    check: { counts: { pass: 8, total: 8 } },
    gate: { verdict: "PASS" },
    spendUsd: 0.75,
    queuedAt: "2026-12-10T10:05:00.000Z",
  });
  const first = resolvedThread(dir, {
    title: "First feature",
    file: "first.txt",
    content: "one\n",
    summary: "## What changed\nAdded first.txt.\n\n## How it was checked\nAll checks green.\n",
    check: { counts: { pass: 5, total: 5 } },
    gate: { verdict: "PASS" },
    spendUsd: 1.5,
    queuedAt: "2026-12-10T10:01:00.000Z",
  });

  const { hc } = fakeHc();
  const res = SHIP.drainShipQueue(dir, { hc, runCheck: green, push: false, install: false });
  assert.equal(res.ok, true);
  assert.equal(res.paused, false);
  assert.equal(res.busy, false);
  assert.deepEqual(res.shipped.map((s) => s.thread), [first.id, second.id], "strict FIFO order by queued timestamp");
  assert.equal(existsSync(join(dir, "first.txt")), true);
  assert.equal(existsSync(join(dir, "second.txt")), true);

  const turns = convo.readTurns(dir, "main").filter((t) => t.from === "ship");
  assert.equal(turns.length, 2);
  assert.match(turns[0].text, /^Shipped First feature: 1 files, \+1 −0\. Added first\.txt\. Checked: 5\/5 tests pass, QA PASS\. Cost: \$1\.50\.$/);
  assert.match(turns[1].text, /^Shipped Second feature: 1 files, \+1 −0\. Added second\.txt\. Checked: 8\/8 tests pass, QA PASS\. Cost: \$0\.75\.$/);
  for (const turn of turns) assert.equal(turn.text.includes(EM_DASH), false, "zero em dashes in ship notes");
});

test("concurrent drainShipQueue when ship.lock is held by a live PID returns busy cleanly without double-shipping", () => {
  const dir = repo();
  const t = resolvedThread(dir, { title: "Locked ship", file: "lock.txt", content: "hi\n", summary: "## What changed\nAdded lock.txt.\n" });
  const lockPath = join(dir, ".bot-herdr", "ship", "ship.lock");
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token: "other-runner" }));

  const res = SHIP.drainShipQueue(dir, { hc: fakeHc().hc, runCheck: green, push: false, install: false });
  assert.equal(res.ok, true);
  assert.equal(res.busy, true);
  assert.equal(res.paused, false);
  assert.equal(res.shipped.length, 0);
  assert.equal(SHIP.readyShipItems(dir).length, 1);
  assert.equal(SHIP.readyShipItems(dir)[0].thread, t.id);
  rmSync(lockPath, { force: true });
});

test("regret circuit breaker: allows 1 regret, pauses at 2 within 14d, enforces personOnly on bh ship resume, and acknowledges old regrets", () => {
  const dir = repo();
  const day = (n) => new Date(Date.UTC(2026, 11, n, 12)).toISOString();
  const oneRegretCommits = [
    { hash: "aaaa1111", date: day(1), subject: "Ship A", files: ["a.mjs"] },
    { hash: "aaaa2222", date: day(2), subject: "fix A bug", files: ["a.mjs"] },
    { hash: "bbbb1111", date: day(3), subject: "Ship B", files: ["b.mjs"] },
  ];
  assert.equal(M.recentShipRegrets(dir, { commits: oneRegretCommits }).exceeded, false);

  const t1 = resolvedThread(dir, { title: "Under threshold", file: "ok.txt", content: "ok\n", summary: "## What changed\nOk.\n" });
  const r1 = SHIP.drainShipQueue(dir, { hc: fakeHc().hc, runCheck: green, push: false, install: false, commits: oneRegretCommits });
  assert.equal(r1.ok, true);
  assert.equal(r1.paused, false);
  assert.equal(r1.shipped.length, 1);
  assert.equal(r1.shipped[0].thread, t1.id);

  // Two regretted ships in last 10 within 14d triggers pause.
  const twoRegretCommits = [
    ...oneRegretCommits,
    { hash: "bbbb2222", date: day(5), subject: 'Revert "Ship B"', files: [] },
  ];
  const t2 = resolvedThread(dir, { title: "Blocked ship", file: "blocked.txt", content: "no\n", summary: "## What changed\nBlocked.\n" });
  const r2 = SHIP.drainShipQueue(dir, { hc: fakeHc().hc, runCheck: green, push: false, install: false, commits: twoRegretCommits });
  assert.equal(r2.ok, false);
  assert.equal(r2.paused, true);
  assert.equal(r2.newlyPaused, true);
  assert.equal(r2.regrets, 2);
  assert.equal(r2.shipped.length, 0);
  assert.equal(SHIP.readyShipItems(dir).map((x) => x.thread).includes(t2.id), true, "item stays queued");

  const pauseTurns = convo.readTurns(dir, "main").filter((t) => t.from === "ship" && t.text.startsWith("Auto-ship paused:"));
  assert.equal(pauseTurns.length, 1);
  assert.match(pauseTurns[0].text, /2 of the last 2 ships needed a revert or repeat fix within 14 days/);
  assert.equal(pauseTurns[0].text.includes(EM_DASH), false);

  // Subsequent drain stays paused and does not spam Chat notes.
  const r3 = SHIP.drainShipQueue(dir, { hc: fakeHc().hc, runCheck: green, push: false, install: false, commits: twoRegretCommits });
  assert.equal(r3.paused, true);
  assert.equal(r3.newlyPaused, false);
  assert.equal(convo.readTurns(dir, "main").filter((t) => t.from === "ship" && t.text.startsWith("Auto-ship paused:")).length, 1);

  // Orchestrator cannot resume via CLI (personOnly).
  const agentResume = run(["ship", "resume", "--no-auto-ship"], dir, { BH_AGENT: "orchestrator", BH_ROLE: "main" });
  assert.notEqual(agentResume.code, 0);
  assert.match(agentResume.err, /user's to change/);
  assert.equal(SHIP.readAutoShip(dir).paused, true);

  // User resumes (acknowledging old regrets); t2 now ships.
  SHIP.resumeAutoShip(dir, { commits: twoRegretCommits });
  assert.equal(SHIP.readAutoShip(dir).paused, false);
  assert.deepEqual(SHIP.readAutoShip(dir).acknowledgedRegrets.sort(), ["aaaa1111", "bbbb1111"]);

  const r4 = SHIP.drainShipQueue(dir, { hc: fakeHc().hc, runCheck: green, push: false, install: false, commits: twoRegretCommits });
  assert.equal(r4.ok, true);
  assert.equal(r4.paused, false);
  assert.equal(r4.shipped.map((s) => s.thread).includes(t2.id), true);

  // Two new regrets after resume pause auto-ship again.
  const twoMoreRegrets = [
    ...twoRegretCommits,
    { hash: "cccc1111", date: day(6), subject: "Ship C", files: ["c.mjs"] },
    { hash: "cccc2222", date: day(7), subject: "hotfix C", files: ["c.mjs"] },
    { hash: "dddd1111", date: day(8), subject: "Ship D", files: ["d.mjs"] },
    { hash: "dddd2222", date: day(9), subject: "fix D", files: ["d.mjs"] },
  ];
  const t3 = resolvedThread(dir, { title: "Second pause ship", file: "p2.txt", content: "p2\n", summary: "## What changed\nP2.\n" });
  const r5 = SHIP.drainShipQueue(dir, { hc: fakeHc().hc, runCheck: green, push: false, install: false, commits: twoMoreRegrets });
  assert.equal(r5.paused, true);
  assert.equal(r5.newlyPaused, true);
  assert.equal(r5.regrets, 2);
  assert.equal(SHIP.readyShipItems(dir).some((x) => x.thread === t3.id), true);
});

test("Goal milestone ships via drainShipQueue and posts one concise Chat note with milestone, checks, and cost", () => {
  const dir = repo();
  const goal = JSON.parse(run(["goal", "new", "Ship docs", "--title", "Docs", "--every", "2h", "--milestone", "Outline :: outline ready", "--milestone", "Draft :: draft ready", "--json"], dir).out);
  const wt = goal.git.path;
  writeFileSync(join(wt, "outline.md"), "# Outline\n");
  git(wt, "add", "outline.md");
  git(wt, "commit", "-q", "-m", "Add outline");
  const head = gitOut(wt, "rev-parse", "HEAD");
  T.recordUsage(dir, goal.id, { at: new Date().toISOString(), agent: "dev", costUsd: 2.3, ms: 8000 });
  T.recordCheck(dir, goal.id, { at: new Date().toISOString(), command: "bh check", head, diff: cleanHash(head), exit: 0, counts: { pass: 4, total: 4 } });

  const ready = run(["goal", "milestone", goal.id, "ready", "1", "--summary-file", "-", "--json"], wt, { BH_ROLE: "sub", BH_THREAD: goal.id }, "## What changed\nWrote outline.\n\n## How it was checked\n4 tests passed.\n");
  assert.equal(ready.code, 0, ready.out + ready.err);
  assert.equal(JSON.parse(ready.out).notified.notified, false);

  const drained = SHIP.drainShipQueue(dir, { hc: fakeHc().hc, runCheck: green, push: false, install: false });
  assert.equal(drained.ok, true);
  assert.equal(drained.shipped.length, 1);
  assert.equal(drained.shipped[0].milestone, 1);

  const note = convo.readTurns(dir, "main").filter((t) => t.from === "ship").at(-1);
  assert.ok(note);
  assert.match(note.text, /^Shipped Docs milestone 1: 1 files, \+1 −0\. Wrote outline\. Checked: 4\/4 tests pass\. Cost: \$2\.30\.$/);
  assert.equal(note.text.includes(EM_DASH), false);
});

test("SCH.tick drains ready ship queue items when skipShip is false", async () => {
  const dir = repo();
  const t = resolvedThread(dir, { title: "Tick shipped", file: "tick.txt", content: "tick\n", summary: "## What changed\nTick file.\n", spendUsd: 0.4 });
  const report = await SCH.tick({
    nowMs: Date.parse("2026-12-10T12:00:00.000Z"),
    hc: fakeHc().hc,
    projects: [{ root: dir }],
    polls: false,
    openQuestions: [],
    skipShip: false,
    shipOpts: { runCheck: green, push: false, install: false },
  });
  assert.equal(report.ship.length, 1);
  assert.equal(report.ship[0].ok, true);
  assert.deepEqual(report.ship[0].shipped.map((s) => s.thread), [t.id]);
  assert.equal(existsSync(join(dir, "tick.txt")), true);
});

test("CLI bh ship status, pause, resume, and drain work as specified", () => {
  const dir = repo();
  const status0 = run(["ship", "status", "--json"], dir);
  assert.equal(status0.code, 0, status0.err);
  const st0 = JSON.parse(status0.out);
  assert.equal(st0.auto.paused, false);
  assert.equal(st0.regrets.exceeded, false);
  assert.deepEqual(st0.queue, []);

  // Sub-agent cannot pause or drain.
  assert.notEqual(run(["ship", "pause", "--reason", "nope"], dir, { BH_ROLE: "sub" }).code, 0);
  assert.notEqual(run(["ship", "drain"], dir, { BH_ROLE: "sub" }).code, 0);

  // Pause manually and check status.
  const paused = run(["ship", "pause", "--reason", "maintenance", "--json"], dir);
  assert.equal(paused.code, 0, paused.err);
  assert.equal(JSON.parse(paused.out).auto.paused, true);
  assert.equal(JSON.parse(paused.out).auto.reason, "maintenance");

  // Enqueue a --no-git task; drain while paused exits 0 and leaves it queued.
  const task = JSON.parse(run(["task", "new", "CLI no-git", "--no-git", "--json"], dir).out);
  writeFileSync(join(dir, ".bot-herdr", "tasks", task.id, "resolution.json"), JSON.stringify({ thread: task.id, head: null, noGit: true, summary: "## What changed\nCLI note.\n" }));
  SHIP.enqueueShip(dir, { thread: task.id });

  const drainPaused = run(["ship", "drain", "--no-push", "--no-install", "--json"], dir);
  assert.equal(drainPaused.code, 0, drainPaused.err);
  assert.equal(JSON.parse(drainPaused.out).paused, true);
  assert.equal(SHIP.readyShipItems(dir).length, 1);

  // User resumes (--no-auto-ship to test explicit drain next), then drains cleanly.
  const resumed = run(["ship", "resume", "--no-auto-ship", "--json"], dir);
  assert.equal(resumed.code, 0, resumed.err);
  assert.equal(JSON.parse(resumed.out).resumed, true);
  assert.equal(JSON.parse(resumed.out).auto.paused, false);

  const drained = run(["ship", "drain", "--no-push", "--no-install", "--json"], dir);
  assert.equal(drained.code, 0, drained.err);
  const dr = JSON.parse(drained.out);
  assert.equal(dr.ok, true);
  assert.equal(dr.shipped.length, 1);
  assert.equal(dr.shipped[0].thread, task.id);
  assert.equal(T.loadTask(dir, task.id).status, "done");
});

const queueItem = (dir, id) => SHIP.readShipQueue(dir).find((x) => x.thread === id);

test("bh ship drain run from a thread worktree ships into main from the main checkout", () => {
  const dir = repo();
  const t = resolvedThread(dir, { title: "From worktree", file: "wt.txt", content: "wt\n", summary: "## What changed\nAdded wt.txt.\n" });
  const r = run(["ship", "drain", "--no-push", "--no-install", "--json"], t.wt);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(JSON.parse(r.out).shipped.map((s) => s.thread), [t.id]);
  assert.equal(git(dir, "merge-base", "--is-ancestor", t.head, "main").status, 0, "main's HEAD moves to include the thread");
  assert.equal(queueItem(dir, t.id).state, "shipped");
});

test("triggerAutoShip from a worktree spawns in the main checkout and listens for spawn errors", () => {
  const dir = repo();
  const wt = join(dir, ".bot-herdr", "worktrees", "some-branch");
  const prev = process.env.BH_NO_AUTO_SHIP;
  delete process.env.BH_NO_AUTO_SHIP;
  try {
    let captured = null;
    const events = [];
    const out = SHIP.triggerAutoShip(wt, {
      spawnFn: (cmd, args, opts) => {
        captured = opts;
        return { pid: 7, unref: () => {}, on: (event, fn) => events.push([event, typeof fn]) };
      },
    });
    assert.equal(out.triggered, true);
    assert.equal(captured.cwd, dir);
    assert.deepEqual(events, [["error", "function"]]);
  } finally {
    if (prev !== undefined) process.env.BH_NO_AUTO_SHIP = prev;
  }
});

test("a push failure that leaves main merged locally stops the drain and leaves later items ready", () => {
  const remote = mkdtempSync(join(tmp, "remote-"));
  git(remote, "init", "-q", "--bare", "-b", "main");
  const dir = repo();
  git(dir, "remote", "add", "origin", remote);
  git(dir, "push", "-q", "origin", "main");
  writeFileSync(join(remote, "hooks", "pre-receive"), "#!/bin/sh\necho refused >&2\nexit 1\n", { mode: 0o755 });
  const first = resolvedThread(dir, { title: "Push one", file: "p1.txt", content: "1\n", summary: "## What changed\nP1.\n", queuedAt: "2026-12-10T10:01:00.000Z" });
  const second = resolvedThread(dir, { title: "Push two", file: "p2.txt", content: "2\n", summary: "## What changed\nP2.\n", queuedAt: "2026-12-10T10:02:00.000Z" });
  const res = SHIP.drainShipQueue(dir, { hc: fakeHc().hc, runCheck: green, push: true, install: false });
  assert.equal(res.ok, false);
  assert.deepEqual(res.failed.map((f) => [f.thread, f.localMerged]), [[first.id, true]]);
  assert.equal(queueItem(dir, first.id).state, "failed");
  assert.equal(queueItem(dir, second.id).state, "ready");
});

test("shipThread on an already shipped item skips it and leaves it shipped", () => {
  const dir = repo();
  const t = resolvedThread(dir, { title: "Twice", file: "twice.txt", content: "2x\n", summary: "## What changed\nTwice.\n" });
  assert.equal(SHIP.shipThread(dir, t.id, { hc: fakeHc().hc, runCheck: green, push: false, install: false }).ok, true);
  const again = SHIP.shipThread(dir, t.id, { hc: fakeHc().hc, runCheck: green, push: false, install: false });
  assert.deepEqual(again, { ok: false, state: "shipped", skipped: true, reason: `${t.id} already shipped` });
  assert.equal(queueItem(dir, t.id).state, "shipped");
});
