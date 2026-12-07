// Phase 2b: `bh doctor`. A probe asks one headless turn to run `bh doctor --ping <token>`, which
// records that bh ran and hc's exit code; the verdict is cached per harness, model, access and
// allow list for 7 days, and `bh team save` refuses a lead on a harness whose probe failed.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-doctor-"));
const APP = join(tmp, "app");
const DATA = join(APP, "data", "bot-herdr");
mkdirSync(DATA, { recursive: true });
process.env.BH_APP_HOME = APP;
writeFileSync(join(DATA, "config.json"), JSON.stringify({ agents: { access: "standard" }, classifier: { enabled: false } }));

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const DOC = await import(new URL("../mods/bot-herdr/engine/lib/doctor.mjs", import.meta.url));

// hc's stand-in exits with BH_HC_CODE (0 unless a test says otherwise).
const STAND = join(tmp, "fake-hc.mjs");
writeFileSync(STAND, "process.exit(Number(process.env.BH_HC_CODE ?? 0));\n");
const CLEAN = { BH_TASK: "", BH_AGENT: "", BH_PARENT: "", BH_STEP: "", BH_ROLE: "", BH_THREAD: "", BH_SPAWN_DEPTH: "", HC_TERMINAL_ID: "" };
const env = (extra = {}) => ({ ...process.env, ...CLEAN, BH_APP_HOME: APP, BH_HC: STAND, BH_NO_BG_PROBE: "1", ...extra });
const run = (args, extra = {}) => {
  const r = spawnSync(process.execPath, [BH, ...args], { cwd: tmp, encoding: "utf8", timeout: 60000, env: env(extra) });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const STANDARD = { access: "standard", allow: [] };

/** A turn that does what the probe asks: runs the `bh doctor --ping <token>` in its prompt. */
const obedient = (extra = {}) => ({ prompt }) => {
  const token = /doctor --ping (\S+)$/.exec(prompt)[1];
  run(["doctor", "--ping", token], extra);
  return { text: "DONE" };
};

test("probe keys ignore the allow list's order; codex on standard access gets a static warning", () => {
  assert.equal(DOC.probeKey({ harness: "claude", model: "m", access: "standard", allow: ["b", "a"] }), DOC.probeKey({ harness: "claude", model: "m", access: "standard", allow: ["a", "b"] }));
  assert.notEqual(DOC.probeKey({ harness: "claude" }), DOC.probeKey({ harness: "codex" }));
  assert.equal(DOC.staticWarnings({ harness: "codex" }, STANDARD).length, 1);
  assert.deepEqual(DOC.staticWarnings({ harness: "codex" }, { access: "full", allow: [] }), []);
  assert.deepEqual(DOC.staticWarnings({ harness: "claude" }, STANDARD), []);
});

test("bh doctor --ping records bh:true and hc's exit code, and refuses a token that is not a name", () => {
  const ok = run(["doctor", "--ping", "tok-ok-1", "--json"]);
  assert.equal(ok.code, 0, ok.err);
  assert.deepEqual(JSON.parse(ok.out), { bh: true, hc: 0 });
  assert.equal(JSON.parse(readFileSync(join(DATA, "doctor", "tok-ok-1.json"), "utf8")).bh, true);
  assert.equal(JSON.parse(run(["doctor", "--ping", "tok-bad-2", "--json"], { BH_HC_CODE: "3" }).out).hc, 3);
  const bad = run(["doctor", "--ping", "../escape"]);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /Not a doctor ping token/);
});

test("a probe passes when the turn runs the ping, is cached, and --fresh or 7 days runs it again", async () => {
  const agent = { role: "orchestrator", name: "Orchestrator", harness: "claude", model: "opus" };
  let turns = 0;
  const runTurn = (opts) => {
    turns++;
    assert.match(opts.prompt, /^Run exactly this command and reply DONE: node ".*bh\.mjs" doctor --ping \S+$/);
    return obedient()(opts);
  };
  const first = await DOC.probeAgent(agent, { accessCfg: STANDARD, runTurn });
  assert.equal(first.ok, true, first.error);
  assert.equal(first.cached, false);
  assert.equal(first.hc, 0);
  const again = await DOC.probeAgent(agent, { accessCfg: STANDARD, runTurn });
  assert.equal(again.cached, true);
  assert.equal(turns, 1);
  await DOC.probeAgent(agent, { accessCfg: STANDARD, runTurn, fresh: true });
  assert.equal(turns, 2);
  assert.equal(DOC.cachedProbeFor(agent, STANDARD, { nowMs: Date.now() + DOC.CACHE_TTL_MS + 1000 }), null);
  assert.equal(existsSync(join(DATA, "doctor")), true);
});

test("a probe fails when hc fails, when the turn never runs the ping, and when the turn hangs past its timeout", async () => {
  const agent = { role: "dev", harness: "pi", model: "" };
  const hcFails = await DOC.probeAgent(agent, { accessCfg: STANDARD, runTurn: obedient({ BH_HC_CODE: "1" }), fresh: true });
  assert.equal(hcFails.ok, false);
  assert.equal(hcFails.hc, 1);
  const idle = await DOC.probeAgent(agent, { accessCfg: STANDARD, runTurn: () => ({ text: "I would rather not" }), fresh: true });
  assert.equal(idle.ok, false);
  assert.match(idle.error, /did not complete/);
  const hung = await DOC.probeAgent(agent, { accessCfg: STANDARD, runTurn: () => new Promise(() => {}), fresh: true, timeoutMs: 50 });
  assert.equal(hung.ok, false);
  assert.match(hung.error, /timed out/);
  assert.equal(DOC.cachedProbeFor(agent, STANDARD).ok, false, "the failure is cached too");
});

/** A cached verdict for one harness on standard access, as a probe would leave it. */
function cache(harness, ok) {
  DOC.writeCacheEntry({ key: DOC.probeKey({ harness, model: "", access: "standard", allow: [] }), ok, harness, model: "", access: "standard", at: new Date().toISOString(), error: ok ? null : "hc not found" });
}

test("checkTeamSave blocks only leads on a failed harness (the Sub-Orchestrator as it inherits) and lists unprobed leads", () => {
  cache("codex", false);
  cache("claude", true);
  cache("pi", false);
  const blocked = DOC.checkTeamSave([{ role: "orchestrator", harness: "codex", model: "" }, { role: "sub-orchestrator", harness: "claude", inherit: true }, { role: "dev", harness: "pi" }], STANDARD);
  assert.deepEqual(blocked.blocked.map((b) => [b.role, b.harness]), [["orchestrator", "codex"], ["sub-orchestrator", "codex"]]);
  assert.ok(blocked.warnings.some((w) => /codex with standard sandbox/.test(w)));
  const own = DOC.checkTeamSave([{ role: "orchestrator", harness: "claude", model: "" }, { role: "sub-orchestrator", harness: "codex", inherit: false }, { role: "qa", harness: "pi" }], STANDARD);
  assert.deepEqual(own.blocked.map((b) => b.role), ["sub-orchestrator"]);
  const fine = DOC.checkTeamSave([{ role: "orchestrator", harness: "claude", model: "" }, { role: "dev", harness: "pi" }, { role: "research", harness: "codex" }], STANDARD);
  assert.deepEqual(fine.blocked, [], "worker roles never block");
  const fresh = DOC.checkTeamSave([{ role: "orchestrator", harness: "gemini", model: "" }], STANDARD);
  assert.deepEqual(fresh.unprobed, ["orchestrator"]);
});

test("bh team save refuses a lead on a failed harness without saving, and saves a team whose only failure is a worker's", () => {
  cache("codex", false);
  cache("claude", true);
  cache("pi", false);
  const file = join(DATA, "agents.json");
  const save = (agents) => run(["team", "save", "--data", encodeURIComponent(JSON.stringify({ agents, known: [] })), "--json"]);
  const refused = save([{ role: "orchestrator", harness: "codex" }, { role: "dev", harness: "claude" }]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /Not saved: orchestrator on codex failed its doctor probe .*bh doctor --role orchestrator --fresh/);
  assert.equal(existsSync(file), false);
  const saved = save([{ role: "orchestrator", harness: "claude" }, { role: "dev", harness: "pi" }]);
  assert.equal(saved.code, 0, saved.err);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).agents.find((a) => a.role === "dev").harness, "pi");
  assert.deepEqual(JSON.parse(saved.out).doctor.blocked, []);
});
