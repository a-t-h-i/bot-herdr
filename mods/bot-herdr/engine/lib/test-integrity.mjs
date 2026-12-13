// Shared test-integrity scanner: detects test-weakening diffs (deleted tests, net-dropped
// assertions, focus/skip modifiers, sleeps, early exits, edited fixtures or mocks) for normal
// tasks, Goals and self-improvement. Goal-only checks (frozen script SHAs, runner configs) stay
// in goal.mjs.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as W from "./workspace.mjs";

export const ASSERT_RE = /\bassert\.|\bexpect\s*\(|\bassertEqual\b|\bassertThrows\b|\bshould\.|\btoBe\s*\(|\btoEqual\s*\(|\brejects\b|\bdoesNotReject\b/;
export const TEST_SABOTAGE_RE = /\bprocess\.(?:exit|abort|reallyExit)\s*\(|\bprocess\.kill\s*\(/;
export const TEST_MODIFIER_RE = /\.(?:only|skip|todo)\s*\(|\b(?:xit|xdescribe|xtest|fit|fdescribe)\s*\(/;
export const TEST_SLEEP_RE = /\bsetTimeout\s*\(|\bsetInterval\s*\(|\bsleep\s*\(|Atomics\.wait\s*\(/;

const LINE_RULES = [
  ["test_modifier_added", TEST_MODIFIER_RE, "focus/skip modifier added"],
  ["test_sleep_added", TEST_SLEEP_RE, "sleep or timer added"],
  ["test_sabotage_added", TEST_SABOTAGE_RE, "early exit or process kill added"],
];

const normPath = (p) => String(p ?? "").replace(/\\/g, "/").replace(/^"+|"+$/g, "").replace(/^(\.\/)+/, "").trim();
const isMeta = (p) => /^\.bot-herdr\//.test(p);
const isComment = (line) => /^\s*(?:\/\/|\*|\/\*)/.test(line);
const clip = (s) => String(s).trim().slice(0, 140);

export function isTestFile(path) {
  const p = normPath(path);
  return !isMeta(p) && /^test\/|(?:^|\/)__tests__\/|\.(?:test|spec)\.[^/]+$/.test(p);
}

export function isFixtureOrMockFile(path) {
  const p = normPath(path);
  return !isMeta(p) && /(?:^|\/)(?:fixtures|__fixtures__|__mocks__|mocks)\/|\.(?:fixture|mock)\.[^/]+$/.test(p);
}

/** Per-file `+`/`-` lines (with new-side line numbers) and files deleted via `+++ /dev/null`. */
function parseDiff(diff) {
  const files = new Map();
  const deleted = new Set();
  let file = null;
  let minus = null;
  let lineNo = 0;
  for (const raw of String(diff ?? "").split("\n")) {
    const step = diffStep(raw, { file, minus, lineNo, files, deleted });
    ({ file, minus, lineNo } = step);
  }
  return { files, deleted };
}

function diffStep(raw, s) {
  if (raw.startsWith("diff --git ")) return { ...s, file: null, minus: null };
  if (raw.startsWith("--- ")) return { ...s, minus: normPath(raw.slice(4).replace(/^a\//, "")) };
  if (raw.startsWith("+++ ")) return openFile(raw, s);
  const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
  if (hunk) return { ...s, lineNo: Number(hunk[1]) };
  if (!s.file) return s;
  if (raw.startsWith(" ")) return { ...s, lineNo: s.lineNo + 1 };
  if (!(raw.startsWith("+") || raw.startsWith("-"))) return s;
  s.files.get(s.file).push({ sign: raw[0], text: raw.slice(1), line: raw[0] === "+" ? s.lineNo : null });
  return raw[0] === "+" ? { ...s, lineNo: s.lineNo + 1 } : s;
}

function openFile(raw, s) {
  const plus = normPath(raw.slice(4).replace(/^b\//, ""));
  if (plus === "/dev/null") {
    if (s.minus && s.minus !== "/dev/null") s.deleted.add(s.minus);
    return { ...s, file: null };
  }
  if (!s.files.has(plus)) s.files.set(plus, []);
  return { ...s, file: plus };
}

function statusEntry(entry) {
  if (entry && typeof entry === "object") return { status: String(entry.status ?? "M").charAt(0).toUpperCase(), path: normPath(entry.path ?? entry.file) };
  const parts = String(entry ?? "").split("\t");
  if (parts.length === 1) return { status: "M", path: normPath(parts[0]) };
  return { status: String(parts[0]).charAt(0).toUpperCase(), path: normPath(parts[2] ?? parts[1]) };
}

function lineFindings(add, file, lines) {
  for (const { text, line } of lines) {
    if (isComment(text)) continue;
    for (const [rule, re, what] of LINE_RULES) if (re.test(text)) add(rule, file, line, `${what}: ${clip(text)}`);
  }
}

function assertionFindings(add, file, lines) {
  const count = (sign) => lines.filter((l) => l.sign === sign && !isComment(l.text) && ASSERT_RE.test(l.text)).length;
  const removed = count("-");
  const added = count("+");
  if (removed > added) add("assertions_dropped", file, null, `${removed} assertion line(s) removed, ${added} added`);
}

function pathFindings(add, nameStatus, parsed) {
  const entries = nameStatus.map(statusEntry).filter((e) => e.path);
  const deleted = new Set([...parsed.deleted, ...entries.filter((e) => e.status === "D").map((e) => e.path)]);
  const modified = new Set([...parsed.files.keys(), ...entries.filter((e) => e.status === "M").map((e) => e.path)]);
  for (const p of deleted) if (isTestFile(p)) add("test_deleted", p, null, "test file deleted");
  for (const p of new Set([...deleted, ...modified])) {
    if (isFixtureOrMockFile(p)) add("fixture_or_mock_edited", p, null, `fixture or mock ${deleted.has(p) ? "deleted" : "modified"}`);
  }
}

function untrackedFindings(add, untracked) {
  for (const entry of untracked) {
    if (!entry || typeof entry !== "object" || typeof entry.content !== "string") continue;
    const file = normPath(entry.path);
    if (!isTestFile(file)) continue;
    const lines = entry.content.split("\n").map((text, i) => ({ sign: "+", text, line: i + 1 }));
    lineFindings(add, file, lines);
  }
}

function finalize(found) {
  const byKey = (a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : (a.line ?? -1) - (b.line ?? -1));
  return [...found.values()].sort(byKey).map((f, i) => ({ id: `TI-${i + 1}`, ...f }));
}

/** Scans a diff, its `--name-status` rows and untracked files for test-weakening changes. */
export function scanTestIntegrity({ diff = "", nameStatus = [], untracked = [] } = {}) {
  const found = new Map();
  const add = (rule, file, line, detail) => {
    const key = `${rule}|${file}|${line}|${detail}`;
    if (!found.has(key)) found.set(key, { rule, file, line, detail });
  };
  const parsed = parseDiff(diff);
  pathFindings(add, Array.isArray(nameStatus) ? nameStatus : String(nameStatus).split("\n").filter(Boolean), parsed);
  for (const [file, lines] of parsed.files) {
    if (!isTestFile(file)) continue;
    lineFindings(add, file, lines.filter((l) => l.sign === "+"));
    assertionFindings(add, file, lines);
  }
  untrackedFindings(add, untracked);
  const findings = finalize(found);
  return { ok: findings.length === 0, findings };
}

/** Runs `scanTestIntegrity` over a working tree against `base`; a non-git dir scans clean. */
export function scanRepoIntegrity(cwd, base = "HEAD", { git = W.runGit } = {}) {
  try {
    git(cwd, ["rev-parse", "--git-dir"]);
    const nameStatus = String(git(cwd, ["diff", "--name-status", "--find-renames", base])).split("\n").filter(Boolean);
    const diff = String(git(cwd, ["diff", "-U0", "--no-color", "--find-renames", base]));
    const paths = String(git(cwd, ["ls-files", "--others", "--exclude-standard"])).split("\n").filter(Boolean);
    return scanTestIntegrity({ diff, nameStatus, untracked: paths.map((p) => readUntracked(cwd, p)) });
  } catch {
    return { ok: true, findings: [] };
  }
}

function readUntracked(cwd, path) {
  if (!isTestFile(path)) return path;
  try {
    return { path, content: readFileSync(join(cwd, path), "utf8") };
  } catch {
    return path;
  }
}
