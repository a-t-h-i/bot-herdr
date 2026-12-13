#!/usr/bin/env node
// purpose: run only the tests that cover the files changed on this branch (or given files), with a timeout; prints the command, the tail of its output and the exit code, and with --json how many ran and which files no test names
// usage: node {script} [files…] [--base <ref>] [--timeout <seconds>] [--dry-run] [--json]
import { baseRef, changedFiles, detect, isCode, isTest, parseArgs, projectRoot, resolveCmd, resolveLocalBin, sh, tail, testCounts, testEnv, testsFor, toPosix } from "./lib/common.mjs";

const { flags, rest } = parseArgs();
const root = projectRoot();
const tool = detect(root);
const files = rest.length > 0 ? rest.map(toPosix) : changedFiles(root, baseRef(root, flags.base));
const python = resolveCmd("python3");
// Local tooling runs as this Node plus its JS entry (or its native binary), never as a `.cmd` shim.
const local = (tool, args) => ({ ...resolveLocalBin(root, tool, { args }), label: `npx ${tool} ${args.join(" ")}` });
const report = [];
const say = (line = "") => report.push(line);

/** What ran, as `bh check` reads it, and the text a person reads. */
function finish(summary, code) {
  const result = { files, ran: false, tests: 0, command: "", untested: [], ...summary };
  if (flags.json) console.log(JSON.stringify({ ...result, report: report.join("\n") }));
  else console.log(report.join("\n"));
  process.exit(code);
}

if (files.length === 0) {
  say("No changed files: nothing to test.");
  finish({ note: "No changed files: nothing to test." }, 0);
}
const covered = testsFor(root, files);
const tests = [...new Set([...covered.values()].flat())];
// A test exists for source files: docs, images, the store's own files and config are not "untested".
const untested = [...covered].filter(([file, hits]) => hits.length === 0 && !isTest(file) && isCode(file) && !file.startsWith(".bot-herdr/")).map(([file]) => file);

function plan() {
  const goTests = files.filter((file) => file.endsWith(".go"));
  if (tool.go && goTests.length > 0) return { cmd: "go", args: ["test", ...new Set(goTests.map((file) => `./${file.split("/").slice(0, -1).join("/") || "."}`))] };
  const py = tests.filter((file) => file.endsWith(".py"));
  if (tool.python && py.length > 0) return { cmd: python, args: ["-m", "pytest", "-q", ...py] };
  if (tool.rust && files.some((file) => file.endsWith(".rs"))) return { cmd: "cargo", args: ["test", "--quiet"] };
  const js = tests.filter((file) => /\.[cm]?[jt]sx?$/.test(file));
  if (!tool.pkg || js.length === 0) return undefined;
  const testScript = tool.pkg.scripts?.test ?? "";
  if (tool.deps.vitest || /vitest/.test(testScript)) return local("vitest", ["run", ...js]);
  if (tool.deps.jest || /jest/.test(testScript)) return local("jest", js);
  if (tool.deps.mocha || /mocha/.test(testScript)) return local("mocha", js);
  if (/@playwright\/test/.test(JSON.stringify(tool.deps)) && js.every((file) => /e2e|playwright|\/web\//.test(file))) return local("playwright", ["test", ...js]);
  if (/node\s+--test/.test(testScript) || js.length > 0) return { cmd: "node", args: ["--test", ...js.filter((file) => !/\/(e2e|web)\//.test(file))] };
  return undefined;
}

const run = plan();
say(`Changed: ${files.length} file(s). Tests covering them: ${tests.length}.`);
if (untested.length > 0) say(`No test found for: ${untested.slice(0, 15).join(", ")}${untested.length > 15 ? ", …" : ""}`);
if (!run || run.args.length === 0) {
  say("No targeted test command for these files. Run the project's test command (see project_commands.mjs) if the change needs it.");
  finish({ untested }, 0);
}
const command = run.label ?? `${run.cmd} ${run.args.join(" ")}`;
say(`$ ${command}`);
if (flags["dry-run"]) finish({ command, untested, testCount: tests.length, testFiles: tests }, 0);
const seconds = Number(flags.timeout ?? 300);
const t0 = Date.now();
const result = sh(run.cmd, run.args, { cwd: root, timeout: seconds * 1000, env: testEnv(process.env, { CI: "1", FORCE_COLOR: "0" }) });
const output = `${result.out}${result.err ? `\n${result.err}` : ""}`;
say(tail(output));
const durationMs = Date.now() - t0;
const timedOut = Boolean(result.timedOut);
say(timedOut ? `timed out after ${seconds} s` : result.code === 0 ? "PASS" : `FAIL (exit ${result.code})`);
const timing = { timedOut, timeoutSec: timedOut ? seconds : null, durationMs };
finish({ ran: true, tests: testCounts(output).total || tests.length, counts: testCounts(output), command, exit: result.code, untested, ...timing }, timedOut ? 124 : result.code === 0 ? 0 : 1);
