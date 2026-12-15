import { test } from "node:test";
import assert from "node:assert/strict";

const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));
const TH = await lib("lib/thread.mjs");

test("leadName derives a kebab-case name from the task title", () => {
  const title = { id: "t-20261215-tosz", title: "UI and UX refinement for bot-herdr" };
  assert.equal(TH.leadName(title), "ui-and-ux-refinement-for-lead");
  assert.equal(TH.leadName({ id: "t-1-x", title: "Supercalifragilisticexpialidocious-word" }), "supercalifragilisticexpiali-lead");
  assert.equal(TH.leadName({ id: "t-20261215-tosz", title: "!!!" }), "lead-tosz");
  assert.equal(TH.leadName({ id: "t-20261215-tosz", title: "!!!" }, ["lead-tosz"]), "lead-tosz-2");
  assert.equal(TH.leadName({ id: "t-20261215-tosz", title: "Fix login" }, ["fix-login-lead"]), "fix-login-tosz-lead");
  const cases = [
    [title, []],
    [{ id: "t-1-x", title: "Supercalifragilisticexpialidocious-word" }, []],
    [{ id: "t-20261215-tosz", title: "!!!" }, []],
    [{ id: "t-20261215-tosz", title: "!!!" }, ["lead-tosz"]],
    [{ id: "t-20261215-tosz", title: "Fix login" }, ["fix-login-lead"]],
  ];
  for (const [task, taken] of cases) {
    const name = TH.leadName(task, taken);
    assert.match(name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.ok(name.length <= 32, `${name} is ${name.length} chars`);
  }
});
