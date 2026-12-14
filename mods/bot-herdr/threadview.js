// Pure view models for Threads, the peek drawer, the goal row and the status bar: they shape
// `bh thread list|show|peek` and `bh goal progress` answers into what the views draw, and never
// throw on corrupt, legacy or missing data (a bad record is dropped, a bad field reads as empty).
// No gpui-kit, gpui-base or herdr imports, so `npm test` fuzzes every function here.

import { machineKind } from "./machinefold.js";

/** The states, in the order the thread list groups them: what needs you first; a Goal between cycles sleeps. */
export const STATE_ORDER = ["needsYou", "review", "working", "sleeping", "paused", "done", "failed", "idle"];

/** Each group's heading in the thread list. */
export const GROUP_LABELS = {
  needsYou: "Needs you",
  review: "Review",
  working: "Working",
  sleeping: "Sleeping",
  paused: "Paused",
  done: "Done",
  failed: "Failed",
  idle: "Idle",
};

/** A thread's tabs, in order (threadTabs drops Plan outside planning and names Steps Milestones on a Goal). */
export const SUB_TABS = [
  { id: "plan", label: "Plan" },
  { id: "conversation", label: "Conversation" },
  { id: "steps", label: "Steps" },
  { id: "changes", label: "Changes" },
  { id: "agents", label: "Agents" },
];

/** The Orchestrator's chat, pinned at the top of the thread list. */
export const ORCHESTRATOR = "orchestrator";

/** How many conversation entries and peek output lines are drawn at once. */
export const SHOWN_ENTRIES = 40;
export const PEEK_LINES = 5;

/** Reads a property without throwing on null, primitives or hostile getters. */
function get(value, key) {
  if (value === null || value === undefined) return undefined;
  try {
    return value[key];
  } catch {
    return undefined;
  }
}

/** A value as text: strings as they are, numbers in decimal, anything else empty. */
export function text(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

/** A value as a list: an array as it is, anything else empty. */
export const list = (value) => (Array.isArray(value) ? value : []);

/** A finite, non-negative number, else 0. */
export const num = (value) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

/** A state the design language knows, else idle. */
export const stateOf = (value) => (STATE_ORDER.includes(/** @type {string} */ (value)) ? /** @type {string} */ (value) : "idle");

/** The first line of a text, folded to one line of at most `max` characters. */
export function firstLine(value, max = 140) {
  const line = text(value).split(/\r?\n/).find((l) => l.trim()) ?? "";
  const flat = line.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** An entry's one line: its first line, or (when that is only a brace or bracket, as JSON is) the whole text folded. */
export function leadLine(value, max = 140) {
  const first = firstLine(value, max);
  if (/\w/.test(first)) return first;
  const flat = text(value).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** Whether a text holds more than its first line shows. */
export function hasMore(value, max = 140) {
  const all = text(value).trim();
  return all.length > 0 && all.replace(/\s+/g, " ") !== firstLine(all, max);
}

/** "2/6" for steps or a gate, "" when there is nothing to count. */
export function fraction(done, total) {
  const t = num(total);
  return t ? `${Math.min(num(done), t)}/${t}` : "";
}

/** One thread row from bh thread list, or null when it has no id to be keyed by. */
export function threadRow(raw) {
  const id = text(get(raw, "id"));
  if (!id) return null;
  const steps = get(raw, "steps");
  const summary = get(raw, "summary");
  const kind = text(get(raw, "kind"));
  const goal = get(raw, "goal");
  return {
    id,
    kind: kind === "plan" || kind === "goal" ? kind : "task",
    title: text(get(raw, "title")) || id,
    state: rowState(get(raw, "state"), goal),
    agents: list(get(raw, "agents")).map(text).filter(Boolean),
    steps: fraction(get(steps, "done"), get(steps, "total")),
    age: text(get(raw, "age")),
    summary: firstLine(typeof summary === "string" ? summary : get(summary, "text")),
    goal: Boolean(get(raw, "goal")),
    planId: text(get(raw, "planId")),
    stage: text(get(raw, "stage")),
    heartbeat: text(get(raw, "heartbeat")),
    status: text(get(raw, "status")),
    milestone: milestoneOf(goal),
    branch: text(get(raw, "branch")),
    path: text(get(raw, "path")),
  };
}

/** A row's state: the engine's, except that a Goal between cycles reads as sleeping, not idle. */
function rowState(state, goal) {
  const s = stateOf(state);
  return s === "idle" && text(get(goal, "state")) === "sleeping" ? "sleeping" : s;
}

/** A Goal's milestone in hand, { at, total } (at counts from 1), or null without milestones. */
export function milestoneOf(goal) {
  const all = list(get(goal, "milestones"));
  if (!all.length) return null;
  const shipped = all.filter((m) => ["done", "shipped", "resolved"].includes(text(get(m, "status")))).length;
  return { at: Math.min(all.length, shipped + 1), total: all.length };
}

/** Goal status + heartbeat without repeating the leading state word (e.g. "Sleeping · next in 42m"). */
function goalStatusMeta(word, beat) {
  if (!beat) return word;
  const low = beat.toLowerCase();
  const w = word.toLowerCase();
  if (low === w || low.startsWith(`${w} ·`) || low.startsWith(`${w} `) || (w === "working" && low.startsWith("running"))) return beat;
  return `${word} · ${beat}`;
}

/** A list row's second line: "2/5 steps · Working" for a task, "Milestone 2 of 4 · Sleeping · next in 42m" for a goal. */
export function rowMeta(row) {
  const word = GROUP_LABELS[stateOf(get(row, "state"))] ?? "Idle";
  if (get(row, "kind") === "goal") {
    const m = get(row, "milestone");
    const at = m ? `Milestone ${num(get(m, "at"))} of ${num(get(m, "total"))}` : "";
    return [at, goalStatusMeta(word, text(get(row, "heartbeat")))].filter(Boolean).join(" · ");
  }
  const steps = text(get(row, "steps"));
  return [steps ? `${steps} steps` : "", word].filter(Boolean).join(" · ");
}

/** The tabs a thread shows: Plan only while it is being planned, Milestones in place of Steps on a Goal. */
export function threadTabs(row) {
  const goal = get(row, "kind") === "goal";
  const planning = text(get(row, "stage")) === "planning";
  return SUB_TABS
    .filter((t) => t.id !== "plan" || planning)
    .map((t) => (t.id === "steps" && goal ? { id: "steps", label: "Milestones" } : t));
}

/** Every keyable thread row in an answer (or a bare list), once each. */
export function threadRows(answer) {
  const raw = Array.isArray(answer) ? answer : list(get(answer, "threads"));
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const row = threadRow(item);
    if (!row || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
}

/** Whether a row matches the search: its title, id, summary or one of its agents. */
export function matches(row, query) {
  const q = text(query).trim().toLowerCase();
  if (!q) return true;
  const hay = [row?.title, row?.id, row?.summary, ...list(row?.agents)].map(text).join(" ").toLowerCase();
  return hay.includes(q);
}

/** The states the rows are in, with how many each: { needsYou: 2, working: 1 }. Zeros left out. */
export function stateCounts(rows) {
  const out = {};
  for (const row of list(rows)) {
    const s = stateOf(row?.state);
    out[s] = (out[s] ?? 0) + 1;
  }
  return out;
}

/** The thread list in its groups, needs-you first, after the search and the one state filter. */
export function groupThreads(rows, { query = "", state = null } = {}) {
  const shown = list(rows).filter((r) => r && matches(r, query) && (!state || r.state === state));
  return STATE_ORDER
    .map((s) => ({ state: s, label: GROUP_LABELS[s], rows: shown.filter((r) => r.state === s) }))
    .filter((g) => g.rows.length > 0);
}

/** The rows in the order they are drawn: what J and K walk through. */
export const drawnOrder = (groups) => list(groups).flatMap((g) => list(g?.rows));

/** A sub-tab id the thread view knows, else Conversation. */
export const subOrDefault = (sub) => (SUB_TABS.some((t) => t.id === sub) ? sub : "conversation");

/** The one-line breadcrumb: Threads › <title> › <sub-tab>. */
export function breadcrumb(title, sub) {
  const tab = SUB_TABS.find((t) => t.id === sub);
  return ["Threads", text(title) || "Thread", ...(tab ? [tab.label] : [])];
}

/** The word a conversation entry carries, muted, in place of a pill. */
function entryWord(raw) {
  const kind = text(get(raw, "kind"));
  if (kind === "board") return text(get(raw, "boardKind")) || "note";
  if (kind === "comment") return "comment";
  if (kind === "question") return "question";
  return "reply";
}

/** Normalises an event or entry's `images` list into `[{ image, file, label }]`, dropping empty items. */
export function eventImages(raw) {
  const items = Array.isArray(raw) ? raw : list(get(raw, "images"));
  return items.map((item) => {
    if (typeof item === "string") {
      const p = item.trim();
      return p ? { image: p, file: p, label: "" } : null;
    }
    const imgPath = text(get(item, "image")).trim();
    const filePath = text(get(item, "file")).trim() || text(get(item, "path")).trim();
    if (!imgPath && !filePath) return null;
    const label = text(get(item, "label")).trim() || text(get(item, "title")).trim();
    return { image: imgPath || filePath, file: filePath || imgPath, label };
  }).filter(Boolean);
}

/** One conversation entry: type word, author, time, first line, images, and whether it expands. */
export function conversationEntry(raw, i) {
  const body = text(get(raw, "text"));
  const images = eventImages(raw);
  if (!body.trim() && !images.length) return null;
  const at = text(get(raw, "at"));
  const ref = text(get(raw, "ref"));
  return {
    key: `${ref || at || "e"}-${i}`,
    word: entryWord(raw),
    from: text(get(raw, "from")) || "the team",
    to: text(get(raw, "to")),
    at,
    first: leadLine(body),
    more: hasMore(body),
    machine: Boolean(machineKind(body)),
    text: body,
    role: entryRole(raw),
    images,
  };
}

/** Who speaks an entry: the user and the thread's lead talk in bubbles; workers, notes and the board are activity. */
function entryRole(raw) {
  const role = text(get(raw, "role"));
  if (role === "user" || role === "lead") return role;
  if (text(get(raw, "kind")) === "comment") return "user";
  return role === "system" ? "system" : "worker";
}

/**
 * The conversation as the thread view draws it: user and lead turns stay bubbles, and each run
 * of worker or board turns folds into one activity row ({ kind: "activity", key, items, line }).
 */
export function foldActivity(entries) {
  const out = [];
  for (const e of list(entries).filter(Boolean)) {
    if (e.role === "user" || e.role === "lead") {
      out.push({ kind: "turn", key: e.key, entry: e });
      continue;
    }
    const last = out.at(-1);
    if (last?.kind === "activity") last.items.push(e);
    else out.push({ kind: "activity", key: `act-${e.key}`, items: [e] });
  }
  return out.map((r) => (r.kind === "activity" ? { ...r, line: activityLine(r.items) } : r));
}

/** An activity row's one line: who, how many turns, the newest line ("Dev · 3 updates · Read src/route.js"). */
export function activityLine(items) {
  const all = list(items);
  const last = all.at(-1);
  if (!last) return "";
  const who = [...new Set(all.map((e) => text(get(e, "from"))).filter(Boolean))];
  const many = all.length > 1 ? `${all.length} updates` : text(get(last, "word"));
  return [who.slice(0, 2).join(", ") + (who.length > 2 ? ` +${who.length - 2}` : ""), many, text(get(last, "first"))].filter(Boolean).join(" · ");
}

/** The thread's conversation, newest last, the last `max` entries. */
export function conversation(show, max = SHOWN_ENTRIES) {
  const raw = list(get(get(show, "conversation"), "entries"));
  const out = raw.map((e, i) => conversationEntry(e, i)).filter(Boolean);
  return out.slice(Math.max(0, out.length - max));
}

/** The thread's plan document, or null when it has none. */
export function planModel(show) {
  const plan = get(show, "plan");
  const markdown = text(get(plan, "markdown"));
  const id = text(get(plan, "id"));
  if (!id && !markdown) return null;
  return { id, title: text(get(plan, "title")) || id, status: text(get(plan, "status")), round: num(get(plan, "round")), markdown, plan };
}

/** The thread's steps: number, title, agent, state word. */
export function stepsModel(show) {
  const steps = get(show, "steps");
  const items = list(get(steps, "items") ?? steps).map((s, i) => ({
    n: num(get(s, "n")) || i + 1,
    title: text(get(s, "title")) || `Step ${i + 1}`,
    agent: text(get(s, "agent")),
    status: text(get(s, "status")) || "todo",
  }));
  return { done: fraction(get(steps, "done"), get(steps, "total")), items };
}

/** The thread's diff stat: files with +/−, the totals, and whether git could answer. */
export function changesModel(show) {
  const ch = get(show, "changes");
  const files = list(get(ch, "files"))
    .map((f) => ({ path: text(get(f, "path")), added: num(get(f, "added")), removed: num(get(f, "removed")) }))
    .filter((f) => f.path);
  const count = num(get(ch, "filesChanged")) || files.length;
  const added = num(get(ch, "added"));
  const removed = num(get(ch, "removed"));
  return {
    available: Boolean(get(ch, "available")) && files.length > 0,
    files,
    truncated: Boolean(get(ch, "truncated")),
    branch: text(get(ch, "branch")),
    from: text(get(ch, "from")),
    summary: count ? `${count} ${count === 1 ? "file" : "files"} · +${added} −${removed}` : "",
  };
}

/** The goal row: ◎, gate, elapsed, retries left, the judge's last reason; null for a non-Goal. */
export function goalRowModel(progress) {
  if (!get(progress, "isGoal")) return null;
  const gate = get(progress, "gate");
  const retries = get(progress, "retries");
  const left = num(get(retries, "left"));
  const paused = Boolean(get(progress, "paused")) || text(get(progress, "status")) === "paused";
  return {
    task: text(get(progress, "task")),
    title: text(get(progress, "title")) || "Goal",
    gate: fraction(get(gate, "passed"), get(gate, "total")),
    reached: Boolean(get(gate, "reached")),
    elapsed: text(get(progress, "elapsed")),
    retries: get(retries, "cap") == null ? "" : `${left} ${left === 1 ? "retry" : "retries"} left`,
    reason: firstLine(get(progress, "lastReason"), 160),
    paused,
    stopped: text(get(progress, "status")) === "stopped",
  };
}

/** The parts of the goal row after its glyph, in reading order, empty ones left out. */
export function goalRowParts(model) {
  if (!model) return [];
  const gate = model.gate ? `${model.reached ? "Gate reached" : "Gate"} ${model.gate}` : "";
  return [gate, model.elapsed, model.retries, model.paused ? "Paused" : ""].filter(Boolean);
}

/** A question's options, as up to nine labels (strings, or { label } records). */
export function questionOptions(question) {
  return list(get(question, "options"))
    .map((o) => (typeof o === "string" ? o : text(get(o, "label"))))
    .filter(Boolean)
    .slice(0, 9);
}

/** Which option a key picks: "1"…"9" to 0…8 when that option exists, else -1. */
export function optionForKey(key, count) {
  const k = text(key);
  if (!/^[1-9]$/.test(k)) return -1;
  const i = Number(k) - 1;
  return i < num(count) ? i : -1;
}

/** "$1.82 · 58.3M tokens · 2h" from a cost record, with the formatters the caller passes. */
export function costLine(cost, { price = (n) => `$${n}`, compact = (n) => String(n), duration = (ms) => `${ms}ms` } = {}) {
  const usd = num(get(cost, "costUsd"));
  const tokens = num(get(cost, "tokens"));
  const minutes = num(get(cost, "minutes"));
  return [usd ? price(usd) : "", tokens ? `${compact(tokens)} tokens` : "", minutes ? duration(minutes * 60000) : ""].filter(Boolean).join(" · ");
}

/** The peek drawer: who it is, its line, recent output, the open question, where a reply goes. */
export function peekModel(answer, agent = null) {
  const question = get(answer, "question");
  const target = get(answer, "replyTarget");
  const summary = get(answer, "summary");
  const address = text(get(agent, "address")) || text(get(target, "address"));
  return {
    title: text(get(answer, "title")) || text(get(agent, "name")) || "Thread",
    state: stateOf(get(answer, "state") ?? get(agent, "state")),
    summary: firstLine(text(get(summary, "text")) || text(get(agent, "summary"))),
    output: list(get(answer, "output")).slice(-PEEK_LINES)
      .map((o) => ({ from: text(get(o, "from")), at: text(get(o, "at")), text: firstLine(get(o, "text"), 220) }))
      .filter((o) => o.text),
    question: question && text(get(question, "text")) ? { text: text(get(question, "text")), from: text(get(question, "from")), options: questionOptions(question) } : null,
    reply: address ? { address, name: text(get(agent, "name")) || text(get(target, "name")) || address } : null,
    harness: text(get(agent, "harness")),
    model: text(get(agent, "model")),
    cost: get(answer, "cost") ?? null,
  };
}

/** The status bar: the machine, the branch, the agent count. */
export function statusModel(space, agentList) {
  const n = list(agentList).length;
  return {
    machine: text(get(space, "machine")) || "This computer",
    branch: text(get(space, "branch")),
    agents: `${n} ${n === 1 ? "agent" : "agents"}`,
  };
}

/** The palette's key as bound ("Ctrl+Shift+P  commands"), or just "commands" without a binding. */
export function paletteHint(binding, mac = false) {
  const keys = text(get(binding, "keys"));
  if (!keys) return "commands";
  const mod = { cmd: mac ? "⌘" : "Ctrl+", ctrl: mac ? "⌃" : "Ctrl+", shift: mac ? "⇧" : "Shift+", alt: mac ? "⌥" : "Alt+", option: mac ? "⌥" : "Alt+" };
  const parts = keys.endsWith("--") ? [...keys.slice(0, -2).split("-"), "-"] : keys.split("-");
  return `${parts.map((p) => mod[p.toLowerCase()] ?? p.toUpperCase()).join("")}  commands`;
}

// ---- M6: Approvals, Diff review, View modes, Thread map, Fork -------------------------------

/** The three choices an approval card offers, in key order (1, 2, 3). */
export const APPROVAL_CHOICES = [
  { id: "once", key: "1", label: "Allow once", tone: "primary" },
  { id: "project", key: "2", label: "Allow for this project", tone: "secondary" },
  { id: "deny", key: "3", label: "Deny", tone: "secondary" },
];

const APPROVAL_IDS = new Set(["once", "project", "deny"]);

/** One pending approval record, or null when unkeyable, already answered, or unimplemented. */
export function approvalRecord(raw) {
  if (!raw || get(raw, "implemented") === false) return null;
  const id = text(get(raw, "id"));
  if (!id || text(get(raw, "status")) === "answered") return null;
  const agent = text(get(raw, "agent"));
  const from = text(get(raw, "from"));
  return {
    id,
    task: text(get(raw, "task")) || null,
    agent: agent || from || "Agent",
    from: from || agent || "Agent",
    title: text(get(raw, "title")) || "Approval needed",
    command: text(get(raw, "command")),
    kind: text(get(raw, "kind")) || "execute",
    at: num(get(raw, "at")),
  };
}

/** Pending approvals from `bh approvals list --json`; empty on null, failure or unimplemented. */
export function approvalsList(answer) {
  if (!answer || get(answer, "implemented") === false) return [];
  const raw = Array.isArray(answer) ? answer : list(get(answer, "approvals"));
  return raw.map(approvalRecord).filter(Boolean);
}

/** Pending approvals belonging to one task thread. */
export function approvalsForTask(answer, taskId) {
  const id = text(taskId);
  if (!id) return [];
  return approvalsList(answer).filter((r) => r.task === id);
}

/** Maps key "1"/"2"/"3" to an approval choice id, else null. */
export function approvalChoiceForKey(key) {
  const found = APPROVAL_CHOICES.find((c) => c.key === text(key));
  return found ? found.id : null;
}

/** `bh approvals answer <id> once|project|deny` argv, or null when invalid. */
export function approvalAnswerArgs(id, choice) {
  const cleanId = text(id).trim();
  const cleanChoice = text(choice).trim();
  if (!cleanId || !APPROVAL_IDS.has(cleanChoice)) return null;
  return ["approvals", "answer", cleanId, cleanChoice];
}

/** Stable element id for one diff line (`bh-diff-line-<path>-<new>`, or del fallback). */
export function diffLineId(path, newLine, oldLine = null, index = 0) {
  const p = text(path);
  const n = num(newLine);
  if (n > 0) return `bh-diff-line-${p}-${n}`;
  const o = num(oldLine);
  return `bh-diff-line-${p}-del-${o > 0 ? o : index}`;
}

/** Normalises one hunk line from `bh review diff`. */
function diffRow(path, raw, index) {
  const kindRaw = text(get(raw, "kind"));
  const kind = kindRaw === "add" || kindRaw === "del" ? kindRaw : "ctx";
  const oldLine = num(get(raw, "old")) || null;
  const newLine = num(get(raw, "new")) || null;
  return {
    kind,
    gutter: kind === "add" ? "+" : kind === "del" ? "−" : " ",
    oldLine,
    newLine,
    lineId: diffLineId(path, newLine, oldLine, index),
    text: text(get(raw, "text")),
    commentable: newLine !== null && newLine > 0,
  };
}

/** Shapes `bh review diff <task> <path> --json`; null on failure or `implemented: false`. */
export function diffModel(answer) {
  if (!answer || get(answer, "implemented") === false) return null;
  const path = text(get(answer, "path"));
  const rawHunks = list(get(answer, "hunks"));
  if (!path && !rawHunks.length) return null;
  let seq = 0;
  const hunks = rawHunks.map((h) => ({
    header: text(get(h, "header")),
    rows: list(get(h, "lines")).map((l) => diffRow(path, l, seq++)),
  })).filter((h) => h.header || h.rows.length);
  return { path, truncated: Boolean(get(answer, "truncated")), hunks };
}

/** Shapes `bh review list <task> --json`; empty on failure or `implemented: false`. */
export function reviewCommentsList(answer) {
  if (!answer || get(answer, "implemented") === false) return [];
  return list(get(answer, "comments")).map((raw) => {
    const id = text(get(raw, "id"));
    const path = text(get(raw, "path"));
    const line = num(get(raw, "line"));
    const body = text(get(raw, "text"));
    if (!id || !path || !line || !body) return null;
    return { id, at: num(get(raw, "at")), path, line, text: body, state: text(get(raw, "state")) === "sent" ? "sent" : "open" };
  }).filter(Boolean);
}

/** Count of open (unsent) review comments. */
export const openReviewCount = (comments) => list(comments).filter((c) => c && c.state !== "sent").length;

/** Review comments anchored to one file and new-side line number. */
export function commentsForLine(comments, path, line) {
  const p = text(path);
  const n = num(line);
  if (!p || !n) return [];
  return list(comments).filter((c) => c && c.path === p && num(c.line) === n);
}

/** `bh review add <task> <path> <line> "<text>"` argv, or null when invalid. */
export function reviewAddArgs(task, path, line, body) {
  const t = text(task).trim();
  const p = text(path).trim();
  const n = num(line);
  const msg = text(body).trim();
  if (!t || !p || !n || !msg) return null;
  return ["review", "add", t, p, String(n), msg];
}

/** `bh review remove <task> <id>` argv, or null when invalid. */
export function reviewRemoveArgs(task, id) {
  const t = text(task).trim();
  const cid = text(id).trim();
  return t && cid ? ["review", "remove", t, cid] : null;
}

/** `bh review send <task>` argv, or null when invalid. */
export function reviewSendArgs(task) {
  const t = text(task).trim();
  return t ? ["review", "send", t] : null;
}

/** The three conversation density modes; Normal is the default. */
export const VIEW_MODES = [
  { id: "summary", label: "Summary" },
  { id: "normal", label: "Normal" },
  { id: "verbose", label: "Verbose" },
];
export const DEFAULT_VIEW_MODE = "normal";

const SUMMARY_WORDS = new Set(["question", "blocker", "approval", "decision", "done", "flag"]);

/** Valid view mode id, else Normal. */
export const viewModeOrDefault = (mode) => (VIEW_MODES.some((m) => m.id === mode) ? mode : DEFAULT_VIEW_MODE);

/** Next view mode in the cycle Summary → Normal → Verbose → Summary. */
export function nextViewMode(mode) {
  const cur = viewModeOrDefault(mode);
  const i = VIEW_MODES.findIndex((m) => m.id === cur);
  return VIEW_MODES[(i + 1) % VIEW_MODES.length].id;
}

/** Filters conversation entries for the chosen view mode (Summary keeps needs-you, decisions and done). */
export function filterConversation(entries, mode = DEFAULT_VIEW_MODE) {
  const items = list(entries).filter(Boolean);
  if (viewModeOrDefault(mode) !== "summary") return items;
  return items.filter((e) => SUMMARY_WORDS.has(text(get(e, "word")).toLowerCase()) || Boolean(get(e, "needsYou")));
}

/**
 * One toast per open flag not seen before, across the polled task summaries; marks each seen so
 * it never repeats. A cleared flag leaves the summary's openFlags and so raises nothing.
 */
export function collectNewFlagToasts(tasksWithFlags, seenSet) {
  const toasts = [];
  for (const t of list(tasksWithFlags)) {
    const kind = text(get(t, "mode")).toLowerCase() === "goal" || text(get(t, "kind")).toLowerCase() === "goal" ? "goal" : "task";
    for (const f of list(get(t, "openFlags")).filter((f) => f && !f.cleared)) {
      const key = `${t.id}:${f.n}`;
      if (seenSet.has(key)) continue;
      seenSet.add(key);
      toasts.push({ key, taskId: t.id, kind, text: `Flag on ${text(t.title) || t.id}: ${firstLine(f.text)}` });
    }
  }
  return toasts;
}

/** One-line summary text for a thread detail record. */
export function threadSummary(show) {
  const s = get(show, "summary");
  return firstLine(typeof s === "string" ? s : get(s, "text"));
}

/** Maps a child record's raw state word onto the design language's state key. */
function childStateOf(raw) {
  const s = text(raw).toLowerCase();
  if (s === "open" || s === "running" || s === "active" || s === "working") return "working";
  if (s === "merged" || s === "done" || s === "closed") return "done";
  if (s === "failed" || s === "error") return "failed";
  if (s === "blocked" || s === "needsyou") return "needsYou";
  if (s === "paused") return "paused";
  return stateOf(raw);
}

/** Thread map tree from `bh thread show`: parent, children, forks, and optional `forkOf`. */
export function threadMapModel(show, { rows = [] } = {}) {
  const id = text(get(show, "id"));
  const parent = { id, title: text(get(show, "title")) || id || "Thread", state: stateOf(get(show, "state")) };
  const children = list(get(show, "children")).map((c, i) => {
    const name = text(get(c, "name")) || text(get(c, "agent"));
    if (!name) return null;
    const agent = text(get(c, "agent")) || name;
    return {
      kind: "child",
      key: name,
      rowId: `bh-thread-map-${name}`,
      name,
      agent,
      step: num(get(c, "step")),
      state: childStateOf(get(c, "state")),
      branch: text(get(c, "branch")),
      address: text(get(c, "address")),
      index: i,
    };
  }).filter(Boolean);
  const forks = list(get(show, "forks")).map((f) => {
    const fid = text(get(f, "id"));
    if (!fid) return null;
    return {
      kind: "fork",
      key: fid,
      rowId: `bh-thread-map-${fid}`,
      id: fid,
      title: text(get(f, "title")) || fid,
      state: stateOf(get(f, "state")),
    };
  }).filter(Boolean);
  const forkOfId = text(get(show, "forkOf"));
  const known = list(rows).find((r) => text(get(r, "id")) === forkOfId);
  const forkOf = forkOfId ? { id: forkOfId, title: text(get(show, "forkOfTitle")) || text(get(known, "title")) || forkOfId } : null;
  return { parent, children, forks, forkOf, hasTree: children.length > 0 || forks.length > 0 };
}

/** Prefill text for the Fork inline input: the thread's summary line, else its title. */
export function forkPrefill(detail, row = null) {
  return threadSummary(detail) || firstLine(get(row, "summary")) || firstLine(get(detail, "title"));
}

/** `bh thread fork <id> "<text>"` argv, or null when missing id or context. */
export function forkArgs(id, carry) {
  const tid = text(id).trim();
  const body = text(carry).trim();
  return tid && body ? ["thread", "fork", tid, body] : null;
}

// ---- Phase 4: the unified thread pane's header and Agents tab ----------------------------------

/** The header's actions for a thread: Task Pause|Resume, Resolve, Reopen once resolved; Goal Pause|Resume, Wake now, Archive. */
export function threadActions(show) {
  const status = text(get(show, "status"));
  const goal = get(show, "kind") === "goal";
  const paused = status === "paused" || text(get(get(show, "goal"), "state")) === "paused";
  const pause = paused ? { id: "resume", label: "Resume" } : { id: "pause", label: "Pause" };
  if (goal) {
    const over = ["done", "archived"].includes(status) || ["archived", "resolved"].includes(text(get(get(show, "goal"), "state")));
    return over ? [] : [pause, { id: "wake", label: "Wake now" }, { id: "archive", label: "Archive", danger: true }];
  }
  if (status === "resolved") return [{ id: "reopen", label: "Reopen" }];
  if (status === "done" || status === "abandoned") return [];
  return [pause, { id: "resolve", label: "Resolve" }];
}

/** "$0.42 · 38% context" from a cost record (context only when the engine reports it); "" when nothing is known. */
export function spendLine(cost, price = (n) => `$${n.toFixed(2)}`) {
  const usd = num(get(cost, "costUsd"));
  const pct = num(get(cost, "contextPct"));
  return [usd ? price(usd) : "", pct ? `${Math.round(pct)}% context` : ""].filter(Boolean).join(" · ");
}

/** The branch chip: its label ("bh/<branch>" as the engine names it) and the full worktree path for its tooltip. */
export function branchChip(show) {
  const branch = text(get(show, "branch")) || text(get(get(show, "changes"), "branch"));
  if (!branch) return null;
  return { label: branch, path: text(get(show, "path")) || branch };
}

/** A live terminal's state word for the Agents tab. */
function liveWord(t) {
  const s = text(get(t, "status")).toLowerCase();
  if (s === "working" || s === "busy") return "Working";
  if (s === "blocked" || s === "waiting") return "Waiting";
  return "Idle";
}

/** A child record's state word for the Agents tab. */
const childWord = (raw) => GROUP_LABELS[childStateOf(raw)] ?? "Idle";

/**
 * The thread's own agents, one row each: its children and named agents from `bh thread show`,
 * then every live terminal labelled `bot-herdr.thread=<id>` (the caller drops the wake daemon).
 * Each row: { name, agent, status, activity, address }.
 */
export function threadAgentRows(show, terminals, threadId) {
  const id = text(threadId);
  const rows = new Map();
  const put = (name, patch) => {
    const key = text(name).toLowerCase();
    if (!key) return;
    rows.set(key, { name: text(name), agent: text(name), status: "Idle", activity: "", address: "", ...(rows.get(key) ?? {}), ...patch });
  };
  const steps = list(get(get(show, "steps"), "items"));
  for (const c of list(get(show, "children"))) {
    const step = steps.find((s) => num(get(s, "n")) === num(get(c, "step")));
    put(get(c, "name") || get(c, "agent"), { agent: text(get(c, "agent")) || text(get(c, "name")), status: childWord(get(c, "state")), activity: step ? `Step ${num(get(step, "n"))} · ${text(get(step, "title"))}` : "" });
  }
  for (const a of list(get(show, "agents"))) if (!rows.has(text(a).toLowerCase())) put(a, {});
  for (const t of list(terminals)) {
    const labels = get(t, "labels");
    if (!id || text(get(labels, "bot-herdr.thread")) !== id) continue;
    const role = text(get(labels, "bot-herdr.role"));
    put(get(t, "name") || get(t, "address"), { status: liveWord(t), address: text(get(t, "address")), activity: firstLine(get(t, "title"), 90) || (role === "sub" ? "Leads this thread" : ""), ...(role === "sub" ? { lead: true } : {}) });
  }
  return [...rows.values()];
}

/** The address of the thread's live lead (its terminal labelled role=sub), or null while it sleeps. */
export function leadAddress(terminals, threadId) {
  const id = text(threadId);
  const t = list(terminals).find((x) => text(get(get(x, "labels"), "bot-herdr.thread")) === id && text(get(get(x, "labels"), "bot-herdr.role")) === "sub" && text(get(x, "state")) !== "dead");
  return t ? text(get(t, "address")) || null : null;
}
