// Handover documents: what a fresh lead conversation starts from. A kickoff (a new task's lead,
// with the request and the user's recent words from the thread it came from), a rotation (a
// lead's conversation started over) or a cycle (a Goal's next round). Six sections, always all
// present; the conversation tail is the last two user and two lead turns, in the order they
// happened, with the lead's noise (long code, JSON, stack traces, long lines) collapsed.

import * as T from "./tasks.mjs";
import * as Q from "./ask.mjs";
import * as G from "./goal.mjs";
import * as P from "./plans.mjs";
import { taskCwd } from "./workspace.mjs";
import { readTurns } from "./convo.mjs";
import { isGoalThread } from "./workthread.mjs";

export const HANDOVER_KINDS = ["kickoff", "rotation", "cycle"];
const TOTAL_CAP = 6000;
const REQUEST_CAP = 1500;
const LINE_CAP = 400;
const LINE_KEEP = 200;
const CODE_MAX = 12;
const JSON_MAX = 8;
const TOOLS_SHOWN = 6;
const DECISIONS = 10;
const STACK_LINE = /^\s*at\s+|^\s*File\s+"/;

// ── Collapsing a turn ────────────────────────────────────────────────────────────────────

const capLine = (line) => (line.length > LINE_CAP ? `${line.slice(0, LINE_KEEP)} …[+${line.length - LINE_KEEP} chars]` : line);

/** A fenced block starting at `i`: { end, lang, body } (end is its closing line, or the last line). */
function fenceAt(lines, i) {
  const m = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(lines[i]);
  if (!m) return null;
  let end = i + 1;
  while (end < lines.length && !lines[end].trim().startsWith(m[1])) end++;
  return { end: Math.min(end, lines.length - 1), lang: m[2] || "text", body: Math.max(0, Math.min(end, lines.length) - i - 1) };
}

/** A multi-line JSON object or array starting at `i`: its last line's index, or -1. */
function jsonEnd(lines, i) {
  const m = /^(\s*)[[{]\s*(?:"|$)/.exec(lines[i]);
  if (!m) return -1;
  for (let j = i + 1; j < lines.length; j++) if (/^\s*[\]}][,;]?\s*$/.test(lines[j]) && lines[j].search(/\S/) === m[1].length) return j;
  return -1;
}

/** How many lines from `i` belong to a stack trace, and how many of them are frames. */
function stackRun(lines, i) {
  let j = i;
  let frames = 0;
  while (j < lines.length && (STACK_LINE.test(lines[j]) || (/^\s*File\s+"/.test(lines[j - 1] ?? "") && /^\s+\S/.test(lines[j])))) {
    if (STACK_LINE.test(lines[j])) frames++;
    j++;
  }
  return { end: j, frames };
}

/** One collapsed block at `i` of a lead's turn: { text, next }, or null when line `i` starts none. */
function collapsedBlock(lines, i, out) {
  const fence = fenceAt(lines, i);
  if (fence) return fence.body > CODE_MAX ? { text: `[code: ${fence.lang}, ${fence.body} lines]`, next: fence.end + 1 } : { text: lines.slice(i, fence.end + 1).map(capLine).join("\n"), next: fence.end + 1 };
  const end = jsonEnd(lines, i);
  if (end >= 0 && end - i + 1 > JSON_MAX) return { text: `[json: ${end - i + 1} lines]`, next: end + 1 };
  const stack = STACK_LINE.test(lines[i]) ? stackRun(lines, i) : null;
  if (!stack || stack.frames < 3) return null;
  const lead = i > 0 && out.length && out.at(-1) === lines[i - 1] && lines[i - 1].trim() ? out.pop() : lines[i];
  return { text: `[stack trace: ${capLine(lead.trim())}]`, next: stack.end };
}

/** A turn as a handover shows it: a user's words whole (long lines capped), a lead's with its noise collapsed and its tool calls noted. */
export function collapse(text, tools = [], { isUser = false } = {}) {
  const lines = String(text ?? "").replace(/\r/g, "").split("\n");
  if (isUser) return lines.map(capLine).join("\n");
  const out = [];
  for (let i = 0; i < lines.length;) {
    const block = collapsedBlock(lines, i, out);
    out.push(block ? block.text : capLine(lines[i]));
    i = block ? block.next : i + 1;
  }
  return `${out.join("\n").trim()}${toolsNote(tools)}`;
}

function toolsNote(tools) {
  const list = (Array.isArray(tools) ? tools : []).map((t) => String(t).trim()).filter(Boolean);
  if (!list.length) return "";
  const shown = list.slice(-TOOLS_SHOWN);
  const more = list.length > TOOLS_SHOWN ? `; +${list.length - TOOLS_SHOWN} more` : "";
  return `\n[${shown.join("; ")}${more}]`;
}

// ── Sections ─────────────────────────────────────────────────────────────────────────────

const none = (lines) => (lines.length ? lines.join("\n") : "None.");
const tryRead = (fn, fallback) => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

function stateSummary(root, task, threadId, marker) {
  if (!task) return [`Thread ${threadId}: no task record.`, marker?.reason ? `Why: ${marker.reason}.` : "Read the board and steps before acting."];
  const steps = task.steps ?? [];
  const done = steps.filter((s) => s.status === "done" || s.status === "skipped").length;
  const first = marker?.kind === "planned"
    ? `Previous plan ${tryRead(() => P.loadPlan(root, marker.plan).title, marker.plan ?? "")} became task ${task.title}; it starts now.`
    : marker?.kind === "done" ? `${task.title}: done.` : `${task.title} is ${task.status}${isGoalThread(task) ? ` (goal ${task.goal?.status ?? task.goal?.state ?? "unknown"}, round ${task.goal?.iteration ?? task.goal?.cycle ?? 0})` : ""}.`;
  return [first, `${done}/${steps.length} steps finished. Request: ${String(task.request ?? "").replace(/\s+/g, " ").slice(0, 200)}`];
}

function whereLines(root, task, threadId) {
  if (!task) return [];
  const check = tryRead(() => T.checks(root, task.id), []).at(-1);
  const lines = [
    `Branch: ${task.git?.branch ?? "none"}`,
    `Worktree: ${taskCwd(task, root)}`,
    `Base: ${String(task.git?.base ?? task.base ?? "unknown").slice(0, 7)}`,
    `Last bh check: ${check ? `${check.exit === 0 ? "passed" : `failed (exit ${check.exit})`} on ${String(check.head ?? "?").slice(0, 7)}` : "none yet"}`,
    ...(task.steps ?? []).map((s) => `${s.n}. ${s.title} — ${s.status}`),
    ...milestoneLines(task),
  ];
  const goal = isGoalThread(task) ? tryRead(() => G.goalHandoff(root, threadId), "") : "";
  return goal ? [...lines, goal] : lines;
}

/** A Goal's milestones, one line each (the active one is the one the lead works on). */
function milestoneLines(task) {
  const list = Array.isArray(task.goal?.milestones) ? task.goal.milestones : [];
  if (!list.length) return [];
  return ["Milestones:", ...list.map((m) => `M${m.n}. ${m.title} — ${m.status}${m.doneWhen ? ` (done when: ${m.doneWhen})` : ""}`)];
}

const decisionLines = (root, task) => (task ? tryRead(() => T.board(root, task.id, { kinds: ["decision", "rejected"] }), []).slice(-DECISIONS).map(T.boardLine) : []);
const answeredLines = (root, threadId) => tryRead(() => Q.answeredForThread(root, threadId), []).map((q) => Q.answersText(q));

/** The last two user and two lead turns, merged in the order they happened. */
function tailLines(root, thread, sinceTurn) {
  const turns = tryRead(() => readTurns(root, thread, { since: sinceTurn }), []);
  const picked = [...turns.filter((t) => t.role === "user").slice(-2), ...turns.filter((t) => t.role === "lead").slice(-2)].sort((a, b) => a.n - b.n);
  return picked.map((t) => `[${t.n}] ${t.from ?? t.role} (${t.role}): ${collapse(t.text, t.tools, { isUser: t.role === "user" })}`);
}

function nextLine(kind, task, next) {
  if (kind === "kickoff") return "Plan the steps.";
  if (kind === "cycle") return String(next ?? task?.goal?.lastCycle?.next ?? "").trim() || "Continue next cycle.";
  const open = (task?.steps ?? []).find((s) => s.status !== "done" && s.status !== "skipped");
  return open ? `Step ${open.n}: ${open.title} (${open.status}).` : "Review and resolve.";
}

function render({ title, threadId, kind, intro, where, decisions, answered, tail, next }) {
  return [
    `## Handover: ${title} (${threadId}, ${kind})\n${intro || "None."}`,
    `## Where things are\n${none(where)}`,
    `## Decisions and rejected approaches\n${none(decisions)}`,
    `## Questions answered\n${none(answered)}`,
    `## Recent Conversation Tail\n${none(tail)}`,
    `## Next\n${next}`,
  ].join("\n\n");
}

/** Within 6,000 characters: the oldest decisions go first, then the request is shortened. The tail and answers always stay. */
function capped(parts) {
  let doc = render(parts);
  while (doc.length > TOTAL_CAP && parts.decisions.length) {
    parts.decisions = parts.decisions.slice(1);
    doc = render(parts);
  }
  if (doc.length > TOTAL_CAP && parts.intro.length > REQUEST_CAP) {
    parts.intro = `${parts.intro.slice(0, REQUEST_CAP)} …[request shortened]`;
    doc = render(parts);
  }
  return doc;
}

/** The handover for a thread: kind `kickoff`, `rotation` or `cycle`. */
export function buildHandover(root, { threadId, kind = "rotation", sourceThread = null, sinceTurn = 0, next = null, marker = null } = {}) {
  if (!threadId) throw new Error("A handover needs a thread id.");
  if (!HANDOVER_KINDS.includes(kind)) throw new Error(`A handover is one of: ${HANDOVER_KINDS.join(", ")}.`);
  const task = tryRead(() => T.loadTask(root, threadId), null);
  return capped({
    title: task?.title ?? threadId,
    threadId,
    kind,
    intro: kind === "kickoff" ? String(task?.request ?? "").trim() : stateSummary(root, task, threadId, marker).join("\n"),
    where: whereLines(root, task, threadId),
    decisions: decisionLines(root, task),
    answered: answeredLines(root, threadId),
    tail: tailLines(root, kind === "kickoff" ? sourceThread ?? "main" : threadId, Number(sinceTurn) || 0),
    next: nextLine(kind, task, next),
  });
}
