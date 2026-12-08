// Who may take the keyboard: one shared target, { route, threadId, field, at }, written when a
// page or a thread comes up (pages.js showPage, openWork; ctrl+shift+m). A view focuses its box
// only from a handler or a timer scheduled after a new `at`, and only when mayFocus says it is
// the target. Nothing here runs on import, so Node tests load it without herdr.

import { shared, setShared } from "herdr";

export const FOCUS_TARGET = "bot-herdr.focus-target";
export const ROUTE_THREADS = "bot-herdr.route-threads";

/** Remembers which thread a work route ("tasks" | "goals") currently has open (null when none). */
export function setRouteThread(route, threadId = null) {
  const key = String(route ?? "");
  const prev = /** @type {Record<string, string | null> | null} */ (shared(ROUTE_THREADS));
  const value = threadId == null ? null : String(threadId);
  setShared(ROUTE_THREADS, { ...(prev && typeof prev === "object" ? prev : {}), [key]: value });
  return value;
}

/** The thread currently open on `route`, or null when none. */
export function routeThread(route) {
  const all = /** @type {Record<string, string | null> | null} */ (shared(ROUTE_THREADS));
  const id = all && typeof all === "object" ? all[String(route ?? "")] : null;
  return typeof id === "string" && id ? id : null;
}

/** Names the box that should hold the keyboard next: a route ("chat", "tasks", "goals"), its thread and field. */
export function setFocusTarget({ route, threadId = null, field = "composer" }) {
  const target = { route: String(route ?? ""), threadId: threadId == null ? null : String(threadId), field, at: Date.now() };
  setShared(FOCUS_TARGET, target);
  return target;
}

/** The current target, or an empty one (no route, at 0) before anything asked. */
export function focusTarget() {
  const t = /** @type {any} */ (shared(FOCUS_TARGET));
  if (!t || typeof t !== "object") return { route: null, threadId: null, field: "composer", at: 0 };
  return { route: t.route ?? null, threadId: t.threadId ?? null, field: t.field ?? "composer", at: Number(t.at) || 0 };
}

/** Whether the box on `route` (for `threadId`) may take the keyboard: it is the target and no other input holds it. */
export function mayFocus(route, threadId = null) {
  const t = focusTarget();
  if (t.route !== route || t.field === "input") return false;
  return (t.threadId ?? null) === (threadId == null ? null : String(threadId));
}
