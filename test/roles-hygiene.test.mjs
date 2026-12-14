// Step 19: Writing hygiene for agent prose: zero em dashes across role briefs,
// required formats, ask.mjs templates/outputs and the thread step timeline,
// while preserving backward-compatible parsing of legacy em-dash options.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-roles-hygiene-"));
const APP = join(tmp, "app");
const PROJECT = join(tmp, "project");
mkdirSync(join(APP, "data", "bot-herdr"), { recursive: true });
mkdirSync(PROJECT, { recursive: true });
process.env.BH_APP_HOME = APP;
process.env.XDG_CONFIG_HOME = join(tmp, "xdg");

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ROLES_DIR = join(ROOT, "mods", "bot-herdr", "engine", "roles");
const EM_DASH = "\u2014";

const ask = await import(new URL("../mods/bot-herdr/engine/lib/ask.mjs", import.meta.url));
const team = await import(new URL("../mods/bot-herdr/engine/lib/team.mjs", import.meta.url));

after(() => {
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {}
});

test("every role markdown file has zero em dashes", () => {
  const files = readdirSync(ROLES_DIR).filter((f) => f.endsWith(".md")).sort();
  assert.ok(files.length > 0, "expected role markdown files");
  const offenders = files.filter((f) => readFileSync(join(ROLES_DIR, f), "utf8").includes(EM_DASH));
  assert.deepEqual(offenders, [], `em dashes found in role files: ${offenders.join(", ")}`);
});

test("roles/global.md includes the Writing hygiene section and its core rules", () => {
  const text = readFileSync(join(ROLES_DIR, "global.md"), "utf8");
  const match = text.match(/## Writing hygiene\n([\s\S]*?)(\n## |\n*$)/);
  assert.ok(match, "expected ## Writing hygiene section in roles/global.md");
  const section = match[1];
  assert.match(section, /em dash/i);
  assert.match(section, /filler/i);
  assert.match(section, /restate the line before/i);
  assert.match(section, /bold lead-ins/i);
});

test("required formats in team.mjs, panel.md, reviewer.md, and ask.mjs templates have zero em dashes", () => {
  const teamSrc = readFileSync(join(ROOT, "mods", "bot-herdr", "engine", "lib", "team.mjs"), "utf8");
  const panelSrc = readFileSync(join(ROLES_DIR, "panel.md"), "utf8");
  const reviewerSrc = readFileSync(join(ROLES_DIR, "reviewer.md"), "utf8");
  assert.equal(teamSrc.includes(EM_DASH), false, "team.mjs must not contain em dashes");
  assert.equal(panelSrc.includes(EM_DASH), false, "panel.md must not contain em dashes");
  assert.equal(reviewerSrc.includes(EM_DASH), false, "reviewer.md must not contain em dashes");

  const askLines = readFileSync(join(ROOT, "mods", "bot-herdr", "engine", "lib", "ask.mjs"), "utf8").split("\n");
  const emLines = askLines
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => line.includes(EM_DASH));
  assert.equal(emLines.length, 1, "ask.mjs should only keep the single backward-compatible parser regex");
  assert.match(emLines[0].line, /text\.split\(\/\\s\+\[—–-\]\{1,2\}\\s\+\/\)/);

  const dev = { id: "dev", role: "dev", name: "Dev", harness: "claude" };
  const orch = { id: "orchestrator", role: "orchestrator", name: "Orchestrator", harness: "claude", lead: true };
  for (const text of [
    team.brief(orch, { mode: "lead", root: PROJECT, headless: true }),
    team.brief(dev, { mode: "child", root: PROJECT, parent: "t1", task: "t-20261214-abcd", step: 1, headless: true }),
    team.brief(dev, { mode: "panel", root: PROJECT, parent: "t1", plan: "p-20261214-abcd", headless: true }),
    team.brief({ id: "qa", role: "qa", name: "QA", harness: "claude" }, { mode: "review", root: PROJECT, parent: "t1", task: "t-20261214-abcd", headless: true }),
  ]) {
    assert.equal(text.includes(EM_DASH), false, "generated brief must not contain em dashes");
  }
});

test("threadpane.js step timeline separator does not use an em dash", () => {
  const src = readFileSync(join(ROOT, "mods", "bot-herdr", "threadpane.js"), "utf8");
  assert.equal(src.includes(`\`${EM_DASH} \${tail}\``), false, "step timeline separator must not use em dash");
  assert.equal(src.includes("`· ${tail}`"), true, "step timeline separator should use middle dot");
});

test("ask.parseQuestions accepts both hyphen and legacy em-dash options and outputs without em dashes", () => {
  const md = [
    "1. [DEV] Storage?",
    "   - SQLite (Recommended) - single file - local only",
    `   - Postgres ${EM_DASH} external server ${EM_DASH} shared`,
  ].join("\n");
  const parsed = ask.parseQuestions(md);
  assert.equal(parsed.questions.length, 1);
  assert.deepEqual(parsed.questions[0].options, [
    { label: "SQLite", meaning: "single file - local only", recommended: true, mockup: null },
    { label: "Postgres", meaning: "external server - shared", recommended: false, mockup: null },
  ]);

  assert.throws(
    () => ask.ask({ title: "Empty", questions: [], from: "t1" }),
    (err) => err instanceof Error && !err.message.includes(EM_DASH),
  );

  const formatted = ask.answersText({
    id: "q-1",
    title: "Storage",
    questions: parsed.questions,
    answers: [{ picks: ["SQLite"], text: "keep WAL on" }],
  });
  assert.equal(formatted.includes(EM_DASH), false, "answersText must not emit em dashes");
  assert.match(formatted, /SQLite - keep WAL on/);
});
