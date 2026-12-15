// Fixed eval set runner for self-improvement (`bh improve eval` and `bh improve apply --eval`).
// Replays past tasks from their verified base commits in throwaway detached worktrees, evaluates
// their deterministic `[check]` and `[command]` criteria, and scores the pooled share passed.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { BH, ENGINE, ensureDir, newId, store } from "./core.mjs";
import { matchExpect, parseArgv } from "./goal.mjs";
import { linkModules, runGit, unlinkModules } from "./workspace.mjs";

export const DEFAULT_EVAL_SET = join(ENGINE, "eval-set.json");

const VALID_KINDS = new Set(["check", "command"]);
const EVAL_TIMEOUT_MS = 600_000;
const round = (n, digits = 4) => Number((Number(n) || 0).toFixed(digits));
const pct = (n) => `${Math.round((Number(n) || 0) * 100)}%`;
const safeSlug = (s) => String(s ?? "task").replace(/[^a-z0-9._-]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "task";
const firstLine = (text) => String(text ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
const clip = (text, max = 260) => {
  const s = String(text ?? "").trim();
  return s.length <= max ? s : `${s.slice(0, max)}…`;
};

function cleanEvalEnv(extra = {}) {
  const env = { ...process.env, FORCE_COLOR: "0", ...extra };
  delete env.NODE_TEST_CONTEXT;
  delete env.BH_TASK;
  delete env.BH_AGENT;
  delete env.BH_PARENT;
  delete env.BH_ROLE;
  delete env.BH_THREAD;
  delete env.BH_STEP;
  delete env.BH_SPAWN_DEPTH;
  delete env.BH_ROOT;
  delete env.HC_TERMINAL_ID;
  return env;
}

function validateCriterion(raw, taskId, idx) {
  if (!raw || typeof raw !== "object") throw new Error(`Eval task ${taskId}: criterion #${idx + 1} must be an object.`);
  const id = String(raw.id ?? "").trim();
  const kind = String(raw.kind ?? "").trim();
  const text = String(raw.text ?? "").trim();
  if (!id) throw new Error(`Eval task ${taskId}: criterion #${idx + 1} is missing id.`);
  if (!VALID_KINDS.has(kind)) throw new Error(`Eval task ${taskId} (${id}): invalid criterion kind "${kind}" (expected "check" or "command").`);
  if (!text) throw new Error(`Eval task ${taskId} (${id}): criterion is missing text.`);
  const command = raw.command !== undefined ? String(raw.command).trim() : undefined;
  if (kind === "command" && !(command || text)) throw new Error(`Eval task ${taskId} (${id}): command criterion is missing command.`);
  return {
    id,
    kind,
    text,
    ...(command !== undefined ? { command } : {}),
    ...(raw.expect !== undefined ? { expect: String(raw.expect).trim() } : {}),
  };
}

function validateTask(raw, idx) {
  if (!raw || typeof raw !== "object") throw new Error(`Eval set: task #${idx + 1} must be an object.`);
  const id = String(raw.id ?? "").trim();
  const base = String(raw.base ?? "").trim();
  const request = String(raw.request ?? "").trim();
  if (!id) throw new Error(`Eval set: task #${idx + 1} is missing id.`);
  if (!base) throw new Error(`Eval task ${id}: missing base commit.`);
  if (!request) throw new Error(`Eval task ${id}: missing request.`);
  if (!Array.isArray(raw.criteria) || raw.criteria.length === 0) throw new Error(`Eval task ${id}: must have a non-empty criteria array.`);
  return {
    id,
    title: String(raw.title ?? id).trim() || id,
    base,
    request,
    criteria: raw.criteria.map((c, i) => validateCriterion(c, id, i)),
  };
}

function validateEvalSet(raw, label) {
  const list = Array.isArray(raw) ? raw : raw?.tasks;
  if (!Array.isArray(list) || list.length === 0) throw new Error(`Eval set (${label}) must contain a non-empty tasks array.`);
  return {
    version: Number(raw?.version ?? 1) || 1,
    tasks: list.map((t, i) => validateTask(t, i)),
  };
}

/** Loads and validates an eval set JSON file (array or `{ version, tasks }`). */
export function loadEvalSet(file = DEFAULT_EVAL_SET) {
  const target = String(file || DEFAULT_EVAL_SET);
  if (!existsSync(target)) throw new Error(`Eval set file not found: ${target}`);
  let raw;
  try {
    raw = JSON.parse(readFileSync(target, "utf8"));
  } catch (e) {
    throw new Error(`Invalid eval set JSON in ${target}: ${e.message}`);
  }
  return { ...validateEvalSet(raw, target), file: target };
}

function runDefaultCheck(cwd, base, bhPath) {
  const started = Date.now();
  // --no-task keeps check in the replay worktree and out of the live task's receipts.
  const args = [bhPath, "check", "--json", "--no-task", ...(base ? ["--base", base] : [])];
  const r = spawnSync(process.execPath, args, {
    cwd,
    shell: false,
    encoding: "utf8",
    timeout: EVAL_TIMEOUT_MS,
    env: cleanEvalEnv(),
    windowsHide: true,
  });
  const ms = Date.now() - started;
  if (r.error) return { exit: 1, out: r.error.message, ms };
  return { exit: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim(), ms };
}

function runDefaultCommand(cwd, cmd, bhPath) {
  const argv = parseArgv(cmd);
  let [bin, ...args] = argv;
  if (bin === "bh") {
    bin = process.execPath;
    args = [bhPath || BH, ...args];
  }
  const started = Date.now();
  const r = spawnSync(bin, args, {
    cwd,
    shell: false,
    encoding: "utf8",
    timeout: EVAL_TIMEOUT_MS,
    env: cleanEvalEnv(),
    windowsHide: true,
  });
  const ms = Date.now() - started;
  if (r.error) return { exit: 1, out: r.error.message, ms };
  return { exit: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim(), ms };
}

function normalizeCheckResult(res, started) {
  if (typeof res === "number") return { ok: res === 0, exit: res, ms: Date.now() - started, detail: res === 0 ? "bh check passed" : `bh check exited ${res}` };
  const exit = Number(res?.exit ?? (res?.ok === true ? 0 : 1));
  const ok = typeof res?.ok === "boolean" ? res.ok : exit === 0;
  const ms = Number(res?.ms ?? (Date.now() - started));
  const detail = clip(res?.detail ?? firstLine(res?.out) ?? (ok ? "bh check passed" : `bh check exited ${exit}`));
  return { ok, exit, ms, detail };
}

function normalizeCommandResult(res, expect, started) {
  const exit = typeof res === "number" ? res : Number(res?.exit ?? (res?.ok === true ? 0 : 1));
  const out = typeof res === "object" && res ? String(res.out ?? res.detail ?? "") : "";
  const ok = typeof res?.ok === "boolean" ? res.ok : matchExpect({ exit, out }, expect);
  const ms = Number(res?.ms ?? (Date.now() - started));
  const line = firstLine(out);
  const detail = clip(
    res?.detail ?? (ok ? (line || `exit ${exit}`) : `exit ${exit} (expected ${expect})${line ? `: ${line}` : ""}`)
  );
  return { ok, exit, ms, detail };
}

/** Evaluates one deterministic `[check]` or `[command]` criterion inside `cwd`. */
export function evaluateCriterion(cwd, criterion, { base = null, bhPath = BH, runCommand = null, runCheck = null } = {}) {
  const { id, kind, text } = criterion;
  const started = Date.now();
  try {
    if (kind === "check") {
      const raw = typeof runCheck === "function" ? runCheck(cwd, base, { bhPath, criterion }) : runDefaultCheck(cwd, base, bhPath);
      return { id, kind, text, ...normalizeCheckResult(raw, started) };
    }
    if (kind === "command") {
      const cmd = criterion.command ?? criterion.text;
      const expect = criterion.expect ?? "exit 0";
      const raw = typeof runCommand === "function" ? runCommand(cwd, cmd, { bhPath, criterion }) : runDefaultCommand(cwd, cmd, bhPath);
      return { id, kind, text, ...normalizeCommandResult(raw, expect, started) };
    }
    return { id, kind, text, ok: false, exit: 1, ms: Date.now() - started, detail: `unsupported criterion kind: ${kind}` };
  } catch (e) {
    return { id, kind, text, ok: false, exit: 1, ms: Date.now() - started, detail: clip(e?.message ?? String(e)) };
  }
}

function removeEvalWorktree(root, wt) {
  if (!wt) return;
  unlinkModules(wt);
  try {
    runGit(root, ["worktree", "remove", "--force", wt]);
  } catch {
    // may already be gone or partially created
  }
  if (existsSync(wt)) {
    try {
      rmSync(wt, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
  try {
    runGit(root, ["worktree", "prune"]);
  } catch {
    // nothing to prune
  }
}

function defaultRunTask({ cwd, task, candidateRef, enginePath, bhPath, replay = false }) {
  const custom = String(process.env.BH_EVAL_RUNNER ?? "").trim();
  const env = cleanEvalEnv({
    BH_EVAL_TASK_ID: task.id,
    BH_EVAL_REQUEST: task.request,
    BH_EVAL_BASE: task.base,
    BH_EVAL_REF: candidateRef,
    BH_EVAL_ENGINE: enginePath || ENGINE,
    BH_EVAL_BH: bhPath,
  });
  if (custom) {
    const argv = /\.[cm]?js$/i.test(custom) ? [process.execPath, custom] : parseArgv(custom);
    const r = spawnSync(argv[0], argv.slice(1), { cwd, shell: false, encoding: "utf8", timeout: EVAL_TIMEOUT_MS, env, windowsHide: true });
    if (r.error) throw r.error;
    if ((r.status ?? 1) !== 0) throw new Error(clip(`${r.stderr ?? ""}${r.stdout ?? ""}`) || `eval runner exited ${r.status}`);
    return;
  }
  if (!replay && process.env.BH_EVAL_REPLAY !== "1") return;
  const r = spawnSync(
    process.execPath,
    [bhPath, "agent", "dev", "--mode", "child", "--name", `eval-${safeSlug(task.id)}`, "--", task.request],
    { cwd, input: "", shell: false, encoding: "utf8", timeout: EVAL_TIMEOUT_MS, env, windowsHide: true }
  );
  if (r.error) throw r.error;
  if ((r.status ?? 1) !== 0) throw new Error(clip(`${r.stderr ?? ""}${r.stdout ?? ""}`) || `eval replay exited ${r.status}`);
}

function linkEvalModules(root, wt) {
  linkModules(root, wt);
  if (!existsSync(join(wt, "node_modules"))) {
    const mainRoot = dirname(store(root));
    if (mainRoot !== root) linkModules(mainRoot, wt);
  }
}

function resolveCandidateBh(enginePath) {
  if (enginePath && existsSync(join(enginePath, "bh.mjs"))) return join(enginePath, "bh.mjs");
  return BH;
}

/** Replays one eval task inside a throwaway detached worktree at `task.base` and scores its criteria. */
export function evaluateTask(root, task, {
  candidateRef = "HEAD",
  enginePath = null,
  runTask = null,
  runCommand = null,
  runCheck = null,
  replay = false,
} = {}) {
  const worktreesDir = ensureDir(store(root, "worktrees"));
  const wt = join(worktreesDir, `eval-${safeSlug(task.id)}-${newId("wt")}-${process.pid}`);
  const bhPath = resolveCandidateBh(enginePath);
  const title = task.title || task.id;
  try {
    runGit(root, ["worktree", "add", "--detach", "--force", wt, task.base]);
    linkEvalModules(root, wt);
    let replayError = null;
    if (typeof runTask === "function") {
      const res = runTask({ cwd: wt, root, task, candidateRef, enginePath, bhPath });
      if (res && typeof res === "object" && res.ok === false && res.error) replayError = String(res.error);
    } else {
      defaultRunTask({ cwd: wt, task, candidateRef, enginePath, bhPath, replay });
    }
    const criteria = task.criteria.map((c) => evaluateCriterion(wt, c, { base: task.base, bhPath, runCommand, runCheck }));
    const passed = criteria.filter((c) => c.ok).length;
    const total = criteria.length;
    return { id: task.id, title, base: task.base, passed, total, score: total > 0 ? round(passed / total) : 0, criteria, error: replayError };
  } catch (e) {
    const error = String(e?.message ?? e);
    const criteria = task.criteria.map((c) => ({ id: c.id, kind: c.kind, text: c.text, ok: false, exit: 1, ms: 0, detail: clip(error) }));
    return { id: task.id, title, base: task.base, passed: 0, total: criteria.length, score: 0, criteria, error };
  } finally {
    removeEvalWorktree(root, wt);
  }
}

function checkoutCandidateEngine(root, candidateRef, candWt) {
  if (!candWt) {
    const localEngine = join(root, "mods", "bot-herdr", "engine");
    return existsSync(join(localEngine, "bh.mjs")) ? localEngine : ENGINE;
  }
  runGit(root, ["worktree", "add", "--detach", "--force", candWt, candidateRef]);
  const candEngine = join(candWt, "mods", "bot-herdr", "engine");
  return existsSync(join(candEngine, "bh.mjs")) ? candEngine : ENGINE;
}

/** Runs the fixed eval set on `candidateRef` and returns the pooled criteria pass share. */
export function runImproveEval({
  root,
  candidateRef = "HEAD",
  evalSet = null,
  setFile = null,
  runTask = null,
  runCommand = null,
  runCheck = null,
  limit = 0,
  replay = false,
} = {}) {
  if (!root) throw new Error("runImproveEval requires root.");
  const loaded = evalSet ? validateEvalSet(evalSet, "evalSet") : loadEvalSet(setFile || DEFAULT_EVAL_SET);
  const selected = Number(limit) > 0 ? loaded.tasks.slice(0, Number(limit)) : loaded.tasks;
  const candWt = candidateRef && candidateRef !== "HEAD"
    ? join(ensureDir(store(root, "worktrees")), `eval-ref-${newId("wt")}-${process.pid}`)
    : null;
  try {
    const enginePath = checkoutCandidateEngine(root, candidateRef, candWt);
    const tasks = selected.map((task) => evaluateTask(root, task, { candidateRef, enginePath, runTask, runCommand, runCheck, replay }));
    const passed = tasks.reduce((n, t) => n + Number(t.passed || 0), 0);
    const total = tasks.reduce((n, t) => n + Number(t.total || 0), 0);
    const score = total > 0 ? round(passed / total) : 0;
    return { ref: candidateRef, passed, total, score, tasks };
  } finally {
    removeEvalWorktree(root, candWt);
  }
}

/** Concise multi-line summary of one eval run. */
export function formatEvalSummary(res) {
  const tasks = res?.tasks ?? [];
  const head = `Eval (${res.ref}): ${res.passed}/${res.total} criteria passed (${pct(res.score)}) across ${tasks.length} task${tasks.length === 1 ? "" : "s"}.`;
  const rows = tasks.map((t) => `- ${t.id} (${t.title}): ${t.passed}/${t.total} (${pct(t.score)})${t.error ? ` — error: ${t.error}` : ""}`);
  return [head, ...rows].join("\n");
}

/** Concise one-line comparison of candidate vs current engine eval scores. */
export function formatEvalComparison(candidate, current) {
  return `eval: candidate ${candidate.passed}/${candidate.total} (${pct(candidate.score)}) vs current ${current.passed}/${current.total} (${pct(current.score)})`;
}
