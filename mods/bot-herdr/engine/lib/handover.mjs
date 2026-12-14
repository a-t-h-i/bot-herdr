// Handover documents: what a fresh lead conversation starts from. A kickoff (a new task's lead,
// with the request and the user's recent words from the thread it came from), a rotation (a
// lead's conversation started over) or a cycle (a Goal's next round). Six sections, always all
// present; the conversation tail is the last two user and two lead turns, in the order they
// happened, with the lead's noise (long code, JSON, stack traces, long lines) collapsed.

import { rmSync } from "node:fs";
import { basename, join } from "node:path";
import { exists, listDir, readText, store, writeText } from "./core.mjs";
import * as T from "./tasks.mjs";
import * as Q from "./ask.mjs";
import * as G from "./goal.mjs";
import * as P from "./plans.mjs";
import { taskCwd } from "./workspace.mjs";
import { readTurns } from "./convo.mjs";
import { isGoalThread } from "./workthread.mjs";

export const HANDOVER_KINDS = ["kickoff", "rotation", "cycle"];
export const HANDOVER_FILE_RE = /^(?:kickoff|handover-[^/]+|rotation-[^/]+)\.md$/i;
const TOTAL_CAP = 6000;
const REQUEST_CAP = 1500;
const LINE_CAP = 400;
const LINE_KEEP = 200;
const CODE_MAX = 12;
const JSON_MAX = 8;
const TOOLS_SHOWN = 6;
const DECISIONS = 10;
const STACK_LINE = /^\s*at\s+|^\s*File\s+"/;

// ── Handover file lifecycle ──────────────────────────────────────────────────────────────

/** Directory holding a thread's transient handover files (.bot-herdr/threads/<threadId>). */
export const threadHandoverDir = (root, threadId) => store(root, "threads", threadId);

/** Full paths of existing handover files for `threadId` matching HANDOVER_FILE_RE. */
export function listHandoverFiles(root, threadId) {
  if (!threadId) return [];
  const dir = threadHandoverDir(root, threadId);
  return listDir(dir)
    .filter((d) => d.isFile() && HANDOVER_FILE_RE.test(d.name))
    .map((d) => join(dir, d.name))
    .sort();
}

/** Deletes all matching handover files for `threadId` (except `keep` basename if given; scoped to `prefix` if given). */
export function cleanupThreadHandovers(root, threadId, { keep = null, prefix = null } = {}) {
  const pre = prefix ? String(prefix).toLowerCase() : "";
  const deleted = [];
  for (const file of listHandoverFiles(root, threadId)) {
    const name = basename(file);
    if (keep && name === keep) continue;
    if (pre && !name.toLowerCase().startsWith(pre)) continue;
    rmSync(file, { force: true });
    deleted.push(file);
  }
  return deleted;
}

/** Deletes any superseded handover files for `threadId`, writes `filename`, and returns its path. */
export function writeHandoverFile(root, threadId, filename, text, { prefix = null } = {}) {
  cleanupThreadHandovers(root, threadId, { prefix });
  const file = join(threadHandoverDir(root, threadId), filename);
  writeText(file, text);
  return file;
}

/** Reads `filePath` if it exists, deletes it immediately, and returns its contents (or ""). */
export function consumeHandoverFile(filePath) {
  if (!filePath || !exists(filePath)) return "";
  const text = readText(filePath);
  rmSync(filePath, { force: true });
  return text;
}

/** Deletes all matching handover files in `threadHandoverDir(root, threadId)` and returns deleted paths. */
export function consumeThreadHandovers(root, threadId, { prefix = null } = {}) {
  return cleanupThreadHandovers(root, threadId, { prefix });
}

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

function projectOpenQuestions(root) {
  const project = Q.canonicalProjectDir(root);
  return tryRead(() => Q.openQuestions(), []).filter((q) => !q.cwd || Q.canonicalProjectDir(q.cwd) === project);
}

const openThreadsOf = (root) => tryRead(() => T.listTasks(root), []).filter((t) => !t.archived && t.status !== "done" && t.status !== "abandoned");
const activePlansOf = (root) => tryRead(() => P.listPlans(root), []).filter((p) => !p.archived && p.status !== "archived");

function pendingQuestionLines(questions) {
  if (!questions.length) return [];
  return ["Pending questions:", ...questions.map((q) => `- ${q.id}${q.thread ? ` (${q.thread})` : ""}: ${q.title || q.questions?.[0]?.text || "open question"}`)];
}

function mainSummary(openThreads, activePlans, pendingQs, marker) {
  const lines = [`Main orchestrator: ${openThreads.length} open thread(s), ${activePlans.length} active plan(s), ${pendingQs.length} pending question(s).`];
  if (marker?.reason) lines.push(`Why: ${marker.reason}.`);
  return lines.join("\n");
}

function mainWhereLines(openThreads, activePlans, pendingQs) {
  const lines = [];
  if (openThreads.length) lines.push("Open threads:", ...openThreads.map((t) => `- ${t.id} (${isGoalThread(t) ? "goal" : "task"}, ${t.status}): ${t.title}`));
  if (activePlans.length) lines.push("Active plans:", ...activePlans.map((p) => `- ${p.id} (${p.status}): ${p.title}`));
  lines.push(...pendingQuestionLines(pendingQs));
  return lines;
}

function mainDecisionLines(root, openThreads) {
  const all = [];
  for (const t of openThreads) {
    for (const e of tryRead(() => T.board(root, t.id, { kinds: ["decision", "rejected"] }), [])) {
      all.push({ at: String(e.at ?? ""), line: `[${t.id}] ${T.boardLine(e)}` });
    }
  }
  return all.sort((a, b) => a.at.localeCompare(b.at)).slice(-DECISIONS).map((x) => x.line);
}

function whereLines(root, task, threadId) {
  const pending = pendingQuestionLines(projectOpenQuestions(root).filter((q) => q.thread === threadId));
  if (!task) return pending;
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
  return [...lines, ...(goal ? [goal] : []), ...pending];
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

const ESSENTIAL_WHERE = /^(?:Open threads|Active plans|Pending questions):$/;

/** Removes the oldest removable line from `where`; when `keepEssential` is true, keeps open threads/plans/pending questions. */
function dropOldestWhere(lines, keepEssential) {
  let inEssential = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (ESSENTIAL_WHERE.test(line)) {
      inEssential = true;
      if (!keepEssential) return [...lines.slice(0, i), ...lines.slice(i + 1)];
      continue;
    }
    if (inEssential && line.startsWith("- ")) {
      if (!keepEssential) return [...lines.slice(0, i), ...lines.slice(i + 1)];
      continue;
    }
    inEssential = false;
    return [...lines.slice(0, i), ...lines.slice(i + 1)];
  }
  return null;
}

function hardCap(doc, next) {
  if (doc.length <= TOTAL_CAP) return doc;
  const footer = `\n\n## Next\n${next}`;
  const budget = Math.max(0, TOTAL_CAP - footer.length - 16);
  return `${doc.slice(0, budget)} …[truncated]${footer}`.slice(0, TOTAL_CAP);
}

/** Always <= 6,000 characters: trims oldest decisions, shortens intro, trims non-essential where lines, preserving open threads/plans/pending questions, answers, and tail. */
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
  while (doc.length > TOTAL_CAP) {
    const nextWhere = dropOldestWhere(parts.where, true);
    if (!nextWhere) break;
    parts.where = nextWhere;
    doc = render(parts);
  }
  if (doc.length > TOTAL_CAP && parts.intro.length > 200) {
    parts.intro = `${parts.intro.slice(0, 200)} …[request shortened]`;
    doc = render(parts);
  }
  while (doc.length > TOTAL_CAP) {
    const nextWhere = dropOldestWhere(parts.where, false);
    if (!nextWhere) break;
    parts.where = nextWhere;
    doc = render(parts);
  }
  while (doc.length > TOTAL_CAP && parts.tail.length > 1) {
    parts.tail = parts.tail.slice(1);
    doc = render(parts);
  }
  return hardCap(doc, parts.next);
}

/** The handover for a thread: kind `kickoff`, `rotation` or `cycle`. */
export function buildHandover(root, { threadId, kind = "rotation", sourceThread = null, sinceTurn = 0, next = null, marker = null } = {}) {
  if (!threadId) throw new Error("A handover needs a thread id.");
  if (!HANDOVER_KINDS.includes(kind)) throw new Error(`A handover is one of: ${HANDOVER_KINDS.join(", ")}.`);
  if (threadId === "main") {
    const openThreads = openThreadsOf(root);
    const activePlans = activePlansOf(root);
    const pendingQs = projectOpenQuestions(root);
    return capped({
      title: "Main",
      threadId: "main",
      kind,
      intro: mainSummary(openThreads, activePlans, pendingQs, marker),
      where: mainWhereLines(openThreads, activePlans, pendingQs),
      decisions: mainDecisionLines(root, openThreads),
      answered: answeredLines(root, "main"),
      tail: tailLines(root, "main", Number(sinceTurn) || 0),
      next: String(next ?? "").trim() || "Continue coordinating open threads, plans, and pending questions.",
    });
  }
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
