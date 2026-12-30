// Runs extension/background.js in Node against a fake `chrome` (tabs, windows, native port), to check
// what the service worker does with tab commands: which tabs it will close, what it reports after a
// redirect, what it cleans up when the daemon goes away. Not a browser: the real tabs/captureVisibleTab
// APIs are only exercised by hand (see extension/README.md).
//   node extension/test/background.mjs   -> exit 0 pass, 1 fail
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const realSetTimeout = setTimeout;
const source = readFileSync(resolve(here, "../background.js"), "utf8");

let failed = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : "  " + extra}`); if (!ok) failed++; };

// ---- a small fake browser ----
function makeBrowser(opts = {}) {
  const tabs = new Map();
  let nextId = 100;
  const updated = [];
  const log = { removed: [], captured: [], windows: [], windowsRemoved: [] };
  const fire = (id, info) => updated.slice().forEach((f) => f(id, info, tabs.get(id)));
  const sent = [];
  const listeners = { message: [], disconnect: [] };
  // each connectNative gives a new port, like the browser; every port's listeners are also kept in `listeners`, so a
  // test can reach whichever port is current (the extension ignores a port it has let go of)
  const ports = [];
  const makePort = () => {
    const p = {
      disconnected: false, sent: [], onMsg: [], onDis: [],
      postMessage: (m) => { if (p.disconnected) throw new Error("Attempting to use a disconnected port object"); sent.push(m); p.sent.push(m); },
      onMessage: { addListener: (f) => { listeners.message.push(f); p.onMsg.push(f); } },
      onDisconnect: { addListener: (f) => { listeners.disconnect.push(f); p.onDis.push(f); } },
      disconnect: () => { p.disconnected = true; }, // like the browser: our own onDisconnect does not fire for our own disconnect()
      // the host side: a message from the daemon, or the host going away
      deliver: (m) => p.onMsg.forEach((f) => f(m)),
      drop: () => { p.disconnected = true; p.onDis.forEach((f) => f()); },
    };
    ports.push(p);
    if (b.hostMissing) realSetTimeout(() => p.drop(), 0); // a host that is not installed: the port closes at once
    return p;
  };
  const b = {
    tabs, log, sent, ports, listeners, alarms: new Map(), alarmListeners: [], delays: [],
    redirects: new Map(),   // url -> where the "server" sends the tab
    hang: new Set(),        // urls that never finish loading
    add: (t) => { const id = t.id ?? nextId++; tabs.set(id, { id, windowId: 1, index: id, active: false, status: "complete", title: "", ...t }); return id; },
    fire,
    lastWindow: 1, notDrawn: 0, disk: JSON.parse(JSON.stringify(opts.disk ?? {})),
  };
  const land = (id, url) => {
    const t = tabs.get(id);
    t.status = "loading"; t.pendingUrl = url;
    setTimeout(() => {
      if (!tabs.has(id)) return; // closed meanwhile (an unwanted starter tab)
      fire(id, { status: "loading" });
      if (b.hang.has(url)) return;
      t.url = b.redirects.get(url) ?? url; t.pendingUrl = undefined; t.title = "title of " + t.url; t.status = "complete";
      fire(id, { url: t.url });
      fire(id, { status: "complete" });
    }, 5);
  };
  const chrome = {
    runtime: { id: "fakeextid", connectNative: () => makePort(), onStartup: { addListener: (f) => b.startupListeners.push(f) }, onInstalled: { addListener: (f) => b.installedListeners.push(f) }, getManifest: () => ({ version: "0.1.0" }), getURL: (p) => "chrome-extension://fakeextid/" + p, get lastError() { return b.lastErrorMsg ? { message: b.lastErrorMsg } : null; }, onMessage: { addListener: (f) => b.runtimeListeners.push(f) } },
    tabs: {
      query: async (q = {}) => [...tabs.values()].filter((t) => (q.windowId === undefined || t.windowId === q.windowId) && (q.active === undefined || t.active === q.active)).map((t) => ({ ...t })),
      get: async (id) => { if (b.getDelay) await new Promise((r) => realSetTimeout(r, b.getDelay)); if (!tabs.has(id)) throw new Error("No tab with id: " + id); return { ...tabs.get(id) }; },
      create: async ({ url, active, windowId }) => { if (b.createFails) throw new Error("Tabs cannot be created right now"); const id = b.add({ url: "", active: !!active, status: "loading", pendingUrl: url, windowId: windowId ?? 1, ...(b.createPinned ? { pinned: true } : {}) }); if (active) for (const t of tabs.values()) if (t.windowId === (windowId ?? 1)) t.active = t.id === id; land(id, url); return { ...tabs.get(id) }; },
      update: async (id, props) => {
        if (!tabs.has(id)) throw new Error("No tab with id: " + id);
        if (props.url) land(id, props.url);
        if (props.autoDiscardable !== undefined) tabs.get(id).autoDiscardable = props.autoDiscardable;
        if (props.active) { (b.shown ??= []).push(id); if (!b.staysFrozen) tabs.get(id).frozen = false; } // seeing a frozen tab wakes it
        if (props.active) { const w = tabs.get(id).windowId; for (const t of tabs.values()) if (t.windowId === w) t.active = t.id === id; }
        return { ...tabs.get(id) };
      },
      remove: async (id) => { log.removed.push(id); tabs.delete(id); },
      captureVisibleTab: async (windowId, opts) => { if (b.captureHangs) await new Promise(() => {}); if (b.notDrawn-- > 0) throw new Error("Failed to capture tab: image readback failed"); log.captured.push([windowId, opts.format]); return "data:image/png;base64," + b.png; },
      onUpdated: { addListener: (f) => updated.push(f), removeListener: (f) => { const i = updated.indexOf(f); if (i >= 0) updated.splice(i, 1); } },
      reload: async (id) => { const t = tabs.get(id); if (!t) throw new Error("No tab with id: " + id); (b.reloaded ??= []).push(id); if (b.crashesAgain) { fire(id, { status: "loading" }); setTimeout(() => fire(id, { status: "complete" }), 5); return; } t.discarded = false; land(id, t.url); },
      onActivated: { addListener: (f) => (b.activated ??= []).push(f) },
      onCreated: { addListener: (f) => (b.tabMade ??= []).push(f) },
      onReplaced: { addListener: (f) => (b.tabReplaced ??= []).push(f) },
      onRemoved: { addListener: (f) => b.tabGone.push(f) },
    },
    storage: { local: { set: async (o) => { Object.assign(b.disk, JSON.parse(JSON.stringify(o))); }, remove: async (k) => { delete b.disk[k]; }, get: async (k) => (k in b.disk ? { [k]: JSON.parse(JSON.stringify(b.disk[k])) } : k === "keptTabs" ? {} : k === "tabMode" ? (b.tabMode ? { tabMode: b.tabMode } : {}) : b.switchOn ? { [k]: true } : {}) }, onChanged: { addListener: (f) => b.storageListeners.push(f) } },
    get debugger() { return debuggerApi; },
  };
  const debuggerApi = {
      attach: async ({ tabId }) => { if (b.attachDelay) await new Promise((r) => setTimeout(r, b.attachDelay)); if (b.attachFails) throw new Error("Another debugger is already attached"); if (b.attached.has(tabId)) throw new Error("already attached"); b.attached.add(tabId); },
      detach: async ({ tabId }) => { if (b.notMine?.has(tabId)) throw new Error("This debugger is attached by another client"); b.attached.delete(tabId); b.dbgLog.push(["detach", tabId]); },
      getTargets: async () => [...b.attached, ...(b.notMine ?? [])].map((tabId) => ({ type: "page", tabId, attached: true })),
      sendCommand: async ({ tabId }, method, params) => {
        b.dbgLog.push([method, params, tabId]);
        if (b.sendDelay) await new Promise((r) => b.realTimeout(r, b.sendDelay));
        if (method === "Page.captureScreenshot") { if (b.noAttachedShot) throw new Error("Unable to capture screenshot"); return { data: b.png }; }
        if (method === "Input.dispatchKeyEvent" && b.keyDelayMs) await new Promise((r) => b.realTimeout(r, b.keyDelayMs)); // a page whose keydown handler takes this long
        if ((method === "Input.dispatchKeyEvent" || method === "Input.insertText") && b.keyFails) throw new Error("Cannot dispatch");
        if (method === "Input.dispatchKeyEvent" && b.keyOpensDialog && params.type !== "keyUp") { b.emit("Page.javascriptDialogOpening", { type: "confirm", message: "Really?" }, tabId); await new Promise((res) => (b.releaseKey = res)); } // not answered until the dialog is
        if (method === "Page.handleJavaScriptDialog") { b.emit("Page.javascriptDialogClosed", {}, tabId); b.releaseKey?.(); }
        if (method === "Runtime.evaluate" && params.contextId !== undefined) { if (b.noInput || params.contextId !== 5) return { result: { type: "object", subtype: "null", value: null } }; return { result: { type: "object", objectId: "obj-7" } }; }
        if (method === "DOM.describeNode") return params.objectId === "obj-7" ? { node: { backendNodeId: 42 } } : {};
        if (method === "DOM.resolveNode") return params.backendNodeId === 42 && params.executionContextId === undefined ? { object: { objectId: "page-obj-42" } } : {};
        if (method === "DOMDebugger.getEventListeners" && b.listenersHang) { if (b.listenersOpenDialog) b.emit("Page.javascriptDialogOpening", { type: "alert", message: "x" }, tabId); await new Promise(() => {}); }
        if (method === "DOMDebugger.getEventListeners") return { listeners: params.objectId === "page-obj-42" ? (b.fieldListeners ?? []).map((type) => ({ type })) : [] }; // only the page's own world sees its listeners
        if (method === "DOM.setFileInputFiles") {
          if (b.setFilesFails) throw new Error("Not a file input");
          if (b.uploadOpensDialog) { b.emit("Page.javascriptDialogOpening", { type: "alert", message: "got it" }, tabId); await new Promise((res) => (b.releaseKey = res)); }
        }
        return {};
      },
      onEvent: { addListener: (f) => b.eventListeners.push(f) },
      onDetach: { addListener: (f) => b.detachListeners.push(f) },
  };
  Object.assign(chrome, {
    windows: {
      create: async ({ url, focused }) => {
        const id = ++b.lastWindow; log.windows.push({ id, focused, url });
        // a browser that puts tabs of the person's (pinned, essential, restored) into every new window, ahead of the one asked for (Zen)
        const first = (b.startTabs ?? []).map((t) => tabs.get(b.add({ status: "complete", title: "", ...t, windowId: id })));
        const tid = b.add({ url: "", active: true, status: "loading", pendingUrl: url, windowId: id }); land(tid, url);
        return { id, tabs: [...first, tabs.get(tid)].map((t) => ({ ...t })) };
      },
      get: async (id) => { if (![...tabs.values()].some((t) => t.windowId === id) && id !== 1) throw new Error("No window with id: " + id); return { id, focused: false, state: "normal", ...(b.windowIs ?? {}) }; },
      remove: async (id) => { log.windowsRemoved.push(id); },
      // every window the fake has tabs in, after the delay (a startup that lists windows while a prompt is being opened)
      getAll: async () => { if (opts.getAllDelay) await new Promise((r) => realSetTimeout(r, opts.getAllDelay)); const ids = [...new Set([...tabs.values()].map((t) => t.windowId))]; return ids.map((id) => ({ id, tabs: [...tabs.values()].filter((t) => t.windowId === id).map((t) => ({ ...t })) })); },
      onRemoved: { addListener: (f) => b.windowGone.push(f) },
    },
    scripting: { executeScript: async ({ target, func, args }) => {
      if (!func) { await b.onInject?.(target); return []; } // the page agent going in
      (b.scripted ??= []).push(target);
      if (target?.allFrames && b.probeResults) return b.probeResults; // the probe of every frame of a tab (R6.2)
      if (!b.pageAnswer) throw new Error("not scriptable in this fake");
      const r = await b.pageAnswer(args[0]);
      return [{ result: r, frameId: target?.frameIds?.[0] ?? 0 }];
    } },
  });
  if (opts.groups) { // a Chrome that has tab groups
    b.groups = new Map(); b.groupLog = []; b.groupGone = []; b.sessionStore = JSON.parse(JSON.stringify(opts.session ?? {}));
    let nextGroup = 900;
    chrome.tabs.group = async ({ groupId, tabIds, createProperties }) => {
      const ids = [].concat(tabIds);
      if (groupId === undefined) { if (b.groupFails) throw new Error("cannot group"); groupId = ++nextGroup; b.groups.set(groupId, { id: groupId, windowId: createProperties?.windowId ?? tabs.get(ids[0]).windowId, title: "", color: "grey" }); }
      else if (!b.groups.has(groupId)) throw new Error("No group with id: " + groupId);
      for (const id of ids) tabs.get(id).groupId = groupId;
      b.groupLog.push(["group", groupId, ids]);
      return groupId;
    };
    chrome.tabs.ungroup = async (id) => { const ids = [].concat(id); for (const i of ids) if (tabs.has(i)) tabs.get(i).groupId = -1; b.groupLog.push(["ungroup", ids]); };
    chrome.tabGroups = {
      get: async (g) => { if (!b.groups.has(g)) throw new Error("No group with id: " + g); return { ...b.groups.get(g) }; },
      update: async (g, p) => { Object.assign(b.groups.get(g), p); },
      onRemoved: { addListener: (f) => b.groupGone.push(f) },
    };
    chrome.windows.getLastFocused = async () => { if (b.noNormalWindow) throw new Error("No last-focused window"); return { id: b.personWindow ?? 1, type: "normal" }; };
    chrome.storage.session = {
      set: async (o) => { Object.assign(b.sessionStore, JSON.parse(JSON.stringify(o))); },
      get: async (k) => (k in b.sessionStore ? { [k]: JSON.parse(JSON.stringify(b.sessionStore[k])) } : {}),
      remove: async (k) => { delete b.sessionStore[k]; },
    };
  }
  b.realTimeout = setTimeout;
  b.preAttached = opts.preAttached ?? []; b.notMine = opts.notMine ? new Set(opts.notMine) : undefined;
  b.startupListeners = []; b.installedListeners = []; b.runtimeListeners = []; b.tabGone = []; b.tabUpdated = updated; b.windowGone = []; b.switchOn = false; b.storageListeners = []; b.attached = new Set(); b.dbgLog = []; b.eventListeners = []; b.detachListeners = []; b.attachFails = false;
  b.emit = (method, params, tabId) => b.eventListeners.forEach((f) => f({ tabId: tabId ?? b.eventTab }, method, params));
  b.png = Buffer.from("PNGBYTES").toString("base64");
  // timers run 50x faster so the 8 s load limit is a fraction of a second
  const fast = (f, ms, ...a) => { b.delays.push(ms); return setTimeout(f, Math.max(1, Math.floor((ms ?? 0) / 50)), ...a); };
  b.alarmCreates = 0; b.alarmPeriods = [];
  if (opts.alarms) chrome.alarms = { create: async (name, info) => { b.alarmCreates++; b.alarmPeriods.push(info.periodInMinutes); b.alarms.set(name, info); }, get: async (name) => b.alarms.get(name), clear: async (name) => b.alarms.delete(name), onAlarm: { addListener: (f) => b.alarmListeners.push(f) } };
  if (opts.alarms && opts.alarmsBefore) b.alarms.set("deskhand-keepalive", opts.alarmsBefore);
  b.hostMissing = !!opts.hostMissing;
  b.fireAlarm = (name) => b.alarmListeners.forEach((f) => f({ name }));
  b.port = () => ports[ports.length - 1];
  // Firefox: `browser` as well as `chrome`, a Firefox user agent, and no debugger API at all
  if (opts.firefox) Object.defineProperty(chrome, "debugger", { value: undefined, configurable: true });
  const ctx = vm.createContext({
    ...(opts.firefox ? { browser: chrome } : {}),
    chrome, crypto: globalThis.crypto, navigator: opts.navigator ?? { userAgent: opts.firefox ? "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0" : "Chrome" }, setTimeout: fast, clearTimeout, console, Uint8Array, TextEncoder, Date: opts.Date ?? Date, Blob, atob, btoa, String, Math, Number, Set, Map, URL, Promise, Array, Object,
    createImageBitmap: async () => ({ width: b.picture.w, height: b.picture.h }),
    OffscreenCanvas: class { constructor(w, h) { this.w = w; this.h = h; b.canvas = [w, h]; } getContext() { return { drawImage() {} }; } async convertToBlob() { return new Blob([Buffer.from("SMALLER")]); } },
  });
  b.picture = { w: 800, h: 600 };
  for (const o of opts.orphans ?? []) b.add({ url: o.url, windowId: o.id, status: "complete" }); // windows left by an earlier worker
  for (const id of b.preAttached) b.attached.add(id); // attached before this worker started: it has forgotten them
  vm.runInContext(source, ctx);
  b.ctx = ctx;
  return b;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (ok, ms = 3000) => { for (let t = 0; t < ms && !ok(); t += 5) await sleep(5); return ok(); };
let n = 0;
async function ask(b, msg) {
  const id = ++n;
  const before = b.sent.length;
  for (const f of b.listeners.message) await f({ id, ...msg });
  for (let i = 0; i < 200; i++) {
    const r = b.sent.slice(before).find((m) => m.id === id);
    if (r) return r;
    await sleep(5);
  }
  throw new Error("no answer to " + JSON.stringify(msg));
}

{
  const b = makeBrowser();
  check("it says hello with its browser name", b.sent[0]?.type === "hello" && b.sent[0].browser === "chrome");
  const mine = b.add({ url: "https://mine.test/", title: "mine", active: true });
  const theirs = b.add({ url: "https://theirs.test/", title: "theirs" });

  // open
  let r = await ask(b, { cmd: "open_tab", url: "https://a.test/page" });
  check("open_tab opens a tab in a window of its own, without focus, and answers once it has loaded", r.ok?.url === "https://a.test/page" && r.ok?.title === "title of https://a.test/page" && r.ok?.loading === false && b.tabs.get(r.ok.tab).windowId !== 1 && b.log.windows.length === 1 && b.log.windows[0].focused === false && b.tabs.get(mine).active === true, JSON.stringify(r));
  const opened = r.ok.tab;
  const second = (await ask(b, { cmd: "open_tab", url: "https://a.test/second" })).ok.tab;
  check("the next tab goes to the same window, and the person's window is never touched", b.log.windows.length === 1 && b.tabs.get(second).windowId === b.tabs.get(opened).windowId && b.tabs.get(mine).active === true && b.tabs.get(theirs).windowId === 1);
  await ask(b, { cmd: "close", tab: second });
  check("it refuses anything but http(s), even if the daemon forgot to", (await ask(b, { cmd: "open_tab", url: "javascript:alert(1)" })).err === "invalid_input" && (await ask(b, { cmd: "open_tab", url: "file:///etc/passwd" })).err === "invalid_input" && (await ask(b, { cmd: "navigate", tab: opened, url: "chrome://settings" })).err === "invalid_input");
  check("those refusals created no tab", [...b.tabs.keys()].length === 3);

  // redirects are reported, not hidden
  b.redirects.set("https://short.test/x", "https://elsewhere.test/landing");
  r = await ask(b, { cmd: "open_tab", url: "https://short.test/x" });
  check("a redirect is reported by where the tab ended up", r.ok?.url === "https://elsewhere.test/landing", JSON.stringify(r));
  const redirected = r.ok.tab;
  r = await ask(b, { cmd: "navigate", tab: opened, url: "https://short.test/x" });
  check("navigate also reports the final address", r.ok?.url === "https://elsewhere.test/landing" && r.ok?.tab === opened, JSON.stringify(r));

  // slow pages
  b.hang.add("https://slow.test/");
  r = await ask(b, { cmd: "navigate", tab: opened, url: "https://slow.test/" });
  check("a page that does not finish in time is reported as still loading, with its address", r.ok?.loading === true && r.ok?.url === "https://slow.test/", JSON.stringify(r));

  r = await ask(b, { cmd: "tabs" });
  check("the tab list says which tab is still loading, so a read after an action can wait for it", r.ok.find((t) => t.tab === opened)?.loading === true && r.ok.filter((t) => t.loading).length === 1, JSON.stringify(r));

  // ownership
  check("navigate refuses a tab it was not given", (await ask(b, { cmd: "navigate", tab: theirs, url: "https://a.test/" })).err === "not_found" && b.tabs.get(theirs).url === "https://theirs.test/");
  check("close refuses a tab it was not given", (await ask(b, { cmd: "close", tab: theirs })).err === "not_found" && b.tabs.has(theirs) && !b.log.removed.includes(theirs));
  check("close refuses the person's own active tab too", (await ask(b, { cmd: "close", tab: mine })).err === "not_found" && b.tabs.has(mine));
  check("revert refuses a tab it was not given", (await ask(b, { cmd: "revert", tab: theirs, close: true })).err === "not_found" && b.tabs.has(theirs));

  // select adopts
  check("select refuses when the tab is no longer at the address the daemon judged", (await ask(b, { cmd: "select", tab: theirs, expect_url: "https://something-else.test/" })).err === "not_found" && b.tabs.get(theirs).active === false);
  check("a refused select did not adopt: the tab still cannot be closed", (await ask(b, { cmd: "close", tab: theirs })).err === "not_found");
  r = await ask(b, { cmd: "select", tab: theirs, expect_url: "https://theirs.test/" });
  check("select shows the tab and answers with its address", r.ok?.url === "https://theirs.test/" && b.tabs.get(theirs).active === true && b.tabs.get(mine).active === false, JSON.stringify(r));
  check("an adopted tab can now be closed", (await ask(b, { cmd: "close", tab: theirs })).ok !== undefined && !b.tabs.has(theirs));

  // revert
  r = await ask(b, { cmd: "revert", tab: redirected, close: true });
  check("revert with close removes an agent tab", r.ok !== undefined && !b.tabs.has(redirected));
  r = await ask(b, { cmd: "revert", tab: opened, close: false });
  check("revert without close sends the tab to a blank page instead", r.ok !== undefined && b.tabs.get(opened).pendingUrl === "about:blank" || b.tabs.get(opened).url === "about:blank");

  // release
  const adoptedAgain = b.add({ url: "https://again.test/", title: "again" });
  await ask(b, { cmd: "select", tab: adoptedAgain, expect_url: "https://again.test/" });
  check("release lets go of an adopted tab without closing it", (await ask(b, { cmd: "release", tab: adoptedAgain })).ok !== undefined && b.tabs.has(adoptedAgain));
  check("a released tab can no longer be closed", (await ask(b, { cmd: "close", tab: adoptedAgain })).err === "not_found");

  // select without showing: the person's view is not touched, the tab is still taken over
  const still = b.add({ url: "https://still.test/", title: "still" });
  const viewBefore = [...b.tabs.values()].filter((t) => t.active).map((t) => t.id).sort().join();
  r = await ask(b, { cmd: "select", tab: still, expect_url: "https://still.test/", show: false });
  check("select with show:false adopts the tab and answers with its address", r.ok?.url === "https://still.test/", JSON.stringify(r));
  check("and shows nothing: the tab was not activated and no other tab changed", b.tabs.get(still).active === false && [...b.tabs.values()].filter((t) => t.active).map((t) => t.id).sort().join() === viewBefore);
  check("a tab taken over that way is the agent's: it can be navigated", (await ask(b, { cmd: "navigate", tab: still, url: "https://still2.test/" })).ok?.url === "https://still2.test/");
  check("and let go, left open", (await ask(b, { cmd: "release", tab: still })).ok !== undefined && b.tabs.has(still) && (await ask(b, { cmd: "navigate", tab: still, url: "https://a.test/" })).err === "not_found");
  // letting go of a tab the agent opened leaves it open too (the daemon asks for this to preserve a tab)
  const kept = (await ask(b, { cmd: "open_tab", url: "https://kept.test/" })).ok.tab;
  b.log.removed.length = 0;
  check("release of an agent's own tab keeps it open", (await ask(b, { cmd: "release", tab: kept })).ok !== undefined && b.tabs.has(kept) && !b.log.removed.includes(kept));
  check("it is no longer the agent's, so it cannot be closed or navigated", (await ask(b, { cmd: "close", tab: kept })).err === "not_found" && (await ask(b, { cmd: "navigate", tab: kept, url: "https://a.test/" })).err === "not_found");

  // disconnect
  const keepAdopted = b.add({ url: "https://keep.test/", title: "keep" });
  await ask(b, { cmd: "select", tab: keepAdopted, expect_url: "https://keep.test/" });
  const c1 = (await ask(b, { cmd: "open_tab", url: "https://c1.test/" })).ok.tab;
  const c2 = (await ask(b, { cmd: "open_tab", url: "https://c2.test/" })).ok.tab;
  b.log.removed.length = 0;
  for (const f of b.listeners.disconnect) f();
  await sleep(20);
  check("when the daemon goes away the tabs the agent opened are kept, not closed (they are held for a lease)", !b.log.removed.includes(c1) && !b.log.removed.includes(c2) && b.tabs.has(c1) && b.tabs.has(c2));
  check("and the person's tabs, adopted or not, stay open", b.tabs.has(keepAdopted) && b.tabs.has(mine) && !b.log.removed.includes(keepAdopted) && !b.log.removed.includes(mine));
  check("a tab opened before the disconnect cannot be closed afterwards (ownership was cleared)", (await ask(b, { cmd: "close", tab: keepAdopted })).err === "not_found");
}

// ---- screenshot ----
{
  const b = makeBrowser();
  const shown = b.add({ url: "https://s.test/", title: "s", active: true });
  const hidden = b.add({ url: "https://h.test/", title: "h", active: false });
  let r = await ask(b, { cmd: "screenshot", tab: shown, expect_url: "https://s.test/", max_side: 1568 });
  check("a visible tab at the judged address is captured as-is when it is small enough", r.ok?.png_b64 === b.png && r.ok?.width === 800 && r.ok?.height === 600 && b.log.captured.length === 1 && b.log.captured[0][1] === "png", JSON.stringify(r).slice(0, 200));
  r = await ask(b, { cmd: "screenshot", tab: shown, expect_url: "https://s.test/", max_side: 400 });
  check("a bigger picture is shrunk to the requested longest side", r.ok?.width === 400 && r.ok?.height === 300 && JSON.stringify(b.canvas) === "[400,300]" && r.ok.png_b64 === Buffer.from("SMALLER").toString("base64"), JSON.stringify(r).slice(0, 200));
  const taken = b.log.captured.length;
  check("a tab that is not showing is never captured", (await ask(b, { cmd: "screenshot", tab: hidden, expect_url: "https://h.test/" })).err === "not_found" && b.log.captured.length === taken);
  check("a tab that has moved since the daemon looked is never captured", (await ask(b, { cmd: "screenshot", tab: shown, expect_url: "https://elsewhere.test/" })).err === "not_found" && b.log.captured.length === taken);
}
{
  // tabs the daemon opened sit in a window of their own: any of them can be shown there and photographed
  const b = makeBrowser();
  const mine = b.add({ url: "https://mine.test/", title: "mine", active: true });
  const a1 = (await ask(b, { cmd: "open_tab", url: "https://one.test/" })).ok.tab;
  const a2 = (await ask(b, { cmd: "open_tab", url: "https://two.test/" })).ok.tab;
  check("the newest tab of the agent window is showing, the older one is behind it", b.tabs.get(a2).active && !b.tabs.get(a1).active);
  let r = await ask(b, { cmd: "screenshot", tab: a1, expect_url: "https://one.test/", max_side: 1568 });
  check("a tab the daemon opened is photographed even when another tab of its window is in front", r.ok?.png_b64 === b.png && b.tabs.get(a1).active && b.tabs.get(mine).active && b.log.captured.length === 1 && b.log.captured[0][0] === b.tabs.get(a1).windowId, JSON.stringify(r).slice(0, 200));
  const theirs = b.add({ url: "https://theirs.test/", title: "theirs", active: false });
  await ask(b, { cmd: "select", tab: theirs });
  b.tabs.get(mine).active = true; b.tabs.get(theirs).active = false;
  const taken = b.log.captured.length;
  check("a tab of the person's that is not showing is never brought forward for a picture", (await ask(b, { cmd: "screenshot", tab: theirs, expect_url: "https://theirs.test/" })).err === "not_found" && b.log.captured.length === taken && b.tabs.get(mine).active);
  const gone = b.tabs.get(a1).windowId;
  {
    // two opens at once (two sessions, no window yet) make one window
    const c = makeBrowser();
    c.add({ url: "https://mine.test/", title: "mine", active: true });
    const [x, y] = await Promise.all([ask(c, { cmd: "open_tab", url: "https://x.test/" }), ask(c, { cmd: "open_tab", url: "https://y.test/" })]);
    check("two opens at once make one agent window", c.log.windows.length === 1 && c.tabs.get(x.ok.tab).windowId === c.tabs.get(y.ok.tab).windowId, JSON.stringify(c.log.windows));
  }
  for (const id of [a1, a2]) await ask(b, { cmd: "close", tab: id });
  r = await ask(b, { cmd: "open_tab", url: "https://three.test/" });
  check("once the agent window is gone a new one is opened", r.ok?.tab && b.log.windows.length === 2 && b.tabs.get(r.ok.tab).windowId !== gone, JSON.stringify(r) + JSON.stringify(b.log.windows));
}
{
  // the page moves to another address while the capture is in flight
  const b = makeBrowser();
  const id = b.add({ url: "https://s.test/", title: "s", active: true });
  const real = b.tabs;
  // wrap captureVisibleTab by replacing the png getter: the fake reads b.png when it captures
  Object.defineProperty(b, "png", { get() { real.get(id).url = "https://bank.test/"; return Buffer.from("X").toString("base64"); } });
  const r = await ask(b, { cmd: "screenshot", tab: id, expect_url: "https://s.test/" });
  check("a picture of a page that moved while it was taken is dropped", r.err === "not_found" && !JSON.stringify(r).includes("WA"), JSON.stringify(r));
}

{
  // a picture is taken only on a plain "no" from the page agent: "yes" and no answer are both refusals; a page the browser forbids
  // scripting (nothing can have been filled there) is photographed
  for (const [why, answer, err] of [["the page agent says a secret is shown", () => ({ ok: { shown: true } }), "permission_denied"], ["the page agent gives no answer", () => undefined, "unavailable"], ["the page agent answers with an error", () => ({ err: "internal" }), "unavailable"]]) {
    const b = makeBrowser();
    const id = b.add({ url: "https://s.test/", title: "s", active: true });
    b.pageAnswer = async () => answer();
    const r = await ask(b, { cmd: "screenshot", tab: id, expect_url: "https://s.test/" });
    check(`no picture when ${why}`, r.err === err && b.log.captured.length === 0, JSON.stringify(r));
  }
  const b = makeBrowser();
  const id = b.add({ url: "https://s.test/", title: "s", active: true });
  b.pageAnswer = async () => ({ ok: { shown: false } });
  check("a plain no gives a picture", (await ask(b, { cmd: "screenshot", tab: id, expect_url: "https://s.test/" })).ok !== undefined && b.log.captured.length === 1);
}

// ---- the agent's tabs as a tab group in the person's own window ----
{
  const b = makeBrowser({ groups: true });
  const mine = b.add({ url: "https://mine.test/", title: "mine", active: true });
  let r = await ask(b, { cmd: "open_tab", url: "https://a.test/one" });
  const t1 = r.ok?.tab;
  check("with tab groups the agent's tab opens in the person's window, in the background, and no window is made", b.log.windows.length === 0 && b.tabs.get(t1)?.windowId === 1 && b.tabs.get(t1).active === false && b.tabs.get(mine).active === true, JSON.stringify(r));
  const g = b.tabs.get(t1).groupId;
  check("it is in a group named Deskhand, coloured", b.groups.get(g)?.title === "Deskhand" && typeof b.groups.get(g)?.color === "string" && b.groups.get(g).color !== "grey", JSON.stringify([...b.groups.values()]));
  const t2 = (await ask(b, { cmd: "open_tab", url: "https://a.test/two" })).ok.tab;
  check("the next tab joins the same group, and there is one group", b.tabs.get(t2).groupId === g && b.groups.size === 1);
  check("the person's own tab is not in it and still showing", b.tabs.get(mine).groupId !== g && b.tabs.get(mine).active === true);
  check("what the worker holds is kept in session storage", await until(() => JSON.stringify(b.sessionStore.ownedTabs?.created) === JSON.stringify([t1, t2])), JSON.stringify(b.sessionStore));
  await ask(b, { cmd: "release", tab: t1 });
  check("a tab the daemon lets go of is out of the group, still open, and no longer kept", b.tabs.has(t1) && b.tabs.get(t1).groupId === -1 && b.tabs.get(t2).groupId === g && await until(() => JSON.stringify(b.sessionStore.ownedTabs?.created) === JSON.stringify([t2])), JSON.stringify([b.groupLog, b.sessionStore]));
  await ask(b, { cmd: "close", tab: t2 });
  b.port().drop();
  check("a person's tab is never closed when the daemon goes away", b.tabs.has(mine) && b.tabs.has(t1));
}
{
  // the group stays when the daemon goes away: the tabs are held for the lease
  const b = makeBrowser({ groups: true });
  b.add({ url: "https://mine.test/", active: true });
  const t = (await ask(b, { cmd: "open_tab", url: "https://a.test/one" })).ok.tab;
  b.port().drop();
  check("the tabs of the group stay, in the group, when the daemon goes away", b.tabs.has(t) && !b.log.removed.includes(t) && b.tabs.get(t).groupId > 0);
}
{
  const b = makeBrowser({ groups: true });
  b.add({ url: "https://mine.test/", active: true });
  b.tabMode = "window";
  const t = (await ask(b, { cmd: "open_tab", url: "https://a.test/one" })).ok.tab;
  check("when the person chose a window of its own, there is one and no group", b.log.windows.length === 1 && b.tabs.get(t).windowId !== 1 && b.groups.size === 0 && b.tabs.get(t).groupId === undefined);
}
{
  const b = makeBrowser({ groups: true });
  b.add({ url: "https://mine.test/", active: true });
  b.noNormalWindow = true;
  const t = (await ask(b, { cmd: "open_tab", url: "https://a.test/one" })).ok.tab;
  check("with no window of the person's to put it in, it uses a window of its own", b.log.windows.length === 1 && b.tabs.get(t).windowId !== 1 && b.groups.size === 0);
}
{
  const b = makeBrowser({ groups: true });
  b.add({ url: "https://mine.test/", active: true });
  b.groupFails = true;
  const r = await ask(b, { cmd: "open_tab", url: "https://a.test/one" });
  check("a browser that will not group the tab still gives the agent its tab, in the person's window", r.ok?.tab && b.tabs.get(r.ok.tab).windowId === 1 && b.tabs.get(r.ok.tab).groupId === undefined && b.log.windows.length === 0, JSON.stringify(r));
}
{
  const b = makeBrowser({ groups: true });
  b.add({ url: "https://mine.test/", active: true });
  const t1 = (await ask(b, { cmd: "open_tab", url: "https://a.test/one" })).ok.tab;
  const g1 = b.tabs.get(t1).groupId;
  b.groups.delete(g1); b.groupGone.forEach((f) => f({ id: g1 })); // the person dismissed the group
  const t2 = (await ask(b, { cmd: "open_tab", url: "https://a.test/two" })).ok.tab;
  check("a dismissed group is made again for the next tab", b.tabs.get(t2).groupId !== g1 && b.groups.get(b.tabs.get(t2).groupId)?.title === "Deskhand");
}
{
  // a picture: the agent's tab is shown for it, then what the person was looking at comes back
  const b = makeBrowser({ groups: true });
  b.pageAnswer = async () => ({ ok: { shown: false } });
  const mine = b.add({ url: "https://mine.test/", title: "mine", active: true });
  const other = b.add({ url: "https://other.test/", title: "other" });
  const t = (await ask(b, { cmd: "open_tab", url: "https://a.test/one" })).ok.tab;
  let r = await ask(b, { cmd: "screenshot", tab: t, expect_url: "https://a.test/one" });
  check("a picture of the agent's background tab is taken, and the person's tab is showing again afterwards", r.ok?.png_b64 && b.log.captured.length === 1 && b.tabs.get(mine).active === true && b.tabs.get(t).active === false, JSON.stringify(r).slice(0, 200));
  // the person switched tabs while it was taken: that choice stays
  const real = b.tabs;
  Object.defineProperty(b, "png", { get() { for (const x of real.values()) x.active = x.id === other; return Buffer.from("X").toString("base64"); } });
  r = await ask(b, { cmd: "screenshot", tab: t, expect_url: "https://a.test/one" });
  check("a tab the person switched to meanwhile is not switched back from", b.tabs.get(other).active === true && b.tabs.get(mine).active === false, JSON.stringify(r).slice(0, 200));
}
{
  const b = makeBrowser({ groups: true });
  b.pageAnswer = async () => ({ ok: { shown: false } });
  const mine = b.add({ url: "https://mine.test/", title: "mine" });
  const front = b.add({ url: "https://front.test/", title: "front", active: true });
  const t = (await ask(b, { cmd: "open_tab", url: "https://a.test/one" })).ok.tab;
  let taken = b.log.captured.length;
  check("a tab of the person's that is not showing is still never brought forward for a picture", (await ask(b, { cmd: "screenshot", tab: mine, expect_url: "https://mine.test/" })).err === "not_found" && b.log.captured.length === taken && b.tabs.get(front).active === true);
  // a tab in the agent's group that the daemon did not open (the person dragged theirs in) is not the agent's either
  const dragged = b.add({ url: "https://dragged.test/", title: "dragged" });
  await b.ctx.chrome.tabs.group({ groupId: b.tabs.get(t).groupId, tabIds: [dragged] });
  const moved = (await ask(b, { cmd: "open_tab", url: "https://a.test/moved" })).ok.tab;
  b.tabs.get(moved).groupId = -1; // the person dragged it out of the group and into their own tabs
  check("one of the agent's own that the person has taken out of the group still is, and their tab comes back", !!(await ask(b, { cmd: "screenshot", tab: moved, expect_url: "https://a.test/moved" })).ok?.png_b64 && b.log.captured.length === ++taken && b.tabs.get(front).active === true);
  check("nor a person's tab that was dragged into the group", (await ask(b, { cmd: "screenshot", tab: dragged, expect_url: "https://dragged.test/" })).err === "not_found" && b.log.captured.length === taken && b.tabs.get(front).active === true);
}
{
  // ---- whose a tab is: it comes back to the client that had it, by a secret's hash, and to nobody else ----
  const A = "a".repeat(64), B = "b".repeat(64);
  const b = makeBrowser({ groups: true });
  b.add({ url: "https://mine.test/", active: true });
  const theirs = b.add({ url: "https://theirs.test/" });
  b.port().deliver({ type: "ready", tab_lease_s: 600 });
  const one = (await ask(b, { cmd: "open_tab", url: "https://a.test/one", owner: A })).ok.tab;
  const two = (await ask(b, { cmd: "open_tab", url: "https://a.test/two", owner: A })).ok.tab;
  const other = (await ask(b, { cmd: "open_tab", url: "https://b.test/", owner: B })).ok.tab;
  const nameless = (await ask(b, { cmd: "open_tab", url: "https://n.test/" })).ok.tab;
  await ask(b, { cmd: "select", tab: one, show: false, owner: A });
  const hello = b.sent.find((m) => m.type === "hello");
  check("the extension says it keeps whose a tab is", hello.owner === 1);
  let l = (await ask(b, { cmd: "tabs" })).ok;
  check("the tab list says whose each is, and nothing of the person's or of a client without a name", l.find((t) => t.tab === one).owner === A && l.find((t) => t.tab === other).owner === B && !("owner" in l.find((t) => t.tab === nameless)) && !("owner" in l.find((t) => t.tab === theirs)), JSON.stringify(l));
  check("its own tabs are asked not to be unloaded", b.tabs.get(one).autoDiscardable === false && b.tabs.get(theirs).autoDiscardable === undefined);
  b.port().drop(); await sleep(20);
  l = (await ask(b, { cmd: "tabs" })).ok;
  check("the link drops: all of them are held, still marked", [one, two, other, nameless].every((id) => l.find((t) => t.tab === id).held) && l.find((t) => t.tab === two).owner === A);
  check("a client nobody knows gets nothing", JSON.stringify((await ask(b, { cmd: "reclaim", owner: "c".repeat(64) })).ok) === JSON.stringify({ tabs: [] }));
  for (const bad of [undefined, null, "", "a", A.toUpperCase(), A + "a", { length: 64 }]) check(`an owner that is not one (${JSON.stringify(bad)?.slice(0, 12)}) is refused`, (await ask(b, { cmd: "reclaim", owner: bad })).err === "invalid_input");
  let r = (await ask(b, { cmd: "reclaim", owner: A })).ok;
  check("the client that had them gets its own back, and which one it was in", JSON.stringify(r.tabs) === JSON.stringify([one, two]) && r.current === one, JSON.stringify(r));
  l = (await ask(b, { cmd: "tabs" })).ok;
  check("they are held no more; the others' are", !l.find((t) => t.tab === one).held && l.find((t) => t.tab === other).held && l.find((t) => t.tab === nameless).held);
  check("one that was not given back cannot be navigated", (await ask(b, { cmd: "navigate", tab: other, url: "https://x.test/" })).err === "not_found");
  // another takes a kept tab over on purpose: it is that one's from there, and its first owner is told which it lost
  b.port().drop(); await sleep(20);
  await ask(b, { cmd: "select", tab: one, show: false, owner: B });
  r = (await ask(b, { cmd: "reclaim", owner: A })).ok;
  check("a tab another client took over does not come back", JSON.stringify(r) === JSON.stringify({ tabs: [two], lost: one, open: true }), JSON.stringify(r));
  // one of the person's that was taken over is let go with the link, and not given back
  await ask(b, { cmd: "select", tab: theirs, show: false, owner: A });
  b.port().drop(); await sleep(20);
  r = (await ask(b, { cmd: "reclaim", owner: A })).ok;
  check("one of the person's that was taken over is not given back: it is named, as let go", !r.tabs.includes(theirs) && r.lost === theirs && r.open === true, JSON.stringify(r));
  // the session is over: what is marked as its is kept with the mark
  await ask(b, { cmd: "end", owner: A, lease_s: 600 });
  check("the end of a client's session keeps its tabs for the lease", (await ask(b, { cmd: "tabs" })).ok.find((t) => t.tab === two).held === true);
  check("and with no lease closes them", (await ask(b, { cmd: "reclaim", owner: A })).ok.tabs.includes(two) && !(await ask(b, { cmd: "end", owner: A, lease_s: 0 })).err && !b.tabs.has(two) && b.tabs.has(theirs));
}
{
  // a worker that was stopped and started again still knows whose they are
  const A = "a".repeat(64);
  const b = makeBrowser({ groups: true, orphans: [{ url: "https://left.test/", id: 1 }], session: { ownedTabs: { created: [100], lease_ms: 600000, owners: [[100, A], [7, "junk"]], last: [[A, 100]] } } });
  const r = (await ask(b, { cmd: "reclaim", owner: A })).ok;
  check("the mark outlives the worker", JSON.stringify(r) === JSON.stringify({ tabs: [100], current: 100 }), JSON.stringify(r));
}
{
  // the extension is reloaded or updated (session storage is emptied), or the browser restarted (new ids too)
  const A = "a".repeat(64);
  const first = makeBrowser({ groups: true });
  const t = (await ask(first, { cmd: "open_tab", url: "https://a.test/form?secret=1", owner: A })).ok.tab;
  const u = (await ask(first, { cmd: "open_tab", url: "https://a.test/twice", owner: A })).ok.tab;
  await sleep(60);
  const disk = first.disk;
  check("what is kept on disk has no address in it", disk.keptTabs?.tabs?.length === 2 && !/a\.test|secret/.test(JSON.stringify(disk)), JSON.stringify(disk));
  const again = async (tabs, extra = {}) => { const b = makeBrowser({ groups: true, disk, ...extra }); b.groups.set(900, { id: 900, windowId: 1, title: "Deskhand" }); for (const x of tabs) b.add(x); return { b, r: (await ask(b, { cmd: "reclaim", owner: A })).ok }; };
  // the fake's tabs are added after the worker has started, so it finds them at its second look: as after a restart
  const later = async (tabs) => { const { b } = await again(tabs); await sleep(80); return (await ask(b, { cmd: "reclaim", owner: A })).ok; };
  let r = await later([{ id: t, url: "https://a.test/form?secret=1" }, { id: u, url: "https://a.test/twice" }]);
  check("reloaded: the same tab at the same address is the agent's again, whatever group it is in", JSON.stringify(r) === JSON.stringify({ tabs: [t, u], current: u }), JSON.stringify(r));
  r = await later([{ id: t, url: "https://bank.test/" }]);
  check("the same id at another address is not", JSON.stringify(r.tabs) === "[]", JSON.stringify(r));
  r = await later([{ id: 501, url: "https://a.test/form?secret=1", groupId: 900 }]);
  check("restarted: a tab in the Deskhand group at the address, under a new id, is", JSON.stringify(r.tabs) === "[501]", JSON.stringify(r));
  r = await later([{ id: 501, url: "https://a.test/form?secret=1", groupId: -1 }]);
  check("one at that address that is not in the group is the person's", JSON.stringify(r.tabs) === "[]", JSON.stringify(r));
  r = await later([{ id: 501, url: "https://a.test/twice", groupId: 900 }, { id: 502, url: "https://a.test/twice", groupId: 900 }]);
  check("two at the address: it cannot be told which, so neither", JSON.stringify(r.tabs) === "[]", JSON.stringify(r));
  const old = JSON.parse(JSON.stringify(disk)); old.keptTabs.at -= 3600_000;
  const b = makeBrowser({ groups: true, disk: old }); b.add({ id: t, url: "https://a.test/form?secret=1" }); await sleep(120);
  check("one whose lease is over is left alone", JSON.stringify((await ask(b, { cmd: "reclaim", owner: A })).ok.tabs) === "[]" && b.tabs.has(t));
}
{
  // the machine sleeps past the lease: the agent gets a moment to come back before its tab goes
  let now = 1_000_000_000_000;
  class Clock extends Date { static now() { return now; } }
  const b = makeBrowser({ groups: true, alarms: true, Date: Clock });
  b.add({ url: "https://mine.test/", active: true });
  b.port().deliver({ type: "ready", tab_lease_s: 600 });
  const t = (await ask(b, { cmd: "open_tab", url: "https://a.test/one" })).ok.tab;
  b.port().drop(); await sleep(20);
  now += 8 * 3600_000; b.fireAlarm("deskhand-keepalive"); await sleep(30);
  check("a lease that ran out while the machine slept is not over the moment it wakes", b.tabs.has(t));
  for (let i = 0; i < 3; i++) { now += 45_000; b.fireAlarm("deskhand-keepalive"); await sleep(20); }
  check("but two minutes later it is", !b.tabs.has(t));
}
{
  // a page that was unloaded, crashed or frozen in the background
  const b = makeBrowser({ groups: true });
  b.pageAnswer = async (c) => ({ ok: { did: c?.cmd } });
  const front = b.add({ url: "https://mine.test/", active: true });
  const mine = b.add({ url: "https://asleep.test/", discarded: true, status: "unloaded" });
  const t = (await ask(b, { cmd: "open_tab", url: "https://a.test/one" })).ok.tab;
  Object.assign(b.tabs.get(t), { discarded: true, status: "unloaded" });
  let r = await ask(b, { cmd: "form", tab: t });
  check("an unloaded tab of the agent's is loaded again before it is read", r.ok?.did === "form" && b.reloaded?.join() === String(t), JSON.stringify(r));
  b.tabs.get(t).status = "unloaded"; // crashed: not `discarded`
  const before = (b.scripted ?? []).length;
  r = await ask(b, { cmd: "click", tab: t, el: "1" });
  check("what would change the page is not sent to the page that was loaded in its place", r.err === "not_found" && r.why === "reloaded" && (b.scripted ?? []).length === before && b.tabs.get(t).status === "complete", JSON.stringify(r));
  b.crashesAgain = true; b.tabs.get(t).status = "unloaded";
  r = await ask(b, { cmd: "text", tab: t });
  check("a page that crashes again is said to", r.err === "unavailable" && r.why === "crashed", JSON.stringify(r));
  b.crashesAgain = false; b.tabs.get(t).status = "complete";
  await ask(b, { cmd: "text", tab: mine });
  check("a tab of the person's is never loaded for a read", !b.reloaded.includes(mine) && b.tabs.get(mine).discarded === true);
  b.shown = []; b.tabs.get(t).frozen = true;
  r = await ask(b, { cmd: "click", tab: t, el: "1" });
  check("a frozen one is shown for a moment, which wakes it, and the person's tab comes back", r.ok?.did === "click" && b.shown.join() === `${t},${front}` && b.tabs.get(front).active, JSON.stringify([r, b.shown]));
  b.staysFrozen = true; b.tabs.get(t).frozen = true;
  r = await ask(b, { cmd: "text", tab: t });
  check("one that stays frozen is said to", r.err === "unavailable" && r.why === "frozen", JSON.stringify(r));
}
{
  // waiting for something only a drawn page has
  const setup = async (windowIs) => {
    const b = makeBrowser({ groups: true });
    b.windowIs = windowIs;
    const front = b.add({ url: "https://mine.test/", active: true });
    const t = (await ask(b, { cmd: "open_tab", url: "https://a.test/lazy" })).ok.tab;
    b.shown = [];
    b.pageAnswer = async (c) => { const seen = b.tabs.get(t).active; if (seen) b.drawn = true; return { ok: { visible: b.drawn && !b.never ? 1 : 0, hidden: 0, waited_ms: c.wait_ms, page_hidden: !seen } }; };
    return { b, front, t, wait: () => ask(b, { cmd: "wait_selector", tab: t, selector: ".x", wait_ms: 2000 }) };
  };
  let s = await setup({});
  let r = await s.wait();
  check("a wait that finds nothing in a background page shows it for a moment, and the person's tab comes back", r.ok?.visible === 1 && s.b.shown.join() === `${s.t},${s.front}` && !r.ok.undrawn, JSON.stringify([r, s.b.shown]));
  s = await setup({}); s.b.never = true;
  r = await s.wait();
  check("when it still finds nothing it says the page is not drawn, and has waited no longer than asked", r.ok?.visible === 0 && r.ok.undrawn === true && r.ok.waited_ms === 2000, JSON.stringify(r));
  await s.wait();
  check("a page is shown once, not at every wait", s.b.shown.length === 2, JSON.stringify(s.b.shown));
  s = await setup({ focused: true });
  r = await s.wait();
  check("never while the person is in that window", s.b.shown.length === 0 && r.ok?.undrawn === true, JSON.stringify([r, s.b.shown]));
  s = await setup({ state: "minimized" });
  await s.wait();
  check("nor in a minimized one, where it would draw nothing", s.b.shown.length === 0);
}
{
  // a tab the agent's click opens is the agent's; one that appears for another reason is not. The opener the browser names is the tab that is
  // showing, here the person's, as in Chrome 160
  const A = "a".repeat(64);
  const b = makeBrowser({ groups: true });
  const link = "https://child.test/one";
  b.pageAnswer = async (c) => (c?.cmd === "click" ? { ok: { opens: c.el === "1" ? link : undefined } } : { ok: true });
  const front = b.add({ url: "https://mine.test/", active: true });
  b.activated.forEach((f) => f({ tabId: front, windowId: 1 }));
  await sleep(5);
  const t = (await ask(b, { cmd: "open_tab", url: "https://a.test/one", owner: A })).ok.tab;
  const open = (url, o = {}) => { const id = b.add({ url: "", openerTabId: front, ...o }); if (o.active) for (const x of b.tabs.values()) x.active = x.id === id; b.tabMade.forEach((f) => f({ ...b.tabs.get(id) })); setTimeout(() => { b.tabs.get(id).url = url; }, 2); return id; };
  const isAgents = async (id) => (await ask(b, { cmd: "tabs" })).ok.find((x) => x.tab === id).owner === A;
  const early = open(link); await sleep(40);
  check("a tab at that address with nothing clicked by the agent is not taken", !(await isAgents(early)));
  let p = ask(b, { cmd: "click", tab: t, el: "1" });
  await sleep(1);
  const child = open(link, { active: true });
  let r = await p;
  check("a tab that a click opened is the agent's, in its group, and the person's tab is in front again", b.tabs.get(child).groupId === b.tabs.get(t).groupId && b.tabs.get(front).active === true && (await isAgents(child)));
  check("the answer to the click names it, and not the address", r.ok?.opened === child && r.ok.opens === undefined, JSON.stringify(r));
  const second = open(link); await sleep(40);
  check("one click, one tab: a second at the same address is the person's", !(await isAgents(second)));
  // the person's tab may still be waiting for its address when the agent clicks a link to the same one: it was there before the click
  const waiting = open(link); await sleep(4);
  r = await ask(b, { cmd: "click", tab: t, el: "1" }); await sleep(40);
  check("a tab made before the click is the person's, even when it is still being looked at", !(await isAgents(waiting)) && r.ok?.opened === undefined, JSON.stringify(r));
  p = ask(b, { cmd: "click", tab: t, el: "1" });
  const strangers = [open("https://elsewhere.test/", { openerTabId: t }), open("chrome://newtab/", { openerTabId: t }), open(link, { pinned: true })];
  r = await p; await sleep(40);
  check("a tab at another address, a new tab of the person's (which names the tab in front as its opener) and a pinned one are not", (await Promise.all(strangers.map(isAgents))).every((x) => !x) && r.ok?.opened === undefined, JSON.stringify(r));
  const at = Date.now();
  await ask(b, { cmd: "click", tab: t, el: "2" });
  check("a click on what opens nothing is not held up", Date.now() - at < 30);
  check("the client gets it with the rest", (await ask(b, { cmd: "reclaim", owner: A })).ok.tabs.includes(child), JSON.stringify(r));

  // with the debugger the page's own window.open is known too
  b.switchOn = true;
  const d = (await ask(b, { cmd: "open_tab", url: "https://a.test/two", owner: A })).ok.tab;
  b.pageAnswer = async (c) => { if (c?.cmd === "click") { b.emit("Page.windowOpen", { url: "https://pop.test/", userGesture: true }, d); pop = open("https://pop.test/", { windowId: 7 }); } return { ok: {} }; };
  let pop;
  r = await ask(b, { cmd: "click", tab: d, el: "2" });
  check("a popup the debugger announced is the agent's, in whatever window", r.ok?.opened === pop && (await isAgents(pop)), JSON.stringify(r));
  b.emit("Page.windowOpen", { url: "javascript:alert(1)" }, d);
  // a dialog while a page loads or is left
  b.hang.add("https://a.test/next");
  setTimeout(() => b.emit("Page.javascriptDialogOpening", { type: "beforeunload", message: "" }, d), 20);
  const t0 = Date.now();
  r = await ask(b, { cmd: "navigate", tab: d, url: "https://a.test/next" });
  check("a navigation that a dialog holds is answered at once, and says so", r.ok?.dialog === true && r.ok.url === "https://a.test/next" && Date.now() - t0 < 120, JSON.stringify(r));
}
{
  // pictures: a window the browser does not draw, and the debugger's way
  const b = makeBrowser({ groups: true });
  b.pageAnswer = async () => ({ ok: { shown: false } });
  const front = b.add({ url: "https://mine.test/", active: true });
  const t = (await ask(b, { cmd: "open_tab", url: "https://a.test/one" })).ok.tab;
  b.notDrawn = 2;
  check("a window that takes a moment to be drawn is asked again", !!(await ask(b, { cmd: "screenshot", tab: t, expect_url: "https://a.test/one" })).ok);
  b.notDrawn = 99;
  let r = await ask(b, { cmd: "screenshot", tab: t, expect_url: "https://a.test/one" });
  check("one that is not drawn is said to be", r.err === "unavailable" && r.why === "not_drawn" && b.tabs.get(front).active === true, JSON.stringify(r));
  b.captureHangs = true;
  r = await ask(b, { cmd: "screenshot", tab: t });
  check("nor is a browser that never answers for such a window waited for", r.err === "unavailable" && r.why === "not_drawn" && b.tabs.get(front).active === true, JSON.stringify(r));
  b.captureHangs = false;
  b.switchOn = true; b.shown = [];
  r = await ask(b, { cmd: "screenshot", tab: t, expect_url: "https://a.test/one" });
  check("with the debugger the picture is taken where the tab is, and nothing in the window changes", !!r.ok?.png_b64 && r.ok.restored === true && b.shown.length === 0, JSON.stringify(r).slice(0, 200));
  b.pageAnswer = async () => ({ ok: { shown: true } });
  r = await ask(b, { cmd: "screenshot", tab: t, expect_url: "https://a.test/one" });
  check("and a password that shows is not photographed that way either", r.err === "permission_denied", JSON.stringify(r));
}
{
  // a worker stopped and started again: what it opened is held for the lease, still in the group, and the next session can take it over
  const b = makeBrowser({ groups: true, orphans: [{ url: "https://left.test/", id: 1 }], session: { ownedTabs: { created: [100, 999], lease_ms: 600000 } } });
  b.tabs.get(100).groupId = 900;
  await sleep(30);
  check("tabs an earlier worker opened are held when the worker starts: still open and in the group", b.tabs.has(100) && !b.log.removed.includes(100) && b.tabs.get(100).groupId === 900);
  check("a tab that is gone is not held", !JSON.stringify(b.sessionStore.ownedTabs?.held ?? []).includes("999"), JSON.stringify(b.sessionStore));
  check("what is held is remembered, with the lease", JSON.stringify(b.sessionStore.ownedTabs?.held?.map((e) => e[0])) === "[100]" && b.sessionStore.ownedTabs.lease_ms === 600000, JSON.stringify(b.sessionStore));
  const listed = (await ask(b, { cmd: "tabs" })).ok.find((t) => t.tab === 100);
  check("the tab list says it is held", listed?.held === true, JSON.stringify(listed));
}
{
  // tabs kept for a lease: the daemon says how long, a drop holds them, the next session takes them over, the lease ends them
  const b = makeBrowser({ groups: true });
  b.add({ url: "https://mine.test/", active: true });
  b.port().deliver({ type: "ready", ping: 1, tab_lease_s: 2 });
  const t = (await ask(b, { cmd: "open_tab", url: "https://a.test/form" })).ok.tab;
  const adoptedTab = b.add({ url: "https://theirs.test/", title: "theirs" });
  await ask(b, { cmd: "select", tab: adoptedTab, expect_url: "https://theirs.test/" });
  b.port().drop();
  await sleep(20);
  check("a drop keeps the tab the agent opened and lets go of the one it took over", b.tabs.has(t) && b.tabs.has(adoptedTab) && !b.log.removed.length && (await ask(b, { cmd: "close", tab: adoptedTab })).err === "not_found");
  check("the keeping is remembered with the lease the daemon named", JSON.stringify(b.sessionStore.ownedTabs?.held?.map((e) => e[0])) === JSON.stringify([t]) && b.sessionStore.ownedTabs.lease_ms === 2000, JSON.stringify(b.sessionStore.ownedTabs));
  check("what the agent held is not the agent's now: a command that writes to it, or closes it, is refused", (await ask(b, { cmd: "close", tab: t })).err === "not_found" && (await ask(b, { cmd: "navigate", tab: t, url: "https://a.test/x" })).err === "not_found");
  check("the tab list says it is held", (await ask(b, { cmd: "tabs" })).ok.find((x) => x.tab === t)?.held === true);
  // the next session takes it over: it is the agent's again, and held again when that session goes
  const back = await ask(b, { cmd: "select", tab: t, expect_url: "https://a.test/form", show: false });
  check("a select takes a held tab over", back.ok !== undefined && (await ask(b, { cmd: "tabs" })).ok.find((x) => x.tab === t)?.held === false && b.tabs.has(t));
  check("and it is the agent's again, so it can be closed by it", (await ask(b, { cmd: "close", tab: t })).ok !== undefined && !b.tabs.has(t));
}
{
  // the lease ends: a tab still in the group is closed, one the person moved out of it is left alone
  const b = makeBrowser({ groups: true });
  b.add({ url: "https://mine.test/", active: true });
  b.port().deliver({ type: "ready", ping: 1, tab_lease_s: 1 });
  const stay = (await ask(b, { cmd: "open_tab", url: "https://a.test/stay" })).ok.tab;
  const goes = (await ask(b, { cmd: "open_tab", url: "https://a.test/goes" })).ok.tab;
  b.port().drop();
  b.tabs.get(stay).groupId = -1; // the person took it out of the group and into their own tabs
  check("when the lease ends the tab that is still in the group is closed", await until(() => b.log.removed.includes(goes), 4000) && !b.tabs.has(goes));
  check("and the one the person took out of the group is left open", b.tabs.has(stay) && !b.log.removed.includes(stay));
  check("and nothing is held any more", await until(() => (b.sessionStore.ownedTabs?.held ?? []).length === 0), JSON.stringify(b.sessionStore.ownedTabs));
}
{
  // a lease of 0 is the old behaviour: the tabs go with the daemon
  const b = makeBrowser({ groups: true });
  b.add({ url: "https://mine.test/", active: true });
  b.port().deliver({ type: "ready", ping: 1, tab_lease_s: 0 });
  const t = (await ask(b, { cmd: "open_tab", url: "https://a.test/one" })).ok.tab;
  b.port().drop();
  await sleep(20);
  check("a lease of 0 closes the tabs with the daemon", !b.tabs.has(t) && b.log.removed.includes(t));
}
{
  // the daemon ends a session: `hold` keeps the tab it opened for the lease, lets go of one it took over, and closes at lease 0
  const b = makeBrowser({ groups: true });
  b.add({ url: "https://mine.test/", active: true });
  const t = (await ask(b, { cmd: "open_tab", url: "https://a.test/one" })).ok.tab;
  const u = (await ask(b, { cmd: "open_tab", url: "https://a.test/two" })).ok.tab;
  const theirs = b.add({ url: "https://theirs.test/", title: "theirs" });
  await ask(b, { cmd: "select", tab: theirs, expect_url: "https://theirs.test/" });
  await ask(b, { cmd: "hold", tab: t, lease_s: 60 });
  await ask(b, { cmd: "hold", tab: theirs, lease_s: 60 });
  await ask(b, { cmd: "hold", tab: u, lease_s: 0 });
  check("hold keeps what the agent opened, in its group", b.tabs.has(t) && b.tabs.get(t).groupId > 0 && !b.log.removed.includes(t));
  check("it is held: listed so, and no longer the agent's", (await ask(b, { cmd: "tabs" })).ok.find((x) => x.tab === t)?.held === true && (await ask(b, { cmd: "close", tab: t })).err === "not_found");
  check("hold lets go of one the agent took over, without closing it", b.tabs.has(theirs) && !b.log.removed.includes(theirs) && (await ask(b, { cmd: "close", tab: theirs })).err === "not_found");
  check("hold with no lease closes the tab", !b.tabs.has(u) && b.log.removed.includes(u));
  check("a tab the agent never had cannot be held", (await ask(b, { cmd: "hold", tab: 424242, lease_s: 60 })).ok !== undefined && !b.sessionStore.ownedTabs?.held?.some((e) => e[0] === 424242));
  // a release hands a held tab to the person: it is not closed when the lease ends
  await ask(b, { cmd: "release", tab: t });
  check("releasing a held tab makes it the person's: out of the group, not held", b.tabs.get(t).groupId === -1 && !(b.sessionStore.ownedTabs?.held ?? []).some((e) => e[0] === t));
}
{
  // Clean up lets go of the tabs an earlier session left, and says how many
  const b = makeBrowser({ groups: true });
  b.add({ url: "https://mine.test/", active: true });
  const t = (await ask(b, { cmd: "open_tab", url: "https://a.test/one" })).ok.tab;
  await ask(b, { cmd: "hold", tab: t, lease_s: 60 });
  const r = await b.ctx.cleanUp();
  check("Clean up counts and lets go of a held tab, closing nothing", r.released === 1 && b.tabs.has(t) && b.tabs.get(t).groupId === -1 && !b.log.removed.length, JSON.stringify(r));
}
{
  // Clean up pressed the moment a worker starts: what that worker kept is let go of too, not held over it
  const b = makeBrowser({ groups: true, orphans: [{ url: "https://left.test/", id: 1 }], session: { ownedTabs: { created: [100], lease_ms: 600000 } } });
  b.tabs.get(100).groupId = 900;
  const r = await b.ctx.cleanUp(); // no wait: the restore is still reading the tabs
  await sleep(30);
  check("Clean up right after the worker started lets go of what it kept (counted, ungrouped, not held again)", r.released === 1 && b.tabs.get(100).groupId === -1 && !(b.sessionStore.ownedTabs?.held ?? []).length && b.tabs.has(100), JSON.stringify([r, b.sessionStore]));
}
{
  // a lease that ended while the worker was stopped is closed when it starts
  const b = makeBrowser({ groups: true, orphans: [{ url: "https://late.test/", id: 1 }], session: { ownedTabs: { created: [], held: [[100, 1]], lease_ms: 600000 } } });
  b.tabs.get(100).groupId = 900;
  b.groups.set(900, { title: "Deskhand", color: "blue" });
  check("a lease that ended while the worker was stopped is closed when it starts", await until(() => b.log.removed.includes(100)), JSON.stringify(b.log.removed));
}
{
  // the history of the link, for the options page
  const b = makeBrowser({ groups: true });
  await sleep(10);
  b.port().deliver({ type: "ready", ping: 1, tab_lease_s: 900 });
  b.port().drop();
  await sleep(20);
  const evs = (b.sessionStore.linkLog ?? []).map((e) => e.ev);
  check("the link's history is kept: start, ready with the lease, port closed", evs.includes("worker started") && evs.includes("ready") && evs.includes("port closed"), JSON.stringify(b.sessionStore.linkLog));
  check("and carries nothing from a page", (b.sessionStore.linkLog ?? []).every((e) => Object.keys(e).every((k) => ["t", "ev", "why", "lease_s", "n"].includes(k))), JSON.stringify(b.sessionStore.linkLog));
}
{
  // a browser without tab groups (Firefox): the window of its own, as before
  const b = makeBrowser();
  b.add({ url: "https://mine.test/", active: true });
  const t = (await ask(b, { cmd: "open_tab", url: "https://a.test/one" })).ok.tab;
  check("a browser with no tab groups opens the agent's tab in a window of its own", b.log.windows.length === 1 && b.tabs.get(t).windowId !== 1);
}


// ---- the debugger: off unless the person turned it on ----
{
  const b = makeBrowser();
  const t = (await ask(b, { cmd: "open_tab", url: "https://d.test/" })).ok.tab;
  b.eventTab = t;
  let r = await ask(b, { cmd: "page_state", tab: t });
  check("with the switch off nothing is attached, and the state says so", r.ok?.debugger === false && r.ok?.dialog === null && b.attached.size === 0, JSON.stringify(r));
  for (const cmd of ["trusted_key", "dialog", "page_errors"]) {
    r = await ask(b, { cmd, tab: t, key: "Enter", dialog: "d1", accept: true });
    check(`${cmd} with the switch off is permission_denied and attaches nothing`, r.err === "permission_denied" && b.attached.size === 0 && b.dbgLog.length === 0, JSON.stringify(r));
  }
}
{
  const b = makeBrowser();
  b.switchOn = true;
  const mine = b.add({ url: "https://mine.test/", title: "mine", active: true });
  const t = (await ask(b, { cmd: "open_tab", url: "https://d.test/" })).ok.tab;
  b.eventTab = t;
  check("with the switch on, a tab the daemon opens is attached to, with only what it needs enabled", b.attached.has(t) && ["Page.enable", "Runtime.enable", "Log.enable", "Network.enable"].every((m) => b.dbgLog.some((l) => l[0] === m)));
  check("a tab of the person's that was not handed over is never attached", !b.attached.has(mine) && (await ask(b, { cmd: "page_errors", tab: mine })).err === "not_found" && (await ask(b, { cmd: "trusted_key", tab: mine, key: "Enter" })).err === "not_found");
  check("a key the tool does not offer is refused before anything is sent", (await ask(b, { cmd: "trusted_key", tab: t, key: "F5" })).err === "invalid_input" && (await ask(b, { cmd: "trusted_key", tab: t, key: "a" })).err === "invalid_input");

  // errors: exceptions, console errors and failed requests, at most 50, no query strings
  b.emit("Runtime.exceptionThrown", { exceptionDetails: { text: "Uncaught", exception: { description: "TypeError: x is undefined\n    at foo (https://d.test/app.js:1:2)" }, url: "https://d.test/app.js?token=SECRET#frag" } });
  b.emit("Runtime.consoleAPICalled", { type: "error", args: [{ type: "string", value: "boom" }, { type: "object", description: "Error: bad" }] });
  b.emit("Runtime.consoleAPICalled", { type: "log", args: [{ type: "string", value: "just a log" }] });
  b.emit("Network.requestWillBeSent", { requestId: "r1", request: { url: "https://user:pw@api.d.test/x?key=SECRET" } });
  b.emit("Network.loadingFailed", { requestId: "r1", errorText: "net::ERR_CONNECTION_REFUSED", canceled: false });
  b.emit("Network.loadingFailed", { requestId: "r2", errorText: "net::ERR_ABORTED", canceled: true });
  b.emit("Network.responseReceived", { requestId: "r3", response: { url: "https://d.test/missing?x=1", status: 404, statusText: "Not Found", headers: { "set-cookie": "SECRET" } } });
  b.emit("Network.responseReceived", { requestId: "r4", response: { url: "https://d.test/ok", status: 200 } });
  b.emit("Log.entryAdded", { entry: { level: "error", source: "network", text: "Failed to load resource", url: "https://d.test/missing" } });
  b.emit("Log.entryAdded", { entry: { level: "error", source: "javascript", text: "from the log domain", url: "https://d.test/l.js?q=1" } });
  let r = await ask(b, { cmd: "page_errors", tab: t });
  const kinds = (r.ok?.entries ?? []).map((e) => e.kind + ":" + (e.status ?? "") + ":" + e.url).join("|");
  check("errors are kept by kind, with the address stripped of query, fragment and credentials, and nothing that was not an error",
    r.ok?.entries.length === 5 && kinds === "exception::https://d.test/app.js|console::undefined|request:0:https://api.d.test/x|request:404:https://d.test/missing|console::https://d.test/l.js", kinds);
  check("no header, cookie or secret from the page is in what is reported", !JSON.stringify(r).includes("SECRET") && !JSON.stringify(r).includes("pw@") && !JSON.stringify(r).includes("just a log"), JSON.stringify(r));
  for (let i = 0; i < 70; i++) b.emit("Runtime.exceptionThrown", { exceptionDetails: { text: "e" + i } });
  r = await ask(b, { cmd: "page_errors", tab: t });
  check("at most 50 are kept, the newest, and the rest are counted", r.ok.entries.length === 50 && r.ok.entries.at(-1).text === "e69" && r.ok.dropped > 0, JSON.stringify(r.ok).slice(0, 200));

  // the frames command goes to the page agent like the other page reads (it was once left off the list of page commands)
  {
    const was = b.pageAnswer;
    b.pageAnswer = async (cmd) => ({ ok: { asked: cmd.cmd } });
    const f = await ask(b, { cmd: "frames", tab: t, expect_url: "https://d.test/" });
    check("frames is a page command: it reaches the page agent", f.ok?.asked === "frames", JSON.stringify(f));
    b.pageAnswer = was;
  }

  // R6.2: frames of another origin. Only direct children are listed, with the frame's own address; a command for a frame is one of
  // four, goes to that frame id only, and is marked third-party; every other command is refused before anything is injected.
  {
    const was = b.pageAnswer;
    b.probeResults = [
      { frameId: 0, result: null },
      { frameId: 7, result: { child: true, index: 1, url: "https://w.test/pay", origin: "https://w.test" } },
      { frameId: 8, result: { child: false } },
      { frameId: 9, result: { child: true, index: 2, url: "https://x.test/", origin: "null" } },
      { frameId: -1, result: { child: true, index: 0, url: "https://bad.test/", origin: "https://bad.test" } },
      { frameId: 10, result: { child: true, index: -1, url: "https://bad.test/", origin: "https://bad.test" } },
    ];
    const x = await ask(b, { cmd: "xframes", tab: t, expect_url: "https://d.test/" });
    check("xframes lists direct child frames with their own address, and nothing from inside them", JSON.stringify(x.ok?.frames) === JSON.stringify([{ frame: 7, index: 1, url: "https://w.test/pay", origin: "https://w.test" }, { frame: 9, index: 2, url: "https://x.test/", origin: "null" }]), JSON.stringify(x));
    check("xframes for a page the daemon did not judge is refused", (await ask(b, { cmd: "xframes", tab: t, expect_url: "https://other.test/" })).err === "not_found");
    b.scripted = [];
    b.pageAnswer = async (cmd) => ({ ok: { got: cmd.cmd, third_party: cmd.third_party, frame_arg: cmd.frame } });
    const g = await ask(b, { cmd: "form", tab: t, frame: 7, expect_url: "https://w.test/pay" });
    check("a form read of a frame runs in that frame only and is marked third-party", g.ok?.got === "form" && g.ok.third_party === true && b.scripted.length === 1 && JSON.stringify(b.scripted[0].frameIds) === "[7]" && !b.scripted[0].allFrames, JSON.stringify(g) + JSON.stringify(b.scripted));
    b.scripted = [];
    for (const cmd of ["click", "append", "key", "trusted_key", "hover", "upload", "credentials", "dropdown", "screenshot", "navigate", "perform", "scroll", "watch"]) {
      const r = await ask(b, { cmd, tab: t, frame: 7, expect_url: "https://w.test/pay" });
      check(`${cmd} is never sent into a frame of another origin`, r.err === "unsupported", JSON.stringify(r));
    }
    check("a frame command without an address the daemon judged, or with a bad frame id, is refused", (await ask(b, { cmd: "snapshot", tab: t, frame: 7 })).err === "unsupported" && (await ask(b, { cmd: "snapshot", tab: t, frame: 0, expect_url: "https://w.test/pay" })).err === "unsupported" && (await ask(b, { cmd: "snapshot", tab: t, frame: "7", expect_url: "https://w.test/pay" })).err === "unsupported" && (await ask(b, { cmd: "snapshot", tab: t, frame: -3, expect_url: "https://w.test/pay" })).err === "unsupported");
    check("and none of those reached a page", b.scripted.length === 0, JSON.stringify(b.scripted));
    b.probeResults = undefined;
    b.pageAnswer = was;
  }

  // dialogs
  b.emit("Page.javascriptDialogOpening", { type: "confirm", message: "Delete everything?", url: "https://d.test/" });
  r = await ask(b, { cmd: "page_state", tab: t });
  check("an open dialog is reported with an id, its kind and its message", r.ok?.dialog?.id === "d1" && r.ok.dialog.kind === "confirm" && r.ok.dialog.message === "Delete everything?" && r.ok.debugger === true, JSON.stringify(r));
  b.pageAnswer = async () => { throw new Error("a page command ran behind an open dialog"); };
  check("a page command behind an open dialog answers conflict instead of hanging", (await ask(b, { cmd: "snapshot", tab: t })).err === "conflict" && (await ask(b, { cmd: "trusted_key", tab: t, key: "Tab" })).err === "conflict");
  check("a dialog is answered only by its own id", (await ask(b, { cmd: "dialog", tab: t, dialog: "d9", accept: true })).err === "not_found" && !b.dbgLog.some((l) => l[0] === "Page.handleJavaScriptDialog"));
  r = await ask(b, { cmd: "dialog", tab: t, dialog: "d1", accept: false });
  const handled = b.dbgLog.find((l) => l[0] === "Page.handleJavaScriptDialog");
  check("dismiss answers it through the debugger, and the dialog is gone", r.ok !== undefined && handled?.[1].accept === false && (await ask(b, { cmd: "page_state", tab: t })).ok.dialog === null, JSON.stringify(r));
  b.emit("Page.javascriptDialogOpening", { type: "prompt", message: "Name?", defaultPrompt: "" });
  r = await ask(b, { cmd: "dialog", tab: t, dialog: "d2", accept: true, prompt_text: "Ada" });
  check("accepting a prompt sends the text", r.ok !== undefined && b.dbgLog.filter((l) => l[0] === "Page.handleJavaScriptDialog").at(-1)[1].promptText === "Ada");
  // a command that is already waiting when a dialog opens does not hang
  b.pageAnswer = () => new Promise(() => {});
  const waiting = ask(b, { cmd: "snapshot", tab: t });
  await sleep(20);
  b.emit("Page.javascriptDialogOpening", { type: "alert", message: "hi" });
  check("a page command that is waiting when a dialog opens is answered conflict", (await waiting).err === "conflict");
  await ask(b, { cmd: "dialog", tab: t, dialog: "d3", accept: true });
  // a click whose handler opens a dialog (alert, confirm, prompt) happened: it is answered ok with `dialog: true`, not refused (found by
  // extension/test/e2e: press on such a button said `conflict`, a text about menu items, with the click already done)
  b.pageAnswer = () => new Promise(() => {});
  const clicking = ask(b, { cmd: "click", tab: t, el: "1.2", expect_url: "https://d.test/" });
  await sleep(20);
  b.emit("Page.javascriptDialogOpening", { type: "alert", message: "saved" });
  r = await clicking;
  check("a click whose handler opens a dialog is answered ok with dialog true, not conflict", r.ok?.dialog === true && !r.err, JSON.stringify(r));
  b.pageAnswer = async () => { throw new Error("a page command ran behind an open dialog"); };
  r = await ask(b, { cmd: "click", tab: t, el: "1.2", expect_url: "https://d.test/" });
  check("a click while a dialog is already open is refused conflict and never sent to the page", r.err === "conflict" && !r.ok, JSON.stringify(r));
  await ask(b, { cmd: "dialog", tab: t, dialog: (await ask(b, { cmd: "page_state", tab: t })).ok.dialog.id, accept: true });
  // the same for every command that sends input: a key, typed text, a value, an append. A dialog opened while the input was on its way. A command
  // that only reads still answers conflict when a dialog opens under it (checked above for a snapshot).
  for (const [cmd, extra] of [["key", { key: { key: "a", code: "KeyA" } }], ["type", { text: "hi" }], ["set", { el: "1.2", value: "x" }], ["append", { el: "1.2", text: "x" }]]) {
    b.pageAnswer = () => new Promise(() => {});
    const sending = ask(b, { cmd, tab: t, expect_url: "https://d.test/", ...extra });
    await sleep(20);
    b.emit("Page.javascriptDialogOpening", { type: "confirm", message: "sure?" });
    r = await sending;
    check(`${cmd} whose handler opens a dialog is answered ok with dialog true, not conflict`, r.ok?.dialog === true && !r.err, JSON.stringify(r));
    r = await ask(b, { cmd, tab: t, expect_url: "https://d.test/", ...extra });
    check(`${cmd} while a dialog is already open is refused conflict`, r.err === "conflict" && !r.ok, JSON.stringify(r));
    await ask(b, { cmd: "dialog", tab: t, dialog: (await ask(b, { cmd: "page_state", tab: t })).ok.dialog.id, accept: true });
  }
  b.pageAnswer = () => new Promise(() => {});
  const reading = ask(b, { cmd: "text", tab: t, expect_url: "https://d.test/" });
  await sleep(20);
  b.emit("Page.javascriptDialogOpening", { type: "alert", message: "late" });
  r = await reading;
  check("a read whose page opens a dialog meanwhile is still a conflict (it sent nothing)", r.err === "conflict" && !r.ok, JSON.stringify(r));
  await ask(b, { cmd: "dialog", tab: t, dialog: (await ask(b, { cmd: "page_state", tab: t })).ok.dialog.id, accept: true });

  // trusted keys
  const sentKeys = () => b.dbgLog.filter((l) => l[0] === "Input.dispatchKeyEvent");
  b.pageAnswer = async (c) => c.cmd === "key_probe" && c.moved ? { ok: { moved: true, target: "AXTextField Email" } } : { ok: { target: "AXTextField Email", secret: false, submit: "Save", focused: true, kind: "field" } };
  r = await ask(b, { cmd: "trusted_key", tab: t, key: "Enter", expect_submit: "Save", expect_kind: "field" });
  check("Enter is pressed as a real key: key down with its text, then key up", r.ok?.submit === "Save" && sentKeys().length === 2 && sentKeys()[0][1].type === "keyDown" && sentKeys()[0][1].text === "\r" && sentKeys()[0][1].windowsVirtualKeyCode === 13 && sentKeys()[1][1].type === "keyUp", JSON.stringify(r) + JSON.stringify(sentKeys()));
  const n0 = sentKeys().length;
  check("if the control Enter would press is not the one the daemon judged, nothing is sent", (await ask(b, { cmd: "trusted_key", tab: t, key: "Enter", expect_submit: "Cancel", expect_kind: "field" })).err === "conflict" && sentKeys().length === n0);
  r = await ask(b, { cmd: "trusted_key", tab: t, key: "Tab" });
  check("Tab is a raw key down and up, and says where focus went", r.ok?.moved === true && r.ok?.target === "AXTextField Email" && sentKeys().at(-2)[1].type === "rawKeyDown" && sentKeys().at(-2)[1].text === undefined, JSON.stringify(r));
  b.pageAnswer = async () => ({ ok: { target: "AXGroup frame Pay", secret: false, submit: "", focused: true, kind: "frame" } });
  const nInFrame = sentKeys().length;
  check("Tab with focus inside a frame is refused and sends nothing: where it would go cannot be told", (await ask(b, { cmd: "trusted_key", tab: t, key: "Tab" })).err === "unsupported" && sentKeys().length === nInFrame);
  b.pageAnswer = async () => ({ ok: { target: "AXTextField Password", secret: true, submit: "", focused: true, kind: "field" } });
  const n1 = sentKeys().length;
  check("Backspace in a password field is refused and sends nothing", (await ask(b, { cmd: "trusted_key", tab: t, key: "Backspace" })).err === "unsupported" && sentKeys().length === n1);
  check("Enter in a password field is allowed when it is the judged control (it submits what the person typed)", (await ask(b, { cmd: "trusted_key", tab: t, key: "Enter", expect_submit: "", expect_kind: "field" })).ok !== undefined);
  check("Enter that was not judged first (no label bound) sends nothing", (await ask(b, { cmd: "trusted_key", tab: t, key: "Enter" })).err === "conflict" && (await ask(b, { cmd: "trusted_key", tab: t, key: "Enter", expect_submit: "", expect_kind: "button" })).err === "conflict");
  b.pageAnswer = async () => ({ ok: { target: "iframe", secret: false, submit: "", focused: true, kind: "frame" } });
  const nf = sentKeys().length;
  check("Enter and Backspace inside a frame are refused and send nothing", (await ask(b, { cmd: "trusted_key", tab: t, key: "Enter", expect_submit: "", expect_kind: "frame" })).err === "unsupported" && (await ask(b, { cmd: "trusted_key", tab: t, key: "Backspace" })).err === "unsupported" && sentKeys().length === nf);
  b.pageAnswer = async () => ({ ok: { target: "AXTextField Email", secret: false, submit: "Save", focused: true, kind: "field" } });
  check("a key for a page that has moved is refused", (await ask(b, { cmd: "trusted_key", tab: t, key: "Escape", expect_url: "https://elsewhere.test/" })).err === "not_found");

  // files in a file input
  const seen = [];
  const files = ["/srv/up/cv.pdf", "/srv/up/pic.png"];
  b.pageAnswer = async (c) => { seen.push(c); return c.cmd === "file_mark" ? { ok: { multiple: true } } : c.cmd === "file_done" ? { ok: { files: [{ name: "cv.pdf", size: 9 }], change: 1, input: 1, cleared: false } } : { ok: {} }; };
  b.emit("Runtime.executionContextCreated", { context: { id: 9, origin: "https://page.test", name: "" } }, t); // the page's own world: never asked
  b.emit("Runtime.executionContextCreated", { context: { id: 5, origin: "chrome-extension://fakeextid", name: "" } }, t);
  const calls = () => b.dbgLog.filter((l) => l[0] === "Runtime.evaluate" || l[0].startsWith("DOM."));
  r = await ask(b, { cmd: "upload", tab: t, el: "3.1", files, expect_url: "https://d.test/" });
  const mark = seen.find((c) => c.cmd === "file_mark");
  check("files are set through the debugger on the input the page agent marked, then read back", r.ok?.files?.[0]?.name === "cv.pdf" && r.ok.change === 1
    && mark?.el === "3.1" && mark.count === 2 && /^[0-9a-f-]{36}$/.test(mark.token) && seen.at(-1).cmd === "file_done"
    && calls().map((l) => l[0]).join() === "Runtime.evaluate,DOM.setFileInputFiles"
    && calls()[0][1].contextId === 5 && calls()[0][1].expression.includes(mark.token) && calls()[1][1].objectId === "obj-7" && JSON.stringify(calls()[1][1].files) === JSON.stringify(files)
    && !calls().some((l) => l[1]?.contextId === 9), JSON.stringify(r) + JSON.stringify(calls()));
  r = await ask(b, { cmd: "upload", tab: t, el: "3.1", files: [], clear: true });
  check("an upload can be undone: the same input is emptied", r.ok !== undefined && calls().at(-1)[0] === "DOM.setFileInputFiles" && calls().at(-1)[1].files.length === 0, JSON.stringify(r));
  const bad = [["no files", []], ["too many", Array.from({ length: 21 }, (_, i) => `/srv/up/f${i}`)], ["a number", [5]], ["an empty path", [""]], ["a huge path", ["/" + "a".repeat(5000)]]];
  seen.length = 0; b.dbgLog.length = 0;
  const refused = [];
  for (const [what, f] of bad) refused.push(what + ":" + (await ask(b, { cmd: "upload", tab: t, el: "3.1", files: f })).err);
  check("a list of files that is not 1 to 20 paths is refused before anything is touched", refused.every((x) => x.endsWith(":invalid_input")) && seen.length === 0 && calls().length === 0, refused.join());
  check("no element is refused too", (await ask(b, { cmd: "upload", tab: t, files })).err === "invalid_input" && seen.length === 0);
  check("a page that has moved is not touched", (await ask(b, { cmd: "upload", tab: t, el: "3.1", files, expect_url: "https://elsewhere.test/" })).err === "not_found" && seen.length === 0);
  check("a tab that is not the agent's is not touched", (await ask(b, { cmd: "upload", tab: mine, el: "3.1", files })).err === "not_found" && seen.length === 0);
  b.pageAnswer = async (c) => { seen.push(c); return c.cmd === "file_mark" ? { err: "unsupported" } : { ok: {} }; };
  check("an input the page agent will not mark (disabled, a folder picker, not a file input) is refused and the debugger is not used", (await ask(b, { cmd: "upload", tab: t, el: "3.1", files })).err === "unsupported" && calls().length === 0 && !seen.some((c) => c.cmd === "file_done"));
  b.pageAnswer = async (c) => { seen.push(c); return c.cmd === "file_mark" ? { ok: { multiple: true } } : { ok: { files: [], change: 0, input: 0, cleared: true } }; };
  b.noInput = true; seen.length = 0;
  check("if the page agent's world has no such input the mark is still taken off", (await ask(b, { cmd: "upload", tab: t, el: "3.1", files })).err === "not_found" && seen.at(-1).cmd === "file_done" && !calls().some((l) => l[0] === "DOM.setFileInputFiles"));
  b.noInput = false; b.setFilesFails = true; seen.length = 0;
  check("if the browser refuses the files the mark is still taken off", (await ask(b, { cmd: "upload", tab: t, el: "3.1", files })).err === "unsupported" && seen.at(-1).cmd === "file_done");
  b.setFilesFails = false; b.uploadOpensDialog = true; seen.length = 0;
  r = await ask(b, { cmd: "upload", tab: t, el: "3.1", files });
  check("a page that opens a dialog when it gets the files is reported as having done so, not waited for", r.ok?.dialog === true && !seen.some((c) => c.cmd === "file_done"), JSON.stringify(r));
  check("while a dialog is open no further file is set", (await ask(b, { cmd: "upload", tab: t, el: "3.1", files })).err === "conflict");
  const dlg = b.dbgLog.filter((l) => l[0] === "Page.handleJavaScriptDialog").length;
  await ask(b, { cmd: "dialog", tab: t, dialog: (await ask(b, { cmd: "page_state", tab: t })).ok.dialog.id, accept: true });
  b.uploadOpensDialog = false;
  check("answering it lets the next upload through", b.dbgLog.filter((l) => l[0] === "Page.handleJavaScriptDialog").length === dlg + 1 && (await ask(b, { cmd: "upload", tab: t, el: "3.1", files })).ok !== undefined);

  // let go
  b.dbgLog.length = 0;
  await ask(b, { cmd: "release", tab: t });
  check("letting go of a tab detaches the debugger", b.dbgLog.some((l) => l[0] === "detach" && l[1] === t) && !b.attached.has(t));
  check("a released tab is no longer reachable by the debugger commands", (await ask(b, { cmd: "page_errors", tab: t })).err === "not_found");
}
{
  // the debugger is detached when the daemon goes away, and a tab is adopted without anything attached when it is refused
  const b = makeBrowser();
  b.switchOn = true;
  const c = (await ask(b, { cmd: "open_tab", url: "https://c.test/" })).ok.tab;
  const person = b.add({ url: "https://p.test/", title: "p" });
  await ask(b, { cmd: "select", tab: person, expect_url: "https://p.test/", show: false });
  check("a tab handed over is attached too", b.attached.has(c) && b.attached.has(person));
  for (const f of b.listeners.disconnect) f();
  await sleep(20);
  check("when the daemon goes away every tab is detached", b.attached.size === 0);
  const d = makeBrowser();
  d.switchOn = true; d.attachFails = true;
  const t = (await ask(d, { cmd: "open_tab", url: "https://x.test/" })).ok.tab;
  check("a browser that will not attach (another debugger is on the tab) leaves the tab working, and the tools say unavailable", (await ask(d, { cmd: "trusted_key", tab: t, key: "Tab" })).err === "unavailable" && (await ask(d, { cmd: "page_state", tab: t })).ok.attached === false);
}
{
  // R6.5, Firefox: no debugger API. Every debugger command, page_state included, says "unsupported" (the daemon then reports no
  // debugger and refuses dialogs, uploads and page errors as unsupported), never "permission_denied", which would send the person
  // looking for an options switch Firefox does not have; and nothing touches a debugger, even with the stored switch on.
  const b = makeBrowser({ firefox: true });
  b.switchOn = true;
  check("Firefox: the hello names the browser as firefox", b.sent.find((m) => m.type === "hello")?.browser === "firefox", JSON.stringify(b.sent[0]));
  const t = (await ask(b, { cmd: "open_tab", url: "https://ff.test/" })).ok.tab;
  const answers = {
    page_state: await ask(b, { cmd: "page_state", tab: t }),
    page_errors: await ask(b, { cmd: "page_errors", tab: t }),
    upload: await ask(b, { cmd: "upload", tab: t, el: "1", files: ["/srv/up/a.txt"] }),
    dialog: await ask(b, { cmd: "dialog", tab: t, dialog: "d1", accept: false }),
    trusted_key: await ask(b, { cmd: "trusted_key", tab: t, key: "Tab" }),
  };
  check("Firefox: page_state, page_errors, upload, dialog and trusted_key all answer unsupported", Object.values(answers).every((r) => r.err === "unsupported"), JSON.stringify(answers));
  check("Firefox: no debugger was attached and no debugger command sent", b.attached.size === 0 && b.dbgLog.length === 0);
}
{
  // the switch is turned on after the service worker started: it works from then on
  const b = makeBrowser();
  const t = (await ask(b, { cmd: "open_tab", url: "https://late.test/" })).ok.tab;
  b.eventTab = t;
  check("with the switch never turned on every debugger command is permission_denied, files too", (await ask(b, { cmd: "page_errors", tab: t })).err === "permission_denied" && (await ask(b, { cmd: "upload", tab: t, el: "1", files: ["/srv/up/a.txt"] })).err === "permission_denied" && (await ask(b, { cmd: "page_state", tab: t })).ok.debugger === false);
  b.switchOn = true;
  check("a tab opened before the switch was turned on is attached when it is used, and events are heard", (await ask(b, { cmd: "page_errors", tab: t })).ok?.entries.length === 0 && b.attached.has(t));
  b.emit("Runtime.exceptionThrown", { exceptionDetails: { text: "late" } });
  check("events are heard from then on", (await ask(b, { cmd: "page_errors", tab: t })).ok?.entries[0]?.text === "late");
  b.switchOn = false;
  b.storageListeners.forEach((f) => f({ debugger: { newValue: false } }, "local"));
  await sleep(10);
  check("turning the switch off lets go of every tab at once, and the tools say permission_denied again", b.attached.size === 0 && (await ask(b, { cmd: "page_errors", tab: t })).err === "permission_denied");
}

{
  // what the review asked to be proved: races, a cancelled bar, a key that opens a dialog, errors that outlive a page
  const b = makeBrowser();
  b.switchOn = true; b.attachDelay = 30;
  const person = b.add({ url: "https://p.test/", title: "p" });
  const taking = ask(b, { cmd: "select", tab: person, expect_url: "https://p.test/", show: false });
  await sleep(10);
  await ask(b, { cmd: "release", tab: person });
  await taking;
  check("a tab let go while the debugger was still attaching is not left attached", !b.attached.has(person) && b.dbgLog.some((l) => l[0] === "detach" && l[1] === person));
  b.attachDelay = 0;
  const t = (await ask(b, { cmd: "open_tab", url: "https://r.test/" })).ok.tab;
  b.eventTab = t;
  // a command overtaken by the debugger going away (not by a dialog) is a plain conflict: nothing is claimed about a dialog
  const keepAnswer = b.pageAnswer;
  b.pageAnswer = () => new Promise(() => {});
  const overtaken = ask(b, { cmd: "click", tab: t, el: "1.2", expect_url: "https://r.test/" });
  await sleep(20);
  b.detachListeners.forEach((f) => f({ tabId: t }, "canceled_by_user"));
  const got = await overtaken;
  check("a click overtaken by the debugger going away is a plain conflict, not an ok that claims a dialog", got.err === "conflict" && !got.ok, JSON.stringify(got));
  b.pageAnswer = keepAnswer;
  b.attached.delete(t);
  check("after the person cancels the debugging bar the tab is not attached again behind their back", (await ask(b, { cmd: "page_errors", tab: t })).err === "unavailable" && (await ask(b, { cmd: "page_state", tab: t })).ok.attached === false && !b.attached.has(t));
  b.storageListeners.forEach((f) => f({ debugger: { newValue: true } }, "local"));
  check("turning the switch off and on again is the person asking for it", (await ask(b, { cmd: "page_errors", tab: t })).ok !== undefined && b.attached.has(t));

  // a page that was loaded before the switch went on is not attached by a read of its state
  const c = makeBrowser();
  const u = (await ask(c, { cmd: "open_tab", url: "https://early.test/" })).ok.tab;
  c.switchOn = true;
  check("page_state reads and attaches nothing", (await ask(c, { cmd: "page_state", tab: u })).ok.debugger === true && c.attached.size === 0);

  // a key that opens a dialog is not acknowledged until the dialog is answered: the answer is that one is open
  b.pageAnswer = async (cmd) => cmd.moved ? { ok: { moved: true, target: "x" } } : { ok: { target: "AXTextField Email", secret: false, submit: "Save", focused: true, kind: "field" } };
  b.keyOpensDialog = true;
  const r = await ask(b, { cmd: "trusted_key", tab: t, key: "Enter", expect_submit: "Save", expect_kind: "field" });
  check("a key whose handler opens a dialog answers that a dialog is open instead of hanging", r.ok?.dialog === true && (await ask(b, { cmd: "page_state", tab: t })).ok.dialog?.message === "Really?", JSON.stringify(r));
  await ask(b, { cmd: "dialog", tab: t, dialog: "d1", accept: false });
  b.keyOpensDialog = false;

  // errors belong to the page that said them
  b.emit("Runtime.exceptionThrown", { exceptionDetails: { text: "old page" } });
  b.emit("Runtime.consoleAPICalled", { type: "error", args: [{ type: "string", value: "Refused https://shop.test/pay?card=SECRET#x to load" }] });
  let e = await ask(b, { cmd: "page_errors", tab: t });
  check("an address inside a message is cut to scheme, host and path", e.ok.entries.length === 2 && !JSON.stringify(e).includes("SECRET") && e.ok.entries[1].text === "Refused https://shop.test/pay to load", JSON.stringify(e));
  b.emit("Network.requestWillBeSent", { requestId: "n1", loaderId: "n1", type: "Document", request: { url: "https://next.test/" } });
  e = await ask(b, { cmd: "page_errors", tab: t });
  check("a new page starts with no errors: the last page's are gone", e.ok.entries.length === 0 && e.ok.dropped === 0, JSON.stringify(e));
  b.emit("Network.responseReceived", { requestId: "n1", response: { url: "https://next.test/", status: 404, statusText: "Not Found" } });
  check("but the new page's own 404 is kept", (await ask(b, { cmd: "page_errors", tab: t })).ok.entries[0]?.status === 404);
  b.emit("Runtime.exceptionThrown", { exceptionDetails: { text: "before blank" } });
  b.emit("Page.frameNavigated", { frame: { url: "about:blank" } });
  check("a tab sent to a blank page keeps nothing of the page it left", (await ask(b, { cmd: "page_errors", tab: t })).ok.entries.length === 0);
  b.emit("Runtime.exceptionThrown", { exceptionDetails: { text: "forbidden page" } });
  await ask(b, { cmd: "revert", tab: t, close: false });
  check("a tab reverted by the daemon keeps nothing the page said", (await ask(b, { cmd: "page_errors", tab: t })).ok.entries.length === 0);
}

// ---- real keys that move the caret, and real typing ----
{
  for (const mac of [false, true]) {
    const b = makeBrowser(mac ? { navigator: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome", platform: "MacIntel" } } : {});
    b.switchOn = true;
    const t = (await ask(b, { cmd: "open_tab", url: "https://k.test/" })).ok.tab;
    b.eventTab = t;
    const keys = () => b.dbgLog.filter((l) => l[0] === "Input.dispatchKeyEvent").map((l) => l[1]);
    let probe = { target: "AXTextField Date", secret: false, submit: "", focused: true, kind: "field", editable: true, select: false, caret: [2, 2] };
    b.pageAnswer = async (c) => (c.cmd === "key_probe" && c.moved ? { ok: { moved: false, target: probe.target } } : { ok: probe });
    const os = mac ? "on a Mac" : "elsewhere";
    let r = await ask(b, { cmd: "trusted_key", tab: t, key: "ArrowLeft" });
    let k = keys();
    check(`${os}: an arrow is a raw key down and up with its code, and the answer says where the caret is`, r.ok?.caret?.join() === "2,2" && k.length === 2 && k[0].type === "rawKeyDown" && k[0].key === "ArrowLeft" && k[0].windowsVirtualKeyCode === 37 && k[0].modifiers === 0 && k[0].text === undefined && k[1].type === "keyUp", JSON.stringify(r) + JSON.stringify(k));
    check(`${os}: ${mac ? "the key carries the editing command a Mac's key bindings give it" : "no editing command is sent"}`, mac ? JSON.stringify(k[0].commands) === '["moveLeft"]' : k[0].commands === undefined, JSON.stringify(k[0]));
    b.dbgLog.length = 0;
    r = await ask(b, { cmd: "trusted_key", tab: t, key: "Home", shift: true });
    k = keys();
    check(`${os}: shift+Home holds shift on the key down and up${mac ? " and selects to the start of the line" : ""}`, r.ok !== undefined && k[0].modifiers === 8 && k[1].modifiers === 8 && (mac ? JSON.stringify(k[0].commands) === '["moveToBeginningOfLineAndModifySelection"]' : k[0].commands === undefined), JSON.stringify(k));
    if (mac) {
      b.dbgLog.length = 0;
      probe = { ...probe, editable: false, target: "body" };
      await ask(b, { cmd: "trusted_key", tab: t, key: "End" });
      check("on a Mac, End outside a text field scrolls the page, as there", JSON.stringify(keys()[0].commands) === '["scrollToEndOfDocument"]', JSON.stringify(keys()));
      b.dbgLog.length = 0;
      probe = { ...probe, editable: true };
      await ask(b, { cmd: "trusted_key", tab: t, key: "Delete" });
      await ask(b, { cmd: "trusted_key", tab: t, key: "Backspace" });
      check("on a Mac, Delete and Backspace carry deleteForward and deleteBackward", JSON.stringify(keys().filter((x) => x.type !== "keyUp").map((x) => x.commands)) === '[["deleteForward"],["deleteBackward"]]', JSON.stringify(keys()));
    }
    b.dbgLog.length = 0;
    for (const key of ["Tab", "Enter", "Backspace", "Delete", "PageUp", "Escape"]) {
      check(`${os}: shift is refused with ${key}, before anything is sent`, (await ask(b, { cmd: "trusted_key", tab: t, key, shift: true, expect_submit: "", expect_kind: "field" })).err === "invalid_input" && keys().length === 0);
    }
    probe = { ...probe, secret: true, caret: undefined };
    check(`${os}: Delete in a password field is refused and sends nothing`, (await ask(b, { cmd: "trusted_key", tab: t, key: "Delete" })).err === "unsupported" && keys().length === 0);
    probe = { ...probe, secret: false, kind: "frame" };
    for (const key of ["ArrowRight", "End", "PageDown", "Delete"]) check(`${os}: ${key} with focus in a frame is refused and sends nothing`, (await ask(b, { cmd: "trusted_key", tab: t, key })).err === "unsupported" && keys().length === 0);
    probe = { ...probe, kind: "field", select: true, editable: false };
    check(`${os}: Up and Down on a select are refused and send nothing (they would change it)`, (await ask(b, { cmd: "trusted_key", tab: t, key: "ArrowDown" })).err === "unsupported" && (await ask(b, { cmd: "trusted_key", tab: t, key: "ArrowUp" })).err === "unsupported" && keys().length === 0);
    for (const [control, key] of [["select", "ArrowLeft"], ["radio", "ArrowRight"], ["radio", "ArrowDown"], ["number", "ArrowUp"], ["date", "ArrowDown"], ["month", "PageUp"], ["range", "Home"], ["slider", "End"], ["spinbutton", "ArrowUp"]]) {
      probe = { ...probe, select: control === "select", control, editable: false };
      check(`${os}: ${key} on a ${control} is refused and sends nothing (it would change its value)`, (await ask(b, { cmd: "trusted_key", tab: t, key })).err === "unsupported" && keys().length === 0);
    }
    probe = { ...probe, select: false, control: "number", editable: true };
    check(`${os}: Left in a number field moves its caret`, (await ask(b, { cmd: "trusted_key", tab: t, key: "ArrowLeft" })).ok !== undefined && keys().length === 2);
    b.dbgLog.length = 0;
    probe = { target: "x-pw", secret: true, submit: "", focused: true, kind: "opaque", field_name: "", editable: false, select: false, control: "" };
    for (const key of ["Delete", "Backspace", "ArrowLeft", "End"]) check(`${os}: ${key} with focus inside a closed shadow root is refused and sends nothing`, (await ask(b, { cmd: "trusted_key", tab: t, key })).err === "unsupported" && keys().length === 0);
    check(`${os}: so is Enter there`, (await ask(b, { cmd: "trusted_key", tab: t, key: "Enter", expect_submit: "", expect_kind: "opaque" })).err === "unsupported" && keys().length === 0);
    check(`${os}: Escape still goes`, (await ask(b, { cmd: "trusted_key", tab: t, key: "Escape" })).ok !== undefined && keys().length === 2);
  }

  // a key that deletes is guarded, and one the guard held back says so
  {
    const b = makeBrowser();
    b.switchOn = true;
    const t = (await ask(b, { cmd: "open_tab", url: "https://k.test/" })).ok.tab;
    b.eventTab = t;
    const asked = [];
    let held = false;
    b.pageAnswer = async (c) => { asked.push(c); return c.cmd === "key_probe" && c.moved ? { ok: { moved: false, target: "AXTextField Name", ...(held ? { held: true } : {}) } } : { ok: { target: "AXTextField Name", secret: false, submit: "", focused: true, kind: "field", editable: true, select: false, control: "", caret: [1, 1] } }; };
    await ask(b, { cmd: "trusted_key", tab: t, key: "Delete" });
    await ask(b, { cmd: "trusted_key", tab: t, key: "ArrowLeft" });
    const probes = asked.filter((c) => c.cmd === "key_probe" && c.mark);
    check("a Delete arms the page agent's guard on the field it judged; an arrow does not", probes[0]?.guard === true && probes[1]?.guard === false, JSON.stringify(probes));
    held = true;
    const r = await ask(b, { cmd: "trusted_key", tab: t, key: "Backspace" });
    check("a key the guard held back (focus moved before it arrived) says so, and no caret is reported", r.ok?.held === true && r.ok.caret === undefined, JSON.stringify(r));
  }

  // real typing
  const b = makeBrowser();
  b.switchOn = true;
  const t = (await ask(b, { cmd: "open_tab", url: "https://k.test/" })).ok.tab;
  b.eventTab = t;
  b.emit("Runtime.executionContextCreated", { context: { id: 5, origin: "chrome-extension://fakeextid", name: "" } }, t);
  const seen = [];
  let field = "";
  let bindOk; // the token the page agent still holds (the field type_probe marked is still focused)
  let same = () => ({ same: true });
  b.pageAnswer = async (c) => {
    seen.push(c);
    if (c.cmd === "real_probe") return c.bind !== undefined && c.bind !== bindOk ? { err: "conflict" } : c.text === "RICH" ? { ok: { real: false } } : c.text === "SECRET" ? { err: "unsupported" } : { ok: { real: true, masked: c.text !== "PLAIN" } };
    if (c.cmd === "real_check") return { ok: same() };
    if (c.cmd === "real_read") return { ok: { before: "", after: field, want: "0115" } };
    return { ok: {} };
  };
  const ins = () => b.dbgLog.filter((l) => l[0] === "Input.dispatchKeyEvent" || l[0] === "Input.insertText").map((l) => [l[0].slice(6), l[1]]);
  b.fieldListeners = ["keydown", "input"];
  // type_probe, then the page agent keeps the field it marked (unless a test says focus moved)
  const probeFor = async (text) => { const r = await ask(b, { cmd: "type_probe", tab: t, text }); bindOk = seen.filter((c) => c.cmd === "real_probe").at(-1)?.token; return r; };
  let r = await probeFor("0115");
  const probed = seen.find((c) => c.cmd === "real_probe");
  check("type_probe marks the focused field with a token and says the field listens for keys", r.ok?.real === true && r.ok.key_driven === true && /^[0-9a-f-]{36}$/.test(probed?.token) && probed.text === "0115"
    && b.dbgLog.some((l) => l[0] === "Runtime.evaluate" && l[1].contextId === 5 && l[1].expression.includes(probed.token)) && b.dbgLog.some((l) => l[0] === "DOMDebugger.getEventListeners" && l[1].objectId === "page-obj-42"), JSON.stringify(r));
  check("the listeners are read on the element as the page's own world sees it, and both handles are let go", b.dbgLog.some((l) => l[0] === "DOM.describeNode" && l[1].objectId === "obj-7") && ["obj-7", "page-obj-42"].every((o) => b.dbgLog.some((l) => l[0] === "Runtime.releaseObject" && l[1].objectId === o)));
  b.fieldListeners = ["input", "change"];
  check("a field with no key listener of its own is not key-driven", (await ask(b, { cmd: "type_probe", tab: t, text: "0115" })).ok?.key_driven === false);
  check("a rich editor is not typed with real keys", JSON.stringify((await ask(b, { cmd: "type_probe", tab: t, text: "RICH" })).ok) === JSON.stringify({ real: false, key_driven: false }));
  check("a field the page agent refuses (a secret) is refused", (await ask(b, { cmd: "type_probe", tab: t, text: "SECRET" })).err === "unsupported");
  b.dbgLog.length = 0;
  const listenersRead = () => b.dbgLog.filter((l) => l[0] === "DOMDebugger.getEventListeners").length;
  b.fieldListeners = ["keydown"];
  check("a field that listens for keys but does not look like a mask is not key-driven, and its listeners are not even read (it gets the synthetic insert first)", (await probeFor("PLAIN")).ok?.key_driven === false && listenersRead() === 0);
  await probeFor("0115");
  b.dbgLog.length = 0; seen.length = 0;
  r = await ask(b, { cmd: "trusted_type", tab: t, text: "0115", first: true, all: "0115", expect_url: "https://k.test/" });
  let sent = ins();
  check("each character is a key down with its text and a key up, as a US keyboard types it", r.ok?.typed === 4 && sent.length === 8 && sent[0][1].type === "keyDown" && sent[0][1].key === "0" && sent[0][1].code === "Digit0" && sent[0][1].windowsVirtualKeyCode === 48 && sent[0][1].text === "0" && sent[1][1].type === "keyUp" && sent[1][1].text === undefined, JSON.stringify(sent));
  check("the field is judged once more, bound to the element type_probe marked, and focus is checked before every key", seen[0].cmd === "real_probe" && seen[0].text === "0115" && seen[0].bind === bindOk && typeof bindOk === "string" && seen[0].token === undefined && seen.filter((c) => c.cmd === "real_check").length === 4 && seen.at(-1).cmd === "real_read", JSON.stringify(seen.map((c) => c.cmd)));
  field = "01/15";
  r = await ask(b, { cmd: "trusted_type", tab: t, text: "x", expect_url: "https://k.test/" });
  check("a later piece does not judge the field again, and the read-back comes with the answer", !seen.slice(-3).some((c) => c.cmd === "real_probe") && r.ok?.after === "01/15" && r.ok.want === "0115", JSON.stringify(r));
  await probeFor("A_é\n");
  b.dbgLog.length = 0;
  await ask(b, { cmd: "trusted_type", tab: t, text: "A_é\n", first: true, all: "A_é\n" });
  sent = ins();
  check("an upper-case letter and a shifted symbol hold shift; another character and a line break go in as text, never an Enter key",
    sent[0][1].key === "A" && sent[0][1].code === "KeyA" && sent[0][1].modifiers === 8 && sent[2][1].key === "_" && sent[2][1].code === "Minus" && sent[2][1].modifiers === 8
    && sent[4][0] === "insertText" && sent[4][1].text === "é" && sent[5][0] === "insertText" && sent[5][1].text === "\n" && !sent.some((x) => x[1].key === "Enter"), JSON.stringify(sent));
  await probeFor("0115");
  b.dbgLog.length = 0;
  let n = 0;
  same = () => (++n > 2 ? { same: false, why: "moved" } : { same: true });
  r = await ask(b, { cmd: "trusted_type", tab: t, text: "0115", first: true, all: "0115" });
  check("when focus leaves the field typing stops there: the rest goes nowhere", r.ok?.typed === 2 && r.ok.stopped === "moved" && ins().length === 4, JSON.stringify(r));
  // the guard held the third key back (focus moved between the check and the key): it is not counted as typed
  await probeFor("0115");
  b.dbgLog.length = 0;
  n = 0;
  same = () => (++n > 3 ? { same: false, why: "moved", held: true } : { same: true });
  r = await ask(b, { cmd: "trusted_type", tab: t, text: "0115", first: true, all: "0115" });
  check("a key the page agent's guard held back is not counted: typed says what went in", r.ok?.typed === 2 && r.ok.stopped === "moved" && ins().length === 6, JSON.stringify(r));
  same = () => ({ same: true });
  // and the last key held back is said by the read-back
  const readHeld = b.pageAnswer;
  b.pageAnswer = async (c) => (c.cmd === "real_read" ? { ok: { before: "", after: "011", want: "0115", held: true } } : readHeld(c));
  await probeFor("0115");
  r = await ask(b, { cmd: "trusted_type", tab: t, text: "0115", first: true, all: "0115" });
  check("a last key held back is not counted, and typing says it stopped because focus moved", r.ok?.typed === 3 && r.ok.stopped === "moved" && r.ok.held === undefined && r.ok.after === "011", JSON.stringify(r));
  b.pageAnswer = readHeld;
  // the field typed into is the one type_probe judged, for the text it judged
  b.dbgLog.length = 0;
  check("real typing with no type_probe before it is refused before any key", (await ask(b, { cmd: "trusted_type", tab: t, text: "x", first: true, all: "x" })).err === "conflict" && ins().length === 0);
  await probeFor("0115");
  check("real typing of a text other than the one judged is refused before any key", (await ask(b, { cmd: "trusted_type", tab: t, text: "9", first: true, all: "9999" })).err === "conflict" && ins().length === 0);
  check("and the judgement is used up: a second try is refused too", (await ask(b, { cmd: "trusted_type", tab: t, text: "0", first: true, all: "0115" })).err === "conflict" && ins().length === 0);
  await probeFor("0115");
  bindOk = "another field";
  check("when focus moved off the judged field since the probe, nothing is typed", (await ask(b, { cmd: "trusted_type", tab: t, text: "0115", first: true, all: "0115" })).err === "conflict" && ins().length === 0);
  b.dbgLog.length = 0;
  check("a field the page agent will not take is refused before any key", (await probeFor("SECRET")).err === "unsupported" && (await ask(b, { cmd: "trusted_type", tab: t, text: "x", first: true, all: "SECRET" })).err === "conflict" && ins().length === 0);
  check("a piece that is empty, too long, or a first piece without the whole text is refused", (await ask(b, { cmd: "trusted_type", tab: t, text: "" })).err === "invalid_input" && (await ask(b, { cmd: "trusted_type", tab: t, text: "x".repeat(65) })).err === "invalid_input" && (await ask(b, { cmd: "trusted_type", tab: t, text: "x", first: true })).err === "invalid_input" && ins().length === 0);
  check("the person's own tab is never typed into", (await ask(b, { cmd: "trusted_type", tab: b.add({ url: "https://mine.test/" }), text: "x", first: true, all: "x" })).err === "not_found" && ins().length === 0);
  await probeFor("01");
  b.keyOpensDialog = true;
  r = await ask(b, { cmd: "trusted_type", tab: t, text: "01", first: true, all: "01" });
  check("a key whose handler opens a dialog stops typing and says so", r.ok?.dialog === true && r.ok.stopped === "dialog" && r.ok.typed === 1, JSON.stringify(r));
  check("and nothing more is typed while it is open", (await ask(b, { cmd: "trusted_type", tab: t, text: "1" })).err === "conflict");
  b.keyOpensDialog = false;
}

// ---- the second security review: refused keys stand the guard down, Up/Down in a one-line box, a date's Backspace ----
{
  const b = makeBrowser();
  b.switchOn = true;
  const t = (await ask(b, { cmd: "open_tab", url: "https://k.test/" })).ok.tab;
  b.eventTab = t;
  const asked = [];
  let probe = { target: "AXTextField Name", secret: false, submit: "", focused: true, kind: "field", editable: true, select: false, control: "", single_line: true, caret: [1, 1], guard: 7 };
  let after = { moved: false, target: "AXTextField Name" };
  b.pageAnswer = async (c) => { asked.push(c); return c.cmd === "key_probe" && c.moved ? { ok: after } : c.cmd === "key_probe" ? { ok: probe } : { ok: {} }; };
  const keys = () => b.dbgLog.filter((l) => l[0] === "Input.dispatchKeyEvent");
  const offs = () => asked.filter((c) => c.cmd === "guard_off").length;
  for (const key of ["ArrowUp", "ArrowDown"]) {
    check(`a real ${key} in a one-line text box is refused and sends nothing (it could pick an autofill suggestion)`, (await ask(b, { cmd: "trusted_key", tab: t, key })).err === "unsupported" && keys().length === 0);
    check(`and so is shift+${key} there`, (await ask(b, { cmd: "trusted_key", tab: t, key, shift: true })).err === "unsupported" && keys().length === 0);
  }
  for (const key of ["ArrowLeft", "ArrowRight", "Home", "End"]) check(`${key} still moves the caret in a one-line text box`, (await ask(b, { cmd: "trusted_key", tab: t, key })).ok !== undefined);
  probe = { ...probe, single_line: false, kind: "multiline" };
  const before = keys().length;
  check("Down in a text area is a real key", (await ask(b, { cmd: "trusted_key", tab: t, key: "ArrowDown" })).ok !== undefined && keys().length === before + 2);
  b.dbgLog.length = 0;
  for (const control of ["date", "time", "datetime-local", "month", "week"]) {
    probe = { ...probe, single_line: true, kind: "field", control };
    for (const key of ["Backspace", "Delete"]) check(`${key} on a ${control} input is refused (it clears part of its value) and the guard it armed stands down`, (await ask(b, { cmd: "trusted_key", tab: t, key })).err === "unsupported" && keys().length === 0 && offs() > 0);
  }
  probe = { ...probe, control: "number" };
  check("Backspace in a number field still deletes", (await ask(b, { cmd: "trusted_key", tab: t, key: "Backspace" })).ok !== undefined);
  // every refusal after a guard was armed stands it down; a key that is never armed does not ask
  asked.length = 0;
  probe = { ...probe, control: "", secret: true };
  check("a Delete refused in a password field stands its guard down", (await ask(b, { cmd: "trusted_key", tab: t, key: "Delete" })).err === "unsupported" && offs() === 1 && asked.find((c) => c.cmd === "key_probe")?.guard === true);
  probe = { ...probe, secret: false, kind: "frame" };
  check("so does one refused in a frame", (await ask(b, { cmd: "trusted_key", tab: t, key: "Backspace" })).err === "unsupported" && offs() === 2);
  probe = { ...probe, kind: "field" };
  b.keyFails = true;
  check("and one the browser would not send", (await ask(b, { cmd: "trusted_key", tab: t, key: "Delete" })).err === "unavailable" && offs() === 3);
  b.keyFails = false;
  probe = { ...probe, kind: "frame" };
  await ask(b, { cmd: "trusted_key", tab: t, key: "ArrowLeft" });
  check("an arrow refused in a frame armed nothing, so it stands nothing down", offs() === 3);
  // a probe that armed no guard (nothing focused, a closed shadow root: the page agent answers early) has nothing to stand down,
  // and a stand-down with no name would take down whichever guard is armed by then
  for (const kind of ["none", "opaque"]) {
    const { guard: _g, ...bare } = probe;
    probe = { ...bare, kind, focused: kind !== "none", secret: kind === "opaque", editable: false };
    const before = offs();
    check(`a Delete refused where the page agent armed no guard (${kind}) stands nothing down`, (await ask(b, { cmd: "trusted_key", tab: t, key: "Delete" })).err !== undefined && offs() === before, JSON.stringify(asked.filter((c) => c.cmd === "guard_off")));
  }
  probe = { ...probe, guard: 7, kind: "field", focused: true, secret: false, editable: true };
  asked.length = 0;
  b.keyFails = true;
  await ask(b, { cmd: "trusted_key", tab: t, key: "Delete" });
  b.keyFails = false;
  check("a Delete the page agent armed a guard for, and could not send, stands it down by its name", asked.filter((c) => c.cmd === "guard_off").length === 1 && asked.find((c) => c.cmd === "guard_off").guard === 7, JSON.stringify(asked.filter((c) => c.cmd === "guard_off")));
  // a key a page listener kept from the guard says so
  probe = { ...probe, kind: "field" };
  after = { moved: false, target: "AXTextField Name", unguarded: true };
  const r = await ask(b, { cmd: "trusted_key", tab: t, key: "Backspace" });
  check("a Backspace the guard never saw is unguarded, with no caret", r.ok?.unguarded === true && r.ok.caret === undefined, JSON.stringify(r));
}

// real typing: a slow page, a guard that never saw a key, a key held back because the field became a secret
{
  const b = makeBrowser();
  b.switchOn = true;
  const t = (await ask(b, { cmd: "open_tab", url: "https://k.test/" })).ok.tab;
  b.eventTab = t;
  b.emit("Runtime.executionContextCreated", { context: { id: 5, origin: "chrome-extension://fakeextid", name: "" } }, t);
  let check_ = () => ({ same: true });
  let read = () => ({ before: "", after: "x", want: "x" });
  let token;
  b.pageAnswer = async (c) => {
    if (c.cmd === "real_probe") { if (c.token) token = c.token; return c.bind !== undefined && c.bind !== token ? { err: "conflict" } : { ok: { real: true, masked: false } }; }
    if (c.cmd === "real_check") return { ok: check_() };
    if (c.cmd === "real_read") return { ok: read() };
    return { ok: {} };
  };
  const ins = () => b.dbgLog.filter((l) => l[0] === "Input.dispatchKeyEvent" && l[1].type === "keyDown").length;
  const text = "1234567890".repeat(3) + "12";
  // a page whose keydown handler is slow: the extension stops at its deadline (5 s; a 50th of that here) and says how far it got
  await ask(b, { cmd: "type_probe", tab: t, text });
  b.keyDelayMs = 12; // each key down and up: 24 ms a character here, 1.2 s at full speed
  read = () => ({ before: "", after: text.slice(0, ins()), want: text });
  const started = Date.now();
  let r = await ask(b, { cmd: "trusted_type", tab: t, text, first: true, all: text });
  const took = Date.now() - started;
  const sentThen = ins();
  await new Promise((res) => setTimeout(res, 300));
  check("a slow page: typing stops at the deadline and says so, with how many went in", r.ok?.stopped === "slow" && r.ok.typed > 0 && r.ok.typed < text.length && r.ok.typed === sentThen && r.ok.after === text.slice(0, sentThen), JSON.stringify(r));
  check("it answers soon after the deadline, not after every key", took < 600, String(took)); // a full run is ~770 ms; the bound sits far above the 100 ms deadline, for a slow runner
  check("and nothing more is typed after the answer", ins() === sentThen, `${ins()} vs ${sentThen}`);
  b.keyDelayMs = 0;
  b.dbgLog.length = 0;
  await ask(b, { cmd: "type_probe", tab: t, text: "abc" });
  r = await ask(b, { cmd: "trusted_type", tab: t, text: "abc", first: true, all: "abc" });
  check("a quick page is typed in full, with no stop", r.ok?.typed === 3 && r.ok.stopped === undefined, JSON.stringify(r));
  // a key the guard never saw stops typing; it was sent, so it is counted
  let n = 0;
  check_ = () => (++n > 2 ? { same: false, why: "unguarded" } : { same: true });
  await ask(b, { cmd: "type_probe", tab: t, text: "abcd" });
  r = await ask(b, { cmd: "trusted_type", tab: t, text: "abcd", first: true, all: "abcd" });
  check("a key the guard never saw stops typing as unguarded", r.ok?.typed === 2 && r.ok.stopped === "unguarded", JSON.stringify(r));
  check_ = () => ({ same: true });
  read = () => ({ before: "", after: "abc", want: "abcd", unguarded: true });
  await ask(b, { cmd: "type_probe", tab: t, text: "abcd" });
  r = await ask(b, { cmd: "trusted_type", tab: t, text: "abcd", first: true, all: "abcd" });
  check("a last key the guard never saw is said by the read-back, and the page agent's flags are not passed on", r.ok?.typed === 4 && r.ok.stopped === "unguarded" && r.ok.unguarded === undefined && r.ok.after === "abc", JSON.stringify(r));
  read = () => ({ before: "", after: "abc", want: "abcd", held: true, why: "refused" });
  await ask(b, { cmd: "type_probe", tab: t, text: "abcd" });
  r = await ask(b, { cmd: "trusted_type", tab: t, text: "abcd", first: true, all: "abcd" });
  check("a last key held back because the field became a secret is not counted, and says refused", r.ok?.typed === 3 && r.ok.stopped === "refused" && r.ok.why === undefined && r.ok.held === undefined, JSON.stringify(r));
  // a judgement made with the debugger does not outlive it
  read = () => ({ before: "", after: "x", want: "x" });
  await ask(b, { cmd: "type_probe", tab: t, text: "x" });
  b.attached.delete(t);
  b.detachListeners.forEach((f) => f({ tabId: t }, "target_closed"));
  check("the debugger let go (the person closed its bar): the field type_probe judged is forgotten", (await ask(b, { cmd: "trusted_type", tab: t, text: "x", first: true, all: "x" })).err === "conflict");
}

// ---- the third security review: the deadline, what wins when typing stops for more than one reason, guards stood down ----
{
  const b = makeBrowser();
  b.switchOn = true;
  const t = (await ask(b, { cmd: "open_tab", url: "https://k.test/" })).ok.tab;
  b.eventTab = t;
  b.emit("Runtime.executionContextCreated", { context: { id: 5, origin: "chrome-extension://fakeextid", name: "" } }, t);
  const asked = [];
  let check_ = () => ({ same: true, guard: 9 });
  let read = () => ({ before: "", after: "x", want: "x" });
  let probeDelay = 0, checkDelay = 0; // real milliseconds; the deadline is 5 s / 50 = 100 ms here
  let token;
  const realWait = (ms) => new Promise((res) => b.realTimeout(res, ms));
  b.pageAnswer = async (c) => {
    asked.push(c);
    if (c.cmd === "real_probe") { if (probeDelay) await realWait(probeDelay); if (c.token) token = c.token; return c.bind !== undefined && c.bind !== token ? { err: "conflict" } : { ok: { real: true, masked: false } }; }
    if (c.cmd === "real_check") { if (checkDelay) await realWait(checkDelay); return { ok: check_() }; }
    if (c.cmd === "real_read") return { ok: read() };
    return { ok: {} };
  };
  const downs = () => b.dbgLog.filter((l) => l[0] === "Input.dispatchKeyEvent" && l[1].type === "keyDown").length;
  const ups = () => b.dbgLog.filter((l) => l[0] === "Input.dispatchKeyEvent" && l[1].type === "keyUp").length;
  const typeAll = async (text) => { await ask(b, { cmd: "type_probe", tab: t, text }); b.dbgLog.length = 0; asked.length = 0; return ask(b, { cmd: "trusted_type", tab: t, text, first: true, all: text }); };
  // (a) a slow page whose last key the guard held back, or never saw: that is what typing says, not "slow"
  b.keyDelayMs = 12;
  const text = "1234567890".repeat(3);
  read = () => ({ before: "", after: "123", want: text, held: true, why: "refused" });
  let r = await typeAll(text);
  check("slow, and the last key held back because the field became a secret: stopped says refused, the key is not counted, and held back is said", r.ok?.stopped === "refused" && r.ok.held_back === true && r.ok.typed === downs() - 1, JSON.stringify(r));
  read = () => ({ before: "", after: "123", want: text, unguarded: true });
  r = await typeAll(text);
  check("slow, and the last key never seen by the guard: stopped says unguarded", r.ok?.stopped === "unguarded" && r.ok.unguarded === undefined, JSON.stringify(r));
  read = () => ({ before: "", after: "123", want: text });
  r = await typeAll(text);
  check("slow, with nothing else to say: stopped says slow", r.ok?.stopped === "slow", JSON.stringify(r));
  b.keyDelayMs = 0;
  // (a) a check that says unguarded wins over one that says the field went away
  check_ = () => ({ same: false, why: "gone", unguarded: true });
  r = await typeAll("ab");
  check("a key the guard never saw, with the field gone since: stopped says unguarded", r.ok?.stopped === "unguarded" && downs() === 0, JSON.stringify(r));
  check_ = () => ({ same: true, guard: 9 });
  // (b) (c) a check that answers after the deadline: no key is started after it, and the read-back is told the check was lost
  checkDelay = 900; // far past the 100 ms deadline: the answer must come well before the check does, however slow the runner
  const started = Date.now();
  r = await typeAll("abc");
  const took = Date.now() - started;
  await realWait(900); // the late check answers meanwhile
  const lostRead = asked.find((c) => c.cmd === "real_read");
  const lostCheck = asked.filter((c) => c.cmd === "real_check")[0];
  check("a check that answers after the deadline: no key is sent at all, and typing stops as slow", r.ok?.stopped === "slow" && r.ok.typed === 0 && downs() === 0, JSON.stringify(r));
  check("it answers at the deadline, not when the check comes back", took >= 80 && took < 600, String(took)); // at the deadline: not early, and not when the 900 ms check returns
  check("and the read-back is told which check was lost, so it says what that check found", lostRead?.last === "lost" && lostRead.n === lostCheck?.n && typeof lostCheck?.n === "number", JSON.stringify([lostRead, lostCheck]));
  checkDelay = 0;
  // (c) a key down whose answer comes after the deadline: its key up is still sent, and no other key is started
  b.keyDelayMs = 900;
  const started2 = Date.now();
  r = await typeAll("abc");
  const took2 = Date.now() - started2;
  await realWait(1000);
  check("it answers at the deadline, not when the key down is answered", took2 >= 80 && took2 < 600, String(took2));
  check("a key down still on its way at the deadline: typing stops as slow, and the key is counted (it was sent)", r.ok?.stopped === "slow" && r.ok.typed === 1, JSON.stringify(r));
  check("its key up is always sent, and no second key is started", downs() === 1 && ups() === 1, `${downs()} downs, ${ups()} ups`);
  b.keyDelayMs = 0;
  // (d) the first piece's probe counts toward the deadline
  probeDelay = 900;
  await ask(b, { cmd: "type_probe", tab: t, text: "abc" });
  b.dbgLog.length = 0;
  r = await ask(b, { cmd: "trusted_type", tab: t, text: "abc", first: true, all: "abc" });
  check("a probe that answers after the deadline: nothing is typed, and the browser is said not to have answered", r.err === "unavailable" && downs() === 0, JSON.stringify(r));
  probeDelay = 0;
  check_ = () => ({ same: true, guard: 9 });
  // a dialog: the guard the last check armed is stood down
  b.keyOpensDialog = true;
  r = await typeAll("ab");
  await realWait(20);
  check("a key that opens a dialog: typing stops, and the guard is stood down (when the page runs again)", r.ok?.dialog === true && asked.some((c) => c.cmd === "guard_off"), JSON.stringify(asked.map((c) => c.cmd)));
  check("and it is stood down by its name, never with none (that could take down a guard armed since)", asked.filter((c) => c.cmd === "guard_off").every((c) => c.guard === 9 && c.check === undefined), JSON.stringify(asked.filter((c) => c.cmd === "guard_off")));
  b.emit("Page.javascriptDialogClosed", {}, t);
  b.releaseKey?.();
  b.keyOpensDialog = false;
  await realWait(20);
  // a dialog that opens while a check is being answered: the check may have armed a guard all the same (it ran, and the dialog
  // is what it answered "conflict" for), and the one the key before it armed is still there: both are stood down, by name
  {
    const real = b.pageAnswer;
    let n2;
    b.pageAnswer = async (c) => {
      if (c.cmd === "real_check" && asked.filter((x) => x.cmd === "real_check").length >= 1) { asked.push(c); n2 = c.n; b.emit("Page.javascriptDialogOpening", { type: "alert", message: "x" }, t); return new Promise(() => {}); }
      return real(c);
    };
    r = await typeAll("ab");
    await realWait(20);
    const offs = asked.filter((c) => c.cmd === "guard_off");
    check("a dialog that opens during a check stops typing and says so", r.ok?.dialog === true && r.ok.stopped === "dialog" && r.ok.typed === 1, JSON.stringify(r));
    check("and stands down the guard the key before it armed, and any the check itself armed (by its number)", offs.length === 1 && offs[0].guard === 9 && offs[0].check === n2 && typeof n2 === "number", JSON.stringify(offs));
    check("no read-back is sent behind the dialog", !asked.some((c) => c.cmd === "real_read"), JSON.stringify(asked.map((c) => c.cmd)));
    b.emit("Page.javascriptDialogClosed", {}, t);
    b.pageAnswer = real;
    await realWait(20);
  }
  // a dialog that opens after the last key, before the read-back is sent: nothing is read, and the guard is stood down
  {
    const orig = b.ctx.setTimeout;
    let opened = false;
    b.ctx.setTimeout = (f, ms, ...a) => { if (ms === 50 && !opened) { opened = true; b.emit("Page.javascriptDialogOpening", { type: "alert", message: "x" }, t); } return orig(f, ms, ...a); };
    r = await typeAll("a");
    b.ctx.setTimeout = orig;
    await realWait(20);
    const offs = asked.filter((c) => c.cmd === "guard_off");
    check("a dialog that opens before the read-back is sent: the answer says so, and no read-back is sent", opened && r.ok?.dialog === true && !asked.some((c) => c.cmd === "real_read"), JSON.stringify([r, asked.map((c) => c.cmd)]));
    check("and the guard is stood down by its name", offs.length === 1 && offs[0].guard === 9, JSON.stringify(offs));
    b.emit("Page.javascriptDialogClosed", {}, t);
    await realWait(20);
  }
  // a read-back that was sent stands the guard down itself: nothing else is sent
  r = await typeAll("ab");
  check("a read-back that went out is the only stand-down", r.ok?.typed === 2 && asked.at(-1).cmd === "real_read" && !asked.some((c) => c.cmd === "guard_off"), JSON.stringify(asked.map((c) => c.cmd)));
  // a check that answers after the read-back said it was lost (the messages reached the page out of order) arms nothing
  {
    const page = { abandoned: undefined, armed: null, seq: 100 };
    const real = b.pageAnswer;
    b.pageAnswer = async (c) => {
      if (c.cmd === "real_check") {
        asked.push(c);
        if (checkDelay) await realWait(checkDelay); // the message reaches the page late
        if (page.abandoned !== undefined && c.n <= page.abandoned) return { ok: { same: false, why: "slow" } };
        page.armed = ++page.seq;
        return { ok: { same: true, guard: page.armed } };
      }
      if (c.cmd === "real_read") { asked.push(c); if (c.last === "lost") page.abandoned = c.n; page.armed = null; return { ok: { before: "", after: "", want: "abc" } }; }
      return real(c);
    };
    checkDelay = 900;
    r = await typeAll("abc");
    check("the check that did not answer in time: typing stops as slow, and the read-back names it as lost", r.ok?.stopped === "slow" && asked.find((c) => c.cmd === "real_read")?.last === "lost", JSON.stringify(r));
    await realWait(1000); // the late check reaches the page
    check("when it gets there it arms no guard (it would sit over the person's keys for two seconds)", page.armed === null && page.abandoned === asked.find((c) => c.cmd === "real_read").n, JSON.stringify(page));
    checkDelay = 0;
    b.pageAnswer = real;
  }
  // a tab that is closed forgets the field type_probe judged in it
  await ask(b, { cmd: "type_probe", tab: t, text: "x" });
  const bound = () => vm.runInContext(`typeBinds.has(${t})`, b.ctx);
  const was = bound();
  b.tabGone.forEach((f) => f(t));
  check("a closed tab's judged field is forgotten", was === true && bound() === false);
}

// trustedKey: every way out stands the guard down; a key held back because its field became a secret says so
{
  const b = makeBrowser();
  b.switchOn = true;
  const t = (await ask(b, { cmd: "open_tab", url: "https://k.test/" })).ok.tab;
  b.eventTab = t;
  const asked = [];
  let after = () => ({ moved: false, target: "AXTextField Name" });
  let probeAnswer = () => ({ ok: { target: "AXTextField Name", secret: false, submit: "", focused: true, kind: "field", editable: true, select: false, control: "", guard: 41 } });
  b.pageAnswer = async (c) => { asked.push(c); return c.cmd === "key_probe" && c.moved ? after() : c.cmd === "key_probe" ? probeAnswer() : { ok: {} }; };
  const offs = () => asked.filter((c) => c.cmd === "guard_off");
  after = () => ({ ok: { moved: false, target: "AXTextField Name", held: true, why: "refused" } });
  let r = await ask(b, { cmd: "trusted_key", tab: t, key: "Backspace" });
  check("a Backspace held back because its field became a secret says why", r.ok?.held === true && r.ok.why === "refused", JSON.stringify(r));
  check("a guard read back by the page agent is not stood down again", offs().length === 0);
  // the answer after the key never comes (the page agent is gone): the guard is stood down, by its name
  after = () => ({ err: "not_found" });
  asked.length = 0;
  await ask(b, { cmd: "trusted_key", tab: t, key: "Delete" });
  check("a Delete whose read-back failed stands its guard down, by name", offs().length === 1 && offs()[0].guard === 41, JSON.stringify(offs()));
  // a dialog opens while the key is pressed
  after = () => ({ ok: { moved: false, target: "AXTextField Name" } });
  asked.length = 0;
  b.keyOpensDialog = true;
  r = await ask(b, { cmd: "trusted_key", tab: t, key: "Backspace" });
  await sleep(10);
  check("a Backspace that opened a dialog stands its guard down too (it runs when the page does)", r.ok?.dialog === true && offs().length === 1 && offs()[0].guard === 41, JSON.stringify([r, offs()]));
  b.emit("Page.javascriptDialogClosed", {}, t);
  b.releaseKey?.();
  b.keyOpensDialog = false;
  await sleep(10);
  // the probe itself meets a dialog
  asked.length = 0;
  probeAnswer = () => { b.emit("Page.javascriptDialogOpening", { type: "alert", message: "x" }, t); return new Promise(() => {}); };
  r = await ask(b, { cmd: "trusted_key", tab: t, key: "Delete" });
  await sleep(10);
  check("a probe that met a dialog stands down whatever guard it may have armed", r.err === "conflict" && offs().length === 1, JSON.stringify([r, offs()]));
  b.emit("Page.javascriptDialogClosed", {}, t);
}

// type_probe never hangs: reading a field's listeners waits on the page, which a dialog stops
{
  const b = makeBrowser();
  b.switchOn = true;
  const t = (await ask(b, { cmd: "open_tab", url: "https://k.test/" })).ok.tab;
  b.eventTab = t;
  b.emit("Runtime.executionContextCreated", { context: { id: 5, origin: "chrome-extension://fakeextid", name: "" } }, t);
  b.pageAnswer = async (c) => (c.cmd === "real_probe" ? { ok: { real: true, masked: true } } : { ok: {} });
  b.listenersHang = true;
  b.listenersOpenDialog = true;
  check("a dialog that opens while the listeners are read answers conflict", (await ask(b, { cmd: "type_probe", tab: t, text: "0115" })).err === "conflict");
  check("and real typing is not allowed on that probe", (await ask(b, { cmd: "trusted_type", tab: t, text: "0115", first: true, all: "0115" })).err === "conflict");
  b.emit("Page.javascriptDialogClosed", {}, t);
  b.listenersOpenDialog = false;
  check("listeners that never answer are given up on: unavailable (the synthetic insert then), not a hang", (await ask(b, { cmd: "type_probe", tab: t, text: "0115" })).err === "unavailable");
}

{
  const b = makeBrowser();
  const t = (await ask(b, { cmd: "open_tab", url: "https://k.test/" })).ok.tab;
  for (const cmd of ["type_probe", "trusted_type"]) check(`${cmd} with the switch off is permission_denied and attaches nothing`, (await ask(b, { cmd, tab: t, text: "x", first: true, all: "x" })).err === "permission_denied" && b.attached.size === 0);
}

// ---- credentials: the person types, the daemon never sees ----
{
  const b = makeBrowser();
  const url = "https://bank.test/login";
  const tab = b.add({ url, title: "Sign in", active: false });
  await ask(b, { cmd: "select", tab, show: false }); // the daemon took the tab over first (audit B14: the extension refuses a credential request on any other)
  const SECRET = "hunter2-s3cret";
  let described = 0, filledWith = null, fillReply = null;
  b.pageAnswer = async (c) => {
    if (c.cmd === "cred_describe") { described++; return c.els.includes("9") ? { err: "unsupported" } : { ok: { fields: c.els.map((el, i) => ({ el, token: "tok" + el, type: i === 1 ? "password" : "text", secret: i === 1 || el === "8", label: i === 1 ? "Sign-in password" : "Sign-in name\u202e\u3164" })) } }; }
    if (c.cmd === "cred_fill") { filledWith = c.entries; return fillReply ?? { ok: { filled: c.entries.map((e) => e.token), gone: [], empty: [], rejected: [] } }; }
    return { ok: {} };
  };
  const prompt = () => b.log.windows.filter((w) => w.url?.includes("prompt.html")).at(-1);
  const send = (m, sender) => new Promise((res) => { let answered = false; const respond = (v) => { answered = true; res(v); }; for (const f of b.runtimeListeners) f(m, sender, respond); setTimeout(() => { if (!answered) res("no answer"); }, 20); });
  const page = (w) => ({ id: "fakeextid", tab: { id: 999, windowId: w.id }, url: w.url }); // the prompt page is in a window, so it has a tab
  const idOf = (w) => w.url.split("#")[1];
  const status = (ticket) => ask(b, { cmd: "credentials_status", ticket });
  // start a request: it answers at once with a ticket, and the window is open
  const open = async (extra = {}) => {
    await ask(b, { cmd: "select", tab, show: false }); // the daemon holds the tab (a closed or released one is taken over again)
    const before = b.log.windows.length;
    const started = await ask(b, { cmd: "credentials", tab, els: ["3", "5"], kinds: ["username"], reason: "to sign you in", timeout_ms: 60000, expect_url: url, ...extra });
    for (let i = 0; i < 100 && b.log.windows.length === before && !started.err; i++) await sleep(5);
    return { started, ticket: started.ok?.ticket, w: prompt() };
  };
  const settled = async (ticket) => { for (let i = 0; i < 100; i++) { const r = await status(ticket); if (r.err || r.ok.outcome !== "pending") return r; await sleep(5); } return { err: "never settled" }; };

  let { started, ticket, w } = await open();
  check("a request answers at once with a ticket and the origin, before the person has done anything", /^[0-9a-f-]{36}$/.test(ticket ?? "") && started.ok.origin === "https://bank.test" && JSON.stringify(started).indexOf(SECRET) < 0, JSON.stringify(started));
  check("the person gets a window of their own, in front, for the extension's own page, under an id nobody could guess", w?.focused === true && /^chrome-extension:\/\/fakeextid\/prompt\.html#[0-9a-f-]{36}$/.test(w.url) && idOf(w) !== ticket, JSON.stringify(w));
  check("until they answer, the status is pending, and says no more", JSON.stringify((await status(ticket)).ok) === JSON.stringify({ outcome: "pending" }));
  const spec = await send({ type: "deskhand-prompt-init", id: idOf(w) }, page(w));
  check("it shows the origin the browser reports for the tab, the reason, and each field's kind and label (no format characters)", spec?.origin === "https://bank.test" && spec.secure === true && spec.reason === "to sign you in" && JSON.stringify(spec.fields.map((f) => [f.el, f.kind, f.label])) === JSON.stringify([["3", "username", "Sign-in name"], ["5", "password", "Sign-in password"]]), JSON.stringify(spec));
  check("the page agent's tokens are not shown to the prompt page", !JSON.stringify(spec).includes("tok3"));
  check("a page's own script (a content script: its sender.url is the web page) cannot read the request or answer it", (await send({ type: "deskhand-prompt-init", id: idOf(w) }, { id: "fakeextid", tab: { id: tab }, url })) === "no answer" && (await send({ type: "deskhand-prompt-init", id: "1" }, { id: "other", url: w.url })) === "no answer");
  check("nor can another extension page, or this window's page under another request's id", (await send({ type: "deskhand-prompt-init", id: idOf(w) }, { id: "fakeextid", tab: { id: 999 }, url: "chrome-extension://fakeextid/prompt.html#other" })) === "no answer");
  check("nor the same page from another window", (await send({ type: "deskhand-prompt-init", id: idOf(w) }, { id: "fakeextid", tab: { id: 999, windowId: w.id + 1 }, url: w.url })) === "no answer");
  await send({ type: "deskhand-prompt-answer", id: idOf(w), approved: true, values: { 3: "ada" } }, { id: "fakeextid", tab: { id: tab }, url });
  await sleep(30);
  check("and a forged answer did not settle it", (await status(ticket)).ok?.outcome === "pending" && filledWith === null);
  await send({ type: "deskhand-prompt-answer", id: idOf(w), approved: true, values: { 3: "ada", 5: SECRET, 7: "not a field I asked for" } }, page(w));
  let r = await settled(ticket);
  check("what was typed goes to the page's fields and the daemon hears only which were filled", r.ok?.outcome === "filled" && r.ok.origin === "https://bank.test" && JSON.stringify(r.ok.filled) === JSON.stringify(["3", "5"]) && !JSON.stringify(r).includes(SECRET) && !JSON.stringify(r).includes("ada"), JSON.stringify(r));
  check("each value went to the page agent under the token of the field it was shown for, and nothing was asked of a field the agent did not name", JSON.stringify(filledWith) === JSON.stringify([{ token: "tok3", value: "ada" }, { token: "tok5", value: SECRET }]), JSON.stringify(filledWith));
  check("the window is closed once it is answered, and a value is in no message sent to the daemon", b.log.windowsRemoved.includes(w.id) && !JSON.stringify(b.sent).includes(SECRET));
  check("asking again gives the same outcome (a lost reply is not a lost answer), until the request is ended", JSON.stringify((await status(ticket)).ok?.filled) === JSON.stringify(["3", "5"]) && (await status(ticket)).ok?.outcome === "filled");
  await ask(b, { cmd: "credentials_cancel", ticket });
  check("ending it forgets the outcome", (await status(ticket)).err === "not_found");
  check("an answered request is gone: it cannot be answered or read again", (await send({ type: "deskhand-prompt-init", id: idOf(w) }, page(w))) === "no answer");
  check("a ticket nobody was given is not found", (await status("no-such-ticket")).err === "not_found");

  filledWith = null;
  ({ ticket, w } = await open());
  await send({ type: "deskhand-prompt-answer", id: idOf(w), approved: false }, page(w));
  r = await settled(ticket);
  check("cancel fills nothing", r.ok?.outcome === "cancelled" && filledWith === null, JSON.stringify(r));

  ({ ticket, w } = await open());
  for (const f of b.windowGone) f(w.id);
  r = await settled(ticket);
  check("closing the window is saying no", r.ok?.outcome === "cancelled" && filledWith === null, JSON.stringify(r));

  ({ ticket, w } = await open());
  check("the agent can withdraw a request: the window closes and nothing is filled", (await ask(b, { cmd: "credentials_cancel", ticket })).ok !== undefined && b.log.windowsRemoved.includes(w.id) && (await settled(ticket)).ok?.outcome === "cancelled" && filledWith === null);
  check("withdrawing one that is over, or never was, is harmless", (await ask(b, { cmd: "credentials_cancel", ticket })).ok !== undefined && (await ask(b, { cmd: "credentials_cancel", ticket: "nope" })).ok !== undefined);

  ({ ticket, w } = await open({ timeout_ms: 1 }));
  r = await settled(ticket);
  check("a person who does not answer in time fills nothing, and the wait is never under ten seconds", r.ok?.outcome === "timed_out" && filledWith === null && b.log.windowsRemoved.includes(w.id), JSON.stringify(r));

  ({ ticket, w } = await open());
  b.tabs.get(tab).url = "https://phish.test/login";
  await send({ type: "deskhand-prompt-answer", id: idOf(w), approved: true, values: { 3: "ada", 5: SECRET } }, page(w));
  r = await settled(ticket);
  check("a page that moved while the person typed is never filled with what they typed", r.err === "conflict" && filledWith === null, JSON.stringify(r));
  b.tabs.get(tab).url = url;

  ({ ticket, w } = await open());
  for (const f of b.tabUpdated) f(tab, { url: "https://phish.test/login" });
  r = await settled(ticket);
  check("a tab that moves to another address ends the request as a cancel, and the window goes", r.ok?.outcome === "cancelled" && b.log.windowsRemoved.includes(w.id) && filledWith === null, JSON.stringify(r));
  ({ ticket, w } = await open());
  for (const f of b.tabUpdated) f(tab, { status: "loading" }); for (const f of b.tabUpdated) f(tab, { url });
  check("a tab that reports the same address (or no address) does not", (await status(ticket)).ok?.outcome === "pending");
  for (const f of b.tabGone) f(tab);
  check("a tab that is closed ends it", (await settled(ticket)).ok?.outcome === "cancelled" && b.log.windowsRemoved.includes(w.id));
  ({ ticket, w } = await open());
  await ask(b, { cmd: "release", tab });
  check("a tab given back to the person ends it", (await settled(ticket)).ok?.outcome === "cancelled" && b.log.windowsRemoved.includes(w.id));

  // what is asked for follows the field, not the agent's word for it
  ({ ticket, w } = await open({ kinds: ["text", "text"] }));
  const spec2 = await send({ type: "deskhand-prompt-init", id: idOf(w) }, page(w));
  check("a password field is asked for as a password, whatever kind the agent gave it", spec2?.fields[1].kind === "password", JSON.stringify(spec2));
  await ask(b, { cmd: "credentials_cancel", ticket });
  ({ ticket, w } = await open({ els: ["3", "8"], kinds: ["text", "code"] }));
  const spec3 = await send({ type: "deskhand-prompt-init", id: idOf(w) }, page(w));
  check("a field the page treats as secret (a one-time code, a masked or password-labelled text field) is asked for masked too, whatever the agent called it", spec3?.fields[1].kind === "password" && spec3.fields[0].kind === "text", JSON.stringify(spec3));
  await ask(b, { cmd: "credentials_cancel", ticket });
  // a request whose ticket never reached the daemon is withdrawn by its tab
  ({ ticket, w } = await open());
  await ask(b, { cmd: "credentials_cancel", tab });
  check("a request can be withdrawn by its tab, when its ticket was lost", (await settled(ticket)).ok?.outcome === "cancelled" && b.log.windowsRemoved.includes(w.id));

  // the fill says what the page agent said, and a field it did not hear of is not called filled
  fillReply = { ok: { filled: ["tok3"], gone: ["tok5"], empty: [], rejected: [] } };
  ({ ticket, w } = await open());
  await send({ type: "deskhand-prompt-answer", id: idOf(w), approved: true, values: { 3: "a", 5: "b" } }, page(w));
  r = await settled(ticket);
  check("fields that were filled and fields that were gone are told apart", JSON.stringify([r.ok?.filled, r.ok?.gone]) === JSON.stringify([["3"], ["5"]]), JSON.stringify(r));
  fillReply = null;

  const windows = b.log.windows.length;
  check("a request for another page than the daemon judged opens nothing", (await ask(b, { cmd: "credentials", tab, els: ["3"], expect_url: "https://else.test/" })).err === "not_found" && b.log.windows.length === windows);
  check("so does one with no field, too many, a repeated one or an id that is not a path", (await ask(b, { cmd: "credentials", tab, els: [], expect_url: url })).err === "invalid_input" && (await ask(b, { cmd: "credentials", tab, els: ["1", "2", "3", "4", "5", "6", "7"], expect_url: url })).err === "invalid_input" && (await ask(b, { cmd: "credentials", tab, els: ["3", "3"], expect_url: url })).err === "invalid_input" && (await ask(b, { cmd: "credentials", tab, els: ["3; x"], expect_url: url })).err === "invalid_input" && b.log.windows.length === windows);
  check("a field the page agent will not take (not a text field, in a frame, read-only) is refused before the person is asked", (await ask(b, { cmd: "credentials", tab, els: ["9"], expect_url: url })).err === "unsupported" && b.log.windows.length === windows);
  b.tabs.get(tab).url = "file:///etc/hosts";
  check("only a web page is ever asked about", (await ask(b, { cmd: "credentials", tab, els: ["3"], expect_url: "file:///etc/hosts" })).err === "not_found");
  b.tabs.get(tab).url = url;

  // the person answers; while the tab is looked up the daemon goes away and a new session connects. The tab was let go with the
  // old one (it is the person's again), so the new session has no claim on it: nothing is typed into it.
  filledWith = null;
  const first = b.port();
  first.deliver({ type: "ready" });
  ({ ticket, w } = await open());
  b.getDelay = 60;
  const answered = send({ type: "deskhand-prompt-answer", id: idOf(w), approved: true, values: { 3: "ada", 5: SECRET } }, page(w));
  await sleep(10);
  first.drop();
  check("the old port is gone and a new one opens", await until(() => b.ports.length === 2));
  await answered;
  await sleep(150);
  b.getDelay = 0;
  check("an answer that arrives across a disconnect and reconnect is never filled into the tab", filledWith === null, JSON.stringify(filledWith));
  check("and the value is in no message sent to the daemon, on either port", !JSON.stringify(b.sent).includes(SECRET));
  // the same answer with no reconnect is filled, as ever (the check is not what stops everything)
  b.port().deliver({ type: "ready" });
  ({ ticket, w } = await open());
  await send({ type: "deskhand-prompt-answer", id: idOf(w), approved: true, values: { 3: "ada", 5: SECRET } }, page(w));
  check("the same answer on the connection the request came in on is filled", (await settled(ticket)).ok?.outcome === "filled" && filledWith?.length === 2);

  ({ ticket, w } = await open());
  for (const f of b.listeners.disconnect) f();
  check("when the daemon goes away nobody is left waiting at a window for it", b.log.windowsRemoved.includes(w.id));
}

// ---- R6.5: both manifests ask for `alarms` ----
// The keepalive alarm is what brings a stopped background back. Firefox's MV3 background is an event page, and the real-Firefox
// test (firefox.mjs, the firefox-extension CI job) showed it suspended while the daemon was away and never reconnecting without it.
for (const m of ["chrome", "firefox"]) {
  const man = JSON.parse(readFileSync(resolve(here, `../manifest.${m}.json`), "utf8"));
  check(`manifest.${m}.json declares alarms (the keepalive that wakes a stopped background)`, man.permissions.includes("alarms"), JSON.stringify(man.permissions));
}
// ---- R6.6: keepalive, watchdog, reconnect and backoff ----
// The fake runs timers 50x faster: a 5 s ping is 100 ms here, a 1 s backoff 20 ms.
const hellos = (b) => b.sent.filter((m) => m.type === "hello");
{
  // no alarms API (Firefox's event page without the permission): it connects as before and says it answers pings
  const b = makeBrowser();
  check("without the alarms API it still connects, and its hello says it answers pings", hellos(b).length === 1 && hellos(b)[0].ping === 1 && b.alarms.size === 0);
  b.port().deliver({ type: "ping" });
  check("a ping from the daemon is answered with a pong", b.port().sent.some((m) => m.type === "pong"));
}
{
  // with alarms: one keepalive alarm at the shortest period the browser allows
  const b = makeBrowser({ alarms: true });
  await sleep(10); // the alarm is looked for, then created
  check("a keepalive alarm is set at the shortest legal period (30 s)", b.alarms.get("deskhand-keepalive")?.periodInMinutes === 0.5 && b.alarmListeners.length === 1, JSON.stringify([...b.alarms]));
  b.fireAlarm("deskhand-keepalive");
  await sleep(10);
  check("the alarm is looked for first and created once", b.alarmCreates === 1, String(b.alarmCreates));
  check("an alarm while connected opens nothing new", b.ports.length === 1);
  b.fireAlarm("someone-elses-alarm");
  check("another alarm is not ours", b.ports.length === 1);
  // the worker was stopped: the browser closed the port; the alarm (which wakes the worker) reconnects at once
  const mine = (await ask(b, { cmd: "open_tab", url: "https://made.test/" })).ok.tab;
  b.port().drop();
  check("when the port drops, the tabs the agent opened are kept for the lease, not closed", !b.log.removed.includes(mine) && b.tabs.has(mine));
  b.fireAlarm("deskhand-keepalive");
  check("the alarm reconnects without waiting for the backoff", b.ports.length === 2 && hellos(b).length === 2);
  await sleep(60);
  check("and the pending backoff attempt does not open a second port", b.ports.length === 2);
}
{
  // the alarm is already there (the worker restarted): it is not created again, which would restart its period
  const b = makeBrowser({ alarms: true, alarmsBefore: { name: "deskhand-keepalive", periodInMinutes: 0.5 } });
  await sleep(20);
  check("an existing keepalive alarm is left as it is", b.alarmCreates === 0 && b.alarmListeners.length === 1, String(b.alarmCreates));
  const c = makeBrowser({ alarms: true, alarmsBefore: { name: "deskhand-keepalive", periodInMinutes: 2 } });
  await sleep(20);
  check("one with a period of nobody's choosing is replaced", c.alarmCreates === 1 && c.alarms.get("deskhand-keepalive").periodInMinutes === 0.5);
}
{
  // a person who never runs the daemon: after 10 failed attempts in a row the alarm goes from 30 s to 60 s, and never slower; it is
  // back at 30 s once a connection succeeds (the old 5, 10 and 15 minute steps are gone)
  const b = makeBrowser({ alarms: true, hostMissing: true });
  await until(() => b.ports.length >= 6, 3000); // the first attempt and the five quick retries
  for (let i = 0; i < 40; i++) { b.fireAlarm("deskhand-keepalive"); await sleep(3); } // forty alarms with no daemon
  check("with no daemon the alarm goes from 30 s to 60 s after 10 failed attempts", b.alarms.get("deskhand-keepalive")?.periodInMinutes === 1, JSON.stringify([...b.alarms]));
  check("and never past 60 s, however many attempts fail", b.ports.length > 30 && Math.max(...b.alarmPeriods) <= 1 && b.alarmPeriods.every((m) => m === 0.5 || m === 1), JSON.stringify(b.alarmPeriods));
  check("not before: the first ten attempts ran at the plain 30 s", b.alarmPeriods[0] === 0.5 && b.alarmPeriods.indexOf(1) > 0);
  b.hostMissing = false;
  b.fireAlarm("deskhand-keepalive"); // the next alarm: the daemon is there now
  await until(() => !!b.port() && !b.port().disconnected);
  b.port().deliver({ type: "ready", ping: 1 });
  check("the first answer from the daemon puts the alarm back to 30 s", await until(() => b.alarms.get("deskhand-keepalive")?.periodInMinutes === 0.5), JSON.stringify([...b.alarms]));
  // and a connection that dropped after the daemon answered is not a failure of the kind that slows the alarm
  const creates = b.alarmCreates;
  for (let i = 0; i < 12; i++) { b.port().deliver({ type: "ready", ping: 1 }); b.port().drop(); b.fireAlarm("deskhand-keepalive"); await sleep(5); }
  check("a daemon that answers and goes away is never slowed down", b.alarms.get("deskhand-keepalive").periodInMinutes === 0.5 && b.alarmCreates === creates, String(b.alarmCreates - creates));
}
{
  // a worker restarted by the alarm resumes from the alarm's own period; it makes one attempt per wake, not a run of quick retries
  const b = makeBrowser({ alarms: true, alarmsBefore: { name: "deskhand-keepalive", periodInMinutes: 1 }, hostMissing: true });
  await sleep(120); // longer than the whole quick schedule at 50x (31 s is 620 ms; the first retry alone is 20 ms)
  check("a restarted worker keeps the 60 s period it finds (it is not created again at 30 s)", b.alarms.get("deskhand-keepalive").periodInMinutes === 1 && b.alarmCreates === 0, JSON.stringify([...b.alarms]) + b.alarmCreates);
  check("and makes one attempt when it wakes, with no quick retries behind it", b.ports.length === 1, String(b.ports.length));
  b.hostMissing = false;
  b.fireAlarm("deskhand-keepalive");
  await until(() => !!b.port() && !b.port().disconnected);
  b.port().deliver({ type: "ready", ping: 1 });
  check("and goes back to 30 s once the daemon answers", await until(() => b.alarms.get("deskhand-keepalive")?.periodInMinutes === 0.5));
  // alarms left by the older 5, 10 and 15 minute schedule are not honoured
  for (const old of [5, 10, 15]) {
    const c = makeBrowser({ alarms: true, alarmsBefore: { name: "deskhand-keepalive", periodInMinutes: old } });
    await sleep(20);
    check(`an alarm an older version left at ${old} minutes is put back to 30 s`, c.alarmCreates === 1 && c.alarms.get("deskhand-keepalive").periodInMinutes === 0.5, JSON.stringify([...c.alarms]));
  }
}
{
  // a port that closed under us does not make the worker throw
  const b = makeBrowser();
  const p = b.port();
  p.disconnected = true; // the browser closed it; its onDisconnect has not run yet
  let threw = false;
  try { p.deliver({ type: "ping" }); } catch (_) { threw = true; }
  check("a ping on a port that has closed is not an uncaught error, and the port is let go", !threw && await until(() => b.ports.length === 2));
}
{
  // a hello that cannot be sent (the port closed at once) is let go and tried again, not thrown
  const b = makeBrowser({ hostMissing: true });
  check("a host that is gone as soon as it is opened only makes the worker try again", await until(() => b.ports.length >= 2 && b.delays.includes(1000)));
  b.hostMissing = false;
}
{
  // `ping` must be a number to count: a daemon does not say it with a string or a boolean
  for (const bad of ["1", true, [1], 0, -1, null]) {
    const b = makeBrowser();
    const p = b.port();
    p.deliver({ type: "ready", ping: bad });
    await sleep(250);
    check(`ready with ping ${JSON.stringify(bad)} does not start the watchdog`, !p.sent.some((m) => m.type === "ping") && !p.disconnected && b.ports.length === 1);
  }
}
{
  // a daemon that says it answers pings, then goes quiet with the port still open
  const b = makeBrowser();
  const first = b.port();
  first.deliver({ type: "ready", ping: 1 });
  const theirs = b.add({ url: "https://theirs.test/", title: "theirs", active: true });
  const mine = (await ask(b, { cmd: "open_tab", url: "https://made.test/" })).ok.tab;
  await until(() => first.sent.some((m) => m.type === "ping"));
  check("once the daemon says it answers pings, the extension pings it", first.sent.some((m) => m.type === "ping"));
  // nothing answers: after three unanswered pings the port is torn down and a new one opened
  const t0 = Date.now();
  check("a daemon that stops answering is given up on", await until(() => first.disconnected), "never disconnected");
  check("its port is disconnected and a new one is opened with a new hello", await until(() => b.ports.length === 2 && hellos(b).length === 2), `ports ${b.ports.length}`);
  check("what the agent opened is kept, the person's tab is left alone", !b.log.removed.includes(mine) && b.tabs.has(mine) && !b.log.removed.includes(theirs) && b.tabs.has(theirs));
  console.log(`     (gave up after ${Date.now() - t0} ms at 50x speed: about ${Math.round((Date.now() - t0) * 50 / 1000)} s for real)`);
  check("the old port is never written to again", (() => { try { first.postMessage({}); return false; } catch { return true; } })() && !first.sent.some((m, i) => i > 0 && m.type === "hello"));
}
{
  // a daemon that answers keeps the port, however long it runs
  const b = makeBrowser();
  const p = b.port();
  p.deliver({ type: "ready", ping: 1 });
  const answer = () => { for (const m of p.sent.splice(0)) if (m.type === "ping") p.deliver({ type: "pong" }); };
  for (let i = 0; i < 40; i++) { answer(); await sleep(25); } // about 10 ping periods
  check("a daemon that answers pings keeps its port", !p.disconnected && b.ports.length === 1);
  // any message counts: replies to commands keep it too
  for (let i = 0; i < 40; i++) { p.sent.splice(0); p.deliver({ id: 900 + i, cmd: "tabs" }); await sleep(25); }
  check("so do answers to commands", !p.disconnected && b.ports.length === 1);
}
{
  // an older daemon never says it answers pings: no ping goes out, nothing is torn down
  const b = makeBrowser();
  const p = b.port();
  p.deliver({ type: "ready" });
  await sleep(600);
  check("with an older daemon no ping is sent and the port is kept", !p.sent.some((m) => m.type === "ping") && !p.disconnected && b.ports.length === 1);
}
{
  // an answer to a command from a port that has since gone is dropped: the daemon numbers commands from 1 again after a
  // reconnect, so it would be taken for the answer to a new command
  const b = makeBrowser();
  b.hang.add("https://slow.test/");
  const p1 = b.port();
  p1.deliver({ type: "ready" }); // no pings in this one: the watchdog is not what is being tested
  p1.deliver({ id: 1, cmd: "open_tab", url: "https://slow.test/" }); // answered only when the 8 s load limit runs out
  p1.drop();
  await until(() => b.ports.length === 2);
  const p2 = b.port();
  p2.deliver({ type: "ready" });
  await sleep(400); // past the load limit at 50x speed
  check("a late answer is not sent on the new port", !p2.sent.some((m) => m.id === 1) && !p1.sent.some((m) => m.id === 1), JSON.stringify(p2.sent));
  p2.deliver({ id: 1, cmd: "tabs" });
  check("while the new port's own command 1 is answered on it", await until(() => p2.sent.some((m) => m.id === 1 && Array.isArray(m.ok))), JSON.stringify(p2.sent));
}
{
  // quick retries after a lost connection: close together at first, about 31 s in all, and then the alarm alone
  const WHOLE = [250, 500, 1000, 1000, 2000, 2000, 3000, 3000, 4000], N = 12; // and three of 5 s, which the ping timer shares: counted by the ports
  const quick = (b) => b.delays.filter((d) => WHOLE.includes(d));
  const b = makeBrowser({ alarms: true, hostMissing: true });
  await until(() => b.ports.length >= N + 1, 5000);
  await sleep(400); // longer than any retry at 50x, so another would have shown
  check("reconnect attempts start at a quarter of a second and slow down to 5 s", JSON.stringify(quick(b)) === JSON.stringify(WHOLE), JSON.stringify(quick(b)));
  check("and then there are no more: the alarm is the only trigger", b.ports.length === N + 1, String(b.ports.length));
  b.fireAlarm("deskhand-keepalive");
  await sleep(60);
  check("an alarm tries once, and a failed one does not start the quick retries again", b.ports.length === N + 2 && quick(b).length === WHOLE.length, String(b.ports.length));
  // a connection that does not stay up does not bring them back (two profiles of one browser replace each other's connection, and
  // would otherwise take it back from each other every second)
  b.hostMissing = false;
  b.fireAlarm("deskhand-keepalive");
  await until(() => b.ports.length >= N + 3 && !b.port().disconnected, 3000);
  b.port().deliver({ type: "ready" });
  b.port().drop();
  await sleep(100);
  check("a connection that did not stay up does not reset the quick retries", b.ports.length === N + 3 && quick(b).length === WHOLE.length, String(b.ports.length));
  b.fireAlarm("deskhand-keepalive");
  await until(() => b.ports.length >= N + 4 && !b.port().disconnected, 3000);
  b.port().deliver({ type: "ready" });
  await sleep(450); // 20 s at 50x speed is 400 ms
  b.hostMissing = true;
  b.port().drop();
  check("one that stayed up for 20 s does: the quick retries start again with the shortest", await until(() => quick(b).length > WHOLE.length, 3000) && quick(b)[WHOLE.length] === 250, JSON.stringify(quick(b)));
  await until(() => b.ports.length >= 2 * N + 4, 5000);
  await sleep(400);
  check("and it is the whole schedule again, then nothing more", JSON.stringify(quick(b).slice(WHOLE.length)) === JSON.stringify(WHOLE) && b.ports.length === 2 * N + 4, JSON.stringify([quick(b), b.ports.length]));
}
{
  // a link that was up and is lost again and again: each time the retries start over, unless the daemon said that another connection
  // of this browser took the place (two profiles would take it from each other for ever)
  const firsts = (b) => b.delays.filter((d) => d === 250).length;
  const run = async (words) => {
    const b = makeBrowser();
    for (let i = 0; i < 3; i++) {
      const n = b.ports.length;
      b.port().deliver({ type: "ready", says_replaced: 1 });
      if (words) b.port().deliver({ type: "replaced" });
      b.port().drop();
      await until(() => b.ports.length > n, 2000);
    }
    return firsts(b);
  };
  const lost = await run(false), taken = await run(true);
  check("a link lost three times in a row is retried after a quarter of a second each time", lost === 3, String(lost));
  check("one whose place another profile took is not: its retries slow down", taken === 1, String(taken));
}
{
  // two more alarms while the daemon answers, 10 s and 20 s after the first, so that a stopped worker is back within 10 s
  const b = makeBrowser({ alarms: true });
  const extra = () => ["deskhand-keepalive-2", "deskhand-keepalive-3"].filter((n) => b.alarms.has(n));
  await sleep(10);
  check("before the daemon has answered there is one alarm", extra().length === 0, JSON.stringify([...b.alarms]));
  b.port().deliver({ type: "ready" });
  check("once it has there are three", await until(() => extra().length === 2), JSON.stringify([...b.alarms]));
  const [x, y] = ["deskhand-keepalive-2", "deskhand-keepalive-3"].map((n) => b.alarms.get(n));
  check("10 s apart, each every 30 s", x && y && Math.abs(y.when - x.when - 10_000) < 50 && x.periodInMinutes === 0.5 && y.periodInMinutes === 0.5, JSON.stringify([x, y]));
  b.hostMissing = true;
  b.port().drop();
  await until(() => b.ports.length >= 13, 5000);
  await sleep(300);
  const n = b.ports.length;
  b.fireAlarm("deskhand-keepalive-3");
  check("each of them connects a worker whose port is gone", await until(() => b.ports.length === n + 1), String(b.ports.length - n));
  check("they go again when the daemon has not answered for ten attempts", await until(() => extra().length === 0), JSON.stringify([...b.alarms]));
}
{
  // a daemon that is restarted: the browser finds it again within the quick retries, with no alarm
  const b = makeBrowser();
  b.port().deliver({ type: "ready", ping: 1 });
  await sleep(450); // stayed up
  b.hostMissing = true;
  b.port().drop();
  await until(() => b.ports.length >= 3, 2000);
  b.hostMissing = false; // the daemon is back
  check("after a restart of the daemon the next quick retry connects", await until(() => b.ports.length >= 4 && !b.port().disconnected, 3000));
}
{
  // a native-messaging manifest that is not installed is not helped by retrying in seconds: only the alarm tries again
  for (const why of ["Specified native messaging host not found.", "No such native application dev.deskhand.engine", "Access to the specified native messaging host is forbidden."]) {
    const b = makeBrowser({ alarms: true, hostMissing: true });
    b.lastErrorMsg = why;
    b.port().drop(); // (the first port had already been dropped by the fake without a reason: that one counts as an ordinary failure)
    await sleep(100);
    const n = b.ports.length;
    await sleep(500);
    check(`"${why}" starts no quick retries`, b.ports.length === n && !b.delays.includes(3000) && n <= 3, String(b.ports.length));
    b.fireAlarm("deskhand-keepalive");
    check("but the alarm tries again", await until(() => b.ports.length === n + 1));
  }
}
{
  // connects when the browser starts and when the extension is installed or updated, as well as when the worker evaluates
  const b = makeBrowser({ alarms: true, hostMissing: true });
  check("one listener each for startup and install", b.startupListeners.length === 1 && b.installedListeners.length === 1);
  check("it connects when the worker evaluates", b.ports.length >= 1);
  await until(() => b.ports.length >= 13, 5000);
  await sleep(400);
  const n = b.ports.length;
  b.startupListeners.forEach((f) => f());
  await sleep(10);
  check("runtime.onStartup connects, with the quick retries used up", b.ports.length === n + 1, String(b.ports.length));
  b.installedListeners.forEach((f) => f({ reason: "update" }));
  await sleep(10);
  check("runtime.onInstalled connects too", b.ports.length === n + 2, String(b.ports.length));
  b.hostMissing = false;
  b.installedListeners.forEach((f) => f({ reason: "install" }));
  await until(() => !b.port().disconnected && b.ports.length === n + 3);
  b.startupListeners.forEach((f) => f());
  b.installedListeners.forEach((f) => f({ reason: "update" }));
  await sleep(10);
  check("while connected neither opens a second port", b.ports.length === n + 3 && hellos(b).length === n + 3, String(b.ports.length));
  // Firefox has the same events; a browser without them is not an error
  const f = makeBrowser({ firefox: true });
  check("Firefox: the same listeners, and it connects", f.startupListeners.length === 1 && f.installedListeners.length === 1 && hellos(f)[0]?.browser === "firefox");
}

// ---- a credential request overtaken by Clean up, a release or a release and re-select while it is under way (security review) ----
{
  const b = makeBrowser();
  const url = "https://bank.test/login";
  const tab = b.add({ url, title: "Sign in" });
  const options = { id: "fakeextid", url: "chrome-extension://fakeextid/options.html" };
  const send = (m, sender) => new Promise((res) => { let answered = false; const respond = (v) => { answered = true; res(v); }; for (const f of b.runtimeListeners) f(m, sender, respond); setTimeout(() => { if (!answered) res("no answer"); }, 100); });
  let gate = null, hold = true, filled = null;
  b.pageAnswer = async (c) => {
    if (c.cmd === "cred_describe") { if (hold) await new Promise((r) => (gate = r)); return { ok: { fields: c.els.map((el) => ({ el, token: "tok" + el, type: "text", label: "User" })) } }; }
    if (c.cmd === "cred_fill") { filled = c.entries; return { ok: { filled: c.entries.map((e) => e.token), gone: [], empty: [], rejected: [] } }; }
    return { ok: {} };
  };
  const prompts = () => b.log.windows.filter((w) => w.url?.includes("prompt.html"));
  const take = () => ask(b, { cmd: "select", tab, show: false });
  const request = () => ask(b, { cmd: "credentials", tab, els: ["3"], reason: "to sign you in", timeout_ms: 60000, expect_url: url });

  await take();
  let pending = request();
  await until(() => gate !== null);
  check("Clean up while the page is being described", (await send({ type: "deskhand-cleanup" }, options))?.released === 1);
  gate(); gate = null;
  let r = await pending;
  check("a request overtaken by Clean up opens no prompt and answers not_found", r.err === "not_found" && prompts().length === 0, JSON.stringify(r));

  await take();
  pending = request();
  await until(() => gate !== null);
  await ask(b, { cmd: "release", tab });
  await take(); // released and taken over again while the page was being described: a new grant, not the one the request began under
  gate(); gate = null;
  r = await pending;
  check("so is one overtaken by a release and a re-select", r.err === "not_found" && prompts().length === 0, JSON.stringify(r));

  // a by-tab cancel (the agent withdrawing a request whose ticket never reached it) while the page is being described
  await take();
  pending = request();
  await until(() => gate !== null);
  await ask(b, { cmd: "credentials_cancel", tab });
  gate(); gate = null;
  r = await pending;
  check("so is one withdrawn by tab while the page is being described", r.err === "not_found" && prompts().length === 0, JSON.stringify(r));

  // the person approves, and the tab is let go while the worker looks the tab up before filling
  hold = false;
  await take();
  const started = await request();
  await until(() => prompts().length === 1);
  const w = prompts()[0];
  const id = w.url.split("#")[1];
  b.getDelay = 60;
  const answered = send({ type: "deskhand-prompt-answer", id, approved: true, values: { 3: "ada" } }, { id: "fakeextid", tab: { id: 999, windowId: w.id }, url: w.url }); // (no reply is ever sent to it: not awaited)
  await sleep(10); // the worker is now looking the tab up, 60 ms
  await send({ type: "deskhand-cleanup" }, options);
  await answered;
  b.getDelay = 0;
  let out = null;
  for (let i = 0; i < 100 && !out; i++) { const st = await ask(b, { cmd: "credentials_status", ticket: started.ok.ticket }); if (st.err || st.ok.outcome !== "pending") out = st; else await sleep(10); }
  check("an approved request whose tab is let go before the fill is cancelled and fills nothing", out?.ok?.outcome === "cancelled" && filled === null, JSON.stringify([out, filled]));

  // and once more, with the tab let go while the page agent is being injected: the last moment before the values are sent
  await take();
  const second = await request();
  await until(() => prompts().length === 2);
  const w2 = prompts()[1];
  b.onInject = async () => { b.onInject = null; await send({ type: "deskhand-cleanup" }, options); };
  await send({ type: "deskhand-prompt-answer", id: w2.url.split("#")[1], approved: true, values: { 3: "ada" } }, { id: "fakeextid", tab: { id: 999, windowId: w2.id }, url: w2.url });
  let out2 = null;
  for (let i = 0; i < 100 && !out2; i++) { const st = await ask(b, { cmd: "credentials_status", ticket: second.ok.ticket }); if (st.err || st.ok.outcome !== "pending") out2 = st; else await sleep(10); }
  check("an approved request whose tab is let go while the page agent goes in fills nothing", out2?.ok?.outcome === "cancelled" && filled === null && b.onInject === null, JSON.stringify([out2, filled]));
}

// ---- B11 and the options page's Clean up: let go of what is left behind ----
{
  // B11: a worker that restarts with the switch OFF still lets go of tabs the browser shows as attached to it
  const b = makeBrowser({ preAttached: [41, 42] });
  await sleep(20);
  check("B11: a restarted worker with the switch off detaches every tab still attached to it", b.attached.size === 0 && b.dbgLog.filter((l) => l[0] === "detach").length === 2, JSON.stringify(b.dbgLog));
  // and with it on, as before
  const c = makeBrowser({ preAttached: [43] }); // (switchOn is set after the worker starts in this fake, so this is the off case again: the on case is the same call)
  await sleep(20);
  check("B11: one tab, the same", c.attached.size === 0);
  // Firefox has no debugger API: the startup call does nothing and does not throw
  const f = makeBrowser({ firefox: true });
  await sleep(20);
  check("B11: Firefox (no debugger API) starts quietly", f.dbgLog.length === 0 && f.attached.size === 0);
}
{
  const b = makeBrowser({ preAttached: [51] });
  await sleep(20);
  const person = b.add({ url: "https://p.test/", title: "p" });
  const opened = (await ask(b, { cmd: "open_tab", url: "https://c.test/" })).ok.tab;
  await ask(b, { cmd: "select", tab: person, show: false }); // takes over the person's own tab
  b.switchOn = true;
  await ask(b, { cmd: "page_errors", tab: opened }); // attaches one tab the normal way
  b.attached.add(77); // and one the browser shows as ours that this worker never knew
  b.notMine = new Set([88]); // and one that DevTools holds: not ours to let go
  const options = { id: "fakeextid", url: "chrome-extension://fakeextid/options.html" };
  const send = (m, sender) => new Promise((res) => { let answered = false; const respond = (v) => { answered = true; res(v); }; const keep = b.runtimeListeners.map((f) => f(m, sender, respond)); setTimeout(() => { if (!answered) res("no answer"); }, 100); });
  // refused from anywhere but the options page
  check("Clean up from a content script or a web page is refused (no answer)", (await send({ type: "deskhand-cleanup" }, { id: "fakeextid", url: "https://evil.test/", tab: { id: 1 } })) === "no answer" && b.attached.size > 0);
  check("Clean up from another extension is refused", (await send({ type: "deskhand-cleanup" }, { id: "otherext", url: "chrome-extension://otherext/options.html" })) === "no answer" && b.attached.size > 0);
  const r = await send({ type: "deskhand-cleanup" }, options);
  check("Clean up detaches every tab that is ours, known or not, and counts only those", r?.detached === 2 && b.attached.size === 0 && !b.dbgLog.some((l) => l[0] === "detach" && l[1] === 88), JSON.stringify([r, b.dbgLog.filter((l) => l[0] === "detach")]));
  check("it lets go of the tabs the daemon had it open or take over, and closes none of them", r?.released === 2 && !b.log.removed.includes(opened) && !b.log.removed.includes(person) && b.tabs.has(opened) && b.tabs.has(person), JSON.stringify([r, b.log.removed]));
  check("a released tab is no longer reachable by the daemon's commands", (await ask(b, { cmd: "close", tab: opened })).err === "not_found" && b.tabs.has(opened));
  check("the person's other tabs are untouched", b.tabs.get(person).url === "https://p.test/");
  // what the person let go of is not written to or asked for credentials, though the daemon still thinks it holds the tab (audit review)
  b.pageAnswer = async () => ({ ok: {} });
  for (const cmd of ["click", "set", "type", "append", "key", "hover", "focus", "scroll", "dropdown", "credentials"]) {
    const r = await ask(b, { cmd, tab: opened, el: "1", text: "x", key: "a", els: ["1"], expect_url: b.tabs.get(opened).url });
    check(`after Clean up, ${cmd} on a released tab is refused as not_found and reaches no page`, r.err === "not_found", JSON.stringify(r));
  }
  check("none of those wrote to the released page", !(b.scripted ?? []).some((t) => t.tabId === opened));
  check("a read of the page is still answered (reads of a tab the daemon was never given always were)", (await ask(b, { cmd: "snapshot", tab: opened })).err !== "not_found");
  await ask(b, { cmd: "select", tab: opened, show: false });
  check("taking the tab over again with select makes it writable again", (await ask(b, { cmd: "click", tab: opened, el: "1" })).err !== "not_found");
  const retaken = await send({ type: "deskhand-cleanup" }, options);
  check("Clean up again lets go of the tab that was taken over again, and of nothing else", retaken?.detached === 1 && retaken?.released === 1 && retaken?.prompts === 0, JSON.stringify(retaken));
  const again = await send({ type: "deskhand-cleanup" }, options);
  check("Clean up with nothing left says nothing was left", again?.detached === 0 && again?.released === 0 && again?.prompts === 0, JSON.stringify(again));
}


// ---- GitHub #55: the tab reported is the one the worker made, never a tab the browser put in the new window ----
{
  const b = makeBrowser();
  b.startTabs = [{ url: "https://discord.com/", pinned: true, title: "Discord" }]; // Zen: the person's pinned/essential tab comes first
  const person = b.add({ url: "https://mine.test/", title: "mine", active: true });
  const r = await ask(b, { cmd: "open_tab", url: "https://example.test/" });
  const pinnedId = [...b.tabs.values()].find((t) => t.url === "https://discord.com/")?.id;
  check("#55: with a pinned tab first in the new window, open_tab reports the tab it opened", r.ok?.url === "https://example.test/" && r.ok.tab !== pinnedId && r.ok.title === "title of https://example.test/", JSON.stringify(r));
  check("#55: the window is opened blank, and the address goes to a tab made for it", b.log.windows[0].url === "about:blank" && b.log.windows.length === 1 && b.tabs.get(r.ok.tab).windowId === b.log.windows[0].id);
  check("#55: the pinned tab is neither removed nor taken as the agent's", b.tabs.has(pinnedId) && !b.log.removed.includes(pinnedId) && (await ask(b, { cmd: "close", tab: pinnedId })).err === "not_found" && b.tabs.has(pinnedId));
  check("#55: the blank starter tab of the window is gone", ![...b.tabs.values()].some((t) => t.windowId === b.log.windows[0].id && t.id !== r.ok.tab && t.id !== pinnedId));
  b.log.removed.length = 0;
  b.port().drop();
  await sleep(20);
  check("#55: on disconnect nothing is closed: the tab it opened is held, the pinned one is untouched", b.log.removed.length === 0 && b.tabs.has(r.ok.tab) && b.tabs.has(pinnedId) && b.tabs.has(person), JSON.stringify(b.log.removed));
}
{
  // a tab that is not pinned but has something in it (a restored one) is not the agent's either, and is left where it is; a blank unpinned
  // starter is removed, and a pinned blank one is not
  const b = makeBrowser();
  b.startTabs = [{ url: "https://restored.test/", pinned: false }, { url: "about:blank", pinned: false }, { url: "about:blank", pinned: true }, { url: "chrome://newtab/", pinned: false }];
  const r = await ask(b, { cmd: "open_tab", url: "https://example.test/" });
  const w = b.log.windows[0].id;
  const left = [...b.tabs.values()].filter((t) => t.windowId === w).map((t) => `${t.url || t.pendingUrl}${t.pinned ? "*" : ""}`).sort();
  check("#55: a non-pinned restored tab is not reported as the agent's", r.ok?.url === "https://example.test/", JSON.stringify(r));
  check("#55: unpinned blank tabs are removed, a pinned blank one and a tab with a page in it are not", JSON.stringify(left) === JSON.stringify(["about:blank*", "https://example.test/", "https://restored.test/"]), JSON.stringify(left));
  b.log.removed.length = 0;
  b.port().drop();
  await sleep(20);
  check("#55: on disconnect the tab it opened is held and nothing else is touched", b.log.removed.length === 0 && b.tabs.has(r.ok.tab), JSON.stringify(b.log.removed));
}
{
  // defence in depth: a tab that comes back pinned is never claimed
  const b = makeBrowser();
  await ask(b, { cmd: "open_tab", url: "https://first.test/" }); // makes the window
  b.createPinned = true;
  const r = await ask(b, { cmd: "open_tab", url: "https://second.test/" });
  const pinned = [...b.tabs.values()].find((t) => t.pinned)?.id;
  check("#55: open_tab answers unavailable for a pinned tab and does not claim it", r.err === "unavailable" && pinned !== undefined, JSON.stringify(r));
  b.log.removed.length = 0;
  b.port().drop();
  await sleep(20);
  check("#55: so a disconnect does not close it", !b.log.removed.includes(pinned) && b.tabs.has(pinned));
  // a window opened, then the tab for it cannot be made: the window is not left behind
  const c = makeBrowser();
  c.createFails = true;
  const f = await ask(c, { cmd: "open_tab", url: "https://x.test/" });
  check("#55: if the tab cannot be made the new window is closed again and the answer is unavailable", f.err === "unavailable" && c.log.windowsRemoved.includes(c.log.windows[0].id), JSON.stringify([f, c.log.windowsRemoved]));
  c.createFails = false;
  const g = await ask(c, { cmd: "open_tab", url: "https://x.test/" });
  check("#55: and the next open makes a window of its own", g.ok?.tab && c.log.windows.length === 2 && c.tabs.get(g.ok.tab).windowId === c.log.windows[1].id, JSON.stringify(g));
}

// ---- GitHub #56 and #73.4: an error is told from a bridge that dropped ----
{
  const b = makeBrowser();
  const t = (await ask(b, { cmd: "open_tab", url: "https://p.test/" })).ok.tab;
  let calls = [];
  const answers = (list) => { calls = []; let i = 0; b.pageAnswer = async (c) => { calls.push(c.cmd); const a = list[Math.min(i++, list.length - 1)]; if (a instanceof Error) throw a; return typeof a === "function" ? a() : a; }; };
  const fail = (m) => new Error(m);
  // the page agent not there yet right after a tab opens (#56): a read is asked again, a bounded number of times
  answers([{ err: "agent_missing" }, { err: "agent_missing" }, { ok: { fields: [] } }]);
  let r = await ask(b, { cmd: "form", tab: t });
  check("#56: a read whose page agent is not in the document yet is asked again and answers", r.ok !== undefined && calls.length === 3, JSON.stringify([r, calls]));
  answers([{ err: "agent_missing" }]);
  r = await ask(b, { cmd: "snapshot", tab: t });
  check("#56: and gives up after two more tries, with unavailable (the page agent was never there: not a script error)", r.err === "unavailable" && calls.length === 3, JSON.stringify([r, calls]));
  answers([{ err: "agent_missing" }, { ok: {} }]);
  r = await ask(b, { cmd: "click", tab: t, el: "1" });
  check("#56: a click whose page agent was not there never ran, so it may be sent again", r.ok !== undefined && calls.length === 2, JSON.stringify([r, calls]));
  // an answer that did not come back may have run: only reads are repeated
  answers([undefined, { ok: { text: "x" } }]);
  r = await ask(b, { cmd: "text", tab: t });
  check("#56: a read that got no result is asked again", r.ok?.text === "x" && calls.length === 2, JSON.stringify([r, calls]));
  for (const cmd of ["click", "set", "append", "key", "type", "focus", "scroll", "hover", "dropdown"]) {
    answers([undefined, { ok: {} }]);
    r = await ask(b, { cmd, tab: t, el: "1", text: "x", key: "a" });
    check(`#56: ${cmd} that got no result is not sent twice, and says unavailable`, r.err === "unavailable" && calls.length === 1, JSON.stringify([r, calls]));
  }
  answers([fail("Could not establish connection. Receiving end does not exist."), { ok: { text: "y" } }]);
  r = await ask(b, { cmd: "text", tab: t });
  check("#56: a read that hit a transient error is asked again", r.ok?.text === "y" && calls.length === 2, JSON.stringify([r, calls]));
  answers([fail("Could not establish connection. Receiving end does not exist.")]);
  r = await ask(b, { cmd: "set", tab: t, el: "1", text: "x" });
  check("#56: a write that hit a transient error is not repeated", r.err === "unavailable" && calls.length === 1, JSON.stringify([r, calls]));
  // a script that failed for any other reason is not a dropped bridge, and not retried
  answers([fail("TypeError: x is not a function")]);
  r = await ask(b, { cmd: "snapshot", tab: t });
  check("#56: another error of the page is unsupported, as it was, and is not retried", r.err === "unsupported" && calls.length === 1, JSON.stringify([r, calls]));
  // closed tab, stale frame: not_found
  for (const [m, name] of [["No tab with id: 5.", "closed tab"], ["Invalid tab ID: 5", "closed tab (Firefox)"], ["The tab was closed.", "tab closed during the call"], ["The frame was removed.", "removed frame"], ["No frame with id 7 in tab 5.", "stale frame id"], ["Frame not found, or missing host permission", "stale frame (Firefox)"]]) {
    answers([fail(m)]);
    r = await ask(b, { cmd: "snapshot", tab: t });
    check(`#56/#73: ${name} is not_found, not unsupported (${m})`, r.err === "not_found" && calls.length === 1, JSON.stringify([r, calls]));
  }
  b.onInject = async () => { b.onInject = null; throw fail("No tab with id: 9."); };
  r = await ask(b, { cmd: "snapshot", tab: t });
  check("#73: a tab gone while the page agent is injected is not_found", r.err === "not_found", JSON.stringify(r));
  b.onInject = async () => { b.onInject = null; throw fail('Cannot access contents of url "https://secret.test/?token=SECRET". Extension manifest must request permission to access this host.'); };
  r = await ask(b, { cmd: "snapshot", tab: t });
  check("a page the browser will not let it script is unsupported, and nothing of the message is passed on", r.err === "unsupported" && JSON.stringify(r) === '{"id":' + r.id + ',"err":"unsupported"}', JSON.stringify(r));
  // the same through a frame of another origin
  answers([fail("No frame with id 7 in tab 5.")]);
  r = await ask(b, { cmd: "snapshot", tab: t, frame: 7, expect_url: "https://w.test/pay" });
  check("#73: a frame that is gone is not_found", r.err === "not_found", JSON.stringify(r));
  // #73.4: a dialog opened by an input to a frame of another origin is the same answer as for the tab's own document
  answers([{ err: "conflict", opened: true }]);
  r = await ask(b, { cmd: "set", tab: t, frame: 7, expect_url: "https://w.test/pay", el: "1", text: "x" });
  check("#73: a set into a frame during which a dialog opened answers dialog, as for the tab's own document", r.ok?.dialog === true && r.err === undefined, JSON.stringify(r));
  answers([{ err: "conflict" }]);
  r = await ask(b, { cmd: "set", tab: t, frame: 7, expect_url: "https://w.test/pay", el: "1", text: "x" });
  check("#73: a conflict that did not open a dialog stays a conflict", r.err === "conflict", JSON.stringify(r));
  answers([{ err: "conflict", opened: true }]);
  r = await ask(b, { cmd: "snapshot", tab: t, frame: 7, expect_url: "https://w.test/pay" });
  check("#73: and a read of a frame is not turned into a success", r.err === "conflict", JSON.stringify(r));
}
{
  // #73.4: tabs.get of a tab that is gone is not_found in xframes, screenshot, select and credentials; and in anything else it is not unavailable
  const b = makeBrowser();
  const t = (await ask(b, { cmd: "open_tab", url: "https://g.test/" })).ok.tab;
  b.tabs.delete(t); // closed under the worker
  check("#73: xframes of a closed tab is not_found", (await ask(b, { cmd: "xframes", tab: t, expect_url: "https://g.test/" })).err === "not_found");
  check("#73: screenshot of a closed tab is not_found", (await ask(b, { cmd: "screenshot", tab: t, expect_url: "https://g.test/" })).err === "not_found");
  check("#73: select of a closed tab is not_found", (await ask(b, { cmd: "select", tab: t })).err === "not_found" && (await ask(b, { cmd: "select", tab: 4242 })).err === "not_found");
  check("#73: credentials for a closed tab is not_found", (await ask(b, { cmd: "credentials", tab: t, els: ["1"], reason: "x", expect_url: "https://g.test/" })).err === "not_found");
  check("#73: navigate of a closed tab (the browser throws) is not_found, not unavailable", (await ask(b, { cmd: "navigate", tab: t, url: "https://h.test/" })).err === "not_found");
  // the tab goes between the two reads of a screenshot
  const c = makeBrowser();
  const s1 = c.add({ url: "https://s.test/", active: true });
  Object.defineProperty(c, "png", { get() { c.tabs.delete(s1); return Buffer.from("X").toString("base64"); } });
  check("#73: a tab that closes while it is photographed is not_found", (await ask(c, { cmd: "screenshot", tab: s1, expect_url: "https://s.test/" })).err === "not_found");
}

// ---- GitHub #73.1: attach() must not resolve with a state that detach() took away ----
{
  const b = makeBrowser();
  b.switchOn = true;
  const t = (await ask(b, { cmd: "open_tab", url: "https://r.test/" })).ok.tab;
  b.detachListeners.forEach((f) => f({ tabId: t }, "target_closed")); // the browser's own detach (the person closed the bar): forget it so it can be attached again
  b.attached.delete(t);
  b.dbgLog.length = 0;
  b.sendDelay = 30; // each of the five setup commands takes 30 ms
  const asking = ask(b, { cmd: "page_errors", tab: t }); // attaches
  await until(() => b.dbgLog.some((l) => l[0] === "Page.enable"));
  await ask(b, { cmd: "release", tab: t }); // detach() during the setup
  const r = await asking;
  check("#73: an attach overtaken by a release does not answer with its dead state", r.err === "unavailable" && !b.attached.has(t), JSON.stringify(r));
  check("#73: and it stops setting the target up: the commands after the detach are not sent", !b.dbgLog.some((l) => l[0] === "Runtime.enable" || l[0] === "Network.enable"), JSON.stringify(b.dbgLog.map((l) => l[0])));
  b.sendDelay = 0;
  // the same for the switch turned off during the setup
  const c = makeBrowser();
  c.switchOn = true;
  const t2 = (await ask(c, { cmd: "open_tab", url: "https://r2.test/" })).ok.tab;
  c.detachListeners.forEach((f) => f({ tabId: t2 }, "target_closed")); c.attached.delete(t2);
  c.sendDelay = 30;
  const asking2 = ask(c, { cmd: "page_errors", tab: t2 });
  await until(() => c.dbgLog.some((l) => l[0] === "Page.enable"));
  c.switchOn = false;
  for (const f of c.storageListeners) f({ debugger: { newValue: false } }, "local");
  check("#73: an attach overtaken by the switch being turned off does not resolve with its dead state", (await asking2).err !== undefined && !c.attached.has(t2));
}

// ---- GitHub #73.2: a prompt that is live is not an orphan ----
{
  const url = "https://bank.test/login";
  const b = makeBrowser({ getAllDelay: 150, orphans: [{ id: 900, url: "chrome-extension://fakeextid/prompt.html#left-over" }] });
  const tab = b.add({ url, title: "Sign in" });
  b.pageAnswer = async (c) => (c.cmd === "cred_describe" ? { ok: { fields: c.els.map((el) => ({ el, token: "tok" + el, type: "text", label: "User" })) } } : { ok: {} });
  await ask(b, { cmd: "select", tab, show: false });
  const r = await ask(b, { cmd: "credentials", tab, els: ["3"], reason: "to sign you in", timeout_ms: 60000, expect_url: url }); // opens a prompt before the windows are listed
  const live = b.log.windows.find((w) => w.url?.includes("prompt.html"));
  check("#73: the prompt opened before startup listed the windows", r.ok?.ticket && live, JSON.stringify(r));
  await sleep(250);
  check("#73: the window list found a left-over prompt of an earlier worker and closed it", b.log.windowsRemoved.includes(900), JSON.stringify(b.log.windowsRemoved));
  check("#73: and did not close the live prompt", !b.log.windowsRemoved.includes(live.id), JSON.stringify(b.log.windowsRemoved));
  check("#73: the request is still pending", (await ask(b, { cmd: "credentials_status", ticket: r.ok.ticket })).ok?.outcome === "pending");
}

// ---- GitHub #73.5: watch off reaches every watched tab; a closed port does not throw; what was let go is forgotten ----
{
  const b = makeBrowser();
  const a = b.add({ url: "https://a.test/", active: true });
  const c = b.add({ url: "https://c.test/", active: true });
  const seen = [];
  b.pageAnswer = async (cmd) => { seen.push({ tab: b.scripted.at(-1).tabId, cmd }); return { ok: {} }; };
  await ask(b, { cmd: "watch", on: true }); // the tab in front: a
  b.fire(c, { status: "complete" }); // the person goes on to c (rewatch)
  await sleep(20);
  check("watch on reaches the tab in front and each tab the person goes to", seen.some((x) => x.tab === a && x.cmd.on === true) && seen.some((x) => x.tab === c && x.cmd.on === true), JSON.stringify(seen));
  seen.length = 0;
  await ask(b, { cmd: "watch", on: false });
  check("#73: watch off is sent to every tab that was watched, not only the one in front", seen.filter((x) => x.cmd.on === false).map((x) => x.tab).sort().join() === [a, c].sort().join(), JSON.stringify(seen));
  check("#73: and it does not put the page agent into a tab to turn watching off (no injection)", !b.scripted.some((x) => x.files));
  seen.length = 0;
  await ask(b, { cmd: "watch", on: false });
  check("#73: a second watch off has nothing to tell", seen.length === 0);
  // a tab that closed is forgotten
  await ask(b, { cmd: "watch", on: true });
  b.fire(c, { status: "complete" });
  await sleep(20);
  b.tabGone.forEach((f) => f(c));
  seen.length = 0;
  await ask(b, { cmd: "watch", on: false });
  check("#73: a watched tab that was closed is not written to", seen.every((x) => x.tab !== c) && seen.some((x) => x.tab === a), JSON.stringify(seen));
  // a page event while the port has closed under the worker
  await ask(b, { cmd: "watch", on: true });
  b.port().disconnected = true; // closed, its onDisconnect not yet run
  let threw = false;
  try { for (const f of b.runtimeListeners) f({ type: "deskhand-event", url: "https://a.test/", event: {} }, { tab: { id: a } }, () => {}); } catch (_) { threw = true; }
  check("#73: a page event on a port that has closed does not throw", !threw);
}
{
  // the page agent of a background tab waits by the worker's clock (its page's timers are slowed): only a page agent of a tab, and never long
  const b = makeBrowser();
  const nap = (sender, ms) => new Promise((r) => { let kept = false; const t = Date.now(); for (const f of b.runtimeListeners) kept = f({ type: "deskhand-sleep", ms }, sender, (x) => r({ x, took: Date.now() - t })) === true || kept; if (!kept) r({ x: undefined }); });
  const woke = await nap({ id: "fakeextid", tab: { id: 1 } }, 60);
  check("a page agent's wait is answered", woke.x === true, JSON.stringify(woke));
  const long = await nap({ id: "fakeextid", tab: { id: 1 } }, 3_600_000);
  check("a wait is a second at most", long.x === true && long.took < 1500, JSON.stringify(long));
  check("another extension's or an extension page's wait is not answered", (await nap({ id: "other", tab: { id: 1 } }, 1)).x === undefined && (await nap({ id: "fakeextid" }, 1)).x === undefined);
}
{
  // released is forgotten when the daemon goes away (a new session starts with nothing let go)
  const b = makeBrowser();
  const options = { id: "fakeextid", url: "chrome-extension://fakeextid/options.html" };
  const send = (m, sender) => new Promise((res) => { for (const f of b.runtimeListeners) f(m, sender, res); setTimeout(() => res("no answer"), 100); });
  b.pageAnswer = async () => ({ ok: {} });
  const t = (await ask(b, { cmd: "open_tab", url: "https://rel.test/" })).ok.tab;
  await send({ type: "deskhand-cleanup" }, options);
  check("#73: a tab let go by Clean up is refused for writes", (await ask(b, { cmd: "click", tab: t, el: "1" })).err === "not_found");
  b.port().drop();
  await until(() => b.ports.length === 2);
  check("#73: after the daemon went away and came back it no longer is: the mark does not outlive the session", (await ask(b, { cmd: "click", tab: t, el: "1" })).err !== "not_found");
}
{
  // declined (the person closed the debugging bar) is forgotten with the tab: by revert with close, and by the tab going away
  for (const how of ["revert", "removed"]) {
    const b = makeBrowser();
    b.switchOn = true;
    const t = (await ask(b, { cmd: "open_tab", url: "https://d.test/" })).ok.tab;
    b.detachListeners.forEach((f) => f({ tabId: t }, "canceled_by_user")); // declined
    b.attached.delete(t);
    check(`#73 (${how}): while declined the tab is not attached again`, (await ask(b, { cmd: "page_errors", tab: t })).err === "unavailable" && !b.attached.has(t));
    const url = b.tabs.get(t).url;
    if (how === "revert") await ask(b, { cmd: "revert", tab: t, close: true }); else { b.tabs.delete(t); b.tabGone.forEach((f) => f(t)); }
    b.tabs.set(t, { id: t, windowId: 1, index: 0, active: false, status: "complete", title: "", url }); // (the fake reuses the id, which a browser does not)
    await ask(b, { cmd: "select", tab: t });
    check(`#73 (${how}): a tab that comes back is attached to, not held back by the old decline`, b.attached.has(t));
  }
}

console.log(failed === 0 ? "\nall checks passed" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
