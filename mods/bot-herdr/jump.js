// Ctrl+K Quick Jump (keys.json "bot-herdr.jump", opened by switch.js): one search box over Tasks,
// Goals and the Library (knowledge, learning guides, scripts, issues). Up to eight results a
// group, title matches first. J/K or the arrows move the pick, Enter opens it, Esc closes.
// rankJumpItems is pure, so Node tests rank without herdr (test/jump.test.mjs).

import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, openOverlay, closeOverlay } from "herdr";
import { SIZE, TYPE, LINE, SPACE, keepPress, clickable } from "./look.js";
import { colors } from "./theme.js";
import { bhJson, projectDir } from "./bh.js";
import { openWork, setSub, showPage } from "./pages.js";
import { focusTarget, setFocusTarget } from "./focus.js";
import { keyName, nextPick } from "./rowkeys.js";

/** The text of a field, lowercased; anything not a string or number reads as empty. */
const low = (v) => (typeof v === "string" || typeof v === "number" ? String(v).toLowerCase() : "");

/** How well an item matches `q`: 0 title prefix, 1 title substring, 2 subtitle/id/body, -1 none. */
export function jumpScore(q, item) {
  const title = low(item.title);
  if (title.startsWith(q)) return 0;
  if (title.includes(q)) return 1;
  return [item.subtitle, item.id, item.body].some((f) => low(f).includes(q)) ? 2 : -1;
}

/** One group's items for `q`: matches by score (stable within a score), at most `max`. */
function rankGroup(q, items, max) {
  const valid = (Array.isArray(items) ? items : []).filter((i) => i && typeof i === "object");
  if (!q) return valid.slice(0, max);
  return valid
    .map((item, at) => ({ item, at, score: jumpScore(q, item) }))
    .filter((r) => r.score >= 0)
    .sort((a, b) => a.score - b.score || a.at - b.at)
    .slice(0, max)
    .map((r) => r.item);
}

/**
 * Ranks every group's items for `query`: groups keep their order, empty ones drop out, and each
 * keeps at most `maxPerGroup` items. An empty query lists each group's first items.
 */
export function rankJumpItems(query, groups, { maxPerGroup = 8 } = {}) {
  const q = low(query).trim();
  const max = Math.max(0, Number(maxPerGroup) || 0);
  return (Array.isArray(groups) ? groups : [])
    .filter((g) => g && typeof g === "object")
    .map((g) => ({ id: String(g.id ?? ""), label: String(g.label ?? g.id ?? ""), items: rankGroup(q, g.items, max) }))
    .filter((g) => g.items.length > 0);
}

/** The ranked groups flattened into the order J/K walks them. */
export const jumpOrder = (ranked) => ranked.flatMap((g) => g.items);

const list = (v, key) => (Array.isArray(v) ? v : Array.isArray(v?.[key]) ? v[key] : []);
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/** Tasks or goals from `bh thread list --kind`, as jump items. */
const threadItems = (got, kind) => list(got, "threads").map((t) => ({
  kind, id: String(t.id), title: String(t.title || t.id), subtitle: [t.id, t.state].filter(Boolean).join(" · "),
}));

/** The Library's four sources as one list of jump items, each naming its sub-tab. */
function libraryItems({ knowledge, learn, scripts, issues }) {
  const lib = (sub, id, title, subtitle, body = "") => ({ kind: "library", sub, id, title, subtitle, body });
  return [
    ...list(knowledge, "agents").map((k) => lib("knowledge", `knowledge:${k.agent}`, `${cap(String(k.agent))} knowledge`, `${k.entries ?? 0} entries`)),
    ...list(learn, "lessons").map((l) => lib("learning", `learning:${l.slug}`, String(l.title || l.slug), String(l.summary ?? ""))),
    ...list(scripts, "scripts").map((s) => lib("scripts", `scripts:${s.name}`, String(s.name), String(s.purpose ?? ""))),
    ...list(issues, "issues").map((i) => lib("issues", `issues:${i.number}`, `#${i.number} ${i.title ?? ""}`, String(i.state ?? ""), String(i.body ?? ""))),
  ];
}

/** Reads every source in the project folder; a source that fails answers as none. */
async function loadGroups(cwd) {
  const at = (args) => bhJson(args, { cwd });
  const [tasks, goals, knowledge, learn, scripts, issues] = await Promise.all([
    at(["thread", "list", "--kind", "task"]), at(["thread", "list", "--kind", "goal"]),
    at(["knowledge", "list"]), at(["learn", "list"]), at(["scripts", "list"]), at(["issues", "list", "--state", "all"]),
  ]);
  return [
    { id: "tasks", label: "Tasks", items: threadItems(tasks, "task") },
    { id: "goals", label: "Goals", items: threadItems(goals, "goal") },
    { id: "library", label: "Library", items: libraryItems({ knowledge, learn, scripts, issues }) },
  ];
}

/** Opens Quick Jump as a dialog over the window. */
export function openJump() {
  return openOverlay({ mod: "bot-herdr", kind: "dialog", frame: "none", width: 560, props: { view: "jump" } });
}

export class Jump {
  init(given, cx) {
    this.p = given ?? props() ?? {};
    this.groups = [];
    this.pick = 0;
    this.loading = true;
    this.typing = false;
    this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "Jump to a task, goal or library item" });
    this.input.on("change", (_e, cx) => { this.pick = 0; cx.notify(); });
    this.input.on("submit", (_e, cx) => this.open(cx));
    this.input.on("focus", () => this.holdKeyboard(true));
    this.input.on("blur", () => this.holdKeyboard(false));
    cx.timer.after(1, () => this.input.focus());
    cx.spawn(async (cx) => {
      this.groups = await loadGroups(projectDir());
      this.loading = false;
      cx.notify();
    });
  }

  /** While the box holds the keyboard the focus target says so, so no page takes it back. */
  holdKeyboard(on) {
    this.typing = on;
    const t = focusTarget();
    setFocusTarget({ route: t.route, threadId: t.threadId, field: on ? "input" : "composer" });
  }

  ranked() {
    return rankJumpItems(this.input.value(), this.groups);
  }

  close() {
    closeOverlay(props()?.overlay ?? this.p.overlay);
  }

  /** Opens the picked item (or `item`): a task or goal on its page, a library item on its sub-tab. */
  open(_cx, item = jumpOrder(this.ranked())[this.pick]) {
    if (!item) return;
    if (item.kind === "library") {
      setSub("library", item.sub);
      showPage("library");
    } else openWork(item.kind, item.id);
    this.close();
  }

  onKey(e, cx) {
    const key = keyName(e);
    if (key === "escape") return this.close();
    if (key === "enter" && !this.typing) return this.open(cx);
    // While typing, letters and Home/End belong to the box; the arrows still move the pick.
    if (this.typing && ["j", "k", "home", "end"].includes(key)) return;
    const next = nextPick(key, this.pick, jumpOrder(this.ranked()).length);
    if (next < 0) return;
    cx.stop_propagation();
    this.pick = next;
    cx.notify();
  }

  row(c, item, picked) {
    return clickable(h_flex(), c, `bh-jump-${item.kind}-${item.id}`, { fill: picked ? c.hover : null })
      .gap(SPACE[3]).items_center().px(SPACE[4]).py(SPACE[2]).rounded(SIZE.control)
      .on_click((_e, cx) => this.open(cx, item))
      .child(div().flex_none().max_w(320).truncate().text_size(TYPE.md).line_height(`${LINE.md}px`).text_color(c.ink).child(item.title))
      .child(div().flex_1().min_w(0).truncate().text_size(TYPE.sm).text_color(c.faint).child(item.subtitle ?? ""));
  }

  results(c, ranked) {
    if (!ranked.length) return div().px(SPACE[4]).py(SPACE[4]).text_size(TYPE.sm).text_color(c.muted).child(this.loading ? "Loading…" : "Nothing matches.");
    const picked = jumpOrder(ranked)[this.pick];
    return v_flex().gap(SPACE[3]).children(ranked.map((g) => v_flex().gap(SPACE[1])
      .child(div().px(SPACE[4]).text_size(TYPE.xs).font_medium().text_color(c.muted).child(g.label))
      .children(g.items.map((item) => this.row(c, item, item === picked)))));
  }

  render(cx) {
    const c = colors();
    return v_flex()
      .id("bh-jump")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKey(e, cx))
      .w_full().max_h(520).p(SPACE[4]).gap(SPACE[4])
      .rounded(SIZE.radius).bg(c.fill).border_1().border_color(c.edge).shadow_lg().overflow_hidden().text_color(c.ink)
      .child(div().p(SPACE[3]).rounded(SIZE.control).bg(c.ground).border_1().border_color(c.edge)
        .child(keepPress(Input.new(this.input).w_full().text_size(TYPE.md).text_color(c.ink))))
      .child(v_flex().id("bh-jump-results").flex_1().min_h(0).overflow_y_scroll().child(this.results(c, this.ranked())));
  }
}
