// Waking a sleeping thread lead logs the message as the user's turn once only when logUser is set
// and the start succeeds; a live lead's intake logs it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "bh-thread-wake-"));
const APP = join(tmp, "app");
mkdirSync(join(APP, "data", "bot-herdr"), { recursive: true });
process.env.BH_APP_HOME = APP;
writeFileSync(join(APP, "data", "bot-herdr", "config.json"), JSON.stringify({ agents: { access: "standard" }, classifier: { enabled: false } }));

const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));
const TH = await lib("lib/thread.mjs");
const T = await lib("lib/tasks.mjs");
const CONVO = await lib("lib/convo.mjs");

function fakeHc(terminals = [], { runCode = 0 } = {}) {
  const calls = [];
  const hc = (args) => {
    calls.push(args);
    if (args[0] === "ls") return { code: 0, out: JSON.stringify({ terminals }), err: "" };
    if (args[0] === "run" && runCode !== 0) return { code: runCode, out: "", err: "run failed" };
    return { code: 0, out: args[0] === "run" ? "t-lead\n" : "", err: "" };
  };
  return { hc, calls };
}

function project() {
  const dir = mkdtempSync(join(tmp, "proj-"));
  mkdirSync(join(dir, ".bot-herdr"), { recursive: true });
  return dir;
}

test("wake: logUser on a sleeping lead start logs the message as exactly one user turn", () => {
  const dir = project();
  const task = T.newTask(dir, { request: "Wake me", title: "Wake", steps: ["One"] });
  const fake = fakeHc();
  const woke = TH.wakeThread(dir, task.id, { message: "Fix the login bug", logUser: true, hc: fake.hc });
  assert.equal(woke.woke, true);
  const turns = CONVO.readTurns(dir, task.id);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].role, "user");
  assert.equal(turns[0].from, "You");
  assert.equal(turns[0].text, "Fix the login bug");
});

test("wake: no logUser (an automatic wake) logs no user turn", () => {
  const dir = project();
  const task = T.newTask(dir, { request: "Wake me", title: "Wake", steps: ["One"] });
  const fake = fakeHc();
  const woke = TH.wakeThread(dir, task.id, { message: "[wake cycle 2] scheduled reason", hc: fake.hc });
  assert.equal(woke.woke, true);
  assert.deepEqual(CONVO.readTurns(dir, task.id), []);
});

test("wake: a failed start logs no user turn", () => {
  const dir = project();
  const task = T.newTask(dir, { request: "Wake me", title: "Wake", steps: ["One"] });
  const fake = fakeHc([], { runCode: 1 });
  assert.throws(() => TH.wakeThread(dir, task.id, { message: "Important message", logUser: true, hc: fake.hc }), /hc run failed/);
  assert.deepEqual(CONVO.readTurns(dir, task.id), []);
});

test("wake: a live lead gets hc send and no user turn is appended", () => {
  const dir = project();
  const task = T.newTask(dir, { request: "Wake me", title: "Wake", steps: ["One"] });
  T.updateTask(dir, task.id, (t) => {
    t.lead = { name: "lead-x", address: "t42", startedAt: new Date().toISOString() };
  });
  const fake = fakeHc([{ address: "t42", name: "lead-x", state: "live" }]);
  const woke = TH.wakeThread(dir, task.id, { message: "Use the polyfill", logUser: true, hc: fake.hc });
  assert.equal(woke.woke, false);
  assert.deepEqual(fake.calls.find((c) => c[0] === "send"), ["send", "t42", "Use the polyfill"]);
  assert.deepEqual(CONVO.readTurns(dir, task.id), []);
});
