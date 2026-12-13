#!/usr/bin/env node
// purpose: boil a long build, test, typecheck or lint log down to its errors (file:line, message, failing tests) and show our own code at each stack frame; reads a file, stdin, or runs a command
// usage: node {script} [log file] | <command> | node {script} | node {script} --run "<command>" [--timeout <seconds>]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, projectRoot, sh, stripBomAndCr, stripFileUrl, toPosix } from "./lib/common.mjs";
import { store } from "../lib/core.mjs";

const TRUNCATED = "... (truncated; see full log)";

/** Save a raw check log under the main checkout's .bot-herdr/logs/; returns its path relative to root, with forward slashes. */
export function saveCheckLog(root, label, rawOut) {
  const dir = store(root, "logs");
  mkdirSync(dir, { recursive: true });
  const safe = (s) => String(s).replace(/[^A-Za-z0-9]/g, "-");
  const file = join(dir, `${safe(new Date().toISOString())}-${safe(label)}.log`);
  writeFileSync(file, String(rawOut ?? ""));
  return toPosix(relative(root, file));
}

/** A path in the log, as a project file, or undefined when it is not ours. */
function oursIn(root, path) {
  const clean = stripFileUrl(path);
  if (!clean || /node_modules|site-packages|dist-packages|\/usr\/lib|internal\/|^node:|<anonymous>/.test(clean)) return undefined;
  let rel = clean;
  if (isAbsolute(clean)) rel = toPosix(relative(root, clean));
  else if (win32.isAbsolute(clean)) {
    const inside = win32.relative(win32.resolve(root), win32.resolve(clean));
    if (win32.isAbsolute(inside) || inside.startsWith("..")) return undefined;
    rel = toPosix(inside);
  }
  return !rel.startsWith("..") && existsSync(join(root, rel)) ? rel : undefined;
}

/** Errors, failing tests and our stack frames found in the log's rows. */
function scan(rows, ours) {
  const errors = [];
  const seen = new Set();
  const add = (file, line, message, kind = "error") => {
    const key = `${file}:${line}:${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    errors.push({ file, line: Number(line) || 0, message: message.trim().slice(0, 220), kind });
  };
  const st = { errors, seen, add, failing: new Set(), frames: [], eslintFile: undefined, rows, ours };
  for (let i = 0; i < rows.length; i++) scanRow(st, i);
  return st;
}

function scanRow(st, i) {
  const { rows, ours, add, failing, errors, seen, frames } = st;
  const row = rows[i];
  let m;
  if ((m = /^(.+?)\((\d+),\d+\):\s*(error|warning)\s+(TS\d+:.*)$/.exec(row))) add(toPosix(m[1]), m[2], m[4], m[3]);
  else if ((m = /^(\S+\.\w+):(\d+):(\d+)\s*-\s*(error|warning)\s+(TS\d+:.*)$/.exec(row))) add(toPosix(m[1]), m[2], m[5], m[4]);
  else if ((m = /^\s*-->\s*(\S+):(\d+):\d+/.exec(row))) add(toPosix(m[1]), m[2], (rows[i - 1] ?? "").replace(/^(error|warning)(\[\w+\])?:\s*/, ""), /warning/.test(rows[i - 1] ?? "") ? "warning" : "error");
  else if ((m = /^((?:\/|[A-Za-z]:[\\/])?\S*\.\w+)$/.exec(row.trim())) && ours(m[1]) && /^\s+\d+:\d+\s+(error|warning)/.test(rows[i + 1] ?? "")) st.eslintFile = ours(m[1]);
  else if (st.eslintFile && (m = /^\s+(\d+):\d+\s+(error|warning)\s+(.+?)\s{2,}([\w@/-]+)?\s*$/.exec(row))) add(st.eslintFile, m[1], `${m[3]}${m[4] ? ` (${m[4]})` : ""}`, m[2]);
  else if ((m = /^FAILED\s+(\S+?)::(\S+)(?:\s+-\s+(.*))?/.exec(row))) { failing.add(`${m[1]} › ${m[2]}`); if (m[3]) add(m[1], 0, m[3]); }
  else if ((m = /^(?:✖|×|✕|not ok \d+ -)\s+(.+?)(?:\s+\(\d+(?:\.\d+)?m?s\))?$/.exec(row.trim())) && !/^\d+ (passing|failing)/.test(m[1])) failing.add(m[1]);
  else if ((m = /^\s*●\s+(.+)$/.exec(row)) && !/Console/.test(m[1])) failing.add(m[1]);
  else if ((m = /^\s*(?:FAIL)\s+(\S+)/.exec(row))) failing.add(m[1]);
  else if ((m = /^--- FAIL: (\S+)/.exec(row))) failing.add(m[1]);
  else if ((m = /^(?:\s*)((?:[A-Za-z]:[\\/])?[\w./\\-]+\.(?:go|py|rs|c|cpp|h|java|kt|swift|rb)):(\d+)(?::\d+)?:\s*(.+)$/.exec(row)) && ours(m[1])) add(ours(m[1]), m[2], m[3]);
  else if ((m = /^\s*((?:[A-Za-z]:[\\/])?[\w./\\-]+\.[cm]?[jt]sx?):(\d+):\d+:?\s+(.+)$/.exec(row)) && ours(m[1])) add(ours(m[1]), m[2], m[3]);
  // Assertion and error messages, kept with the test they belong to.
  if ((m = /^\s*(AssertionError[^:]*|Error|TypeError|ReferenceError|SyntaxError|RangeError|E\s{2,})\s*:?\s*(.+)$/.exec(row)) && !/^\s+at /.test(row) && errors.length < 200) {
    const text = `${m[1].trim()}: ${m[2]}`.replace(/^E:\s*/, "");
    if (!seen.has(text)) { seen.add(text); errors.push({ file: "", line: 0, message: text.slice(0, 220), kind: "assert" }); }
  }
  // Stack frames: JS `at fn (path:line:col)`, Python `File "path", line N`, Go `path.go:N +0x`.
  if ((m = /^\s+at (?:(.+?) \()?(.+?):(\d+):\d+\)?$/.exec(row)) && ours(m[2])) frames.push({ file: ours(m[2]), line: Number(m[3]), fn: m[1] ?? "" });
  else if ((m = /^\s*File "(.+?)", line (\d+), in (\S+)/.exec(row)) && ours(m[1])) frames.push({ file: ours(m[1]), line: Number(m[2]), fn: m[3] });
  else if ((m = /^\s+((?:[A-Za-z]:[\\/])?\S+\.go):(\d+)/.exec(row)) && ours(m[1])) frames.push({ file: ours(m[1]), line: Number(m[2]), fn: (rows[i - 1] ?? "").trim().replace(/\(.*$/, "") });
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function headerLine(real, warnings, failing, exit, rows) {
  return `## Digest: ${plural(real.length, "error")}${warnings ? `, ${plural(warnings, "warning")}` : ""}, ${plural(failing.size, "failing test")}${exit !== undefined ? `, exit ${exit}` : ""} (from ${rows.length} log lines)`;
}

function failingLines(failing) {
  if (failing.size === 0) return [];
  const out = ["## Failing tests", ...[...failing].slice(0, 25).map((name) => `- ${name}`)];
  if (failing.size > 25) out.push(`… ${failing.size - 25} more`);
  return out;
}

function locatedLines(located) {
  if (located.length === 0) return [];
  const out = ["## Errors by file"];
  const byFile = new Map();
  for (const entry of located) byFile.set(entry.file, [...(byFile.get(entry.file) ?? []), entry]);
  let shown = 0;
  for (const [file, list] of byFile) {
    out.push(file, ...list.slice(0, 8).map((entry) => `  ${entry.line ? `${entry.line}: ` : ""}${entry.message}`));
    shown += Math.min(list.length, 8);
    if (list.length > 8) out.push(`  … ${list.length - 8} more in this file`);
    if (shown >= 40) { out.push(`… more errors cut; ${located.length - shown} not shown`); break; }
  }
  return out;
}

function frameLines(root, frames) {
  const unique = [...new Map(frames.map((frame) => [`${frame.file}:${frame.line}`, frame])).values()].slice(0, 4);
  if (unique.length === 0) return [];
  const out = ["## Where it broke (our frames, innermost first)"];
  for (const frame of unique) {
    const code = stripBomAndCr(readFileSync(join(root, frame.file), "utf8")).split("\n");
    out.push(`${frame.file}:${frame.line}${frame.fn ? `  in ${frame.fn}` : ""}`);
    for (let n = Math.max(1, frame.line - 2); n <= Math.min(code.length, frame.line + 2); n++) out.push(`  ${n === frame.line ? ">" : " "}${String(n).padStart(5)} ${code[n - 1]}`);
  }
  return out;
}

/** At most maxLines lines; overflow becomes a final truncation marker. */
function cap(lines, maxLines) {
  if (lines.length <= maxLines) return lines;
  return [...lines.slice(0, Math.max(0, maxLines - 1)), TRUNCATED];
}

/** A compact digest of a build/test/lint log: { summary, errors, failing }. */
export function digestLog(logText, { root = process.cwd(), exit = undefined, maxLines = 40 } = {}) {
  const rows = stripBomAndCr(String(logText ?? "").replace(/\x1b\[[0-9;]*m/g, "")).split("\n");
  const { errors, failing, frames } = scan(rows, (path) => oursIn(root, path));
  const real = errors.filter((entry) => entry.kind !== "warning");
  const asserts = real.filter((entry) => !entry.file);
  const lines = [
    headerLine(real, errors.length - real.length, failing, exit, rows),
    ...failingLines(failing),
    ...locatedLines(real.filter((entry) => entry.file)),
    ...(asserts.length ? ["## Messages", ...asserts.slice(0, 12).map((entry) => `- ${entry.message}`)] : []),
    ...frameLines(root, frames),
  ];
  if (real.length === 0 && failing.size === 0) lines.push(...(exit ? ["No recognisable errors; the tail of the log:", ...rows.filter(Boolean).slice(-25)] : ["No errors found."]));
  return { summary: cap(lines, maxLines).join("\n"), errors, failing: [...failing] };
}

/** The log the CLI was given (file, stdin or --run) and the command's exit, if it ran one. */
function readInput(flags, rest, root) {
  if (typeof flags.run === "string") {
    const shell = process.platform === "win32" ? { cmd: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", flags.run] } : { cmd: "bash", args: ["-lc", flags.run] };
    const result = sh(shell.cmd, shell.args, { cwd: root, timeout: Number(flags.timeout ?? 300) * 1000, env: { ...process.env, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" } });
    console.log(`$ ${flags.run}  (exit ${result.code})`);
    return { log: `${result.out}\n${result.err}`, exit: result.code };
  }
  if (rest[0]) return { log: readFileSync(rest[0], "utf8") };
  if (!process.stdin.isTTY) return { log: readFileSync(0, "utf8") };
  console.error("Give a log file, pipe a log in, or --run a command.");
  process.exit(2);
}

function main() {
  const { flags, rest } = parseArgs();
  const root = projectRoot();
  const { log, exit } = readInput(flags, rest, root);
  console.log(digestLog(log, { root, exit, maxLines: Infinity }).summary);
  process.exit(exit === undefined ? 0 : exit === 0 ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
