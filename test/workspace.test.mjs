// Worktree module linking: thread and child worktrees link the main checkout's node_modules
// and unlink it before removal without deleting the main checkout's node_modules.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "bh-workspace-"));
const lib = (name) => import(new URL(`../mods/bot-herdr/engine/${name}`, import.meta.url));

const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });

function makeRepoWithModules() {
  const dir = mkdtempSync(join(tmp, "repo-"));
  assert.equal(git(dir, "init", "-q", "-b", "main").status, 0);
  writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
  writeFileSync(join(dir, "index.mjs"), "export const ok = true;\n");
  git(dir, "add", "-A");
  assert.equal(git(dir, "commit", "-q", "-m", "init").status, 0);
  mkdirSync(join(dir, "node_modules", "sample-pkg"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "sample-pkg", "index.js"), "module.exports = 42;\n");
  return dir;
}

test("createWorkspace (worktree) links main checkout's node_modules and keeps git status clean", async () => {
  const W = await lib("lib/workspace.mjs");
  const root = makeRepoWithModules();
  const ws = W.createWorkspace({ cwd: root, root, name: "feat-link", mode: "worktree" });
  assert.equal(typeof ws, "object", String(ws));
  const wtModules = join(ws.path, "node_modules");
  assert.ok(lstatSync(wtModules).isSymbolicLink(), "node_modules is symlinked into task worktree");
  assert.equal(realpathSync(wtModules), realpathSync(join(root, "node_modules")));
  assert.equal(readFileSync(join(wtModules, "sample-pkg", "index.js"), "utf8"), "module.exports = 42;\n");
  assert.equal(git(ws.path, "status", "--porcelain").stdout.trim(), "", "linked node_modules does not dirty git status");
});

test("createChildWorktree links node_modules and removeChildWorktree unlinks it without deleting main's", async () => {
  const W = await lib("lib/workspace.mjs");
  const root = makeRepoWithModules();
  const child = W.createChildWorktree({ task: { id: "t-link-1", git: null }, name: "dev-1", cwd: root, root });
  assert.equal(typeof child, "object", String(child));
  const childModules = join(child.path, "node_modules");
  assert.ok(lstatSync(childModules).isSymbolicLink(), "node_modules is symlinked into child worktree");
  assert.equal(realpathSync(childModules), realpathSync(join(root, "node_modules")));
  assert.equal(git(child.path, "status", "--porcelain").stdout.trim(), "", "child worktree stays clean with linked node_modules");

  const err = W.removeChildWorktree({ child, cwd: root });
  assert.equal(err, "");
  assert.equal(existsSync(child.path), false, "child worktree removed");
  assert.equal(existsSync(join(root, "node_modules", "sample-pkg", "index.js")), true, "main checkout node_modules preserved");
});

test("linkModules and unlinkModules handle missing paths and real directories safely", async () => {
  const W = await lib("lib/workspace.mjs");
  const emptyRoot = mkdtempSync(join(tmp, "empty-root-"));
  const target = mkdtempSync(join(tmp, "target-"));
  W.linkModules(emptyRoot, target);
  assert.equal(existsSync(join(target, "node_modules")), false);
  W.unlinkModules(target);
  mkdirSync(join(target, "node_modules"), { recursive: true });
  writeFileSync(join(target, "node_modules", "keep.txt"), "real dir");
  W.unlinkModules(target);
  assert.equal(existsSync(join(target, "node_modules", "keep.txt")), true, "unlinkModules never deletes a real node_modules directory");
});
