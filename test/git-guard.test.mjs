// Git pre-push guard: blocks child and thread-lead pushes (including git -C and sh -c),
// allows bh ship (BH_SHIP_PUSH=1), Orchestrator (BH_ROLE=main), and normal user terminals,
// and chains any pre-existing user pre-push hook idempotently via pre-push.user.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "bh-git-guard-"));
after(() => {
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
});

const { PRE_PUSH_MARKER, installPrePushHook } = await import("../mods/bot-herdr/engine/lib/git-guard.mjs");

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(BH|HC)_/i.test(k)) delete env[k];
  }
  return { ...env, ...extra };
}

const git = (cwd, args, extraEnv = {}) => spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", ...args], {
  cwd,
  encoding: "utf8",
  env: cleanEnv(extraEnv),
  windowsHide: true,
});

function makeRepoWithRemote(label) {
  const base = mkdtempSync(join(tmp, `${label}-`));
  const remote = join(base, "remote.git");
  const repo = join(base, "repo");
  assert.equal(git(base, ["init", "--bare", "-q", remote]).status, 0);
  assert.equal(git(base, ["init", "-q", "-b", "main", repo]).status, 0);
  assert.equal(git(repo, ["remote", "add", "origin", remote]).status, 0);
  writeFileSync(join(repo, "file.txt"), "v1\n");
  assert.equal(git(repo, ["add", "-A"]).status, 0);
  assert.equal(git(repo, ["commit", "-q", "-m", "v1"]).status, 0);
  assert.equal(git(repo, ["push", "-q", "-u", "origin", "main"]).status, 0);
  return { base, remote, repo };
}

function commitChange(repo, name, content) {
  writeFileSync(join(repo, name), content);
  assert.equal(git(repo, ["add", "-A"]).status, 0);
  assert.equal(git(repo, ["commit", "-q", "-m", `update ${name}`]).status, 0);
  return git(repo, ["rev-parse", "HEAD"]).stdout.trim();
}

const remoteHead = (remote) => git(remote, ["rev-parse", "refs/heads/main"]).stdout.trim();

test("installPrePushHook refuses child and sub-lead pushes (direct, git -C, sh -c) while leaving remote unchanged", () => {
  const { base, remote, repo } = makeRepoWithRemote("refuse");
  const installed = installPrePushHook(repo);
  assert.equal(installed.ok, true);
  assert.equal(installed.skipped, false);
  assert.equal(installed.chained, false);
  assert.ok(readFileSync(installed.hookPath, "utf8").includes(PRE_PUSH_MARKER));

  const beforeSha = remoteHead(remote);
  commitChange(repo, "file.txt", "v2\n");

  // Direct git push as child
  const rChild = git(repo, ["push", "origin", "main"], { BH_AGENT: "dev-1", BH_ROLE: "child" });
  assert.notEqual(rChild.status, 0, "child git push must be refused");
  assert.match(rChild.stderr, /bot-herdr pre-push guard: git push is refused for agent dev-1 \(role=child\)/);
  assert.equal(remoteHead(remote), beforeSha);

  // Direct git push as sub-orchestrator lead
  const rSub = git(repo, ["push", "origin", "main"], { BH_AGENT: "sub-1", BH_ROLE: "sub" });
  assert.notEqual(rSub.status, 0, "sub-lead git push must be refused");
  assert.match(rSub.stderr, /bot-herdr pre-push guard: git push is refused for agent sub-1 \(role=sub\)/);
  assert.equal(remoteHead(remote), beforeSha);

  // git -C <dir> push
  const rGitC = git(base, ["-C", repo, "push", "origin", "main"], { BH_AGENT: "dev-1", BH_ROLE: "child" });
  assert.notEqual(rGitC.status, 0, "git -C push must be refused");
  assert.equal(remoteHead(remote), beforeSha);

  // sh -c "git push"
  const rShell = spawnSync("sh", ["-c", "git push origin main"], {
    cwd: repo,
    encoding: "utf8",
    env: cleanEnv({ BH_AGENT: "dev-1", BH_ROLE: "child" }),
  });
  assert.notEqual(rShell.status, 0, "sh -c git push must be refused");
  assert.equal(remoteHead(remote), beforeSha);
});

test("pre-push guard allows bh ship (BH_SHIP_PUSH=1), Orchestrator (BH_ROLE=main), and normal user terminals", () => {
  const { remote, repo } = makeRepoWithRemote("allow");
  assert.equal(installPrePushHook(repo).ok, true);

  // 1. bh ship (BH_SHIP_PUSH=1 even when BH_AGENT/BH_ROLE are set)
  const sha1 = commitChange(repo, "ship.txt", "shipped\n");
  const rShip = git(repo, ["push", "origin", "main"], { BH_AGENT: "dev-1", BH_ROLE: "child", BH_SHIP_PUSH: "1" });
  assert.equal(rShip.status, 0, rShip.stderr);
  assert.equal(remoteHead(remote), sha1);

  // 2. Orchestrator (BH_ROLE=main)
  const sha2 = commitChange(repo, "orch.txt", "orchestrator\n");
  const rMain = git(repo, ["push", "origin", "main"], { BH_AGENT: "Orchestrator", BH_ROLE: "main" });
  assert.equal(rMain.status, 0, rMain.stderr);
  assert.equal(remoteHead(remote), sha2);

  // 3. Normal user terminal (BH_AGENT unset)
  const sha3 = commitChange(repo, "user.txt", "user\n");
  const rUser = git(repo, ["push", "origin", "main"]);
  assert.equal(rUser.status, 0, rUser.stderr);
  assert.equal(remoteHead(remote), sha3);
});

test("installPrePushHook chains existing user pre-push hook to pre-push.user and stays idempotent", () => {
  const { base, remote, repo } = makeRepoWithRemote("chain");
  const hooksDir = join(repo, ".git", "hooks");
  const userLog = join(base, "user-hook.log");
  const rejectFlag = join(base, "reject");
  const origHook = join(hooksDir, "pre-push");
  const userScript = [
    "#!/bin/sh",
    `echo "ran:$1:$2" >> ${JSON.stringify(userLog)}`,
    `if [ -f ${JSON.stringify(rejectFlag)} ]; then echo "user hook rejected" >&2; exit 2; fi`,
    "exit 0",
    "",
  ].join("\n");
  writeFileSync(origHook, userScript, { mode: 0o755 });
  chmodSync(origHook, 0o755);

  const first = installPrePushHook(repo);
  assert.equal(first.ok, true);
  assert.equal(first.chained, true);
  const chainedPath = join(hooksDir, "pre-push.user");
  assert.equal(existsSync(chainedPath), true);
  assert.equal(readFileSync(chainedPath, "utf8"), userScript);

  // Repeated installs are idempotent and never clobber pre-push.user
  const second = installPrePushHook(repo);
  assert.equal(second.ok, true);
  assert.equal(second.chained, true);
  assert.equal(readFileSync(chainedPath, "utf8"), userScript);

  // Allowed push runs chained pre-push.user
  const sha1 = commitChange(repo, "chained.txt", "ok\n");
  const okPush = git(repo, ["push", "origin", "main"]);
  assert.equal(okPush.status, 0, okPush.stderr);
  assert.equal(remoteHead(remote), sha1);
  assert.match(readFileSync(userLog, "utf8"), /ran:origin:/);

  // Chained user hook can still reject a push
  writeFileSync(rejectFlag, "1");
  commitChange(repo, "rejected.txt", "no\n");
  const rejPush = git(repo, ["push", "origin", "main"]);
  assert.notEqual(rejPush.status, 0);
  assert.match(rejPush.stderr, /user hook rejected/);
  assert.equal(remoteHead(remote), sha1);
});

test("installPrePushHook skips non-git folders cleanly", () => {
  const nonGit = mkdtempSync(join(tmp, "non-git-"));
  const res = installPrePushHook(nonGit);
  assert.deepEqual(res, { ok: false, hookPath: null, chained: false, skipped: true });
});
