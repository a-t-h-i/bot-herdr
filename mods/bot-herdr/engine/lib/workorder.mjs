// Work Orders: what a lead hands an editing worker through `bh spawn --order`, checked before
// anything starts. Eight fields, given as JSON or as Markdown under matching `##` headings; an
// accepted order is kept at .bot-herdr/tasks/<id>/orders/<name>.json, and `bh merge` refuses
// files outside its write_scope.

import { join } from "node:path";
import { listDir, readJson, store, writeJson } from "./core.mjs";

export const ORDER_FIELDS = ["objective", "context_refs", "write_scope", "do_not_touch", "steps", "done_when", "wrong_looks_like", "stop_if"];
const LIST_FIELDS = ORDER_FIELDS.filter((f) => f !== "objective");
const LABELS = { objective: "Objective", context_refs: "Context refs", write_scope: "Write scope", do_not_touch: "Do not touch", steps: "Steps", done_when: "Done when", wrong_looks_like: "Wrong looks like", stop_if: "Stop if" };
const OBJECTIVE_MAX = 400;
const VERIFIABLE = /`[^`]+`|^\s*(?:npm|node|bh check|pytest|cargo|go test|npx)\b/;

// ── Globs ────────────────────────────────────────────────────────────────────────────────

/** A path as globs see it: forward slashes, no leading `./`. */
const normal = (p) => String(p ?? "").trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");

/** `{a,b}` alternatives expanded (nested ones too), so the rest only sees `*`, `**` and `?`. */
function expandBraces(pattern) {
  const m = /\{([^{}]*)\}/.exec(pattern);
  if (!m) return [pattern];
  const head = pattern.slice(0, m.index);
  const tail = pattern.slice(m.index + m[0].length);
  return m[1].split(",").flatMap((alt) => expandBraces(`${head}${alt}${tail}`));
}

// Glob tokens to regex, longest first: `**/` (any folders, or none), `**`, `*` (within a folder), `?`.
const GLOB_TOKENS = [["**/", "(?:.*/)?"], ["**", ".*"], ["*", "[^/]*"], ["?", "[^/]"]];

function globRegex(pattern) {
  let re = "";
  for (let i = 0; i < pattern.length;) {
    const token = GLOB_TOKENS.find(([t]) => pattern.startsWith(t, i));
    re += token ? token[1] : pattern[i].replace(/[.+^${}()|[\]\\]/g, "\\$&");
    i += token ? token[0].length : 1;
  }
  return new RegExp(`^${re}$`);
}

/** Whether a project-relative path matches a glob (`**`, `*`, `?`, `{a,b}`), an exact path or a folder (`dir/`, or a bare `dir`). */
export function matchGlob(filePath, pattern) {
  const file = normal(filePath);
  const pat = normal(pattern);
  if (!file || !pat) return false;
  if (file === pat) return true;
  if (pat.endsWith("/")) return file.startsWith(pat);
  if (!/[*?{]/.test(pat)) return file.startsWith(`${pat}/`);
  return expandBraces(pat).some((p) => globRegex(p).test(file));
}

// ── Parsing ──────────────────────────────────────────────────────────────────────────────

/** A heading or JSON key as a field name: `Context refs`, `context-refs` → `context_refs`. */
const fieldKey = (word) => String(word ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_").replace(/[^\w]/g, "");

/** A Markdown section's items: bullets or numbered lines, else each non-empty line. */
const listItems = (lines) => lines.map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim()).filter(Boolean);

function parseMarkdown(text) {
  const order = {};
  let key = null;
  for (const line of String(text).replace(/\r/g, "").split("\n")) {
    const h = /^#{2,3}\s+(.+?)\s*$/.exec(line);
    if (h) key = ORDER_FIELDS.includes(fieldKey(h[1])) ? fieldKey(h[1]) : null;
    else if (key) (order[key] ??= []).push(line);
  }
  for (const k of Object.keys(order)) order[k] = k === "objective" ? order[k].join(" ").replace(/\s+/g, " ").trim() : listItems(order[k]);
  return order;
}

function fromObject(raw) {
  const order = {};
  for (const [k, v] of Object.entries(raw ?? {})) if (ORDER_FIELDS.includes(fieldKey(k))) order[fieldKey(k)] = v;
  return order;
}

/** A Work Order from a JSON object, JSON text or Markdown with `##` headings (unknown sections ignored). */
export function parseOrder(raw) {
  if (raw && typeof raw === "object") return fromObject(raw);
  const text = String(raw ?? "").trim();
  if (text.startsWith("{")) {
    try {
      return fromObject(JSON.parse(text));
    } catch {
      return {};
    }
  }
  return parseMarkdown(text);
}

// ── Validation ───────────────────────────────────────────────────────────────────────────

const isStrings = (v) => Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim());
const unsafePath = (p) => /^[\\/]/.test(p) || /^[A-Za-z]:/.test(p) || normal(p).split("/").includes("..");
const overlaps = (a, b) => normal(a) === normal(b) || matchGlob(a, b) || matchGlob(b, a);

/** A list field's error: missing, not a list of strings, or empty when `emptyOk` is false. */
function listErrors(order, field, { emptyOk = false, emptyHint = "" } = {}) {
  const v = order[field];
  if (v === undefined || v === null) return emptyOk ? [] : [`${field}: missing${emptyHint}`];
  if (!isStrings(v)) return [`${field}: must be a list of non-empty strings`];
  return !v.length && !emptyOk ? [`${field}: must not be empty${emptyHint}`] : [];
}

function objectiveErrors(objective) {
  if (typeof objective !== "string" || !objective.trim()) return ["objective: missing"];
  return objective.trim().length > OBJECTIVE_MAX ? [`objective: ${objective.trim().length} characters; keep it to ${OBJECTIVE_MAX}`] : [];
}

function scopeErrors(order) {
  const errors = [];
  const scope = isStrings(order.write_scope) ? order.write_scope : [];
  for (const p of scope) if (unsafePath(p)) errors.push(`write_scope: ${p} is not a project-relative path (no .., no absolute paths)`);
  const guards = isStrings(order.do_not_touch) ? order.do_not_touch : [];
  for (const w of scope) for (const d of guards) if (overlaps(w, d)) errors.push(`do_not_touch: ${d} overlaps write_scope ${w}`);
  return errors;
}

function guardErrors(order, allowEmptyGuards) {
  const emptyHint = " (an empty list needs --allow-empty-guards)";
  return ["do_not_touch", "wrong_looks_like"].flatMap((field) => listErrors(order, field, { emptyOk: allowEmptyGuards, emptyHint }));
}

function doneWhenErrors(doneWhen) {
  if (!isStrings(doneWhen) || !doneWhen.length || doneWhen.some((l) => VERIFIABLE.test(l))) return [];
  return ["done_when: no line names a command to verify with (backticked, or starting npm, node, bh check, pytest, cargo, go test, npx)"];
}

/** Every missing or invalid field of an order, never only the first: { ok, errors, order }. */
export function validateOrder(order, { allowEmptyGuards = false } = {}) {
  const o = order && typeof order === "object" ? order : {};
  const errors = [...objectiveErrors(o.objective)];
  for (const field of ["context_refs", "write_scope", "steps", "done_when", "stop_if"]) errors.push(...listErrors(o, field));
  errors.push(...guardErrors(o, allowEmptyGuards), ...scopeErrors(o), ...doneWhenErrors(o.done_when));
  return { ok: errors.length === 0, errors, order: normalized(o) };
}

function normalized(o) {
  const out = { objective: typeof o.objective === "string" ? o.objective.trim() : o.objective ?? "" };
  for (const f of LIST_FIELDS) out[f] = Array.isArray(o[f]) ? o[f].map((x) => (typeof x === "string" ? x.trim() : x)) : [];
  return out;
}

// ── Rendering and scope ──────────────────────────────────────────────────────────────────

/** All eight sections under `## Work Order`, as the worker's first message carries them. */
export function renderOrder(order) {
  const o = normalized(order ?? {});
  const parts = ["## Work Order", `### ${LABELS.objective}\n${o.objective || "None."}`];
  for (const f of LIST_FIELDS) {
    const items = o[f].length ? o[f].map((x, i) => (f === "steps" ? `${i + 1}. ${x}` : `- ${x}`)) : ["None."];
    parts.push(`### ${LABELS[f]}\n${items.join("\n")}`);
  }
  return parts.join("\n\n");
}

/** The changed files outside the write scope and not explicitly allowed: { ok, outside }. */
export function checkWriteScope(changedFiles, writeScope, allowOutside = []) {
  const scope = Array.isArray(writeScope) ? writeScope : [];
  const allowed = Array.isArray(allowOutside) ? allowOutside : [allowOutside].filter(Boolean);
  const outside = (changedFiles ?? []).map(normal).filter(Boolean).filter((f) => !scope.some((p) => matchGlob(f, p)) && !allowed.some((a) => matchGlob(f, a)));
  return { ok: outside.length === 0, outside };
}

// ── Storage ──────────────────────────────────────────────────────────────────────────────

const safeName = (x, what) => {
  const s = String(x ?? "");
  if (!/^[\w][\w.-]*$/.test(s) || s.includes("..")) throw new Error(`Not a ${what}: ${x}.`);
  return s;
};
const ordersDir = (root, taskId) => store(root, "tasks", safeName(taskId, "task id"), "orders");

export function saveOrder(root, taskId, name, order) {
  const file = join(ordersDir(root, taskId), `${safeName(name, "worker name")}.json`);
  writeJson(file, normalized(order));
  return file;
}

export function loadOrder(root, taskId, name) {
  try {
    return readJson(join(ordersDir(root, taskId), `${safeName(name, "worker name")}.json`), null);
  } catch {
    return null;
  }
}

/** Every order kept for a task: [{ name, order }], by worker name. */
export function loadAllOrders(root, taskId) {
  return listDir(ordersDir(root, taskId))
    .filter((d) => d.isFile() && d.name.endsWith(".json"))
    .map((d) => ({ name: d.name.slice(0, -5), order: readJson(join(ordersDir(root, taskId), d.name), null) }))
    .filter((x) => x.order)
    .sort((a, b) => a.name.localeCompare(b.name));
}
