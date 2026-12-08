// One composer per thread: Main Chat's is "main", a task's or goal's its id. Each keeps its own
// draft, files, target and element ids. Open one from init or a click handler, never from render;
// a box with a draft is never closed. Nothing here runs on import.

import { Composer } from "./composer.js";

/** threadKey → its Composer. */
const OPEN = new Map();

/** The thread's composer, or null when none was opened. */
export function composerFor(threadKey) {
  return OPEN.get(String(threadKey)) ?? null;
}

/**
 * The thread's composer, made and started the first time. `opts`: `hooks` (Composer's), `props`
 * (for init), `target` (() => address | null), `agents` (() => [...]), `placeholder`. Opening
 * again keeps the draft and takes the new options and the caller's timers.
 */
export function openComposer(threadKey, cx, opts = {}) {
  const key = String(threadKey);
  let comp = OPEN.get(key);
  if (!comp) {
    comp = new Composer({ ...(opts.hooks ?? {}), key });
    comp.threadKey = key;
    comp.init(opts.props ?? {}, cx);
    OPEN.set(key, comp);
  } else comp.startTimers(cx);
  comp.configure(opts);
  return comp;
}

/** Forgets a thread's composer when nothing is typed or attached in it; returns whether it went. */
export function closeComposer(threadKey) {
  const key = String(threadKey);
  const comp = OPEN.get(key);
  if (!comp) return true;
  const draft = String(comp.text ?? "").trim() || (comp.files ?? []).length || (comp.queuedMessages ?? []).length;
  if (draft) return false;
  comp.stopTimers?.();
  return OPEN.delete(key);
}
