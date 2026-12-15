// The thread list, the thread view's parts, the goal row, the peek and the status bar, as the
// views read them (threadview.js), and the audit's pages for them (ui-audit REPLACES).

import { test } from "node:test";
import assert from "node:assert/strict";

import * as TV from "../mods/bot-herdr/threadview.js";
import { REPLACES } from "../mods/bot-herdr/engine/lib/ui-audit.mjs";
import { AUDIT_PAGES } from "../mods/bot-herdr/engine/lib/ui-audit-fixtures.mjs";

const LIST = {
  threads: [
    { id: "t-done", title: "Shipped", state: "done", agents: ["dev"], steps: { done: 3, total: 3 }, age: "2d" },
    { id: "t-work", title: "Quiet pass", state: "working", agents: ["dev", "qa"], steps: { done: 1, total: 4 }, age: "1h", summary: { text: "Editing look.js" } },
    { id: "t-need", title: "Pick a harness", state: "needsYou", agents: ["qa"], steps: { done: 0, total: 2 }, age: "5m" },
    { id: "p-plan", kind: "plan", title: "Fold machine text", state: "idle", agents: [], steps: { done: 0, total: 0 } },
  ],
};

test("the thread list groups by state with Needs you first, and J/K walk it in drawn order", () => {
  const groups = TV.groupThreads(TV.threadRows(LIST));
  assert.deepEqual(groups.map((g) => g.label), ["Needs you", "Working", "Done", "Idle"]);
  assert.deepEqual(TV.drawnOrder(groups).map((r) => r.id), ["t-need", "t-work", "t-done", "p-plan"]);
  const plan = TV.threadRows(LIST).find((r) => r.id === "p-plan");
  assert.equal(plan.kind, "plan", "a plan that is not a task is a thread too");
  assert.equal(plan.steps, "", "no 0/0 count is drawn");
  assert.equal(TV.threadRows(LIST).find((r) => r.id === "t-work").summary, "Editing look.js");
});

test("a goal row keeps its kind, stage and heartbeat; unknown kinds read as tasks", () => {
  const goal = TV.threadRow({ id: "g-1", kind: "goal", title: "Ship it", state: "working", stage: "verify", heartbeat: "2m" });
  assert.equal(goal.kind, "goal");
  assert.equal(goal.stage, "verify");
  assert.equal(goal.heartbeat, "2m");
  assert.equal(TV.threadRow({ id: "t-x", kind: "other" }).kind, "task");
});

test("search and the one state filter narrow the list; counts leave zeros out", () => {
  const rows = TV.threadRows(LIST);
  assert.deepEqual(TV.drawnOrder(TV.groupThreads(rows, { query: "qa" })).map((r) => r.id), ["t-need", "t-work"]);
  assert.deepEqual(TV.drawnOrder(TV.groupThreads(rows, { state: "done" })).map((r) => r.id), ["t-done"]);
  assert.deepEqual(TV.stateCounts(rows), { done: 1, working: 1, needsYou: 1, idle: 1 });
});

test("a thread's tabs are Steps and Changes, with Milestones in place of Steps on a Goal", () => {
  assert.deepEqual(TV.SUB_TABS.map((t) => t.label), ["Steps", "Changes"]);
  assert.deepEqual(TV.threadTabs({ kind: "task", stage: "build" }).map((t) => t.label), ["Steps", "Changes"]);
  assert.deepEqual(TV.threadTabs({ kind: "task", stage: "planning" }).map((t) => t.id), ["steps", "changes"]);
  assert.deepEqual(TV.threadTabs({ kind: "goal", stage: "build" }).map((t) => t.label), ["Milestones", "Changes"]);
  assert.deepEqual(TV.threadTabs(null).map((t) => t.id), ["steps", "changes"]);
  assert.deepEqual(TV.breadcrumb("Quiet pass", "steps"), ["Threads", "Quiet pass", "Steps"]);
  assert.deepEqual(TV.breadcrumb("Orchestrator", null), ["Threads", "Orchestrator"]);
  assert.equal(TV.subOrDefault("board"), "steps");
});

test("stale saved sub-tab ids fall back to steps", () => {
  assert.equal(TV.subOrDefault("conversation"), "steps");
  assert.equal(TV.subOrDefault("plan"), "steps");
  assert.equal(TV.subOrDefault("agents"), "steps");
  assert.equal(TV.subOrDefault("changes"), "changes");
});

test("a sleeping goal groups between Working and Paused, and each row says where it stands", () => {
  const rows = TV.threadRows({ threads: [
    { id: "g-p", kind: "goal", title: "Paused", state: "paused", goal: { state: "paused" } },
    { id: "g-s", kind: "goal", title: "Nap", state: "idle", heartbeat: "next in 42m", goal: { state: "sleeping", milestones: [{ n: 1, status: "done" }, { n: 2, status: "active" }, { n: 3 }, { n: 4 }] } },
    { id: "g-w", kind: "goal", title: "Run", state: "working", goal: { state: "running" } },
  ] });
  assert.deepEqual(TV.groupThreads(rows).map((g) => g.label), ["Working", "Sleeping", "Paused"]);
  const nap = rows.find((r) => r.id === "g-s");
  assert.equal(nap.state, "sleeping");
  assert.deepEqual(nap.milestone, { at: 2, total: 4 });
  assert.equal(TV.rowMeta(nap), "Milestone 2 of 4 · Sleeping · next in 42m");
  const pref = TV.threadRow({ id: "g-pref", kind: "goal", title: "Nap 2", state: "idle", heartbeat: "Sleeping · next in 42m", goal: { state: "sleeping", milestones: [{ n: 1, status: "done" }, { n: 2, status: "active" }, { n: 3 }, { n: 4 }] } });
  assert.equal(TV.rowMeta(pref), "Milestone 2 of 4 · Sleeping · next in 42m", "no duplicated Sleeping · Sleeping");
  const runGoal = TV.threadRow({ id: "g-run", kind: "goal", title: "Run 2", state: "working", heartbeat: "Running · cycle 2", goal: { state: "running", milestones: [{ n: 1, status: "active" }, { n: 2 }] } });
  assert.equal(TV.rowMeta(runGoal), "Milestone 1 of 2 · Running · cycle 2");
  const pausedGoal = TV.threadRow({ id: "g-p2", kind: "goal", title: "Paused 2", state: "paused", heartbeat: "Paused · 3 failed cycles in a row", goal: { state: "paused" } });
  assert.equal(TV.rowMeta(pausedGoal), "Paused · 3 failed cycles in a row");
  assert.equal(TV.rowMeta(TV.threadRow({ id: "t-1", state: "working", steps: { done: 2, total: 5 } })), "2/5 steps · Working");
  assert.equal(TV.rowMeta(TV.threadRow({ id: "t-2", state: "idle" })), "Idle");
  assert.equal(TV.threadRow({ id: "t-3", state: "idle", goal: { state: "sleeping" } }).state, "sleeping", "only the engine's idle becomes sleeping");
});

test("the conversation keeps you and the lead as bubbles and folds each run of worker turns into one activity row", () => {
  const entries = TV.conversation({ conversation: { entries: [
    { role: "user", from: "You", text: "Ship the pane", at: "2026-12-08T00:00:00Z" },
    { role: "lead", from: "sub-orchestrator", text: "On it.", at: "2026-12-08T00:00:01Z" },
    { role: "worker", from: "dev", text: "Read src/route.js", at: "2026-12-08T00:00:02Z" },
    { kind: "board", boardKind: "decision", from: "dev", text: "Use one pane", at: "2026-12-08T00:00:03Z" },
    { kind: "comment", from: "You", text: "Keep it quiet", at: "2026-12-08T00:00:04Z" },
  ] } });
  const rows = TV.foldActivity(entries);
  assert.deepEqual(rows.map((r) => r.kind), ["turn", "turn", "activity", "turn"]);
  assert.equal(rows[2].items.length, 2);
  assert.equal(rows[2].line, "dev · 2 updates · Use one pane");
  assert.equal(rows[3].entry.role, "user", "a comment of yours is your turn");
  assert.deepEqual(TV.foldActivity(null), []);
});

test("header actions follow the thread: a task pauses, resolves and reopens; a goal pauses, wakes and archives", () => {
  const ids = (show) => TV.threadActions(show).map((a) => a.id);
  assert.deepEqual(ids({ kind: "task", status: "active" }), ["pause", "resolve"]);
  assert.deepEqual(ids({ kind: "task", status: "paused" }), ["resume", "resolve"]);
  assert.deepEqual(ids({ kind: "task", status: "resolved" }), ["reopen"]);
  assert.deepEqual(ids({ kind: "task", status: "done" }), []);
  assert.deepEqual(ids({ kind: "goal", status: "active", goal: { state: "sleeping" } }), ["pause", "wake", "archive"]);
  assert.deepEqual(ids({ kind: "goal", status: "paused", goal: { state: "paused" } }), ["resume", "wake", "archive"]);
  assert.deepEqual(ids({ kind: "goal", status: "active", goal: { state: "archived" } }), []);
  assert.deepEqual(ids(null), ["pause", "resolve"]);
  assert.equal(TV.spendLine({ costUsd: 0.42, contextPct: 38.4 }), "$0.42 · 38% context");
  assert.equal(TV.spendLine(null), "");
  assert.deepEqual(TV.branchChip({ branch: "bh/t-1-dev", path: "/w/t-1" }), { label: "bh/t-1-dev", path: "/w/t-1" });
  assert.equal(TV.branchChip({}), null);
});

test("the Agents tab lists the thread's own agents, live terminals labelled with it, and finds its lead", () => {
  const show = { children: [{ name: "dev-pane", agent: "dev", step: 2, state: "open" }], agents: ["qa"], steps: { items: [{ n: 2, title: "Build the pane" }] } };
  const live = [
    { name: "sub-t1", address: "t9", status: "working", state: "live", title: "Reading the plan", labels: { "bot-herdr.thread": "t-1", "bot-herdr.role": "sub" } },
    { name: "dev-pane", address: "t8", status: "idle", state: "live", labels: { "bot-herdr.thread": "t-1" } },
    { name: "other", address: "t7", status: "working", state: "live", labels: { "bot-herdr.thread": "t-2" } },
  ];
  const rows = TV.threadAgentRows(show, live, "t-1");
  assert.deepEqual(rows.map((r) => [r.name, r.status, r.address]), [["dev-pane", "Idle", "t8"], ["qa", "Idle", ""], ["sub-t1", "Working", "t9"]]);
  assert.equal(rows[0].agent, "dev");
  assert.equal(rows[2].lead, true);
  assert.equal(TV.leadAddress(live, "t-1"), "t9");
  assert.equal(TV.leadAddress(live, "t-2"), null);
  assert.deepEqual(TV.threadAgentRows(null, null, null), []);
});

test("a board entry shows its type word, author and first line, and knows when it expands", () => {
  const [e] = TV.conversation({ conversation: { entries: [{ kind: "board", boardKind: "contract", from: "Orchestrator", text: "{\n  \"a\": 1\n}", at: "2026-11-21T00:00:00Z", ref: "#1" }] } });
  assert.equal(e.word, "contract");
  assert.equal(e.from, "Orchestrator");
  assert.equal(e.first, '{ "a": 1 }', "a JSON contract reads as its folded text, not a lone brace");
  assert.equal(e.more, true);
  const [one] = TV.conversation({ conversation: { entries: [{ kind: "reply", from: "dev", text: "Done." }] } });
  assert.equal(one.more, false);
  assert.equal(one.machine, false, "prose is drawn as prose");
  const [json] = TV.conversation({ conversation: { entries: [{ kind: "board", from: "O", text: '{ "command": "ui-audit", "exit": { "pass": false } }' }] } });
  assert.equal(json.machine, true, "a JSON body is drawn as a folded machine line");
});

test("the goal row: gate, elapsed, retries left and the judge's reason; nothing for a plain task", () => {
  const g = TV.goalRowModel({ isGoal: true, task: "t-1", gate: { passed: 6, total: 6, reached: true }, elapsed: "2h", retries: { cap: 3, left: 1 }, lastReason: "All checks pass.\nDetails follow." });
  assert.deepEqual(TV.goalRowParts(g), ["Gate reached 6/6", "2h", "1 retry left"]);
  assert.equal(g.reason, "All checks pass.");
  assert.equal(TV.goalRowModel({ isGoal: false }), null);
  assert.equal(TV.goalRowModel({ isGoal: true, status: "paused" }).paused, true);
});

test("the peek: 1–9 pick an option, the reply goes to the agent named, cost lives here", () => {
  const m = TV.peekModel({ title: "T", state: "needsYou", question: { text: "Which?", options: ["A", { label: "B" }] }, replyTarget: { name: "qa-1", address: "t9r" }, cost: { costUsd: 1.5 } });
  assert.deepEqual(m.question.options, ["A", "B"]);
  assert.equal(TV.optionForKey("2", m.question.options.length), 1);
  assert.equal(TV.optionForKey("3", m.question.options.length), -1);
  assert.equal(TV.optionForKey("0", 9), -1);
  assert.deepEqual(m.reply, { address: "t9r", name: "qa-1" });
  const agent = TV.peekModel(null, { name: "dev-m1", address: "t7a", harness: "pi", state: "working", summary: "Editing" });
  assert.equal(agent.harness, "pi");
  assert.deepEqual(agent.reply, { address: "t7a", name: "dev-m1" });
  assert.equal(TV.costLine({ costUsd: 1.5, tokens: 2000, minutes: 3 }, { price: (n) => `$${n}`, compact: (n) => `${n / 1000}K`, duration: (ms) => `${ms / 60000}m` }), "$1.5 · 2K tokens · 3m");
});

test("the status bar: machine, branch, agent count and the palette key, nothing else", () => {
  assert.deepEqual(TV.statusModel({ machine: "vps", branch: "main" }, [{}, {}]), { machine: "vps", branch: "main", agents: "2 agents" });
  assert.deepEqual(TV.statusModel(null, [{}]), { machine: "This computer", branch: "", agents: "1 agent" });
  assert.equal(TV.paletteHint({ keys: "ctrl-shift-p" }), "Ctrl+Shift+P  commands");
  assert.equal(TV.paletteHint(null), "commands");
});

test("the audit renders every thread page and the peek, each against the M1 pages it replaces", () => {
  const ids = AUDIT_PAGES.map((p) => p.id);
  for (const id of ["threads", "thread-steps", "thread-changes", "goal-milestones", "peek"]) {
    assert.ok(ids.includes(id), `${id} is audited`);
    assert.ok(Array.isArray(REPLACES[id]) && REPLACES[id].length > 0, `${id} has an M1 baseline to come under`);
  }
  assert.deepEqual(REPLACES.threads, ["tasks", "plans"]);
  assert.ok(!ids.includes("thread-conversation") && !ids.includes("thread-plan") && !ids.includes("library-scripts"));
  // One Library sub-tab shows at a time: each comes under its own predecessor, never their sum.
  for (const [page, from] of [["library-knowledge", "knowledge"], ["library-learning", "learning"], ["library-issues", "issues"]]) assert.deepEqual(REPLACES[page], [from]);
});

test("Summary view keeps flag entries", () => {
  const entries = [{ word: "flag", text: "Deny refusal" }, { word: "reply", text: "chatter" }];
  assert.deepEqual(TV.filterConversation(entries, "summary").map((e) => e.word), ["flag"]);
  assert.equal(TV.conversationEntry({ kind: "board", boardKind: "flag", text: "x" }, 0).word, "flag");
});

test("collectNewFlagToasts marks goal threads as kind goal even with t- id and tasks as kind task", () => {
  const seen = new Set();
  const rows = [
    { id: "t-20261212-b5e3", title: "Goal from plan", mode: "goal", openFlags: [{ n: 1, text: "Check gate" }] },
    { id: "t-plain", title: "Plain task", mode: "task", openFlags: [{ n: 2, text: "Check lint" }] },
  ];
  assert.deepEqual(TV.collectNewFlagToasts(rows, seen), [
    { key: "t-20261212-b5e3:1", taskId: "t-20261212-b5e3", kind: "goal", text: "Flag on Goal from plan: Check gate" },
    { key: "t-plain:2", taskId: "t-plain", kind: "task", text: "Flag on Plain task: Check lint" },
  ]);
});

test("eventImages and conversationEntry normalize paired before/after screenshot records and filter blanks", () => {
  assert.deepEqual(
    TV.eventImages({
      images: [
        { image: "shots/before.png", file: "/abs/before.png", label: "Before" },
        { path: "shots/after.png", label: "After" },
        "shots/extra.png",
        { image: "   ", file: "" },
        null,
        "",
      ],
    }),
    [
      { image: "shots/before.png", file: "/abs/before.png", label: "Before" },
      { image: "shots/after.png", file: "shots/after.png", label: "After" },
      { image: "shots/extra.png", file: "shots/extra.png", label: "" },
    ],
  );
  assert.deepEqual(TV.eventImages(null), []);
  assert.deepEqual(TV.eventImages({}), []);

  const entry = TV.conversationEntry({
    kind: "board",
    boardKind: "done",
    from: "Design",
    text: "Header tightened.",
    images: [
      { path: "mods/bot-herdr/preview.png", label: "Before" },
      { path: "mods/bot-herdr/preview.png", label: "After" },
    ],
  }, 0);
  assert.equal(entry.images.length, 2);
  assert.deepEqual(entry.images.map((x) => x.label), ["Before", "After"]);

  const imageOnly = TV.conversationEntry({
    kind: "board",
    boardKind: "note",
    from: "Design",
    text: "",
    images: ["mods/bot-herdr/preview.png"],
  }, 1);
  assert.equal(imageOnly.images.length, 1);
  assert.equal(imageOnly.images[0].image, "mods/bot-herdr/preview.png");
});
