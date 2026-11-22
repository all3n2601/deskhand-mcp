#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const binary = process.argv[2];
if (!binary) {
  console.error("usage: node scripts/broker.test.mjs <server binary>");
  process.exit(2);
}

const support = await mkdtemp(path.join(os.tmpdir(), "deskhand-broker-test-"));
const socket = path.join(support, "broker.sock");
const environment = {
  ...process.env,
  COMPUTER_USE_SUPPORT_DIR: support,
  COMPUTER_USE_AGENT_CURSOR: "0",
  COMPUTER_USE_USE_INDICATOR: "0",
  COMPUTER_USE_BROWSER: "0",
};

function adapter() {
  const child = spawn(binary, ["broker-adapter"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: environment,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const pending = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    pending.get(JSON.stringify(message.id))?.(message);
    pending.delete(JSON.stringify(message.id));
  });
  const request = (id, method, params = {}) => new Promise((resolve) => {
    pending.set(JSON.stringify(id), resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  const notify = (method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  };
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal, stderr })));
  return { child, request, notify, exited };
}

function processTable() {
  return new Promise((resolve, reject) => {
    execFile("ps", ["-axo", "pid=,ppid=,command="], (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout.split("\n").flatMap((line) => {
        const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
        return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] }] : [];
      }));
    });
  });
}

async function waitForProcess(predicate, description) {
  for (let tick = 0; tick < 100; tick++) {
    const match = (await processTable()).find(predicate);
    if (match) return match;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`timed out waiting for ${description}`);
}

const one = adapter();
const two = adapter();
console.error("broker test: adapters launched");
const initialize = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "broker-test", version: "0" },
};
const [firstInit, secondInit] = await Promise.all([
  one.request(1, "initialize", initialize),
  two.request(1, "initialize", initialize),
]);
console.error("broker test: both initialized");
assert.equal(firstInit.result.serverInfo.title, "Deskhand");
assert.equal(secondInit.result.serverInfo.title, "Deskhand");

const [firstWait, secondWait] = await Promise.all([
  one.request("same-id", "tools/call", { name: "wait", arguments: { seconds: 0.01 } }),
  two.request("same-id", "tools/call", { name: "wait", arguments: { seconds: 0.01 } }),
]);
console.error("broker test: colliding request ids routed");
assert.equal(firstWait.result.isError, false);
assert.equal(secondWait.result.isError, false);

const daemon = await waitForProcess(
  (process) => [one.child.pid, two.child.pid].includes(process.ppid)
    && process.command.includes("broker-daemon"),
  "the per-user broker daemon",
);
const originalWorker = await waitForProcess(
  (process) => process.ppid === daemon.pid && process.command.includes("broker-worker"),
  "the broker worker",
);
process.kill(originalWorker.pid, "SIGKILL");
for (let tick = 0; tick < 100; tick++) {
  if (!(await processTable()).some((process) => process.pid === originalWorker.pid)) break;
  await new Promise((resolve) => setTimeout(resolve, 50));
}
const [afterCrashOne, afterCrashTwo] = await Promise.all([
  one.request("after-worker-crash-one", "ping"),
  two.request("after-worker-crash-two", "ping"),
]);
assert.deepEqual(afterCrashOne.result, {});
assert.deepEqual(afterCrashTwo.result, {});
const replacementWorker = await waitForProcess(
  (process) => process.ppid === daemon.pid
    && process.command.includes("broker-worker")
    && process.pid !== originalWorker.pid,
  "a replacement broker worker",
);
assert.notEqual(replacementWorker.pid, originalWorker.pid);

const cancelledWait = two.request("cancel-me", "tools/call", {
  name: "wait",
  arguments: { seconds: 10 },
});
// The next broker id is 7. Adapter one has no request with original id 7, so
// this cancellation must be dropped instead of cancelling adapter two's call.
setTimeout(() => one.notify("notifications/cancelled", { requestId: 7 }), 25);
const survivedForeignCancellation = await Promise.race([
  cancelledWait.then(() => false),
  new Promise((resolve) => setTimeout(() => resolve(true), 150)),
]);
assert.equal(survivedForeignCancellation, true, "an adapter cannot cancel another adapter's request");
two.notify("notifications/cancelled", { requestId: "cancel-me" });
const cancellationReply = await Promise.race([
  cancelledWait,
  new Promise((_, reject) => setTimeout(() => {
    one.child.kill("SIGKILL");
    two.child.kill("SIGKILL");
    reject(new Error("the broker did not route cancellation to the remapped worker request"));
  }, 2000)),
]);
assert.equal(cancellationReply.error.code, -32800);
assert.match(cancellationReply.error.message, /cancelled/i);

const duplicateReply = one.request("duplicate-id", "tools/call", {
  name: "wait",
  arguments: { seconds: 0.2 },
});
one.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: "duplicate-id", method: "ping", params: {} })}\n`);
const duplicateResult = await duplicateReply;
assert.equal(duplicateResult.error.code, -32600);
assert.match(duplicateResult.error.message, /already active/i);

const [firstBrowser, secondBrowser] = await Promise.all([
  one.request(3, "tools/call", { name: "browser_list_tabs", arguments: { session_id: "shared" } }),
  two.request(3, "tools/call", { name: "browser_list_tabs", arguments: { session_id: "shared" } }),
]);
console.error("broker test: sessions isolated");
assert.equal(firstBrowser.result.isError, true);
assert.equal(secondBrowser.result.isError, true);
assert.notEqual(
  firstBrowser.result.structuredContent.session_id,
  secondBrowser.result.structuredContent.session_id,
  "the broker scopes identical provider session ids to separate adapters",
);

const [preserveOne, preserveTwo] = await Promise.all([
  one.request("preserve-scope-one", "tools/call", { name: "browser_preserve_tab", arguments: { tab_id: 123, session_id: "shared" } }),
  two.request("preserve-scope-two", "tools/call", { name: "browser_preserve_tab", arguments: { tab_id: 123, session_id: "shared" } }),
]);
assert.equal(preserveOne.result.isError, true, "browser disabled fixture must not touch real tabs");
assert.equal(preserveOne.result.structuredContent.session_id, firstBrowser.result.structuredContent.session_id);
assert.equal(preserveTwo.result.structuredContent.session_id, secondBrowser.result.structuredContent.session_id);
assert.notEqual(preserveOne.result.structuredContent.session_id, preserveTwo.result.structuredContent.session_id);
console.error("broker test: preserve requests retain provider-scoped ownership");

void one.request("abandoned-on-disconnect", "tools/call", {
  name: "wait",
  arguments: { seconds: 10 },
});
await new Promise((resolve) => setTimeout(resolve, 50));
one.child.stdin.end();
assert.deepEqual(await one.exited, { code: 0, signal: null, stderr: "" });
console.error("broker test: first adapter disconnected");
const survivor = await Promise.race([
  two.request(4, "ping"),
  new Promise((_, reject) => setTimeout(() => {
    two.child.kill("SIGKILL");
    reject(new Error("an abandoned provider call blocked the surviving adapter"));
  }, 2000)),
]);
assert.deepEqual(survivor.result, {});
two.child.stdin.end();
assert.deepEqual(await two.exited, { code: 0, signal: null, stderr: "" });
console.error("broker test: second adapter disconnected");

for (let tick = 0; tick < 100; tick++) {
  try {
    await stat(socket);
  } catch {
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
}
await assert.rejects(stat(socket), "the idle broker exits and removes its socket");
await rm(support, { recursive: true, force: true });
console.log("broker tests passed: multiplexing, id isolation, cancellation isolation, duplicate ids, worker restart, session isolation, disconnect cancellation, idle shutdown");
