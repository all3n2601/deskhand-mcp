import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pageScripts = fs.readFileSync(path.join(here, "page-scripts.js"), "utf8");
const source = fs.readFileSync(path.join(here, "background.js"), "utf8");
const manifest = JSON.parse(fs.readFileSync(path.join(here, "manifest.json"), "utf8"));
assert.deepEqual(manifest.background.scripts, ["page-scripts.js", "background.js"],
  "Zen loads the shared page readers before the background script that calls them");
assert.ok(manifest.permissions.includes("storage"), "snapshot keeps upload identity in storage.session");
assert.ok(manifest.permissions.includes("webNavigation"), "frames are listed through webNavigation");
let messageListener;
const runtimeMessageListeners = [];
/** Every runtime.onMessage listener, as Firefox calls them: the first answer wins. */
const runtimeMessageListener = (message, sender) => {
  let answer;
  for (const listener of runtimeMessageListeners) answer ??= listener(message, sender);
  return answer;
};
let disconnectListener;
let alarmListener;
const sent = [];
const port = {
  onMessage: { addListener(fn) { messageListener = fn; } },
  onDisconnect: { addListener(fn) { disconnectListener = fn; } },
  postMessage(message) { sent.push(message); },
};
let connectedHost;
let capturedWindow;
let captureFailure;
const scripts = [];
/** What a page answers to an executed page reader; null leaves the glow stub in charge. */
let pageAnswer = null;
const sessionStorage = {};
const created = [];
const updated = [];
const removedTabs = [];
const promptWindows = [];
const closedPromptWindows = [];
let windowRemovedListener;
const zenTabs = [
  { id: 9, windowId: 7, title: "Example", url: "https://example.test/", active: true },
  { id: 11, windowId: 7, title: "Docs", url: "https://docs.example.test/guide", active: false },
  { id: 12, windowId: 7, title: "💤 Asleep", url: "https://asleep.example.test/", active: false, discarded: true },
];
const zenFrames = [
  { frameId: 0, parentFrameId: -1, url: "https://example.test/" },
  { frameId: 5, parentFrameId: 0, url: "https://boards.greenhouse.test/acme/jobs/1#apply" },
  { frameId: 6, parentFrameId: 0, url: "about:blank" },
];
/** A browser event: listeners are added and removed, and the test fires it. */
const event = () => {
  const listeners = [];
  return {
    listeners,
    addListener(fn) { listeners.push(fn); },
    removeListener(fn) { const at = listeners.indexOf(fn); if (at >= 0) listeners.splice(at, 1); },
    fire(...args) { for (const fn of [...listeners]) fn(...args); },
  };
};
const navigation = {
  onDOMContentLoaded: event(), onReferenceFragmentUpdated: event(), onHistoryStateUpdated: event(), onErrorOccurred: event(),
};
/** What the next load in a tab does: a document by default, or an error. */
let nextLoad = () => ({ event: "onDOMContentLoaded" });
const loadSoon = (tabId, url) => {
  const outcome = nextLoad(tabId, url);
  if (!outcome) return;
  Promise.resolve().then(() => navigation[outcome.event].fire({ tabId, frameId: 0, url, ...(outcome.error ? { error: outcome.error } : {}) }));
};
const tabEvents = { onCreated: event(), onRemoved: event() };
const reloaded = [];
const browser = {
  webNavigation: { getAllFrames: async ({ tabId }) => (tabId === 9 ? zenFrames : []), ...navigation },
  runtime: {
    connectNative(host) { connectedHost = host; return port; },
    getManifest() { return { version: "0.11.0" }; },
    getURL(pathname) { return `moz-extension://fake/${pathname}`; },
    onStartup: { addListener() {} },
    onInstalled: { addListener() {} },
    onMessage: { addListener(fn) { runtimeMessageListeners.push(fn); } },
  },
  alarms: { create() {}, onAlarm: { addListener(fn) { alarmListener = fn; } } },
  windows: {
    getLastFocused: async () => ({ id: 7 }),
    create: async (options) => { promptWindows.push(options); return { id: 70 + promptWindows.length }; },
    remove: async (windowId) => { closedPromptWindows.push(windowId); },
    onRemoved: { addListener(fn) { windowRemovedListener = fn; } },
  },
  tabs: {
    query: async (filter = {}) => (filter.active ? [zenTabs[0]] : zenTabs),
    ...tabEvents,
    create: async ({ url, active }) => {
      const tab = { id: 50 + created.length, windowId: 7, title: "", url, active: active !== false, status: "loading" };
      created.push({ url, active });
      zenTabs.push(tab);
      tabEvents.onCreated.fire({ ...tab });
      loadSoon(tab.id, url);
      return tab;
    },
    reload: async (tabId) => {
      reloaded.push(tabId);
      const tab = zenTabs.find((candidate) => candidate.id === tabId);
      tab.discarded = false;
      loadSoon(tabId, tab.url);
    },
    captureTab: async (tabId) => {
      if (captureFailure) throw captureFailure;
      return `data:image/png;base64,${Buffer.from(`tab ${tabId}`).toString("base64")}`;
    },
    remove: async (tabId) => {
      removedTabs.push(tabId);
      zenTabs.splice(zenTabs.findIndex((candidate) => candidate.id === tabId), 1);
    },
    update: async (tabId, changes) => {
      updated.push({ tabId, ...changes });
      if (changes.url) loadSoon(tabId, changes.url);
      return { ...zenTabs.find((candidate) => candidate.id === tabId), ...changes };
    },
    get: async (tabId) => {
      const tab = zenTabs.find((candidate) => candidate.id === tabId);
      if (!tab) throw new Error(`Invalid tab ID: ${tabId}`);
      return tab;
    },
    captureVisibleTab: async (windowId) => {
      if (captureFailure) throw captureFailure;
      capturedWindow = windowId;
      return "data:image/png;base64,aW1hZ2U=";
    },
    executeScript: async (tabId, options) => {
      scripts.push({ tabId, code: options.code, frameId: options.frameId, runAt: options.runAt });
      if (pageAnswer && !options.code.includes("deskhand-tab-glow")) return [await pageAnswer(options.code, tabId)];
      // Only the captured tab ever carries a glow to remove.
      return options.code.includes("return true") ? [tabId === 9] : [undefined];
    },
  },
};
const chrome = {
  // Firefox's chrome.* namespace takes callbacks and returns nothing, unlike
  // Chrome's; only browser.* returns promises. The shared Chrome code only
  // writes through chrome.storage, which still works.
  storage: { session: {
    set: (items, callback) => { Object.assign(sessionStorage, items); callback?.(); },
    get: (key, callback) => { callback?.(key in sessionStorage ? { [key]: sessionStorage[key] } : {}); },
  } },
};
browser.storage = { session: {
  set: async (items) => Object.assign(sessionStorage, items),
  get: async (key) => (key in sessionStorage ? { [key]: sessionStorage[key] } : {}),
} };

// Short timers (reconnects) run at once; long ones (a prompt's minutes-long timeout) never fire here.
const immediateTimeout = (fn, ms = 0) => { if (ms >= 10_000) return 0; fn(); return 1; };
const extensionContext = vm.createContext({ browser, chrome, setTimeout: immediateTimeout, clearTimeout, console, URL, TextEncoder, crypto: globalThis.crypto });
vm.runInContext(pageScripts, extensionContext, { filename: "page-scripts.js" });
vm.runInContext(source, extensionContext, { filename: "background.js" });
assert.equal(connectedHost, "dev.deskhand.zen");
await new Promise((resolve) => setTimeout(resolve, 0));
assert.match(scripts.at(-1).code, /remove/, "startup reconciliation removes a stale glow");
scripts.length = 0;

messageListener({ id: 1, command: "screenshot" });
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(capturedWindow, 7);
assert.equal(scripts[0].tabId, 9);
assert.match(scripts[0].code, /Deskhand is using this tab/);
assert.match(scripts.at(-1).code, /remove/);
assert.deepEqual(JSON.parse(JSON.stringify(sent.pop())), {
  id: 1,
  ok: true,
  result: {
    data: "aW1hZ2U=",
    mimeType: "image/png",
    windowId: 7,
    tabId: 9,
    title: "Example",
    url: "https://example.test/",
  },
});

messageListener({ id: 2, command: "ping" });
await new Promise((resolve) => setTimeout(resolve, 0));
const pingReply = JSON.parse(JSON.stringify(sent.pop()));
assert.deepEqual(pingReply, {
  id: 2,
  ok: true,
  result: {
    pong: true,
    browser: "zen",
    version: "0.11.0",
    capabilities: [
      "glow-leases-v1", "startup-reconciliation-v1", "indicator-cleanup-v1", "page-read-v1", "page-act-v1",
      "return-state-v1", "combobox-events-v1", "wake-tabs-v1", "tab-screenshot-v1", "hover-select-v1", "close-all-v1",
    ],
    link: { connects: 1, connectedForMs: pingReply.result.link.connectedForMs },
  },
});

messageListener({ id: 3, command: "unknown" });
await new Promise((resolve) => setTimeout(resolve, 0));
assert.match(sent.pop().error, /unknown command/);

captureFailure = new Error("capture failed");
const scriptsBeforeFailure = scripts.length;
messageListener({ id: 4, command: "screenshot" });
await new Promise((resolve) => setTimeout(resolve, 0));
assert.match(sent.pop().error, /capture failed/);
assert.equal(scripts.length, scriptsBeforeFailure + 2, "failed captures still remove the glow");
assert.match(scripts.at(-1).code, /remove/);

await vm.runInContext(`showCaptureGlow(9, "stuck")`, extensionContext);
const beforeDisconnect = scripts.length;
disconnectListener();
await new Promise((resolve) => setTimeout(resolve, 0));
assert.ok(scripts.length > beforeDisconnect, "disconnect cleans any glow still leased to the host");
assert.match(scripts.at(-1).code, /remove/);

await vm.runInContext(`showCaptureGlow(9, "expired")`, extensionContext);
vm.runInContext(`glowLeases.get(9).expiresAt = 1`, extensionContext);
const beforeSweep = scripts.length;
alarmListener({ name: "deskhand-glow-sweep" });
await new Promise((resolve) => setTimeout(resolve, 0));
assert.ok(scripts.length > beforeSweep, "the TTL alarm removes an abandoned glow");
assert.match(scripts.at(-1).code, /remove/);

await vm.runInContext(`showCaptureGlow(9, "live-options")`, extensionContext);
const scriptsOnTab9 = () => scripts.filter((script) => script.tabId === 9).length;
const beforeLiveCleanup = scriptsOnTab9();
const liveCleanup = await runtimeMessageListener(
  { type: "deskhand-cleanup-indicators" },
  { url: "moz-extension://fake/options.html" },
);
assert.equal(liveCleanup.ok, true);
assert.equal(liveCleanup.preserved, 1, "the options cleanup preserves a live capture lease");
assert.equal(scriptsOnTab9(), beforeLiveCleanup, "a live glow is not removed by the stale cleanup");

vm.runInContext(`glowLeases.get(9).expiresAt = 1`, extensionContext);
const staleCleanup = await runtimeMessageListener(
  { type: "deskhand-cleanup-indicators" },
  { url: "moz-extension://fake/options.html" },
);
assert.equal(staleCleanup.ok, true);
assert.equal(staleCleanup.cleaned, 1);
assert.match(scripts.at(-1).code, /remove/);

assert.equal(
  runtimeMessageListener(
    { type: "deskhand-cleanup-indicators" },
    { url: "https://untrusted.example/" },
  ),
  undefined,
  "web pages cannot invoke extension cleanup",
);

// ── page readers: the same payloads the Chrome extension returns ────────────

async function command(id, name, params = {}) {
  messageListener({ id, command: name, params });
  return replyTo(id, name);
}

/** The reply to a command already sent, once it arrives. */
async function replyTo(id, name = `request ${id}`) {
  for (let tick = 0; tick < 50 && !sent.some((message) => message.id === id); tick++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  const index = sent.findIndex((message) => message.id === id);
  assert.notEqual(index, -1, `no reply to ${name}`);
  return JSON.parse(JSON.stringify(sent.splice(index, 1)[0]));
}

let reply = await command(20, "list_tabs");
assert.deepEqual(reply, {
  id: 20,
  ok: true,
  result: {
    browser: "zen",
    scope: "all",
    tabs: [
      { tabId: 9, windowId: 7, title: "Example", url: "https://example.test/", active: true, discarded: false, owned: false, adopted: false },
      { tabId: 11, windowId: 7, title: "Docs", url: "https://docs.example.test/guide", active: false, discarded: false, owned: false, adopted: false },
      { tabId: 12, windowId: 7, title: "💤 Asleep", url: "https://asleep.example.test/", active: false, discarded: true, owned: false, adopted: false },
    ],
  },
}, "every Zen tab is listed, with whether it is loaded: Zen has no agent tab group");

scripts.length = 0;
pageAnswer = (code) => {
  assert.match(code, /function readPageInPage/, "read runs the shared Chrome page reader");
  return { title: "Docs", url: "https://docs.example.test/guide", text: "# Guide\nintro\nthe needle line\nouter" };
};
reply = await command(21, "read", { tabId: 11, query: "needle" });
assert.equal(scripts[0].tabId, 11);
assert.deepEqual(reply.result, {
  title: "Docs",
  url: "https://docs.example.test/guide",
  text: "# Guide\nintro\nthe needle line\nouter",
  offset: 0,
  end: 35,
  total: 35,
  matches: 1,
});

const expectedCaller = await (async () => {
  // callerKey keeps a random per-install secret in storage.session and HMACs the id with it.
  const probe = await vm.runInContext(`callerKey(${JSON.stringify(JSON.stringify(["c1", "s1"]))})`, extensionContext);
  const secret = sessionStorage.callerSecret;
  assert.match(secret, /^[0-9a-f]{64}$/, "the secret is a random 32-byte hex string");
  const { createHmac, createHash } = await import("node:crypto");
  const key = createHmac("sha256", Buffer.from(secret, "hex")).update(JSON.stringify(["c1", "s1"])).digest("hex").slice(0, 16);
  assert.equal(probe, key);
  assert.notEqual(key, createHash("sha256").update(JSON.stringify(["c1", "s1"])).digest("hex").slice(0, 16), "not a bare hash");
  return key;
})();
pageAnswer = (code) => {
  assert.ok(code.startsWith(vm.runInContext("SNAPSHOT_JS.slice(0, -2)", extensionContext)), "snapshot runs the shared expression");
  assert.ok(code.endsWith(`({"offset":0,"limit":5,"changesOnly":false,"caller":"${expectedCaller}"})`), `snapshot sends the hashed session caller: ${code.slice(-90)}`);
  return { title: "Example", url: "https://example.test/", elements: [{ index: 0, tag: "a" }], scope: "page", total: 1,
    offset: 0, limit: 5, frames: [], uploadIdentity: { key: "u1" }, truncated: false, nextOffset: null };
};
reply = await command(22, "snapshot", { tabId: 9, offset: 0, limit: 5, clientId: "c1", sessionId: "s1" });
assert.equal(reply.ok, true);
assert.deepEqual(reply.result.elements, [{ index: 0, tag: "a" }]);
assert.deepEqual(sessionStorage["uploadSnapshot:9"], { key: "u1" });

reply = await command(220, "snapshot", { tabId: 9, changesOnly: true, limit: 5 });
assert.match(reply.error, /changes_only cannot be combined with offset or limit/);
pageAnswer = () => ({ title: "Example", url: "https://example.test/", elements: [], scope: "page", total: 0, offset: 0, limit: 250, frames: 0, truncated: false, nextOffset: null });
reply = await command(222, "snapshot", { tabId: 9, changesOnly: true, offset: null, limit: null });
assert.equal(reply.error, undefined, "null offset and limit mean absent, as in Chrome");
reply = await command(221, "click", { tabId: 9, index: 3, changesOnly: true });
assert.match(reply.error, /changes_only requires return_state=true on actions/);

reply = await command(23, "snapshot", { tabId: 9, limit: 999 });
assert.match(reply.error, /limit must be an integer from 1 to 250/, "snapshot keeps Chrome's argument contract");

pageAnswer = (code) => {
  assert.equal(code, vm.runInContext("FORM_SNAPSHOT_JS(true)", extensionContext), "Zen answers the Input domain with page events, so comboboxes are offered");
  return { snapshotId: "s1", fields: [{ index: 0, label: "Email", value: "a@b.test" }, { index: 1, label: "Password", secret: true, value: "hunter2" }] };
};
reply = await command(24, "form_snapshot", { tabId: 9 });
assert.deepEqual(reply.result.fields, [{ index: 0, label: "Email", value: "a@b.test" }, { index: 1, label: "Password", secret: true }],
  "a secret field's value never leaves the page");

scripts.length = 0;
reply = await command(25, "read", { tabId: 11, sites: [{ pattern: "docs.example.test", rule: "block" }] });
assert.equal(reply.ok, false);
assert.match(reply.error, /blocked/);
assert.equal(scripts.length, 0, "a blocked site is never read");

reply = await command(26, "read", { tabId: 9, sites: [{ pattern: "example.test", rule: "ask" }] });
assert.equal(reply.ok, false);
assert.match(reply.error, /approval/, "Zen cannot ask the user yet, so an ask rule refuses");

pageAnswer = () => { throw new Error("Missing host permission for the tab"); };
reply = await command(27, "read", { tabId: 9 });
assert.equal(reply.ok, false);
assert.match(reply.error, /Zen does not let extensions read this page/);

// Firefox reports most injection failures as one generic message. A trivial
// probe tells a reader that threw apart from a page Zen will not inject into.
pageAnswer = (code) => {
  if (code === "1") return 1;
  throw new Error("An unexpected error occurred");
};
reply = await command(30, "read", { tabId: 9 });
assert.equal(reply.ok, false);
assert.match(reply.error, /the page reader failed in Zen/);
assert.match(reply.error, /scripts do run in this tab/);
assert.match(reply.error, /An unexpected error occurred/);

pageAnswer = () => { throw new Error("An unexpected error occurred"); };
reply = await command(31, "read", { tabId: 9 });
assert.match(reply.error, /Zen would not run a script in this tab/);
assert.match(reply.error, /An unexpected error occurred/);

// Zen's own pages answer with no frame result at all rather than an error.
const realExecuteScript = browser.tabs.executeScript;
browser.tabs.executeScript = async () => [];
reply = await command(32, "read", { tabId: 9 });
assert.match(reply.error, /Zen does not let extensions read this page/);
browser.tabs.executeScript = realExecuteScript;

scripts.length = 0;
reply = await command(33, "read", { tabId: 12 });
assert.match(reply.error, /tab 12 is unloaded/, "an unloaded tab says why it cannot be read");
assert.equal(scripts.length, 0, "an unloaded tab is not injected into");

reply = await command(28, "read", { tabId: 404 });
assert.equal(reply.ok, false);
assert.match(reply.error, /no Zen tab 404/);

reply = await command(29, "read", {});
assert.match(reply.error, /tabId/);
pageAnswer = null;

// ── acting: open, navigate, fill and type ───────────────────────────────────

reply = await command(40, "open_tab", { url: "https://new.example.test/" });
assert.deepEqual({ ...created.at(-1) }, { url: "https://new.example.test/", active: false }, "an agent tab opens in the background");
const agentTabId = reply.result.tabId;
assert.equal(reply.result.url, "https://new.example.test/");
assert.ok(sessionStorage.zenAgentTabs.includes(agentTabId), "Deskhand remembers the tabs it opened");

const createdBefore = created.length;
reply = await command(41, "open_tab", { url: "https://bad.example.test/", sites: [{ pattern: "bad.example.test", rule: "block" }] });
assert.match(reply.error, /blocked/);
assert.equal(created.length, createdBefore, "a blocked site is never opened");

reply = await command(42, "navigate", { tabId: agentTabId, url: "https://next.example.test/page" });
assert.equal(reply.result.navigation.status, "loaded", "navigate answers once the new document is there");
delete reply.result.navigation;
assert.deepEqual(reply.result, { tabId: agentTabId, url: "https://next.example.test/page" });
assert.deepEqual(JSON.parse(JSON.stringify(updated.at(-1))), { tabId: agentTabId, url: "https://next.example.test/page" }, "navigation never activates the tab");

reply = await command(43, "navigate", { tabId: 9, url: "https://next.example.test/" });
assert.match(reply.error, /only navigates tabs Deskhand opened in Zen/, "the user's own tabs are never navigated away");

reply = await command(44, "navigate", { tabId: agentTabId, url: "https://bad.example.test/", sites: [{ pattern: "bad.example.test", rule: "block" }] });
assert.match(reply.error, /blocked/);

pageAnswer = () => ({ snapshotId: "s1", url: "https://example.test/#top", fields: [{ index: 0, label: "Email" }] });
await command(45, "form_snapshot", { tabId: 9 });
assert.deepEqual(JSON.parse(JSON.stringify(sessionStorage["formSnapshot:9"])), { snapshotId: "s1", url: "https://example.test/", scope: "top" },
  "a form snapshot is remembered so a later fill can refuse a stale one");

scripts.length = 0;
pageAnswer = (code) => {
  if (code.includes(".validate(")) return { ok: true };
  if (code.includes(".fieldKind(")) return { kind: "text" };
  if (code.includes(".apply(")) return { status: "applied" };
  throw new Error(`unexpected fill script ${code.slice(0, 40)}`);
};
reply = await command(46, "fill", { tabId: 9, snapshotId: "s1", entries: [{ index: 0, value: "a@b.test" }] });
assert.deepEqual(reply.result, { status: "filled", applied: [0], count: 1 });
assert.match(scripts[0].code, /Deskhand is using this tab/, "the tab glows while Deskhand fills it");
assert.match(scripts.at(-1).code, /remove/, "the glow is removed afterwards");

reply = await command(47, "fill", { tabId: 9, snapshotId: "old", entries: [{ index: 0, value: "x" }] });
assert.match(reply.error, /stale form snapshot/);

pageAnswer = (code) => {
  if (code.includes("ordinaryTextEntryGuard")) return { allowed: true };
  if (code.includes("insertText")) return { inserted: true };
  throw new Error("unexpected type script");
};
reply = await command(48, "type", { tabId: 9, text: "hello" });
assert.deepEqual(reply.result, { typed: 5 });

pageAnswer = (code) => (code.includes("ordinaryTextEntryGuard")
  ? { allowed: false, reason: "secure field: use browser_request_credentials, not browser_type" }
  : { inserted: true });
reply = await command(49, "type", { tabId: 9, text: "hunter2" });
assert.match(reply.error, /secure field/, "passwords are never typed");

reply = await command(51, "close_tab", { tabId: 9 });
assert.match(reply.error, /only closes tabs Deskhand opened in Zen/, "the user's tabs are never closed");
assert.equal(removedTabs.length, 0);
reply = await command(52, "close_tab", { tabId: agentTabId });
assert.deepEqual(reply.result, { closed: agentTabId });
assert.deepEqual([...removedTabs], [agentTabId]);
assert.ok(!sessionStorage.zenAgentTabs.includes(agentTabId), "a closed tab is forgotten");

pageAnswer = (code) => (code.includes("ordinaryTextEntryGuard") ? { allowed: true } : { inserted: false });
reply = await command(50, "type", { tabId: 9, text: "x" });
assert.match(reply.error, /nothing editable is focused/);
pageAnswer = null;

// ── clicking and attaching files ────────────────────────────────────────────

scripts.length = 0;
pageAnswer = (code) => {
  if (code.includes("scrollIntoView")) return { ok: true, tag: "button", label: "Apply", href: null, x: 40, y: 60, reachable: true };
  if (code.includes("'pointerdown'")) return { ok: true };
  if (code.includes("__cuClickProbe")) return {};
  throw new Error(`unexpected click script ${code.slice(0, 60)}`);
};
reply = await command(60, "click", { tabId: 9, index: 3 });
assert.deepEqual(reply.result, {
  ok: true, tag: "button", href: null, x: 40, y: 60, route: "page-events",
  why: "Zen extensions cannot send real mouse input", target: '[3] button "Apply"',
}, "a Zen click is page events, and says so");
assert.ok(scripts.some((script) => script.code.includes("'pointerdown'")), "the page events were fired");
assert.ok(scripts.some((script) => /__cuClickProbe/.test(script.code) && !script.code.includes("scrollIntoView")),
  "the real-input probe the target lookup installs is removed again");
assert.match(scripts[0].code, /Deskhand is using this tab/, "the tab glows while Deskhand clicks");

scripts.length = 0;
reply = await command(600, "click", { tabId: 9, index: 3, expectLabel: "Apply" });
assert.ok(scripts.some((script) => script.code.includes('"Apply"') && script.code.includes("scrollIntoView")), "expectLabel reaches the click lookup");
pageAnswer = (code) => {
  if (code.includes("scrollIntoView")) return { ok: false, reason: "label changed" };
  return {};
};
scripts.length = 0;
reply = await command(601, "click", { tabId: 9, index: 3, expectLabel: "Other" });
assert.match(reply.error, /label changed/);
assert.ok(!scripts.some((script) => script.code.includes("'pointerdown'")), "a refused lookup fires no events");
pageAnswer = (code) => {
  if (code.includes("scrollIntoView")) return { ok: true, tag: "button", label: "Apply", href: null, x: 40, y: 60, reachable: true };
  if (code.includes("'pointerdown'")) return { ok: true };
  if (code.includes("__cuClickProbe")) return {};
  throw new Error(`unexpected click script ${code.slice(0, 60)}`);
};
reply = await command(60, "click", { tabId: 9, x: 10, y: 20, expectLabel: "Apply" });
assert.equal(reply.error, "expect_label needs an index from browser_snapshot");
reply = await command(61, "click", { tabId: 9, x: 10, y: 20 });
assert.match(reply.error, /index from browser_snapshot/, "coordinates need real input, which Zen cannot send");

reply = await command(62, "click", { tabId: 9, index: "1); alert(1" });
assert.match(reply.error, /index must be an element index/, "only a plain index reaches page script");

pageAnswer = (code) => (code.includes("scrollIntoView") ? { ok: false, reason: "element 3 is no longer on the page" } : {});
reply = await command(63, "click", { tabId: 9, index: 3 });
assert.match(reply.error, /no longer on the page/);

// Files arrive base64 in chunks: native messaging caps each message near 1 MB.
reply = await command(64, "upload_chunk", { uploadId: "u1", seq: 0, data: "aGVs" });
assert.deepEqual(reply.result, { received: 1 });
await command(65, "upload_chunk", { uploadId: "u1", seq: 1, data: "bG8=" });
sessionStorage["uploadSnapshot:9"] = { nonce: "n1", url: "https://example.test/" };
let uploadScript;
pageAnswer = (code) => {
  uploadScript = code;
  return { ok: true, live: [{ name: "resume.pdf", size: 5 }], multiple: false, accept: ".pdf" };
};
reply = await command(66, "upload_file", {
  tabId: 9, index: 2, files: [{ name: "resume.pdf", size: 5, uploadId: "u1" }],
});
assert.deepEqual(reply.result, {
  status: "selected", index: 2, selectedCount: 1, files: [{ name: "resume.pdf", size: 5 }],
  inputCleared: false, multiple: false, accept: ".pdf",
});
assert.match(uploadScript, /__deskhandUploadSnapshot/, "only the snapshotted file input is used");
assert.match(uploadScript, /"aGVsbG8="/, "the chunks are joined in order");
assert.match(uploadScript, /application\/pdf/, "the file gets a MIME type from its name");
assert.match(uploadScript, /DataTransfer/);

reply = await command(67, "upload_file", { tabId: 9, index: 2, files: [{ name: "resume.pdf", size: 5, uploadId: "u1" }] });
assert.match(reply.error, /upload data is incomplete/, "chunks are used once and forgotten");

await command(68, "upload_chunk", { uploadId: "u2", seq: 0, data: "aGVsbG8=" });
pageAnswer = () => ({ ok: true, live: [{ name: "resume.pdf", size: 4 }], multiple: false, accept: null });
reply = await command(69, "upload_file", { tabId: 9, index: 2, files: [{ name: "resume.pdf", size: 5, uploadId: "u2" }] });
assert.equal(reply.result.status, "attachment_unverified", "a size mismatch is never reported as selected");

await command(70, "upload_chunk", { uploadId: "u3", seq: 0, data: "aGVsbG8=" });
pageAnswer = () => ({ ok: false, reason: "stale, ambiguous or non-file target — call browser_snapshot again" });
reply = await command(71, "upload_file", { tabId: 9, index: 2, files: [{ name: "resume.pdf", size: 5, uploadId: "u3" }] });
assert.match(reply.error, /stale, ambiguous or non-file target/);

delete sessionStorage["uploadSnapshot:9"];
await command(72, "upload_chunk", { uploadId: "u4", seq: 0, data: "aGVsbG8=" });
reply = await command(73, "upload_file", { tabId: 9, index: 2, files: [{ name: "resume.pdf", size: 5, uploadId: "u4" }] });
assert.match(reply.error, /stale upload snapshot/);
pageAnswer = null;

// ── keys ────────────────────────────────────────────────────────────────────

let keyScript;
pageAnswer = (code) => { keyScript = code; return { pressed: "Enter" }; };
reply = await command(80, "press", { tabId: 9, key: "Enter" });
assert.deepEqual(reply.result, { pressed: "Enter" });
assert.match(keyScript, /KeyboardEvent/);
assert.match(keyScript, /"Enter"/);

pageAnswer = () => ({ pressed: "Tab", moved: true, focused: 'input "Email"' });
reply = await command(81, "press", { tabId: 9, key: "Tab" });
assert.deepEqual(reply.result, { pressed: "Tab", focused: 'input "Email"', handledByPage: false });

pageAnswer = () => ({ pressed: "Tab", handled: true });
reply = await command(82, "press", { tabId: 9, key: "Tab" });
assert.deepEqual(reply.result, { pressed: "Tab", focused: null, handledByPage: true });

pageAnswer = () => ({ pressed: "Tab", moved: false, reason: "no focusable element follows" });
reply = await command(83, "press", { tabId: 9, key: "Tab" });
assert.match(reply.error, /Tab did not move focus \(no focusable element follows\)/, "an unmoved Tab is an error, as in Chrome");

// Template literals drop a lone backslash: the page must receive /\s+/, not /s+/,
// or "Password" is reported as "Pa word".
assert.match(vm.runInContext(`ZEN_KEY_JS("Tab")`, extensionContext), /\.replace\(\/\\s\+\/g/);

scripts.length = 0;
reply = await command(84, "press", { tabId: 9, key: "F5" });
assert.match(reply.error, /unsupported key: F5/);
assert.equal(scripts.length, 0);
pageAnswer = null;

// ── taking over one of the user's tabs ──────────────────────────────────────

reply = await command(85, "use_tab", { tabId: 11 });
assert.deepEqual(reply.result, { tabId: 11, title: "Docs", url: "https://docs.example.test/guide", adopted: true });
reply = await command(86, "use_tab", { tabId: 11 });
assert.equal(reply.result.adopted, false, "a tab already driven is not taken twice");
reply = await command(87, "list_tabs");
const docs = reply.result.tabs.find((tab) => tab.tabId === 11);
assert.equal(docs.adopted, true, "the list says which user tab Deskhand is driving");
assert.equal(reply.result.tabs.find((tab) => tab.tabId === 9).adopted, false);

reply = await command(88, "navigate", { tabId: 11, url: "https://docs.example.test/next" });
assert.equal(reply.ok, true, "an adopted tab may be navigated, as in Chrome");
const removedBefore = removedTabs.length;
reply = await command(89, "close_tab", { tabId: 11 });
assert.deepEqual(reply.result, { released: 11 }, "closing an adopted tab releases it instead");
assert.equal(removedTabs.length, removedBefore, "the user's tab stays open");
reply = await command(90, "navigate", { tabId: 11, url: "https://docs.example.test/again" });
assert.match(reply.error, /only navigates tabs Deskhand opened in Zen/, "a released tab is the user's again");

await command(91, "use_tab", { tabId: 11 });
reply = await command(92, "release_tab", { tabId: 11 });
assert.deepEqual(reply.result, { released: 11 });
reply = await command(93, "release_tab", { tabId: 9 });
assert.match(reply.error, /not driving Zen tab 9/);
reply = await command(94, "use_tab", { tabId: 12 });
assert.equal(reply.result.adopted, true, "taking over an unloaded tab is the go-ahead to load it");
assert.equal(reply.result.woken, true);
assert.deepEqual(reloaded, [12], "it is loaded again with a reload, in the background");
assert.equal(updated.some((change) => change.tabId === 12 && change.active), false, "waking never selects the tab");
reply = await command(95, "release_tab", { tabId: 12 });
assert.deepEqual(reply.result, { released: 12 });

// ── forms inside frames ─────────────────────────────────────────────────────

reply = await command(100, "frames", { tabId: 9 });
assert.deepEqual(reply.result, {
  browser: "zen", parentOrigin: "https://example.test", parentPath: "/",
  frames: [
    { frameId: "zf5", origin: "https://boards.greenhouse.test", path: "/acme/jobs/1", supported: true },
    { frameId: "zf6", origin: "about:blank", path: "", supported: false, reason: "opaque frame origin" },
  ],
}, "Zen inspects cross-origin frames directly, by frame");

reply = await command(101, "frames", { tabId: 9, sites: [{ pattern: "greenhouse.test", rule: "block" }] });
assert.deepEqual(JSON.parse(JSON.stringify(reply.result.frames[0])),
  { frameId: "zf5", origin: "https://boards.greenhouse.test", path: "/acme/jobs/1", supported: false, reason: "blocked by the user's site rules" });

scripts.length = 0;
pageAnswer = () => ({ snapshotId: "fs1", url: "https://boards.greenhouse.test/acme/jobs/1#apply", fields: [{ index: 0, label: "First name" }] });
reply = await command(102, "form_snapshot", { tabId: 9, frameId: "zf5" });
assert.equal(reply.result.snapshotId, "fs1");
assert.equal(scripts.at(-1).frameId, 5, "the form engine runs inside the frame");
assert.deepEqual(JSON.parse(JSON.stringify(sessionStorage["formSnapshot:9"])),
  { snapshotId: "fs1", url: "https://boards.greenhouse.test/acme/jobs/1", scope: "frame", frameId: 5 });

scripts.length = 0;
pageAnswer = (code) => (code.includes(".validate(") ? { ok: true } : { status: "applied" });
reply = await command(103, "fill", { tabId: 9, frameId: "zf5", snapshotId: "fs1", entries: [{ index: 0, value: "Allen" }] });
assert.deepEqual(reply.result, { status: "filled", applied: [0], count: 1, frameId: "zf5" });
assert.ok(scripts.filter((script) => /\.(validate|apply)\(/.test(script.code)).every((script) => script.frameId === 5),
  "every fill step runs in the frame");

reply = await command(104, "fill", { tabId: 9, snapshotId: "fs1", entries: [{ index: 0, value: "x" }] });
assert.match(reply.error, /this form snapshot belongs to a frame/);
reply = await command(105, "form_snapshot", { tabId: 9, frameId: "zf99" });
assert.match(reply.error, /no frame zf99/);
reply = await command(106, "form_snapshot", { tabId: 9, frameId: "zf6" });
assert.match(reply.error, /opaque frame origin/);
reply = await command(107, "form_snapshot", { tabId: 9, frameId: "zf5", sites: [{ pattern: "greenhouse.test", rule: "block" }] });
assert.match(reply.error, /blocked/);
reply = await command(108, "form_snapshot", { tabId: 9, frameId: "f0564ecfb" });
assert.match(reply.error, /frame_id must be the id from browser_frames/);
pageAnswer = null;

// ── the sign-in prompt: the user types, the page receives, the agent never sees ──

const promptPage = { url: "moz-extension://fake/prompt.html#1" };
async function untilPromptOpen(count) {
  for (let tick = 0; tick < 50 && promptWindows.length < count; tick++) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(promptWindows.length, count, "the prompt window opened");
}
let filledEntries;
pageAnswer = (code) => {
  if (code.includes("describeFieldsInPage")) return [{ index: 4, found: true, editable: true, label: "Password", type: "password" }];
  if (code.includes("fillFieldsInPage")) {
    filledEntries = code;
    return { filled: [4], missing: [] };
  }
  return {};
};
messageListener({ id: 110, command: "request_credentials", params: { tabId: 9, fields: [{ index: 4 }], reason: "sign in to apply" } });
await untilPromptOpen(1);
assert.equal(promptWindows[0].type, "popup");
assert.match(promptWindows[0].url, /prompt\.html#1$/);
const spec = await runtimeMessageListener({ type: "cu-prompt-init", id: "1" }, promptPage);
assert.deepEqual(JSON.parse(JSON.stringify(spec.fields)), [{ index: 4, kind: "password", label: "Password", pageType: "password" }]);
assert.equal(spec.origin, "https://example.test");
assert.equal(await runtimeMessageListener({ type: "cu-prompt-init", id: "1" }, { url: "https://evil.test/" }), undefined,
  "a web page cannot read the prompt");
runtimeMessageListener({ type: "cu-prompt-answer", id: "1", approved: true, values: { 4: "hunter2" } }, promptPage);
reply = await replyTo(110);
assert.deepEqual(reply.result, { origin: "https://example.test", filled: [4], missing: [] });
assert.doesNotMatch(JSON.stringify(reply), /hunter2/, "the agent never sees what the user typed");
assert.match(filledEntries, /hunter2/, "the page received it");

messageListener({ id: 111, command: "request_credentials", params: { tabId: 9, fields: [{ index: 4 }] } });
await untilPromptOpen(2);
windowRemovedListener(72);
reply = await replyTo(111);
assert.equal(reply.result.cancelled, true, "closing the prompt cancels it");

reply = await command(112, "request_credentials", { tabId: 9, fields: [] });
assert.match(reply.error, /fields must list 1 to 6 inputs/);
pageAnswer = null;

// ── smoothness: timing, loading pages, unloaded tabs, new tabs ──────────────

// Firefox's default document_idle holds a script about a second on any page
// still loading an image or a long poll, so every reader asks for document_end.
scripts.length = 0;
pageAnswer = () => ({ title: "Example", url: "https://example.test/", text: "x" });
await command(120, "read", { tabId: 9 });
assert.ok(scripts.length > 0 && scripts.every((script) => script.runAt === "document_end"),
  "page readers never wait for document_idle");
await vm.runInContext(`showCaptureGlow(9, "timing")`, extensionContext);
await vm.runInContext(`hideCaptureGlow(9, "timing")`, extensionContext);
assert.ok(scripts.slice(-2).every((script) => script.runAt === "document_end"), "nor does the glow");

// Between documents Firefox answers with no result; while the tab is loading,
// that is a page on its way, not a page Zen protects.
const loadingTab = { id: 13, windowId: 7, title: "", url: "https://slow.example.test/", active: false, status: "loading" };
zenTabs.push(loadingTab);
let emptyAnswers = 3;
const executeScriptBefore = browser.tabs.executeScript;
browser.tabs.executeScript = async (tabId, options) => {
  if (tabId === 13 && emptyAnswers-- > 0) return [];
  return executeScriptBefore(tabId, options);
};
reply = await command(121, "read", { tabId: 13 });
assert.equal(reply.ok, true, "a reader waits for a loading tab's document");
browser.tabs.executeScript = async (tabId, options) => (tabId === 13 ? [] : executeScriptBefore(tabId, options));
const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;
const stalled = command(122, "read", { tabId: 13 });
skew = 60_000;
reply = await stalled;
Date.now = realNow;
assert.match(reply.error, /still loading/, "a tab that never gets its document says it is loading, not protected");
browser.tabs.executeScript = executeScriptBefore;
zenTabs.splice(zenTabs.indexOf(loadingTab), 1);
pageAnswer = null;

// An unloaded tab Deskhand opened is loaded again; the user's own stay asleep.
reply = await command(123, "open_tab", { url: "https://agent.example.test/" });
const sleepyAgentTab = zenTabs.find((tab) => tab.id === reply.result.tabId);
sleepyAgentTab.discarded = true;
reloaded.length = 0;
pageAnswer = () => ({ title: "Agent", url: "https://agent.example.test/", text: "awake" });
reply = await command(124, "read", { tabId: sleepyAgentTab.id });
assert.equal(reply.ok, true, "an unloaded agent tab is read after loading it");
assert.deepEqual(reloaded, [sleepyAgentTab.id]);
zenTabs.find((tab) => tab.id === 12).discarded = true;
reply = await command(125, "read", { tabId: 12 });
assert.match(reply.error, /unloaded \(asleep\)\. Take it over with browser_use_tab/, "the user's unloaded tab says how to load it");
assert.deepEqual(reloaded, [sleepyAgentTab.id], "the user's tab is not loaded behind their back");

// Firefox aborts and restarts a load before committing it; that is not a failure.
let aborted = false;
nextLoad = (tabId, url) => {
  if (!aborted) {
    aborted = true;
    Promise.resolve().then(() => navigation.onErrorOccurred.fire({ tabId, frameId: 0, url, error: "Error code 2152398850" }));
  }
  return { event: "onDOMContentLoaded" };
};
reply = await command(126, "navigate", { tabId: sleepyAgentTab.id, url: "https://agent.example.test/next" });
assert.equal(reply.result.navigation.status, "loaded", "NS_BINDING_ABORTED before the commit is ignored");
nextLoad = () => ({ event: "onErrorOccurred", error: "Error code 2152398685" });
reply = await command(127, "navigate", { tabId: sleepyAgentTab.id, url: "https://nowhere.invalid/" });
assert.equal(reply.ok, true, "a failed load is still a navigation that happened");
assert.equal(reply.result.navigation.status, "failed");
nextLoad = () => ({ event: "onDOMContentLoaded" });

// A tab opened from an agent tab is the agent's, and the user's selected tab
// is put back in front if Zen selected the new one.
const opener = sleepyAgentTab.id;
const realQuery = browser.tabs.query;
let selectedTab = zenTabs[0];
browser.tabs.query = async (filter = {}) => (filter.active ? [selectedTab] : zenTabs);
pageAnswer = (code) => {
  if (code.includes("__cuClickProbe = {") || code.includes("scrollIntoView")) {
    return { ok: true, tag: "a", label: "Open", href: "https://agent.example.test/new", x: 1, y: 1, reachable: false };
  }
  if (code.includes("'click'")) {
    const child = { id: 60, windowId: 7, title: "", url: "https://agent.example.test/new", active: true, openerTabId: opener };
    zenTabs.push(child);
    tabEvents.onCreated.fire({ ...child });
    selectedTab = child;
    return { ok: true };
  }
  return {};
};
updated.length = 0;
reply = await command(128, "click", { tabId: opener, index: 0 });
assert.deepEqual(reply.result.openedTabIds, [60]);
assert.equal(reply.result.restoredSelection, true);
assert.deepEqual(JSON.parse(JSON.stringify(updated.at(-1))), { tabId: 9, active: true }, "the user's tab is selected again");
for (let tick = 0; tick < 10; tick++) await new Promise((resolve) => setTimeout(resolve, 0));
assert.ok(sessionStorage.zenAgentTabs.includes(60), "the new tab is Deskhand's to read, navigate and close");
browser.tabs.query = realQuery;
pageAnswer = null;

// return_state answers with the page after the action, like Chrome.
pageAnswer = (code) => (code.startsWith(vm.runInContext("SNAPSHOT_JS.slice(0, -2)", extensionContext))
  ? { title: "After", url: "https://agent.example.test/next", elements: [], scope: "page", total: 0, offset: 0, limit: 250, frames: 0, truncated: false, nextOffset: null }
  : { met: true });
reply = await command(129, "navigate", { tabId: opener, url: "https://agent.example.test/next", returnState: true, waitForSelector: "main" });
assert.equal(reply.result.readiness.status, "met");
assert.equal(reply.result.snapshot.title, "After");
reply = await command(130, "click", { tabId: opener, index: 0, waitForSelector: "main" });
assert.match(reply.error, /requires return_state=true/, "a wait without return_state is refused before acting");
pageAnswer = null;

// Comboboxes: the form engine's DevTools input calls become page events.
pageAnswer = (code) => (code.includes('"Input.insertText"') ? { ok: true } : {});
reply = await vm.runInContext(`emulateInput(9, undefined, "Input.insertText", { text: "Northeastern" })`, extensionContext);
assert.deepEqual({ ...reply }, {});
assert.match(scripts.at(-1).code, /execCommand\("insertText"/);
pageAnswer = () => ({ ok: false, reason: "nothing is drawn at that point" });
await assert.rejects(vm.runInContext(`emulateInput(9, undefined, "Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 })`, extensionContext),
  /nothing is drawn/);
await assert.rejects(vm.runInContext(`emulateInput(9, undefined, "Page.navigate", {})`, extensionContext), /not available in Zen/);
assert.equal(vm.runInContext("send.trustedInput && frameTransport(5).trustedInput", extensionContext), true,
  "both transports answer the Input domain, so the form engine offers comboboxes");
pageAnswer = null;

// Screenshots capture any tab, background ones too.
captureFailure = null;
pageAnswer = () => ({ width: 800, height: 600 });
reply = await command(131, "screenshot_tab", { tabId: 11 });
assert.equal(Buffer.from(reply.result.data, "base64").toString(), "tab 11");
assert.equal(reply.result.cssWidth, 800);
pageAnswer = null;

// close_all_tabs closes this session's tabs and hands back the ones it drove;
// another session's tabs stay open.
reply = await command(134, "open_tab", { url: "https://other-task.example.test/", sessionId: "other-task" });
const otherTaskTab = reply.result.tabId;
await command(132, "use_tab", { tabId: 11 });
const agentOwned = [...sessionStorage.zenAgentTabs].filter((tabId) => tabId !== otherTaskTab);
removedTabs.length = 0;
reply = await command(133, "close_all_tabs");
assert.equal(reply.result.browser, "zen");
assert.deepEqual([...removedTabs].sort(), [...agentOwned].sort(), "every agent tab closes");
assert.ok(!removedTabs.includes(11), "an adopted tab is released, never closed");
assert.equal(reply.result.released, 1);
assert.deepEqual([...sessionStorage.zenAgentTabs], [otherTaskTab], "another session's tab is left open");
assert.deepEqual([...sessionStorage.zenAdoptedTabs], []);
reply = await command(135, "close_all_tabs", { sessionId: "other-task" });
assert.deepEqual([...removedTabs].slice(-1), [otherTaskTab], "and that session closes it itself");
assert.deepEqual([...sessionStorage.zenAgentTabs], []);

// A tab the user opens from their own adopted tab stays theirs.
await command(136, "use_tab", { tabId: 11 });
tabEvents.onCreated.fire({ id: 61, windowId: 7, openerTabId: 11 });
for (let tick = 0; tick < 10; tick++) await new Promise((resolve) => setTimeout(resolve, 0));
assert.ok(!sessionStorage.zenAgentTabs.includes(61), "tabs opened from an adopted tab are not the agent's");
await command(137, "release_tab", { tabId: 11 });

console.log("Zen extension tests passed");
