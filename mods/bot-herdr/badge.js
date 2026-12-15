// Status badges: the one pill shape for Completed, In Progress and Blocked states, tinted with
// the theme's state token and always carrying its word (plus an icon or animated dots).

import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { MARK, GLYPH, SPACE, LINE, RADIUS, TYPE_SCALE, ICON, stateTone, readable, looping } from "./look.js";
import { alpha } from "./working.js";

/** The three badge kinds: word, state token and icon (null when the kind draws its own mark). */
export const BADGES = {
  completed: { label: "Completed", state: "done", icon: "check" },
  progress: { label: "In Progress...", state: "working", icon: null },
  blocked: { label: "Blocked", state: "failed", icon: "alert-triangle" },
};

/** Which badge a status or state name draws, or null when it keeps the plain state glyph. */
export function badgeKind(status) {
  if (status === "done") return "completed";
  if (status === "working" || status === "active" || status === "now") return "progress";
  if (status === "needsYou" || status === "blocked") return "blocked";
  return null;
}

/** A soft-tint status pill: readable state-tone word, with its disc, alert icon or animated dots. */
export function statusBadge(c, kind, { id = null } = {}) {
  const def = BADGES[kind];
  if (!def) return null;
  const tone = stateTone(c, def.state);
  const ink = readable(tone, c.fill, 4.5, c.ink);
  let el = h_flex()
    .relative()
    .flex_none()
    .h(LINE.md)
    .px(SPACE[2])
    .gap(SPACE[1])
    .items_center()
    .rounded(RADIUS.control)
    .text_size(TYPE_SCALE.metadata)
    .text_color(ink)
    .accessibility_label(def.label)
    .child(div().absolute().inset_0().rounded(RADIUS.control).bg(alpha(tone, 0.14)));
  if (kind === "completed") {
    el = el
      .child(div().flex_none().size(MARK).rounded_full().bg(tone).flex().items_center().justify_center()
        .child(svg(ICON(def.icon)).flex_none().size(GLYPH.xs).text_color(c.fill)))
      .child(div().font_medium().child(def.label));
  } else if (kind === "blocked") {
    el = el
      .child(svg(ICON(def.icon)).flex_none().size(GLYPH.md).text_color(ink))
      .child(div().font_bold().child(def.label));
  } else {
    el = el
      .child(div().child("In Progress"))
      .child(h_flex().gap(SPACE[1]).items_center().children([0, 1, 2].map((i) => looping(
        div().flex_none().size(4).rounded_full().bg(ink),
        "opacity",
        { from: 0.25 + i * 0.25, to: 1, period: 1200, easing: "ease-in-out" },
      ))));
  }
  return id === null ? el : el.id(id);
}
