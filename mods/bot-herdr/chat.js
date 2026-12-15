// The chat page: one conversation with every agent in the space. Your messages and the agents'
// replies run up the page; the composer sits at the foot. It is a page of its own (the layout's
// "pages" stack), so the terminals stay untouched on theirs.
//
// An agent's reply is the file it writes at the end of each turn (brief.js tells it where). We
// read those files every few seconds. An agent that stops without writing one, or that needs an
// answer in its terminal, gets a line here with a way to its terminal.

import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex, TextView, InputState, Input } from "gpui-base";
import { terminals, spaces, focused, settings, shared, readTextFile, appHome, window as herdrWindow } from "herdr";
import * as fs from "fs/promises";
import { SIZE, ICON, TYPE, LINE, SPACE, ROW, CHIP, CONTROL, TARGET, GLYPH, MOTION, SCRIM, textWidth, agentInk, clickable, isLight, foldRegion, keepPress, threadTone, motionFrame } from "./look.js";
import { actionButton } from "./button.js";
import { stateView } from "./switch.js";
import { colors } from "./theme.js";
import { outboxDir, liveAgents } from "./composer.js";
import { openComposer } from "./composers.js";
import { focusTarget, mayFocus, setFocusTarget } from "./focus.js";
import { isQuiet, quietStatus, findWait, clearWait, isWakeDaemon, filterWake } from "./live.js";
import { OUTGOING, CHAT_THREADS, activePage, openTerminal, openThread } from "./pages.js";
import { collectNewFlagToasts } from "./threadview.js";
import {
  replyFile, replyBody, push, shown, scrollBy, clampScroll, scrollOnAdd, resolveSpace, workerSignature,
  shouldSuppressSilent, isDuplicateMd, isNew, isHandled, outcome, clock, segments, fold, linkFiles, linkTasks,
  taskTarget, addComment, editComment, resolveComment, deleteComment, fileKey, logNew, groupChildren, entryName, mainItems, threadItems, kidsOpenByDefault, launchTitle,
} from "./feed.js";
import { openFile, openLink } from "./viewer.js";
import { bh, bhJson, projectDir } from "./bh.js";
import { roleWord, roleTone, mentionTone, alpha } from "./indicators.js";
import { indicatorFor, roleOf, onTurn, TURN_MS } from "./working.js";
import { findAgent } from "./roster.js";
import { summary } from "./drawer.js";
import { mockup, openInBrowser, previews, isImage } from "./media.js";
import { commentRow } from "./plandoc.js";
import { openLightbox } from "./lightbox.js";
import { OpenQuestions, publishCounts } from "./questions.js";

/** An agent's round initial, in its hue: a folded child row's badge. `size` is the circle's. */
function agentBadge(c, name, size = CONTROL) {
  const tone = agentInk(c, name);
  return div()
    .flex_none()
    .size(size)
    .rounded_full()
    .flex()
    .items_center()
    .justify_center()
    .bg(alpha(tone, 0.16))
    .border_1()
    .border_color(alpha(tone, 0.45))
    .text_size(size < CONTROL ? TYPE.xs : TYPE.sm)
    .font_semibold()
    .text_color(tone)
    .child(String(name ?? "?").charAt(0).toUpperCase());
}

const POLL_MS = 2500;
const FLAGS_MS = 15000; // how often active tasks' open flags are read for toasts
let wakeBooted = false; // `bh wake start` runs once per app session, not per Chat view
const OUTGOING_MS = 300; // how often messages sent from other pages are picked up while Chat is hidden
const KID_BADGES = 4; // child badges on a folded row before "+n"

const load = (key, fallback) => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
};
const save = (key, value) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // the feed still works for this session
  }
};

/** The id of the newest entry, or null: the feed's cache changes with it. */
/** A feed link: a task or goal id opens its thread (Tasks or Goals); any other link opens as before. */
function openFeedLink(url) {
  const id = taskTarget(url);
  if (!id) return openLink(url, projectDir());
  openThread(id);
}

const lastId = (entries) => (entries?.length ? entries[entries.length - 1].id : null);
const heightKey = (e) => (e.kind === "kids" ? `${e.id}:${e.children.length}` : e.id);

function seenFor(seen, seenAt, address, key) {
  if (address && address in seen) return { text: seen[address], at: seenAt?.[address] };
  for (const addr of Object.keys(seen ?? {})) {
    if (fileKey(addr) === key) return { text: seen[addr], at: seenAt?.[addr] };
  }
  return { text: null, at: NaN };
}

/** Whether two address→entry maps hold the same addresses, with the same lead. */
function sameAddresses(before, after) {
  if (before === after) return true;
  if (!before || !after || before.size !== after.size) return false;
  for (const [address, entry] of before) {
    const now = after.get(address);
    if (!now || Boolean(now.lead) !== Boolean(entry.lead)) return false;
  }
  return true;
}

/** A path under the app home, from there as image() shows it (bh clip and bh preview name them so); else null. */
function underHome(path) {
  const home = `${appHome().replace(/\\/g, "/")}/`;
  const p = String(path ?? "").replace(/\\/g, "/");
  return p.toLowerCase().startsWith(home.toLowerCase()) ? p.slice(home.length) : null;
}

/**
 * Each picture that still exists, as image() shows it: one under the app home from there, any
 * other from herdr's preview (its own path when that fails). A picture that is gone is left out.
 */
async function shownImages(paths) {
  const here = [];
  for (const path of paths) {
    if (await fs.exists(path)) here.push(path);
  }
  const got = await previews(here.filter((path) => !underHome(path)));
  return new Map(here.map((path) => [path, underHome(path) ?? got.find((g) => g.file === path)?.image ?? path]));
}

/** Plain text as Markdown that shows it verbatim: every mark escaped, every line break kept. */
export function plainMarkdown(text) {
  return String(text ?? "")
    .replace(/\n{3,}/g, "\n\n")
    .split("\n\n")
    .map((para) => para.split("\n").map((line) => line.replace(/([\\`*_{}\[\]()#+\-.!|<>~&])/g, "\\$1")).join("\\\n"))
    .join("\n\n");
}

/** Selectable pre-escaped markdown: a press selects (and Ctrl/Cmd+C copies) instead of reaching the feed. */
const selectable = (id, md) => TextView.markdown(id, md).selectable(true);

// Per-entry pure text/markdown caches (WeakMap so pruned entries GC automatically).
const replyCache = new WeakMap();
const mineCache = new WeakMap();
const noteCache = new WeakMap();

function replyParts(e) {
  const text = String(e.text ?? "");
  const cached = replyCache.get(e);
  if (cached && cached.text === text) return cached;
  const parts = segments(text).map((p) => (p.kind === "md" ? { ...p, linked: linkTasks(linkFiles(p.text)) } : p));
  const pics = parts.filter((p) => p.kind === "mockup");
  const next = { text, parts, pics };
  replyCache.set(e, next);
  return next;
}

function mineView(e, inner) {
  const text = String(e.text ?? "");
  let cached = mineCache.get(e);
  if (!cached || cached.text !== text || cached.inner !== inner) {
    const folded = fold(text, inner, (line) => textWidth(line, TYPE.md));
    cached = { text, inner, folded, openMd: null, closedMd: null };
    mineCache.set(e, cached);
  }
  return cached;
}

function noteMd(e) {
  const text = String(e.text ?? "");
  let cached = noteCache.get(e);
  if (!cached || cached.text !== text) {
    cached = { text, md: plainMarkdown(text) };
    noteCache.set(e, cached);
  }
  return cached.md;
}

export class Chat {
  init(props, cx) {
    this.size = { width: 960, height: 640 };
    this.entries = load("feed", []).filter((e) => !(e.kind === "agent" && isHandled(e.text)));
    this.seen = load("seen", {}); // address → the last reply text shown
    this.seenAt = {}; // address → ms timestamp when `.md` reply was ingested
    this.logSeen = load("logSeen", {}); // a reply log's key → { at, ids } cursor (or legacy ISO string)
    this.logFloor = load("logFloor", null) ?? new Date().toISOString(); // turns before it are history
    save("logFloor", this.logFloor);
    this.kidsToggled = load("kids", {}); // group id → open, set only by a click
    this.kidsHeights = new Map(); // `${group.id}:${group.children.length}` → its drawn height
    this.waits = {}; // address → { name, space, worked, stopped, blocked, at }: agents we wrote to
    this.back = 0; // whole entries scrolled up from the newest
    this.px = 0; // pixels scrolled into the entry `back` up from the newest
    this.heights = new Map(); // heightKey(item) → its drawn height, gap included
    this.feedCache = null; // the last items(space) built: reused while the feed and who runs where hold
    this.handle = cx.focus_handle(); // holds the keyboard while the composer is folded
    this.focusAt = 0; // the focus target (focus.js) last acted on: a newer one may put the keyboard here
    this.seenFlags = null; // `${task}:${n}` of flags already toasted; null until the first read seeds it
    this.flagsAt = 0;
    this.mainN = load("mainN", 0); // the last turn of Main's conversation read for launch cards
    this.threadN = load("threadN", {}); // thread id → the last conversation turn mirrored
    this.threadLeads = load("threadLeads", {}); // thread id → its lead's reply-log key, so only the lead's reply-log lines are left to readThreads
    this.outAt = /** @type {{ at?: number } | null} */ (shared(OUTGOING))?.at ?? 0; // the last message another page asked us to send
    this.lastPage = null;
    this.reading = false;
    this.open = new OpenQuestions();
    this.unfolded = new Set(); // your long messages opened with Show more
    this.turn = null; // the agent on the working line when several work (its address)
    this.turnShown = true; // the line's first frame is drawn low and clear, then slides up
    this.drawnFx = null; // the motion the working line showed last, to redraw when it changes
    this.verbShown = true; // false for the one frame before a new verb fades in
    this.workerSig = ""; // signature of active workers, to redraw on any idle/working transition
    this.hovered = null; // entry id under the pointer: its actions show
    this.justAdded = new Set(); // newly added item ids waiting to animate their arrival
    this.arriving = new Set(); // ids drawn at rest for their one arrival frame
    this.pendingIds = new Set(); // optimistically sent message ids muted until the engine acks them
    this.commenting = null; // the reply with its comment box open: { entry, edit: cid | null }
    this.commentBoxes = new Map(); // agent name → its comment box (a placeholder is fixed when made)
    this.typingCount = 0; // focused reply comment boxes (so view-local keys stand down)
    this.composer = openComposer("main", cx, {
      props,
      hooks: {
        sent: (message, cx) => this.sent(message, cx),
        acked: (id, info, cx) => this.acked(id, info, cx),
        failed: (id, cx) => this.dropPending(id, cx),
        relabel: (id, from, name, cx) => this.relabel(id, from, name, cx),
        born: (address, name, space) => this.expect(address, name, space),
        answered: (q, answers, cx, opts) => this.submit(q, answers, cx, opts),
        fold: () => this.handle.focus(), // Esc in the box: typing comes here while it is folded
      },
    });
    cx.spawn(async () => {
      try {
        await fs.mkdir(outboxDir(), { recursive: true });
      } catch {
        // the brief also tells agents to create it
      }
    });
    this.bootWake(cx);
    cx.timer.every(POLL_MS, (cx) => this.poll(cx));
    cx.timer.every(OUTGOING_MS, (cx) => {
      this.watchFocus(cx);
      this.drainOutgoing(cx);
    });
    // The working line: one agent at a time, the next one's turn every few seconds; and a new
    // word when its 30 to 60 seconds are up.
    cx.timer.every(TURN_MS, (cx) => this.nextTurn(cx));
  }

  /**
   * A new focus target (a page shown, ctrl+shift+m): a tick later the composer takes the
   * keyboard, only if Main Chat's box is still the target and no input in the feed holds it.
   */
  watchFocus(cx) {
    const at = focusTarget().at;
    if (!at || at === this.focusAt) return;
    this.focusAt = at;
    cx.timer.after(1, () => {
      if (mayFocus("chat", "main")) this.composer.focus();
    });
  }

  space() {
    if (this.composer?.space) return this.composer.space()?.id ?? null;
    const f = focused();
    const list = spaces();
    return (list.find((s) => s.id === f?.space) ?? list.find((s) => s.active))?.id ?? null;
  }

  add(entry, cx) {
    const active = this.space();
    const full = { at: Date.now(), space: active, ...entry };
    const sameSpace = (full.space ?? null) === (active ?? null);
    const beforeLast = sameSpace ? this.items(active).at(-1)?.id ?? null : null;
    this.entries = push(this.entries, full);
    const added = this.entries[this.entries.length - 1];
    const afterLast = sameSpace ? this.items(active).at(-1)?.id ?? null : null;
    const delta = sameSpace && afterLast !== beforeLast ? 1 : 0;
    if (sameSpace) {
      if (added?.id) this.justAdded.add(added.id);
      if (delta && afterLast) this.justAdded.add(afterLast);
    }
    const next = scrollOnAdd({ back: this.back, px: this.px, kind: full.kind, sameSpace, delta });
    this.back = next.back;
    this.px = next.px;
    save("feed", this.entries);
    cx.notify();
  }

  /** The feed changed by a comment: kept the way add() keeps it. */
  setFeed(entries) {
    this.entries = entries;
    save("feed", entries);
  }

  // ── Comments on a reply ────────────────────────────────────────────────────────────────────

  /** The comment box for replies from one agent: its placeholder names who reads the comment. */
  commentBox(name) {
    let box = this.commentBoxes.get(name);
    if (!box) {
      box = InputState.new({ placeholder: `Your comment. Enter sends it to ${name}` });
      // While it holds the keyboard the focus target says so: nothing takes it back to the composer.
      box.on("focus", () => {
        this.typingCount++;
        setFocusTarget({ route: "chat", threadId: "main", field: "input" });
      });
      box.on("blur", () => {
        this.typingCount = Math.max(0, this.typingCount - 1);
        const t = focusTarget();
        if (t.route === "chat" && t.field === "input") setFocusTarget({ route: "chat", threadId: "main", field: "composer" });
      });
      box.on("submit", (_e, cx) => this.sendComment(cx));
      this.commentBoxes.set(name, box);
    }
    return box;
  }

  /** Opens the box under a reply (a new comment, or `cid` to edit one); again closes it. */
  startComment(e, cid, cx) {
    const same = this.commenting?.entry === e.id && this.commenting.edit === cid;
    this.commenting = same ? null : { entry: e.id, edit: cid };
    const box = this.commentBox(e.from?.name ?? "Agent");
    box.set_value(cid ? (e.comments ?? []).find((x) => x.id === cid)?.text ?? "" : "");
    if (!same) box.focus();
    cx.notify();
  }

  sendComment(cx) {
    const where = this.commenting;
    const e = where && this.entries.find((x) => x.id === where.entry);
    if (!e) return;
    const box = this.commentBox(e.from?.name ?? "Agent");
    const text = box.value().trim();
    if (!text) return;
    box.set_value("");
    this.commenting = null;
    const at = Date.now();
    this.setFeed(where.edit ? editComment(this.entries, e.id, where.edit, text, at) : addComment(this.entries, e.id, text, at));
    const quote = String(e.text ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
    this.tellAuthor(e, `${where.edit ? "Changed comment: " : ""}About your reply ("${quote}…"): ${text}`, cx);
    cx.notify();
  }

  /** A comment goes to the agent that wrote the reply; to the Orchestrator once that agent is gone. */
  tellAuthor(e, text, cx) {
    const address = e.from?.address;
    const name = e.from?.name ?? "Agent";
    if (!address || !liveAgents().some((a) => a.address === address)) return this.composer.sendText(`(${name} is no longer running) ${text}`, cx);
    this.expect(address, name, e.space ?? null);
    cx.spawn(async (cx) => {
      try {
        await this.composer.runStep({ do: "send", address, text, files: [] }, liveAgents());
      } catch (err) {
        this.composer.say(err instanceof Error ? err.message : String(err), cx, "error");
      }
      cx.notify();
    });
  }

  /** Resolve, reopen, edit and delete for one comment on a reply: they change the feed. */
  replyCommentActions(e, x) {
    const change = (entries, cx) => {
      this.setFeed(entries);
      cx.notify();
    };
    return {
      key: `bh-e-c-${e.id}-${x.id}`,
      resolve: (cx) => change(resolveComment(this.entries, e.id, x.id), cx),
      reopen: (cx) => change(editComment(this.entries, e.id, x.id, x.text, x.edited), cx),
      edit: (cx) => this.startComment(e, x.id, cx),
      delete: (cx) => {
        if (this.commenting?.entry === e.id && this.commenting.edit === x.id) this.commenting = null;
        change(deleteComment(this.entries, e.id, x.id), cx);
      },
    };
  }

  /** Under a reply: its comments (the box under the one being edited), the Comment link, the new box. */
  replyComments(c, e, show = true) {
    const w = this.commenting?.entry === e.id ? this.commenting : null;
    return v_flex()
      .flex_none()
      .gap(SPACE[2])
      .children((e.comments ?? []).map((x) => (w?.edit === x.id
        ? v_flex().flex_none().gap(SPACE[2]).child(commentRow(c, x, this.replyCommentActions(e, x))).child(this.commentInput(c, e))
        : commentRow(c, x, this.replyCommentActions(e, x)))))
      .child(
        actionButton(c, `bh-e-c-${e.id}`, "Comment", (_ev, cx) => this.startComment(e, null, cx), { icon: "comment", tone: "quiet" })
          .self_start()
          // Readable enough to Tab to; it lights fully under the pointer or the keyboard.
          .opacity(show ? 1 : 0.5)
          .transition("opacity", MOTION.hover),
      )
      .when(Boolean(w && !w.edit), (el) => el.child(this.commentInput(c, e)));
  }

  commentInput(c, e) {
    return h_flex()
      .flex_none()
      .gap(SPACE[3])
      .items_center()
      .child(
        div()
          .flex_1()
          .min_w(0)
          .h(CONTROL)
          .px(SPACE[3])
          .flex()
          .items_center()
          .rounded(SIZE.control)
          .bg(c.fill)
          .border_1()
          .border_color(c.edge)
          .child(keepPress(Input.new(this.commentBox(e.from?.name ?? "Agent")).w_full().h_full().text_size(TYPE.md).text_color(c.ink))),
      )
      .child(this.link(c, `bh-e-c-cancel-${e.id}`, "Cancel", (_ev, cx) => {
        this.commenting = null;
        cx.notify();
      }));
  }

  // ── Out ────────────────────────────────────────────────────────────────────────────────────

  /** Adds a message we sent; returns its feed id, so a recipient can be named later (`relabel`) or acked (`acked`). */
  sent({ text, files, paths, to, pending = false }, cx) {
    if (!pending) for (const t of to) if (t.address) this.expect(t.address, t.name);
    this.add({ kind: "me", text, files, paths, to: to.map((t) => t.name) }, cx);
    const id = this.entries[this.entries.length - 1].id;
    if (pending && id) this.pendingIds.add(id);
    return id;
  }

  /** Marks an optimistically sent message acknowledged by the engine, restoring full textPrimary contrast. */
  acked(id, { to = null } = {}, cx) {
    if (id) this.pendingIds.delete(id);
    if (Array.isArray(to) && to.length) {
      for (const t of to) if (t.address) this.expect(t.address, t.name);
      const names = to.map((t) => t.name);
      this.setFeed(this.entries.map((e) => (e.id === id ? { ...e, to: names } : e)));
    }
    cx.notify();
  }

  /** Drops an optimistically sent message whose send failed (the composer puts the draft back). */
  dropPending(id, cx) {
    if (!id) return;
    this.pendingIds.delete(id);
    this.setFeed(this.entries.filter((e) => e.id !== id));
    cx.notify();
  }

  /** A message's recipient, once its real name is known: `from` in its `to` becomes `name`. */
  relabel(id, from, name, cx) {
    this.setFeed(this.entries.map((e) => (e.id === id ? { ...e, to: (e.to ?? []).map((n) => (n === from ? name : n)) } : e)));
    cx.notify();
  }

  /** We wrote to this agent: watch for its reply, or for it stopping without one. */
  expect(address, name, space = null) {
    const agentSpace = space ?? liveAgents().find((a) => a.address === address)?.space ?? this.space();
    this.waits[address] = { name: name ?? this.composer.nameOf(address), space: agentSpace, worked: false, stopped: null, blocked: false, at: Date.now() };
  }

  /** Starts the single `bh wake` daemon once on app boot; a missing or offline CLI is ignored. */
  bootWake(cx) {
    if (wakeBooted) return;
    wakeBooted = true;
    cx.spawn(async () => {
      try {
        await bh(["wake", "start"]);
      } catch {
        // no bh CLI or no project here: agents simply are not woken
      }
    });
  }

  // ── In ─────────────────────────────────────────────────────────────────────────────────────

  /**
   * Every live agent, with the space it is in and what to call it. One that never reports a
   * status (`quiet`, live.js) counts as working from our message until its reply.
   */
  live(space = null) {
    const now = Date.now();
    const allTerminals = this.composer?.allTerminals ? this.composer.allTerminals() : filterWake(terminals());
    const listed = filterWake(this.composer?.live ? this.composer.live() : liveAgents(), allTerminals);
    const byAddress = new Map(listed.map((a) => [a.address, a]));
    const statusOf = (a, quiet) => (quiet ? quietStatus(findWait(this.waits, a.address), now) : a.status ?? null);
    const out = listed.map((a) => ({ address: a.address, space: a.space, status: statusOf(a, a.quiet), tile: a.program?.tile ?? null, quiet: Boolean(a.quiet), name: a.program?.name ?? null }));
    let fallbackSpace = space;
    for (const t of allTerminals) {
      if (t.state !== "live" || byAddress.has(t.address) || !t.parent || isWakeDaemon(t)) continue;
      const quiet = !t.status && isQuiet(t);
      if (!(t.program?.agent || t.status || quiet)) continue;
      let parentSpace = byAddress.get(t.parent)?.space;
      if (parentSpace === undefined) {
        if (fallbackSpace === null) fallbackSpace = this.space();
        parentSpace = fallbackSpace;
      }
      out.push({ address: t.address, space: parentSpace, status: statusOf(t, quiet), tile: t.program?.tile ?? null, quiet, name: t.name || t.program?.name || null });
    }
    return out;
  }

  /** Sends every message other pages queued in OUTGOING since the last one sent; idle costs nothing. */
  drainOutgoing(cx, out = /** @type {any} */ (shared(OUTGOING))) {
    const entries = Array.isArray(out?.items) ? out.items : out?.at ? [out] : [];
    const pending = entries.filter((item) => Number(item?.at) > this.outAt);
    if (!pending.length) return;
    this.outAt = pending[pending.length - 1].at;
    for (const item of pending) cx.timer.after(1, (cx) => this.composer.sendText(String(item.text ?? ""), cx));
  }

  poll(cx) {
    this.drainOutgoing(cx);
    if (this.reading) return;
    this.reading = true;
    cx.spawn(async (cx) => {
      try {
        const now = Date.now();
        this.composer.adopt();
        const live = this.live();
        const threadTasks = await this.learnThreadLeads();
        // Every turn in every agent's reply log first, live or not: an agent killed right after
        // its turn still said what it said.
        const logged = await this.readLogs(live, cx);
        for (const a of live) {
          if (a.address.includes("/")) continue; // another machine: its reply file is not here
          if (logged.has(fileKey(a.address))) continue; // its log holds every turn it took
          let text = null;
          try {
            text = await readTextFile(replyFile(outboxDir(), a.address));
          } catch {
            text = null;
          }
          if (!isNew(text, this.seen[a.address])) continue;
          this.seen[a.address] = text;
          this.seenAt[a.address] = now;
          save("seen", this.seen);
          clearWait(this.waits, a.address);
          if (isHandled(text)) continue;
          this.add({ kind: "agent", space: a.space, text: replyBody(text), from: { address: a.address, name: this.composer.nameOf(a.address), tile: a.tile } }, cx);
        }
        // Read open questions before checking silent waits so an agent waiting on a question card
        // never triggers a bogus "finished without writing a reply" note.
        await this.readQuestions(cx);
        await this.readMain(cx);
        await this.readThreads(cx, threadTasks);
        await this.readFlags(now, cx);
        for (const [address, wait] of Object.entries(this.waits)) {
          const agent = live.find((a) => a.address === address);
          const status = agent?.status ?? null;
          if (status === "working") {
            wait.worked = true;
            wait.stopped = null;
          } else if (wait.worked && wait.stopped === null) wait.stopped = now;
          const what = outcome(wait, status, now);
          const space = resolveSpace({ agentSpace: agent?.space, waitSpace: wait.space, activeSpace: this.space() });
          if (what === "gone") clearWait(this.waits, address);
          if (what === "blocked") {
            wait.blocked = true;
            this.add({ kind: "note", space, text: `${wait.name} is waiting for you in its terminal.`, address }, cx);
            // A toast only when the window is unfocused: when it is, an open window on the note
            // alone would miss it entirely.
            if (herdrWindow()?.active === false) this.composer.say(`${wait.name} needs you. Open its terminal.`, cx, "warning");
          }
          if (what === "silent") {
            clearWait(this.waits, address);
            if (shouldSuppressSilent(address, this.open.list)) continue;
            // One that reports no status may still be at it: we only know no reply came.
            const quiet = agent?.quiet;
            this.add({ kind: "note", space, text: quiet ? `No reply from ${wait.name} yet. Its terminal shows where it is.` : `${wait.name} finished without writing a reply.`, address }, cx);
          }
          if (status !== "blocked") wait.blocked = false;
        }
        const working = this.workers();
        const sig = workerSignature(working);
        if (sig !== this.workerSig) {
          this.workerSig = sig;
          if (!working.length) this.drawnFx = null;
          cx.notify();
        }
      } finally {
        this.reading = false;
      }
    });
  }

  /**
   * Every turn in every reply log (`replies/<key>.jsonl`), whether or not its agent is still
   * live: a reply reaches the feed even when the agent was killed before the next poll. A log
   * seen for the first time adds its turns since the chat began watching (a new agent's first
   * reply); anything older is history.
   * Returns the keys that have a log, so their `.md` is left alone.
   */
  async readLogs(live, cx) {
    let names = [];
    try {
      names = (await fs.readdir(outboxDir())).map(entryName).filter((n) => n.endsWith(".jsonl"));
    } catch {
      names = []; // no folder yet: nothing has replied
    }
    for (const name of names) {
      const key = name.slice(0, -".jsonl".length);
      const prev = this.logSeen[key] ?? null;
      const { entries, at, ids = [] } = logNew(await this.logText(key), prev, this.logFloor);
      const next = at ? { at, ids } : prev;
      if (JSON.stringify(next) !== JSON.stringify(prev)) {
        this.logSeen[key] = next;
        save("logSeen", this.logSeen);
      }
      for (const line of entries) this.addLogged(key, line, live, cx);
    }
    return new Set(names.map((n) => n.slice(0, -".jsonl".length)));
  }

  /**
   * Main's conversation since the last read: a thread the team started becomes one launch card,
   * a "Shipped …" turn a quiet note. Turns from before the chat began watching are history.
   */
  async readMain(cx) {
    let text = "";
    try {
      text = (await readTextFile(`${projectDir()}/.bot-herdr/threads/main/conversation.jsonl`)) ?? "";
    } catch {
      return; // no conversation yet
    }
    const launched = this.entries.filter((e) => e.kind === "launch").map((e) => e.thread);
    const { items, n } = mainItems(text, { since: this.mainN, floor: this.logFloor, launched });
    if (n !== this.mainN) {
      this.mainN = n;
      save("mainN", n);
    }
    for (const item of items) this.add(item, cx);
  }

  /**
   * Reads every tracked thread's task.json before readLogs: records its lead's reply-log key for
   * addLogged, and returns the tasks for readThreads.
   */
  async learnThreadLeads() {
    const tasks = {};
    for (const id of Object.keys(shared(CHAT_THREADS) ?? {})) {
      let task = null;
      try {
        task = JSON.parse((await readTextFile(`${projectDir()}/.bot-herdr/tasks/${id}/task.json`)) ?? "{}");
      } catch {
        continue; // no task for this thread yet
      }
      tasks[id] = task;
      const nextLead = task?.lead?.address ? fileKey(task.lead.address) : null;
      if (this.threadLeads[id] !== nextLead) {
        this.threadLeads[id] = nextLead;
        save("threadLeads", this.threadLeads);
      }
    }
    return tasks;
  }

  /** One tracked thread's conversation text, or null when its file cannot be read yet. */
  async readThreadText(id) {
    try {
      return (await readTextFile(`${projectDir()}/.bot-herdr/threads/${id}/conversation.jsonl`)) ?? "";
    } catch {
      return null;
    }
  }

  /**
   * Threads the user wrote to from a thread composer: their user turns and lead replies,
   * mirrored in Main Chat labelled with the thread's title and lead.
   */
  async readThreads(cx, tasks = {}) {
    for (const [id, since] of Object.entries(shared(CHAT_THREADS) ?? {})) {
      const task = tasks[id];
      if (!task) continue;
      const text = await this.readThreadText(id);
      if (text === null) continue;
      const title = task.title ?? id;
      const lead = task.lead?.name ?? "Lead";
      const { items, n } = threadItems(text, { id, since: this.threadN[id] ?? 0, floor: since, title, lead });
      if (n !== (this.threadN[id] ?? 0)) {
        this.threadN[id] = n;
        save("threadN", this.threadN);
      }
      for (const item of items) if (!this.entries.some((e) => e.id === item.id)) this.add(item, cx);
    }
  }

  /** One reply log's text, or "" when it cannot be read. */
  async logText(key) {
    try {
      return (await readTextFile(replyFile(outboxDir(), key).replace(/\.md$/, ".jsonl"))) ?? "";
    } catch {
      return "";
    }
  }

  /** One turn of a reply log, added as a reply is: in its recorded or live space. */
  addLogged(key, line, live, cx) {
    const agent = live.find((a) => fileKey(a.address) === key);
    const address = agent?.address ?? key;
    const wait = findWait(this.waits, address, key);
    clearWait(this.waits, address, key);
    if (line.kind === "asked") return;
    const trackedLead = this.threadLeads?.[line.thread];
    if (line.thread && line.thread !== "main" && shared(CHAT_THREADS)?.[line.thread] && trackedLead && key === trackedLead) return;
    const text = replyBody(String(line.text ?? ""));
    if (!text || isHandled(text)) return;
    const prior = seenFor(this.seen, this.seenAt, address, key);
    if (isDuplicateMd(text, prior.text, prior.at, line.at)) return;
    const name = line.name ?? this.composer.nameOf(address);
    const space = resolveSpace({ lineSpace: line.space, agentSpace: agent?.space, waitSpace: wait?.space, activeSpace: this.space() });
    this.add({ kind: "agent", space, text, from: { address, name, tile: agent?.tile ?? null } }, cx);
  }

  /** The working line moves to the next agent (with more than one at work), or shows a new word. */
  nextTurn(cx) {
    const list = this.workers();
    if (!list.length) {
      if (this.drawnFx !== null || this.workerSig !== "") {
        this.drawnFx = null;
        this.workerSig = "";
        cx.notify();
      }
      return;
    }
    if (list.length > 1) {
      const next = onTurn(list, this.turn, 1);
      this.turn = next.agent.address;
      this.drawnFx = indicatorFor(roleOf(next.agent.role)).fx;
      this.verbShown = true;
      this.turnShown = false;
      cx.notify();
      cx.timer.after(16, (cx) => {
        this.turnShown = true;
        cx.notify();
      });
      return;
    }
    const fx = indicatorFor(roleOf(list[0].role)).fx;
    if (fx !== this.drawnFx) {
      this.drawnFx = fx;
      this.verbShown = false;
      cx.notify();
      cx.timer.after(16, (cx) => {
        this.verbShown = true;
        cx.notify();
      });
    }
  }

  /** Who works in this space now, and in what role. */
  workers(space = this.space(), team = this.composer.roster(), byAddress = this.composer.entriesByAddress()) {
    return this.live(space).filter((a) => a.space === space && a.status === "working").map((a) => {
      const entry = byAddress.get(a.address);
      const name = entry?.name ?? a.name ?? a.address;
      const role = entry?.role ?? findAgent(team, name)?.role ?? (/(^|[-_ ])(dev|design|qa|scout|research|planner|panel)/i.exec(name)?.[2] ?? "agent");
      return { address: a.address, name, tile: a.tile, role, status: a.status };
    });
  }

  /**
   * Every FLAGS_MS, active tasks' open flags: one warning toast with an Open thread link per flag
   * raised since Chat started. The first read only seeds what was already open, so it stays quiet.
   */
  async readFlags(now, cx) {
    if (now - this.flagsAt < FLAGS_MS) return;
    this.flagsAt = now;
    const rows = await bhJson(["task", "list", "--summary"]);
    if (!Array.isArray(rows)) return;
    const first = this.seenFlags === null;
    this.seenFlags ??= new Set();
    const toasts = collectNewFlagToasts(rows, this.seenFlags);
    if (first) return;
    for (const t of toasts) this.composer.say(t.text, cx, "warning", { label: "Open thread", run: () => openThread(t.taskId, t.kind) });
  }

  /** Reads new question files; a file that went (answered) drops its card; the tabs keep the count. */
  async readQuestions(cx) {
    if (await this.open.poll()) cx.notify();
    publishCounts(this.open.list);
  }

  /** Your answers to an agent's questions (from the composer's drawer), sent back with bh answer. */
  submit(q, answers, cx, { dismissed = false } = {}) {
    const file = this.open.drop(q);
    const who = q.fromName ?? this.composer.nameOf(q.from);
    this.add({ kind: "me", text: dismissed ? `Dismissed: ${who} makes the calls.` : summary(q, answers), files: [], to: [who] }, cx);
    cx.spawn(async (cx) => {
      const r = await this.open.send(q, answers, file);
      if (!r.sent) return this.composer.say(`Couldn't send your answers: ${r.why}`, cx, "error");
      if (!r.ok) this.add({ kind: "note", text: `Saved, but ${who} didn't get them: ${r.why}`, address: q.from }, cx);
      cx.notify();
    });
  }

  // ── Drawing ────────────────────────────────────────────────────────────────────────────────

  /**
   * A click on the feed folds the composer to its slim bar, unless an input holds the keyboard:
   * the composer itself, or a box in the feed (the focus target's field "input").
   */
  foldBox(cx) {
    if (this.commenting) return; // a comment box open takes the click
    if (this.composer.focused || focusTarget().field === "input") return;
    this.composer.expanded = false; // the slim bar; a click on it or typing grows it back
    this.handle.focus(); // the text box is not drawn while folded: typing comes here
    cx.notify();
  }

  render(cx) {
    const withFrame = this.composer?.withFrame ? (fn) => this.composer.withFrame(fn) : (fn) => fn();
    return motionFrame(() => withFrame(() => this.renderFrame(cx)));
  }

  renderFrame(cx) {
    this.cx = cx; // mockups in replies start drawing as they are drawn
    // Take the keyboard when asked (ctrl+shift+m, the Chat pill) or when this page comes up: never
    // here, but a tick later and only while Main Chat's box is the focus target (watchFocus).
    const page = activePage();
    if (page === "chat" && this.lastPage !== "chat" && this.lastPage !== null) this.focusAt = 0;
    this.lastPage = page;
    this.watchFocus(cx);
    this.drainOutgoing(cx);

    const c = colors();
    const team = this.composer.roster();
    const tones = new Map();
    const toneFor = (name) => {
      const key = String(name ?? "");
      if (!tones.has(key)) tones.set(key, mentionTone(c, key, team));
      return tones.get(key);
    };
    const width = Math.max(320, Math.min(SIZE.maxWidth, this.size.width - SIZE.gutter * 2));
    const space = this.space();
    const columnLeft = Math.round((this.size.width - width) / 2);
    const foot = SIZE.foot + this.composer.height(width) + SPACE[4];
    // The feed's height. Heights measured since the last wheel, or the composer folding to its
    // slim bar, can change how far up the feed goes: never leave empty space above the oldest.
    this.room = Math.max(0, this.size.height - foot);
    const items = this.items(space);
    if (this.back > 0 || this.px > 0) {
      const heights = this.feedHeights(space, items);
      const next = clampScroll({ back: this.back, px: this.px }, heights, heights.length, this.room);
      this.back = next.back;
      this.px = next.px;
    }
    const view = shown(items, space, this.back);
    this.back = view.back;
    if (view.total === 0) this.px = 0;
    // Only entries newly added via add() animate their arrival; scrolling into history never flashes,
    // and unrelated re-renders never clobber an in-flight arrival set.
    const fresh = view.list.filter((e) => this.justAdded.has(e.id));
    if (fresh.length) {
      const ids = fresh.map((e) => e.id);
      for (const id of ids) {
        this.justAdded.delete(id);
        this.arriving.add(id);
      }
      cx.timer.after(16, (cx) => {
        for (const id of ids) this.arriving.delete(id);
        cx.notify();
      });
    }
    const up = this.back > 0 || this.px > 0;
    const working = this.workers(space, team);
    if (!working.length) this.drawnFx = null;
    // Main Chat's drawer holds every open question, a thread's too; answering either place goes through bh answer to its asker.
    this.composer.questions = this.open.list;
    // A pane with nothing to draw (a suggestion list that matches nothing) dims nothing either.
    const pane = this.composer.paneShown() ? this.composer.paneNow() : null;

    return div()
      .id("bh-chat")
      .relative()
      .size_full()
      .bg(c.ground)
      .text_color(c.ink)
      .on_size_change((size, cx) => {
        // on_size_change reports px with the app's zoom multiplied in; we draw without it.
        const zoom = Number(settings().zoom) || 1;
        this.size = { width: size.width / zoom, height: size.height / zoom };
        cx.notify();
      })
      .track_focus(this.handle)
      // Page Up / Page Down / Ctrl+End from the composer (composer.js binds them).
      .on_action("bot_herdr_page_up", (_e, cx) => this.page(1, view.total, cx))
      .on_action("bot_herdr_page_down", (_e, cx) => this.page(-1, view.total, cx))
      .on_action("bot_herdr_latest", (_e, cx) => this.latest(cx))
      .on_key_down((e, cx) => {
        const chord = e.modifiers.control || e.modifiers.platform || e.modifiers.alt;
        if (this.commenting || !this.composer.isFolded() || !e.key_char || chord) return; // a comment box open takes the typing
        this.composer.typeFolded(e.key_char, cx);
        cx.stop_propagation();
      })
      .child(
        foldRegion(v_flex()
          .id("bh-feed")
          .absolute()
          .top(0)
          .left(0)
          .right(0)
          .bottom(foot)
          .overflow_hidden()
          .justify_end()
          .items_center()
          .on_click((_e, cx) => this.foldBox(cx)), "Conversation")
          .on_key_down((e, cx) => {
            if (String(e?.key ?? "").toLowerCase() === "escape") this.foldBox(cx);
          })
          .on_scroll_wheel((e, cx) => this.scroll(e, view.total, cx))
          .when(view.total === 0, (el) => el.child(this.empty(c, width, team)))
          .when(view.total > 0, (el) =>
            el.child(
              // Bottom-anchored and shifted down by the pixel offset, so its foot is clipped.
              v_flex()
                .absolute()
                .bottom(-this.px)
                .left(columnLeft)
                .flex_none()
                .w(width)
                .gap(SPACE[4])
                .pt(SPACE[4])
                .children(view.list.map((e) => this.entry(c, e, width, team, toneFor)))
                .when(!up && working.length > 0, (col) => col.child(this.working(c, working, width))),
            ))
          // Stays put over the feed while the column scrolls under it.
          .when(up, (el) => el.child(this.newer(c, view.back))),
      )
      // An open pane on the composer dims the feed behind it, and takes
      // their clicks and wheel. gpui has no blur, so the scrim stands in for one. A press on it
      // puts the pane away; question cards stay until answered or dismissed. It is drawn whether
      // or not a pane is up, so it fades both ways; with none, it carries no handlers, and an
      // element with no handlers takes no pointer, so every press and wheel passes through it.
      .child(div()
        .id("bh-ask-dim")
        .absolute()
        .inset_0()
        .bg(SCRIM[isLight(c) ? "light" : "dark"])
        .opacity(pane && pane !== "bar" ? 1 : 0)
        .transition("opacity", MOTION.pane)
        .when(pane && pane !== "bar", (el) => el
          .on_mouse_down("left", (_e, cx) => {
            cx.stop_propagation();
            if (pane === "ask") return; // answered or dismissed, never put away by a stray press
            if (pane === "attach") this.composer.closeBrowse(cx);
            this.composer.close(cx);
          })
          .on_scroll_wheel((_e, cx) => cx.stop_propagation())))
      // The composer, bottom centre of the chat column.
      .child(
        div()
          .absolute()
          .left(0)
          .right(0)
          .bottom(SIZE.foot)
          .flex()
          .justify_center()
          .child(this.composer.render(cx, this.size.width, this.size.height, c)),
      );
  }

  /** The wheel moves the feed by pixels: positive towards older entries, as before. */
  scroll(e, total, cx) {
    const heights = this.feedHeights(this.space());
    const next = scrollBy({ back: this.back, px: this.px }, e.delta.y, heights, total, undefined, this.room ?? null);
    if (next.back === this.back && next.px === this.px) return;
    const was = this.back > 0 || this.px > 0;
    this.back = next.back;
    this.px = next.px;
    // Scrolling up from the newest message folds the composer to its slim bar; typing unfolds.
    if (!was && (this.back > 0 || this.px > 0)) {
      this.composer.expanded = false;
      this.handle.focus();
    }
    cx.notify();
  }

  /** Page Up / Page Down: the feed moves one feed height (positive: older); the composer stays open. */
  page(sign, total, cx) {
    const room = this.room ?? 0;
    const next = scrollBy({ back: this.back, px: this.px }, sign * room, this.feedHeights(this.space()), total, undefined, room);
    this.back = next.back;
    this.px = next.px;
    cx.notify();
  }

  /** Back to the newest entry, as "Jump to latest" does. */
  latest(cx) {
    this.back = 0;
    this.px = 0;
    cx.notify();
  }

  /**
   * The feed of this space as it is drawn: a run of child replies folded into one row of reports.
   * Built once a frame, and built again only when the space, the entries or who runs where change.
   */
  items(space) {
    const byAddress = this.composer.entriesByAddress();
    const at = this.feedCache;
    if (at && at.space === space && at.entries === this.entries && at.last === lastId(this.entries) && sameAddresses(at.byAddress, byAddress)) return at.items;
    const mine = this.entries.filter((x) => (x.space ?? null) === (space ?? null));
    const items = groupChildren(mine, (e) => this.childEntry(e, byAddress));
    this.feedCache = { space, entries: this.entries, last: lastId(this.entries), byAddress, items };
    return items;
  }

  /** Whether an entry is a child's reply: an agent's that is not the Orchestrator's, gone or not. */
  childEntry(e, byAddress) {
    if (e.label) return false;
    if (e.kind !== "agent" || !e.from?.address) return false;
    const entry = byAddress.get(e.from.address) ?? null;
    return !(entry ? entry.lead : e.from.name === "Orchestrator");
  }

  /** This space's entries' drawn heights (gap included), newest first; undefined until measured. */
  feedHeights(space, mine = this.items(space)) {
    return mine.map((_, i) => this.heights.get(heightKey(mine[mine.length - 1 - i])));
  }

  empty(c, width, team = this.composer.roster()) {
    const lead = team.find((a) => a.lead)?.name ?? "Orchestrator";
    return v_flex()
      .relative()
      .w(width)
      .flex_1()
      .items_center()
      .justify_center()
      .child(stateView(c, {
        id: "bh-chat-empty",
        title: `Talk to ${lead}`,
        line: "Type @ for an agent, / for commands.",
      }));
  }

  entry(c, e, width, team = this.composer.roster(), toneFor = null) {
    const el = e.kind === "me" ? this.mine(c, e, width, team, toneFor)
      : e.kind === "kids" ? this.kids(c, e, width)
      : e.kind === "agent" ? this.reply(c, e, width, team, toneFor)
      : e.kind === "launch" ? this.launchCard(c, e)
      : this.note(c, e);
    const arriving = this.arriving.has(e.id);
    const hKey = heightKey(e);
    // Measured for the pixel scroll: its height plus the column's gap.
    return el
      .relative()
      .top(arriving ? SPACE[3] : 0)
      .opacity(arriving ? 0 : 1)
      .transition("top", MOTION.arrive)
      .transition("opacity", MOTION.arrive)
      .on_size_change((size, cx) => {
        const zoom = Number(settings().zoom) || 1;
        const h = size.height / zoom + SPACE[4];
        if (this.heights.get(hKey) === h) return;
        this.heights.set(hKey, h);
        // Scrolled up, a new height can move the top limit (render clamps to it).
        if (this.back > 0 || this.px > 0) cx?.notify();
      });
  }

  /** A mirrored thread message's label ("<title> - <lead>") above it. */
  labelLine(c, e) {
    return div()
      .id(`bh-label-${e.id}`)
      .text_size(TYPE.xs)
      .text_color(c.muted)
      .truncate()
      .child(String(e.label));
  }

  mine(c, e, width, team = this.composer.roster(), toneFor = null) {
    // A long message folds, with Show more; both text measures stay near 75 characters.
    const room = Math.min(600, Math.round(width * 0.82));
    const inner = room - SPACE[4] * 2;
    const mv = mineView(e, inner);
    const folded = mv.folded;
    const open = this.unfolded.has(e.id);
    const md = folded.folded && !open
      ? (mv.closedMd ??= plainMarkdown(folded.text))
      : (mv.openMd ??= plainMarkdown(mv.text));
    const chips = (e.files ?? []).map((name, i) => this.sentChip(c, e, name, i));
    const unacked = Boolean(e.pending || this.pendingIds?.has(e.id));
    const ink = unacked ? c.textMuted : c.textPrimary;
    return v_flex()
      .id(`bh-e-${e.id}`)
      .flex_none()
      .items_end()
      .gap(SPACE[2])
      .when(Boolean(e.label), (el) => el.child(this.labelLine(c, e)))
      .child(
        v_flex()
          .max_w(room)
          .px(SPACE[4])
          .py(SPACE[3])
          .rounded(SIZE.radius)
          .bg(c.bubble)
          .border_1()
          .border_color(c.bubbleEdge)
          .text_size(TYPE.md)
          .line_height(`${LINE.md}px`)
          .text_color(ink)
          .child(keepPress(div().text_color(ink).child(selectable(`bh-mine-md-${e.id}-${open ? "o" : "c"}`, md))))
          .when(folded.folded, (el) => el.child(
            clickable(
              div()
                .pt(SPACE[2])
                .text_size(TYPE.sm)
                .font_medium()
                .text_color(c.accent)
                .on_click((_ev, cx) => {
                  if (open) this.unfolded.delete(e.id);
                  else this.unfolded.add(e.id);
                  cx.notify();
                })
                .child(open ? "Show less" : `Show more · ${folded.rows - 12} more lines`),
              c,
              `bh-fold-${e.id}`,
            ),
          ))
          .when(chips.length > 0, (el) =>
            el.child(h_flex().pt(SPACE[2]).gap(SPACE[3]).flex_wrap().children(chips))),
      )
      .child(h_flex().gap(SPACE[1]).items_center().text_size(TYPE.xs)
        .children((e.to ?? []).map((n, i) => div().id(`bh-e-to-${e.id}-${i}`).font_medium().text_color(toneFor ? toneFor(n) : mentionTone(c, n, team)).child(String(n))))
        .child(div().text_color(c.faint).child(`· ${clock(e.at)}`)));
  }

  /** A file on a sent message: a picture opens large, any other file in the viewer. */
  sentChip(c, e, name, i) {
    const path = e.paths?.[i];
    const picture = isImage(path);
    const chip = h_flex().h(path ? CONTROL : CHIP).px(SPACE[3]).gap(SPACE[2]).items_center().rounded(SIZE.nested).bg(c.hover).text_size(TYPE.xs).text_color(c.muted)
      .child(svg(ICON(picture ? "image" : "file")).size(GLYPH.sm)).child(name);
    if (!path) return chip;
    return clickable(chip.on_click((_ev, cx) => (picture ? this.openSent(e, i, cx) : openFile({ path }))), c, `bh-mine-file-${e.id}-${i}`);
  }

  /** A picture sent with a message, opened large from the one clicked; the message's others step beside it. */
  openSent(e, i, cx) {
    const sent = (e.paths ?? []).map((path, j) => ({ path, j, title: e.files?.[j] ?? path })).filter((x) => isImage(x.path));
    cx.spawn(async (cx) => {
      const images = await shownImages(sent.map((x) => x.path));
      const items = sent.filter((x) => images.has(x.path));
      const at = items.findIndex((x) => x.j === i);
      if (at < 0) return this.composer.say(`Couldn't open ${e.files?.[i] ?? "the picture"}: it is no longer there.`, cx, "error");
      openLightbox({ items: items.map((x) => ({ image: images.get(x.path), title: x.title, note: `Sent ${clock(e.at)}` })), at });
    });
  }

  reply(c, e, width, team = this.composer.roster(), toneFor = null) {
    // Markdown, with any ```mockup block drawn as a picture.
    const { parts, pics } = replyParts(e);
    const show = this.hovered === e.id;
    const fromName = e.from?.name ?? "Agent";
    return v_flex()
      .id(`bh-e-${e.id}`)
      .flex_none()
      .gap(SPACE[2])
      .on_hover((hovered, cx) => {
        if (hovered) {
          if (this.hovered !== e.id) {
            this.hovered = e.id;
            cx.notify();
          }
        } else if (this.hovered === e.id) {
          this.hovered = null;
          cx.notify();
        }
      })
      .when(Boolean(e.label), (el) => el.child(this.labelLine(c, e)))
      .child(
        h_flex()
          .gap(SPACE[3])
          .items_center()
          // Agents are named in their own colour, no icon and no dot.
          .child(div().text_size(TYPE.sm).font_semibold().text_color(toneFor ? toneFor(fromName) : mentionTone(c, fromName, team)).child(fromName))
          .child(div().text_size(TYPE.xs).text_color(c.faint).child(clock(e.at)))
          .child(div().flex_1())
          .child(this.link(c, `bh-open-${e.id}`, "Open terminal", () => openTerminal(e.from.address), show)),
      )
      .child(
        keepPress(v_flex())
          .id(`bh-body-${e.id}`)
          .max_w(600)
          .gap(SPACE[3])
          .text_size(TYPE.md)
          .line_height(`${LINE.md}px`)
          .children(parts.map((p, i) => (p.kind === "md"
            ? TextView.markdown(`bh-md-${e.id}-${i}`, p.linked).selectable(true).on_link_click(openFeedLink)
            : this.picture(c, e, p, pics.indexOf(p), pics, width)))),
      )
      .child(this.replyComments(c, e, show));
  }

  /** A mockup in a reply: its picture (16:11), opened large on a click; drawing, or a way to the browser. */
  picture(c, e, p, index, all, width) {
    const d = mockup(p.html, this.cx);
    const w = Math.min(width, 520);
    const h = Math.round((w * 11) / 16);
    const open = () => {
      const drawn = all.map((x) => ({ x, d: mockup(x.html, this.cx) })).filter((y) => y.d.state === "ready");
      openLightbox({
        items: drawn.map((y) => ({ image: y.d.image, title: y.x.title, note: `${e.from?.name ?? "Agent"} · ${clock(e.at)}`, html: y.d.html })),
        at: Math.max(0, drawn.findIndex((y) => y.x === p)),
      });
    };
    return v_flex()
      .id(`bh-pic-${e.id}-${index}`)
      .flex_none()
      .w(w)
      .gap(SPACE[3])
      .child(
        (d.state === "ready"
          ? clickable(
            div()
              .relative()
              .flex_none()
              .w(w)
              .h(h)
              .rounded(SIZE.radius)
              .bg(c.well)
              .border_1()
              .border_color(c.edge)
              .overflow_hidden()
              .flex()
              .items_center()
              .justify_center()
              .on_click(() => open())
              .child(image(d.image).w(w - 2).h(h - 2))
              .child(
                div().absolute().top(SPACE[3]).right(SPACE[3]).size(TARGET).flex().items_center().justify_center().rounded(SIZE.nested)
                  .bg(c.fill).border_1().border_color(c.edge).text_color(c.muted).child(svg(ICON("expand")).size(GLYPH.sm)),
              ),
            c,
            `bh-pic-box-${e.id}-${index}`, { edge: true },
          )
          : div()
            .relative()
            .flex_none()
            .w(w)
            .h(h)
            .rounded(SIZE.radius)
            .bg(c.well)
            .border_1()
            .border_color(c.edge)
            .overflow_hidden()
            .flex()
            .items_center()
            .justify_center()
            .when(d.state === "drawing", (el) => el.child(div().text_size(TYPE.sm).text_color(c.faint).child("Drawing the mockup…")))
            .when(d.state === "failed", (el) => el.child(
              v_flex().items_center().gap(SPACE[3]).px(SPACE[4])
                .child(div().text_size(TYPE.md).text_color(c.muted).child("This mockup couldn't be drawn here."))
                .child(div().max_w(w - SPACE[4] * 4).text_size(TYPE.xs).text_color(c.faint).child(String(d.error ?? "").split("\n")[0]))
                .child(this.link(c, `bh-pic-open-${e.id}-${index}`, "Open in browser", (_ev, cx) => openInBrowser(d.html, cx))),
            ))),
      )
      .child(
        h_flex()
          .gap(SPACE[3])
          .items_center()
          .child(svg(ICON("image")).size(GLYPH.md).text_color(c.faint))
          .child(div().flex_1().min_w(0).truncate().text_size(TYPE.sm).text_color(c.muted).child(p.title))
          .child(this.link(c, `bh-pic-web-${e.id}-${index}`, "Open in browser", (_ev, cx) => openInBrowser(d.html, cx))),
      );
  }

  note(c, e) {
    return h_flex()
      .id(`bh-e-${e.id}`)
      .flex_none()
      .gap(SPACE[3])
      .items_center()
      .text_size(TYPE.sm)
      .text_color(c.muted)
      .child(keepPress(div().min_w(0)).child(selectable(`bh-note-md-${e.id}`, noteMd(e))))
      .when(Boolean(e.address), (el) => el.child(this.link(c, `bh-open-${e.id}`, "Open terminal", () => openTerminal(e.address))));
  }

  /**
   * A thread the team started, from Main's conversation: one compact card, its title in its
   * state's colour and a way to the thread. Nothing to type in it.
   */
  launchCard(c, e) {
    const goal = String(e.thread ?? "").startsWith("g-");
    return h_flex()
      .id(`bh-e-${e.id}`)
      .flex_none()
      .gap(SPACE[3])
      .items_center()
      .px(SPACE[3])
      .py(SPACE[2])
      .rounded(SIZE.nested)
      .bg(c.fill)
      .border_1()
      .border_color(c.edge)
      .accessibility_label(`${goal ? "Goal" : "Task"} started: ${launchTitle(e.text)}`)
      .child(div().flex_1().min_w(0).truncate().text_size(TYPE.sm).font_semibold().text_color(threadTone(c, "working")).child(launchTitle(e.text)))
      .child(div().flex_none().text_size(TYPE.xs).text_color(c.faint).child(`${goal ? "Goal" : "Task"} · started ${clock(e.at)}`))
      .child(this.link(c, `bh-launch-open-${e.id}`, "Open thread →", () => openThread(e.thread)));
  }

  /** A run of child replies folded into one row: whose they were, how many, and a click that opens them. */
  kids(c, e, width = SIZE.maxWidth) {
    const open = this.kidsToggled[e.id] ?? kidsOpenByDefault(e.children.length);
    return v_flex()
      .id(`bh-e-${e.id}`)
      .flex_none()
      .gap(SPACE[3])
      .child(this.kidsHead(c, e, open))
      .child(this.kidsBody(c, e, open, width));
  }

  /** The folded row: the children's badges and names, how many reports, and the chevron. */
  kidsHead(c, e, open) {
    const n = e.children.length;
    const names = [...new Set(e.children.map((k) => k.from?.name ?? "Agent"))].join(", ");
    return clickable(
      h_flex()
        .gap(SPACE[2])
        .items_center()
        .px(SPACE[3])
        .py(SPACE[2])
        .rounded(SIZE.radius)
        .on_click((_ev, cx) => this.openKids(e.id, open, cx))
        .children(e.children.slice(0, KID_BADGES).map((k) => agentBadge(c, k.from?.name ?? "Agent", CHIP)))
        .when(n > KID_BADGES, (el) => el.child(div().text_size(TYPE.xs).text_color(c.faint).child(`+${n - KID_BADGES}`)))
        .child(div().flex_none().text_size(TYPE.sm).font_medium().text_color(c.ink).child(`${n} child thread${n === 1 ? "" : "s"}`))
        .child(div().flex_1().min_w(0).truncate().text_size(TYPE.sm).text_color(c.muted).child(`· ${names}`))
        .child(svg(ICON(open ? "chevron-down" : "chevron-right")).flex_none().size(GLYPH.sm).text_color(c.faint)),
      c,
      `bh-kids-${e.id}`,
    );
  }

  /** The group's replies, whole, in a box whose height grows to what they measured and folds to nothing. */
  kidsBody(c, e, open, width = SIZE.maxWidth) {
    const hKey = heightKey(e);
    return div()
      .overflow_hidden()
      .opacity(open ? 1 : 0)
      .h(open ? this.kidsHeights.get(hKey) || e.children.length * 120 : 0)
      .transition("height", MOTION.row)
      .transition("opacity", MOTION.row)
      .child(v_flex()
        .id(`bh-kids-body-${e.id}`)
        .gap(SPACE[4])
        .pl(SPACE[4])
        .on_size_change((size, cx) => this.measureKids(hKey, size, cx))
        .children(e.children.map((k) => this.kidReport(c, k, width - SPACE[4]))));
  }

  /** Records a group's drawn height, so opening it starts from the size it ends at. */
  measureKids(id, size, cx) {
    const h = size.height / (Number(settings().zoom) || 1);
    if (Math.abs((this.kidsHeights.get(id) ?? -1) - h) < 1) return;
    this.kidsHeights.set(id, h);
    cx.notify();
  }

  openKids(id, open, cx) {
    this.kidsToggled[id] = !open;
    save("kids", this.kidsToggled);
    cx.notify();
  }

  /**
   * One child's reply in an opened group, whole as the lead's replies are: who and when, its
   * Markdown with task and file links, its mockups, and a way to its terminal. Presses on it stay
   * in it, so selecting text never folds the composer.
   */
  kidReport(c, k, width = SIZE.maxWidth) {
    const { parts, pics } = replyParts(k);
    const name = k.from?.name ?? "Agent";
    return keepPress(v_flex())
      .id(`bh-kid-${k.id}`)
      .flex_none()
      .gap(SPACE[2])
      .child(h_flex().gap(SPACE[3]).items_center()
        .child(div().text_size(TYPE.sm).font_semibold().text_color(agentInk(c, name)).child(name))
        .child(div().text_size(TYPE.xs).text_color(c.faint).child(clock(k.at)))
        .child(div().flex_1())
        .when(Boolean(k.from?.address), (el) => el.child(this.link(c, `bh-kid-open-${k.id}`, "Open terminal", () => openTerminal(k.from.address)))))
      .child(v_flex()
        .max_w(600)
        .gap(SPACE[3])
        .text_size(TYPE.md)
        .line_height(`${LINE.md}px`)
        .children(parts.map((p, i) => (p.kind === "md"
          ? TextView.markdown(`bh-kid-md-${k.id}-${i}`, p.linked).selectable(true).on_link_click(openFeedLink)
          : this.picture(c, k, p, pics.indexOf(p), pics, width)))));
  }

  /** A reply's quiet action: always readable, and fully lit while its reply is under the pointer or the keyboard. */
  link(c, id, label, onClick, show = true) {
    return actionButton(c, id, label, onClick, { tone: "quiet" })
      .opacity(show ? 1 : 0.5)
      .transition("opacity", MOTION.hover);
  }

  /**
   * The working line: one agent at a time, only its role's word, shimmering in its colour beside
   * the motion that acts out its job (no name, nothing else). With several at work they take
   * turns, each sliding in over the last.
   */
  working(c, list, width) {
    const now = onTurn(list, this.turn, 0);
    this.turn = now.agent.address;
    const a = now.agent;
    // Coloured by the agent's type, so a glance says who is at work.
    const tone = roleTone(c, a.role);
    this.drawnFx = indicatorFor(roleOf(a.role)).fx;
    const line = h_flex()
      .id(`bh-working-${a.address}`)
      .absolute()
      .left(0)
      .right(0)
      .top(this.turnShown ? SPACE[2] : SPACE[4])
      .transition("top", MOTION.turn)
      .opacity(this.turnShown ? 1 : 0)
      .transition("opacity", MOTION.turn)
      .gap(SPACE[3])
      .items_start()
      .text_size(TYPE.sm)
      .child(div()
        .id("bh-working-verb")
        // Shrinks before the line overflows a narrow window; the word clips rather than collides.
        .flex_shrink(1)
        .min_w(0)
        .overflow_hidden()
        .opacity(this.verbShown === false ? 0 : 1)
        .transition("opacity", MOTION.verb)
        .child(roleWord(c, { role: a.role, tone, id: `bh-rw-${a.address}` })));
    // Not clipped: some motions reach a little past the word.
    return div().id("bh-working").relative().flex_none().w(width).h(ROW).child(line);
  }

  newer(c, back) {
    return h_flex()
      .absolute()
      .left(0)
      .right(0)
      .bottom(SPACE[3])
      .justify_center()
      .child(
        actionButton(c, "bh-newest", back > 0 ? `${back} newer · jump to latest` : "Jump to latest", (_e, cx) => this.latest(cx), { tone: "secondary" }),
      );
  }
}
