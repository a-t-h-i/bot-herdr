# design: what I know about this project

## Facts
- gpui on_key_down only receives keys on an element with track_focus(cx.focus_handle()); LoopPolicy has no delay and its period is there-and-back; transition() only animates a later change of the property
- gpui typings live in mods/bot-herdr/gpui-kit.d.ts (Checkbox is unstyled, tooltip(text) exists on div/h_flex/v_flex/Button): read an API's doc comment there before using it
- InputState placeholder is fixed at creation (no setter): a per-target placeholder needs one state per target; work.js exports commentRow(c, comment, actions), the shared comment look
- herdr's built-in theme presets return border, selected and hover with alpha (#rrggbbaa); composite them over their surface before any contrast math.
- TextareaState exposes no caret or selection; EditorState only value/set_value/on/release (no find, scroll or select); MotionProperty animates only opacity, width, height, left, top (no colour transitions).
- gpui has no blur or backdrop filter; behind an open file browser or question card the feed is dimmed with bg(ground) at 0.6 instead.
- Plan asked sets are ordered oldest first, so the last element is the newest: older rounds collapse to one line without a round field.
- work.js page chrome is PAGE_CHROME (pt SPACE[5] + tab bar CONTROL + GAP): a column that must reach the page's foot sizes this.height - PAGE_CHROME and the page drops its pb(SPACE[5]).
- Overlay props are serialized (data only, methods dropped), but the overlay shares the page's module realm: pass an id in props and resolve the live object from a module-level Map (settings.js PAGES).
- The mod runtime's fs/promises has no stat and readFile rejects with a plain Error with no code; test absence with exists(path).
- The Work page reads tasks (and their usage) from bh task list --all --json; only bh task show readers (the chat tracker) get taskDetail fields like steps[].events.
- The mod runtime has no Intl (new Intl.NumberFormat fails herdr-app check): format numbers with Number#toLocaleString().
- bhJson(args) appends --json itself; never pass it.
- gpui-kit.d.ts supports role('switch'), role('status'), accessibility_label, aria_selected, aria_level, and aria_active_descendant (no aria_checked).
- work.js split tabs drop outer pb/overflow_y_scroll and size split panes to height - PAGE_CHROME - stripH for single-scroll; use openTerminal(address) from pages.js to jump to a live terminal.
- sendFromChat() writes a bounded monotonic queue to shared(OUTGOING) without calling showPage('chat'); Chat drains OUTGOING from poll(), a 300ms timer, and renderFrame() so cross-page sends work while Chat is hidden in the pages stack.
- herdr-app check mods/bot-herdr can rewrite mods/bot-herdr/gpui-kit.d.ts; verify git status and revert unrelated gpui-kit.d.ts diffs before handoff.
- Filter bot-herdr.role=wake / bh-wake via live.filterWake from UI lists (Composer rawTerminals/allTerminals stay unfiltered); ready plans always have plan.task set, so check plan.status !== task (never !p.task).
- Focus rule: focus.js mayFocus(route, threadId) gates every .focus(), and setRouteThread/routeThread tracks the open thread per work route for Ctrl+Shift+M; never call .focus() inside render/renderFrame outside timer.after (enforced by test/focus.test.mjs).
- ThreadPane (threadpane.js) is the unified thread view for Tasks and Goals, and knowledge.js owns Library Knowledge (work.js is deleted); openComposer and setFocusTarget run only from handlers/timers (WorkPage.select), never from render.
- bh doctor exits 1 when a probe fails, so UI callers parse stdout from bh([... '--json']) instead of bhJson; bh scripts list --json (not bh scripts --json) returns the script array.

## Standards
- When reusing the Composer for non-chat sends (e.g. plan comments), override send but reset input/files/pane state or the composer sticks (chosen by Design)
- Node tests can only import mod files with no gpui-kit/gpui-base/herdr imports: put pure logic in its own module (e.g. mdblocks.js, search.js) and import it from the drawing file.
- A theme file named bot-herdr* is drawn with the Claude palette (look.js ownTheme) and its colours are ignored; name new themes without that prefix.
- Every button is button.js actionButton (28px, tone primary|secondary|danger|quiet); the only exceptions are the settings.js field chevron and slider tick labels.
- A page composer's toast survives an action that changes the open item when the pane opens its neighbour in the same render (Archive, Delete).
- A page composer folds like the chat's only if the page root has a cx.focus_handle() with track_focus and forwards e.key_char to composer.typeFolded while composer.isFolded(); Composer.changed sets expanded back to true.
- OpenQuestions (mods/bot-herdr/questions.js) is the one read/answer path for every page composer: poll() reads the outbox questions folder every 2500ms, drop(q) takes a card off at once, send() posts bh answer; a page composer's hooks.answered must be wired or its cards cannot go.
- agentBadge(c, name, size) in railview.js is the one agent badge (rail row, child group, tracker step).
- A new page needs an entry in pages.js PAGES, a view in main.js VIEWS, a stack child in layouts/bot-herdr.json, and install.mjs's old-layout check must look for the newest page id.
- Metrics cards: c.fill, 1px c.edge, SIZE.radius, 14px padding and gap; daily bars 44px tallest; More tab labelled "More ▾" with openPick (chosen by Design)
- Work pages: openThread(id) routes by THREAD_KINDS (cached by WorkPage on list load), never by id prefix; openWork(kind, id) + OPEN_WORK opens a task or goal.
- Composer element ids are prefixed via this.id() with -key; every Composer instance must pass a distinct key (Chat main, work pages their view, pageComposer pageN) and cx.bind_keys is guarded by module-level keysBound.

## Decisions
- Knowledge cards: no coloured side stripe; the agent is marked by its dot and name only (the user's choice, 2026-11-11).

## History
