// Tasks and Goals: one page each (props.view "tasks" | "goals"), master and detail. On the left
// (300px) a search, [ + ] (a new task or goal, typed in Main Chat's box) and the threads of this
// page's kind from `bh thread list --kind task|goal`, grouped by what needs you first; on the
// right the chosen thread (threadpane.js). Under 900px wide the page shows the list or the
// thread, with a back arrow. J / K move, Enter opens, Space peeks, Esc closes the peek and then
// goes back to the list on a narrow window.

import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { terminals, settings, shared, setShared } from "herdr";
import { filterWake } from "./live.js";
import { SIZE, TYPE_SCALE, SPACE, CONTROL, RADIUS, STATE, MOTION, HIGHLIGHT_MS, HAIR, stateTone, threadTone, clickable, reducedMotion } from "./look.js";
import { safeRender } from "./render-safe.js";
import { colors } from "./theme.js";
import { stateView } from "./switch.js";
import { actionButton } from "./button.js";
import { badgeKind, statusBadge } from "./badge.js";
import { sectionLabel } from "./plandoc.js";
import { bhJson, projectDir } from "./bh.js";
import { activeStage, showPage, viewShown, OPEN_TASK, OPEN_WORK, THREAD_KINDS } from "./pages.js";
import { appKeyAction, isChord, keyName, nextPick, opensRow } from "./rowkeys.js";
import { KEYMAP_OPEN } from "./keymap.js";
import { arrivedIds, newlyDone } from "./signals.js";
import { PeekDrawer, PEEK_WIDTH } from "./peek.js";
import { composerFor, openComposer } from "./composers.js";
import { focusTarget, setFocusTarget, setRouteThread } from "./focus.js";
import { ThreadPane, skeleton } from "./threadpane.js";
import { threadRows, groupThreads, drawnOrder, rowMeta, leadAddress } from "./threadview.js";

const REFRESH_MS = 10000;
const LIST_W = 300;
const NARROW = 900; // under this window width the page shows its list or its thread, not both
const PLACEHOLDER = "Message the lead · @ a worker · /stop";

/** Logs a part that failed to draw; never throws while reporting. */
function report(view, message) {
  try {
    console.error(`bot-herdr [render:${view}]: ${message}`);
  } catch {
    // Never throw while reporting.
  }
}

/** Caches each listed thread's kind, so openThread(id) opens it on the right page. */
function rememberKinds(rows) {
  const kinds = { ...(/** @type {Record<string, string> | null} */ (shared(THREAD_KINDS)) ?? {}) };
  for (const r of rows) kinds[r.id] = r.kind === "goal" ? "goal" : "task";
  setShared(THREAD_KINDS, kinds);
}

/** The live terminals working in a thread (the wake daemon left out): who @ reaches from its box. */
function threadTerminals(id) {
  return filterWake(terminals())
    .filter((t) => t?.labels?.["bot-herdr.thread"] === id && t?.state !== "dead" && t?.state !== "finished" && t?.state !== "exited")
    .map((t) => ({ ...t, name: t.name ?? t.tab_name ?? t.address, status: t.status ?? null }));
}

export class WorkPage {
  init(given, cx) {
    this.view = given?.view === "goals" ? "goals" : "tasks";
    this.kind = this.view === "goals" ? "goal" : "task";
    this.data = null; // the last bh thread list answer
    this.failed = false;
    this.busy = false;
    this.selected = null; // the thread shown on the right
    this.listShown = true; // on a narrow window: the list (true) or the thread (false)
    this.pick = 0;
    this.seenNeeds = null; // needs-you thread ids seen at last load, for the one-shot arrival pulse
    this.pulsingNeeds = new Set();
    this.seenDone = null; // thread done states at last load, for the 2 s finish highlight
    this.finishing = new Map(); // thread id -> "on" | "fade" while newly finished
    this.width = 1200;
    this.height = 640;
    this.shown = false;
    this.searching = false;
    this.search = InputState.new({ placeholder: this.view === "goals" ? "Search goals" : "Search tasks" });
    this.search.on("change", (_e, cx) => {
      this.pick = 0;
      cx.notify();
    });
    this.search.on("focus", (_e, cx) => this.setSearching(true, cx));
    this.search.on("blur", (_e, cx) => this.setSearching(false, cx));
    this.peek = new PeekDrawer({ onChanged: (cx) => this.refresh(cx) });
    this.handle = cx.focus_handle();
    this.pane = new ThreadPane({
      route: this.view,
      rows: () => this.rows(),
      openThread: (id, cx) => this.select(id, cx),
      peek: this.peek,
      reloadList: (cx) => this.load(cx),
    });
    this.pane.init(cx);
    this.openAt = /** @type {{ at?: number } | null} */ (shared(OPEN_WORK))?.at ?? 0;
    this.taskAt = /** @type {{ at?: number } | null} */ (shared(OPEN_TASK))?.at ?? 0;
    this.load(cx);
    cx.timer.every(REFRESH_MS, (cx) => {
      if (viewShown(this.view) && activeStage() !== "terminals") this.refresh(cx);
    });
  }

  setSearching(on, cx) {
    this.searching = on;
    if (on) setFocusTarget({ route: this.view, threadId: this.selected, field: "input" });
    else if (focusTarget().route === this.view && focusTarget().field === "input") {
      setFocusTarget({ route: this.view, threadId: this.selected, field: "composer" });
    }
    cx.notify();
  }

  /** The list again, and the shown thread. */
  refresh(cx) {
    this.load(cx);
    if (this.selected) this.pane.load(cx);
  }

  /** Reads this page's threads; a failed read keeps the last answer and says so. */
  load(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      const got = await bhJson(["thread", "list", "--kind", this.kind], { cwd: projectDir() });
      this.busy = false;
      this.failed = !got;
      if (got) {
        this.data = got;
        rememberKinds(threadRows(got));
        this.trackListTransitions(got, cx);
        this.selectFirst(cx);
      }
      cx.notify();
    });
  }

  /** On a wide window with nothing chosen, the first thread shows on the right (the keyboard stays where it is). */
  selectFirst(cx) {
    if (this.selected || this.narrow()) return;
    const first = this.order()[0];
    if (first) this.select(first.id, cx, "steps", { focus: false });
  }

  /** Tracks newly arrived needs-you threads (one-shot pulse) and newly finished threads (2 s highlight). */
  trackListTransitions(got, cx) {
    const rows = threadRows(got);
    const { arrived, seen } = arrivedIds(rows.filter((r) => r.state === "needsYou").map((r) => r.id), this.seenNeeds);
    this.seenNeeds = seen;
    if (arrived.length > 0 && !reducedMotion()) {
      for (const id of arrived) this.pulsingNeeds.add(id);
      cx.timer.after(16, (cx) => {
        for (const id of arrived) this.pulsingNeeds.delete(id);
        cx.notify();
      });
    }
    const { finished, seen: doneSeen } = newlyDone(rows.map((r) => ({ id: r.id, done: r.state === "done" })), this.seenDone);
    this.seenDone = doneSeen;
    for (const id of finished) this.triggerHighlight(id, cx);
  }

  /** Holds a soft overlay on a newly finished row for 2 s, then fades it over MOTION.highlight. */
  triggerHighlight(id, cx) {
    if (reducedMotion()) return;
    this.finishing.set(id, "on");
    cx.timer.after(HIGHLIGHT_MS, (cx) => {
      if (!this.finishing.has(id)) return;
      this.finishing.set(id, "fade");
      cx.notify();
      cx.timer.after(MOTION.highlight.duration + 32, (cx) => {
        if (this.finishing.get(id) !== "fade") return;
        this.finishing.delete(id);
        cx.notify();
      });
    });
  }

  /** This page's own threads (the list asks for one kind; a goal never shows on Tasks; planning threads leave it). */
  rows() {
    return threadRows(this.data).filter((r) => (r.kind === "goal") === (this.view === "goals") && r.stage !== "planning");
  }

  groups() {
    return groupThreads(this.rows(), { query: this.search.value() });
  }

  /** The rows J and K walk through: the threads as drawn. */
  order() {
    return drawnOrder(this.groups());
  }

  narrow() {
    return this.width < NARROW;
  }

  /**
   * Shows a thread on the right with its own composer, and names it the focus target so its box
   * takes the keyboard a tick later. Called from a click, a key or a timer; never from render.
   */
  select(id, cx, sub = "steps", { focus = true } = {}) {
    if (!id) return;
    this.peek.close(cx);
    this.selected = id;
    this.listShown = false;
    const at = this.order().findIndex((r) => r.id === id);
    if (at >= 0) this.pick = at;
    openComposer(id, cx, {
      target: () => leadAddress(filterWake(terminals()), id),
      agents: () => threadTerminals(id),
      placeholder: PLACEHOLDER,
      hooks: { answered: (q, answers, cx, opts) => this.pane.answerQuestion(q, answers, cx, opts) },
    });
    this.pane.show(id, cx, sub);
    setRouteThread(this.view, id);
    if (focus) setFocusTarget({ route: this.view, threadId: id, field: "composer" });
    cx.notify();
  }

  /** Narrow window: back from the thread to the list. */
  back(cx) {
    this.listShown = true;
    setRouteThread(this.view, null);
    setFocusTarget({ route: this.view, threadId: null, field: "composer" });
    this.handle.focus();
    this.load(cx);
    cx.notify();
  }

  /** [ + ]: Main Chat's box takes `/task ` or `/goal ` to finish there; nothing is sent. */
  startNew() {
    const prefix = this.view === "goals" ? "/goal " : "/task ";
    const comp = composerFor("main");
    if (comp) {
      comp.input.set_value(prefix);
      comp.text = prefix;
      comp.expanded = true;
    }
    showPage("chat");
  }

  /** What another view asked for since the last frame: a thread of this page's kind, or a task's steps. */
  follow(cx) {
    const want = /** @type {{ kind?: string, id?: string | null, at?: number } | null} */ (shared(OPEN_WORK));
    const task = /** @type {{ id?: string, at?: number } | null} */ (shared(OPEN_TASK));
    if (want?.at > this.openAt) {
      this.openAt = want.at;
      if (want.kind === this.kind && want.id) cx.timer.after(1, (cx) => this.select(String(want.id), cx));
      else if (want.kind === this.kind) cx.timer.after(1, (cx) => this.back(cx));
    }
    if (this.view === "tasks" && task?.at > this.taskAt) {
      this.taskAt = task.at;
      if (task.id) cx.timer.after(1, (cx) => this.select(String(task.id), cx, "steps"));
    }
  }

  /** App keys (Ctrl+1..5, ?), the peek's, the pane's, Esc back on a narrow window, then the list's. */
  keys(e, cx) {
    const typing = this.searching || this.peek.typing || this.pane.isTyping();
    const app = appKeyAction(e, { typing });
    if (app?.kind === "page") {
      showPage(app.page);
      return cx.stop_propagation();
    }
    if (app?.kind === "keymap") {
      setShared(KEYMAP_OPEN, true);
      cx.stop_propagation();
      return cx.notify();
    }
    if (isChord(e)) return;
    if (this.peek.keys(e, cx)) return cx.stop_propagation();
    if (this.selected && this.pane.keys(e, cx)) return cx.stop_propagation();
    const key = keyName(e);
    if (key === "escape" && this.narrow() && !this.listShown && !typing) {
      this.back(cx);
      return cx.stop_propagation();
    }
    if (typing) return;
    this.listKeys(key, cx);
  }

  listKeys(key, cx) {
    const rows = this.order();
    const next = nextPick(key, this.pick, rows.length);
    if (next >= 0 && next !== this.pick) {
      this.pick = next;
      cx.stop_propagation();
      return cx.notify();
    }
    const picked = rows[this.pick];
    if (!picked) return;
    if (opensRow(key)) this.select(picked.id, cx);
    else if (key === "space") this.peek.toggle({ kind: "thread", id: picked.id }, cx);
    else return;
    cx.stop_propagation();
  }

  render(cx) {
    const open = viewShown(this.view);
    if (open && !this.shown) cx.timer.after(1, (cx) => this.refresh(cx));
    this.shown = open;
    this.follow(cx);
    const c = colors();
    return div()
      .id(`bh-${this.view}`)
      .relative()
      .size_full()
      .bg(c.ground)
      .text_color(c.textPrimary)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.keys(e, cx))
      .on_size_change((size, cx) => {
        // px with the app's zoom multiplied in; drawn sizes are without it.
        const zoom = Number(settings().zoom) || 1;
        this.width = size.width / zoom;
        this.height = size.height / zoom;
        cx.notify();
      })
      .child(this.page(c, cx))
      .when(this.peek.isOpen(), (el) => el.child(this.peek.render(c)));
  }

  /** The list and the thread (or one of them on a narrow window), each behind its own boundary. */
  page(c, cx) {
    const narrow = this.narrow();
    const showList = !narrow || this.listShown || !this.selected;
    const showPane = !narrow || (!this.listShown && Boolean(this.selected));
    return h_flex().size_full()
      .when(showList, (el) => el.child(this.part(c, cx, "list", () => this.listColumn(c, narrow))))
      .when(showPane, (el) => el.child(this.part(c, cx, "thread", (cx) => this.detailColumn(c, cx, narrow))));
  }

  /** One part drawn inside safeRender: a part that throws draws a line that says so, never the page. */
  part(c, cx, name, draw) {
    const part = { render: (cx) => draw(cx) };
    const { node, error } = safeRender(part, cx, { view: `${this.view}-${name}`, onError: (rec) => report(rec.view, rec.message) });
    if (!error) return node;
    return v_flex().flex_1().h_full().items_center().child(stateView(c, {
      id: `bh-${this.view}-${name}-error`,
      title: name === "list" ? "The list could not be drawn" : "This thread could not be drawn",
      line: `${error.detail} Pick it again from the list.`,
    }));
  }

  // ---- The list -------------------------------------------------------------------------------

  /** Search and [ + ] above the grouped rows; it fills the page on a narrow window. */
  listColumn(c, narrow) {
    return v_flex().id(`bh-${this.view}-list`).flex_none().when(narrow, (el) => el.flex_1()).when(!narrow, (el) => el.w(LIST_W).border_r(HAIR).border_color(c.edge)).h_full()
      .child(h_flex().flex_none().px(SPACE[4]).pt(SPACE[4]).pb(SPACE[3]).gap(SPACE[2]).items_center()
        .child(h_flex().flex_1().min_w(0).h(CONTROL).px(SPACE[3]).items_center().rounded(SIZE.control).bg(c.fill).border_1().border_color(c.controlBorder ?? c.edge)
          .accessibility_label(this.view === "goals" ? "Search goals" : "Search tasks")
          .child(Input.new(this.search).flex_1().min_w(0).h_full().text_size(TYPE_SCALE.body).text_color(c.textPrimary)))
        .child(actionButton(c, `bh-${this.view}-new`, "+", () => this.startNew(), {
          tone: "secondary",
          tooltip: this.view === "goals" ? "New goal: type it in Chat after /goal" : "New task: type it in Chat after /task",
          a11y: this.view === "goals" ? "New goal" : "New task",
        })))
      .child(v_flex().id(`bh-${this.view}-list-scroll`).flex_1().min_h(0).overflow_y_scroll().px(SPACE[3]).pb(SPACE[4]).child(this.listBody(c)));
  }

  /** Each state's group; skeletons while reading; an empty state that teaches. */
  listBody(c) {
    if (!this.data && this.failed) {
      return stateView(c, { id: `bh-${this.view}-list-error`, title: "Couldn't read the list", line: "bh thread list did not answer. Try again, or check that bh is installed.", action: { label: "Try again", on: (_e, cx) => this.load(cx) } });
    }
    if (!this.data) return v_flex().gap(SPACE[2]).child(skeleton(c)).child(skeleton(c));
    const groups = this.groups();
    if (!groups.length) {
      const goals = this.view === "goals";
      return this.search.value().trim()
        ? stateView(c, { id: `bh-${this.view}-none`, title: "Nothing matches.", line: "Clear the search to see them all." })
        : stateView(c, { id: `bh-${this.view}-empty`, title: goals ? "No goals yet." : "No tasks yet.", line: goals ? "Start one in Chat with /goal and what it should reach." : "Start one in Chat with /task and what to do.", action: { label: goals ? "New goal" : "New task", on: () => this.startNew() } });
    }
    let at = 0;
    return v_flex().role("list").gap(SPACE[4]).children(groups.map((g) => {
      const start = at;
      at += g.rows.length;
      return v_flex().id(`bh-threads-group-${g.state}`).gap(SPACE[1])
        .child(sectionLabel(c, g.label))
        .children(g.rows.map((t, i) => this.threadRow(c, t, start + i)));
    }));
  }

  /** A thread at a glance: its title in its state's colour (no glyph before it), then steps or milestone and state. */
  threadRow(c, t, at) {
    const s = STATE[t.state] ?? STATE.idle;
    const picked = at === this.pick;
    const chosen = t.id === this.selected;
    const pulsing = t.state === "needsYou" && this.pulsingNeeds.has(t.id) && !reducedMotion();
    const hl = this.finishing.get(t.id);
    const kind = badgeKind(t.state);
    return clickable(
      v_flex().relative().role("list_item").aria_selected(chosen).w_full().px(SPACE[3]).py(SPACE[2]).gap(SPACE[1]).rounded(RADIUS.control)
        .when(chosen || picked, (el) => el.bg(c.hover))
        .accessibility_label(`${s.word}: ${t.title}`)
        .on_click((_e, cx) => this.select(t.id, cx))
        .when(Boolean(hl), (el) => el.child(div().id(`bh-thread-hl-${t.id}`).absolute().inset_0().rounded(RADIUS.control).bg(stateTone(c, "done")).opacity(hl === "on" ? 0.14 : 0).transition("opacity", MOTION.highlight)))
        .child(div().id(`bh-thread-title-${t.id}`).truncate().text_size(TYPE_SCALE.body).font_medium().text_color(threadTone(c, t.state)).opacity(pulsing ? 0.35 : 1).transition("opacity", MOTION.arrive).child(t.title))
        .when(Boolean(kind), (el) => el.child(
          h_flex().gap(SPACE[2]).items_center()
            .child(div().id(`bh-row-summary-${t.id}`).flex_1().min_w(0).truncate().text_size(TYPE_SCALE.metadata).text_color(c.textSecondary).child(rowMeta(t)))
            .child(statusBadge(c, kind, { id: `bh-thread-badge-${t.id}` })),
        ))
        .when(!kind, (el) => el.child(div().id(`bh-row-summary-${t.id}`).truncate().text_size(TYPE_SCALE.metadata).text_color(c.textSecondary).child(rowMeta(t)))),
      c,
      `bh-thread-row-${t.id}`,
      { fill: c.hover },
    );
  }

  // ---- The thread -----------------------------------------------------------------------------

  /** The chosen thread's pane, or a line that says what to pick. */
  detailColumn(c, cx, narrow) {
    const width = Math.max(320, this.width - (narrow ? 0 : LIST_W) - (this.peek.isOpen() ? PEEK_WIDTH : 0));
    const body = this.selected
      ? this.pane.render(c, cx, { width, height: this.height, back: narrow ? (_e, cx) => this.back(cx) : null })
      : v_flex().size_full().items_center().justify_center().child(stateView(c, {
        id: `bh-${this.view}-pick`,
        title: this.view === "goals" ? "Pick a goal" : "Pick a task",
        line: "Its steps and changes show here.",
      }));
    return div().flex_1().min_w(0).h_full().relative().when(this.peek.isOpen(), (el) => el.pr(PEEK_WIDTH)).child(body);
  }
}
