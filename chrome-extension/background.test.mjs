// Ownership tests for the extension, against a fake Chrome.
//
//   node chrome-extension/background.test.mjs
//
// Adoption is the reason this file exists. Once `use_tab` can hand the agent a
// tab the user opened, a bookkeeping slip stops being a cosmetic bug and starts
// closing the user's work, so the rules that protect an adopted tab — never
// grouped, never activated, never closed by cleanup — are pinned here.

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, "background.js"), "utf8");

// ── fake Chrome ─────────────────────────────────────────────────────────────

let nextTabId = 100;
let nextGroupId = 1;
const tabs = new Map();
const groups = new Map();
const removed = [];
const executed = [];
const storage = {};
/** Every native port the extension opened, newest last. */
const ports = [];
const EMBEDDED_HOST = "dev.deskhand.embedded";
const STANDALONE_HOST = "dev.deskhand.desktop";
/** The live port for a host: the one a bridge would be talking to. */
const portFor = (host) => ports.findLast((p) => p.host === host);
let alarmListener = null;
/** Page and Log events the extension subscribed to. */
let debuggerEventListener = null;
let tabRemovedListener = null;
/** runtime.onMessage listeners, so tests can play the prompt page. */
const messageListeners = [];
/** Popup windows the extension opened, and the ones it closed. */
const openedWindows = [];
const closedWindows = [];
const focusedWindows = [];
let windowRemovedListener = null;
/**
 * What a page answers to Runtime.evaluate. Tests swap this to play a page;
 * by default every expression returns an empty object.
 */
let pageEval = () => ({ result: { value: {} } });
let connects = 0;
let sent = [];
/** Tabs the extension attached the debugger to, in order. */
const attaches = [];
let debuggerDetachListener = null;
let tabCreatedListener = null;

/** A tab the page opened (target=_blank, window.open), as Chrome reports it. */
function openChild(openerTabId, url = "https://shop.example/terms") {
  const child = makeTab({ url });
  child.openerTabId = openerTabId;
  tabCreatedListener(child);
  return child.id;
}

// Most tests drive the embedded host's port; the multi-host tests pick one.
const nativeListener = (msg) => portFor(EMBEDDED_HOST).onMessageListener(msg);
const disconnectListener = () => portFor(EMBEDDED_HOST).onDisconnectListener();

function makeTab({ url = "about:blank", title = "t", active = false, favIconUrl = "" }) {
  const id = nextTabId++;
  tabs.set(id, { id, url, title, active, favIconUrl, windowId: 1, groupId: -1 });
  return tabs.get(id);
}

const chrome = {
  runtime: {
    connectNative: (host) => {
      connects++;
      const nativePort = {
        host,
        sent: [],
        onMessageListener: null,
        onDisconnectListener: null,
        onMessage: { addListener: (fn) => { nativePort.onMessageListener = fn; } },
        onDisconnect: { addListener: (fn) => { nativePort.onDisconnectListener = fn; } },
        postMessage: (message) => {
          nativePort.sent.push(message);
          sent.push(message);
        },
      };
      ports.push(nativePort);
      return nativePort;
    },
    onStartup: { addListener() {} },
    onInstalled: { addListener() {} },
    onMessage: { addListener: (fn) => messageListeners.push(fn) },
    lastError: null,
    getURL: (file) => `chrome-extension://fake/${file}`,
  },
  alarms: { create() {}, onAlarm: { addListener: (fn) => { alarmListener = fn; } } },
  storage: {
    session: {
      get: async (key) => (key in storage ? { [key]: storage[key] } : {}),
      set: async (entries) => Object.assign(storage, entries),
    },
  },
  tabs: {
    create: async ({ url }) => makeTab({ url }),
    get: async (id) => {
      if (!tabs.has(id)) throw new Error(`no tab ${id}`);
      return tabs.get(id);
    },
    query: async (q) =>
      [...tabs.values()].filter((tab) =>
        q.groupId !== undefined
          ? tab.groupId === q.groupId
          : q.active !== undefined
            ? tab.active && tab.windowId === q.windowId
            : true,
      ),
    remove: async (id) => {
      if (!tabs.has(id)) throw new Error("gone");
      removed.push(id);
      tabs.delete(id);
    },
    update: async (id, props) => Object.assign(tabs.get(id), props),
    group: async ({ tabIds, groupId }) => {
      const id = groupId ?? nextGroupId++;
      if (!groups.has(id)) groups.set(id, {});
      for (const tabId of tabIds) tabs.get(tabId).groupId = id;
      return id;
    },
    ungroup: async (ids) => ids.forEach((id) => { tabs.get(id).groupId = -1; }),
    onUpdated: { addListener() {}, removeListener() {} },
    onRemoved: { addListener: (fn) => { tabRemovedListener = fn; } },
    onCreated: { addListener: (fn) => { tabCreatedListener = fn; } },
  },
  tabGroups: {
    get: async (id) => {
      if (!groups.has(id)) throw new Error("no group");
      return groups.get(id);
    },
    update: async (id, props) => Object.assign(groups.get(id), props),
  },
  debugger: {
    attach: async ({ tabId }) => {
      attaches.push(tabId);
    },
    detach: async () => {},
    onDetach: { addListener: (fn) => { debuggerDetachListener = fn; } },
    onEvent: { addListener: (fn) => { debuggerEventListener = fn; } },
    sendCommand: async (target, method, params) => {
      if (method === 'Runtime.evaluate' && params.expression?.includes('ordinaryTextEntryGuard')) return {result:{value:{allowed:!textFocusSecure,reason:'secure field: use browser_request_credentials'}}};
      if (method === 'Input.insertText') insertedTextCalls++;
      return pageEval(method, params ?? {}, target.tabId);
    },
  },
  windows: {
    create: async (options) => {
      const win = { id: 900 + openedWindows.length, ...options };
      openedWindows.push(win);
      return win;
    },
    remove: async (id) => {
      closedWindows.push(id);
    },
    update: async (id, props) => {
      focusedWindows.push({ id, ...props });
      return { id, ...props };
    },
    onRemoved: { addListener: (fn) => { windowRemovedListener = fn; } },
  },
  scripting: {
    executeScript: async ({ target, func, args }) =>
      executed.push({ tabId: target.tabId, fn: func.name, args }),
  },
};

// The favicon badge inlines the cursor PNG and the site's icon as data URLs.
const fetched = [];
async function fetch(url) {
  fetched.push(url);
  return {
    ok: true,
    headers: { get: () => "image/png" },
    arrayBuffer: async () => new Uint8Array([137, 80, 78, 71]).buffer,
  };
}

// URL is not an enumerable global, so the spread below would leave it out.
const extensionContext = vm.createContext({ ...globalThis, URL, crypto:globalThis.crypto, TextEncoder, chrome, console, fetch, importScripts:()=>{} });
vm.runInContext(fs.readFileSync(path.join(here,"draft-preservation-core.js"),"utf8"),extensionContext);
vm.runInContext(source, extensionContext, {
  filename: "background.js",
});

// ── driving it ──────────────────────────────────────────────────────────────

let textFocusSecure = false;
let insertedTextCalls = 0;
let nextRequestId = 0;
async function call(command, params = {}) {
  const id = ++nextRequestId;
  // The extension's native-port listener is fire-and-forget, so poll for the reply.
  nativeListener({ id, command, params: { clientId: "agentA", ...params } });
  let reply;
  for (let tick = 0; tick < 40 && !reply; tick++) {
    await new Promise((resume) => setTimeout(resume, 10));
    reply = sent.find((message) => message.id === id);
  }
  if (!reply) throw new Error(`no reply to ${command}`);
  if (!reply.ok) throw new Error(reply.error);
  return reply.result;
}

/** Fire several commands in one tick, the way concurrent MCP calls arrive. */
async function callAll(requests) {
  const ids = requests.map(([command, params]) => {
    const id = ++nextRequestId;
    nativeListener({ id, command, params: { clientId: "agentA", ...params } });
    return id;
  });
  const replies = [];
  for (const id of ids) {
    let reply;
    for (let tick = 0; tick < 500 && !reply; tick++) {
      await new Promise((resume) => setImmediate(resume));
      reply = sent.find((message) => message.id === id);
    }
    if (!reply) throw new Error(`no reply to request ${id}`);
    replies.push(reply);
  }
  return replies;
}

async function refuses(command, params) {
  try {
    await call(command, params);
  } catch (error) {
    return error.message;
  }
  throw new Error(`${command} was supposed to fail`);
}

const checks = [];
const test = (name, body) => checks.push([name, body]);

// ── tests ───────────────────────────────────────────────────────────────────

const userTab = makeTab({ url: "https://shop.example/checkout", title: "Checkout", active: true, favIconUrl: "https://shop.example/f.ico" });
const chromePage = makeTab({ url: "chrome://settings", title: "Settings" });
let agentTab;

test("open_tab still lands in the agent's group", async () => {
  agentTab = await call("open_tab", { url: "https://example.com" });
  assert.ok(agentTab.tabId);
  assert.notEqual(tabs.get(agentTab.tabId).groupId, -1);
});

test("the group reads as the product and is told apart by a stable colour", async () => {
  const group = groups.get(tabs.get(agentTab.tabId).groupId);
  assert.equal(group.title, "Deskhand");
  const again = await call("open_tab", { url: "https://example.net" });
  assert.equal(tabs.get(again.tabId).groupId, tabs.get(agentTab.tabId).groupId);
  const other = await call("open_tab", { url: "https://example.edu", clientId: "agentC" });
  const otherGroup = groups.get(tabs.get(other.tabId).groupId);
  assert.equal(otherGroup.title, "Deskhand");
  // Colour is hashed from the client id, so the same id always gets it back.
  assert.equal(typeof group.color, "string");
  assert.equal(typeof otherGroup.color, "string");
  await call("close_tab", { tabId: again.tabId });
  await call("close_all_tabs", { clientId: "agentC" });
});

test("agent tabs wear the pointer over the site's own icon", async () => {
  const badge = executed.findLast(
    (call) => call.tabId === agentTab.tabId && call.fn === "applyFavicon",
  );
  assert.ok(badge, "applyFavicon was injected");
  const svg = decodeURIComponent(badge.args[0].slice("data:image/svg+xml,".length));
  assert.match(svg, /agent-favicon-badge/);
  // Both layers are inlined: an SVG used as an image fetches nothing itself.
  assert.doesNotMatch(svg, /chrome-extension:\/\//);
  assert.ok(fetched.some((url) => url.endsWith("icons/cursor-224.png")));
});

test("the in-page agent pointer uses the compact visual scale", () => {
  assert.match(source, /const CURSOR_VISUAL_SCALE = 0\.8;/);
  assert.match(source, /visualScale \* breathe/);
});

test("the in-page cursor starts fading promptly after the agent stops", () => {
  const fadeDelay = vm.runInContext("CURSOR_TASK_FADE_MS", extensionContext);
  assert.ok(fadeDelay <= 1000, `cursor remains fully visible for ${fadeDelay}ms after the tool returns`);
});

test("list_tabs defaults to the agent's tabs only", async () => {
  const listed = await call("list_tabs");
  assert.equal(listed.scope, "agent");
  // Values cross the vm realm boundary, so compare scalars rather than shapes.
  assert.equal(listed.tabs.length, 1);
  assert.equal(listed.tabs[0].tabId, agentTab.tabId);
});

test("list_tabs all=true shows the whole browser with ownership", async () => {
  const listed = await call("list_tabs", { all: true });
  assert.equal(listed.scope, "all");
  const byId = Object.fromEntries(listed.tabs.map((tab) => [tab.tabId, tab]));
  assert.equal(byId[userTab.id].owned, false);
  assert.equal(byId[userTab.id].attachable, true);
  assert.equal(byId[agentTab.tabId].owned, true);
  assert.equal(byId[chromePage.id].attachable, false);
});

test("background-only mode refuses forced tab focus before changing the foreground", async () => {
  const beforeFocus = focusedWindows.length;
  const error = await refuses("select_tab", {
    tabId: agentTab.tabId,
    bringToFront: true,
    backgroundOnly: true,
  });
  assert.match(error, /foreground_required/);
  assert.equal(tabs.get(userTab.id).active, true);
  assert.notEqual(tabs.get(agentTab.tabId).active, true);
  assert.equal(focusedWindows.length, beforeFocus);
});

test("use_tab adopts in place: no group move, no activation, no reload", async () => {
  const adopted = await call("use_tab", { tabId: userTab.id });
  assert.equal(adopted.adopted, true);
  assert.equal(adopted.url, "https://shop.example/checkout");
  assert.equal(tabs.get(userTab.id).groupId, -1);
  assert.equal(tabs.get(userTab.id).active, true);
  assert.ok(executed.some((call) => call.tabId === userTab.id && call.fn === "applyFavicon"));
  assert.ok(executed.some((call) => call.tabId === userTab.id && call.fn === "applyTabGlow"));
});

test("an adopted tab accepts interaction", async () => {
  await call("snapshot", { tabId: userTab.id });
});

test("Chrome's own pages are refused with a reason", async () => {
  assert.match(await refuses("use_tab", { tabId: chromePage.id }), /does not allow automating/);
});

test("a tab another agent holds cannot be taken", async () => {
  const contested = makeTab({ url: "https://other.example" });
  await call("use_tab", { tabId: contested.id, clientId: "agentB" });
  assert.match(await refuses("use_tab", { tabId: contested.id }), /another agent/);
});

test("close_tab releases an adopted tab instead of closing it", async () => {
  const result = await call("close_tab", { tabId: userTab.id });
  assert.equal(result.released, userTab.id);
  assert.ok(tabs.has(userTab.id));
  assert.ok(!removed.includes(userTab.id));
  assert.ok(executed.some(
    (call) => call.tabId === userTab.id && call.fn === "restoreFavicon",
  ));
  assert.ok(executed.some(
    (call) => call.tabId === userTab.id && call.fn === "removeTabGlow",
  ));
});

test("a released tab is no longer the agent's", async () => {
  assert.match(await refuses("snapshot", { tabId: userTab.id }), /not one of this agent's tabs/);
});

test("cleanup closes the agent's tabs and releases the user's", async () => {
  await call("use_tab", { tabId: userTab.id });
  const result = await call("close_all_tabs");
  assert.equal(result.closed, 1);
  assert.equal(result.released, 1);
  assert.ok(!tabs.has(agentTab.tabId));
  assert.ok(tabs.has(userTab.id));
});

test("release_tab points agent-created tabs at close_tab", async () => {
  const own = await call("open_tab", { url: "https://example.org" });
  assert.match(await refuses("release_tab", { tabId: own.tabId }), /close it with close_tab/);
});

// ── concurrent tasks ────────────────────────────────────────────────────────

test("two sessions in one MCP process get separate groups and tabs", async () => {
  const one = await call("open_tab", { url: "https://one.example", sessionId: "thread-1" });
  const two = await call("open_tab", { url: "https://two.example", sessionId: "thread-2" });
  const groupOne = tabs.get(one.tabId).groupId;
  const groupTwo = tabs.get(two.tabId).groupId;
  assert.notEqual(groupOne, -1);
  assert.notEqual(groupOne, groupTwo);
  assert.equal(groups.get(groupOne).title, "Deskhand · thread-1");
  const listed = await call("list_tabs", { sessionId: "thread-1" });
  assert.equal(listed.tabs.length, 1);
  assert.equal(listed.tabs[0].tabId, one.tabId);
  // Neither the other session nor the process's default session can drive it.
  assert.match(await refuses("snapshot", { tabId: one.tabId, sessionId: "thread-2" }), /not one of this agent's tabs/);
  assert.match(await refuses("snapshot", { tabId: one.tabId }), /not one of this agent's tabs/);
  assert.match(await refuses("use_tab", { tabId: one.tabId, sessionId: "thread-2" }), /another agent/);
  for (const sessionId of ["thread-1", "thread-2"]) await call("close_all_tabs", { sessionId });
});

test("close_all_tabs in one session leaves the other session's tabs", async () => {
  const keep = await call("open_tab", { url: "https://keep.example", sessionId: "keep" });
  const drop = await call("open_tab", { url: "https://drop.example", sessionId: "drop" });
  const result = await call("close_all_tabs", { sessionId: "drop" });
  assert.equal(result.closed, 1);
  assert.ok(!tabs.has(drop.tabId));
  assert.ok(tabs.has(keep.tabId));
  await call("close_all_tabs", { sessionId: "keep" });
  assert.ok(!tabs.has(keep.tabId));
});

test("process cleanup closes all of its sessions and none of a peer's", async () => {
  const a1 = await call("open_tab", { url: "https://a1.example", clientId: "procA", sessionId: "s1" });
  const a2 = await call("open_tab", { url: "https://a2.example", clientId: "procA" });
  const b1 = await call("open_tab", { url: "https://b1.example", clientId: "procB", sessionId: "s1" });
  const result = await call("close_client_tabs", { clientId: "procA" });
  assert.equal(result.closed, 2);
  assert.ok(!tabs.has(a1.tabId));
  assert.ok(!tabs.has(a2.tabId));
  assert.ok(tabs.has(b1.tabId), "same session id in another process is a different task");
  await call("close_client_tabs", { clientId: "procB" });
  assert.ok(!tabs.has(b1.tabId));
});

test("process cleanup also catches an open still waiting in its queue", async () => {
  const before = new Set(tabs.keys());
  const [opened, cleaned] = await callAll([
    ["open_tab", { url: "https://late.example", clientId: "procC", sessionId: "late" }],
    ["close_client_tabs", { clientId: "procC" }],
  ]);
  assert.ok(opened.ok);
  assert.ok(cleaned.ok);
  assert.ok(!tabs.has(opened.result.tabId));
  assert.deepEqual([...tabs.keys()].filter((id) => !before.has(id)), []);
});

test("two agents racing for one user tab: exactly one wins", async () => {
  const contested = makeTab({ url: "https://race.example" });
  const replies = await callAll([
    ["use_tab", { tabId: contested.id, clientId: "racer1" }],
    ["use_tab", { tabId: contested.id, clientId: "racer2" }],
  ]);
  assert.equal(replies.filter((reply) => reply.ok).length, 1);
  assert.match(replies.find((reply) => !reply.ok).error, /another agent/);
  for (const clientId of ["racer1", "racer2"]) await call("close_all_tabs", { clientId });
});

test("concurrent opens in one session share a single group", async () => {
  const replies = await callAll([1, 2, 3].map((n) =>
    ["open_tab", { url: `https://burst${n}.example`, sessionId: "burst" }]));
  const groupIds = new Set(replies.map((reply) => tabs.get(reply.result.tabId).groupId));
  assert.equal(groupIds.size, 1);
  await call("close_all_tabs", { sessionId: "burst" });
});

test("a bad session_id is refused", async () => {
  assert.match(await refuses("list_tabs", { sessionId: "  " }), /session_id must be/);
  assert.match(await refuses("list_tabs", { sessionId: "x".repeat(129) }), /session_id must be/);
  assert.match(await refuses("list_tabs", { sessionId: 7 }), /session_id must be/);
});

test("losing the native host keeps every task's tabs and reconnects", async () => {
  const survivor = await call("open_tab", { url: "https://survive.example", clientId: "procD", sessionId: "s" });
  const before = connects;
  disconnectListener();
  await new Promise((resume) => setTimeout(resume, 1100));
  assert.ok(tabs.has(survivor.tabId));
  assert.equal(connects, before + 1);
  // Ownership survived the reconnect, so the task can keep driving its tab.
  await call("snapshot", { tabId: survivor.tabId, clientId: "procD", sessionId: "s" });
  await call("close_client_tabs", { clientId: "procD" });
});

// ── several bridges ─────────────────────────────────────────────────────────

/** Send a command down one host's port and wait for the reply on that port. */
async function callVia(host, command, params) {
  const id = ++nextRequestId;
  const nativePort = portFor(host);
  nativePort.onMessageListener({ id, command, params });
  let reply;
  for (let tick = 0; tick < 500 && !reply; tick++) {
    await new Promise((resume) => setImmediate(resume));
    reply = nativePort.sent.find((message) => message.id === id);
  }
  if (!reply) throw new Error(`no reply to ${command} on ${host}`);
  return reply;
}

test("every configured host is connected, not just the first that answers", async () => {
  // An embedding app's bundled server and a standalone server are separate bridges;
  // connecting to one only left the other without a browser.
  assert.ok(portFor(EMBEDDED_HOST));
  assert.ok(portFor(STANDALONE_HOST));
});

test("each bridge is answered on its own port and keeps its own tabs", async () => {
  const mine = await callVia(STANDALONE_HOST, "open_tab", { url: "https://standalone.example", clientId: "standalone-proc" });
  assert.ok(mine.ok);
  assert.ok(!portFor(EMBEDDED_HOST).sent.some((message) => message.id === mine.id), "reply stayed on its port");
  const theirs = await callVia(EMBEDDED_HOST, "open_tab", { url: "https://embedded.example", clientId: "embedded-proc" });
  assert.ok(theirs.ok);
  assert.notEqual(tabs.get(mine.result.tabId).groupId, tabs.get(theirs.result.tabId).groupId);
  // Neither bridge's agent can drive, adopt or clean up the other's tab.
  const drive = await callVia(EMBEDDED_HOST, "snapshot", { tabId: mine.result.tabId, clientId: "embedded-proc" });
  assert.match(drive.error, /not one of this agent's tabs/);
  const adopt = await callVia(EMBEDDED_HOST, "use_tab", { tabId: mine.result.tabId, clientId: "embedded-proc" });
  assert.match(adopt.error, /another agent/);
  const cleanup = await callVia(EMBEDDED_HOST, "close_client_tabs", { clientId: "embedded-proc" });
  assert.equal(cleanup.result.closed, 1);
  assert.ok(tabs.has(mine.result.tabId));
  assert.ok(!tabs.has(theirs.result.tabId));
  await callVia(STANDALONE_HOST, "close_client_tabs", { clientId: "standalone-proc" });
  assert.ok(!tabs.has(mine.result.tabId));
});

test("one bridge dropping leaves the other connected", async () => {
  const standalone = portFor(STANDALONE_HOST);
  const before = connects;
  disconnectListener();
  assert.equal(portFor(STANDALONE_HOST), standalone);
  const still = await callVia(STANDALONE_HOST, "list_tabs", { clientId: "standalone-proc" });
  assert.ok(still.ok);
  await new Promise((resume) => setTimeout(resume, 1100));
  assert.equal(connects, before + 1, "only the dropped host reconnected");
});

test("a host that is not installed waits for the alarm instead of retrying", async () => {
  const before = connects;
  chrome.runtime.lastError = { message: "Specified native messaging host not found." };
  portFor(STANDALONE_HOST).onDisconnectListener();
  chrome.runtime.lastError = null;
  await new Promise((resume) => setTimeout(resume, 1100));
  assert.equal(connects, before, "no quick retry");
  alarmListener({ name: "cu-reconnect" });
  assert.equal(connects, before + 1, "the minute alarm tries again");
  assert.ok(portFor(STANDALONE_HOST).onMessageListener);
});

test("diagnostics record worker starts, alarms and every host link change", async () => {
  chrome.runtime.lastError = { message: "Native host has exited." };
  portFor(STANDALONE_HOST).onDisconnectListener();
  chrome.runtime.lastError = null;
  alarmListener({ name: "cu-reconnect" });
  const { events, alarms } = await call("diagnostics");
  const kinds = events.map((event) => event.kind);
  assert.equal(kinds[0], "worker-start", "the log begins when the service worker evaluates");
  assert.ok(kinds.includes("connect"));
  const dropped = events.find((event) => event.kind === "disconnect" && event.error === "Native host has exited.");
  assert.equal(dropped?.host, STANDALONE_HOST, "a dropped link names its host and Chrome's reason");
  assert.ok(events.some((event) => event.kind === "alarm" && event.name === "cu-reconnect"));
  assert.ok(events.every((event) => Number.isFinite(event.at)), "every event is timestamped");
  assert.ok(Array.isArray(alarms), "the live alarm schedule is reported");
  assert.ok(storage.cuDiagnostics.length >= events.length - 1, "the log survives the worker sleeping");
});

// ── reading, return_state, site rules, credentials ─────────────────────────

let pageTab;
test("a fresh agent tab for the page tests", async () => {
  pageTab = (await call("open_tab", { url: "https://shop.example/login" })).tabId;
  assert.ok(pageTab);
});

/** Like call(), but for commands that wait on timers (settling, prompts). */
async function callAndWait(command, params = {}, beforeReply = async () => {}) {
  const id = ++nextRequestId;
  nativeListener({ id, command, params: { clientId: "agentA", ...params } });
  await beforeReply();
  for (let waited = 0; waited < 5000; waited += 10) {
    const reply = sent.find((message) => message.id === id);
    if (reply) {
      if (!reply.ok) throw new Error(reply.error);
      return reply.result;
    }
    await new Promise((resume) => setTimeout(resume, 10));
  }
  throw new Error(`no reply to ${command}`);
}

/** Wait until the extension has opened another prompt window, and return its id. */
async function nextPrompt(count) {
  for (let waited = 0; waited < 3000 && openedWindows.length < count; waited += 5) {
    await new Promise((resume) => setTimeout(resume, 5));
  }
  const win = openedWindows[count - 1];
  if (!win) throw new Error("no prompt window opened");
  assert.match(win.url, /^chrome-extension:\/\/fake\/prompt\.html#/);
  return win.url.split("#")[1];
}

/** Talk to the extension the way prompt.html does. */
function fromPrompt(message, url = "chrome-extension://fake/prompt.html#x") {
  let response;
  for (const listener of messageListeners) listener(message, { url }, (value) => { response = value; });
  return response;
}

test("read returns the page text in chunks and says where to continue", async () => {
  const text = "# Title\n" + "word ".repeat(100).trim();
  pageEval = (method, params) =>
    params.expression?.includes("readPageInPage")
      ? { result: { value: { title: "Doc", url: "https://docs.example/a", text, links: [] } } }
      : { result: { value: {} } };
  const first = await call("read", { tabId: pageTab, maxChars: 50 });
  assert.equal(first.text.length, 50);
  assert.equal(first.end, 50);
  assert.equal(first.total, text.length);
  const rest = await call("read", { tabId: pageTab, offset: 50, maxChars: 100000 });
  assert.equal(first.text + rest.text, text);
  pageEval = () => ({ result: { value: {} } });
});

test("read with a query keeps matching lines, their neighbours and their heading", async () => {
  const text = ["# Pricing", "intro", "", "Pro costs $20", "after", "", "# Other", "unrelated", "more"].join("\n");
  pageEval = () => ({ result: { value: { title: "P", url: "https://p.example/", text } } });
  const found = await call("read", { tabId: pageTab, query: "costs" });
  assert.equal(found.matches, 1);
  assert.match(found.text, /# Pricing/);
  assert.match(found.text, /Pro costs \$20/);
  assert.doesNotMatch(found.text, /unrelated/);
  pageEval = () => ({ result: { value: {} } });
});

test("return_state attaches a fresh snapshot to an action", async () => {
  pageEval = (method, params) => {
    const expression = params.expression ?? "";
    if (expression.includes("byIndex(3)")) return { result: { value: { ok: true, tag: "button", x: 5, y: 5 } } };
    if (expression.includes("queryAll(document, sel")) {
      return { result: { value: { title: "After", url: "https://shop.example/next", elements: [{ i: 0, tag: "a", label: "Next" }] } } };
    }
    return { result: { value: {} } };
  };
  const plain = await callAndWait("click", { tabId: pageTab, index: 3 });
  assert.equal(plain.snapshot, undefined, "no snapshot unless asked");
  const withState = await callAndWait("click", { tabId: pageTab, index: 3, returnState: true });
  assert.equal(withState.snapshot.title, "After");
  assert.equal(withState.readiness.status, "not_requested", "tab.complete must not claim SPA readiness");
  pageEval = () => ({ result: { value: {} } });
});

test("every stateful action forwards an explicit wait and preserves its successful result", async () => {
  for (const [command, args] of [["click", { index: 3 }], ["type", { text: "hello" }], ["press", { key: "Enter" }], ["navigate", { url: "https://shop.example/next" }]]) {
    let observations = 0;
    pageEval = (_method, params) => {
      const expression = params.expression ?? "";
      if (expression.includes("visibleSelectorInPage")) {
        observations++;
        return { result: { value: { met: observations >= 2 } } };
      }
      if (expression.includes("byIndex(3)")) return { result: { value: { ok: true, tag: "button", x: 5, y: 5 } } };
      if (expression.includes("queryAll(document, sel")) return { result: { value: { title: "Ready", elements: [] } } };
      return { result: { value: {} } };
    };
    const result = await callAndWait(command, { tabId: pageTab, ...args, returnState: true, waitForSelector: "#ready", waitTimeoutMs: 1000 });
    assert.equal(result.readiness.status, "met", command);
    assert.equal(result.snapshot.title, "Ready", command);
    assert.equal(observations, 2, command);
  }
  pageEval = () => ({ result: { value: {} } });
});

test("snapshot waits without another action, including an immediate timeout", async () => {
  let actions = 0;
  pageEval = (method, params) => {
    const expression = params.expression ?? "";
    if (method.startsWith("Input.") || expression.includes(".byIndex(")) actions++;
    if (expression.includes("visibleSelectorInPage")) return { result: { value: { met: false } } };
    return { result: { value: { title: "Current", elements: [] } } };
  };
  const result = await callAndWait("snapshot", { tabId: pageTab, waitForSelector: "#missing", waitTimeoutMs: 0 });
  assert.equal(result.readiness.status, "timeout");
  assert.equal(result.title, "Current");
  assert.equal(actions, 0);
  pageEval = () => ({ result: { value: {} } });
});

test("invalid wait contracts are rejected before any stateful action", async () => {
  let sideEffects = 0;
  const before = tabs.get(pageTab).url;
  pageEval = () => { sideEffects++; return { result: { value: {} } }; };
  const invalid = [
    { waitForSelector: "#ready" },
    { returnState: true, waitForSelector: "" },
    { returnState: true, waitForSelector: 1 },
    { returnState: true, waitForSelector: "x".repeat(2001) },
    { returnState: true, waitTimeoutMs: 100 },
    { returnState: true, waitForSelector: 'input[type=password][value^="a"]' },
    { returnState: true, waitForSelector: 'form:has(input[VALUE*="x"])' },
    { returnState: true, waitForSelector: "input[\\76 alue^=a]" },
    { returnState: true, waitForSelector: "input[*|value]" },
    ...[-1, 10001, 0.5, "100"].map((waitTimeoutMs) => ({ returnState: true, waitForSelector: "#ready", waitTimeoutMs })),
  ];
  for (const command of ["click", "type", "press", "navigate"]) {
    for (const params of invalid) {
      const error = await refuses(command, { tabId: pageTab, index: 3, text: "x", key: "Enter", url: "https://changed.example", ...params });
      assert.match(error, /wait_for_selector|wait_timeout_ms/);
    }
  }
  assert.equal(sideEffects, 0);
  assert.equal(tabs.get(pageTab).url, before);
  pageEval = () => ({ result: { value: {} } });
});

test("a readiness evaluation error is not reported as a failed click", async () => {
  let clicks = 0;
  pageEval = (_method, params) => {
    const expression = params.expression ?? "";
    if (expression.includes("byIndex(3)")) {
      // The lookup, then the press itself.
      if (expression.includes("'pointerdown'")) clicks++;
      return { result: { value: { ok: true, x: 5, y: 5 } } };
    }
    if (expression.includes("visibleSelectorInPage")) return { result: { value: { error: "invalid CSS selector" } } };
    return { result: { value: { title: "Current", elements: [] } } };
  };
  const result = await callAndWait("click", { tabId: pageTab, index: 3, returnState: true, waitForSelector: "[" });
  assert.equal(result.ok, true);
  assert.equal(result.readiness.status, "error");
  assert.equal(result.readiness.error, "invalid CSS selector");
  assert.equal(clicks, 1);
  pageEval = () => ({ result: { value: {} } });
});

test("a readiness transport failure preserves the successful action and current snapshot", async () => {
  let clicks = 0;
  pageEval = (_method, params) => {
    const expression = params.expression ?? "";
    if (expression.includes("byIndex(3)")) {
      // The lookup, then the press itself.
      if (expression.includes("'pointerdown'")) clicks++;
      return { result: { value: { ok: true, x: 5, y: 5 } } };
    }
    if (expression.includes("visibleSelectorInPage")) throw new Error("readiness transport unavailable");
    return { result: { value: { title: "Current", elements: [] } } };
  };
  const result = await callAndWait("click", { tabId: pageTab, index: 3, returnState: true, waitForSelector: "#ready", waitTimeoutMs: 300 });
  assert.equal(result.ok, true);
  assert.equal(result.readiness.status, "error");
  assert.equal(result.readiness.error, "readiness transport unavailable");
  assert.equal(result.snapshot.title, "Current");
  assert.equal(clicks, 1);
  pageEval = () => ({ result: { value: {} } });
});

test("an explicit wait rechecks site rules before each selector observation", async () => {
  const tab = tabs.get(pageTab);
  const before = tab.url;
  let observations = 0;
  pageEval = (_method, params) => {
    if ((params.expression ?? "").includes("visibleSelectorInPage")) {
      observations++;
      tab.url = "https://bank.example/accounts";
      return { result: { value: { met: false } } };
    }
    return { result: { value: {} } };
  };
  const error = await callAndWait("snapshot", { tabId: pageTab, waitForSelector: "#ready", waitTimeoutMs: 1000, sites: [{ pattern: "bank.example", rule: "block" }] }).then(
    () => "expected refusal", (failure) => failure.message,
  );
  assert.match(error, /blocked by the user's Computer Use policy/);
  assert.equal(observations, 1, "a selector was evaluated after the redirect was blocked");
  tab.url = before;
  pageEval = () => ({ result: { value: {} } });
});

test("navigation loading is bounded and is not confused with an explicit condition", async () => {
  const tab = tabs.get(pageTab);
  tab.status = "loading";
  const start = Date.now();
  const result = await vm.runInContext(`settle(${pageTab}, 0, 25)`, extensionContext);
  assert.equal(result.status, "timeout");
  assert.equal(result.condition, "document_load");
  assert.ok(Date.now() - start < 500);
  tab.status = "complete";
});

test("changes_only is refused with paging and without return_state, before any input", async () => {
  const evaluated = [];
  pageEval = (method, params) => {
    evaluated.push({ method, expression: params.expression ?? "" });
    return { result: { value: {} } };
  };
  assert.match(await refuses("snapshot", { tabId: pageTab, changesOnly: true, offset: 5 }), /changes_only cannot be combined with offset or limit/);
  assert.match(await refuses("snapshot", { tabId: pageTab, changesOnly: true, limit: 5 }), /changes_only cannot be combined with offset or limit/);
  assert.match(await refuses("click", { tabId: pageTab, index: 1, changesOnly: true }), /changes_only requires return_state=true on actions/);
  assert.equal(evaluated.length, 0, "nothing reached the page");
  pageEval = () => ({ result: { value: {} } });
});

test("snapshots carry a hashed caller key, never the raw client id", async () => {
  const evaluated = [];
  pageEval = (method, params) => {
    const expression = params.expression ?? "";
    evaluated.push(expression);
    if (expression.includes("byIndex(3)")) return { result: { value: { ok: true, tag: "button", x: 5, y: 5 } } };
    return { result: { value: { title: "T", url: "https://shop.example/", elements: [] } } };
  };
  await callAndWait("snapshot", { tabId: pageTab, changesOnly: true });
  await callAndWait("click", { tabId: pageTab, index: 3, returnState: true, changesOnly: true });
  const { createHmac } = await import("node:crypto");
  assert.match(storage.callerSecret, /^[0-9a-f]{64}$/, "a random per-install secret is kept in storage.session");
  const key = createHmac("sha256", Buffer.from(storage.callerSecret, "hex")).update("agentA").digest("hex").slice(0, 16);
  assert.notEqual(key, (await import("node:crypto")).createHash("sha256").update("agentA").digest("hex").slice(0, 16), "not a bare hash");
  const snaps = evaluated.filter((e) => e.includes("changesOnly"));
  assert.ok(snaps.length >= 2);
  for (const e of snaps) {
    assert.ok(e.includes(`"caller":"${key}"`), "hashed caller present");
    assert.ok(e.includes('"changesOnly":true'));
    assert.ok(!e.includes("agentA"), "raw client id absent");
  }
  pageEval = () => ({ result: { value: {} } });
});

test("expect_label reaches the click, hover and select lookups", async () => {
  const evaluated = [];
  pageEval = (method, params) => {
    evaluated.push(params.expression ?? "");
    return { result: { value: { ok: false, error: "x" } } };
  };
  for (const command of ["click", "hover", "select_option"]) {
    evaluated.length = 0;
    await call(command, { tabId: pageTab, index: 2, values: ["a"], expectLabel: "Pay now" }).catch(() => {});
    assert.ok(evaluated.some((e) => e.includes('"Pay now"')), `${command} passes expectLabel`);
  }
  pageEval = () => ({ result: { value: {} } });
});

test("a coordinate click with expect_label is refused before anything is sent", async () => {
  const evaluated = [];
  pageEval = (method, params) => {
    evaluated.push(method);
    return { result: { value: {} } };
  };
  assert.match(await refuses("click", { tabId: pageTab, x: 5, y: 6, expectLabel: "Pay" }), /^expect_label needs an index from browser_snapshot$/);
  assert.equal(evaluated.length, 0, "no debugger command (page script or input) was sent");
  pageEval = () => ({ result: { value: {} } });
});

test("a click index that is not a plain number never reaches the page as script", async () => {
  const evaluated = [];
  pageEval = (method, params) => {
    evaluated.push(params.expression ?? "");
    return { result: { value: { ok: true, x: 1, y: 1 } } };
  };
  const payload = `0"]'); globalThis.leaked = 1; ('`;
  for (const index of [payload, 1.5, -1, { toString: () => "0" }]) {
    const error = await refuses("click", { tabId: pageTab, index });
    assert.match(error, /index must be an element index/);
  }
  assert.ok(!evaluated.some((expression) => expression.includes("leaked")), "the payload was evaluated");
  pageEval = () => ({ result: { value: {} } });
});

/**
 * Play a page for an indexed click: `found` is what the element lookup says,
 * `seen` what the probe saw after the hover and after the press. Records the
 * real input sent and whether the press was played as page events.
 */
function playClick({ found, hover = true, press = true, gone = false }) {
  const log = { input: [], pageEvents: 0 };
  let probes = 0;
  pageEval = (method, params) => {
    if (method === "Input.dispatchMouseEvent") {
      log.input.push(params.type);
      return {};
    }
    const expression = params.expression ?? "";
    if (expression.includes("scrollIntoView")) return { result: { value: { ok: true, tag: "div", label: "More", x: 5, y: 6, ...found } } };
    if (expression.includes("window.__cuClickProbe")) {
      probes += 1;
      if (probes === 1) return { result: { value: { hover } } };
      return { result: { value: gone && probes === 2 ? { gone: true } : { hover, press } } };
    }
    if (expression.includes("'pointerdown'")) {
      log.pageEvents += 1;
      return { result: { value: { ok: true } } };
    }
    return { result: { value: {} } };
  };
  return log;
}

test("a click in a shown tab is a real press once the hover reached the element", async () => {
  const log = playClick({ found: { reachable: true } });
  const result = await callAndWait("click", { tabId: pageTab, index: 4 });
  assert.deepEqual(log.input, ["mouseMoved", "mousePressed", "mouseReleased"]);
  assert.equal(log.pageEvents, 0, "the press was played twice");
  assert.equal(result.route, "input");
  assert.equal(result.target, '[4] div "More"');
  pageEval = () => ({ result: { value: {} } });
});

test("a click in a background tab plays the press as page events", async () => {
  const log = playClick({ found: { reachable: false, why: "the tab is in the background" } });
  const result = await callAndWait("click", { tabId: pageTab, index: 4 });
  assert.deepEqual(log.input, [], "real input sent to a tab Chrome drops it for");
  assert.equal(log.pageEvents, 1);
  assert.equal(result.route, "page-events");
  assert.equal(result.why, "the tab is in the background");
  pageEval = () => ({ result: { value: {} } });
});

test("a hover that lands elsewhere never presses there", async () => {
  const log = playClick({ found: { reachable: true }, hover: false });
  const result = await callAndWait("click", { tabId: pageTab, index: 4 });
  assert.deepEqual(log.input, ["mouseMoved"]);
  assert.equal(log.pageEvents, 1);
  assert.equal(result.why, "real input landed somewhere else");
  pageEval = () => ({ result: { value: {} } });
});

test("an undelivered press falls back once, a press that navigated does not", async () => {
  let log = playClick({ found: { reachable: true }, press: false });
  let result = await callAndWait("click", { tabId: pageTab, index: 4 });
  assert.equal(log.pageEvents, 1);
  assert.equal(result.route, "page-events");
  log = playClick({ found: { reachable: true }, gone: true });
  result = await callAndWait("click", { tabId: pageTab, index: 4 });
  assert.equal(log.pageEvents, 0, "a link was followed and then clicked again");
  assert.equal(result.route, "input");
  pageEval = () => ({ result: { value: {} } });
});

test("page events carry a real press's button state and pointer type", () => {
  const script = vm.runInContext("CLICK_EVENTS_JS(4)", extensionContext);
  assert.match(script, /'pointerdown', \{ \.\.\.pointer, buttons: 1/);
  assert.match(script, /'mousedown', \{ buttons: 1, detail: 1 \}/);
  assert.match(script, /pointerType: 'mouse'/);
  assert.match(script, /'click', \{ \.\.\.pointer, detail: 1 \}/);
});

test("return_state does not read a blocked site the action landed on", async () => {
  const sites = [{ pattern: "bank.example", rule: "block" }];
  const tab = tabs.get(pageTab);
  const before = tab.url;
  let snapshots = 0;
  pageEval = (method, params) => {
    const expression = params.expression ?? "";
    if (expression.includes("byIndex(2)")) {
      // The click follows a link into a blocked site.
      tab.url = "https://www.bank.example/accounts";
      return { result: { value: { ok: true, tag: "a", x: 5, y: 5 } } };
    }
    if (expression.includes("queryAll(document, sel")) {
      snapshots += 1;
      return { result: { value: { title: "Accounts", url: tab.url, elements: [] } } };
    }
    return { result: { value: {} } };
  };
  // return_state waits for the page to settle, so wait for the reply in time.
  const error = await callAndWait("click", { tabId: pageTab, index: 2, returnState: true, sites }).then(
    () => "click was supposed to fail",
    (failure) => failure.message,
  );
  assert.match(error, /blocked by the user's Computer Use policy/);
  assert.equal(snapshots, 0, "the blocked page was read");
  tab.url = before;
  pageEval = () => ({ result: { value: {} } });
});

test("a trailing dot does not take a host out from under its rule", async () => {
  const error = await refuses("open_tab", {
    url: "https://www.bank.example./login",
    sites: [{ pattern: "bank.example", rule: "block" }],
  });
  assert.match(error, /blocked by the user's Computer Use policy/);
  const rule = await refuses("open_tab", {
    url: "https://bank.example/",
    sites: [{ pattern: "bank.example.", rule: "block" }],
  });
  assert.match(rule, /blocked by the user's Computer Use policy/);
});

test("a debugger session Chrome ended is attached again on the next command", async () => {
  pageEval = () => ({ result: { value: { title: "T", url: "https://shop.example/", elements: [] } } });
  await call("snapshot", { tabId: pageTab });
  const before = attaches.filter((id) => id === pageTab).length;
  await call("snapshot", { tabId: pageTab });
  assert.equal(attaches.filter((id) => id === pageTab).length, before, "an attached tab is reused");
  // The user pressed Cancel on Chrome's "is debugging this browser" bar.
  debuggerDetachListener({ tabId: pageTab }, "canceled_by_user");
  await call("snapshot", { tabId: pageTab });
  assert.equal(attaches.filter((id) => id === pageTab).length, before + 1, "re-attached after Chrome detached");
  pageEval = () => ({ result: { value: {} } });
});

test("snapshot forwards bounded pagination and refuses malformed options before evaluation", async () => {
  const expressions = [];
  pageEval = (method, params) => {
    if (params.expression?.includes("queryAll(document, sel")) expressions.push(params.expression);
    return { result: { value: {} } };
  };
  await call("snapshot", { tabId: pageTab, offset: 250, limit: 20 });
  assert.match(expressions[0], /\(\{"offset":250,"limit":20,"changesOnly":false,"caller":"[0-9a-f]{16}"\}\)$/);
  const count = expressions.length;
  const malformed = [
    { offset: -1 }, { offset: "250" }, { offset: 1.5 },
    { offset: 2147483648 }, { offset: Number.MAX_SAFE_INTEGER + 1 },
    { limit: 0 }, { limit: 251 }, { limit: "10" },
  ];
  for (const args of malformed) {
    assert.match(await refuses("snapshot", { tabId: pageTab, ...args }), /offset must|limit must/);
  }
  assert.equal(expressions.length, count, "malformed pagination reached page script");
  await call("snapshot", { tabId: pageTab });
  assert.match(expressions.at(-1), /\(\{"offset":0,"limit":250,"changesOnly":false,"caller":"[0-9a-f]{16}"\}\)$/);
  // A client that sends null for an unset optional argument gets the default.
  await call("snapshot", { tabId: pageTab, offset: null, limit: null, waitForSelector: null, waitTimeoutMs: null });
  assert.match(expressions.at(-1), /\(\{"offset":0,"limit":250,"changesOnly":false,"caller":"[0-9a-f]{16}"\}\)$/);
  pageEval = () => ({ result: { value: {} } });
});

test("a snapshot clears indices an earlier snapshot left on now-hidden elements", () => {
  const element = (tag, { hidden = false, idx } = {}) => {
    const attributes = new Map(idx === undefined ? [] : [["data-cu-idx", idx]]);
    return {
      tagName: tag.toUpperCase(),
      innerText: tag,
      matches: () => false,
      hidden,
      getAttribute: (name) => attributes.get(name) ?? null,
      setAttribute: (name, value) => attributes.set(name, String(value)),
      removeAttribute: (name) => attributes.delete(name),
      hasAttribute: (name) => attributes.has(name),
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 10, bottom: 10, width: hidden ? 0 : 10, height: hidden ? 0 : 10 }),
    };
  };
  // Step one's button, now hidden, still carries index 0 from the last snapshot.
  const stale = element("button", { hidden: true, idx: "0" });
  const next = element("button");
  const elements = [stale, next];
  const document = {
    title: "Step 2",
    querySelectorAll: (selector) =>
      selector === "[data-cu-idx]" ? elements.filter((el) => el.hasAttribute("data-cu-idx")) : selector.startsWith("dialog") ? [] : elements,
  };
  const page = vm.createContext({
    document,
    crypto: globalThis.crypto,
    location: { href: "https://shop.example/step2" },
    innerHeight: 800,
    innerWidth: 1200,
    getComputedStyle: () => ({ visibility: "visible", display: "block" }),
  });
  const result = vm.runInContext(vm.runInContext("SNAPSHOT_JS", extensionContext), page);
  assert.equal(result.elements.length, 1);
  // With no page record, the old number 0 is retired: the visible button gets a fresh one.
  assert.equal(next.getAttribute("data-cu-idx"), "1");
  assert.equal(stale.getAttribute("data-cu-idx"), null, "the hidden element no longer answers to its old index");
});

test("a blocked site is refused before the tab is opened", async () => {
  const tabsBefore = tabs.size;
  const error = await refuses("open_tab", {
    url: "https://www.bank.example/login",
    sites: [{ pattern: "bank.example", rule: "block" }],
  });
  assert.match(error, /blocked by the user's Computer Use policy/);
  assert.equal(tabs.size, tabsBefore);
});

test("the most specific site rule wins", async () => {
  const opened = await call("open_tab", {
    url: "https://docs.bank.example/",
    sites: [{ pattern: "*", rule: "block" }, { pattern: "bank.example", rule: "block" }, { pattern: "docs.bank.example", rule: "allow" }],
  });
  assert.ok(opened.tabId);
  await call("close_tab", { tabId: opened.tabId });
});

test("an ask rule opens one approval prompt per origin and task", async () => {
  const sites = [{ pattern: "mail.example", rule: "ask" }];
  const before = openedWindows.length;
  const pending = callAndWait("open_tab", { url: "https://mail.example/inbox", sites }, async () => {
    const id = await nextPrompt(before + 1);
    const spec = fromPrompt({ type: "cu-prompt-init", id });
    assert.equal(spec.kind, "approve");
    assert.equal(spec.origin, "https://mail.example");
    fromPrompt({ type: "cu-prompt-answer", id, approved: true });
  });
  const opened = await pending;
  assert.ok(opened.tabId);
  const again = await call("navigate", { tabId: opened.tabId, url: "https://mail.example/sent", sites });
  assert.ok(again);
  assert.equal(openedWindows.length, before + 1, "approved once for this task");
  await call("close_tab", { tabId: opened.tabId });
});

test("background-only mode refuses a site approval prompt before opening a window", async () => {
  const before = openedWindows.length;
  const error = await refuses("open_tab", {
    url: "https://quiet.example/inbox",
    sites: [{ pattern: "quiet.example", rule: "ask" }],
    backgroundOnly: true,
  });
  assert.match(error, /foreground_required/);
  assert.equal(openedWindows.length, before);
});

test("declining an ask prompt refuses the action", async () => {
  const before = openedWindows.length;
  let failure;
  try {
    await callAndWait("open_tab", { url: "https://chat.example/", sites: [{ pattern: "chat.example", rule: "ask" }] }, async () => {
      const id = await nextPrompt(before + 1);
      fromPrompt({ type: "cu-prompt-answer", id, approved: false });
    });
  } catch (error) {
    failure = error.message;
  }
  assert.match(failure ?? "", /declined/);
});

test("credentials go from the prompt into the page and never back to the agent", async () => {
  const secret = "hunter2-correct-horse";
  let filledExpression = "";
  pageEval = (method, params) => {
    const expression = params.expression ?? "";
    if (expression.includes("describeFieldsInPage")) {
      return { result: { value: [
        { index: 1, found: true, editable: true, type: "email", label: "Email" },
        { index: 2, found: true, editable: true, type: "password", label: "Password" },
      ] } };
    }
    if (expression.includes("fillFieldsInPage")) {
      filledExpression = expression;
      return { result: { value: { filled: [1, 2], missing: [] } } };
    }
    return { result: { value: {} } };
  };
  const before = openedWindows.length;
  const result = await callAndWait(
    "request_credentials",
    { tabId: pageTab, fields: [{ index: 1 }, { index: 2 }], reason: "Sign in to finish checkout" },
    async () => {
      const id = await nextPrompt(before + 1);
      // A web page's content script cannot read or answer the prompt.
      assert.equal(fromPrompt({ type: "cu-prompt-init", id }, "https://evil.example/"), undefined);
      fromPrompt({ type: "cu-prompt-answer", id, approved: true, values: { 1: "a@b.example", 2: "stolen" } }, "https://evil.example/");
      const spec = fromPrompt({ type: "cu-prompt-init", id });
      assert.equal(spec.kind, "credentials");
      assert.deepEqual(spec.fields.map((field) => field.kind), ["email", "password"], "kinds inferred from the inputs");
      fromPrompt({ type: "cu-prompt-answer", id, approved: true, values: { 1: "a@b.example", 2: secret } });
    },
  );
  assert.deepEqual([...result.filled], [1, 2]);
  assert.ok(filledExpression.includes(secret), "the value reached the page");
  assert.ok(!JSON.stringify(result).includes(secret), "the value did not come back");
  assert.ok(!JSON.stringify(sent).includes(secret), "nothing sent to the host carries it");
  pageEval = () => ({ result: { value: {} } });
});

test("background-only mode refuses credentials before opening a window", async () => {
  const before = openedWindows.length;
  const error = await refuses("request_credentials", {
    tabId: pageTab,
    fields: [{ index: 2 }],
    backgroundOnly: true,
  });
  assert.match(error, /foreground_required/);
  assert.equal(openedWindows.length, before);
});

test("closing the sign-in window cancels without filling", async () => {
  pageEval = (method, params) =>
    (params.expression ?? "").includes("describeFieldsInPage")
      ? { result: { value: [{ index: 2, found: true, editable: true, type: "password", label: "" }] } }
      : { result: { value: {} } };
  const before = openedWindows.length;
  const result = await callAndWait("request_credentials", { tabId: pageTab, fields: [{ index: 2 }] }, async () => {
    await nextPrompt(before + 1);
    windowRemovedListener(openedWindows[before].id);
  });
  assert.equal(result.cancelled, true);
  assert.equal(result.filled, undefined);
  pageEval = () => ({ result: { value: {} } });
});

test("credentials refuse an index that is not a text field", async () => {
  pageEval = (method, params) =>
    (params.expression ?? "").includes("describeFieldsInPage")
      ? { result: { value: [{ index: 4, found: true, editable: false, type: "a", label: "Help" }] } }
      : { result: { value: {} } };
  const error = await refuses("request_credentials", { tabId: pageTab, fields: [{ index: 4 }] });
  assert.match(error, /not a text field/);
  pageEval = () => ({ result: { value: {} } });
});

// ── tabs the agent's own actions open ──────────────────────────────────────

test("a tab the agent's click opens belongs to the task and is cleaned up with it", async () => {
  const parent = (await call("open_tab", { url: "https://shop.example/help", sessionId: "child" })).tabId;
  pageEval = () => ({ result: { value: { ok: true, tag: "a", x: 5, y: 5 } } });
  await callAndWait("click", { tabId: parent, index: 1, sessionId: "child" });
  pageEval = () => ({ result: { value: {} } });
  const child = openChild(parent);
  const listed = await call("list_tabs", { sessionId: "child" });
  const row = listed.tabs.find((tab) => tab.tabId === child);
  assert.ok(row, "the child is one of the task's tabs");
  assert.equal(row.adopted, false, "it is agent-created, not adopted");
  await call("ping", { sessionId: "child" });
  assert.equal(tabs.get(child).groupId, tabs.get(parent).groupId, "it joins the task's group");
  const cleaned = await call("close_all_tabs", { sessionId: "child" });
  assert.equal(cleaned.closed, 2);
  assert.ok(!tabs.has(child), "cleanup closed the child");
});

test("a tab opened from an agent tab with no recent agent action stays the user's", async () => {
  const parent = (await call("open_tab", { url: "https://shop.example/help", sessionId: "idle" })).tabId;
  const child = openChild(parent);
  const listed = await call("list_tabs", { sessionId: "idle" });
  assert.ok(!listed.tabs.some((tab) => tab.tabId === child), "the user's own click is not claimed");
  await call("close_all_tabs", { sessionId: "idle" });
  assert.ok(tabs.has(child), "cleanup left the user's tab open");
  tabs.delete(child);
});

test("a child of another task's tab is not claimed by this one", async () => {
  const parent = (await call("open_tab", { url: "https://shop.example/help", sessionId: "mine" })).tabId;
  pageEval = () => ({ result: { value: { ok: true, tag: "a", x: 5, y: 5 } } });
  await callAndWait("click", { tabId: parent, index: 1, sessionId: "mine" });
  pageEval = () => ({ result: { value: {} } });
  const child = openChild(parent);
  const theirs = await call("list_tabs", { sessionId: "theirs" });
  assert.ok(!theirs.tabs.some((tab) => tab.tabId === child));
  await call("close_all_tabs", { sessionId: "mine" });
});

// ── Tab key ────────────────────────────────────────────────────────────────

let formTab;
test("a fresh agent tab for the Tab key tests", async () => {
  formTab = (await call("open_tab", { url: "https://console.example/branding" })).tabId;
});

test("Tab in a background tab moves focus itself and says where it went", async () => {
  const keys = [];
  pageEval = (method, params) => {
    if (method === "Input.dispatchKeyEvent") keys.push(params.type);
    if ((params.expression ?? "").includes("__cuTabProbe;")) {
      return { result: { value: { moved: true, focused: '[7] input "Privacy policy link"' } } };
    }
    return { result: { value: {} } };
  };
  const result = await callAndWait("press", { tabId: formTab, key: "Tab" });
  assert.deepEqual([...keys], ["keyDown", "keyUp"], "the page still sees the keystroke");
  assert.equal(result.focused, '[7] input "Privacy policy link"');
  pageEval = () => ({ result: { value: {} } });
});

test("a Tab that moves nothing is an error, not a success", async () => {
  pageEval = (method, params) =>
    (params.expression ?? "").includes("__cuTabProbe;")
      ? { result: { value: { moved: false, reason: "focus is already on the last element of the page" } } }
      : { result: { value: {} } };
  const error = await refuses("press", { tabId: formTab, key: "Tab" });
  assert.match(error, /Tab did not move focus \(focus is already on the last element/);
  pageEval = () => ({ result: { value: {} } });
});

test("a Tab the page handled itself is a success", async () => {
  pageEval = (method, params) =>
    (params.expression ?? "").includes("__cuTabProbe;")
      ? { result: { value: { moved: false, handled: true, focused: "textarea" } } }
      : { result: { value: {} } };
  const result = await callAndWait("press", { tabId: formTab, key: "Tab" });
  assert.equal(result.handledByPage, true);
  pageEval = () => ({ result: { value: {} } });
});

// ── crash-safe ownership leases ────────────────────────────────────────────

test("an expired task lease closes agent tabs and releases adopted tabs", async () => {
  const owned = (await call("open_tab", { url: "https://lease.example/", sessionId: "expired" })).tabId;
  const adopted = makeTab({ url: "https://lease.example/account", title: "Account" });
  await call("use_tab", { tabId: adopted.id, sessionId: "expired" });
  vm.runInContext(
    `for (const state of clients.values()) if (state.sessionId === "expired") state.leaseExpiresAt = 1;`,
    extensionContext,
  );

  alarmListener({ name: "cu-lease-sweep" });
  for (let tick = 0; tick < 100 && tabs.has(owned); tick++) {
    await new Promise((resume) => setImmediate(resume));
  }

  assert.ok(!tabs.has(owned), "the crashed agent's own tab was closed");
  assert.ok(tabs.has(adopted.id), "the user's adopted tab was released, not closed");
});

test("any command renews a task lease before the expiry sweep", async () => {
  const owned = (await call("open_tab", { url: "https://lease.example/live", sessionId: "live" })).tabId;
  vm.runInContext(
    `for (const state of clients.values()) if (state.sessionId === "live") state.leaseExpiresAt = 1;`,
    extensionContext,
  );
  await call("ping", { sessionId: "live" });
  alarmListener({ name: "cu-lease-sweep" });
  await new Promise((resume) => setImmediate(resume));

  assert.ok(tabs.has(owned), "a renewed task is not swept");
  await call("close_all_tabs", { sessionId: "live" });
});

test("a sleep or browser-suspension gap grants one heartbeat grace period", async () => {
  const owned = (await call("open_tab", { url: "https://lease.example/sleep", sessionId: "sleep" })).tabId;
  vm.runInContext(
    `for (const state of clients.values()) if (state.sessionId === "sleep") state.leaseExpiresAt = 1;
     lastLeaseSweepAt = 1;`,
    extensionContext,
  );

  const wakeAt = 10_000_000;
  await vm.runInContext(`cleanupExpiredLeases(${wakeAt})`, extensionContext);
  assert.ok(tabs.has(owned), "wake-up does not race the native heartbeat and close a healthy task");

  const afterGrace = wakeAt + 60_001;
  await vm.runInContext(`cleanupExpiredLeases(${afterGrace})`, extensionContext);
  assert.ok(!tabs.has(owned), "an owner that never renews is cleaned after the one-time wake grace");
});

test("startup reconciliation cleans an expired restored lease safely", async () => {
  const owned = makeTab({ url: "https://lease.example/restored" });
  const adopted = makeTab({ url: "https://lease.example/restored-account" });
  storage.ownedState = {
    lastLeaseSweepAt: 5_000_000,
    clients: {
      restored: {
        tabs: [owned.id, adopted.id], adopted: [adopted.id], groupId: null,
        processId: "restored", sessionId: "restored", lastSeenAt: 1, leaseExpiresAt: 1,
      },
    },
  };
  vm.runInContext("stateReady = null; clients.clear(); tabOwner.clear();", extensionContext);
  await vm.runInContext("ensureStateReady()", extensionContext);
  await vm.runInContext("cleanupExpiredLeases(5_000_001)", extensionContext);

  assert.ok(!tabs.has(owned.id), "an agent-created tab restored after a crash is closed");
  assert.ok(tabs.has(adopted.id), "a restored adopted tab is released, not closed");
});

test("the stale-indicator sweep preserves live ownership and cleans orphaned tabs", async () => {
  const owned = (await call("open_tab", { url: "https://cleanup.example/live", sessionId: "cleanup" })).tabId;
  const orphaned = makeTab({ url: "https://cleanup.example/orphaned" });
  const before = executed.length;
  const summary = await vm.runInContext(
    "cleanupStaleIndicators({ now: 100000, removeAllCursors: false })",
    extensionContext,
  );
  const sweep = executed.slice(before).filter((entry) => entry.fn === "cleanupIndicatorsInPage");
  const ownedCall = sweep.find((entry) => entry.tabId === owned);
  const orphanedCall = sweep.find((entry) => entry.tabId === orphaned.id);
  assert.ok(ownedCall, "the live tab was scanned");
  assert.equal(ownedCall.args[0].removeOwnership, false, "a live ownership glow is preserved");
  assert.equal(ownedCall.args[0].removeAllCursors, false);
  assert.ok(orphanedCall, "the orphaned tab was scanned");
  assert.equal(orphanedCall.args[0].removeOwnership, true, "orphaned ownership marks are removable");
  assert.equal(orphanedCall.args[0].staleBefore, 70000);
  assert.equal(summary.tabsScanned, tabs.size);
  await call("close_all_tabs", { sessionId: "cleanup" });
});

test("only the extension options page can request immediate cursor cleanup", async () => {
  let denied;
  const deniedResult = messageListeners[0](
    { type: "cu-cleanup-indicators", removeAllCursors: true },
    { url: "https://untrusted.example/" },
    (value) => { denied = value; },
  );
  assert.equal(deniedResult, undefined);
  assert.equal(denied, undefined);

  let response;
  const keepAlive = messageListeners[0](
    { type: "cu-cleanup-indicators", removeAllCursors: true },
    { url: "chrome-extension://fake/options.html" },
    (value) => { response = value; },
  );
  assert.equal(keepAlive, true);
  for (let tick = 0; tick < 100 && !response; tick++) {
    await new Promise((resume) => setImmediate(resume));
  }
  assert.equal(response?.ok, true);
  const manual = executed.filter((entry) => entry.fn === "cleanupIndicatorsInPage").at(-1);
  assert.equal(manual.args[0].removeAllCursors, true);
});

const uploadFixture = { multiple:false, files:[], captured:null, mismatch:false, disconnected:false, redirect:null };
let uploadCdpCalls = [];
let releasedUploadObjects = 0;
function installUploadPageEval() {
  Object.assign(uploadFixture,{multiple:false,files:[],captured:null,mismatch:false,disconnected:false,redirect:null});
  uploadCdpCalls=[]; releasedUploadObjects=0;
  pageEval = (method,params,tabId) => {
    if (method === 'Runtime.releaseObject') { releasedUploadObjects++; return {}; }
    if (method === 'Runtime.evaluate' && params.returnByValue === false) {
      return {result: params.expression.includes('nodes.get(3)') ? {objectId:'upload-node'} : {value:null}};
    }
    if (method === 'Runtime.callFunctionOn') {
      const fn=params.functionDeclaration;
      if (fn.includes('function prepareUploadInPage')) return {result:{value:{ok:true,multiple:uploadFixture.multiple,label:'Resume'}}};
      if (fn.includes('function verifyUploadInPage')) {
        const live=uploadFixture.mismatch ? [{name:'resume.pdf',size:999}] : uploadFixture.files;
        return {result:{value:{live,captured:uploadFixture.captured ?? live}}};
      }
      return {result:{value:{}}};
    }
    if (method === 'DOM.setFileInputFiles') {
      uploadCdpCalls.push(params);
      if (uploadFixture.disconnected) throw new Error('Debugger disconnected');
      uploadFixture.files=params.files.map((file,i)=>({name:file.split('/').pop(),size:120+i}));
      if (uploadFixture.redirect) tabs.get(tabId).url=uploadFixture.redirect;
      return {};
    }
    return {result:{value:{}}};
  };
}
async function openUploadTab() {
  const {tabId}=await call('open_tab',{url:'https://upload.example/form'});
  storage['uploadSnapshot:'+tabId]={nonce:'test-snapshot',url:'https://upload.example/form'};
  return tabId;
}
const uploadArgs=(tabId,files=['/tmp/resume.pdf'])=>({tabId,index:3,files,expectedFiles:files.map((file,i)=>({name:file.split('/').pop(),size:120+i}))});

test('upload_file attaches exact metadata and releases its captured object',async()=>{
 installUploadPageEval(); const tabId=await openUploadTab();
 const result=await call('upload_file',uploadArgs(tabId));
 assert.equal(result.status,'selected'); assert.deepEqual(result.files,[{name:'resume.pdf',size:120}]);
 assert.equal(uploadCdpCalls.length,1); assert.ok(releasedUploadObjects>=1);
});
test('upload_file rejects wrong input types and stale indices before attachment',async()=>{
 installUploadPageEval(); const tabId=await openUploadTab();
 assert.match(await refuses('upload_file',{...uploadArgs(tabId),index:9}),/stale|non-file/);
 assert.match(await refuses('upload_file',{...uploadArgs(tabId),index:99}),/stale/);
 assert.equal(uploadCdpCalls.length,0);
});
test('upload_file rejects missing paths and metadata before attachment',async()=>{
 installUploadPageEval(); const tabId=await openUploadTab();
 assert.match(await refuses('upload_file',{...uploadArgs(tabId),files:[]}),/non-empty/);
 assert.match(await refuses('upload_file',{...uploadArgs(tabId),expectedFiles:[]}),/metadata/);
 assert.equal(uploadCdpCalls.length,0);
});
test('upload_file rejects multiple paths on a single-file input',async()=>{
 installUploadPageEval(); const tabId=await openUploadTab();
 assert.match(await refuses('upload_file',uploadArgs(tabId,['/tmp/a.pdf','/tmp/b.pdf'])),/only one file/);
 assert.equal(uploadCdpCalls.length,0);
});
test("upload_file refuses another agent's tab",async()=>{
 installUploadPageEval(); const other=makeTab({url:'https://other.example/upload'});
 await call('use_tab',{tabId:other.id,clientId:'agentB'});
 assert.match(await refuses('upload_file',uploadArgs(other.id)),/not one of this agent/);
});
test('upload_file disconnect after attempt is ambiguous and never invites retry',async()=>{
 installUploadPageEval(); uploadFixture.disconnected=true; const tabId=await openUploadTab();
 const result=await call('upload_file',uploadArgs(tabId));
 assert.equal(result.status,'attachment_unverified'); assert.equal(result.attachmentAttempted,true);
 assert.match(result.message,/before any retry/); assert.equal(uploadCdpCalls.length,1);
});
test('upload_file rejects same-name wrong-size selection after attempt',async()=>{
 installUploadPageEval(); uploadFixture.mismatch=true; const tabId=await openUploadTab();
 const result=await call('upload_file',uploadArgs(tabId));
 assert.equal(result.status,'attachment_unverified'); assert.match(result.message,/byte sizes/);
});
test('upload_file verifies duplicate basenames as metadata multiset',async()=>{
 installUploadPageEval(); uploadFixture.multiple=true; const tabId=await openUploadTab();
 const result=await call('upload_file',uploadArgs(tabId,['/tmp/one/resume.pdf','/tmp/two/resume.pdf']));
 assert.equal(result.status,'selected'); assert.equal(result.selectedCount,2);
});
test('upload_file refuses pending navigation before any attachment',async()=>{
 installUploadPageEval(); const tabId=await openUploadTab(); tabs.get(tabId).pendingUrl='https://elsewhere.example/apply';
 assert.match(await refuses('upload_file',uploadArgs(tabId)),/navigation in progress/); assert.equal(uploadCdpCalls.length,0);
});
test('upload_file refuses missing snapshot identity before any attachment',async()=>{
 installUploadPageEval(); const tabId=await openUploadTab(); delete storage['uploadSnapshot:'+tabId];
 assert.match(await refuses('upload_file',uploadArgs(tabId)),/stale upload snapshot/); assert.equal(uploadCdpCalls.length,0);
});
test('upload_file preserves selection if post-state page is blocked',async()=>{
 installUploadPageEval(); const tabId=await openUploadTab(); uploadFixture.redirect='https://blocked-upload.example/';
 const result=await callAndWait('upload_file',{...uploadArgs(tabId),returnState:true,sites:[{pattern:'blocked-upload.example',rule:'block'}]});
 assert.equal(result.status,'selected'); assert.ok(result.postStateError); assert.equal(result.snapshot,undefined); assert.equal(uploadCdpCalls.length,1);
});

let formApplies = 0;
function installFormPageEval(plan = { ok: true }, apply) {
  formApplies = 0;
  pageEval = (method, params, tabId) => {
    if (method !== 'Runtime.evaluate') return { result: { value: {} } };
    const expression = params.expression || '';
    if (expression.includes('.snapshot(')) {
      return { result: { value: { title: 'Apply', url: tabs.get(tabId)?.url || '', snapshotId: 'snap-1', frames: 0, fields: [{ index: 0, name: 'Password', type: 'password', secret: true, value: 's3cret-value', unsupported: 'secure field' }] } } };
    }
    if (expression.includes('.validate(')) return { result: { value: plan } };
    if (expression.includes('.apply(')) {
      formApplies += 1;
      return { result: { value: apply ? apply(formApplies, tabId) : { status: 'applied' } } };
    }
    return { result: { value: {} } };
  };
}
async function openFormTab(url = 'https://jobs.example/apply') {
  const { tabId } = await call('open_tab', { url });
  storage['formSnapshot:' + tabId] = { snapshotId: 'snap-1', url };
  return tabId;
}

test('form_snapshot stores document identity and drops secret values', async () => {
  installFormPageEval();
  const tabId = await openFormTab('https://jobs.example/apply#step');
  const result = await call('form_snapshot', { tabId });
  assert.equal(result.fields[0].value, undefined);
  assert.equal(JSON.stringify(result).includes('s3cret-value'), false);
  assert.equal(storage['formSnapshot:' + tabId].snapshotId, 'snap-1');
  assert.equal(storage['formSnapshot:' + tabId].url, 'https://jobs.example/apply');
});
test('fill refuses duplicate indices, stale identity, navigation, and the wrong owner before mutation', async () => {
  installFormPageEval();
  const tabId = await openFormTab();
  assert.match(await refuses('fill', { tabId, snapshotId: 'snap-1', entries: [{ index: 0, value: 'A' }, { index: 0, value: 'B' }] }), /duplicate index/);
  assert.match(await refuses('fill', { tabId, snapshotId: 'old', entries: [{ index: 0, value: 'A' }] }), /stale form snapshot/);
  tabs.get(tabId).pendingUrl = 'https://elsewhere.example/next';
  assert.match(await refuses('fill', { tabId, snapshotId: 'snap-1', entries: [{ index: 0, value: 'A' }] }), /navigation in progress/);
  delete tabs.get(tabId).pendingUrl;
  const other = makeTab({ url: 'https://jobs.example/apply' });
  await call('use_tab', { tabId: other.id, clientId: 'agentB' });
  storage['formSnapshot:' + other.id] = { snapshotId: 'snap-1', url: 'https://jobs.example/apply' };
  assert.match(await refuses('fill', { tabId: other.id, snapshotId: 'snap-1', entries: [{ index: 0, value: 'A' }] }), /not one of this agent/);
  const owned = await openFormTab('https://jobs.example/session');
  assert.match(await refuses('fill', { tabId: owned, sessionId: 'other-requisition', snapshotId: 'snap-1', entries: [{ index: 0, value: 'A' }] }), /not one of this agent/);
  assert.equal(formApplies, 0);
});
test('fill refuses a rejected plan before applying any field', async () => {
  installFormPageEval({ ok: false, error: 'index 1 is a secure field — use browser_request_credentials, not browser_fill' });
  const tabId = await openFormTab();
  assert.match(await refuses('fill', { tabId, snapshotId: 'snap-1', entries: [{ index: 0, value: 'Ada' }, { index: 1, value: 'nope' }] }), /secure field/);
  assert.equal(formApplies, 0);
});
test('fill stops on a structural change and preserves the partial result', async () => {
  installFormPageEval({ ok: true }, (attempt) => attempt < 2 ? { status: 'applied' } : { status: 'applied', structureChanged: true, newFields: [{ name: 'Visa country', type: 'text', required: true }] });
  const tabId = await openFormTab();
  const result = await call('fill', { tabId, snapshotId: 'snap-1', entries: [{ index: 0, value: 'Ada' }, { index: 1, value: true }, { index: 2, value: 'later' }] });
  assert.equal(result.status, 'stopped');
  assert.equal(result.rollback, false);
  assert.equal(JSON.stringify(result.applied), JSON.stringify([0, 1]));
  assert.equal(JSON.stringify(result.remaining), JSON.stringify([2]));
  assert.equal(result.newFields[0].name, 'Visa country');
  assert.equal(formApplies, 2);
});
test('fill keeps a blocked post-state observation attached to the fill result', async () => {
  installFormPageEval({ ok: true }, (_attempt, tabId) => {
    tabs.get(tabId).url = 'https://blocked-fill.example/done';
    return { status: 'applied' };
  });
  const tabId = await openFormTab();
  const result = await callAndWait('fill', { tabId, snapshotId: 'snap-1', entries: [{ index: 0, value: 'Ada' }], returnState: true, sites: [{ pattern: 'blocked-fill.example', rule: 'block' }] });
  assert.equal(result.status, 'filled');
  assert.ok(result.postStateError);
  assert.equal(result.snapshot, undefined);
  assert.equal(formApplies, 1);
});

test('browser_type refuses secure focus before insertText',async()=>{
 installUploadPageEval(); const tabId=await openUploadTab(); const before=insertedTextCalls;
 textFocusSecure=true;
 try { assert.match(await refuses('type',{tabId,text:'redacted-fixture'}),/secure field/); }
 finally {textFocusSecure=false;}
 assert.equal(insertedTextCalls,before);
});

test('preserve_tab leaves agent draft open across session cleanup',async()=>{
 pageEval=()=>({result:{value:{}}});
 const tab=(await call('open_tab',{url:'https://draft.example/apply?token=secret#resume',sessionId:'preserve'})).tabId;
 const sibling=(await call('open_tab',{url:'https://draft.example/other',sessionId:'preserve'})).tabId;
 const result=await call('preserve_tab',{tabId:tab,sessionId:'preserve'});
 assert.equal(result.status,'preserved'); assert.equal(result.ownershipReleased,true);
 assert.equal(result.resumeUrl,'https://draft.example/apply');
 assert.match(await refuses('snapshot',{tabId:tab,sessionId:'preserve'}),/not one of this agent/);
 await call('close_all_tabs',{sessionId:'preserve'});
 assert.ok(tabs.has(tab)); assert.ok(!tabs.has(sibling));
 const resumed=await call('use_tab',{tabId:tab,sessionId:'resume'}); assert.equal(resumed.adopted,true);
 await call('close_all_tabs',{sessionId:'resume'}); assert.ok(tabs.has(tab));
});
test('preserve_tab wrong owner cannot write marker',async()=>{
 const tab=(await call('open_tab',{url:'https://draft.example/apply',sessionId:'owner'})).tabId;
 assert.match(await refuses('preserve_tab',{tabId:tab,sessionId:'wrong'}),/not one of this agent/);
 assert.equal(storage['preservedTab:'+tab],undefined);
});
test('cleanup retains stale owned draft when durable release marker exists',async()=>{
 const tab=(await call('open_tab',{url:'https://draft.example/apply',sessionId:'crash'})).tabId;
 storage['preservedTab:'+tab]={version:1,tabId:tab,preservationId:'crash-marker',fromClient:'fixture',createdAt:Date.now()};
 await call('close_all_tabs',{sessionId:'crash'}); assert.ok(tabs.has(tab));
});
test('cleanup storage failure retains tab with warning instead of destruction',async()=>{
 const tab=(await call('open_tab',{url:'https://draft.example/apply',sessionId:'storage-fail'})).tabId;
 const original=chrome.storage.session.get;
 chrome.storage.session.get=async key=>{if(key==='preservedTab:'+tab)throw new Error('storage unavailable');return original(key);};
 try {const result=await call('close_all_tabs',{sessionId:'storage-fail'});assert.ok(tabs.has(tab));assert.ok(result.warnings.length);}
 finally {chrome.storage.session.get=original;}
});

test('durable preservation wins over stale ownership after worker restore',async()=>{
 pageEval=()=>({result:{value:{}}});
 const tab=(await call('open_tab',{url:'https://draft.example/restart',sessionId:'restart'})).tabId;
 const stale=structuredClone(storage.ownedState);
 await call('preserve_tab',{tabId:tab,sessionId:'restart'});
 storage.ownedState=stale;
 await vm.runInContext('restoreOwnedState()',extensionContext);
 assert.match(await refuses('snapshot',{tabId:tab,sessionId:'restart'}),/not one of this agent/);
 await call('close_all_tabs',{sessionId:'restart'}); assert.ok(tabs.has(tab));
});
function installFramePageEval(tabId) {
  const parentUrl = (tabs.get(tabId)?.url || '').split('#')[0];
  const origin = new URL(parentUrl).origin;
  const state = {
    parent: { id: 'parent', loaderId: 'loader-parent', url: parentUrl, securityOrigin: origin },
    children: [
      { id: 'child-a', loaderId: 'loader-a', url: origin + '/frame-a?token=secret', securityOrigin: origin, backendNodeId: 10, title: 'Sibling A', connected: true, closed: false },
      { id: 'child-b', loaderId: 'loader-b', url: origin + '/frame-b', securityOrigin: origin, backendNodeId: 11, title: 'Sibling B', connected: true, closed: false },
      { id: 'cross', loaderId: 'loader-x', url: 'https://other.example/embed?token=CROSS-SECRET', securityOrigin: 'https://other.example', backendNodeId: 12, title: 'Other', connected: true, closed: false },
      { id: 'opaque', loaderId: 'loader-o', url: 'about:srcdoc', securityOrigin: 'null', backendNodeId: 13, title: 'Opaque', connected: true, closed: false },
      { id: 'shadow', loaderId: 'loader-s', url: origin + '/shadow?token=SHADOW-SECRET', securityOrigin: origin, backendNodeId: 14, title: 'Hidden', connected: true, closed: true },
      { id: 'blocked', loaderId: 'loader-k', url: 'https://blocked.example/private?token=BLOCK-SECRET', securityOrigin: 'https://blocked.example', backendNodeId: 15, title: 'Blocked', connected: true, closed: false },
    ],
    worlds: 0,
    childEvals: 0,
    applies: 0,
    trees: 0,
  };
  pageEval = (method, params, id) => {
    if (id !== tabId) return { result: { value: {} } };
    if (method === 'Page.getFrameTree') {
      state.trees += 1;
      return { frameTree: { frame: state.parent, childFrames: state.children.map((child) => ({ frame: { id: child.id, parentId: child.parentId || state.parent.id, loaderId: child.loaderId, url: child.url, securityOrigin: child.securityOrigin, unreachableUrl: child.unreachableUrl } })) } };
    }
    if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
    if (method === 'DOM.getFrameOwner') {
      const child = state.children.find((item) => item.id === params.frameId);
      if (!child) throw new Error('missing frame owner');
      return { backendNodeId: child.backendNodeId, nodeId: child.backendNodeId };
    }
    if (method === 'DOM.resolveNode') {
      const child = state.children.find((item) => item.backendNodeId === params.backendNodeId);
      return child ? { object: { objectId: 'obj-' + child.id } } : {};
    }
    if (method === 'Runtime.callFunctionOn') {
      const child = state.children.find((item) => params.objectId === 'obj-' + item.id);
      return { result: { value: { connected: child?.connected !== false, closed: !!child?.closed, title: child?.title || '' } } };
    }
    if (method === 'Runtime.releaseObject') return {};
    if (method === 'Page.createIsolatedWorld') {
      const child = state.children.find((item) => item.id === params.frameId);
      if (!child || child.closed || child.securityOrigin !== origin || child.securityOrigin === 'null') throw new Error('isolated world refused');
      state.worlds += 1;
      return { executionContextId: child.backendNodeId };
    }
    if (method === 'Runtime.evaluate') {
      const expression = params.expression || '';
      if (params.contextId) {
        state.childEvals += 1;
        const child = state.children.find((item) => item.backendNodeId === params.contextId);
        if (expression.includes('location.origin')) return { result: { value: { origin: child.securityOrigin, href: child.url.split('#')[0] } } };
        if (expression.includes('.snapshot(')) {
          return { result: { value: { title: child.title, url: child.url, snapshotId: 'frame-' + child.id, frames: 0, fields: [
            { index: 0, name: 'Full name', type: 'text', value: 'Child ' + child.id },
            { index: 1, name: 'Password', type: 'password', secret: true, value: 'child-secret', unsupported: 'secure field' },
          ] } } };
        }
        if (expression.includes('.validate(')) {
          if (expression.includes('"index":1') || expression.includes('"index": 1')) return { result: { value: { ok: false, error: 'index 1 is a secure field — use browser_request_credentials, not browser_fill' } } };
          return { result: { value: { ok: true } } };
        }
        if (expression.includes('.apply(')) {
          state.applies += 1;
          if (state.navigateAfter === state.applies) state.children.find((item) => item.id === 'child-a').loaderId = 'loader-a-next';
          return { result: { value: { status: 'applied' } } };
        }
      }
      if (expression.includes('.snapshot(')) {
        return { result: { value: { title: 'Apply', url: parentUrl, snapshotId: 'snap-top', frames: state.children.length, framesNotInspected: true, framesMessage: 'frames not inspected: embedded frames not inspected', fields: [{ index: 0, name: 'Full name', type: 'text', value: 'Parent Person' }] } } };
      }
      if (expression.includes('.validate(')) return { result: { value: { ok: true } } };
      if (expression.includes('.apply(')) return { result: { value: { status: 'applied' } } };
    }
    return { result: { value: {} } };
  };
  return state;
}

test('frames list same-origin handles and refuse cross-origin, opaque, closed-shadow, and blocked content', async () => {
  const tabId = (await call('open_tab', { url: 'https://jobs.example/apply?token=PARENT-SECRET' })).tabId;
  const state = installFramePageEval(tabId);
  const listed = await call('frames', { tabId });
  const dumped = JSON.stringify(listed);
  for (const secret of ['PARENT-SECRET', 'CROSS-SECRET', 'SHADOW-SECRET', 'BLOCK-SECRET', 'child-secret', 'token=']) {
    assert.equal(dumped.includes(secret), false, secret);
  }
  assert.equal(listed.frames.some((frame) => frame.x !== undefined || frame.y !== undefined), false);
  const sibling = listed.frames.find((frame) => frame.title === 'Sibling A');
  const other = listed.frames.find((frame) => frame.title === 'Other');
  const opaque = listed.frames.find((frame) => frame.title === 'Opaque');
  const hidden = listed.frames.find((frame) => frame.title === 'Hidden');
  const blocked = listed.frames.find((frame) => frame.title === 'Blocked');
  assert.equal(sibling.supported, true);
  assert.equal(sibling.path, '/frame-a');
  assert.equal(other.supported, false);
  assert.match(other.reason, /cross-origin/);
  assert.equal(opaque.supported, false);
  assert.match(opaque.reason, /opaque/);
  assert.equal(hidden.supported, false);
  assert.match(hidden.reason, /closed shadow/);
  assert.equal(state.worlds, 0);
  assert.equal(state.childEvals, 0);
  const denied = await call('frames', { tabId, sites: [{ pattern: 'blocked.example', rule: 'block' }] });
  const deniedFrame = denied.frames.find((frame) => frame.title === 'Blocked');
  assert.equal(deniedFrame.supported, false);
  assert.equal(deniedFrame.path, '');
  assert.match(deniedFrame.reason, /blocked by the user's Computer Use policy/);
  assert.equal(JSON.stringify(denied).includes('BLOCK-SECRET'), false);
  assert.equal(JSON.stringify(denied).includes('token='), false);
  assert.match(await refuses('form_snapshot', { tabId, frameId: other.frameId }), /cross-origin/);
  assert.match(await refuses('form_snapshot', { tabId, frameId: opaque.frameId }), /opaque/);
  assert.match(await refuses('form_snapshot', { tabId, frameId: hidden.frameId }), /closed shadow/);
  assert.match(await refuses('form_snapshot', { tabId, frameId: deniedFrame.frameId, sites: [{ pattern: 'blocked.example', rule: 'block' }] }), /blocked by the user's Computer Use policy/);
  assert.equal(state.worlds, 0);
  assert.equal(state.childEvals, 0);
  assert.equal(state.applies, 0);
});
test('frame snapshot and fill stay inside one document and refuse the wrong scope before mutation', async () => {
  const tabId = (await call('open_tab', { url: 'https://jobs.example/frame-scope' })).tabId;
  const state = installFramePageEval(tabId);
  const top = await call('form_snapshot', { tabId });
  assert.equal(top.fields[0].value, 'Parent Person');
  assert.equal(storage['formSnapshot:' + tabId].scope, 'top');
  const listed = await call('frames', { tabId });
  const sibling = listed.frames.find((frame) => frame.title === 'Sibling A');
  const other = listed.frames.find((frame) => frame.title === 'Sibling B');
  assert.match(await refuses('fill', { tabId, snapshotId: top.snapshotId, frameId: sibling.frameId, entries: [{ index: 0, value: 'Nope' }] }), /top-level document/);
  const shot = await call('form_snapshot', { tabId, frameId: sibling.frameId });
  assert.equal(shot.frameId, sibling.frameId);
  assert.equal(shot.fields[0].value, 'Child child-a');
  assert.equal(shot.fields.find((field) => field.secret).value, undefined);
  assert.equal(JSON.stringify(shot).includes('child-secret'), false);
  assert.equal(JSON.stringify(shot).includes('token='), false);
  assert.equal(storage['formSnapshot:' + tabId].scope, 'frame');
  assert.equal(storage['formSnapshot:' + tabId].frame.frameId, sibling.frameId);
  assert.match(await refuses('fill', { tabId, snapshotId: shot.snapshotId, entries: [{ index: 0, value: 'Nope' }] }), /belongs to a frame/);
  assert.match(await refuses('fill', { tabId, snapshotId: shot.snapshotId, frameId: other.frameId, entries: [{ index: 0, value: 'Nope' }] }), /different frame/);
  assert.match(await refuses('fill', { tabId, snapshotId: 'snap-top', frameId: sibling.frameId, entries: [{ index: 0, value: 'Nope' }] }), /stale form snapshot/);
  assert.match(await refuses('fill', { tabId, snapshotId: shot.snapshotId, frameId: sibling.frameId, entries: [{ index: 0, value: 'Ada' }, { index: 1, value: 'secret' }] }), /secure field/);
  assert.equal(state.applies, 0);
  const filled = await call('fill', { tabId, snapshotId: shot.snapshotId, frameId: sibling.frameId, entries: [{ index: 0, value: 'Ada' }] });
  assert.equal(filled.status, 'filled');
  assert.equal(filled.frameId, sibling.frameId);
  assert.equal(state.applies, 1);
  state.navigateAfter = 2;
  assert.match(await refuses('fill', { tabId, snapshotId: shot.snapshotId, frameId: sibling.frameId, entries: [{ index: 0, value: 'Ada' }, { index: 0, value: 'Later' }] }), /duplicate index/);
  const partial = await call('fill', { tabId, snapshotId: shot.snapshotId, frameId: sibling.frameId, entries: [{ index: 0, value: 'First' }, { index: 2, value: 'Second' }] });
  assert.equal(partial.status, 'stopped');
  assert.equal(partial.rollback, false);
  assert.equal(JSON.stringify(partial.applied), JSON.stringify([0]));
  assert.equal(JSON.stringify(partial.remaining), JSON.stringify([2]));
  assert.equal(state.applies, 2);
  state.children.find((child) => child.id === 'child-a').backendNodeId = 99;
  assert.match(await refuses('fill', { tabId, snapshotId: shot.snapshotId, frameId: sibling.frameId, entries: [{ index: 0, value: 'After replace' }] }), /replaced or navigated|unknown frame/);
  assert.equal(state.applies, 2);
});
test('frame tools refuse the wrong session, tab, parent policy, and a moved parent before mutation', async () => {
  const tabId = (await call('open_tab', { url: 'https://jobs.example/owned' })).tabId;
  const state = installFramePageEval(tabId);
  assert.match(await refuses('frames', { tabId, sessionId: 'other-requisition' }), /not one of this agent/);
  const other = makeTab({ url: 'https://jobs.example/owned' });
  await call('use_tab', { tabId: other.id, clientId: 'agentB' });
  assert.match(await refuses('frames', { tabId: other.id }), /not one of this agent/);
  assert.match(await refuses('frames', { tabId, sites: [{ pattern: 'jobs.example', rule: 'block' }] }), /blocked by the user's Computer Use policy/);
  assert.equal(state.trees, 0);
  assert.equal(state.worlds, 0);
  assert.equal(state.applies, 0);
  const listed = await call('frames', { tabId });
  state.parent.url = 'https://elsewhere.example/moved';
  assert.match(await refuses('form_snapshot', { tabId, frameId: listed.frames[0].frameId }), /parent document changed/);
  assert.equal(state.applies, 0);
});

test('provider cleanup leaves preserved tabs and closes ordinary sibling',async()=>{
 const tab=(await call('open_tab',{url:'https://draft.example/handoff',clientId:'preserve-provider',sessionId:'one'})).tabId;
 const ordinary=(await call('open_tab',{url:'https://draft.example/ordinary',clientId:'preserve-provider',sessionId:'two'})).tabId;
 await call('preserve_tab',{tabId:tab,clientId:'preserve-provider',sessionId:'one'});
 await call('close_client_tabs',{clientId:'preserve-provider'});
 assert.ok(tabs.has(tab)); assert.ok(!tabs.has(ordinary));
});

test('preserve reports real production debugger detach failure as cleanup warning',async()=>{
 pageEval=()=>({result:{value:{}}});
 const tab=(await call('open_tab',{url:'https://draft.example/warnings',sessionId:'detach-fail'})).tabId;
 await call('snapshot',{tabId:tab,sessionId:'detach-fail'});
 const original=chrome.debugger.detach; chrome.debugger.detach=async()=>{throw new Error('detach failure');};
 try {const result=await call('preserve_tab',{tabId:tab,sessionId:'detach-fail'});assert.equal(result.status,'preserved');assert.ok(result.cleanupWarnings.some(w=>w.includes('Debugger')));assert.ok(tabs.has(tab));}
 finally {chrome.debugger.detach=original;}
});
test('provider cleanup propagates retained-tab storage warnings',async()=>{
 const tab=(await call('open_tab',{url:'https://draft.example/warnings',clientId:'warning-provider'})).tabId;
 const original=chrome.storage.session.get;chrome.storage.session.get=async key=>{if(key==='preservedTab:'+tab)throw new Error('storage unavailable');return original(key);};
 try {const result=await call('close_client_tabs',{clientId:'warning-provider'});assert.ok(result.warnings.some(w=>w.includes('storage unavailable')));assert.ok(tabs.has(tab));}
 finally {chrome.storage.session.get=original;}
});

test("a tab screenshot captures that tab and reports its CSS size", async () => {
  const tab = (await call("open_tab", { url: "https://shot.example/" })).tabId;
  const methods = [];
  pageEval = (method) => {
    methods.push(method);
    if (method === "Page.captureScreenshot") return { data: "YQ==" };
    if (method === "Runtime.evaluate") return { result: { value: { width: 1280, height: 720 } } };
    return {};
  };
  const shot = await call("screenshot", { tabId: tab });
  assert.equal(shot.data, "YQ==");
  assert.equal(shot.cssWidth, 1280);
  assert.equal(shot.cssHeight, 720);
  assert.ok(methods.includes("Page.startScreencast"));
  assert.ok(methods.includes("Page.captureScreenshot"));
  assert.equal(methods.includes("Page.captureVisibleTab"), false);
  pageEval = () => ({ result: { value: {} } });
});

test("a closed agent tab says who closed it", async () => {
  const opened = await call("open_tab", { url: "https://close.example/page", sessionId: "job-1" });
  await call("close_tab", { tabId: opened.tabId, sessionId: "job-1" });
  const listed = await call("list_tabs", { sessionId: "job-1" });
  const entry = listed.recentlyClosed.find((item) => item.tabId === opened.tabId);
  assert.equal(entry.reason, "close_tab");
  assert.match(entry.detail, /browser_close_tab/);
  assert.match(entry.detail, /job-1/);
  assert.match(await refuses("snapshot", { tabId: opened.tabId, sessionId: "job-1" }), /browser_close_tab/);

  const userTab = await call("open_tab", { url: "https://close.example/user", sessionId: "job-1" });
  tabRemovedListener(userTab.tabId);
  const after = await call("list_tabs", { sessionId: "job-1" });
  const outside = after.recentlyClosed.find((entry) => entry.tabId === userTab.tabId);
  assert.equal(outside.reason, "outside");
  assert.match(outside.detail, /outside the agent/);
});

test("a JavaScript dialog pauses the tab until it is answered", async () => {
  const tab = (await call("open_tab", { url: "https://dialogs.example/" })).tabId;
  await call("snapshot", { tabId: tab });
  debuggerEventListener({ tabId: tab }, "Page.javascriptDialogOpening", { type: "alert", message: "Saved?" });
  const seen = await call("snapshot", { tabId: tab });
  assert.equal(seen.jsDialog.type, "alert");
  assert.equal(seen.jsDialog.message, "Saved?");
  assert.match(await refuses("click", { tabId: tab, index: 0 }), /dialog/);
  const answered = await call("handle_dialog", { tabId: tab, action: "accept", dialogId: seen.jsDialog.id });
  assert.equal(answered.action, "accept");
  assert.equal(answered.dialog.id, seen.jsDialog.id);
  assert.match(await refuses("handle_dialog", { tabId: tab, action: "accept", dialogId: seen.jsDialog.id }), /no longer open/);
});

test("page errors keep a failed request and strip its query", async () => {
  const tab = (await call("open_tab", { url: "https://errors.example/" })).tabId;
  await call("snapshot", { tabId: tab });
  debuggerEventListener({ tabId: tab }, "Log.entryAdded", {
    entry: {
      level: "error", source: "network", timestamp: Date.now(),
      url: "https://user:secret@errors.example/path?token=1",
      text: "Failed to load resource: the server responded with a status of 500",
    },
  });
  const report = await call("page_errors", { tabId: tab });
  assert.equal(report.entries.length, 1);
  assert.equal(report.entries[0].kind, "request");
  assert.equal(report.entries[0].text, "HTTP 500");
  assert.equal(report.entries[0].url.includes("token"), false);
  assert.equal(report.entries[0].url.includes("secret"), false);
  assert.equal(report.entries[0].url.includes("user"), false);
});

test('form snapshot refuses pending navigation before reading field values',async()=>{
 const tab=(await call('open_tab',{url:'https://read.example/apply'})).tabId;
 let reads=0;pageEval=()=>{reads++;return {result:{value:{}}};};
 tabs.get(tab).pendingUrl='https://next.example/apply';
 assert.match(await refuses('form_snapshot',{tabId:tab}),/navigation in progress/);assert.equal(reads,0);
});

// ── runner ──────────────────────────────────────────────────────────────────

const filter = process.env.DESKHAND_TEST_FILTER;
const selected = filter ? checks.filter(([name]) => name.includes(filter)) : checks;
if (filter && selected.length === 0) {
  console.error(`no test matched ${JSON.stringify(filter)}`);
  process.exit(1);
}
let failed = 0;
for (const [name, body] of selected) {
  try {
    await body();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${error.message}`);
  }
}
console.log(failed ? `\n${failed} failed` : `\n${selected.length} passed`);
process.exit(failed ? 1 : 0);
