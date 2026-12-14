// Reports and task state: `bh report` records a child's report on the task (not only as a
// message), `bh inbox` lists the ones addressed to an agent, and `bh task show` stays small as
// the board grows.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-report-"));
const APP = join(tmp, "app");
const PROJECT = join(tmp, "project");
mkdirSync(PROJECT, { recursive: true });
process.env.BH_APP_HOME = APP;
process.env.XDG_CONFIG_HOME = join(tmp, "xdg");

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));

/** Runs bh in the project as the chat does, with these agent variables. */
const run = (args, env = {}) => {
  const r = spawnSync(process.execPath, [BH, ...args], { cwd: PROJECT, encoding: "utf8", env: { ...process.env, BH_APP_HOME: APP, XDG_CONFIG_HOME: join(tmp, "xdg"), HC_TERMINAL_ID: "", BH_AGENT: "", BH_PARENT: "", BH_LEAD: "", ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("bh report: the board entry, the step's report, and the clock stopped", async () => {
  const T = await lib("lib/tasks.mjs");
  const task = T.newTask(PROJECT, { request: "Report it", steps: ["Build it", "Test it"] });
  assert.equal(run(["task", "step", task.id, "1", "start"], { BH_AGENT: "dev" }).code, 0);
  await wait(120);
  const file = `.bot-herdr/tasks/${task.id}/reports/dev.md`;
  const r = run(["report", task.id, "--step", "1", "--file", file, "done: built it"], { BH_AGENT: "dev" });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^Reported step 1: done: built it$/m);
  const entry = T.board(PROJECT, task.id, { kinds: ["done"] }).at(-1);
  assert.deepEqual([entry.kind, entry.step, entry.file, entry.from, entry.to], ["done", 1, file, "dev", null]);
  const step = T.loadTask(PROJECT, task.id).steps[0];
  assert.equal(step.status, "active");
  assert.equal(step.started, null);
  assert.ok(step.workedMs >= 100, `workedMs ${step.workedMs}`);
  assert.deepEqual([step.report.file, step.report.summary, step.report.from], [file, "done: built it", "dev"]);
  assert.match(run(["task", "show", task.id]).out, new RegExp(`report: ${file} — done: built it \\(dev\\)`));
  // The Orchestrator marking it done adds no more time.
  await wait(120);
  run(["task", "step", task.id, "1", "done"], { BH_AGENT: "orchestrator" });
  assert.equal(T.loadTask(PROJECT, task.id).steps[0].workedMs, step.workedMs);
});

test("bh inbox: unread once, --peek keeps it unread, and another agent's report is not mine", async () => {
  const T = await lib("lib/tasks.mjs");
  const t = T.newTask(PROJECT, { request: "Inbox", steps: ["One"] });
  const report = (summary, from, to, n) => T.report(PROJECT, t.id, { step: 1, file: `.bot-herdr/tasks/${t.id}/reports/${from}-${n}.md`, summary, from, to });
  report("for qa", "dev", "qa", 1);
  report("for dev", "qa", "dev", 2);
  report("for nobody", "qa", null, 3);
  const peek = run(["inbox", "--task", t.id, "--peek"], { BH_AGENT: "dev" });
  assert.match(peek.out, /#2 step 1 qa: for dev — \S+qa-2\.md/);
  assert.doesNotMatch(peek.out, /for qa|for nobody/);
  assert.match(run(["inbox", "--task", t.id], { BH_AGENT: "dev" }).out, /#2 step 1 qa: for dev/);
  assert.equal(run(["inbox", "--task", t.id], { BH_AGENT: "dev" }).out.trim(), "No new reports.");
  // The lead gets the ones addressed to nobody; the ones for another agent stay theirs.
  const lead = run(["inbox", "--task", t.id], { BH_AGENT: "boss", BH_LEAD: "1" });
  assert.match(lead.out, /#3 step 1 qa: for nobody/);
  assert.doesNotMatch(lead.out, /#2 /);
});

test("bh task show: counts by kind, the last five entries, --board all of them", async () => {
  const T = await lib("lib/tasks.mjs");
  const t = T.newTask(PROJECT, { request: "Board", steps: ["One"] });
  for (let i = 1; i <= 7; i++) T.post(PROJECT, t.id, { kind: i === 1 ? "contract" : "note", text: `entry ${i}`, from: "dev" });
  const shown = run(["task", "show", t.id]);
  assert.match(shown.out, /board: 1 contract, 6 note/);
  assert.equal([...shown.out.matchAll(/^\d+\. \[(?:contract|note)\]/gm)].length, 5);
  assert.match(shown.out, /7\. \[note\] dev: entry 7/);
  assert.doesNotMatch(shown.out, /entry 2$/m);
  const all = run(["task", "show", t.id, "--board"]);
  assert.equal([...all.out.matchAll(/^\d+\. \[(?:contract|note)\]/gm)].length, 7);
});

test("bh brief: the panel brief names the plan and a concrete report file", async () => {
  const P = await lib("lib/plans.mjs");
  mkdirSync(join(APP, "data", "bot-herdr"), { recursive: true });
  writeFileSync(join(APP, "data", "bot-herdr", "agents.json"), JSON.stringify({ agents: [{ role: "dev", harness: "claude", model: "", effort: "" }], known: [] }));
  const plan = P.newPlan(PROJECT, { idea: "Dark mode" });
  const r = run(["brief", "dev", "--mode", "panel", "--plan", plan.id]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`The plan is \`${plan.id}\``));
  assert.match(r.out, /\.bot-herdr\/reports\/dev\.md/);
});

// ── Explicit, receipted, idempotent reports ────────────────────────────────────────────────

const gitIn = (dir, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" }).stdout;

/** A committed repo, its tree's hash as bh check computes it on a clean tree, and a run in it. */
function repoProject() {
  const dir = mkdtempSync(join(tmp, "repo-"));
  gitIn(dir, "init", "-q");
  writeFileSync(join(dir, "a.mjs"), "export const a = 1;\n");
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-q", "-m", "init");
  const head = gitIn(dir, "rev-parse", "HEAD").trim();
  const hash = createHash("sha1").update(`${head}\n`).digest("hex");
  const runIn = (args, env = {}) => {
    const r = spawnSync(process.execPath, [BH, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, BH_APP_HOME: APP, XDG_CONFIG_HOME: join(tmp, "xdg"), HC_TERMINAL_ID: "", BH_AGENT: "", BH_PARENT: "", BH_LEAD: "", BH_ROLE: "", BH_STEP: "", ...env } });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { dir, head, hash, runIn };
}

const receipt = (head, diff, extra = {}) => ({ at: new Date().toISOString(), from: "dev", step: 1, command: "bh check", head, diff, ran: { lint: 1, typecheck: 0, tests: 2 }, fallback: "npm test", exit: 0, outcome: "pass", timedOut: false, ...extra });

test("bh report --status: each status is kept on the entry and the step; another is refused", async () => {
  const T = await lib("lib/tasks.mjs");
  const t = T.newTask(PROJECT, { request: "Statuses", steps: ["One"] });
  for (const status of ["done", "partial", "blocked", "unknown"]) {
    const r = run(["report", t.id, "--step", "1", "--status", status.toUpperCase(), "--file", `r-${status}.md`, `${status} it`, "--json"], { BH_AGENT: "dev" });
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.out).status, status);
    assert.equal(T.loadTask(PROJECT, t.id).steps[0].report.status, status);
  }
  const bad = run(["report", t.id, "--step", "1", "--status", "finished", "--file", "r.md", "nope"], { BH_AGENT: "dev" });
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /done, partial, blocked, unknown/);
  assert.throws(() => T.report(PROJECT, t.id, { file: "x.md", summary: "x", status: "finished" }), /A report status is one of: done, partial, blocked, unknown\./);
});

test("bh report done: flagged without a passing receipt on this tree, never refused", async () => {
  const T = await lib("lib/tasks.mjs");
  const { dir, head, hash, runIn } = repoProject();
  const flags = (id) => T.board(dir, id, { kinds: ["flag"] });
  const reportOn = (receipts, status = "done") => {
    const t = T.newTask(dir, { request: "Flag", steps: ["One"] });
    for (const r of receipts) T.recordCheck(dir, t.id, r);
    const r = runIn(["report", t.id, "--step", "1", "--status", status, "--file", "r.md", "finished it"], { BH_AGENT: "dev" });
    assert.equal(r.code, 0, r.err);
    return t.id;
  };
  assert.match(flags(reportOn([]))[0].text, /no check receipt recorded/);
  assert.match(flags(reportOn([receipt(head, hash, { exit: 1, outcome: "fail" })]))[0].text, /latest check failed \(exit 1\)/);
  assert.match(flags(reportOn([receipt(head, hash, { exit: 124, outcome: "unknown", timedOut: true })]))[0].text, /timed out/);
  assert.match(flags(reportOn([receipt(head, "another-tree")]))[0].text, /latest check ran on another tree/);
  const good = reportOn([receipt(head, hash)]);
  assert.equal(flags(good).length, 0);
  assert.deepEqual(T.board(dir, good, { kinds: ["done"] })[0].receipt, { at: T.checks(dir, good)[0].at, exit: 0, outcome: "pass", timedOut: false, head, diff: hash });
  for (const status of ["partial", "blocked", "unknown"]) assert.equal(flags(reportOn([], status)).length, 0, status);
});

test("bh report twice with the same arguments is the same entry: no duplicate report or flag", async () => {
  const T = await lib("lib/tasks.mjs");
  const { dir, runIn } = repoProject();
  const t = T.newTask(dir, { request: "Twice", steps: ["One"] });
  const once = () => JSON.parse(runIn(["report", t.id, "--step", "1", "--file", "r.md", "same thing", "--json"], { BH_AGENT: "dev" }).out);
  const first = once();
  const reportAt = T.loadTask(dir, t.id).steps[0].report.at;
  const second = once();
  assert.equal(second.n, first.n);
  assert.equal(T.board(dir, t.id, { kinds: ["done"] }).length, 1);
  assert.equal(T.board(dir, t.id, { kinds: ["flag"] }).length, 1);
  assert.equal(T.loadTask(dir, t.id).steps[0].report.at, reportAt);
});

test("a review's Verification claims mark the commands no passing receipt on this tree backs", async () => {
  const T = await lib("lib/tasks.mjs");
  const { dir, head, hash, runIn } = repoProject();
  mkdirSync(join(APP, "data", "bot-herdr"), { recursive: true });
  writeFileSync(join(APP, "data", "bot-herdr", "agents.json"), JSON.stringify({ agents: [{ role: "qa", harness: "claude", model: "", effort: "" }], known: [] }));
  const t = T.newTask(dir, { request: "Claims", steps: ["One"] });
  const file = `.bot-herdr/tasks/${t.id}/reports/dev.md`;
  mkdirSync(join(dir, `.bot-herdr/tasks/${t.id}/reports`), { recursive: true });
  writeFileSync(join(dir, file), "## Summary\nDid it.\n\n## Verification\n- bh check — pass\n- npm run e2e — pass\n");
  T.report(dir, t.id, { step: 1, file, summary: "did it", from: "dev" });
  T.recordCheck(dir, t.id, receipt(head, hash));
  const log = join(tmp, "hc-review.log");
  const stand = join(tmp, "hc-review.mjs");
  writeFileSync(stand, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
  const r = runIn(["spawn", "qa", "--review", "--task", t.id, "--name", "qa-claims", "review it"], { BH_HC: stand });
  assert.equal(r.code, 0, r.err);
  const message = JSON.parse(readFileSync(log, "utf8").split("\n").filter(Boolean).at(-1)).at(-1);
  assert.match(message, /### Verification claims/);
  assert.match(message, /- npm run e2e — pass \[unreceipted\]/);
  assert.match(message, /- bh check — pass$/m);
});

test("bh report from an already-stopped child or closed task saves to board with lateStopped: true, notifiedParent: false", async () => {
  const T = await lib("lib/tasks.mjs");
  const { dir, runIn } = repoProject();

  // Case 1: child already merged/dropped/done
  for (const state of ["merged", "dropped", "done"]) {
    const t = T.newTask(dir, { request: `Stopped ${state}`, steps: ["One"] });
    T.updateTask(dir, t.id, (rec) => {
      rec.children = [{ name: `dev-${state}`, agent: "Dev", step: 1, state, address: `t-${state}` }];
    });
    const r = runIn(["report", t.id, "--step", "1", "--file", `r-${state}.md`, `late from ${state}`, "--json"], { BH_AGENT: `dev-${state}`, BH_PARENT: "t0" });
    assert.equal(r.code, 0, r.err);
    const out = JSON.parse(r.out);
    assert.equal(out.lateStopped, true, state);
    assert.equal(out.notifiedParent, false, state);
    assert.equal(T.board(dir, t.id, { kinds: ["done"] }).some((e) => e.from === `dev-${state}` && e.text === `late from ${state}`), true);
  }

  // Case 2: task already done or archived
  const doneTask = T.newTask(dir, { request: "Done task", steps: ["One"] });
  T.updateTask(dir, doneTask.id, (rec) => {
    rec.children = [{ name: "dev-late-done", agent: "Dev", step: 1, state: "open", address: "t-ld" }];
    T.setStatus(rec, "done");
  });
  const rDone = runIn(["report", doneTask.id, "--step", "1", "--file", "r-done.md", "late on done task", "--json"], { BH_AGENT: "dev-late-done", BH_PARENT: "t0" });
  assert.equal(rDone.code, 0, rDone.err);
  const doneOut = JSON.parse(rDone.out);
  assert.equal(doneOut.lateStopped, true);
  assert.equal(doneOut.notifiedParent, false);
  assert.equal(T.board(dir, doneTask.id, { kinds: ["done"] }).some((e) => e.text === "late on done task"), true);
});

test("bh report auto-records sourced+dated Fact proposals and leaves Standards, Decisions, and incomplete Facts for inbox", async () => {
  const T = await lib("lib/tasks.mjs");
  const K = await lib("lib/knowledge.mjs");
  const { dir, runIn } = repoProject();
  const task = T.newTask(dir, { request: "Auto-record facts", steps: ["One"] });
  const relFile = `.bot-herdr/tasks/${task.id}/reports/dev-api.md`;
  mkdirSync(join(dir, `.bot-herdr/tasks/${task.id}/reports`), { recursive: true });
  writeFileSync(join(dir, relFile), [
    "## Summary",
    "Added endpoints.",
    "",
    "## Knowledge Proposals",
    "- Endpoint rate limit is 60/min (source: src/api.mjs) [2026-12-14]",
    "- Facts: Webhook timeout is 10s (source: src/hooks.mjs) [2026-12-14]",
    "- Standards: Always validate webhook signatures (source: src/hooks.mjs) [2026-12-14]",
    "- Decisions: Use HMAC-SHA256 for webhooks (source: src/hooks.mjs) [2026-12-14]",
    "- Unsourced fact with date [2026-12-14]",
    "- Undated fact with source (source: src/api.mjs)",
    "",
  ].join("\n"));

  const r = runIn(["report", task.id, "--step", "1", "--file", relFile, "done: added endpoints"], { BH_AGENT: "dev-api" });
  assert.equal(r.code, 0, r.err);

  const devKnowledge = K.read(dir, "dev");
  assert.match(devKnowledge, /Endpoint rate limit is 60\/min \(source: src\/api\.mjs\) \[2026-12-14\]/);
  assert.match(devKnowledge, /Webhook timeout is 10s \(source: src\/hooks\.mjs\) \[2026-12-14\]/);
  assert.doesNotMatch(devKnowledge, /Always validate webhook signatures/);
  assert.doesNotMatch(devKnowledge, /Use HMAC-SHA256 for webhooks/);
  assert.doesNotMatch(devKnowledge, /Unsourced fact with date/);
  assert.doesNotMatch(devKnowledge, /Undated fact with source/);

  // Remaining non-Fact / incomplete proposals stay visible in `bh knowledge inbox`, while auto-recorded ones do not.
  const inbox = runIn(["knowledge", "inbox", "--task", task.id]);
  assert.equal(inbox.code, 0, inbox.err);
  assert.doesNotMatch(inbox.out, /Endpoint rate limit is 60\/min/);
  assert.doesNotMatch(inbox.out, /Webhook timeout is 10s/);
  assert.match(inbox.out, /Standards: Always validate webhook signatures/);
  assert.match(inbox.out, /Decisions: Use HMAC-SHA256 for webhooks/);
  assert.match(inbox.out, /Unsourced fact with date/);
  assert.match(inbox.out, /Undated fact with source/);
});

test("bh report and bh knowledge inbox read reports across main checkout and task git worktree", async () => {
  const T = await lib("lib/tasks.mjs");
  const K = await lib("lib/knowledge.mjs");
  const { dir } = repoProject();
  const task = T.newTask(dir, { request: "Worktree reports", steps: ["Main report", "Worktree report"] });
  const wtDir = join(dir, ".bot-herdr", "worktrees", task.id);
  mkdirSync(join(dir, ".bot-herdr", "worktrees"), { recursive: true });
  gitIn(dir, "worktree", "add", "-q", "-b", `wt-${task.id}`, wtDir);
  T.updateTask(dir, task.id, (rec) => {
    rec.git = { mode: "worktree", branch: `wt-${task.id}`, path: wtDir };
  });
  const runAt = (cwd, args, env = {}) => {
    const r = spawnSync(process.execPath, [BH, ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, BH_APP_HOME: APP, XDG_CONFIG_HOME: join(tmp, "xdg"), HC_TERMINAL_ID: "", BH_AGENT: "", BH_PARENT: "", BH_LEAD: "", BH_ROLE: "", BH_STEP: "", ...env },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };

  // Case A: report saved in main checkout, bh report + bh knowledge inbox invoked from worktree.
  const mainReport = `.bot-herdr/tasks/${task.id}/reports/dev-main.md`;
  mkdirSync(join(dir, `.bot-herdr/tasks/${task.id}/reports`), { recursive: true });
  writeFileSync(join(dir, mainReport), [
    "## Summary",
    "Finished step 1.",
    "",
    "## Knowledge Proposals",
    "- Main report fact auto-records from worktree (source: core.mjs) [2026-12-14]",
    "- Unsourced main report proposal stays in inbox",
    "",
  ].join("\n"));
  const repA = runAt(wtDir, ["report", task.id, "--step", "1", "--file", mainReport, "done: step 1"], { BH_AGENT: "dev-wt" });
  assert.equal(repA.code, 0, repA.err);
  const devMdA = K.read(dir, "dev");
  assert.match(devMdA, /Main report fact auto-records from worktree \(source: core\.mjs\) \[2026-12-14\]/);
  assert.doesNotMatch(devMdA, /Unsourced main report proposal stays in inbox/);
  const inboxFromWt = runAt(wtDir, ["knowledge", "inbox", "--task", task.id]);
  assert.equal(inboxFromWt.code, 0, inboxFromWt.err);
  assert.match(inboxFromWt.out, /Unsourced main report proposal stays in inbox/);
  assert.doesNotMatch(inboxFromWt.out, /Main report fact auto-records from worktree/);

  // Case B: report saved inside worktree, bh knowledge inbox invoked from main checkout.
  const wtReport = `.bot-herdr/tasks/${task.id}/reports/dev-wt-only.md`;
  mkdirSync(join(wtDir, `.bot-herdr/tasks/${task.id}/reports`), { recursive: true });
  writeFileSync(join(wtDir, wtReport), [
    "## Summary",
    "Finished step 2.",
    "",
    "## Knowledge Proposals",
    "- Worktree report fact auto-records too (source: tasks.mjs) [2026-12-14]",
    "- Unsourced worktree proposal is readable from main",
    "",
  ].join("\n"));
  const repB = runAt(wtDir, ["report", task.id, "--step", "2", "--file", wtReport, "done: step 2"], { BH_AGENT: "dev-wt" });
  assert.equal(repB.code, 0, repB.err);
  const devMdB = K.read(dir, "dev");
  assert.match(devMdB, /Worktree report fact auto-records too \(source: tasks\.mjs\) \[2026-12-14\]/);
  const inboxFromMain = runAt(dir, ["knowledge", "inbox", "--task", task.id]);
  assert.equal(inboxFromMain.code, 0, inboxFromMain.err);
  assert.match(inboxFromMain.out, /Unsourced worktree proposal is readable from main/);
  assert.doesNotMatch(inboxFromMain.out, /Worktree report fact auto-records too/);
});

test("bh report pairs task.uiShots beforeShot with --after-image and accepts repeatable --image", async () => {
  const T = await lib("lib/tasks.mjs");
  const M = await lib("lib/media.mjs");
  const pngA = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const pngB = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==", "base64");
  const beforePath = join(PROJECT, "rep-before.png");
  const afterPath = join(PROJECT, "rep-after.png");
  writeFileSync(beforePath, pngA);
  writeFileSync(afterPath, pngB);

  const t1 = T.newTask(PROJECT, { request: "Pair shots", steps: ["Style"] });
  const prev = M.preview(beforePath);
  T.updateTask(PROJECT, t1.id, (rec) => {
    rec.uiShots = { "design-pair": { file: beforePath, image: prev.image, at: new Date().toISOString() } };
  });
  const r1 = run(["report", t1.id, "--step", "1", "--file", "r-pair.md", "--after-image", "rep-after.png", "styled it"], { BH_AGENT: "design-pair" });
  assert.equal(r1.code, 0, r1.err);
  const note1 = T.board(PROJECT, t1.id, { kinds: ["note"] }).at(-1);
  assert.ok(note1);
  assert.deepEqual(note1.images.map((x) => x.label), ["Before", "After"]);

  const t2 = T.newTask(PROJECT, { request: "Direct images", steps: ["Draw"] });
  const r2 = run(["report", t2.id, "--step", "1", "--file", "r-img.md", "--image", "rep-before.png", "--image", "rep-after.png", "drew it"], { BH_AGENT: "design-direct" });
  assert.equal(r2.code, 0, r2.err);
  const note2 = T.board(PROJECT, t2.id, { kinds: ["note"] }).at(-1);
  assert.ok(note2);
  assert.deepEqual(note2.images.map((x) => x.label), ["Before", "After"]);
});
