// What each agent knows about the project: stable facts, its standards, decisions with their
// reasons, and a short history of finished tasks. Agents propose; the Orchestrator records, so
// nothing gets in unchecked. The user can edit any file and leave a note on any entry; a note
// travels with its entry into the agent's brief.
//
// .bot-herdr/knowledge/<agent>.md, notes.json, archive/

import { existsSync } from "node:fs";
import { join } from "node:path";
import { listDir, now, readJson, readText, store, writeJson, writeText } from "./core.mjs";

export const SECTIONS = ["Facts", "Standards", "Decisions", "History"];
/** A file past this many characters is due to be rewritten shorter. */
export const LIMIT = 20000;

export const kfile = (root, agent) => store(root, "knowledge", `${agent}.md`);
const notesFile = (root) => store(root, "knowledge", "notes.json");

export function read(root, agent) {
  return readText(kfile(root, agent));
}

export function notes(root, agent = null) {
  return readJson(notesFile(root), []).filter((n) => !agent || n.agent === agent);
}

/** Every agent with a file, with its size. */
export function list(root) {
  return listDir(store(root, "knowledge"))
    .filter((d) => d.isFile() && d.name.endsWith(".md"))
    .map((d) => {
      const agent = d.name.slice(0, -3);
      const text = read(root, agent);
      return { agent, chars: text.length, entries: (text.match(/^- /gm) ?? []).length, over: text.length > LIMIT };
    });
}

function skeleton(agent) {
  return `# ${agent}: what I know about this project\n\n${SECTIONS.map((s) => `## ${s}\n`).join("\n")}`;
}

const SOURCE_TAG = /\bsource\s*:\s*\S/i;
const DATE_STAMP = /\b\d{4}-\d{2}-\d{2}\b/;

/** Whether an entry cites a source (`source: ...`). */
export const hasSource = (text) => SOURCE_TAG.test(String(text ?? ""));

/** Whether an entry carries an ISO YYYY-MM-DD date. */
export const hasDate = (text) => DATE_STAMP.test(String(text ?? ""));

/** Normalized entry text with leading bullet and trailing stale/date/source tags stripped. */
export function normalizeEntryText(text) {
  let s = String(text ?? "").trim().replace(/^-\s+/, "").trim();
  let prev = "";
  while (s !== prev) {
    prev = s;
    s = s
      .replace(/\s*\[stale\s*>\s*\d+d\]/gi, "")
      .replace(/\s*\[\d{4}-\d{2}-\d{2}\]\s*$/, "")
      .replace(/\s*\(\s*source\s*:[^)]*\)\s*$/i, "")
      .replace(/\s*\[\s*source\s*:[^\]]*\]\s*$/i, "")
      .trim();
  }
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Validates a Fact's source and stamps its ISO date. */
export function stampFact(text, { source = null, nowDate = null } = {}) {
  let entry = String(text ?? "").trim().replace(/^-\s+/, "").trim();
  const src = source == null ? "" : String(source).trim();
  if (src && !hasSource(entry)) entry = `${entry} (source: ${src})`;
  if (!hasSource(entry)) {
    throw new Error("Facts require a source (pass --source <src> or include '(source: ...)' in the entry).");
  }
  if (!hasDate(entry)) entry = `${entry} [${nowDate ?? now().slice(0, 10)}]`;
  return entry;
}

/** Adds one entry under a section (made if missing). Skips duplicates; Facts require a source and date stamp. */
export function add(root, agent, text, section = "Facts", { source = null, nowDate = null } = {}) {
  const raw = String(text ?? "").trim().replace(/^-\s+/, "").trim();
  if (!raw) throw new Error("Nothing to add.");
  const isFacts = String(section).toLowerCase() === "facts";
  const entry = isFacts ? stampFact(raw, { source, nowDate }) : raw;
  let md = read(root, agent) || skeleton(agent);
  const norm = isFacts ? normalizeEntryText(entry) : "";
  const duplicate = md.split("\n").some((l) => {
    const clean = l.replace(/^-\s+/, "").trim();
    return clean === entry || (isFacts && /^-\s+/.test(l) && norm && normalizeEntryText(clean) === norm);
  });
  if (duplicate) return { added: false, chars: md.length };
  const head = new RegExp(`^##\\s+${section}\\s*$`, "im");
  if (!head.test(md)) md = `${md.trimEnd()}\n\n## ${section}\n`;
  const lines = md.split("\n");
  const at = lines.findIndex((l) => head.test(l));
  let end = at + 1;
  while (end < lines.length && !/^##\s/.test(lines[end])) end++;
  while (end > at + 1 && !lines[end - 1].trim()) end--;
  lines.splice(end, 0, `- ${entry}`);
  md = lines.join("\n").replace(/\n{3,}/g, "\n\n");
  write(root, agent, md);
  return { added: true, chars: md.length };
}

const PROPOSAL_RULES = [
  ["Standards", /^(?:standards?\s*:\s*|\[standards?\]\s*)/i, /\s*\(\s*section\s*:\s*standards?\s*\)\s*/i],
  ["Decisions", /^(?:decisions?\s*:\s*|\[decisions?\]\s*)/i, /\s*\(\s*section\s*:\s*decisions?\s*\)\s*/i],
  ["Facts", /^(?:facts?\s*:\s*|\[facts?\]\s*)/i, /\s*\(\s*section\s*:\s*facts?\s*\)\s*/i],
];

/** Parses an explicit section prefix/marker on a Knowledge Proposals bullet (defaults to Facts). */
export function parseKnowledgeProposal(bullet) {
  const text = String(bullet ?? "").trim().replace(/^-\s+/, "").trim();
  for (const [section, prefixRe, markerRe] of PROPOSAL_RULES) {
    if (prefixRe.test(text)) return { section, text: text.replace(prefixRe, "").trim() };
    if (markerRe.test(text)) return { section, text: text.replace(markerRe, " ").replace(/\s+/g, " ").trim() };
  }
  return { section: "Facts", text };
}

function extractProposalBullets(md) {
  const lines = String(md ?? "").split(/\r?\n/);
  const start = lines.findIndex((l) => /^#{2,4}\s+Knowledge Proposals\s*$/i.test(l));
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^#{2,4}\s/.test(l));
  return (end < 0 ? rest : rest.slice(0, end))
    .filter((l) => /^-\s+/.test(l))
    .map((l) => l.replace(/^-\s+/, "").trim())
    .filter(Boolean);
}

/** Auto-records sourced+dated Fact proposals from a report; skips Standards, Decisions, and incomplete Facts. */
export function recordSourcedFacts(root, agent, reportMarkdown) {
  const recorded = [];
  const skipped = [];
  for (const bullet of extractProposalBullets(reportMarkdown)) {
    const { section, text } = parseKnowledgeProposal(bullet);
    if (!text || section !== "Facts" || !hasSource(text) || !hasDate(text)) {
      skipped.push(bullet);
      continue;
    }
    const r = add(root, agent, text, "Facts");
    if (r.added) recorded.push(text);
    else skipped.push(bullet);
  }
  return { recorded, skipped };
}

/** Replaces the whole file; the version before goes to archive/. */
export function write(root, agent, text) {
  const before = read(root, agent);
  if (before && before !== text) writeText(store(root, "knowledge", "archive", `${agent}-${now().replace(/[:.]/g, "-")}.md`), before);
  writeText(kfile(root, agent), text.endsWith("\n") ? text : `${text}\n`);
}

export function note(root, agent, entry, text) {
  const all = readJson(notesFile(root), []);
  const n = { agent, entry: String(entry).trim(), note: String(text).trim(), at: now() };
  all.push(n);
  writeJson(notesFile(root), all);
  return n;
}

/** Takes a note back: the one made at `at` for this agent. Returns whether one went. */
export function unnote(root, agent, at) {
  const all = readJson(notesFile(root), []);
  const left = all.filter((n) => !(n.agent === agent && n.at === at));
  if (left.length !== all.length) writeJson(notesFile(root), left);
  return left.length !== all.length;
}

/** The file with each note under the entry it is about, for an agent's brief. */
export function withNotes(root, agent) {
  const md = read(root, agent);
  if (!md) return "";
  const mine = notes(root, agent);
  if (!mine.length) return md;
  return md.split("\n").flatMap((line) => {
    const hits = mine.filter((n) => n.entry && line.includes(n.entry));
    return [line, ...hits.map((n) => `  > Note from the user: ${n.note}`)];
  }).join("\n");
}

/** Lines across every agent's file that hold every word asked for. */
export function search(root, words) {
  const want = String(words).toLowerCase().split(/\s+/).filter((w) => w.length > 2);
  const out = [];
  for (const { agent } of list(root)) {
    for (const line of read(root, agent).split("\n")) {
      const l = line.toLowerCase();
      if (line.startsWith("- ") && want.length && want.every((w) => l.includes(w))) out.push(`${agent}: ${line.slice(2)}`);
    }
  }
  return out;
}

// ── Folding: shortening a file without losing what the user marked ───────────────────────

/** The caps a fold works to: the hard one, the brief one, and how much History may keep. */
export const FOLD = { maxChars: 16000, briefTarget: 7500, historyCap: 4000 };

/** A bullet's text with case and spacing folded: two bullets that read the same are the same. */
const bulletKey = (line) => line.replace(/^-\s+/, "").replace(/\s+/g, " ").trim().toLowerCase();

/** A section's lines as units: a `- ` bullet with its indented continuation lines, or one other line. */
function unitsOf(lines) {
  const units = [];
  for (const line of lines) {
    const last = units.at(-1);
    if (last?.bullet && /^\s+\S/.test(line)) last.lines.push(line);
    else units.push({ bullet: line.startsWith("- "), lines: [line] });
  }
  return units;
}

const unitText = (unit) => unit.lines.join("\n");
const joinUnits = (head, units) => [head, ...units.map(unitText)].join("\n");

/** One section with exact-duplicate bullets dropped (the first copy stays, continuation lines with it). */
function dedupeSection(section) {
  const [head, ...rest] = section.split("\n");
  const units = unitsOf(rest);
  const seen = new Set();
  const kept = units.filter((unit) => {
    if (!unit.bullet) return true;
    const key = bulletKey(unit.lines.join(" "));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { section: joinUnits(head, kept), dropped: units.length - kept.length };
}

/** A section with its oldest bullets (and their continuation lines) dropped until it fits in `budget`; a bullet the user noted is never dropped. */
function trimSection(section, budget, isNoted) {
  const [head, ...rest] = section.split("\n");
  const units = unitsOf(rest);
  let dropped = 0;
  while (joinUnits(head, units).length > budget) {
    const at = units.findIndex((unit) => unit.bullet && !isNoted(unitText(unit)));
    if (at < 0) break;
    units.splice(at, 1);
    dropped++;
  }
  return { section: joinUnits(head, units), dropped };
}

const FILE_EXT = /\.(?:[cm]?[jt]sx?|py|sh|ps1|rb|go|rs|json|md|ya?ml|toml|css|html|sql)$/i;
const OBSOLETE_TAG = /\[(?:obsolete|deprecated|superseded)\]/i;

/** Concrete backticked repo-relative file paths cited inside a knowledge bullet. */
export function extractRepoPaths(text) {
  const paths = [];
  const re = /`([^`\s]+)`/g;
  for (const m of String(text ?? "").matchAll(re)) {
    let raw = m[1].replace(/:\d+(?:-\d+)?$/, "").replace(/^(\.\/)+/, "");
    if (!raw || raw.startsWith("/") || raw.startsWith("http") || raw.includes("://") || /[*?<>[\]{}$]/.test(raw)) continue;
    if (!raw.includes("/") || !FILE_EXT.test(raw)) continue;
    if (raw.startsWith("..")) continue;
    paths.push(raw);
  }
  return [...new Set(paths)];
}

/** Names of scripts currently archived under `.bot-herdr/scripts/archive/` that are no longer active. */
function archivedScriptNames(root) {
  const active = new Set(
    listDir(store(root, "scripts"))
      .filter((d) => d.isFile())
      .map((d) => d.name.replace(/\.[^.]+$/, "").toLowerCase())
  );
  const archived = new Set();
  for (const d of listDir(store(root, "scripts", "archive"))) {
    if (!d.isFile()) continue;
    const base = d.name.replace(/-\d{4}-\d{2}-\d{2}T.*$/, "").replace(/\.[^.]+$/, "").toLowerCase();
    if (base && !active.has(base)) archived.add(base);
  }
  return archived;
}

/** Whether a bullet cites only deleted repo paths or an archived/superseded script. */
function isStaleBullet(root, text, archivedScripts, hasGit) {
  if (OBSOLETE_TAG.test(text)) return true;
  if (archivedScripts.size) {
    for (const m of String(text).matchAll(/\bbh\s+scripts?\s+run\s+([a-z0-9_-]+)/gi)) {
      if (archivedScripts.has(m[1].toLowerCase())) return true;
    }
    for (const m of String(text).matchAll(/\.bot-herdr\/scripts\/([a-z0-9_-]+)\.[a-z0-9]+/gi)) {
      if (archivedScripts.has(m[1].toLowerCase())) return true;
    }
  }
  const cited = extractRepoPaths(text);
  if (!cited.length) return false;
  // Only prune dead repo paths when either this is a real git repo or the cited top-level dir exists.
  const checkable = cited.filter((p) => hasGit || p.startsWith(".bot-herdr/scripts/") || existsSync(join(root, p.split("/")[0])));
  if (!checkable.length) return false;
  return checkable.every((p) => !existsSync(join(root, p)));
}

/** Drops stale (dead-path, obsolete-tagged, or archived-script) bullets while preserving user-noted ones. */
function pruneStaleSection(root, section, isNoted, archivedScripts, hasGit) {
  const [head, ...rest] = section.split("\n");
  const units = unitsOf(rest);
  const kept = units.filter((unit) => {
    if (!unit.bullet) return true;
    const txt = unitText(unit);
    if (isNoted(txt)) return true;
    return !isStaleBullet(root, txt, archivedScripts, hasGit);
  });
  return { section: joinUnits(head, kept), dropped: units.length - kept.length };
}

const ISO_DATE_GLOBAL = /\b(\d{4}-\d{2}-\d{2})\b/g;
const TRAILING_DATE_STAMP = /\[(\d{4}-\d{2}-\d{2})\]\s*$/;
const STALE_FACT_TAG = /\[stale\s*>\s*\d+d\]/i;

function bulletDateMs(unit) {
  const txt = unitText(unit);
  const stamped = TRAILING_DATE_STAMP.exec(unit.lines[0]) ?? TRAILING_DATE_STAMP.exec(txt);
  if (stamped) {
    const ms = Date.parse(`${stamped[1]}T00:00:00Z`);
    if (!Number.isNaN(ms)) return ms;
  }
  const dates = [...txt.matchAll(ISO_DATE_GLOBAL)]
    .map((m) => Date.parse(`${m[1]}T00:00:00Z`))
    .filter((ms) => !Number.isNaN(ms));
  return dates.length ? Math.max(...dates) : null;
}

/** Flags Facts bullets whose date is strictly older than `flagOlderThanDays` without deleting them. */
function flagStaleFactsSection(section, flagOlderThanDays, nowMs) {
  const [head, ...rest] = section.split("\n");
  const units = unitsOf(rest);
  const cutoffMs = flagOlderThanDays * 86400000;
  let flagged = 0;
  for (const unit of units) {
    if (!unit.bullet || STALE_FACT_TAG.test(unitText(unit))) continue;
    const dateMs = bulletDateMs(unit);
    if (dateMs !== null && nowMs - dateMs > cutoffMs) {
      unit.lines[0] = `${unit.lines[0].trimEnd()} [stale >${flagOlderThanDays}d]`;
      flagged++;
    }
  }
  return { section: joinUnits(head, units), flagged };
}

/**
 * Shortens one agent's knowledge to the caps: duplicate bullets and stale dead-path/superseded
 * bullets go first, then the oldest History entries (newest kept), and the oldest Facts only when
 * the file is still over its hard cap. A bullet a user noted is never dropped: their note is an
 * instruction, not a hint. When `flagOlderThanDays > 0`, Facts older than that are tagged
 * `[stale >Nd]` without deletion. The version before is archived by `write`. `dryRun` says what it
 * would do and changes nothing.
 */
export function fold(root, agent, { maxChars = FOLD.maxChars, briefTarget = FOLD.briefTarget, dryRun = false, compactForBrief = false, pruneStale = true, extraArchivedScripts = [], flagOlderThanDays = 0, nowMs = Date.now() } = {}) {
  const before = read(root, agent);
  if (!before.trim()) return { agent, beforeChars: before.length, afterChars: before.length, removedEntries: 0, prunedStale: 0, flaggedStaleFacts: 0, archived: false, changed: false };
  const noted = notes(root, agent).map((n) => String(n.entry ?? "")).filter(Boolean);
  const isNoted = (line) => noted.some((entry) => line.includes(entry));
  const [head, raw] = sectionsOf(before);
  const archivedScripts = archivedScriptNames(root);
  for (const s of extraArchivedScripts ?? []) archivedScripts.add(String(s).toLowerCase());
  const hasGit = existsSync(join(root, ".git"));
  let removedEntries = 0;
  let prunedStale = 0;
  let flaggedStaleFacts = 0;
  const sections = raw.map((section) => {
    const folded = dedupeSection(section);
    removedEntries += folded.dropped;
    if (!pruneStale) return folded.section;
    const pruned = pruneStaleSection(root, folded.section, isNoted, archivedScripts, hasGit);
    removedEntries += pruned.dropped;
    prunedStale += pruned.dropped;
    return pruned.section;
  });
  const doc = () => [head, ...sections].filter((part) => part.trim()).join("\n").trimEnd() + "\n";
  const at = (name) => sections.findIndex((section) => sectionName(section).toLowerCase() === name.toLowerCase());
  const cut = (index, budget) => {
    const trimmed = trimSection(sections[index], budget, isNoted);
    if (!trimmed.dropped) return;
    sections[index] = trimmed.section;
    removedEntries += trimmed.dropped;
  };
  const cap = compactForBrief ? Math.min(maxChars, briefTarget) : maxChars;
  const history = at("History");
  if (history >= 0) {
    const room = Math.min(briefTarget, FOLD.historyCap, sections[history].length - Math.max(0, doc().length - cap));
    if (sections[history].length > room) cut(history, Math.max(0, room));
  }
  while (doc().length > maxChars) {
    const facts = at("Facts");
    if (facts < 0) break;
    const size = sections[facts].length;
    cut(facts, Math.max(0, size - (doc().length - maxChars)));
    if (sections[facts].length === size) break;
  }
  if (flagOlderThanDays > 0) {
    const facts = at("Facts");
    if (facts >= 0) {
      const flagged = flagStaleFactsSection(sections[facts], flagOlderThanDays, nowMs);
      sections[facts] = flagged.section;
      flaggedStaleFacts += flagged.flagged;
    }
  }
  const mutated = removedEntries > 0 || flaggedStaleFacts > 0;
  const next = mutated ? doc() : before;
  if (mutated && !dryRun) write(root, agent, next);
  return { agent, beforeChars: before.length, afterChars: next.length, removedEntries, prunedStale, flaggedStaleFacts, archived: Boolean(mutated && !dryRun && before.trim()), changed: next !== before };
}

/** Strips references to newly archived scripts across all agent knowledge files (preserving user notes). */
export function pruneDeadScriptRefs(root, scriptNames, { dryRun = false } = {}) {
  if (!scriptNames?.length) return [];
  return foldAll(root, { dryRun, pruneStale: true, extraArchivedScripts: scriptNames });
}

/** Every agent's file, folded: what `bh improve fold` runs when it is given no agent. */
export function foldAll(root, opts = {}) {
  return list(root).map((k) => fold(root, k.agent, opts));
}

/** A file split into the part before its first `## ` section and the sections themselves, in order. */
function sectionsOf(md) {
  const lines = md.split("\n");
  const at = lines.findIndex((l) => l.startsWith("## "));
  if (at < 0) return [md, []];
  return [lines.slice(0, at).join("\n"), lines.slice(at).join("\n").split(/(?=^## )/m).filter(Boolean)];
}

const sectionName = (section) => section.split("\n")[0].replace(/^##\s+/, "").trim();

/** The section cut to the last whole `- ` entry (with any indented note lines) that fits in `budget` characters. */
function entriesThatFit(section, budget) {
  const [head, ...rest] = section.split("\n");
  const kept = [head];
  for (const unit of unitsOf(rest)) {
    const candidate = [...kept, ...unit.lines].join("\n");
    if (candidate.length > budget) break;
    kept.push(...unit.lines);
  }
  return kept.join("\n").trimEnd();
}

/** What goes in a brief: only `## Decisions` (with notes, capped to `max`) plus a pointer to search/read Facts & Standards. */
export function forBrief(root, agent, max = 8000) {
  const md = withNotes(root, agent).trim();
  if (!md) return "";
  const pointer = `For project facts and standards, run \`bh knowledge search <words>\` or \`bh knowledge ${agent}\`.`;
  const [, sections] = sectionsOf(md);
  const decisions = sections.find((s) => /^decisions$/i.test(sectionName(s)))?.trim() ?? "";
  if (!decisions || !/^-\s+/m.test(decisions)) return pointer;
  const full = `${decisions}\n\n${pointer}`;
  if (full.length <= max) return full;
  const cut = `[… cut: Decisions; the whole file is in \`bh knowledge ${agent}\`]`;
  const budget = Math.max(0, max - `\n\n${cut}\n\n${pointer}`.length);
  return `${entriesThatFit(decisions, budget)}\n\n${cut}\n\n${pointer}`;
}

export { join };
