// install.mjs after the redesign: the herdr-app binary lookup (env override, PATH, ~/.local/bin)
// and the non-destructive layout migration that keeps a pre-redesign layout beside the new one.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const tmp = mkdtempSync(join(tmpdir(), "bh-install-foundation-"));
after(() => {
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {}
});

const { shouldMigrateRedesignLayout, resolveHerdrAppBin } = await import(new URL("../install.mjs", import.meta.url));
const redesignedLayout = JSON.stringify({ id: "root", type: "stack", children: [{ id: "pages", type: "stack", children: [{ id: "home" }, { id: "chat" }] }] }, null, 2);
const preRedesignLayout = JSON.stringify({ id: "root", type: "stack", children: [{ id: "pages", type: "stack", children: [] }] }, null, 2);

test("shouldMigrateRedesignLayout migrates only a layout from before the home page", () => {
  assert.equal(shouldMigrateRedesignLayout(redesignedLayout, preRedesignLayout), true);
  assert.equal(shouldMigrateRedesignLayout(preRedesignLayout, preRedesignLayout), false);
  assert.equal(shouldMigrateRedesignLayout(redesignedLayout, redesignedLayout), false);
  assert.equal(shouldMigrateRedesignLayout("", redesignedLayout), false);
});

test("resolveHerdrAppBin prefers HERDR_APP_BIN", () => {
  const before = process.env.HERDR_APP_BIN;
  const fake = join(tmp, "herdr-app-from-env");
  writeFileSync(fake, "");
  try {
    process.env.HERDR_APP_BIN = fake;
    assert.equal(resolveHerdrAppBin(), fake);
    process.env.HERDR_APP_BIN = "";
    // No override: a real binary on PATH or in ~/.local/bin, else the bare name for the hint.
    assert.ok(resolveHerdrAppBin().includes("herdr-app"));
  } finally {
    if (before === undefined) delete process.env.HERDR_APP_BIN;
    else process.env.HERDR_APP_BIN = before;
  }
});

test("resolveHerdrAppBin finds herdr-app in ~/.local/bin when PATH has it nowhere", () => {
  const before = { PATH: process.env.PATH, HOME: process.env.HOME, HERDR_APP_BIN: process.env.HERDR_APP_BIN };
  const home = join(tmp, "home");
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  writeFileSync(join(home, ".local", "bin", "herdr-app"), "");
  try {
    delete process.env.HERDR_APP_BIN;
    process.env.PATH = join(tmp, "empty-path");
    process.env.HOME = home;
    assert.equal(resolveHerdrAppBin(), join(home, ".local", "bin", "herdr-app"));
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

// ── The redesign's layout migration (migrateLayout, backupLayout) ──────────────────────────

const { migrateLayout, backupLayout, layoutBackupPath, installLayout } = await import(new URL("../install.mjs", import.meta.url));
const shippedLayout = join(ROOT, "layouts", "bot-herdr.json");

/** The eleven-destination layout a user has installed today, with their own sizes and theme. */
const oldLayout = {
  id: "root",
  type: "row",
  theme: { light: "bot-herdr-light", dark: "bot-herdr-dark" },
  toast: "bot-herdr",
  terminal_padding: [10, 10],
  children: [
    {
      id: "sidebar", type: "column", size: { px: 300 },
      children: [{ id: "spaces", type: "block", size: { weight: 2 } }, { id: "agents", type: "block", size: { weight: 1 } }],
    },
    {
      id: "work", type: "column",
      children: [
        { id: "topbar", type: "row", size: { px: 44 }, children: [{ id: "switch", type: "block", size: { px: 800 } }, { id: "tabs", type: "block" }] },
        {
          id: "work-body", type: "row",
          children: [
            {
              id: "pages", type: "stack", active: "metrics",
              children: ["chat", "tasks", "plans", "issues", "knowledge", "learning", "metrics", "settings", "my-own-tool"].map((id) => ({ id, type: "block" })),
            },
            { id: "panel", type: "column", size: { px: 420 }, hidden: true, children: [] },
          ],
        },
        { id: "status", type: "block", size: { px: 30 } },
      ],
    },
  ],
};

/** The redesign's layout: Chat, Tasks, Plans, Goals, Library and Settings, with Usage inside Settings. */
const PAGES = ["chat", "tasks", "plans", "goals", "library", "settings"];
const newLayout = {
  id: "root",
  type: "row",
  theme: { light: "graphite-light", dark: "graphite" },
  children: [
    {
      id: "sidebar", type: "column", size: { px: 268 },
      children: [{ id: "spaces", type: "block", size: { weight: 1 } }, { id: "agents", type: "block", size: { weight: 1 } }],
    },
    {
      id: "work", type: "column",
      children: [
        { id: "topbar", type: "row", size: { px: 42 }, children: [{ id: "switch", type: "block", size: { px: 760 } }] },
        {
          id: "work-body", type: "row",
          children: [
            {
              id: "pages", type: "stack", active: "chat",
              children: PAGES.map((id) => ({ id, type: "block", content: { mod: "bot-herdr", props: { view: id } } })),
            },
            { id: "panel", type: "column", size: { px: 368 }, hidden: true, children: [] },
          ],
        },
        { id: "status", type: "block", size: { px: 28 } },
      ],
    },
  ],
};

const findNode = (node, id) => (node?.id === id ? node : (node?.children ?? []).map((child) => findNode(child, id)).find(Boolean) ?? null);
const pageIds = (layout) => findNode(layout, "pages").children.map((child) => child.id);

test("migrateLayout: the eleven destinations become the redesign's six, and a page of the user's own stays", () => {
  const migrated = migrateLayout(oldLayout, newLayout);
  assert.deepEqual(pageIds(migrated), [...PAGES, "my-own-tool"]);
  for (const gone of ["issues", "knowledge", "learning", "metrics"]) {
    assert.ok(!pageIds(migrated).includes(gone), `${gone} is replaced by the redesign's pages`);
  }
  assert.equal(findNode(migrated, "tabs"), null, "the redesign's own top bar is what ships");
});

test("migrateLayout: the user's window choices are carried, not the redesign's defaults", () => {
  const migrated = migrateLayout(oldLayout, newLayout);
  assert.deepEqual(findNode(migrated, "sidebar").size, { px: 300 });
  assert.deepEqual(findNode(migrated, "spaces").size, { weight: 2 });
  assert.deepEqual(findNode(migrated, "topbar").size, { px: 44 });
  assert.deepEqual(findNode(migrated, "switch").size, findNode(newLayout, "switch").size, "the bar's only child fills it; an old width is not carried");
  assert.deepEqual(findNode(migrated, "panel").size, { px: 420 });
  assert.deepEqual(findNode(migrated, "status").size, { px: 30 });
  assert.deepEqual(migrated.theme, { light: "bot-herdr-light", dark: "bot-herdr-dark" });
  assert.deepEqual(migrated.terminal_padding, [10, 10]);
  assert.equal(migrated.toast, "bot-herdr");
});

test("migrateLayout: the page the user was on is kept (or where it moved) when the redesign has it, else the chat", () => {
  assert.equal(findNode(migrateLayout(oldLayout, newLayout), "pages").active, "chat", "the old page (metrics) is gone, so the chat opens");
  const on = (page) => {
    const layout = JSON.parse(JSON.stringify(oldLayout));
    findNode(layout, "pages").active = page;
    return findNode(migrateLayout(layout, newLayout), "pages").active;
  };
  assert.equal(on("home"), "chat");
  assert.equal(on("threads"), "chat");
  assert.equal(on("agents"), "tasks");
  assert.equal(on("library"), "library");
});

test("migrateLayout: the first redesign's Home, Threads and Agents pages go, a page of the user's own stays", () => {
  const firstRedesign = JSON.parse(JSON.stringify(newLayout));
  const pages = findNode(firstRedesign, "pages");
  pages.children = ["home", "threads", "agents", "library", "settings", "my-own-tool"].map((id) => ({ id, type: "block" }));
  pages.active = "agents";
  const migrated = migrateLayout(firstRedesign, newLayout);
  assert.deepEqual(pageIds(migrated), [...PAGES, "my-own-tool"]);
  assert.equal(findNode(migrated, "pages").active, "tasks");
});

test("migrateLayout: idempotent, pure, and calm about a layout it cannot read", () => {
  const before = JSON.stringify(oldLayout);
  const migrated = migrateLayout(oldLayout, JSON.stringify(newLayout));
  assert.equal(JSON.stringify(oldLayout), before, "the old layout is never changed");
  assert.deepEqual(migrateLayout(migrated, newLayout), migrated, "a second migration changes nothing");
  assert.equal(migrateLayout(oldLayout, "{ not json"), null, "an unreadable target is the caller's to keep");
  assert.deepEqual(migrateLayout("{ not json", newLayout), newLayout, "an unreadable old layout just gets the new one");
  assert.deepEqual(pageIds(migrateLayout(null, newLayout)), PAGES);
});

test("backupLayout keeps the layout beside itself with a timestamp, never twice under one name", () => {
  const file = join(tmp, "layouts", "bot-herdr.json");
  mkdirSync(join(tmp, "layouts"), { recursive: true });
  writeFileSync(file, JSON.stringify(oldLayout));
  const at = new Date("2026-11-22T00:15:30.123Z");
  assert.equal(layoutBackupPath(file, at), `${file}.20261122T001530Z.bak`);
  const first = backupLayout(file, { at });
  assert.equal(first, `${file}.20261122T001530Z.bak`);
  assert.equal(readFileSync(first, "utf8"), readFileSync(file, "utf8"));
  const second = backupLayout(file, { at });
  assert.equal(second, `${file}.20261122T001530Z-2.bak`);
  assert.ok(existsSync(second));
  assert.equal(backupLayout(join(tmp, "layouts", "none.json"), { at }), "");
});

// ── Shipping the layout: installLayout over an installed file ────────────────────────────────

test("the shipped layout's pages are Chat, Tasks, Plans, Goals, Library and Settings, opening on the chat", () => {
  const shipped = JSON.parse(readFileSync(shippedLayout, "utf8"));
  assert.deepEqual(pageIds(shipped), PAGES);
  assert.equal(findNode(shipped, "pages").active, "chat");
  for (const page of findNode(shipped, "pages").children) assert.deepEqual(page.content, { mod: "bot-herdr", props: { view: page.id } });
  assert.deepEqual(findNode(shipped, "stage").children.map((c) => c.id), ["pages", "terminals"]);
  assert.equal(shouldMigrateRedesignLayout(readFileSync(shippedLayout, "utf8"), preRedesignLayout), false, "the shipped layout has no Home page");
});

test("installLayout: an installed layout (with metrics) becomes the shipped one, backed up", () => {
  const dir = mkdtempSync(join(tmp, "install-layout-"));
  const file = join(dir, "layouts", "bot-herdr.json");
  mkdirSync(dirname(file), { recursive: true });
  const installed = JSON.stringify(oldLayout, null, 2);
  writeFileSync(file, installed);

  const at = new Date("2026-11-22T00:15:30.123Z");
  const first = installLayout({ file, target: shippedLayout, at });
  assert.equal(first.action, "migrated");
  assert.equal(first.backup, `${file}.20261122T001530Z.bak`, "the layout it replaced is kept beside it");
  assert.equal(readFileSync(first.backup, "utf8"), installed, "the backup is the file as it was");

  const written = JSON.parse(readFileSync(file, "utf8"));
  const shipped = JSON.parse(readFileSync(shippedLayout, "utf8"));
  assert.deepEqual(pageIds(written), [...PAGES, "my-own-tool"], "the six destinations, plus a page of the user's own");
  assert.equal(findNode(written, "pages").active, "chat", "the old page (metrics) is gone, so the shipped page (the chat) opens");
  assert.ok(findNode(written, "nav"), "the sidebar is bot-herdr's own");
  assert.deepEqual(findNode(written, "sidebar").children.map((c) => c.id), ["brand", "nav", "sidebar-agents", "nav-foot"]);
  assert.deepEqual(findNode(written, "sidebar-agents").content, { mod: "agents" });
  assert.deepEqual(findNode(written, "nav-foot").content.props, { view: "sidebar", part: "foot" });
  assert.equal(findNode(written, "tabs"), null, "the top-bar tabs strip does not come back");
  assert.deepEqual(findNode(written, "stage").children.map((c) => c.id), ["pages", "terminals"]);
  assert.equal(findNode(written, "switch").window_drag, shipped.children[1].children[0].children[0].window_drag);
  assert.deepEqual(findNode(written, "sidebar").size, { px: 300 }, "the person's own rail width is kept");
  assert.deepEqual(written.theme, { light: "bot-herdr-light", dark: "bot-herdr-dark" }, "and their theme");

  const again = installLayout({ file, target: shippedLayout, at: new Date("2026-11-22T01:00:00.000Z") });
  assert.equal(again.action, "kept", "a repeat install writes nothing");
  assert.equal(again.backup, "", "and makes no second backup");
  assert.equal(readFileSync(file, "utf8"), JSON.stringify(written, null, 2) + "\n");

  assert.equal(installLayout({ file: join(dir, "fresh", "bot-herdr.json"), target: shippedLayout }).action, "created", "no installed layout: written as it ships");
  assert.equal(installLayout({ file, target: join(dir, "missing.json") }).action, "kept", "an unreadable shipped layout keeps the installed one");
  assert.equal(installLayout({ file, target: shippedLayout, force: true }).action, "replaced", "--force replaces the structure, still backing up");
  rmSync(dir, { recursive: true, force: true });
});

test("installLayout: an installed layout without Plans gains it and keeps the user's settings", () => {
  const dir = mkdtempSync(join(tmp, "install-plans-"));
  const file = join(dir, "layouts", "bot-herdr.json");
  mkdirSync(dirname(file), { recursive: true });
  const installed = JSON.parse(readFileSync(shippedLayout, "utf8"));
  installed.theme = { light: "my-light", dark: "my-dark" };
  findNode(installed, "sidebar").size = { px: 320 };
  const pages = findNode(installed, "pages");
  pages.children = pages.children.filter((c) => c.id !== "plans");
  pages.children.push({ id: "my-own-tool", type: "block" });
  writeFileSync(file, JSON.stringify(installed, null, 2) + "\n");

  const res = installLayout({ file, target: shippedLayout });
  assert.equal(res.action, "migrated");
  const written = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(pageIds(written), [...PAGES, "my-own-tool"], "the missing Plans page is added between Tasks and Goals");
  assert.deepEqual(findNode(written, "pages").children.find((c) => c.id === "plans").content, { mod: "bot-herdr", props: { view: "plans" } });
  assert.deepEqual(findNode(written, "sidebar").size, { px: 320 }, "the person's rail width is kept");
  assert.deepEqual(written.theme, { light: "my-light", dark: "my-dark" }, "and their theme");
  assert.ok(!pageIds(JSON.parse(readFileSync(res.backup, "utf8"))).includes("plans"), "the backup is the layout without Plans");
  assert.equal(installLayout({ file, target: shippedLayout }).action, "kept", "a repeat install writes nothing");
  rmSync(dir, { recursive: true, force: true });
});

test("an older copy never installs over a newer one unless asked", async () => {
  const { olderThanInstalled, sourceStamp } = await import("../install.mjs");
  const newer = { commit: "bbbbbbbbbb", time: 2000 };
  const old = { commit: "aaaaaaaaaa", time: 1000 };
  assert.match(olderThanInstalled(old, newer), /older than the installed bot-herdr/);
  assert.equal(olderThanInstalled(newer, old), "");
  assert.equal(olderThanInstalled(old, null), "", "a first install, or one from before stamps, goes ahead");
  assert.equal(olderThanInstalled(null, newer), "", "a copy outside git goes ahead");
  assert.equal(olderThanInstalled(newer, newer), "");
  assert.deepEqual(sourceStamp(".", () => ({ status: 0, stdout: "abc123 1700000000\n" })), { commit: "abc123", time: 1700000000 });
  assert.equal(sourceStamp(".", () => ({ status: 128, stdout: "" })), null);
});

test("syncModDir updates files in place, prunes stale ones, and keeps runtime paths", async () => {
  const { syncModDir, STAMP } = await import("../install.mjs");
  const src = join(tmp, "sync-src");
  const dest = join(tmp, "sync-dest");
  mkdirSync(join(src, "engine"), { recursive: true });
  writeFileSync(join(src, "main.js"), "new-main");
  writeFileSync(join(src, "engine", "bh.mjs"), "new-bh");
  mkdirSync(join(dest, "engine", "bin"), { recursive: true });
  mkdirSync(join(dest, "obsolete-dir"), { recursive: true });
  writeFileSync(join(dest, "main.js"), "old-main");
  writeFileSync(join(dest, "stale.js"), "gone");
  writeFileSync(join(dest, "obsolete-dir", "x.js"), "gone");
  writeFileSync(join(dest, STAMP), "{}");
  writeFileSync(join(dest, "engine", "bin", "rg.exe"), "bin");

  syncModDir(src, dest);
  assert.equal(readFileSync(join(dest, "main.js"), "utf8"), "new-main");
  assert.equal(readFileSync(join(dest, "engine", "bh.mjs"), "utf8"), "new-bh");
  assert.equal(existsSync(join(dest, "stale.js")), false);
  assert.equal(existsSync(join(dest, "obsolete-dir")), false);
  assert.equal(existsSync(join(dest, STAMP)), true);
  assert.equal(existsSync(join(dest, "engine", "bin", "rg.exe")), true);
});

// ── Post-install headless smoke test and automatic rollback ──────────────────────────────

const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", ...args], { cwd, encoding: "utf8", windowsHide: true });
const gitOut = (cwd, ...args) => String(git(cwd, ...args).stdout ?? "").trim();

test("runInstall runs real headless smoke check against temp app home and passes", async () => {
  const { runInstall, STAMP } = await import("../install.mjs");
  const tmpApp = mkdtempSync(join(tmp, "smoke-pass-app-"));
  const res = await runInstall(["--skip-tools", "--allow-older"], {
    appHome: tmpApp,
    checkMod: () => ({ status: 0 }),
    installPrePushHook: () => ({ ok: true, skipped: true }),
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.smoke.ok, true, res.smoke.error);
  assert.deepEqual(res.smoke.checks.map((c) => c.name), ["headless-check-and-report", "claude-launch-hardening", "landing-gate-reprompt"]);
  for (const c of res.smoke.checks) assert.equal(c.ok, true, `${c.name}: ${c.detail}`);
  assert.equal(existsSync(join(tmpApp, "mods", "bot-herdr", STAMP)), true);
});

test("runInstall automatically rolls back from refs/bot-herdr/install-rollback when engine is broken", async () => {
  const { runInstall, readStamp } = await import("../install.mjs");
  const { INSTALL_ROLLBACK_REF, runInstallSmoke } = await import("../mods/bot-herdr/engine/lib/install-smoke.mjs");
  const tmpRepo = mkdtempSync(join(tmp, "smoke-rollback-repo-"));
  const tmpApp = mkdtempSync(join(tmp, "smoke-rollback-app-"));

  git(tmpRepo, "init", "-q", "-b", "main");
  for (const item of ["mods/bot-herdr", "themes", "layouts", "keys.json", "programs.json"]) {
    cpSync(join(ROOT, item), join(tmpRepo, item), { recursive: true });
  }
  git(tmpRepo, "add", "-A");
  assert.equal(git(tmpRepo, "commit", "-q", "-m", "good engine").status, 0);
  const goodSha = gitOut(tmpRepo, "rev-parse", "HEAD");

  const first = await runInstall(["--skip-tools"], {
    repoDir: tmpRepo,
    appHome: tmpApp,
    checkMod: () => ({ status: 0 }),
  });
  assert.equal(first.ok, true, first.error);

  const bhPath = join(tmpRepo, "mods", "bot-herdr", "engine", "bh.mjs");
  writeFileSync(bhPath, 'throw new Error("deliberately broken engine");\n');
  git(tmpRepo, "add", "-A");
  assert.equal(git(tmpRepo, "commit", "-q", "-m", "broken engine").status, 0);

  const res = await runInstall(["--skip-tools", "--allow-older"], {
    repoDir: tmpRepo,
    appHome: tmpApp,
    checkMod: () => ({ status: 0 }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, true);
  assert.equal(gitOut(tmpRepo, "rev-parse", INSTALL_ROLLBACK_REF), goodSha);

  const installedMod = join(tmpApp, "mods", "bot-herdr");
  assert.equal(readStamp(installedMod)?.commit, goodSha);
  const installedBhText = readFileSync(join(installedMod, "engine", "bh.mjs"), "utf8");
  assert.equal(installedBhText.includes("deliberately broken engine"), false);
  assert.equal(runInstallSmoke({ modDir: installedMod }).ok, true);
});

test("runInstall honors BH_APP_HOME when HERDR_APP_HOME is unset and never touches $HOME/.config/herdr-app", async () => {
  const { runInstall, STAMP } = await import("../install.mjs");
  const fakeHome = mkdtempSync(join(tmp, "bh-app-only-home-"));
  const fakeHerdr = join(fakeHome, ".config", "herdr-app");
  mkdirSync(fakeHerdr, { recursive: true });
  const bhApp = mkdtempSync(join(tmp, "bh-app-only-target-"));
  const saved = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    HERDR_APP_HOME: process.env.HERDR_APP_HOME,
    BH_APP_HOME: process.env.BH_APP_HOME,
  };
  try {
    process.env.HOME = fakeHome;
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.HERDR_APP_HOME;
    process.env.BH_APP_HOME = bhApp;
    const res = await runInstall(["--skip-tools", "--allow-older", "--no-smoke"], {
      checkMod: () => ({ status: 0 }),
      installPrePushHook: () => ({ ok: true, skipped: true }),
    });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.mod, join(bhApp, "mods", "bot-herdr"));
    assert.equal(existsSync(join(bhApp, "mods", "bot-herdr", STAMP)), true);
    assert.equal(existsSync(join(fakeHerdr, "mods")), false);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("restoreFromRollbackRef removes stale .installed.json when fallback backup had no stamp", async () => {
  const { syncModDir, STAMP, readStamp } = await import("../install.mjs");
  const { restoreFromRollbackRef } = await import("../mods/bot-herdr/engine/lib/install-smoke.mjs");
  const fallbackDir = mkdtempSync(join(tmp, "prestamp-fallback-"));
  const modDir = mkdtempSync(join(tmp, "prestamp-mod-"));
  mkdirSync(join(fallbackDir, "engine"), { recursive: true });
  writeFileSync(join(fallbackDir, "engine", "bh.mjs"), "// pre-stamp good engine\n");
  mkdirSync(join(modDir, "engine"), { recursive: true });
  writeFileSync(join(modDir, "engine", "bh.mjs"), "// broken new engine\n");
  writeFileSync(join(modDir, STAMP), JSON.stringify({ commit: "deadbeef", time: 123 }) + "\n");

  const res = restoreFromRollbackRef({ repoDir: null, rollbackRef: "", modDir, fallbackDir, syncModDir });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.restoredFrom, "pre-install backup");
  assert.equal(res.commit, null);
  assert.equal(readFileSync(join(modDir, "engine", "bh.mjs"), "utf8"), "// pre-stamp good engine\n");
  assert.equal(existsSync(join(modDir, STAMP)), false);
  assert.equal(readStamp(modDir), null);
});

test("runInstall fails, skips smoke, and rolls back when checkMod is killed by signal", async () => {
  const { runInstall, STAMP } = await import("../install.mjs");
  const tmpApp = mkdtempSync(join(tmp, "sigkill-app-"));
  const modDir = join(tmpApp, "mods", "bot-herdr");
  mkdirSync(join(modDir, "engine"), { recursive: true });
  writeFileSync(join(modDir, "engine", "bh.mjs"), "// previous good engine\n");

  let smokeCalled = false;
  const res = await runInstall(["--skip-tools", "--allow-older"], {
    appHome: tmpApp,
    checkMod: () => ({ status: null, signal: "SIGKILL" }),
    runSmoke: () => {
      smokeCalled = true;
      return { ok: true, checks: [] };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(smokeCalled, false);
  assert.match(res.error, /signal SIGKILL/);
  assert.equal(res.rolledBack, true);
  assert.equal(readFileSync(join(modDir, "engine", "bh.mjs"), "utf8"), "// previous good engine\n");
  assert.equal(existsSync(join(modDir, STAMP)), false);
});
