// Phase 3a: WorkThread Goals. `bh goal new` makes a g- Goal in its own worktree (git isolation is
// required), `bh goal milestone` adds, skips and readies milestones through the Phase 2 resolution
// gate, and `bh ship` ships one milestone at a time: the Goal keeps its worktree while milestones
// remain (or forever, when perpetual), and a finite Goal's last milestone resolves it and cleans up.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-goalms-"));
const APP = join(tmp, "app");
const DATA = join(APP, "data", "bot-herdr");
mkdirSync(DATA, { recursive: true });
process.env.BH_APP_HOME = APP;
writeFileSync(join(DATA, "config.json"), JSON.stringify({ agents: { access: "standard" }, classifier: { enabled: false } }));

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));
const SHIP = await lib("lib/ship.mjs");
const T = await lib("lib/tasks.mjs");
const G = await lib("lib/goal.mjs");

const STAND = join(tmp, "fake-hc.mjs");
writeFileSync(STAND, 'if (process.argv[2] === "ls") process.stdout.write(JSON.stringify({ terminals: [] }));\n');
const CLEAN = { BH_TASK: "", BH_AGENT: "", BH_PARENT: "", BH_STEP: "", BH_ROLE: "", BH_THREAD: "", BH_SPAWN_DEPTH: "", HC_TERMINAL_ID: "" };
const run = (args, cwd, extra = {}, input = undefined) => {
  const r = spawnSync(process.execPath, [BH, ...args], { cwd, input, encoding: "utf8", timeout: 120000, env: { ...process.env, ...CLEAN, BH_APP_HOME: APP, BH_HC: STAND, BH_NO_AUTO_SHIP: "1", ...extra } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const json = (args, cwd, extra) => {
  const r = run([...args, "--json"], cwd, extra);
  assert.equal(r.code, 0, r.err);
  return JSON.parse(r.out);
};
const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
const gitOut = (cwd, ...args) => String(git(cwd, ...args).stdout ?? "").trim();
const cleanHash = (head) => createHash("sha1").update(`${head}\n`).digest("hex");
const green = () => ({ exit: 0, out: "all good" });
const SUMMARY = "## What changed\nMilestone one.\n\n## How it was checked\nbh check passed.\n";

/** An hc stand-in in-process: records calls, lists no terminals. */
function fakeHc() {
  const calls = [];
  const hc = (args) => {
    calls.push(args);
    return { code: 0, out: args[0] === "ls" ? JSON.stringify({ terminals: [] }) : "", err: "" };
  };
  return { hc, calls };
}

function repo() {
  const dir = mkdtempSync(join(tmp, "proj-"));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "one\n");
  writeFileSync(join(dir, ".gitignore"), "/.bot-herdr/\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

/** A finite two-milestone Goal on a 2h interval. */
const twoMilestones = (dir, extra = []) => json(["goal", "new", "Make the docs great", "--title", "Docs", "--milestone", "Outline :: an outline exists", "--milestone", "Write :: every page written", "--every", "2h", ...extra], dir);

/** A commit on the Goal's branch, in its worktree. */
function commitIn(wt, file, content) {
  writeFileSync(join(wt, file), content);
  git(wt, "add", "-A");
  git(wt, "commit", "-q", "-m", `edit ${file}`);
  return gitOut(wt, "rev-parse", "HEAD");
}

/** Milestone `n` already through its gate (as `bh goal milestone ready` leaves it): resolution.json, shipping, queued. */
function readyMilestone(dir, goal, n) {
  const head = gitOut(goal.git.path, "rev-parse", "HEAD");
  writeFileSync(join(dir, ".bot-herdr", "tasks", goal.id, "resolution.json"), JSON.stringify({ thread: goal.id, head, branch: goal.git.branch, noGit: false, kind: "goal", milestone: n }));
  T.updateTask(dir, goal.id, (t) => {
    t.goal.milestones.find((m) => m.n === n).status = "shipping";
    t.goal.state = "shipping";
  });
  SHIP.enqueueShip(dir, { thread: goal.id, kind: "goal", milestone: n });
  return head;
}

const queueOf = (dir, id, n) => SHIP.readShipQueue(dir).findLast((x) => x.thread === id && x.milestone === n);

test("bh goal new: a g- Goal in its own worktree, milestones with the first active, its trigger and limits, the project registered", () => {
  const dir = repo();
  const goal = twoMilestones(dir, ["--max-daily-usd", "3", "--max-failures", "2", "--no-pause-on-ambiguity"]);
  assert.match(goal.id, /^g-\d{8}-\w+$/);
  assert.deepEqual([goal.kind, goal.mode, goal.status, goal.goal.type, goal.goal.state], ["goal", "goal", "active", "finite", "running"]);
  assert.deepEqual(goal.goal.milestones.map((m) => [m.n, m.title, m.doneWhen, m.status]), [[1, "Outline", "an outline exists", "active"], [2, "Write", "every page written", "pending"]]);
  assert.deepEqual(goal.goal.trigger, { kind: "interval", every: "2h", events: [] });
  assert.deepEqual(goal.goal.limits, { maxDailyUsd: 3, maxSpendUsd: 15, maxConsecutiveFailures: 2, pauseOnAmbiguity: false });
  assert.equal(goal.git.mode, "worktree");
  assert.ok(existsSync(goal.git.path), "its worktree exists");
  assert.equal(gitOut(dir, "branch", "--list", goal.git.branch).replace(/^[*+ ]+/, ""), goal.git.branch);
  const projects = JSON.parse(readFileSync(join(DATA, "projects.json"), "utf8"));
  assert.ok(projects.some((p) => p.root.toLowerCase().endsWith(dir.split(/[\\/]/).pop().toLowerCase())), "createThread registered the project");

  const forever = json(["goal", "new", "Keep deps fresh", "--title", "Deps", "--perpetual", "--on", "git-push,issue-new"], dir);
  assert.deepEqual([forever.goal.type, forever.goal.limits.maxSpendUsd, forever.goal.trigger.kind, forever.goal.trigger.events], ["perpetual", 0, "event", ["git-push", "issue-new"]]);
  assert.match(run(["goal", "new", "x", "--every", "soon"], dir).err, /--every takes a duration/);
  assert.match(run(["goal", "new", "x", "--finite", "--perpetual"], dir).err, /one or the other/);
});

test("bh goal new refuses without git isolation: --no-git, or a folder git can't isolate; no Goal is left behind", () => {
  const dir = repo();
  const refused = run(["goal", "new", "No git", "--no-git"], dir);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /Goals require git isolation/);
  const plain = mkdtempSync(join(tmp, "plain-"));
  const outside = run(["goal", "new", "Not a repo"], plain);
  assert.equal(outside.code, 1);
  assert.match(outside.err, /Goals require git isolation.*not a git repository/);
  assert.equal(existsSync(join(plain, ".bot-herdr", "tasks")), false, "nothing was made");
  assert.equal(existsSync(join(dir, ".bot-herdr", "tasks")), false);
});

test("bh goal list and show: Goals only, with heartbeat and milestones; an id with no Goal is refused", () => {
  const dir = repo();
  const goal = twoMilestones(dir);
  const task = json(["task", "new", "Just a task", "--no-git"], dir);
  const list = json(["goal", "list"], dir);
  assert.deepEqual(list.map((g) => g.id), [goal.id]);
  assert.equal(list[0].heartbeat, "Running · cycle 0");
  const shown = json(["goal", "show", goal.id], dir);
  assert.deepEqual(shown.goal.milestones.map((m) => m.status), ["active", "pending"]);
  assert.match(run(["goal", "show", goal.id], dir).out, /M1\. \[active\] Outline — done when: an outline exists/);
  assert.match(run(["goal", "show", task.id], dir).err, /is not a Goal/);
});

test("bh goal milestone add and skip: added pending, skipping the active one starts the next", () => {
  const dir = repo();
  const goal = twoMilestones(dir);
  const added = json(["goal", "milestone", goal.id, "add", "Polish :: no typos"], dir);
  assert.deepEqual([added.n, added.title, added.doneWhen, added.status], [3, "Polish", "no typos", "pending"]);
  assert.match(run(["goal", "milestone", goal.id, "skip", "1"], dir).err, /Usage/, "a skip needs a reason");
  const skipped = json(["goal", "milestone", goal.id, "skip", "1", "--reason", "outline came with the template"], dir);
  assert.deepEqual([skipped.status, skipped.reason], ["skipped", "outline came with the template"]);
  assert.deepEqual(T.loadTask(dir, goal.id).goal.milestones.map((m) => m.status), ["skipped", "active", "pending"]);
  assert.match(run(["goal", "milestone", goal.id, "skip", "9", "--reason", "x"], dir).err, /no milestone 9/);
});

test("bh goal milestone ready: every failed gate at once; a pass resolves the milestone, sets the Goal shipping and queues it", async () => {
  const dir = repo();
  const goal = twoMilestones(dir);
  const lead = { BH_ROLE: "sub", BH_THREAD: goal.id };
  T.updateTask(dir, goal.id, (t) => {
    t.qa = { risk: "low" };
    t.steps = [
      { n: 1, title: "Outline it", status: "todo", milestone: 1 },
      { n: 2, title: "Write it", status: "todo", milestone: 2 },
    ];
  });
  const failed = run(["goal", "milestone", goal.id, "ready", "1", "--json"], goal.git.path, lead);
  assert.equal(failed.code, 1);
  const why = JSON.parse(failed.out);
  assert.equal(why.resolved, false);
  assert.ok(why.failures.some((f) => /^Steps: 1 is todo\.$/.test(f)), "gate 1 reads milestone 1's steps only");
  assert.ok(why.failures.some((f) => /^Check:/.test(f)));
  assert.ok(why.failures.some((f) => /^Summary:/.test(f)));
  assert.equal(T.loadTask(dir, goal.id).goal.state, "running", "a failed gate changes nothing");
  assert.equal(existsSync(join(dir, ".bot-herdr", "tasks", goal.id, "resolution.json")), false);
  assert.match(run(["goal", "milestone", goal.id, "ready", "1"], goal.git.path, { BH_ROLE: "child", BH_THREAD: goal.id }).err, /not for a child agent/);

  const head = commitIn(goal.git.path, "outline.md", "# Outline\n");
  T.updateTask(dir, goal.id, (t) => T.moveStep(t, 1, "done"));
  T.recordCheck(dir, goal.id, { at: new Date().toISOString(), command: "bh check", head, diff: cleanHash(head), exit: 0 });
  const passed = run(["goal", "milestone", goal.id, "ready", "1", "--summary-file", "-", "--json"], goal.git.path, lead, SUMMARY);
  assert.equal(passed.code, 0, passed.out + passed.err);
  const ok = JSON.parse(passed.out);
  assert.equal(ok.resolved, true);
  assert.equal(ok.milestone, 1);
  const saved = T.loadTask(dir, goal.id);
  assert.deepEqual([saved.goal.state, saved.goal.milestones[0].status, saved.goal.milestones[1].status], ["shipping", "shipping", "pending"]);
  const resolution = JSON.parse(readFileSync(join(dir, ".bot-herdr", "tasks", goal.id, "resolution.json"), "utf8"));
  assert.deepEqual([resolution.kind, resolution.milestone, resolution.head], ["goal", 1, head]);
  assert.deepEqual([queueOf(dir, goal.id, 1).kind, queueOf(dir, goal.id, 1).state], ["goal", "ready"]);
  assert.match(run(["goal", "milestone", goal.id, "ready", "1"], goal.git.path, lead).err, /Milestone 1 is shipping/);
});

test("bh ship of a milestone with more to come: main gets it, the Goal keeps its worktree and branch, main comes back in, the next milestone starts", () => {
  const dir = repo();
  const goal = twoMilestones(dir);
  commitIn(goal.git.path, "outline.md", "# Outline\n");
  readyMilestone(dir, goal, 1);
  const { hc, calls } = fakeHc();
  const r = SHIP.shipThread(dir, goal.id, { hc, runCheck: green, push: false });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual([r.milestone, r.resolved], [1, false]);
  assert.equal(gitOut(dir, "rev-parse", "main"), r.head);
  assert.ok(existsSync(join(dir, "outline.md")), "main has the milestone's work");
  assert.ok(existsSync(goal.git.path), "the Goal keeps its worktree");
  assert.equal(gitOut(goal.git.path, "rev-parse", "HEAD"), r.head, "main came back into the Goal's branch");
  assert.equal(gitOut(dir, "rev-parse", `refs/bot-herdr/shipped/${goal.id}-m1`), r.head);
  assert.equal(git(dir, "rev-parse", "--verify", "-q", `refs/bot-herdr/shipped/${goal.id}`).status === 0, false, "no whole-Goal rollback ref yet");
  const saved = T.loadTask(dir, goal.id);
  assert.deepEqual(saved.goal.milestones.map((m) => m.status), ["shipped", "active"]);
  assert.ok(saved.goal.milestones[0].shippedAt);
  assert.equal(saved.goal.state, "sleeping", "an interval Goal sleeps until its next cycle");
  assert.ok(Date.parse(saved.goal.nextWakeAt) > Date.now() + 100 * 60_000, "next wake about 2h out");
  assert.equal(saved.status, "active");
  assert.equal(queueOf(dir, goal.id, 1).state, "shipped");
  assert.ok(!calls.some((a) => a[0] === "kill"), "the lead keeps going");
  const events = join(DATA, "events", SHIP.projectHash(dir));
  const pushed = readdirSync(events).map((f) => JSON.parse(readFileSync(join(events, f), "utf8"))).find((e) => e.thread === goal.id);
  assert.deepEqual([pushed.kind, pushed.milestone, pushed.head], ["git-push", 1, r.head]);
});

test("the last milestone of a finite Goal resolves it: lead stopped, worktree and branch gone, rollback ref kept", () => {
  const dir = repo();
  const goal = twoMilestones(dir);
  commitIn(goal.git.path, "outline.md", "# Outline\n");
  readyMilestone(dir, goal, 1);
  const { hc } = fakeHc();
  assert.equal(SHIP.shipThread(dir, goal.id, { hc, runCheck: green, push: false }).ok, true);
  commitIn(goal.git.path, "pages.md", "pages\n");
  readyMilestone(dir, goal, 2);
  const lead = fakeHc();
  T.updateTask(dir, goal.id, (t) => Object.assign(t, { lead: { name: "lead-x", address: "t-lead" } }));
  const r = SHIP.shipThread(dir, goal.id, { hc: (args) => (args[0] === "ls" ? { code: 0, out: JSON.stringify({ terminals: [{ address: "t-lead", name: "lead-x", state: "running" }] }), err: "" } : lead.hc(args)), runCheck: green, push: false });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual([r.milestone, r.resolved], [2, true]);
  assert.equal(existsSync(goal.git.path), false, "the worktree goes");
  assert.equal(gitOut(dir, "branch", "--list", goal.git.branch), "", "the branch goes");
  assert.equal(gitOut(dir, "rev-parse", `refs/bot-herdr/shipped/${goal.id}`), r.head);
  assert.equal(gitOut(dir, "rev-parse", `refs/bot-herdr/shipped/${goal.id}-m2`), r.head);
  const saved = T.loadTask(dir, goal.id);
  assert.deepEqual([saved.goal.state, saved.status, saved.goal.milestones.map((m) => m.status).join()], ["resolved", "done", "shipped,shipped"]);
  assert.ok(lead.calls.some((a) => a[0] === "kill" && a[1] === "t-lead"), "its lead is stopped");
});

test("a perpetual Goal keeps its worktree after every milestone; continuous goes straight back to running", () => {
  const dir = repo();
  const goal = json(["goal", "new", "Keep it tidy", "--perpetual", "--continuous", "--milestone", "Tidy :: lint clean"], dir);
  commitIn(goal.git.path, "tidy.md", "tidy\n");
  readyMilestone(dir, goal, 1);
  const r = SHIP.shipThread(dir, goal.id, { hc: fakeHc().hc, runCheck: green, push: false });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.resolved, false);
  assert.ok(existsSync(goal.git.path));
  assert.notEqual(gitOut(dir, "branch", "--list", goal.git.branch), "");
  const saved = T.loadTask(dir, goal.id);
  assert.deepEqual([saved.goal.state, saved.goal.nextWakeAt, saved.status], ["running", null, "active"]);
});

test("a milestone ship that conflicts reopens the milestone: active again, the Goal running, a blocker, main untouched", () => {
  const dir = repo();
  const goal = twoMilestones(dir);
  commitIn(goal.git.path, "a.txt", "goal side\n");
  readyMilestone(dir, goal, 1);
  writeFileSync(join(dir, "a.txt"), "main side\n");
  git(dir, "commit", "-qam", "main moved");
  const before = gitOut(dir, "rev-parse", "main");
  const r = SHIP.shipThread(dir, goal.id, { hc: fakeHc().hc, runCheck: green, push: false });
  assert.deepEqual([r.ok, r.state], [false, "reopened"]);
  assert.match(r.reason, /merge conflicts with main in: a\.txt/);
  assert.equal(gitOut(dir, "rev-parse", "main"), before);
  const saved = T.loadTask(dir, goal.id);
  assert.deepEqual([saved.goal.milestones[0].status, saved.goal.state, saved.status], ["active", "running", "active"]);
  assert.equal(queueOf(dir, goal.id, 1).state, "reopened");
  assert.ok(T.board(dir, goal.id, { kinds: ["blocker"] }).some((e) => /a\.txt/.test(e.text)));
  assert.ok(existsSync(goal.git.path), "the Goal keeps its worktree");
});

test("a failing post-merge check reopens the milestone too", () => {
  const dir = repo();
  const goal = twoMilestones(dir);
  commitIn(goal.git.path, "outline.md", "# Outline\n");
  readyMilestone(dir, goal, 1);
  const r = SHIP.shipThread(dir, goal.id, { hc: fakeHc().hc, runCheck: () => ({ exit: 1, out: "1 test failed" }), push: false });
  assert.equal(r.state, "reopened");
  const saved = T.loadTask(dir, goal.id);
  assert.deepEqual([saved.goal.milestones[0].status, saved.goal.state], ["active", "running"]);
});

test("bh goal archive: lead stopped, worktree and branch gone, a rollback ref on the branch's last commit, the Goal archived", () => {
  const dir = repo();
  const goal = twoMilestones(dir);
  const head = commitIn(goal.git.path, "draft.md", "draft\n");
  const r = json(["goal", "archive", goal.id], dir);
  assert.deepEqual([r.archived, r.rollback, r.head], [goal.id, `refs/bot-herdr/shipped/${goal.id}`, head]);
  assert.equal(existsSync(goal.git.path), false);
  assert.equal(gitOut(dir, "branch", "--list", goal.git.branch), "");
  assert.equal(gitOut(dir, "rev-parse", `refs/bot-herdr/shipped/${goal.id}`), head);
  const saved = T.loadTask(dir, goal.id);
  assert.deepEqual([saved.goal.state, saved.archived], ["archived", true]);
  assert.deepEqual(json(["goal", "list"], dir), [], "an archived Goal leaves the list");
  assert.equal(json(["goal", "list", "--all"], dir)[0].heartbeat, "Archived");
});

test("bh goal pause and resume: paused with its reason, resumed with the failure count cleared", () => {
  const dir = repo();
  const goal = twoMilestones(dir);
  T.updateTask(dir, goal.id, (t) => Object.assign(t.goal, { consecutiveFailures: 3 }));
  const paused = json(["goal", "pause", goal.id, "--reason", "waiting on design"], dir);
  assert.deepEqual([paused.state, paused.reason], ["paused", "waiting on design"]);
  assert.equal(json(["goal", "show", goal.id], dir).heartbeat, "Paused · waiting on design");
  const resumed = json(["goal", "resume", goal.id], dir);
  assert.deepEqual([resumed.state, resumed.consecutiveFailures, resumed.reason], ["running", 0, null]);
  assert.equal(T.loadTask(dir, goal.id).status, "active");
});

test("bh gate PASS works on non-verify milestone Goals for high-risk Gate 3, while still enforcing frozen contracts", () => {
  const dir = repo();
  const goal = twoMilestones(dir);
  const head = commitIn(goal.git.path, "outline.md", "# Outline\n");
  T.updateTask(dir, goal.id, (t) => Object.assign(t, { qa: { risk: "high" } }));
  T.recordCheck(dir, goal.id, { at: new Date().toISOString(), command: "bh check", head, diff: cleanHash(head), exit: 0 });
  const report = join(dir, "qa.md");
  writeFileSync(report, "Looks good.\n");
  assert.match(run(["gate", goal.id, "--verdict", "PASS", "--file", report, "dev forged"], dir, { BH_AGENT: "dev" }).err, /independent QA/);
  const gated = run(["gate", goal.id, "--verdict", "PASS", "--file", report, "looks good"], dir, { BH_AGENT: "qa-review", BH_ROLE: "review" });
  assert.equal(gated.code, 0, gated.err);
  const ready = run(["goal", "milestone", goal.id, "ready", "1", "--summary-file", "-", "--json"], goal.git.path, { BH_ROLE: "sub", BH_THREAD: goal.id }, SUMMARY);
  assert.equal(ready.code, 0, ready.out + ready.err);
  assert.equal(JSON.parse(ready.out).resolved, true);
  // A Goal created with --verify-criteria keeps strict frozen-contract anti-tamper enforcement.
  const criteriaFile = join(dir, "criteria.md");
  writeFileSync(criteriaFile, "### Done criteria\n- [command] `node -e \"process.exit(0)\"`\n");
  const verified = json(["goal", "new", "Verified goal", "--title", "Verified", "--verify-criteria", criteriaFile], dir);
  rmSync(join(DATA, "goals", `${verified.id}.json`), { force: true });
  assert.match(run(["gate", verified.id, "--verdict", "PASS", "--file", report, "pass"], dir, { BH_AGENT: "qa-review", BH_ROLE: "review" }).err, /Frozen Goal contract is missing/);
});

test("empty perpetual Goal shows no milestones; legacy Goal materializes M1 on skip; wake updates stage on disk", () => {
  const dir = repo();
  const empty = json(["goal", "new", "Watch deps", "--title", "Deps", "--perpetual"], dir);
  assert.match(run(["goal", "show", empty.id], dir).out, /\(none yet: bh goal milestone <id> add\)/);
  assert.deepEqual(json(["goal", "show", empty.id], dir).goal.milestones, []);
  const legacy = T.newTask(dir, { request: "Legacy", title: "Legacy" });
  T.updateTask(dir, legacy.id, (t) => Object.assign(t, { mode: "goal", goal: { status: "running", iteration: 1, criteria: [] } }));
  const skipped = json(["goal", "milestone", legacy.id, "skip", "1", "--reason", "superseded"], dir);
  assert.deepEqual([skipped.n, skipped.status], [1, "skipped"]);
  T.updateTask(dir, empty.id, (t) => Object.assign(t, { stage: "sleeping", goal: { ...t.goal, state: "sleeping" } }));
  assert.equal(run(["goal", "wake", empty.id], dir).code, 0);
  assert.deepEqual([T.loadTask(dir, empty.id).goal.state, T.loadTask(dir, empty.id).stage], ["running", "running"]);
});

test("bh gate --milestone allows independent QA PASS on intermediate milestones of a verified Goal, while enforcing scope and final-milestone contract", () => {
  const dir = repo();
  const aux = mkdtempSync(join(tmp, "aux-"));
  const criteriaFile = join(aux, "criteria.md");
  writeFileSync(criteriaFile, "### Done criteria\n- [command] `node -e \"process.exit(0)\"`\n");
  const goal = twoMilestones(dir, ["--verify-criteria", criteriaFile]);
  const head = commitIn(goal.git.path, "outline.md", "# Outline\n");
  T.updateTask(dir, goal.id, (t) => Object.assign(t, { qa: { risk: "high" } }));
  T.recordCheck(dir, goal.id, { at: new Date().toISOString(), command: "bh check", head, diff: cleanHash(head), exit: 0 });
  const report = join(aux, "qa.md");
  writeFileSync(report, "Milestone 1 looks good.\n");
  const qaEnv = { BH_AGENT: "qa-review", BH_ROLE: "review" };
  const leadEnv = { BH_ROLE: "sub", BH_THREAD: goal.id };

  // Whole-Goal PASS gate (without --milestone) still fails on missing frozen-contract receipts.
  assert.match(run(["gate", goal.id, "--verdict", "PASS", "--file", report, "whole goal"], dir, qaEnv).err, /fresh PASS receipts/);
  // Non-QA agent with --milestone is still refused.
  assert.match(run(["gate", goal.id, "--milestone", "1", "--verdict", "PASS", "--file", report, "dev forged"], dir, { BH_AGENT: "dev" }).err, /independent QA/);
  // Independent QA PASS on intermediate milestone 1 succeeds while M2 is open, recording milestone: 1.
  const gated = run(["gate", goal.id, "--milestone", "1", "--verdict", "PASS", "--file", report, "m1 good", "--json"], dir, qaEnv);
  assert.equal(gated.code, 0, gated.err);
  assert.equal(JSON.parse(gated.out).milestone, 1);
  assert.equal(T.loadTask(dir, goal.id).gates.at(-1).milestone, 1);

  // Gate scoped to milestone 1 is refused by milestone 2 ready and by whole-thread resolve.
  const ready2 = run(["goal", "milestone", goal.id, "ready", "2", "--summary-file", "-", "--json"], goal.git.path, leadEnv, SUMMARY);
  assert.equal(ready2.code, 1);
  assert.ok(JSON.parse(ready2.out).failures.some((f) => /for milestone 1, not milestone 2/.test(f)));
  const resolved = run(["task", "resolve", goal.id, "--summary-file", "-", "--json"], goal.git.path, leadEnv, SUMMARY);
  assert.equal(resolved.code, 1);
  assert.ok(JSON.parse(resolved.out).failures.some((f) => /scoped to milestone 1, not the whole thread/.test(f)));

  // Milestone 1 ready succeeds with the milestone-1 PASS gate; shipping M1 makes M2 the final remaining open milestone.
  const ready1 = run(["goal", "milestone", goal.id, "ready", "1", "--summary-file", "-", "--json"], goal.git.path, leadEnv, SUMMARY);
  assert.equal(ready1.code, 0, ready1.out + ready1.err);
  assert.equal(JSON.parse(ready1.out).resolved, true);
  const shipped = SHIP.shipThread(dir, goal.id, { hc: fakeHc().hc, runCheck: green, push: false });
  assert.deepEqual([shipped.ok, shipped.milestone, shipped.resolved], [true, 1, false]);

  // Final remaining milestone of a finite Goal still enforces the frozen contract.
  assert.match(run(["gate", goal.id, "--milestone", "2", "--verdict", "PASS", "--file", report, "m2 pass"], dir, qaEnv).err, /fresh PASS receipts/);
  // Gating an already-shipped milestone is refused.
  assert.match(run(["gate", goal.id, "--milestone", "1", "--verdict", "PASS", "--file", report, "m1 again"], dir, qaEnv).err, /cannot gate a shipped milestone/);
});

test("milestone-scoped QA PASS gate cannot satisfy whole-Goal [qa] criteria in verifyGoal or unlock assertGoalDone", () => {
  const dir = repo();
  const aux = mkdtempSync(join(tmp, "aux-"));
  const criteriaFile = join(aux, "criteria.md");
  writeFileSync(criteriaFile, "### Done criteria\n- [file] outline.md exists\n- [qa] Whole Goal is complete\n");
  const goal = twoMilestones(dir, ["--verify-criteria", criteriaFile]);
  commitIn(goal.git.path, "outline.md", "# Outline\n");
  const report = join(aux, "qa.md");
  writeFileSync(report, "Milestone 1 outline review passed.\n");
  const qaEnv = { BH_AGENT: "qa-review", BH_ROLE: "review" };

  const gated = run(["gate", goal.id, "--milestone", "1", "--verdict", "PASS", "--file", report, "m1 ok", "--json"], dir, qaEnv);
  assert.equal(gated.code, 0, gated.err);

  const res = G.verifyGoal(dir, goal.id);
  assert.notEqual(res.verdict, "PASS");
  const qaCriterion = res.criteria.find((c) => c.kind === "qa");
  assert.ok(qaCriterion, "expected a [qa] criterion result");
  assert.equal(qaCriterion.ok, false);
  assert.notEqual(res.goal.status, "reached");
  assert.equal(G.assertGoalDone(dir, T.loadTask(dir, goal.id)).ok, false);
});

test("skipping the remaining milestone after gating M1 still enforces frozen-contract PASS receipts on ready", () => {
  const dir = repo();
  const aux = mkdtempSync(join(tmp, "aux-"));
  const criteriaFile = join(aux, "criteria.md");
  writeFileSync(criteriaFile, "### Done criteria\n- [file] never-created.txt exists\n");
  const goal = twoMilestones(dir, ["--verify-criteria", criteriaFile]);
  const head = commitIn(goal.git.path, "outline.md", "# Outline\n");
  T.updateTask(dir, goal.id, (t) => Object.assign(t, { qa: { risk: "high" } }));
  T.recordCheck(dir, goal.id, { at: new Date().toISOString(), command: "bh check", head, diff: cleanHash(head), exit: 0 });
  const report = join(aux, "qa.md");
  writeFileSync(report, "Milestone 1 looks good.\n");
  const qaEnv = { BH_AGENT: "qa-review", BH_ROLE: "review" };
  const leadEnv = { BH_ROLE: "sub", BH_THREAD: goal.id };

  const gated = run(["gate", goal.id, "--milestone", "1", "--verdict", "PASS", "--file", report, "m1 ok", "--json"], dir, qaEnv);
  assert.equal(gated.code, 0, gated.err);

  const skipped = run(["goal", "milestone", goal.id, "skip", "2", "--reason", "not needed"], dir);
  assert.equal(skipped.code, 0, skipped.err);

  const ready1 = run(["goal", "milestone", goal.id, "ready", "1", "--summary-file", "-", "--json"], goal.git.path, leadEnv, SUMMARY);
  assert.equal(ready1.code, 1);
  assert.ok(JSON.parse(ready1.out).failures.some((f) => /fresh PASS receipts/.test(f)), ready1.out);
});

test("bh gate --milestone validates flags and allows perpetual verified Goals on their sole milestone", () => {
  const dir = repo();
  const aux = mkdtempSync(join(tmp, "aux-"));
  const report = join(aux, "qa.md");
  writeFileSync(report, "QA review.\n");
  const qaEnv = { BH_AGENT: "qa-review", BH_ROLE: "review" };

  // Non-Goal plain task fails with /not a Goal/.
  const plain = T.newTask(dir, { request: "Plain task", title: "Plain" });
  const plainRes = run(["gate", plain.id, "--milestone", "1", "--verdict", "PASS", "--file", report, "plain"], dir, qaEnv);
  assert.notEqual(plainRes.code, 0);
  assert.match(plainRes.err, /not a Goal/);

  // Perpetual verified Goal with 1 milestone allows --milestone 1 --verdict PASS and validates bad flags.
  const criteriaFile = join(aux, "criteria.md");
  writeFileSync(criteriaFile, "### Done criteria\n- [file] never-created.txt exists\n");
  const perp = json(["goal", "new", "Keep docs tidy", "--title", "Perp", "--perpetual", "--milestone", "Pass 1 :: tidy docs", "--verify-criteria", criteriaFile], dir);
  commitIn(perp.git.path, "outline.md", "# Outline\n");

  const dup = run(["gate", perp.id, "--milestone", "1", "--milestone", "2", "--verdict", "PASS", "--file", report, "dup"], dir, qaEnv);
  assert.notEqual(dup.code, 0);
  assert.match(dup.err, /at most one/);

  const zero = run(["gate", perp.id, "--milestone", "0", "--verdict", "PASS", "--file", report, "zero"], dir, qaEnv);
  assert.notEqual(zero.code, 0);
  assert.match(zero.err, /positive integer/);

  const bare = run(["gate", perp.id, "--verdict", "PASS", "--file", report, "bare", "--milestone"], dir, qaEnv);
  assert.notEqual(bare.code, 0);
  assert.match(bare.err, /positive integer/);

  const ok = run(["gate", perp.id, "--milestone", "1", "--verdict", "PASS", "--file", report, "perpetual m1", "--json"], dir, qaEnv);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(JSON.parse(ok.out).milestone, 1);
});
