// Phase 2b: Main's ship queue and `bh ship`. A resolved thread merges into main in an integration
// worktree, is checked there, fast-forwards main (with a rollback ref), pushes when a remote is
// set, and is cleaned up; a conflict or a failing check reopens it and wakes its lead instead.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-ship-"));
const APP = join(tmp, "app");
const DATA = join(APP, "data", "bot-herdr");
mkdirSync(DATA, { recursive: true });
process.env.BH_APP_HOME = APP;
writeFileSync(join(DATA, "config.json"), JSON.stringify({ agents: { access: "standard" }, classifier: { enabled: false } }));

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));
const SHIP = await lib("lib/ship.mjs");
const T = await lib("lib/tasks.mjs");
const convo = await lib("lib/convo.mjs");

const STAND = join(tmp, "fake-hc.mjs");
writeFileSync(STAND, 'if (process.argv[2] === "ls") process.stdout.write(JSON.stringify({ terminals: [] }));\n');
const CLEAN = { BH_TASK: "", BH_AGENT: "", BH_PARENT: "", BH_STEP: "", BH_ROLE: "", BH_THREAD: "", BH_SPAWN_DEPTH: "", HC_TERMINAL_ID: "" };
const run = (args, cwd, extra = {}) => {
  const r = spawnSync(process.execPath, [BH, ...args], { cwd, encoding: "utf8", timeout: 60000, env: { ...process.env, ...CLEAN, BH_APP_HOME: APP, BH_HC: STAND, ...extra } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
const gitOut = (cwd, ...args) => String(git(cwd, ...args).stdout ?? "").trim();

/** An hc stand-in in-process: records calls; `ls` lists `terminals`; `run` starts a lead at t-lead. */
function fakeHc(terminals = []) {
  const calls = [];
  const hc = (args) => {
    calls.push(args);
    if (args[0] === "ls") return { code: 0, out: JSON.stringify({ terminals }), err: "" };
    return { code: 0, out: args[0] === "run" ? "t-lead\n" : "", err: "" };
  };
  return { hc, calls };
}
const green = () => ({ exit: 0, out: "all good" });

function repo() {
  const dir = mkdtempSync(join(tmp, "proj-"));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "one\n");
  writeFileSync(join(dir, ".gitignore"), "/.bot-herdr/\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

/** A resolved thread in its own worktree: one commit changing a.txt, resolution.json on its tip, queued ready. */
function resolvedThread(dir, { title = "Change a", content = "two\n" } = {}) {
  const task = JSON.parse(run(["task", "new", title, "--worktree", "--json"], dir).out);
  const wt = task.git.path;
  writeFileSync(join(wt, "a.txt"), content);
  git(wt, "commit", "-qam", "change a");
  const head = gitOut(wt, "rev-parse", "HEAD");
  T.updateTask(dir, task.id, (t) => T.setStatus(t, "resolved"));
  writeFileSync(join(dir, ".bot-herdr", "tasks", task.id, "resolution.json"), JSON.stringify({ thread: task.id, head, branch: task.git.branch, noGit: false }));
  SHIP.enqueueShip(dir, { thread: task.id });
  return { id: task.id, wt, branch: task.git.branch, head };
}

const queueOf = (dir, id) => SHIP.readShipQueue(dir).findLast((x) => x.thread === id);

test("a --no-git thread ships without git: shipped, done, its lead stopped, and Main's conversation says so", () => {
  const dir = mkdtempSync(join(tmp, "plain-"));
  const task = JSON.parse(run(["task", "new", "Write notes", "--no-git", "--json"], dir).out);
  writeFileSync(join(dir, ".bot-herdr", "tasks", task.id, "resolution.json"), JSON.stringify({ thread: task.id, head: null, noGit: true }));
  SHIP.enqueueShip(dir, { thread: task.id });
  const { hc, calls } = fakeHc([{ address: "t-lead", name: "lead", state: "running", labels: { "bot-herdr.thread": task.id, "bot-herdr.role": "sub" } }]);
  const r = SHIP.shipThread(dir, task.id, { hc });
  assert.deepEqual(r, { ok: true, state: "shipped", noGit: true });
  assert.equal(queueOf(dir, task.id).state, "shipped");
  assert.equal(T.loadTask(dir, task.id).status, "done");
  assert.ok(calls.some((a) => a[0] === "kill" && a[1] === "t-lead") && calls.some((a) => a[0] === "rm" && a[1] === "t-lead"));
  const said = convo.readTurns(dir, "main").at(-1);
  assert.equal(said.text, "Shipped Write notes. Cost: $0.00.");
  assert.equal(said.role, "system");
  assert.equal(said.ref, task.id);
});

test("a git thread ships: main fast-forwards to a --no-ff merge, a rollback ref is kept, the branch and worktrees go", () => {
  const dir = repo();
  const t = resolvedThread(dir);
  const { hc } = fakeHc();
  const r = SHIP.shipThread(dir, t.id, { hc, runCheck: green, push: false });
  assert.equal(r.ok, true, r.reason);
  assert.equal(gitOut(dir, "rev-parse", "main"), r.head);
  assert.equal(gitOut(dir, "rev-list", "--parents", "-n", "1", "HEAD").split(" ").length, 3, "a merge commit");
  assert.match(gitOut(dir, "log", "-1", "--format=%s"), new RegExp(`Ship Change a \\(${t.id}\\)`));
  assert.match(readFileSync(join(dir, "a.txt"), "utf8"), /^two\r?\n$/);
  assert.equal(gitOut(dir, "rev-parse", `refs/bot-herdr/shipped/${t.id}`), r.head);
  assert.equal(gitOut(dir, "branch", "--list", t.branch), "", "the thread branch is deleted");
  assert.equal(existsSync(t.wt), false);
  assert.equal(existsSync(join(dir, ".bot-herdr", "worktrees", `ship-${t.id}`)), false);
  assert.deepEqual(r.stat, { files: 1, added: 1, removed: 1 });
  assert.equal(queueOf(dir, t.id).state, "shipped");
  assert.equal(T.loadTask(dir, t.id).status, "done");
  assert.equal(convo.readTurns(dir, "main").at(-1).text, "Shipped Change a: 1 files, +1 −1. Checked: post-merge check pass. Cost: $0.00.");
  const events = join(DATA, "events", SHIP.projectHash(dir));
  const event = JSON.parse(readFileSync(join(events, readdirSync(events).find((f) => f.endsWith("-git-push.json"))), "utf8"));
  assert.deepEqual([event.kind, event.branch, event.head, event.thread], ["git-push", "main", r.head, t.id]);
});

test("a merge conflict reopens the thread: main untouched, a blocker naming the files, and the lead woken", () => {
  const dir = repo();
  const t = resolvedThread(dir);
  writeFileSync(join(dir, "a.txt"), "three\n");
  git(dir, "commit", "-qam", "main moved");
  const before = gitOut(dir, "rev-parse", "main");
  const { hc, calls } = fakeHc();
  const r = SHIP.shipThread(dir, t.id, { hc, runCheck: green, push: false });
  assert.equal(r.state, "reopened");
  assert.match(r.reason, /merge conflicts .*a\.txt/);
  assert.equal(gitOut(dir, "rev-parse", "main"), before);
  assert.equal(existsSync(join(dir, ".bot-herdr", "worktrees", `ship-${t.id}`)), false);
  assert.equal(queueOf(dir, t.id).state, "reopened");
  assert.equal(T.loadTask(dir, t.id).status, "active");
  assert.match(T.board(dir, t.id, { kinds: ["blocker"] }).at(-1).text, /a\.txt/);
  assert.ok(calls.some((a) => a[0] === "run"), "a gone lead is started again from a handover");
  assert.ok(gitOut(dir, "branch", "--list", t.branch), "the thread branch stays for the fix");
});

test("a failing post-merge check reopens the thread with the check's last lines on its board", () => {
  const dir = repo();
  const t = resolvedThread(dir);
  const out = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n");
  const r = SHIP.shipThread(dir, t.id, { hc: fakeHc().hc, runCheck: () => ({ exit: 1, out }), push: false });
  assert.equal(r.state, "reopened");
  const blocker = T.board(dir, t.id, { kinds: ["blocker"] }).at(-1).text;
  assert.match(blocker, /line 60/);
  assert.doesNotMatch(blocker, /line 20\n/);
  assert.equal(gitOut(dir, "rev-parse", "main"), gitOut(dir, "rev-parse", "HEAD"));
  assert.notEqual(gitOut(dir, "rev-parse", "main"), t.head);
});

test("a failing post-merge check keeps its raw log in the main store and hands the digest to the reopened thread", () => {
  const dir = repo();
  const t = resolvedThread(dir);
  const out = ["✖ ships cleanly (2ms)", "  AssertionError [ERR_ASSERTION]: boom", ...Array.from({ length: 80 }, (_, i) => `noise ${i}`)].join("\n");
  const r = SHIP.shipThread(dir, t.id, { hc: fakeHc().hc, runCheck: () => ({ exit: 1, out }), push: false });
  assert.equal(r.state, "reopened");
  assert.equal(existsSync(join(dir, ".bot-herdr", "worktrees", `ship-${t.id}`)), false);
  const logs = readdirSync(join(dir, ".bot-herdr", "logs")).filter((f) => f.endsWith(`ship-${t.id}.log`));
  assert.equal(logs.length, 1);
  assert.equal(readFileSync(join(dir, ".bot-herdr", "logs", logs[0]), "utf8"), out);
  const blocker = T.board(dir, t.id, { kinds: ["blocker"] }).at(-1).text;
  assert.match(blocker, /- ships cleanly/);
  assert.match(blocker, new RegExp(`Full log: \\.bot-herdr/logs/${logs[0]}`));
  assert.doesNotMatch(blocker, /noise 79/);
});

test("a stale resolution or a dirty main checkout fails cleanly and keeps the thread", () => {
  const dir = repo();
  const t = resolvedThread(dir);
  writeFileSync(join(t.wt, "a.txt"), "later\n");
  git(t.wt, "commit", "-qam", "after resolve");
  const stale = SHIP.shipThread(dir, t.id, { hc: fakeHc().hc, runCheck: green, push: false });
  assert.equal(stale.state, "failed");
  assert.match(stale.reason, /not the resolved/);
  assert.equal(queueOf(dir, t.id).state, "failed");
  const d2 = repo();
  const t2 = resolvedThread(d2);
  writeFileSync(join(d2, "a.txt"), "uncommitted\n");
  const dirty = SHIP.shipThread(d2, t2.id, { hc: fakeHc().hc, runCheck: green, push: false });
  assert.equal(dirty.state, "failed");
  assert.match(dirty.reason, /main checkout is dirty/);
  assert.ok(gitOut(d2, "branch", "--list", t2.branch));
  assert.equal(existsSync(join(d2, ".bot-herdr", "worktrees", `ship-${t2.id}`)), false);
});

test("with a remote, ship pushes main; a remote that moved ahead fails it before merging", () => {
  const remote = mkdtempSync(join(tmp, "remote-"));
  git(remote, "init", "-q", "--bare", "-b", "main");
  const dir = repo();
  git(dir, "remote", "add", "origin", remote);
  git(dir, "push", "-q", "origin", "main");
  const t = resolvedThread(dir);
  const r = SHIP.shipThread(dir, t.id, { hc: fakeHc().hc, runCheck: green, push: true });
  assert.equal(r.ok, true, r.reason);
  assert.equal(gitOut(remote, "rev-parse", "main"), r.head);
  // Someone else pushes: local main is now behind origin/main.
  const other = mkdtempSync(join(tmp, "clone-"));
  git(tmp, "clone", "-q", remote, other);
  writeFileSync(join(other, "b.txt"), "b\n");
  git(other, "add", "-A");
  git(other, "commit", "-qm", "elsewhere");
  git(other, "push", "-q", "origin", "main");
  const t2 = resolvedThread(dir, { title: "Change again", content: "four\n" });
  const behind = SHIP.shipThread(dir, t2.id, { hc: fakeHc().hc, runCheck: green, push: true });
  assert.equal(behind.state, "failed");
  assert.match(behind.reason, /behind origin\/main/);
  assert.equal(gitOut(dir, "rev-parse", "main"), r.head);
});

test("a failed push keeps the local merge, rollback ref and thread branch, stops the lead, and marks the entry failed", () => {
  const remote = mkdtempSync(join(tmp, "remote-"));
  git(remote, "init", "-q", "--bare", "-b", "main");
  const dir = repo();
  git(dir, "remote", "add", "origin", remote);
  git(dir, "push", "-q", "origin", "main");
  writeFileSync(join(remote, "hooks", "pre-receive"), "#!/bin/sh\necho refused >&2\nexit 1\n", { mode: 0o755 });
  const t = resolvedThread(dir);
  const { hc, calls } = fakeHc([{ address: "t-lead", name: "lead", state: "running", labels: { "bot-herdr.thread": t.id, "bot-herdr.role": "sub" } }]);
  const r = SHIP.shipThread(dir, t.id, { hc, runCheck: green, push: true });
  assert.equal(r.state, "failed");
  assert.match(r.reason, /git push origin main failed/);
  assert.equal(r.localMerged, true);
  assert.equal(gitOut(dir, "rev-parse", "main"), r.head, "the merge is kept locally");
  assert.equal(gitOut(dir, "rev-parse", r.rollback), r.head);
  assert.ok(gitOut(dir, "branch", "--list", t.branch), "the thread branch stays for a retry");
  assert.equal(existsSync(t.wt), true, "the thread worktree stays too");
  assert.equal(existsSync(join(dir, ".bot-herdr", "worktrees", `ship-${t.id}`)), false, "the integration worktree goes");
  assert.ok(calls.some((a) => a[0] === "kill" && a[1] === "t-lead"), "no lead is left behind");
  assert.equal(queueOf(dir, t.id).state, "failed");
});

test("bh ship: refused for a lead or a worker, lists the queue, reopens with a reason, and fails cleanly without a resolution", () => {
  const dir = mkdtempSync(join(tmp, "cli-"));
  const task = JSON.parse(run(["task", "new", "Plain", "--no-git", "--json"], dir).out);
  SHIP.enqueueShip(dir, { thread: task.id });
  assert.match(run(["ship", task.id], dir, { BH_ROLE: "sub" }).err, /not for a sub agent/);
  assert.match(run(["ship", task.id], dir, { BH_ROLE: "child" }).err, /not for a child agent/);
  assert.match(run(["ship", "reopen", task.id, "--reason", "x"], dir, { BH_ROLE: "sub" }).err, /not for a sub agent/);
  assert.deepEqual(JSON.parse(run(["ship", "list", "--json"], dir).out).map((x) => [x.thread, x.state]), [[task.id, "ready"]]);
  const none = run(["ship", task.id, "--json"], dir);
  assert.equal(none.code, 1);
  assert.match(JSON.parse(none.out).reason, /no resolution\.json/);
  const reopened = run(["ship", "reopen", task.id, "--reason", "Needs a test", "--json"], dir);
  assert.equal(reopened.code, 0, reopened.err);
  assert.equal(queueOf(dir, task.id).state, "reopened");
  assert.equal(queueOf(dir, task.id).note, "Needs a test");
  assert.match(T.board(dir, task.id, { kinds: ["blocker"] }).at(-1).text, /Needs a test/);
  writeFileSync(join(dir, ".bot-herdr", "tasks", task.id, "resolution.json"), JSON.stringify({ thread: task.id, noGit: true }));
  const shipped = run(["ship", task.id, "--json"], dir);
  assert.equal(shipped.code, 0, shipped.err);
  assert.equal(JSON.parse(shipped.out).state, "shipped");
});

test("the queue keeps one entry per thread: enqueueing again replaces it, and only ready ones are ready", () => {
  const dir = mkdtempSync(join(tmp, "queue-"));
  SHIP.enqueueShip(dir, { thread: "t-20260101-aaaa" });
  SHIP.enqueueShip(dir, { thread: "t-20260101-bbbb" });
  SHIP.updateShipItem(dir, "t-20260101-bbbb", { state: "shipped" });
  SHIP.enqueueShip(dir, { thread: "t-20260101-aaaa", note: "again" });
  assert.deepEqual(SHIP.readShipQueue(dir).map((x) => [x.thread, x.state]), [["t-20260101-bbbb", "shipped"], ["t-20260101-aaaa", "ready"]]);
  assert.deepEqual(SHIP.readyShipItems(dir).map((x) => x.thread), ["t-20260101-aaaa"]);
});

test("a Goal's milestones are queue entries of their own: an update names its milestone and leaves the others", () => {
  const dir = mkdtempSync(join(tmp, "queue-ms-"));
  SHIP.enqueueShip(dir, { thread: "g-20260101-gggg", kind: "goal", milestone: 1 });
  SHIP.enqueueShip(dir, { thread: "g-20260101-gggg", kind: "goal", milestone: 2 });
  SHIP.updateShipItem(dir, "g-20260101-gggg", { state: "shipped" }, { milestone: 1 });
  assert.deepEqual(SHIP.readShipQueue(dir).map((x) => [x.milestone, x.state]), [[1, "shipped"], [2, "ready"]]);
  SHIP.updateShipItem(dir, "g-20260101-gggg", { state: "failed" }, { milestone: 3 });
  assert.deepEqual(SHIP.readShipQueue(dir).at(-1), { ...SHIP.readShipQueue(dir).at(-1), thread: "g-20260101-gggg", kind: "goal", milestone: 3, state: "failed" }, "an unknown milestone gets its own entry");
  assert.equal(SHIP.readShipQueue(dir).find((x) => x.milestone === 2).state, "ready");
});

test("a timed-out post-merge check fails the ship item without reopening the thread or a test-fail event", () => {
  const dir = repo();
  const t = resolvedThread(dir);
  const { hc, calls } = fakeHc();
  const r = SHIP.shipThread(dir, t.id, { hc, runCheck: () => ({ exit: 124, timedOut: true, out: "timed out after 5 s" }), push: false });
  assert.equal(r.state, "failed");
  assert.match(r.reason, /timed out/);
  assert.equal(queueOf(dir, t.id).state, "failed");
  assert.equal(T.loadTask(dir, t.id).status, "resolved");
  assert.equal(calls.some((a) => a[0] === "send"), false, "no lead is woken");
  const events = join(APP, "data", "bot-herdr", "events");
  const files = existsSync(events) ? readdirSync(events, { recursive: true }).map(String) : [];
  const texts = files.filter((f) => f.endsWith(".json") || f.endsWith(".jsonl")).map((f) => readFileSync(join(events, f), "utf8"));
  assert.equal(texts.some((x) => /test-fail/.test(x) && x.includes(t.id)), false);
  assert.equal(gitOut(dir, "rev-parse", "main"), gitOut(dir, "rev-parse", "HEAD"));
});

test("shipThread runs post-land install/smoke for bot-herdr repos and reports rollback on failure", () => {
  const dir = repo();
  mkdirSync(join(dir, "mods", "bot-herdr", "engine"), { recursive: true });
  writeFileSync(join(dir, "install.mjs"), "// stub installer\n");
  writeFileSync(join(dir, "mods", "bot-herdr", "engine", "bh.mjs"), "// stub engine\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "add installer and engine");

  const beforeFirst = gitOut(dir, "rev-parse", "main");
  const t1 = resolvedThread(dir, { title: "Ship with passing smoke", content: "v2\n" });
  const installCalls = [];
  const passRes = SHIP.shipThread(dir, t1.id, {
    hc: fakeHc().hc,
    runCheck: green,
    push: false,
    runInstall: (call) => {
      installCalls.push(call);
      return { ok: true, out: "smoke passed" };
    },
  });
  assert.equal(passRes.ok, true, passRes.reason);
  assert.equal(passRes.state, "shipped");
  assert.equal(installCalls.length, 1);
  assert.equal(installCalls[0].root, dir);
  assert.equal(installCalls[0].beforeMain, beforeFirst);

  const beforeSecond = gitOut(dir, "rev-parse", "main");
  const t2 = resolvedThread(dir, { title: "Ship with failing smoke", content: "v3\n" });
  const failCalls = [];
  const failRes = SHIP.shipThread(dir, t2.id, {
    hc: fakeHc().hc,
    runCheck: green,
    push: false,
    runInstall: (call) => {
      failCalls.push(call);
      return { ok: false, out: "smoke failed; rolled back" };
    },
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.state, "failed");
  assert.equal(failRes.localMerged, true);
  assert.equal(failRes.installFailed, true);
  assert.equal(failCalls.length, 1);
  assert.equal(failCalls[0].beforeMain, beforeSecond);
  assert.equal(queueOf(dir, t2.id).state, "failed");
  const notice = convo.readTurns(dir, "main").at(-1);
  assert.equal(notice.role, "system");
  assert.equal(notice.ref, t2.id);
  assert.match(notice.text, /install\/smoke failed/i);
  assert.match(notice.text, /Rollback attempted against/i);

  const t3 = resolvedThread(dir, { title: "Ship with confirmed rollback", content: "v4\n" });
  const restoredRes = SHIP.shipThread(dir, t3.id, {
    hc: fakeHc().hc,
    runCheck: green,
    push: false,
    runInstall: () => ({ ok: false, out: "install failed\nrollback restored previous engine from ref" }),
  });
  assert.equal(restoredRes.ok, false);
  const restoredNotice = convo.readTurns(dir, "main").at(-1);
  assert.match(restoredNotice.text, /Rollback restored against/i);
});

test("defaultInstall forwards HERDR_APP_HOME from BH_APP_HOME and leaves $HOME/.config/herdr-app untouched", () => {
  const dir = repo();
  mkdirSync(join(dir, "mods", "bot-herdr", "engine"), { recursive: true });
  writeFileSync(join(dir, "mods", "bot-herdr", "engine", "bh.mjs"), "// stub engine\n");
  writeFileSync(join(dir, "install.mjs"), [
    'import { writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'const target = process.env.HERDR_APP_HOME || process.env.BH_APP_HOME;',
    'if (!target) throw new Error("missing app home env");',
    'writeFileSync(join(target, "install-env-marker.json"), JSON.stringify({',
    '  HERDR_APP_HOME: process.env.HERDR_APP_HOME ?? null,',
    '  BH_APP_HOME: process.env.BH_APP_HOME ?? null,',
    '}));',
    "",
  ].join("\n"));
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "add marker installer and stub engine");

  const t = resolvedThread(dir, { title: "Ship with real defaultInstall", content: "v2\n" });
  const fakeHome = mkdtempSync(join(tmp, "fake-home-"));
  const fakeConfigHerdr = join(fakeHome, ".config", "herdr-app");
  mkdirSync(fakeConfigHerdr, { recursive: true });
  const isolatedApp = mkdtempSync(join(tmp, "isolated-app-"));
  mkdirSync(join(isolatedApp, "data", "bot-herdr"), { recursive: true });
  writeFileSync(join(isolatedApp, "data", "bot-herdr", "config.json"), JSON.stringify({ agents: { access: "standard" }, classifier: { enabled: false } }));

  const saved = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    BH_APP_HOME: process.env.BH_APP_HOME,
    HERDR_APP_HOME: process.env.HERDR_APP_HOME,
  };
  try {
    process.env.HOME = fakeHome;
    delete process.env.XDG_CONFIG_HOME;
    process.env.BH_APP_HOME = isolatedApp;
    delete process.env.HERDR_APP_HOME;
    const res = SHIP.shipThread(dir, t.id, { hc: fakeHc().hc, runCheck: green, push: false });
    assert.equal(res.ok, true, res.reason);
    assert.equal(res.state, "shipped");
    const markerPath = join(isolatedApp, "install-env-marker.json");
    assert.equal(existsSync(markerPath), true);
    const marker = JSON.parse(readFileSync(markerPath, "utf8"));
    assert.equal(marker.HERDR_APP_HOME, isolatedApp);
    assert.equal(marker.BH_APP_HOME, isolatedApp);
    assert.deepEqual(readdirSync(fakeConfigHerdr), []);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("bh ship refuses a branch containing a commit with a Co-authored-by trailer", () => {
  const dir = repo();
  const task = JSON.parse(run(["task", "new", "Has trailer", "--worktree", "--json"], dir).out);
  const wt = task.git.path;
  writeFileSync(join(wt, "a.txt"), "three\n");
  assert.equal(git(wt, "commit", "-qam", "Change a\n\nCo-Authored-By: Someone <s@example.com>").status, 0);
  const head = gitOut(wt, "rev-parse", "HEAD");
  const mainBefore = gitOut(dir, "rev-parse", "main");
  T.updateTask(dir, task.id, (t) => T.setStatus(t, "resolved"));
  writeFileSync(join(dir, ".bot-herdr", "tasks", task.id, "resolution.json"), JSON.stringify({ thread: task.id, head, branch: task.git.branch, noGit: false }));
  SHIP.enqueueShip(dir, { thread: task.id });

  const r = SHIP.shipThread(dir, task.id, { hc: fakeHc().hc, runCheck: green, push: false });
  assert.equal(r.ok, false);
  assert.equal(r.state, "failed");
  assert.match(r.reason, /Co-authored-by/i);
  assert.equal(gitOut(dir, "rev-parse", "main"), mainBefore, "main must stay untouched");
});
