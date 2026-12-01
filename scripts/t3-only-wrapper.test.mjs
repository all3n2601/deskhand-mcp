#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wrapper = path.join(root, "scripts", "t3-only-deskhand-mcp.sh");
const support = await mkdtemp(path.join(os.tmpdir(), "deskhand-t3-wrapper-test-"));
const fakeBin = path.join(support, "bin");
await mkdir(fakeBin);
const fakePs = path.join(fakeBin, "ps");
await writeFile(fakePs, `#!/bin/sh
case "$*" in
  *command=*) printf '%s\\n' "\${FAKE_PS_COMMAND:-ordinary-shell}" ;;
  *ppid=*) printf '1\\n' ;;
esac
`);
await chmod(fakePs, 0o755);

function launch(overrides = {}) {
  const env = {
    ...process.env,
    PATH: `${fakeBin}:/usr/bin:/bin`,
    COMPUTER_USE_SUPPORT_DIR: support,
    COMPUTER_USE_AGENT_CURSOR: "0",
    COMPUTER_USE_USE_INDICATOR: "0",
    COMPUTER_USE_BROWSER: "0",
    // The default lease keeps the broker for 15 minutes. This check needs the
    // old exit, which removes the socket about five seconds after the client leaves.
    COMPUTER_USE_SESSION_LEASE_SECS: "0",
    ...overrides,
  };
  delete env.T3CODE_THREAD_ID;
  delete env.T3CODE_CLI_PATH;
  Object.assign(env, overrides);
  return new Promise((resolve, reject) => {
    const child = spawn(wrapper, [], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdin.end();
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`wrapper did not exit: ${stderr}`));
    }, 5000);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stderr });
    });
  });
}

const rejected = await launch();
assert.equal(rejected.code, 78);
assert.equal(rejected.signal, null);
assert.match(rejected.stderr, /restricted to sessions launched by T3 Code/);

const byEnvironment = await launch({ T3CODE_THREAD_ID: "qualification" });
assert.deepEqual(byEnvironment, { code: 0, signal: null, stderr: "" });

const byAncestor = await launch({
  FAKE_PS_COMMAND: "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)",
});
assert.deepEqual(byAncestor, { code: 0, signal: null, stderr: "" });

const socket = path.join(support, "broker.sock");
for (let tick = 0; tick < 100; tick++) {
  try {
    await stat(socket);
  } catch {
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
}
await assert.rejects(stat(socket), "the wrapper's idle broker removes its socket");
await rm(support, { recursive: true, force: true });
console.log("T3-only wrapper tests passed: outside rejection, environment and ancestor acceptance");
