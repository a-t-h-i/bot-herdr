// bh nav: the navigation's counts in one payload — open tasks and Goals, the Goals still in play,
// what needs the user first, and today's spend. It reads the same stores as the Thread read model
// plus the question, approval and issue caches, and never reaches the network: a GitHub issue
// reaches nav from the local cache only. A badge missing from a store draws nothing.

import { UsageError } from "./core.mjs";
import * as AP from "./approvals.mjs";
import * as GH from "./github.mjs";
import * as Q from "./ask.mjs";
import { todaySpend } from "./metrics.mjs";
import { readyShipItems } from "./ship.mjs";
import { compactNumber, liveTerminals, logSkipped, oneLine, listThreads } from "./thread.mjs";
import * as T from "./tasks.mjs";
import { breakerPaused, heartbeatText, migratePlans } from "./workthread.mjs";

const asList = (value) => (Array.isArray(value) ? value : []);

/** What needs you ranks above everything else: questions, blockers, reviews, approvals, issues. */
const NEED_RANK = { question: 0, blocker: 1, review: 2, approval: 3, issue: 4 };

/** The question sets the user has not answered yet, for this project (a task worktree reads its own). */
function openAskQuestions(root) {
  try {
    const project = Q.canonicalProjectDir(root);
    return Q.openQuestions().filter((q) => !q.cwd || Q.canonicalProjectDir(q.cwd) === project);
  } catch (e) {
    logSkipped("nav", "questions", e);
    return [];
  }
}

/** Every thread's own needs-you items, each naming the thread it belongs to. */
function threadNeeds(threads) {
  return threads.flatMap((t) => t.needs.map((n) => ({ ...n, thread: t.id, title: t.title })));
}

/** A thread in the review state is a QA review: one item, naming the thread it is on. */
function reviewNeeds(threads) {
  return threads
    .filter((t) => t.state === "review")
    .map((t) => ({ kind: "review", thread: t.id, ref: t.activeAgents[0] ?? null, title: t.title, text: t.summary.text, from: null, at: t.updated ?? null }));
}

/** One item per unanswered `bh ask` question set. */
function questionNeeds(questions) {
  return questions.map((q) => ({
    kind: "question",
    thread: q.plan ?? null,
    ref: q.id,
    title: q.title ?? "Question",
    text: oneLine(q.questions?.[0]?.text ?? q.title ?? "A question waits for you", 160),
    from: q.fromName ?? q.from ?? null,
    at: q.created ?? null,
  }));
}

const approvalNeed = (a) => ({
  kind: "approval",
  thread: a.task ?? null,
  ref: a.id ?? null,
  title: a.title ?? "An approval waits",
  text: oneLine(a.text ?? a.command ?? "An agent needs your answer", 160),
  from: a.from ?? a.agent ?? null,
  at: a.at ?? null,
});

/** Held approval cards: the approvals module's own list once it has one (M6), else nothing. */
function approvalNeeds(root) {
  if (typeof AP.listHeld !== "function") return [];
  try {
    return asList(AP.listHeld(root)).map(approvalNeed);
  } catch (e) {
    logSkipped("nav", "approvals", e);
    return [];
  }
}

const issueNeed = (issue) => ({
  kind: "issue",
  thread: null,
  ref: `#${issue.number}`,
  title: `#${issue.number} ${issue.title ?? ""}`.trim(),
  text: oneLine(issue.title ?? "An untriaged issue", 160),
  from: issue.author ?? null,
  at: issue.updatedAt ?? issue.createdAt ?? null,
});

/** Untriaged GitHub issues, from the local cache only: nav never makes a request. */
function issueNeeds(root) {
  try {
    const cache = GH.readCache(root) ?? {};
    const triage = GH.readTriage(root) ?? {};
    const open = (issue) => String(issue.state ?? "open").toLowerCase() === "open" && !(triage[String(issue.number)] ?? issue.triage);
    return asList(cache.issues).filter(open).slice(0, 20).map(issueNeed);
  } catch (e) {
    logSkipped("nav", "issues", e);
    return [];
  }
}

/** Needs-you items ranked by kind, newest first inside a kind: what a person should look at first. */
export function rankNeeds(items) {
  return items
    .filter((item) => item.text)
    .sort((a, b) => (NEED_RANK[a.kind] ?? 9) - (NEED_RANK[b.kind] ?? 9) || String(b.at ?? "").localeCompare(String(a.at ?? "")));
}

const isGoal = (row) => row.kind === "goal";
const count = (rows, test) => rows.filter(test).length;
const goalState = (row) => row.goal?.state ?? "running";
const ENDED = ["resolved", "archived"];
const isBreakerPaused = (row) => goalState(row) === "paused" && Boolean(row.breaker);
const goalNeedsYou = (row) => row.state === "needsYou" || ["needsYou", "budgetCap"].includes(goalState(row)) || isBreakerPaused(row);

function taskCounts(rows) {
  return {
    open: count(rows, (r) => r.state !== "done"),
    needsYou: count(rows, (r) => r.state === "needsYou"),
    review: count(rows, (r) => r.state === "review"),
    working: count(rows, (r) => r.state === "working"),
  };
}

/** Goals counted by `goal.state`; needsYou counts needsYou, budgetCap and a breaker's pause. */
function goalCounts(rows) {
  const needs = (r) => goalNeedsYou(r);
  return {
    open: count(rows, (r) => !ENDED.includes(goalState(r))),
    needsYou: count(rows, (r) => !ENDED.includes(goalState(r)) && needs(r)),
    running: count(rows, (r) => !needs(r) && ["running", "shipping"].includes(goalState(r)) && r.state !== "paused"),
    sleeping: count(rows, (r) => !needs(r) && goalState(r) === "sleeping"),
    paused: count(rows, (r) => !needs(r) && (goalState(r) === "paused" || r.state === "paused")),
  };
}

function activeGoal(row) {
  const state = goalNeedsYou(row) ? "needsYou" : row.state === "paused" ? "paused" : goalState(row);
  return { id: row.id, title: row.title, state, heartbeat: state === "needsYou" && goalState(row) !== "budgetCap" && !row.breaker ? "Needs you" : row.heartbeat || state };
}

/**
 * A Goal row with whether a circuit breaker paused it (the row itself does not say); a budgetCap
 * Goal's heartbeat names what it spent today.
 */
function withBreaker(root, row, at) {
  try {
    const task = T.loadTask(root, row.id);
    const capped = goalState(row) === "budgetCap";
    const heartbeat = capped ? heartbeatText(task, { now: at, todayUsd: todaySpend(at, root, { thread: row.id }).costUsd }) : row.heartbeat;
    return { ...row, heartbeat, breaker: breakerPaused(task) };
  } catch {
    return row;
  }
}

/** The nav payload: task and Goal counts, the Goals in play, what needs you, and today's spend. */
export function navData(root, { at = new Date(), terminals = null } = {}) {
  const millis = at.getTime();
  migratePlans(root);
  const { threads, skipped } = listThreads(root, { at: millis, terminals: terminals ?? liveTerminals() });
  const goals = threads.filter(isGoal).map((row) => withBreaker(root, row, at));
  const tasks = threads.filter((row) => !isGoal(row));
  const needs = rankNeeds([...threadNeeds(threads), ...reviewNeeds(threads), ...questionNeeds(openAskQuestions(root)), ...approvalNeeds(root), ...issueNeeds(root)]);
  const spend = todaySpend(at, root);
  return {
    command: "nav",
    at: new Date(millis).toISOString(),
    tasks: taskCounts(tasks),
    goals: goalCounts(goals),
    activeGoals: goals.filter((r) => r.state !== "done" && !ENDED.includes(goalState(r))).map(activeGoal),
    ship: { ready: readyShipItems(root).length },
    needs,
    today: { costUsd: spend.costUsd, tokens: spend.tokens },
    skipped,
  };
}

const needLine = (n) => `◆ ${n.kind}  ${n.thread ? `${n.thread}  ` : ""}${n.text}${n.ref ? ` (${n.ref})` : ""}`;

function navText(nav) {
  const { tasks: t, goals: g } = nav;
  const lines = [
    `Tasks: ${t.open} open · ${t.needsYou} need you · ${t.review} in review · ${t.working} working`,
    `Goals: ${g.open} open · ${g.running} running · ${g.sleeping} sleeping · ${g.paused} paused · ${g.needsYou} need you`,
  ];
  if (nav.activeGoals.length) lines.push("", "## Goals", ...nav.activeGoals.map((a) => `◎ ${a.id} ${a.title} — ${a.heartbeat}`));
  if (nav.needs.length) lines.push("", "## Needs you", ...nav.needs.slice(0, 10).map(needLine));
  lines.push("", `Today: $${Number(nav.today.costUsd ?? 0).toFixed(2)} · ${compactNumber(nav.today.tokens)} tokens`);
  return lines.join("\n");
}

/** `bh nav [--json]`. */
export function runNavCli({ root, sub, flags, out }) {
  if (sub && !String(sub).startsWith("-")) throw new UsageError("bh nav [--json]");
  return out(flags, navData(root), navText);
}
