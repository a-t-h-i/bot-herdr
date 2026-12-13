// Where a task's work lives in git. Settings → How agents run → Git isolation: a new task gets a
// branch of its own (`branch`: created and checked out in the project folder), or a worktree of
// its own (`worktree`: a second checkout on that branch, which every agent of the task runs in,
// so tasks never trample each other's files), or neither (`off`). Both are named after the task.
// Every failure comes back as one readable line and the task simply runs without isolation: git
// being unusable never stops a task.
//
// Worktrees: <project>/.bot-herdr/worktrees/<branch>, kept out of `git add -A` by a local exclude.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { store } from "./core.mjs";
import { installPrePushHook } from "./git-guard.mjs";
import { checkWriteScope } from "./workorder.mjs";

export const ISOLATIONS = ["off", "branch", "worktree"];

/** Runs git; returns trimmed stdout, throws with git's own first line. `env` adds to the process environment. */
export function runGit(cwd, args, env) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 30000, windowsHide: true, env: env ? { ...process.env, ...env } : process.env });
  if (r.error?.code === "ENOENT") throw new Error("git is not installed");
  if (r.status !== 0) {
    const line = String(r.stderr || r.error?.message || "").split("\n").find((l) => l.trim())?.trim().replace(/^(fatal|error):\s*/i, "");
    throw new Error(line || "git failed");
  }
  return String(r.stdout ?? "").trim();
}

/** <project>/.bot-herdr/worktrees, through the store so a worktree made from inside one never nests. */
export const worktreesRoot = (root) => store(root, "worktrees");

/** A branch name git accepts, made from a task's title. */
export function branchName(name) {
  const cleaned = String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s~^:?*[\\]+/g, "-")
    .replace(/@\{/g, "-")
    .replace(/[^a-z0-9._/-]/g, "")
    .replace(/\.{2,}/g, ".")
    .replace(/\/{2,}/g, "/")
    .replace(/-{2,}/g, "-")
    .replace(/^[-./]+|[-./]+$/g, "")
    .replace(/\.lock$/, "")
    .slice(0, 60)
    .replace(/[-./]+$/g, "");
  return cleaned || "task";
}

/** The first of `name`, `name-2`, `name-3`… that no branch (local or remote) uses. */
function freeBranch(git, top, name) {
  const base = branchName(name);
  for (let n = 1; n < 100; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    let taken = "";
    try {
      taken = git(top, ["for-each-ref", "--count=1", "--format=%(refname)", `refs/heads/${candidate}`, `refs/remotes/*/${candidate}`]);
    } catch {
      taken = "";
    }
    if (!taken) return candidate;
  }
  throw new Error(`every branch name like ${base} is taken`);
}

function canon(p) {
  try {
    return (realpathSync.native || realpathSync)(resolve(p));
  } catch {
    return resolve(p);
  }
}

function addGitExclude(git, top, line, comment) {
  try {
    const file = resolve(top, git(top, ["rev-parse", "--git-path", "info/exclude"]));
    const current = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (current.split("\n").some((l) => l.trim() === line)) return;
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${current && !current.endsWith("\n") ? "\n" : ""}# ${comment}\n${line}\n`);
  } catch {
    // only a convenience: a read-only .git leaves exclusions untouched
  }
}

function excludeWorktrees(git, top, root) {
  try {
    const inside = relative(canon(top), canon(worktreesRoot(root)));
    if (!inside || inside.startsWith("..") || isAbsolute(inside)) return;
    addGitExclude(git, top, `/${inside.split(sep).join("/")}/`, "bot-herdr: one worktree per task");
  } catch {
    // only a convenience: a read-only .git leaves the worktrees showing as untracked
  }
}

/** Links the project's node_modules into a worktree so local tools resolve without reinstalling. */
export function linkModules(root, path) {
  const from = join(root, "node_modules");
  const to = join(path, "node_modules");
  if (!existsSync(from) || existsSync(to)) return;
  try {
    symlinkSync(from, to, "junction");
  } catch {
    return;
  }
  // A trailing-slash `node_modules/` in .gitignore does not ignore a symlink: exclude it locally.
  addGitExclude(runGit, path, "/node_modules", "bot-herdr: linked node_modules symlink");
}

/** Removes a symlinked node_modules before removing a worktree, leaving the main checkout untouched. */
export function unlinkModules(path) {
  if (!path) return;
  const link = join(path, "node_modules");
  try {
    if (lstatSync(link).isSymbolicLink()) unlinkSync(link);
  } catch {
    /* no link */
  }
}

const DATA_LINE = "/data/bot-herdr/";
const KNOWLEDGE_BLOCK = ["# bot-herdr runtime state (never commit)", DATA_LINE, "/.bot-herdr/*", "!/.bot-herdr/knowledge/", "/.bot-herdr/knowledge/*", "!/.bot-herdr/knowledge/*.md"];
const IGNORE_ALL_BLOCK = [".bot-herdr/"];
const HISTORY_LINES = [".bot-herdr", ".bot-herdr/", "/.bot-herdr", "/.bot-herdr/"];
const HISTORY_PATHS = [".bot-herdr/knowledge", ".gitignore"];
/** What a flip may commit: all of .bot-herdr, so untracking legacy runtime files is committed too. */
const HISTORY_SCOPE = [".bot-herdr", ".gitignore"];
const HISTORY_BLOCKS = {
  knowledge: { lines: KNOWLEDGE_BLOCK, strip: new Set([...KNOWLEDGE_BLOCK, ...HISTORY_LINES]) },
  // keeps the user's /data/bot-herdr/ rule: only the knowledge block re-adds it
  "ignore-all": { lines: IGNORE_ALL_BLOCK, strip: new Set([...KNOWLEDGE_BLOCK, ...HISTORY_LINES].filter((l) => l !== DATA_LINE)) },
};

/**
 * Writes the .gitignore's bot-herdr block for `mode` ("knowledge": only knowledge/*.md is tracked;
 * "ignore-all": all of .bot-herdr/ is ignored), dropping any earlier bot-herdr block or legacy
 * `.bot-herdr` rule and keeping every other rule; true when the file changed.
 */
function setHistoryBlock(file, mode) {
  const { lines, strip } = HISTORY_BLOCKS[mode];
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  const eol = current.includes("\r\n") ? "\r\n" : "\n";
  const rest = current.split(/\r?\n/).filter((l) => !strip.has(l.trim()));
  while (rest.length && !rest.at(-1).trim()) rest.pop();
  const gap = mode === "knowledge" && rest.length ? [""] : [];
  const next = [...rest, ...gap, ...lines, ""].join(eol);
  if (next === current) return false;
  writeFileSync(file, next);
  return true;
}

/** Seeds a temp index from HEAD; an empty one only while the repository has no commit. */
function seedIndex(git, top, scoped) {
  try {
    git(top, ["rev-parse", "-q", "--verify", "HEAD"]);
  } catch {
    scoped(["read-tree", "--empty"]);
    return;
  }
  scoped(["read-tree", "HEAD"]);
}

/** Commits the temp index, turning git's ref-lock race into something a user can act on. */
function commitIndex(scoped, message) {
  try {
    scoped(["commit", "-q", "-m", message]);
  } catch (e) {
    throw new Error(/cannot lock ref/.test(e.message) ? "another git commit was running; turn the setting off and on again" : e.message);
  }
}

/** Pushes the flip's commit; a failure stays one readable note. */
function pushHistory(git, top, committed) {
  try {
    git(top, ["push"]);
  } catch (e) {
    return { committed, pushed: false, note: `committed; push failed: ${e.message}` };
  }
  return { committed, pushed: true, note: "committed and pushed" };
}

/**
 * Commits only the repo-history paths, through an index seeded from HEAD, so the user's staged
 * work is neither committed nor disturbed; then pushes when the repository has a remote.
 */
function commitHistory(git, top, message, already, stage) {
  if (!HISTORY_PATHS.some((p) => existsSync(join(top, p)))) return { committed: null, pushed: false, note: already };
  const index = join(tmpdir(), `bh-history-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const scoped = (args) => git(top, args, { GIT_INDEX_FILE: index });
  try {
    seedIndex(git, top, scoped);
    stage(scoped);
    if (!scoped(["diff", "--cached", "--name-only", "--", ...HISTORY_SCOPE])) return { committed: null, pushed: false, note: already };
    commitIndex(scoped, message);
  } finally {
    rmSync(index, { force: true });
    rmSync(`${index}.lock`, { force: true });
  }
  git(top, ["reset", "-q", "--", ...HISTORY_SCOPE]);
  const committed = git(top, ["rev-parse", "HEAD"]);
  if (!git(top, ["remote"])) return { committed, pushed: false, note: "committed; no remote to push to" };
  return pushHistory(git, top, committed);
}

/** Whether HEAD holds any path under .bot-herdr (false while the repository has no commit). */
function headTracksHistory(git, top) {
  try {
    return Boolean(git(top, ["ls-tree", "-r", "--name-only", "HEAD", "--", ".bot-herdr"]));
  } catch {
    return false;
  }
}

function untrackHistory(git, top) {
  const ignore = join(top, ".gitignore");
  const changed = setHistoryBlock(ignore, "ignore-all");
  if (!changed && !headTracksHistory(git, top)) return { committed: null, pushed: false, note: "already excluded" };
  return commitHistory(git, top, "Keep bot-herdr's repo history out of git", "already excluded", (scoped) => {
    untrackIndexed(scoped);
    if (existsSync(ignore)) scoped(["add", "--", ".gitignore"]);
  });
}

/** Drops every .bot-herdr path from the (temp) index; the files stay on disk. */
function untrackIndexed(scoped) {
  if (scoped(["ls-files", "--", ".bot-herdr"])) scoped(["rm", "-r", "-q", "--cached", "--", ".bot-herdr"]);
}

/**
 * Tracks only `.bot-herdr/knowledge/*.md`: legacy runtime files leave the index, then a plain
 * `git add` (never -f) stages the knowledge folder through the .gitignore's knowledge block.
 */
function trackHistory(git, top) {
  const ignore = join(top, ".gitignore");
  const changed = setHistoryBlock(ignore, "knowledge");
  const knowledge = existsSync(join(top, ".bot-herdr", "knowledge"));
  if (!changed && !knowledge && !headTracksHistory(git, top)) return { committed: null, pushed: false, note: "nothing to track" };
  return commitHistory(git, top, "Track bot-herdr's repo history in git", "already tracked", (scoped) => {
    untrackIndexed(scoped);
    if (existsSync(ignore)) scoped(["add", "--", ".gitignore"]);
    if (knowledge) scoped(["add", "--", ".bot-herdr/knowledge/"]);
  });
}

/** Whether the real index holds an unresolved merge; a flip would commit it on a temp index. */
function mergeInProgress(git, top) {
  try {
    git(top, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
    return true;
  } catch {
    return Boolean(git(top, ["ls-files", "-u"]));
  }
}

/**
 * Settings → Repo history: keeps the project's `.bot-herdr/knowledge/*.md` in git (`on`) or all of
 * `.bot-herdr/` out of it (`off`),
 * with one commit, pushed when the repository has a remote. Never throws: a failure is one line.
 */
export function applyRepoHistory({ root, on, git = runGit }) {
  let top;
  try {
    top = git(root, ["rev-parse", "--show-toplevel"]);
  } catch {
    return { repo: false, on: Boolean(on), committed: null, pushed: false, note: "not a git repository", error: null };
  }
  if (mergeInProgress(git, top)) {
    return { repo: true, on: Boolean(on), committed: null, pushed: false, note: "", error: "finish the merge in progress first" };
  }
  try {
    return { repo: true, on: Boolean(on), ...(on ? trackHistory(git, top) : untrackHistory(git, top)), error: null };
  } catch (e) {
    return { repo: true, on: Boolean(on), committed: null, pushed: false, note: "", error: e.message };
  }
}

/**
 * Gives a task its branch (or worktree and branch). Returns { mode, branch, from?, base?, path? },
 * or one line saying why not; the task then runs without.
 */
export function createWorkspace({ cwd, root = cwd, name, mode, git = runGit }) {
  if (mode !== "branch" && mode !== "worktree") return "git isolation is off";
  let top;
  try {
    top = git(cwd, ["rev-parse", "--show-toplevel"]);
  } catch {
    return "this folder is not a git repository";
  }
  const safe = (args) => {
    try {
      return git(top, args);
    } catch {
      return "";
    }
  };
  const current = safe(["branch", "--show-current"]);
  const head = safe(["rev-parse", "--verify", "HEAD"]);
  let branch;
  try {
    branch = freeBranch(git, top, name);
    git(top, ["check-ref-format", "--branch", branch]);
  } catch (e) {
    return `no valid branch name for ${name}: ${e.message}`;
  }
  const from = current || (head ? `detached at ${head.slice(0, 7)}` : null);
  const base = { branch, ...(from ? { from } : {}), ...(head ? { base: head } : {}) };
  if (mode === "branch") {
    try {
      git(top, ["checkout", "-b", branch]);
    } catch (e) {
      return `could not create branch ${branch}: ${e.message}`;
    }
    try { installPrePushHook(top, { git }); } catch {}
    return { mode: "branch", ...base };
  }
  if (!head) return "a worktree needs at least one commit to start from; commit first, or use a branch";
  const path = join(worktreesRoot(root), branch);
  try {
    mkdirSync(dirname(path), { recursive: true });
    git(top, ["worktree", "add", "-b", branch, path, head]);
  } catch (e) {
    return `could not create a worktree for ${branch}: ${e.message}`;
  }
  excludeWorktrees(git, top, root);
  linkModules(root, path);
  try { installPrePushHook(path, { git }); } catch {}
  return { mode: "worktree", ...base, path };
}

/** The folder a task's agents run in: its worktree when it has one (and it is still there), else `cwd`. */
export function taskCwd(task, cwd) {
  const g = task?.git;
  return g?.mode === "worktree" && g.path && existsSync(g.path) ? g.path : cwd;
}

/** The child worktree of a task that `cwd` is (the child checking its own work), or null. */
export function childWorktree(task, cwd) {
  const here = canon(cwd).toLowerCase();
  return (task?.children ?? []).find((child) => child.path && existsSync(child.path) && canon(child.path).toLowerCase() === here) ?? null;
}

/**
 * One child's own checkout: a new worktree at `.bot-herdr/worktrees/<task>-<name>` on a branch
 * from the task's tree at its HEAD. Returns { path, branch, base }, or one line saying why not
 * (no git, no commit yet, the branch already taken); the child then works in the task's tree.
 */
export function createChildWorktree({ task, name, cwd, root = cwd, git = runGit }) {
  let top;
  let base;
  try {
    top = git(cwd, ["rev-parse", "--show-toplevel"]);
    base = git(top, ["rev-parse", "--verify", "HEAD"]);
  } catch {
    return "this project has no commit yet: the child works in the task's own tree";
  }
  const branch = branchName(`${task.git?.branch ?? `bh/${task.id}`}-${name}`);
  const path = join(worktreesRoot(root), `${task.id}-${name}`);
  try {
    mkdirSync(dirname(path), { recursive: true });
    git(top, ["worktree", "add", "-b", branch, path, base]);
  } catch (e) {
    return `could not create a worktree for ${name}: ${e.message}`;
  }
  excludeWorktrees(git, top, root);
  linkModules(root, path);
  try { installPrePushHook(path, { git }); } catch {}
  return { path, branch, base };
}

/** Removes a child's worktree and deletes its branch; a failure comes back as one line. */
export function removeChildWorktree({ child, cwd, git = runGit }) {
  try {
    if (child.path && existsSync(child.path)) {
      unlinkModules(child.path);
      git(cwd, ["worktree", "remove", "--force", child.path]);
    }
    git(cwd, ["branch", "-D", child.branch]);
    return "";
  } catch (e) {
    return e.message;
  }
}

const refSafe = (text) => String(text ?? "").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");

/**
 * Keeps a child's branch tip under `refs/bot-herdr/rollback/<task>-<name>` before its worktree and
 * branch are removed: a merge that turns out bad is always recoverable, even with no remote.
 * Returns { ref, sha }, or { error } when git refused (the removal still goes ahead).
 */
export function saveRollbackRef({ task, child, cwd, git = runGit }) {
  try {
    const sha = git(cwd, ["rev-parse", child.branch]);
    const ref = `refs/bot-herdr/rollback/${refSafe(task)}-${refSafe(child.name)}`;
    git(cwd, ["update-ref", ref, sha]);
    return { ref, sha };
  } catch (e) {
    return { error: e.message };
  }
}

/** `+1 −1` style numbers from `git diff --shortstat`. */
function statOf(text) {
  const m = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(String(text ?? ""));
  return { files: Number(m?.[1] ?? 0), added: Number(m?.[2] ?? 0), removed: Number(m?.[3] ?? 0) };
}

/**
 * Commits a child's work in its worktree, then stages it into the task's tree (`git merge
 * --squash`, uncommitted). Returns { stat } once staged; { refused } when the task's tree holds
 * changes to the same files, the merge conflicts, or the child changed files outside its
 * `writeScope` that `allowOutside` does not name (nothing in it changed); or { message } when
 * there was nothing to merge or git failed. The caller removes the worktree.
 */
export function mergeChild({ child, cwd, git = runGit, writeScope = null, allowOutside = [] }) {
  try {
    if (git(child.path, ["status", "--porcelain"])) {
      git(child.path, ["add", "-A"]);
      git(child.path, ["-c", "user.name=bot-herdr", "-c", "user.email=bot-herdr@localhost", "commit", "-q", "-m", `${child.name}: step ${child.step ?? "?"}`]);
    }
    const changed = git(child.path, ["diff", "--name-only", `${child.base}..${child.branch}`]).split("\n").filter(Boolean);
    if (!changed.length) return { message: `${child.name} has no changes to merge` };
    const scope = Array.isArray(writeScope) && writeScope.length ? checkWriteScope(changed, writeScope, allowOutside) : { ok: true };
    if (!scope.ok) return { refused: `${child.name} changed files outside its write_scope: ${scope.outside.join(", ")} (the lead may pass --allow-outside <file> for each one it accepts)` };
    // Changed in the task's tree already: tracked against HEAD (staged or not) and new files.
    const local = new Set([...git(cwd, ["diff", "--name-only", "HEAD"]).split("\n"), ...git(cwd, ["ls-files", "--others", "--exclude-standard"]).split("\n")].filter(Boolean));
    const clash = changed.filter((file) => local.has(file));
    if (clash.length) return { refused: `the task's tree has uncommitted changes to ${clash.join(", ")}` };
    try {
      git(cwd, ["merge-tree", "--write-tree", "HEAD", child.branch]);
    } catch (e) {
      return { refused: `merging ${child.branch} conflicts (${e.message})` };
    }
    const stat = statOf(git(child.path, ["diff", "--shortstat", `${child.base}..${child.branch}`]));
    git(cwd, ["merge", "--squash", child.branch]);
    return { stat };
  } catch (e) {
    return { message: `${child.name}: ${e.message}` };
  }
}

/** Why a task's worktree can't be used (it was removed), or "" when it is there or the task has none. */
export function missingWorktree(task) {
  const g = task?.git;
  if (g?.mode !== "worktree" || !g.path || existsSync(g.path)) return "";
  return `The worktree ${g.path} of branch ${g.branch} is gone. Restore it with: git worktree add "${g.path}" ${g.branch}`;
}

/** What the Orchestrator and every agent of the task are told about where its work lives. */
export function gitLine(g) {
  if (!g?.branch) return "";
  const from = g.from ? ` (from ${g.from})` : "";
  if (g.mode === "branch") return `Git: this task works on its own branch ${g.branch}${from}, checked out in the project folder. Commit there; never switch branches.`;
  return [
    `Git: this task works in its own worktree ${g.path} on branch ${g.branch}${from}. Every agent of the task runs there; bh spawn --task starts them there.`,
    `Look at the task's files under that folder (git -C "${g.path}" diff --stat), and never edit outside it.`,
    "Uncommitted changes in the main checkout are not in the worktree.",
  ].join(" ");
}
