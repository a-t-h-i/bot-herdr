// Files named in messages become links that open them.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { linkFiles, linkTasks, fileTarget, isPath, FILE_LINK, TASK_LINK } from "../mods/bot-herdr/feed.js";

test("files in a reply become links; code blocks, commands and web addresses don't", () => {
  const out = linkFiles("Edit `src/app.tsx:12`, see docs/a.md. Run `npm test`. https://x.com/a.js\n```\nsrc/b.ts\n```\n[x](y/z.md)");
  assert.match(out, /\[`src\/app\.tsx:12`\]\(bh-file:src%2Fapp\.tsx%3A12\)/);
  assert.match(out, /\[docs\/a\.md\]\(bh-file:docs%2Fa\.md\)\./);
  assert.match(out, /`npm test`/);
  assert.doesNotMatch(out, /bh-file:https/);
  assert.match(out, /```\nsrc\/b\.ts\n```/);
  assert.match(out, /\[x\]\(y\/z\.md\)/);
  assert.deepEqual(fileTarget(`${FILE_LINK}${encodeURIComponent("src/a.ts:12:3")}`), { path: "src/a.ts", line: 12 });
  assert.equal(isPath("C:\\Users\\a\\b.txt"), true);
  assert.equal(isPath("README.md"), true);
  assert.equal(isPath("v1.2"), false);
});

test("linkFiles and linkTasks handle fences, unclosed delimiters, and large text without regex split", () => {
  const raw = "Check [note] and ``\n`a/b.js` and [ok](c/d.js) and t-20261209-abcd\n~~~\nsrc/x.js t-20261209-ffff\n~~~\n```\nsrc/unclosed.js";
  const linked = linkTasks(linkFiles(raw));
  assert.match(linked, /\[`a\/b\.js`\]\(bh-file:a%2Fb\.js\)/);
  assert.match(linked, /\[t-20261209-abcd\]\(bh-task:t-20261209-abcd\)/);
  assert.doesNotMatch(linked, /bh-file:c%2Fd\.js/);
  assert.doesNotMatch(linked, /bh-file:src%2Fx\.js/);
  assert.doesNotMatch(linked, /bh-task:t-20261209-ffff/);
  assert.doesNotMatch(linked, /bh-file:src%2Funclosed\.js/);

  const big = "[".repeat(5000) + " see src/a.js and t-20261209-abcd";
  assert.match(linkTasks(linkFiles(big)), /\[src\/a\.js\]\(bh-file:src%2Fa\.js\) and \[t-20261209-abcd\]\(bh-task:t-20261209-abcd\)/);

  const feedSrc = readFileSync(new URL("../mods/bot-herdr/feed.js", import.meta.url), "utf8");
  assert.doesNotMatch(feedSrc, /\.split\(\s*\//, "feed.js must avoid RegExp.prototype[Symbol.split] in QuickJS");
});
