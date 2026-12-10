#!/usr/bin/env node
// Process-level regression for the macOS Zen bridge. A fake Firefox native
// host speaks the same newline JSON used behind native messaging, while a
// second `doctor` process must reach it through the elected bridge owner.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const binary = process.argv[2];
let serverVersion = "";
if (!binary) {
  console.error("usage: node scripts/zen-bridge.test.mjs <server binary>");
  process.exit(2);
}

const support = await mkdtemp(path.join(os.tmpdir(), "deskhand-zen-bridge-test-"));
const zenSocket = path.join(support, "bridge.sock.zen");
const environment = {
  ...process.env,
  COMPUTER_USE_SUPPORT_DIR: support,
  COMPUTER_USE_AGENT_CURSOR: "0",
  COMPUTER_USE_USE_INDICATOR: "0",
  COMPUTER_USE_BROWSER: "1",
};
const server = spawn(binary, [], { env: environment, stdio: ["pipe", "pipe", "pipe"] });
let serverStderr = "";
server.stderr.setEncoding("utf8");
server.stderr.on("data", (chunk) => { serverStderr += chunk; });
const serverExit = new Promise((resolve) => server.once("exit", (code, signal) => resolve({ code, signal })));

const replies = new Map();
createInterface({ input: server.stdout }).on("line", (line) => {
  const message = JSON.parse(line);
  replies.get(message.id)?.(message);
  replies.delete(message.id);
});
function request(id, method, params = {}) {
  return new Promise((resolve) => {
    replies.set(id, resolve);
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitForSocket() {
  for (let tick = 0; tick < 100; tick++) {
    try { await stat(zenSocket); return; } catch { await delay(25); }
  }
  assert.fail(`Zen bridge socket was not created: ${serverStderr}`);
}

/** What the fake Zen extension answers, by command. */
const zenAnswers = {
  ping: () => ({
    pong: true,
    browser: "zen",
    version: serverVersion,
    capabilities: ["glow-leases-v1", "startup-reconciliation-v1"],
  }),
  list_tabs: () => ({
    browser: "zen",
    scope: "all",
    tabs: [
      { tabId: 9, windowId: 7, title: "Example", url: "https://example.test/", active: true },
      { tabId: 11, windowId: 7, title: "Docs", url: "https://docs.example.test/guide", active: false, adopted: true },
      { tabId: 13, windowId: 7, title: "Mine", url: "https://mine.example.test/", active: false, owned: true },
      { tabId: 12, windowId: 7, title: "Asleep", url: "https://asleep.example.test/", active: false, discarded: true },
    ],
  }),
  open_tab: (params) => ({ tabId: 50, url: params.url }),
  navigate: (params) => ({ tabId: params.tabId, url: params.url }),
  fill: () => ({ status: "filled", applied: [0], count: 1 }),
  type: (params) => ({ typed: params.text.length }),
  close_tab: (params) => (params.tabId === 51 ? { released: 51 } : { closed: params.tabId }),
  press: (params) => ({ pressed: params.key, focused: 'input "Email"', handledByPage: false }),
  use_tab: (params) => ({ tabId: params.tabId, title: "Docs", url: "https://docs.example.test/guide", adopted: true }),
  release_tab: (params) => ({ released: params.tabId }),
  // The user takes longer than an ordinary call's 20 s to type a password.
  request_credentials: () => new Promise((resolve) => setTimeout(() => resolve({ origin: "https://example.test", filled: [4], missing: [] }), 21_000)),
  frames: () => ({ browser: "zen", parentOrigin: "https://example.test", parentPath: "/",
    frames: [{ frameId: "zf5", origin: "https://boards.greenhouse.test", path: "/acme/jobs/1", supported: true }] }),
  form_snapshot: (params) => ({ snapshotId: params.frameId ? "fs1" : "s1", fields: [{ index: 0, type: "text", label: "First name", value: "" }] }),
  click: (params) => ({ ok: true, tag: "button", x: 40, y: 60, route: "page-events",
    why: "Zen extensions cannot send real mouse input", target: `[${params.index}] button "Apply"` }),
  upload_chunk: () => ({ received: 1 }),
  upload_file: (params) => ({ status: "selected", index: params.index, selectedCount: params.files.length,
    files: params.files.map(({ name, size }) => ({ name, size })), inputCleared: false, multiple: false, accept: null }),
  read: (params) => ({
    title: "Docs", url: "https://docs.example.test/guide",
    text: `tab ${params.tabId} says hello`, offset: 0, end: 18, total: 18,
  }),
};

function fakeHost() {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(zenSocket);
    const host = { socket, pingCount: 0, received: [] };
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      while (buffer.includes("\n")) {
        const at = buffer.indexOf("\n");
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        host.received.push(message);
        const answer = zenAnswers[message.command];
        assert.ok(answer, `unexpected Zen command ${message.command}`);
        if (message.command === "ping") host.pingCount++;
        void Promise.resolve(answer(message.params ?? {})).then((result) => {
          socket.write(`${JSON.stringify({ id: message.id, ok: true, result })}\n`);
        });
      }
    });
    socket.on("error", () => {});
    socket.once("connect", () => resolve(host));
    socket.once("error", reject);
  });
}

function runDoctor() {
  return new Promise((resolve, reject) => {
    execFile(binary, ["doctor"], { env: environment, encoding: "utf8", timeout: 8000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`doctor failed: ${error.message}\n${stderr}`));
      else resolve(JSON.parse(stdout));
    });
  });
}

try {
  const initialized = await request(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "zen-bridge-test", version: "0" },
  });
  assert.equal(initialized.result.serverInfo.title, "Deskhand");
  serverVersion = initialized.result.serverInfo.version;
  await waitForSocket();

  let current = await fakeHost();
  await delay(50);
  let report = await runDoctor();
  assert.equal(report.browser.zen.connected, true);
  assert.equal(report.browser.zen.versionMatches, true);
  assert.deepEqual(report.browser.zen.capabilities, ["glow-leases-v1", "startup-reconciliation-v1"]);
  assert.equal(current.pingCount, 1, "the bridge owner served the peer doctor's Zen ping");

  // Repeated replacement used to double-close a reused descriptor from the
  // old reader thread. Wait for each old link to close before replacing again.
  for (let replacement = 0; replacement < 20; replacement++) {
    const old = current;
    const closed = once(old.socket, "close");
    current = await fakeHost();
    await Promise.race([
      closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error("the previous Zen link did not close")), 2000)),
    ]);
  }
  report = await runDoctor();
  assert.equal(report.browser.zen.connected, true);
  assert.equal(current.pingCount, 1, "the newest Zen link survives stale reader teardown");

  // The browser tools read Zen through the same extension link.
  const text = (response) => response.result.content.map((part) => part.text ?? "").join("");
  let response = await request(10, "tools/call", { name: "browser_list_tabs", arguments: { browser: "zen" } });
  assert.equal(text(response), [
    "every Zen tab (4 tabs):",
    "* tab_id=9  Example  [https://example.test/]",
    "  tab_id=11  Docs  [https://docs.example.test/guide]  (agent is driving this — the user's tab)",
    "  tab_id=13  Mine  [https://mine.example.test/]  (agent's own tab)",
    "  tab_id=12  Asleep  [https://asleep.example.test/]  (unloaded — readable once the user opens it)",
    "* = active in its window",
  ].join("\n"));
  response = await request(11, "tools/call", { name: "browser_read", arguments: { browser: "zen", tab_id: 11, query: "hello" } });
  assert.match(text(response), /^Docs  \[https:\/\/docs\.example\.test\/guide\]\n\ntab 11 says hello/);
  // The broker adds a session_id to every call. Zen must not be refused just
  // because Chrome, which isolates sessions, is not connected.
  response = await request(14, "tools/call", { name: "browser_read", arguments: { browser: "zen", tab_id: 9, session_id: "task-1" } });
  assert.match(text(response), /tab 9 says hello/, "a session-scoped Zen read does not need Chrome");
  const read = current.received.find((message) => message.command === "read");
  const { clientId: _c, sessionId: _s, ...readParams } = read.params;
  assert.deepEqual(readParams, { tabId: 11, query: "hello" }, "Zen gets the same read parameters as Chrome");
  // A second MCP server is an RPC peer: it must reach Zen through the owner.
  const peer = spawn(binary, [], { env: environment, stdio: ["pipe", "pipe", "pipe"] });
  const peerReplies = new Map();
  createInterface({ input: peer.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    peerReplies.get(message.id)?.(message);
    peerReplies.delete(message.id);
  });
  const peerRequest = (id, method, params = {}) => new Promise((resolve) => {
    peerReplies.set(id, resolve);
    peer.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  await peerRequest(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "zen-peer", version: "0" } });
  // A sign-in prompt outlives the ordinary 20 s call timeout, on the owner and through a peer.
  const credentials = { name: "browser_request_credentials", arguments: { browser: "zen", tab_id: 9, fields: [{ index: 4 }], timeout_seconds: 60 } };
  const [ownerPrompt, peerPrompt] = await Promise.all([request(40, "tools/call", credentials), peerRequest(40, "tools/call", credentials)]);
  for (const answered of [ownerPrompt, peerPrompt]) {
    assert.match(text(answered), /^the user filled 1 field on https:\/\/example\.test in tab 9 \(index 4\); the values are not shown to you/);
  }
  const readsBefore = current.received.filter((message) => message.command === "read").length;
  response = await peerRequest(2, "tools/call", { name: "browser_read", arguments: { browser: "zen", tab_id: 9 } });
  assert.match(text(response), /tab 9 says hello/, "a peer server reads Zen through the bridge owner");
  assert.equal(current.received.filter((message) => message.command === "read").length, readsBefore + 1);
  peer.stdin.end();
  await once(peer, "exit");

  // Acting in Zen goes through the same route.
  response = await request(20, "tools/call", { name: "browser_open_tab", arguments: { browser: "zen", url: "https://new.example.test/" } });
  assert.equal(text(response), "opened https://new.example.test/ in a new background Zen tab (tab_id=50)");
  response = await request(21, "tools/call", { name: "browser_navigate", arguments: { browser: "zen", tab_id: 50, url: "https://next.example.test/" } });
  assert.equal(text(response), "navigated tab 50 to https://next.example.test/");
  response = await request(25, "tools/call", { name: "browser_close_tab", arguments: { browser: "zen", tab_id: 50 } });
  assert.equal(text(response), "closed tab 50");
  response = await request(26, "tools/call", { name: "browser_click", arguments: { browser: "zen", tab_id: 9, index: 3 } });
  assert.equal(text(response), 'clicked in tab 9 — [3] button "Apply", as page events (Zen extensions cannot send real mouse input)');

  // A file bigger than one native message arrives in ordered base64 chunks.
  const resume = path.join(support, "resume.pdf");
  const bytes = Buffer.alloc(600 * 1024, 7);
  await writeFile(resume, bytes);
  response = await request(27, "tools/call", { name: "browser_upload_file", arguments: { browser: "zen", tab_id: 9, index: 2, paths: [resume] } });
  assert.match(text(response), /^selected 1 file\(s\) on file input in tab 9: resume\.pdf/);
  const chunks = current.received.filter((message) => message.command === "upload_chunk");
  assert.ok(chunks.length >= 2, "the file was split across messages");
  assert.ok(chunks.every((message) => JSON.stringify(message).length < 1_000_000), "each message fits native messaging");
  assert.deepEqual(chunks.map((message) => message.params.seq), chunks.map((_, i) => i));
  assert.equal(Buffer.from(chunks.map((message) => message.params.data).join(""), "base64").equals(bytes), true);
  const attach = current.received.find((message) => message.command === "upload_file");
  assert.deepEqual(attach.params.files, [{ name: "resume.pdf", size: bytes.length, uploadId: chunks[0].params.uploadId }]);
  assert.equal(attach.params.index, 2);

  response = await request(30, "tools/call", { name: "browser_press_key", arguments: { browser: "zen", tab_id: 9, key: "Tab" } });
  assert.equal(text(response), 'pressed Tab in tab 9 — focus is now on input "Email"');
  response = await request(31, "tools/call", { name: "browser_use_tab", arguments: { browser: "zen", tab_id: 11 } });
  assert.match(text(response), /^now driving the user's tab 11 — Docs  \[https:\/\/docs\.example\.test\/guide\]/);
  response = await request(32, "tools/call", { name: "browser_release_tab", arguments: { browser: "zen", tab_id: 11 } });
  assert.equal(text(response), "released tab 11 back to the user");
  response = await request(33, "tools/call", { name: "browser_close_tab", arguments: { browser: "zen", tab_id: 51 } });
  assert.equal(text(response), "released tab 51 back to the user instead of closing it — it is the user's tab",
    "a close that only released says so");

  response = await request(22, "tools/call", { name: "browser_type", arguments: { browser: "zen", tab_id: 9, text: "hello" } });
  assert.equal(text(response), "typed 5 characters into tab 9");
  response = await request(23, "tools/call", {
    name: "browser_fill", arguments: { browser: "zen", tab_id: 9, snapshot_id: "s1", entries: [{ index: 0, value: "a@b.test" }] },
  });
  assert.match(text(response), /^filled 1 field\(s\) in tab 9/);
  const fill = current.received.find((message) => message.command === "fill");
  const { clientId: _fc, sessionId: _fs, ...fillParams } = fill.params;
  assert.deepEqual(fillParams, { tabId: 9, snapshotId: "s1", entries: [{ index: 0, value: "a@b.test" }] });
  response = await request(24, "tools/call", { name: "browser_frames", arguments: { browser: "zen", tab_id: 9 } });
  assert.equal(text(response), [
    "frames: 1 in https://example.test/",
    "zf5 https://boards.greenhouse.test/acme/jobs/1 supported",
    "pass a supported frame_id to browser_form_snapshot and browser_fill; Zen inspects cross-origin frames; file upload in frames is unsupported",
  ].join("\n"));
  response = await request(28, "tools/call", { name: "browser_form_snapshot", arguments: { browser: "zen", tab_id: 9, frame_id: "zf5" } });
  assert.match(text(response), /snapshot_id: fs1/);
  assert.equal(current.received.findLast((message) => message.command === "form_snapshot").params.frameId, "zf5");
  response = await request(29, "tools/call", {
    name: "browser_fill", arguments: { browser: "zen", tab_id: 9, snapshot_id: "fs1", frame_id: "zf5", entries: [{ index: 0, value: "x" }] },
  });
  assert.match(text(response), /^filled 1 field\(s\) in tab 9/);
  assert.equal(current.received.findLast((message) => message.command === "fill").params.frameId, "zf5");

  response = await request(12, "tools/call", { name: "browser_read", arguments: { browser: "safari", tab_id: 11 } });
  assert.match(text(response), /browser must be "chrome" or "zen"/);
  current.socket.end();
  await delay(50);
  response = await request(13, "tools/call", { name: "browser_list_tabs", arguments: { browser: "zen" } });
  assert.match(text(response), /Zen extension is not connected/, "a missing Zen link says which extension to check");
} finally {
  server.stdin.end();
  const exited = await serverExit;
  assert.deepEqual(exited, { code: 0, signal: null }, serverStderr);
  await rm(support, { recursive: true, force: true });
}

console.log("Zen bridge tests passed: owner-routed diagnostics, reconnect replacement and Zen page reads");
