#!/usr/bin/env node
// Repeatable measurements of the built server against a real Chrome, isolated
// from the user's own: a throwaway Chrome for Testing profile, an extension
// build with its own native-messaging host name, and a server under its own
// identity (support dir, bridge socket). Nothing the user's Chrome or another
// Deskhand server is using is touched.
//
//   node scripts/bench.mjs --server <deskhand binary> --chrome <Chrome for Testing binary> [--runs 10] [--json]
//
// It serves a small page on 127.0.0.1, so the numbers do not include the
// network. Reported, as the median of --runs timed calls after one warm-up:
//   - how long the server takes to answer `initialize`, and what `tools/list` costs
//   - how long Chrome's extension takes to connect after launch
//   - browser_list_tabs, browser_read, browser_snapshot, browser_form_snapshot, browser_fill
//   - 200 concurrent browser_list_tabs calls (failures, wall time)
//   - how long the bridge takes to recover after its native host is killed
// Sizes are characters divided by 4, the same estimate the README uses for tokens.

import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const option = (name) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
};
const serverBinary = option("--server") && path.resolve(option("--server"));
const chromeBinary = option("--chrome") && path.resolve(option("--chrome"));
const runs = Number(option("--runs") ?? 10);
if (!serverBinary || !chromeBinary) {
  console.error("usage: node scripts/bench.mjs --server <binary> --chrome <Chrome for Testing binary> [--runs 10] [--json]");
  process.exit(2);
}
if (os.platform() === "win32") {
  console.error("bench.mjs drives the macOS and Linux native-host wrapper; it is not written for Windows");
  process.exit(2);
}

const HOST = "dev.deskhand.cu_bench";
const SESSION = "bench";
const sleep = (ms) => new Promise((resume) => setTimeout(resume, ms));
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const tokens = (text) => Math.round(text.length / 4);

// Short base path: a Unix socket path must fit in 104 bytes on macOS.
const root = fs.mkdtempSync(path.join("/tmp", "cu-bench-"));
const children = [];
const hostFiles = [];
function cleanup() {
  for (const file of hostFiles) {
    try { fs.rmSync(file, { force: true }); } catch {}
  }
  for (const child of children) {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
process.on("exit", cleanup);
process.on("SIGINT", () => process.exit(130));

// ── the page ────────────────────────────────────────────────────────────────

const paragraphs = Array.from({ length: 40 }, (_, i) => `<p>Filler paragraph number ${i} with some words in it.</p>`).join("\n");
const page = `<!doctype html><meta charset="utf-8"><title>Bench</title>
<h1>Field guide</h1><p>Introductory paragraph about the guide.</p>
<h2>Pricing</h2><p>The Pro plan costs $20 a month.</p>
${paragraphs}
<h2>Sign up</h2>
<form><label for="name">Name</label><input id="name" type="text">
<label for="email">Email</label><input id="email" type="email">
<label for="plan">Plan</label><select id="plan"><option>Free</option><option>Pro</option></select>
<label><input type="checkbox" id="terms"> I agree</label><button type="button">Send</button></form>`;
const site = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(page);
});
await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
const pageUrl = `http://127.0.0.1:${site.address().port}/`;

// ── extension, host manifest, identity ──────────────────────────────────────

const extensionDir = path.join(root, "extension");
const built = JSON.parse(
  execFileSync(process.execPath, [path.join(here, "build-extension.mjs"), "--out", extensionDir, "--host", HOST], { encoding: "utf8" }),
);
const userDataDir = path.join(root, "chrome");
const profilePath = path.join(root, "profile.json");
fs.writeFileSync(
  profilePath,
  JSON.stringify({
    name: "cu-bench",
    supportDir: path.join(root, "support"),
    bridgeSocket: path.join(root, "b.sock"),
    nativeHostNames: [HOST],
    extensionIds: [built.extensionId],
  }),
);
const wrapper = path.join(root, "native-host");
fs.writeFileSync(wrapper, `#!/bin/sh\nexec '${serverBinary}' --profile '${profilePath}' native-host 2>> '${root}/native-host.log'\n`, { mode: 0o755 });
const hostManifest = JSON.stringify({
  name: HOST,
  description: "Deskhand bench",
  path: wrapper,
  type: "stdio",
  allowed_origins: [`chrome-extension://${built.extensionId}/`],
});
function installHostManifest(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${HOST}.json`);
  fs.writeFileSync(file, hostManifest);
  hostFiles.push(file);
}
installHostManifest(path.join(userDataDir, "NativeMessagingHosts"));
const home = os.homedir();
if (process.platform === "darwin") {
  const support = path.join(home, "Library/Application Support");
  for (const folder of ["Chromium", "Google/Chrome", "Google/Chrome for Testing", "Google/ChromeForTesting"]) {
    const dir = path.join(support, folder);
    if (folder === "Google/Chrome for Testing" || fs.existsSync(dir)) installHostManifest(path.join(dir, "NativeMessagingHosts"));
  }
} else {
  const config = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  for (const browser of ["google-chrome", "google-chrome-for-testing", "chromium"]) {
    installHostManifest(path.join(config, browser, "NativeMessagingHosts"));
  }
}

// ── the MCP server ──────────────────────────────────────────────────────────

const server = spawn(serverBinary, ["--profile", profilePath], { detached: true, stdio: ["pipe", "pipe", "pipe"] });
children.push(server);
let serverLog = "";
server.stderr.on("data", (chunk) => (serverLog += chunk));
let buffer = "";
const waiting = new Map();
server.stdout.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  }
});
let nextId = 1;
function rpc(method, params = {}) {
  const id = nextId++;
  server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return new Promise((resolve) => waiting.set(id, resolve));
}
// A session id makes the macOS server refuse outright when the extension is not
// connected, instead of falling back to AppleScript, which would drive the
// user's real Chrome.
async function tool(name, args = {}) {
  const reply = await rpc("tools/call", { name, arguments: { session_id: SESSION, ...args } });
  const text = reply.result?.content?.[0]?.text ?? JSON.stringify(reply);
  return { text, isError: reply.result?.isError === true || !!reply.error };
}
async function ok(name, args) {
  const result = await tool(name, args);
  if (result.isError) throw new Error(`${name} failed: ${result.text}`);
  return result.text;
}

const spawnedAt = performance.now();
await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "bench", version: "0" } });
const initializeMs = performance.now() - spawnedAt;
const listed = await rpc("tools/list");
const toolsListTokens = tokens(JSON.stringify(listed.result));
const toolCount = listed.result.tools.length;

// ── Chrome ──────────────────────────────────────────────────────────────────

const chrome = spawn(
  chromeBinary,
  [
    `--user-data-dir=${userDataDir}`,
    `--load-extension=${extensionDir}`,
    `--disable-extensions-except=${extensionDir}`,
    "--remote-debugging-port=0",
    "--use-mock-keychain",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=DisableLoadExtensionCommandLineSwitch",
    "--headless=new",
    ...(os.platform() === "linux" ? ["--no-sandbox"] : []),
    pageUrl,
  ],
  { detached: true, stdio: "ignore" },
);
children.push(chrome);
const launchedAt = performance.now();
let connectMs = null;
for (let attempt = 0; attempt < 240; attempt++) {
  if (!(await tool("browser_list_tabs")).isError) {
    connectMs = performance.now() - launchedAt;
    break;
  }
  await sleep(250);
}
if (connectMs === null) {
  console.error("the extension never connected to the server\n" + serverLog);
  process.exit(1);
}

const opened = await ok("browser_open_tab", { url: pageUrl });
const tab = Number(/tab_id=(\d+)/.exec(opened)?.[1]);
if (!tab) throw new Error(`open_tab said: ${opened}`);
await sleep(1000);

/** One warm-up call, then `runs` timed ones. */
async function measure(name, call) {
  await call();
  const times = [];
  let size = 0;
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    const text = await call();
    times.push(performance.now() - start);
    size = tokens(text);
    if (i === 0 && argv.includes("--show")) console.error(`--- ${name}\n${text.slice(0, 300)}`);
  }
  return { name, ms: median(times), tokens: size };
}

const results = [];
results.push(await measure("browser_list_tabs", () => ok("browser_list_tabs", {})));
results.push(await measure("browser_read", () => ok("browser_read", { tab_id: tab })));
results.push(await measure("browser_snapshot", () => ok("browser_snapshot", { tab_id: tab })));
results.push(await measure("browser_form_snapshot", () => ok("browser_form_snapshot", { tab_id: tab })));

const form = await ok("browser_form_snapshot", { tab_id: tab });
const snapshotId = /snapshot_id[=: "]+([\w-]+)/i.exec(form)?.[1];
const nameIndex = /\[(\d+)\][^\n]*Name/i.exec(form)?.[1] ?? "0";
if (snapshotId) {
  results.push(
    await measure("browser_fill, one field, verified", async () => {
      const snap = await ok("browser_form_snapshot", { tab_id: tab });
      const id = /snapshot_id[=: "]+([\w-]+)/i.exec(snap)[1];
      return ok("browser_fill", { tab_id: tab, snapshot_id: id, entries: [{ index: Number(nameIndex), value: "Ada Lovelace" }] });
    }),
  );
} else {
  console.error("note: could not read a snapshot_id from browser_form_snapshot; skipping the fill measurement\n" + form.slice(0, 400));
}

// ── concurrency ─────────────────────────────────────────────────────────────

const CONCURRENT = 200;
const burstStart = performance.now();
const burst = await Promise.all(Array.from({ length: CONCURRENT }, () => tool("browser_list_tabs")));
const burstMs = performance.now() - burstStart;
const burstFailures = burst.filter((r) => r.isError).length;

// ── recovery ────────────────────────────────────────────────────────────────

function hostPids() {
  try {
    return execFileSync("pgrep", ["-f", `${profilePath} native-host`], { encoding: "utf8" }).split("\n").filter(Boolean).map(Number);
  } catch {
    return [];
  }
}
const recoveries = [];
for (let i = 0; i < 3; i++) {
  const pids = hostPids();
  for (const pid of pids) {
    try { process.kill(pid, "SIGKILL"); } catch {}
  }
  const killedAt = performance.now();
  let back = null;
  for (let attempt = 0; attempt < 400; attempt++) {
    if (!(await tool("browser_list_tabs")).isError) {
      back = performance.now() - killedAt;
      break;
    }
    await sleep(50);
  }
  recoveries.push(back);
  await sleep(1500);
}

// ── report ──────────────────────────────────────────────────────────────────

const report = {
  date: new Date().toISOString().slice(0, 10),
  machine: `${os.cpus()[0]?.model ?? "unknown cpu"}, ${Math.round(os.totalmem() / 2 ** 30)} GB, ${os.platform()} ${os.release()}`,
  runs,
  startup: { initializeMs, toolCount, toolsListTokens },
  extensionConnectMs: connectMs,
  calls: results,
  concurrent: { calls: CONCURRENT, failures: burstFailures, wallMs: burstMs },
  recoveryMs: recoveries,
};
if (argv.includes("--json")) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const fixed = (n) => (n < 1000 ? `${Math.round(n)} ms` : `${(n / 1000).toFixed(1)} s`);
  console.log(`${report.date}  ${report.machine}  (median of ${runs}, one warm-up dropped)\n`);
  console.log(`server answers initialize in      ${fixed(initializeMs)}`);
  console.log(`tools/list                        ${toolCount} tools, ~${toolsListTokens} tokens`);
  console.log(`extension connected after launch  ${fixed(connectMs)}\n`);
  console.log("| Call | Median | Size (~ tokens) |\n| ---- | ------ | --------------- |");
  for (const r of results) console.log(`| \`${r.name}\` | ${(r.ms / 1000).toFixed(3)} s | ${r.tokens} |`);
  console.log(`\n${CONCURRENT} concurrent browser_list_tabs: ${burstFailures} failed, ${fixed(burstMs)} in all`);
  console.log(`native host killed, tools answering again after: ${recoveries.map((r) => (r === null ? "never" : fixed(r))).join(", ")}`);
}
process.exit(0);
