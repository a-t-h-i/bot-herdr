// Plans: every plan with its status and round, its open questions, and a click that opens the
// plan sheet (plandoc.js) for line comments and Start task. Pure helpers first, then the view.

import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { settings, setShared, shared, readTextFile } from "herdr";
import { SIZE, SPACE, TYPE_SCALE, CONTROL, RADIUS, stateTone, clickable } from "./look.js";
import { safeRender } from "./render-safe.js";
import { colors } from "./theme.js";
import { stateView } from "./switch.js";
import { actionButton } from "./button.js";
import { sectionLabel, openFullPlan, openAsked, answerInChatButton } from "./plandoc.js";
import { bhJson, projectDir } from "./bh.js";
import { activeStage, openWork, showPage, viewShown, THREAD_KINDS } from "./pages.js";
import { appKeyAction } from "./rowkeys.js";
import { KEYMAP_OPEN } from "./keymap.js";

const REFRESH_MS = 10000;
const MAX = 1140; // the work pages' widest column
const GROUPS = ["ready", "grilling", "task"];

export const PLAN_STATUS_WORDS = { grilling: "Grilling", ready: "Ready", task: "Started" };

/** The word for a plan's status: the known one, else the status with its first letter capitalised. */
export function planStatusWord(status) {
  const s = typeof status === "string" ? status : "";
  if (Object.prototype.hasOwnProperty.call(PLAN_STATUS_WORDS, s)) return PLAN_STATUS_WORDS[s];
  return s ? s[0].toUpperCase() + s.slice(1) : "";
}

/** Rows from `bh plan list --json`, newest updated first, each shaped for the list; no id, no row. */
export function planRows(list) {
  if (!Array.isArray(list)) return [];
  const rows = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const id = typeof item.id === "string" ? item.id.trim() : typeof item.id === "number" && Number.isFinite(item.id) ? String(item.id) : "";
    if (!id) continue;
    const status = typeof item.status === "string" ? item.status : "";
    const round = Number(item.round);
    rows.push({
      updated: typeof item.updated === "string" ? item.updated : "",
      row: {
        id,
        title: typeof item.title === "string" ? item.title : "",
        status,
        word: planStatusWord(status),
        round: Number.isFinite(round) ? round : 0,
        task: item.task ?? null,
        goal: item.goal ?? null,
      },
    });
  }
  rows.sort((a, b) => {
    const ta = Date.parse(a.updated);
    const tb = Date.parse(b.updated);
    return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
  });
  return rows.map((entry) => entry.row);
}

export { openAsked };

/** The started plan's thread id, or null when the plan has none. */
export function planTarget(r) {
  if (typeof r?.task === "string" && r.task) return r.task;
  if (typeof r?.goal === "string" && r.goal) return r.goal;
  return null;
}

/** A task.json record's work page kind: a Goal for `kind: "goal"` or legacy `mode: "goal"`, else a task. */
export function recordKind(rec) {
  return rec && typeof rec === "object" && (rec.kind === "goal" || rec.mode === "goal") ? "goal" : "task";
}

/** A started plan's work: its thread id, "goal" or "task" kind and button label; null while unstarted. */
export function planWork(r, sharedKinds = null, cachedKinds = null) {
  if (r?.status !== "task") return null;
  const target = planTarget(r);
  if (!target) return null;
  const s = sharedKinds && typeof sharedKinds === "object" ? sharedKinds[target] : null;
  const c = cachedKinds && typeof cachedKinds === "object" ? cachedKinds[target] : null;
  const kind = s === "goal" || s === "task" ? s : c === "goal" || c === "task" ? c : "task";
  return { target, kind, label: kind === "goal" ? "Open goal" : "Open task" };
}

/** Logs a part that failed to draw; never throws while reporting. */
function report(view, message) {
  try {
    console.error(`bot-herdr [render:${view}]: ${message}`);
  } catch {
    // Never throw while reporting.
  }
}

export class Plans {
  init(_given, cx) {
    this.data = null; // the last list's rows
    this.open = {}; // plan id -> its open question sets
    this.kinds = {}; // thread id -> "task" | "goal" read from task.json
    this.failed = false;
    this.busy = false;
    this.shown = false;
    this.problem = null; // { id, text } when opening a plan failed
    this.width = 1200;
    this.searching = false;
    this.handle = cx.focus_handle();
    this.search = InputState.new({ placeholder: "Search plans" });
    this.search.on("change", (_e, cx) => cx.notify());
    this.search.on("focus", (_e, cx) => {
      this.searching = true;
      cx.notify();
    });
    this.search.on("blur", (_e, cx) => {
      this.searching = false;
      cx.notify();
    });
    this.load(cx);
    cx.timer.every(REFRESH_MS, (cx) => {
      if (viewShown("plans") && activeStage() !== "terminals") this.refresh(cx);
    });
  }

  refresh(cx) {
    this.load(cx);
  }

  /** App keys shared by every destination: Ctrl+1..5 switch pages, `?` opens the keyboard map. */
  keys(e, cx) {
    const app = appKeyAction(e, { typing: this.searching });
    if (app?.kind === "page") {
      showPage(app.page);
      return cx.stop_propagation();
    }
    if (app?.kind === "keymap") {
      setShared(KEYMAP_OPEN, true);
      cx.stop_propagation();
      return cx.notify();
    }
  }

  /** Reads the plan list, then each unstarted plan's open questions; a failed list says so. */
  load(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      const got = await bhJson(["plan", "list"], { cwd: projectDir() });
      const ok = Array.isArray(got);
      this.failed = !ok;
      if (ok) await this.fill(planRows(got));
      this.busy = false;
      cx.notify();
    });
  }

  /** Reads the unstarted plans' open questions and the started plans' thread kinds into the view. */
  async fill(rows) {
    const unstarted = rows.filter((r) => r.status === "grilling" || r.status === "ready");
    const open = {};
    const kinds = /** @type {Record<string, string> | null} */ (shared(THREAD_KINDS));
    await Promise.all([
      ...unstarted.map(async (r) => {
        const show = await bhJson(["plan", "show", r.id], { cwd: projectDir() });
        if (show) open[r.id] = openAsked(show);
      }),
      ...rows.filter((r) => r.status === "task").map((r) => {
        const target = planTarget(r);
        return target ? this.syncKind(target, kinds) : null;
      }),
    ]);
    this.data = rows;
    this.open = open;
  }

  render(cx) {
    const open = viewShown("plans");
    if (open && !this.shown) cx.timer.after(1, (cx) => this.refresh(cx));
    this.shown = open;
    const c = colors();
    const content = Math.max(320, Math.min(MAX, this.width - SIZE.gutter * 2));
    return div()
      .id("bh-plans")
      .relative()
      .size_full()
      .bg(c.ground)
      .text_color(c.textPrimary)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.keys(e, cx))
      .on_size_change((size, cx) => {
        // px with the app's zoom multiplied in; drawn sizes are without it.
        this.width = size.width / (Number(settings().zoom) || 1);
        cx.notify();
      })
      .child(v_flex()
        .id("bh-plans-scroll")
        .absolute()
        .inset_0()
        .overflow_y_scroll()
        .items_center()
        .child(v_flex().flex_none().w(content).py(SPACE[5]).gap(SPACE[4])
          .child(this.part(c, cx, "title", () => this.title(c)))
          .child(this.part(c, cx, "search", () => this.searchField(c)))
          .child(this.part(c, cx, "list", (cx) => this.listBody(c, cx)))));
  }

  /** One part drawn inside safeRender: a part that throws draws a line that says so, never the page. */
  part(c, cx, name, draw) {
    const part = { render: (cx) => draw(cx) };
    const { node, error } = safeRender(part, cx, { view: `plans-${name}`, onError: (rec) => report(rec.view, rec.message) });
    if (!error) return node;
    return v_flex().w_full().items_center().child(stateView(c, {
      id: `bh-plans-${name}-error`,
      title: "The plans could not be drawn",
      line: `${error.detail} Try again.`,
    }));
  }

  title(c) {
    return div().id("bh-plans-title").text_size(TYPE_SCALE.title).font_semibold().text_color(c.textPrimary).child("Plans");
  }

  searchField(c) {
    return h_flex()
      .w_full()
      .max_w(420)
      .h(CONTROL)
      .px(SPACE[3])
      .items_center()
      .rounded(SIZE.control)
      .bg(c.fill)
      .border_1()
      .border_color(c.controlBorder ?? c.edge)
      .accessibility_label("Search plans")
      .child(Input.new(this.search).flex_1().min_w(0).h_full().text_size(TYPE_SCALE.body).text_color(c.textPrimary));
  }

  /** The groups' rows, the loading line, the read error with Try again, or the teaching empty state. */
  listBody(c, cx) {
    if (!this.data && this.failed) {
      return stateView(c, {
        id: "bh-plans-error",
        title: "Couldn't read the plans",
        line: "bh plan list did not answer. Try again, or check that bh is installed.",
        action: { label: "Try again", on: (_e, cx) => this.load(cx) },
      });
    }
    if (!this.data) return stateView(c, { id: "bh-plans-loading", title: "Reading plans…", loading: true });
    const rows = this.filtered();
    if (!rows.length) {
      if (this.search.value().trim()) {
        return stateView(c, { id: "bh-plans-none", title: "Nothing matches.", line: "Clear the search to see them all." });
      }
      return stateView(c, { id: "bh-plans-empty", title: "No plans yet.", line: "Start one in Chat with /plan and what you want built." });
    }
    return v_flex().role("list").gap(SPACE[4]).children(this.groups(rows).map((g) =>
      v_flex().id(`bh-plans-group-${g.status}`).gap(SPACE[1])
        .child(sectionLabel(c, g.label))
        .children(g.rows.map((r) => this.row(c, r)))));
  }

  /** Rows matching the search by title or id, newest first as the list came. */
  filtered() {
    const rows = Array.isArray(this.data) ? this.data : [];
    const q = this.search.value().trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) => r.title.toLowerCase().includes(q) || r.id.toLowerCase().includes(q));
  }

  /** Rows in Ready, Grilling, Started order (plus any other status), skipping empty groups. */
  groups(rows) {
    const extra = [...new Set(rows.map((r) => r.status).filter((s) => !GROUPS.includes(s)))];
    return [...GROUPS, ...extra]
      .map((status) => ({ status, label: planStatusWord(status), rows: rows.filter((r) => r.status === status) }))
      .filter((g) => g.rows.length > 0);
  }

  /** Reads a started plan's task.json once per target to learn its page kind, unless THREAD_KINDS has it. */
  async syncKind(target, sharedKinds) {
    const known = sharedKinds && typeof sharedKinds === "object" ? sharedKinds[target] : null;
    if (known === "goal" || known === "task") return;
    if (Object.prototype.hasOwnProperty.call(this.kinds, target)) return;
    let rec = null;
    try {
      rec = JSON.parse((await readTextFile(`${projectDir()}/.bot-herdr/tasks/${target}/task.json`)) ?? "null");
    } catch {
      rec = null;
    }
    this.kinds[target] = recordKind(rec);
  }

  openPlan(id, cx) {
    cx.spawn(async (cx) => {
      const why = await openFullPlan(id);
      this.problem = why ? { id, text: why } : null;
      cx.notify();
    });
  }

  /** The "Open task" / "Open goal" button for a started plan's thread. */
  workButton(c, r, work) {
    return h_flex().pt(SPACE[1]).child(actionButton(c, `bh-plan-row-${r.id}-open-work`, work.label, (_e, cx) => {
      cx.stop_propagation();
      openWork(work.kind, work.target);
    }, { tone: "secondary" }));
  }

  /** One plan: title, status and round, open questions with Answer in Chat, and Open task or goal when started. */
  row(c, r) {
    const sets = this.open && this.open[r.id] ? this.open[r.id] : [];
    const questions = sets.flatMap((set) => (Array.isArray(set.questions) ? set.questions : []));
    const problem = this.problem?.id === r.id ? this.problem.text : "";
    const work = planWork(r, shared(THREAD_KINDS), this.kinds);
    const el = v_flex()
      .role("list_item")
      .w_full()
      .gap(SPACE[1])
      .px(SPACE[3])
      .py(SPACE[2])
      .rounded(RADIUS.control)
      .accessibility_label(`${r.word}: ${r.title}`)
      .on_click((_e, cx) => this.openPlan(r.id, cx))
      .child(div().truncate().text_size(TYPE_SCALE.body).font_medium().text_color(c.textPrimary).child(r.title))
      .child(div().truncate().text_size(TYPE_SCALE.metadata).text_color(c.textMuted).child(`${r.word} · Round ${r.round}`))
      .when(questions.length > 0, (el) => el.child(this.openQuestions(c, r, questions)))
      .when(Boolean(work), (el) => el.child(this.workButton(c, r, work)))
      .when(Boolean(problem), (el) => el.child(div().text_size(TYPE_SCALE.metadata).text_color(c.textMuted).child(problem)));
    return clickable(el, c, `bh-plan-row-${r.id}`, { fill: c.hover });
  }

  openQuestions(c, r, questions) {
    return v_flex()
      .gap(SPACE[1])
      .py(SPACE[1])
      .child(div().text_size(TYPE_SCALE.metadata).font_medium().text_color(stateTone(c, "needsYou"))
        .child(`${questions.length} open question${questions.length === 1 ? "" : "s"}`))
      .children(questions.map((text) => div().text_size(TYPE_SCALE.metadata).text_color(c.textSecondary).child(text)))
      .child(h_flex().pt(SPACE[1]).child(answerInChatButton(c, `bh-plan-row-${r.id}-answer`)));
  }
}
