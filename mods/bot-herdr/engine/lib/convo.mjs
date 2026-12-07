// A thread's conversation, one turn per line: .bot-herdr/threads/<threadId>/conversation.jsonl.
//
// Each turn is { n, at, role, from, text, tools, ref }: `n` is 1-based and assigned under the
// file's lock, so two writers never share a number. The UI composer logs a user's message with
// `bh say` and prefixes what it sends with `[bh-turn:<n>] `, so the agent that receives it knows
// the turn is already logged and never writes it twice.

import { appendJsonl, now, readJsonl, store, withLock } from "./core.mjs";

export const VALID_ROLES = new Set(["user", "lead", "worker", "system"]);
export const TEXT_LIMIT = 8000;
export const TOOLS_LIMIT = 20;
export const TURN_PREFIX_RE = /^\[bh-turn:(\d+)\]\s+/;

/** A thread id as a folder name: refused when it could escape the threads store. */
function threadName(threadId) {
  const name = String(threadId ?? "");
  if (!/^[\w-]+$/.test(name)) throw new Error(`Not a thread id: ${threadId}.`);
  return name;
}

export const convoFile = (root, threadId) => store(root, "threads", threadName(threadId), "conversation.jsonl");

/** `[bh-turn:<n>] text` → { n, text }; anything else → { n: null, text }. */
export function stripTurnPrefix(text) {
  const raw = String(text ?? "");
  const m = TURN_PREFIX_RE.exec(raw);
  return m ? { n: Number(m[1]), text: raw.slice(m[0].length) } : { n: null, text: raw };
}

/** Tool calls as one-line summaries, the newest TOOLS_LIMIT kept. */
function toolLines(tools) {
  const list = Array.isArray(tools) ? tools : [];
  return list.map((t) => String(t ?? "").replace(/\s+/g, " ").trim()).filter(Boolean).slice(-TOOLS_LIMIT);
}

const lastN = (file) => readJsonl(file).reduce((max, t) => (Number.isInteger(t?.n) && t.n > max ? t.n : max), 0);

/** Appends one turn and returns it, numbered after the last one in the file. */
export function appendTurn(root, threadId, { role, from = null, text = "", tools = [], ref = null, at = now() } = {}) {
  if (!VALID_ROLES.has(role)) throw new Error(`A turn's role is one of: ${[...VALID_ROLES].join(", ")}.`);
  const file = convoFile(root, threadId);
  const body = { at, role, from: from ?? null, text: String(text ?? "").slice(0, TEXT_LIMIT), tools: toolLines(tools), ref: ref ?? null };
  return withLock(file, () => {
    const record = { n: lastN(file) + 1, ...body };
    appendJsonl(file, record);
    return record;
  });
}

/** The thread's turns after `since`, oldest first; `limit` keeps only the newest ones. */
export function readTurns(root, threadId, { since = 0, limit = null } = {}) {
  const turns = readJsonl(convoFile(root, threadId)).filter((t) => t && Number.isInteger(t.n) && t.n > Number(since || 0));
  const max = Number(limit);
  return Number.isFinite(max) && max > 0 ? turns.slice(-max) : turns;
}
