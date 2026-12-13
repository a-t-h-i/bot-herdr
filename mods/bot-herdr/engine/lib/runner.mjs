// Headless turns: each message to an agent runs its harness in its own non-interactive mode
// (Claude Code `-p`, `codex exec`, pi `-p --mode json`, or the Agent Client Protocol for Gemini,
// opencode and Qwen Code), resuming the agent's own session, and turns the harness's JSON
// stream into a few plain events: what it is doing, and its final answer.
//
// The answer comes from the harness itself, so the chat always has it; the agent needn't
// remember to write a reply. The session is the harness's own, so `/cli` in the agent's terminal
// opens the same conversation in the full interactive CLI.
//
// What an agent may do without asking is the user's choice (Settings → Agent access):
//   standard (the default)  edit files in the project, read and search, run the team's own
//                           tools (bh, which also runs the project's checks, and hc), read-only
//                           git, and any command the user listed under "Also allow"; other
//                           commands are refused and the agent says so. Codex runs in its
//                           workspace-write sandbox.
//   full                    anything, with no prompts: only for a machine or folder the user
//                           is happy to let agents run free in. Claude Code refuses to start
//                           that way as root (a container or sandbox reports root too), so
//                           the turn tells it IS_SANDBOX: the user's choice still holds.
// pi and Oh My Pi have no permission system of their own: they run as they would in a terminal.

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import { HEADLESS, allowedFor, argvOf, effortsOf, headless, limitArgs } from "../../roster.js";
import { BH, DATA, ensureDir, projectRoot } from "./core.mjs";
import { maybeHoldPermission, projectAllow } from "./approvals.mjs";
import { claudeMcpConfigs } from "./tools.mjs";

export { HEADLESS, headless };
export const ACCESS = ["standard", "full"];

const WIN = process.platform === "win32";

/** An argument for cmd.exe (Windows runs npm's .cmd shims through it). */
function winQuote(a) {
  return /^[\w@%+=:,./\\-]+$/.test(a) ? a : `"${String(a).replace(/"/g, '""')}"`;
}

// ── Who agents run as ──────────────────────────────────────────────────────────────────────
// Started as root, herdr doesn't hand root to its agents: each harness runs as a normal user, so
// its files, sign-ins (~/.claude and the like) and permissions are that user's. The user is
// BH_AGENT_USER when set, else the one sudo was run by, else the owner of the project folder.
// BH_AGENT_USER=root keeps them as root.

const isRoot = () => !WIN && process.getuid?.() === 0;

/** A user's passwd entry: { name, uid, gid, home, shell }, or null. */
export function userEntry(nameOrUid, passwd = null) {
  let text = passwd;
  if (text === null) {
    try {
      text = readFileSync("/etc/passwd", "utf8");
    } catch {
      text = "";
    }
  }
  for (const line of text.split("\n")) {
    const [name, , uid, gid, , home, shell] = line.split(":");
    if (!name || uid === undefined) continue;
    if (name === String(nameOrUid) || uid === String(nameOrUid)) return { name, uid: Number(uid), gid: Number(gid), home, shell };
  }
  return null;
}

/** The groups a user is a member of in /etc/group, beyond their own. */
function memberGroups(name) {
  try {
    return readFileSync("/etc/group", "utf8").split("\n").map((l) => l.split(":"))
      .filter((f) => f.length >= 4 && f[3].split(",").includes(name)).map((f) => Number(f[2])).filter(Number.isFinite);
  } catch {
    return [];
  }
}

const userCache = new Map();

/**
 * The user agents run as when herdr is root: { name, uid, gid, home, groups }, or null to run
 * them as herdr itself (herdr isn't root, BH_AGENT_USER=root, or no user to hand them to).
 */
export function agentUser(cwd = process.cwd()) {
  if (!isRoot()) return null;
  const wanted = process.env.BH_AGENT_USER || process.env.SUDO_USER || "";
  const key = `${wanted}|${cwd}`;
  if (userCache.has(key)) return userCache.get(key);
  let u = null;
  if (wanted) u = userEntry(wanted);
  else {
    let owner = null;
    try {
      owner = statSync(cwd).uid;
    } catch {}
    if (owner) u = userEntry(owner);
  }
  let found = null;
  if (u && u.uid !== 0) {
    // Its own groups, and the ones herdr was given: on Android those carry network access
    // (inet, 3003) and appear in no /etc/group, so a switch that rebuilt them from there would
    // leave the agent offline.
    const groups = [...new Set([u.gid, ...memberGroups(u.name), ...(process.getgroups?.() ?? [])])].filter((g) => g !== 0);
    found = { ...u, groups, how: switcher(u, groups) };
    if (!found.how) found = null;
  }
  userCache.set(key, found);
  return found;
}

/** How to become the user: setpriv (keeps the groups), runuser, or node's own uid switch. Tried once. */
function switcher(u, groups) {
  const setpriv = ["setpriv", `--reuid=${u.uid}`, `--regid=${u.gid}`, `--groups=${groups.join(",")}`, "--"];
  const runuser = ["runuser", "-u", u.name, "--"];
  for (const prefix of [setpriv, runuser]) {
    const r = spawnSync(prefix[0], [...prefix.slice(1), "id", "-u"], { encoding: "utf8", timeout: 5000 });
    if (r.status === 0 && String(r.stdout).trim() === String(u.uid)) return { prefix };
  }
  const r = spawnSync("id", ["-u"], { uid: u.uid, gid: u.gid, encoding: "utf8", timeout: 5000 });
  if (r.status === 0 && String(r.stdout).trim() === String(u.uid)) return { uid: u.uid, gid: u.gid };
  return null;
}

/** Whether a harness started in `cwd` runs as root, where Claude Code only bypasses its permissions with IS_SANDBOX. */
export const asRoot = (cwd = process.cwd()) => isRoot() && !agentUser(cwd);

/** Starts a program, with Windows' .cmd shims working. Long text goes over stdin or in files. */
export function launch(argv, { cwd, env = process.env, stdio = ["pipe", "pipe", "pipe"] } = {}) {
  const [cmd, ...args] = argv;
  if (WIN) return spawn([cmd, ...args].map(winQuote).join(" "), { cwd, env, stdio, shell: true, windowsHide: true });
  const u = agentUser(cwd ?? process.cwd());
  if (!u) return spawn(cmd, args, { cwd, env, stdio });
  // The user's own home and name, so the harness finds its sign-in and settings there.
  const as = { ...env, HOME: u.home, USER: u.name, LOGNAME: u.name };
  delete as.SUDO_USER;
  delete as.SUDO_UID;
  delete as.SUDO_GID;
  delete as.SUDO_COMMAND;
  if (u.how.prefix) return spawn(u.how.prefix[0], [...u.how.prefix.slice(1), cmd, ...args], { cwd, env: as, stdio });
  return spawn(cmd, args, { cwd, env: as, stdio, uid: u.how.uid, gid: u.how.gid });
}

/** Ends a program and whatever it started. */
export function stop(child) {
  if (!child || child.exitCode !== null) return;
  if (WIN) {
    // taskkill ends the whole tree. Its home is System32, so a bare PATH can't hide it.
    const exe = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    const kill = existsSync(exe) ? spawn(exe, ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true }) : null;
    if (kill) kill.on("error", () => child.kill());
    else child.kill();
  } else child.kill("SIGTERM");
}

/** One short line for a tool call: "Read src/app.tsx", "Run npm test". */
export function toolLine(name, input = {}) {
  const n = String(name ?? "tool");
  const path = input.file_path ?? input.path ?? input.filePath ?? input.notebook_path ?? (Array.isArray(input.locations) ? input.locations[0]?.path : undefined);
  const command = input.command ?? input.cmd;
  const query = input.pattern ?? input.query ?? input.url ?? input.description;
  const what = (typeof command === "string" && command) || (typeof path === "string" && path) || (typeof query === "string" && query) || "";
  const verb = { Read: "Read", read: "Read", Edit: "Edit", edit: "Edit", MultiEdit: "Edit", Write: "Write", write: "Write", Bash: "Run", bash: "Run", shell: "Run", Grep: "Search", grep: "Search", Glob: "Find", find: "Find", ls: "List", WebFetch: "Fetch", WebSearch: "Search the web", TodoWrite: "Update its plan", Task: "Start a subagent" }[n] ?? n;
  return `${verb}${what ? ` ${String(what).split("\n")[0].slice(0, 140)}` : ""}`;
}

/**
 * An option's `preview` (Claude Code's AskUserQuestion) as its mockup: HTML as it is, anything
 * else as preformatted text. Null when there is no preview.
 */
export function previewMockup(preview) {
  if (typeof preview !== "string" || !preview.trim()) return null;
  if (preview.trim().startsWith("<")) return preview;
  const text = preview.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<pre style="margin:24px;font:15px/1.5 Consolas,ui-monospace,monospace;white-space:pre-wrap">${text}</pre>`;
}

/**
 * Claude Code's own question tool (AskUserQuestion) as bh ask's questions:
 * { questions: [{ question, header, options: [{ label, description, preview }], multiSelect }] }.
 * Run headless it can't show its own prompt, so the chat shows the questions instead.
 */
export function fromAskTool(input) {
  const list = Array.isArray(input?.questions) ? input.questions : [];
  const questions = list
    .filter((q) => q && typeof q.question === "string")
    .map((q) => ({
      seat: null,
      text: q.question,
      multi: Boolean(q.multiSelect),
      options: (Array.isArray(q.options) ? q.options : []).filter((o) => o?.label).map((o) => ({
        label: String(o.label).replace(/\s*\(Recommended\)\s*/i, "").trim(),
        meaning: String(o.description ?? ""),
        recommended: /\(Recommended\)/i.test(String(o.label)),
        mockup: previewMockup(o.preview),
      })),
    }));
  if (!questions.length) return null;
  return { title: list[0]?.header || "Questions", questions };
}

/** Reads a child's stdout as JSON lines. */
function lines(child, onLine) {
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let at;
    while ((at = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, at).trim();
      buf = buf.slice(at + 1);
      if (!line) continue;
      try {
        onLine(JSON.parse(line));
      } catch {
        // not JSON: a harness's own notice
      }
    }
  });
}

function collectErr(child) {
  let err = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (d) => {
    err = (err + d).slice(-4000);
  });
  return () => err.trim();
}

const textOf = (content) => (Array.isArray(content) ? content : []).filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("");
const extra = (agent) => (agent.args ? agent.args.split(/\s+/).filter(Boolean) : []);

/**
 * What a turn tells its listener, once per turn. A listener is only how the turn is shown: one
 * that throws (a closed pipe) must never take the turn, and the reply it ends with, with it.
 */
const safeOn = (on) => (event) => {
  try {
    on?.(event);
  } catch {
    // ignore output listener errors
  }
};

/** A turn whose harness says nothing for this long is over; tests pass a smaller `idleMs`. */
export const TURN_IDLE_MS = 30 * 60 * 1000;

/** The error a silent turn ends with: "no activity for 30 minutes: stopped". */
const idleStopped = (ms) => `no activity for ${ms >= 60_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms)} ms`}: stopped`;

/** A timer that fires after `ms` without a `pet`; `done` clears it. */
function watchdog(ms, fire) {
  let timer = setTimeout(fire, ms);
  timer.unref?.();
  return {
    pet: () => {
      clearTimeout(timer);
      timer = setTimeout(fire, ms);
    },
    done: () => clearTimeout(timer),
  };
}

// ── One-shot harnesses: a process per turn ─────────────────────────────────────────────────

/** Commands every agent may run in standard access: the team's tools and read-only git. */
export function standardCommands() {
  const bh = BH.replace(/\\/g, "/");
  return [`node "${bh}"`, `node ${bh}`, "hc", "git status", "git diff", "git log", "git show"];
}

/**
 * Claude Code's permissions: edits, the team's tools and what the user allowed; everything when
 * chosen. Full access always means bypassPermissions: as root (herdr in a container or a
 * fake-root sandbox like proot) Claude Code only starts that way when IS_SANDBOX=1, which
 * claudeEnv sets, so a chosen full access is never silently downgraded to standard.
 */
export function claudeAccess(access, allow = []) {
  if (access === "full") return ["--permission-mode", "bypassPermissions"];
  const commands = [...standardCommands(), ...allow].map((c) => `Bash(${c}:*)`);
  const tools = ["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "Glob", "Grep", "LS", "TodoWrite", "WebSearch", "WebFetch", ...commands];
  return ["--permission-mode", "acceptEdits", "--allowedTools", tools.join(",")];
}

/** The environment a Claude Code turn runs in: as root, IS_SANDBOX=1 lets the chosen full access start. */
export function claudeEnv(access, { root = asRoot() } = {}) {
  const { IS_SANDBOX, ...env } = process.env;
  return access === "full" && root ? { ...env, IS_SANDBOX: "1" } : env;
}

/** Commands children and thread leads are denied from running via Claude Code's Bash tool. */
export const CHILD_LEAD_DENIES = Object.freeze([
  "Bash(git push*)",
  "Bash(git -C * push*)",
  "Bash(git reset --hard*)",
  "Bash(git -C * reset --hard*)",
]);

const isPlainObject = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
const ruleSet = (tools, paths) => tools.flatMap((t) => paths.map((p) => `${t}(${p})`));

/** Mandatory Claude Code deny rules for secrets, credentials, bot-herdr config, and task evidence. */
export function claudeBaseDenies({ dataDir = DATA } = {}) {
  const normData = String(dataDir ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  const secretPaths = [".env", ".env.*", "**/.env", "**/.env.*", "~/.ssh/**", "~/.aws/**", "~/.config/gcloud/**", "~/.azure/**"];
  const configPaths = ["**/data/bot-herdr/config.json", ...(normData ? [`${normData}/config.json`] : [])];
  const statePaths = ["**/.bot-herdr/tasks/*/task.json", "**/.bot-herdr/tasks/*/checks.jsonl", "**/.bot-herdr/tasks/*/resolution.json", "**/.bot-herdr/tasks/*/gates/**"];
  return [...new Set([
    ...ruleSet(["Read", "Edit", "Write"], secretPaths),
    ...ruleSet(["Read", "Edit", "Write"], configPaths),
    ...ruleSet(["Edit", "Write"], statePaths),
    "Read(**/.bot-herdr/tasks/*/resolution.json)",
  ])];
}

function deepMergeObjects(base, next) {
  const out = { ...base };
  for (const [k, v] of Object.entries(next)) {
    out[k] = isPlainObject(out[k]) && isPlainObject(v) ? deepMergeObjects(out[k], v) : v;
  }
  return out;
}

function parseSettingsArg(raw, cwd, home) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (isPlainObject(parsed)) return parsed;
  } catch {}
  const expanded = text.startsWith("~/") ? join(home, text.slice(2)) : text;
  const candidate = existsSync(expanded) ? expanded : resolve(cwd, expanded);
  if (!existsSync(candidate)) return null;
  try {
    const parsed = JSON.parse(readFileSync(candidate, "utf8"));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function stripClaudeFlags(argv, { cwd, home, stripMcp }) {
  const cleaned = [];
  const settingsList = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (arg === "--settings" || arg.startsWith("--settings=")) {
      const raw = arg === "--settings" ? argv[++i] : arg.slice("--settings=".length);
      const parsed = parseSettingsArg(raw, cwd, home);
      if (parsed) settingsList.push(parsed);
    } else if (stripMcp && arg === "--strict-mcp-config") {
      continue;
    } else if (stripMcp && (arg === "--mcp-config" || arg.startsWith("--mcp-config="))) {
      if (arg === "--mcp-config") i++;
    } else {
      cleaned.push(argv[i]);
    }
  }
  return { cleaned, settingsList };
}

function pinnedMcpServers(agent, { home, root }) {
  const allowed = allowedFor(agent ?? {}, agent?.allowed ?? null);
  const allowedNames = allowed.mcp === null ? (Array.isArray(agent?.mcp) ? agent.mcp : []) : allowed.mcp;
  const all = claudeMcpConfigs(home, root);
  const pinned = {};
  for (const name of allowedNames) if (Object.hasOwn(all, name)) pinned[name] = all[name];
  return pinned;
}

/**
 * Normalizes a Claude Code argv so it always emits exactly one merged `--settings` object with
 * bot-herdr's mandatory denies, and isolates children/leads/classifier from unpinned MCP servers,
 * claude.ai connectors, and git push/reset --hard.
 */
export function buildClaudeLaunchArgs({ argv = [], agent = {}, role = null, cwd = process.cwd(), root = cwd, home = homedir(), dataDir = DATA } = {}) {
  const restricted = role ? (role !== "main" && role !== "orchestrator") : (agent?.role !== "orchestrator" && !agent?.lead);
  const { cleaned, settingsList } = stripClaudeFlags(argv, { cwd, home, stripMcp: restricted });
  const merged = settingsList.reduce((acc, obj) => deepMergeObjects(acc, obj), {});
  const collectedDenies = settingsList.flatMap((s) => (Array.isArray(s?.permissions?.deny) ? s.permissions.deny.filter((x) => typeof x === "string") : []));
  const deny = [...new Set([...collectedDenies, ...claudeBaseDenies({ dataDir }), ...(restricted ? CHILD_LEAD_DENIES : [])])];
  merged.permissions = { ...(isPlainObject(merged.permissions) ? merged.permissions : {}), deny };
  if (restricted) merged.disableClaudeAiConnectors = true;
  const mcpArgs = restricted ? ["--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: pinnedMcpServers(agent, { home, root }) })] : [];
  return [...cleaned, ...mcpArgs, "--settings", JSON.stringify(merged)];
}

/** Claude Code: `claude -p --output-format stream-json`, the brief as an appended system prompt. */
function claudeTurn({ agent, known, state, briefFile, prompt, cwd, root = cwd, role = null, on, access, allow, idleMs }) {
  const emit = safeOn(on);
  const first = !state.session;
  const id = state.session ?? randomUUID();
  const runningAsRoot = asRoot(cwd);
  const rawArgv = [
    ...argvOf(agent, known),
    "-p", "--output-format", "stream-json", "--verbose",
    ...claudeAccess(access, allow),
    ...(first ? ["--session-id", id, "--append-system-prompt-file", briefFile] : ["--resume", id]),
  ];
  const argv = buildClaudeLaunchArgs({ argv: rawArgv, agent, role, cwd, root });
  return oneShot(argv, prompt, cwd, (event, turn) => {
    if (event.type === "assistant") {
      for (const b of event.message?.content ?? []) {
        if (b.type === "tool_use") {
          // Its question tool can't prompt headless: the card is the question, and the turn ends
          // so the model waits for the answers (the next message) instead of deciding alone.
          const asked = b.name === "AskUserQuestion" ? fromAskTool(b.input) : null;
          if (asked) {
            emit({ kind: "ask", ...asked });
            turn.asked = true;
            return;
          }
          emit({ kind: "tool", line: toolLine(b.name, b.input) });
          // bh ask: the command writes the card itself, so the turn must outlive the call; it
          // ends when the call's result arrives (the user event below), not when it starts.
          if (asksPerson(b.name, b.input)) turn.askIds = [...(turn.askIds ?? []), b.id];
        }
        if (b.type === "text" && b.text?.trim()) {
          turn.text = b.text;
          emit({ kind: "text", text: b.text });
        }
      }
    } else if (event.type === "user") {
      // The result of a bh ask call: the card is made, so the turn ends here.
      for (const b of event.message?.content ?? []) {
        if (b.type === "tool_result" && (turn.askIds ?? []).includes(b.tool_use_id)) turn.asked = true;
      }
    } else if (event.type === "result") {
      if (event.is_error || (event.subtype && event.subtype !== "success")) turn.error = event.result?.trim() || (event.errors ?? []).join("; ") || `stopped: ${event.subtype}`;
      else if (typeof event.result === "string" && event.result.trim()) turn.text = event.result;
      const u = event.usage ?? {};
      if (Array.isArray(event.permission_denials) && event.permission_denials.length) emit({ kind: "denied", denials: event.permission_denials });
      emit({ kind: "usage", ...numbers({ input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens, costUsd: event.total_cost_usd, ms: event.duration_ms }) });
    }
  }, { session: id, idleMs, env: claudeEnv(access, { root: runningAsRoot }) });
}

/**
 * Claude Code's own compaction of a saved conversation, headless: `/compact` as the turn's prompt.
 * `bh agent` runs it between tasks (agent.mjs). Returns { ok, session, error }; another harness,
 * or no saved session, has no way to compact and gets `ok: false`.
 */
export async function compactSession({ agent, known = [], state, cwd, root = cwd, role = null, access = "standard", allow = [], idleMs } = {}) {
  if (agent.harness !== "claude" || !state?.session) return { ok: false, session: state?.session ?? null, error: "no saved claude session" };
  const runningAsRoot = asRoot(cwd);
  const rawArgv = [
    ...argvOf(agent, known),
    "-p", "--output-format", "stream-json", "--verbose",
    ...claudeAccess(access, allow),
    "--resume", state.session,
  ];
  const argv = buildClaudeLaunchArgs({ argv: rawArgv, agent, role, cwd, root });
  let compacted = false;
  let error = "";
  const r = oneShot(argv, "/compact", cwd, (event, turn) => {
    if (event.type === "system" && event.subtype === "compact_boundary") compacted = true;
    if (event.type === "result" && (event.is_error || (event.subtype && event.subtype !== "success"))) error = String(event.result ?? event.subtype);
    if (event.session_id) turn.session = event.session_id;
  }, { session: state.session, idleMs, env: claudeEnv(access, { root: runningAsRoot }) });
  const done = await r.done;
  return { ok: compacted && !done.error && !error, session: done.session ?? state.session, error: error || done.error || (compacted ? "" : "no compaction") };
}

/** The numbers of a usage report that are really there: missing ones are left out, never zero-filled. */const numbers = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === "number" && Number.isFinite(v)));

/** Adds pi's per-message usage onto a turn's running numbers: it reports each assistant message. */
function addUsage(total, u) {
  if (!u) return total;
  for (const k of ["input", "output", "cacheRead", "cacheWrite"]) if (typeof u[k] === "number") total[k] = (total[k] ?? 0) + u[k];
  if (typeof u.cost?.total === "number") total.costUsd = (total.costUsd ?? 0) + u.cost.total;
  return total;
}

/** Codex: `codex exec --json`, resumed by thread id; the brief leads the first prompt. */
function codexTurn({ agent, known, state, brief, prompt, cwd, on, access, idleMs }) {
  const emit = safeOn(on);
  const run = known.find((k) => k.key === agent.harness)?.run ?? ["codex"];
  const effort = agent.effort && effortsOf("codex", agent.model).includes(agent.effort) ? ["-c", `model_reasoning_effort=${agent.effort}`] : [];
  const argv = [
    ...run, "exec", "--json", "--skip-git-repo-check",
    "-s", access === "full" ? "danger-full-access" : "workspace-write", "-c", "approval_policy=never",
    ...(agent.model ? ["-m", agent.model] : []), ...effort, ...extra(agent), ...limitArgs(agent),
    ...(state.session ? ["resume", state.session] : []), "-",
  ];
  const text = state.session ? prompt : `${brief}\n\n${prompt}`;
  return oneShot(argv, text, cwd, (event, turn) => {
    if (event.type === "thread.started" && event.thread_id) turn.session = event.thread_id;
    const item = event.item ?? {};
    if (event.type === "item.started" && item.type === "command_execution") {
      emit({ kind: "tool", line: toolLine("bash", { command: item.command }) });
      // bh ask: the command writes the card itself; the turn ends when the command completes.
      if (asksPerson("bash", { command: item.command })) turn.askCmd = item.command;
    }
    if (event.type === "item.completed" && item.type === "command_execution" && item.command && item.command === turn.askCmd) turn.asked = true;
    if (event.type === "item.completed") {
      if (item.type === "agent_message" && item.text?.trim()) {
        turn.text = item.text;
        emit({ kind: "text", text: item.text });
      }
      if (item.type === "file_change") for (const ch of item.changes ?? []) emit({ kind: "tool", line: toolLine(ch.kind === "add" ? "write" : "edit", { path: ch.path }) });
      if (item.type === "web_search") emit({ kind: "tool", line: toolLine("WebSearch", { query: item.query }) });
      if (item.type === "mcp_tool_call") emit({ kind: "tool", line: `${item.server ?? "mcp"}: ${item.tool ?? "tool"}` });
    }
    if (event.type === "turn.completed") {
      const u = event.usage ?? {};
      const counts = numbers({ input: u.input_tokens, output: u.output_tokens, cacheRead: u.cached_input_tokens });
      // Codex counts cached input inside input_tokens: keeping both would count it twice.
      if (typeof counts.input === "number" && typeof counts.cacheRead === "number") counts.input = Math.max(0, counts.input - counts.cacheRead);
      emit({ kind: "usage", ...counts });
    }
    if (event.type === "turn.failed") turn.error = event.error?.message ?? "Codex reported a failed turn";
  }, { session: state.session, idleMs });
}

/** pi and Oh My Pi: `-p --mode json`, one session folder per agent; the brief as a system prompt file. */
function piTurn({ agent, known, state, key, briefFile, prompt, cwd, on, idleMs }) {
  const emit = safeOn(on);
  const dir = ensureDir(join(DATA, "sessions", key));
  const argv = [...argvOf(agent, known), "-p", "--mode", "json", "--session-dir", dir, "--append-system-prompt", briefFile, ...(state.session ? ["--continue"] : [])];
  const usage = {}; // the turn's tokens and cost, summed over its assistant messages
  return oneShot(argv, prompt, cwd, (event, turn) => {
    if (event.type === "session" && event.id) turn.session = event.id;
    if (event.type === "tool_execution_start") {
      emit({ kind: "tool", line: toolLine(event.toolName, event.args ?? {}) });
      // bh ask: the command writes the card itself; the turn ends when the tool call ends.
      if (asksPerson(event.toolName, event.args ?? {})) turn.askTool = { id: event.toolCallId ?? null, name: event.toolName };
    }
    if (event.type === "tool_execution_end" && turn.askTool && (turn.askTool.id !== null ? event.toolCallId === turn.askTool.id : event.toolName === turn.askTool.name)) turn.asked = true;
    if (event.type === "message_end" && event.message?.role === "assistant") {
      const text = textOf(event.message.content);
      if (text.trim()) {
        turn.text = text;
        emit({ kind: "text", text });
      }
      if (event.message.usage) emit({ kind: "usage", ...numbers(addUsage(usage, event.message.usage)) });
      if (event.message.stopReason === "error") turn.error = event.message.errorMessage || "the model returned an error";
    }
  }, { session: state.session ?? "pi", idleMs });
}

function asksPerson(name, input = {}) {
  if (name === "AskUserQuestion") return true;
  const command = input.command ?? input.cmd;
  if (typeof command !== "string") return false;
  const cmd = command.replace(/\\/g, "/");
  return /\bbh(?:\.mjs)?["']?\s+ask\b/.test(cmd) || /\/bh\.mjs["']?\s+ask\b/.test(cmd);
}

/** Runs one process for one turn: the prompt on stdin, JSON lines out. */
function oneShot(argv, prompt, cwd, handle, init = {}) {
  const child = launch(argv, { cwd, env: init.env });
  const ms = init.idleMs ?? TURN_IDLE_MS;
  const turn = { text: "", error: null, session: init.session ?? null, cancelled: false, asked: false, exitCode: null, meta: null };
  const err = collectErr(child);
  const idle = watchdog(ms, () => {
    turn.error = idleStopped(ms); // not cancelled: the reply must say why it stopped
    stop(child);
  });
  lines(child, (event) => {
    if (turn.asked) return;
    idle.pet();
    handle(event, turn);
    if (turn.asked) stop(child); // it asked the user: the turn ends here
  });
  child.stdin.on("error", () => {});
  child.stdin.end(prompt);
  return {
    done: ended(child, turn, argv, err, idle),
    cancel: () => {
      idle.done();
      turn.cancelled = true;
      stop(child);
    },
  };
}

/** The turn's `done`: the child's end, with its last stderr when it failed and said nothing. */
function ended(child, turn, argv, err, idle) {
  return new Promise((resolve) => {
    child.on("error", (e) => resolve({ ...turn, error: `couldn't start ${argv[0]}: ${e.message}` }));
    child.on("close", (code) => {
      // The harness's own exit code: a classifier reads it, so a crash is not guessed from stderr.
      turn.exitCode = typeof code === "number" ? code : null;
      if (turn.cancelled || turn.asked) return resolve(turn);
      if (code !== 0 && !turn.text && !turn.error) turn.error = err().split("\n").slice(-6).join("\n") || `${argv[0]} exited with ${code}`;
      resolve(turn);
    });
  }).finally(() => idle.done());
}

// ── ACP harnesses: one process for the agent's whole life ──────────────────────────────────

/**
 * Whether an ACP tool call may run without asking, by access level: reading, searching, editing
 * and fetching always; a command when it starts with one the team or the user allowed.
 */
export function acpAllowed(kind, access, { command = "", allow = [] } = {}) {
  if (access === "full") return true;
  if (["read", "search", "think", "edit", "fetch"].includes(String(kind ?? ""))) return true;
  if (kind !== "execute" || typeof command !== "string") return false;
  const cmd = command.trim().replace(/\\/g, "/");
  if (/[;&|`$<>]|\n/.test(cmd)) return false; // one plain command, nothing chained
  return [...standardCommands(), ...allow].some((p) => cmd === p || cmd.startsWith(`${p} `));
}

/** A turn's numbers: a usage_update's fields, with the prompt response's token split over them. */
function turnUsage(update, response) {
  const split = numbers({
    input: response?.inputTokens,
    output: response?.outputTokens,
    cacheRead: response?.cachedReadTokens,
    cacheWrite: response?.cachedWriteTokens,
  });
  const usage = { ...(update ?? {}), ...split };
  return Object.keys(usage).length ? usage : null;
}

/** A JSON-RPC session with an Agent Client Protocol agent (Gemini CLI, opencode, Qwen Code). */
export class Acp {
  constructor({ agent, known, cwd, access, allow = [] }) {
    const run = known.find((k) => k.key === agent.harness)?.run ?? [agent.harness];
    this.argv = [...run, ...HEADLESS[agent.harness].acp, ...extra(agent)];
    this.agent = agent;
    this.harnessName = known.find((k) => k.key === agent.harness)?.name ?? agent.harness;
    this.newResult = null; // what session/new offered: config options and models
    this.modelSet = null; // the model the session is running (set once it takes)
    this.cwd = cwd;
    this.access = access;
    this.allow = allow;
    this.next = 1;
    this.pending = new Map();
    this.held = new Set();
    this.cancelled = false;
    this.child = null;
    this.session = null;
    this.text = "";
    this.block = "";
    this.asked = false;
    this.askCall = null; // a bh ask tool call in flight: the turn ends when it completes
    this.usage = null; // the turn's numbers from a usage_update, merged with the prompt response's usage
    this.cost = null; // the session's running cost: usage_update is cumulative, so the turn takes the rise
    this.costAtStart = null; // the session's cost when this turn began
    this.retryMeta = null; // OpenCode's `_meta["opencode/retry"]`: what it said about a rate-limit retry
    this.on = () => {};
  }

  send(message) {
    this.child?.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  request(method, params) {
    const id = this.next++;
    this.send({ id, method, params });
    return new Promise((resolve) => this.pending.set(id, resolve));
  }

  async start() {
    this.child = launch(this.argv, { cwd: this.cwd });
    this.err = collectErr(this.child);
    this.child.stdin.on("error", () => {});
    this.child.on("close", () => {
      this.child = null;
      this.session = null;
      this.cancelHeld();
      for (const resolve of this.pending.values()) resolve({ error: { message: this.err() || "the agent stopped" } });
      this.pending.clear();
    });
    lines(this.child, (m) => this.message(m));
    const init = await this.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "bot-herdr", version: "1" } });
    if (init.error) throw new Error(init.error.message ?? "the agent didn't start");
    const made = await this.request("session/new", { cwd: this.cwd, mcpServers: [] });
    if (made.error || typeof made.result?.sessionId !== "string") throw new Error(made.error?.message ?? "the agent didn't open a session (sign in to it once in a terminal)");
    this.session = made.result.sessionId;
    this.newResult = made.result;
    this.modelSet = null; // a fresh session: the chosen model goes on before the first prompt
    this.cost = null; // a new session starts its running cost again
  }

  /**
   * Puts the agent's chosen model on the session. The standard way is the model config option
   * (every current ACP agent takes it); an older one that listed `models` instead takes
   * session/set_model. One that offered neither gets both, and a refusal is said out loud,
   * so a harness silently running its default never surprises anyone.
   */
  async pickModel() {
    if (!this.agent.model || this.modelSet === this.agent.model) return;
    const made = this.newResult ?? {};
    const option = (Array.isArray(made.configOptions) ? made.configOptions : []).find((o) => o.category === "model");
    const listed = Array.isArray(made.models) && made.models.length > 0;
    let r;
    if (option) r = await this.request("session/set_config_option", { sessionId: this.session, configId: option.id, value: this.agent.model });
    else if (listed) r = await this.request("session/set_model", { sessionId: this.session, modelId: this.agent.model });
    else {
      r = await this.request("session/set_config_option", { sessionId: this.session, configId: "model", value: this.agent.model });
      if (r.error) r = await this.request("session/set_model", { sessionId: this.session, modelId: this.agent.model });
    }
    this.modelSet = this.agent.model; // asked once per model: a refused harness keeps its default
    if (r.error) this.on({ kind: "tool", line: `Model ${this.agent.model} not set (${r.error.message ?? "refused"}): ${this.harnessName} runs its default` });
  }

  /** A chunk of the agent's words: the reply is the last block that had any. */
  said(chunk) {
    this.block += chunk;
    if (this.block.trim()) this.text = this.block;
  }

  /**
   * OpenCode's `usage_update`: `used` is the last step's token count (no input/output split) and
   * `cost` is the session's running total, so a turn records the rise since the turn began. The
   * prompt response's own `usage` carries the split, and replaces `used` when it arrives.
   */
  usageUpdate(u) {
    const amount = typeof u.cost?.amount === "number" ? u.cost.amount : null;
    const delta = amount === null ? null : Math.max(0, amount - (this.costAtStart ?? 0));
    if (amount !== null) this.cost = amount;
    this.usage = {
      ...(this.usage ?? {}),
      ...(typeof u.used === "number" ? { input: u.used } : {}),
      ...(delta !== null ? { costUsd: delta } : {}),
    };
  }

  message(m) {
    this.idle?.pet(); // anything from the agent means the turn is alive
    if (m.method === "session/update") {
      const u = m.params?.update ?? {};
      // A retry notice (OpenCode's rate-limit retry) says the harness is throttled right now;
      // `null` means the retry started, so there is nothing to report any more.
      const retry = u._meta?.["opencode/retry"] ?? m.params?._meta?.["opencode/retry"];
      if (retry !== undefined) this.retryMeta = retry;
      if (u.sessionUpdate === "usage_update") this.usageUpdate(u);
      if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") this.said(u.content.text);
      if (u.sessionUpdate === "tool_call") {
        this.block = ""; // what it says after a tool call is a new block; the last non-empty block stays the reply
        const input = { ...(u.rawInput ?? {}), locations: u.locations };
        this.on({ kind: "tool", line: toolLine(u.title ?? u.kind ?? "tool", input) });
        // bh ask: the command writes the card itself; let it run, and end the turn when it's done.
        if (asksPerson(u.title ?? u.kind ?? "tool", input) && u.toolCallId !== undefined) this.askCall = u.toolCallId;
      }
      if (u.sessionUpdate === "tool_call_update" && u.toolCallId === this.askCall && u.status === "completed") {
        this.asked = true; // the card is made: stop the agent here, so it waits for the answers
        this.askCall = null;
        if (this.session) this.send({ method: "session/cancel", params: { sessionId: this.session } });
      }
      return;
    }
    if (m.method === "session/request_permission" && m.id !== undefined) {
      const options = m.params?.options ?? [];
      const call = m.params?.toolCall ?? {};
      const command = call.rawInput?.command ?? call.rawInput?.cmd;
      const textCmd = Array.isArray(command) ? command.join(" ") : command;
      const asks = asksPerson(call.title ?? call.kind ?? "tool", { ...(call.rawInput ?? {}), command: textCmd });
      const root = projectRoot(this.cwd);
      // A bh ask call is allowed at every access level: its card is the prompt, and the turn
      // ends only once the command has run and written the card (the tool_call_update above).
      const allow = acpAllowed(call.kind, this.access, { command: textCmd, allow: [...this.allow, ...projectAllow(root)] }) || asks;
      if (asks && call.toolCallId !== undefined) this.askCall = call.toolCallId;
      // Under ask or guarded autonomy, a refused call can be held for the user's approval card.
      if (!allow && this.access !== "full") {
        let held = null;
        try {
          held = maybeHoldPermission({
            req: m, call, options, command: textCmd, access: this.access, root, agent: this.agent,
            send: (msg) => this.send(msg), on: this.on,
            onDone: () => { if (held) this.held.delete(held); },
          });
        } catch {
          held = null; // a broken hook must never leave the request unanswered: fall through to reject
        }
        if (held?.handled) {
          this.held.add(held);
          return;
        }
      }
      const pick = allow
        ? options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind === "allow_always")
        : options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind === "reject_always");
      this.send({ id: m.id, result: { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } } });
      if (!allow) this.on({ kind: "tool", line: `Refused (Agent access is standard): ${m.params?.toolCall?.title ?? m.params?.toolCall?.kind ?? "a tool"}` });
      return;
    }
    if (m.method && m.id !== undefined) {
      this.send({ id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
      return;
    }
    if (typeof m.id === "number" && this.pending.has(m.id)) {
      const resolve = this.pending.get(m.id);
      this.pending.delete(m.id);
      resolve(m);
    }
  }

  /** Cancels every held permission still waiting on the user and clears the set. */
  cancelHeld() {
    for (const entry of [...this.held]) {
      try {
        entry.cancel?.();
      } catch {}
    }
    this.held.clear();
  }

  turn({ brief, prompt, on, idleMs = TURN_IDLE_MS }) {
    this.on = safeOn(on);
    this.text = "";
    this.block = "";
    this.usage = null;
    this.costAtStart = this.cost;
    this.asked = false;
    this.askCall = null;
    this.cancelled = false;
    this.idleLost = null;
    this.idleStop = null;
    this.retryMeta = null;
    // A retry notice is a failed turn's evidence: a completed turn carries none, so its earlier
    // notice is never classified later as a limit that ended it.
    const out = (r) => ({ ...r, exitCode: null, meta: r.error && this.retryMeta ? { retry: this.retryMeta } : null });
    this.idle = watchdog(idleMs, () => {
      this.idleLost = idleStopped(idleMs);
      this.cancelHeld();
      if (this.session) this.send({ method: "session/cancel", params: { sessionId: this.session } });
      this.idleStop?.(); // the prompt's answer may never come: the turn ends here
    });
    const done = (async () => {
      try {
        const first = !this.child;
        if (first) await this.start();
        await this.pickModel(); // every turn: a model changed in Settings reaches a live session too
        if (this.idleLost) return out({ text: this.text, error: this.idleLost, session: this.session });
        if (this.cancelled) return out({ text: this.text, cancelled: true, session: this.session });
        const stopped = new Promise((resolve) => {
          this.idleStop = () => resolve({ stopped: true });
        });
        const r = await Promise.race([this.request("session/prompt", { sessionId: this.session, prompt: [{ type: "text", text: first ? `${brief}\n\n${prompt}` : prompt }] }), stopped]);
        // Some agents put the retry notice on the failed prompt's own error response.
        const retry = r?.error?._meta?.["opencode/retry"] ?? r?._meta?.["opencode/retry"];
        if (retry) this.retryMeta = retry;
        const seen = turnUsage(this.usage, r?.result?.usage);
        if (seen) this.on({ kind: "usage", ...seen });
        if (this.idleLost) return out({ text: this.text, error: this.idleLost, session: this.session });
        if (this.asked) return out({ text: this.text, asked: true, error: null, session: this.session });
        if (this.cancelled) return out({ text: this.text, cancelled: true, session: this.session });
        if (r.error) return out({ text: this.text, error: r.error.message ?? "the agent refused the prompt", session: this.session });
        if (r.result?.stopReason === "cancelled") return out({ text: this.text, cancelled: true, session: this.session });
        if (this.text.trim()) this.on({ kind: "text", text: this.text });
        return out({ text: this.text, error: null, session: this.session });
      } catch (e) {
        return out({ text: "", error: e.message, session: null });
      } finally {
        this.cancelHeld();
        this.idle?.done();
        this.idle = null;
      }
    })();
    return {
      done,
      cancel: () => {
        this.cancelled = true;
        this.idle?.done();
        this.cancelHeld();
        if (this.session) this.send({ method: "session/cancel", params: { sessionId: this.session } });
        this.idleStop?.();
      },
    };
  }

  close() {
    this.cancelHeld();
    stop(this.child);
  }
}

/**
 * One turn. `state` is the agent's saved { session }; `key` names its session folder; `brief`
 * the role brief (and `briefFile` the same text on disk); `access` standard or full, and
 * `allow` the commands the user added to standard. Returns
 * { done, cancel }: `done` resolves to { text, error, session, cancelled }.
 */
export function turn(opts) {
  const h = opts.agent.harness;
  if (h === "claude") return claudeTurn(opts);
  if (h === "codex") return codexTurn(opts);
  if (h === "pi" || h === "omp") return piTurn(opts);
  if (HEADLESS[h]?.acp) {
    opts.acp.current ??= new Acp(opts);
    opts.acp.current.agent = opts.agent; // the model or effort changed since the session opened
    opts.acp.current.access = opts.access;
    opts.acp.current.allow = opts.allow ?? [];
    return opts.acp.current.turn(opts);
  }
  throw new Error(`${h} has no headless mode here.`);
}

/** The interactive CLI on the same conversation, for `/cli`. */
export function interactive(agent, known, state, key, { role = null, cwd = process.cwd(), root = cwd } = {}) {
  const argv = argvOf(agent, known);
  if (agent.harness === "claude") {
    const base = state.session ? [...argv, "--resume", state.session] : argv;
    return buildClaudeLaunchArgs({ argv: base, agent, role, cwd, root });
  }
  if (agent.harness === "codex" && state.session) {
    const run = known.find((k) => k.key === "codex")?.run ?? ["codex"];
    return [...run, "resume", state.session];
  }
  if ((agent.harness === "pi" || agent.harness === "omp") && state.session) return [...argv, "--session-dir", join(DATA, "sessions", key), "--continue"];
  return argv;
}

