// The sidebar: the one place you go from. The pages (Chat, Tasks, Plans, Goals, Terminals, Library),
// then today's spend and Settings at the foot; the layout splits it into a "pages" block and a
// "foot" block with herdr's agents list between them, and no props draws both (as before). Thin
// one-line rows; the open place is filled grey, and a count says how many wait on you. Narrowed to
// the rail (herdr's collapse button, or dragging it under 160px), only the page icons stay, each
// with its name as a tooltip.

import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { layout, theme } from "herdr";
import { SIZE, TYPE_SCALE, SPACE, GLYPH, ICON, clickable } from "./look.js";
import { colors } from "./theme.js";
import { find, shownPlace, showPage } from "./pages.js";
import { bhJson, projectDir } from "./bh.js";
import { compact, price } from "./numbers.js";

const REFRESH_MS = 10000;
const ROW_H = 28;
const navCache = { nav: null, at: 0, busy: false };

/** The pages, in sidebar order; Ctrl+1..5 pick Chat, Tasks, Goals, Terminals and Library (rowkeys.js). */
const PLACES = [
  { id: "chat", icon: "page-chat", label: "Chat" },
  { id: "tasks", icon: "page-tasks", label: "Tasks" },
  { id: "plans", icon: "page-plans", label: "Plans" },
  { id: "goals", icon: "page-goals", label: "Goals" },
  { id: "terminals", icon: "page-terminals", label: "Terminals" },
  { id: "library", icon: "page-library", label: "Library" },
];

/** Whether herdr has the sidebar narrowed to its icon rail. */
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

/** Each page's count from a `bh nav` payload: what needs you first, else what waits; null for none. */
function badges(c, nav) {
  const ready = Number(nav?.ship?.ready) || 0;
  const tasksNeed = Number(nav?.tasks?.needsYou) || 0;
  const review = Number(nav?.tasks?.review) || 0;
  const goalsNeed = Number(nav?.goals?.needsYou) || 0;
  return {
    chat: ready > 0 ? { count: ready, tone: c.textMuted } : null,
    tasks: tasksNeed > 0 ? { count: tasksNeed, tone: c.stateNeedsYou } : review > 0 ? { count: review, tone: c.textMuted } : null,
    goals: goalsNeed > 0 ? { count: goalsNeed, tone: c.stateNeedsYou } : null,
  };
}

/** Today's spend in one line ("Today $1.23 · 48.2k tokens"), or null until `bh nav` has answered. */
function spendLine(nav) {
  const today = nav?.today;
  if (!today || typeof today !== "object") return null;
  return `Today ${price(Number(today.costUsd) || 0)} · ${compact(Number(today.tokens) || 0)} tokens`;
}

/** Today's spend row for the foot, shown only when the sidebar is wide enough. */
function spendRow(c, spend) {
  return div()
    .id("bh-side-spend")
    .px(SPACE[3])
    .truncate()
    .text_size(TYPE_SCALE.metadata)
    .text_color(c.textMuted)
    .child(spend);
}

export class Sidebar {
  init(props, cx) {
    this.part = props?.part === "pages" || props?.part === "foot" ? props.part : "all";
    this.load(cx);
    cx.timer.every(REFRESH_MS, (cx) => this.load(cx));
  }

  load(cx) {
    if (navCache.busy || Date.now() - navCache.at < REFRESH_MS - 1000) {
      cx.notify();
      return;
    }
    navCache.busy = true;
    cx.spawn(async (cx) => {
      try {
        const got = await bhJson(["nav"], { cwd: projectDir() });
        if (got) navCache.nav = got;
      } finally {
        navCache.busy = false;
        navCache.at = Date.now();
        cx.notify();
      }
    });
  }

  render(cx) {
    const c = colors();
    const t = /** @type {Record<string, any>} */ (theme());
    const rail = narrow();
    const place = shownPlace();
    const badge = badges(c, navCache.nav);
    const spend = spendLine(navCache.nav);
    const root = (id) => v_flex().id(id).size_full().bg(t.chrome ?? c.ground).text_color(c.textPrimary);
    const pages = () => this.pagesList(c, rail, place, badge);
    const foot = () => this.foot(c, t, rail, place, spend);
    if (this.part === "pages") return root("bh-sidebar").child(pages());
    if (this.part === "foot") return root("bh-sidebar-foot").justify_end().child(foot());
    return root("bh-sidebar").child(pages()).child(div().flex_1()).child(foot());
  }

  pagesList(c, rail, place, badge) {
    const navRow = (p) => this.row(c, {
      id: `bh-side-${p.id}`,
      icon: p.icon,
      label: p.label,
      on: place === p.id,
      count: badge[p.id]?.count ?? null,
      countTone: badge[p.id]?.tone ?? null,
      rail,
      onClick: () => showPage(p.id),
    });
    return v_flex()
      .flex_none()
      .px(rail ? 0 : SPACE[3])
      .pt(SPACE[2])
      .gap(SPACE[1])
      .when(rail, (el) => el.items_center())
      .children(PLACES.map(navRow));
  }

  settingsRow(c, rail, place, spend) {
    return this.row(c, {
      id: "bh-side-settings",
      icon: "page-settings",
      label: "Settings",
      tip: rail && spend ? `Settings · ${spend}` : "Settings",
      on: place === "settings",
      rail,
      onClick: () => showPage("settings"),
    });
  }

  foot(c, t, rail, place, spend) {
    return v_flex()
      .flex_none()
      .px(rail ? 0 : SPACE[3])
      .py(SPACE[3])
      .gap(SPACE[2])
      .border_t(1)
      .border_color(t.border ?? c.edge)
      .when(rail, (el) => el.items_center())
      .when(!rail && Boolean(spend), (el) => el.child(spendRow(c, spend)))
      .child(this.settingsRow(c, rail, place, spend));
  }

  /** One thin row: icon, label, an optional count at the end; filled grey when it is open. */
  row(c, { id, icon = null, label, tip = label, on = false, count = null, countTone = null, rail = false, quiet = false, onClick }) {
    const el = h_flex()
      .role("link")
      .accessibility_label(label)
      .aria_selected(on)
      .h(ROW_H)
      .gap(SPACE[3])
      .items_center()
      .rounded(SIZE.nested)
      .text_size(TYPE_SCALE.body)
      .when(rail, (x) => x.relative().w(32).justify_center().tooltip(tip))
      .when(!rail, (x) => x.w_full().px(SPACE[3]))
      .when(on, (x) => x.bg(c.bubble).text_color(c.textPrimary).font_medium())
      .when(!on, (x) => x.text_color(quiet ? c.textMuted : c.textSecondary).hover((s) => s.text_color(c.textPrimary)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(onClick)
      .when(Boolean(icon), (x) => x.child(svg(ICON(icon)).flex_none().size(GLYPH.md)))
      .when(!rail, (x) => x.child(div().flex_1().min_w(0).truncate().child(label)))
      .when(!rail && count != null, (x) => x.child(div().flex_none().text_size(TYPE_SCALE.metadata).font_semibold().text_color(countTone ?? c.textMuted).child(String(count))))
      .when(rail && count != null, (x) => x.child(div().absolute().top(5).right(5).size(6).rounded_full().bg(countTone ?? c.accent)));
    return clickable(el, c, id, { edge: true, fill: on ? c.bubble : c.hover });
  }
}
