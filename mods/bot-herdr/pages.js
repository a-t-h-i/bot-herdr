// The pages of the bot-herdr layout: the six destinations the sidebar (sidebar.js) moves between
// (Chat, Tasks, Plans, Goals, Library and Settings, plus herdr's Terminals), the
// sub-tab open inside a destination, and where a view that used to be its own destination is
// reached from now. Pure helpers plus the calls that switch, shared by every view.

import { layout, run, shared, setShared } from "herdr";
import { setFocusTarget } from "./focus.js";

export const STACK = "pages";
/** The outer stack: the six destinations, or herdr's own terminals. */
export const STAGE = "stage";

/** The destinations, in order (the sidebar draws its own list: Chat first, Settings at the foot). */
export const PAGES = [
  { id: "chat", icon: "page-chat", label: "Chat" },
  { id: "tasks", icon: "page-tasks", label: "Tasks" },
  { id: "plans", icon: "page-plans", label: "Plans" },
  { id: "goals", icon: "page-goals", label: "Goals" },
  { id: "library", icon: "page-library", label: "Library" },
  { id: "settings", icon: "page-settings", label: "Settings", gear: true },
];

/**
 * Where each view that used to be its own destination lives now: the destination, and the
 * sub-tab inside it. `showPage` takes both names, so a link anywhere in the app keeps working.
 */
const WHERE = {
  chat: ["chat"],
  terminals: ["terminals"],
  plans: ["plans"],
  threads: ["tasks"],
  knowledge: ["library", "knowledge"],
  learning: ["library", "learning"],
  scripts: ["library", "scripts"],
  issues: ["library", "issues"],
  metrics: ["settings", "usage"],
};

/** The sub-tab open inside a destination: { library: "issues", settings: "usage" }. */
export const SUB = "bot-herdr.sub";
/** Set (to the time) when we change herdr's focus ourselves, so the switch stays on Threads. */
export const HOLD = "bot-herdr.hold";
/** A message another page wants sent the chat's way ({ text, at }): the composer sends it. */
export const OUTGOING = "bot-herdr.outgoing";
export const CHAT_THREADS = "bot-herdr.chat-threads"; // thread id → ISO time the user first wrote to its lead from a thread composer
/** A task to show open on its thread: { id, at } (the chat's task widget sets it). */
export const OPEN_TASK = "bot-herdr.open-task";
/** The task or goal Tasks or Goals should open: { kind: "task" | "goal", id, at }; a null id is the list. */
export const OPEN_WORK = "bot-herdr.open-work";
/** Each known thread's kind, { [id]: "task" | "goal" }, cached by the work pages so openThread can route. */
export const THREAD_KINDS = "bot-herdr.thread-kinds";

/** The sub-tab `dest` is showing, or null when it does not remember one. */
export function subOf(dest, all = shared(SUB)) {
  const sub = all && typeof all === "object" ? all[/** @type {string} */ (dest)] : null;
  return typeof sub === "string" ? sub : null;
}

/** Remembers a destination's sub-tab, for when it is opened again. */
export function setSub(dest, sub) {
  const all = /** @type {Record<string, string> | null} */ (shared(SUB)) ?? {};
  if (!sub || all[dest] === sub) return;
  setShared(SUB, { ...(typeof all === "object" ? all : {}), [dest]: sub });
}

export function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

/** The destination that is showing, or null when this layout has no pages. */
export function activePage(root = layout()) {
  const stack = find(root, STACK);
  if (!stack) return null;
  return stack.active ?? stack.children?.[0]?.id ?? null;
}

/** What the stage holds: the destinations ("pages") or herdr's terminals. */
export function activeStage(root = layout()) {
  const stack = find(root, STAGE);
  if (!stack) return STACK;
  return stack.active ?? stack.children?.[0]?.id ?? STACK;
}

const VIEW_AT = {
  knowledge: ["library", "knowledge"],
  learning: ["library", "learning"],
  scripts: ["library", "scripts"],
  issues: ["library", "issues"],
  metrics: ["settings", "usage"],
};

/**
 * Whether a view is the one on screen: its destination is open and, when it lives in a sub-tab,
 * that sub-tab is the one showing. A view refreshes only while it is.
 */
export function viewShown(id, root = layout()) {
  const dest = activePage(root);
  if (dest === id) return true;
  const at = VIEW_AT[id];
  return Boolean(at) && at[0] === dest && subOf(at[0]) === at[1];
}

/**
 * Shows a destination, or the view that used to be one, and names it the focus target (focus.js):
 * "chat" puts the keyboard in its composer,
 * "terminals" shows herdr's panes, "plans" the Plans page, "threads" Tasks, "issues" Library › Issues,
 * "metrics" Settings › Usage.
 */
export function showPage(id) {
  const where = WHERE[id];
  const dest = where ? where[0] : id;
  const sub = where?.[1] ?? null;
  if (dest === "terminals") {
    run("layout.select", { stack: STAGE, child: "terminals" });
    return;
  }
  if (sub) setSub(dest, sub);
  run("layout.select", { stack: STAGE, child: STACK });
  run("layout.select", { stack: STACK, child: dest });
  setFocusTarget({ route: dest, threadId: dest === "chat" ? "main" : null, field: "composer" });
}

/** Settings, on one of its sections ("agents", "general", "usage", "resilience", "harnesses"). */
export function showSettings(section = null) {
  if (section) setSub("settings", section);
  showPage("settings");
}

/** Opens a task on Tasks or a goal on Goals; with no id, that page's list. */
export function openWork(kind, id) {
  const k = kind === "goal" ? "goal" : "task";
  setShared(OPEN_WORK, { kind: k, id: id ? String(id) : null, at: Date.now() });
  showPage(k === "goal" ? "goals" : "tasks");
  setFocusTarget({ route: k === "goal" ? "goals" : "tasks", threadId: id ? String(id) : null, field: "composer" });
}

/**
 * Opens a thread on its work page. The kind comes from what the work pages last listed, not the
 * id's prefix (a plan task can turn into a goal); an id not listed yet opens a goal (g-…) on
 * Goals and anything else on Tasks.
 */
export function openThread(id, kind = null) {
  const kinds = /** @type {Record<string, string> | null} */ (shared(THREAD_KINDS));
  const known = id && kinds && typeof kinds === "object" ? kinds[String(id)] : null;
  openWork(kind ?? known ?? (String(id ?? "").startsWith("g-") ? "goal" : "task"), id);
}

/** What the sidebar marks as open: "terminals" or a page id. */
export function shownPlace(root = layout()) {
  if (activeStage(root) === "terminals") return "terminals";
  return activePage(root);
}

/** Shows an agent's own terminal on Terminals. */
export function openTerminal(address) {
  showPage("terminals");
  run("agent.focus", { terminal: address });
}

/** Sends a message as if typed in the chat (to the Orchestrator, unless it @s someone), staying on this page. */
export function sendFromChat(text) {
  const prev = /** @type {any} */ (shared(OUTGOING));
  const prior = Array.isArray(prev?.items) ? prev.items.slice(-19) : prev?.at && prev?.text ? [{ text: prev.text, at: prev.at }] : [];
  const at = Math.max(Date.now(), (prev?.at ?? 0) + 1); // two sends in one millisecond stay apart
  setShared(OUTGOING, { text, at, items: [...prior, { text, at }] });
}

/** Asks the Orchestrator to make an agreed plan a task and start it (Plans page and plan sheet). */
export const startPlanTask = (p) => sendFromChat(`The plan ${p.id} ("${p.title}") is agreed: make it a task (bh plan task ${p.id}) and start it.`);

/** Asks the Orchestrator to start an agreed Ready plan as a relentless Goal loop with a spend ceiling. */
export const startPlanGoal = (p, { maxSpendUsd = 15 } = {}) =>
  sendFromChat(`The plan ${p.id} ("${p.title}") is agreed as a Goal: start it with \`bh plan task ${p.id} --as goal --max-spend ${maxSpendUsd}\` and run the verification loop until all DONE criteria pass.`);

/** Wakes the Orchestrator when the user clicks Resume on a paused Goal in the Tasks workbench. */
export const wakeGoal = (t) =>
  sendFromChat(`Resume goal ${t.id} ("${t.title ?? t.id}"): check \`bh goal status ${t.id}\` and continue the verification loop.`);

/** We are about to move herdr's focus (a new tab, another space): keep the Threads page up. */
export function hold() {
  setShared(HOLD, Date.now());
}
