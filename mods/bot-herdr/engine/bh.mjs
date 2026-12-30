#!/usr/bin/env node
// bh: bot-herdr's tools for the agents (and for the bot-herdr chat). One command line, so every
// harness can use them: tasks and their boards, plans, knowledge, shared scripts, questions for
// the user, replies to the chat, the classifier, and starting team members.
//
//   node <app home>/mods/bot-herdr/engine/bh.mjs help

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { argvOf, effortsOf, findAgent, roleOf, roster, slug, withPrompt } from "../roster.js";
import { APP_HOME, BH, BOOLEANS, DATA, UsageError, accessOf, appendJsonl, bodyText, compactMarkerPath, ensureDir, exists, listDir, myAddress, need, now, parseArgs, projectRoot, readJson, readJsonl, readText, sh, store, withLock, writeJson, writeText } from "./lib/core.mjs";
import * as T from "./lib/tasks.mjs";
import * as P from "./lib/plans.mjs";
import * as K from "./lib/knowledge.mjs";
import * as S from "./lib/scripts.mjs";
import * as Q from "./lib/ask.mjs";
import * as L from "./lib/learn.mjs";
import * as team from "./lib/team.mjs";
import * as MX from "./lib/metrics.mjs";
import * as M from "./lib/media.mjs";
import { listHarnesses, listTools } from "./lib/tools.mjs";
import * as W from "./lib/workspace.mjs";
import * as RZ from "./lib/resilience.mjs";
import { cancelAllQuotaRetries, cancelQuotaRetry } from "./lib/quota-retry.mjs";
import * as IM from "./lib/improve.mjs";
import * as IE from "./lib/improve-eval.mjs";
import * as G from "./lib/goal.mjs";
import * as GH from "./lib/github.mjs";
import * as convo from "./lib/convo.mjs";
import * as WO from "./lib/workorder.mjs";
import { buildHandover, cleanupThreadHandovers, writeHandoverFile } from "./lib/handover.mjs";
import { scanRepoIntegrity } from "./lib/test-integrity.mjs";
import { digestLog, saveCheckLog } from "./scripts/failure_digest.mjs";
import * as SHIP from "./lib/ship.mjs";
import { parseHcAddress, probeTerminals } from "./lib/thread.mjs";
import * as WT from "./lib/workthread.mjs";
import * as SCH from "./lib/scheduler.mjs";
import * as DOC from "./lib/doctor.mjs";
import * as C from "./classifier/index.mjs";
import { fileKind } from "./classifier/qa-risk.mjs";
import { detect, tail, testCommand, testCounts, testEnv, listProjectFiles } from "./scripts/lib/common.mjs";
import { fileKey, logReply, replyText } from "./lib/agent.mjs";
import { buildClaudeLaunchArgs } from "./lib/runner.mjs";

const HELP = `bh: bot-herdr's tools. Run from the project folder. Add --json for machine-readable output.

Tasks
  bh task new "<request>" [--title T] [--track fast|full] [--plan P] [--branch|--worktree|--no-git]
                                  start a task (prints its triage, and its branch or worktree when Settings isolates tasks)
  bh task list [--all] [--summary]   bh task show [<id>] [--board]            bh task current
  bh task steps <id> "<step>" "<step>" …   (or --file plan.md: its ## Steps list)
  bh task step <id> <n> start|done|block|skip|todo [--agent A] [--note N]
  bh task status <id> active|paused|done|abandoned     bh task archive <id>   bh task delete <id>  (not while active; its worktree goes, its branch stays)
  bh task comment <id> [--step N] "<text>"  [--edit <cid> "<text>" | --delete <cid>]
  bh task resolve <id> --comment <cid> | --all-comments   mark the user's comments addressed
  bh task commit <id> -m "<message>" [--allow-outside <file>]…   (the thread's lead) commit the thread's changes on its branch,
                                  inside its merged Work Orders' write_scope, with a Thread: <id> trailer
  bh task resolve <id> --summary-file <file|->   (the thread's lead) the resolution receipt gate: steps done, a green
                                  bh check on a clean HEAD, QA PASS on HEAD when qa-risk is medium/high, a summary
                                  with ## What changed and ## How it was checked, a clean tree; then queued for bh ship
  bh task new … [--lead|--no-lead] [--since-turn N]   start the task's own lead (Sub-Orchestrator) from a kickoff handover
  bh task wake <id> [--message "<text>"]   (also bh goal wake, bh thread wake) message the thread's lead, or restart it from a handover
  bh board post <task> contract|decision|blocker|question|done|note|rejected "<text>" [--from A] [--to B] [--image <path>]… [--image-label <text>]…
  bh board read <task> [--kinds a,b] [--since N]
  bh report <task> [--step N] --file <path> [--image <path>]… [--after-image <path>] "<summary>"   record a report on the task (the board entry is the record)
  bh gate <task> --verdict PASS|CHANGES_REQUIRED [--round N] [--milestone <n>] --file <report> "<summary>"   record the QA gate's verdict
  bh inbox [--task T] [--peek]    reports addressed to me that I have not seen yet
  bh usage [--task T] [--since ISO date]   tokens, cost and minutes per agent and model
  bh metrics [--window today|7d|30d|all]   how much each agent worked: time, turns, tokens, cost, tasks, steps (JSON)

Plans
  bh plan new "<idea>"            (also makes the plan's thread: a Task in its planning stage)
  bh plan list            bh plan show <id>   (a plan answers to its id or its planning Task's)
  bh plan write <id> --file draft.md [--status grilling|ready]
  bh plan comment <id> [--line N] "<text>"  [--edit <cid> "<text>" | --delete <cid>]
  bh plan resolve <id> [--comment <cid>]
  bh plan task <id> [--as task|goal] [--max-spend USD] [--branch|--worktree] [--lead|--no-lead]
                                  start a Ready plan: its planning Task runs (or becomes a Goal) in place
  bh plan archive <id>            bh plan delete <id>
  bh plan seat <id> <seat> --off|--on   (the user leaves a panel seat out, or brings it back)

Goals (long-horizon threads in their own worktree; ids g-YYYYMMDD-xxxx)
  bh goal new "<objective>" --title T [--finite|--perpetual] [--milestone "<title> :: <done when>"]…
              [--every 30m|2h|1d | --continuous | --on git-push,test-fail,issue-new] [--max-daily-usd N]
              [--max-spend-usd N] [--max-failures N] [--no-pause-on-ambiguity] [--verify-criteria <file>]
              [--branch] [--lead|--no-lead]           (git isolation is required: no --no-git)
  bh goal list [--all] [--json]              bh goal show <id> [--json]
  bh goal milestone <id> add "<title> :: <done when>" | ready <n> --summary-file <file|-> | skip <n> --reason R
                                  ready runs the resolution gate on the milestone and queues it for bh ship
  bh goal wake <id> [--reason R] [--message M]
  bh goal checkpoint <id> --result progress|no-progress|failed|blocked --next "<hypothesis>" [--cycle <n>] [--summary-file <file|->]
                                  (the Goal's lead) ends the cycle: cycles.jsonl, a cycle handover, the
                                  failure count, sleep (or needsYou/paused); the lead exits after this turn
  bh wake run [--once]            the wake scheduler (one per machine; DATA/wake.lock)
  bh wake start                   starts the hidden bh-wake terminal unless one runs
  bh goal pause|resume|archive <id> [--reason R]   archive: lead stopped, worktree and branch gone, rollback ref kept
  bh goal status [<task>] [--json]           criteria verdicts, budget, ratchet checkpoint, next round
  bh goal verify [<task>] [--hypothesis H]   verify frozen DONE criteria, apply monotonic ratchet
  bh goal log [<task>] [--limit N] [--json]  Gap Ledger iteration history
  bh goal progress [<task>] [--sync] [--json]  the goal row: gate, elapsed, retries left, the last reason
                                  (--sync writes the task's progress.md checks table from it)
  bh goal stop|recover [<task>] [--reason R]
  bh goal propose-amend <task> --criterion ID --action edit|drop|add [--text T] --reason R
  bh goal approve-amend|reject-amend <task>  (the user's to approve or reject)

Redesign foundation (nav and Threads are real; approvals and review land with M6)
  bh ui-audit [--json] [--page P] [--theme T] [--shots DIR] [--baseline write] [--a11y FILE]
                                  the design-language audit: renders every page headless, counts
                                  the Fix table, checks all 16 themes' contrast, records the
                                  baseline (exit 0 whenever the audit ran; pass:false is a result)
  bh nav [--json]                 the nav's counts: open tasks and Goals, Goals in play, what
                                  needs you, today's spend
  bh thread list|show|peek|summary [<id>] [--kind task|goal] [--json]
                                  one task is one thread: state, agents, steps, conversation,
                                  plan, changes, and the one-line live summary (peek: output,
                                  question, reply target)
  bh thread fork <id> "<what to carry>" [--title T] [--json]
  bh thread wake <id> [--message "<text>"] [--log-user] [--json]   message the thread's live lead, or start a fresh one from a handover
  bh say <thread> "<text>" [--json]         log the user's message in a thread's conversation (prints its turn number)
  bh handover <thread> [--kind kickoff|rotation|cycle] [--source <thread>] [--since-turn N] [--next "<text>"] [--json]
                                  fork a thread into a new task carrying the given context
  bh approvals list|answer <id> once|project|deny [--json]
                                  list pending approval cards or answer one (project adds to allowlist)
  bh review diff|list|add|remove|send <task> […] [--json]
                                  view a task file diff, manage inline review comments, or send them to Dev

GitHub issues (autonomous intake, triage/decline, bundling, screenshot proof & PR delivery)
  bh issues list [--state open|closed|all] [--label L] [--repo owner/repo]  cached issues, triage & local links (no network)
  bh issues fetch [--state open|closed|all] [--label L] [--limit N] [--repo owner/repo]
  bh issues show <number> [--refresh]        fenced untrusted issue details & triage status
  bh issues triage <n> --decision accept|decline --reason R [--risk low|medium|high] [--effort s|m|l|xl] [--post-comment] [--close]
  bh issues bundle <n1> [n2 …] [--title T] [--ready] [--max-spend USD]
  bh issues screenshot [--url U | --html F | --file IMG] [--task T]
  bh issues finish <task> [--screenshot P] [--draft-pr] [--no-close] [--base B]  (opens PR for manual merge; never auto-merges)

Knowledge (one file per agent)
  bh knowledge [<agent>]          bh knowledge list       bh knowledge search "<words>"
  bh knowledge ask "<question>"   ask Scout about the project's knowledge and code
  bh knowledge add <agent> "<fact>" [--section Facts|Standards|Decisions|History] [--source <src>]
  bh knowledge note <agent> "<entry words>" "<note>"      bh knowledge write <agent> --file F
  bh knowledge inbox [--task T]   the Knowledge Proposals bullets of a task's reports that are not recorded yet

Learning (plain-English guides for the user: this repo's concepts and the decisions behind it)
  bh learn list [--json]          bh learn show <slug>          bh learn candidates [--all] [--json]
  bh learn write <slug> --file <md> --title T --summary S [--chapter decisions|architecture] [--why W]
                                  [--read-mins N] [--source kind:ref:label] [--links <json>] [--json]
  bh learn read <slug> [--unread]   bh learn delete <slug>
  bh learn html <slug> [--open]     bh learn pdf <slug> [--open]

Scripts
  bh scripts                      bh scripts show <name>        bh scripts run <name> [args…]
  bh scripts pick "<step>"        bh scripts save <file> [--name snake_case]
  bh scripts audit [--days N]     bh scripts prune [--days N] [--name X] [--dry-run]
  bh check [--base <ref>] [--no-task]   lint, typecheck and tests for what changed (--no-task: keep no receipt on a task)

Shipping (automatic in code; \`bh ship resume\` is the user's)
  bh ship <thread> [--no-push] [--no-install]   merge a resolved thread into main, check it, fast-forward main, push
  bh ship drain [--no-push] [--no-install]      drain ready items in FIFO order (respects the regret circuit breaker)
  bh ship list|status [--json]                  the ship queue, or auto-ship status and regret count
  bh ship pause [--reason "<why>"]              bh ship resume [--no-auto-ship]    bh ship reopen <thread> --reason "<why>"
  bh doctor [--role R] [--fresh] [--json]   can each agent's harness run bh and hc headless (cached 7 days)

Self-improvement (eval-gated; \`bh improve resume\` is the user's)
  bh improve analyze [--window N]            what the task telemetry says to fix, and the deterministic fix
  bh improve fold [agent] [--dry-run]        dedupe and trim knowledge under the caps (the old version is archived)
  bh improve prune [--days N] [--dry-run]    fold stale knowledge + archive stale/unused/broken project scripts
  bh improve check-diff [--base R] [--target R]   the safety invariants a change must pass
  bh improve eval [--branch R|--target R] [--current] [--set F] [--limit N]   replay fixed eval set in throwaway worktrees
  bh improve apply --branch bh/improve-X [--title T] [--no-install] [--eval] [--set F] [--replay]   gate it, merge it, install it
  bh improve verify [--id ID] [--no-rollback]      roll back when the next window's metrics regress
  bh improve rollback [ID] [--reason R]      bh improve history [--limit N]      bh improve resume

Resilience
  bh resilience status [--task T] [--json]   config, cooldowns, failovers and the task's breaker
  bh resilience save --data <json>           the fallback chain and guardrails (the user's to set)
  bh resilience reset [<harness>[:<model>]]  clear a cooldown, a harness's cooldowns, or all of them
  bh resilience pause [--task <id>]          pause a task where it stands

The user
  bh ask --file questions.md [--title T] [--plan <id>] [--thread <id>]      (or: bh ask "<question>" --option "A — meaning" --option "B")
  bh reply "<markdown>"  |  bh reply --file reply.md       your reply in the bot-herdr chat

The team
  bh team                         who is set up, with harness, model and effort
  bh spawn <agent> --name <short> [--task T --step N] [--order <file>|-] [--allow-empty-guards] [--thread T] [--skill <name>]… [--effort auto|<level>] [--panel P] [--review] [--shared] "<brief>"
      an editing worker needs a Work Order (--order; - reads stdin); read-only spawns may use --objective "<text>" --done-when "<text>"
  bh merge <name> --task <id> [--drop] [--allow-outside <file>]…   bring a child's worktree work into the task's tree (staged, uncommitted); files outside its write_scope are refused
  bh agent <agent> [--mode lead|sub|child] [--name N] [--thread T] [-- "<first message>"]   run an agent headless in this terminal
  bh classify route|triage|effort|qa-risk "<text>" [--task T]
  bh brief <agent> [--mode lead|child|panel|review]        bh sync   (write the hc templates)

Used by the bot-herdr chat and Settings (--data takes URI-encoded JSON; agents can't change these)
  bh team save --data <roster>    bh config [--data <changes>]    bh questions    bh open <file>
  bh harness add <key> --name "<Name>" --run "<command and arguments>"
  bh access [standard|full] [--allow "npm test, git commit"] [--git off|branch|worktree] [--repo-history on|off] [--ship-push on|off]   how agents run, what they may do without asking
  bh mockup <file.html> | --data <html>     bh clip     bh preview <image>…     pictures for the chat
  bh files [<path>] [--all]                 a folder's entries for the composer's file browser
  bh window open [--space <id>] [--folder <path>] [--name <name>]   open (or bring forward) a separate window on a space or folder
  bh models <harness> [--command <exe>] [--refresh]   the models that harness really offers
  bh tools <harness> [--refresh]            the skills and MCP servers that harness has installed (JSON)
  bh tools --list                           every harness, and whether its skills can be read (JSON)`;

/**
 * Settings that decide what agents may do are the user's: refused when a headless agent runs
 * bh (the agent terminal marks everything it starts with BH_AGENT), so no agent can widen its
 * own access. An agent run as its CLI asks the user before each command anyway.
 */
function personOnly(what) {
  if (process.env.BH_AGENT) throw new Error(`${what} is the user's to change, in bot-herdr's Settings. Ask them if you need it.`);
}

/** Refused for the agent roles named (BH_ROLE: main, sub, child, panel, review). */
function refuseFor(roles, what) {
  const role = process.env.BH_ROLE || "";
  if (roles.includes(role)) throw new Error(`${what} is not for a ${role} agent: its lead or Main does it.`);
}

/** Refused for an agent pinned to another thread (BH_THREAD set, not main, and not `id`). */
function refuseWrongThread(id, what) {
  const thread = process.env.BH_THREAD || "";
  if (thread && thread !== "main" && thread !== String(id)) throw new Error(`${what} ${id} is refused: you work on thread ${thread}, not ${id}.`);
}

/** Refused when a thread lead (`BH_ROLE=sub`) is no longer the thread's recorded lead. */
function refuseStaleLead(root, id, what) {
  if ((process.env.BH_ROLE || "") !== "sub") return;
  const task = T.loadTask(root, id);
  const recorded = task.lead ?? null;
  const meAddr = myAddress();
  const meName = process.env.BH_AGENT || "";
  if (recorded) {
    const recordedAddr = parseHcAddress(recorded.address);
    if (recordedAddr && meAddr && recordedAddr !== meAddr) {
      throw new Error(`${what} is refused: lead ${meAddr} is stale (recorded lead is ${recordedAddr}).`);
    }
    if (!recordedAddr && recorded.name && meName && recorded.name !== meName) {
      throw new Error(`${what} is refused: lead ${meName} is stale (recorded lead is ${recorded.name}).`);
    }
    return;
  }
  if (meAddr) throw new Error(`${what} is refused: thread ${id} has no active recorded lead.`);
}

const out = (flags, value, text) => console.log(flags.json ? JSON.stringify(value, null, 2) : typeof text === "function" ? text(value) : text ?? value);

/** Opens a file in the user's default app, without waiting for it (the chat's mockups and lesson pages). */
function openFile(file) {
  const [cmd, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", file]] : process.platform === "darwin" ? ["open", [file]] : ["xdg-open", [file]];
  spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true }).unref();
}

/** Questions with a misplaced block are not asked: the warnings say what to fix, and nothing is written. */
function refuseAsk(flags, warnings) {
  const file = typeof flags.file === "string" ? flags.file : "the questions";
  process.exitCode = 1;
  return out(flags, { asked: false, warnings }, [`Not asked: fix these in ${file} and run bh ask again:`, ...warnings].join("\n"));
}

/** What `bh ask` says: the question is asked, then how its mockups went (a failure says what the card shows). */
function askedText(q) {
  const n = q.drawn.length + q.failed.length;
  const lines = [`Asked (${q.id}, ${q.questions.length} question${q.questions.length === 1 ? "" : "s"}). The user answers in the bot-herdr chat; the answers come to you as a message. End your turn now.`];
  if (n) lines.push(`${q.drawn.length} of ${n} mockups drawn.`);
  for (const f of q.failed) lines.push(`Couldn't draw question ${f.question}, option "${f.option}": ${f.error.replace(/\.$/, "")}. The card shows "Open in browser" for it.`);
  return lines.join("\n");
}

/** `bh improve analyze`: the window's numbers, then each finding with the fix it names. */
function analyzeText(a) {
  const m = a.metrics;
  const lines = [
    `${m.tasks} tasks in the window: ${m.completedTasks} done, $${m.totalCostUsd} (avg $${m.avgCostUsd}), ${Math.round(m.avgWorkedMs / 60000)} min avg per task.`,
    `Checks: ${m.failedChecks}/${m.totalChecks} failed (${Math.round(m.checkFailRate * 100)}%). Gates: ${m.failedGateRounds}/${m.totalGateRounds} failed (${Math.round(m.qaFailRate * 100)}%). Blockers: ${m.blockerCount}.`,
  ];
  for (const f of a.findings) {
    lines.push(`\n[${f.severity}] ${f.kind} (${f.count}): ${f.summary}`, `  → ${f.recommendation}`);
    for (const line of f.evidence) lines.push(`  · ${line}`);
    const drafted = Array.isArray(f.draftedChecks) && f.draftedChecks.length ? f.draftedChecks : f.draftedCheck ? [f.draftedCheck] : [];
    for (const dc of drafted) {
      lines.push(`  ✎ Draft check [${dc.target}]: ${dc.filename}`);
      lines.push(`    Why wrong: ${dc.whyWrong}`);
      lines.push(`    Instead: ${dc.fixInstead}`);
    }
  }
  return lines.join("\n");
}

/** `bh improve fold`: what each file came to, and what went. */
const foldLine = (f) => `${f.agent}: ${f.beforeChars} → ${f.afterChars} characters, ${f.removedEntries} entr${f.removedEntries === 1 ? "y" : "ies"} folded${f.archived ? " (the version before is archived)" : ""}${f.changed ? "" : " (nothing to fold)"}`;

/** `bh improve apply`: an applied experiment, or the rejection/rollback and the pause it left. */
function improveLine(r) {
  const evalDetail = r.experiment?.evals?.evalSet?.detail || "";
  if (r.ok) {
    const parts = [r.experiment.evals?.install?.detail, evalDetail].filter(Boolean);
    return `Applied ${r.experiment.id}: ${r.experiment.title} — merged ${r.experiment.appliedCommit}${parts.length ? `; ${parts.join("; ")}` : ""}.`;
  }
  const what = r.verdict === "rollback_failed" ? "Rollback FAILED" : r.verdict === "rolled_back" ? "Rolled back" : "Rejected";
  const extra = evalDetail && !String(r.experiment.reason ?? "").includes(evalDetail) ? `\n${evalDetail}` : "";
  return `${what} ${r.experiment.id}: ${r.experiment.reason}${extra}\nSelf-improvement is paused until the user runs bh improve resume.`;
}

/** `bh improve verify`: whether the window after the experiment got worse, and what was done about it. */
function verifyLine(r) {
  if (r.ok) return `No regression in the window after ${r.id}: ${r.post.tasks} tasks, ${Math.round(r.post.checkFailRate * 100)}% checks failed, ${Math.round(r.post.qaFailRate * 100)}% gates failed (baseline ${Math.round(r.baseline.checkFailRate * 100)}% and ${Math.round(r.baseline.qaFailRate * 100)}%).`;
  const why = r.reasons.length ? r.reasons.join("; ") : "the window has too little data to judge";
  if (r.verdict === "rollback_failed") return `Rollback FAILED ${r.id}: ${r.error ?? why}. Self-improvement is paused until the user runs bh improve resume.`;
  if (r.rolledBack) return `Regressed after ${r.id}: ${why}. Rolled back to ${r.rollback.rollbackCommit}; self-improvement is paused until the user runs bh improve resume.`;
  return `Regressed after ${r.id}: ${why}. Nothing was rolled back (--no-rollback); self-improvement is paused until the user runs bh improve resume.`;
}

/** One experiment for `bh improve history`. */
const experimentLine = (e) => `${e.at}  ${e.id}  ${String(e.verdict).padEnd(11)} ${e.title ?? e.branch}${e.reason ? ` — ${e.reason.replace(/\s+/g, " ").slice(0, 140)}` : ""}`;

/**
 * `--edit <cid>` (new words) or `--delete <cid>` on one comment of a task or plan (`M` is its
 * module). Returns the comment and what to say, or null when neither flag is given.
 */
function changeOne(M, owner, flags, words) {
  if (flags.edit !== undefined) return { c: M.editComment(owner, String(flags.edit), words()), said: `Comment ${flags.edit} changed.` };
  if (flags.delete !== undefined) return { c: M.deleteComment(owner, String(flags.delete)), said: `Comment ${flags.delete} deleted.` };
  return null;
}

/** Who a command speaks for: BH_AGENT (a child says its name), else the terminal it runs in. */
const actor = () => process.env.BH_AGENT || myAddress() || null;

/** Whether `dir` is one of bot-herdr's worktrees (a task's, a child's or a ship integration), not the main checkout. */
const inWorktree = (dir) => /[\\/]\.bot-herdr[\\/]worktrees[\\/]/.test(`${dir}/`);

/**
 * Between tasks the Orchestrator's session is compacted: its agent terminal consumes this file
 * before the next message (agent.mjs). It names the project, so only that project's Orchestrator
 * takes it, and what happened, so the handoff can say it right.
 */
function compactPending(root, marker) {
  const thread = marker.thread ?? (process.env.BH_THREAD || "main");
  writeJson(compactMarkerPath(root, thread), { at: now(), project: root, ...marker });
}

/** The Work Order `--order <file>` (or `-`: stdin) gives, validated; null when none is given and none is needed. A bad or missing one exits 2 listing every problem. */
function workOrder(flags, { required }) {
  if (typeof flags.order !== "string") return required ? refuseOrder(["order: missing (an editing worker needs --order <file>, or --order - to read it from stdin)"]) : null;
  let raw;
  try {
    raw = readFileSync(flags.order === "-" ? 0 : flags.order, "utf8");
  } catch (e) {
    return refuseOrder([`order: can't read ${flags.order}: ${e.message}`]);
  }
  const v = WO.validateOrder(WO.parseOrder(raw), { allowEmptyGuards: Boolean(flags["allow-empty-guards"]) });
  return v.ok ? v.order : refuseOrder(v.errors);
}

function refuseOrder(errors) {
  console.error(["bh: Work Order refused; fix every line below and spawn again:", ...errors.map((e) => `- ${e}`)].join("\n"));
  process.exit(2);
}

/** A read-only spawn's free-text brief, with `--objective` and `--done-when` as their own sections. */
function freeBrief(flags, text) {
  const objective = typeof flags.objective === "string" ? `## Objective\n${flags.objective}` : "";
  const doneWhen = typeof flags["done-when"] === "string" ? `## Done when\n${flags["done-when"]}` : "";
  return [objective, doneWhen, text].filter(Boolean).join("\n\n");
}

/** `bh task wake` / `bh goal wake`: the same as `bh thread wake <id>`. */
async function wakeCli(root, id, flags) {
  cancelQuotaRetry(root, id);
  const { wakeThread } = await import("./lib/thread.mjs");
  const woke = wakeThread(root, id, { message: typeof flags.message === "string" ? flags.message : "", logUser: flags["log-user"] === true });
  return out(flags, woke, (x) => (x.woke ? `Started ${x.lead.name} for ${x.id} from a handover.` : `${x.lead.name} is live${x.sent ? ": message sent" : ""}.`));
}

/**
 * A new task's own lead: its kickoff handover kept at .bot-herdr/threads/<id>/kickoff.md, a
 * launch line in Main's conversation, and the Sub-Orchestrator started there from it.
 */
async function launchLead(root, task, flags, written = null) {
  const kickoff = written ?? writeKickoff(root, task, flags);
  convo.appendTurn(root, "main", { role: "system", from: "bot-herdr", text: `Started task ${task.id}: ${task.title}. Its lead takes it from here.`, tools: [], ref: task.id });
  const { startLead } = await import("./lib/thread.mjs");
  try {
    return startLead(root, task, kickoff);
  } catch (e) {
    return { error: e.message };
  }
}

/** The thread's kickoff handover (with `extra` at its end), kept at .bot-herdr/threads/<id>/kickoff.md. */
function writeKickoff(root, task, flags, extra = "") {
  const handover = buildHandover(root, { threadId: task.id, kind: "kickoff", sourceThread: "main", sinceTurn: Number(flags["since-turn"] ?? 0) || 0 });
  const kickoff = extra ? `${handover}\n\n${extra}` : handover;
  writeHandoverFile(root, task.id, "kickoff.md", kickoff);
  return kickoff;
}

/** The plan's `### Steps` as the kickoff carries them, or "" when it has none. */
function planStepsText(plan) {
  const steps = T.stepsFromMarkdown(plan.markdown);
  return steps.length ? `## Plan steps (${plan.id})\n${steps.map((s, i) => `${i + 1}. ${s}`).join("\n")}` : "";
}

/** The plan's own Task, still in its planning stage; null when it has none (an older plan). */
function planningTaskOf(root, plan) {
  if (!plan.task) return null;
  try {
    const task = T.loadTask(root, plan.task);
    return task.stage === "planning" ? task : null;
  } catch {
    return null;
  }
}

/** A Goal's record from the legacy DONE contract initGoal froze: the WorkThread defaults, one milestone. */
function plannedGoal(work, maxSpendUsd) {
  const milestones = [{ n: 1, title: WT.LEGACY_MILESTONE, status: "active", doneWhen: "", shippedAt: null }];
  return { ...WT.defaultGoal({ type: "finite", maxSpendUsd }), ...work.goal, milestones, state: "running" };
}

/**
 * `bh plan task`: the plan's planning Task (made now for an older plan without one) moves to
 * running in place, or becomes a Goal: git isolation, the plan's steps and skills. Returns { task, isolation }.
 */
function startPlanned(root, plan, draft, { flags, asMode, criteria }) {
  const acceptance = asMode === "task" ? frozenAcceptance(plan) : null;
  const thread = draft ?? WT.createThread(root, { kind: "task", stage: "planning", plan: plan.id, title: plan.title, request: plan.idea, by: myAddress() });
  if (!draft) P.savePlan(root, Object.assign(plan, { task: thread.id }));
  const work ={ ...thread, title: plan.title, base: git(root, ["rev-parse", "HEAD"]).out.trim() || thread.base || null };
  const isoFlags = asMode === "goal" && !flags.branch && !flags.worktree ? { ...flags, worktree: true } : flags;
  const isolation = work.git ? "" : isolate(root, work, isoFlags);
  if (asMode === "goal" && !work.git?.branch) throw new Error(`Goals require git isolation (worktree or branch): ${isolation || "could not create git workspace"}.`);
  if (asMode === "goal") {
    const maxSpendUsd = G.spendCeiling(flags["max-spend"] ?? plan.goal?.maxSpendUsd);
    G.initGoal(root, work, { criteria, maxSpendUsd, maxIterations: Number(flags["max-iterations"] ?? 0) });
    work.goal = plannedGoal(work, maxSpendUsd);
  }
  const github = plan.issues?.length ? { repo: plan.repo ?? null, issues: plan.issues, prUrl: null, prNumber: null, closedIssues: [], screenshot: null } : null;
  const task = T.updateTask(root, thread.id, (t) => {
    Object.assign(t, { request: `${plan.idea}\n\nThe agreed plan: bh plan show ${plan.id}`, title: plan.title, track: "planned", base: work.base, kind: asMode, mode: asMode, stage: "running", status: "active" });
    Object.assign(t, { git: work.git ?? t.git, goal: asMode === "goal" ? work.goal : null, ...(github ? { github } : {}) });
    // The plan's picks come with it; an agent the plan did not cover starts from its pins.
    t.skills = plannedSkills(plan, team.team().agents);
    T.setSteps(t, T.stepsFromMarkdown(plan.markdown));
    if (acceptance) t.acceptance = acceptance;
    return t;
  });
  return { task, isolation };
}

/** A plain task's acceptance criteria, frozen at start (a bad [command] refuses the start), else null. */
function frozenAcceptance(plan) {
  const criteria = P.criteriaFromMarkdown(plan.markdown, [], { prefer: "acceptance" });
  if (!criteria.length) return null;
  for (const c of criteria.filter((x) => x.kind === "command")) G.parseArgv(c.command);
  return { frozenAt: now(), plan: plan.id, digest: P.acceptanceDigest(criteria), criteria };
}

// ── bh goal: WorkThread Goals ────────────────────────────────────────────────────────────

const GOAL_NEW_USAGE = 'bh goal new "<objective>" --title T [--finite|--perpetual] [--milestone "<title> :: <done when>"]… [--every 30m|--continuous|--on git-push,test-fail,issue-new] [--max-daily-usd N] [--max-spend-usd N] [--max-failures N] [--no-pause-on-ambiguity] [--verify-criteria <file>] [--lead|--no-lead]';
const flagText = (flags, key) => (typeof flags[key] === "string" && flags[key].trim() ? flags[key].trim() : null);

/** The Goal object `bh goal new`'s flags ask for (validated: one type, one trigger, good milestones). */
function goalFromFlags(objective, flags) {
  if (flags.finite && flags.perpetual) throw new UsageError(`${GOAL_NEW_USAGE}\n--finite and --perpetual are one or the other.`);
  const triggers = [flags.every !== undefined, Boolean(flags.continuous), flags.on !== undefined].filter(Boolean).length;
  if (triggers > 1) throw new UsageError(`${GOAL_NEW_USAGE}\n--every, --continuous and --on are one or the other.`);
  return WT.defaultGoal({
    type: flags.perpetual ? "perpetual" : "finite",
    objective,
    milestones: (flags.milestone ?? []).map(String),
    every: flags.every === undefined ? null : String(flags.every),
    on: flags.on === undefined ? null : String(flags.on),
    maxDailyUsd: flags["max-daily-usd"],
    maxSpendUsd: flags["max-spend-usd"],
    maxFailures: flags["max-failures"],
    pauseOnAmbiguity: !flags["no-pause-on-ambiguity"],
  });
}

/** The DONE criteria `--verify-criteria <file>` names (its `### Done criteria`), or [] when none is given. */
function verifyCriteriaOf(flags) {
  const file = flagText(flags, "verify-criteria");
  if (!file) return [];
  const criteria = P.criteriaFromMarkdown(readFileSync(file, "utf8"));
  if (!criteria.length) throw new Error(`${file} has no DONE criteria: add a \`### Done criteria\` list.`);
  return criteria;
}

/** A Goal's own worktree (or branch with --branch); refuses --no-git and a folder git cannot isolate. */
function goalWorkspace(root, title, flags) {
  if (flags["no-git"]) throw new Error("Goals require git isolation: --no-git is not allowed.");
  const made = W.createWorkspace({ cwd: root, root, name: title, mode: flags.branch ? "branch" : "worktree" });
  if (typeof made === "string") throw new Error(`Goals require git isolation, and none could be made: ${made}.`);
  return made;
}

/** `bh goal new`: a g- Goal in its own worktree, its DONE contract frozen when given, its lead started when asked. */
async function goalNew(root, args, flags) {
  const objective = need(bodyText(flags, args), GOAL_NEW_USAGE);
  const title = flagText(flags, "title") ?? undefined;
  const goal = goalFromFlags(objective, flags);
  const criteria = verifyCriteriaOf(flags);
  const space = goalWorkspace(root, title ?? objective, flags);
  const thread = WT.createThread(root, { kind: "goal", title, request: objective, goal, by: myAddress() });
  const work = { ...thread, git: space, base: space.base ?? null };
  if (criteria.length) {
    G.initGoal(root, work, { criteria, maxSpendUsd: goal.limits.maxSpendUsd || G.DEFAULT_MAX_SPEND_USD });
    work.goal = { ...work.goal, ...goal, verify: { contractDigest: work.goal.contractDigest, criteria: work.goal.criteria.map((c) => c.id) } };
  }
  const task = T.updateTask(root, thread.id, (t) => Object.assign(t, { git: space, base: work.base, goal: work.goal, mode: "goal", kind: "goal", stage: work.goal.state }));
  const leadOn = Boolean(flags.lead) || (process.env.BH_ROLE === "main" && !flags["no-lead"]);
  const lead = leadOn ? await launchLead(root, task, flags, writeKickoff(root, task, flags, milestonesText(task))) : null;
  return { ...task, ...(lead && !lead.error ? { lead } : {}), ...(lead?.error ? { leadError: lead.error } : {}) };
}

/** The Goal's milestones as the kickoff carries them. */
function milestonesText(task) {
  const list = task.goal?.milestones ?? [];
  return list.length ? `## Milestones\n${list.map((m) => `M${m.n}. ${m.title} — ${m.status}${m.doneWhen ? ` (done when: ${m.doneWhen})` : ""}`).join("\n")}` : "";
}

/** A Goal by id, refused when the thread is not one. */
function loadGoal(root, id) {
  const task = T.loadTask(root, id);
  if (!WT.isGoalThread(task)) throw new Error(`${id} is not a Goal.`);
  return task;
}

/** One Goal as `bh goal list|show` gives it: the normalized record and its heartbeat. */
function goalView(task) {
  const t = WT.normalizeThread(task);
  return { id: t.id, title: t.title, status: t.status, archived: Boolean(t.archived), heartbeat: WT.heartbeatText(t), goal: t.goal, git: t.git ?? null, lead: t.lead ?? null, created: t.created, updated: t.updated };
}

const goalLine = (g) => `${g.id}  ${String(g.goal.state).padEnd(9)} ${g.goal.type.padEnd(9)} ${g.title} — ${g.heartbeat}`;

function goalShowText(g) {
  const lines = [`# ${g.title}`, `${g.id} · ${g.goal.type} · ${g.heartbeat}${g.git?.branch ? ` · ${g.git.branch}` : ""}`];
  if (g.goal.objective) lines.push(`Objective: ${g.goal.objective}`);
  lines.push(`Trigger: ${g.goal.trigger.kind}${g.goal.trigger.every ? ` every ${g.goal.trigger.every}` : ""}${g.goal.trigger.events?.length ? ` on ${g.goal.trigger.events.join(", ")}` : ""}`);
  lines.push(`Limits: $${g.goal.limits.maxDailyUsd}/day, $${g.goal.limits.maxSpendUsd} total, ${g.goal.limits.maxConsecutiveFailures} failures`);
  lines.push("", "## Milestones", ...(g.goal.milestones.length ? g.goal.milestones.map((m) => `M${m.n}. [${m.status}] ${m.title}${m.doneWhen ? ` — done when: ${m.doneWhen}` : ""}`) : ["(none yet: bh goal milestone <id> add)"]));
  return lines.join("\n");
}

/** `bh goal milestone <id> add "<title> :: <done when>" | ready <n> --summary-file <file|-> | skip <n> --reason R`. */
async function goalMilestone(root, args, flags) {
  const usage = 'bh goal milestone <id> add "<title> :: <done when>" | ready <n> --summary-file <file|-> | skip <n> --reason R';
  const [id, action, what] = [need(args[0], usage), need(args[1], usage), args.slice(2).join(" ")];
  loadGoal(root, id);
  if (action === "add") return milestoneAdd(root, id, need(what, usage));
  const n = Number(need(args[2], usage));
  if (!Number.isInteger(n) || n < 1) throw new UsageError(usage);
  if (action === "skip") return milestoneSkip(root, id, n, need(flagText(flags, "reason"), usage));
  if (action === "ready") return milestoneReady(root, id, n, flags);
  throw new UsageError(usage);
}

function ensureMilestones(t) {
  const list = WT.normalizeThread(t).goal.milestones;
  if (list !== t.goal.milestones) t.goal.milestones = list.map((m) => ({ ...m }));
  return t.goal.milestones;
}

function milestoneAdd(root, id, spec) {
  return T.updateTask(root, id, (t) => {
    const list = ensureMilestones(t);
    const m = WT.parseMilestone(spec, list.length + 1);
    if (!list.some((x) => x.status === "active" || x.status === "pending")) m.status = "active";
    t.goal.milestones = [...list, m];
    return m;
  });
}

/** The milestone `n` of a Goal record, or an error naming how many it has. */
function milestoneAt(t, n) {
  const list = WT.normalizeThread(t).goal.milestones;
  const m = list.find((x) => x.n === n);
  if (!m) throw new Error(`${t.id} has no milestone ${n}. It has ${list.length}.`);
  return m;
}

function milestoneSkip(root, id, n, reason) {
  return T.updateTask(root, id, (t) => {
    const list = ensureMilestones(t);
    const m = list.find((x) => x.n === n);
    if (!m) throw new Error(`${t.id} has no milestone ${n}. It has ${list.length}.`);
    if (m.status === "shipped" || m.status === "shipping") throw new Error(`Milestone ${n} is ${m.status}: it can't be skipped.`);
    const wasActive = m.status === "active";
    Object.assign(m, { status: "skipped", reason, skippedAt: now() });
    const next = wasActive ? list.find((x) => x.status === "pending") : null;
    if (next) next.status = "active";
    return m;
  });
}

/** `bh goal milestone <id> ready <n>`: the Phase 2 resolution gate (gate 1 on the milestone's steps); a pass queues the milestone for bh ship. */
async function milestoneReady(root, id, n, flags) {
  refuseFor(["child", "panel", "review"], "bh goal milestone ready");
  refuseWrongThread(id, "bh goal milestone ready");
  refuseStaleLead(root, id, "bh goal milestone ready");
  const task = loadGoal(root, id);
  const m = milestoneAt(task, n);
  if (m.status !== "active" && m.status !== "pending") throw new Error(`Milestone ${n} is ${m.status}: only an active milestone ships.`);
  const gates = await resolveGates(root, task, flags, { milestone: n });
  if (gates.failures.length) {
    process.exitCode = 1;
    return { resolved: false, milestone: n, failures: gates.failures };
  }
  return recordMilestone(root, task, gates, n, { noAutoShip: Boolean(flags["no-auto-ship"]) });
}

const milestoneReadyText = (x) => (x.resolved ? `Milestone ${x.milestone} of ${x.resolution.thread} is shipping: queued for automatic shipping.` : `Not ready: ${x.failures.length} gate(s) failed:\n${x.failures.map((f) => `- ${f}`).join("\n")}`);

/** `bh goal pause|resume <id>`: the Goal's state (and a legacy Goal's status) with the reason; resume clears the failure count. */
function goalPauseResume(root, id, action, flags) {
  const task = loadGoal(root, id);
  const reason = flagText(flags, "reason");
  if (task.goal?.status !== undefined) G.setGoalState(root, id, action, { reason });
  const saved = T.updateTask(root, id, (t) => {
    t.goal = { ...WT.normalizeThread(t).goal, ...t.goal };
    if (action === "pause") Object.assign(t.goal, { state: "paused", reason: reason || "paused", breaker: false, nextWakeAt: null });
    else Object.assign(t.goal, { state: "running", reason: null, breaker: false, consecutiveFailures: 0 });
    t.stage = t.goal.state;
    if (action === "pause" && t.status === "active") T.setStatus(t, "paused");
    if (action === "resume" && t.status !== "active") T.setStatus(t, "active");
    return t;
  });
  if (action === "pause") cancelQuotaRetry(root, saved.id);
  return saved;
}

/** `bh goal wake <id>`: the Goal's lead hears the message (and reason), or starts from a cycle handover. */
function goalWake(root, id, flags) {
  const task = loadGoal(root, id);
  cancelQuotaRetry(root, task.id);
  const woke = WT.wakeThread(root, task, { reason: flagText(flags, "reason") ?? "", message: typeof flags.message === "string" ? flags.message : "", handoverKind: "cycle" });
  if (WT.normalizeThread(task).goal.state === "sleeping") {
    T.updateTask(root, id, (t) => {
      Object.assign(t.goal, { state: "running", nextWakeAt: null });
      t.stage = "running";
    });
  }
  return woke;
}

const CHECKPOINT_RESULTS = ["progress", "no-progress", "failed", "blocked"];
const CHECKPOINT_USAGE = 'bh goal checkpoint <id> --result progress|no-progress|failed|blocked --next "<hypothesis>" [--cycle <n>] [--summary-file <file|->]';

/** Parses optional `--cycle <n>` for `bh goal checkpoint`, requiring a non-negative integer. */
function parseExpectedCycle(raw) {
  if (raw === undefined) return null;
  if (typeof raw === "boolean" || (typeof raw === "string" && !raw.trim())) {
    throw new UsageError("--cycle must be a non-negative integer.");
  }
  const expected = Number(raw);
  if (!Number.isInteger(expected) || expected < 0) {
    throw new UsageError("--cycle must be a non-negative integer.");
  }
  return expected;
}

/**
 * `bh goal checkpoint <id>`: the Goal's lead ends a cycle safely. It never kills a terminal: it
 * leaves stop-after-turn.json, and the lead's agent exits once its reply and usage are logged.
 */
function goalCheckpoint(root, id, flags) {
  refuseFor(["child", "panel", "review"], "bh goal checkpoint");
  refuseWrongThread(id, "bh goal checkpoint");
  refuseStaleLead(root, id, "bh goal checkpoint");
  const result = need(flagText(flags, "result"), CHECKPOINT_USAGE);
  if (!CHECKPOINT_RESULTS.includes(result)) throw new UsageError(CHECKPOINT_USAGE);
  const next = need(flagText(flags, "next"), CHECKPOINT_USAGE);
  const expectedCycle = parseExpectedCycle(flags.cycle);
  const summary = readSummary(flags);
  if (summary.error) throw new Error(`--summary-file: ${summary.error}`);
  loadGoal(root, id);
  return G.withGoalClaim(root, id, () => recordCheckpoint(root, id, { result, next, summary: summary.text.trim(), expectedCycle }));
}

/** The Goal after a cycle that ended with `result`: failure count, state, why, and the next interval wake. */
function afterCycle(g, result, next, nowMs) {
  const failures = result === "progress" ? 0 : result === "blocked" ? Number(g.consecutiveFailures ?? 0) : Number(g.consecutiveFailures ?? 0) + 1;
  const max = Number(g.limits?.maxConsecutiveFailures ?? 0);
  const tripped = max > 0 && failures >= max;
  const state = tripped ? "paused" : result === "blocked" ? "needsYou" : "sleeping";
  const every = state === "sleeping" && g.trigger?.kind === "interval" ? WT.parseDurationMs(g.trigger.every) : null;
  const reason = tripped ? `${failures} failed cycles in a row` : result === "blocked" ? `blocked: ${next}` : null;
  return { consecutiveFailures: failures, state, reason, breaker: tripped, nextWakeAt: every ? new Date(nowMs + every).toISOString() : null };
}

function recordCheckpoint(root, id, { result, next, summary, expectedCycle = null }) {
  const at = now();
  const cycle = Number(WT.normalizeThread(T.loadTask(root, id)).goal.cycle ?? 0);
  if (expectedCycle !== null && expectedCycle !== cycle) {
    throw new Error(`Stale cycle: checkpoint is for cycle ${expectedCycle}, but Goal ${id} is on cycle ${cycle}.`);
  }
  const entry = { cycle, at, result, next, summary };
  appendJsonl(store(root, "tasks", id, "cycles.jsonl"), entry);
  const saved = T.updateTask(root, id, (t) => {
    const g = { ...WT.normalizeThread(t).goal, ...t.goal };
    t.goal = { ...g, lastCycle: { cycle, at, result, next }, ...afterCycle(g, result, next, Date.parse(at)) };
    t.stage = t.goal.state;
    return t;
  });
  const handover = writeHandoverFile(root, id, `handover-${cycle}.md`, buildHandover(root, { threadId: id, kind: "cycle", next }));
  writeJson(store(root, "threads", id, "stop-after-turn.json"), { at, cycle, result, by: actor() });
  const g = saved.goal;
  return { id, cycle, result, state: g.state, reason: g.reason, consecutiveFailures: g.consecutiveFailures, nextWakeAt: g.nextWakeAt, handover };
}

/**
 * After `bh answer`: a Goal held in needsYou by this question, with no other question open for it,
 * runs again and is woken. Returns { id, woke } or null; never fails the answer.
 */
function answeredGoal(root, q) {
  try {
    if (!q.thread || !WT.THREAD_ID_RE.test(q.thread)) return null;
    const task = T.loadTask(root, q.thread);
    if (!WT.isGoalThread(task) || WT.normalizeThread(task).goal.state !== "needsYou") return null;
    if (Q.openQuestions().some((x) => x.thread === q.thread && x.id !== q.id)) return null;
    T.updateTask(root, task.id, (t) => {
      t.goal = { ...WT.normalizeThread(t).goal, ...t.goal, state: "running", reason: null };
      t.stage = "running";
    });
    const woke = WT.wakeThread(root, task.id, { handoverKind: "cycle", message: "[wake] The user answered your question: continue this cycle." });
    return { id: task.id, woke: woke.woke };
  } catch (e) {
    return { id: q.thread, error: e.message };
  }
}

/** The WorkThread `bh goal` subcommands; null when `sub` is a legacy one. */
async function goalCli(root, sub, args, flags) {
  if (sub === "new") return out(flags, await goalNew(root, args, flags), (t) => [`${t.id}: ${t.title} (${t.goal.type} Goal${t.goal.milestones.length ? `, ${t.goal.milestones.length} milestone(s)` : ""})`, W.gitLine(t.git), t.lead ? `Its lead ${t.lead.name} started from .bot-herdr/threads/${t.id}/kickoff.md.` : t.leadError ? `Its lead did not start: ${t.leadError}` : ""].filter(Boolean).join("\n"));
  if (sub === "list") return out(flags, T.listTasks(root, { all: Boolean(flags.all) }).filter(WT.isGoalThread).map(goalView), (l) => l.map(goalLine).join("\n") || "No Goals yet.");
  if (sub === "show") return out(flags, goalView(loadGoal(root, need(args[0], "bh goal show <id>"))), goalShowText);
  if (sub === "milestone") return out(flags, await goalMilestone(root, args, flags), (x) => (x.resolved !== undefined ? milestoneReadyText(x) : `Milestone ${x.n} is ${x.status}: ${x.title}`));
  if (sub === "archive") return out(flags, SHIP.archiveGoal(root, loadGoal(root, need(args[0], "bh goal archive <id>")).id), (x) => `Archived ${x.archived}.${x.rollback ? ` Its work is kept at ${x.rollback}.` : ""}`);
  return null;
}

/** One wake tick as a log line: what woke, tripped, reset or failed. */
const wakeTickLine = (r) => [`${r.at}`, r.woke.length ? `woke ${r.woke.map((w) => `${w.id}#${w.cycle}`).join(", ")}` : "", r.tripped.length ? `held ${r.tripped.map((t) => `${t.id} (${t.state})`).join(", ")}` : "", r.errors.length ? `errors: ${r.errors.map((e) => e.error).join("; ")}` : ""].filter(Boolean).join(" · ");

/** One inbox line: the task and entry, whose step, who reported, and where the report is. */
const inboxLine = (e) => `${e.task} #${e.n}${e.step ? ` step ${e.step}` : ""} ${e.from ?? "someone"}: ${e.text} — ${e.file}`;

/** Who a step start is by: --agent, else the actor; a done or a block only takes --agent. */
function stepAgent(flags, task, n, to) {
  if (flags.agent) return flags.agent;
  const step = task.steps.find((s) => s.n === Number(n));
  return to === "start" && !step?.agent ? actor() : null;
}

/** `--if-updated <iso>`: refuse a task write the caller made on a copy someone else has changed since. */
const ifUpdated = (flags) => ({ ifUpdated: flags["if-updated"] ?? null });

/**
 * Settings → Git isolation (or --branch / --worktree / --no-git for this one task): gives a new
 * task its branch or worktree. Returns why it couldn't, or "".
 */
function isolate(root, task, flags) {
  const mode = flags["no-git"] ? "off" : flags.worktree ? "worktree" : flags.branch ? "branch" : accessOf().git;
  if (mode === "off") return "";
  const made = W.createWorkspace({ cwd: root, root, name: task.title, mode });
  if (typeof made === "string") return `Git isolation (${mode}) not set up: ${made}. The task works in the project folder.`;
  task.git = made;
  return "";
}

function git(root, args) {
  return sh("git", args, { cwd: root });
}

/** The task a resilience command means: --task, else the project's current one, else null. */
function guardTask(root, flags) {
  const id = flags.task ? T.loadTask(root, flags.task).id : T.currentTask(root)?.id ?? null;
  return id ? T.loadTask(root, id) : null;
}

/** `bh resilience status`: the config, what is cooling down, and where the current task stands. */
function resilienceStatus(root, flags) {
  const nowMs = Date.now();
  RZ.pruneCooldowns(nowMs);
  const config = RZ.resilienceConfig();
  const task = guardTask(root, flags);
  let state = null;
  if (task) {
    const budget = RZ.checkTaskBudget(root, task.id, config);
    state = { id: task.id, status: task.status, spendUsd: budget.spendUsd, maxTaskSpendUsd: config.guardrails.maxTaskSpendUsd, turns: budget.turns, breaker: budget.tripped ? budget.reason : null };
  }
  return { config, cooldowns: RZ.readCooldowns(nowMs), activeFailovers: RZ.readFailovers(nowMs), task: state };
}

const GOAL_HELD = ["budgetCap", "needsYou", "paused"];

/** Why a Goal's circuit breakers hold it (saved on the Goal), or "": its workers can't spawn then. */
function goalHeld(root, task) {
  if (!WT.isGoalThread(task)) return "";
  WT.maybeResetDailyBudget(root, task);
  const res = WT.checkGoalBreakers(root, task.id);
  if (!res.ok) return `Goal ${task.id} is held (${res.state}): ${res.reason}.`;
  const g = WT.normalizeThread(T.loadTask(root, task.id)).goal;
  return GOAL_HELD.includes(g.state) ? `Goal ${task.id} is ${g.state}${g.reason ? `: ${g.reason}` : ""}.` : "";
}

/** Whether any open non-worktree child record has a terminal identity worth probing via `hc ls`. */
function hasProbeableNonWorktreeChild(root) {
  const taskChildren = T.listTasks(root).flatMap((t) => t.children ?? []);
  const standalone = readJson(RZ.activeSpawnsFile(root), []);
  const all = [...taskChildren, ...(Array.isArray(standalone) ? standalone : [])];
  return all.some((c) => c && !c.branch && c.state === "open" && Boolean(c.address || c.mode));
}

/**
 * The engine's own limits on spawning: how many children may be open, how deep spawns may nest,
 * the task's budget, and git isolation in autonomous mode. Returns { ok, reason, depth }.
 */
function guardSpawn(root, taskId, config = RZ.resilienceConfig(), { readOnly = false, liveTerminalsList = null } = {}) {
  // A non-numeric or negative depth is no depth: it must never turn into NaN and slip past the limit.
  const carried = Number(process.env.BH_SPAWN_DEPTH);
  const depth = (Number.isFinite(carried) && carried >= 0 ? Math.floor(carried) : 0) + 1;
  const task = taskId ? T.loadTask(root, taskId) : null;
  // `bh resilience pause` (and the status strip's Pause) stops the work where it stands.
  if (task?.status === "paused") return { ok: false, reason: `${task.id} is paused: resume it with bh task status ${task.id} active before starting another agent.` };
  const held = goalHeld(root, task);
  if (held) return { ok: false, reason: held };
  let limits = RZ.checkSpawnLimits(root, task, config, { depth, liveTerminalsList });
  if (!limits.ok && liveTerminalsList === null && hasProbeableNonWorktreeChild(root)) {
    const probe = probeTerminals();
    if (probe.ok) limits = RZ.checkSpawnLimits(root, task, config, { depth, liveTerminalsList: probe.terminals });
  }
  if (!limits.ok) return { ok: false, reason: limits.reason };
  if (task) {
    const budget = RZ.checkTaskBudget(root, task.id, config);
    if (!budget.ok) {
      T.updateTask(root, task.id, (t) => T.setStatus(t, "paused"));
      return { ok: false, reason: `${task.id} is paused: ${budget.reason}. Raise the ceiling in Settings → Resilience (or fix the check), then bh task status ${task.id} active.` };
    }
  }
  if (!readOnly) {
    const isolation = RZ.checkAutonomousIsolation(root, config, task);
    if (!isolation.ok) return { ok: false, reason: isolation.reason };
  }
  return { ok: true, depth };
}

const sameReservation = (c, reserved) => c.name === reserved.name && c.at === reserved.at && c.state === "starting";

/** Atomically checks spawn limits and writes a `starting` reservation under `spawn.lock`. */
function reserveSpawn(root, { task, name, agentName, mode, step, writeScope, readOnly, editing }) {
  return withLock(store(root, "spawn.lock"), () => {
    const guard = guardSpawn(root, task, undefined, { readOnly });
    if (!guard.ok) throw new Error(guard.reason);
    if (editing && task) {
      const open = (T.loadTask(root, task).children ?? []).find(
        (c) => RZ.LIVE_CHILD_STATES.has(c.state) && c.agent === agentName && (Boolean(c.branch) || (c.state === "starting" && Boolean(c.editing))),
      );
      if (open) throw new Error(`${agentName} already has an open worktree ${open.name}: merge or drop it first`);
    }
    const reserved = { name, agent: agentName, mode, step, state: "starting", editing: Boolean(editing), at: now(), writeScope };
    if (task) {
      T.updateTask(root, task, (t) => {
        t.children = [...(t.children ?? []), reserved];
      });
    } else {
      const file = RZ.activeSpawnsFile(root);
      const list = readJson(file, []);
      writeJson(file, [...(Array.isArray(list) ? list : []), reserved]);
    }
    return { guard, reserved };
  });
}

/** Promotes a `starting` reservation to `open` with its worktree/address metadata. */
function promoteReservation(root, task, reserved, patch) {
  if (task) {
    T.updateTask(root, task, (t) => {
      const hit = (t.children ?? []).findLast((c) => sameReservation(c, reserved));
      if (hit) Object.assign(hit, patch);
    });
    return;
  }
  withLock(store(root, "spawn.lock"), () => {
    const file = RZ.activeSpawnsFile(root);
    const list = readJson(file, []);
    if (!Array.isArray(list)) return;
    const hit = list.findLast((c) => sameReservation(c, reserved));
    if (hit) Object.assign(hit, patch);
    writeJson(file, list);
  });
}

/** Removes a `starting` reservation after a failed spawn so no slot leaks. */
function removeReservation(root, task, reserved) {
  if (task) {
    T.updateTask(root, task, (t) => {
      const list = t.children ?? [];
      const idx = list.findLastIndex((c) => sameReservation(c, reserved));
      if (idx >= 0) list.splice(idx, 1);
      t.children = list;
    });
    return;
  }
  withLock(store(root, "spawn.lock"), () => {
    const file = RZ.activeSpawnsFile(root);
    const list = readJson(file, []);
    if (!Array.isArray(list)) return;
    const idx = list.findLastIndex((c) => sameReservation(c, reserved));
    if (idx >= 0) list.splice(idx, 1);
    writeJson(file, list);
  });
}

/** True when the reporting child is already stopped (`merged`/`dropped`/`done`) or the task is finished/archived. */
function isLateStoppedReport(root, id, from) {
  let task;
  try {
    task = T.loadTask(root, id);
  } catch {
    return false;
  }
  if (task.archived || task.status === "done" || task.status === "abandoned") return true;
  const ids = new Set([from, actor(), myAddress()].filter(Boolean));
  const matches = (task.children ?? []).filter((c) => ids.has(c.name) || (c.address && ids.has(c.address)));
  if (!matches.length) return false;
  return matches.every((c) => c.state !== "open" && c.state !== "starting");
}

/** Marks any open non-worktree child matching `from` (or `actor()`) on `task` as done. */
function completeNonWorktreeChild(root, id, from) {
  const targets = new Set([from, actor()].filter(Boolean));
  if (!targets.size) return;
  const match = (c) => !c.branch && c.state === "open" && (targets.has(c.name) || targets.has(c.address));
  if (!(T.loadTask(root, id).children ?? []).some(match)) return;
  T.updateTask(root, id, (t) => {
    for (const c of t.children ?? []) {
      if (match(c)) Object.assign(c, { state: "done", doneAt: now(), awaitingParent: true });
    }
  });
}

/**
 * Settings → Resilience → require a green check before a step is done: the task's latest
 * `bh check` failed, so the step is refused. `--force` is for a change that cannot be checked here;
 * a task where no check ever ran is never blocked.
 */
function checkBeforeDone(root, task, n, flags) {
  const config = RZ.resilienceConfig();
  if (!config.guardrails.requireCheckBeforeDone || flags.force) return "";
  const last = T.checks(root, task.id).at(-1);
  if (!last || Number(last.exit ?? 0) === 0) return "";
  if (last.outcome === "unknown" || last.timedOut) return ""; // a timed-out check is unknown, not red
  return `Step ${n} not marked done: the latest bh check failed (exit ${last.exit}). Fix it and run bh check, or pass --force when this change cannot be checked here.`;
}

/** A check script's `--json` line, its exit code and the text a person reads. */
function scriptSummary(run) {
  const last = run.out.trim().split("\n").at(-1) ?? "";
  try {
    return { code: run.code, ...JSON.parse(last) };
  } catch {
    return { code: run.code, lint: 0, typecheck: 0, tests: 0, ran: false, untested: [], report: [run.out, run.err].filter(Boolean).join("\n").trim() };
  }
}

// Measured 2026-12-13 on an 8-core ARM host: test:fast 155 s, test:slow 534 s, npm test ~700 s.
// Fast gets >= 3x its run, the full suite >= 2x, so a loaded machine never cuts a passing run short.
export const FAST_SUITE_TIMEOUT_MS = 480_000;
export const FULL_SUITE_TIMEOUT_MS = 1_500_000;

/** The project's own test command, run whole: `npm test` is not one binary, so it gets a shell. */
function runSuite(cwd, command, { timeoutMs = /test:fast/.test(command) ? FAST_SUITE_TIMEOUT_MS : FULL_SUITE_TIMEOUT_MS } = {}) {
  // The project's tests are their own run: not part of a caller's node --test, nor of its herdr session.
  const env = testEnv(process.env, { FORCE_COLOR: "0" });
  const r = spawnSync(command, { cwd, shell: true, encoding: "utf8", timeout: timeoutMs, env });
  const timedOut = Boolean(r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM" || r.signal === "SIGKILL");
  return { code: timedOut ? 124 : (r.status ?? 1), timedOut, timeoutSec: timedOut ? Math.round(timeoutMs / 1000) : null, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** The tree a check saw: HEAD's sha, its diff from HEAD, and every untracked file's path and content. */
function changeHash(cwd) {
  // bot-herdr's own store is not the project's change (bh task commit and the ship queue skip it too),
  // whether its files are tracked (diff) or not (untracked).
  const parts = [git(cwd, ["rev-parse", "HEAD"]).out.trim(), git(cwd, ["diff", "HEAD", "--binary", "--", ".", ":(exclude).bot-herdr"]).out];
  const untracked = git(cwd, ["ls-files", "--others", "--exclude-standard"]).out.split("\n").filter(Boolean);
  for (const file of untracked.filter((f) => f !== ".bot-herdr" && !f.startsWith(".bot-herdr/"))) parts.push(file, readText(join(cwd, file)));
  return createHash("sha1").update(parts.join("\n")).digest("hex");
}

/** What a task changed since it started: files, diff, and untracked paths (their content goes to qa-risk). */
function changes(root, base) {
  const from = base || "HEAD";
  const diff = git(root, ["diff", from]).out;
  const files = new Set(git(root, ["diff", "--name-only", from]).out.split("\n").filter(Boolean));
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard"]).out.split("\n").filter(Boolean);
  for (const f of untracked) files.add(f);
  return { files: [...files], diff, untracked };
}

/** Targeted runs naming more test files than this would drag slow tests in: the fast tier runs instead. */
const WIDE_FANOUT = 15;

/** The suite command a check falls back to: the whole suite with `--full`, else the fast tier when a changed file has no test or the targeted fanout is wide. */
function suiteCommand(cwd, plan, full) {
  if (full) return testCommand(cwd, detect(cwd), { tier: "full" });
  const fast = testCommand(cwd, detect(cwd), { tier: "fast" });
  if (/test:fast/.test(fast ?? "") && (plan.testCount ?? 0) > WIDE_FANOUT) return fast;
  const uncovered = (plan.untested ?? []).filter((file) => !file.startsWith(".bot-herdr/") && fileKind(file) === "code");
  return uncovered.length ? fast : "";
}

/** Which tests a check ran: the whole suite, its fast tier, or only targeted tests. */
const tierOf = (full, command) => (full ? "full" : command ? (/test:fast/.test(command) ? "fast" : "full") : "targeted");

/** A stage's result and how long it took. */
function timed(run) {
  const t0 = Date.now();
  const value = run();
  return [value, Date.now() - t0];
}

/** Runs project-specific checks in `<cwd>/.bot-herdr/checks/` without leaking outside `cwd`. */
function runProjectChecks(cwd, { timeoutMs = 60000 } = {}) {
  const t0 = Date.now();
  const dir = join(cwd, ".bot-herdr", "checks");
  const files = listDir(dir)
    .filter((d) => d.isFile() && S.RUNNERS[extname(d.name)])
    .sort((a, b) => a.name.localeCompare(b.name));
  const env = testEnv(process.env, { FORCE_COLOR: "0" });
  const checks = files.map((d) => {
    const ext = extname(d.name);
    const runner = [...S.RUNNERS[ext]];
    if (process.platform === "win32" && runner[0] === "python3") runner[0] = "python";
    const exe = runner[0] === "node" ? process.execPath : runner[0];
    const fullPath = join(dir, d.name);
    const start = Date.now();
    const r = spawnSync(exe, [...runner.slice(1), fullPath], { cwd, encoding: "utf8", timeout: timeoutMs, windowsHide: true, env });
    const timedOut = Boolean(r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM" || r.signal === "SIGKILL");
    const exit = timedOut ? 124 : r.error ? 1 : (r.status ?? 1);
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error && !timedOut ? `\n${r.error.message}` : ""}`.trim();
    return { name: d.name.slice(0, -ext.length), file: `.bot-herdr/checks/${d.name}`, exit, timedOut, ms: Date.now() - start, out };
  });
  const failed = checks.filter((c) => c.exit !== 0).length;
  const timedOut = checks.some((c) => c.timedOut);
  return { checks, ran: checks.length, failed, timedOut, timeoutSec: timedOut ? Math.round(timeoutMs / 1000) : null, totalMs: Date.now() - t0 };
}

/** Human-readable report for `.bot-herdr/checks/` results. */
function projectChecksReport(checks) {
  if (!checks?.length) return "";
  const lines = ["## Project checks (.bot-herdr/checks)"];
  for (const c of checks) {
    const state = c.timedOut ? "TIMEOUT" : c.exit === 0 ? "PASS" : `FAIL (exit ${c.exit})`;
    lines.push(`- ${c.name} (${c.file}): ${state} (${c.ms}ms)`);
    if (c.out) lines.push(c.out);
  }
  return lines.join("\n");
}

/** Which stage ran out of time, if any: { timedOut, timeoutSec }. */
function timeoutOf(lint, targeted, full, command, proj) {
  const hit = [lint, command ? null : targeted, full, proj].find((part) => part?.timedOut);
  return { timedOut: Boolean(hit), timeoutSec: hit ? (hit.timeoutSec ?? null) : null };
}

/** The check scripts' outcome: lint and typecheck what changed, then targeted tests, the fast tier when a changed file has none or the fanout is wide, or the whole suite with `full`. */
function runChecks(cwd, base, { full: wantFull = false, suiteTimeoutMs = undefined } = {}) {
  const t0 = Date.now();
  const extra = [...(base ? ["--base", base] : []), "--json"];
  const [lint, lintMs] = timed(() => scriptSummary(S.run(cwd, "check_changed", extra, { capture: true })));
  const plan = scriptSummary(S.run(cwd, "run_changed_tests", [...extra, "--dry-run"], { capture: true }));
  const command = suiteCommand(cwd, plan, wantFull);
  // Falling back runs the whole suite: the targeted command must not read as if it ran too.
  const planned = { ...plan, report: (plan.report ?? "").split("\n").filter((line) => !line.startsWith("$ ")).join("\n") };
  const targetedSec = Math.max(1, Math.round((suiteTimeoutMs ?? FAST_SUITE_TIMEOUT_MS) / 1000));
  const [targeted, targetedMs] = command ? [planned, 0] : timed(() => scriptSummary(S.run(cwd, "run_changed_tests", [...extra, "--timeout", String(targetedSec)], { capture: true })));
  const suiteMs = suiteTimeoutMs ?? (wantFull ? FULL_SUITE_TIMEOUT_MS : undefined);
  const [full, fullMs] = command ? timed(() => runSuite(cwd, command, { timeoutMs: suiteMs })) : [null, 0];
  const proj = runProjectChecks(cwd, suiteTimeoutMs ? { timeoutMs: Math.min(60000, suiteTimeoutMs) } : undefined);
  const counts = full ? testCounts(full.out) : targeted.counts ?? { total: targeted.tests ?? 0, pass: targeted.tests ?? 0, fail: 0, skipped: 0 };
  const ran = { lint: lint.lint ?? 0, typecheck: lint.typecheck ?? 0, tests: counts.total || (targeted.tests ?? 0), ...(proj.ran > 0 ? { projectChecks: proj.ran } : {}) };
  const anything = (lint.checks ?? []).length > 0 || Boolean(full) || Boolean(targeted.ran) || proj.ran > 0;
  const codes = [lint.code, full?.code, command ? undefined : targeted.code, ...proj.checks.map((c) => c.exit)].filter((code) => code !== undefined);
  const { timedOut, timeoutSec } = timeoutOf(lint, targeted, full, command, proj);
  const exit = timedOut ? 124 : !anything ? 0 : codes.some((code) => code !== 0) ? 1 : 0;
  const durations = { lintMs, targetedMs, fullMs, projectChecksMs: proj.totalMs, integrityMs: 0, totalMs: Date.now() - t0 };
  const outcome = timedOut ? "unknown" : exit === 0 ? "pass" : "fail";
  return { cwd, lint, targeted, full, projectChecks: proj.checks, command, tier: tierOf(wantFull, command), ran, counts, anything, exit, timedOut, timeoutSec, outcome, durations };
}

/** The lint and targeted-test reports, printed whole when the check is not red. */
function printCheckReports(lint, targeted) {
  console.log("## Lint and typecheck (check_changed)");
  console.log(lint.report ?? "");
  console.log("\n## Tests for what changed (run_changed_tests)");
  console.log(targeted.report ?? "");
}

/** `--suite-timeout <seconds>` or BH_CHECK_TIMEOUT_MS: a shorter cap on the test run, else the defaults. */
function suiteTimeoutOf(flags) {
  const seconds = Number(flags["suite-timeout"]);
  if (seconds > 0) return seconds * 1000;
  const ms = Number(process.env.BH_CHECK_TIMEOUT_MS);
  return ms > 0 ? ms : undefined;
}

/**
 * The same-tier ratchet: a passing fast or full check that skips more tests, or runs fewer, than
 * the task's last passing check of that tier fails. Returns why, or "".
 */
function ratchetOf(earlier, receipt) {
  const { tier, counts } = receipt;
  if (receipt.timedOut || receipt.exit !== 0 || (tier !== "fast" && tier !== "full")) return "";
  const prev = earlier.findLast((r) => r.tier === tier && r.exit === 0 && !r.timedOut && Number(r.counts?.total ?? 0) > 0);
  if (!prev) return "";
  const [skipped, before] = [Number(counts?.skipped ?? 0), Number(prev.counts?.skipped ?? 0)];
  const [total, was] = [Number(counts?.total ?? 0), Number(prev.counts?.total ?? 0)];
  if (skipped <= before && total >= was) return "";
  return `the ${tier} tier went from ${was} tests (${before} skipped) to ${total} tests (${skipped} skipped); a passing ${tier} check may not skip more or run fewer tests than the last one.`;
}

/** What ran, in one line before the verdict. */
const ranLine = (ran, full) => `Ran: ${ran.lint} lint, ${ran.typecheck} typecheck, ${ran.tests} tests (${full ? "full suite" : "targeted"})${ran.projectChecks ? `, ${ran.projectChecks} project check${ran.projectChecks === 1 ? "" : "s"}` : ""}`;

/** The verdict in its own words: what ran, how many passed, failed and skipped, and what is set up. */
function verdictLine(exit, ran, counts, lint, projectChecks = []) {
  const parts = [`${counts.pass} tests pass`];
  if (counts.fail) parts.push(`${counts.fail} failed`);
  if (counts.skipped) parts.push(`${counts.skipped} skipped`);
  const kinds = [ran.lint ? "lint" : "", ran.typecheck ? "typecheck" : ""].filter(Boolean);
  if (kinds.length) parts.push(`${kinds.join(" and ")} ${lint.code === 0 ? (kinds.length > 1 ? "pass" : "passes") : kinds.length > 1 ? "fail" : "fails"}`);
  if (projectChecks.length) {
    const bad = projectChecks.filter((c) => c.exit !== 0).length;
    parts.push(bad ? `${bad}/${projectChecks.length} project checks fail` : `${projectChecks.length} project check${projectChecks.length === 1 ? "" : "s"} pass`);
  }
  return `${exit === 0 ? "PASS" : "FAIL"}: ${parts.join(", ")}${kinds.length ? "" : "; no lint or typecheck is set up"}`;
}

/** One `### <title>` section of a markdown document, or "" when it has none. */
function mdSection(md, title) {
  const lines = String(md ?? "").split("\n");
  const start = lines.findIndex((line) => new RegExp(`^#{2,4}\\s+${title}\\s*$`, "i").test(line));
  if (start < 0) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^#{2,4}\s/.test(line));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n").trim();
}

/** The last `bh check` receipt per step, as the lines a review reads. */
function lastReceipts(list) {
  const byStep = new Map();
  for (const receipt of list) byStep.set(receipt.step ?? "task", receipt);
  return [...byStep].map(([step, r]) => `- step ${step}: ${r.command}: ran ${r.ran?.lint ?? 0} lint, ${r.ran?.typecheck ?? 0} typecheck, ${r.ran?.tests ?? 0} tests${r.fallback ? `, fallback ${r.fallback}` : ""}, exit ${r.exit}, head ${String(r.head ?? "").slice(0, 7)}, diff ${String(r.diff ?? "").slice(0, 12)}${receiptMarks(r)}`);
}

/** A receipt's warnings: it ran nothing, or it ran out of time. */
function receiptMarks(r) {
  const empty = (r.ran?.tests ?? 0) === 0 && (r.ran?.typecheck ?? 0) === 0;
  return `${empty ? " [ran nothing]" : ""}${r.timedOut || r.outcome === "unknown" ? " [timed out]" : ""}`;
}

/** Every turn every agent recorded under DATA/usage. */
function usageFiles() {
  return listDir(join(DATA, "usage")).filter((d) => d.isFile() && d.name.endsWith(".jsonl")).flatMap((d) => readJsonl(join(DATA, "usage", d.name)));
}

/** Usage grouped by agent and model: turns, tokens, cache, cost and minutes. */
function usageByModel(list) {
  const groups = new Map();
  for (const r of list) {
    const key = `${r.agent ?? "unknown"}|${r.model ?? ""}`;
    const g = groups.get(key) ?? { agent: r.agent ?? "unknown", model: r.model ?? null, turns: 0, input: 0, output: 0, cache: 0, costUsd: 0, ms: 0 };
    g.turns += 1;
    g.input += Number(r.input) || 0;
    g.output += Number(r.output) || 0;
    g.cache += (Number(r.cacheRead) || 0) + (Number(r.cacheWrite) || 0);
    g.costUsd += Number(r.costUsd) || 0;
    g.ms += Number(r.ms) || 0;
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => ({ ...g, costUsd: Number(g.costUsd.toFixed(4)), minutes: Number((g.ms / 60000).toFixed(1)) }));
}

/** One usage line: who, on which model, and what it cost; minutes only when the harness reported no tokens or cost. */
function usageLine(g) {
  const who = `${g.agent}${g.model ? ` (${g.model})` : ""}: ${g.turns} turns`;
  return g.input + g.output + g.cache + g.costUsd === 0 ? `${who}, ${g.minutes} min` : `${who}, ${g.input} input, ${g.output} output, ${g.cache} cache, $${g.costUsd}, ${g.minutes} min`;
}

/** One line per agent for `bh metrics`: who, how long, and what it used and finished (≈ marks an estimate, — a number nobody reported). */
function metricLine(a) {
  const est = (text, on) => (on ? `≈${text}` : text);
  const sum = a.tokens ? a.tokens.input + a.tokens.output + a.tokens.cacheRead + a.tokens.cacheWrite : null;
  const tokens = sum === null ? "—" : est(sum, a.estimated.tokens);
  const cost = a.costUsd === null ? "—" : est(`$${a.costUsd.toFixed(2)}`, a.estimated.cost);
  return `${a.name} (${a.role}): ${Math.round(a.timeMs / 60000)} min, ${a.turns} turns, ${tokens} tokens, ${cost}, ${a.tasks} tasks, ${a.steps} steps`;
}

/** One summary line for `bh metrics`: per-done-task cost and cache reads, >1h gap share, and regret-free ship rate when present. */
function metricsTotalsLine(t) {
  const est = (text, on) => (on ? `≈${text}` : text);
  const costPerTask = t.costPerCompletedTask == null ? "—" : est(`$${t.costPerCompletedTask.toFixed(2)}`, Boolean(t.estimated?.cost));
  const cachePerTask = t.cacheReadPerCompletedTask == null ? "—" : String(t.cacheReadPerCompletedTask);
  const gapPct = `${Math.round((Number(t.longGapTurnShare) || 0) * 100)}%`;
  const parts = [`${costPerTask}/done task`, `${cachePerTask} cache-read/done task`, `${gapPct} >1h gaps`];
  if (t.regretFreeShipRate?.ships > 0 && t.regretFreeShipRate.rate !== null) {
    const r = t.regretFreeShipRate;
    parts.push(`${Math.round(r.rate * 100)}% regret-free (${r.ships - r.regrets}/${r.ships} ships)`);
  }
  return `Totals: ${parts.join(", ")}`;
}

/** The panel seats: the four domains and every custom agent (not the Orchestrator and not Scout). */
const SEATS = new Set(["dev", "design", "qa", "research"]);
const isSeat = (a) => a.role === "custom" || SEATS.has(a.role);

/** The agents a task's or plan's picks cover, with what each one's harness has installed. */
function skillRoles(agents, root) {
  return agents.map((a) => {
    const tools = listTools(a.harness, { root });
    const candidates = [
      ...tools.skills.map((s) => ({ name: s.name, description: s.description ?? "" })),
      ...tools.mcp.map((m) => ({ name: m.name, description: "MCP server" })),
    ];
    return { id: team.knowledgeName(a), does: roleOf(a.role)?.does ?? String(a.does ?? ""), harness: a.harness, candidates };
  });
}

/** The skills record a task or plan keeps: each agent's picks, or null when the classifier had none. */
function skillRecord(ids, picks) {
  return Object.fromEntries(ids.map((id) => [id, { picked: picks?.[id] ?? null, added: [] }]));
}

/** A planned task's skills: the plan's picks, and null picks for every agent the plan did not cover. */
function plannedSkills(plan, agents) {
  const skills = Object.fromEntries(agents.filter((a) => !a.lead).map((a) => [team.knowledgeName(a), { picked: null, added: [] }]));
  for (const [id, entry] of Object.entries(plan.skills ?? {})) skills[id] = { picked: entry?.picked ?? null, added: [...(entry?.added ?? [])] };
  return skills;
}

/** One line for a new task or plan: what the classifier picked, or that only the pins apply. */
function pickedLine(skills) {
  const named = Object.entries(skills ?? {}).filter(([, e]) => e.picked?.length).map(([id, e]) => `${id}: ${e.picked.join(", ")}`);
  return `Skills: ${named.length ? named.join("; ") : "none picked (the pins apply)"}`;
}

/** The effort a scored step runs at, and what was routed when it changed. */
function routedEffort(scored, agent, thresholds) {
  const effort = C.routeEffort(scored, agent.effort, effortsOf(agent.harness, agent.model), thresholds);
  const routed = scored && effort !== agent.effort ? `${scored.level} (${scored.confidence.toFixed(2)}): effort ${agent.effort || "default"} → ${effort}` : null;
  return { effort, routed };
}

/** The `## Knowledge Proposals` bullets of a report. */
function proposals(md) {
  return mdSection(md, "Knowledge Proposals").split("\n").filter((line) => /^-\s+/.test(line)).map((line) => line.replace(/^-\s+/, "").trim()).filter(Boolean);
}

/** A `--sources`/`--links` value as the JSON list it must be. */
function jsonList(value, flag) {
  let list;
  try {
    list = JSON.parse(String(value));
  } catch {
    throw new UsageError(`${flag} takes JSON.`);
  }
  if (!Array.isArray(list)) throw new UsageError(`${flag} takes a JSON list.`);
  return list;
}

/** `--sources <json>` plus repeated `--source kind:ref:label`, as the lesson store keeps them. */
function lessonSources(flags) {
  const listed = flags.sources === undefined ? [] : jsonList(flags.sources, "--sources");
  const named = (flags.source ?? []).map((source) => {
    const text = String(source);
    const first = text.indexOf(":");
    const second = first < 0 ? -1 : text.indexOf(":", first + 1);
    if (second < 0) throw new UsageError(`--source ${text}: write kind:ref:label.`);
    return { kind: text.slice(0, first), ref: text.slice(first + 1, second), label: text.slice(second + 1) };
  });
  return [...listed, ...named];
}

/** `--links <json>`: the external reading of a lesson. */
const lessonLinks = (flags) => (flags.links === undefined ? [] : jsonList(flags.links, "--links"));

const lessonLine = (l) => `${l.read ? "✓" : "·"} ${l.title} — ${l.slug} (${l.chapter}, ${l.readMins} min${l.stale ? ", stale" : ""})`;
const candidateLine = (c) => `[${c.kind}] ${c.label}: ${c.summary} (${c.ref})`;

/** `bh learn list`: the guides, then what the project has to explain but no guide covers yet. */
function lessonsText(x) {
  const lessons = x.lessons.map(lessonLine).join("\n");
  const gap = x.candidatesCount ? `${x.candidatesCount} unexplained decision${x.candidatesCount === 1 ? "" : "s"} (bh learn candidates).` : "";
  return [lessons || "No lessons yet.", gap].filter(Boolean).join("\n");
}

/**
 * `bh learn html|pdf`: writes the export. A failure is JSON in --json mode (exit 0, so the
 * mod reads res.error), and a sentence on stderr with exit 1 otherwise.
 */
function lessonExport(flags, kind, root, args) {
  const slug = need(args[0], `bh learn ${kind} <slug> [--open]`);
  let result;
  try {
    result = kind === "html" ? L.exportLessonHtml(root, slug) : L.exportLessonPdf(root, slug);
  } catch (e) {
    result = { ok: false, error: e.message };
  }
  if (!result.ok) {
    if (flags.json) return out(flags, result, () => result.error);
    console.error(`bh learn ${kind}: ${result.error}`);
    process.exit(1);
  }
  if (flags.open) openFile(result.path);
  return out(flags, result, (x) => `Wrote ${x.path}${flags.open ? " and opened it" : ""}.`);
}

/** One test-integrity finding as one line: `[TI-1] rule in file:line: detail`. */
const findingLine = (f) => `[${f.id}] ${f.rule} in ${f.file}${f.line ? `:${f.line}` : ""}: ${f.detail}`;

/** One amber flag per finding, skipping any the board already carries with the same code and text. */
function postIntegrityFlags(root, task, findings, receipt) {
  const posted = T.board(root, task.id, { kinds: ["flag"] });
  for (const f of findings) {
    const text = findingLine(f);
    if (posted.some((e) => e.code === f.id && e.text === text)) continue;
    T.post(root, task.id, { kind: "flag", text, code: f.id, step: receipt.step, from: receipt.from });
  }
}

/** The findings a review must clear: the newest receipt's, else a fresh scan of the task's tree. */
function integrityFindingsOf(task, check, cwd) {
  if (Array.isArray(check?.integrityFindings)) return check.integrityFindings;
  return task.git && cwd ? scanRepoIntegrity(cwd, task.base || "HEAD").findings : [];
}

/** The review sections for test-integrity findings and base-branch test failures. */
function integritySections(task, findings) {
  const base = task.goal?.baseTestFailures ?? [];
  return [
    findings.length ? `### Test integrity findings (must address each by ID)\n${findings.map((f) => `- ${findingLine(f)}`).join("\n")}` : "",
    base.length ? `### Base-branch test failures (must address each by name)\n${base.map((b) => `- ${b.file}: ${b.test}${b.detail ? ` — ${b.detail}` : ""}`).join("\n")}` : "",
  ];
}

/** What a review needs before it reads code: the acceptance criteria, the reports, the receipts and the risk. */
async function reviewContext(root, task, cwd) {
  const { qaRiskBrief, unreadRisk } = await import("./classifier/qa-risk.mjs");
  const criteria = task.acceptance?.criteria?.length ? "" : task.plan ? mdSection(readText(join(store(root, "plans", task.plan, "plan.md")), ""), "Acceptance criteria") : "";
  const reports = [
    ...task.steps.filter((s) => s.report).map((s) => `- step ${s.n}: ${s.report.file} — ${s.report.summary}`),
    ...T.board(root, task.id, { kinds: ["done"] }).filter((e) => e.file && !task.steps.some((s) => s.report?.file === e.file)).map((e) => `- board #${e.n}: ${e.file} — ${e.text}`),
  ];
  const hash = changeHash(cwd);
  const risk = task.qa ? qaRiskBrief(task.qa) : `${qaRiskBrief(unreadRisk("this task was not classified with bh classify qa-risk"))}\nThis task was not classified: the engine set a full MEDIUM review.`;
  const previous = (task.gates ?? []).at(-1);
  const files = [...task.steps.filter((s) => s.report?.file).map((s) => s.report), ...T.board(root, task.id, { kinds: ["done"] }).filter((e) => e.file)];
  const reportFiles = [...new Set(files.map((f) => f.file))].map((file) => ({ file }));
  const claims = unreceiptedVerificationLines(root, task, reportFiles, T.checks(root, task.id), hash);
  return [
    "## What the engine checked and found",
    criteria ? `### Acceptance criteria\n${criteria}` : "",
    ...acceptanceSections(task),
    reports.length ? `### Reports on the task\n${reports.join("\n")}` : "",
    claims.length ? `### Verification claims\nA line marked [unreceipted] has no passing check receipt on this tree: re-run it before you rely on it.\n${claims.map((l) => `- ${l}`).join("\n")}` : "",
    `### Check receipts\nThe tree this review reads hashes to ${hash}. A receipt whose diff hash equals it is proof the check ran on this code: cite it, do not re-run. Re-run anything else you rely on.\n${lastReceipts(T.checks(root, task.id)).join("\n") || "No bh check receipt yet: run bh check yourself."}`,
    ...integritySections(task, integrityFindingsOf(task, T.checks(root, task.id).at(-1), cwd)),
    risk,
    previous ? `### The previous round\nRound ${previous.round} ended ${previous.verdict}: ${previous.file}. Check each finding there first and say which are addressed.` : "",
  ].filter(Boolean).join("\n\n");
}

/** Frozen acceptance criteria: the ones QA must name by ID, and the ones the engine runs at resolve. */
function acceptanceSections(task) {
  const all = task.acceptance?.criteria ?? [];
  const line = (c) => `- [${c.id}] ${c.kind === "qa" ? "" : `[${c.kind}] `}${c.text}${c.required === false ? " (optional)" : ""}`;
  const qa = all.filter((c) => c.kind === "qa");
  const run = all.filter((c) => c.kind !== "qa");
  return [
    qa.length ? `### Acceptance criteria (name each ID in your gate report)\n${qa.map(line).join("\n")}` : "",
    run.length ? `### Acceptance criteria the engine verifies at bh task resolve\n${run.map(line).join("\n")}` : "",
  ];
}

/** A report's latest check receipt (this child's step, else the step, else the task's) and the tree it reports on. */
function reportReceipt(root, id, step, from) {
  const task = T.loadTask(root, id);
  const child = W.childWorktree(task, process.cwd());
  const cwd = child ? child.path : W.taskCwd(task, root);
  const diff = task.git || exists(join(cwd, ".git")) ? changeHash(cwd) : null;
  const checks = T.checks(root, id);
  const latest = checks.findLast((r) => r.step === step && r.from === from) ?? checks.findLast((r) => r.step === step) ?? checks.at(-1) ?? null;
  return { latest, diff };
}

/** The receipt a report carries: enough to judge it, not the whole run. */
const compactReceipt = (r) => (r ? { at: r.at, exit: r.exit, outcome: r.outcome ?? (r.exit === 0 ? "pass" : "fail"), timedOut: Boolean(r.timedOut), head: r.head ?? null, diff: r.diff ?? null } : null);

/** Why a "done" report is not backed by a passing check on this tree, else "". */
function dishonestDone(latest, diff) {
  if (!latest) return "no check receipt recorded";
  if (latest.timedOut || latest.outcome === "unknown") return "latest check timed out (outcome unknown)";
  if (Number(latest.exit) !== 0) return `latest check failed (exit ${latest.exit})`;
  if (diff && latest.diff && latest.diff !== diff) return "latest check ran on another tree";
  return "";
}

/** A passing receipt that ran on the tree hashing to `hash` (any tree when hash is empty). */
const passedOn = (r, hash) => Number(r.exit) === 0 && !r.timedOut && r.outcome !== "unknown" && (!hash || r.diff === hash);

/** Whether a Verification line is backed by a passing check receipt on this tree. */
function receipted(line, checks, hash) {
  const low = line.toLowerCase();
  const names = (r) => [r.fallback, r.command].some((c) => c && low.includes(String(c).toLowerCase()));
  const backs = (r) => (low.includes("bh check") && passedOn(r, hash)) || (names(r) && passedOn(r, hash) && r.diff === hash);
  return checks.some(backs);
}

/** Every report's Verification lines, each unreceipted one marked `[unreceipted]`. */
function unreceiptedVerificationLines(root, task, reportsList, checks, currentHash) {
  const lines = reportsList.flatMap(({ file }) => mdSection(T.readTaskFile(root, task, file), "Verification").split("\n"));
  return lines.map((l) => l.trim().replace(/^[-*]\s+/, "")).filter(Boolean).map((l) => (receipted(l, checks, currentHash) ? l : `${l} [unreceipted]`));
}

// ── Thread commits, the resolution receipt gate, shipping and the doctor ─────────────────

const short = (sha) => String(sha ?? "none").slice(0, 7);

/** The thread's own branch, checked out in `cwd`: never main or master, never another branch. */
function threadBranch(task, cwd) {
  const want = task.git?.branch;
  if (!want) throw new Error(`${task.id} has no branch of its own: bh task commit works in a task with git isolation.`);
  const current = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).out.trim();
  if (["main", "master"].includes(current) || ["main", "master"].includes(want)) throw new Error(`Refused: bh task commit never commits on ${current || want}.`);
  if (current !== want) throw new Error(`Refused: ${cwd} is on ${current || "no branch"}, not ${task.id}'s branch ${want}.`);
  return want;
}

/** What the thread's merged workers were allowed to write: the union of their Work Orders' write_scope. */
const mergedScope = (root, task) => (task.children ?? []).filter((c) => c.state === "merged").flatMap((c) => WO.loadOrder(root, task.id, c.name)?.write_scope ?? c.writeScope ?? []);

/** Stages the thread's changes (bot-herdr's own .bot-herdr/ aside) and returns the staged paths. */
function stageThread(cwd) {
  const added = git(cwd, ["add", "-A", "--", ".", ":(exclude).bot-herdr"]);
  if (added.code !== 0) throw new Error(`git add failed: ${(added.err || added.out).trim()}`);
  return git(cwd, ["diff", "--cached", "--name-only", "-z"]).out.split("\0").filter(Boolean);
}

const CO_AUTHORED_BY = /^\s*co-authored-by\s*:/im;

function resolveKnowledgeAgent(from) {
  const raw = String(from ?? "").trim();
  if (!raw) return "dev";
  const prefix = raw.split("-")[0] || raw;
  const agents = team.team().agents;
  const match = findAgent(agents, raw) ?? findAgent(agents, prefix);
  return match ? team.knowledgeName(match) : slug(prefix) || "dev";
}

/** `bh task commit <id> -m "<message>"`: the staged thread changes, inside its write scopes, committed with a Thread trailer. */
function commitThread(root, id, flags) {
  const msg = need(typeof flags.message === "string" ? flags.message.trim() : "", 'bh task commit <id> -m "<message>" [--allow-outside <file>]…');
  if (CO_AUTHORED_BY.test(msg)) {
    throw new Error("Commit refused: Co-authored-by trailers are disallowed by project Decision. Remove the Co-authored-by line and commit again.");
  }
  const task = T.loadTask(root, id);
  const cwd = W.taskCwd(task, root);
  const branch = threadBranch(task, cwd);
  const files = stageThread(cwd);
  if (!files.length) return alreadyCommitted(task, cwd, branch);
  const scope = WO.checkWriteScope(files, mergedScope(root, task), (flags["allow-outside"] ?? []).map(String));
  if (!scope.ok) {
    git(cwd, ["reset", "-q"]);
    throw new Error(`Not committed: outside the write_scope of ${id}'s merged Work Orders: ${scope.outside.join(", ")}. Pass --allow-outside <file> for each one you mean to commit.`);
  }
  const made = git(cwd, [...SHIP.gitIdentity(cwd), "commit", "-q", "-m", msg.split("\n").some((l) => l.trim() === `Thread: ${id}`) ? msg : `${msg}\n\nThread: ${id}`]);
  if (made.code !== 0) throw new Error(`git commit failed: ${(made.err || made.out).trim()}`);
  const sha = git(cwd, ["rev-parse", "HEAD"]).out.trim();
  T.updateTask(root, id, (t) => {
    t.commits = [...(t.commits ?? []), { sha, message: msg, files, at: now() }];
  });
  return { sha, branch, files, message: msg };
}

/** A clean tree whose HEAD is this thread's commit: the commit already landed, else nothing to commit. */
function alreadyCommitted(task, cwd, branch) {
  const head = git(cwd, ["rev-parse", "HEAD"]).out.trim();
  const ours = head && (head === task.commits?.at(-1)?.sha || git(cwd, ["log", "-1", "--pretty=%B"]).out.includes(`Thread: ${task.id}`));
  if (!ours) throw new Error(`Nothing to commit for ${task.id}.`);
  const last = task.commits?.findLast((c) => c.sha === head) ?? task.commits?.at(-1);
  return { sha: head, branch, files: last?.files ?? [], message: last?.message ?? git(cwd, ["log", "-1", "--pretty=%s"]).out.trim(), alreadyCommitted: true };
}

/** `--summary-file <path>` or `-` (stdin): { text, error }; no flag is an empty summary. */
function readSummary(flags) {
  const from = flags["summary-file"];
  if (from === undefined || from === true) return { text: "", error: "" };
  try {
    return { text: from === "-" ? readFileSync(0, "utf8") : readFileSync(String(from), "utf8"), error: "" };
  } catch (e) {
    return { text: "", error: `could not read ${from} (${e.code ?? e.message})` };
  }
}

/**
 * The steps gate 1 reads: all of them, or for a Goal milestone `n` the steps tagged with it (all
 * steps when none carries a milestone tag).
 */
function gateSteps(task, milestone = null) {
  const steps = task.steps ?? [];
  if (milestone == null || !steps.some((s) => s.milestone != null)) return steps;
  return steps.filter((s) => Number(s.milestone) === Number(milestone));
}

function stepsGate(task, milestone = null) {
  const open = gateSteps(task, milestone).filter((s) => !(s.status === "done" || (s.status === "skipped" && String(s.note ?? "").trim())));
  return open.length ? `Steps: ${open.map((s) => `${s.n} is ${s.status}${s.status === "skipped" ? " without a note" : ""}`).join(", ")}.` : "";
}

/** `bh check`'s hash of a clean tree at `head` (changeHash with no diff and no untracked file). */
const cleanHeadHash = (head) => createHash("sha1").update(`${head}\n`).digest("hex");

/** A receipt that ran no test and no typecheck while the diff touches code: it proved nothing. */
function emptyOnCode(task, check, cwd) {
  if (!task.git || !cwd || !check.ran) return false;
  if (Number(check.ran.tests ?? 0) !== 0 || Number(check.ran.typecheck ?? 0) !== 0) return false;
  return changes(cwd, task.base).files.some((f) => !f.startsWith(".bot-herdr/") && fileKind(f) === "code");
}

function checkGate(task, head, check, cwd) {
  if (!check) return "Check: no bh check receipt yet; run bh check.";
  if (check.timedOut || check.outcome === "unknown") return "Check: the latest bh check timed out (outcome unknown); re-run bh check.";
  if (emptyOnCode(task, check, cwd)) return "Check: the latest bh check ran 0 tests and 0 typecheck on a diff that touches code; run tests and bh check again.";
  if (Number(check.exit) !== 0) return `Check: the latest bh check failed (exit ${check.exit}).`;
  if (!task.git) return "";
  if (!head) return "Check: the thread's HEAD could not be read.";
  if (check.head !== head) return `Check: the latest bh check ran on ${short(check.head)}, not HEAD ${short(head)}; run bh check again.`;
  return check.diff === cleanHeadHash(head) ? "" : "Check: the latest bh check ran on uncommitted changes; bh task commit, then bh check again.";
}

/** The thread's QA risk: the one bh classify qa-risk saved, else the engine's own rules on its change. */
async function qaLevel(task, cwd) {
  const saved = task.qa?.level ?? task.qa?.risk;
  if (saved) return String(saved).toLowerCase();
  if (!task.git) return "none";
  const risk = await C.qaRisk({ enabled: () => false }, { ...changes(cwd, task.base), root: cwd, request: task.request, bugfix: task.triage?.kind === "bugfix" });
  return String(risk?.risk ?? "medium").toLowerCase();
}

function qaGate(level, head, gate, milestone = null) {
  if (level === "none" || level === "low") return "";
  if (!gate) return `QA: qa-risk is ${level}, so a QA agent's PASS gate on HEAD is needed (bh gate).`;
  if (gate.verdict !== "PASS") return `QA: the newest gate is ${gate.verdict}, not PASS.`;
  const byQa = gate.role != null ? gate.role === "qa" : G.isIndependentQaName(gate.from); // a legacy gate has no role
  if (!byQa) return `QA: the newest PASS gate is from ${gate.from ?? "someone"}, not a QA agent.`;
  if (milestone == null && gate.milestone != null) return `QA: the newest PASS gate is scoped to milestone ${gate.milestone}, not the whole thread; run a final QA review.`;
  if (milestone != null && gate.milestone != null && Number(gate.milestone) !== Number(milestone)) return `QA: the newest PASS gate is for milestone ${gate.milestone}, not milestone ${milestone}.`;
  return !head || gate.head === head ? "" : `QA: the PASS gate is on ${short(gate.head)}, not HEAD ${short(head)}; QA reviews HEAD again.`;
}

/** A QA PASS must name every test-integrity finding (its ID, or its file and rule). */
function integrityGate(root, findings, gate, task) {
  if (!findings.length || !gate || gate.verdict !== "PASS") return "";
  const raw = `${gate.summary ?? ""}\n${T.readTaskFile(root, task, gate.file)}`;
  const low = raw.toLowerCase();
  const named = (f) => T.mentionsCode(raw, f.id) || (low.includes(String(f.file).toLowerCase()) && low.includes(String(f.rule).toLowerCase()));
  const missing = findings.filter((f) => !named(f));
  return missing.length ? "Integrity: QA PASS report must name each test-integrity finding with its reason: " + missing.map((f) => `${f.id} (${f.rule} in ${f.file})`).join(", ") : "";
}

function summaryGate({ text, error }) {
  if (error) return `Summary: ${error}.`;
  if (!text.trim()) return "Summary: none given; pass --summary-file <file> (or - for stdin) with ## What changed and ## How it was checked.";
  const missing = [["What changed", /^\s*##\s+What changed\b/m], ["How it was checked", /^\s*##\s+How it was checked\b/m]].filter(([, re]) => !re.test(text));
  return missing.length ? `Summary: missing ${missing.map(([h]) => `## ${h}`).join(" and ")}.` : "";
}

function cleanGate(task, cwd) {
  if (!task.git) return "";
  const missing = W.missingWorktree(task);
  if (missing) return `Clean worktree: ${missing}.`;
  const dirty = SHIP.dirtyFiles(cwd);
  return dirty.length ? `Clean worktree: uncommitted ${dirty.slice(0, 8).join(", ")}${dirty.length > 8 ? " …" : ""}; bh task commit first.` : "";
}

/** A verified finite Goal's final milestone (or whole-thread resolve) still requires fresh frozen-contract PASS receipts. */
function goalContractGate(root, task, cwd, milestone = null) {
  if (!WT.isGoalThread(task) || !hasGoalContract(task) || isIntermediateMilestone(task, milestone)) return "";
  try {
    assertGoalContractPass(root, task, cwd);
    return "";
  } catch (e) {
    return `Goal contract: ${e.message}`;
  }
}

/**
 * Every gate of `bh task resolve` (and of `bh goal milestone ready`, with `milestone` scoping gate 1
 * to its steps), each failure kept: { head, summary, check, gate, failures }.
 */
async function resolveGates(root, task, flags, { milestone = null } = {}) {
  const cwd = W.taskCwd(task, root);
  const head = task.git ? git(cwd, ["rev-parse", "HEAD"]).out.trim() : "";
  const summary = readSummary(flags);
  const check = T.checks(root, task.id).at(-1) ?? null;
  const gate = (task.gates ?? []).at(-1) ?? null;
  const findings = integrityFindingsOf(task, check, cwd);
  const saved = await qaLevel(task, cwd);
  // Integrity findings make a QA PASS mandatory whatever the task's risk.
  // So do frozen prose/[qa] acceptance criteria: only a QA report can name them.
  const needsQa = findings.length || task.acceptance?.criteria?.some((c) => c.required !== false && c.kind === "qa");
  const level = needsQa && (saved === "none" || saved === "low") ? "medium" : saved;
  const failures = [stepsGate(task, milestone), checkGate(task, head, check, cwd), qaGate(level, head, gate, milestone), integrityGate(root, findings, gate, task), ...acceptanceGate(root, task, cwd, check, gate), goalContractGate(root, task, cwd, milestone), summaryGate(summary), cleanGate(task, cwd)].filter(Boolean);
  return { head, summary: summary.text, check, gate, level, failures };
}

/** The text of a gate's summary and report file, lowercased; "" when unreadable. */
function gateText(root, gate, task) {
  return `${gate.summary ?? ""}\n${T.readTaskFile(root, task, gate?.file)}`.toLowerCase();
}

/** One frozen acceptance criterion's failure, else "". */
function acceptanceFailure(root, c, { task, cwd, check, gate }) {
  const tag = `Acceptance: criterion ${c.id}`;
  if (c.kind === "check") return check && Number(check.exit) === 0 && !check.timedOut && check.outcome !== "unknown" ? "" : `${tag} ([check]) failed: latest bh check is not passing.`;
  if (c.kind === "file") {
    const abs = resolve(cwd, c.path || "");
    if (!G.insideRepo(cwd, abs)) return `${tag} ([file]) path escapes the repository: ${c.path}`;
    return exists(abs) ? "" : `${tag} ([file]) missing: ${c.path}`;
  }
  if (c.kind === "command") return commandFailure(cwd, c, tag);
  if (!gate || gate.verdict !== "PASS") return ""; // qaGate already reports the missing QA PASS
  return new RegExp(`\\b${String(c.id).toLowerCase()}\\b`).test(gateText(root, gate, task)) ? "" : `Acceptance: QA PASS report must name criterion ${c.id}: ${c.text}`;
}

function commandFailure(cwd, c, tag) {
  try {
    const res = G.defaultRunCommand(cwd, c.command);
    return G.matchExpect(res, c.expect) ? "" : `${tag} ([command] ${c.command}) failed: expected ${c.expect}, got exit ${res.exit}${res.out ? `: ${tail(res.out, 3)}` : ""}`;
  } catch (e) {
    return `${tag} ([command] ${c.command}) failed: ${e.message}`;
  }
}

/** The frozen acceptance criteria of a plain task, verified from task.json (never the live plan.md). */
function acceptanceGate(root, task, cwd, check, gate) {
  const frozen = task.acceptance;
  if (!frozen?.criteria?.length) return [];
  if (frozen.digest && P.acceptanceDigest(frozen.criteria) !== frozen.digest) return ["Acceptance: frozen acceptance criteria digest mismatch."];
  return frozen.criteria.filter((c) => c.required !== false).map((c) => acceptanceFailure(root, c, { task, cwd, check, gate })).filter(Boolean);
}

/** The resolution receipt `bh ship` reads; a Goal milestone's names its number. */
function writeResolution(root, task, r, milestone = null) {
  const resolution = { thread: task.id, at: now(), head: r.head || null, branch: task.git?.branch ?? null, base: task.git?.base ?? task.base ?? null, noGit: !task.git, check: r.check, gate: r.gate ?? null, summary: r.summary, ...(milestone == null ? {} : { kind: "goal", milestone }) };
  writeJson(store(root, "tasks", task.id, "resolution.json"), resolution);
  return resolution;
}

/** All gates passed: resolution.json, the task resolved, a ready entry in the ship queue, and auto-ship triggered. */
function recordResolution(root, task, r, { noAutoShip = false } = {}) {
  const resolution = writeResolution(root, task, r);
  T.updateTask(root, task.id, (t) => T.setStatus(t, "resolved"));
  cleanupThreadHandovers(root, task.id);
  cancelQuotaRetry(root, task.id);
  const queued = SHIP.enqueueShip(root, { thread: task.id, kind: WT.isGoalThread(task) ? "goal" : "task" });
  const autoShip = noAutoShip ? { triggered: false, reason: "disabled" } : SHIP.triggerAutoShip(root);
  return { resolved: true, resolution, queued, notified: { notified: false, address: null }, autoShip };
}

/** A Goal milestone passed its gates: resolution.json, the milestone and the Goal shipping, queued, and auto-ship triggered. */
function recordMilestone(root, task, r, n, { noAutoShip = false } = {}) {
  const resolution = writeResolution(root, task, r, n);
  T.updateTask(root, task.id, (t) => {
    const m = ensureMilestones(t).find((x) => x.n === n);
    if (m) m.status = "shipping";
    t.goal.state = "shipping";
    t.stage = "shipping";
    return t;
  });
  cancelQuotaRetry(root, task.id);
  const queued = SHIP.enqueueShip(root, { thread: task.id, kind: "goal", milestone: n });
  const autoShip = noAutoShip ? { triggered: false, reason: "disabled" } : SHIP.triggerAutoShip(root);
  return { resolved: true, milestone: n, resolution, queued, notified: { notified: false, address: null }, autoShip };
}

const resolvedText = (x) => (x.resolved ? `Resolved ${x.resolution.thread}: queued for automatic shipping.` : `Not resolved: ${x.failures.length} gate(s) failed:\n${x.failures.map((f) => `- ${f}`).join("\n")}`);

const shipLine = (x) => `${x.thread}  ${String(x.state).padEnd(8)} ${x.kind}${x.milestone ? ` ${x.milestone}` : ""}  ${x.at}${x.note ? `  ${x.note.split("\n")[0]}` : ""}`;

function shipText(r) {
  if (r.ok && r.milestone != null) return `Shipped milestone ${r.milestone}: main is at ${short(r.head)} (${r.stat.files} files, +${r.stat.added} −${r.stat.removed}); rollback ref ${r.rollback}.${r.resolved ? " The Goal is resolved." : " The Goal keeps its worktree for the next milestone."}`;
  if (r.ok) return r.noGit ? "Shipped (no git: nothing to merge)." : `Shipped: main is at ${short(r.head)} (${r.stat.files} files, +${r.stat.added} −${r.stat.removed}); rollback ref ${r.rollback}.`;
  return `Not shipped${r.state ? ` (${r.state})` : ""}: ${r.reason}`;
}

function shipStatusText({ auto, regrets, queue }) {
  const ready = queue.filter((x) => x.state === "ready").length;
  return [
    `Auto-ship: ${auto.paused ? `paused (${auto.reason || "paused"})` : "active"}`,
    `Regrets (last ${regrets.ships}/${regrets.window} ships, 14d): ${regrets.regrets} unacknowledged (${regrets.totalRegrets} total)`,
    `Queue: ${ready} ready, ${queue.length} total`,
  ].join("\n");
}

function shipDrainText(r) {
  if (r.paused) return r.reason || "Auto-ship is paused.";
  if (r.busy) return "Another bh ship is running.";
  return `Ship drain: ${r.shipped.length} shipped, ${r.reopened.length} reopened, ${r.failed.length} failed.`;
}

const doctorLine = (x) => `${x.ok ? "ok  " : "FAIL"} ${x.role} (${x.name}): ${x.harness}${x.model ? ` ${x.model}` : ""}, ${x.access} access${x.cached ? ", cached" : ""}${x.error ? ` — ${x.error}` : ""}${(x.warnings ?? []).map((w) => `\n     warning: ${w}`).join("")}`;

/** `bh team save`'s refusal: a lead on a harness whose cached probe failed. */
const blockedText = (blocked) => `Not saved: ${blocked.map((b) => `${b.role} on ${b.harness} failed its doctor probe (${b.reason})`).join("; ")}. Pick another harness, or fix it and run ${blocked.map((b) => `bh doctor --role ${b.role} --fresh`).join(", ")}.`;

/** Probes the unprobed leads in the background, when their harness is installed (never in tests: BH_NO_BG_PROBE). */
function backgroundProbes(root, roles, agents, known) {
  if (process.env.BH_NO_BG_PROBE || !roles.length) return [];
  const runnable = (role) => {
    const harness = DOC.leadsOf(agents).find((a) => a.role === role)?.harness;
    return known.some((k) => k.key === harness && k.installed && k.run?.length);
  };
  const started = roles.filter(runnable);
  for (const role of started) spawn(process.execPath, [BH, "doctor", "--role", role], { cwd: root, detached: true, stdio: "ignore", windowsHide: true }).unref();
  return started;
}

const hasGoalContract = (task) => exists(G.contractPath(task.id)) || Boolean(task.goal?.verify || task.goal?.contractDigest || task.goal?.criteria?.length);

/** Verifies frozen deterministic DONE criteria have fresh PASS receipts before recording a QA PASS gate. */
function assertGoalContractPass(root, task, cwd, { allowTamperOnly = false } = {}) {
  const loaded = G.loadFrozenContract(task.id);
  if (!loaded.ok) throw new Error(loaded.reason);
  const tree = G.goalChangeHash(cwd);
  const det = loaded.contract.criteria.filter((c) => c.kind !== "qa" && c.required !== false);
  const receipts = [...T.criterionReceipts(root, task.id)].reverse();
  const passed = (c) => receipts.some((r) => r.criterion === c.id && r.ok === true && r.verdict === "PASS" && r.diff === tree.diff && (!tree.head || r.head === tree.head));
  const receiptsOk = !det.length || det.every(passed);
  if (!receiptsOk && !(allowTamperOnly && G.tamperOnlyBlock(root, task, cwd, loaded.contract))) {
    throw new Error(`Goal ${task.id}: frozen deterministic DONE criteria must all have fresh PASS receipts on the current tree before recording a QA PASS gate.`);
  }
}

/** Validates `--milestone <n>` for `bh gate` and returns the milestone number or null. */
function gateMilestoneFlag(task, raw) {
  if (raw === undefined) return null;
  if (Array.isArray(raw) && raw.length > 1) throw new UsageError("bh gate accepts at most one --milestone <n>.");
  const v = Array.isArray(raw) ? raw[0] : raw;
  const n = typeof v === "boolean" ? NaN : Number(v);
  if (!Number.isInteger(n) || n < 1) throw new UsageError("bh gate --milestone takes a positive integer.");
  if (!WT.isGoalThread(task)) throw new Error(`${task.id} is not a Goal: --milestone applies only to Goals.`);
  const m = milestoneAt(task, n);
  if (m.status !== "active" && m.status !== "pending") throw new Error(`Milestone ${n} is ${m.status}: cannot gate a ${m.status} milestone.`);
  return n;
}

/** Whether gating `milestone` is an intermediate milestone of a Goal (another open milestone remains, or perpetual). */
function isIntermediateMilestone(task, milestone) {
  if (milestone == null) return false;
  const milestones = WT.normalizeThread(task).goal.milestones;
  return task.goal?.type === "perpetual" || milestones.some((m) => m.n !== milestone && m.status !== "shipped" && m.status !== "skipped");
}

/** Enforces Goal QA gate rules: live worktree, independent QA reviewer, and frozen contract receipts when present. */
function assertGoalGatePass(root, task, cwd, from, { milestone = null } = {}) {
  const missing = W.missingWorktree(task);
  if (missing) throw new Error(missing);
  if (process.env.BH_AGENT && !G.isIndependentQaName(process.env.BH_AGENT)) {
    throw new Error(`Goal ${task.id}: only an independent QA reviewer may record a PASS gate (agent ${process.env.BH_AGENT} refused).`);
  }
  if (from && !G.isIndependentQaName(from)) {
    throw new Error(`Goal ${task.id}: only an independent QA reviewer may record a PASS gate (not ${from}).`);
  }
  if (hasGoalContract(task) && !isIntermediateMilestone(task, milestone)) assertGoalContractPass(root, task, cwd, { allowTamperOnly: true });
}

/** Flattens repeatable `--image` values, splitting commas only when the exact path doesn't exist. */
function splitImagePaths(rawPaths, cwd) {
  const out = [];
  for (const item of [rawPaths ?? []].flat()) {
    if (item === undefined || item === null || item === false) continue;
    if (typeof item !== "string" || !item.trim()) throw new UsageError("bh board post --image takes a file path.");
    const raw = item.trim();
    const parts = raw.includes(",") && !exists(resolve(cwd, raw)) ? raw.split(",").map((s) => s.trim()).filter(Boolean) : [raw];
    out.push(...parts);
  }
  return out;
}

/** Validates and previews board image paths, applying explicit labels or Before/After for pairs. */
function prepareBoardImages(rawPaths, rawLabels = [], cwd = process.cwd()) {
  const paths = splitImagePaths(rawPaths, cwd);
  if (!paths.length) return [];
  const labels = [rawLabels ?? []].flat().map((x) => (typeof x === "string" ? x.trim() : ""));
  const pairDefault = paths.length === 2 && !labels.some(Boolean);
  return paths.map((p, i) => {
    const resolvedPath = resolve(cwd, p);
    const prev = M.preview(resolvedPath);
    if (prev.error) throw new Error(`Image "${p}": ${prev.error}`);
    const label = labels[i] || (pairDefault ? (i === 0 ? "Before" : "After") : basename(resolvedPath));
    return { image: prev.image, file: resolvedPath, label };
  });
}

/** Path where a UI child's before/after screenshot is stored under the task. */
const designShotFile = (root, taskId, name, kind) => store(root, "tasks", taskId, "shots", `${slug(name)}-${kind}.png`);

/** Resolves an optional image/HTML path against `cwd`, falling back to `fallbackCwd` when needed. */
function resolveShotFile(raw, cwd, fallbackCwd = null) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const primary = resolve(cwd, raw.trim());
  if (exists(primary) || !fallbackCwd) return primary;
  const alt = resolve(fallbackCwd, raw.trim());
  return exists(alt) ? alt : primary;
}

/** Captures a UI screenshot from explicit options or `BH_SHOT_*` env; degrades gracefully without throwing. */
function captureUiShot(cwd, outFile, { url = null, html = null, file = null } = {}) {
  const shotFile = resolveShotFile(file, cwd);
  const shotUrl = typeof url === "string" && url.trim() ? url.trim() : null;
  const shotHtml = resolveShotFile(html, cwd);
  const envFile = !shotFile && !shotUrl && !shotHtml ? resolveShotFile(process.env.BH_SHOT_FILE, cwd) : null;
  const envUrl = !shotFile && !shotUrl && !shotHtml && process.env.BH_SHOT_URL ? process.env.BH_SHOT_URL.trim() : null;
  const envHtml = !shotFile && !shotUrl && !shotHtml ? resolveShotFile(process.env.BH_SHOT_HTML, cwd) : null;
  const target = { file: shotFile ?? envFile, url: shotUrl ?? envUrl, htmlFile: shotHtml ?? envHtml, outFile };
  if (!target.file && !target.url && !target.htmlFile) return { ok: false, degraded: true, error: "No UI screenshot target configured." };
  try {
    return M.captureScreenshot(target);
  } catch (err) {
    return { ok: false, degraded: true, error: err?.message ?? String(err) };
  }
}

/** Best-effort before-shot capture for a Design child; never throws or blocks spawn. */
function captureBeforeShot(root, taskId, task, name, flags) {
  const baseCwd = task?.git?.path ?? root;
  const rawBefore = typeof flags["before-image"] === "string" ? flags["before-image"] : (process.env.BH_BEFORE_IMAGE || null);
  const beforeFile = resolveShotFile(rawBefore, process.cwd(), baseCwd);
  const shotUrl = typeof flags["shot-url"] === "string" && flags["shot-url"].trim() ? flags["shot-url"].trim() : null;
  const cap = captureUiShot(baseCwd, designShotFile(root, taskId, name, "before"), { file: beforeFile, url: shotUrl });
  if (!cap.ok) return null;
  return { file: cap.file, image: cap.image, at: now(), ...(shotUrl ? { url: shotUrl } : {}) };
}

/** Normalizes a stored `beforeShot` entry, computing its preview when only `file` was recorded. */
function normalizeBeforeShot(root, shot) {
  if (!shot || typeof shot !== "object") return null;
  if (shot.image) return { image: shot.image, file: shot.file ?? null, label: "Before" };
  if (!shot.file) return null;
  const prev = M.preview(resolve(root, shot.file));
  return prev.error ? null : { image: prev.image, file: prev.file, label: "Before" };
}

/** Builds paired Before/After screenshots and/or explicit `--image` entries for `bh report`. */
function collectReportImages(root, id, from, flags, explicit = []) {
  const task = T.loadTask(root, id);
  const before = task.uiShots?.[from] ?? (task.children ?? []).findLast((c) => c.name === from && c.beforeShot)?.beforeShot ?? null;
  const rawAfter = typeof flags["after-image"] === "string" ? flags["after-image"] : (process.env.BH_AFTER_IMAGE || null);
  const shotUrl = typeof flags["shot-url"] === "string" && flags["shot-url"].trim() ? flags["shot-url"].trim() : (before?.url ?? null);
  if (!before && !rawAfter) return explicit;
  const cwd = W.taskCwd(task, root);
  const afterFile = resolveShotFile(rawAfter, process.cwd(), cwd);
  const after = captureUiShot(cwd, designShotFile(root, id, from || "design", "after"), { file: afterFile, url: shotUrl });
  if (!after.ok) return explicit;
  const afterEntry = { image: after.image, file: after.file, label: "After" };
  const beforeEntry = normalizeBeforeShot(root, before);
  const paired = beforeEntry ? [beforeEntry, afterEntry] : [afterEntry];
  return [...paired, ...explicit];
}

async function main(argv) {
  const [cmd = "help", sub, ...more] = argv;
  const root = projectRoot();
  const c = C.makeClassifier();
  const { flags, rest } = parseArgs(
    argv.slice(1),
    ["option", "kinds", "skill", "issue", "source", "allow-outside", "milestone", "image", "image-label"],
    [...BOOLEANS, "lead", "no-lead", "allow-empty-guards", "all-comments", "fresh", "refresh", "peek", "board", "shared", "drop", "list", "dry-run", "no-install", "no-rollback", "no-auto-ship", "branch", "worktree", "no-git", "no-revert", "goal", "ready", "post-comment", "close", "draft-pr", "no-close", "open", "unread", "sync", "no-push", "no-task", "finite", "perpetual", "continuous", "no-pause-on-ambiguity", "once", "current", "eval", "replay", "log-user"]
      // `bh goal new --on git-push,…` and `bh improve apply|eval --branch <ref>` take values; elsewhere they stay bare switches.
      .filter((name) => !(cmd === "goal" && name === "on") && !(cmd === "improve" && name === "branch"))
  );
  const args = rest.slice(1);

  switch (cmd) {
    case "help":
    case "--help":
    case "-h":
      return console.log(HELP);

    case "task": {
      if (sub === "new") {
        const request = need(bodyText(flags, args), 'bh task new "<request>"');
        const members = team.team().agents.filter((a) => !a.lead);
        const roles = c.enabled("triage") && c.enabled("skills") ? skillRoles(members, root) : [];
        const { triage, skills } = await C.triageAndSkills(c, request, { layout: C.repoLayout(root), roles });
        const task = T.newTask(root, { request, title: flags.title, plan: flags.plan ?? null, track: flags.track ?? C.trackFor(triage), by: myAddress() });
        task.triage = triage;
        task.skills = skillRecord(members.map((a) => team.knowledgeName(a)), skills);
        task.base = git(root, ["rev-parse", "HEAD"]).out.trim() || null;
        const isolation = isolate(root, task, flags);
        T.saveTask(root, task);
        const leadOn = Boolean(flags.lead) || (process.env.BH_ROLE === "main" && !flags["no-lead"]);
        const lead = leadOn ? await launchLead(root, task, flags) : null;
        if (lead && !lead.error) task.lead = lead;
        return out(flags, { ...task, isolation, ...(lead?.error ? { leadError: lead.error } : {}) }, (t) => [
          `${t.id}: ${t.title}`,
          `Track: ${t.track} (suggested from the triage)`,
          `Triage (${triage.by}): size ${triage.size}, ${triage.kind ?? "kind unknown"}; domains ${Object.entries(triage.domains).map(([d, p]) => `${d} ${p}`).join(", ")}; research ${triage.research}; ambiguous ${triage.ambiguous}`,
          pickedLine(t.skills),
          W.gitLine(t.git) || isolation,
          lead ? (lead.error ? `Its lead did not start: ${lead.error}` : `Its lead ${lead.name} started from .bot-herdr/threads/${t.id}/kickoff.md.`) : "",
        ].filter(Boolean).join("\n"));
      }
      if (sub === "list") {
        if (flags.summary) return out(flags, T.listTaskSummaries(root, { all: Boolean(flags.all) }), (l) => l.map(T.summaryLine).join("\n") || "No tasks yet.");
        return out(flags, T.listTasks(root, { all: Boolean(flags.all) }), (l) => l.map(T.taskLine).join("\n") || "No tasks yet.");
      }
      if (sub === "current") return out(flags, T.currentTask(root), (t) => t?.id ?? "No task.");
      const id = /^[tg]-\d{8}-\w+$/.test(args[0] ?? "") ? args[0] : T.currentTask(root)?.id;
      need(id, `bh task ${sub} <id>`);
      const rest2 = args[0] === id ? args.slice(1) : args;
      if (sub === "wake") return wakeCli(root, id, flags);
      if (sub === "show" || sub === undefined) {
        const task = T.loadTask(root, id);
        const where = [W.gitLine(task.git), W.missingWorktree(task)].filter(Boolean).join("\n");
        const entries = T.board(root, id);
        const detail = T.taskDetail(root, task, entries);
        const worked = detail.timeMs;
        return out(flags, { ...detail, worked, board: entries, cwd: W.taskCwd(task, root) }, () => T.taskText(task, entries, { all: Boolean(flags.board), workedMs: worked }).replace(/\n/, `\n${where ? `${where}\n` : ""}`));
      }
      if (sub === "steps") {
        const titles = typeof flags.file === "string" ? T.stepsFromMarkdown(bodyText(flags, [])) : rest2;
        need(titles.length || "", `bh task steps <id> "<step 1>" "<step 2>" …`);
        const task = T.updateTask(root, id, (t) => T.setSteps(t, titles), ifUpdated(flags));
        return out(flags, task, (t) => t.steps.map((s) => `${s.n}. ${s.title}`).join("\n"));
      }
      if (sub === "step") {
        const [n, to] = rest2;
        need(to, "bh task step <id> <n> start|done|block|skip|todo");
        const step = T.updateTask(root, id, (t) => {
          // The freshness check ran first, so a stale `--if-updated` is a conflict, not a refused check.
          const refused = to === "done" ? checkBeforeDone(root, t, n, flags) : "";
          if (refused) throw new Error(refused);
          return T.moveStep(t, n, to, { agent: stepAgent(flags, t, n, to), note: flags.note });
        }, ifUpdated(flags));
        return out(flags, step, (s) => `Step ${s.n} is ${s.status}: ${s.title}`);
      }
      if (sub === "status") {
        const status = need(rest2[0], "bh task status <id> <status>");
        const task = T.updateTask(root, id, (t) => {
          if (status === "done" && WT.isGoalThread(t)) {
            const check = G.assertGoalDone(root, t);
            if (!check.ok) throw new Error(check.reason);
          }
          return T.setStatus(t, status);
        }, ifUpdated(flags));
        if (task.status === "paused" || task.status === "done" || task.status === "abandoned" || task.status === "resolved") {
          cancelQuotaRetry(root, task.id);
        }
        if (task.status === "done" || task.status === "abandoned") {
          cleanupThreadHandovers(root, task.id);
        }
        if (task.status === "done") {
          compactPending(root, { kind: "done", reason: `task ${task.id} done`, task: task.id });
          try {
            K.foldAll(root);
          } catch {}
        }
        return out(flags, task, (t) => `${t.id} is ${t.status}.`);
      }
      if (sub === "comment") {
        const words = () => rest2.join(" ") || bodyText(flags, []);
        const usage = 'bh task comment <id> [--step N] "<text>"';
        const one = T.updateTask(root, id, (t) => changeOne(T, t, flags, words) ?? { c: T.comment(t, { step: flags.step ?? null, text: need(words(), usage) }) }, ifUpdated(flags));
        return out(flags, one.c, () => one.said ?? `Comment ${one.c.id} added.`);
      }
      if (sub === "resolve" && flags.comment !== undefined) {
        const x = T.updateTask(root, id, (t) => T.resolveComment(t, String(flags.comment)), ifUpdated(flags));
        return out(flags, x, () => `Comment ${x.id} resolved.`);
      }
      if (sub === "resolve" && flags["all-comments"]) {
        refuseFor(["child", "panel", "review"], "bh task resolve");
        refuseWrongThread(id, "bh task resolve");
        refuseStaleLead(root, id, "bh task resolve");
        const task = T.updateTask(root, id, (t) => {
          t.comments = (t.comments ?? []).map((x) => ({ ...x, open: false }));
          return t;
        }, ifUpdated(flags));
        return out(flags, task, () => "Comments marked addressed.");
      }
      if (sub === "resolve") {
        refuseFor(["child", "panel", "review"], "bh task resolve");
        refuseWrongThread(id, "bh task resolve");
        refuseStaleLead(root, id, "bh task resolve");
        const task = T.loadTask(root, id);
        const gates = await resolveGates(root, task, flags);
        if (gates.failures.length) {
          process.exitCode = 1;
          return out(flags, { resolved: false, failures: gates.failures }, resolvedText);
        }
        return out(flags, recordResolution(root, task, gates, { noAutoShip: Boolean(flags["no-auto-ship"]) }), resolvedText);
      }
      if (sub === "commit") {
        refuseFor(["child", "panel", "review"], "bh task commit");
        refuseWrongThread(id, "bh task commit");
        refuseStaleLead(root, id, "bh task commit");
        return out(flags, commitThread(root, id, flags), (x) => (x.alreadyCommitted ? `Already committed ${short(x.sha)} on ${x.branch}: ${x.message}` : `Committed ${short(x.sha)} on ${x.branch}: ${x.files.length} file(s).`));
      }
      if (sub === "archive" || sub === "unarchive") {
        const task = T.updateTask(root, id, (t) => {
          t.archived = sub === "archive";
          return t;
        }, ifUpdated(flags));
        if (task.archived) {
          cleanupThreadHandovers(root, task.id);
          cancelQuotaRetry(root, task.id);
        }
        return out(flags, task, (t) => `${t.id} ${t.archived ? "archived" : "back in the list"}.`);
      }
      if (sub === "delete") {
        const gone = T.deleteTask(root, id, ifUpdated(flags));
        cleanupThreadHandovers(root, id);
        cancelQuotaRetry(root, id);
        return out(flags, gone, (g) => `Deleted ${g.deleted}.${g.branch ? ` Its branch ${g.branch} is kept.` : ""}`);
      }
      throw new UsageError("bh task new|list|show|steps|step|status|comment|resolve|commit|wake|archive|delete");
    }

    case "board": {
      const id = need(args[0], "bh board post|read <task> …");
      if (sub === "post") {
        refuseWrongThread(id, "bh board post");
        const [kind, ...words] = args.slice(1);
        const text = need(words.join(" ") || bodyText(flags, []), 'bh board post <task> <kind> "<text>"');
        const images = prepareBoardImages(flags.image, flags["image-label"], process.cwd());
        const entry = T.post(root, id, { kind, text, from: flags.from ?? actor(), to: flags.to ?? null, step: flags.step ? Number(flags.step) : null, code: typeof flags.code === "string" ? flags.code : null, images });
        return out(flags, entry, (e) => `Posted ${e.kind} #${e.n}${e.code ? ` (${e.code})` : ""}${e.images?.length ? ` (${e.images.length} image${e.images.length === 1 ? "" : "s"})` : ""}.`);
      }
      const kinds = flags.kinds ? String(flags.kinds).split(",") : null;
      return out(flags, T.board(root, id, { kinds, since: Number(flags.since ?? 0) }), (l) => l.map(T.boardLine).join("\n") || "The board is empty.");
    }

    case "gate": {
      const id = need(sub, 'bh gate <task> --verdict PASS|CHANGES_REQUIRED --file <report> "<summary>"');
      const verdict = need(flags.verdict, "bh gate <task> --verdict PASS|CHANGES_REQUIRED");
      const summary = need(args.join(" "), 'bh gate <task> --verdict V --file <report> "<summary>"');
      const file = need(typeof flags.file === "string" ? flags.file : "", "bh gate <task> --file <report>");
      const task = T.loadTask(root, id);
      const milestone = gateMilestoneFlag(task, flags.milestone);
      const cwd = W.taskCwd(task, root);
      const from = flags.from ?? actor();
      const goalContract = WT.isGoalThread(task) && hasGoalContract(task);
      if (WT.isGoalThread(task) && verdict === "PASS") assertGoalGatePass(root, task, cwd, from, { milestone });
      const tree = goalContract ? G.goalChangeHash(cwd) : { head: git(cwd, ["rev-parse", "HEAD"]).out.trim() || null, diff: null };
      const loadedContract = goalContract ? G.loadFrozenContract(id) : null;
      const pinnable = verdict === "PASS" && loadedContract?.ok && !isIntermediateMilestone(task, milestone) && G.pinnableTree(cwd, root, loadedContract.contract.base ?? task.base, loadedContract.contract);
      const scriptHashes = pinnable ? G.frozenScriptHashes(cwd, root, loadedContract.contract) : null;
      // Who gated: the resolve gate takes a PASS from role qa. Only a person may name the role.
      const named = !process.env.BH_AGENT && typeof flags.role === "string" ? flags.role : null;
      // An agent's role comes from its environment only: its --from is self-declared.
      const agentRun = Boolean(process.env.BH_AGENT || process.env.BH_ROLE);
      const agentRole = process.env.BH_ROLE === "review" || G.isIndependentQaName(process.env.BH_AGENT) ? "qa" : process.env.BH_ROLE || null;
      const gateRole = named ?? (agentRun ? agentRole : G.isIndependentQaName(from) ? "qa" : null);
      const gate = T.recordGate(root, id, { verdict, round: null, file, summary, from, role: gateRole, head: tree.head || null, diff: tree.diff || null, milestone, scriptHashes });
      completeNonWorktreeChild(root, id, from);
      // The QA rounds are a guardrail: past the limit, a person decides how to go on.
      const maxQaRounds = RZ.resilienceConfig().guardrails.maxQaRounds;
      let escalated = null;
      if (verdict === "CHANGES_REQUIRED" && maxQaRounds > 0 && gate.round > maxQaRounds) {
        escalated = `QA round ${gate.round} is past the ${maxQaRounds} rounds the guardrails allow: this needs the user's decision.`;
        T.post(root, id, { kind: "note", text: escalated, from, to: null });
      }
      return out(flags, { ...gate, escalated }, (g) => `Gate round ${g.round}: ${g.verdict} — ${g.summary}${escalated ? `\n${escalated}` : ""}`);
    }

    case "report": {
      const id = need(sub, 'bh report <task> [--step <n>] [--status done|partial|blocked|unknown] --file <path> "<summary>"');
      const summary = need(args.join(" "), 'bh report <task> [--step <n>] --file <path> "<summary>"');
      const file = need(typeof flags.file === "string" ? flags.file : "", 'bh report <task> --file <path> "<summary>"');
      const step = flags.step === undefined ? null : Number(flags.step);
      const status = typeof flags.status === "string" ? flags.status.toLowerCase() : "done";
      if (!T.REPORT_STATUSES.includes(status)) throw new UsageError(`--status is one of: ${T.REPORT_STATUSES.join(", ")}.`);
      const explicitImages = prepareBoardImages(flags.image, flags["image-label"], process.cwd());
      const from = flags.from ?? actor();
      const lateStopped = isLateStoppedReport(root, id, from);
      const { latest, diff } = reportReceipt(root, id, step, from);
      const beforeCount = T.board(root, id).length;
      const entry = T.report(root, id, { step, file, summary, from, to: flags.to ?? (process.env.BH_PARENT || null), status, receipt: compactReceipt(latest) });
      const isNewReport = T.board(root, id).length > beforeCount;
      try {
        let task = null;
        try { task = T.loadTask(root, id); } catch {}
        const md = T.readTaskFile(root, task, file) || readText(isAbsolute(file) ? file : join(root, file));
        if (md) K.recordSourcedFacts(root, resolveKnowledgeAgent(from), md);
      } catch {}
      if (!lateStopped) completeNonWorktreeChild(root, id, from);
      const reason = status === "done" && isNewReport ? dishonestDone(latest, diff) : "";
      if (reason) T.post(root, id, { kind: "flag", text: `Report says done without a passing check receipt on this tree (${reason})`, from, step });
      const reportImages = isNewReport ? collectReportImages(root, id, from, flags, explicitImages) : [];
      if (reportImages.length) {
        const paired = reportImages.some((x) => x.label === "Before") && reportImages.some((x) => x.label === "After");
        T.post(root, id, { kind: "note", text: paired ? "Before and after screenshots" : `Screenshots (${reportImages.length})`, from, step, images: reportImages });
      }
      const payload = { ...entry, ...(lateStopped ? { lateStopped: true, notifiedParent: false } : {}), ...(reportImages.length ? { images: reportImages } : {}) };
      return out(flags, payload, (e) => `${e.step ? `Reported step ${e.step}` : "Reported"}: ${e.text}${e.lateStopped ? " (saved to board; child already stopped)" : ""}`);
    }

    case "inbox": {
      const key = `${slug(process.env.BH_AGENT || "agent")}${myAddress() ? `-${fileKey(myAddress())}` : ""}`;
      const cursorFile = join(DATA, "inbox", `${key}.json`);
      const seen = readJson(cursorFile, {}) ?? {};
      const me = [myAddress(), process.env.BH_AGENT || null].filter(Boolean);
      const lead = Boolean(process.env.BH_LEAD);
      const tasks = flags.task ? [T.loadTask(root, flags.task)] : T.listTasks(root).filter((t) => t.status === "active" || t.status === "paused");
      const fresh = tasks.flatMap((t) => T.board(root, t.id, { kinds: ["done"] })
        .filter((e) => e.file && e.n > (seen[t.id] ?? 0) && (me.includes(e.to) || (lead && !e.to)))
        .map((e) => ({ task: t.id, ...e })));
      if (fresh.length && !flags.peek) withLock(cursorFile, () => {
        const cursor = readJson(cursorFile, {}) ?? {};
        for (const e of fresh) cursor[e.task] = Math.max(cursor[e.task] ?? 0, e.n);
        writeJson(cursorFile, cursor);
      });
      return out(flags, fresh, (l) => l.map(inboxLine).join("\n") || "No new reports.");
    }

    case "usage": {
      const since = typeof flags.since === "string" ? flags.since : "";
      const list = (flags.task ? T.usageOf(root, flags.task) : usageFiles()).filter((r) => !since || String(r.at) >= since);
      return out(flags, { rows: usageByModel(list) }, (x) => x.rows.map(usageLine).join("\n") || "No usage recorded.");
    }

    case "metrics": {
      const at = new Date();
      const tasks = T.listTasks(root, { all: true });
      const records = MX.dedupe([...usageFiles(), ...tasks.flatMap((t) => T.usageOf(root, t.id))]);
      const answer = MX.metrics({ records, tasks, agents: team.team().agents, prices: MX.readPrices(), window: flags.window, now: at, root });
      return out(flags, answer, (a) => (a.agents.length ? [...a.agents.map(metricLine), metricsTotalsLine(a.totals)].join("\n") : `No agent worked in ${a.window}.`));
    }

    case "plan": {
      if (sub === "new") {
        const idea = need(bodyText(flags, args), 'bh plan new "<idea>"');
        const seats = team.team().agents.filter(isSeat);
        // Planning seats are read-only: the picks should leave out skills that write or deploy.
        const roles = c.enabled("skills") ? skillRoles(seats, root).map((r) => ({ ...r, does: `${r.does} — a read-only planning seat: no write or deploy skills` })) : [];
        const picks = roles.length ? await C.pickSkills(c, idea, roles) : null;
        const plan = P.newPlan(root, { idea, title: flags.title, skills: skillRecord(seats.map((a) => team.knowledgeName(a)), picks) });
        // The plan's thread: a Task waiting in its planning stage until `bh plan task` starts it.
        const task = WT.createThread(root, { kind: "task", stage: "planning", plan: plan.id, title: plan.title, request: idea, by: myAddress() });
        plan.task = task.id;
        const saved = P.savePlan(root, plan);
        return out(flags, saved, (p) => `${p.id}: ${p.title} (thread ${p.task})\n${pickedLine(p.skills)}`);
      }
      if (sub === "list") return out(flags, P.listPlans(root, { all: Boolean(flags.all) }), (l) => l.map(P.planLine).join("\n") || "No plans yet.");
      // A plan answers to its own id or to its planning Task's.
      const given = need(args[0], `bh plan ${sub} <id>`);
      const id = WT.THREAD_ID_RE.test(given) ? need(T.loadTask(root, given).plan, `${given} has no plan: bh plan ${sub} <plan id>`) : given;
      const plan = P.loadPlan(root, id);
      if (sub === "seat") {
        // The user leaves a panel seat out of this plan, or brings it back.
        personOnly("The panel's seats");
        const seat = need(args[1], "bh plan seat <id> <seat> --off|--on").toLowerCase();
        const off = new Set(plan.off ?? []);
        if (flags.on) off.delete(seat);
        else off.add(seat);
        plan.off = [...off];
        P.savePlan(root, plan);
        return out(flags, { off: plan.off }, (x) => `Seats left out: ${x.off.join(", ") || "none"}.`);
      }
      if (sub === "show") {
        const open = P.openComments(plan);
        plan.asked = Q.forPlan(plan.id);
        return out(flags, plan, (p) => `${P.planLine(p)}${p.off?.length ? `\nThe user left these seats off the panel: ${p.off.join(", ")}.` : ""}\n\n${p.markdown || "(no draft yet)"}${open.length ? `\n## Open comments from the user\n${open.map((x) => `- ${x.line ? `line ${x.line} ("${x.quote}")` : "the plan"}: ${x.text}`).join("\n")}` : ""}`);
      }
      if (sub === "write") {
        P.writeDraft(plan, need(bodyText(flags, args.slice(1)), "bh plan write <id> --file draft.md"), { status: flags.status, title: flags.title });
        P.savePlan(root, plan);
        return out(flags, plan, (p) => `${p.id} round ${p.round}: ${p.status}.`);
      }
      if (sub === "comment") {
        const one = changeOne(P, plan, flags, () => args.slice(1).join(" ") || bodyText(flags, []));
        const x = one?.c ?? P.comment(plan, { line: flags.line ?? null, text: need(args.slice(1).join(" ") || bodyText(flags, []), 'bh plan comment <id> "<text>"') });
        P.savePlan(root, plan);
        return out(flags, x, () => one?.said ?? `Comment ${x.id} added.`);
      }
      if (sub === "resolve" && flags.comment !== undefined) {
        const x = P.resolveComment(plan, String(flags.comment));
        P.savePlan(root, plan);
        return out(flags, x, () => `Comment ${x.id} resolved.`);
      }
      if (sub === "resolve") {
        plan.comments = plan.comments.map((x) => ({ ...x, open: false }));
        P.savePlan(root, plan);
        return out(flags, plan, () => "Comments marked addressed.");
      }
      if (sub === "task") {
        const asMode = String(flags.as ?? (flags.goal ? "goal" : "task")).toLowerCase();
        if (asMode !== "task" && asMode !== "goal") throw new UsageError("bh plan task <id> [--as task|goal] [--max-spend USD]");
        const criteria = plan.goal?.criteria?.length ? plan.goal.criteria : P.criteriaFromMarkdown(plan.markdown);
        if (asMode === "goal") {
          if (plan.status !== "ready") throw new Error(`Plan ${plan.id} is ${plan.status}: finish planning (status ready) before starting as a Goal.`);
          if (!criteria.length) throw new Error(`Plan ${plan.id} has no DONE criteria: add \`### Done criteria\` or start it as a simple task.`);
          if (flags["no-git"]) throw new Error("Goals require git isolation (--worktree or --branch); --no-git is not allowed.");
        }
        const draft = planningTaskOf(root, plan);
        if (!draft && plan.status === "task" && plan.task) throw new Error(`Plan ${plan.id} already became ${plan.task}: it is not started twice.`);
        const { task, isolation } = startPlanned(root, plan, draft, { flags, asMode, criteria });
        plan.status = "task";
        plan.task = task.id;
        P.savePlan(root, plan);
        compactPending(root, { kind: "planned", plan: plan.id, reason: `plan ${plan.id} became ${asMode} ${task.id}`, task: task.id });
        const kickoff = writeKickoff(root, task, flags, planStepsText(plan));
        const leadOn = Boolean(flags.lead) || (process.env.BH_ROLE === "main" && !flags["no-lead"]);
        const lead = leadOn ? await launchLead(root, task, flags, kickoff) : null;
        return out(flags, { ...task, isolation, ...(lead && !lead.error ? { lead } : {}), ...(lead?.error ? { leadError: lead.error } : {}) }, (t) => [
          `${t.id}: ${t.title} (${asMode === "goal" ? `goal · ${t.goal.criteria.length} DONE criteria · $${t.goal.maxSpendUsd} ceiling` : `${t.steps.length} steps from the plan`})`,
          W.gitLine(t.git) || isolation,
          lead ? (lead.error ? `Its lead did not start: ${lead.error}` : `Its lead ${lead.name} started from .bot-herdr/threads/${t.id}/kickoff.md.`) : "",
        ].filter(Boolean).join("\n"));
      }
      if (sub === "archive" || sub === "unarchive") {
        plan.status = sub === "archive" ? "archived" : "grilling";
        P.savePlan(root, plan);
        // A plan's planning Task leaves the thread list with it, and comes back with it.
        const draft = planningTaskOf(root, plan);
        if (draft) T.updateTask(root, draft.id, (t) => Object.assign(t, { archived: sub === "archive" }));
        return out(flags, plan, () => `${plan.id} ${plan.status}.`);
      }
      if (sub === "delete") {
        const draft = planningTaskOf(root, plan);
        const gone = P.deletePlan(root, id);
        // A planning Task holds nothing but the plan: it goes too. A started one stays.
        if (draft) T.deleteTask(root, draft.id);
        return out(flags, draft ? { ...gone, task: draft.id } : gone, (g) => `Discarded ${g.deleted}.`);
      }
      throw new UsageError("bh plan new|list|show|write|comment|resolve|task|archive|delete");
    }

    case "goal": {
      const handled = await goalCli(root, sub, args, flags);
      if (handled !== null) return handled;
      const taskArg = WT.THREAD_ID_RE.test(args[0] ?? "") ? args[0] : T.currentTask(root)?.id;
      if (sub === "wake") {
        const woke = goalWake(root, need(taskArg, 'bh goal wake <id> [--reason R] [--message "<text>"]'), flags);
        return out(flags, woke, (x) => (x.woke ? `Started ${x.lead.name} for ${x.id} from a cycle handover.` : `${x.lead.name} is live${x.sent ? ": message sent" : ""}.`));
      }
      if (sub === "pause" || sub === "resume") {
        const t = goalPauseResume(root, need(taskArg, `bh goal ${sub} <id> [--reason R]`), sub, flags);
        if (sub === "resume") compactPending(root, { kind: "goal", task: t.id, iteration: t.goal.iteration ?? t.goal.cycle ?? 0, reason: `goal ${t.id} resumed` });
        const woke = sub === "resume" && (flags.wake || typeof flags.message === "string") ? goalWake(root, t.id, flags) : null;
        return out(flags, { ...t.goal, ...(woke ? { woke } : {}) }, () => `Goal ${t.id} is ${t.goal.state}${t.goal.status ? ` (${t.goal.status})` : ""} (task ${t.status}).`);
      }
      if (sub === "checkpoint") {
        const res = goalCheckpoint(root, need(args[0], CHECKPOINT_USAGE), flags);
        return out(flags, res, (x) => `Cycle ${x.cycle} of ${x.id} checkpointed (${x.result}): ${x.state}${x.nextWakeAt ? `, next wake ${x.nextWakeAt}` : ""}${x.reason ? ` (${x.reason})` : ""}. This lead exits after this turn.`);
      }
      if (sub === "progress") {
        const { runGoalProgressCli } = await import("./lib/goal-progress.mjs");
        return runGoalProgressCli({ root, task: args[0] ?? taskArg, flags, out });
      }
      if (sub === "status" || !sub) {
        need(taskArg, "bh goal status [<task>]");
        const st = G.goalStatus(root, taskArg);
        if (!st) throw new Error(`Task ${taskArg} is not a Goal.`);
        return out(flags, st, (s) => [
          `${s.task} [goal · ${s.status}] iter ${s.iteration} · $${s.budget.spendUsd.toFixed(2)}/$${s.budget.maxSpendUsd.toFixed(2)} · best ${s.bestScore}/${s.criteria.length}${s.bestCheckpoint ? ` (${s.bestCheckpoint})` : ""}`,
          ...s.criteria.map((c) => `  ${c.verdict === "PASS" ? "✓" : c.verdict === "PENDING" ? "…" : "✗"} ${c.id} [${c.kind}] ${c.text}${c.evidence ? ` — ${c.evidence}` : ""}`),
          ...(s.pendingAmendment ? [`  Pending amendment (${s.pendingAmendment.action} ${s.pendingAmendment.criterionId ?? ""}): ${s.pendingAmendment.text || "(drop)"} — ${s.pendingAmendment.reason}`] : []),
          ...(s.waiting ? [`  Waiting (${s.waiting.reason})${s.waiting.until ? ` until ${s.waiting.until}` : ""}`] : []),
        ].join("\n"));
      }
      if (sub === "verify") {
        need(taskArg, "bh goal verify [<task>]");
        const res = G.withGoalClaim(root, taskArg, () => G.verifyGoal(root, taskArg, {
          hypothesis: typeof flags.hypothesis === "string" ? flags.hypothesis : "",
          noRevert: Boolean(flags["no-revert"]),
        }));
        process.exitCode = res.verdict === "PASS" ? 0 : 1;
        return out(flags, res, (r) => [
          `Goal ${r.task} iter ${r.iteration}: ${r.verdict} (${r.passed.length}/${r.criteria.length} passed${r.pendingQa.length ? `, ${r.pendingQa.length} awaiting QA` : ""})${r.reverted ? ` — REVERTED to ${r.checkpointRef} (archived ${r.attemptRef})` : ""}`,
          ...r.criteria.map((c) => `  ${c.verdict === "PASS" ? "✓" : c.verdict === "PENDING" ? "…" : "✗"} ${c.id} [${c.kind}] ${c.observed}`),
        ].join("\n"));
      }
      if (sub === "log") {
        need(taskArg, "bh goal log [<task>] [--limit N]");
        const rows = T.iterations(root, taskArg, { limit: Number(flags.limit ?? 20) });
        return out(flags, rows, (l) => l.map(G.iterationLine).join("\n") || "No goal iterations yet.");
      }
      if (sub === "stop") {
        need(taskArg, `bh goal ${sub} [<task>]`);
        const t = G.setGoalState(root, taskArg, sub, { reason: typeof flags.reason === "string" ? flags.reason : null });
        return out(flags, t.goal, () => `Goal ${t.id} is ${t.goal.status} (task ${t.status}).`);
      }
      if (sub === "recover") {
        need(taskArg, "bh goal recover [<task>]");
        const r = G.recoverGoal(root, taskArg);
        if (!r.ok) process.exitCode = 1;
        return out(flags, r, (x) => (x.ok ? `Recovered Goal ${taskArg}: iter ${x.verified.iteration} ${x.verified.verdict}${x.clearedStaleClaim ? " (cleared stale claim)" : ""}${x.orphanedChildren.length ? ` (orphaned children: ${x.orphanedChildren.join(", ")})` : ""}.` : `Goal ${taskArg} recovery blocked: ${x.reason}`));
      }
      if (sub === "propose-amend") {
        const id = need(taskArg, "bh goal propose-amend <task> --criterion ID --action edit|drop|add [--text T] --reason R");
        const amd = G.proposeAmend(root, id, {
          criterionId: typeof flags.criterion === "string" ? flags.criterion : null,
          action: need(flags.action, "--action edit|drop|add"),
          text: typeof flags.text === "string" ? flags.text : "",
          kind: typeof flags.kind === "string" ? flags.kind : null,
          reason: need(flags.reason, "--reason"),
          by: flags.from ?? actor(),
        });
        return out(flags, amd, (a) => `Proposed amendment ${a.id} (${a.action} ${a.criterionId ?? ""}); Goal ${id} paused for user approval.`);
      }
      if (sub === "approve-amend") {
        personOnly("Approving a DONE criterion amendment");
        const id = need(taskArg, "bh goal approve-amend <task>");
        const res = G.approveAmend(root, id, { parseCriterion: P.parseCriterionLine });
        compactPending(root, { kind: "goal", task: id, reason: `goal ${id} amendment approved` });
        return out(flags, res, () => `Approved amendment on Goal ${id}; frozen DONE contract updated and Goal resumed.`);
      }
      if (sub === "reject-amend") {
        personOnly("Rejecting a DONE criterion amendment");
        const id = need(taskArg, "bh goal reject-amend <task>");
        const res = G.rejectAmend(root, id, { reason: typeof flags.reason === "string" ? flags.reason : "" });
        return out(flags, res, () => `Rejected amendment on Goal ${id}; original DONE contract remains frozen.`);
      }
      throw new UsageError("bh goal new|list|show|milestone|wake|checkpoint|pause|resume|archive|status|verify|log|progress|stop|recover|propose-amend|approve-amend|reject-amend");
    }

    case "issues":
    case "issue": {
      if (sub === "list") {
        const res = GH.listCachedIssues(root, {
          state: typeof flags.state === "string" ? flags.state : "open",
          label: typeof flags.label === "string" ? flags.label : null,
          repo: typeof flags.repo === "string" ? flags.repo : null,
        });
        return out(flags, res, (r) => [
          `${r.repo ?? "(no GitHub remote)"} (${r.transport}) — ${r.issues.length} ${r.state} issue${r.issues.length === 1 ? "" : "s"}${r.stale ? " [cache stale]" : ""}${r.error ? ` — ${r.error.message}` : ""}`,
          ...r.issues.map((i) => `  #${i.number}  ${i.triage ? `[${i.triage.decision}] ` : ""}${i.title}${i.labels.length ? ` (${i.labels.join(", ")})` : ""}`),
        ].join("\n"));
      }
      if (sub === "fetch" || !sub) {
        const res = await GH.fetchIssues(root, {
          state: typeof flags.state === "string" ? flags.state : "open",
          label: typeof flags.label === "string" ? flags.label : null,
          limit: Number(flags.limit ?? 30) || 30,
          repo: typeof flags.repo === "string" ? flags.repo : null,
        });
        return out(flags, res, (r) => [
          `${r.repo} (${r.transport}) — ${r.issues.length} ${r.state} issue${r.issues.length === 1 ? "" : "s"}:`,
          ...r.issues.map((i) => `  #${i.number}  ${i.triage ? `[${i.triage.decision}] ` : ""}${i.title}${i.labels.length ? ` (${i.labels.join(", ")})` : ""}`),
        ].join("\n"));
      }
      if (sub === "show") {
        const num = need(args[0], "bh issues show <number>");
        const res = await GH.showIssue(root, num, {
          repo: typeof flags.repo === "string" ? flags.repo : null,
          refresh: Boolean(flags.refresh),
        });
        return out(flags, res, (i) => [
          `#${i.number} [${i.state}] ${i.title}${i.url ? ` — ${i.url}` : ""}`,
          ...(i.triage ? [`Triage: ${i.triage.decision} (risk=${i.triage.risk}, effort=${i.triage.effort}) — ${i.triage.reason}`] : []),
          "",
          i.fencedBody,
          ...(i.fencedComments.length ? ["", "### Comments", ...i.fencedComments] : []),
        ].join("\n"));
      }
      if (sub === "triage") {
        const num = need(args[0], "bh issues triage <number> --decision accept|decline --reason R");
        const rec = await GH.triageIssue(root, num, {
          decision: need(flags.decision, "--decision accept|decline"),
          reason: need(flags.reason, "--reason"),
          risk: typeof flags.risk === "string" ? flags.risk : "medium",
          effort: typeof flags.effort === "string" ? flags.effort : "m",
          postComment: Boolean(flags["post-comment"]),
          close: Boolean(flags.close),
          by: flags.from ?? actor(),
          repo: typeof flags.repo === "string" ? flags.repo : null,
        });
        return out(flags, rec, (r) => `Issue #${r.number}: ${r.decision} (risk=${r.risk}, effort=${r.effort}) — ${r.reason}${r.postedComment ? " [comment posted]" : ""}${r.closed ? " [closed]" : ""}`);
      }
      if (sub === "bundle") {
        const nums = args.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0);
        need(nums.length || "", "bh issues bundle <n1> [n2 …] [--title T] [--ready|--goal] [--max-spend USD]");
        const plan = await GH.bundleIssues(root, nums, {
          title: typeof flags.title === "string" ? flags.title : null,
          ready: Boolean(flags.ready || flags.goal),
          maxSpendUsd: Number(flags["max-spend"] ?? G.DEFAULT_MAX_SPEND_USD),
          repo: typeof flags.repo === "string" ? flags.repo : null,
        });
        return out(flags, plan, (p) => `Bundled ${(p.issues ?? []).map((i) => `#${i.number}`).join(", ")} into plan ${p.id} (${p.status}): ${p.title}`);
      }
      if (sub === "screenshot") {
        const taskId = typeof flags.task === "string" ? flags.task : null;
        const shot = GH.captureTaskScreenshot(root, {
          taskId,
          url: typeof flags.url === "string" ? flags.url : null,
          htmlFile: typeof flags.html === "string" ? flags.html : null,
          file: typeof flags.file === "string" ? flags.file : null,
          outFile: typeof flags.out === "string" ? flags.out : null,
        });
        if (!shot.ok) process.exitCode = 1;
        return out(flags, shot, (s) => (s.ok ? `Screenshot saved: ${s.file} (preview: ${s.image})` : `Screenshot failed: ${s.error}`));
      }
      if (sub === "finish") {
        const taskId = /^[tg]-\d{8}-\w+$/.test(args[0] ?? "") ? args[0] : T.currentTask(root)?.id;
        need(taskId, "bh issues finish <taskId> [--screenshot P] [--draft-pr] [--no-close] [--base B]");
        const delivery = await GH.finishIssuesTask(root, taskId, {
          screenshot: typeof flags.screenshot === "string" ? flags.screenshot : null,
          draft: Boolean(flags["draft-pr"]),
          closeIssues: !flags["no-close"],
          base: typeof flags.base === "string" ? flags.base : null,
          repo: typeof flags.repo === "string" ? flags.repo : null,
          issueNumbers: Array.isArray(flags.issue) ? flags.issue : null,
        });
        return out(flags, delivery, (d) => `Opened PR #${d.prNumber}${d.prUrl ? ` (${d.prUrl})` : ""} for manual review & merge; closed ${d.closedIssues.map((n) => `#${n}`).join(", ") || "no issues"}.`);
      }
      throw new UsageError("bh issues list|fetch|show|triage|bundle|screenshot|finish");
    }

    // Redesign foundation (p-20261121-siir): Home, Threads and the audit are real; approvals and
    // review keep their placeholders until M6 lands their stores.
    case "ui-audit": {
      const { runUiAuditCli } = await import("./lib/ui-audit.mjs");
      return runUiAuditCli({ root, sub, args, flags, out });
    }

    case "nav": {
      const { runNavCli } = await import("./lib/nav.mjs");
      return runNavCli({ root, sub, args, flags, out });
    }

    case "thread": {
      const { runThreadCli } = await import("./lib/thread.mjs");
      return runThreadCli({ root, sub, args, flags, out });
    }

    case "approvals": {
      const { runApprovalsCli } = await import("./lib/approvals.mjs");
      return runApprovalsCli({ root, sub, args, flags, out });
    }

    case "review": {
      const { runReviewCli } = await import("./lib/review-comments.mjs");
      return runReviewCli({ root, sub, args, flags, out });
    }

    case "knowledge": {
      if (sub === "ask") {
        const question = need(args.join(" ") || bodyText(flags, []), 'bh knowledge ask "<question>"');
        const { agents, known } = team.team();
        const scout = agents.find((a) => a.role === "scout") ?? team.findMember("scout");
        const files = listProjectFiles(root);
        const repo = files.slice(0, 500).join("\n") + (files.length > 500 ? `\n… (${files.length - 500} more)` : "");
        const knowledge = K.list(root).map((k) => `## ${k.agent}\n${K.withNotes(root, k.agent)}`).filter(Boolean).join("\n\n") || "(no knowledge files yet)";
        const context = `# Knowledge files (.bot-herdr/knowledge)\n\n${knowledge}\n\n# Repository files\n${repo || "(none)"}`;
        const name = team.scoutName(root);
        const message = `${context}\n\n## Question\n${question}`;
        const sent = team.hc(["send", name, question.includes("\n") ? message : `Question: ${question}\n\n${context}`]);
        if (sent.code === 0) return out(flags, { started: false, reused: true, name }, () => `Asked ${name} (reused). Its answer will appear in the chat.`);
        const argv = team.agentArgv(scout, { mode: "lead", name });
        const r = team.hc(["run", "--bg", "--name", name, "--cwd", root, "--", ...argv, "--", message]);
        if (r.code !== 0) throw new Error(`couldn't start Scout: ${(r.err || r.out).trim()}`);
        return out(flags, { started: true, reused: false, name }, () => `Asked ${name}. Its answer will appear in the chat.`);
      }
      if (sub === "list") return out(flags, K.list(root), (l) => l.map((k) => `${k.agent}: ${k.entries} entries, ${k.chars} characters${k.over ? " (over the limit: rewrite it shorter)" : ""}`).join("\n") || "No knowledge yet.");
      if (sub === "search") return out(flags, K.search(root, args.join(" ")), (l) => l.join("\n") || "Nothing found.");
      if (sub === "inbox") {
        const task = flags.task ? T.loadTask(root, flags.task) : T.currentTask(root);
        if (!task) return out(flags, [], "No task to read reports from.");
        const files = [...new Set([
          ...task.steps.filter((s) => s.report?.file).map((s) => s.report.file),
          ...T.board(root, task.id, { kinds: ["done"] }).filter((e) => e.file).map((e) => e.file),
          ...(task.gates ?? []).map((g) => g.file).filter(Boolean),
        ])];
        const knownBullets = K.list(root).flatMap((k) => K.read(root, k.agent).split("\n").filter((l) => /^-\s/.test(l)).map((l) => l.replace(/^-\s+/, "").trim()));
        const known = new Set(knownBullets);
        const knownNorm = new Set(knownBullets.map((b) => K.normalizeEntryText(b)).filter(Boolean));
        const isKnown = (text) => {
          if (known.has(text)) return true;
          const norm = K.normalizeEntryText(text);
          if (norm && knownNorm.has(norm)) return true;
          const parsedNorm = K.normalizeEntryText(K.parseKnowledgeProposal(text).text);
          return Boolean(parsedNorm && knownNorm.has(parsedNorm));
        };
        const items = files.flatMap((file) => proposals(T.readTaskFile(root, task, file)).filter((text) => !isKnown(text)).map((text) => ({ text, file })));
        return out(flags, items, (l) => l.map((x) => `- ${x.text} — ${x.file}`).join("\n") || "No new proposals.");
      }
      if (sub === "add") {
        const agent = need(args[0], 'bh knowledge add <agent> "<fact>"');
        const fact = need(args.slice(1).join(" ") || bodyText(flags, []), 'bh knowledge add <agent> "<fact>"');
        const source = [flags.source ?? []].flat().find((s) => typeof s === "string") ?? null;
        const r = K.add(root, agent, fact, flags.section ?? "Facts", { source });
        return out(flags, r, () => (r.added ? `Recorded for ${agent}.` : "Already there.") + (r.chars > K.LIMIT ? ` The file is over ${K.LIMIT} characters: rewrite it shorter with bh knowledge write.` : ""));
      }
      if (sub === "note") {
        const [agent, entry, ...words] = args;
        return out(flags, K.note(root, need(agent, "bh knowledge note <agent> <entry> <note>"), need(entry, "entry"), need(words.join(" ") || bodyText(flags, []), "note")), () => "Note kept.");
      }
      if (sub === "unnote") {
        const gone = K.unnote(root, need(args[0], "bh knowledge unnote <agent> --at <time>"), need(flags.at, "--at"));
        return out(flags, { ok: gone }, () => (gone ? "Note taken back." : "No such note."));
      }
      if (sub === "write") {
        K.write(root, need(args[0], "bh knowledge write <agent> --file F"), need(bodyText(flags, args.slice(1)), "--file"));
        return out(flags, { ok: true }, "Saved; the version before is under archive/.");
      }
      const agent = sub;
      if (!agent) return out(flags, K.list(root), (l) => l.map((k) => `${k.agent} (${k.entries} entries)`).join("\n") || "No knowledge yet.");
      return out(flags, { agent, text: K.read(root, agent), notes: K.notes(root, agent) }, () => K.withNotes(root, agent) || `Nothing recorded for ${agent} yet.`);
    }

    case "learn": {
      if (sub === "list") return out(flags, L.listLessons(root), lessonsText);
      if (sub === "show") return out(flags, L.getLesson(root, need(args[0], "bh learn show <slug>")), (x) => x.markdown);
      if (sub === "candidates") {
        const listed = L.listCandidates(root, { all: Boolean(flags.all) });
        return out(flags, listed, (x) => x.candidates.map(candidateLine).join("\n") || "No unexplained decisions: the guides cover this project's plans, answers and knowledge.");
      }
      if (sub === "write") {
        const slug = need(args[0], 'bh learn write <slug> --file <md> --title T --summary S');
        const body = need(bodyText(flags, args.slice(1)), "the lesson body (--file <md>)");
        const saved = L.writeLesson(root, {
          slug,
          title: need(flags.title, "--title <title>"),
          summary: need(flags.summary, "--summary <one line>"),
          markdown: body,
          chapter: typeof flags.chapter === "string" ? flags.chapter : "architecture",
          whyRepo: typeof flags.why === "string" ? flags.why : "",
          sources: lessonSources(flags),
          links: lessonLinks(flags),
          readMins: flags["read-mins"] === undefined ? null : Number(flags["read-mins"]),
        });
        return out(flags, saved, (x) => `Saved ${x.slug}${x.archived ? " (the version before is archived)" : ""}.`);
      }
      if (sub === "read") {
        const marked = L.setLessonRead(root, need(args[0], "bh learn read <slug> [--unread]"), !flags.unread);
        return out(flags, marked, (x) => (x.read ? `Marked ${x.slug} read.` : `Marked ${x.slug} unread.`));
      }
      if (sub === "delete") {
        const gone = L.deleteLesson(root, need(args[0], "bh learn delete <slug>"));
        return out(flags, gone, (x) => `Deleted ${x.slug}; its words are kept in archive/.`);
      }
      if (sub === "html" || sub === "pdf") return lessonExport(flags, sub, root, args);
      throw new UsageError("bh learn list|show|write|read|delete|candidates|html|pdf …");
    }

    case "scripts":
    case "script": {
      if (!sub || sub === "list") return out(flags, S.scripts(root), (l) => l.map(S.scriptLine).join("\n").replaceAll("node {script}", "bh scripts run"));
      if (sub === "show") return out(flags, S.find(root, need(args[0], "bh scripts show <name>")), (s) => `${s.file}\n\n${readText(s.file)}`);
      if (sub === "run") process.exit(S.run(root, need(args[0], "bh scripts run <name> [args…]"), argv.slice(3)));
      if (sub === "save") return out(flags, { file: S.save(root, need(args[0], "bh scripts save <file>"), flags.name ?? null) }, (r) => `Saved ${r.file}.`);
      if (sub === "pick") {
        const step = need(args.join(" "), 'bh scripts pick "<step>"');
        const all = S.scripts(root);
        const picked = (await C.pickScripts(c, step, all)) ?? S.keywordPick(all, step);
        return out(flags, picked, (l) => l.map(S.scriptLine).join("\n").replaceAll("node {script}", "bh scripts run") || "No script fits; do it by hand.");
      }
      if (sub === "audit") {
        const res = S.auditScripts(root, { staleDays: Number(flags.days ?? 30) || 30, protectedPaths: G.activeGoalScriptPaths(root) });
        return out(flags, res, (a) => a.scripts.map((s) => `${s.name} [${s.status}] runs=${s.runs} age=${s.ageDays}d${s.reasons.length ? ` — ${s.reasons.join("; ")}` : ""}`).join("\n") || "No project scripts to audit.");
      }
      if (sub === "prune") {
        const names = flags.name ? [String(flags.name)] : args.length ? args : null;
        const res = S.pruneScripts(root, {
          staleDays: Number(flags.days ?? 30) || 30,
          names,
          dryRun: flags["dry-run"] === true,
          protectedPaths: G.activeGoalScriptPaths(root),
        });
        if (!res.dryRun && res.archived.length) K.pruneDeadScriptRefs(root, res.archived.map((a) => a.name));
        return out(flags, res, (r) => {
          const lines = [
            ...r.archived.map((a) => `${r.dryRun ? "Would archive" : "Archived"} ${a.name} (${a.status}) → ${a.archivePath}`),
            ...r.skipped.map((s) => `Skipped ${s.name}: ${s.reason}`),
          ];
          return lines.join("\n") || "No stale or broken project scripts to prune.";
        });
      }
      throw new UsageError("bh scripts [list|show|run|save|pick|audit|prune]");
    }

    case "check": {
      const task = flags["no-task"] ? null : flags.task ? T.loadTask(root, flags.task) : T.currentTask(root);
      const child = task ? W.childWorktree(task, process.cwd()) : null;
      const cwd = child ? child.path : W.taskCwd(task, root);
      const base = flags.base ?? child?.base ?? task?.base ?? null;
      const agent = flags.from ?? actor();
      const marker = task && !flags["no-task"] ? store(root, "tasks", task.id, `check-in-progress-${slug(agent)}.json`) : null;
      if (marker) writeJson(marker, { pid: process.pid, agent, cwd, startedAt: now() });
      let exitCode = 0;
      try {
        const checked = runChecks(cwd, base, { full: flags.full === true, suiteTimeoutMs: suiteTimeoutOf(flags) });
        const { lint, targeted, full, projectChecks, command, tier, ran, counts, anything, timedOut, timeoutSec, durations } = checked;
        const receipt = { at: now(), from: agent, step: process.env.BH_STEP ? Number(process.env.BH_STEP) : null, command: "bh check", base, head: git(cwd, ["rev-parse", "HEAD"]).out.trim() || null, diff: changeHash(cwd), ran, counts, tier, fallback: command || null, exit: checked.exit, outcome: checked.outcome, timedOut, timeoutSec, durations };
        if (projectChecks.length > 0) receipt.projectChecks = projectChecks;
        const t0 = Date.now();
        const integrity = flags["no-task"] ? { ok: true, findings: [] } : scanRepoIntegrity(cwd, base || "HEAD");
        durations.integrityMs = Date.now() - t0;
        durations.totalMs += durations.integrityMs;
        receipt.integrityFindings = integrity.findings;
        const ratchetFailure = task && !flags["no-task"] ? ratchetOf(T.checks(root, task.id), receipt) : "";
        if (ratchetFailure) Object.assign(receipt, { exit: 1, outcome: "fail", ratchetFailure });
        const exit = receipt.exit;
        const projOut = projectChecksReport(projectChecks);
        const rawOut = [lint.report, targeted.report, full?.out, projOut].filter(Boolean).join("\n");
        receipt.logFile = timedOut || exit !== 0 ? saveCheckLog(root, task ? `check-${task.id}` : "check", rawOut) : null;
        if (task) T.recordCheck(root, task.id, receipt);
        if (task && integrity.findings.length) postIntegrityFlags(root, task, integrity.findings, receipt);
        if (exit !== 0 && !timedOut && !task && !child && !inWorktree(cwd)) SCH.writeEvent(root, "test-fail", { source: "bh check", head: receipt.head, counts, from: receipt.from });
        if (flags.json) {
          console.log(JSON.stringify(receipt, null, 2));
          exitCode = exit;
        } else {
          const red = exit !== 0 && !timedOut;
          if (!red) {
            printCheckReports(lint, targeted);
            if (projOut) console.log(`\n${projOut}`);
          }
          if (full) console.log(`\n${flags.full === true ? "--full" : "No targeted test covered the change"}: ran the ${tier === "fast" ? "fast tier" : "full suite"} (${command})${red ? "" : `\n${tail(full.out, 40)}`}`);
          if (red) {
            console.log(`\n${digestLog(rawOut, { root: cwd, exit, maxLines: 40 }).summary}\nFull log: ${receipt.logFile}`);
            const failedProj = projectChecks.filter((c) => c.exit !== 0 && !c.timedOut);
            if (failedProj.length) console.log(`\n${projectChecksReport(failedProj)}`);
          }
          if (timedOut) console.log(`\nCheck timed out after ${timeoutSec} s. Full log: ${receipt.logFile}`);
          if (!anything) {
            console.log("\nNO CHECKS: nothing could verify these files");
            exitCode = 0;
          } else {
            console.log(`\n${ranLine(ran, full)}`);
            console.log(timedOut ? `UNKNOWN: timed out after ${timeoutSec} s` : verdictLine(exit, ran, counts, lint, projectChecks));
            if (ratchetFailure) console.log(`\nRATCHET: ${ratchetFailure}`);
            if (integrity.findings.length) console.log(`\n## Test integrity findings\n${integrity.findings.map((f) => `- ${findingLine(f)}`).join("\n")}`);
            exitCode = exit;
          }
        }
      } finally {
        if (marker) rmSync(marker, { force: true });
      }
      process.exit(exitCode);
    }

    case "ask": {
      let parsed;
      if (typeof flags.file === "string" || (!argv.slice(1).length && !process.stdin.isTTY)) parsed = Q.parseQuestions(bodyText(flags, []));
      else {
        const text = need(rest.join(" "), 'bh ask --file questions.md   or   bh ask "<question>" --option "A — meaning" --option "B"');
        const opts = (flags.option ?? []).map((o) => {
          const [label, ...meaning] = String(o).split(/\s+[—–-]{1,2}\s+/);
          return { label: label.replace(/\s*\(Recommended\)\s*/i, ""), meaning: meaning.join(" — "), recommended: /\(Recommended\)/i.test(label), mockup: null };
        });
        parsed = { intro: "", questions: [{ seat: null, text, options: opts, multi: Boolean(flags.multi) }], warnings: [] };
      }
      if (parsed.warnings.length) return refuseAsk(flags, parsed.warnings);
      const from = flags.as ?? myAddress();
      if (!from) throw new Error("bh ask needs to know who is asking: run it in a herdr terminal (HC_TERMINAL_ID), or pass --as <address>.");
      const thread = typeof flags.thread === "string" ? flags.thread : (process.env.BH_THREAD || null);
      const q = Q.ask({ title: flags.title ?? null, intro: parsed.intro, questions: parsed.questions, from, fromName: flags.from ?? null, cwd: root, plan: typeof flags.plan === "string" ? flags.plan : null, thread });
      const { drawn, failed } = Q.drawMockups(q);
      return out(flags, { ...q, drawn, failed }, askedText);
    }

    case "answer": {
      // Used by the chat: `bh answer <id> --file answers.json`. Saves the answers and sends them to the asker.
      const id = need(sub, "bh answer <id> --file answers.json");
      const answers = JSON.parse(bodyText(flags, []));
      const q = Q.answer(id, answers);
      const text = Q.answersText(q);
      // The thread's conversation keeps the Q&A verbatim; a log that can't be written never loses the answers.
      try {
        convo.appendTurn(q.cwd || root, q.thread ?? "main", { role: "system", from: "Questions", text, tools: [], ref: q.id });
      } catch {}
      const r = team.hc(["send", q.from, text]);
      const goal = answeredGoal(q.cwd || root, q);
      return out(flags, { ok: r.code === 0, error: r.code === 0 ? null : (r.err || r.out).trim(), ...(goal ? { goal } : {}) }, (x) => (x.ok ? "Sent." : `Saved, but couldn't send: ${x.error}`));
    }

    case "answers":
      return out(flags, Q.loadQuestion(need(sub, "bh answers <id>")), (q) => (q.status === "answered" ? Q.answersText(q) : "Not answered yet."));

    case "reply": {
      const text = need(bodyText(flags, rest), 'bh reply "<markdown>"  or  bh reply --file reply.md');
      const who = flags.as ?? myAddress();
      if (!who) throw new Error("bh reply needs HC_TERMINAL_ID (run it in a herdr terminal) or --as <address>.");
      const key = fileKey(who);
      // The log is the chat's source of truth and is written first: a reply typed by hand is never
      // shadowed by an older log, and the `.md` stays as the display copy it has always been.
      logReply(join(DATA, "replies", `${key}.jsonl`), { at: now(), kind: "reply", name: flags.from ?? flags.name ?? null, text: text.trim(), thread: typeof flags.thread === "string" ? flags.thread : (process.env.BH_THREAD || null) });
      const file = join(DATA, "replies", `${key}.md`);
      writeText(file, replyText(text));
      return out(flags, { file }, "Saved: the chat shows it as your reply.");
    }

    case "team": {
      if (sub === "save") {
        personOnly("The team");
        const saved = JSON.parse(need(bodyText(flags, []), "bh team save --data <roster>"));
        const known = saved.known ?? [];
        const candidates = roster(saved.agents ?? [], known);
        const doctor = DOC.checkTeamSave(candidates, accessOf());
        if (doctor.blocked.length) throw new Error(blockedText(doctor.blocked));
        writeJson(join(DATA, "agents.json"), { agents: saved.agents ?? [], known });
        const written = team.sync(root);
        const probing = backgroundProbes(root, doctor.unprobed, candidates, known);
        return out(flags, { ok: true, templates: written.map((t) => t.name), doctor: { ...doctor, probing } }, (x) => [`Saved. Templates: ${x.templates.join(", ") || "none"}.`, ...doctor.warnings.map((w) => `Warning: ${w}`)].join("\n"));
      }
      const { agents, known } = team.team();
      return out(flags, { agents, known }, () => agents.map((a) => `${a.name}${a.lead ? " (leads)" : ""}: ${argvOf(a, known).join(" ")}`).join("\n"));
    }

    case "sync": {
      const written = team.sync(root);
      return out(flags, written, (l) => `Templates in ${team.templatesDir()}: ${l.map((t) => t.name).join(", ") || "none"}`);
    }

    case "brief": {
      const a = team.findMember(need(sub, "bh brief <agent>"));
      return console.log(team.brief(a, { mode: flags.mode ?? (a.lead ? "lead" : "child"), parent: flags.parent ?? null, task: flags.task ?? null, plan: flags.panel ?? flags.plan ?? null, step: flags.step ?? null, root, name: flags.name ?? null }));
    }

    case "spawn": {
      const a = team.findMember(need(sub, 'bh spawn <agent> --name <short> "<brief>"'));
      const { known } = team.team();
      const name = slug(flags.name ?? `${slug(a.name)}-${Math.random().toString(36).slice(2, 5)}`);
      const task = flags.task ?? null;
      if (task) {
        refuseWrongThread(task, "bh spawn --task");
        refuseStaleLead(root, task, "bh spawn --task");
      }
      const mode = flags.panel ? "panel" : flags.review ? "review" : "child";
      const plan = typeof flags.panel === "string" ? flags.panel : flags.plan ?? null;
      // An editing worker starts only from a valid Work Order: checked before any limit, worktree or hc.
      const order = workOrder(flags, { required: mode === "child" && (Boolean(roleOf(a.role)?.edits) || a.role === "custom") });
      const typed = flags.order === "-" && !args.length ? "" : bodyText(flags, args);
      const text = order ? typed : need(freeBrief(flags, typed), 'bh spawn <agent> --name <short> "<brief>"');
      const thread = typeof flags.thread === "string" ? flags.thread : task ?? (process.env.BH_THREAD || null);
      // What the classifier reads: the typed brief, and the order's objective and steps.
      const spec = order ? [text, order.objective, ...order.steps].filter(Boolean).join("\n") : text;
      const added = Array.isArray(flags.skill) ? flags.skill : typeof flags.skill === "string" ? [flags.skill] : [];
      if (added.length && !task && !plan) throw new Error("bh spawn --skill needs --task <id> or --panel <plan>, so the skill is recorded on it.");
      // The engine's own limits, checked atomically with a `starting` reservation under spawn.lock.
      // Read-only panel/review/scout spawns do not edit the main tree, so they do not require git isolation.
      const readOnly = mode !== "child" || (!roleOf(a.role)?.edits && a.role !== "custom");
      const editing = mode === "child" && (Boolean(roleOf(a.role)?.edits) || a.role === "custom") && !flags.shared;
      const stepNum = flags.step ? Number(flags.step) : null;
      if (task && flags.step) {
        const target = T.loadTask(root, task);
        if (!(target.steps ?? []).some((s) => s.n === stepNum)) {
          throw new Error(`Task ${target.id} has no step ${flags.step}. It has ${(target.steps ?? []).length}.`);
        }
      }
      const { guard, reserved } = reserveSpawn(root, { task, name, agentName: a.name, mode, step: stepNum, writeScope: order?.write_scope ?? null, readOnly, editing });
      let worktree = null;
      let current = null;
      let promoted = false;
      try {
        process.env.BH_SPAWN_DEPTH = String(guard.depth); // every child it starts sees one level deeper
        if (order && task) WO.saveOrder(root, task, name, order);
        const id = team.knowledgeName(a);
        // `--skill` is for a skill the agent reported missing (a blocker): it joins the picks.
        if (added.length && task) T.updateTask(root, task, (t) => { t.skills = T.addSkills(t.skills, id, added); });
        if (added.length && plan && !task) {
          const p = P.loadPlan(root, plan);
          p.skills = T.addSkills(p.skills, id, added);
          P.savePlan(root, p);
        }
        let effort = a.effort;
        let routed = null;
        let pickedScripts = [];
        const context = task ? T.loadTask(root, task).request : "";
        if (mode === "child") {
          const allScripts = S.scripts(root);
          const result = await C.scoreEffortAndScripts(c, spec, { context, candidates: allScripts, wantEffort: flags.effort === "auto", wantScripts: true });
          if (flags.effort === "auto") ({ effort, routed } = routedEffort(result.effort, a, c.config.thresholds));
          pickedScripts = result.scripts ?? S.keywordPick(allScripts, spec, 3);
        } else if (flags.effort === "auto") {
          const result = await C.scoreEffortAndScripts(c, spec, { context, wantScripts: false });
          ({ effort, routed } = routedEffort(result.effort, a, c.config.thresholds));
        }
        if (typeof flags.effort === "string" && flags.effort !== "auto") effort = flags.effort;
        current = task ? T.loadTask(root, task) : null;
        const entry = current?.skills?.[id] ?? (!task && plan ? P.loadPlan(root, plan).skills?.[id] : null) ?? null;
        const agent = team.withAllowlist({ ...a, ...(flags.model ? { model: flags.model } : {}) }, entry);
        const parent = myAddress();
        const made = editing ? W.createChildWorktree({ task: current, name, cwd: W.taskCwd(current, root), root }) : "";
        worktree = made && typeof made === "object" ? made : null;
        // A task with a worktree: its agents run there; one of them, in its own.
        const cwd = worktree ? worktree.path : flags.cwd ?? (current ? W.taskCwd(current, root) : root);
        const isolation = worktree ? `${name} works in its own worktree ${worktree.path} (branch ${worktree.branch}); merge it with bh merge ${name} --task ${task}` : typeof made === "string" ? made : "";
        const review = mode === "review" && current ? await reviewContext(root, current, cwd) : "";
        // The brief (agent.mjs writes it) carries the report's path and commands; this only says who
        // the child is, what it works on, and where the report's contract is.
        const about = [
          `You are ${name}.`,
          task ? `Your task is ${task} (bh task show ${task}); post on its board with --from ${name}.` : "",
          flags.panel ? `The plan is ${flags.panel} (bh plan show ${flags.panel}).` : "",
          "When done or stuck, report as your brief's `## Reporting` says.",
        ].filter(Boolean).join(" ");
        // A shared script is run with `bh scripts run <name>`; its own usage line says the arguments.
        const scriptLine = (s) => {
          const usage = String(s.usage ?? "").replace(/\bnode\s+(\{script\}|[\w.-]+)/g, "bh scripts run $1").replaceAll("{script}", s.name);
          return `- \`bh scripts run ${s.name}\` — ${s.purpose || "no purpose line"}${usage ? ` · usage: \`${usage}\`` : ""}`;
        };
        const suggested = pickedScripts.length
          ? ["## Suggested scripts", ...pickedScripts.slice(0, 3).map(scriptLine)].join("\n")
          : "";
        const first = [text, order ? WO.renderOrder(order) : "", `(${about})`, review, suggested].filter(Boolean).join("\n\n");
        const beforeShot = a.role === "design" && task ? captureBeforeShot(root, task, current, name, flags) : null;
        let r;
        if (team.runsHeadless(agent)) {
          // The agent terminal: it runs the harness headless, writes its own brief, and reports
          // its status, so hc wait sees each turn end.
          const argv = team.agentArgv(agent, { mode, name, parent, task, step: flags.step ?? null, plan, effort, model: flags.model ?? null, depth: guard.depth, thread });
          r = team.hc(["run", "--bg", "--name", name, "--cwd", cwd, "--", ...argv, "--", first]);
        } else {
          // The template carries the generic brief (role, team, knowledge); this run's specifics go
          // with the task, so one template per agent and mode serves every spawn.
          const body = team.brief(agent, { mode, root, parent, task, plan, step: flags.step ?? null, name, worktree, stopIf: order?.stop_if ?? null });
          const variant = [slug(a.name), mode !== "child" ? mode : "", flags.model ? slug(flags.model) : "", effort !== a.effort ? effort : ""].filter(Boolean).join("-");
          // hc runs a template's `command:` through `sh -c`, which Windows doesn't have: there the
          // command goes to hc run as argv instead.
          const launchRole = mode === "child" ? "child" : mode;
          const template = process.platform === "win32" ? null : team.writeTemplate(agent, known, { name: mode === "child" && variant === slug(a.name) ? variant : `bh-${variant}`, body, effort, role: launchRole, root });
          const rawArgv = argvOf(agent, known, { effort });
          const fallbackArgv = agent.harness === "claude" ? buildClaudeLaunchArgs({ argv: rawArgv, agent, role: launchRole, cwd, root }) : rawArgv;
          r = template
            ? team.hc(["run", "--bg", "--name", name, "--cwd", cwd, template.name, first])
            : team.hc(["run", "--bg", "--name", name, "--cwd", cwd, "--", ...withPrompt(fallbackArgv, first), `${body}\n\n${first}`]);
        }
        if (r.code !== 0) throw new Error(`hc run failed: ${(r.err || r.out).trim()}`);
        const address = parseHcAddress(r.out);
        promoteReservation(root, task, reserved, {
          state: "open",
          ...(worktree ? { branch: worktree.branch, path: worktree.path, base: worktree.base } : {}),
          ...(address ? { address } : {}),
          ...(beforeShot ? { beforeShot } : {}),
        });
        promoted = true;
        if (task && beforeShot) T.updateTask(root, task, (t) => {
          t.uiShots = { ...(t.uiShots ?? {}), [name]: beforeShot };
        });
        if (task && flags.step) T.updateTask(root, task, (t) => {
          const step = T.moveStep(t, flags.step, "start", { agent: name });
          step.skills = { pinned: [...(a.skills ?? [])], picked: entry?.picked ?? [], added: entry?.added ?? [], fallback: !Array.isArray(entry?.picked) };
        });
        return out(flags, { name, agent: a.name, effort, routed, isolation, ...(beforeShot ? { beforeShot } : {}), hc: r.out.trim() }, (x) => `Started ${x.name} (${x.agent}${x.effort ? `, effort ${x.effort}` : ""}${x.routed ? `; routed: ${x.routed}` : ""}). Wait with hc wait --children any.${x.isolation ? `\n${x.isolation}` : ""}`);
      } catch (err) {
        if (!promoted) {
          try {
            removeReservation(root, task, reserved);
          } catch {}
          if (worktree) {
            try {
              W.removeChildWorktree({ child: worktree, cwd: W.taskCwd(current, root) });
            } catch {}
          }
        }
        throw err;
      }
    }

    case "merge": {
      const name = need(sub, "bh merge <name> --task <id> [--drop] [--allow-outside <file>]…");
      const id = need(flags.task, "bh merge <name> --task <id> [--drop]");
      refuseStaleLead(root, id, "bh merge");
      const task = T.loadTask(root, id);
      const child = (task.children ?? []).find((c) => c.name === name);
      if (!child) throw new Error(`Task ${id} has no child ${name}.`);
      const cwd = W.taskCwd(task, root);
      if (flags.drop) {
        // The work is discarded, but never lost: its branch tip keeps a rollback ref.
        const kept = W.saveRollbackRef({ task: id, child, cwd });
        const gone = W.removeChildWorktree({ child, cwd });
        T.updateTask(root, id, (t) => {
          const c = (t.children ?? []).find((x) => x.name === name);
          if (c) Object.assign(c, { state: "dropped", droppedAt: now(), rollback: kept.ref ?? null });
        });
        return out(flags, { ...child, state: "dropped", rollback: kept.ref ?? null, error: gone || null }, (x) => (gone ? `${x.error}: ${name} is dropped${x.rollback ? ` (its tip is kept at ${x.rollback})` : ""}.` : `Dropped ${name}: its worktree and branch are gone${x.rollback ? `; its tip is kept at ${x.rollback}` : ""}.`));
      }
      const writeScope = WO.loadOrder(root, id, name)?.write_scope ?? child.writeScope ?? null;
      const merged = W.mergeChild({ child, cwd, writeScope, allowOutside: (flags["allow-outside"] ?? []).map(String) });
      if (merged.refused) throw new Error(`Not merged: ${merged.refused}. The task's tree is unchanged.`);
      if (merged.message) return out(flags, { ...child, message: merged.message }, () => merged.message);
      // Keep the child's tip before its branch goes, so a bad merge can always be undone.
      const kept = W.saveRollbackRef({ task: id, child, cwd });
      T.updateTask(root, id, (t) => {
        const c = (t.children ?? []).find((x) => x.name === name);
        if (c) Object.assign(c, { state: "merged", mergedAt: now(), stat: merged.stat, rollback: kept.ref ?? null });
      });
      T.post(root, id, { kind: "done", text: `Merged ${name}: ${merged.stat.files} files, +${merged.stat.added} −${merged.stat.removed}`, from: flags.from ?? actor(), step: child.step ?? null });
      const gone = W.removeChildWorktree({ child, cwd });
      const keptLine = kept.ref ? ` Its tip is kept at ${kept.ref} for a rollback.` : "";
      return out(flags, { ...child, state: "merged", stat: merged.stat, rollback: kept.ref ?? null, error: gone || null }, (x) => `Merged ${name}: ${merged.stat.files} files, +${merged.stat.added} −${merged.stat.removed}. ${gone ? gone : "Its worktree and branch are gone; the changes are staged in the task's tree."}${keptLine}`);
    }

    case "resilience": {
      if (!sub || sub === "status") {
        const state = resilienceStatus(root, flags);
        return out(flags, state, (s) => {
          const lines = [`Resilience: ${s.config.autonomy}${s.config.fallbacks.length ? `; fallbacks ${s.config.fallbacks.map((f) => `${f.harness}${f.model ? ` ${f.model}` : ""}`).join(" → ")}` : "; no fallbacks set"}.`];
          lines.push(s.cooldowns.length ? s.cooldowns.map((c) => `Cooling down: ${c.key} (${c.kind}${c.reason ? `, ${c.reason}` : ""}) until ${c.until} — ${Math.ceil(c.remainingMs / 60000)} min left`).join("\n") : "Nothing is cooling down.");
          if (s.activeFailovers.length) lines.push(...s.activeFailovers.map((f) => `Failover: ${f.agent ?? "an agent"} ${f.from} → ${f.to} (${f.reason})`));
          if (s.task) lines.push(`Task ${s.task.id} (${s.task.status}): $${s.task.spendUsd.toFixed(2)} of $${s.task.maxTaskSpendUsd}, ${s.task.turns} turns on the current step${s.task.breaker ? `; breaker: ${s.task.breaker}` : ""}.`);
          return lines.join("\n");
        });
      }
      if (sub === "save") {
        personOnly("Resilience settings");
        const patch = JSON.parse(need(bodyText(flags, []), "bh resilience save --data <json>"));
        const config = RZ.saveResilienceConfig(patch);
        return out(flags, { ok: true, config }, (x) => `Saved: ${x.config.autonomy} mode, ${x.config.fallbacks.length} fallback${x.config.fallbacks.length === 1 ? "" : "s"}.`);
      }
      if (sub === "reset") {
        const { cleared, failovers } = RZ.clearCooldowns(args[0] ?? null);
        cancelAllQuotaRetries(root);
        return out(flags, { ok: true, cleared }, (x) => (x.cleared ? `Cleared ${x.cleared} cooldown${x.cleared === 1 ? "" : "s"}${failovers ? ` and ${failovers} failover${failovers === 1 ? "" : "s"}` : ""}.` : "Nothing was cooling down for that key."));
      }
      if (sub === "pause") {
        const task = guardTask(root, flags);
        need(task, "bh resilience pause [--task <id>]");
        const saved = T.updateTask(root, task.id, (t) => T.setStatus(t, "paused"));
        cancelQuotaRetry(root, saved.id);
        return out(flags, { ok: true, id: saved.id, status: saved.status }, (x) => `${x.id} is ${x.status}.`);
      }
      throw new UsageError("bh resilience [status|save|reset|pause]");
    }

    case "improve": {
      const window = Number(flags.window ?? 10) || 10;
      if (!sub || sub === "analyze") return out(flags, IM.analyze(root, { window }), analyzeText);
      if (sub === "fold") {
        const opts = { dryRun: flags["dry-run"] === true };
        const folded = args[0] ? [K.fold(root, args[0], opts)] : K.foldAll(root, opts);
        return out(flags, folded, (list) => list.map(foldLine).join("\n") || "No knowledge files to fold.");
      }
      if (sub === "prune") {
        const res = IM.pruneAll(root, {
          staleDays: Number(flags.days ?? 30) || 30,
          dryRun: flags["dry-run"] === true,
          protectedPaths: G.activeGoalScriptPaths(root),
        });
        return out(flags, res, (r) => [
          ...r.knowledge.map(foldLine),
          ...r.scripts.archived.map((a) => `${r.dryRun ? "Would archive" : "Archived"} script ${a.name} (${a.status}) → ${a.archivePath}`),
          ...r.scripts.skipped.map((s) => `Skipped script ${s.name}: ${s.reason}`),
        ].join("\n") || "Everything is already clean.");
      }
      if (sub === "check-diff") {
        const verdict = IM.verifyBranchSafety(root, flags.base ?? "main", flags.target ?? "HEAD");
        out(flags, verdict, (v) => (v.ok ? `OK: ${v.files.length} file${v.files.length === 1 ? "" : "s"} changed, no protected file or guard is touched.` : ["Not allowed:", ...v.violations.map((x) => `- [${x.rule}] ${x.file}${x.detail ? ` — ${x.detail}` : ""}`)].join("\n")));
        if (!verdict.ok) process.exitCode = 1;
        return;
      }
      if (sub === "eval") {
        const hasRef = typeof flags.branch === "string" || typeof flags.target === "string";
        const ref = typeof flags.branch === "string" ? flags.branch : typeof flags.target === "string" ? flags.target : "HEAD";
        const setFile = typeof flags.set === "string" ? flags.set : null;
        const limit = Number(flags.limit ?? 0) || 0;
        const replay = flags.replay === true;
        if (hasRef && flags.current === true) {
          const current = IE.runImproveEval({ root, candidateRef: "HEAD", setFile, limit, replay });
          const candidate = IE.runImproveEval({ root, candidateRef: ref, setFile, limit, replay });
          const held = candidate.score >= current.score;
          const detail = IE.formatEvalComparison(candidate, current);
          const result = { ok: held, held, candidate, current, detail };
          out(flags, result, (r) => `${r.detail}\n${IE.formatEvalSummary(r.candidate)}\n${IE.formatEvalSummary(r.current)}`);
          if (!held) process.exitCode = 1;
          return;
        }
        const res = IE.runImproveEval({ root, candidateRef: ref, setFile, limit, replay });
        return out(flags, res, IE.formatEvalSummary);
      }
      if (sub === "apply") {
        const result = IM.applyExperiment(root, {
          branch: need(flags.branch, "bh improve apply --branch bh/improve-<name> [--title T] [--no-install] [--eval] [--set <file>] [--replay]"),
          title: flags.title ?? "",
          install: flags["no-install"] !== true,
          window,
          eval: flags.eval === true || typeof flags.set === "string",
          evalSetFile: typeof flags.set === "string" ? flags.set : null,
          evalReplay: flags.replay === true,
        });
        out(flags, result, improveLine);
        if (!result.ok) process.exitCode = 1;
        return;
      }
      if (sub === "verify") {
        const result = IM.verifyExperiment(root, { id: flags.id ?? null, window, autoRollback: flags["no-rollback"] !== true, install: flags["no-install"] !== true });
        out(flags, result, verifyLine);
        if (!result.ok) process.exitCode = 1;
        return;
      }
      if (sub === "rollback") {
        const result = IM.rollbackExperiment(root, { id: args[0] ?? flags.id ?? null, reason: flags.reason ?? "Manual rollback", install: flags["no-install"] !== true });
        return out(flags, result, (r) => `Rolled back ${r.id}: commit ${r.rollbackCommit}; ${r.installed ? "the mod is installed from the rolled-back tree" : "install did not run"}. Self-improvement is paused until the user runs bh improve resume.`);
      }
      if (sub === "history") return out(flags, IM.listExperiments(root, { limit: Number(flags.limit ?? 20) || 20 }), (list) => list.map(experimentLine).join("\n") || "No self-improvement experiments yet.");
      if (sub === "save-check") {
        const analysis = IM.analyze(root, { window });
        const finding = analysis.findings.find((f) => f.kind === "repeated_mistakes");
        const list = finding?.draftedChecks ?? (finding?.draftedCheck ? [finding.draftedCheck] : []);
        const pick = flags.name ? list.find((c) => c.name === String(flags.name)) : list[Number(flags.index ?? 0) || 0];
        if (!pick) throw new UsageError("No drafted repeated-mistake check matched to save.");
        const file = IM.saveProjectCheck(root, pick);
        return out(flags, { saved: file, check: pick }, (r) => `Saved project check ${r.check.name} → ${r.saved}`);
      }
      if (sub === "resume") {
        personOnly("Self-improvement resume");
        const state = IM.setPaused(root, false, null, null);
        return out(flags, { ok: true, ...state }, "Self-improvement resumed: bh improve apply runs again.");
      }
      throw new UsageError("bh improve [analyze|fold|prune|check-diff|eval|apply|verify|rollback|history|save-check|resume]");
    }

    case "classify": {
      const text = args.join(" ") || bodyText(flags, []);
      if (sub === "route") return out(flags, await C.route(c, text), (r) => `${r.route}${r.probability !== null ? ` (${r.probability.toFixed(2)})` : ""} by ${r.by}`);
      if (sub === "triage") {
        const t = await C.triage(c, need(text, 'bh classify triage "<request>"'));
        return out(flags, { ...t, track: C.trackFor(t) }, (x) => JSON.stringify(x));
      }
      if (sub === "effort") {
        const s = await C.scoreEffort(c, need(text, 'bh classify effort "<step>"'));
        return out(flags, s, (x) => (x ? `${x.level} (${x.confidence.toFixed(2)})` : "The classifier is off: the configured effort applies."));
      }
      if (sub === "qa-risk") {
        const task = flags.task ? T.loadTask(root, flags.task) : null;
        const child = task ? W.childWorktree(task, process.cwd()) : null;
        const cwd = child ? child.path : task ? W.taskCwd(task, root) : root;
        const { files, diff, untracked } = changes(cwd, flags.base ?? child?.base ?? task?.base);
        const risk = await C.qaRisk(c, { files, diff, untracked, root: cwd, request: task?.request, bugfix: task?.triage?.kind === "bugfix" });
        if (task) T.updateTask(root, flags.task, (t) => {
          t.qa = risk;
        });
        const { qaRiskBrief } = await import("./classifier/qa-risk.mjs");
        return out(flags, risk, () => qaRiskBrief(risk));
      }
      if (sub === "status") return out(flags, { enabled: c.config.enabled, host: c.target.name, model: c.target.model, key: Boolean(c.target.key) }, (x) => `Classifier ${x.enabled ? "on" : "off"}; ${x.host} ${x.model}; key ${x.key ? "found" : "missing"}.`);
      throw new UsageError("bh classify route|triage|effort|qa-risk|status");
    }

    case "config": {
      // Settings → Classifier. The key never comes back out: only whether one is set.
      const file = join(DATA, "config.json");
      const saved = readJson(file, {}) ?? {};
      if (typeof flags.data === "string" || typeof flags.file === "string") {
        personOnly("The classifier");
        const patch = JSON.parse(bodyText(flags, []));
        const was = saved.classifier ?? {};
        const next = { ...was, ...patch, features: { ...(was.features ?? {}), ...(patch.features ?? {}) }, thresholds: { ...(was.thresholds ?? {}), ...(patch.thresholds ?? {}) } };
        if (patch.key === undefined) next.key = was.key ?? "";
        writeJson(file, { ...saved, classifier: next });
      }
      const config = C.classifierConfig();
      const t = C.target(config);
      const shown = { ...config, key: Boolean(config.key), keyFound: Boolean(t.key), openrouterKey: Boolean(String(config.key || process.env[C.HOSTS.openrouter.env] || "").trim()), using: t.name, harnessReady: Boolean(C.onHarness(config)), harnesses: Object.keys(C.CLASSIFIER_HARNESSES), hosts: Object.fromEntries(Object.entries(C.HOSTS).map(([k, h]) => [k, { label: h.label, env: h.env, model: h.model }])) };
      return out(flags, shown, (x) => `Classifier ${x.enabled ? "on" : "off"}; kind ${x.kind || "(host)"} (using ${x.using}); key ${x.keyFound ? "found" : "missing"}.`);
    }

    case "questions":
      return out(flags, Q.openQuestions(), (l) => l.map((q) => `${q.id}: ${q.title ?? q.questions[0]?.text ?? ""}`).join("\n") || "No open questions.");

    case "harness": {
      // Adds a harness herdr doesn't know to <app home>/programs.json, so it is listed everywhere.
      if (sub !== "add") throw new UsageError('bh harness add <key> --name "<Name>" --run "<command and arguments>"');
      personOnly("The harness table");
      const key = slug(need(args[0], "bh harness add <key> …"));
      const run = String(need(flags.run, '--run "<command>"')).trim().split(/\s+/).filter(Boolean);
      const file = join(APP_HOME, "programs.json");
      const table = readJson(file, {}) ?? {};
      table.programs ??= {};
      table.programs[key] = { tile: "#1c1d21", color: "#ffffff", ...(table.programs[key] ?? {}), name: String(flags.name ?? key), run };
      writeJson(file, table);
      return out(flags, { key, ...table.programs[key] }, (x) => `Added ${x.name} (${x.run.join(" ")}). herdr lists it within a minute.`);
    }

    case "open": {
      // Opens a file (a question's mockup) in the user's default app, without waiting for it.
      openFile(need(sub, "bh open <file>"));
      return out(flags, { ok: true }, "Opened.");
    }

    case "window": {
      // A separate herdr-app window on one space (or a folder's space); a failure is a sentence.
      const usage = "bh window open [--space <id>] [--folder <path>] [--name <name>] [--json]";
      const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
      const spaceId = text(flags.space);
      const folder = text(flags.folder) ?? (spaceId ? null : text(args[0]));
      if (sub !== "open" || (!spaceId && !folder)) throw new UsageError(usage);
      const WIN = await import("./lib/window.mjs");
      let opened;
      try {
        opened = WIN.openWindow({ spaceId, folder, name: text(flags.name) });
      } catch (e) {
        if (!flags.json) throw e;
        console.log(JSON.stringify({ ok: false, error: e.message }));
        process.exit(1);
      }
      return out(flags, opened, (r) => `${r.action === "launched" ? "Opened" : "Brought forward"} the window for space ${r.spaceId}${r.created ? " (new space)" : ""}.`);
    }

    case "files": {
      // The composer's file browser: one folder's entries. A failure is a sentence, not a stack.
      const F = await import("./lib/files.mjs");
      let listed;
      try {
        listed = F.listFolder(sub ?? "", { all: Boolean(flags.all) });
      } catch (e) {
        console.log(JSON.stringify({ error: e.message }));
        process.exit(1);
      }
      return out(flags, listed, (r) => r.entries.map((e) => `${e.dir ? "d" : "-"} ${e.name}`).join("\n") || "(empty folder)");
    }

    case "models": {
      // Settings' model picker: what the harness itself says it offers (models.js when it can't say).
      const M = await import("./lib/models.mjs");
      if (!sub || !M.HARNESSES[sub]) {
        console.error(`bh models: no harness ${sub ?? ""}. Known: ${Object.keys(M.HARNESSES).join(", ")}.`);
        process.exit(1);
      }
      const shown = await M.modelsFor(sub, { command: typeof flags.command === "string" ? flags.command : null, refresh: Boolean(flags.refresh) });
      return out(flags, shown, (r) => [`${r.harness}: ${r.models.length} models, ${r.source} (${r.method})${r.cached ? ", cached" : ""}${r.error ? ` — ${r.error}` : ""}`, ...r.models.map((m) => `${m.id}${m.name && m.name !== m.id ? `  ${m.name}` : ""}${m.efforts?.length ? `  [${m.efforts.join(", ")}]` : ""}`)].join("\n"));
    }

    case "tools": {
      // Settings' skills picker: every harness and whether it can be read (--list), or one harness's
      // installed skills and MCP servers. Always JSON.
      if (flags.list) return console.log(JSON.stringify(listHarnesses(team.team().known), null, 2));
      const harness = need(sub, "bh tools <harness> [--refresh]");
      return console.log(JSON.stringify(listTools(harness, { root, refresh: Boolean(flags.refresh) }), null, 2));
    }

    case "path":
      return console.log(BH);

    case "mockup": {
      // The chat's pictures: a mockup drawn by a headless browser (`bh mockup <file.html>`, or
      // its HTML with --data), shown as an image.
      const r = typeof flags.data === "string" ? M.drawHtml(bodyText(flags, [])) : M.drawMockup(need(sub, "bh mockup <file.html>  or  bh mockup --data <html>"), { force: Boolean(flags.force) });
      if (r.error && !flags.json) throw new Error(r.error);
      return out(flags, r, (x) => x.png);
    }

    case "clip": {
      // A paste that held no text: the clipboard's image (saved as a PNG) or copied files.
      const { files } = M.clipboard();
      return out(flags, files.map((file) => ({ file, ...M.preview(file) })), (l) => l.map((x) => x.file).join("\n") || "The clipboard holds no image or files.");
    }

    case "preview": {
      // Image files as herdr can show them (it reads images from its own folder only).
      const files = [sub, ...args].filter(Boolean);
      need(files.length || "", "bh preview <image file>…");
      return out(flags, files.map((file) => ({ file, ...M.preview(file) })), (l) => l.map((x) => x.image ?? `${x.file}: ${x.error}`).join("\n"));
    }

    case "agent": {
      const { runAgent } = await import("./lib/agent.mjs");
      const word = need(sub, 'bh agent <agent> [--mode lead|child|panel|review] [--name N] [--parent T] [--task T] [--step N] [--plan P] [--model M] [--effort E] [--depth N] [-- "<first message>"]');
      return runAgent({ word, mode: flags.mode ?? "lead", name: flags.name ?? null, parent: flags.parent ?? null, task: flags.task ?? null, step: flags.step ?? null, plan: flags.plan ?? null, model: flags.model ?? null, effort: flags.effort ?? null, depth: flags.depth ?? null, first: args.join(" "), thread: typeof flags.thread === "string" ? flags.thread : null });
    }

    case "wake": {
      if (sub === "run") {
        if (process.env.HC_TERMINAL_ID) team.hc(["label", process.env.HC_TERMINAL_ID, "bot-herdr.role=wake"]);
        const stop = () => {
          SCH.releaseWakeLock();
          process.exit(0);
        };
        for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, stop);
        const res = await SCH.runScheduler({ once: Boolean(flags.once), onTick: (r) => !flags.json && (r.woke.length || r.errors.length) && console.log(wakeTickLine(r)) });
        return out(flags, res, (x) => (x.skipped ? `Not started: ${x.skipped}.` : `Wake scheduler stopped after ${x.ticks} tick(s).`));
      }
      if (sub === "start") return out(flags, SCH.startWakeDaemon(), (x) => (x.started ? `Started ${SCH.WAKE_NAME} (${x.address ?? "background"}).` : `${SCH.WAKE_NAME} is already ${x.reason}.`));
      throw new UsageError("bh wake run [--once] | bh wake start");
    }

    case "say": {
      personOnly("bh say");
      const threadId = need(sub, 'bh say <threadId> "<text>" [--json]');
      const text = need(bodyText(flags, args), 'bh say <threadId> "<text>" [--json]');
      const turn = convo.appendTurn(root, threadId, { role: "user", from: "You", text, tools: [], ref: null });
      return out(flags, { n: turn.n }, (x) => `Turn ${x.n}.`);
    }

    case "handover": {
      const usage = "bh handover <threadId> [--kind kickoff|rotation|cycle] [--source <thread>] [--since-turn <n>] [--next \"<text>\"] [--json]";
      const threadId = need(sub, usage);
      const kind = typeof flags.kind === "string" ? flags.kind : "rotation";
      const source = [flags.source ?? []].flat().find((s) => typeof s === "string") ?? null;
      const text = buildHandover(root, { threadId, kind, sourceThread: source, sinceTurn: Number(flags["since-turn"] ?? 0) || 0, next: typeof flags.next === "string" ? flags.next : null });
      return out(flags, { threadId, kind, text }, (x) => x.text);
    }

    case "ship": {
      if (sub === "list") return out(flags, SHIP.readShipQueue(root), (l) => l.map(shipLine).join("\n") || "The ship queue is empty.");
      if (sub === "status") {
        const auto = SHIP.readAutoShip(root);
        const regrets = MX.recentShipRegrets(SHIP.shipRoot(root), { limit: 10, windowDays: 14, acknowledgedHashes: auto.acknowledgedRegrets });
        const queue = SHIP.readShipQueue(root);
        return out(flags, { auto, regrets, queue }, shipStatusText);
      }
      if (sub === "resume") {
        personOnly("bh ship resume");
        const auto = SHIP.resumeAutoShip(root);
        const ready = SHIP.readyShipItems(root).length;
        const autoShip = ready > 0 && !flags["no-auto-ship"] ? SHIP.triggerAutoShip(root) : { triggered: false, reason: ready === 0 ? "empty" : "disabled" };
        return out(flags, { resumed: true, auto, ready, autoShip }, () => `Auto-ship resumed.${ready > 0 ? (autoShip.triggered ? ` Draining ${ready} queued item(s).` : ` ${ready} item(s) ready in queue.`) : ""}`);
      }
      if (sub === "pause") {
        refuseFor(["sub", "child", "panel", "review"], "bh ship pause");
        const reason = typeof flags.reason === "string" && flags.reason.trim() ? flags.reason.trim() : "Paused manually";
        const auto = SHIP.pauseAutoShip(root, reason);
        return out(flags, { paused: true, auto }, () => `Auto-ship paused: ${auto.reason}`);
      }
      if (sub === "drain") {
        refuseFor(["sub", "child", "panel", "review"], "bh ship drain");
        const r = SHIP.drainShipQueue(root, { push: flags["no-push"] ? false : null, install: !flags["no-install"] });
        if (!r.ok && !r.paused && !r.busy) process.exitCode = 1;
        return out(flags, r, shipDrainText);
      }
      refuseFor(["sub", "child", "panel", "review"], "bh ship");
      if (sub === "reopen") {
        const usage = 'bh ship reopen <thread> --reason "<why>"';
        const id = T.loadTask(root, need(args[0], usage)).id;
        const reason = need(typeof flags.reason === "string" ? flags.reason.trim() : "", usage);
        const resolution = readJson(store(root, "tasks", id, "resolution.json"), null);
        const milestone = resolution?.kind === "goal" && resolution.milestone != null ? Number(resolution.milestone) : undefined;
        return out(flags, SHIP.reopenShip(root, id, reason, { milestone }), (x) => `Reopened ${id}: ${reason}${x.woke?.error ? `\nIts lead was not woken: ${x.woke.error}` : ""}`);
      }
      const id = need(sub, 'bh ship <thread> [--no-push] [--no-install]   bh ship list|status|drain|pause|resume|reopen');
      const shipped = SHIP.shipThread(root, id, { push: flags["no-push"] ? false : null, install: !flags["no-install"] });
      if (!shipped.ok) process.exitCode = 1;
      return out(flags, shipped, shipText);
    }

    case "doctor": {
      if (flags.ping !== undefined) return out(flags, DOC.runPing(String(need(flags.ping, "bh doctor --ping <token>"))), (x) => `bh ran; hc --version exited ${x.hc}.`);
      const results = await DOC.doctorRoles(root, { role: typeof flags.role === "string" ? flags.role : null, fresh: Boolean(flags.fresh) });
      if (results.some((x) => !x.ok)) process.exitCode = 1;
      return out(flags, results, (l) => l.map(doctorLine).join("\n") || "No agents to probe.");
    }

    case "access": {
      // Settings → How agents run: headless or as their CLI, and what they may do without
      // asking. Standard unless the user picks full.
      const file = join(DATA, "config.json");
      const saved = readJson(file, {}) ?? {};
      const next = accessOf();
      const level = rest[0];
      if (level && level !== "standard" && level !== "full") throw new UsageError('bh access [standard|full] [--allow "npm test, git commit"] [--git off|branch|worktree] [--repo-history on|off] [--ship-push on|off]   or   bh access --data <changes>');
      const patch = typeof flags.data === "string" ? JSON.parse(bodyText(flags, [])) : {};
      if (level) patch.access = level;
      if (typeof flags.allow === "string") patch.allow = flags.allow;
      if (typeof flags.git === "string") patch.git = flags.git;
      if (flags["repo-history"] !== undefined) {
        if (flags["repo-history"] !== "on" && flags["repo-history"] !== "off") throw new UsageError("Repo history is on or off.");
        patch.repoHistory = flags["repo-history"] === "on";
      }
      if (flags["ship-push"] !== undefined) {
        if (flags["ship-push"] !== "on" && flags["ship-push"] !== "off") throw new UsageError("Ship push is on or off.");
        patch.shipPush = flags["ship-push"] === "on";
      }
      if (Object.keys(patch).length) {
        personOnly("Agent access");
        if (patch.access === "standard" || patch.access === "full") next.access = patch.access;
        if (patch.allow !== undefined) next.allow = (Array.isArray(patch.allow) ? patch.allow : String(patch.allow).split(/[,\n]/)).map((x) => String(x).trim()).filter(Boolean);
        const was = accessOf().headless;
        if (typeof patch.headless === "boolean") next.headless = patch.headless;
        if (patch.git !== undefined) {
          if (!W.ISOLATIONS.includes(patch.git)) throw new UsageError("Git isolation is off, branch or worktree.");
          next.git = patch.git;
        }
        if (patch.repoHistory !== undefined) {
          if (typeof patch.repoHistory !== "boolean") throw new UsageError("Repo history is true or false.");
          next.repoHistory = patch.repoHistory;
        }
        if (patch.shipPush !== undefined) {
          if (typeof patch.shipPush !== "boolean") throw new UsageError("Ship push is true or false.");
          next.shipPush = patch.shipPush;
        }
        const ship = patch.shipPush !== undefined ? { ship: { ...(saved.ship ?? {}), pushAfterMerge: patch.shipPush } } : {};
        writeJson(file, { ...saved, agents: next, ...ship });
        if (next.headless !== was) team.sync(root); // the templates start agents the new way
        // The project's git follows the setting: a query never touches it, only the user's patch.
        if (patch.repoHistory !== undefined) {
          const applied = W.applyRepoHistory({ root, on: next.repoHistory });
          next.repoHistoryNote = applied.note;
          next.repoHistoryError = applied.error;
        }
      }
      return out(flags, next, (x) => `Agents run ${x.headless ? "headless" : "as their CLI"}; access ${x.access}${x.allow.length ? `; also allowed: ${x.allow.join(", ")}` : ""}; git isolation ${x.git}.`);
    }

    default:
      throw new UsageError(`Unknown command ${cmd}. bh help lists them.`);
  }
}

main(process.argv.slice(2)).catch((e) => {
  if (e.conflict && process.argv.slice(2).some((a) => /^--json(=|$)/.test(a))) {
    console.log(JSON.stringify({ error: e.message, conflict: true, expected: e.expected ?? null, actual: e.actual ?? null }));
    return process.exit(1);
  }
  console.error(e instanceof UsageError ? `Usage: ${e.message}` : `bh: ${e.message}`);
  process.exit(e instanceof UsageError ? 2 : 1);
});

export { ensureDir, readJson, writeJson, store, spawnSync, refuseFor, refuseWrongThread, refuseStaleLead };
