// Paired board images and UI task before/after screenshots: repeatable `--image` on
// `bh board post`, propagation to `taskDetail` step events and `thread.conversation`,
// before-shot recording on `bh spawn design`, and paired before/after posting on `bh report`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-board-images-"));
const APP = join(tmp, "app");
const PROJECT = join(tmp, "project");
mkdirSync(PROJECT, { recursive: true });
mkdirSync(join(APP, "data", "bot-herdr"), { recursive: true });
writeFileSync(join(APP, "data", "bot-herdr", "agents.json"), JSON.stringify({
  agents: [
    { role: "design", name: "Design", harness: "claude", model: "", effort: "" },
    { role: "dev", name: "Dev", harness: "claude", model: "", effort: "" },
  ],
  known: [],
}));
process.env.BH_APP_HOME = APP;
process.env.XDG_CONFIG_HOME = join(tmp, "xdg");

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));

const STAND = join(tmp, "fake-hc.mjs");
writeFileSync(STAND, "import { writeFileSync } from \"node:fs\";\nconsole.log(\"t-design-1\");\nvoid writeFileSync;\n");
const ORDER = join(tmp, "order.json");
writeFileSync(ORDER, JSON.stringify({
  objective: "Update header layout.",
  context_refs: ["ui/header.js"],
  write_scope: ["ui/**"],
  do_not_touch: ["package.json"],
  steps: ["Adjust spacing in ui/header.js."],
  done_when: ["`node --test` passes"],
  wrong_looks_like: ["Editing files outside ui/"],
  stop_if: ["ui/header.js is missing"],
}));

// Distinct valid 1x1 PNG fixtures (red and blue) so previews get unique content hashes.
const PNG_BEFORE = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const PNG_AFTER = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==", "base64");

const run = (args, cwd = PROJECT, env = {}) => {
  const r = spawnSync(process.execPath, [BH, ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      BH_APP_HOME: APP,
      XDG_CONFIG_HOME: join(tmp, "xdg"),
      HC_TERMINAL_ID: "",
      BH_AGENT: "",
      BH_ROLE: "",
      BH_THREAD: "",
      BH_TASK: "",
      BH_PARENT: "",
      BH_LEAD: "",
      BH_STEP: "",
      BH_BEFORE_IMAGE: "",
      BH_AFTER_IMAGE: "",
      BH_SHOT_FILE: "",
      BH_SHOT_URL: "",
      BH_SHOT_HTML: "",
      BH_BROWSER: join(tmp, "no-such-browser"),
      BH_HC: STAND,
      ...env,
    },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

test("bh board post --image registers previews and exposes images in taskDetail and thread.conversation", async () => {
  const T = await lib("lib/tasks.mjs");
  const TH = await lib("lib/thread.mjs");
  const task = T.newTask(PROJECT, { request: "Style header", steps: ["Polish header"] });
  const beforePath = join(PROJECT, "before.png");
  const afterPath = join(PROJECT, "after.png");
  writeFileSync(beforePath, PNG_BEFORE);
  writeFileSync(afterPath, PNG_AFTER);

  const r = run([
    "board", "post", task.id, "note", "Before/after",
    "--step", "1",
    "--image", "before.png",
    "--image", "after.png",
    "--json",
  ], PROJECT, { BH_AGENT: "design" });
  assert.equal(r.code, 0, r.err);

  const posted = JSON.parse(r.out);
  assert.equal(posted.kind, "note");
  assert.equal(posted.step, 1);
  assert.equal(posted.images.length, 2);
  assert.deepEqual(posted.images.map((x) => x.label), ["Before", "After"]);
  assert.equal(posted.images[0].file, resolve(PROJECT, "before.png"));
  assert.equal(posted.images[1].file, resolve(PROJECT, "after.png"));
  assert.match(posted.images[0].image, /^data\/bot-herdr\/previews\/[a-f0-9]+\.png$/);
  assert.match(posted.images[1].image, /^data\/bot-herdr\/previews\/[a-f0-9]+\.png$/);
  assert.notEqual(posted.images[0].image, posted.images[1].image);
  assert.equal(existsSync(join(APP, posted.images[0].image)), true);
  assert.equal(existsSync(join(APP, posted.images[1].image)), true);

  // Step timeline in taskDetail carries the images.
  const entries = T.board(PROJECT, task.id);
  const detail = T.taskDetail(PROJECT, T.loadTask(PROJECT, task.id), entries);
  const stepEv = detail.steps[0].events.find((ev) => ev.kind === "board" && ev.text === "Before/after");
  assert.ok(stepEv, "board event missing from step timeline");
  assert.deepEqual(stepEv.images, posted.images);

  // Thread conversation carries the images on the board entry.
  const convo = TH.conversation(PROJECT, T.loadTask(PROJECT, task.id), []);
  const convoEv = convo.entries.find((ev) => ev.kind === "board" && ev.ref === `#${posted.n}`);
  assert.ok(convoEv, "board entry missing from thread conversation");
  assert.deepEqual(convoEv.images, posted.images);

  // Text output includes image count and custom labels work.
  const textPost = run([
    "board", "post", task.id, "note", "Custom labels",
    "--image", "before.png,after.png",
    "--image-label", "Light",
    "--image-label", "Dark",
  ], PROJECT, { BH_AGENT: "design" });
  assert.equal(textPost.code, 0, textPost.err);
  assert.match(textPost.out, /^Posted note #\d+ \(2 images\)\.$/m);
  const last = T.board(PROJECT, task.id).at(-1);
  assert.deepEqual(last.images.map((x) => x.label), ["Light", "Dark"]);
});

test("bh board post refuses nonexistent or non-image --image paths with exit 1", async () => {
  const T = await lib("lib/tasks.mjs");
  const task = T.newTask(PROJECT, { request: "Bad images", steps: ["One"] });
  const textFile = join(PROJECT, "notes.txt");
  writeFileSync(textFile, "not an image\n");

  const missing = run(["board", "post", task.id, "note", "Missing", "--image", "does-not-exist.png"]);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /Image "does-not-exist\.png"/);

  const nonImage = run(["board", "post", task.id, "note", "Text file", "--image", "notes.txt"]);
  assert.equal(nonImage.code, 1);
  assert.match(nonImage.err, /Image "notes\.txt"/);

  assert.equal(T.board(PROJECT, task.id).length, 0);
});

test("bh spawn design records beforeShot and bh report --after-image posts paired Before/After thumbnails", async () => {
  const T = await lib("lib/tasks.mjs");
  const TH = await lib("lib/thread.mjs");
  const task = T.newTask(PROJECT, { request: "Redesign card", steps: ["Update card UI"] });
  const beforePath = join(PROJECT, "card-before.png");
  const afterPath = join(PROJECT, "card-after.png");
  writeFileSync(beforePath, PNG_BEFORE);
  writeFileSync(afterPath, PNG_AFTER);

  const spawned = run([
    "spawn", "design",
    "--task", task.id,
    "--step", "1",
    "--name", "design-card",
    "--order", ORDER,
    "--shared",
    "--before-image", "card-before.png",
    "--json",
    "Update card spacing",
  ]);
  assert.equal(spawned.code, 0, spawned.err);
  const spawnOut = JSON.parse(spawned.out);
  assert.ok(spawnOut.beforeShot, "beforeShot missing from spawn output");
  assert.match(spawnOut.beforeShot.file, /shots[\\/]design-card-before\.png$/);
  assert.equal(existsSync(spawnOut.beforeShot.file), true);
  assert.equal(existsSync(join(APP, spawnOut.beforeShot.image)), true);

  const reloaded = T.loadTask(PROJECT, task.id);
  assert.deepEqual(reloaded.uiShots["design-card"], spawnOut.beforeShot);
  assert.deepEqual(reloaded.children.find((c) => c.name === "design-card").beforeShot, spawnOut.beforeShot);

  const reportFile = `.bot-herdr/tasks/${task.id}/reports/design-card.md`;
  const rep = run([
    "report", task.id,
    "--step", "1",
    "--file", reportFile,
    "--after-image", "card-after.png",
    "done: updated card spacing",
  ], PROJECT, { BH_AGENT: "design-card" });
  assert.equal(rep.code, 0, rep.err);

  const entries = T.board(PROJECT, task.id);
  const shotNote = entries.find((e) => e.kind === "note" && Array.isArray(e.images) && e.images.length === 2);
  assert.ok(shotNote, "paired screenshot note missing from board");
  assert.equal(shotNote.step, 1);
  assert.equal(shotNote.from, "design-card");
  assert.deepEqual(shotNote.images.map((x) => x.label), ["Before", "After"]);
  assert.match(shotNote.images[1].file, /shots[\\/]design-card-after\.png$/);
  assert.equal(existsSync(join(APP, shotNote.images[0].image)), true);
  assert.equal(existsSync(join(APP, shotNote.images[1].image)), true);

  // Paired thumbnails surface in both taskDetail step events and thread.conversation.
  const detail = T.taskDetail(PROJECT, T.loadTask(PROJECT, task.id), entries);
  assert.ok(detail.steps[0].events.some((ev) => ev.kind === "board" && ev.images?.length === 2));
  const convo = TH.conversation(PROJECT, T.loadTask(PROJECT, task.id), []);
  assert.ok(convo.entries.some((ev) => ev.kind === "board" && ev.images?.length === 2));

  // Duplicate report does not post a duplicate screenshot note.
  const retry = run([
    "report", task.id,
    "--step", "1",
    "--file", reportFile,
    "--after-image", "card-after.png",
    "done: updated card spacing",
  ], PROJECT, { BH_AGENT: "design-card" });
  assert.equal(retry.code, 0, retry.err);
  const noteCount = T.board(PROJECT, task.id).filter((e) => e.kind === "note" && e.images?.length === 2).length;
  assert.equal(noteCount, 1);
});

test("bh spawn design and bh report degrade gracefully when no screenshot target or browser is available", async () => {
  const T = await lib("lib/tasks.mjs");
  const task = T.newTask(PROJECT, { request: "Headless degrade", steps: ["Tweak UI"] });

  const spawned = run([
    "spawn", "design",
    "--task", task.id,
    "--step", "1",
    "--name", "design-degrade",
    "--order", ORDER,
    "--shared",
    "--shot-url", "http://127.0.0.1:9/unused",
    "--json",
    "Tweak UI without browser",
  ]);
  assert.equal(spawned.code, 0, spawned.err);
  assert.equal(JSON.parse(spawned.out).beforeShot, undefined);

  // Even when a beforeShot is recorded, bh report without an after image or browser succeeds cleanly.
  const beforePath = join(PROJECT, "degrade-before.png");
  writeFileSync(beforePath, PNG_BEFORE);
  T.updateTask(PROJECT, task.id, (t) => {
    t.uiShots = { "design-degrade": { file: beforePath, image: null, at: new Date().toISOString() } };
  });
  const rep = run([
    "report", task.id,
    "--step", "1",
    "--file", `.bot-herdr/tasks/${task.id}/reports/design-degrade.md`,
    "done: tweaked UI",
  ], PROJECT, { BH_AGENT: "design-degrade" });
  assert.equal(rep.code, 0, rep.err);
  assert.equal(T.board(PROJECT, task.id, { kinds: ["note"] }).length, 0);
});
