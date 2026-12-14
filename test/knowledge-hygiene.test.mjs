// Step 17: Knowledge hygiene — Decisions-only briefs with search pointer, source+date gating on
// Facts, and 90-day stale-Fact flagging without deletion.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-khygiene-"));
const APP = join(tmp, "app");
mkdirSync(join(APP, "data", "bot-herdr"), { recursive: true });
process.env.BH_APP_HOME = APP;
process.env.XDG_CONFIG_HOME = join(tmp, "xdg");

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const K = await import(new URL("../mods/bot-herdr/engine/lib/knowledge.mjs", import.meta.url));
const team = await import(new URL("../mods/bot-herdr/engine/lib/team.mjs", import.meta.url));

after(() => {
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {}
});

const run = (cwd, args) => {
  const r = spawnSync(process.execPath, [BH, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, BH_APP_HOME: APP, XDG_CONFIG_HOME: join(tmp, "xdg"), HC_TERMINAL_ID: "", BH_AGENT: "", BH_ROLE: "" },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

test("team.brief excludes Facts and Standards, keeps Decisions + notes, and always includes knowledge pointer", () => {
  const root = mkdtempSync(join(tmp, "brief-"));
  const dev = { id: "dev", role: "dev", name: "Dev", harness: "claude" };

  // Empty knowledge still carries the search/read pointer.
  const emptyBrief = team.brief(dev, { mode: "child", root, parent: "t1", task: "t-20261214-abcd" });
  assert.match(emptyBrief, /Nothing recorded yet\. Propose what is worth keeping in your report\./);
  assert.match(emptyBrief, /For project facts and standards, run `bh knowledge search <words>` or `bh knowledge dev`\./);

  // Populated knowledge: Decisions (with user notes) appear, Facts/Standards/History do not.
  K.add(root, "dev", "Secret fact value 42", "Facts", { source: "engine/bh.mjs", nowDate: "2026-12-14" });
  K.add(root, "dev", "Always keep functions under 20 lines", "Standards");
  K.add(root, "dev", "Refuse Co-authored-by trailers", "Decisions");
  K.add(root, "dev", "Shipped v1", "History");
  K.note(root, "dev", "Refuse Co-authored-by trailers", "Applies to commit and ship.");

  const filledBrief = team.brief(dev, { mode: "child", root, parent: "t1", task: "t-20261214-abcd" });
  assert.match(filledBrief, /## Decisions/);
  assert.match(filledBrief, /- Refuse Co-authored-by trailers/);
  assert.match(filledBrief, /> Note from the user: Applies to commit and ship\./);
  assert.match(filledBrief, /For project facts and standards, run `bh knowledge search <words>` or `bh knowledge dev`\./);
  assert.doesNotMatch(filledBrief, /Secret fact value 42/);
  assert.doesNotMatch(filledBrief, /Always keep functions under 20 lines/);
  assert.doesNotMatch(filledBrief, /Shipped v1/);
  assert.doesNotMatch(filledBrief, /## Facts|## Standards|## History/);
});

test("bh knowledge add refuses Facts without source, accepts --source or inline source, stamps date, and allows unsourced Decisions/Standards", () => {
  const root = mkdtempSync(join(tmp, "add-"));

  // Fact without source is refused.
  const refused = run(root, ["knowledge", "add", "dev", "API runs on port 3000"]);
  assert.notEqual(refused.code, 0);
  assert.match(refused.err, /Facts require a source/);

  // Fact with --source succeeds and stamps [YYYY-MM-DD].
  const viaFlag = run(root, ["knowledge", "add", "dev", "API runs on port 3000", "--source", "src/server.mjs"]);
  assert.equal(viaFlag.code, 0, viaFlag.err);
  assert.match(viaFlag.out, /Recorded for dev\./);
  const md1 = K.read(root, "dev");
  assert.match(md1, /- API runs on port 3000 \(source: src\/server\.mjs\) \[\d{4}-\d{2}-\d{2}\]/);

  // Re-adding the same Fact (even on a different date) is idempotent.
  assert.equal(K.add(root, "dev", "API runs on port 3000", "Facts", { source: "src/server.mjs", nowDate: "2027-01-01" }).added, false);

  // Fact with inline (source: ...) succeeds and stamps [YYYY-MM-DD].
  const inline = run(root, ["knowledge", "add", "dev", "Cache TTL is 60s (source: src/cache.mjs)"]);
  assert.equal(inline.code, 0, inline.err);
  const md2 = K.read(root, "dev");
  assert.match(md2, /- Cache TTL is 60s \(source: src\/cache\.mjs\) \[\d{4}-\d{2}-\d{2}\]/);

  // Decisions and Standards do not require a source or force a date stamp.
  const dec = run(root, ["knowledge", "add", "dev", "Use SQLite for local state", "--section", "Decisions"]);
  assert.equal(dec.code, 0, dec.err);
  const std = run(root, ["knowledge", "add", "dev", "Validate all boundary inputs", "--section", "Standards"]);
  assert.equal(std.code, 0, std.err);
  const md3 = K.read(root, "dev");
  assert.match(md3, /## Decisions\n- Use SQLite for local state(?:\n|$)/);
  assert.match(md3, /## Standards\n- Validate all boundary inputs(?:\n|$)/);
});

test("K.fold with flagOlderThanDays: 90 flags >90d Facts with [stale >90d] without deleting them and leaves fresh Facts untouched", () => {
  const root = mkdtempSync(join(tmp, "fold-stale-"));
  const nowMs = Date.parse("2026-12-14T00:00:00Z");
  K.write(root, "dev", [
    "# dev: what I know about this project",
    "",
    "## Facts",
    "- Old API timeout is 5s (source: api.mjs) [2026-01-10]",
    "- Noted old fact stays flagged not deleted (source: db.mjs) [2026-02-01]",
    "- Fresh cache rule (source: cache.mjs) [2026-11-20]",
    "- Boundary fact at 90d (source: edge.mjs) [2026-09-15]",
    "",
    "## Decisions",
    "- Old decision is never flagged [2025-01-01]",
    "",
  ].join("\n"));
  K.note(root, "dev", "Noted old fact", "Check before changing.");

  const first = K.fold(root, "dev", { flagOlderThanDays: 90, nowMs });
  assert.equal(first.changed, true);
  assert.equal(first.flaggedStaleFacts, 2);
  assert.equal(first.removedEntries, 0);

  const after1 = K.read(root, "dev");
  assert.match(after1, /- Old API timeout is 5s \(source: api\.mjs\) \[2026-01-10\] \[stale >90d\]/);
  assert.match(after1, /- Noted old fact stays flagged not deleted \(source: db\.mjs\) \[2026-02-01\] \[stale >90d\]/);
  assert.match(after1, /- Fresh cache rule \(source: cache\.mjs\) \[2026-11-20\]$/m);
  assert.match(after1, /- Boundary fact at 90d \(source: edge\.mjs\) \[2026-09-15\]$/m);
  assert.match(after1, /- Old decision is never flagged \[2025-01-01\]$/m);

  // Re-running fold does not double-tag.
  const second = K.fold(root, "dev", { flagOlderThanDays: 90, nowMs });
  assert.equal(second.changed, false);
  assert.equal(second.flaggedStaleFacts, 0);
});

test("K.fold with custom flagOlderThanDays: 30 stamps [stale >30d] and does not flag fresh facts mentioning old dates", () => {
  const root = mkdtempSync(join(tmp, "fold-custom-stale-"));
  const nowMs = Date.parse("2026-12-14T00:00:00Z");
  K.write(root, "dev", [
    "# dev: what I know about this project",
    "",
    "## Facts",
    "- Fact older than 30d (source: old.mjs) [2026-10-01]",
    "- Incident from 2020-01-01 fixed by retry queue (source: queue.mjs) [2026-12-10]",
    "- Historical 2020-01-01 note re-verified 2026-12-01 (source: check.mjs)",
    "- Already tagged fact (source: legacy.mjs) [2025-01-01] [stale >90d]",
    "",
  ].join("\n"));

  const first = K.fold(root, "dev", { flagOlderThanDays: 30, nowMs });
  assert.equal(first.changed, true);
  assert.equal(first.flaggedStaleFacts, 1);
  assert.equal(first.removedEntries, 0);

  const md = K.read(root, "dev");
  assert.match(md, /- Fact older than 30d \(source: old\.mjs\) \[2026-10-01\] \[stale >30d\]$/m);
  assert.match(md, /- Incident from 2020-01-01 fixed by retry queue \(source: queue\.mjs\) \[2026-12-10\]$/m);
  assert.match(md, /- Historical 2020-01-01 note re-verified 2026-12-01 \(source: check\.mjs\)$/m);
  assert.match(md, /- Already tagged fact \(source: legacy\.mjs\) \[2025-01-01\] \[stale >90d\]$/m);

  // Re-running with same or different threshold skips already-tagged bullets.
  assert.equal(K.fold(root, "dev", { flagOlderThanDays: 30, nowMs }).flaggedStaleFacts, 0);
  assert.equal(K.fold(root, "dev", { flagOlderThanDays: 90, nowMs }).flaggedStaleFacts, 0);

  // normalizeEntryText strips arbitrary [stale >Nd] tags.
  assert.equal(K.normalizeEntryText("Fact older than 30d (source: old.mjs) [2026-10-01] [stale >30d]"), "fact older than 30d");
  assert.equal(K.normalizeEntryText("Fact [stale >30d] (source: old.mjs) [2026-10-01]"), "fact");
});
