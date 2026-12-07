// Handover documents: six sections always present, the conversation tail as the last two user and
// two lead turns in the order they happened, the lead's noise collapsed, answered questions kept
// verbatim, and a 6,000-character cap that trims decisions first and never the tail or answers.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-handover-"));
const APP = join(tmp, "app");
const PROJECT = join(tmp, "project");
mkdirSync(PROJECT, { recursive: true });
process.env.BH_APP_HOME = APP;
process.env.XDG_CONFIG_HOME = join(tmp, "xdg");

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));
const { buildHandover, collapse } = await lib("lib/handover.mjs");
const convo = await lib("lib/convo.mjs");
const T = await lib("lib/tasks.mjs");
const Q = await lib("lib/ask.mjs");

const SECTIONS = ["## Handover:", "## Where things are", "## Decisions and rejected approaches", "## Questions answered", "## Recent Conversation Tail", "## Next"];

test("every section is present, in order, with None. when empty", () => {
  const task = T.newTask(PROJECT, { request: "Empty thread", title: "Empty", steps: [] });
  const doc = buildHandover(PROJECT, { threadId: task.id, kind: "rotation" });
  const at = SECTIONS.map((h) => doc.indexOf(h));
  assert.ok(at.every((i, k) => i >= 0 && (k === 0 || i > at[k - 1])), doc);
  assert.match(doc, /## Decisions and rejected approaches\nNone\./);
  assert.match(doc, /## Questions answered\nNone\./);
  assert.match(doc, /## Recent Conversation Tail\nNone\./);
  assert.match(doc, /## Next\nReview and resolve\./);
});

test("the tail is the last two user and two lead turns, interleaved by n, never bucketed", () => {
  const task = T.newTask(PROJECT, { request: "Tail", title: "Tail", steps: ["Build it", "Test it"] });
  const say = (role, text) => convo.appendTurn(PROJECT, task.id, { role, from: role === "user" ? "You" : "lead", text });
  say("user", "u1");
  say("lead", "l1");
  say("user", "u2");
  say("worker", "w1");
  say("lead", "l2");
  say("user", "u3");
  say("system", "s1");
  say("lead", "l3");
  const doc = buildHandover(PROJECT, { threadId: task.id, kind: "rotation" });
  const tail = doc.slice(doc.indexOf("## Recent Conversation Tail"), doc.indexOf("## Next"));
  const order = [...tail.matchAll(/\[(\d+)\] \S+ \((\w+)\): (\w+)/g)].map((m) => m[3]);
  assert.deepEqual(order, ["u2", "l2", "u3", "l3"]);
  assert.match(doc, /## Next\nStep 1: Build it \(todo\)\./);
});

test("a kickoff takes the request whole and the tail from Main, after --since-turn", () => {
  const task = T.newTask(PROJECT, { request: "Make the export button work on Safari.\nKeep Chrome working.", title: "Export", steps: [] });
  convo.appendTurn(PROJECT, "main", { role: "user", from: "You", text: "unrelated earlier topic" });
  const mark = convo.appendTurn(PROJECT, "main", { role: "lead", from: "Orchestrator", text: "Done with that." });
  convo.appendTurn(PROJECT, "main", { role: "user", from: "You", text: "Now fix Safari export" });
  convo.appendTurn(PROJECT, "main", { role: "lead", from: "Orchestrator", text: "Starting a task." });
  const doc = buildHandover(PROJECT, { threadId: task.id, kind: "kickoff", sourceThread: "main", sinceTurn: mark.n });
  assert.match(doc, new RegExp(`^## Handover: Export \\(${task.id}, kickoff\\)\nMake the export button work on Safari\\.\nKeep Chrome working\\.`));
  assert.match(doc, /Now fix Safari export/);
  assert.doesNotMatch(doc, /unrelated earlier topic/);
  assert.match(doc, /## Next\nPlan the steps\./);
  assert.match(buildHandover(PROJECT, { threadId: task.id, kind: "cycle", next: "Try the polyfill" }), /## Next\nTry the polyfill/);
});

test("decisions and rejected approaches, newest ten, and answered questions verbatim", () => {
  const task = T.newTask(PROJECT, { request: "Board", title: "Board", steps: [] });
  for (let i = 1; i <= 12; i++) T.post(PROJECT, task.id, { kind: i % 2 ? "decision" : "rejected", text: `entry ${i}`, from: "lead" });
  T.post(PROJECT, task.id, { kind: "note", text: "a note", from: "lead" });
  const q = Q.ask({ title: "Colour", questions: [{ seat: null, text: "Which colour?", options: [{ label: "Blue", meaning: "", recommended: false, mockup: null }], multi: false }], from: "t1", cwd: PROJECT, thread: task.id });
  Q.answer(q.id, [{ picks: ["Blue"], text: "and darker" }]);
  const other = Q.ask({ title: "Other", questions: [{ seat: null, text: "Elsewhere?", options: [], multi: false }], from: "t1", cwd: PROJECT, thread: "t-20261207-else" });
  Q.answer(other.id, [{ picks: [], text: "no" }]);
  const doc = buildHandover(PROJECT, { threadId: task.id, kind: "rotation" });
  assert.doesNotMatch(doc, /entry 2\b/);
  assert.match(doc, /\[decision\] lead: entry 3/);
  assert.match(doc, /\[rejected\] lead: entry 12/);
  assert.doesNotMatch(doc, /a note/);
  assert.ok(doc.includes(Q.answersText(Q.loadQuestion(q.id))), "the Q&A is verbatim");
  assert.doesNotMatch(doc, /Elsewhere\?/, "another thread's answers stay there");
});

test("collapse: long code, JSON and stack traces become one line; long lines are capped; tools are noted", () => {
  const code = ["```js", ...Array.from({ length: 13 }, (_, i) => `line ${i}`), "```"].join("\n");
  assert.equal(collapse(code), "[code: js, 13 lines]");
  const short = ["```", "a", "```"].join("\n");
  assert.equal(collapse(short), short);
  const json = ["{", ...Array.from({ length: 8 }, (_, i) => `  "k${i}": ${i},`), "}"].join("\n");
  assert.equal(collapse(json), "[json: 10 lines]");
  const trace = ["TypeError: x is undefined", "    at a (a.js:1)", "    at b (b.js:2)", "    at c (c.js:3)", "after"].join("\n");
  assert.equal(collapse(trace), "[stack trace: TypeError: x is undefined]\nafter");
  const py = ["Traceback (most recent call last):", '  File "a.py", line 1', "    x()", '  File "b.py", line 2', "    y()", '  File "c.py", line 3', "    z()"].join("\n");
  assert.equal(collapse(py), "[stack trace: Traceback (most recent call last):]");
  const long = "y".repeat(450);
  assert.equal(collapse(long), `${"y".repeat(200)} …[+250 chars]`);
  assert.equal(collapse("done", ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8"]), "done\n[t3; t4; t5; t6; t7; t8; +2 more]");
  assert.equal(collapse(code, [], { isUser: true }), code, "a user's words stay whole");
  assert.equal(collapse(long, [], { isUser: true }), `${"y".repeat(200)} …[+250 chars]`);
});

test("the cap trims the oldest decisions first, then the request; the tail and answers always stay", () => {
  const task = T.newTask(PROJECT, { request: `R${"r".repeat(6000)}`, title: "Big", steps: [] });
  for (let i = 1; i <= 10; i++) T.post(PROJECT, task.id, { kind: "decision", text: `decision ${i} ${"d".repeat(700)}`, from: "lead" });
  convo.appendTurn(PROJECT, task.id, { role: "user", from: "You", text: `keep me ${"u".repeat(300)}` });
  const kickoffTail = buildHandover(PROJECT, { threadId: task.id, kind: "rotation" });
  assert.ok(kickoffTail.length <= 6000, String(kickoffTail.length));
  assert.match(kickoffTail, /keep me/);
  assert.match(kickoffTail, /decision 10/);
  assert.doesNotMatch(kickoffTail, /decision 1 /);
  const kickoff = buildHandover(PROJECT, { threadId: task.id, kind: "kickoff", sourceThread: task.id });
  assert.ok(kickoff.length <= 6000, String(kickoff.length));
  assert.match(kickoff, /…\[request shortened\]/);
  assert.match(kickoff, /keep me/);
  assert.match(kickoff, /## Decisions and rejected approaches\nNone\./);
});

test("bh handover prints the document; --json carries it", () => {
  const task = T.newTask(PROJECT, { request: "CLI", title: "CLI", steps: ["One"] });
  const env = { ...process.env, BH_APP_HOME: APP, XDG_CONFIG_HOME: join(tmp, "xdg"), BH_TASK: "", BH_THREAD: "", BH_AGENT: "" };
  const r = spawnSync(process.execPath, [BH, "handover", task.id, "--kind", "kickoff", "--json"], { cwd: PROJECT, encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  const x = JSON.parse(r.stdout);
  assert.equal(x.kind, "kickoff");
  assert.match(x.text, /## Next\nPlan the steps\./);
});
