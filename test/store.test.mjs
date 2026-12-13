// The store under several writers: the file lock, who a post is from, the hc timeout and the
// turn watchdog. Each writer here is a real second process, so the races are the engine's own.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-store-"));
const APP = join(tmp, "app");
const PROJECT = join(tmp, "project");
mkdirSync(PROJECT, { recursive: true });
process.env.BH_APP_HOME = APP;
process.env.XDG_CONFIG_HOME = join(tmp, "xdg");

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const TASKS = new URL("../mods/bot-herdr/engine/lib/tasks.mjs", import.meta.url).href;
const CORE = new URL("../mods/bot-herdr/engine/lib/core.mjs", import.meta.url).href;
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));

/** Runs bh as the chat does (no terminal, no agent name), unless `env` says otherwise. */
const run = (args, env = {}) => {
  const r = spawnSync(process.execPath, [BH, ...args], { cwd: PROJECT, encoding: "utf8", env: { ...process.env, HC_TERMINAL_ID: "", BH_AGENT: "", ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

/** Runs a node script a test wrote, alongside others, and rejects when it fails. */
const child = (script, args) =>
  new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [script, ...args], { cwd: tmp, stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    c.stderr.on("data", (d) => (err += d));
    c.on("error", reject);
    c.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`child exited ${code}: ${err.slice(-2000)}`))));
  });

test("board: two writers posting at once keep every number, once", async () => {
  const T = await lib("lib/tasks.mjs");
  const task = T.newTask(PROJECT, { request: "Two writers", steps: [] });
  const script = join(tmp, "post.mjs");
  writeFileSync(script, `
    const T = await import(${JSON.stringify(TASKS)});
    const [root, id, who] = process.argv.slice(2);
    for (let i = 0; i < 50; i++) T.post(root, id, { kind: "note", text: \`\${who} \${i}\`, from: who });
  `);
  await Promise.all([child(script, [PROJECT, task.id, "one"]), child(script, [PROJECT, task.id, "two"])]);
  const entries = T.board(PROJECT, task.id);
  assert.equal(entries.length, 100);
  assert.deepEqual(entries.map((e) => e.n).sort((a, b) => a - b), Array.from({ length: 100 }, (_, i) => i + 1));
  assert.deepEqual([...new Set(entries.map((e) => e.from))].sort(), ["one", "two"]);
});

test("task steps: two writers starting steps at once lose no update", async () => {
  const T = await lib("lib/tasks.mjs");
  const steps = Array.from({ length: 40 }, (_, i) => `Step ${i + 1}`);
  const task = T.newTask(PROJECT, { request: "Forty steps", steps });
  const script = join(tmp, "steps.mjs");
  writeFileSync(script, `
    import { spawnSync } from "node:child_process";
    const T = await import(${JSON.stringify(TASKS)});
    const [bh, root, id, from, to] = process.argv.slice(2);
    const start = Number(from);
    const end = Number(to);
    for (let n = start; n <= end; n++) {
      if (n === start || n === end) {
        const r = spawnSync(process.execPath, [bh, "task", "step", id, String(n), "start"], { cwd: root, encoding: "utf8", env: { ...process.env, HC_TERMINAL_ID: "", BH_AGENT: "dev" } });
        if (r.status !== 0) throw new Error(r.stderr || r.stdout);
      } else {
        T.updateTask(root, id, (t) => T.moveStep(t, n, "start", { agent: "dev" }));
      }
    }
  `);
  await Promise.all([child(script, [BH, PROJECT, task.id, "1", "20"]), child(script, [BH, PROJECT, task.id, "21", "40"])]);
  const saved = T.loadTask(PROJECT, task.id);
  assert.deepEqual(saved.steps.map((s) => s.status), Array(40).fill("active"));
  assert.deepEqual(saved.steps.map((s) => s.agent), Array(40).fill("dev"));
});

test("who a post and a step start are from: BH_AGENT, and --from/--agent wins", async () => {
  const T = await lib("lib/tasks.mjs");
  const task = T.newTask(PROJECT, { request: "Actor", steps: ["First", "Second"] });
  assert.equal(run(["board", "post", task.id, "note", "by the agent"], { BH_AGENT: "Dev" }).code, 0);
  assert.equal(run(["board", "post", task.id, "note", "named", "--from", "QA"], { BH_AGENT: "Dev" }).code, 0);
  assert.deepEqual(T.board(PROJECT, task.id).map((e) => e.from), ["Dev", "QA"]);
  assert.equal(run(["task", "step", task.id, "1", "start"], { BH_AGENT: "Dev" }).code, 0);
  // The Orchestrator marking it done must not take the worker's name over.
  assert.equal(run(["task", "step", task.id, "1", "done"], { BH_AGENT: "QA" }).code, 0);
  const step = T.loadTask(PROJECT, task.id).steps[0];
  assert.deepEqual([step.status, step.agent], ["done", "Dev"]);
  assert.equal(run(["task", "step", task.id, "2", "start"], { HC_TERMINAL_ID: "t9" }).code, 0);
  assert.equal(T.loadTask(PROJECT, task.id).steps[1].agent, "t9");
});

test("hc: a call that hangs is ended after its timeout, and says so", async () => {
  const { hc } = await lib("lib/team.mjs");
  const stand = join(tmp, "slow-hc.mjs");
  writeFileSync(stand, "setInterval(() => {}, 1000);\n");
  const was = process.env.BH_HC;
  process.env.BH_HC = stand;
  try {
    const r = hc(["wait", "--children", "any"], { timeout: 300 });
    assert.equal(r.code, 1);
    assert.match(r.err, /^hc wait timed out after 0\.3 s$/);
  } finally {
    if (was === undefined) delete process.env.BH_HC;
    else process.env.BH_HC = was;
  }
});

test("a turn whose harness goes silent ends with the idle error", async () => {
  const { turn, TURN_IDLE_MS } = await lib("lib/runner.mjs");
  assert.equal(TURN_IDLE_MS, 30 * 60 * 1000);
  const fake = join(tmp, "silent.mjs");
  writeFileSync(fake, "process.stdin.resume();\nsetInterval(() => {}, 1000);\n");
  const t = turn({
    agent: { harness: "pi", name: "Dev" },
    known: [{ key: "pi", run: [process.execPath, fake] }],
    state: {},
    key: "idle",
    brief: "brief",
    briefFile: join(tmp, "brief.md"),
    prompt: "hello",
    cwd: PROJECT,
    on: () => {},
    access: "standard",
    allow: [],
    acp: {},
    idleMs: 300,
  });
  const r = await t.done;
  assert.equal(r.cancelled, false);
  assert.equal(r.error, "no activity for 300 ms: stopped");
});

test("eight writers, forty posts each: every writer exits 0 and the board holds all 320", async () => {
  const T = await lib("lib/tasks.mjs");
  const task = T.newTask(PROJECT, { request: "Contention", steps: [] });
  const script = join(tmp, "contend.mjs");
  writeFileSync(script, `
    const T = await import(${JSON.stringify(TASKS)});
    const [root, id, who] = process.argv.slice(2);
    for (let i = 0; i < 40; i++) T.post(root, id, { kind: "note", text: \`\${who} \${i}\`, from: who });
  `);
  const writers = Array.from({ length: 8 }, (_, i) => child(script, [PROJECT, task.id, `w${i}`]));
  await Promise.all(writers);
  const entries = T.board(PROJECT, task.id);
  assert.equal(entries.length, 320);
  assert.deepEqual(entries.map((e) => e.n).sort((a, b) => a - b), Array.from({ length: 320 }, (_, i) => i + 1));
});

test("a holder taken over as stale does not delete the new holder's lock", async () => {
  const target = join(tmp, "token-target.json");
  const lock = `${target}.lock`;
  const flag = join(tmp, "held.flag");
  const script = join(tmp, "hold.mjs");
  writeFileSync(script, `
    import { appendFileSync, existsSync } from "node:fs";
    const { withLock } = await import(${JSON.stringify(CORE)});
    const [path, flag, go] = process.argv.slice(2);
    withLock(path, () => {
      appendFileSync(flag, "held");
      // Hold until the parent has taken the lock over, however slow the machine is.
      while (!existsSync(go)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    });
  `);
  const go = join(tmp, "release.flag");
  const holder = spawn(process.execPath, [script, target, flag, go], { stdio: "inherit" });
  const closed = new Promise((resolve) => holder.on("close", resolve));
  while (!existsSync(flag)) await new Promise((resolve) => setTimeout(resolve, 20));
  // The takeover a waiter would make after 10 s of silence: the lock is renamed away and a new holder takes it.
  renameSync(lock, `${lock}.taken`);
  writeFileSync(lock, "another-holder");
  writeFileSync(go, "");
  assert.equal(await closed, 0);
  assert.equal(readFileSync(lock, "utf8"), "another-holder");
  unlinkSync(lock);
  unlinkSync(`${lock}.taken`);
});

test("thirty rounds of two writers starting steps: no update ever lost", async () => {
  const T = await lib("lib/tasks.mjs");
  const steps = Array.from({ length: 40 }, (_, i) => `Step ${i + 1}`);
  const script = join(tmp, "steps-load.mjs");
  writeFileSync(script, `
    const T = await import(${JSON.stringify(TASKS)});
    const [root, id, from, to] = process.argv.slice(2);
    for (let n = Number(from); n <= Number(to); n++) T.updateTask(root, id, (t) => T.moveStep(t, n, "start", { agent: "dev" }));
  `);
  for (let round = 0; round < 30; round++) {
    const task = T.newTask(PROJECT, { request: `Load ${round}`, steps });
    await Promise.all([child(script, [PROJECT, task.id, "1", "20"]), child(script, [PROJECT, task.id, "21", "40"])]);
    assert.deepEqual(T.loadTask(PROJECT, task.id).steps.map((s) => s.status), Array(40).fill("active"), `round ${round}`);
  }
});

test("eight waiters on a pre-aged lock, three rounds: nothing lost", async () => {
  const target = join(tmp, "stress.json");
  const lock = `${target}.lock`;
  const counter = join(tmp, "stress.count");
  const script = join(tmp, "wait.mjs");
  writeFileSync(script, `
    import { readFileSync, writeFileSync } from "node:fs";
    const { withLock } = await import(${JSON.stringify(CORE)});
    const [target, counter] = process.argv.slice(2);
    withLock(target, () => {
      const n = Number(readFileSync(counter, "utf8") || "0");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      writeFileSync(counter, String(n + 1));
    });
  `);
  for (let round = 0; round < 3; round++) {
    writeFileSync(counter, "0");
    writeFileSync(lock, "a-dead-holder");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    await Promise.all(Array.from({ length: 8 }, () => child(script, [target, counter])));
    assert.equal(readFileSync(counter, "utf8"), "8", `round ${round}`);
    assert.equal(existsSync(lock), false, `round ${round} left the lock`);
  }
});
