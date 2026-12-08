// Library › Knowledge: what each agent knows (bh knowledge), as cards in columns. A card's body is
// the entry; a click opens a note box under it, E rewrites the agent's file as Markdown, Delete
// takes the entry away with a 5 s inline Undo. Notes on an entry go into that agent's brief and
// the Orchestrator hears of each one. The file stays the source: every change is bh knowledge.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, TextView, InputState, Input } from "gpui-base";
import { settings, shared } from "herdr";
import { SIZE, ICON, TYPE, TYPE_SCALE, LINE, SPACE, CONTROL, TARGET, GLYPH, DOT, MOTION, RADIUS, agentInk, clickable, pressable, focusable, keepPress } from "./look.js";
import { actionButton } from "./button.js";
import { stateView } from "./switch.js";
import { commentRow, COMMENT_LINKS } from "./plandoc.js";
import { colors } from "./theme.js";
import { sendFromChat, viewShown } from "./pages.js";
import { ROSTER_KEY, roster, slug } from "./roster.js";
import { bh, bhJson, enc, projectDir } from "./bh.js";
import { outline, notesOn } from "./doc.js";
import { hash } from "./feed.js";
import { MarkdownEditor } from "./mdedit.js";
import { openNoteForm, NOTE_ADDED } from "./noteform.js";
import { pageComposer, resetComposer } from "./composer.js";
import { cardKeysActive, isChord, keyName } from "./rowkeys.js";

const MAX = 1140; // the Library's widest column
const GAP = 14;
const REFRESH_MS = 4000;
const UNDO_MS = 5000; // how long a Knowledge entry/note delete offers inline Undo

const load = (key, fallback) => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
};
const keep = (key, value) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // only a convenience
  }
};

const firstLine = (r) => (r.stderr || r.stdout || "").trim().split("\n")[0];
const named = (agent) => agent.charAt(0).toUpperCase() + agent.slice(1);

export class Knowledge {
  init(given, cx) {
    this.width = 900;
    this.height = 700;
    this.dir = null; // the project folder the cards are from
    this.knowAll = null; // [{ agent, text, notes }]
    this.agent = load("agent", null); // the knowledge file being edited or noted
    this.knownText = null; // the file as loaded, to tell an edit from it
    this.editing = false; // the knowledge file open as text, to rewrite it
    this.notes = [];
    this.actionsOn = new Set(); // cards whose Edit/Delete show on hover, focus or a key on the card
    this.knowHandles = new Map(); // card focus handles (key -> { card, edit, del }), made outside render
    this.knowHandleSync = false;
    this.knowUndos = []; // inline 5 s Undo records for entry/note deletes
    this.typingCount = 0; // focused text inputs (so view-local `?` stands down)
    this.busy = false;
    this.problem = null;
    this.rowsIn = true;
    this.commenting = null; // a note on one entry: { kind: "knowledge", id: agent, at: line, edit?: noteAt }
    this.inlineComposer = pageComposer(given, cx, { key: "knowledge-note", minRows: 2, placeholder: "Comment", onSend: (text, cx) => this.sendInline(cx, text) });
    this.inlineComposer.input.on("focus", (_e, cx) => { this.typingCount++; this.inlineComposer.setFocused(true, cx); });
    this.inlineComposer.input.on("blur", (_e, cx) => { this.typingCount = Math.max(0, this.typingCount - 1); this.inlineComposer.setFocused(false, cx); });
    this.editor = new MarkdownEditor({ value: "", placeholder: "The file itself, as Markdown" });
    this.editor.on("change", (_value, cx) => cx.notify());
    this.knowSearch = InputState.new({ placeholder: "Search notes" });
    this.knowSearch.on("focus", () => { this.typingCount++; });
    this.knowSearch.on("blur", () => { this.typingCount = Math.max(0, this.typingCount - 1); });
    this.knowSearch.on("change", (_e, cx) => cx.notify());
    this.knowFilter = new Set();
    this.noteAddedAt = /** @type {{ at?: number } | null} */ (shared(NOTE_ADDED))?.at ?? 0;
    this.handle = cx.focus_handle();
    this.cx = cx;
    this.reload(cx);
    cx.timer.every(REFRESH_MS, (cx) => {
      if (viewShown("knowledge")) this.reload(cx);
    });
  }

  // ── Data ───────────────────────────────────────────────────────────────────────────────────

  reload(cx) {
    if (this.busy) return;
    this.busy = true;
    const dir = projectDir();
    cx.spawn(async (cx) => {
      try {
        this.cx = cx;
        if (dir !== this.dir) this.switchTo(dir);
        await this.loadKnowledge(dir);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  /** A new project folder: what was shown from the old one goes. */
  switchTo(dir) {
    this.dir = dir;
    this.knowAll = null;
    this.knownText = null;
    this.commenting = null;
  }

  async loadKnowledge(dir) {
    const kinds = (await bhJson(["knowledge", "list"], { cwd: dir })) ?? [];
    if (dir !== projectDir()) return;
    const team = roster(shared(ROSTER_KEY), []).map((a) => (a.role === "custom" ? slug(a.name) : a.role));
    const names = [...new Set([...team, ...kinds.map((k) => k.agent)])];
    const all = await Promise.all(names.map(async (agent) => {
      const got = await bhJson(["knowledge", agent], { cwd: dir });
      return { agent, text: got?.text ?? "", notes: Array.isArray(got?.notes) ? got.notes : [] };
    }));
    if (dir !== projectDir()) return;
    this.knowAll = all;
    this.syncKnowHandles(all, this.cx);
    this.adoptKnowledge(all);
  }

  /** Creates stable FocusHandles for Knowledge cards outside render (never calls cx.focus_handle in render). */
  syncKnowHandles(all, cx) {
    if (!cx?.focus_handle || !Array.isArray(all)) return;
    const live = new Set();
    for (const { agent, text } of all) {
      for (const s of outline(text ?? "").sections) {
        for (const e of s.entries) {
          const key = `${agent}:${e.line}`;
          live.add(key);
          if (!this.knowHandles.has(key)) this.knowHandles.set(key, { card: cx.focus_handle(), edit: cx.focus_handle(), del: cx.focus_handle() });
        }
      }
    }
    for (const key of this.knowHandles.keys()) if (!live.has(key)) this.knowHandles.delete(key);
  }

  /** The knowledge file in hand: the one picked (else the first), kept as it is while it has an unsaved edit. */
  adoptKnowledge(all) {
    const agent = this.agent ?? all[0]?.agent ?? "orchestrator";
    this.agent = agent;
    const cur = all.find((x) => x.agent === agent) ?? { agent, text: "", notes: [] };
    if (this.knownText !== null && this.editor.value() !== this.knownText) return;
    if (cur.text !== this.knownText) {
      this.knownText = cur.text;
      this.editor.set_value(cur.text);
    }
    this.notes = cur.notes;
  }

  /** Runs bh in the project the page is on; `done(r, cx)` gets the answer unless the project changed meanwhile. */
  act(args, cx, done = null) {
    if (this.dir !== projectDir()) return this.reload(cx);
    const dir = this.dir;
    cx.spawn(async (cx) => {
      const r = await bh(args, { cwd: dir });
      if (dir === projectDir()) {
        this.problem = r.code === 0 ? null : firstLine(r);
        done?.(r, cx);
      }
      this.reload(cx);
      cx.notify();
    });
  }

  // ── Notes and edits ────────────────────────────────────────────────────────────────────────

  /** Opens the note box under an entry (or closes it, clicked again). */
  startInline(kind, id, at, cx) {
    const same = this.commenting && !this.commenting.edit && this.commenting.kind === kind && this.commenting.id === id && this.commenting.at === at;
    this.commenting = same ? null : { kind, id, at };
    resetComposer(this.inlineComposer);
    if (!same) this.inlineComposer.focus();
    cx.notify();
  }

  /** Edit: the note's text goes into the box under it; sending changes it. */
  editInline(kind, id, at, cid, text, cx) {
    this.commenting = { kind, id, at, edit: cid };
    resetComposer(this.inlineComposer);
    this.inlineComposer.input.set_value(text);
    this.inlineComposer.focus();
    cx.notify();
  }

  /** The add box under an entry: not while one of its notes is being edited. */
  addingAt(kind, id, at) {
    const w = this.commenting;
    return Boolean(w && !w.edit && w.kind === kind && w.id === id && w.at === at);
  }

  /** `text` comes from the note box, already cleared: a new note on the entry, or an edited one. */
  sendInline(cx, text) {
    const where = this.commenting;
    if (!text || !where) return;
    this.commenting = null;
    const source = (this.knowAll ?? []).find((x) => x.agent === where.id)?.text ?? this.knownText ?? "";
    const entry = outline(source).sections.flatMap((x) => x.entries).find((e) => e.line === where.at);
    if (!entry) return;
    const who = named(where.id);
    if (where.edit) return this.editNote(where.id, who, entry, where.edit, text, cx);
    this.act(["knowledge", "note", where.id, entry.key, "--data", enc(text)], cx, (r) => {
      if (r.code === 0) sendFromChat(`The user left a note on ${who}'s knowledge entry "${entry.key.slice(0, 200)}": ${text}\n\nThe note now goes with that entry into ${who}'s brief. If the entry itself is wrong or out of date, correct it (bh knowledge ${where.id}, then bh knowledge write ${where.id} --file <file>); otherwise say it needs no change.`);
    });
  }

  /** A knowledge note edited: taken back, then kept again with the new text; the Orchestrator hears of it. */
  editNote(agent, who, entry, at, text, cx) {
    this.act(["knowledge", "unnote", agent, "--at", at], cx, (r) => {
      if (r.code !== 0) return;
      this.act(["knowledge", "note", agent, entry.key, "--data", enc(text)], cx, (r2) => {
        if (r2.code === 0) sendFromChat(`The user commented on ${who}'s knowledge entry "${entry.key.slice(0, 200)}": ${text}\n\nTake it into account or say why it needs no change.`);
      });
    });
  }

  pickAgent(agent, cx) {
    if (this.knownText !== null && this.editor.value() !== this.knownText) {
      this.problem = "Save or undo your edit first.";
      return cx.notify();
    }
    this.agent = agent;
    keep("agent", agent);
    this.editing = false;
    this.commenting = null;
    this.knownText = null;
    this.reload(cx);
  }

  /** Deletes one knowledge record at once and offers inline "Deleted · Undo" for 5 s to restore it exactly. */
  deleteEntry(agent, e, cx) {
    const cur = (this.knowAll ?? []).find((x) => x.agent === agent);
    const base = cur?.text ?? (this.agent === agent ? this.knownText : "") ?? "";
    const notes = cur?.notes ?? (this.agent === agent ? this.notes : []) ?? [];
    const lines = String(base).split("\n");
    const from = e.line - 1;
    const count = e.text.split("\n").length;
    if (lines.slice(from, from + count).join("\n") !== e.text) {
      this.problem = "The file changed; try again.";
      return this.reload(cx);
    }
    const prevText = String(base);
    const removedNotes = notesOn(notes, e.text).map((n) => ({ ...n }));
    lines.splice(from, count);
    const text = lines.join("\n").replace(/\n{3,}/g, "\n\n");
    if (cur) {
      cur.text = text;
      cur.notes = (cur.notes ?? []).filter((n) => !removedNotes.some((r) => r.at === n.at));
    }
    if (this.agent === agent) {
      this.knownText = text;
      this.editor.set_value(text);
    }
    for (const n of removedNotes) this.act(["knowledge", "unnote", agent, "--at", n.at], cx);
    this.act(["knowledge", "write", agent, "--data", enc(text)], cx, (r) => {
      if (r.code !== 0 && cur) cur.text = prevText;
    });
    this.pushKnowUndo({ id: `entry-${agent}-${Date.now()}`, kind: "entry", agent, prevText, entryKey: e.key, notes: removedNotes }, cx);
    cx.notify();
  }

  /** Deletes one knowledge note at once and offers inline "Deleted · Undo" for 5 s to restore it. */
  deleteKnowledgeNote(agent, e, n, cx) {
    const cur = (this.knowAll ?? []).find((x) => x.agent === agent);
    if (cur) cur.notes = (cur.notes ?? []).filter((x) => x.at !== n.at);
    this.act(["knowledge", "unnote", agent, "--at", n.at], cx);
    this.pushKnowUndo({ id: `note-${agent}-${hash(`${n.at}${n.note}`)}-${Date.now()}`, kind: "note", agent, entryKey: n.entry ?? e.key, noteText: n.note }, cx);
    cx.notify();
  }

  /** Keeps an inline Undo banner for 5 s, then lets it expire. */
  pushKnowUndo(record, cx) {
    this.knowUndos = [...this.knowUndos, record];
    cx.timer.after(UNDO_MS, (cx) => {
      const next = this.knowUndos.filter((u) => u.id !== record.id);
      if (next.length === this.knowUndos.length) return;
      this.knowUndos = next;
      cx.notify();
    });
  }

  /** Restores a deleted entry (with its notes) or a deleted note. */
  undoKnowledgeDelete(u, cx) {
    this.knowUndos = this.knowUndos.filter((x) => x.id !== u.id);
    const cur = (this.knowAll ?? []).find((x) => x.agent === u.agent);
    if (u.kind === "entry") {
      if (cur) cur.text = u.prevText;
      if (this.agent === u.agent) {
        this.knownText = u.prevText;
        this.editor.set_value(u.prevText);
      }
      this.act(["knowledge", "write", u.agent, "--data", enc(u.prevText)], cx, (r, cx) => {
        if (r.code !== 0) return;
        for (const n of u.notes ?? []) this.act(["knowledge", "note", u.agent, n.entry ?? u.entryKey, "--data", enc(n.note)], cx);
      });
    } else if (u.kind === "note") {
      this.act(["knowledge", "note", u.agent, u.entryKey, "--data", enc(u.noteText)], cx);
    }
    cx.notify();
  }

  /** Pre-made FocusHandles for a card and its Edit/Delete buttons (never cx.focus_handle during render). */
  cardHandles(key) {
    const h = this.knowHandles.get(key) ?? null;
    if (!h && !this.knowHandleSync && this.cx?.timer) {
      this.knowHandleSync = true;
      this.cx.timer.after(1, (cx) => {
        this.knowHandleSync = false;
        this.syncKnowHandles(this.knowAll, cx);
        cx.notify();
      });
    }
    return h;
  }

  saveKnowledge(cx) {
    const text = this.editor.value();
    const agent = this.agent ?? "orchestrator";
    this.act(["knowledge", "write", agent, "--data", enc(text)], cx, (r) => {
      if (r.code === 0) {
        this.knownText = text;
        this.editing = false;
      }
    });
  }

  // ── Drawing ────────────────────────────────────────────────────────────────────────────────

  render(cx) {
    this.cx = cx;
    // A note added from its dialog: show it.
    const added = /** @type {{ at?: number } | null} */ (shared(NOTE_ADDED));
    if ((added?.at ?? 0) > this.noteAddedAt) {
      this.noteAddedAt = added.at;
      cx.timer.after(1, (cx) => this.reload(cx));
    }
    const c = colors();
    const content = Math.max(320, Math.min(MAX, this.width - SIZE.gutter * 2));
    const stale = this.dir !== projectDir();
    if (stale && !this.busy) cx.timer.after(1, (cx) => this.reload(cx));
    return div()
      .id("bh-knowledge")
      .relative()
      .size_full()
      .bg(c.ground)
      .text_color(c.ink)
      .track_focus(this.handle)
      .on_size_change((size, cx) => {
        // px with the app's zoom multiplied in; drawn sizes are without it.
        const zoom = Number(settings().zoom) || 1;
        this.width = size.width / zoom;
        this.height = size.height / zoom;
        cx.notify();
      })
      .child(v_flex().id("bh-knowledge-scroll").absolute().inset_0().overflow_y_scroll().items_center()
        .child(v_flex().flex_none().w(content).pt(SPACE[5]).pb(SPACE[5]).gap(GAP)
          .child(h_flex().gap(SPACE[4]).items_center().child(div().flex_1())
            .child(actionButton(c, "bh-know-refresh", null, (_e, cx) => this.reload(cx), { icon: "refresh-cw", tone: "quiet", tooltip: "Refresh" })))
          .when(Boolean(this.problem), (el) => el.child(stateView(c, { id: "bh-know-error", title: "That didn't work", line: this.problem, action: { label: "Try again", on: (_e, cx) => this.reload(cx) } })))
          .child(stale ? stateView(c, { id: "bh-know-switching", title: "Loading…", loading: true }) : this.knowledgeView(c, content))));
  }

  /** The file open as Markdown: Cancel, Save once it changed, and the editor. */
  editorView(c, width) {
    const who = this.agent ?? "orchestrator";
    const bodyH = Math.max(300, this.height - 170);
    const changed = this.knownText !== null && this.editor.value() !== this.knownText;
    return v_flex().w(width).gap(SPACE[3])
      .child(h_flex().gap(SPACE[3]).items_center()
        .child(div().text_size(TYPE.lg).font_semibold().child(named(who)))
        .child(div().flex_1())
        .child(actionButton(c, "bh-know-undo", "Cancel", (_e, cx) => {
          this.editor.set_value(this.knownText ?? "");
          this.editing = false;
          cx.notify();
        }))
        .when(changed, (x) => x.child(actionButton(c, "bh-know-save", "Save", (_e, cx) => this.saveKnowledge(cx), { tone: "primary" }))))
      .child(keepPress(div().h(bodyH).p(SPACE[3]).rounded(SIZE.control).bg(c.ground).border_1().border_color(c.edge).overflow_y_scroll()
        .child(this.editor.render(c, this.cx, "bh-know-md"))));
  }

  knowledgeView(c, width) {
    if (this.knowAll == null) return stateView(c, { id: "bh-know-loading", title: "Loading knowledge…", loading: true });
    if (this.editing) return this.editorView(c, width);
    const all = this.knowAll ?? [];
    const agents = all.map((x) => x.agent);
    const q = (this.knowSearch?.value?.() ?? "").toLowerCase().trim();
    const filter = this.knowFilter ?? new Set();
    const cards = all.flatMap(({ agent, text, notes }) => outline(text ?? "").sections.flatMap((s) => s.entries.map((e) => ({
      agent, section: s.name, entry: e, notes: notesOn(notes ?? [], e.text), text: e.text, title: e.key || (s.name ?? agent),
    })))).filter((card) => !filter.size || filter.has(card.agent))
      .filter((card) => !q || `${card.agent} ${card.section ?? ""} ${card.title} ${card.text}`.toLowerCase().includes(q));
    const cols = width >= 900 ? 3 : width >= 620 ? 2 : 1;
    const columns = Array.from({ length: cols }, () => []);
    this.inlineW = (width - SPACE[4] * (cols - 1)) / cols; // a note's box sits in one card column
    cards.forEach((card, i) => columns[i % cols].push(card));
    return v_flex()
      .w(width)
      .gap(SPACE[4])
      .child(this.toolbar(c, agents, filter))
      .when(this.knowUndos.length > 0, (el) => el.child(this.undoRows(c)))
      .child(h_flex().w(width).gap(SPACE[4]).items_start().children(columns.map((col) =>
        v_flex().flex_1().min_w(0).gap(SPACE[4]).children(col.map((card, i) => this.knowNoteCard(c, card, i))))))
      .when(!cards.length, (el) => el.child(div().w_full().py(SPACE[5]).text_size(TYPE.md).text_color(c.muted).child("No notes match.")));
  }

  /** Search, one chip per agent (a filter only while one is on), and New note. */
  toolbar(c, agents, filter) {
    return h_flex().gap(SPACE[3]).items_center()
      .child(keepPress(div().flex_1().min_w(180).max_w(320).h(CONTROL).px(SPACE[3]).flex().items_center().rounded(SIZE.control).bg(c.fill).border_1().border_color(c.edge)
        .accessibility_label("Search notes")
        .child(Input.new(this.knowSearch).w_full().h_full().text_size(TYPE.md).text_color(c.ink))))
      .child(h_flex().flex_1().gap(SPACE[3]).flex_wrap().items_center().children(agents.map((a) => this.agentChip(c, a, agents, filter))))
      .child(actionButton(c, "bh-know-new-open", "New note", () => openNoteForm({
        agents,
        agent: this.agent ?? (filter.size === 1 ? [...filter][0] : "orchestrator"),
        dir: this.dir,
      }), { tone: "primary" }));
  }

  /** One agent's chip: marked as chosen only while a filter is on; with no filter nothing is picked. */
  agentChip(c, a, agents, filter) {
    const on = filter.size > 0 && filter.has(a);
    return focusable(
      pressable(
        h_flex().h(CONTROL).px(SPACE[2]).gap(SPACE[2]).items_center().rounded(SIZE.nested)
          .when(on, (el) => el.bg(c.fill))
          .text_size(TYPE.sm)
          .font_medium()
          .text_color(on ? c.ink : c.muted)
          .hover((s) => s.bg(c.hover))
          .on_click((_e, cx) => this.toggleFilter(a, agents, cx))
          .child(div().flex_none().size(DOT).rounded_full().bg(agentInk(c, a)))
          .child(named(a)),
      ),
      `bh-know-chip-${a}`,
      c, { edge: true },
    );
  }

  /** The first chip picked shows that agent alone; later ones add back; all on is no filter. */
  toggleFilter(a, agents, cx) {
    if (this.knowFilter.has(a)) this.knowFilter.delete(a);
    else if (!this.knowFilter.size) this.knowFilter = new Set(agents.filter((x) => x !== a));
    else this.knowFilter.add(a);
    if (this.knowFilter.size === agents.length) this.knowFilter.clear();
    cx.notify();
  }

  /** "Deleted · Undo" for each delete still inside its 5 s. */
  undoRows(c) {
    return v_flex().gap(SPACE[2]).children(this.knowUndos.map((u) => h_flex()
      .id(`bh-know-undo-${u.id}`)
      .role("status")
      .h(CONTROL + SPACE[2])
      .px(SPACE[3])
      .gap(SPACE[2])
      .items_center()
      .rounded(RADIUS.control)
      .bg(c.fill)
      .border_1()
      .border_color(c.edge)
      .child(div().text_size(TYPE_SCALE.metadata).text_color(c.textSecondary).child("Deleted ·"))
      .child(actionButton(c, `bh-know-undo-btn-${u.id}`, "Undo", (_ev, cx) => this.undoKnowledgeDelete(u, cx), { tone: "quiet" }))));
  }

  /** A note's links: Resolve takes it back, Delete takes it back with 5 s inline Undo, Edit rewrites it. */
  noteActions(agent, e, n) {
    const w = this.commenting;
    return {
      key: `bh-know-n-${agent}-${hash(`${n.at}${n.note}`)}`,
      editing: Boolean(w && w.kind === "knowledge" && w.id === agent && w.edit === n.at),
      resolve: (cx) => this.act(["knowledge", "unnote", agent, "--at", n.at], cx),
      delete: (cx) => this.deleteKnowledgeNote(agent, e, n, cx),
      edit: (cx) => {
        this.agent = agent;
        this.editInline("knowledge", agent, e.line, n.at, n.note, cx);
      },
    };
  }

  /** Opens the agent's whole file as Markdown, to rewrite it. */
  openEditor(agent, cx) {
    this.agent = agent;
    this.knownText = this.knowAll?.find((x) => x.agent === agent)?.text ?? "";
    this.editor.set_value(this.knownText);
    this.editing = true;
    cx.notify();
  }

  /** E edits the file, Delete or Backspace deletes the entry, while the card holds the keyboard. */
  cardKeys(ev, cx, key, agent, e) {
    if (!cardKeysActive({ typingCount: this.typingCount, editing: this.editing, commenting: this.commenting })) return;
    if (!this.actionsOn.has(key)) {
      this.actionsOn.add(key);
      cx.notify();
    }
    if (isChord(ev)) return;
    const k = keyName(ev);
    if (k === "e") {
      cx.stop_propagation();
      this.openEditor(agent, cx);
    } else if (k === "delete" || k === "backspace") {
      cx.stop_propagation();
      this.deleteEntry(agent, e, cx);
    }
  }

  /** A square icon button on a card (Edit or Delete), on its own focus handle. */
  cardButton(c, { id, icon, label, handle, danger = false, onClick }) {
    return focusable(
      pressable(
        div().size(TARGET).flex().items_center().justify_center().rounded(SIZE.nested).text_color(c.faint)
          .hover((s) => (danger ? s.bg(c.well).text_color(c.danger) : s.bg(c.hover).text_color(c.ink)))
          .when(Boolean(handle), (el) => el.track_focus(handle))
          .on_click((_ev, cx) => {
            cx.stop_propagation();
            onClick(cx);
          })
          .child(svg(ICON(icon)).size(GLYPH.sm))
          .role("button")
          .accessibility_label(label),
      ),
      id,
      c,
    );
  }

  knowNoteCard(c, card, index = 0) {
    const { agent, entry: e, notes, section } = card;
    const key = `${agent}:${e.line}`;
    const on = this.addingAt("knowledge", agent, e.line);
    const body = /^\s{0,3}[-*+]\s+/.test(e.text) ? e.text.replace(/^\s{0,3}[-*+]\s+/, "") : e.text;
    const handles = this.cardHandles(key);
    const showActions = this.actionsOn.has(key) || Boolean(handles?.card?.is_focused?.() || handles?.edit?.is_focused?.() || handles?.del?.is_focused?.());
    return clickable(
      v_flex()
        .flex_none()
        .relative()
        .p(SPACE[4])
        .gap(SPACE[3])
        .rounded(SIZE.radius)
        .bg(c.fill)
        .border_1()
        .border_color(c.edge)
        .hover((s) => s.border_color(c.controlBorder))
        .opacity(this.rowsIn === false ? 0 : 1)
        .transition("opacity", { ...MOTION.row, delay: Math.min(index, 8) * MOTION.stagger })
        .when(Boolean(handles?.card), (el) => el.track_focus(handles.card))
        // Hover and keys sit on the outer focusable card so hovering the body or reaching the
        // card by Tab reveals Edit and Delete.
        .on_hover((over, cx) => {
          if (over) this.actionsOn.add(key);
          else this.actionsOn.delete(key);
          cx.notify();
        })
        .on_key_down((ev, cx) => this.cardKeys(ev, cx, key, agent, e))
        .on_click((_e, cx) => { this.agent = agent; this.startInline("knowledge", agent, e.line, cx); })
        // The agent is marked by its dot and name only: no card wash, no stripe.
        .child(h_flex().gap(SPACE[3]).items_center()
          .child(div().flex_none().size(DOT).rounded_full().bg(agentInk(c, agent)))
          .child(div().text_size(TYPE.xs).font_medium().text_color(agentInk(c, agent)).child(named(agent)))
          .when(Boolean(section), (el) => el.child(div().text_size(TYPE.xs).text_color(c.faint).child(section)))
          .child(div().flex_1())
          .when(showActions, (el) => el
            .child(this.cardButton(c, { id: `bh-know-edit-${agent}-${e.line}`, icon: "external-link", label: `Edit ${agent}'s knowledge`, handle: handles?.edit, onClick: (cx) => this.openEditor(agent, cx) }))
            .child(this.cardButton(c, { id: `bh-know-del-${agent}-${e.line}`, icon: "trash", label: `Delete this ${agent} entry`, handle: handles?.del, danger: true, onClick: (cx) => this.deleteEntry(agent, e, cx) }))))
        .child(div().text_size(TYPE.md).line_height(`${LINE.md}px`).child(TextView.markdown(`bh-know-card-md-${agent}-${e.line}-${hash(e.text)}`, body)))
        .when(notes.length > 0, (el) => el.child(v_flex().gap(SPACE[2]).children(notes.map((n) => this.commentNote(c, { id: n.at, text: n.note, open: true }, this.noteActions(agent, e, n))))))
        .when(on, (el) => el.child(this.inlineBox(c).ml(0).mr(0))),
      c,
      `bh-know-card-${agent}-${e.line}`, { edge: true },
    );
  }

  /** A note under its entry, with Resolve, Edit and Delete; the note box opens under it while it is edited. */
  commentNote(c, comment, actions, indent = SPACE[5]) {
    const row = commentRow(c, comment, actions, COMMENT_LINKS).ml(indent).mr(SPACE[3]).mb(SPACE[2]);
    return actions.editing ? v_flex().flex_none().child(row).child(this.inlineBox(c).ml(indent).mr(SPACE[3])) : row;
  }

  /** The note box under an entry: the chat's composer (it grows, takes files), with Cancel above it. */
  inlineBox(c) {
    const pageW = this.inlineW ?? this.width;
    const w = Math.max(320, Math.min(SIZE.maxWidth, pageW - SIZE.gutter * 2));
    return v_flex()
      .flex_none()
      .mt(SPACE[2])
      .mb(SPACE[3])
      .gap(SPACE[2])
      .items_start()
      .child(h_flex().w(w).justify_end().child(actionButton(c, "bh-inline-cancel", "Cancel", (_e, cx) => {
        this.commenting = null;
        resetComposer(this.inlineComposer);
        cx.notify();
      }, { tone: "quiet" })))
      .child(keepPress(div().child(this.inlineComposer.render(this.cx, pageW, this.height))));
  }
}
