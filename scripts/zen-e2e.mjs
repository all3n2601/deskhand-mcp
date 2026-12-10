#!/usr/bin/env node
// End-to-end check of the Zen add-on in a real Zen (or Firefox), isolated from
// the user's own browser and Deskhand: a headless Zen with a throwaway profile,
// firefox-extension/ installed temporarily over WebDriver BiDi, and a private
// MCP server on its own support directory. A second, test-only add-on lets the
// script use browser.* directly (to unload a tab, select one, watch events).
//
//   node scripts/zen-e2e.mjs macos/.build/release/deskhand [path to zen or firefox]
//
// Needs `deskhand install-native-host` to have run once (the Zen native host
// manifest), and Zen at /Applications/Zen.app unless a browser path is given.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const binary = process.argv[2] && path.resolve(process.argv[2]);
const browserPath = process.argv[3] || "/Applications/Zen.app/Contents/MacOS/zen";
if (!binary) {
  console.error("usage: node scripts/zen-e2e.mjs <server binary> [zen or firefox binary]");
  process.exit(2);
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── fixtures, and the control channel for the helper add-on ─────────────────

const COMBO_PAGE = `<!doctype html><meta charset=utf-8><title>Combo</title>
<label id=lbl for=school>School</label>
<input id=school role=combobox aria-labelledby=lbl aria-expanded=false aria-controls=list autocomplete=off>
<ul id=list role=listbox hidden></ul>
<label id=lbl2>Country</label>
<div id=country role=combobox tabindex=0 aria-labelledby=lbl2 aria-expanded=false aria-controls=list2 style="width:200px;height:24px;border:1px solid">Select…</div>
<ul id=list2 role=listbox hidden><li role=option>Canada</li><li role=option>India</li></ul>
<select id=role aria-label=Role><option value="">Choose</option><option value=eng>Engineer</option></select>
<p>chosen: <span id=chosen></span> / <span id=chosen2></span></p>
<a href="/slow" target="_blank">Open in new tab</a>
<script>
const schools = ["Northeastern University", "Northwestern University", "MIT"];
const input = document.getElementById("school"), list = document.getElementById("list");
const render = () => {
  list.replaceChildren(...schools.filter((s) => s.toLowerCase().includes(input.value.toLowerCase())).map((s) => {
    const li = document.createElement("li"); li.setAttribute("role", "option"); li.textContent = s;
    li.addEventListener("mousedown", (e) => e.preventDefault());
    li.addEventListener("click", () => { input.value = s; document.getElementById("chosen").textContent = s; list.hidden = true; input.setAttribute("aria-expanded", "false"); });
    return li;
  }));
};
const open = () => { render(); list.hidden = false; input.setAttribute("aria-expanded", "true"); };
input.addEventListener("mousedown", open);
input.addEventListener("input", open);
input.addEventListener("keydown", (e) => { if (e.key === "Escape") list.hidden = true; });
const c2 = document.getElementById("country"), l2 = document.getElementById("list2");
c2.addEventListener("click", () => { l2.hidden = !l2.hidden; c2.setAttribute("aria-expanded", String(!l2.hidden)); });
for (const li of l2.children) li.addEventListener("click", () => { c2.textContent = li.textContent; document.getElementById("chosen2").textContent = li.textContent; l2.hidden = true; c2.setAttribute("aria-expanded", "false"); });
</script>`;
// A page whose image never arrives: it stays "loading" the whole test.
const SLOW_PAGE = `<!doctype html><meta charset=utf-8><title>Slow</title>
<form><label>Name <input name=n></label><button type=button>Go</button></form><img src="/never.png" width=1 height=1>`;

// Two buttons that count clicks on the body, for the stable-numbers checks.
const STABLE_PAGE = `<!doctype html><meta charset=utf-8><title>Stable</title>
<button id=a onclick="document.body.dataset.clicks = String(Number(document.body.dataset.clicks || 0) + 1)">Alpha</button>
<button id=b onclick="document.body.dataset.clicks = String(Number(document.body.dataset.clicks || 0) + 1)">Beta</button>
<p>static text</p>`;

const commands = [];
const waiting = [];
const results = new Map();
const fixtures = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/combo") return res.end(COMBO_PAGE);
  if (url.pathname === "/stable") return res.end(STABLE_PAGE);
  if (url.pathname === "/slow") return res.end(SLOW_PAGE);
  if (url.pathname === "/never.png") return; // held open until the server closes
  if (url.pathname === "/ctl/next") {
    const answer = (command) => res.end(JSON.stringify(command));
    return commands.length ? answer(commands.shift()) : waiting.push(answer);
  }
  if (url.pathname === "/ctl/result") {
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body);
    results.get(message.id)?.(message);
    return res.end("ok");
  }
  res.writeHead(404).end();
});
await new Promise((resolve) => fixtures.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${fixtures.address().port}`;
let commandId = 0;
/** Run an async function body in the helper add-on's background page. */
const helper = (code) => new Promise((resolve, reject) => {
  const command = { id: ++commandId, code };
  results.set(command.id, (message) => (message.err ? reject(new Error(message.err)) : resolve(message.v)));
  const answer = waiting.shift();
  if (answer) answer(command); else commands.push(command);
});

// ── the isolated browser, add-ons and server ────────────────────────────────

const support = await mkdtemp(path.join(os.tmpdir(), "deskhand-zen-e2e-"));
const profile = path.join(support, "profile");
const helperDir = path.join(support, "helper");
await mkdir(profile);
await mkdir(helperDir);
await writeFile(path.join(profile, "user.js"), [
  'user_pref("extensions.autoDisableScopes", 0);',
  'user_pref("browser.shell.checkDefaultBrowser", false);',
  'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
].join("\n"));
await writeFile(path.join(helperDir, "manifest.json"), JSON.stringify({
  manifest_version: 2, name: "deskhand-e2e-helper", version: "1.0",
  browser_specific_settings: { gecko: { id: "deskhand-e2e-helper@localhost", data_collection_permissions: { required: ["none"] } } },
  permissions: ["<all_urls>", "tabs"],
  content_security_policy: "script-src 'self' 'unsafe-eval'; object-src 'self'",
  background: { scripts: ["background.js"] },
}));
await writeFile(path.join(helperDir, "background.js"), `
for (;;) {
  let command;
  try { command = await (await fetch(${JSON.stringify(base)} + "/ctl/next")).json(); }
  catch { await new Promise((r) => setTimeout(r, 300)); continue; }
  let out;
  try { out = { id: command.id, v: await (0, eval)("(async () => {" + command.code + "})()") }; }
  catch (error) { out = { id: command.id, err: String(error && error.message || error) }; }
  await fetch(${JSON.stringify(base)} + "/ctl/result", { method: "POST", body: JSON.stringify(out) }).catch(() => {});
}`.replace(/^for/m, "(async () => { for").concat("})();"));

const environment = {
  ...process.env, MOZ_HEADLESS: "1", COMPUTER_USE_SUPPORT_DIR: support,
  COMPUTER_USE_AGENT_CURSOR: "0", COMPUTER_USE_USE_INDICATOR: "0", COMPUTER_USE_BROWSER: "1",
};
let server;
let serverStderr = "";
const replies = new Map();
let rpcId = 0;
const rpc = (method, params = {}) => new Promise((resolve) => {
  const id = ++rpcId;
  replies.set(id, resolve);
  server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
});
async function startServer() {
  server = spawn(binary, [], { env: environment, stdio: ["pipe", "pipe", "pipe"] });
  server.stderr.on("data", (chunk) => { serverStderr += chunk; });
  createInterface({ input: server.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    replies.get(message.id)?.(message);
    replies.delete(message.id);
  });
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "zen-e2e", version: "0" } });
  server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
}
await startServer();

const port = 9400 + Math.floor(Math.random() * 500);
const browserProcess = spawn(browserPath,
  ["--headless", "--no-remote", "--profile", profile, "--remote-debugging-port", String(port)],
  { env: environment, stdio: "ignore", detached: true });
let socket;
for (let attempt = 0; attempt < 100 && !socket; attempt++) {
  await delay(200);
  socket = await new Promise((resolve) => {
    const candidate = new WebSocket(`ws://127.0.0.1:${port}/session`);
    candidate.onopen = () => resolve(candidate);
    candidate.onerror = () => resolve(null);
  });
}
assert.ok(socket, "the browser's WebDriver BiDi endpoint came up");
const bidiReplies = new Map();
let bidiId = 0;
socket.onmessage = (event) => { const message = JSON.parse(event.data); bidiReplies.get(message.id)?.(message); };
const bidi = (method, params = {}) => new Promise((resolve) => {
  const id = ++bidiId;
  bidiReplies.set(id, resolve);
  socket.send(JSON.stringify({ id, method, params }));
});

async function cleanup() {
  try { socket?.close(); } catch {}
  try { process.kill(-browserProcess.pid, "SIGKILL"); } catch {}
  server?.kill("SIGKILL");
  fixtures.closeAllConnections?.();
  fixtures.close();
  await delay(300);
  await rm(support, { recursive: true, force: true }).catch(() => {});
}

const tool = async (name, args = {}) => {
  const reply = await rpc("tools/call", { name, arguments: { browser: "zen", session_id: "zen-e2e", ...args } });
  const text = reply.result?.content?.filter((item) => item.type === "text").map((item) => item.text).join("\n") ?? JSON.stringify(reply);
  return { text, error: reply.result?.isError === true || /^error/.test(text), content: reply.result?.content ?? [] };
};
const ok = async (name, args) => {
  const reply = await tool(name, args);
  assert.ok(!reply.error, `${name} failed: ${reply.text}`);
  return reply;
};
const tabIdOf = (reply) => Number(/tab_id=(\d+)/.exec(reply.text)?.[1]);
const timed = async (fn) => { const start = Date.now(); const value = await fn(); return [value, Date.now() - start]; };
const passed = (name) => console.log(`PASS ${name}`);

try {
  assert.equal((await bidi("session.new", { capabilities: {} })).error, undefined, "a BiDi session starts");
  for (const dir of [process.env.ZEN_E2E_EXTENSION || path.join(root, "firefox-extension"), helperDir]) {
    const installed = await bidi("webExtension.install", { extensionData: { type: "path", path: dir } });
    assert.equal(installed.error, undefined, `installed ${dir}: ${JSON.stringify(installed)}`);
  }
  let linked = false;
  for (let attempt = 0; attempt < 100 && !linked; attempt++) {
    linked = !(await tool("browser_list_tabs", { all: true })).error;
    if (!linked) await delay(100);
  }
  assert.ok(linked, `the add-on connected to the server: ${serverStderr.slice(-500)}`);
  passed("the add-on connects");

  // A page still loading an image is read at once, not after document_idle.
  const slow = tabIdOf(await ok("browser_open_tab", { url: `${base}/slow` }));
  const [, formMs] = await timed(() => ok("browser_form_snapshot", { tab_id: slow }));
  const [, snapMs] = await timed(() => ok("browser_snapshot", { tab_id: slow }));
  assert.ok(formMs < 500 && snapMs < 500, `reads on a loading page are fast (${formMs} ms, ${snapMs} ms)`);
  passed(`reads while a page is loading (${formMs} ms, ${snapMs} ms)`);

  // Navigate answers once the new document is there.
  const combo = tabIdOf(await ok("browser_open_tab", { url: `${base}/combo` }));
  await ok("browser_navigate", { tab_id: combo, url: `${base}/slow` });
  assert.match((await ok("browser_snapshot", { tab_id: combo })).text, /Slow/, "the snapshot after navigate is the new page");
  const navigated = await ok("browser_navigate", { tab_id: combo, url: `${base}/combo`, return_state: true, wait_for_selector: "#school" });
  assert.match(navigated.text, /readiness: met/);
  passed("navigate, return_state and wait_for_selector");

  // Comboboxes fill through page events.
  const form = await ok("browser_form_snapshot", { tab_id: combo });
  assert.doesNotMatch(form.text, /needs real browser input/);
  const snapshotId = /snapshot_id: (\S+)/.exec(form.text)[1];
  const fields = [...form.text.matchAll(/\[(\d+)\] (\w+) "([^"]*)"/g)].map(([, index, type, name]) => ({ index: Number(index), type, name }));
  const school = fields.find((field) => field.name === "School").index;
  const country = fields.find((field) => field.name === "Country").index;
  await ok("browser_fill", { tab_id: combo, snapshot_id: snapshotId, entries: [{ index: school, value: "Northeastern University" }, { index: country, value: "India" }] });
  assert.match((await ok("browser_read", { tab_id: combo, query: "chosen" })).text, /Northeastern University \/ India/);
  passed("combobox fill");

  // select_option, hover and screenshot.
  const snap = await ok("browser_snapshot", { tab_id: combo });
  const select = Number(/\[(\d+)\] select/.exec(snap.text)[1]);
  assert.match((await ok("browser_select_option", { tab_id: combo, index: select, values: ["Engineer"] })).text, /chose Engineer/);
  await ok("browser_hover", { tab_id: combo, index: select });
  const shot = await ok("browser_screenshot", { tab_id: combo });
  assert.ok(shot.content.some((item) => item.type === "image" && item.data.length > 1000), "a background tab is captured");
  passed("select_option, hover and screenshot");

  // Stable numbers, change lists and expect_label.
  const stable = tabIdOf(await ok("browser_open_tab", { url: `${base}/stable` }));
  const first = await ok("browser_snapshot", { tab_id: stable });
  const alpha = Number(/\[(\d+)\] button "Alpha"/.exec(first.text)[1]);
  const beta = Number(/\[(\d+)\] button "Beta"/.exec(first.text)[1]);
  const inPage = async (code) => helper(`return (await browser.tabs.executeScript(${stable}, { code: ${JSON.stringify(code)} }))[0];`);
  await inPage(`document.getElementById("a").textContent = "Renamed"; true`);
  const changes = await ok("browser_snapshot", { tab_id: stable, changes_only: true });
  assert.match(changes.text, /changes since your last snapshot/);
  assert.match(changes.text, new RegExp(`~ \\[${alpha}\\] button "Renamed"`), changes.text);
  passed("browser_snapshot changes_only lists the changed element");

  await inPage(`document.getElementById("b").textContent = "Gamma"; true`);
  const afterClick = await ok("browser_click", { tab_id: stable, index: alpha, return_state: true, changes_only: true });
  assert.match(afterClick.text, /changes since your last snapshot/, afterClick.text);
  assert.match(afterClick.text, new RegExp(`~ \\[${beta}\\] button "Gamma"`), afterClick.text);
  passed("click with return_state and changes_only shows the change list");

  const clicksBefore = await inPage(`document.body.dataset.clicks || "0"`);
  const refused = await tool("browser_click", { tab_id: stable, index: alpha, expect_label: "Alpha" });
  assert.match(refused.text, /now reads/, refused.text);
  assert.equal(await inPage(`document.body.dataset.clicks || "0"`), clicksBefore, "a refused click does nothing");
  passed("a click with a stale expect_label is refused");

  // A target=_blank click: the new tab is the agent's and the user's stays in front.
  const userTab = await helper(`return (await browser.tabs.create({ url: ${JSON.stringify(`${base}/slow`)}, active: true })).id;`);
  const link = Number(/\[(\d+)\] a "Open in new tab"/.exec(snap.text)[1]);
  const clicked = await ok("browser_click", { tab_id: combo, index: link });
  const opened = Number(/opened tab_id=(\d+)/.exec(clicked.text)?.[1]);
  assert.ok(opened, `the click reports the tab it opened: ${clicked.text}`);
  await delay(300);
  assert.equal(await helper("return (await browser.tabs.query({ active: true, currentWindow: true }))[0].id;"), userTab,
    "the user's selected tab is in front again");
  assert.match((await ok("browser_list_tabs", {})).text, new RegExp(`tab_id=${opened} .*agent's own tab`));
  passed("a tab a click opens");

  // Unloaded tabs: the agent's are woken, the user's are left asleep.
  await helper(`await browser.tabs.discard(${combo}); return true;`);
  assert.match((await ok("browser_read", { tab_id: combo, max_chars: 200 })).text, /School/);
  await helper(`await browser.tabs.create({ url: "about:blank", active: true }); await browser.tabs.discard(${userTab}); return true;`);
  assert.match((await tool("browser_read", { tab_id: userTab })).text, /Take it over with browser_use_tab/);
  assert.match((await ok("browser_use_tab", { tab_id: userTab })).text, /loaded again in the background/);
  await ok("browser_release_tab", { tab_id: userTab });
  passed("unloaded tabs");

  // close_all_tabs closes this task's tabs and only those: another session's
  // tab stays, and so does the user's.
  const otherTask = tabIdOf(await ok("browser_open_tab", { url: `${base}/slow`, session_id: "zen-e2e-other" }));
  assert.match((await ok("browser_close_all_tabs", {})).text, /closed \d+ agent tabs?/);
  const remaining = await helper("return (await browser.tabs.query({})).map((tab) => tab.id);");
  assert.ok(remaining.includes(userTab) && remaining.includes(otherTask), "the user's and another session's tabs stay open");
  assert.ok(!remaining.includes(combo) && !remaining.includes(opened), "this session's tabs closed");
  passed("close_all_tabs");

  // A restarted server is reachable on its first call. Like Chrome, it does
  // not own the tabs the previous process opened.
  server.kill("SIGKILL");
  await delay(200);
  await startServer();
  const [restarted, restartMs] = await timed(() => tool("browser_list_tabs", { all: true }));
  assert.ok(!restarted.error, `the first call after a restart works: ${restarted.text}`);
  assert.match((await ok("browser_close_all_tabs", { session_id: "zen-e2e-other" })).text, /nothing to clean up/);
  passed(`first call after a server restart (${restartMs} ms)`);
  console.log("Zen end-to-end tests passed");
} finally {
  await cleanup();
}
