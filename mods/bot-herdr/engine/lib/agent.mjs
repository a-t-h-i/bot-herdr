// `bh agent <agent>`: a team member in its herdr terminal, run headless.
//
// Each message (typed here, pasted by `hc send`, or the first one on the command line) is one
// turn of the agent's harness in its non-interactive mode (runner.mjs). What the agent does is
// printed as it happens; its final answer is printed, and for an agent the user talks to
// (`--mode lead`) also saved as its reply in the chat. The terminal reports its status to herdr
// (OSC 7501), so herdr, `hc wait` and the chat see it working and done like any agent.
//
// Keys: Enter sends, Esc or Ctrl+C stops the turn, Ctrl+D or /exit quits. /cli opens the
// harness's full interactive CLI on the same conversation; /new starts a fresh one; /team
// sends the brief again.

import { createHash, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { slug } from "../../roster.js";
import { DATA, accessOf, appendJsonl, compactMarkerPath, ensureDir, exists, now, projectRoot, readJson, readText, store, writeJson, writeText } from "./core.mjs";
import * as convo from "./convo.mjs";
import { buildHandover, consumeHandoverFile, consumeThreadHandovers, writeHandoverFile } from "./handover.mjs";
import { loadOrder } from "./workorder.mjs";
import { readyShipItems } from "./ship.mjs";
import * as team from "./team.mjs";
import * as T from "./tasks.mjs";
import * as P from "./plans.mjs";
import * as knowledge from "./knowledge.mjs";
import { HEADLESS, agentUser, asRoot, headless, interactive, launch, turn } from "./runner.mjs";
import { classifyFailure } from "./failures.mjs";
import { cooldownKey, dirtyTreeHandoff, fallbackPlan, isCooledDown, pickFallback, readCooldowns, recordCooldown, recordFailover, resilienceConfig } from "./resilience.mjs";
import { earliestChainResetAt, scheduleQuotaRetry } from "./quota-retry.mjs";
import * as Q from "./ask.mjs";
import * as W from "./workspace.mjs";
import { contextWindowFor, isGoalThread } from "./workthread.mjs";

export { accessOf };

const ESC = "\x1b";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const RED = "\x1b[31m";
const OFF = "\x1b[0m";

/** A file name for an address ("t3", "laptop/t3"). */
export const fileKey = (address) => String(address).replace(/[\\/]/g, "_");

/** The chat's entry for a turn that ended without any words. */
export const NO_REPLY = "(finished without a reply)";

/** What an agent answers to a child's report it has already dealt with: nothing reaches the chat. */
export const HANDLED = "(handled)";

/**
 * What a turn leaves in the chat, or null for nothing. A turn that ended on a question card leaves
 * nothing (the card says it); a turn on a child's report (`<hc from=…>`) that ends without words or
 * with HANDLED leaves nothing (a late report on finished work); any other turn without words says so.
 */
export function toChat(input, reply, { asked = false } = {}) {
  if (reply === HANDLED || (!reply && /^\s*<hc from=/.test(input))) return null;
  if (!reply && asked) return null;
  return reply || NO_REPLY;
}

/** The chat's reply file: the answer, and a stamp so the same words twice still show twice. */
export function replyText(text) {
  return `${String(text).trim()}\n\n<!-- bh ${now()} -->\n`;
}

/** The most turns a reply log keeps; past it the oldest half goes. */
export const REPLY_LOG_MAX = 400;

/** An event's id: two events in the same millisecond still differ. */
const replyId = () => `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;

/**
 * One event in an agent's reply log (`replies/<key>.jsonl`): `{ id, at, kind, name, space, text }`,
 * so the chat can show each turn even when two end between its polls or the agent exits first.
 * The log is appended to, never rewritten, so a reader between two turns sees every turn once;
 * only past REPLY_LOG_MAX lines is it rewritten, whole and under a temporary name, then renamed.
 */
export function logReply(file, entry) {
  appendJsonl(file, {
    id: entry.id ?? replyId(),
    at: entry.at ?? now(),
    kind: entry.kind ?? "reply",
    name: entry.name ?? null,
    space: entry.space ?? (process.env.HERDR_SPACE || null),
    text: String(entry.text ?? ""),
    thread: entry.thread !== undefined ? entry.thread : (process.env.BH_THREAD || null),
  });
  trimLog(file);
}

/** Keeps the newest half of a log past its cap: the rewrite lands whole, or not at all. */
function trimLog(file) {
  const lines = readText(file).split("\n").filter(Boolean);
  if (lines.length <= REPLY_LOG_MAX) return;
  writeText(file, [...lines.slice(-(REPLY_LOG_MAX / 2)), ""].join("\n"));
}

/**
 * Keys from a raw terminal: typed characters, bracketed pastes (what `hc send` uses), Enter,
 * Backspace, Esc, Ctrl+C and Ctrl+D. A paste without the brackets carries its newlines as
 * Enter: an Enter that more input follows within `settle` ms is a new line, not a send.
 */
export class Keys {
  constructor({ line, esc, interrupt, eof, echo = () => {}, settle = 30, timers = { set: setTimeout, clear: clearTimeout } }) {
    Object.assign(this, { onLine: line, onEsc: esc, onInterrupt: interrupt, onEof: eof, echo, settle, timers });
    this.buf = "";
    this.pasting = false;
    this.pending = "";
    this.enter = null;
  }

  add(text) {
    if (!text) return;
    this.buf += text;
    this.echo(text);
  }

  submit() {
    this.enter = null;
    const line = this.buf;
    this.buf = "";
    this.echo("\n");
    this.onLine(line);
  }

  feed(data) {
    let s = this.pending + String(data);
    this.pending = "";
    if (this.enter) {
      this.timers.clear(this.enter);
      this.enter = null;
      this.add("\n");
    }
    for (let i = 0; i < s.length; i++) {
      if (this.pasting) {
        const end = s.indexOf(PASTE_END, i);
        if (end < 0) {
          // Keep a part of the end marker that a chunk split.
          let keep = 0;
          for (let k = Math.min(PASTE_END.length - 1, s.length - i); k > 0; k--) if (PASTE_END.startsWith(s.slice(s.length - k))) { keep = k; break; }
          this.add(s.slice(i, s.length - keep).replace(/\r\n?/g, "\n"));
          this.pending = s.slice(s.length - keep);
          return;
        }
        this.add(s.slice(i, end).replace(/\r\n?/g, "\n"));
        this.pasting = false;
        i = end + PASTE_END.length - 1;
        continue;
      }
      const ch = s[i];
      if (ch === ESC) {
        const rest = s.slice(i);
        if (rest.startsWith(PASTE_START)) {
          this.pasting = true;
          i += PASTE_START.length - 1;
          continue;
        }
        const seq = /^\x1b\[[0-9;?]*[ -/]*[@-~]/.exec(rest) ?? /^\x1bO[\s\S]/.exec(rest);
        if (seq) {
          i += seq[0].length - 1; // arrows, function keys: not used here
          continue;
        }
        if (rest.length > 1 && rest.length < PASTE_START.length && (PASTE_START.startsWith(rest) || /^\x1b\[[0-9;?]*$/.test(rest))) {
          this.pending = rest; // the rest of the sequence is in the next chunk
          return;
        }
        this.onEsc();
        continue;
      }
      if (ch === "\x03") {
        this.onInterrupt();
        continue;
      }
      if (ch === "\x04") {
        if (!this.buf) this.onEof();
        continue;
      }
      if (ch === "\x7f" || ch === "\b") {
        if (this.buf && !this.buf.endsWith("\n")) this.echo("\b \b");
        this.buf = this.buf.slice(0, -1);
        continue;
      }
      if (ch === "\x15") {
        this.buf = "";
        this.echo("\n");
        continue;
      }
      if (ch === "\r" || ch === "\n") {
        if (ch === "\r" && s[i + 1] === "\n") i++;
        if (i < s.length - 1) {
          this.add("\n");
          continue;
        }
        this.enter = this.timers.set(() => this.submit(), this.settle);
        continue;
      }
      if (ch < " " && ch !== "\t") continue;
      this.add(ch);
    }
  }

  clear() {
    this.buf = "";
  }
}

// OSC and DCS, 7-bit (`ESC ]`, `ESC P`) or 8-bit C1 (`\x9d`, `\x90`), up to their terminator (BEL,
// ST, C1 ST) or the end of the string: a lazy body, so one nested inside another is taken with it.
const UNSAFE_SEQUENCE = /(?:\x1b[\]P]|[\x9d\x90])[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g;

/**
 * A harness's words with the control sequences it could use to drive the terminal itself removed:
 * OSC (herdr's own 7501 status, a clipboard write) and DCS, nested or split by another one too.
 * Ordinary text and SGR styling stay.
 */
export function stripUnsafeEscapes(text) {
  let out = String(text ?? "");
  for (;;) {
    const next = out.replace(UNSAFE_SEQUENCE, "");
    if (next === out) break;
    out = next;
  }
  return out.replace(/\x1b[\]P]|[\x9d\x90]/g, "");
}

/** OSC 7501: what herdr shows for this terminal, and what `hc wait` waits on. */
export function statusReport(state, { app, title, msg } = {}) {
  const b64 = (s) => Buffer.from(String(s)).toString("base64");
  const fields = [`state=${state}`];
  if (app) fields.push(`app=${app}`);
  if (title) fields.push(`title=${b64(title)}`);
  if (msg) fields.push(`msg=${b64(String(msg).slice(0, 200))}`);
  return `\x1b]7501;${fields.join(":")}\x1b\\`;
}

/**
 * The saved conversation to resume, for this harness and project. A conversation belongs to one
 * project: one saved for another starts over (`moved`). Sessions are kept per harness, side by
 * side, so a failover to another harness does not throw the first one's conversation away: when
 * it comes back after its cooldown, it picks up where it was.
 */
export function resumeState(saved, { harness, root }) {
  const sessions = saved?.sessions && typeof saved.sessions === "object" && !Array.isArray(saved.sessions) ? { ...saved.sessions } : {};
  const made = (session) => (Object.keys(sessions).length ? { harness, session, sessions, root } : { harness, session, root });
  if (!saved) return { state: made(null), moved: false };
  if (saved.root && saved.root !== root) return { state: { harness, session: null, root }, moved: true };
  if (saved.harness !== harness) return { state: made(sessions[harness] ?? null), moved: false };
  const base = { ...saved, ...(saved.root ? {} : { root }) };
  return { state: Object.keys(sessions).length ? { ...base, sessions } : base, moved: false };
}

/** The harness's question tool as a card, as bh ask makes it, with its mockups drawn now. */
function askCard(e, { address, who, cwd, thread, say }) {
  try {
    const q = Q.ask({ title: e.title ?? "Questions", questions: e.questions, from: address, fromName: who, cwd, thread });
    const { failed } = Q.drawMockups(q);
    say(`${DIM}  · Asked the user (${q.questions.length} question${q.questions.length === 1 ? "" : "s"}); the answers come as the next message.${OFF}`);
    for (const f of failed) say(`${DIM}  · ${stripUnsafeEscapes(`Couldn't draw question ${f.question}, option "${f.option}": ${f.error}`)}${OFF}`);
  } catch (err) {
    say(`${DIM}  · ${stripUnsafeEscapes(`Couldn't ask: ${err.message}`)}${OFF}`);
  }
}

/** What an agent run is: `main` (the Orchestrator), `sub` (a thread's lead), `panel`, `review` or `child`. */
export function roleFor(mode, agent) {
  if (mode === "sub" || mode === "panel" || mode === "review") return mode;
  return mode === "lead" && agent.lead ? "main" : "child";
}

/** The share of the model's context window one turn's input may fill before a thread lead rotates. */
export const ROTATE_AT = 0.65;
const CONTEXT_FULL = "Context is 65% full: finish this step, then run bh goal checkpoint.";

/** Token limit at which an agent rotates context (or a Goal lead is told to checkpoint). */
export function contextLimitFor({ role, model, config = resilienceConfig() } = {}) {
  const g = config?.guardrails ?? {};
  if (role === "main") return g.mainContextLimitTokens > 0 ? g.mainContextLimitTokens : 300000;
  if (role === "sub") {
    const r = Math.floor(contextWindowFor(model) * (g.leadContextRatio > 0 ? g.leadContextRatio : ROTATE_AT));
    return g.leadContextLimitTokens > 0 ? Math.min(r, g.leadContextLimitTokens) : r;
  }
  if (role === "child") {
    const r = Math.floor(contextWindowFor(model) * (g.childContextRatio > 0 ? g.childContextRatio : ROTATE_AT));
    return g.childContextLimitTokens > 0 ? Math.min(r, g.childContextLimitTokens) : r;
  }
  return Math.floor(contextWindowFor(model) * ROTATE_AT);
}

/** Parses `<hc from="...">...</hc>`, `[hc from="..."] ...`, or `[child-outcome] <name> ...` sender metadata. */
export function parseHcSender(text) {
  const raw = String(text ?? "").trim();
  const tag = /^<hc\s+from=["']([^"']+)["'][^>]*>([\s\S]*?)(?:<\/hc>)?$/i.exec(raw);
  if (tag) return splitHcFrom(tag[1], tag[2].trim());
  const bracket = /^\[hc\s+from=["']?([^"'\]]+)["']?\]\s*([\s\S]*)$/i.exec(raw);
  if (bracket) return splitHcFrom(bracket[1], bracket[2].trim());
  const outcome = /^\[child-outcome\]\s+(\S+)(?:\s+[\s\S]*)?$/i.exec(raw);
  if (outcome) return { from: outcome[1], address: null, name: outcome[1], body: raw };
  return null;
}

function splitHcFrom(fromRaw, body) {
  const from = String(fromRaw ?? "").trim();
  const parts = from.split(/\s+/).filter(Boolean);
  return { from, address: parts[0] ?? null, name: parts.length > 1 ? parts.slice(1).join(" ") : (parts[0] ?? null), body };
}

const isTaskStopped = (t) => Boolean(t?.archived || t?.status === "done" || t?.status === "abandoned");
const idMatches = (val, ids) => Boolean(val && (ids.has(String(val).trim()) || ids.has(String(val).trim().split(/\s+/)[0])));

function clearAwaitingParent(root, taskId, ids) {
  try {
    T.updateTask(root, taskId, (rec) => {
      for (const ch of rec.children ?? []) {
        if (!ch.branch && ch.state === "done" && ch.awaitingParent === true && (idMatches(ch.address, ids) || idMatches(ch.name, ids))) {
          ch.awaitingParent = false;
        }
      }
    });
  } catch {}
}

function findStoppedSender(root, ids, parsed) {
  let tasks = [];
  try {
    tasks = T.listTasks(root, { all: true });
  } catch {
    return null;
  }
  let stopped = null;
  for (const t of tasks) {
    const taskStopped = isTaskStopped(t);
    for (const c of t.children ?? []) {
      if (!idMatches(c.address, ids) && !idMatches(c.name, ids)) continue;
      if ((c.state === "open" || c.state === "starting") && !taskStopped) return null;
      if (!taskStopped && !c.branch && c.state === "done" && c.awaitingParent === true) {
        clearAwaitingParent(root, t.id, ids);
        return null;
      }
      if (!stopped || String(t.updated ?? "") >= String(stopped.updated ?? "")) {
        stopped = { taskId: t.id, childName: c.name || parsed.name || parsed.address || parsed.from, updated: t.updated ?? "" };
      }
    }
    if (t.lead && (idMatches(t.lead.address, ids) || idMatches(t.lead.name, ids))) {
      if (!taskStopped) return null;
      if (!stopped || String(t.updated ?? "") >= String(stopped.updated ?? "")) {
        stopped = { taskId: t.id, childName: t.lead.name || parsed.name || parsed.address || parsed.from, updated: t.updated ?? "" };
      }
    }
  }
  return stopped;
}

/**
 * Intercepts a late report from an already-stopped child/lead before Main takes an LLM turn.
 * Saves the report body idempotently onto that task's board (`kind: "note"`) and returns `{ handled, taskId, childName }`.
 */
export function handleStoppedChildReport(root, text) {
  const parsed = parseHcSender(text);
  if (!parsed) return { handled: false };
  const ids = new Set([parsed.from, parsed.address, parsed.name].filter(Boolean));
  const outcomeName = /^\[child-outcome\]\s+(\S+)/i.exec(parsed.body ?? "");
  if (outcomeName) ids.add(outcomeName[1]);
  const match = findStoppedSender(root, ids, parsed);
  if (!match) return { handled: false };
  const body = String(parsed.body ?? "").trim();
  const noteText = body ? (body.startsWith("Late report") ? body : `Late report: ${body}`) : `Late report from stopped ${match.childName}.`;
  try {
    const existing = T.board(root, match.taskId, { kinds: ["note"] });
    if (!existing.some((e) => e.from === match.childName && e.text === noteText)) {
      T.post(root, match.taskId, { kind: "note", text: noteText, from: match.childName });
    }
  } catch {}
  return { handled: true, taskId: match.taskId, childName: match.childName };
}

/** Transient error retry cap and default growing backoff schedule (ms). */
export const TRANSIENT_RETRY_MAX = 3;
export const DEFAULT_RETRY_BACKOFF_MS = [2000, 5000, 10000];

/** Backoff schedule in ms: optional comma-separated override via BH_RETRY_BACKOFF_MS. */
export function retryBackoffSchedule(env = process.env) {
  const raw = String(env?.BH_RETRY_BACKOFF_MS ?? "").trim();
  if (!raw) return DEFAULT_RETRY_BACKOFF_MS;
  const parsed = raw.split(",").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n >= 0);
  return parsed.length ? parsed : DEFAULT_RETRY_BACKOFF_MS;
}

/** Whether a classified failure is transient and worth retrying on the same harness. */
export function isTransientFailure(failure) {
  if (!failure) return false;
  if (failure.kind === "crash") return true;
  return failure.kind === "rate_limit" && (failure.retryAfterMs ?? 0) < 300_000;
}

const sleep = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** True when a live `bh check` marker exists for this agent; cleans up dead-pid markers. */
function checkInProgress(root, taskId, who) {
  const file = store(root, "tasks", taskId, `check-in-progress-${slug(who)}.json`);
  if (!exists(file)) return false;
  const marker = readJson(file, null);
  if (marker && pidAlive(marker.pid)) return true;
  rmSync(file, { force: true });
  return false;
}

/** True when `who` posted a `done` or `blocker` entry on `taskId` during this turn. */
function childReported(root, taskId, who, { sinceAt, sinceN }) {
  try {
    return T.board(root, taskId).some((e) => {
      if ((e.kind !== "done" && e.kind !== "blocker") || e.from !== who) return false;
      return Number.isFinite(Number(e.n)) ? Number(e.n) > sinceN : Boolean(e.at && String(e.at) >= sinceAt);
    });
  } catch {
    return false;
  }
}

function shortGitStatus(cwd) {
  try {
    return W.runGit(cwd, ["status", "--short"]).split("\n").filter(Boolean).slice(0, 20).join("\n");
  } catch {
    return "";
  }
}

/** Retry prompt summarizing prior tool actions so the harness resumes cleanly. */
function transientRetryPrompt({ attempt, max, reason, actions, basePrompt, cwd }) {
  const lines = [
    `## Retry (${attempt}/${max}) after transient error`,
    "",
    `The previous attempt failed transiently (${reason}). Continue from the current workspace state without repeating work that already succeeded; \`bh report\` and \`bh task commit\` are safe to repeat if needed.`,
  ];
  const recent = actions.map((a) => String(a ?? "").trim()).filter(Boolean).slice(-20);
  if (recent.length) lines.push("", "### Actions already taken", ...recent.map((a) => `- ${a}`));
  const gitStatus = shortGitStatus(cwd);
  if (gitStatus) lines.push("", "### Uncommitted changes", "", "```", gitStatus, "```");
  lines.push("", "### Original request", "", basePrompt);
  return lines.join("\n");
}

function landingGatePrompt({ runningCheck, hasReport }) {
  const reasons = [
    runningCheck ? "`bh check` is still running" : "",
    !hasReport ? "`bh report` has not been recorded yet" : "",
  ].filter(Boolean);
  return [
    `Landing gate: your turn ended before finishing (${reasons.join(" and ")}).`,
    "Wait for or complete `bh check`, then run `bh report` (or post a `blocker` on the board if stuck) before stopping.",
  ].join("\n\n");
}

function isWorktreeUnchanged(child) {
  if (!child?.path || !exists(child.path)) return false;
  try {
    if (W.runGit(child.path, ["status", "--porcelain"])) return false;
    if (child.base && W.runGit(child.path, ["diff", "--name-only", `${child.base}..HEAD`])) return false;
    return true;
  } catch {
    return false;
  }
}

// Input that is not the user's own words: a child's report, a brief update, Main's notices, answers (logged by bh answer).
export const MACHINE_INPUT = /^\s*(?:<hc from=|\[hc from=|## Brief update|\[ship-ready|\[wake\]|\[wake |Reopened:|The user answered your questions)/;

/** Runs the agent until the user quits. `first`: a message to start with. */
/** A Claude Code permission denial as a flag line: the tool and the path or command it was refused. */
export function formatDenial(d) {
  const input = d?.tool_input ?? {};
  const detail = String(input.file_path ?? input.path ?? input.command ?? input.url ?? "").split("\n")[0].slice(0, 200);
  return `Deny refusal: ${d?.tool_name ?? d?.tool ?? "tool"}${detail ? ` (${detail})` : ""}`;
}

export async function runAgent({ word, mode = "lead", name = null, parent = null, task = null, step = null, plan = null, model = null, effort = null, depth = null, first = "", thread = null }) {
  const root = projectRoot();
  const cwd = process.cwd();
  const address = process.env.HC_TERMINAL_ID || null;
  const tty = process.stdin.isTTY;
  const write = (s) => process.stdout.write(s);
  const say = (s = "") => write(`${s}\n`);

  // The agent as Settings has it now: read again before each turn, so a change applies to the next message.
  let last = null;
  const current = () => {
    try {
      const a = team.findMember(word);
      last = { ...a, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
    } catch (e) {
      if (!last) throw e;
    }
    return { agent: last, known: team.team().known };
  };
  let { agent, known } = current();
  const effectiveRole = roleFor(mode, agent);
  const effectiveThread = thread ?? (effectiveRole === "main" ? "main" : task ?? null);
  const who = name ?? (mode === "lead" ? agent.name : slug(agent.name));
  const key = `${slug(who)}${address ? `-${fileKey(address)}` : ""}`;
  const stateFile = join(DATA, "sessions", `${key}.json`);
  const briefFile = join(DATA, "briefs", `${key}.md`);
  const resumed = resumeState(readJson(stateFile, null), { harness: agent.harness, root });
  let state = resumed.state;
  const acp = { current: null };
  const app = () => HEADLESS[agent.harness]?.app ?? agent.harness;
  const status = (word2, msg) => tty && write(statusReport(word2, { app: app(), title: who, msg }));

  let running = null;
  const queue = [];
  let brief = "";
  // This turn's tool calls as one-line refs (the newest 20), and queued input that is not the user's.
  let turnTools = [];
  const machine = new Set();
  // A rotation handover waiting to open the next turn, and its transient file on disk.
  let pendingHandover = "";
  let pendingHandoverFile = null;

  /** One turn in this thread's conversation log; best effort, it never fails a turn. */
  function logTurn(entry) {
    if (!effectiveThread) return;
    try {
      convo.appendTurn(root, effectiveThread, { tools: [], ref: null, ...entry });
    } catch {}
  }

  /** The input as the harness gets it: a `[bh-turn:<n>]` prefix (already logged by bh say) is taken off; the user's own words are logged once. */
  function intake(text) {
    const { n, text: clean } = convo.stripTurnPrefix(text);
    const internal = machine.delete(text);
    if (n === null && !internal && clean.trim() && !MACHINE_INPUT.test(clean)) logTurn({ role: "user", from: "You", text: clean });
    return clean;
  }

  const save = () => writeJson(stateFile, state);
  const activity = (line) => address && writeJson(join(DATA, "activity", `${fileKey(address)}.json`), { line, at: now() });
  const prompt = () => tty && write(`${BOLD}›${OFF} `);

  function header() {
    const k = known.find((x) => x.key === agent.harness);
    const { access } = accessOf();
    say(`${BOLD}${who}${OFF} ${DIM}· ${[k?.name ?? agent.harness, agent.model || "default model", agent.effort ? `effort ${agent.effort}` : ""].filter(Boolean).join(" · ")} · ${access !== "full" ? "standard access" : agent.harness === "claude" && asRoot(cwd) ? "full access (as root: sandboxed)" : "full access"}${agentUser(cwd) ? ` · as ${agentUser(cwd).name}` : ""}${OFF}`);
    say(`${DIM}Headless: each message runs ${k?.name ?? agent.harness} and its answer comes back here${mode === "lead" ? " and in the chat" : ""}. Enter sends, Esc stops, /cli opens the full CLI, /new starts over, /exit quits.${OFF}`);
    say();
  }

  /** The task's or plan's skills entry for this agent: what this spawn may use beyond its pins. */
  function skillEntry() {
    const id = team.knowledgeName(agent);
    const t = task ? load(T.loadTask, task) : null;
    const p = plan ? load(P.loadPlan, plan) : null;
    return (t?.skills ?? {})[id] ?? (p?.skills ?? {})[id] ?? null;
  }

  /** The task and plan as they are now, or null when one is gone. */
  function load(read, id) {
    try {
      return read(root, id);
    } catch {
      return null;
    }
  }

  /** What the brief told the agent that can change, read from one snapshot of the task, plan and board. */
  function snapshot() {
    const t = task ? load(T.loadTask, task) : null;
    const p = plan ? load(P.loadPlan, plan) : null;
    return { t, p, board: task ? T.board(root, task) : [] };
  }

  function seenNow(snap = snapshot()) {
    const known = knowledge.forBrief(root, team.knowledgeName(agent));
    return {
      knowledge: createHash("sha1").update(known).digest("hex"),
      boardN: snap.board.at(-1)?.n ?? 0,
      comments: [...T.openComments(snap.t ?? {}), ...P.openComments(snap.p ?? {})].map((c) => c.id),
      steps: Object.fromEntries((snap.t?.steps ?? []).map((s) => [s.n, s.status])),
    };
  }

  /** The open comments this agent has not seen yet: its task's and its plan's. */
  function newComments(seen, snap) {
    const ids = new Set(seen.comments ?? []);
    return [...T.openComments(snap.t ?? {}), ...P.openComments(snap.p ?? {})].filter((c) => !ids.has(c.id));
  }

  /** `## Brief update`: only what changed since `seen`, and "" when nothing did. */
  function briefUpdate(seen, snap = snapshot()) {
    const now2 = seenNow(snap);
    const lines = [];
    if (seen.knowledge !== now2.knowledge) lines.push(`Your project knowledge changed: run \`bh knowledge ${team.knowledgeName(agent)}\` to read it.`);
    for (const e of snap.board.filter((x) => x.n > seen.boardN)) lines.push(T.boardLine(e));
    for (const c of newComments(seen, snap)) lines.push(`Comment ${c.id}${c.step ? ` (step ${c.step})` : ""}: ${c.text}`);
    const title = (n) => snap.t?.steps.find((s) => String(s.n) === n)?.title ?? "";
    for (const [n, status] of Object.entries(now2.steps)) {
      const was = seen.steps?.[n];
      if (!was) lines.push(`${n}. ${title(n)}: new`);
      else if (was !== status) lines.push(`${n}. ${title(n)}: ${was} → ${status}`);
    }
    for (const n of Object.keys(seen.steps ?? {})) if (!Object.hasOwn(now2.steps, n)) lines.push(`${n}: removed`);
    const ship = shipLine();
    if (ship) lines.unshift(ship);
    return lines.length ? `## Brief update\n\n${lines.join("\n")}` : "";
  }

  /** Main hears what waits in the ship queue (a closed Main missed the ship-ready message). */
  function shipLine() {
    if (effectiveRole !== "main") return "";
    const ready = readyShipItems(root);
    return ready.length ? `Ship queue: ${ready.length} ready: ${ready.map((x) => x.thread).join(", ")}` : "";
  }

  /** A first turn has no cursor to diff from, but Main still hears the ship queue. */
  function firstUpdate() {
    const ship = shipLine();
    return ship ? `## Brief update\n\n${ship}` : "";
  }

  /** The file a finished task leaves for this lead's next turn: Main's per project, a thread lead's per thread. */
  const pendingCompact = compactMarkerPath(root, effectiveThread);

  /** What a fresh conversation starts from: the thread's handover (a Goal's next round is a cycle). */
  function handoff(marker) {
    const threadId = marker.task ?? effectiveThread;
    if (!threadId) return "";
    return buildHandover(root, { threadId, kind: marker.kind === "goal" ? "cycle" : "rotation", marker });
  }

  /**
   * Between tasks, before the next message: rotates the conversation to a fresh session with a
   * capped handover across every harness (including Claude Code; never runs `/compact`).
   * Only a lead (Main, or a thread's Sub-Orchestrator) takes its own marker for this project: an
   * agent the user talks to directly (`--mode lead`), a child, or another project's lead leaves it.
   */
  function rotateIfPending() {
    if (effectiveRole !== "main" && effectiveRole !== "sub") return "";
    const marker = readJson(pendingCompact, null);
    if (!marker || marker.project !== root) return "";
    rmSync(pendingCompact, { force: true });
    if (!state.session && !acp.current) return "";
    say(`${DIM}Rotating conversation with a handover: ${stripUnsafeEscapes(marker.reason || "task transition")}.${OFF}`);
    acp.current?.close();
    acp.current = null;
    const sessions = { ...(state.sessions ?? {}) };
    delete sessions[agent.harness];
    state = { harness: agent.harness, session: null, sessions, root };
    save();
    return handoff(marker);
  }

  /** One line per turn for `bh usage` and `bh metrics`: what it cost, on which task and step (and in the task's file). */
  function recordUsage(usage, wallMs) {
    const tokens = ["input", "output", "cacheRead", "cacheWrite"].some((k) => typeof usage[k] === "number");
    const record = {
      at: now(),
      agent: who,
      role: team.knowledgeName(agent),
      harness: agent.harness,
      model: agent.model || null,
      effort: agent.effort || null,
      project: root,
      plan: plan ?? null,
      task: task ?? null,
      thread: effectiveThread ?? process.env.BH_THREAD ?? null,
      step: step === null ? null : Number(step),
      ...usage,
      // Only what the harness gave this turn: metrics estimates the rest and marks it estimated.
      reported: { tokens, cost: typeof usage.costUsd === "number" },
      ...(usage.ms === undefined ? { ms: wallMs } : {}),
    };
    // Best effort: a lock timeout or a write error must never fail the turn.
    try {
      appendJsonl(join(DATA, "usage", `${key}.jsonl`), record);
      if (task && exists(join(store(root, "tasks", task), "task.json"))) T.recordUsage(root, task, record);
    } catch {}
  }

  /**
   * Follows a harness change (Settings, or a failover): that harness's own saved conversation
   * resumes when it has one, so claude → codex → claude really is back where it left off.
   */
  function syncHarness({ announce = true } = {}) {
    if (state.harness === agent.harness) return;
    acp.current?.close();
    acp.current = null;
    const sessions = { ...(state.sessions ?? {}) };
    const session = sessions[agent.harness] ?? null;
    state = { ...state, harness: agent.harness, session, sessions, root }; // seen and the rest stay
    if (announce) say(`${DIM}${who} now runs on ${agent.harness}: ${session ? "its own conversation resumes" : "a new conversation"}.${OFF}`);
    save();
  }

  /** The role brief, written afresh: a new conversation on this harness gets it as its prompt. */
  function writeBrief() {
    const child = task ? (load(T.loadTask, task)?.children ?? []).find((c) => c.state === "open" && c.name === who) : null;
    const order = mode === "child" && task && name ? loadOrder(root, task, name) : null;
    brief = team.brief(agent, { mode, root, parent, task, plan, step, name: name ?? null, headless: true, worktree: child ? { path: child.path, branch: child.branch } : null, stopIf: order?.stop_if ?? null });
    writeText(briefFile, brief);
  }

  function makeBrief() {
    writeBrief();
    state.seen = seenNow();
    save();
  }

  /** A clean stop when no fallback is left: it says what ran out and when it is back. */
  function held(r, failure, skipped = [], retry = null) {
    const fmt = (isoAt) => String(isoAt).replace("T", " ").replace(/\.\d+Z$/, " UTC");
    const when = failure.resetAt ? ` It is back at ${fmt(failure.resetAt)}.` : "";
    const why = skipped.length
      ? ` No fallback is left: ${skipped.map((s) => `${s.harness}${s.model ? ` ${s.model}` : ""} (${s.reason})`).join("; ")}.`
      : " No fallback is configured.";
    const retryNote = retry?.scheduled && retry.entry?.wakeAt
      ? ` Auto-retry scheduled for ${fmt(retry.entry.wakeAt)}.`
      : retry?.capped
        ? ` Auto-retry paused after ${retry.attemptsWithoutProgress} consecutive retries without progress.`
        : "";
    const note = `**Held — ${failure.reason}.**${when}${why}${retryNote} The work in the worktree is untouched; the next turn after the reset continues from it.`;
    if (task) {
      try {
        T.post(root, task, { kind: "note", text: `Held: ${failure.reason}.${when}${retryNote}`, from: who });
      } catch {}
    }
    return { ...r, error: null, cancelled: false, text: note };
  }

  /**
   * Moves this turn to the fallback: another model on the live session (the conversation
   * continues), or another harness with a handoff from the dirty worktree. Returns the prompt
   * the next attempt gets.
   */
  function applyFallback(plan, { prompt, lastReply, reason, failure = null, notes = [], visited, silent = false }) {
    const target = plan.target;
    const from = { harness: agent.harness, model: agent.model || "default" };
    const until = failure?.resetAt ?? new Date(Date.now() + 30 * 60_000).toISOString();
    visited.add(cooldownKey(target.harness, target.model));
    if (plan.sameHarness) {
      agent = { ...agent, model: target.model, effort: target.effort || agent.effort };
      say(`${DIM}Failover: ${from.harness} ${from.model} → ${target.model || "default"} (${reason}); the conversation continues.${OFF}`);
      recordFailover({ agent: who, from: `${from.harness}:${from.model}`, to: `${target.harness}:${target.model || "default"}`, until, reason });
      return prompt;
    }
    // It is already this agent's live fallback: take its own conversation back, say nothing again.
    if (silent) {
      agent = { ...agent, harness: target.harness, model: target.model, effort: target.effort || agent.effort };
      agent = team.withAllowlist({ ...agent, installed: undefined }, skillEntry());
      syncHarness({ announce: false });
      return prompt;
    }
    const handoff = dirtyTreeHandoff({ cwd, root, task, step, from: `${from.harness}:${from.model}`, to: `${target.harness}:${target.model || "default"}`, reason, lastReply, input: prompt, actions: turnTools });
    notes.push(`_Failover: ${from.harness} → ${target.harness} (${reason}). ${target.harness} continues from the same worktree._`);
    say(`${DIM}Failover: ${from.harness} → ${target.harness} (${reason}); continuing from this worktree.${OFF}`);
    for (const s of plan.skipped ?? []) say(`${DIM}  · passed over ${s.harness}${s.model ? ` ${s.model}` : ""}: ${s.reason}${OFF}`);
    agent = { ...agent, harness: target.harness, model: target.model, effort: target.effort || "" };
    // Skills and MCP allowlists are per harness: this one's own installed names are what the
    // launch must deny, never the harness it is taking over from.
    agent = team.withAllowlist({ ...agent, installed: undefined }, skillEntry());
    syncHarness({ announce: false });
    if (!state.session) writeBrief();
    recordFailover({ agent: who, from: `${from.harness}:${from.model}`, to: `${target.harness}:${target.model || "default"}`, until, reason });
    if (task) {
      try {
        T.post(root, task, { kind: "note", text: `Failover ${from.harness} → ${target.harness}: ${reason}`, from: who });
      } catch {}
    }
    return handoff;
  }

  /** One attempt on whichever harness and model the agent is on now: its answer and numbers. */
  async function attempt(promptText, session = null) {
    const { access, allow } = accessOf();
    status("working", promptText.split("\n")[0]);
    let shown = "";
    let usage = {};
    const attemptTools = [];
    const started = Date.now();
    const on = (e) => {
      if (e.kind === "tool") {
        const line = String(e.line ?? "");
        attemptTools.push(line);
        turnTools = [...turnTools, line].slice(-convo.TOOLS_LIMIT);
        say(`${DIM}  · ${stripUnsafeEscapes(e.line)}${OFF}`);
        status("working", e.line);
        activity(e.line);
      } else if (e.kind === "usage") {
        const { kind, ...rest } = e;
        usage = { ...usage, ...rest };
      } else if (e.kind === "denied" && task) {
        for (const d of e.denials ?? []) T.post(root, task, { kind: "flag", text: formatDenial(d), from: who, step: step ? Number(step) : null });
      } else if (e.kind === "ask" && address) {
        // The harness's own question tool: the same card as bh ask; the answers come back as a message.
        askCard(e, { address, who, cwd, thread: effectiveThread, say });
      } else if (e.kind === "text" && e.text.trim() && e.text !== shown) {
        shown = e.text;
        say(`\n${stripUnsafeEscapes(e.text.trim())}\n`);
      }
    };
    try {
      running = turn({ agent, known, state: session ? { ...state, session } : state, key, brief, briefFile, prompt: promptText, cwd, root, role: effectiveRole, on, access, allow, acp });
    } catch (e) {
      return { r: { text: "", error: e.message, exitCode: null, meta: null }, usage, started, shown, tools: attemptTools };
    }
    const r = await running.done;
    running = null;
    return { r, usage, started, shown, tools: attemptTools };
  }

  /** Drops an open child worktree when a child crashed before changing any file. */
  function dropUnchangedChildWorktree() {
    if (mode !== "child" || effectiveRole !== "child" || !task) return;
    const loadedTask = load(T.loadTask, task);
    const child = (loadedTask?.children ?? []).find((c) => c.name === who && c.state === "open" && c.path && c.branch);
    if (!child || !isWorktreeUnchanged(child)) return;
    const taskDir = W.taskCwd(loadedTask, root);
    try {
      process.chdir(taskDir);
    } catch {}
    const err = W.removeChildWorktree({ child, cwd: taskDir });
    if (err && exists(child.path)) return;
    T.updateTask(root, task, (t) => {
      const c = (t.children ?? []).find((x) => x.name === who && x.state === "open");
      if (c) Object.assign(c, { state: "dropped", droppedAt: now(), dropReason: "failed before changing anything" });
    });
  }

  /** Persists session/seen state, logs usage, and prints any unshown reply text for one attempt. */
  function settleAttempt({ r, usage, started, shown }, exhausted) {
    // Keep the session on success or when tools already ran (so a retry or resume doesn't lose work).
    if (r.session && !exhausted && (!r.error || turnTools.length > 0)) {
      state.sessions = { ...(state.sessions ?? {}), [agent.harness]: r.session };
      state.session = r.session;
    }
    if (!r.error && !r.cancelled && !exhausted) state.seen = seenNow();
    save();
    recordUsage(usage, Date.now() - started);
    if (r.text && r.text !== shown) say(`\n${stripUnsafeEscapes(r.text.trim())}\n`);
  }

  const classifyResult = (res) => (res.cancelled || res.asked ? null : classifyFailure({ harness: agent.harness, error: res.error, text: res.text, exitCode: res.exitCode, meta: res.meta }));
  const isExhausted = (failure) => Boolean(failure && (failure.kind === "quota" || (failure.kind === "rate_limit" && (failure.retryAfterMs ?? 0) >= 300_000)));

  /** Re-prompts a headless child ONCE if a check is still running or no report was recorded. */
  async function runLandingGate(r, { turnStartedAt, boardCountAtStart }) {
    const runningCheck = checkInProgress(root, task, who);
    const recordedChild = (load(T.loadTask, task)?.children ?? []).some((c) => c.name === who);
    if (!runningCheck && !parent && !recordedChild) return r;
    const hasReport = childReported(root, task, who, { sinceAt: turnStartedAt, sinceN: boardCountAtStart });
    if (!runningCheck && hasReport) return r;
    const why = [runningCheck ? "bh check is still running" : "", !hasReport ? "bh report not recorded" : ""].filter(Boolean).join(" and ");
    try {
      T.post(root, task, { kind: "note", text: `Landing gate: re-prompting ${who} once (${why})`, from: "agent", step: step ? Number(step) : null });
    } catch {}
    const follow = await attempt(landingGatePrompt({ runningCheck, hasReport }));
    const followExhausted = isExhausted(classifyResult(follow.r));
    settleAttempt(follow, followExhausted);
    if (!childReported(root, task, who, { sinceAt: turnStartedAt, sinceN: boardCountAtStart })) {
      try {
        T.post(root, task, { kind: "flag", text: `${who} ended a second time without reporting`, from: who, step: step ? Number(step) : null });
      } catch {}
    }
    return follow.r;
  }

  /** Consumes and immediately deletes any handover file(s) handed to this turn. */
  function consumePendingHandovers(text) {
    const fromPending = pendingHandoverFile ? consumeHandoverFile(pendingHandoverFile) : "";
    pendingHandoverFile = null;
    const rotated = fromPending || pendingHandover;
    pendingHandover = "";
    let envHandover = "";
    if (process.env.BH_HANDOVER_FILE) {
      const hp = process.env.BH_HANDOVER_FILE;
      delete process.env.BH_HANDOVER_FILE;
      envHandover = consumeHandoverFile(hp);
    }
    if ((effectiveRole === "main" || effectiveRole === "sub") && effectiveThread) {
      consumeThreadHandovers(root, effectiveThread);
    } else if (effectiveRole === "child" && effectiveThread && /^\s*## Handover:/m.test(text)) {
      consumeThreadHandovers(root, effectiveThread, { prefix: `rotation-${slug(who)}-` });
    }
    const extra = envHandover && !text.includes(envHandover.slice(0, 80)) ? envHandover : "";
    return [rotated, extra].filter(Boolean).join("\n\n");
  }

  async function runTurn(text) {
    if (effectiveRole === "main") {
      const late = handleStoppedChildReport(root, text);
      if (late.handled) {
        say(`${DIM}  · Saved late report from stopped ${stripUnsafeEscapes(late.childName)} to ${late.taskId}; skipping turn.${OFF}`);
        return { asked: false, cancelled: false, error: null, held: false, resetAt: null, skippedLateReport: true };
      }
    }
    turnTools = [];
    const turnStartedAt = now();
    const boardCountAtStart = task ? (T.board(root, task).at(-1)?.n ?? 0) : 0;
    const isHeadlessChild = mode === "child" && effectiveRole === "child" && Boolean(task);
    ({ agent, known } = current());
    const primary = { harness: agent.harness, model: agent.model };
    const agentFallbacks = Array.isArray(agent.fallbacks) ? agent.fallbacks : [];
    agent = team.withAllowlist(agent, skillEntry());
    if (!headless(agent.harness)) {
      say(`${RED}${agent.harness} has no headless mode here. Type /cli to open it.${OFF}`);
      return finish({ text: "", error: `${agent.harness} has no headless mode here: open ${who}'s terminal and type /cli.` });
    }
    const carried = rotateIfPending();
    const rotated = consumePendingHandovers(text);
    // The brief on disk is refreshed for every turn that starts a conversation, but the cursor the
    // updates are counted from only moves on a turn that ended well (below).
    if (!state.session && !acp.current) writeBrief();
    const update = state.seen ? briefUpdate(state.seen) : firstUpdate();
    let prompt = [carried, rotated, update, text].filter(Boolean).join("\n\n");
    let basePrompt = prompt;
    const notes = [];
    const config = resilienceConfig();
    const visited = new Set();
    const maxHops = (Array.isArray(agent.fallbacks) ? agent.fallbacks.length : 0) + (config.fallbacks?.length ?? 0);
    let hops = 0;
    let transientRetries = 0;
    const priorActions = [];
    const schedule = retryBackoffSchedule();
    // A failed turn's session, kept only for a retry on the same CLI inside this turn: a session
    // that never answered is never saved as the conversation's.
    let retrySession = null;
    const here = () => ({ harness: agent.harness, model: agent.model });

    // A primary already cooling down starts on a healthy fallback instead of failing first. One
    // this agent already runs on is continued quietly: no second handoff, banner, note or record.
    if (isCooledDown(agent.harness, agent.model)) {
      const plan = pickFallback({ agent, current: here(), config, known, cooldowns: readCooldowns(), visited });
      if (plan) {
        hops++;
        const already = plan.target.harness === state.harness || Boolean(state.sessions?.[plan.target.harness]);
        prompt = applyFallback(plan, { prompt, lastReply: "", reason: "its harness is cooling down", notes, visited, silent: already });
        basePrompt = prompt;
      }
    }
    syncHarness({ announce: true }); // a harness changed in Settings applies to this turn (a no-op after a failover)

    for (;;) {
      const att = await attempt(prompt, retrySession);
      const { r, usage, tools } = att;
      if (tools.length) priorActions.push(...tools);
      const failure = classifyResult(r);
      const exhausted = isExhausted(failure);
      settleAttempt(att, exhausted);

      if (!exhausted && r.error && !r.cancelled && isTransientFailure(failure) && transientRetries < TRANSIENT_RETRY_MAX) {
        const rateWait = failure.kind === "rate_limit" && Number.isFinite(failure.retryAfterMs) ? failure.retryAfterMs : 0;
        const backoffMs = Math.max(schedule[transientRetries] ?? schedule.at(-1) ?? 0, rateWait);
        transientRetries++;
        say(`${DIM}Transient error (${stripUnsafeEscapes(failure.reason)}): retrying (${transientRetries}/${TRANSIENT_RETRY_MAX})${backoffMs > 0 ? ` after ${backoffMs}ms` : ""}…${OFF}`);
        await sleep(backoffMs);
        prompt = transientRetryPrompt({ attempt: transientRetries, max: TRANSIENT_RETRY_MAX, reason: failure.reason, actions: priorActions, basePrompt, cwd });
        retrySession = null;
        continue;
      }

      if (!exhausted) {
        let finalR = r;
        if (isHeadlessChild && !r.error && !r.cancelled && !r.asked) finalR = await runLandingGate(r, { turnStartedAt, boardCountAtStart });
        finish(finalR, text, notes);
        if (finalR.error && !finalR.cancelled) dropUnchangedChildWorktree();
        if (!finalR.error && !finalR.cancelled) rotateIfFull(usage, config);
        stopIfAsked();
        return { asked: Boolean(finalR.asked), cancelled: Boolean(finalR.cancelled), error: finalR.error ?? null, held: false, resetAt: null };
      }

      recordCooldown({ harness: agent.harness, model: agent.model, kind: failure.kind, reason: failure.reason, until: failure.resetAt });
      const cooldowns = readCooldowns();
      const plan = hops >= maxHops ? null : pickFallback({ agent, current: here(), config, known, cooldowns, visited });
      if (!plan) {
        const skipped = hops >= maxHops ? [] : (fallbackPlan({ agent, current: here(), config, known, cooldowns, visited })?.skipped ?? []);
        let retry = null;
        if (effectiveThread && effectiveThread !== "main") {
          const { earliestResetAtMs } = earliestChainResetAt({
            primary,
            fallbacks: [...agentFallbacks, ...(config.fallbacks ?? [])],
            cooldowns,
            fallbackResetAt: failure.resetAt ?? null,
          });
          retry = scheduleQuotaRetry(root, effectiveThread, { resetAtMs: earliestResetAtMs, reason: failure.reason });
        }
        finish(held(r, failure, skipped, retry), text, notes);
        stopIfAsked();
        return { asked: false, cancelled: false, error: null, held: true, resetAt: failure.resetAt ?? null };
      }
      hops++;
      retrySession = plan.sameHarness ? r.session ?? retrySession : null;
      prompt = applyFallback(plan, { prompt, lastReply: r.text, reason: failure.reason, failure, notes, visited });
      basePrompt = prompt;
    }
  }

  /** The thread's record, or null (Main, or a thread that is gone). */
  function threadRecord() {
    if (!effectiveThread || effectiveThread === "main") return null;
    try {
      return T.loadTask(root, effectiveThread);
    } catch {
      return null;
    }
  }

  /** Starts the conversation over in place: writes a rotation handover, resets the session, and queues it for the next turn. */
  function rotateInPlace({ turnInput = 0, limit = 0 } = {}) {
    const threadId = effectiveThread || task || (effectiveRole === "main" ? "main" : who);
    pendingHandover = buildHandover(root, { threadId, kind: "rotation" });
    const childPrefix = effectiveRole === "child" ? `rotation-${slug(who)}-` : null;
    const filename = childPrefix ? `${childPrefix}${Date.now()}.md` : `rotation-${Date.now()}.md`;
    pendingHandoverFile = writeHandoverFile(root, threadId, filename, pendingHandover, { prefix: childPrefix });
    acp.current?.close();
    acp.current = null;
    const sessions = { ...(state.sessions ?? {}) };
    delete sessions[agent.harness];
    state = { ...state, session: null, sessions };
    save();
    const detail = limit > 0 ? `${turnInput}/${limit} tokens` : `${Math.round(ROTATE_AT * 100)}% full`;
    say(`${DIM}Context limit reached (${detail}): the next turn starts a new conversation from a rotation handover.${OFF}`);
  }

  /**
   * After a turn (reply and usage already logged): enforces contextLimitFor for Main, thread leads,
   * and children. A Goal lead is told once to checkpoint; Main, Task leads, and children rotate in place.
   */
  function rotateIfFull(usage, config = resilienceConfig()) {
    if (effectiveRole !== "main" && effectiveRole !== "sub" && effectiveRole !== "child") return;
    const turnInput = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
    const limit = contextLimitFor({ role: effectiveRole, model: agent.model, config });
    if (!(limit > 0) || turnInput < limit) return;
    if (effectiveRole === "sub") {
      const rec = threadRecord();
      if (!rec) return;
      if (isGoalThread(rec)) {
        if (contextWarned) return;
        contextWarned = true;
        machine.add(CONTEXT_FULL);
        queue.push(CONTEXT_FULL);
        return;
      }
    }
    return rotateInPlace({ turnInput, limit });
  }

  /**
   * `bh goal checkpoint` left stop-after-turn.json: this turn's reply and usage are logged, so the
   * lead ends cleanly here (never mid-turn): the file goes, the thread forgets its lead, exit 0.
   */
  function stopIfAsked() {
    if (effectiveRole !== "sub" || !effectiveThread || effectiveThread === "main") return;
    const file = store(root, "threads", effectiveThread, "stop-after-turn.json");
    if (!exists(file)) return;
    rmSync(file, { force: true });
    try {
      T.updateTask(root, effectiveThread, (t) => void (t.lead = null));
    } catch {}
    say(`${DIM}Cycle checkpointed: this lead stops here.${OFF}`);
    quit();
  }

  function finish(r, input = "", notes = []) {
    if (address) writeJson(join(DATA, "activity", `${fileKey(address)}.json`), { line: null, at: now() });
    let reply = r.text?.trim() ?? "";
    if (r.cancelled) {
      say(`${DIM}Stopped.${OFF}`);
      reply = reply ? `${reply}\n\n_Stopped before finishing._` : "_Stopped._";
    } else if (r.error) {
      say(`${RED}${stripUnsafeEscapes(r.error)}${OFF}`);
      reply = `${reply ? `${reply}\n\n` : ""}**Couldn't finish:**\n\n\`\`\`\n${String(r.error).slice(-1500)}\n\`\`\``;
    }
    // A failover says so once, before the answer it brought back.
    if (notes.length) reply = [notes.join("\n\n"), reply].filter(Boolean).join("\n\n");
    // Every agent's answer reaches the chat, a child's too (it also reports to its parent); toChat
    // says when a turn leaves nothing there.
    const chat = toChat(input, reply, { asked: r.asked });
    if (chat && reply) logTurn({ role: effectiveRole === "main" || effectiveRole === "sub" ? "lead" : "worker", from: who, text: reply, tools: turnTools });
    if (address) {
      // The log first, the display copy after: a reader of the log never misses the turn the
      // `.md` already shows. A turn that ended on a question card logs that, so the chat stops
      // waiting for a reply that is not coming.
      const log = join(DATA, "replies", `${fileKey(address)}.jsonl`);
      if (chat) {
        const kind = r.cancelled ? "stopped" : r.error ? "error" : "reply";
        logReply(log, { at: now(), kind, name: who, text: chat });
        writeText(join(DATA, "replies", `${fileKey(address)}.md`), replyText(chat));
      } else if (r.asked) {
        logReply(log, { at: now(), kind: "asked", name: who, text: "" });
      }
    }
    if (r.error && !r.cancelled && (effectiveRole === "child" || parent)) reportFailedTurn(r.error);
    status(r.error ? "error" : "done", r.error ? String(r.error).split("\n")[0] : undefined);
  }

  /** True when this child is already stopped (`merged`/`dropped`/`done`) or its task is closed. */
  function isCurrentChildStopped() {
    if (!task) return false;
    const loaded = load(T.loadTask, task);
    if (!loaded) return false;
    if (isTaskStopped(loaded)) return true;
    const matches = (loaded.children ?? []).filter((c) => c.name === who || (address && c.address === address));
    if (!matches.length) return false;
    return matches.every((c) => c.state !== "open" && c.state !== "starting");
  }

  /** A failed child turn is an unknown outcome: the board and the parent hear it, best effort. */
  function reportFailedTurn(error) {
    const reason = String(error).split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 240) ?? "unknown error";
    try {
      if (task) T.post(root, task, { kind: "note", text: `Turn failed (unknown outcome): ${reason}`, from: who, step: step ? Number(step) : null });
    } catch {}
    if (isCurrentChildStopped()) return;
    try {
      if (parent) team.hc(["send", parent, `[child-outcome] ${who} status=unknown: ${reason}`]);
    } catch {}
  }

  async function cli() {
    ({ agent, known } = current());
    const argv = interactive(agent, known, state, key, { role: effectiveRole, cwd, root });
    say(`${DIM}Opening ${argv.join(" ")}. Quit it to come back here.${OFF}`);
    keysOff();
    const child = launch(argv, { cwd, stdio: "inherit" });
    await new Promise((resolve) => {
      child.on("error", (e) => {
        say(`${RED}${e.message}${OFF}`);
        resolve();
      });
      child.on("close", resolve);
    });
    keysOn();
    say();
    header();
    status("idle");
  }

  async function handle(text) {
    const words = text.trim();
    if (words === "/exit" || words === "/quit") return quit();
    if (words === "/cli") return cli();
    if (words === "/new") {
      acp.current?.close();
      acp.current = null;
      state = { harness: agent.harness, session: null, sessions: {}, root };
      save();
      say(`${DIM}A new conversation: the next message starts it.${OFF}`);
      return;
    }
    if (words === "/team") {
      makeBrief();
      return runTurn(`${brief}\n\nThat is your brief again (the team or what you know may have changed). Reply with one line once you have read it.`);
    }
    return runTurn(intake(text));
  }

  let busy = false;
  let turns = 0;
  let contextWarned = false;
  async function drain() {
    if (busy) return;
    busy = true;
    try {
      while (queue.length) {
        const next = queue.shift();
        if (!next.startsWith("/") && turns++) say(`${DIM}${"─".repeat(24)}${OFF}`);
        await handle(next);
      }
    } finally {
      busy = false;
      prompt();
    }
  }

  function enqueue(text) {
    if (!text.trim()) return prompt();
    queue.push(text.replace(/^\s*\n/, "").trimEnd()); // a template's empty body leaves blank lines in front
    if (busy) say(`${DIM}(Queued: it goes after this turn.)${OFF}`);
    drain();
  }

  function cancel() {
    if (running) {
      running.cancel();
      return true;
    }
    return false;
  }

  function quit() {
    cancel();
    acp.current?.close();
    keysOff();
    status("idle");
    process.exit(0);
  }

  const keys = new Keys({
    line: enqueue,
    esc: () => {
      if (!cancel() && keys.buf) {
        keys.clear();
        say();
        prompt();
      }
    },
    interrupt: () => {
      if (cancel()) return;
      if (keys.buf) {
        keys.clear();
        say();
        prompt();
      } else say(`\n${DIM}Ctrl+D or /exit quits.${OFF}`);
    },
    eof: quit,
    echo: (s) => tty && write(s),
  });
  const onData = (d) => keys.feed(d);

  function keysOn() {
    if (!tty) return;
    process.stdin.setRawMode(true);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", onData);
    process.stdin.resume();
    write("\x1b[?2004h"); // bracketed paste: `hc send` text arrives whole
  }
  function keysOff() {
    if (!tty) return;
    write("\x1b[?2004l");
    process.stdin.off("data", onData);
    process.stdin.setRawMode(false);
    process.stdin.pause();
  }

  // Everything the harness runs knows it is an agent: bh then refuses the user's settings.
  process.env.BH_AGENT = who;
  const spawnDepth = Number(depth);
  if (depth !== null && depth !== undefined && Number.isFinite(spawnDepth)) process.env.BH_SPAWN_DEPTH = String(Math.max(0, Math.floor(spawnDepth)));
  if (parent) process.env.BH_PARENT = parent;
  if (task) process.env.BH_TASK = task;
  if (step) process.env.BH_STEP = String(step);
  if (mode === "lead") process.env.BH_LEAD = "1";
  process.env.BH_ROLE = effectiveRole;
  if (effectiveThread) process.env.BH_THREAD = effectiveThread;
  else delete process.env.BH_THREAD;
  for (const sig of ["SIGTERM", "SIGHUP"]) process.on(sig, quit);
  if (tty) write(`\x1b]2;${who}\x07`);
  if (address) team.hc(["label", address, "bot-herdr.briefed3=1", "bot-herdr.headless=1", `bot-herdr.role=${effectiveRole}`, ...(effectiveThread ? [`bot-herdr.thread=${effectiveThread}`] : [])]);
  ensureDir(join(DATA, "replies"));
  header();
  if (resumed.moved) say(`${DIM}${who} is in another project now: a new conversation.${OFF}`);
  save(); // the saved conversation now names its project
  keysOn();
  if (first.trim()) {
    say(`${BOLD}›${OFF} ${first.trim()}\n`);
    if (effectiveRole !== "main") machine.add(first); // a spawner's brief or a kickoff: not the user's words
    queue.push(first);
    drain();
  } else {
    status("idle");
    prompt();
  }
  if (!tty) {
    // Not a terminal (a test, a pipe): every line is a message, and the end of input quits.
    process.stdin.setEncoding("utf8");
    let rest = "";
    process.stdin.on("data", (d) => {
      rest += d;
      let at;
      while ((at = rest.indexOf("\n")) >= 0) {
        enqueue(rest.slice(0, at));
        rest = rest.slice(at + 1);
      }
    });
    process.stdin.on("end", async () => {
      if (rest.trim()) enqueue(rest);
      while (busy || queue.length) await new Promise((r) => setTimeout(r, 50));
      quit();
    });
  }
  return new Promise(() => {}); // runs until /exit
}

