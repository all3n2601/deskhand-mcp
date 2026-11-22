#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import os from "node:os";
import path from "node:path";

const binary = process.argv[2];
if (!binary) {
  console.error("usage: node scripts/lifecycle-process.test.mjs <server binary>");
  process.exit(2);
}

const support = await mkdtemp(path.join(os.tmpdir(), "deskhand-lifecycle-test-"));
const environment = {
  ...process.env,
  COMPUTER_USE_SUPPORT_DIR: support,
  COMPUTER_USE_AGENT_CURSOR: "0",
  COMPUTER_USE_USE_INDICATOR: "0",
  COMPUTER_USE_BROWSER: "0",
};

const doctor = JSON.parse(execFileSync(binary, ["doctor"], {
  encoding: "utf8",
  env: environment,
  timeout: 10_000,
}));
assert.equal(typeof doctor.serverVersion, "string");
assert.equal(typeof doctor.permissions.accessibility, "boolean");
assert.equal(typeof doctor.permissions.screenRecording, "boolean");
assert.equal(typeof doctor.browser.connected, "boolean");
assert.ok(Array.isArray(doctor.nativeHosts));
assert.ok(Array.isArray(doctor.processes));
assert.ok(Array.isArray(doctor.overlays));
assert.ok(Array.isArray(doctor.providerConfigs));
assert.ok(Array.isArray(doctor.recommendations));

function launch() {
  const child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"], env: environment });
  const replies = new Map();
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    replies.get(message.id)?.(message);
    replies.delete(message.id);
  });
  let nextID = 0;
  const request = (method, params = {}) => new Promise((resolve) => {
    const id = ++nextID;
    replies.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  const notify = (method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  };
  const exited = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`server did not exit in time; stderr: ${stderr}`));
    }, 5000);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stderr });
    });
  });
  return { child, request, notify, exited };
}

async function initialize(instance) {
  const reply = await instance.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "lifecycle-test", version: "0" },
  });
  assert.equal(reply.result.serverInfo.title, "Deskhand");
}

const eof = launch();
await initialize(eof);
eof.child.stdin.end();
assert.deepEqual(await eof.exited, { code: 0, signal: null, stderr: "" });

for (const signal of ["SIGTERM", "SIGINT"]) {
  const instance = launch();
  await initialize(instance);
  instance.child.kill(signal);
  const result = await instance.exited;
  assert.equal(result.code, 0, `${signal} should use the coordinated shutdown path: ${result.stderr}`);
  assert.equal(result.signal, null, `${signal} should be handled, not terminate the process directly`);
}

const cancelled = launch();
await initialize(cancelled);
const waiting = cancelled.request("tools/call", {
  name: "wait",
  arguments: { seconds: 10 },
});
setTimeout(() => cancelled.notify("notifications/cancelled", { requestId: 2 }), 50);
const cancellationReply = await Promise.race([
  waiting,
  new Promise((_, reject) => setTimeout(() => {
    cancelled.child.kill("SIGKILL");
    reject(new Error("the server did not observe cancellation while the tool was running"));
  }, 2000)),
]);
assert.equal(cancellationReply.error.code, -32800);
assert.match(cancellationReply.error.message, /cancelled/i);
assert.deepEqual((await cancelled.request("ping")).result, {});
cancelled.child.stdin.end();
assert.deepEqual(await cancelled.exited, { code: 0, signal: null, stderr: "" });

await rm(support, { recursive: true, force: true });
console.log("lifecycle process tests passed: EOF, SIGTERM, SIGINT, active cancellation");
