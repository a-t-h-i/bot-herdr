// One thread, the same on Tasks and Goals: a 44px header (the title in its state's colour, its
// branch, what it spent, its actions), then the tabs Plan (while planning) | Conversation | Steps
// or Milestones | Changes | Agents, and the thread's own composer at the foot with the drawer of
// questions asked in this thread above it. The pane never takes the keyboard while it is drawn:
// it focuses its box a tick after a new focus target (focus.js), and only when that names it.

import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { terminals, run, hc } from "herdr";
import { filterWake } from "./live.js";
import {
  SIZE, ICON, TYPE, TYPE_SCALE, LINE, SPACE, CONTROL, CHIP, GLYPH, MARK, HAIR, MOTION, HIGHLIGHT_MS, RADIUS, STATE,
  agentInk, stateTone, threadTone, clickable, pressable, focusable, activates, reducedMotion,
} from "./look.js";
import { actionButton } from "./button.js";
import { segmented, stateView, pill } from "./switch.js";
import { sectionLabel, openPlan, openFullPlan, arm, armed, openFirst, commentRow, COMMENT_LINKS } from "./plandoc.js";
import { markdownWithFoldedCode, machineLine, toggleMachine } from "./machinetext.js";
import { bh, bhJson, enc, projectDir } from "./bh.js";
import { ago, duration, usd } from "./numbers.js";
import { openTerminal, sendFromChat, viewShown, wakeGoal } from "./pages.js";
import { keyName } from "./rowkeys.js";
import { newlyDone, boardAge } from "./signals.js";
import { approvalAnswerError } from "./peek.js";
import { renderApprovalCard } from "./approvalcard.js";
import { renderDiffView } from "./diffreview.js";
import { renderThreadMap, renderForkOrigin } from "./threadmap.js";
import { OpenQuestions, publishCounts } from "./questions.js";
import { composerFor } from "./composers.js";
import { focusTarget, mayFocus, setFocusTarget } from "./focus.js";
import { openFile } from "./viewer.js";
import { openLightbox } from "./lightbox.js";
import { hash } from "./feed.js";
import { alpha } from "./working.js";
import { stepAgents, usageText } from "./steps.js";
import { skillsLine } from "./skillsview.js";
import { goalProgressModel, goalCriterionBadge, stepActions, terminalForStep, formatUsd, stepEventTone, mutationError } from "./tasksview.js";
import {
  VIEW_MODES, threadTabs, subOrDefault, conversation, planModel, changesModel, approvalsForTask, approvalAnswerArgs,
  diffModel, reviewCommentsList, openReviewCount, reviewAddArgs, reviewRemoveArgs, reviewSendArgs,
  viewModeOrDefault, nextViewMode, filterConversation, threadSummary, threadMapModel, forkPrefill, forkArgs,
  foldActivity, threadActions, spendLine, branchChip, threadAgentRows, leadAddress, eventImages,
} from "./threadview.js";

const HEADER_H = 44;
const COLUMN = 860; // the thread's reading column, at most
const QUESTIONS_MS = 2500; // the chat's cadence, so a card answered on one page goes from the others together
const FOCUS_MS = 300;

/** Whether a conversation entry is open in the given view mode. */
export function entryIsOpen(mode, key, expanded, verboseFolded) {
  if (mode === "verbose") return !verboseFolded.has(key);
  if (mode === "summary") return false;
  return expanded.has(key);
}

/** Toggles a machine entry's folded state in the active view mode. */
export function toggleEntryOpen(mode, key, expanded, verboseFolded) {
  if (mode === "verbose") return toggleMachine(verboseFolded, key);
  if (mode === "normal") return toggleMachine(expanded, key);
  return expanded;
}

const firstLine = (r) => String(r?.stderr || r?.stdout || "").trim().split("\n")[0].replace(/^bh: /, "");

/** Resolves a semantic tone key ("success" | "warning" | "danger" | "accent" | "muted") to a theme colour. */
function toneColor(c, tone) {
  return { success: c.success, warning: c.warning, danger: c.danger, accent: c.accent, muted: c.muted }[tone] ?? c.muted;
}

/** Which state a step's status draws as. */
const STATUS_STATE = { done: "done", active: "working", now: "working", paused: "paused", blocked: "needsYou", abandoned: "idle", skipped: "idle" };

/** A step's status as the state language's one glyph in its tone. */
function statusMark(c, status, size = GLYPH.lg) {
  const key = STATUS_STATE[status] ?? "idle";
  return div().flex_none().w(size).text_size(size).line_height(`${size}px`).text_center().text_color(stateTone(c, key)).child(STATE[key].glyph);
}

const mutedLine = (c, text) => div().text_size(TYPE.sm).text_color(c.muted).child(text);

/** One skeleton row: the shape a row will take, while it is read. */
export function skeleton(c) {
  return h_flex().w_full().px(SPACE[3]).py(SPACE[2]).gap(SPACE[3]).items_center()
    .child(div().flex_none().size(20).rounded_full().bg(c.well))
    .child(v_flex().flex_1().min_w(0).gap(SPACE[2])
      .child(div().w_full().max_w(420).h(10).rounded(SPACE[1]).bg(c.well))
      .child(div().w_full().max_w(220).h(8).rounded(SPACE[1]).bg(c.well)));
}

export class ThreadPane {
  /**
   * `owner`: { route ("tasks" | "goals"), rows() (the list's rows), openThread(id, cx),
   * peek (the page's PeekDrawer), reloadList(cx) }.
   */
  constructor(owner) {
    this.owner = owner;
    this.threadId = null;
  }

  init(cx) {
    this.sub = "conversation";
    this.detail = null; // bh thread show for the open thread
    this.detailId = null;
    this.task = null; // bh task show for the open thread: its step cards and goal criteria
    this.problem = null; // an action that failed, in one line
    this.gateFailures = []; // what bh task resolve refused on, shown under the header
    this.busy = null; // the header action running now
    this.expanded = new Set(); // conversation entries opened in place
    this.verboseFolded = new Set(); // conversation entries folded by hand in Verbose
    this.machineOpen = new Set(); // folded machine text opened in place
    this.viewModes = new Map(); // thread id -> "summary" | "normal" | "verbose"
    this.approvals = [];
    this.approvalAnswered = new Map();
    this.approvalFolded = new Set();
    this.expandedDiffs = new Set();
    this.diffs = new Map();
    this.diffLoading = new Set();
    this.reviewComments = [];
    this.reviewCommenting = null;
    this.reviewSaving = false;
    this.reviewSending = false;
    this.expandedSteps = new Set();
    this.expandedStepsFor = null;
    this.seenStepsDone = new Map();
    this.stepFinishing = new Map();
    this.expandedCriteria = new Set();
    this.goalVerifying = false;
    this.noteAt = null; // the inline comment box: { kind: "step", n, title } | { kind: "edit", id, step }
    this.forkOpen = false;
    this.forking = false;
    this.typing = 0; // the pane's own inputs that hold the keyboard
    this.reviewInput = this.input("Add a review comment…", (cx) => this.saveReviewComment(cx));
    this.forkInput = this.input("What to carry into the forked thread…", (cx) => this.submitFork(cx));
    this.noteInput = this.input("Comment on this step…", (cx) => this.saveNote(cx));
    this.open = new OpenQuestions(); // the questions asked in any thread; this pane shows its own
    this.focusAt = focusTarget().at;
    cx.timer.every(QUESTIONS_MS, (cx) => {
      if (this.threadId && viewShown(this.owner.route)) this.readQuestions(cx);
    });
    cx.timer.every(FOCUS_MS, (cx) => this.watchFocus(cx));
  }

  /** A one-line input that counts as typing while it holds the keyboard. */
  input(placeholder, onSubmit) {
    const state = InputState.new({ placeholder });
    state.on("submit", (_e, cx) => onSubmit(cx));
    state.on("focus", (_e, cx) => {
      this.typing++;
      setFocusTarget({ route: this.owner.route, threadId: this.threadId, field: "input" });
      cx.notify();
    });
    state.on("blur", (_e, cx) => {
      this.typing = Math.max(0, this.typing - 1);
      if (this.typing === 0 && focusTarget().route === this.owner.route && focusTarget().field === "input") {
        setFocusTarget({ route: this.owner.route, threadId: this.threadId, field: "composer" });
      }
      cx.notify();
    });
    return state;
  }

  /** Whether one of the pane's inputs, or its composer, holds the keyboard. */
  isTyping() {
    const comp = composerFor(this.threadId);
    return this.typing > 0 || Boolean(comp?.focused) || (comp?.typingCount ?? 0) > 0;
  }

  /**
   * A new focus target naming this thread: a tick later its composer takes the keyboard, only if
   * it is still the target and no input holds it. Never focuses while drawing.
   */
  watchFocus(cx) {
    const at = focusTarget().at;
    if (!at || at === this.focusAt || !this.threadId) return;
    this.focusAt = at;
    const route = this.owner.route;
    const comp = composerFor(this.threadId);
    if (!comp) return;
    cx.timer.after(1, () => {
      if (mayFocus(route, this.threadId)) comp.focus();
    });
  }

  // ── Data ───────────────────────────────────────────────────────────────────────────────────

  /** Shows a thread on a tab (Conversation unless asked); called from a handler or a timer, never from render. */
  show(id, cx, sub = "conversation") {
    if (!id) return;
    const same = id === this.detailId;
    this.threadId = id;
    this.sub = subOrDefault(sub);
    this.problem = null;
    this.gateFailures = [];
    this.expanded = new Set();
    this.verboseFolded = new Set();
    this.forkOpen = false;
    this.reviewCommenting = null;
    this.noteAt = null;
    if (!same) this.forget();
    this.load(cx);
    this.readQuestions(cx);
    cx.notify();
  }

  /** What belonged to the thread shown before. */
  forget() {
    this.detail = null;
    this.task = null;
    this.approvals = [];
    this.reviewComments = [];
    this.expandedDiffs.clear();
    this.diffs.clear();
    this.diffLoading.clear();
  }

  /** Reads the thread, its task record (steps, goal criteria), its pending approvals and its review comments. */
  load(cx) {
    const id = this.threadId;
    if (!id) return;
    cx.spawn(async (cx) => {
      const dir = projectDir();
      const [got, task, ap, rv] = await Promise.all([
        bhJson(["thread", "show", id], { cwd: dir }),
        bhJson(["task", "show", id], { cwd: dir }),
        bhJson(["approvals", "list"], { cwd: dir }),
        bhJson(["review", "list", id], { cwd: dir }),
      ]);
      if (this.threadId !== id) return;
      if (got) {
        this.detail = got;
        this.detailId = id;
      }
      if (task && !Array.isArray(task)) this.adoptTask(id, task, cx);
      this.approvals = approvalsForTask(ap, id);
      this.reviewComments = reviewCommentsList(rv);
      cx.notify();
    });
  }

  /** Keeps the task record; a step that just finished glows for 2 s; the active steps start open. */
  adoptTask(id, task, cx) {
    this.task = task;
    const steps = Array.isArray(task.steps) ? task.steps : [];
    const { finished, seen } = newlyDone(steps.map((s) => ({ id: `${id}:${s.n}`, done: s.status === "done" })), this.seenStepsDone.get(id) ?? null);
    this.seenStepsDone.set(id, seen);
    for (const key of finished) this.highlightStep(key, cx);
    if (this.expandedStepsFor === id) return;
    this.expandedStepsFor = id;
    const active = steps.filter((s) => s.status === "active").map((s) => s.n);
    const blocked = steps.find((s) => s.status === "blocked")?.n;
    this.expandedSteps = new Set(active.length ? active : blocked != null ? [blocked] : []);
  }

  /** Holds a soft overlay on a newly finished step for 2 s, then fades it. */
  highlightStep(key, cx) {
    if (reducedMotion()) return;
    this.stepFinishing.set(key, "on");
    cx.timer.after(HIGHLIGHT_MS, (cx) => {
      if (!this.stepFinishing.has(key)) return;
      this.stepFinishing.set(key, "fade");
      cx.notify();
      cx.timer.after(MOTION.highlight.duration + 32, (cx) => {
        if (this.stepFinishing.get(key) !== "fade") return;
        this.stepFinishing.delete(key);
        cx.notify();
      });
    });
  }

  /** Reads the open questions; the pane redraws when they change. */
  async readQuestions(cx) {
    const changed = await this.open.poll();
    publishCounts(this.open.list);
    if (changed) cx.notify();
  }

  /** Your answers to a question asked in this thread; `bh answer` clears its needs-you and wakes a Goal. */
  answerQuestion(q, answers, cx, { dismissed = false } = {}) {
    const file = this.open.drop(q);
    cx.notify(); // the card goes now; a failure brings it back on the next poll
    if (dismissed) return;
    cx.spawn(async (cx) => {
      const r = await this.open.send(q, answers, file);
      const comp = composerFor(this.threadId);
      if (!r.sent) comp?.say(`Couldn't send your answers: ${r.why}`, cx, "error");
      else if (!r.ok) comp?.say(`Saved, but the agent didn't get them: ${r.why}`, cx, "warning");
      this.load(cx);
      cx.notify();
    });
  }

  /** Runs bh for the open thread; `done(r, cx)` gets the answer, then the thread and the list are read again. */
  runBh(args, cx, done = null) {
    const id = this.threadId;
    cx.spawn(async (cx) => {
      const r = await bh(args, { cwd: projectDir() });
      if (this.threadId === id) done?.(r, cx);
      this.load(cx);
      this.owner.reloadList?.(cx);
      cx.notify();
    });
  }

  /** A task mutation with `--json` and `--if-updated`: a stale write is a conflict, said in one line. */
  actTask(args, cx, done = null) {
    const updated = this.task?.updated ?? this.detail?.updated ?? null;
    this.runBh([...args, "--json", ...(updated ? ["--if-updated", String(updated)] : [])], cx, (r, cx) => {
      const { message } = mutationError(r);
      this.problem = message || null;
      done?.(r, cx);
    });
  }

  // ── Header actions ─────────────────────────────────────────────────────────────────────────

  /** Runs one header action by id (threadview.js threadActions names them). */
  act(id, cx) {
    const t = this.detail;
    if (!t || this.busy) return;
    this.problem = null;
    if (id === "pause" || id === "resume") return this.pauseResume(t, id, cx);
    if (id === "resolve") return this.resolve(t, cx);
    if (id === "reopen") return this.busyRun(id, ["ship", "reopen", t.id, "--reason", "Reopened from the Tasks page"], cx);
    if (id === "wake") return this.busyRun(id, ["goal", "wake", t.id, "--json"], cx);
    if (id === "archive") {
      if (!armed(this, "archiveArmed", t.id)) return arm(this, "archiveArmed", t.id, cx);
      this.archiveArmed = null;
      return this.busyRun(id, ["goal", "archive", t.id, "--json"], cx);
    }
  }

  /** A header command that shows its button busy and says its failure in one line. */
  busyRun(id, args, cx, done = null) {
    this.busy = id;
    cx.notify();
    this.runBh(args, cx, (r, cx) => {
      this.busy = null;
      this.problem = r.code === 0 ? null : firstLine(r) || `Couldn't ${id} this thread.`;
      done?.(r, cx);
    });
  }

  /** Pause or Resume: a Goal through bh goal (resume wakes it directly), a Task through its status. */
  pauseResume(t, id, cx) {
    if (t.kind === "goal") {
      return this.busyRun(id, ["goal", id, t.id, ...(id === "resume" ? ["--wake"] : []), "--json"], cx);
    }
    this.busy = id;
    this.actTask(["task", "status", t.id, id === "pause" ? "paused" : "active"], cx, () => {
      this.busy = null;
    });
  }

  /**
   * Resolve: while the lead runs it is asked to wrap up and resolve; with the lead stopped the
   * user resolves by hand (`bh task resolve`), and the gates that refused are listed inline.
   */
  resolve(t, cx) {
    const lead = leadAddress(filterWake(terminals()), t.id);
    const comp = composerFor(t.id);
    if (lead && comp) {
      comp.sendText(`Wrap up ${t.id} ("${t.title}"): finish or hand back what is open, then resolve it with \`bh task resolve ${t.id}\`.`, cx);
      comp.say("Asked the lead to wrap up and resolve.", cx);
      return;
    }
    this.busyRun("resolve", ["task", "resolve", t.id, "--json"], cx, (r) => {
      let got = null;
      try {
        got = JSON.parse(r.stdout);
      } catch {
        got = null;
      }
      this.gateFailures = Array.isArray(got?.failures) ? got.failures.map(String) : [];
      if (this.gateFailures.length) this.problem = `Not resolved: ${this.gateFailures.length} gate${this.gateFailures.length === 1 ? "" : "s"} failed.`;
    });
  }

  // ── Fork, approvals, review ────────────────────────────────────────────────────────────────

  /** Opens or closes the inline Fork input, prefilled with the thread's summary line. */
  toggleFork(cx) {
    this.forkOpen = !this.forkOpen;
    if (this.forkOpen) {
      const row = this.owner.rows().find((r) => r.id === this.threadId) ?? null;
      this.forkInput.set_value(forkPrefill(this.detail, row));
      this.forkInput.focus();
    }
    cx.notify();
  }

  /** Runs `bh thread fork <id> "<text>"` and opens the new thread. */
  submitFork(cx) {
    const args = forkArgs(this.threadId, this.forkInput.value());
    if (!args || this.forking) return;
    this.forking = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const got = await bhJson(args, { cwd: projectDir() });
      this.forking = false;
      this.forkOpen = false;
      if (got && got.implemented !== false && got.id) return this.owner.openThread(String(got.id), cx);
      if (got && got.implemented !== false && got.error) this.problem = String(got.error);
      cx.notify();
    });
  }

  /** Answers a pending approval card in this thread and folds it over MOTION.fold. */
  answerApproval(record, choice, cx) {
    const args = approvalAnswerArgs(record?.id, choice);
    if (!args || this.approvalAnswered.has(record.id)) return;
    this.approvalAnswered.set(record.id, choice);
    if (reducedMotion()) this.approvalFolded.add(record.id);
    else {
      cx.timer.after(MOTION.fold.duration + 16, (cx) => {
        if (this.approvalAnswered.get(record.id) !== choice) return;
        this.approvalFolded.add(record.id);
        cx.notify();
      });
    }
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await bh([...args, "--json"], { cwd: projectDir() });
      const error = approvalAnswerError(r);
      if (error) {
        this.approvalAnswered.delete(record.id);
        this.approvalFolded.delete(record.id);
      }
      this.problem = error || null;
      if (!error) this.load(cx);
      cx.notify();
    });
  }

  /** Expands or collapses one file's in-place diff (`bh review diff`). */
  toggleDiff(path, cx) {
    if (this.expandedDiffs.has(path)) {
      this.expandedDiffs.delete(path);
      if (this.reviewCommenting?.path === path) this.reviewCommenting = null;
      return cx.notify();
    }
    this.expandedDiffs.add(path);
    if (!this.diffs.has(path) && !this.diffLoading.has(path)) {
      const id = this.threadId;
      this.diffLoading.add(path);
      cx.spawn(async (cx) => {
        const got = await bhJson(["review", "diff", id, path], { cwd: projectDir() });
        this.diffLoading.delete(path);
        if (this.threadId !== id) return;
        this.diffs.set(path, diffModel(got));
        cx.notify();
      });
    }
    cx.notify();
  }

  /** Opens the one inline review comment box under `(path, line)`. */
  startReviewComment(path, line, cx) {
    const same = this.reviewCommenting?.path === path && this.reviewCommenting?.line === line;
    this.reviewCommenting = same ? null : { path, line };
    if (!same) {
      this.reviewInput.set_value("");
      this.reviewInput.focus();
    }
    cx.notify();
  }

  /** Saves the open inline comment via `bh review add`. */
  saveReviewComment(cx) {
    const where = this.reviewCommenting;
    const id = this.threadId;
    const args = where ? reviewAddArgs(id, where.path, where.line, this.reviewInput.value()) : null;
    if (!args || this.reviewSaving) return;
    this.reviewSaving = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const got = await bhJson(args, { cwd: projectDir() });
      this.reviewSaving = false;
      this.reviewCommenting = null;
      this.reviewInput.set_value("");
      if (got && got.implemented !== false && got.id) this.reviewComments = reviewCommentsList(await bhJson(["review", "list", id], { cwd: projectDir() }));
      cx.notify();
    });
  }

  /** Removes one review comment via `bh review remove`. */
  removeReviewComment(cm, cx) {
    const args = reviewRemoveArgs(this.threadId, cm?.id);
    if (!args) return;
    cx.spawn(async (cx) => {
      const got = await bhJson(args, { cwd: projectDir() });
      if (got && got.implemented !== false) this.reviewComments = this.reviewComments.filter((x) => x.id !== cm.id);
      cx.notify();
    });
  }

  /** Sends all open review comments to Dev via `bh review send`. */
  sendReviewComments(cx) {
    const args = reviewSendArgs(this.threadId);
    if (!args || this.reviewSending) return;
    this.reviewSending = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const got = await bhJson(args, { cwd: projectDir() });
      this.reviewSending = false;
      if (got && got.implemented !== false) this.load(cx);
      cx.notify();
    });
  }

  // ── Steps and goal actions ─────────────────────────────────────────────────────────────────

  toggleStep(n, cx) {
    if (this.expandedSteps.has(n)) this.expandedSteps.delete(n);
    else this.expandedSteps.add(n);
    cx.notify();
  }

  /** Opens the inline box under a step (a new comment) or under a comment (to edit it). */
  startNote(at, text, cx) {
    this.noteAt = at;
    this.noteInput.set_value(text);
    this.noteInput.focus();
    cx.notify();
  }

  /** Saves the inline box: a step comment (`bh task comment --step`) or an edit; the lead hears of a new one. */
  saveNote(cx) {
    const at = this.noteAt;
    const text = this.noteInput.value().trim();
    const t = this.task;
    if (!at || !text || !t) return;
    this.noteAt = null;
    this.noteInput.set_value("");
    if (at.kind === "edit") return this.actTask(["task", "comment", t.id, "--edit", at.id, "--data", enc(text)], cx);
    this.actTask(["task", "comment", t.id, "--step", String(at.n), "--data", enc(text)], cx, (r, cx) => {
      if (r.code !== 0) return;
      const say = `The user commented on step ${at.n} ("${at.title}") of ${t.id}: ${text}\n\nTake it into account (bh task show ${t.id}) or say why it needs no change.`;
      const comp = composerFor(t.id);
      if (comp) comp.sendText(say, cx);
      else sendFromChat(say);
    });
  }

  /** Resolve, reopen, edit and delete for one of the task's comments. */
  commentActions(t, x) {
    return {
      key: `bh-task-c-${t.id}-${x.id}`,
      editing: this.noteAt?.kind === "edit" && this.noteAt.id === x.id,
      resolve: (cx) => this.actTask(["task", "resolve", t.id, "--comment", x.id], cx),
      reopen: (cx) => this.actTask(["task", "comment", t.id, "--edit", x.id, "--data", enc(x.text)], cx),
      edit: (cx) => this.startNote({ kind: "edit", id: x.id, step: x.step ?? null }, x.text, cx),
      delete: (cx) => this.actTask(["task", "comment", t.id, "--delete", x.id], cx),
    };
  }

  /** Verify now on a Goal: runs its DONE criteria (`bh goal verify`). */
  verifyGoalNow(t, cx) {
    if (this.goalVerifying) return;
    this.goalVerifying = true;
    cx.notify();
    this.runBh(["goal", "verify", t.id, "--json"], cx, (r, cx) => {
      this.goalVerifying = false;
      const comp = composerFor(t.id);
      if (r.code === 0) comp?.say(`All DONE criteria verified for ${t.title ?? t.id}`, cx);
      else comp?.say(`Goal verify finished with failing checks on ${t.title ?? t.id}`, cx, "warning");
    });
  }

  /** Approves or rejects an agent-proposed DONE criterion amendment (approve-amend | reject-amend). */
  resolveAmendment(t, approve, cx) {
    this.runBh(["goal", approve ? "approve-amend" : "reject-amend", t.id, "--json"], cx, (r, cx) => {
      if (r.code !== 0) {
        this.problem = firstLine(r) || `Couldn't ${approve ? "approve" : "reject"} the amendment.`;
        return;
      }
      this.problem = null;
      composerFor(t.id)?.say(approve ? "Amendment approved; Goal resumed." : "Amendment rejected; original DONE contract kept and Goal resumed.", cx);
      wakeGoal(t);
    });
  }

  /** Sends `/cli` to an agent's terminal: its headless run opens the full CLI. */
  openCli(address, cx) {
    cx.spawn(async (cx) => {
      const r = await hc(["send", address, "/cli"]);
      if (r?.code) this.problem = firstLine(r) || "Couldn't open the CLI.";
      cx.notify();
    });
  }

  // ── Keys ───────────────────────────────────────────────────────────────────────────────────

  /** The pane's own keys: Esc closes the fork, review or note box; V cycles the view mode. Returns whether it took the key. */
  keys(e, cx) {
    const key = keyName(e);
    if (key === "escape" && (this.forkOpen || this.reviewCommenting || this.noteAt)) {
      this.forkOpen = false;
      this.reviewCommenting = null;
      this.noteAt = null;
      cx.notify();
      return true;
    }
    if (key === "v" && !this.isTyping() && this.sub === "conversation") {
      this.setViewMode(nextViewMode(this.viewMode()), cx);
      return true;
    }
    return false;
  }

  viewMode() {
    return viewModeOrDefault(this.viewModes.get(this.threadId));
  }

  setViewMode(mode, cx) {
    if (!this.threadId) return;
    this.viewModes.set(this.threadId, viewModeOrDefault(mode));
    this.verboseFolded = new Set();
    cx.notify();
  }

  // ── Drawing ────────────────────────────────────────────────────────────────────────────────

  /** The row the list has for this thread, else the detail: what the header and tabs read. */
  row() {
    return this.owner.rows().find((r) => r.id === this.threadId) ?? this.detail ?? { id: this.threadId, title: this.threadId, state: "idle" };
  }

  /** The whole pane, `width` × `height`: header, tabs, the tab's body and the composer at its foot. */
  render(c, cx, { width, height, back = null }) {
    const comp = composerFor(this.threadId);
    // The drawer above the composer holds only the questions asked in this thread.
    if (comp) comp.questions = this.open.list.filter((q) => q.thread === this.threadId);
    const row = this.row();
    const tabs = threadTabs(this.detail ?? row);
    const sub = tabs.some((t) => t.id === this.sub) ? this.sub : "conversation";
    const column = Math.max(280, Math.min(COLUMN, width - SIZE.gutter * 2));
    const foot = comp ? comp.height(column) + SIZE.foot + SPACE[3] : 0;
    return v_flex().id("bh-thread-pane").size_full().relative()
      .child(this.header(c, row, back, sub))
      .when(Boolean(this.problem) || this.gateFailures.length > 0, (el) => el.child(this.problemLines(c)))
      .child(this.tabsRow(c, tabs, sub))
      .when(sub === "conversation", (el) => el.child(this.mapRow(c)))
      .child(div().flex_1().min_h(0).w_full().relative()
        .child(v_flex().id(`bh-thread-body-${sub}`).absolute().top(0).left(0).right(0).bottom(foot).overflow_y_scroll().items_center()
          .child(v_flex().flex_none().w(column).py(SPACE[4]).gap(SPACE[3]).child(this.body(c, sub))))
        .when(Boolean(comp), (el) => el.child(v_flex().absolute().left(0).right(0).bottom(SIZE.foot).items_center()
          .child(comp.render(cx, Math.min(width, column + SIZE.gutter * 2), height, c)))));
  }

  /** Whether the active sub-tab already carries an urgent primary button in its body. */
  hasBodyPrimary(sub) {
    if (sub === "conversation") return this.approvals.some((r) => !this.approvalFolded.has(r.id));
    if (sub === "changes") return openReviewCount(this.reviewComments) > 0;
    if (sub === "steps") return Boolean(this.task?.goal?.pendingAmendment);
    return false;
  }

  /** 44px: back (narrow windows), the title in its state's colour (no glyph), the branch, the spend, the actions. */
  header(c, row, back, sub = this.sub) {
    const show = this.detail ?? row;
    const chip = branchChip(show);
    const spend = spendLine(this.detail?.cost, usd);
    const title = String(row.title || show.title || this.threadId || "Thread");
    const allowPrimary = !this.hasBodyPrimary(sub);
    return h_flex().id("bh-thread-header").flex_none().h(HEADER_H).px(SPACE[5]).gap(SPACE[3]).items_center().border_b(HAIR).border_color(c.edge)
      .when(Boolean(back), (el) => el.child(actionButton(c, "bh-thread-back", null, back, { icon: "chevron-left", tone: "quiet", tooltip: "Back to the list", a11y: "Back to the list" })))
      .child(div().id("bh-thread-title").flex_1().min_w(0).truncate().text_size(TYPE_SCALE.title).font_semibold().text_color(threadTone(c, row.state)).child(title))
      .when(Boolean(chip), (el) => el.child(h_flex().id("bh-thread-branch").flex_none().max_w(220).h(CHIP).px(SPACE[3]).items_center().rounded(RADIUS.control).bg(c.fill).border_1().border_color(c.edge)
        .tooltip(chip.path).accessibility_label(`Branch ${chip.label}, at ${chip.path}`)
        .child(div().truncate().text_size(TYPE_SCALE.metadata).text_color(c.textSecondary).child(chip.label))))
      .when(Boolean(spend), (el) => el.child(div().id("bh-thread-spend").flex_none().h(CHIP).px(SPACE[3]).flex().items_center().rounded_full().bg(c.well).text_size(TYPE_SCALE.metadata).text_color(c.textSecondary).child(spend)))
      .children(this.detail ? threadActions(this.detail).map((a) => this.actionButton(c, a, allowPrimary)) : [])
      .child(actionButton(c, "bh-thread-fork", "Fork", (_e, cx) => this.toggleFork(cx), { tone: "quiet", tooltip: "Fork this thread with carried context" }));
  }

  /** One header action; Archive asks again before it runs. */
  actionButton(c, a, allowPrimary = true) {
    const sure = a.id === "archive" && armed(this, "archiveArmed", this.threadId);
    const label = this.busy === a.id ? `${a.label}…` : sure ? "Archive for good?" : a.label;
    return actionButton(c, `bh-thread-act-${a.id}`, label, (_e, cx) => this.act(a.id, cx), {
      tone: a.danger ? (sure ? "danger" : "quiet") : a.id === "resolve" && allowPrimary ? "primary" : "secondary",
      disabled: Boolean(this.busy),
    });
  }

  /** What failed, in the danger tone, and each gate `bh task resolve` refused on. */
  problemLines(c) {
    return v_flex().id("bh-thread-problem").role("status").flex_none().px(SPACE[5]).pt(SPACE[3]).gap(SPACE[1])
      .when(Boolean(this.problem), (el) => el.child(div().text_size(TYPE_SCALE.metadata).text_color(c.danger).child(this.problem)))
      .children(this.gateFailures.map((f, i) => div().id(`bh-thread-gate-${i}`).text_size(TYPE_SCALE.metadata).text_color(c.danger).child(`· ${f}`)));
  }

  /** The tabs, and on Conversation the Summary / Normal / Verbose choice. */
  tabsRow(c, tabs, sub) {
    const mode = this.viewMode();
    return v_flex().flex_none().px(SPACE[5]).pt(SPACE[3]).gap(SPACE[3])
      .when(Boolean(this.detail?.forkOf), (el) => el.child(renderForkOrigin(c, { forkOf: threadMapModel(this.detail, { rows: this.owner.rows() }).forkOf, onOpen: (id, cx) => this.owner.openThread(id, cx) })))
      .when(this.forkOpen, (el) => el.child(this.forkBar(c)))
      .child(h_flex().gap(SPACE[3]).items_center()
        .child(segmented(c, {
          id: "bh-thread-tabs",
          items: tabs.map((t) => ({ id: t.id, label: t.label, on: t.id === sub })),
          onPick: (id, cx) => {
            this.sub = subOrDefault(id);
            cx.notify();
          },
        }))
        .child(div().flex_1())
        .when(sub === "conversation", (el) => el.child(segmented(c, {
          id: "bh-view-mode",
          choice: true,
          items: VIEW_MODES.map((m) => ({ id: m.id, label: m.label, on: m.id === mode })),
          onPick: (id, cx) => this.setViewMode(id, cx),
        }))));
  }

  /** The fork map under the tabs, when the thread has children or forks. */
  mapRow(c) {
    const map = this.detail && this.detailId === this.threadId ? threadMapModel(this.detail, { rows: this.owner.rows() }) : null;
    if (!map?.hasTree) return div();
    return div().flex_none().px(SPACE[5]).pt(SPACE[3]).child(renderThreadMap(c, {
      model: map,
      onPeek: (item, cx) => this.peekMapItem(item, cx),
      onOpen: (item, cx) => this.openMapItem(item, cx),
    }));
  }

  /** Peeks a child worker or forked thread from the map. */
  peekMapItem(item, cx) {
    const peek = this.owner.peek;
    if (item.kind === "fork") return peek.toggle({ kind: "thread", id: item.id }, cx);
    const live = this.childTerminal(item);
    peek.toggle({ kind: "agent", agent: { name: item.name, address: live?.address ?? item.address ?? item.name, state: item.state, task: this.threadId } }, cx);
  }

  /** Opens a forked thread or a child worker's terminal (else the Agents tab). */
  openMapItem(item, cx) {
    if (item.kind === "fork") return this.owner.openThread(item.id, cx);
    const live = this.childTerminal(item);
    if (live?.address) return openTerminal(live.address);
    this.sub = "agents";
    cx.notify();
  }

  /** A live terminal for a child worker, by address or name. */
  childTerminal(item) {
    const wanted = String(item.address || item.name || "").toLowerCase();
    return filterWake(terminals()).find((t) => t?.state === "live" && (String(t.address ?? "").toLowerCase() === wanted || String(t.name ?? "").toLowerCase() === wanted)) ?? null;
  }

  /** Inline input for starting a forked thread with carried context. */
  forkBar(c) {
    return h_flex().id("bh-fork-input").w_full().gap(SPACE[2]).items_center()
      .child(h_flex().flex_1().min_w(0).h(CONTROL).px(SPACE[3]).items_center().rounded(SIZE.control).bg(c.fill).border_1().border_color(c.controlBorder ?? c.edge)
        .accessibility_label("Context to carry into the forked thread")
        .child(Input.new(this.forkInput).flex_1().min_w(0).h_full().text_size(TYPE_SCALE.body).text_color(c.textPrimary)))
      .child(actionButton(c, "bh-fork-submit", "Create fork", (_e, cx) => this.submitFork(cx), { tone: "secondary", disabled: this.forking, tooltip: "Create forked thread (Enter)" }))
      .child(actionButton(c, "bh-fork-cancel", "Cancel", (_e, cx) => {
        this.forkOpen = false;
        cx.notify();
      }, { tone: "quiet", tooltip: "Cancel (Esc)" }));
  }

  /** The tab's body, or skeletons while the thread is read. */
  body(c, sub) {
    if (!this.detail || this.detailId !== this.threadId) return v_flex().gap(SPACE[2]).child(skeleton(c)).child(skeleton(c));
    if (sub === "plan") return this.planBody(c);
    if (sub === "steps") return this.detail.kind === "goal" ? this.milestonesBody(c) : this.stepsBody(c);
    if (sub === "changes") return this.changesBody(c);
    if (sub === "agents") return this.agentsBody(c);
    return this.conversationBody(c);
  }

  // ── Conversation ───────────────────────────────────────────────────────────────────────────

  /** Pending approvals, then the turns: you and the lead in bubbles, the workers folded into activity rows. */
  conversationBody(c) {
    const mode = this.viewMode();
    const rows = foldActivity(filterConversation(conversation(this.detail), mode));
    const summary = mode === "summary" ? threadSummary(this.detail) : "";
    const pending = this.approvals.filter((r) => !this.approvalFolded.has(r.id));
    return v_flex().id("bh-thread-feed").gap(SPACE[3])
      .children(pending.map((rec, i) => renderApprovalCard(c, {
        record: rec,
        answered: this.approvalAnswered.get(rec.id) ?? null,
        folded: this.approvalFolded.has(rec.id),
        expanded: this.machineOpen.has(`ap-${rec.id}`),
        onToggleCommand: (_e, cx) => {
          toggleMachine(this.machineOpen, `ap-${rec.id}`);
          cx.notify();
        },
        onAnswer: (r, ch, cx) => this.answerApproval(r, ch, cx),
        allowPrimary: i === 0,
      })).filter(Boolean))
      .when(Boolean(summary), (el) => el.child(div().id("bh-thread-summary").px(SPACE[3]).py(SPACE[2]).rounded(RADIUS.control).bg(c.fill).border_1().border_color(c.edge).text_size(TYPE_SCALE.body).text_color(c.textSecondary).child(summary)))
      .when(!rows.length && !pending.length && !summary, (el) => el.child(stateView(c, { id: "bh-thread-quiet", title: "Nothing said here yet.", line: "Write to the lead below; its replies, the workers' activity and the board appear here." })))
      .children(rows.map((r) => (r.kind === "turn" ? this.bubble(c, r.entry, mode) : this.activityRow(c, r, mode))));
  }

  /** A user or lead turn as a chat bubble: yours on the right, the lead's on the left under its name. */
  bubble(c, e, mode) {
    const mine = e.role === "user";
    const id = `bh-thread-turn-${e.key}`;
    const text = mode === "summary" ? e.first : e.text;
    const body = e.machine
      ? machineLine(c, { id: `${id}-text`, text: e.text, expanded: this.machineOpen.has(id), onToggle: (_e, cx) => {
        toggleMachine(this.machineOpen, id);
        cx.notify();
      } })
      : markdownWithFoldedCode(c, { id: `${id}-md`, text, open: this.machineOpen });
    return v_flex().w_full().when(mine, (el) => el.items_end()).when(!mine, (el) => el.items_start())
      .child(v_flex().id(id).role("article").accessibility_label(`${mine ? "You" : e.from}: ${e.first}`).max_w(`${80}%`).gap(SPACE[1])
        .px(SPACE[4]).py(SPACE[3]).rounded(RADIUS.card).bg(mine ? c.fill : c.ground).border_1().border_color(c.edge)
        .child(h_flex().gap(SPACE[2]).items_center()
          .child(div().text_size(TYPE_SCALE.metadata).font_semibold().text_color(mine ? c.textSecondary : agentInk(c, e.from)).child(mine ? "You" : e.from))
          .child(div().text_size(TYPE_SCALE.metadata).text_color(c.textMuted).child(ago(e.at))))
        .child(div().text_size(TYPE_SCALE.body).line_height(`${LINE.md}px`).text_color(c.textPrimary).child(body))
        .when(e.images?.length > 0, (el) => el.child(shotThumbnails(c, e.images, { idPrefix: `${id}-shot`, note: e.first }))));
  }

  /** A run of worker and board turns as one line that unfolds into its entries. */
  activityRow(c, r, mode) {
    const open = entryIsOpen(mode, r.key, this.expanded, this.verboseFolded);
    const toggle = (cx) => {
      if (mode === "summary") return;
      if (mode === "verbose") toggleMachine(this.verboseFolded, r.key);
      else toggleMachine(this.expanded, r.key);
      cx.notify();
    };
    const head = clickable(
      activates(h_flex().h(CONTROL).px(SPACE[3]).gap(SPACE[2]).items_center().rounded(RADIUS.control)
        .accessibility_label(`${r.line}${open ? " (open)" : ""}`)
        .on_click((_e, cx) => toggle(cx))
        .child(svg(ICON(open ? "chevron-down" : "chevron-right")).flex_none().size(GLYPH.sm).text_color(c.textMuted))
        .child(div().flex_1().min_w(0).truncate().text_size(TYPE_SCALE.metadata).text_color(c.textSecondary).child(r.line))
        .child(div().flex_none().text_size(TYPE_SCALE.metadata).text_color(c.textMuted).child(ago(r.items.at(-1)?.at))), toggle),
      c,
      `bh-thread-activity-${r.key}`,
      { fill: c.hover },
    );
    const foldedPics = !open ? r.items.flatMap((e) => e.images ?? []) : [];
    return v_flex().w_full().gap(SPACE[1]).child(head)
      .when(foldedPics.length > 0, (el) => el.child(shotThumbnails(c, foldedPics, { idPrefix: `bh-thread-act-shot-${r.key}`, note: r.line }).ml(SPACE[5])))
      .when(open, (el) => el.child(v_flex().pl(SPACE[5]).gap(SPACE[1]).children(r.items.map((e) => this.entry(c, e, mode)))));
  }

  /** One worker or board entry inside an activity row: type word, author (agent colour), time, its text. */
  entry(c, e, mode) {
    const open = mode === "verbose" || this.expanded.has(e.key);
    const head = h_flex().gap(SPACE[2]).items_center()
      .child(div().flex_none().text_size(TYPE_SCALE.metadata).text_color(c.textMuted).child(e.word))
      .child(div().flex_none().text_size(TYPE_SCALE.metadata).font_semibold().text_color(agentInk(c, e.from)).child(e.from))
      .when(Boolean(e.to), (el) => el.child(div().flex_none().text_size(TYPE_SCALE.metadata).text_color(c.textMuted).child(`→ ${e.to}`)))
      .child(div().flex_none().text_size(TYPE_SCALE.metadata).text_color(c.textMuted).child(ago(e.at)));
    const id = `bh-thread-entry-${e.key}`;
    const body = e.machine
      ? machineLine(c, { id: `${id}-text`, text: e.text, expanded: open, onToggle: (_e, cx) => {
        toggleEntryOpen(mode, e.key, this.expanded, this.verboseFolded);
        cx.notify();
      } })
      : open
        ? div().text_size(TYPE_SCALE.body).line_height(`${LINE.md}px`).text_color(c.textPrimary).child(e.text)
        : div().truncate().text_size(TYPE_SCALE.body).text_color(c.textPrimary).child(e.first);
    const card = v_flex().role("article").accessibility_label(`${e.word} from ${e.from}: ${e.first}`).gap(SPACE[1]).px(SPACE[3]).py(SPACE[2]).rounded(RADIUS.control)
      .child(head)
      .child(body)
      .when(e.images?.length > 0, (el) => el.child(shotThumbnails(c, e.images, { idPrefix: `${id}-shot`, note: e.first })));
    if (e.machine || !e.more || mode !== "normal") return card.id(id);
    return clickable(card.on_click((_e, cx) => {
      toggleMachine(this.expanded, e.key);
      cx.notify();
    }), c, id, { fill: c.hover });
  }

  // ── Plan ───────────────────────────────────────────────────────────────────────────────────

  /** Plan: the plan as drawn in the plan sheet, which opens for comments and Start. */
  planBody(c) {
    const p = planModel(this.detail);
    if (!p) return stateView(c, { id: "bh-thread-plan-none", title: "The plan is not written yet.", line: "The lead writes it while the thread is planned; it appears here." });
    return v_flex().gap(SPACE[3])
      .child(h_flex().gap(SPACE[3]).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(TYPE_SCALE.title).font_semibold().text_color(c.textPrimary).child(p.title))
        .child(actionButton(c, "bh-thread-plan-open", "Open plan", (_e, cx) => this.openPlanSheet(p, cx), { tone: "secondary", tooltip: "Open the plan sheet: comment, and start it" })))
      .child(p.markdown
        ? markdownWithFoldedCode(c, { id: `bh-thread-plan-${p.id}`, text: p.markdown, open: this.machineOpen })
        : div().text_size(TYPE_SCALE.body).text_color(c.textSecondary).child("The plan is still being written; open the plan sheet to follow it."));
  }

  /** Opens the plan sheet: the full plan read by id, else the copy the thread holds. */
  openPlanSheet(p, cx) {
    if (!p.id) return openPlan(p.plan);
    cx.spawn(async (cx) => {
      const why = await openFullPlan(p.id);
      if (why) openPlan(p.plan);
      cx.notify();
    });
  }

  // ── Steps ──────────────────────────────────────────────────────────────────────────────────

  /** Steps: one expandable card per step, with its live terminal, timeline, comments and actions. */
  stepsBody(c) {
    const t = this.task;
    if (!t) return v_flex().gap(SPACE[2]).child(skeleton(c)).child(skeleton(c));
    const steps = Array.isArray(t.steps) ? t.steps : [];
    if (!steps.length) return stateView(c, { id: "bh-thread-steps-none", title: "No steps yet.", line: "The lead adds steps once the plan is agreed." });
    const comments = openFirst(t.comments);
    const live = terminals();
    const next = steps.find((s) => !["done", "skipped", "active", "blocked"].includes(s.status));
    const allOpen = steps.every((s) => this.expandedSteps.has(s.n));
    return v_flex().gap(SPACE[2])
      .when(Boolean(t.goal), (el) => el.child(this.goalCriteriaStrip(c, t)))
      .child(h_flex().justify_end().child(actionButton(c, "bh-steps-toggle-all", allOpen ? "Collapse all" : "Expand all", (_e, cx) => {
        this.expandedSteps = allOpen ? new Set() : new Set(steps.map((s) => s.n));
        cx.notify();
      }, { tone: "quiet" })))
      .children(steps.map((s) => this.stepCard(c, t, s, { next: s === next, comments, live })));
  }

  /** One step card: a header that folds, and its body while open. */
  stepCard(c, t, s, { next, comments, live }) {
    const expanded = this.expandedSteps.has(s.n);
    const notes = comments.filter((x) => x.step === s.n);
    const who = stepAgents(s.agentName && !s.agent ? { agent: s.agentName } : s);
    const term = terminalForStep(s, t.children ?? [], live);
    const termWorking = Boolean(term && live.find((x) => (x.address ?? x.id) === term.id)?.status === "working");
    const hl = this.stepFinishing.get(`${t.id}:${s.n}`);
    return v_flex().relative().flex_none().rounded(RADIUS.control).bg(c.fill).border_1().border_color(expanded ? alpha(c.accent, 0.45) : c.edge).px(SPACE[4]).py(SPACE[3]).gap(SPACE[3])
      .when(Boolean(hl), (el) => el.child(div().id(`bh-step-hl-${t.id}-${s.n}`).absolute().inset_0().rounded(RADIUS.control).bg(stateTone(c, "done")).opacity(hl === "on" ? 0.14 : 0).transition("opacity", MOTION.highlight)))
      .child(this.stepCardHeader(c, t, s, { expanded, next, who, liveNotes: notes.filter((x) => x.open !== false).length, working: s.status === "active" || termWorking }))
      .when(expanded, (el) => el.child(this.stepCardBody(c, t, s, { notes, term })));
  }

  /** A step card's header: status, number, title, next, who (in their colour), time, open comments, report. */
  stepCardHeader(c, t, s, { expanded, next, who, liveNotes, working }) {
    const first = who[0] ?? s.agentName ?? null;
    const done = s.status === "done" || s.status === "skipped";
    const time = stepTime(s);
    return clickable(
      h_flex().gap(SPACE[2]).items_center().rounded(SIZE.nested).on_click((_e, cx) => this.toggleStep(s.n, cx))
        .child(svg(ICON(expanded ? "chevron-down" : "chevron-right")).flex_none().size(GLYPH.sm).text_color(c.faint))
        .child(statusMark(c, s.status, MARK))
        .child(div().flex_none().w(SPACE[5] + SPACE[2]).text_size(TYPE.sm).text_color(c.muted).child(`${s.n}.`))
        .child(div().flex_1().min_w(0).text_size(TYPE.md).font_medium().line_height(`${LINE.md}px`).text_color(done ? c.muted : c.ink).child(s.title))
        .when(next, (el) => el.child(pill(c, "next", c.accent)))
        .when(Boolean(first), (el) => el.child(div().flex_none().text_size(TYPE.sm).font_medium().text_color(agentInk(c, first)).child(who.length > 1 ? `${who.length} agents` : first)))
        .when(working, (el) => el.child(pill(c, "working", stateTone(c, "working"), { pulse: true })))
        .when(Boolean(time), (el) => el.child(div().flex_none().text_size(TYPE.sm).text_color(c.muted).child(`· ${time}`)))
        .when(liveNotes > 0, (el) => el.child(h_flex().flex_none().gap(SPACE[1]).items_center().text_size(TYPE.xs).text_color(c.accent).child(svg(ICON("comment")).size(GLYPH.sm)).child(String(liveNotes))))
        .when(Boolean(s.report?.file), (el) => el.child(reportLink(c, s.report.file, `bh-step-report-${t.id}-${s.n}`))),
      c,
      `bh-step-${t.id}-${s.n}`,
    );
  }

  /** An open step: its note and report, skills, timeline, comments, then Open terminal, Comment and its moves. */
  stepCardBody(c, t, s, { notes, term }) {
    const events = Array.isArray(s.events) ? s.events : [];
    const skills = skillsLine(s.skills);
    const usage = usageText(s.usage);
    const commenting = this.noteAt?.kind === "step" && this.noteAt.n === s.n;
    return v_flex().ml(SPACE[5] + SPACE[3]).pt(SPACE[3]).gap(SPACE[3]).border_t(HAIR).border_color(c.edge)
      .when(Boolean(s.note), (el) => el.child(mutedLine(c, s.note)))
      .when(Boolean(s.report?.summary), (el) => el.child(mutedLine(c, s.report.summary)))
      .when(Boolean(skills), (el) => el.child(div().text_size(TYPE.xs).text_color(c.faint).child(skills)))
      .when(events.length > 0, (el) => el.child(v_flex().gap(SPACE[2]).children(events.map((ev, i) => stepEventRow(c, ev, i)))))
      .when(notes.length > 0, (el) => el.child(v_flex().gap(SPACE[2]).children(notes.map((x) => this.commentNote(c, t, x)))))
      .when(commenting, (el) => el.child(this.noteBox(c)))
      .child(h_flex().flex_wrap().gap(SPACE[2]).items_center().justify_between().pt(SPACE[1])
        .child(h_flex().flex_wrap().gap(SPACE[2]).items_center()
          .when(Boolean(term), (el) => el.child(actionButton(c, `bh-step-term-${t.id}-${s.n}`, "Open terminal", (_e, cx) => {
            cx.stop_propagation();
            openTerminal(term.id);
          }, { icon: "page-terminals" })))
          .child(actionButton(c, `bh-step-comment-${t.id}-${s.n}`, "Comment", (_e, cx) => {
            cx.stop_propagation();
            this.startNote({ kind: "step", n: s.n, title: s.title }, "", cx);
          }, { icon: "comment" }))
          .children(stepActions(s).map((a) => actionButton(c, `bh-step-act-${t.id}-${s.n}-${a.id}`, a.label, (_e, cx) => {
            cx.stop_propagation();
            this.actTask(["task", "step", t.id, String(s.n), a.to], cx, (r, cx) => {
              if (r.code === 0) composerFor(t.id)?.say(`Step ${s.n}: ${a.label}`, cx);
            });
          }, { tone: a.tone }))))
        .when(Boolean(usage), (el) => el.child(div().flex_none().text_size(TYPE.xs).text_color(c.faint).child(usage))));
  }

  /** A comment of yours on a step, with its links; the edit box opens under it. */
  commentNote(c, t, x) {
    const actions = this.commentActions(t, x);
    const row = commentRow(c, x, actions, COMMENT_LINKS).mr(SPACE[3]);
    return actions.editing ? v_flex().flex_none().gap(SPACE[2]).child(row).child(this.noteBox(c)) : row;
  }

  /** The inline comment box: one input, Save and Cancel. */
  noteBox(c) {
    return h_flex().id("bh-step-note").w_full().gap(SPACE[2]).items_center()
      .child(h_flex().flex_1().min_w(0).h(CONTROL).px(SPACE[3]).items_center().rounded(SIZE.control).bg(c.ground).border_1().border_color(c.controlBorder ?? c.edge)
        .accessibility_label("Comment")
        .child(Input.new(this.noteInput).flex_1().min_w(0).h_full().text_size(TYPE_SCALE.body).text_color(c.textPrimary)))
      .child(actionButton(c, "bh-step-note-save", "Save", (_e, cx) => this.saveNote(cx), { tone: "primary", tooltip: "Save (Enter)" }))
      .child(actionButton(c, "bh-step-note-cancel", "Cancel", (_e, cx) => {
        this.noteAt = null;
        cx.notify();
      }, { tone: "quiet", tooltip: "Cancel (Esc)" }));
  }

  // ── Milestones (a Goal) ────────────────────────────────────────────────────────────────────

  /** Milestones: each with its done-when and when it shipped, then the DONE criteria and the iterations. */
  milestonesBody(c) {
    const ms = Array.isArray(this.detail?.goal?.milestones) ? this.detail.goal.milestones : [];
    const t = this.task;
    return v_flex().gap(SPACE[3])
      .when(!ms.length, (el) => el.child(stateView(c, { id: "bh-thread-milestones-none", title: "No milestones yet.", line: "The lead sets the goal's milestones; each one shows here with what makes it done." })))
      .when(ms.length > 0, (el) => el.child(v_flex().id("bh-goal-milestones").role("list").gap(SPACE[1]).children(ms.map((m) => this.milestoneRow(c, m)))))
      .when(Boolean(t?.goal), (el) => el.child(this.goalCriteriaStrip(c, t)).child(this.iterations(c, t)));
  }

  /** One milestone: number and title, its state word, its done-when muted, and when it shipped. */
  milestoneRow(c, m) {
    const shipped = Boolean(m.shippedAt);
    const word = shipped ? `Shipped ${ago(m.shippedAt)} ago` : String(m.status ?? "planned");
    return v_flex().id(`bh-goal-milestone-${m.n}`).role("list_item").px(SPACE[3]).py(SPACE[2]).gap(SPACE[1]).rounded(RADIUS.control).bg(c.fill).border_1().border_color(c.edge)
      .child(h_flex().gap(SPACE[3]).items_center()
        .child(div().flex_none().text_size(TYPE_SCALE.metadata).text_color(c.textMuted).child(`${m.n}.`))
        .child(div().flex_1().min_w(0).truncate().text_size(TYPE_SCALE.body).font_medium().text_color(shipped ? c.textSecondary : c.textPrimary).child(String(m.title ?? "")))
        .child(div().flex_none().text_size(TYPE_SCALE.metadata).text_color(shipped ? stateTone(c, "done") : c.textMuted).child(word)))
      .when(Boolean(m.doneWhen), (el) => el.child(div().text_size(TYPE_SCALE.metadata).text_color(c.textMuted).child(`Done when: ${m.doneWhen}`)));
  }

  /** The Goal's DONE criteria, its pending amendment (Approve / Reject) and Verify now. */
  goalCriteriaStrip(c, t) {
    const g = t.goal;
    const prog = goalProgressModel(t);
    const criteria = Array.isArray(g?.criteria) ? g.criteria : [];
    const spend = formatUsd(t.spendUsd ?? t.usage?.costUsd) || "$0.00";
    const cap = g?.maxSpendUsd ? `$${g.maxSpendUsd}` : "∞";
    const amd = g?.pendingAmendment ?? null;
    return v_flex().id(`bh-goal-strip-${t.id}`).flex_none().p(SPACE[3]).gap(SPACE[2]).rounded(RADIUS.control).bg(c.fill).border_1().border_color(amd ? alpha(c.warning, 0.55) : c.edge)
      .child(h_flex().gap(SPACE[2]).items_center()
        .child(div().flex_1().min_w(0).text_size(TYPE.sm).font_semibold().text_color(c.ink).child(`DONE criteria · ${prog?.done ?? 0}/${prog?.total ?? criteria.length}`))
        .child(div().flex_none().text_size(TYPE.xs).text_color(c.muted).child(`iter ${g?.iteration ?? 0} · ${spend}/${cap}`))
        .when(t.status !== "done" && t.status !== "abandoned", (el) => el.child(actionButton(c, `bh-goal-verify-${t.id}`, this.goalVerifying ? "Verifying…" : "Verify now", (_e, cx) => this.verifyGoalNow(t, cx), { icon: "refresh-cw", tone: "secondary", disabled: this.goalVerifying }))))
      .when(Boolean(amd), (el) => el.child(v_flex().p(SPACE[2]).gap(SPACE[2]).rounded(SIZE.nested).bg(alpha(c.warning, 0.1)).border_1().border_color(alpha(c.warning, 0.35))
        .child(div().text_size(TYPE.xs).font_semibold().text_color(c.warning).child(`Proposed amendment (${amd.action}${amd.criterionId ? ` ${amd.criterionId}` : ""}): ${amd.text || "(drop)"}`))
        .child(div().text_size(TYPE.xs).text_color(c.muted).child(`Reason: ${amd.reason || "none"}`))
        .child(h_flex().gap(SPACE[2]).items_center()
          .child(actionButton(c, `bh-goal-amd-approve-${t.id}`, "Approve", (_e, cx) => this.resolveAmendment(t, true, cx), { tone: "primary" }))
          .child(actionButton(c, `bh-goal-amd-reject-${t.id}`, "Reject", (_e, cx) => this.resolveAmendment(t, false, cx), { tone: "danger" })))))
      .when(criteria.length > 0, (el) => el.child(v_flex().gap(SPACE[1]).children(criteria.map((cr) => this.criterionRow(c, t, cr)))));
  }

  /** One DONE criterion: its verdict mark, kind and text; its evidence unfolds on a click. */
  criterionRow(c, t, cr) {
    const b = goalCriterionBadge(cr);
    const key = `${t.id}:${cr.id}`;
    const open = this.expandedCriteria.has(key);
    const hasLog = Boolean(cr.evidence);
    return v_flex().gap(1)
      .child(clickable(h_flex().px(SPACE[2]).py(SPACE[1]).gap(SPACE[2]).items_center().rounded(SIZE.nested)
        .on_click((_e, cx) => {
          if (!hasLog) return;
          toggleMachine(this.expandedCriteria, key);
          cx.notify();
        })
        .child(div().flex_none().w(14).text_size(TYPE.xs).font_semibold().text_color(toneColor(c, b.tone)).child(b.icon))
        .child(div().flex_none().px(SPACE[1]).rounded(SIZE.nested).bg(c.well).text_size(TYPE.xs).text_color(c.muted).child(cr.kind))
        .child(div().flex_1().min_w(0).truncate().text_size(TYPE.sm).text_color(c.ink).child(cr.text))
        .when(hasLog, (el) => el.child(div().flex_none().text_size(TYPE.xs).text_color(c.faint).child(open ? "▴" : "▾"))), c, `bh-goal-cr-${t.id}-${cr.id}`))
      .when(open && hasLog, (el) => el.child(div().ml(SPACE[5]).px(SPACE[2]).py(SPACE[1]).rounded(SIZE.nested).bg(c.well).text_size(TYPE.xs).text_color(b.tone === "danger" ? c.danger : c.muted).child(cr.evidence)));
  }

  /** The Goal's verification iterations, newest first: verdict, ratchet, lesson. */
  iterations(c, t) {
    const rows = Array.isArray(t.iterations) ? [...t.iterations].reverse() : [];
    if (!rows.length) return div();
    return v_flex().gap(SPACE[2]).child(sectionLabel(c, "Iterations")).children(rows.map((r) => {
      const pass = r.verdict === "PASS";
      const passed = Array.isArray(r.passed) ? r.passed : [];
      const failed = Array.isArray(r.failed) ? r.failed : [];
      return v_flex().id(`bh-goal-iter-${t.id}-${r.n}`).p(SPACE[3]).gap(SPACE[2]).rounded(RADIUS.control).bg(c.fill).border_1().border_color(r.reverted ? alpha(c.warning, 0.45) : c.edge)
        .child(h_flex().gap(SPACE[2]).items_center()
          .child(div().text_size(TYPE.sm).font_semibold().text_color(c.ink).child(`Iteration #${r.n}`))
          .child(pill(c, r.verdict || "FAIL", pass ? c.success : c.danger))
          .when(Boolean(r.improved), (el) => el.child(pill(c, "Ratchet ↑", c.success)))
          .when(Boolean(r.reverted), (el) => el.child(pill(c, "Reverted to best", c.warning)))
          .child(div().flex_1())
          .child(div().text_size(TYPE.xs).text_color(c.faint).child(`${formatUsd(r.spendUsd) || "$0.00"}${r.at ? ` · ${boardAge(r.at)}` : ""}`)))
        .child(div().text_size(TYPE.xs).text_color(c.muted).child(`Passed: ${passed.join(", ") || "none"} · Failed: ${failed.join(", ") || "none"}`))
        .when(Boolean(r.lesson), (el) => el.child(div().text_size(TYPE.xs).text_color(r.reverted ? c.warning : c.ink).child(`Lesson: ${r.lesson}`)));
    }));
  }

  // ── Changes ────────────────────────────────────────────────────────────────────────────────

  /** Changes: the diff against the thread's base; each file opens in place with inline review comments. */
  changesBody(c) {
    const ch = changesModel(this.detail);
    if (!ch.available) return stateView(c, { id: "bh-thread-changes-none", title: "No changes yet.", line: "Files this thread's agents change appear here, with lines added and removed." });
    const openCount = openReviewCount(this.reviewComments);
    return v_flex().gap(SPACE[2])
      .child(h_flex().gap(SPACE[3]).items_center()
        .child(div().flex_1().min_w(0).text_size(TYPE_SCALE.body).text_color(c.textSecondary).child(ch.summary))
        .when(openCount > 0, (el) => el.child(actionButton(c, "bh-review-send", `Send to Dev · ${openCount}`, (_e, cx) => this.sendReviewComments(cx), { tone: "primary", disabled: this.reviewSending, tooltip: "Send open review comments to Dev" })))
        .child(actionButton(c, "bh-thread-changes-open", "Open diff", () => run("mod.open", { name: "changes" }), { tone: "quiet", tooltip: "Open the Changes window" })))
      .when(Boolean(ch.branch), (el) => el.child(machineLine(c, {
        id: "bh-thread-changes-branch",
        text: ch.from ? `${ch.branch} ← ${ch.from}` : ch.branch,
        expanded: this.machineOpen.has("bh-thread-changes-branch"),
        onToggle: (_e, cx) => {
          toggleMachine(this.machineOpen, "bh-thread-changes-branch");
          cx.notify();
        },
      })))
      .child(v_flex().id("bh-thread-changes").role("list").gap(SPACE[1]).children(ch.files.map((f) => this.changeRow(c, f))))
      .when(ch.truncated, (el) => el.child(div().text_size(TYPE_SCALE.metadata).text_color(c.textMuted).child("More files changed than are listed; open the diff for all of them.")));
  }

  /** One changed file: path, +added, −removed; open, its diff with the review comments under it. */
  changeRow(c, f) {
    const open = this.expandedDiffs.has(f.path);
    const toggle = (cx) => this.toggleDiff(f.path, cx);
    const row = clickable(activates(h_flex().role("list_item").accessibility_label(`${f.path}: ${f.added} added, ${f.removed} removed${open ? " (expanded)" : ""}`).h(CONTROL).px(SPACE[3]).gap(SPACE[3]).items_center().rounded(RADIUS.control)
      .on_click((_e, cx) => toggle(cx))
      .child(div().flex_1().min_w(0).truncate().text_size(TYPE_SCALE.body).text_color(c.textPrimary).child(f.path))
      .child(div().flex_none().text_size(TYPE_SCALE.metadata).text_color(c.stateDone ?? c.textSecondary).child(`+${f.added}`))
      .child(div().flex_none().text_size(TYPE_SCALE.metadata).text_color(c.stateFailed ?? c.textSecondary).child(`−${f.removed}`)), toggle), c, `bh-thread-change-${f.path}`, { fill: c.hover });
    if (!open) return row;
    const diff = renderDiffView(c, {
      path: f.path,
      diff: this.diffs.get(f.path) ?? null,
      loading: this.diffLoading.has(f.path),
      comments: this.reviewComments,
      commentingLine: this.reviewCommenting?.path === f.path ? this.reviewCommenting.line : null,
      commentInput: this.reviewInput,
      saving: this.reviewSaving,
      onPickLine: (p, l, cx) => this.startReviewComment(p, l, cx),
      onSaveComment: (cx) => this.saveReviewComment(cx),
      onCancelComment: (cx) => {
        this.reviewCommenting = null;
        cx.notify();
      },
      onRemoveComment: (cm, cx) => this.removeReviewComment(cm, cx),
    });
    return diff ? v_flex().w_full().gap(SPACE[1]).child(row).child(div().w_full().child(diff)) : row;
  }

  // ── Agents ─────────────────────────────────────────────────────────────────────────────────

  /** Agents: the thread's own agents, one line each (name in its colour, status, what it does now), Open terminal and CLI. */
  agentsBody(c) {
    const rows = threadAgentRows(this.detail, filterWake(terminals()), this.threadId);
    if (!rows.length) return stateView(c, { id: "bh-thread-agents-none", title: "No agents on this thread yet.", line: "The lead and the workers it starts appear here while they run." });
    return v_flex().id("bh-thread-agents").role("list").gap(SPACE[1]).children(rows.map((a) => this.agentRow(c, a)));
  }

  /** One agent: name (agent colour, no icon or dot), status, activity, then its terminal and its CLI. */
  agentRow(c, a) {
    const key = a.name.toLowerCase().replace(/[^a-z0-9-]/g, "-");
    return h_flex().id(`bh-thread-agent-${key}`).role("list_item").accessibility_label(`${a.name}: ${a.status}${a.activity ? `, ${a.activity}` : ""}`)
      .min_h(CONTROL + SPACE[3]).px(SPACE[3]).gap(SPACE[3]).items_center().rounded(RADIUS.control).hover((s) => s.bg(c.hover))
      .child(div().flex_none().w(150).truncate().text_size(TYPE_SCALE.body).font_semibold().text_color(agentInk(c, a.agent || a.name)).child(a.lead ? `${a.name} · lead` : a.name))
      .child(div().flex_none().w(72).text_size(TYPE_SCALE.metadata).text_color(a.status === "Working" ? stateTone(c, "working") : c.textMuted).child(a.status))
      .child(div().flex_1().min_w(0).truncate().text_size(TYPE_SCALE.metadata).text_color(c.textSecondary).child(a.activity || "—"))
      .when(Boolean(a.address), (el) => el
        .child(actionButton(c, `bh-thread-agent-term-${key}`, "Open terminal", () => openTerminal(a.address), { tone: "quiet", tooltip: `Show ${a.name}'s terminal` }))
        .child(actionButton(c, `bh-thread-agent-cli-${key}`, "CLI", (_e, cx) => this.openCli(a.address, cx), { tone: "quiet", tooltip: "Open the full CLI (/cli)" })));
  }
}

/** A step's recorded time (its `timeMs`, else its stored `workedMs`); "" for one not started. */
function stepTime(s) {
  const ms = Number.isFinite(s.timeMs) ? s.timeMs : (s.workedMs ?? 0);
  if (!ms && s.status !== "active") return "";
  return duration(ms);
}

/** Clickable screenshot thumbnails (e.g. paired Before / After shots) opening together in Lightbox. */
function shotThumbnails(c, pics, { idPrefix, note = "" }) {
  const labelFor = (p, j) => p.label || (pics.length === 2 ? (j === 0 ? "Before" : "After") : `Screenshot ${j + 1}`);
  const items = pics.map((p, j) => ({ image: p.image || p.file, title: labelFor(p, j), note }));
  return h_flex().gap(SPACE[2]).flex_wrap().items_start().children(pics.map((p, i) => {
    const label = labelFor(p, i);
    const open = () => openLightbox({ items, at: i });
    return clickable(
      activates(
        v_flex().w(112).rounded(SIZE.nested).bg(c.well).border_1().border_color(c.edge).overflow_hidden()
          .role("button").accessibility_label(`Open ${label} screenshot`)
          .on_click((_e, cx) => { cx.stop_propagation(); open(); })
          .child(image(p.image || p.file).w(110).h(68))
          .child(div().px(SPACE[2]).py(SPACE[1]).truncate().text_size(TYPE.xs).text_color(c.muted).child(label)),
        open,
      ),
      c,
      `${idPrefix}-${i}`,
      { edge: true },
    );
  }));
}

/** One event in an open step's timeline (checks, board posts, reports, merges, paired screenshots). */
function stepEventRow(c, ev, idx) {
  const label = ev.kind === "board" && ev.detail ? String(ev.detail) : String(ev.kind ?? "event");
  const head = ev.kind === "board" ? (ev.from || "team") : (ev.text || ev.from || label);
  const tail = ev.kind === "board" ? ev.text : ev.detail;
  const when = boardAge(ev.at);
  const id = `bh-ev-${idx}-${hash(`${ev.at}${ev.text}`)}`;
  const row = h_flex().id(id).gap(SPACE[2]).items_center().text_size(TYPE.sm)
    .child(pill(c, label, toneColor(c, stepEventTone(ev))))
    .child(div().flex_none().font_medium().text_color(c.ink).child(String(head ?? "")))
    .when(Boolean(tail), (el) => el.child(div().flex_1().min_w(0).truncate().text_color(c.muted).child(`· ${tail}`)))
    .when(Boolean(when), (el) => el.child(div().flex_none().text_size(TYPE.xs).text_color(c.faint).child(when)));
  const pics = eventImages(ev);
  if (!pics.length) return row;
  return v_flex().gap(SPACE[2]).child(row).child(shotThumbnails(c, pics, { idPrefix: `${id}-shot`, note: ev.text || "" }).ml(SPACE[4]));
}

/** A quiet Report link: the file opens over the page, from the project folder. */
function reportLink(c, file, id) {
  const open = (_e, cx) => {
    cx.stop_propagation();
    openFile({ path: file, root: projectDir() });
  };
  return focusable(
    pressable(h_flex().flex_none().h(CHIP).px(SPACE[2]).gap(SPACE[2]).items_center().rounded(SIZE.nested)
      .text_size(TYPE.sm).text_color(c.muted).hover((s) => s.bg(c.hover).text_color(c.ink)).on_click(open)
      .child(svg(ICON("file")).flex_none().size(GLYPH.sm)).child("Report")),
    id, c);
}
