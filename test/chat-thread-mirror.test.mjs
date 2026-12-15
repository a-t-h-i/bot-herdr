// Thread mirrors in Main Chat: only the user's turns and the lead's replies, after the thread
// was first written to from its composer, labelled with the thread title and lead.

import { test } from "node:test";
import assert from "node:assert/strict";
import { threadItems, kidsOpenByDefault } from "../mods/bot-herdr/feed.js";

const threadId = "t-20261210-abcd";
const at = "2026-12-10T10:00:00.000Z";
const floor = "2026-12-10T10:00:00.000Z";
const turn = (n, fields) => JSON.stringify({ n, at, role: "user", from: "You", text: "", tools: [], ...fields });

const CONVO = [
  "not json",
  turn(1, { at: "2026-12-10T09:00:00.000Z", text: "Before the floor" }),
  turn(2, { text: "Fix the login bug" }),
  turn(3, { role: "worker", from: "dev-fix-login", text: "Working on it" }),
  turn(4, { role: "lead", from: "fix-login-lead", text: "On it." }),
  turn(5, { role: "system", from: "bot-herdr", text: "Started task" }),
  turn(6, { text: "Thanks" }),
].join("\n");

const opts = { id: threadId, floor, title: "Fix login", lead: "fix-login-lead" };

test("thread turns: user and lead map to me/agent, labelled, dropping worker and system turns", () => {
  const { items, n } = threadItems(CONVO, opts);
  assert.equal(n, 6);
  assert.deepEqual(items, [
    {
      id: `thread-${threadId}-turn-2`,
      kind: "me",
      at,
      text: "Fix the login bug",
      thread: threadId,
      label: "Fix login - fix-login-lead",
    },
    {
      id: `thread-${threadId}-turn-4`,
      kind: "agent",
      at,
      text: "On it.",
      thread: threadId,
      label: "Fix login - fix-login-lead",
      from: { address: null, name: "fix-login-lead", tile: null },
    },
    {
      id: `thread-${threadId}-turn-6`,
      kind: "me",
      at,
      text: "Thanks",
      thread: threadId,
      label: "Fix login - fix-login-lead",
    },
  ]);
});

test("thread turns: at or below since and before floor are dropped; n is the highest turn", () => {
  // Turn 1 is before the floor; turn 2 is at the floor and kept; turns 4 and 6 are new after since 3.
  assert.deepEqual(threadItems(CONVO, { ...opts, since: 3 }).items.map((i) => i.id), [
    `thread-${threadId}-turn-4`,
    `thread-${threadId}-turn-6`,
  ]);
  assert.deepEqual(threadItems(CONVO, { ...opts, since: 6 }), { items: [], n: 6 });
  // A turn at or below floor is dropped even with no since cursor.
  const before = [turn(1, { at: "2026-12-10T09:59:59.000Z", text: "Old" }), turn(2, { at: floor, text: "On the floor" })].join("\n");
  const got = threadItems(before, opts);
  assert.deepEqual(got.items.map((i) => i.text), ["On the floor"]);
  assert.equal(got.n, 2);
  // Bad lines inside the file are skipped.
  assert.deepEqual(threadItems("not json\n{\"n\": 7, \"role\"", opts), { items: [], n: 0 });
});

test("thread turns: empty input returns the cursor unchanged", () => {
  assert.deepEqual(threadItems("", { ...opts, since: 4 }), { items: [], n: 4 });
});

test("child-response groups start open up to six replies and folded past six", () => {
  assert.equal(kidsOpenByDefault(0), true);
  assert.equal(kidsOpenByDefault(6), true);
  assert.equal(kidsOpenByDefault(7), false);
});
