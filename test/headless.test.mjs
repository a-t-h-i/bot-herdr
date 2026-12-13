// Agents run headless: the runner's pieces, and `bh agent` end to end against fake harnesses
// that speak each harness's JSON (Claude Code, Codex, pi, and an Agent Client Protocol one).

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-headless-"));
const APP = join(tmp, "app");
const PROJECT = join(tmp, "project");
mkdirSync(PROJECT, { recursive: true });
process.env.BH_APP_HOME = APP;
process.env.XDG_CONFIG_HOME = join(tmp, "xdg");

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));

test("tool lines are short and plain", async () => {
  const { toolLine } = await lib("lib/runner.mjs");
  assert.equal(toolLine("Read", { file_path: "src/app.tsx" }), "Read src/app.tsx");
  assert.equal(toolLine("Bash", { command: "npm test\nmore" }), "Run npm test");
  assert.equal(toolLine("TodoWrite", {}), "Update its plan");
});

test("standard access: edits and the team's tools; full only when chosen", async () => {
  const { claudeAccess, acpAllowed, claudeEnv } = await lib("lib/runner.mjs");
  const std = claudeAccess("standard", ["npm test"]);
  assert.deepEqual(std.slice(0, 2), ["--permission-mode", "acceptEdits"]);
  assert.match(std[3], /Bash\(hc:\*\)/);
  assert.match(std[3], /Bash\(npm test:\*\)/);
  assert.doesNotMatch(std.join(" "), /bypass/i);
  assert.deepEqual(claudeAccess("full"), ["--permission-mode", "bypassPermissions"]);
  // As root too (a container or fake-root sandbox): the turn's env, not the access, makes it start.
  assert.deepEqual(claudeAccess("full", [], { ignored: true }), ["--permission-mode", "bypassPermissions"]);
  assert.equal(claudeEnv("full", { root: true }).IS_SANDBOX, "1");
  assert.ok(!("IS_SANDBOX" in claudeEnv("standard", { root: true })));
  assert.ok(!("IS_SANDBOX" in claudeEnv("full", { root: false })));
  const { userEntry } = await lib("lib/runner.mjs");
  const passwd = "root:x:0:0::/root:/bin/sh\nathi:x:1002:1002::/home/athi:/usr/bin/fish\n";
  assert.deepEqual(userEntry("athi", passwd), { name: "athi", uid: 1002, gid: 1002, home: "/home/athi", shell: "/usr/bin/fish" });
  assert.equal(userEntry(1002, passwd).name, "athi");
  assert.equal(userEntry("nobody", passwd), null);
  assert.equal(acpAllowed("edit", "standard"), true);
  assert.equal(acpAllowed("execute", "standard", { command: "rm -rf build" }), false);
  assert.equal(acpAllowed("execute", "standard", { command: "hc send t1 done" }), true);
  assert.equal(acpAllowed("execute", "standard", { command: "hc ls; rm -rf x" }), false);
  assert.equal(acpAllowed("execute", "standard", { command: "npm test -- x", allow: ["npm test"] }), true);
  assert.equal(acpAllowed("execute", "standard", { command: "npm testify", allow: ["npm test"] }), false);
  assert.equal(acpAllowed("delete", "standard"), false);
  assert.equal(acpAllowed("execute", "full", { command: "anything" }), true);
});

test("keys: bracketed pastes, Enter, a paste without brackets, Esc and split sequences", async () => {
  const { Keys } = await lib("lib/agent.mjs");
  const got = [];
  let timer = null;
  const keys = new Keys({
    line: (l) => got.push(l),
    esc: () => got.push("<esc>"),
    interrupt: () => got.push("<ctrl-c>"),
    eof: () => got.push("<eof>"),
    timers: { set: (fn) => (timer = fn), clear: () => (timer = null) },
  });
  const settle = () => {
    const fn = timer;
    timer = null;
    fn?.();
  };
  keys.feed("\x1b[200~one\ntwo\x1b[201~\r");
  settle();
  keys.feed("\x1b[200~split\x1b[2");
  keys.feed("01~\r");
  settle();
  keys.feed("line a\rline b\r"); // no brackets: only the last Enter sends
  settle();
  keys.feed("typed");
  keys.feed("\r");
  keys.feed("more"); // more input right after Enter: it was a new line
  keys.feed("\r");
  settle();
  keys.feed("\x1b");
  keys.feed("\x1b[A"); // an arrow: ignored
  keys.feed("\x03\x04");
  assert.deepEqual(got, ["one\ntwo", "split", "line a\nline b", "typed\nmore", "<esc>", "<ctrl-c>", "<eof>"]);
});

test("status reports and reply stamps", async () => {
  const { statusReport, replyText } = await lib("lib/agent.mjs");
  const { replyBody, isNew } = await import("../mods/bot-herdr/feed.js");
  assert.equal(statusReport("working", { app: "claude-code", title: "Dev", msg: "Read x" }), `\x1b]7501;state=working:app=claude-code:title=${btoa("Dev")}:msg=${btoa("Read x")}\x1b\\`);
  const a = replyText("Done.");
  assert.equal(replyBody(a), "Done.");
  assert.ok(isNew(a, replyText("Done.").replace(/bh [^ ]+/, "bh earlier")));
  assert.equal(isNew("<!-- bh x -->\n", null), false);
});

// ── bh agent against fake harnesses ────────────────────────────────────────────────────────

const LOG = join(tmp, "calls.jsonl");
const fake = (name, body) => {
  const file = join(tmp, `${name}.mjs`);
  writeFileSync(file, `import { appendFileSync, readFileSync } from "node:fs";\nconst log = (x) => appendFileSync(${JSON.stringify(LOG)}, JSON.stringify(x) + "\\n");\nconst out = (o) => console.log(JSON.stringify(o));\n${body}\n`);
  return file;
};

const FAKES = {
  claude: fake("claude", `
    const prompt = readFileSync(0, "utf8");
    log({ harness: "claude", argv: process.argv.slice(2), prompt });
    if (prompt.includes("please fail")) {
      process.stderr.write("\\n  boom: the harness broke  \\nmore detail\\n");
      process.exit(3);
    }
    out({ type: "system", subtype: "init" });
    if (prompt.includes("please ask")) {
      out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "node bh.mjs ask --file q.md" } }] } });
      setTimeout(() => {
        log({ harness: "claude", got: "ask-result" });
        out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "Asked (q1, 1 question)." }] } });
      }, 300);
    } else {
      out({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "src/x.js" } }] } });
      out({ type: "result", subtype: "success", result: "Claude says: " + prompt.trim(), usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 5 }, total_cost_usd: 0.012 });
    }
  `),
  codex: fake("codex", `
    const prompt = readFileSync(0, "utf8");
    log({ harness: "codex", argv: process.argv.slice(2), prompt });
    out({ type: "thread.started", thread_id: "th-1" });
    if (prompt.includes("please ask")) {
      out({ type: "item.started", item: { type: "command_execution", command: "node bh.mjs ask --file q.md" } });
      setTimeout(() => {
        log({ harness: "codex", got: "ask-completed" });
        out({ type: "item.completed", item: { type: "command_execution", command: "node bh.mjs ask --file q.md", status: "completed" } });
      }, 300);
    } else {
      out({ type: "item.started", item: { type: "command_execution", command: "ls" } });
      out({ type: "item.completed", item: { type: "agent_message", text: "Codex says: " + prompt.trim().split("\\n").pop() } });
      out({ type: "turn.completed", usage: { input_tokens: 40, output_tokens: 8, cached_input_tokens: 2 } });
    }
  `),
  pi: fake("pi", `
    const prompt = readFileSync(0, "utf8");
    log({ harness: "pi", argv: process.argv.slice(2), prompt });
    out({ type: "session", id: "pi-1" });
    if (prompt.includes("please ask")) {
      out({ type: "tool_execution_start", toolCallId: "tc9", toolName: "bash", args: { command: "node bh.mjs ask --file q.md" } });
      setTimeout(() => {
        log({ harness: "pi", got: "ask-end" });
        out({ type: "tool_execution_end", toolCallId: "tc9" });
      }, 300);
    } else {
      out({ type: "tool_execution_start", toolName: "bash", args: { command: "npm test" } });
      out({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "pi says: " + prompt.trim() }] } });
    }
  `),
  gemini: fake("gemini", `
    let buf = "";
    let pending = null;
    const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
    process.stdin.on("data", (d) => {
      buf += d;
      let at;
      while ((at = buf.indexOf("\\n")) >= 0) {
        const m = JSON.parse(buf.slice(0, at));
        buf = buf.slice(at + 1);
        if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1 } });
        else if (m.method === "session/new") send({ id: m.id, result: { sessionId: "s1" } });
        else if (m.method === "session/prompt") {
          log({ harness: "gemini", argv: process.argv.slice(2), prompt: m.params.prompt[0].text });
          pending = m.id;
          if (m.params.prompt[0].text.includes("please ask")) {
            send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "c9", title: "Shell", kind: "execute", rawInput: { command: "node bh.mjs ask --file q.md" } } } });
            send({ id: 901, method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "c9", kind: "execute", title: "Shell", rawInput: { command: "node bh.mjs ask --file q.md" } }, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } });
          } else {
            send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", title: "Shell", kind: "execute", rawInput: { command: "rm -rf build" } } } });
            send({ id: 900, method: "session/request_permission", params: { sessionId: "s1", toolCall: { kind: "execute", title: "rm -rf build", rawInput: { command: "rm -rf build" } }, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } });
          }
        } else if (m.id === 900) {
          log({ harness: "gemini", permission: m.result.outcome });
          send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Gemini says hi" } } } });
          send({ id: pending, result: { stopReason: "end_turn" } });
        } else if (m.id === 901) {
          log({ harness: "gemini", askPermission: m.result.outcome });
          if (m.result.outcome && m.result.outcome.outcome === "selected" && m.result.outcome.optionId === "yes") {
            send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "c9", status: "completed" } } });
          } else {
            send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Gemini says hi" } } } });
            send({ id: pending, result: { stopReason: "end_turn" } });
          }
        } else if (m.method === "session/cancel") {
          log({ harness: "gemini", got: "cancel" });
          send({ id: pending, result: { stopReason: "cancelled" } });
        }
      }
    });`),
};

function setTeam(harness) {
  mkdirSync(join(APP, "data", "bot-herdr"), { recursive: true });
  writeFileSync(join(APP, "data", "bot-herdr", "agents.json"), JSON.stringify({
    agents: [{ role: "dev", harness, model: harness === "claude" ? "claude-sonnet-5-5" : "", effort: "" }],
    known: [{ key: harness, name: harness, run: [process.execPath, FAKES[harness]], installed: true }],
  }));
}

const calls = (harness) => (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.harness === harness) : []);

function agent(terminal, input, ...args) {
  const r = spawnSync(process.execPath, [BH, "agent", "dev", ...args], {
    cwd: PROJECT, input, encoding: "utf8", timeout: 120000,
    env: { ...process.env, BH_APP_HOME: APP, HC_TERMINAL_ID: terminal, PATH: "" },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const reply = (terminal) => readFileSync(join(APP, "data", "bot-herdr", "replies", `${terminal}.md`), "utf8");

test("bh agent: Claude Code turns resume one session; the answer is the chat's reply", () => {
  setTeam("claude");
  const r = agent("c1", "and again\n", "--", "hello");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Read src\/x\.js/);
  assert.match(r.out, /Claude says: hello/);
  const [first, second] = calls("claude");
  assert.ok(first.argv.includes("--session-id"));
  assert.ok(first.argv.includes("--append-system-prompt-file"));
  assert.equal(first.argv[first.argv.indexOf("--permission-mode") + 1], "acceptEdits");
  const brief = readFileSync(first.argv[first.argv.indexOf("--append-system-prompt-file") + 1], "utf8");
  assert.match(brief, /## Child agents/);
  assert.match(brief, /Your last message of each turn is your reply/);
  assert.equal(second.argv[second.argv.indexOf("--resume") + 1], first.argv[first.argv.indexOf("--session-id") + 1]);
  assert.match(reply("c1"), /^Claude says: and again\n\n<!-- bh /);
});

test("bh agent: Codex resumes its thread and gets the brief in its first prompt", () => {
  setTeam("codex");
  assert.equal(agent("x1", "second\n", "--", "first").code, 0);
  const [a, b] = calls("codex");
  assert.deepEqual(a.argv.slice(0, 5), ["exec", "--json", "--skip-git-repo-check", "-s", "workspace-write"]);
  assert.match(a.prompt, /\[bot-herdr brief: you are Dev/);
  assert.deepEqual(b.argv.slice(-3), ["resume", "th-1", "-"]);
  assert.doesNotMatch(b.prompt, /bot-herdr brief/);
  assert.match(reply("x1"), /Codex says: second/);
});

test("bh agent: pi keeps its session folder and continues it", () => {
  setTeam("pi");
  assert.equal(agent("p1", "two\n", "--", "one").code, 0);
  const [a, b] = calls("pi");
  assert.ok(a.argv.includes("--session-dir"));
  assert.ok(!a.argv.includes("--continue"));
  assert.ok(b.argv.includes("--continue"));
  assert.match(reply("p1"), /pi says: two/);
});

test("bh agent: an ACP agent is refused a command outside standard access", () => {
  setTeam("gemini");
  // Under ask/guarded autonomy (M6), a refused ACP call is held for an approval card; autonomous
  // mode falls through to the immediate reject tested here.
  const cfg = join(APP, "data", "bot-herdr", "config.json");
  writeFileSync(cfg, JSON.stringify({ resilience: { autonomy: "autonomous" } }));
  try {
    assert.equal(agent("g1", "", "--", "hi").code, 0);
  } finally {
    rmSync(cfg, { force: true });
  }
  const [prompted, permission] = calls("gemini");
  assert.deepEqual(prompted.argv, ["--acp"]);
  assert.match(prompted.prompt, /bot-herdr brief/);
  assert.deepEqual(permission.permission, { outcome: "selected", optionId: "no" });
  assert.match(reply("g1"), /Gemini says hi/);
});

test("bh agent: a child agent's answer reaches the chat too, and it reports to its parent", () => {
  setTeam("claude");
  assert.equal(agent("k1", "", "--mode", "child", "--name", "fix-x", "--parent", "t3", "--", "go").code, 0);
  assert.equal(existsSync(join(APP, "data", "bot-herdr", "replies", "k1.md")), true);
  const brief = readFileSync(join(APP, "data", "bot-herdr", "briefs", "fix-x-k1.md"), "utf8");
  assert.match(brief, /hc send t3/);
});

test("bh agent: a failed child turn reports an unknown outcome to the board and its parent", async () => {
  setTeam("claude");
  const T = await lib("lib/tasks.mjs");
  const task = T.newTask(PROJECT, { request: "Fail it", steps: ["Try"] });
  const hcLog = join(tmp, "hc-fail.log");
  const stand = join(tmp, "hc-stand.mjs");
  writeFileSync(stand, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(hcLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
  const r = spawnSync(process.execPath, [BH, "agent", "dev", "--mode", "child", "--name", "dev-fail", "--parent", "t9", "--task", task.id, "--step", "1", "--", "please fail"], {
    cwd: PROJECT, input: "", encoding: "utf8", timeout: 120000,
    env: { ...process.env, BH_APP_HOME: APP, HC_TERMINAL_ID: "f1", PATH: "", BH_HC: stand, BH_RETRY_BACKOFF_MS: "0,0,0" },
  });
  const note = T.board(PROJECT, task.id).find((e) => e.kind === "note" && /Turn failed \(unknown outcome\)/.test(e.text));
  assert.ok(note, `no failure note on the board: ${r.err}`);
  assert.deepEqual([note.from, note.step], ["dev-fail", 1]);
  const sends = readFileSync(hcLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((a) => a[0] === "send" && a[1] === "t9");
  assert.ok(sends.some((a) => /^\[child-outcome\] dev-fail status=unknown: \S/.test(a[2]) && a[2].includes("boom")),JSON.stringify(sends));
});

test("bh agent: a Claude bh ask runs to its card before the turn ends", () => {
  setTeam("claude");
  const r = agent("c9", "", "--", "please ask");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /ask --file q\.md/);
  // the harness was not killed at the tool call's start: the ask command ran to its result
  assert.ok(calls("claude").some((c) => c.got === "ask-result"));
  assert.equal(existsSync(join(APP, "data", "bot-herdr", "replies", "c9.md")), false); // the card says it
});

test("bh agent: a Codex bh ask runs to its card before the turn ends", () => {
  setTeam("codex");
  const r = agent("x9", "", "--", "please ask");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /ask --file q\.md/);
  assert.ok(calls("codex").some((c) => c.got === "ask-completed"));
  assert.equal(existsSync(join(APP, "data", "bot-herdr", "replies", "x9.md")), false);
});

test("bh agent: a pi bh ask runs to its card before the turn ends", () => {
  setTeam("pi");
  const r = agent("p9", "", "--", "please ask");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /ask --file q\.md/);
  assert.ok(calls("pi").some((c) => c.got === "ask-end"));
  assert.equal(existsSync(join(APP, "data", "bot-herdr", "replies", "p9.md")), false);
});

test("bh agent: an ACP agent's bh ask is allowed and the turn waits for the card", () => {
  setTeam("gemini");
  const r = agent("g2", "", "--", "please ask");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /ask --file q\.md/);
  const gs = calls("gemini");
  const asked = gs.find((c) => c.askPermission);
  assert.deepEqual(asked.askPermission, { outcome: "selected", optionId: "yes" }); // not cancelled
  // the cancel reaches the agent only after the ask call completed (the card is made)
  assert.ok(gs.findIndex((c) => c.got === "cancel") > gs.findIndex((c) => c.askPermission));
  assert.equal(existsSync(join(APP, "data", "bot-herdr", "replies", "g2.md")), false);
});

test("bh agent: a resumed turn carries only what changed since its brief", async () => {
  setTeam("pi");
  const T = await lib("lib/tasks.mjs");
  const task = T.newTask(PROJECT, { request: "Brief update", steps: ["First", "Second"] });
  const before = calls("pi").length;
  assert.equal(agent("u1", "", "--task", task.id, "--", "one").code, 0);
  T.post(PROJECT, task.id, { kind: "note", text: "the schema changed", from: "qa" });
  T.updateTask(PROJECT, task.id, (t) => T.moveStep(t, 1, "start", { agent: "dev" }));
  assert.equal(agent("u1", "", "--task", task.id, "--", "two").code, 0);
  const prompts = calls("pi").slice(before).map((c) => c.prompt);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0], "one");
  assert.match(prompts[1], /^## Brief update\n\n1\. \[note\] qa: the schema changed\n1\. First: todo → active\n\ntwo$/);
  assert.doesNotMatch(prompts[1], /## Child agents|bot-herdr brief/);
});

test("bh agent: a turn after no change carries no brief update", async () => {
  setTeam("pi");
  const T = await lib("lib/tasks.mjs");
  const task = T.newTask(PROJECT, { request: "No change", steps: ["One"] });
  const before = calls("pi").length;
  assert.equal(agent("u2", "", "--task", task.id, "--", "one").code, 0);
  assert.equal(agent("u2", "", "--task", task.id, "--", "two").code, 0);
  assert.deepEqual(calls("pi").slice(before).map((c) => c.prompt), ["one", "two"]);
});

test("bh agent: the brief update lists steps added and removed since the brief", async () => {
  setTeam("pi");
  const T = await lib("lib/tasks.mjs");
  const task = T.newTask(PROJECT, { request: "Steps change", steps: ["One"] });
  const before = calls("pi").length;
  assert.equal(agent("u3", "", "--task", task.id, "--", "one").code, 0);
  T.updateTask(PROJECT, task.id, (t) => T.setSteps(t, ["One", "Two"]));
  assert.equal(agent("u3", "", "--task", task.id, "--", "two").code, 0);
  T.updateTask(PROJECT, task.id, (t) => T.setSteps(t, ["One"]));
  assert.equal(agent("u3", "", "--task", task.id, "--", "three").code, 0);
  const prompts = calls("pi").slice(before).map((c) => c.prompt);
  assert.match(prompts[1], /^## Brief update\n\n2\. Two: new\n\ntwo$/);
  assert.match(prompts[2], /^## Brief update\n\n2: removed\n\nthree$/);
});

// ── usage: what each turn cost ─────────────────────────────────────────────────────────────

const usageDir = join(APP, "data", "bot-herdr", "usage");
const recorded = (key) => (existsSync(join(usageDir, `${key}.jsonl`)) ? readFileSync(join(usageDir, `${key}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const bhOut = (...args) => spawnSync(process.execPath, [BH, ...args], { cwd: PROJECT, encoding: "utf8", env: { ...process.env, BH_APP_HOME: APP, HC_TERMINAL_ID: "", PATH: "" } }).stdout;

test("bh agent: a turn's reported usage is kept per agent and on its task", async () => {
  const T = await lib("lib/tasks.mjs");
  const task = T.newTask(PROJECT, { request: "Usage", steps: ["One"] });
  setTeam("claude");
  assert.equal(agent("c5", "", "--task", task.id, "--step", "1", "--", "hello").code, 0);
  const [turn] = recorded("dev-c5");
  assert.equal(turn.agent, "Dev");
  assert.equal(turn.harness, "claude");
  assert.equal(turn.model, "claude-sonnet-5-5");
  assert.equal(turn.task, task.id);
  assert.equal(turn.step, 1);
  assert.deepEqual([turn.input, turn.output, turn.cacheRead, turn.costUsd], [120, 30, 5, 0.012]);
  assert.equal(typeof turn.ms, "number");
  assert.deepEqual(T.usageOf(PROJECT, task.id).map((r) => [r.agent, r.input, r.costUsd]), [["Dev", 120, 0.012]]);

  setTeam("codex");
  assert.equal(agent("x5", "", "--task", task.id, "--step", "1", "--", "hello").code, 0);
  const [cx] = recorded("dev-x5");
  assert.deepEqual([cx.input, cx.output, cx.cacheRead], [38, 8, 2]); // cached input is inside input_tokens
  assert.equal(cx.costUsd, undefined);

  setTeam("pi");
  assert.equal(agent("p5", "", "--task", task.id, "--step", "1", "--", "hello").code, 0);
  const [pi] = recorded("dev-p5");
  assert.equal(pi.input, undefined); // no token report: time only
  assert.equal(pi.output, undefined);
  assert.equal(typeof pi.ms, "number");
  assert.equal(T.usageOf(PROJECT, task.id).length, 3);
});

test("bh usage: tokens where the harness reports them, minutes only elsewhere", async () => {
  rmSync(usageDir, { recursive: true, force: true });
  assert.equal(bhOut("usage").trim(), "No usage recorded.");
  const T = await lib("lib/tasks.mjs");
  const task = T.newTask(PROJECT, { request: "Usage lines", steps: ["One"] });
  setTeam("claude");
  assert.equal(agent("c6", "", "--task", task.id, "--", "hello").code, 0);
  setTeam("pi");
  assert.equal(agent("p6", "", "--task", task.id, "--", "hello").code, 0);
  const lines = bhOut("usage", "--task", task.id).trim().split("\n").sort();
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^Dev \(claude-sonnet-5-5\): 1 turns, 120 input, 30 output, 5 cache, \$0\.012, [\d.]+ min$/);
  assert.match(lines[1], /^Dev: 1 turns, [\d.]+ min$/);
});

// ── Step 11: landing gate, 3x transient retry, session preservation, crash worktree cleanup ──

function setCustomClaude(scriptFile) {
  mkdirSync(join(APP, "data", "bot-herdr"), { recursive: true });
  writeFileSync(join(APP, "data", "bot-herdr", "agents.json"), JSON.stringify({
    agents: [{ role: "dev", harness: "claude", model: "claude-sonnet-5-5", effort: "" }],
    known: [{ key: "claude", name: "claude", run: [process.execPath, scriptFile], installed: true }],
  }));
}

function makeFakeStand(logFile) {
  const stand = join(tmp, `hc-stand-${Math.random().toString(36).slice(2, 7)}.mjs`);
  writeFileSync(stand, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
  return stand;
}

test("Step 11: landing gate re-prompts a headless child once when bh report is missing", async () => {
  const T = await lib("lib/tasks.mjs");
  const task = T.newTask(PROJECT, { request: "Landing gate once", steps: ["Build"] });
  const reportFile = join(PROJECT, ".bot-herdr", "tasks", task.id, "reports", "dev-lg.md");
  mkdirSync(join(PROJECT, ".bot-herdr", "tasks", task.id, "reports"), { recursive: true });
  writeFileSync(reportFile, "## Summary\nDone.\n");
  const countFile = join(tmp, "lg1-count.txt");
  const callLog = join(tmp, "lg1-calls.jsonl");
  const script = join(tmp, "claude-lg1.mjs");
  writeFileSync(script, [
    'import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";',
    'import { spawnSync } from "node:child_process";',
    `const countFile = ${JSON.stringify(countFile)};`,
    `const callLog = ${JSON.stringify(callLog)};`,
    'const n = existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) + 1 : 1;',
    'writeFileSync(countFile, String(n));',
    'const prompt = readFileSync(0, "utf8");',
    'appendFileSync(callLog, JSON.stringify({ n, argv: process.argv.slice(2), prompt }) + "\\n");',
    'console.log(JSON.stringify({ type: "system", subtype: "init" }));',
    'if (n === 2) {',
    `  spawnSync(process.execPath, [${JSON.stringify(BH)}, "check", "--task", ${JSON.stringify(task.id)}], { cwd: ${JSON.stringify(PROJECT)}, env: process.env, encoding: "utf8" });`,
    `  spawnSync(process.execPath, [${JSON.stringify(BH)}, "report", ${JSON.stringify(task.id)}, "--step", "1", "--file", ${JSON.stringify(reportFile)}, "Completed on reprompt"], { cwd: ${JSON.stringify(PROJECT)}, env: process.env, encoding: "utf8" });`,
    '}',
    'console.log(JSON.stringify({ type: "result", subtype: "success", result: "turn " + n }));',
  ].join("\n"));
  setCustomClaude(script);
  const stand = makeFakeStand(join(tmp, "hc-lg1.log"));
  const r = spawnSync(process.execPath, [BH, "agent", "dev", "--mode", "child", "--name", "dev-lg", "--parent", "t0", "--task", task.id, "--step", "1", "--", "build it"], {
    cwd: PROJECT, input: "", encoding: "utf8", timeout: 120000,
    env: { ...process.env, BH_APP_HOME: APP, HC_TERMINAL_ID: "lg1", PATH: "", BH_HC: stand, BH_RETRY_BACKOFF_MS: "0,0,0" },
  });
  assert.equal(r.status, 0, r.stderr);
  const seen = readFileSync(callLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(seen.length, 2, "re-prompted exactly once");
  assert.equal(seen[1].argv[seen[1].argv.indexOf("--resume") + 1], seen[0].argv[seen[0].argv.indexOf("--session-id") + 1], "re-prompt resumes the same session");
  const board = T.board(PROJECT, task.id);
  assert.ok(board.some((e) => e.kind === "note" && /Landing gate: re-prompting dev-lg once/.test(e.text)), JSON.stringify(board));
  assert.ok(board.some((e) => e.kind === "done" && e.from === "dev-lg"), JSON.stringify(board));
  assert.equal(board.some((e) => e.kind === "flag"), false, "no flag when child reports on the re-prompt");
});

test("Step 11: landing gate posts a flag on second miss and checks in-progress marker without re-prompting twice", async () => {
  const T = await lib("lib/tasks.mjs");
  const { store } = await lib("lib/core.mjs");
  const task = T.newTask(PROJECT, { request: "Landing gate miss", steps: ["Build"] });
  const marker = store(PROJECT, "tasks", task.id, "check-in-progress-dev-lg2.json");
  writeFileSync(marker, JSON.stringify({ pid: process.pid, agent: "dev-lg2", cwd: PROJECT, startedAt: new Date().toISOString() }));
  const callLog = join(tmp, "lg2-calls.jsonl");
  const script = join(tmp, "claude-lg2.mjs");
  writeFileSync(script, [
    'import { appendFileSync, readFileSync } from "node:fs";',
    `const callLog = ${JSON.stringify(callLog)};`,
    'const prompt = readFileSync(0, "utf8");',
    'appendFileSync(callLog, JSON.stringify({ argv: process.argv.slice(2), prompt }) + "\\n");',
    'console.log(JSON.stringify({ type: "system", subtype: "init" }));',
    'console.log(JSON.stringify({ type: "result", subtype: "success", result: "still no report" }));',
  ].join("\n"));
  setCustomClaude(script);
  const stand = makeFakeStand(join(tmp, "hc-lg2.log"));
  try {
    const r = spawnSync(process.execPath, [BH, "agent", "dev", "--mode", "child", "--name", "dev-lg2", "--parent", "t0", "--task", task.id, "--step", "1", "--", "build it"], {
      cwd: PROJECT, input: "", encoding: "utf8", timeout: 120000,
      env: { ...process.env, BH_APP_HOME: APP, HC_TERMINAL_ID: "lg2", PATH: "", BH_HC: stand, BH_RETRY_BACKOFF_MS: "0,0,0" },
    });
    assert.equal(r.status, 0, r.stderr);
  } finally {
    rmSync(marker, { force: true });
  }
  const seen = readFileSync(callLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(seen.length, 2, "never re-prompted a second time");
  assert.match(seen[1].prompt, /bh check.*still running/);
  const board = T.board(PROJECT, task.id);
  const note = board.find((e) => e.kind === "note" && /Landing gate: re-prompting dev-lg2 once/.test(e.text));
  assert.ok(note, JSON.stringify(board));
  assert.match(note.text, /bh check is still running/);
  const flag = board.find((e) => e.kind === "flag" && e.from === "dev-lg2");
  assert.ok(flag, JSON.stringify(board));
  assert.match(flag.text, /dev-lg2 ended a second time without reporting/);

  // bh check cleans up its own check-in-progress marker when finished
  const chk = spawnSync(process.execPath, [BH, "check", "--task", task.id, "--from", "dev-chk"], {
    cwd: PROJECT, encoding: "utf8", timeout: 60000,
    env: { ...process.env, BH_APP_HOME: APP, HC_TERMINAL_ID: "", BH_AGENT: "dev-chk" },
  });
  assert.equal(chk.status, 0, chk.stderr);
  assert.equal(existsSync(store(PROJECT, "tasks", task.id, "check-in-progress-dev-chk.json")), false, "check-in-progress marker removed after bh check");
});

test("Step 11: transient failures retry up to 3x with prior actions and report unknown when exhausted", async () => {
  const { classifyFailure } = await lib("lib/failures.mjs");
  const { isTransientFailure, retryBackoffSchedule, TRANSIENT_RETRY_MAX, DEFAULT_RETRY_BACKOFF_MS } = await lib("lib/agent.mjs");
  assert.equal(TRANSIENT_RETRY_MAX, 3);
  assert.deepEqual(DEFAULT_RETRY_BACKOFF_MS, [2000, 5000, 10000]);
  assert.deepEqual(retryBackoffSchedule({ BH_RETRY_BACKOFF_MS: "0,10,20" }), [0, 10, 20]);
  for (const msg of ["socket hang up", "fetch failed", "ECONNABORTED", "ETIMEDOUT", "network error", "connection reset"]) {
    const f = classifyFailure({ harness: "claude", error: msg });
    assert.equal(f.kind, "crash", msg);
    assert.equal(isTransientFailure(f), true, msg);
  }
  assert.equal(isTransientFailure({ kind: "rate_limit", retryAfterMs: 5000 }), true);
  assert.equal(isTransientFailure({ kind: "rate_limit", retryAfterMs: 300_000 }), false);
  assert.equal(isTransientFailure({ kind: "quota", retryAfterMs: null }), false);

  const T = await lib("lib/tasks.mjs");
  const task = T.newTask(PROJECT, { request: "Transient retry", steps: ["Build"] });
  const reportFile = join(PROJECT, ".bot-herdr", "tasks", task.id, "reports", "dev-rt.md");
  mkdirSync(join(PROJECT, ".bot-herdr", "tasks", task.id, "reports"), { recursive: true });
  writeFileSync(reportFile, "## Summary\nRecovered.\n");
  const countFile = join(tmp, "rt1-count.txt");
  const callLog = join(tmp, "rt1-calls.jsonl");
  const script = join(tmp, "claude-rt1.mjs");
  writeFileSync(script, [
    'import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";',
    'import { spawnSync } from "node:child_process";',
    `const countFile = ${JSON.stringify(countFile)};`,
    `const callLog = ${JSON.stringify(callLog)};`,
    'const n = existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) + 1 : 1;',
    'writeFileSync(countFile, String(n));',
    'const prompt = readFileSync(0, "utf8");',
    'appendFileSync(callLog, JSON.stringify({ n, argv: process.argv.slice(2), prompt }) + "\\n");',
    'console.log(JSON.stringify({ type: "system", subtype: "init" }));',
    'if (n <= 2) {',
    '  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "src/retry-" + n + ".js" } }] } }));',
    '  process.stderr.write("socket hang up\\n");',
    '  process.exitCode = 2;',
    '} else {',
    `  spawnSync(process.execPath, [${JSON.stringify(BH)}, "report", ${JSON.stringify(task.id)}, "--step", "1", "--file", ${JSON.stringify(reportFile)}, "Done after retries"], { cwd: ${JSON.stringify(PROJECT)}, env: process.env, encoding: "utf8" });`,
    '  console.log(JSON.stringify({ type: "result", subtype: "success", result: "recovered on attempt 3" }));',
    '}',
  ].join("\n"));
  setCustomClaude(script);
  const stand = makeFakeStand(join(tmp, "hc-rt1.log"));
  const r = spawnSync(process.execPath, [BH, "agent", "dev", "--mode", "child", "--name", "dev-rt", "--parent", "t0", "--task", task.id, "--step", "1", "--", "do work"], {
    cwd: PROJECT, input: "", encoding: "utf8", timeout: 120000,
    env: { ...process.env, BH_APP_HOME: APP, HC_TERMINAL_ID: "rt1", PATH: "", BH_HC: stand, BH_RETRY_BACKOFF_MS: "0,0,0" },
  });
  assert.equal(r.status, 0, r.stderr);
  const attempts = readFileSync(callLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(attempts.length, 3, "2 crashes then success on attempt 3");
  assert.match(attempts[1].prompt, /Read src\/retry-1\.js/);
  assert.match(attempts[1].prompt, /bh report/);
  assert.match(attempts[2].prompt, /Read src\/retry-2\.js/);

  // Exhaust all 3 retries (4 total attempts) -> board note + parent [child-outcome] status=unknown
  const task2 = T.newTask(PROJECT, { request: "Exhaust retries", steps: ["Build"] });
  const failLog = join(tmp, "rt2-calls.jsonl");
  const failScript = join(tmp, "claude-rt2.mjs");
  writeFileSync(failScript, [
    'import { appendFileSync, readFileSync } from "node:fs";',
    `const failLog = ${JSON.stringify(failLog)};`,
    'appendFileSync(failLog, JSON.stringify({ argv: process.argv.slice(2), prompt: readFileSync(0, "utf8") }) + "\\n");',
    'process.stderr.write("ECONNRESET\\n");',
    'process.exitCode = 2;',
  ].join("\n"));
  setCustomClaude(failScript);
  const hcLog2 = join(tmp, "hc-rt2.log");
  const stand2 = makeFakeStand(hcLog2);
  const r2 = spawnSync(process.execPath, [BH, "agent", "dev", "--mode", "child", "--name", "dev-rt2", "--parent", "t8", "--task", task2.id, "--step", "1", "--", "do work"], {
    cwd: PROJECT, input: "", encoding: "utf8", timeout: 120000,
    env: { ...process.env, BH_APP_HOME: APP, HC_TERMINAL_ID: "rt2", PATH: "", BH_HC: stand2, BH_RETRY_BACKOFF_MS: "0,0,0" },
  });
  assert.equal(r2.status, 0, r2.stderr);
  const failAttempts = readFileSync(failLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(failAttempts.length, 4, "1 initial + 3 retries = 4 total attempts");
  const note2 = T.board(PROJECT, task2.id).find((e) => e.kind === "note" && /Turn failed \(unknown outcome\)/.test(e.text));
  assert.ok(note2, "board note recorded when retries exhausted");
  const sends2 = readFileSync(hcLog2, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((a) => a[0] === "send" && a[1] === "t8");
  assert.ok(sends2.some((a) => /^\[child-outcome\] dev-rt2 status=unknown:/.test(a[2])), JSON.stringify(sends2));
});

test("Step 11: first-turn session is preserved when tools ran and omitted when zero tools ran", () => {
  const withTool = join(tmp, "claude-sess-tool.mjs");
  writeFileSync(withTool, [
    'import { readFileSync } from "node:fs";',
    'readFileSync(0, "utf8");',
    'console.log(JSON.stringify({ type: "system", subtype: "init" }));',
    'console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "src/keep.js" } }] } }));',
    'process.stderr.write("fatal crash after tool\\n");',
    'process.exitCode = 2;',
  ].join("\n"));
  setCustomClaude(withTool);
  const r1 = spawnSync(process.execPath, [BH, "agent", "dev", "--", "run"], {
    cwd: PROJECT, input: "", encoding: "utf8", timeout: 120000,
    env: { ...process.env, BH_APP_HOME: APP, HC_TERMINAL_ID: "s-keep", PATH: "", BH_RETRY_BACKOFF_MS: "0,0,0" },
  });
  assert.equal(r1.status, 0, r1.stderr);
  const kept = JSON.parse(readFileSync(join(APP, "data", "bot-herdr", "sessions", "dev-s-keep.json"), "utf8"));
  assert.ok(kept.session, "session preserved when tools ran before crash");
  assert.equal(kept.sessions?.claude, kept.session);

  const noTool = join(tmp, "claude-sess-notool.mjs");
  writeFileSync(noTool, [
    'import { readFileSync } from "node:fs";',
    'readFileSync(0, "utf8");',
    'process.stderr.write("fatal crash before any tool\\n");',
    'process.exitCode = 2;',
  ].join("\n"));
  setCustomClaude(noTool);
  const r2 = spawnSync(process.execPath, [BH, "agent", "dev", "--", "run"], {
    cwd: PROJECT, input: "", encoding: "utf8", timeout: 120000,
    env: { ...process.env, BH_APP_HOME: APP, HC_TERMINAL_ID: "s-drop", PATH: "", BH_RETRY_BACKOFF_MS: "0,0,0" },
  });
  assert.equal(r2.status, 0, r2.stderr);
  const dropped = JSON.parse(readFileSync(join(APP, "data", "bot-herdr", "sessions", "dev-s-drop.json"), "utf8"));
  assert.equal(dropped.session, null, "session not saved when zero tools ran before crash");
});

test("Step 11: unchanged child worktree is dropped on crash while dirty child worktree is kept", async () => {
  const T = await lib("lib/tasks.mjs");
  const W = await lib("lib/workspace.mjs");
  const repo = mkdtempSync(join(tmp, "crash-wt-"));
  const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  assert.equal(git(repo, "init", "-q", "-b", "main").status, 0);
  writeFileSync(join(repo, "a.js"), "export const a = 1;\n");
  git(repo, "add", "-A");
  assert.equal(git(repo, "commit", "-q", "-m", "init").status, 0);

  const task = T.newTask(repo, { request: "Drop unchanged crash worktree", steps: ["Build"] });
  const wtClean = W.createChildWorktree({ task, name: "dev-clean-crash", cwd: repo, root: repo });
  const wtDirty = W.createChildWorktree({ task, name: "dev-dirty-crash", cwd: repo, root: repo });
  assert.equal(typeof wtClean, "object");
  assert.equal(typeof wtDirty, "object");
  T.updateTask(repo, task.id, (t) => {
    t.children = [
      { name: "dev-clean-crash", agent: "Dev", step: 1, state: "open", path: wtClean.path, branch: wtClean.branch, base: wtClean.base },
      { name: "dev-dirty-crash", agent: "Dev", step: 1, state: "open", path: wtDirty.path, branch: wtDirty.branch, base: wtDirty.base },
    ];
  });
  writeFileSync(join(wtDirty.path, "a.js"), "export const a = 2;\n");

  const crashScript = join(tmp, "claude-crash-wt.mjs");
  writeFileSync(crashScript, 'import { readFileSync } from "node:fs";\nreadFileSync(0, "utf8");\nprocess.stderr.write("ECONNRESET\\n");\nprocess.exitCode = 2;\n');
  setCustomClaude(crashScript);
  const stand = makeFakeStand(join(tmp, "hc-wt-crash.log"));

  // Clean worktree crashes -> dropped
  const r1 = spawnSync(process.execPath, [BH, "agent", "dev", "--mode", "child", "--name", "dev-clean-crash", "--parent", "t9", "--task", task.id, "--step", "1", "--", "work"], {
    cwd: wtClean.path, input: "", encoding: "utf8", timeout: 120000,
    env: { ...process.env, BH_APP_HOME: APP, HC_TERMINAL_ID: "wtc1", BH_HC: stand, BH_RETRY_BACKOFF_MS: "0,0,0" },
  });
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(existsSync(wtClean.path), false, "unchanged worktree removed on crash");
  const recClean = T.loadTask(repo, task.id).children.find((c) => c.name === "dev-clean-crash");
  assert.equal(recClean.state, "dropped");
  assert.equal(recClean.dropReason, "failed before changing anything");
  assert.ok(recClean.droppedAt);

  // Dirty worktree crashes -> kept
  const r2 = spawnSync(process.execPath, [BH, "agent", "dev", "--mode", "child", "--name", "dev-dirty-crash", "--parent", "t9", "--task", task.id, "--step", "1", "--", "work"], {
    cwd: wtDirty.path, input: "", encoding: "utf8", timeout: 120000,
    env: { ...process.env, BH_APP_HOME: APP, HC_TERMINAL_ID: "wtc2", BH_HC: stand, BH_RETRY_BACKOFF_MS: "0,0,0" },
  });
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(existsSync(wtDirty.path), true, "dirty worktree kept on crash");
  const recDirty = T.loadTask(repo, task.id).children.find((c) => c.name === "dev-dirty-crash");
  assert.equal(recDirty.state, "open");
});
