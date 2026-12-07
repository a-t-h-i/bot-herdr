// bh doctor: can a harness run bh and hc where the leads run? One headless turn is asked to run
// `bh doctor --ping <token>`, which runs `hc --version` and leaves DATA/doctor/<token>.json behind.
// The verdict is cached per harness, model, access and allow list for 7 days, and `bh team save`
// refuses a lead (Orchestrator or Sub-Orchestrator) on a harness whose cached probe failed.

import { createHash, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DATA, accessOf, bhCommand, now, readJson, withLock, writeJson, writeText } from "./core.mjs";
import * as team from "./team.mjs";

export const DOCTOR_DIR = () => join(DATA, "doctor");
export const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const cacheFile = () => join(DOCTOR_DIR(), "cache.json");
const LEADS = ["orchestrator", "sub-orchestrator"];
const CODEX_WARNING = "codex with standard sandbox may block bh/hc commands; switch access to full or allow bh/hc";

export function probeKey({ harness, model = "", access = "standard", allow = [] }) {
  return createHash("sha1").update(`${harness}|${model}|${access}|${[...allow].sort().join(",")}`).digest("hex");
}

const keyFor = (agent, accessCfg) => probeKey({ harness: agent.harness, model: agent.model || "", access: accessCfg.access, allow: accessCfg.allow ?? [] });

export function staticWarnings(agent, accessCfg) {
  return agent?.harness === "codex" && accessCfg?.access === "standard" ? [CODEX_WARNING] : [];
}

/** A ping token names a file: letters, digits, `_` and `-` only. */
function pingFile(token) {
  const safe = String(token ?? "");
  if (!/^[\w-]{4,64}$/.test(safe)) throw new Error(`Not a doctor ping token: ${token}.`);
  return join(DOCTOR_DIR(), `${safe}.json`);
}

/** `bh doctor --ping <token>`: runs `hc --version` and records that bh ran and hc's exit code. */
export function runPing(token, { hc = team.hc } = {}) {
  const file = pingFile(token);
  const r = hc(["--version"], { timeout: 10000 });
  writeJson(file, { bh: true, hc: r.code, at: now() });
  return { bh: true, hc: r.code };
}

export function readCache() {
  const cache = readJson(cacheFile(), {});
  return cache && typeof cache === "object" && !Array.isArray(cache) ? cache : {};
}

export function writeCacheEntry(entry) {
  return withLock(cacheFile(), () => {
    writeJson(cacheFile(), { ...readCache(), [entry.key]: entry });
    return entry;
  });
}

/** The cached probe for this agent and access, while it is younger than 7 days; else null. */
export function cachedProbeFor(agent, accessCfg, { nowMs = Date.now() } = {}) {
  const entry = readCache()[keyFor(agent, accessCfg)];
  const at = Date.parse(entry?.at ?? "");
  return entry && Number.isFinite(at) && nowMs - at < CACHE_TTL_MS ? entry : null;
}

/** Reads and removes a ping file; null when the probe never wrote it. */
function takePing(token) {
  const file = pingFile(token);
  const ping = readJson(file, null);
  rmSync(file, { force: true });
  return ping;
}

/** One headless turn of the real harness, cancelled at `timeoutMs`. */
async function harnessTurn({ agent, known, root, prompt, accessCfg, timeoutMs }) {
  const { turn } = await import("./runner.mjs");
  const briefFile = join(DOCTOR_DIR(), "brief.md");
  const brief = "You are bot-herdr's health probe. Run the one command you are given exactly, then reply DONE.";
  writeText(briefFile, brief);
  const acp = {};
  const running = turn({ agent, known, state: {}, key: "doctor", brief, briefFile, prompt, cwd: root, on: () => {}, access: accessCfg.access, allow: accessCfg.allow ?? [], acp, idleMs: timeoutMs });
  const timer = setTimeout(() => running.cancel?.(), timeoutMs);
  try {
    return await running.done;
  } finally {
    clearTimeout(timer);
    acp.current?.close?.();
  }
}

/** The turn's error, or ""; an explicit timer bounds it whatever the turn does with its own. */
async function probeTurn(runTurn, opts) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ error: `probe turn timed out after ${Math.round(opts.timeoutMs / 1000)} s` }), opts.timeoutMs);
  });
  try {
    const r = await Promise.race([Promise.resolve().then(() => runTurn(opts)), timeout]);
    return r?.error ? String(r.error) : "";
  } catch (e) {
    return e.message;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probes one agent: the cached verdict unless `fresh`, else one turn asked to run
 * `bh doctor --ping`. Passes when the ping says bh ran and `hc --version` exited 0.
 */
export async function probeAgent(agent, { root = process.cwd(), known = [], accessCfg = accessOf(), fresh = false, timeoutMs = 90_000, runTurn = null, nowMs = Date.now() } = {}) {
  const warnings = staticWarnings(agent, accessCfg);
  const cached = fresh ? null : cachedProbeFor(agent, accessCfg, { nowMs });
  if (cached) return { ...cached, cached: true, warnings };
  const token = randomUUID().slice(0, 12);
  const prompt = `Run exactly this command and reply DONE: ${bhCommand()} doctor --ping ${token}`;
  const turnErr = await probeTurn(runTurn ?? harnessTurn, { agent, known, root, prompt, accessCfg, timeoutMs });
  const ping = takePing(token);
  const ok = Boolean(ping && ping.bh === true && ping.hc === 0);
  const error = ok ? null : turnErr || "probe ping did not complete with bh:true and hc:0";
  const entry = { key: keyFor(agent, accessCfg), ok, bh: Boolean(ping?.bh), hc: ping?.hc ?? null, harness: agent.harness, model: agent.model || "", access: accessCfg.access, at: new Date(nowMs).toISOString(), error, warnings };
  writeCacheEntry(entry);
  return { ...entry, cached: false };
}

/** The agents to probe: the named one (a Sub-Orchestrator as it inherits), else the whole team. */
function membersToProbe(role) {
  if (role) return [team.findMember(role)];
  return team.team().agents.filter((a) => a.harness).map((a) => (a.role === "sub-orchestrator" ? team.findMember("sub-orchestrator") : a));
}

/** `bh doctor [--role R] [--fresh]`: one result per agent; agents that share a probe key share one probe. */
export async function doctorRoles(root, { role = null, fresh = false, ...opts } = {}) {
  const { known } = team.team();
  const accessCfg = opts.accessCfg ?? accessOf();
  const done = new Map();
  const results = [];
  for (const agent of membersToProbe(role)) {
    const key = keyFor(agent, accessCfg);
    if (!done.has(key)) done.set(key, await probeAgent(agent, { root, known, fresh, ...opts, accessCfg }));
    results.push({ role: agent.role, name: agent.name, ...done.get(key) });
  }
  return results;
}

/** The two leads of a roster, the Sub-Orchestrator resolved as it inherits from the Orchestrator. */
export function leadsOf(agents) {
  const list = Array.isArray(agents) ? agents : [];
  const orch = list.find((a) => a?.role === "orchestrator") ?? null;
  const sub = list.find((a) => a?.role === "sub-orchestrator") ?? null;
  if (!sub || !orch) return [orch, sub].filter(Boolean);
  const inherits = sub.inherit !== false;
  const harness = inherits ? orch.harness : sub.harness || orch.harness;
  const model = inherits ? orch.model : sub.model || (harness === orch.harness ? orch.model : "");
  return [orch, { ...sub, harness, model }];
}

/**
 * `bh team save`'s doctor check on the roster about to be saved: leads whose cached probe failed
 * are blocked, leads never probed are listed for a background probe. Worker roles never block.
 */
export function checkTeamSave(nextAgents, accessCfg = accessOf(), { nowMs = Date.now() } = {}) {
  const result = { blocked: [], unprobed: [], warnings: [] };
  for (const lead of leadsOf(nextAgents).filter((a) => LEADS.includes(a.role) && a.harness)) {
    result.warnings.push(...staticWarnings(lead, accessCfg).map((w) => `${lead.role}: ${w}`));
    const hit = cachedProbeFor(lead, accessCfg, { nowMs });
    if (!hit) result.unprobed.push(lead.role);
    else if (!hit.ok) result.blocked.push({ role: lead.role, harness: lead.harness, reason: hit.error || "its probe failed" });
  }
  return result;
}
