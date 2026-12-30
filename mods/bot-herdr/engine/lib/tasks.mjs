// Tasks and their boards. A task is a request the Orchestrator took on: its steps (the user's
// checklist), who works on each and for how long, the classifier's read, and a board where the
// agents post contracts, decisions, blockers, questions and what they finished.
//
// .bot-herdr/tasks/<id>/task.json, board.jsonl, reports/

import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { appendJsonl, listDir, newId, now, readJson, readJsonl, store, titleFrom, withLock, writeJson } from "./core.mjs";
import { runGit, unlinkModules } from "./workspace.mjs";

export const STATUSES = ["backlog", "active", "paused", "resolved", "done", "abandoned"];
export const STEP_STATUSES = ["todo", "active", "done", "blocked", "skipped"];
export const BOARD_KINDS = ["contract", "decision", "blocker", "question", "done", "note", "rejected", "flag"];

const dir = (root, id) => store(root, "tasks", id);
const file = (root, id) => join(dir(root, id), "task.json");
// A task's lock sits beside its folder, never inside it: deleting the folder must not remove a lock
// another command holds open (Windows refuses that delete; a waiter chokes on the missing lock),
// and a failed lookup must not leave an empty `<id>/` folder behind.
const lockTarget = (root, id) => join(store(root, "tasks"), String(id));

/** The id as a folder name, refused before anything touches the disk when it could escape the tasks store. */
function taskId(id) {
  const name = String(id);
  if (!/^[\w-]+$/.test(name)) throw new Error(`No task ${id}. \`bh task list\` shows them.`);
  return name;
}

export function loadTask(root, id) {
  const task = readJson(file(root, id));
  if (!task) throw new Error(`No task ${id}. \`bh task list\` shows them.`);
  return task;
}

export function saveTask(root, task) {
  task.updated = now();
  writeJson(file(root, task.id), task);
  return task;
}

/** A write that read the task before someone else changed it: `--if-updated` saw a newer `updated`. */
export class ConflictError extends Error {
  constructor(task, expected) {
    super(`Conflict: task ${task.id} was updated at ${task.updated} (expected ${expected}). Refresh and retry.`);
    this.name = "ConflictError";
    this.conflict = true;
    this.expected = expected;
    this.actual = task.updated;
  }
}

/** Refuses the write when the caller's `--if-updated` is not the task's current `updated`. */
function assertFresh(task, ifUpdated) {
  if (ifUpdated && task.updated !== ifUpdated) throw new ConflictError(task, ifUpdated);
}

/**
 * Changes one task under its lock: loaded fresh, changed, saved. Returns what `change` returned.
 * Two commands changing one task at once never lose an update; `ifUpdated` refuses a stale one.
 */
export function updateTask(root, id, change, { ifUpdated = null } = {}) {
  const name = taskId(id);
  return withLock(lockTarget(root, name), () => {
    const task = loadTask(root, name);
    assertFresh(task, ifUpdated);
    const result = change(task);
    saveTask(root, task);
    return result;
  });
}

/** A task with usage and time worked on it and on each of its steps, as `bh task show` gives it (the task page reads the list). */
function withUsage(root, task) {
  const saved = savedTotals(root, task);
  const use = saved && (task.steps ?? []).every((s) => saved.steps[s.n]);
  const usage = use ? null : usageOf(root, task.id);
  const steps = (task.steps ?? []).map((s) => (use
    ? { ...s, ...saved.steps[s.n] }
    : { ...s, timeMs: usage.length ? stepTime(usage, s.n) : (s.workedMs ?? 0), usage: usageTotals(usage.filter((r) => r.step === s.n)) }));
  return { ...task, steps, usage: use ? saved.usage : usageTotals(usage), timeMs: use ? saved.timeMs : worked(root, task) };
}

/**
 * A finished task's totals, kept beside it with the usage file's mtime and size: an unchanged log
 * is never read again in this process, and a later `bh` call reads only the small totals file.
 */
function savedTotals(root, task) {
  if (task.status !== "done" && task.status !== "abandoned") return null;
  let st;
  try {
    st = statSync(join(dir(root, task.id), "usage.jsonl"));
  } catch {
    return null;
  }
  const file = join(dir(root, task.id), "usage-totals.json");
  const saved = readJson(file, null);
  if (saved && saved.mtimeMs === st.mtimeMs && saved.size === st.size && saved.steps) return saved;
  const records = usageOf(root, task.id);
  const steps = Object.fromEntries((task.steps ?? []).map((s) => [s.n, { timeMs: stepTime(records, s.n), usage: usageTotals(records.filter((r) => r.step === s.n)) }]));
  const totals = { at: now(), mtimeMs: st.mtimeMs, size: st.size, usage: usageTotals(records), timeMs: worked(root, task), steps };
  try {
    writeJson(file, totals);
  } catch {}
  return totals;
}

/** Every task's `task.json`, newest `updated` first; archived ones only with `all`. */
function rawTasks(root, all) {
  return listDir(store(root, "tasks"))
    .filter((d) => d.isDirectory())
    .map((d) => readJson(join(store(root, "tasks"), d.name, "task.json")))
    .filter((t) => t && (all || !t.archived))
    .sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
}

export function listTasks(root, { all = false } = {}) {
  return rawTasks(root, all).map((t) => withUsage(root, t));
}

/** A task's spend and time for the summary list: a finished task's saved totals, else its turns (both cached). */
export function totalsOf(root, task) {
  const saved = savedTotals(root, task);
  if (saved) return { spendUsd: Number(saved.usage?.costUsd || 0), workedMs: Number(saved.timeMs || 0) };
  return { spendUsd: Number(usageTotals(usageOf(root, task.id)).costUsd || 0), workedMs: Number(worked(root, task) || 0) };
}

/** The agents a task is running now: on its active steps and its open children, once each. */
function activeAgents(steps, children) {
  const names = [
    ...steps.filter((s) => s.status === "active").map((s) => s.agent),
    ...children.filter((c) => c.state === "open").map((c) => c.agent),
  ];
  return [...new Set(names.filter((n) => n && String(n).trim()))];
}

/**
 * One row of `bh task list --summary`: progress counts, who is running, what needs the user and what
 * it cost. No steps, comments, children or request, so the workbench's polling stays small.
 */
export function taskSummary(root, task) {
  const steps = task.steps ?? [];
  const children = task.children ?? [];
  const blocked = steps.filter((s) => s.status === "blocked").length;
  const open = openComments(task).length;
  const gate = (task.gates ?? []).at(-1) ?? null;
  const { spendUsd, workedMs } = totalsOf(root, task);
  const mode = task.mode === "goal" ? "goal" : "task";
  const criteria = task.goal?.criteria ?? [];
  const goalDone = criteria.filter((c) => c.verdict === "PASS").length;
  const goalSummary = mode === "goal" && task.goal
    ? {
        status: task.goal.status ?? "running",
        done: goalDone,
        total: criteria.length,
        iteration: Number(task.goal.iteration ?? 0),
        maxSpendUsd: Number(task.goal.maxSpendUsd ?? 0) || null,
        pendingAmendment: Boolean(task.goal.pendingAmendment),
      }
    : null;
  const githubSummary = task.github
    ? {
        repo: task.github.repo ?? null,
        issues: (task.github.issues ?? []).map((i) => (typeof i === "object" ? i.number : i)).filter(Boolean),
        prNumber: task.github.prNumber ?? null,
        prUrl: task.github.prUrl ?? null,
      }
    : null;
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    mode,
    goal: goalSummary,
    github: githubSummary,
    archived: Boolean(task.archived),
    track: task.track,
    plan: task.plan ?? null,
    created: task.created,
    updated: task.updated,
    done: steps.filter((s) => s.status === "done" || s.status === "skipped").length,
    total: steps.length,
    blocked,
    openComments: open,
    needsYou: Boolean(
      task.status === "paused"
      || blocked > 0
      || open > 0
      || gate?.verdict === "CHANGES_REQUIRED"
      || gate?.verdict === "BLOCKED"
      || Boolean(task.goal?.pendingAmendment)
      || (mode === "goal" && task.goal?.status === "paused")
    ),
    running: Boolean(
      task.status === "active"
      && (steps.some((s) => s.status === "active")
        || children.some((c) => c.state === "open")
        || (mode === "goal" && task.goal?.status === "running"))
    ),
    activeAgents: activeAgents(steps, children),
    spendUsd,
    workedMs,
    latestGate: gate && { verdict: gate.verdict, round: gate.round },
    openFlags: summaryFlags(root, task),
  };
}

/** An active task's open flags, small, for the summary rows Chat polls to raise toasts. */
function summaryFlags(root, task) {
  if (task.status !== "active") return [];
  return openFlags(root, task).map((f) => ({ n: f.n, code: f.code, text: f.text, from: f.from ?? null, step: f.step ?? null }));
}

/** The lightweight rows `bh task list --summary` gives, newest first (`all`: archived ones too). */
export function listTaskSummaries(root, { all = false } = {}) {
  return rawTasks(root, all).map((t) => taskSummary(root, t));
}

/** What `bh task show --json` says the UI may offer, so it never guesses from the status alone. */
export const allowedActions = (task) => ({
  pause: task.status === "active",
  resume: task.status === "paused" || task.status === "backlog",
  done: task.mode === "goal"
    ? Boolean((task.status === "active" || task.status === "paused") && task.goal?.status === "reached")
    : task.status === "active" || task.status === "paused",
  verify: Boolean(task.mode === "goal" && task.status !== "done" && task.status !== "abandoned"),
  archive: !task.archived && task.status !== "active",
  unarchive: Boolean(task.archived),
  delete: task.status !== "active",
});

/**
 * The task a bare `bh task …` means: the one this agent is pinned to (BH_TASK, else BH_THREAD,
 * when it names a task), else the newest active one, else the newest.
 */
export function currentTask(root) {
  const pinned = process.env.BH_TASK || process.env.BH_THREAD || "";
  if (pinned && pinned !== "main" && /^[\w-]+$/.test(pinned) && existsSync(file(root, pinned))) return loadTask(root, pinned);
  const tasks = listTasks(root);
  return tasks.find((t) => t.status === "active") ?? tasks[0] ?? null;
}

/**
 * A new task.json. `kind` ("task" | "goal", default from `mode`) picks the id prefix (g- for a Goal,
 * t- for a Task) unless `idPrefix` or `id` is given; `stage` and `status` are kept as passed.
 */
export function newTask(root, { request, title, plan = null, track = "full", by = null, steps = [], mode = "task", goal = null, github = null, forkOf = null, kind = null, stage = null, status = "active", id = null, idPrefix = null }) {
  const isGoal = (kind ?? mode) === "goal";
  const task = {
    id: id ?? newId(idPrefix ?? (isGoal ? "g" : "t")),
    title: title?.trim() || titleFrom(request),
    request: String(request ?? "").trim(),
    status: STATUSES.includes(status) ? status : "active",
    mode: isGoal ? "goal" : "task",
    kind: isGoal ? "goal" : "task",
    ...(stage ? { stage } : {}),
    goal: goal ?? null,
    ...(github ? { github } : {}),
    ...(forkOf ? { forkOf } : {}),
    track,
    plan,
    by,
    created: now(),
    updated: now(),
    archived: false,
    steps: [],
    triage: null,
    qa: null,
    summary: "",
  };
  setSteps(task, steps);
  return saveTask(root, task);
}

/** Replaces the step list, keeping what is known about steps whose words did not change. */
export function setSteps(task, titles) {
  const old = task.steps ?? [];
  task.steps = titles.map((title, i) => {
    const same = old.find((s) => s.title === title);
    return same ? { ...same, n: i + 1 } : { n: i + 1, title, agent: null, status: "todo", started: null, finished: null, workedMs: 0, note: "" };
  });
  return task;
}

/** The `## Steps` list of a plan (numbered lines), as plain step titles (ignoring untrusted issue blocks). */
export function stepsFromMarkdown(md) {
  const text = String(md ?? "").replace(/<untrusted-github-issue\b[^>]*>[\s\S]*?<\/untrusted-github-issue>/gi, "");
  const at = text.search(/^#{2,3}\s+Steps\s*$/im);
  const from = at >= 0 ? text.slice(at).split("\n").slice(1) : text.split("\n");
  const steps = [];
  for (const line of from) {
    if (/^#{1,3}\s/.test(line) && steps.length) break;
    const m = /^\s*\d+[.)]\s+(.+?)\s*$/.exec(line);
    if (m) steps.push(m[1].replace(/\*\*/g, ""));
  }
  return steps;
}

/** Moves a step on: start, done, block, skip or todo. Time worked counts only while active. */
export function moveStep(task, n, to, { agent, note } = {}) {
  const step = task.steps.find((s) => s.n === Number(n));
  if (!step) throw new Error(`Task ${task.id} has no step ${n}. It has ${task.steps.length}.`);
  const map = { start: "active", done: "done", block: "blocked", skip: "skipped", todo: "todo" };
  const status = map[to] ?? to;
  if (!STEP_STATUSES.includes(status)) throw new Error(`A step can be: start, done, block, skip, todo.`);
  const t = now();
  if (step.status === "active" && status !== "active" && step.started) step.workedMs = (step.workedMs ?? 0) + (Date.parse(t) - Date.parse(step.started));
  if (status === "active") step.started = t;
  if (status === "done" || status === "skipped") step.finished = t;
  step.status = status;
  if (agent) step.agent = agent;
  if (note) step.note = note;
  if (status === "active" && task.status !== "active") task.status = "active";
  return step;
}

export function setStatus(task, status) {
  if (!STATUSES.includes(status)) throw new Error(`A task can be: ${STATUSES.join(", ")}.`);
  task.status = status;
  if (status !== "active") {
    for (const s of task.steps) if (s.status === "active") moveStep(task, s.n, "todo");
  }
  return task;
}

/**
 * Deletes a task's folder, for `bh task delete`. Not while it is active. Its worktree goes first, with
 * git's own check: git refuses when the worktree holds changes, and then nothing is deleted. Its
 * branch is kept. Returns { deleted, branch }. Under the task's lock, so `ifUpdated` sees no race.
 */
export function deleteTask(root, id, { ifUpdated = null } = {}) {
  const name = taskId(id);
  return withLock(lockTarget(root, name), () => {
    const task = loadTask(root, name);
    assertFresh(task, ifUpdated);
    if (task.status === "active") throw new Error(`${name} is active: pause or finish it first.`);
    const g = task.git;
    if (g?.mode === "worktree" && g.path && existsSync(g.path)) removeWorktree(root, g.path);
    rmSync(dir(root, name), { recursive: true, force: true });
    return { deleted: name, branch: g?.branch ?? null };
  });
}

function removeWorktree(root, path) {
  try {
    unlinkModules(path);
    runGit(root, ["worktree", "remove", path]);
  } catch (e) {
    throw new Error(`${e.message}\nCommit or discard its changes, then delete it again.`);
  }
}

/** One usage record's turn as [start, end] in ms, or null when it records no usable time. */
const turnSpan = (r) => {
  const end = Date.parse(r.at);
  return Number.isFinite(r.ms) && Number.isFinite(end) ? [end - r.ms, end] : null;
};

/** How long one step's turns took, in ms: the turns recorded on it, added up (parallel ones twice). */
export function stepTime(records, step) {
  return records.filter((r) => Number(r.step) === Number(step)).reduce((sum, r) => sum + (turnSpan(r) ? r.ms : 0), 0);
}

/** How long a task's turns took, in ms: their intervals merged, so turns that overlap count once. */
export function taskTime(records) {
  const spans = records.map(turnSpan).filter(Boolean).sort((a, b) => a[0] - b[0]);
  let [total, to] = [0, -Infinity];
  for (const [start, end] of spans) {
    if (end > Math.max(start, to)) total += end - Math.max(start, to);
    to = Math.max(to, end);
  }
  return total;
}

/** How long agents have worked on a task, in ms: its turns when it has any, else what its steps stored. */
export function worked(root, task) {
  const records = usageOf(root, task.id);
  return records.length ? taskTime(records) : (task.steps ?? []).reduce((sum, s) => sum + (s.workedMs ?? 0), 0);
}

export const REPORT_STATUSES = ["done", "partial", "blocked", "unknown"];

function normalizeImages(images) {
  if (!Array.isArray(images) || !images.length) return null;
  const list = images
    .filter((img) => img && typeof img === "object")
    .map((img) => ({ image: img.image ?? null, file: img.file ?? null, ...(img.label ? { label: String(img.label) } : {}) }))
    .filter((x) => x.image || x.file);
  return list.length ? list : null;
}

export function post(root, id, { kind, text, from = null, to = null, step = null, file = null, code = null, status = null, receipt = undefined, images = null }) {
  if (!BOARD_KINDS.includes(kind)) throw new Error(`A board post is one of: ${BOARD_KINDS.join(", ")}.`);
  const path = join(dir(root, id), "board.jsonl");
  return withLock(path, () => {
    const entry = { n: board(root, id).length + 1, at: now(), kind, from, to, text: String(text ?? "").trim() };
    // A report's entry names its step (null when it has none) and its file; other kinds keep their shape.
    if (file !== null || step !== null) Object.assign(entry, { step, file });
    // Every flag has a stable code QA's PASS report names to clear it.
    if (kind === "flag") entry.code = code || `F-${entry.n}`;
    if (status !== null) entry.status = status;
    if (receipt !== undefined) entry.receipt = receipt;
    const normalized = normalizeImages(images);
    if (normalized) entry.images = normalized;
    appendJsonl(path, entry);
    return entry;
  });
}

/** Reads a task report or gate file from the caller's root, main checkout, or task/child worktrees. */
export function readTaskFile(root, task, filePath) {
  if (!filePath) return "";
  const bases = [root, root ? dirname(store(root)) : null, task?.git?.path, ...(task?.children ?? []).map((c) => c.path)];
  const paths = isAbsolute(filePath) ? [filePath] : [...new Set(bases.filter(Boolean))].map((b) => resolve(b, filePath));
  for (const p of paths) {
    try {
      return readFileSync(p, "utf8");
    } catch {}
  }
  return "";
}

/** Whether `text` mentions `code` as a standalone token (so `TI-10` never matches `TI-1`). */
export function mentionsCode(text, code) {
  const raw = String(code ?? "").trim();
  if (!raw) return false;
  const esc = raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9_-])${esc}(?![a-z0-9_-])`, "i").test(String(text ?? ""));
}

/** A gate report's text, empty when it cannot be read. */
function gateText(root, gate, task = null) {
  return readTaskFile(root, task, gate?.file);
}

/** The PASS gate after a flag that names its code (in its summary or report), else null. */
export function flagClearedByGate(root, flagEntry, gates, task = null) {
  const code = String(flagEntry.code ?? `F-${flagEntry.n}`);
  const names = (g) => mentionsCode(`${g.summary ?? ""}\n${gateText(root, g, task)}`, code);
  return (gates ?? []).find((g) => g.verdict === "PASS" && String(g.at ?? "") >= String(flagEntry.at ?? "") && names(g)) ?? null;
}

/** Every flag on the task's board, each marked cleared or not by a later QA PASS that names it. */
export function flagStates(root, task, entries = board(root, task.id)) {
  return entries.filter((e) => e.kind === "flag").map((e) => {
    const g = flagClearedByGate(root, e, task.gates, task);
    return { ...e, cleared: Boolean(g), clearedBy: g?.from ?? null, clearedAt: g?.at ?? null };
  });
}

/** The task's flags no QA PASS has cleared yet. */
export const openFlags = (root, task, entries = board(root, task.id)) => flagStates(root, task, entries).filter((f) => !f.cleared);

/** A board entry as `bh board read` prints it. */
export const boardLine = (e) => `${e.n}. [${e.kind}]${e.from ? ` ${e.from}` : ""}${e.to ? ` → ${e.to}` : ""}: ${e.text}`;

/** A child's report: an entry on the board (the record) and, for a step, its own report on the task. */
export function report(root, id, { step = null, summary, file, from = null, to = null, status = "done", receipt = null }) {
  const text = String(summary ?? "").trim();
  if (!text) throw new Error("A report needs a one-line summary.");
  if (!REPORT_STATUSES.includes(status)) throw new Error("A report status is one of: done, partial, blocked, unknown.");
  const n = step === null || step === undefined ? null : Number(step);
  // The same report again is the same entry: a retried handoff never duplicates the record.
  const same = (e) => (e.step ?? null) === n && (e.from ?? null) === (from ?? null) && e.file === file && (e.status ?? "done") === status && e.text === text;
  const existing = board(root, id, { kinds: ["done"] }).find(same);
  if (existing) return existing;
  updateTask(root, id, (t) => {
    if (n === null) return;
    const s = t.steps.find((x) => x.n === n);
    if (!s) throw new Error(`Task ${t.id} has no step ${step}. It has ${t.steps.length}.`);
    stopClock(s, now());
    s.report = { file, summary: text, from, at: now(), status, receipt };
  });
  return post(root, id, { kind: "done", text, from, to, step: n, file, status, receipt });
}

/** Ends a step's running clock, keeping its status: only the Orchestrator marks a step done. */
function stopClock(step, at) {
  if (step.status !== "active" || !step.started) return;
  step.workedMs = (step.workedMs ?? 0) + (Date.parse(at) - Date.parse(step.started));
  step.started = null;
}

export function board(root, id, { kinds = null, since = 0 } = {}) {
  return readJsonl(join(dir(root, id), "board.jsonl")).filter((e) => e.n > since && (!kinds || kinds.includes(e.kind)));
}

/** The user's comment on a task, or on one of its steps (`step`, its number). */
export function comment(task, { step = null, text }) {
  const n = step === null || step === undefined ? null : Number(step);
  if (n !== null && !task.steps.some((s) => s.n === n)) throw new Error(`Task ${task.id} has no step ${step}. It has ${task.steps.length}.`);
  const words = String(text ?? "").trim();
  if (!words) throw new Error("A comment needs words.");
  const c = { id: nextCommentId(task.comments), step: n, quote: n === null ? "" : task.steps.find((s) => s.n === n).title, text: words, at: now(), open: true };
  task.comments = [...(task.comments ?? []), c];
  return c;
}

export const openComments = (task) => (task.comments ?? []).filter((c) => c.open);

/** A task's or a plan's skills record with `names` added to one agent's `added` list. */
export function addSkills(record, id, names) {
  const entry = record?.[id] ?? { picked: null, added: [] };
  return { ...(record ?? {}), [id]: { ...entry, added: [...new Set([...(entry.added ?? []), ...names])] } };
}

/** The next comment id: one past the highest `c<number>`, so ids stay unique after a delete. */
export const nextCommentId = (comments = []) => `c${Math.max(0, ...comments.map((c) => Number(/^c(\d+)$/.exec(c.id ?? "")?.[1] ?? 0))) + 1}`;

/** The comment with this id, or an error naming its owner (`Task t-… has no comment c9.`). */
export function commentById(comments, id, owner) {
  const c = (comments ?? []).find((x) => x.id === id);
  if (!c) throw new Error(`${owner} has no comment ${id}.`);
  return c;
}

/** New words for a comment; it opens again so the agents see the change. */
export function changeComment(comments, id, text, owner) {
  const c = commentById(comments, id, owner);
  const words = String(text ?? "").trim();
  if (!words) throw new Error("A comment needs words.");
  return Object.assign(c, { text: words, edited: now(), open: true });
}

export const editComment = (task, id, text) => changeComment(task.comments, id, text, `Task ${task.id}`);

export function resolveComment(task, id) {
  const c = commentById(task.comments, id, `Task ${task.id}`);
  c.open = false;
  return c;
}

export function deleteComment(task, id) {
  const c = commentById(task.comments, id, `Task ${task.id}`);
  task.comments = task.comments.filter((x) => x !== c);
  return c;
}

export const reportsDir = (root, id) => join(dir(root, id), "reports");

/** One `bh check` run, kept on the task: what ran, on which tree, and its exit (the QA gate reads these). */
export function recordCheck(root, id, receipt) {
  const path = join(dir(root, id), "checks.jsonl");
  return withLock(path, () => {
    appendJsonl(path, receipt);
    return receipt;
  });
}

/** The runs `bh check` kept for a task, oldest first. */
export function checks(root, id) {
  return readJsonl(join(dir(root, id), "checks.jsonl"));
}

/** Append one Goal iteration (Gap Ledger) row under the file lock. */
export function recordIteration(root, id, row) {
  const path = join(dir(root, id), "iterations.jsonl");
  return withLock(path, () => {
    appendJsonl(path, row);
    return row;
  });
}

/** Goal iteration rows for a task, oldest first (`limit` returns the most recent N). */
export function iterations(root, id, { limit = 0 } = {}) {
  const all = readJsonl(join(dir(root, id), "iterations.jsonl"));
  return limit > 0 ? all.slice(-limit) : all;
}

/** Append one Goal criterion verification receipt under the file lock. */
export function recordCriterion(root, id, row) {
  const path = join(dir(root, id), "criteria.jsonl");
  return withLock(path, () => {
    appendJsonl(path, row);
    return row;
  });
}

/** Goal criterion receipts for a task, oldest first. */
export function criterionReceipts(root, id) {
  return readJsonl(join(dir(root, id), "criteria.jsonl"));
}

/** One turn's usage, kept on the task: what it cost and how long it ran. */
export function recordUsage(root, id, record) {
  const path = join(dir(root, id), "usage.jsonl");
  return withLock(path, () => {
    appendJsonl(path, record);
    return record;
  });
}

/**
 * The turns recorded for a task, oldest first. Read once per process while the file's mtime and
 * size stay the same: `bh task list` and `bh task show` ask for them again and again.
 */
const usageCache = new Map(); // path -> { mtimeMs, size, records }

export function usageOf(root, id) {
  const path = join(dir(root, id), "usage.jsonl");
  let st;
  try {
    st = statSync(path);
  } catch {
    return [];
  }
  const hit = usageCache.get(path);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.records;
  const records = readJsonl(path);
  usageCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, records });
  return records;
}

/** Tokens, cost and minutes over some usage records. */
export function usageTotals(list) {
  const sum = (key) => list.reduce((n, r) => n + (Number(r[key]) || 0), 0);
  return { tokens: sum("input") + sum("output") + sum("cacheRead") + sum("cacheWrite"), costUsd: Number(sum("costUsd").toFixed(4)), minutes: Number((sum("ms") / 60000).toFixed(2)) };
}

/** `3/4 tests`, plus `, full suite` when the check ran the whole suite. */
function checkDetail(r) {
  const c = r.counts ?? {};
  const found = r.integrityFindings?.length ?? 0;
  return `${c.total ? `${c.pass ?? 0}/${c.total}` : String(r.ran?.tests ?? 0)} tests${r.fallback ? ", full suite" : ""}${found ? `, ${found} integrity finding(s)` : ""}`;
}

/** A report's or a merge's own board entry: each already has its event, so the entry is not shown twice. */
const echo = (e) => e.kind === "done" && (Boolean(e.file) || String(e.text ?? "").startsWith("Merged "));

/** A board entry as a timeline event; a flag carries its code and whether QA cleared it. */
function boardEvent(e, flagMap) {
  const ev = { at: e.at, kind: "board", text: e.text, detail: e.kind, from: e.from ?? null };
  if (Array.isArray(e.images) && e.images.length) ev.images = e.images;
  return e.kind === "flag" ? { ...ev, code: e.code ?? null, cleared: Boolean(flagMap?.get(e.n)?.cleared) } : ev;
}

/** Everything that happened to one step, oldest first: board posts, its report, checks and merges. */
function stepEvents(step, entries, receipts, children, flagMap = null) {
  const reportImages = Array.isArray(step.report?.images) && step.report.images.length
    ? step.report.images
    : entries.find((e) => e.step === step.n && echo(e) && e.file === step.report?.file && Array.isArray(e.images) && e.images.length)?.images ?? null;
  const events = [
    ...entries.filter((e) => e.step === step.n && !echo(e)).map((e) => boardEvent(e, flagMap)),
    ...(step.report ? [{ at: step.report.at, kind: "report", text: step.report.summary, detail: step.report.file, from: step.report.from ?? null, ...(reportImages ? { images: reportImages } : {}) }] : []),
    ...receipts.filter((r) => r.step === step.n).map((r) => ({ at: r.at, kind: "check", text: r.exit === 0 ? "Checks passed" : "Checks failed", detail: checkDetail(r), from: r.from ?? null })),
    ...children.filter((c) => c.step === step.n && c.state === "merged").map((c) => ({ at: c.mergedAt ?? c.at, kind: "merge", text: `Merged ${c.name}`, detail: `+${c.stat?.added ?? 0} −${c.stat?.removed ?? 0}`, from: c.agent ?? null })),
  ];
  return events.filter((e) => e.at).sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

/**
 * The task as `bh task show --json` gives it: each step with its events, its agent and the time its
 * turns took, the task's done/total, and usage per step and for the task (what Design's tracker reads).
 */
export function taskDetail(root, task, entries = []) {
  const receipts = checks(root, task.id);
  const usage = usageOf(root, task.id);
  const flags = flagStates(root, task, entries);
  const flagMap = new Map(flags.map((f) => [f.n, f]));
  const open = (step) => (task.children ?? []).find((c) => c.state === "open" && c.step === step)?.name ?? null;
  const steps = task.steps.map((s) => {
    const ms = usage.length ? stepTime(usage, s.n) : (s.workedMs ?? 0);
    return { ...s, events: stepEvents(s, entries, receipts, task.children ?? [], flagMap), agentName: s.agent ?? open(s.n), timeMs: ms, elapsedMs: ms, usage: usageTotals(usage.filter((r) => r.step === s.n)) };
  });
  const mode = task.mode === "goal" ? "goal" : "task";
  return {
    ...task,
    mode,
    goal: task.goal ?? null,
    github: task.github ?? null,
    iterations: mode === "goal" ? iterations(root, task.id, { limit: 20 }) : [],
    steps,
    done: steps.filter((s) => s.status === "done" || s.status === "skipped").length,
    total: steps.length,
    usage: usageTotals(usage),
    timeMs: worked(root, task),
    checks: receipts,
    allowedActions: allowedActions(task),
    flags,
    openFlags: flags.filter((f) => !f.cleared),
  };
}

/** A gate verdict on the task, and a `done` board entry for it; round defaults to one past the last. */
export function recordGate(root, id, { verdict, file, summary, from = null, role = null, head = null, diff = null, milestone = null, scriptHashes = null }) {
  if (!["PASS", "CHANGES_REQUIRED", "BLOCKED"].includes(verdict)) throw new Error("A gate verdict is PASS, CHANGES_REQUIRED or BLOCKED.");
  let gate;
  updateTask(root, id, (t) => {
    // The engine numbers rounds itself: only CHANGES_REQUIRED advances the count; a passed round is ignored.
    const changesCount = (t.gates ?? []).filter((g) => g.verdict === "CHANGES_REQUIRED").length;
    gate = { round: changesCount + 1, verdict, file, summary, from, role, at: now(), head, ...(diff ? { diff } : {}), ...(milestone != null ? { milestone: Number(milestone) } : {}), ...(scriptHashes != null ? { scriptHashes } : {}) };
    t.gates = [...(t.gates ?? []), gate];
  });
  post(root, id, { kind: "done", text: summary, from, file });
  return gate;
}

/** One line per task for `bh task list`. */
export function taskLine(t) {
  const done = t.steps.filter((s) => s.status === "done" || s.status === "skipped").length;
  const goalTag = t.mode === "goal" && t.goal ? `[goal ${t.goal.criteria?.filter((c) => c.verdict === "PASS").length ?? 0}/${t.goal.criteria?.length ?? 0}] ` : "";
  return `${t.id}  ${t.status.padEnd(9)} ${goalTag}${t.steps.length ? `${done}/${t.steps.length} steps  ` : ""}${t.title}`;
}

/** One line per task for `bh task list --summary`: how far it got, and whether it wants the user. */
export function summaryLine(s) {
  const marks = [s.running ? "running" : "", s.needsYou ? "needs you" : ""].filter(Boolean).join(", ");
  const goalTag = s.mode === "goal" && s.goal ? `[goal ${s.goal.done}/${s.goal.total} iter ${s.goal.iteration}] ` : "";
  return `${s.id}  ${s.status.padEnd(9)} ${goalTag}${s.total ? `${s.done}/${s.total} steps  ` : ""}${s.title}${marks ? `  (${marks})` : ""}`;
}

/** One step as `bh task show` prints it, with its report under it. */
function stepLine(s) {
  const line = `${s.n}. [${s.status}] ${s.title}${s.agent ? ` (${s.agent})` : ""}${s.note ? ` — ${s.note}` : ""}`;
  return s.report ? [line, `   report: ${s.report.file} — ${s.report.summary} (${s.report.from ?? "unknown"})`] : [line];
}

/** The board's counts by kind, then its last five entries (`all`: every entry). */
function boardLines(entries, all) {
  const counts = BOARD_KINDS.map((k) => [k, entries.filter((e) => e.kind === k).length]).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`);
  return ["", "## Board", `board: ${counts.join(", ")}`, ...(all ? entries : entries.slice(-5)).map(boardLine)];
}

export function taskText(t, entries = [], { all = false, workedMs = 0 } = {}) {
  const mins = Math.round(workedMs / 60000);
  const lines = [
    `# ${t.title}`,
    `${t.id} · ${t.status} · ${t.track} track${t.plan ? ` · from plan ${t.plan}` : ""} · agents worked ${mins} min`,
    "",
    "## Request",
    t.request || "(none)",
    "",
    "## Steps",
    ...(t.steps.length ? t.steps.flatMap(stepLine) : ["(none yet: `bh task steps`)"]),
    ...(openComments(t).length ? ["", "## Open comments from the user", ...openComments(t).map((c) => `- ${c.step ? `step ${c.step} ("${c.quote}")` : "the task"}: ${c.text}`)] : []),
  ];
  if (t.triage) lines.push("", "## Classifier triage", JSON.stringify(t.triage));
  if (t.qa) lines.push("", "## QA risk", `${t.qa.risk}: ${t.qa.reasoning ?? ""}`);
  const gate = (t.gates ?? []).at(-1);
  if (gate) lines.push("", "## Gate", `gate: round ${gate.round} ${gate.verdict} — ${gate.summary}`);
  if (entries.length) lines.push(...boardLines(entries, all));
  return lines.join("\n");
}
