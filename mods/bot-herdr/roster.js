// The team: the seven roles (Orchestrator, Sub-Orchestrator, Design, Dev, QA, Research, Scout) and any agents the
// user adds, each on a harness with a model and an effort level. Pure functions, shared by the
// mod and the bh tool, so `npm test` can check them without herdr.

import { MODELS } from "./models.js";

/** Where the roster is kept (herdr shared state: every copy of the mod sees it, and it is saved). */
export const ROSTER_KEY = "bot-herdr.agents";

/** The roles every space has. `edits`: whether the role may change files; `inherit`: its default for inheriting context. */
export const ROLES = [
  { role: "orchestrator", name: "Orchestrator", aliases: ["master", "oracle", "lead"], edits: true, does: "Plans, hands work to the others, checks it and reports back. Gets every message that names no one." },
  { role: "sub-orchestrator", name: "Sub-Orchestrator", aliases: ["sub", "thread-lead"], edits: true, inherit: true, does: "Owns one Task or Goal thread, delegates Work Orders, and resolves when verified." },
  { role: "design", name: "Design", aliases: ["frontend", "designer"], edits: true, does: "UI, frontend logic, styling and accessibility." },
  { role: "dev", name: "Dev", aliases: ["backend"], edits: true, does: "Backend, APIs, data, security and integrations." },
  { role: "qa", name: "QA", aliases: ["test", "tests"], edits: true, does: "The quality gate: review and tests, as deep as the change's risk." },
  { role: "research", name: "Research", aliases: ["researcher"], edits: false, does: "Outside facts, with sources." },
  { role: "scout", name: "Scout", aliases: [], edits: false, does: "Reads the code and explains how something works." },
];

export const roleOf = (key) => ROLES.find((r) => r.role === key) ?? null;

/**
 * How each harness takes a model and an effort level on its command line. A harness that is not
 * listed gets `--model` and no effort flag; "Extra arguments" in Settings covers the rest.
 */
export const HARNESSES = {
  claude: { model: (m) => ["--model", m], effort: (e) => ["--effort", e], efforts: ["low", "medium", "high", "xhigh", "max"] },
  codex: { model: (m) => ["-m", m], effort: (e) => ["-c", `model_reasoning_effort=${e}`], efforts: ["minimal", "low", "medium", "high", "xhigh"] },
  pi: { model: (m) => ["--model", m], effort: (e) => ["--thinking", e], efforts: ["off", "minimal", "low", "medium", "high", "xhigh"] },
  omp: { model: (m) => ["--model", m], effort: (e) => ["--thinking", e], efforts: ["off", "minimal", "low", "medium", "high", "xhigh"] },
  gemini: { model: (m) => ["-m", m], efforts: [] },
  qwen: { model: (m) => ["-m", m], efforts: [] },
  opencode: { model: (m) => ["-m", m], efforts: [] },
};
const OTHER = { model: (m) => ["--model", m], efforts: [] };

/**
 * Harnesses bot-herdr can run headless (engine/lib/runner.mjs), with the name each reports to
 * herdr (OSC 7501 `app`, which picks its icon) and, for Agent Client Protocol ones, the
 * arguments that start that mode.
 */
export const HEADLESS = {
  claude: { app: "claude-code" },
  codex: { app: "codex" },
  pi: { app: "pi" },
  omp: { app: "oh-my-pi" },
  gemini: { app: "gemini", acp: ["--acp"] },
  opencode: { app: "opencode", acp: ["acp"] },
  qwen: { app: "qwen-code", acp: ["--acp"] },
  antigravity: { app: "antigravity", acp: ["acp"] },
};
export const headless = (key) => Object.hasOwn(HEADLESS, key);

/**
 * Harnesses that never report their status to herdr (no OSC 7501), so herdr's agents() leaves
 * them out. Their terminals are agents here all the same (live.js): idle, as far as anyone can tell.
 */
export const QUIET = new Set(["antigravity"]);

/**
 * CLIs that run a bare prompt once and exit, by command name: they take the first message of an
 * interactive session after this flag instead.
 */
export const PROMPT_FLAG = { agy: "-i", gemini: "-i", qwen: "-i" };

const command = (argv) => String(argv?.[0] ?? "").split(/[\\/]/).pop().replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase();

/** The flag a command's first message goes after, or null when it takes it as a bare argument. */
export const promptFlag = (argv) => PROMPT_FLAG[command(argv)] ?? null;

/** The command, ready for its first message to go last (herdr's tab.new and `hc run` add it there). */
export function withPrompt(argv, text) {
  const flag = promptFlag(argv);
  if (!flag || !String(text ?? "").trim() || argv.at(-1) === flag) return argv;
  return [...argv, flag];
}

/** Where Settings tells the chat whether agents run headless (the default) or as their CLI. */
export const HEADLESS_KEY = "bot-herdr.headless";

export const harnessOf = (key) => HARNESSES[key] ?? OTHER;

/** The models a harness lists, current ones first. Empty when we don't know them (type one). */
export const modelsOf = (key) => MODELS[key] ?? [];

/** The effort levels a harness (and, for Claude Code, the chosen model) takes. "" = its default. */
export function effortsOf(key, model = "") {
  const listed = modelsOf(key).find((m) => m.id === model);
  if (listed?.efforts) return listed.efforts;
  return harnessOf(key).efforts;
}

/** A name as it is typed after "@": lower case, one word. */
export function slug(name) {
  return String(name ?? "").trim().toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "") || "agent";
}

/**
 * Whether "Extra arguments" holds words for the agent rather than flags: some text, and no word
 * that starts with "-" (a sentence typed into the wrong field).
 */
export function looksLikeInstructions(args) {
  const words = String(args ?? "").trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && !words.some((w) => w.startsWith("-"));
}

/** An entry whose "Extra arguments" were instructions, with them moved to `instructions`. */
export function migrateArgs(a) {
  const args = String(a.args ?? "").trim();
  if (!looksLikeInstructions(args)) return a;
  const instructions = [String(a.instructions ?? "").trim(), args].filter(Boolean).join("\n\n");
  return { ...a, instructions, args: "" };
}

/** A list of names: trimmed, non-empty and each once. */
const names = (list) => [...new Set((Array.isArray(list) ? list : []).map((x) => String(x ?? "").trim()).filter(Boolean))];

/** An agent's own fallback chain: harness, model and effort, each trimmed; entries without a harness are dropped. */
const fallbacks = (list) => (Array.isArray(list) ? list
  .filter((f) => f && typeof f === "object")
  .map((f) => ({ harness: String(f.harness ?? "").trim(), model: String(f.model ?? "").trim(), effort: String(f.effort ?? "").trim() }))
  .filter((f) => f.harness) : []);

const clean = (a, i, fallback) => migrateArgs({
  id: String(a.id ?? `a${i}`),
  role: String(a.role ?? "custom"),
  name: String(a.name ?? "").trim() || `Agent ${i + 1}`,
  harness: String(a.harness ?? fallback),
  model: String(a.model ?? "").trim(),
  effort: String(a.effort ?? "").trim(),
  args: String(a.args ?? "").trim(),
  instructions: String(a.instructions ?? "").trim(),
  does: String(a.does ?? "").trim(),
  lead: Boolean(a.lead),
  ...(a.inherit === undefined ? {} : { inherit: Boolean(a.inherit) }),
  // The models and harnesses it fails over to when its own runs out (the first one first).
  fallbacks: fallbacks(a.fallbacks),
  // The skills and MCP servers it may use; empty = whatever its harness has installed.
  skills: names(a.skills),
  mcp: names(a.mcp),
});

/** A name no one else has: when it is taken, " 2", " 3"… (the first free one). */
function uniqueName(name, taken) {
  const base = String(name ?? "").trim() || "Agent";
  let out = base;
  for (let n = 2; taken.has(slug(out)); n++) out = `${base} ${n}`;
  taken.add(slug(out));
  return out;
}

/** The user's own agents, after the seven roles, each under a name no role or earlier agent has. */
function ownAgents(list, used) {
  const taken = new Set(ROLES.flatMap((r) => [slug(r.name), ...r.aliases]));
  return list.filter((a) => a.role === "custom" && !used.has(a)).map((a) => ({ ...a, name: uniqueName(a.name, taken), lead: false }));
}

/**
 * The roster as stored, made whole: the seven roles in order (each with what was saved for it),
 * then the user's own agents. The Orchestrator leads. With nothing stored, every role runs on
 * the first installed harness at its default model.
 */
export function roster(stored, known = []) {
  const installed = known.filter((k) => k.installed && k.run?.length);
  const fallback = installed[0]?.key ?? known[0]?.key ?? "claude";
  const list = (Array.isArray(stored) ? stored : []).filter((a) => a && typeof a === "object").map((a, i) => clean(a, i, fallback));
  const used = new Set();
  const take = (test) => {
    const found = list.find((a) => !used.has(a) && test(a));
    if (found) used.add(found);
    return found;
  };
  const stock = ROLES.map((r) => {
    // A roster from before the roles: its lead is the Orchestrator.
    const saved = take((a) => a.role === r.role) ?? (r.role === "orchestrator" ? take((a) => a.role === "custom" && (a.id === "orchestrator" || a.lead)) : null);
    const entry = { ...(saved ?? { id: r.role, harness: fallback, model: "", effort: "", args: "", instructions: "", skills: [], mcp: [] }), role: r.role, name: r.name, lead: r.role === "orchestrator" };
    if (r.inherit === true) entry.inherit = saved?.inherit === undefined ? true : Boolean(saved.inherit);
    return entry;
  });
  // The seven roles first: the user's own agents follow them.
  return [...stock, ...ownAgents(list, used)];
}

/** The roster entry a name, @handle or alias points at ("frontend" is Design). */
export function findAgent(list, word) {
  const w = slug(String(word ?? "").replace(/^@/, ""));
  return list.find((a) => slug(a.name) === w) ?? list.find((a) => roleOf(a.role)?.aliases.includes(w)) ?? null;
}

/** The command that starts an agent: its harness's own, then the model, effort and extra arguments. */
export function argvOf(agent, known = [], over = {}) {
  const base = known.find((k) => k.key === agent.harness)?.run ?? [agent.harness];
  const h = harnessOf(agent.harness);
  const model = over.model ?? agent.model;
  const effort = over.effort ?? agent.effort;
  return [
    ...base,
    ...(model ? h.model(model) : []),
    ...(effort && h.effort && effortsOf(agent.harness, model).includes(effort) ? h.effort(effort) : []),
    ...limitArgs(agent),
    ...(agent.args ? agent.args.split(/\s+/).filter(Boolean) : []),
  ];
}

/** The installed names an agent may not use: none when `allowed` is null (no restriction at all). */
const denied = (allowed, installed) => (allowed === null ? [] : (installed ?? []).filter((n) => !allowed.includes(n)));

/**
 * The skills and MCP servers an agent may use on one spawn. `entry` is its task's or plan's record
 * for it (`{ picked: string[] | null, added: string[] }`): the pins, plus the classifier's picks and
 * whatever was added after a blocker. `picked: null` (classifier off or failed) means only the pins
 * apply, and no pins means no restriction; a `picked` array restricts even when it is empty.
 * `null` in the answer means "no restriction".
 */
export function allowedFor(agent, entry = null) {
  const list = (names) => (Array.isArray(names) ? names.filter(Boolean) : []);
  const picked = Array.isArray(entry?.picked) ? entry.picked : null;
  const added = list(entry?.added);
  const installed = agent.installed ?? {};
  const named = [...new Set([...(picked ?? []), ...added])];
  const asMcp = named.filter((n) => (installed.mcp ?? []).includes(n) && !(installed.skills ?? []).includes(n));
  const extra = { skills: named.filter((n) => !asMcp.includes(n)), mcp: asMcp };
  const merged = (pins, more) => {
    const all = [...new Set([...list(pins), ...more])];
    return all.length ? all : null;
  };
  if (picked === null) {
    // Classifier off or failed: a `--skill` addition joins the category it belongs to, and only a
    // category with pins is restricted; a category with no pins stays unrestricted, as before.
    return {
      skills: list(agent.skills).length ? merged(agent.skills, extra.skills) : null,
      mcp: list(agent.mcp).length ? merged(agent.mcp, extra.mcp) : null,
    };
  }
  return { skills: merged(agent.skills, extra.skills) ?? [], mcp: merged(agent.mcp, extra.mcp) ?? [] };
}

/**
 * The flags that keep an agent to its allowed skills and MCP servers, by denying the rest of what
 * its harness has installed (`agent.installed`, which the engine adds from `bh tools`).
 * Claude Code: a session-only `--settings` deny list (code.claude.com/docs/en/permissions).
 * Codex: `-c mcp_servers.<id>.enabled=false`; it has no per-launch switch for skills. Every
 * other harness, and Codex's skills, are held to the picks by the brief alone.
 */
export function limitArgs(agent) {
  const allowed = allowedFor(agent, agent.allowed ?? null);
  const skills = denied(allowed.skills, agent.installed?.skills);
  const mcp = denied(allowed.mcp, agent.installed?.mcp);
  if (agent.harness === "claude" && (skills.length || mcp.length)) {
    // Other characters in a server's name become _ in its tool names.
    const deny = [...skills.map((s) => `Skill(skill:${s})`), ...mcp.map((m) => `mcp__${m.replace(/[^\w-]/g, "_")}`)];
    return ["--settings", JSON.stringify({ permissions: { deny } })];
  }
  if (agent.harness === "codex") return mcp.filter((m) => /^[\w-]+$/.test(m)).flatMap((m) => ["-c", `mcp_servers.${m}.enabled=false`]);
  return [];
}

/** Whether the harness an agent names is installed here. */
export function runnable(agent, known = []) {
  return known.some((k) => k.key === agent.harness && k.installed);
}

/** The running agent that is this roster entry: the one in the tab that carries its name. */
export function runningAs(agent, agents, space) {
  const name = agent.name.trim().toLowerCase();
  return agents
    .filter((a) => a.space === space && (a.tab_name ?? "").trim().toLowerCase() === name)
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))[0] ?? null;
}

/** A new entry for Settings' "Add agent". */
export function blank(list, known = []) {
  const installed = known.filter((k) => k.installed);
  let n = 1;
  while (list.some((a) => a.name === `Agent ${n}`)) n++;
  return { id: `a${Date.now().toString(36)}`, role: "custom", name: `Agent ${n}`, harness: installed[0]?.key ?? "claude", model: "", effort: "", args: "", instructions: "", does: "", lead: false };
}

/** Parses `pi --list-models`-style output into model ids (provider/model), best effort. */
export function parseModelList(text) {
  const out = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const cols = line.trim().split(/\s{2,}|\t/).filter(Boolean);
    if (!cols.length || /^provider$/i.test(cols[0]) || /^-+$/.test(cols[0])) continue;
    // a plain `provider/model` line (opencode models), or a provider column beside the id
    const id = cols.length === 1 ? cols[0] : cols[1].includes("/") ? cols[1] : `${cols[0]}/${cols[1]}`;
    if (/^[\w.-]+\/[\w.:@-]+$/.test(id) && !out.includes(id)) out.push(id);
  }
  return out;
}
