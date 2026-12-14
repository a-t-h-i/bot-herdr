// Step 21 tests: `scripts.save` / `bh scripts save` smoke-tests candidate scripts
// on their declared `sample:` header args (or `--help` by default) before writing or archiving.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "bh-scripts-save-"));
const appHome = join(tmp, "app");
const xdg = join(tmp, "xdg");
process.env.BH_APP_HOME = appHome;
process.env.XDG_CONFIG_HOME = xdg;

const BH = fileURLToPath(new URL("../mods/bot-herdr/engine/bh.mjs", import.meta.url));
const S = await import(new URL("../mods/bot-herdr/engine/lib/scripts.mjs", import.meta.url));

after(() => {
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {}
});

function makeProject() {
  const dir = mkdtempSync(join(tmp, "proj-"));
  mkdirSync(dir, { recursive: true });
  return dir;
}

function runBh(args, cwd) {
  const env = { ...process.env, BH_APP_HOME: appHome, XDG_CONFIG_HOME: xdg };
  delete env.BH_AGENT;
  delete env.BH_ROLE;
  delete env.BH_THREAD;
  delete env.BH_TASK;
  delete env.BH_PARENT;
  delete env.BH_LEAD;
  delete env.HC_TERMINAL_ID;
  const r = spawnSync(process.execPath, [BH, ...args], { cwd, encoding: "utf8", timeout: 60000, env });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test("S.save and bh scripts save refuse scripts that crash, have syntax errors, or exit non-zero on --help", () => {
  const dir = makeProject();

  const throwsFile = join(dir, "draft-throw.mjs");
  writeFileSync(throwsFile, "// purpose: crashes at runtime\nthrow new Error('boom on help');\n");
  assert.throws(
    () => S.save(dir, throwsFile, "bad_throw"),
    /Script smoke test failed \(--help, exit 1\):.*boom on help.*Fix the script before saving\./s,
  );
  assert.equal(existsSync(join(dir, ".bot-herdr", "scripts", "bad_throw.mjs")), false);

  const syntaxFile = join(dir, "draft-syntax.mjs");
  writeFileSync(syntaxFile, "// purpose: broken syntax\nconst x = ;\n");
  const cliSyntax = runBh(["scripts", "save", syntaxFile, "--name", "bad_syntax"], dir);
  assert.equal(cliSyntax.code, 1);
  assert.match(cliSyntax.err, /Script smoke test failed \(--help, exit 1\):/);
  assert.match(cliSyntax.err, /Fix the script before saving\./);
  assert.equal(existsSync(join(dir, ".bot-herdr", "scripts", "bad_syntax.mjs")), false);

  const nonzeroFile = join(dir, "draft-nonzero.mjs");
  writeFileSync(nonzeroFile, "// purpose: exits non-zero\nconsole.error('bad flag');\nprocess.exitCode = 2;\n");
  const cliNonzero = runBh(["scripts", "save", nonzeroFile, "--name", "bad_exit"], dir);
  assert.equal(cliNonzero.code, 1);
  assert.match(cliNonzero.err, /Script smoke test failed \(--help, exit 2\):.*bad flag/s);
  assert.equal(existsSync(join(dir, ".bot-herdr", "scripts", "bad_exit.mjs")), false);
});

test("failed smoke test during overwrite leaves the existing saved script and archive untouched", () => {
  const dir = makeProject();
  const good = join(dir, "good.mjs");
  const goodSrc = "// purpose: working tool\n// usage: bh scripts run my_tool\nconsole.log('ok', process.argv.slice(2).join(' '));\n";
  writeFileSync(good, goodSrc);

  const saved = S.save(dir, good, "my_tool");
  assert.equal(existsSync(saved), true);
  assert.equal(readFileSync(saved, "utf8"), goodSrc);

  const broken = join(dir, "broken.mjs");
  writeFileSync(broken, "// purpose: broken replacement\nthrow new Error('regression');\n");
  assert.throws(() => S.save(dir, broken, "my_tool"), /Script smoke test failed.*regression/s);

  assert.equal(readFileSync(saved, "utf8"), goodSrc);
  assert.equal(existsSync(join(dir, ".bot-herdr", "scripts", "archive")), false);
});

test("S.save and bh scripts save succeed on a script without sample: that handles --help and exits 0", () => {
  const dir = makeProject();
  const seenFile = join(dir, "seen-help.json");
  const candidate = join(dir, "help-only.mjs");
  writeFileSync(
    candidate,
    [
      "// purpose: prints help and exits cleanly",
      "// usage: bh scripts run help_only [--help]",
      'import { writeFileSync } from "node:fs";',
      "const args = process.argv.slice(2);",
      "if (!args.includes('--help')) process.exitCode = 1;",
      `writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify(args));`,
      "",
    ].join("\n"),
  );

  const r = runBh(["scripts", "save", candidate, "--name", "help_only"], dir);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Saved .*help_only\.mjs/);
  assert.equal(existsSync(join(dir, ".bot-herdr", "scripts", "help_only.mjs")), true);
  assert.deepEqual(JSON.parse(readFileSync(seenFile, "utf8")), ["--help"]);
});

test("S.save and bh scripts save pass declared sample: args with quotes and fail if script rejects them", () => {
  const dir = makeProject();
  const argsOut = join(dir, "sample-args.json");
  const sampleOk = join(dir, "sample-ok.mjs");
  writeFileSync(
    sampleOk,
    [
      "// purpose: echoes ping message",
      "// usage: bh scripts run ping_tool --ping <msg>",
      '// sample: --ping "hello world"',
      'import { writeFileSync } from "node:fs";',
      "const args = process.argv.slice(2);",
      "if (args[0] !== '--ping' || args[1] !== 'hello world') throw new Error('unexpected args: ' + JSON.stringify(args));",
      `writeFileSync(${JSON.stringify(argsOut)}, JSON.stringify(args));`,
      "",
    ].join("\n"),
  );

  const cliOk = runBh(["scripts", "save", sampleOk, "--name", "ping_tool"], dir);
  assert.equal(cliOk.code, 0, cliOk.err);
  assert.equal(existsSync(join(dir, ".bot-herdr", "scripts", "ping_tool.mjs")), true);
  assert.deepEqual(JSON.parse(readFileSync(argsOut, "utf8")), ["--ping", "hello world"]);

  const singleQuoted = join(dir, "single-quoted.mjs");
  writeFileSync(
    singleQuoted,
    [
      "// purpose: checks single-quoted sample arg",
      "// sample: --tag 'two words' plain",
      "const args = process.argv.slice(2);",
      "if (args.length !== 3 || args[1] !== 'two words' || args[2] !== 'plain') process.exitCode = 1;",
      "",
    ].join("\n"),
  );
  const res = S.smokeTestScript(dir, singleQuoted, ".mjs", { sample: "--tag 'two words' plain" });
  assert.equal(res.ok, true);
  assert.deepEqual(res.args, ["--tag", "two words", "plain"]);

  const sampleReject = join(dir, "sample-reject.mjs");
  writeFileSync(
    sampleReject,
    [
      "// purpose: rejects its own sample args",
      "// sample: --bad-flag",
      "if (process.argv.slice(2).includes('--bad-flag')) {",
      "  console.error('unknown flag --bad-flag');",
      "  process.exitCode = 1;",
      "}",
      "",
    ].join("\n"),
  );
  assert.throws(
    () => S.save(dir, sampleReject, "reject_sample"),
    /Script smoke test failed \(--bad-flag, exit 1\):.*unknown flag --bad-flag/s,
  );
  assert.equal(existsSync(join(dir, ".bot-herdr", "scripts", "reject_sample.mjs")), false);
});

test("smokeTestScript rejects a script that exceeds timeoutMs", () => {
  const dir = makeProject();
  const slow = join(dir, "slow.mjs");
  writeFileSync(
    slow,
    [
      "// purpose: hangs past smoke timeout",
      "const stop = Date.now() + 3000;",
      "while (Date.now() < stop) {}",
      "",
    ].join("\n"),
  );

  assert.throws(
    () => S.smokeTestScript(dir, slow, ".mjs", { timeoutMs: 120 }),
    /Script smoke test failed \(--help, (?:signal \w+|exit 1)\):.*Fix the script before saving\./s,
  );
});
