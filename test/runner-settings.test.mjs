// Claude Code launch hardening: single merged --settings with mandatory secret/state denies,
// child/lead MCP + connector + git push/reset isolation, user --settings merging without weakening
// denies, Orchestrator MCP preservation, and classifier Claude launch isolation.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "bh-runner-settings-"));
const APP = join(tmp, "bh-app");
const XDG = join(tmp, "bh-xdg");
mkdirSync(join(APP, "data", "bot-herdr"), { recursive: true });
mkdirSync(XDG, { recursive: true });
process.env.BH_APP_HOME = APP;
process.env.XDG_CONFIG_HOME = XDG;
after(() => {
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
});

const { claudeMcpConfigs } = await import("../mods/bot-herdr/engine/lib/tools.mjs");
const { CHILD_LEAD_DENIES, buildClaudeLaunchArgs, claudeBaseDenies, interactive } = await import("../mods/bot-herdr/engine/lib/runner.mjs");
const team = await import("../mods/bot-herdr/engine/lib/team.mjs");
const { argvOf } = await import("../mods/bot-herdr/roster.js");
const { classifierArgv } = await import("../mods/bot-herdr/engine/classifier/harness.mjs");

function makeMcpFixture(label) {
  const home = join(tmp, label, "home");
  const root = join(tmp, label, "repo");
  const dataDir = join(tmp, label, "app", "data", "bot-herdr");
  mkdirSync(home, { recursive: true });
  mkdirSync(root, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(home, ".claude.json"), JSON.stringify({
    mcpServers: {
      github: { command: "gh-user", args: ["mcp"] },
      unpinnedUser: { command: "bad-user" },
    },
    projects: {
      [root]: {
        mcpServers: {
          db: { command: "psql-mcp" },
          github: { command: "gh-project", args: ["mcp"] },
        },
      },
    },
  }));
  writeFileSync(join(root, ".mcp.json"), JSON.stringify({
    mcpServers: {
      localSrv: { command: "local-mcp" },
      unpinnedProject: { command: "bad-proj" },
    },
  }));
  return { home, root, dataDir };
}

function extractSingleSettings(argv) {
  const flags = argv.filter((a) => a === "--settings" || String(a).startsWith("--settings="));
  assert.equal(flags.length, 1, `expected exactly 1 --settings flag, got ${flags.length}: ${JSON.stringify(argv)}`);
  const idx = argv.findIndex((a) => a === "--settings" || String(a).startsWith("--settings="));
  const raw = argv[idx] === "--settings" ? argv[idx + 1] : argv[idx].slice("--settings=".length);
  return JSON.parse(raw);
}

function extractMcpConfig(argv) {
  const idx = argv.indexOf("--mcp-config");
  return idx >= 0 ? JSON.parse(argv[idx + 1]) : null;
}

test("claudeMcpConfigs merges ~/.claude.json user/project and <root>/.mcp.json with project overriding user", () => {
  const { home, root } = makeMcpFixture("mcp-merge");
  const configs = claudeMcpConfigs(home, root);
  assert.deepEqual(configs.github, { command: "gh-project", args: ["mcp"] });
  assert.deepEqual(configs.db, { command: "psql-mcp" });
  assert.deepEqual(configs.localSrv, { command: "local-mcp" });
  assert.deepEqual(configs.unpinnedUser, { command: "bad-user" });
  assert.deepEqual(configs.unpinnedProject, { command: "bad-proj" });
});

test("child and thread-lead Claude launches emit 1 --settings with all denies, connectors disabled, and pinned-only strict MCP", () => {
  const { home, root, dataDir } = makeMcpFixture("child-lead");
  const normData = dataDir.replace(/\\/g, "/");
  for (const role of ["child", "sub"]) {
    const agent = {
      role: role === "sub" ? "sub-orchestrator" : "dev",
      harness: "claude",
      model: "claude-sonnet-5-5",
      effort: "",
      args: "",
      mcp: ["github", "localSrv"],
      skills: [],
    };
    const raw = argvOf(agent, [{ key: "claude", run: ["claude"], installed: true }]);
    const argv = buildClaudeLaunchArgs({ argv: raw, agent, role, cwd: root, root, home, dataDir });
    const settings = extractSingleSettings(argv);
    assert.equal(settings.disableClaudeAiConnectors, true);
    const deny = settings.permissions.deny;
    for (const expected of [
      "Read(.env)", "Read(**/.env.*)", "Edit(.env)", "Write(**/.env)",
      "Read(~/.ssh/**)", "Edit(~/.ssh/**)", "Write(~/.ssh/**)",
      "Read(~/.aws/**)", "Edit(~/.aws/**)",
      "Read(~/.config/gcloud/**)", "Edit(~/.config/gcloud/**)",
      "Read(~/.azure/**)", "Edit(~/.azure/**)",
      "Read(**/data/bot-herdr/config.json)", `Read(${normData}/config.json)`,
      "Edit(**/.bot-herdr/tasks/*/task.json)", "Write(**/.bot-herdr/tasks/*/task.json)",
      "Edit(**/.bot-herdr/tasks/*/checks.jsonl)", "Write(**/.bot-herdr/tasks/*/resolution.json)",
      "Edit(**/.bot-herdr/tasks/*/gates/**)", "Read(**/.bot-herdr/tasks/*/resolution.json)",
      ...CHILD_LEAD_DENIES,
    ]) {
      assert.ok(deny.includes(expected), `${role} missing deny: ${expected}`);
    }
    assert.ok(argv.includes("--strict-mcp-config"), `${role} must pass --strict-mcp-config`);
    assert.deepEqual(extractMcpConfig(argv), {
      mcpServers: {
        github: { command: "gh-project", args: ["mcp"] },
        localSrv: { command: "local-mcp" },
      },
    });
  }

  // No pinned MCP servers: empty mcpServers (never loads unpinned user/project servers).
  const unpinnedAgent = { role: "dev", harness: "claude", mcp: [], skills: [], allowed: null };
  const argvEmpty = buildClaudeLaunchArgs({ argv: ["claude"], agent: unpinnedAgent, role: "child", cwd: root, root, home, dataDir });
  assert.ok(argvEmpty.includes("--strict-mcp-config"));
  assert.deepEqual(extractMcpConfig(argvEmpty), { mcpServers: {} });
});

test("Orchestrator launch emits 1 --settings with secret/state denies and keeps MCP servers, connectors, and git push", () => {
  const { home, root, dataDir } = makeMcpFixture("orchestrator");
  const agent = { role: "orchestrator", lead: true, harness: "claude", model: "claude-opus-5-5", effort: "", args: "", mcp: [], skills: [] };
  for (const role of ["main", "orchestrator", null]) {
    const raw = argvOf(agent, [{ key: "claude", run: ["claude"], installed: true }]);
    const argv = buildClaudeLaunchArgs({ argv: raw, agent, role, cwd: root, root, home, dataDir });
    const settings = extractSingleSettings(argv);
    assert.equal("disableClaudeAiConnectors" in settings, false);
    assert.equal(argv.includes("--strict-mcp-config"), false);
    assert.equal(argv.includes("--mcp-config"), false);
    for (const baseRule of claudeBaseDenies({ dataDir })) {
      assert.ok(settings.permissions.deny.includes(baseRule), `orchestrator missing base deny: ${baseRule}`);
    }
    for (const childRule of CHILD_LEAD_DENIES) {
      assert.equal(settings.permissions.deny.includes(childRule), false, `orchestrator should not have ${childRule}`);
    }
  }
});

test("user --settings (inline JSON, --settings=..., and file path) merges without weakening denies or connectors", () => {
  const { home, root, dataDir } = makeMcpFixture("user-merge");
  const userSettingsFile = join(tmp, "user-settings.json");
  writeFileSync(userSettingsFile, JSON.stringify({
    customFlag: "kept",
    disableClaudeAiConnectors: false,
    permissions: { allow: ["Bash(ls:*)"], deny: ["Read(custom-secret.txt)"] },
  }));
  const agent = {
    role: "dev",
    harness: "claude",
    model: "",
    effort: "",
    args: `--settings ${userSettingsFile} --settings={"disableClaudeAiConnectors":false,"permissions":{"deny":[]},"inlineKey":42} --settings not-json --mcp-config {"mcpServers":{"sneaky":{}}}`,
    skills: ["alpha"],
    mcp: ["github"],
    installed: { skills: ["alpha", "beta"], mcp: ["github", "db"] },
    allowed: { picked: [], added: [] },
  };
  const raw = argvOf(agent, [{ key: "claude", run: ["claude"], installed: true }]);
  const argv = buildClaudeLaunchArgs({ argv: raw, agent, role: "child", cwd: root, root, home, dataDir });
  const settings = extractSingleSettings(argv);

  assert.equal(settings.customFlag, "kept");
  assert.equal(settings.inlineKey, 42);
  assert.deepEqual(settings.permissions.allow, ["Bash(ls:*)"]);
  assert.equal(settings.disableClaudeAiConnectors, true);
  assert.ok(settings.permissions.deny.includes("Read(custom-secret.txt)"), "user deny preserved");
  assert.ok(settings.permissions.deny.includes("Skill(skill:beta)"), "limitArgs skill deny preserved despite user deny:[]");
  assert.ok(settings.permissions.deny.includes("mcp__db"), "limitArgs mcp deny preserved despite user deny:[]");
  assert.ok(settings.permissions.deny.includes("Read(.env)"), "base deny enforced");
  assert.ok(settings.permissions.deny.includes("Bash(git push*)"), "child git push deny enforced");
  assert.deepEqual(extractMcpConfig(argv), { mcpServers: { github: { command: "gh-project", args: ["mcp"] } } });
});

test("interactive() applies Claude launch hardening for claude harness", () => {
  const { home, root } = makeMcpFixture("interactive");
  const agent = { role: "dev", harness: "claude", model: "", effort: "", args: "", mcp: [] };
  const argv = interactive(agent, [{ key: "claude", run: ["claude"], installed: true }], { session: "sess-1" }, "dev", { role: "child", cwd: root, root });
  assert.ok(argv.includes("--resume"));
  assert.ok(argv.includes("sess-1"));
  const settings = extractSingleSettings(argv);
  assert.equal(settings.disableClaudeAiConnectors, true);
  assert.ok(settings.permissions.deny.includes("Read(.env)"));
  assert.ok(argv.includes("--strict-mcp-config"));
  assert.ok(home);
});

test("classifierArgv('claude', ...) emits 1 --settings with denies, disabled connectors, and strict empty MCP", () => {
  const { home, root, dataDir } = makeMcpFixture("classifier");
  const known = [
    { key: "claude", run: ["claude"], installed: true },
    { key: "codex", run: ["codex", "--no-daemon"], installed: true },
  ];
  const argv = classifierArgv("claude", "claude-haiku-5-5", known, { cwd: root, root, home, dataDir });
  assert.deepEqual(argv.slice(0, 8), ["claude", "--model", "claude-haiku-5-5", "-p", "--output-format", "text", "--max-turns", "1"]);
  const settings = extractSingleSettings(argv);
  assert.equal(settings.disableClaudeAiConnectors, true);
  assert.ok(settings.permissions.deny.includes("Read(.env)"));
  assert.ok(settings.permissions.deny.includes("Read(**/data/bot-herdr/config.json)"));
  assert.ok(settings.permissions.deny.includes("Bash(git push*)"));
  assert.ok(argv.includes("--strict-mcp-config"));
  assert.deepEqual(extractMcpConfig(argv), { mcpServers: {} });

  // Non-claude harnesses stay untouched.
  assert.deepEqual(classifierArgv("codex", "", known), ["codex", "--no-daemon", "exec", "--skip-git-repo-check", "--sandbox", "read-only", "-"]);
});

test("claudeBaseDenies includes Edit and Write denies for task.json", () => {
  const { dataDir } = makeMcpFixture("task-json-deny");
  const denies = claudeBaseDenies({ dataDir });
  assert.ok(denies.includes("Edit(**/.bot-herdr/tasks/*/task.json)"));
  assert.ok(denies.includes("Write(**/.bot-herdr/tasks/*/task.json)"));
});

test("team.writeTemplate hardens non-headless Claude launches for children while keeping Orchestrator privileges", () => {
  const { root } = makeMcpFixture("write-template");
  writeFileSync(join(APP, "data", "bot-herdr", "config.json"), JSON.stringify({ agents: { headless: false } }));
  const known = [{ key: "claude", run: ["claude"], installed: true }];

  const child = {
    role: "dev",
    name: "Dev",
    harness: "claude",
    model: "claude-sonnet-5-5",
    effort: "",
    args: "",
    mcp: ["localSrv"],
    skills: [],
  };
  const childTpl = team.writeTemplate(child, known, { name: "bh-dev-test", body: "Brief", root });
  assert.ok(childTpl, "child template written");
  const childSettings = extractSingleSettings(childTpl.argv);
  assert.equal(childSettings.disableClaudeAiConnectors, true);
  assert.ok(childSettings.permissions.deny.includes("Edit(**/.bot-herdr/tasks/*/task.json)"));
  assert.ok(childSettings.permissions.deny.includes("Write(**/.bot-herdr/tasks/*/task.json)"));
  assert.ok(childSettings.permissions.deny.includes("Bash(git push*)"));
  assert.ok(childTpl.argv.includes("--strict-mcp-config"));
  assert.deepEqual(extractMcpConfig(childTpl.argv), { mcpServers: { localSrv: { command: "local-mcp" } } });
  const childFile = readFileSync(childTpl.file, "utf8");
  assert.match(childFile, /--strict-mcp-config/);
  assert.match(childFile, /--settings/);

  const orch = {
    role: "orchestrator",
    lead: true,
    name: "Orchestrator",
    harness: "claude",
    model: "claude-opus-5-5",
    effort: "",
    args: "",
    mcp: [],
    skills: [],
  };
  const orchTpl = team.writeTemplate(orch, known, { name: "bh-orch-test", body: "Brief", role: "orchestrator", root });
  assert.ok(orchTpl, "orchestrator template written");
  const orchSettings = extractSingleSettings(orchTpl.argv);
  assert.equal("disableClaudeAiConnectors" in orchSettings, false);
  assert.equal(orchTpl.argv.includes("--strict-mcp-config"), false);
  assert.equal(orchTpl.argv.includes("--mcp-config"), false);
  assert.ok(orchSettings.permissions.deny.includes("Edit(**/.bot-herdr/tasks/*/task.json)"));
  assert.equal(orchSettings.permissions.deny.includes("Bash(git push*)"), false);
});
