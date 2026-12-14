// Knowledge: `bh knowledge inbox` lists a task's report proposals that are not recorded yet, and
// `forBrief` cuts a knowledge file by whole sections instead of mid-file.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-inbox-"));
const APP = join(tmp, "app");
const PROJECT = join(tmp, "project");
mkdirSync(PROJECT, { recursive: true });
process.env.BH_APP_HOME = APP;

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));
const run = (args) => {
  const r = spawnSync(process.execPath, [BH, ...args], { cwd: PROJECT, encoding: "utf8", env: { ...process.env, BH_APP_HOME: APP, HC_TERMINAL_ID: "", PATH: "" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

const REPORT = `## Summary

Built the endpoint.

## Knowledge Proposals

- bh --data is URI-encoded
- A stale lock needs a token to release

## Verification

- node --test test/x.test.mjs — pass
`;

test("bh knowledge inbox: a task's proposals, minus those already recorded", async () => {
  const T = await lib("lib/tasks.mjs");
  const K = await lib("lib/knowledge.mjs");
  const task = T.newTask(PROJECT, { request: "Proposals", steps: ["One"] });
  T.report(PROJECT, task.id, { step: 1, summary: "Done", file: "reports/dev.md", from: "dev" });
  mkdirSync(join(PROJECT, "reports"), { recursive: true });
  writeFileSync(join(PROJECT, "reports", "dev.md"), REPORT);

  const listed = run(["knowledge", "inbox", "--task", task.id]);
  assert.equal(listed.code, 0, listed.err);
  assert.deepEqual(listed.out.trim().split("\n"), [
    "- bh --data is URI-encoded — reports/dev.md",
    "- A stale lock needs a token to release — reports/dev.md",
  ]);

  K.add(PROJECT, "dev", "bh --data is URI-encoded", "Facts", { source: "bh.mjs" });
  assert.equal(run(["knowledge", "inbox", "--task", task.id]).out.trim(), "- A stale lock needs a token to release — reports/dev.md");

  K.add(PROJECT, "dev", "A stale lock needs a token to release", "Facts", { source: "core.mjs" });
  assert.equal(run(["knowledge", "inbox", "--task", task.id]).out.trim(), "No new proposals.");
});

test("bh knowledge inbox: reads worktree reports in both directions (main->worktree and worktree->main)", async () => {
  const T = await lib("lib/tasks.mjs");
  const K = await lib("lib/knowledge.mjs");
  const repoDir = mkdtempSync(join(tmp, "wt-repo-"));
  const gitIn = (cwd, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  assert.equal(gitIn(repoDir, "init", "-q").status, 0);
  writeFileSync(join(repoDir, "index.mjs"), "export const ok = true;\n");
  gitIn(repoDir, "add", "-A");
  assert.equal(gitIn(repoDir, "commit", "-q", "-m", "init").status, 0);

  const task = T.newTask(repoDir, { request: "Worktree inbox", steps: ["One", "Two"] });
  const wtDir = join(repoDir, ".bot-herdr", "worktrees", task.id);
  mkdirSync(join(repoDir, ".bot-herdr", "worktrees"), { recursive: true });
  assert.equal(gitIn(repoDir, "worktree", "add", "-q", "-b", `wt-${task.id}`, wtDir).status, 0);
  T.updateTask(repoDir, task.id, (rec) => {
    rec.git = { mode: "worktree", branch: `wt-${task.id}`, path: wtDir };
  });

  const runIn = (cwd, args, env = {}) => {
    const r = spawnSync(process.execPath, [BH, ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, BH_APP_HOME: APP, HC_TERMINAL_ID: "", BH_AGENT: "", BH_ROLE: "", BH_PARENT: "", BH_LEAD: "", ...env },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };

  // Case A: report saved in main checkout, bh report + bh knowledge inbox invoked from worktree.
  const mainRel = `.bot-herdr/tasks/${task.id}/reports/main-side.md`;
  mkdirSync(join(repoDir, `.bot-herdr/tasks/${task.id}/reports`), { recursive: true });
  writeFileSync(join(repoDir, mainRel), [
    "## Knowledge Proposals",
    "- Store root strips worktree suffix (source: core.mjs) [2026-12-14]",
    "- Pending proposal in main checkout report",
    "",
  ].join("\n"));
  assert.equal(runIn(wtDir, ["report", task.id, "--step", "1", "--file", mainRel, "done step 1"], { BH_AGENT: "dev-wt" }).code, 0);
  assert.match(K.read(repoDir, "dev"), /Store root strips worktree suffix \(source: core\.mjs\) \[2026-12-14\]/);
  const inboxA = runIn(wtDir, ["knowledge", "inbox", "--task", task.id]);
  assert.equal(inboxA.code, 0, inboxA.err);
  assert.match(inboxA.out, /Pending proposal in main checkout report/);
  assert.doesNotMatch(inboxA.out, /Store root strips worktree suffix/);

  // Case B: report saved inside worktree, bh knowledge inbox invoked from main checkout.
  const wtRel = `.bot-herdr/tasks/${task.id}/reports/wt-side.md`;
  mkdirSync(join(wtDir, `.bot-herdr/tasks/${task.id}/reports`), { recursive: true });
  writeFileSync(join(wtDir, wtRel), [
    "## Knowledge Proposals",
    "- Pending proposal stored only in worktree",
    "",
  ].join("\n"));
  T.report(repoDir, task.id, { step: 2, summary: "Done step 2", file: wtRel, from: "dev-wt" });
  const inboxB = runIn(repoDir, ["knowledge", "inbox", "--task", task.id]);
  assert.equal(inboxB.code, 0, inboxB.err);
  assert.match(inboxB.out, /Pending proposal stored only in worktree/);
});

test("forBrief: Decisions only plus pointer, oversized Decisions cut cleanly by whole entries", async () => {
  const K = await lib("lib/knowledge.mjs");
  const root = mkdtempSync(join(tmp, "k-"));
  const facts = Array.from({ length: 20 }, (_, i) => `- fact ${i}: ${"x".repeat(40)} (source: f.mjs) [2026-12-14]`).join("\n");
  const md = `# dev: what I know about this project\n\n## Facts\n${facts}\n\n## Standards\n- Keep functions small.\n\n## Decisions\n- Choose the boring option.\n`;
  K.write(root, "dev", md);

  const brief = K.forBrief(root, "dev", 10000);
  assert.match(brief, /^## Decisions\n- Choose the boring option\./);
  assert.doesNotMatch(brief, /## Facts/);
  assert.doesNotMatch(brief, /fact 0/);
  assert.doesNotMatch(brief, /## Standards/);
  assert.doesNotMatch(brief, /Keep functions small/);
  assert.match(brief, /For project facts and standards, run `bh knowledge search <words>` or `bh knowledge dev`\.$/);

  // User notes on a Decision travel with it into the brief.
  K.note(root, "dev", "Choose the boring option.", "Keeps maintenance low.");
  const noted = K.forBrief(root, "dev", 10000);
  assert.match(noted, /> Note from the user: Keeps maintenance low\./);

  // Facts/Standards without Decisions: returns only the pointer.
  K.write(root, "qa", `# qa: what I know\n\n## Facts\n${facts}\n\n## Standards\n- Verify edge cases.\n\n## Decisions\n`);
  assert.equal(
    K.forBrief(root, "qa", 10000),
    "For project facts and standards, run `bh knowledge search <words>` or `bh knowledge qa`."
  );

  // Oversized Decisions: cut to whole entries that fit, naming Decisions, followed by pointer.
  const manyDecisions = Array.from({ length: 20 }, (_, i) => `- decision ${i}: ${"d".repeat(40)}`).join("\n");
  K.write(root, "dev", `# dev: what I know\n\n## Facts\n- hidden (source: a.mjs) [2026-12-14]\n\n## Decisions\n${manyDecisions}\n`);
  const cut = K.forBrief(root, "dev", 320);
  assert.ok(cut.length <= 320, `expected <= 320 chars, got ${cut.length}`);
  assert.match(cut, /^## Decisions\n- decision 0: /);
  assert.doesNotMatch(cut, /decision 19/);
  assert.doesNotMatch(cut, /hidden/);
  assert.match(cut, /\[… cut: Decisions; the whole file is in `bh knowledge dev`\]\n\nFor project facts and standards, run `bh knowledge search <words>` or `bh knowledge dev`\.$/);

  // Flat file with no Decisions heading: returns only the pointer, never throws.
  K.write(root, "dev", `- ${"y".repeat(300)}\n`);
  assert.equal(
    K.forBrief(root, "dev", 100),
    "For project facts and standards, run `bh knowledge search <words>` or `bh knowledge dev`."
  );
});
