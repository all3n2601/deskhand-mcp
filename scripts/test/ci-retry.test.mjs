// ci/retry.mjs: passes through a pass, retries a failure, reports a flake, and fails with the last exit code.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const retry = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "ci", "retry.mjs");
const run = (args, env = {}) => spawnSync(process.execPath, [retry, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
// a command that fails until it has been run `failures` times (the count lives in a file), then passes
function flaky(failures) {
  const dir = mkdtempSync(join(tmpdir(), "retry-test-"));
  const counter = join(dir, "n");
  const script = join(dir, "flaky.mjs");
  writeFileSync(script, `import {readFileSync,writeFileSync,existsSync} from "node:fs";
const f=${JSON.stringify(counter)}; const n=(existsSync(f)?Number(readFileSync(f,"utf8")):0)+1; writeFileSync(f,String(n));
process.exit(n>${failures}?0:3);`);
  return { script, counter, dir };
}

test("a command that passes runs once and says nothing about flakiness", () => {
  const f = flaky(0);
  const r = run(["3", process.execPath, f.script]);
  assert.equal(r.status, 0);
  assert.equal(readFileSync(f.counter, "utf8"), "1");
  assert.doesNotMatch(r.stdout + r.stderr, /flaky/);
});

test("a command that fails once and then passes passes, and the run is told it was flaky", () => {
  const f = flaky(1);
  const summary = join(f.dir, "summary.md");
  const r = run(["2", process.execPath, f.script], { GITHUB_STEP_SUMMARY: summary });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(f.counter, "utf8"), "2");
  assert.match(r.stdout, /::warning title=Flaky step::flaky: .* passed on attempt 2 of 2/);
  assert.match(readFileSync(summary, "utf8"), /passed on attempt 2 of 2/);
});

test("a command that fails every attempt fails with its last exit code and is not run more than asked", () => {
  const f = flaky(99);
  const r = run(["3", process.execPath, f.script]);
  assert.equal(r.status, 3);
  assert.equal(readFileSync(f.counter, "utf8"), "3");
});

test("a command that cannot be started fails", () => {
  const r = run(["2", "this-program-does-not-exist-deskhand"]);
  assert.notEqual(r.status, 0);
});

test("bad arguments are refused", () => {
  assert.equal(run([]).status, 2);
  assert.equal(run(["0", "x"]).status, 2);
  assert.equal(run(["two", "x"]).status, 2);
});
