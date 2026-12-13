// Chaining git pre-push guard: blocks child and thread-lead agents from pushing to remotes while
// letting normal user terminals, the Orchestrator (BH_ROLE=main), and `bh ship` (BH_SHIP_PUSH=1)
// push cleanly, chaining any pre-existing pre-push hook moved to pre-push.user.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export const PRE_PUSH_MARKER = "# bot-herdr pre-push guard";

function runGit(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15000, windowsHide: true });
  if (r.status !== 0) throw new Error(String(r.stderr || r.error?.message || "git failed").trim());
  return String(r.stdout ?? "").trim();
}

function prePushScript() {
  return [
    "#!/bin/sh",
    PRE_PUSH_MARKER,
    'if [ -n "${BH_AGENT:-}" ] && [ "${BH_SHIP_PUSH:-}" != "1" ] && [ "${BH_ROLE:-}" != "main" ]; then',
    '  echo "bot-herdr pre-push guard: git push is refused for agent ${BH_AGENT} (role=${BH_ROLE:-unknown}). Only bh ship or the Orchestrator may push." >&2',
    "  exit 1",
    "fi",
    'if [ -x "$(dirname "$0")/pre-push.user" ]; then',
    '  exec "$(dirname "$0")/pre-push.user" "$@"',
    "fi",
    "exit 0",
    "",
  ].join("\n");
}

function resolveHooksDir(repoDir, git) {
  try {
    const raw = String(git(repoDir, ["rev-parse", "--git-path", "hooks"]) ?? "").trim();
    return raw ? (isAbsolute(raw) ? raw : resolve(repoDir, raw)) : null;
  } catch {
    return null;
  }
}

/**
 * Installs (or updates idempotently) the bot-herdr pre-push hook in `repoDir`'s git hooks folder,
 * preserving any existing user hook as `pre-push.user` and chaining to it on allowed pushes.
 */
export function installPrePushHook(repoDir, { git = runGit } = {}) {
  const hooksDir = resolveHooksDir(repoDir, git);
  if (!hooksDir) return { ok: false, hookPath: null, chained: false, skipped: true };
  mkdirSync(hooksDir, { recursive: true });
  const hookPath = join(hooksDir, "pre-push");
  const userHookPath = join(hooksDir, "pre-push.user");
  let chained = existsSync(userHookPath);
  if (existsSync(hookPath)) {
    const existing = readFileSync(hookPath, "utf8");
    if (!existing.includes(PRE_PUSH_MARKER)) {
      renameSync(hookPath, userHookPath);
      chained = true;
    }
  }
  writeFileSync(hookPath, prePushScript(), { mode: 0o755 });
  try {
    chmodSync(hookPath, 0o755);
  } catch { /* best-effort on platforms without POSIX mode bits */ }
  return { ok: true, hookPath, chained, skipped: false };
}
