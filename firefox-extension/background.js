// Zen/Firefox page capture bridge. This is deliberately separate from the
// Chrome extension: Firefox has no chrome.debugger or tabGroups API, and a
// second connection to the Chrome bridge would displace Chrome's live link.

const HOST = "dev.deskhand.zen";
let port = null;
let retry = null;
/** Consecutive links that dropped before carrying anything; sets the backoff. */
let failures = 0;
/** What the last link did, for the server's doctor report. */
const link = { connectedAt: 0, lastDisconnect: null, lastError: null, connects: 0 };
// The first retries are quick, so a restarted or re-elected server is picked
// up within a second or two. Each attempt starts a native host process, so
// with no Deskhand server running they slow down to one every RETRY_MAX_MS,
// which stays under the server's wait for a link (ZenCaptureBridge.swift).
const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 4_000;
/** A link that lasted this long reached a server: the next drop retries quickly. */
const STABLE_LINK_MS = 3_000;

function connect() {
  if (port) return;
  if (retry !== null) {
    clearTimeout(retry);
    retry = null;
  }
  let next;
  try {
    next = browser.runtime.connectNative(HOST);
  } catch (error) {
    link.lastError = String(error && error.message ? error.message : error);
    scheduleReconnect();
    return;
  }
  port = next;
  link.connectedAt = Date.now();
  link.connects += 1;
  next.onMessage.addListener((message) => {
    failures = 0;
    void handle(message, next);
  });
  next.onDisconnect.addListener((disconnected) => {
    if (port !== next) return;
    port = null;
    const error = (disconnected && disconnected.error) || browser.runtime.lastError;
    link.lastDisconnect = Date.now();
    link.lastError = error && error.message ? error.message : null;
    if (Date.now() - link.connectedAt >= STABLE_LINK_MS) failures = 0;
    void cleanupAllGlows();
    // No manifest for the host, or not allowed for this add-on: retrying in
    // seconds cannot help. The minute alarm notices a later install.
    if (/not found|no such native application|forbidden|not allowed/i.test(link.lastError || "")) return;
    scheduleReconnect();
  });
}

function scheduleReconnect() {
  if (retry !== null) return;
  const delay = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** failures);
  failures += 1;
  retry = setTimeout(() => {
    retry = null;
    connect();
  }, delay);
}

async function activePage() {
  const window = await browser.windows.getLastFocused({ populate: false });
  if (!window || typeof window.id !== "number") throw new Error("Zen has no browser window");
  const tabs = await browser.tabs.query({ active: true, windowId: window.id });
  const tab = tabs[0];
  if (!tab || typeof tab.id !== "number") throw new Error("Zen has no active tab");
  return { window, tab };
}

const GLOW_ID = "deskhand-tab-glow";
const GLOW_TTL_MS = 10_000;
const glowLeases = new Map();

async function showCaptureGlow(tabId, token) {
  glowLeases.set(tabId, { token, expiresAt: Date.now() + GLOW_TTL_MS });
  try {
    await browser.tabs.executeScript(tabId, {
      runAt: "document_end",
      code: `(() => {
        const id = ${JSON.stringify(GLOW_ID)};
        const token = ${JSON.stringify(token)};
        let glow = document.getElementById(id);
        if (!glow) {
          glow = document.createElement("div");
          glow.id = id;
          glow.setAttribute("aria-hidden", "true");
          glow.textContent = "Deskhand is using this tab";
          (document.documentElement || document.body).appendChild(glow);
        }
        glow.dataset.deskhandLease = token;
        Object.assign(glow.style, {
          position: "fixed", inset: "0", zIndex: "2147483647",
          boxSizing: "border-box", border: "2px solid rgba(184,174,255,.95)",
          borderRadius: "8px",
          boxShadow: "inset 0 0 14px rgba(154,139,255,.8), 0 0 18px rgba(154,139,255,.65)",
          color: "white", font: "600 12px/1.2 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif",
          padding: "8px 10px", textAlign: "right",
          textShadow: "0 1px 3px rgba(0,0,0,.8)", pointerEvents: "none"
        });
      })();`,
    });
  } catch {
    // Firefox's own pages refuse injection. Capture still works when allowed.
    glowLeases.delete(tabId);
  }
}

async function hideCaptureGlow(tabId, token = null) {
  const lease = glowLeases.get(tabId);
  if (token !== null && lease && lease.token !== token) return false;
  glowLeases.delete(tabId);
  const results = await browser.tabs.executeScript(tabId, {
    runAt: "document_end",
    code: `(() => {
      const glow = document.getElementById(${JSON.stringify(GLOW_ID)});
      if (!glow || !(${JSON.stringify(token)} === null || glow.dataset.deskhandLease === ${JSON.stringify(token)})) return false;
      glow.remove();
      return true;
    })();`,
  }).catch(() => []);
  return Array.isArray(results) && results.some(Boolean);
}

async function cleanupAllGlows() {
  const leases = [...glowLeases.entries()];
  glowLeases.clear();
  await Promise.all(leases.map(([tabId, lease]) => hideCaptureGlow(tabId, lease.token)));
}

async function sweepExpiredGlows(now = Date.now()) {
  const expired = [...glowLeases.entries()].filter(([, lease]) => lease.expiresAt <= now);
  await Promise.all(expired.map(([tabId, lease]) => hideCaptureGlow(tabId, lease.token)));
}

async function cleanupStaleGlows(now = Date.now()) {
  const tabs = await browser.tabs.query({});
  let preserved = 0;
  let cleaned = 0;
  await Promise.all(tabs.filter((tab) => typeof tab.id === "number").map(async (tab) => {
    const lease = glowLeases.get(tab.id);
    if (lease && lease.expiresAt > now) {
      preserved += 1;
      return;
    }
    if (await hideCaptureGlow(tab.id)) cleaned += 1;
  }));
  return { tabsScanned: tabs.length, cleaned, preserved };
}

async function reconcileStaleGlows() {
  const tabs = await browser.tabs.query({});
  await Promise.all(tabs.filter((tab) => typeof tab.id === "number").map((tab) => hideCaptureGlow(tab.id)));
}

async function captureActivePage(token) {
  const { window, tab } = await activePage();
  await showCaptureGlow(tab.id, token);
  try {
    const dataUrl = await browser.tabs.captureVisibleTab(window.id, { format: "png" });
    const match = /^data:(image\/(?:png|jpeg));base64,(.+)$/s.exec(dataUrl || "");
    if (!match) throw new Error("Zen returned an invalid screenshot");
    return {
      data: match[2],
      mimeType: match[1],
      windowId: window.id,
      tabId: tab.id,
      title: tab.title || "",
      url: tab.url || ""
    };
  } finally {
    await hideCaptureGlow(tab.id, token);
  }
}

// The page readers in page-scripts.js are copied from the Chrome extension and
// speak the DevTools protocol's Runtime.evaluate. Answer it with
// tabs.executeScript, which runs the same expression in the page, so both
// browsers return one payload shape.
async function send(tabId, method, params) {
  return evaluateIn(tabId, undefined, method, params);
}

/** `send` for one frame, so the shared readers run inside it. */
const frameTransport = (frameId) => {
  const transport = (tabId, method, params) => evaluateIn(tabId, frameId, method, params);
  transport.trustedInput = true;
  return transport;
};

const sleep = (ms) => new Promise((resume) => setTimeout(resume, ms));
/** How long a page reader waits for a navigation to put a document in place. */
const NAVIGATION_GRACE_MS = 5_000;

async function evaluateIn(tabId, frameId, method, params) {
  if (method !== "Runtime.evaluate") return emulateInput(tabId, frameId, method, params);
  const unreadable = "Zen does not let extensions read this page (a Zen, add-on or store page)";
  // Firefox's default, document_idle, holds every script until the page's
  // last image, ad or long poll finishes, or a second passes: about a second
  // per call on most real sites. The DOM is complete at document_end.
  const target = frameId === undefined ? { runAt: "document_end" } : { frameId, runAt: "document_end" };
  const deadline = Date.now() + NAVIGATION_GRACE_MS;
  // Between a navigation starting and the new document existing, Firefox
  // answers with no result or a host-permission error, which would read as a
  // page Zen protects. While the tab is loading, wait for the document instead.
  const loading = async () => {
    try { return (await browser.tabs.get(tabId)).status === "loading"; } catch { return false; }
  };
  while (true) {
    let results;
    try {
      results = await browser.tabs.executeScript(tabId, { code: params.expression, ...target });
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      if (/missing host permission|cannot access|privileged|no window matching|frame not found/i.test(message)) {
        if (Date.now() < deadline && await loading()) { await sleep(100); continue; }
        if (await loading()) throw new Error("the page is still loading in Zen — retry in a moment");
        throw new Error(unreadable);
      }
      // Firefox reports most failures as one generic message, so check whether
      // any script runs here to say which side failed.
      const probe = await browser.tabs.executeScript(tabId, { code: "1", ...target }).then(
        (answer) => Array.isArray(answer) && answer[0] === 1, () => false);
      throw new Error(probe
        ? `the page reader failed in Zen (scripts do run in this tab): ${message}`
        : `Zen would not run a script in this tab: ${message}`);
    }
    if (Array.isArray(results) && results.length > 0) return { result: { value: results[0] } };
    // Zen's own pages answer with no frame result instead of refusing; so does
    // a tab between documents.
    if (Date.now() < deadline && await loading()) { await sleep(100); continue; }
    if (await loading()) throw new Error("the page is still loading in Zen — retry in a moment");
    throw new Error(unreadable);
  }
}

/**
 * The tab a page reader targets, after the user's site rules allow it. Zen
 * unloads idle tabs; one Deskhand opened or was told to drive is loaded again
 * in the background, but the user's other tabs are left asleep.
 */
async function readableTab(params) {
  const tabId = params.tabId;
  if (!Number.isInteger(tabId)) throw new Error("missing tabId");
  let tab;
  try {
    tab = await browser.tabs.get(tabId);
  } catch {
    throw new Error(`no Zen tab ${tabId} — list Zen's tabs again`);
  }
  allowSite(tab.url || "", params.sites);
  if (tab.discarded && params.wake !== false) {
    if (!(await drivenTab(tabId))) {
      throw new Error(`Zen tab ${tabId} is unloaded (asleep). Take it over with browser_use_tab to load it `
        + "in the background, or ask the user to open it");
    }
    tab = await wakeTab(tabId);
    allowSite(tab.url || "", params.sites);
  }
  return tab;
}

/** Load an unloaded tab in the background and wait for its document. */
async function wakeTab(tabId) {
  const loaded = navigationSettled(tabId);
  await browser.tabs.reload(tabId);
  await loaded;
  const tab = await browser.tabs.get(tabId);
  if (tab.discarded) {
    throw new Error(`Zen did not load unloaded tab ${tabId} in the background — ask the user to open it`);
  }
  return tab;
}

/**
 * Resolves when the tab's top-level document next reaches DOMContentLoaded (or
 * a same-document navigation lands, or the load fails), or after `budgetMs`.
 * Start it before the navigation so its events cannot be missed; `tabId` may
 * be a promise, for a tab that is being created, and events that arrive
 * before it resolves still count.
 */
function navigationSettled(tabId, budgetMs = 10_000, url = null) {
  const nav = browser.webNavigation;
  return new Promise((resolve) => {
    const started = Date.now();
    let target = Number.isInteger(tabId) ? tabId : null;
    const early = [];
    let finished = false;
    const consider = (details, status, same) => {
      if (details.tabId !== target || details.frameId !== 0) return;
      // The old document's own pushState or hash change is not this navigation.
      if (same && url !== null && details.url !== url) return;
      if (status === "failed" && /2152398850|NS_BINDING_ABORTED/.test(String(details.error))) {
        // Firefox aborts and restarts a load before committing it. An abort
        // that leaves the tab idle is a download, an empty response or a
        // stop instead: say so rather than wait out the budget.
        setTimeout(() => {
          browser.tabs.get(target).then((tab) => {
            if (tab.status !== "loading") finish({ status: "stopped" });
          }, () => finish({ status: "failed", error: "the tab closed" }));
        }, 750);
        return;
      }
      finish({ status, ...(details.error ? { error: details.error } : {}) });
    };
    const events = [
      [nav.onDOMContentLoaded, "loaded", false], [nav.onReferenceFragmentUpdated, "loaded", true],
      [nav.onHistoryStateUpdated, "loaded", true], [nav.onErrorOccurred, "failed", false],
    ];
    const listeners = events.map(([event, status, same]) => {
      const listener = (details) => (target === null ? early.push([details, status, same]) : consider(details, status, same));
      event.addListener(listener);
      return [event, listener];
    });
    const timer = setTimeout(() => finish({ status: "timeout" }), budgetMs);
    if (target === null) {
      Promise.resolve(tabId).then((id) => {
        target = id;
        for (const [details, status, same] of early.splice(0)) consider(details, status, same);
      }, () => finish({ status: "failed", error: "the tab was not created" }));
    }
    function finish(outcome) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      for (const [event, listener] of listeners) event.removeListener(listener);
      resolve({ ...outcome, elapsedMs: Date.now() - started });
    }
  });
}

/** Refuse a URL the user's site rules block, or would ask about. */
function allowSite(url, rules) {
  let origin = url;
  try { origin = new URL(url).origin; } catch {}
  const rule = siteRule(rules, url);
  if (rule === "block") throw new Error(`${origin} is blocked by the user's site rules`);
  if (rule === "ask") throw new Error(`${origin} needs the user's approval, which Zen cannot ask for yet`);
}

// ── acting ──────────────────────────────────────────────────────────────────
//
// Every Zen tab is the user's, so Deskhand navigates only tabs it opened itself;
// a navigation would otherwise throw away whatever the user had on the page.
// Filling and typing change fields without submitting, and the tab glows while
// Deskhand does it.

const AGENT_TABS_KEY = "zenAgentTabs";
// The user's tabs Deskhand was told to drive (browser_use_tab). Like Chrome, an
// adopted tab may be navigated, but closing it only hands it back.
const ADOPTED_TABS_KEY = "zenAdoptedTabs";

async function storedList(key) {
  const stored = await browser.storage.session.get(key);
  return (stored && stored[key]) || [];
}

const agentTabs = () => storedList(AGENT_TABS_KEY);
const adoptedTabs = () => storedList(ADOPTED_TABS_KEY);

// Commands run concurrently and so do tab events, and each change to a list is
// a read then a write: run them one at a time so none is lost.
let listWrites = Promise.resolve();
function updateList(key, change) {
  const next = listWrites.then(async () => {
    const list = await storedList(key);
    const changed = change(list);
    await browser.storage.session.set({ [key]: changed });
    return changed;
  });
  listWrites = next.catch(() => {});
  return next;
}

// Which MCP session (session_id) each driven tab belongs to, so one task's
// browser_close_all_tabs leaves another task's tabs alone, as in Chrome.
const TAB_SESSIONS_KEY = "zenTabSessions";
const DEFAULT_SESSION = JSON.stringify(["", ""]);
// Chrome scopes tabs by MCP process (clientId) and then by session_id; so does Zen.
const sessionOf = (params) => JSON.stringify([
  typeof params.clientId === "string" ? params.clientId : "",
  typeof params.sessionId === "string" ? params.sessionId : "",
]);
async function tabSessions() {
  const stored = await browser.storage.session.get(TAB_SESSIONS_KEY);
  return (stored && stored[TAB_SESSIONS_KEY]) || {};
}
function setTabSession(tabId, session) {
  return updateList(TAB_SESSIONS_KEY, (map) => {
    const next = { ...(Array.isArray(map) ? {} : map) };
    if (session === null) delete next[tabId]; else next[tabId] = session;
    return next;
  });
}

const addAgentTab = async (tabId, session = DEFAULT_SESSION) => {
  // The session first: a close_all in between then sees no tab rather than an
  // agent tab with no owner.
  await setTabSession(tabId, session);
  await updateList(AGENT_TABS_KEY, (list) => (list.includes(tabId) ? list : [...list, tabId]));
};
const forgetTab = async (tabId) => {
  await updateList(AGENT_TABS_KEY, (list) => list.filter((id) => id !== tabId));
  await updateList(ADOPTED_TABS_KEY, (list) => list.filter((id) => id !== tabId));
  await setTabSession(tabId, null);
};

/** Whether Deskhand opened the tab or was told to drive it. */
async function drivenTab(tabId) {
  return (await agentTabs()).includes(tabId) || (await adoptedTabs()).includes(tabId);
}

// A tab a page Deskhand opened opens by itself (window.open, a redirect to a
// new tab) is Deskhand's too, in the same session, so it can be read,
// navigated and closed. Tabs opened from the user's own tabs, adopted ones
// included, stay the user's unless Deskhand's own click opened them.
browser.tabs.onCreated.addListener((tab) => {
  if (typeof tab.id !== "number" || typeof tab.openerTabId !== "number") return;
  void (async () => {
    if (!(await agentTabs()).includes(tab.openerTabId)) return;
    // A tab opened from an agent tab the user is looking at is the user's:
    // they middle-clicked or chose "Open Link in New Tab".
    const opener = await browser.tabs.get(tab.openerTabId).catch(() => null);
    if (!opener || opener.active) return;
    const session = (await tabSessions())[tab.openerTabId];
    await addAgentTab(tab.id, typeof session === "string" ? session : DEFAULT_SESSION);
  })().catch(() => {});
});
browser.tabs.onRemoved.addListener((tabId) => { void forgetTab(tabId).catch(() => {}); });

async function useZenTab(params) {
  const tab = await readableTab({ ...params, wake: false });
  const asleep = tab.discarded === true;
  if (await drivenTab(tab.id)) {
    const current = asleep ? await wakeTab(tab.id) : tab;
    return { tabId: current.id, title: current.title, url: current.url, adopted: false, ...(asleep ? { woken: true } : {}) };
  }
  // Taking a tab over is the user's go-ahead to load it if Zen unloaded it.
  // Wake it first, so a tab that will not load is not left adopted.
  const current = asleep ? await wakeTab(tab.id) : tab;
  await setTabSession(tab.id, sessionOf(params));
  await updateList(ADOPTED_TABS_KEY, (list) => (list.includes(tab.id) ? list : [...list, tab.id]));
  return { tabId: current.id, title: current.title, url: current.url, adopted: true, ...(asleep ? { woken: true } : {}) };
}

async function releaseZenTab(params) {
  if (!(await adoptedTabs()).includes(params.tabId)) throw new Error(`Deskhand is not driving Zen tab ${params.tabId}`);
  await updateList(ADOPTED_TABS_KEY, (list) => list.filter((tabId) => tabId !== params.tabId));
  await setTabSession(params.tabId, null);
  return { released: params.tabId };
}

async function withGlow(tabId, action) {
  const token = `act-${tabId}-${Date.now()}`;
  await showCaptureGlow(tabId, token);
  try {
    return await action();
  } finally {
    await hideCaptureGlow(tabId, token);
  }
}

async function openZenTab(params) {
  const url = params.url || "about:blank";
  allowSite(url, params.sites);
  const creating = browser.tabs.create({ url, active: false });
  // Answer once the page has a document, so the next read sees it rather than
  // an empty tab; a slow page is still usable before its images finish.
  const settled = url === "about:blank" ? null : navigationSettled(creating.then((created) => created.id));
  const tab = await creating;
  await addAgentTab(tab.id, sessionOf(params));
  const navigation = settled ? await settled : null;
  return { tabId: tab.id, url, ...(navigation ? { navigation } : {}) };
}

async function navigateZenTab(params) {
  if (!Number.isInteger(params.tabId)) throw new Error("missing tabId");
  if (typeof params.url !== "string" || !params.url) throw new Error("missing url");
  if (!(await drivenTab(params.tabId))) {
    throw new Error(`Zen tab ${params.tabId} is the user's: Deskhand only navigates tabs Deskhand opened in Zen, `
      + "or the user's tabs taken over with browser_use_tab — open one with browser_open_tab");
  }
  allowSite(params.url, params.sites);
  const settled = navigationSettled(params.tabId, 10_000, params.url);
  await browser.tabs.update(params.tabId, { url: params.url });
  const navigation = await settled;
  return { tabId: params.tabId, url: params.url, navigation };
}

/** How long a click waits to see whether it opened a tab. */
const OPENED_TAB_WAIT_MS = 250;
const OPENED_LINK_TAB_WAIT_MS = 1_500;

/**
 * A click as page events. Zen extensions cannot send real mouse input, so the
 * shared target lookup and event sequence run without the Chrome real-input
 * attempt; pages that ignore untrusted events will not respond. A tab the click
 * opens becomes Deskhand's, and Zen's selected tab is put back so the user's
 * view does not jump to it.
 */
async function clickZenElement(params) {
  if (params.index === undefined && params.expectLabel !== undefined) throw new Error("expect_label needs an index from browser_snapshot");
  if (params.index === undefined && (params.x !== undefined || params.y !== undefined)) {
    throw new Error("Zen clicks need an index from browser_snapshot: a click at coordinates needs real mouse input, which Zen extensions cannot send");
  }
  if (!Number.isInteger(params.index) || params.index < 0) throw new Error("index must be an element index from browser_snapshot");
  const tab = await readableTab(params);
  return withGlow(tab.id, async () => {
    const found = await evaluateValue(tab.id, CLICK_TARGET_JS(params.index, params.expectLabel), "click failed");
    // The lookup arms a real-input probe for Chrome; Zen never sends real input.
    await evaluateValue(tab.id, CLICK_PROBE_JS(true), "click failed").catch(() => {});
    if (!found.ok) throw new Error(found.reason || "click failed");
    const [selected] = await browser.tabs.query({ active: true, windowId: tab.windowId });
    const opened = [];
    const onCreated = (created) => { if (created.openerTabId === tab.id) opened.push(created); };
    browser.tabs.onCreated.addListener(onCreated);
    try {
      const fired = await evaluateValue(tab.id, CLICK_EVENTS_JS(params.index), "click failed");
      if (!fired.ok) throw new Error(fired.reason || "click failed");
      const until = Date.now() + (found.href ? OPENED_LINK_TAB_WAIT_MS : OPENED_TAB_WAIT_MS);
      while (!opened.length && Date.now() < until) await sleep(50);
    } finally {
      browser.tabs.onCreated.removeListener(onCreated);
    }
    const session = (await tabSessions())[tab.id];
    for (const created of opened) await addAgentTab(created.id, typeof session === "string" ? session : sessionOf(params));
    // Zen selects a link's new tab a moment after creating it, so watch for
    // that before putting the user's tab back in front.
    let restoredSelection = false;
    if (opened.length && selected && typeof selected.id === "number" && !opened.some((created) => created.id === selected.id)) {
      const until = Date.now() + OPENED_TAB_WAIT_MS;
      while (Date.now() < until) {
        const [now] = await browser.tabs.query({ active: true, windowId: tab.windowId });
        if (now && now.id !== selected.id && opened.some((created) => created.id === now.id)) {
          restoredSelection = await browser.tabs.update(selected.id, { active: true }).then(() => true, () => false);
          break;
        }
        await sleep(25);
      }
    }
    return {
      ok: true, tag: found.tag, href: found.href, x: found.x, y: found.y, route: "page-events",
      why: "Zen extensions cannot send real mouse input", target: describeTarget(params.index, found),
      ...(opened.length ? { openedTabIds: opened.map((created) => created.id), restoredSelection } : {}),
    };
  });
}

async function hoverZenElement(params) {
  if (!Number.isInteger(params.index) || params.index < 0) throw new Error("index must be an element index from browser_snapshot");
  const tab = await readableTab(params);
  return withGlow(tab.id, async () => {
    const found = await evaluateValue(tab.id, CLICK_TARGET_JS(params.index, params.expectLabel), "hover failed");
    await evaluateValue(tab.id, CLICK_PROBE_JS(true), "hover failed").catch(() => {});
    if (!found.ok) throw new Error(found.reason || "hover failed");
    const fired = await evaluateValue(tab.id, HOVER_EVENTS_JS(params.index), "hover failed");
    if (!fired.ok) throw new Error(fired.reason || "hover failed");
    return {
      hovered: true, x: found.x, y: found.y, route: "page-events",
      why: "Zen extensions cannot send real mouse input", target: describeTarget(params.index, found),
    };
  });
}

async function selectZenOption(params) {
  const tab = await readableTab(params);
  return withGlow(tab.id, () => selectOption(tab.id, params.index, params.values, params.expectLabel));
}

/** Any tab, background ones included: tabs.captureTab renders it on demand. */
async function screenshotZenTab(params) {
  const tab = await readableTab(params);
  const dataUrl = await browser.tabs.captureTab(tab.id, { format: "png" });
  const match = /^data:image\/png;base64,(.+)$/s.exec(dataUrl || "");
  if (!match) throw new Error("Zen returned no image for this tab");
  const size = await evaluateValue(tab.id, "({ width: innerWidth, height: innerHeight })", "could not measure the page").catch(() => ({}));
  return { data: match[1], cssWidth: size.width || 0, cssHeight: size.height || 0, title: tab.title || "", url: tab.url || "" };
}

/**
 * Close every tab this session opened in Zen and hand back every tab it drove.
 * Another session's tabs are left alone.
 */
async function closeAllZenTabs(params) {
  const session = sessionOf(params);
  const sessions = await tabSessions();
  const mine = (tabId) => (typeof sessions[tabId] === "string" ? sessions[tabId] : DEFAULT_SESSION) === session;
  const opened = (await agentTabs()).filter(mine);
  const driven = (await adoptedTabs()).filter(mine);
  let closed = 0;
  const warnings = [];
  for (const tabId of opened) {
    try {
      await browser.tabs.remove(tabId);
      closed += 1;
    } catch (error) {
      warnings.push(`tab ${tabId}: ${error && error.message ? error.message : error}`);
    }
    await forgetTab(tabId);
  }
  for (const tabId of driven) await forgetTab(tabId);
  return { browser: "zen", closed, released: driven.length, warnings };
}

// ── page events in place of DevTools input ──────────────────────────────────
//
// The shared form engine opens and picks combobox options with the DevTools
// Input domain. Zen has none, so those calls become page events at the same
// point, and text goes in through the editor (a trusted input event in
// Firefox), the way browser_type inserts it.

const ZEN_INPUT_JS = (method, params) => `(() => {
  const method = ${JSON.stringify(method)};
  const p = ${JSON.stringify(params)};
  const dom = (${pageDomInPage.toString()})();
  let active = document.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
  if (method === "Input.insertText") {
    const el = active;
    if (!el || el === document.body || el === document.documentElement) return { ok: false, reason: "nothing editable is focused" };
    if (document.execCommand("insertText", false, p.text)) return { ok: true };
    if (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA") return { ok: false, reason: "the focused element did not take the text" };
    const proto = el.tagName === "INPUT" ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, el.value.slice(0, start) + p.text + el.value.slice(end));
    el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: p.text }));
    return { ok: true };
  }
  if (method === "Input.dispatchKeyEvent") {
    const type = p.type === "keyUp" ? "keyup" : "keydown";
    (active || document.body).dispatchEvent(new KeyboardEvent(type, {
      key: p.key, code: p.code, keyCode: p.windowsVirtualKeyCode, which: p.windowsVirtualKeyCode,
      bubbles: true, cancelable: true, composed: true,
    }));
    return { ok: true };
  }
  const el = dom.hit(p.x, p.y);
  if (!el) return { ok: false, reason: "nothing is drawn at that point" };
  const base = { bubbles: true, cancelable: true, composed: true, view: window, clientX: p.x, clientY: p.y, button: 0 };
  const pointer = { pointerId: 1, pointerType: "mouse", isPrimary: true, width: 1, height: 1 };
  const fire = (Type, type, init) => el.dispatchEvent(new Type(type, { ...base, ...init }));
  if (p.type === "mouseMoved") {
    fire(PointerEvent, "pointerover", { ...pointer, buttons: 0 });
    fire(MouseEvent, "mouseover", { buttons: 0 });
    fire(PointerEvent, "pointermove", { ...pointer, buttons: 0 });
    fire(MouseEvent, "mousemove", { buttons: 0 });
  } else if (p.type === "mousePressed") {
    const down = fire(PointerEvent, "pointerdown", { ...pointer, buttons: 1, pressure: 0.5 });
    // A real press focuses what it lands on unless the page cancels it.
    if (down && fire(MouseEvent, "mousedown", { buttons: 1, detail: 1 })) {
      const focusable = el.closest("input,textarea,select,button,a[href],[tabindex],[contenteditable=''],[contenteditable=true]");
      if (focusable && focusable !== active) focusable.focus?.();
    }
  } else if (p.type === "mouseReleased") {
    fire(PointerEvent, "pointerup", { ...pointer, buttons: 0 });
    fire(MouseEvent, "mouseup", { buttons: 0, detail: 1 });
    fire(PointerEvent, "click", { ...pointer, buttons: 0, detail: 1 });
  }
  return { ok: true };
})()`;

async function emulateInput(tabId, frameId, method, params) {
  if (!["Input.dispatchMouseEvent", "Input.dispatchKeyEvent", "Input.insertText"].includes(method)) {
    throw new Error(`${method} is not available in Zen`);
  }
  const { result } = await evaluateIn(tabId, frameId, "Runtime.evaluate", { expression: ZEN_INPUT_JS(method, params) });
  if (!result.value || result.value.ok !== true) throw new Error((result.value && result.value.reason) || `${method} failed in Zen`);
  return {};
}

// The form engine fills comboboxes only through a transport that answers the
// Input domain; Zen's answers it with the page events above.
send.trustedInput = true;

// ── return_state, as Chrome returns it ──────────────────────────────────────

/** Poll for a visible selector match, like Chrome's waitForReadiness. */
async function waitForZenReadiness(p) {
  validateReadiness(p);
  const start = Date.now();
  const deadline = start + (p.waitTimeoutMs ?? 8000);
  const outcome = (status, extra = {}) => ({
    status, condition: "visible_selector", selector: p.waitForSelector, elapsedMs: Date.now() - start, ...extra,
  });
  const expression = `(${visibleSelectorInPage.toString()})(${JSON.stringify(p.waitForSelector)}, ${isElementVisibleInPage.toString()}, (${pageDomInPage.toString()})())`;
  while (true) {
    // The action may have navigated: recheck the site rules on every look.
    const tab = await readableTab({ ...p, wake: false });
    let value;
    try {
      value = (await send(tab.id, "Runtime.evaluate", { expression })).result.value;
    } catch (error) {
      if (Date.now() >= deadline) return outcome("error", { error: error.message || "evaluate failed" });
      await sleep(Math.min(100, deadline - Date.now()));
      continue;
    }
    if (value && value.error) return outcome("error", { error: value.error });
    if (value && value.met === true) return outcome("met");
    if (Date.now() >= deadline) return outcome("timeout", value && value.frames ? { frames: value.frames } : {});
    await sleep(Math.min(100, deadline - Date.now()));
  }
}

/** Navigation settling is only a heuristic; a complete tab says nothing about SPAs. */
async function settleZenTab(tabId, pauseMs = 350, loadBudgetMs = 8000) {
  const start = Date.now();
  await sleep(pauseMs);
  const deadline = Date.now() + loadBudgetMs;
  while (true) {
    const tab = await browser.tabs.get(tabId);
    if (tab.status !== "loading") return { status: "not_requested", condition: "document_load", elapsedMs: Date.now() - start };
    if (Date.now() >= deadline) return { status: "timeout", condition: "document_load", elapsedMs: Date.now() - start };
    await sleep(Math.min(150, deadline - Date.now()));
  }
}

/** Attach the page as it stands after an action, when return_state asks for it. */
async function withZenState(p, result) {
  if (p.returnState !== true) return result;
  const tabId = Number.isInteger(result && result.tabId) ? result.tabId : p.tabId;
  const readiness = p.waitForSelector !== undefined
    ? await waitForZenReadiness({ ...p, tabId })
    : await settleZenTab(tabId);
  const tab = await readableTab({ ...p, tabId, wake: false });
  return { ...result, readiness, snapshot: await snapshot(tab.id, { changesOnly: p.changesOnly === true, caller: await callerKey(sessionOf(p)) }) };
}

// Files arrive base64 in chunks, because native messaging caps each message
// from the server near 1 MB. Each upload's chunks are used once.
const uploads = new Map();
const UPLOAD_MAX_BASE64 = Math.ceil((25 * 1024 * 1024) / 3) * 4;
const MIME_TYPES = {
  pdf: "application/pdf", doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  odt: "application/vnd.oasis.opendocument.text", rtf: "application/rtf", txt: "text/plain", md: "text/markdown",
  csv: "text/csv", json: "application/json", zip: "application/zip",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
};
const mimeFor = (name) => MIME_TYPES[String(name).split(".").pop().toLowerCase()] || "";

function receiveUploadChunk(params) {
  if (typeof params.uploadId !== "string" || !params.uploadId) throw new Error("missing uploadId");
  if (!Number.isInteger(params.seq) || params.seq < 0 || typeof params.data !== "string") throw new Error("invalid upload chunk");
  const chunks = uploads.get(params.uploadId) || [];
  chunks[params.seq] = params.data;
  uploads.set(params.uploadId, chunks);
  let size = 0;
  for (const list of uploads.values()) for (const chunk of list) size += chunk ? chunk.length : 0;
  if (size > UPLOAD_MAX_BASE64) {
    uploads.clear();
    throw new Error("upload data exceeds 25 MB");
  }
  return { received: chunks.filter(Boolean).length };
}

/** Attach files to exactly the snapshotted file input, then report what it holds. */
const ZEN_UPLOAD_JS = (index, identity, files) => `(() => {
  const el = ${UPLOAD_OBJECT_JS(index, identity)};
  if (!el) return { ok: false, reason: "stale, ambiguous or non-file target — call browser_snapshot again" };
  const files = ${JSON.stringify(files)};
  if (!el.multiple && files.length > 1) return { ok: false, reason: "this file input accepts only one file" };
  const transfer = new DataTransfer();
  for (const file of files) {
    const binary = atob(file.data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    transfer.items.add(new File([bytes], file.name, { type: file.type }));
  }
  el.files = transfer.files;
  el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true, live: [...el.files].map((f) => ({ name: f.name, size: f.size })), multiple: el.multiple, accept: el.accept || null };
})()`;

async function uploadZenFiles(params) {
  if (!Number.isInteger(params.index) || params.index < 0) throw new Error("index must be an element index from browser_snapshot");
  const files = params.files;
  if (!Array.isArray(files) || !files.length) throw new Error("files must be a non-empty list");
  const received = files.map((file) => {
    const chunks = uploads.get(file.uploadId);
    uploads.delete(file.uploadId);
    return chunks;
  });
  const payload = files.map((file, i) => {
    const chunks = received[i] ? Array.from(received[i]) : [];
    if (!chunks.length || chunks.some((chunk) => typeof chunk !== "string")) {
      throw new Error("upload data is incomplete — attach the file again");
    }
    return { name: file.name, type: mimeFor(file.name), data: chunks.join("") };
  });
  const tab = await readableTab(params);
  if (tab.status === "loading") throw new Error("navigation in progress — observe the committed page before attachment");
  const key = "uploadSnapshot:" + tab.id;
  const identity = (await browser.storage.session.get(key))[key];
  if (!identity || identity.url !== (tab.url || "").split("#")[0]) throw new Error("stale upload snapshot — call browser_snapshot");
  const expected = files.map((file) => ({ name: file.name, size: file.size }));
  const unverified = (detail) => ({
    status: "attachment_unverified", attachmentAttempted: true, index: params.index,
    message: "Attachment was attempted; inspect the application before any retry. " + detail,
  });
  return withGlow(tab.id, async () => {
    let observed;
    try {
      observed = await evaluateValue(tab.id, ZEN_UPLOAD_JS(params.index, identity, payload), "attachment failed");
    } catch (error) {
      return unverified(error && error.message ? error.message : "verification unavailable");
    }
    if (!observed.ok) throw new Error(observed.reason || "attachment failed");
    const keys = (list) => JSON.stringify(list.map((file) => [file.name, file.size]).sort());
    if (!Array.isArray(observed.live) || keys(observed.live) !== keys(expected)) {
      return unverified("selection metadata did not match the requested names and byte sizes");
    }
    return {
      status: "selected", index: params.index, selectedCount: expected.length, files: expected,
      inputCleared: false, multiple: observed.multiple === true, accept: observed.accept || null,
    };
  });
}

/**
 * A key press as page events, then the key's default effect, which untrusted
 * events never get: Backspace deletes, Enter breaks a line or submits the
 * field's form, Tab moves focus. A page that cancels the keydown keeps it.
 */
const ZEN_KEYS = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8 };
const ZEN_KEY_JS = (key) => `(() => {
  const key = ${JSON.stringify(key)};
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  const target = el || document.body;
  const init = { key, code: key, keyCode: ${ZEN_KEYS[key]}, which: ${ZEN_KEYS[key]}, bubbles: true, cancelable: true, composed: true };
  const proceed = target.dispatchEvent(new KeyboardEvent("keydown", init));
  const editable = target.isContentEditable || target.tagName === "TEXTAREA" || (target.tagName === "INPUT" && !["checkbox", "radio", "button", "submit", "file"].includes(target.type));
  const label = (node) => node.tagName.toLowerCase() + ((node.getAttribute("aria-label") || node.labels?.[0]?.innerText || node.placeholder || node.innerText || "").trim() ? ' "' + (node.getAttribute("aria-label") || node.labels?.[0]?.innerText || node.placeholder || node.innerText).trim().replace(/\\s+/g, " ").slice(0, 60) + '"' : "");
  let result = { pressed: key };
  if (!proceed) {
    result.handled = true;
  } else if (key === "Backspace" && editable) {
    document.execCommand("delete");
  } else if (key === "Enter" && (target.isContentEditable || target.tagName === "TEXTAREA")) {
    document.execCommand("insertLineBreak");
  } else if (key === "Enter" && target.form) {
    target.form.requestSubmit();
  } else if (key === "Tab") {
    const focusable = [...document.querySelectorAll('a[href],button,input,select,textarea,[tabindex],[contenteditable=""],[contenteditable="true"]')]
      .filter((node) => !node.disabled && node.tabIndex >= 0 && node.type !== "hidden" && node.getClientRects().length > 0);
    const order = [...focusable.filter((node) => node.tabIndex > 0).sort((a, b) => a.tabIndex - b.tabIndex), ...focusable.filter((node) => node.tabIndex === 0)];
    const next = order[order.indexOf(target) + 1];
    if (!next) result = { pressed: key, moved: false, reason: "no focusable element follows" };
    else { next.focus(); result = { pressed: key, moved: document.activeElement === next, focused: label(next), reason: "the page kept focus" }; }
  }
  target.dispatchEvent(new KeyboardEvent("keyup", init));
  return result;
})()`;

async function pressZenKey(params) {
  if (!Object.hasOwn(ZEN_KEYS, params.key)) throw new Error(`unsupported key: ${params.key}`);
  const tab = await readableTab(params);
  return withGlow(tab.id, async () => {
    const outcome = await evaluateValue(tab.id, ZEN_KEY_JS(params.key), "key press failed");
    if (params.key !== "Tab") return { pressed: params.key };
    if (!outcome.moved && !outcome.handled) {
      throw new Error(`Tab did not move focus (${outcome.reason || "the page did not respond"}) — click the field you want with browser_click instead`);
    }
    return { pressed: params.key, focused: outcome.focused ?? null, handledByPage: outcome.handled === true };
  });
}

// ── the sign-in prompt ──────────────────────────────────────────────────────
//
// requestCredentials, askUser and finishPrompt come from page-scripts.js: the
// user types into the extension's own window and the values go straight into
// the page; the agent only learns which fields were filled.

const prompts = new Map();
let nextPromptId = 1;
/** Chrome marks the tab's favicon after acting; Zen's glow already shows it. */
async function markTab() {}

browser.windows.onRemoved.addListener((windowId) => {
  for (const [id, entry] of prompts) {
    if (entry.windowId === windowId) finishPrompt(id, { cancelled: true });
  }
});

// Only the extension's own prompt page may read or answer a prompt.
browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg.type !== "string" || !msg.type.startsWith("cu-prompt-")) return;
  if (!String((sender && sender.url) || "").startsWith(browser.runtime.getURL(PROMPT_PAGE))) return;
  const entry = prompts.get(String(msg.id));
  if (msg.type === "cu-prompt-init") return Promise.resolve(entry ? entry.spec : null);
  if (!entry || msg.type !== "cu-prompt-answer") return;
  if (entry.spec.kind === "credentials" && msg.approved === true) {
    const values = {};
    for (const field of entry.spec.fields) {
      const value = msg.values && msg.values[field.index];
      if (typeof value === "string") values[field.index] = value;
    }
    finishPrompt(String(msg.id), { approved: true, values });
  } else {
    finishPrompt(String(msg.id), { approved: msg.approved === true, cancelled: msg.approved !== true });
  }
});

async function closeZenTab(params) {
  if (!Number.isInteger(params.tabId)) throw new Error("missing tabId");
  if ((await adoptedTabs()).includes(params.tabId)) return releaseZenTab(params);
  const opened = await agentTabs();
  if (!opened.includes(params.tabId)) {
    throw new Error(`Zen tab ${params.tabId} is the user's: Deskhand only closes tabs Deskhand opened in Zen`);
  }
  await browser.tabs.remove(params.tabId);
  await forgetTab(params.tabId);
  return { closed: params.tabId };
}

// ── frames ──────────────────────────────────────────────────────────────────
//
// Zen injects into a frame by its id, so unlike Chrome it can inspect
// cross-origin frames too; the user's site rules apply to each frame's URL.

const FRAME_TOKEN = /^zf(\d+)$/;
const urlParts = (url) => {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? { origin: parsed.origin, path: parsed.pathname } : { origin: url, path: "" };
  } catch {
    return { origin: url, path: "" };
  }
};

function frameSupport(url, rules) {
  if (!/^https?:/i.test(url)) return "opaque frame origin";
  return siteRule(rules, url) === "allow" ? null : "blocked by the user's site rules";
}

async function listZenFrames(params) {
  const tab = await readableTab(params);
  const all = (await browser.webNavigation.getAllFrames({ tabId: tab.id })) || [];
  const parent = urlParts(tab.url || "");
  return {
    browser: "zen", parentOrigin: parent.origin, parentPath: parent.path,
    frames: all.filter((frame) => frame.frameId !== 0).map((frame) => {
      const reason = frameSupport(frame.url || "", params.sites);
      const { origin, path } = urlParts((frame.url || "").split("#")[0]);
      return { frameId: "zf" + frame.frameId, origin, path, supported: !reason, ...(reason ? { reason } : {}) };
    }),
  };
}

/** The frame a frame_id names, if it is still there and may be read. */
async function zenFrame(tabId, token, rules) {
  const match = FRAME_TOKEN.exec(String(token));
  if (!match) throw new Error("frame_id must be the id from browser_frames");
  const frameId = Number(match[1]);
  const frame = ((await browser.webNavigation.getAllFrames({ tabId })) || []).find((candidate) => candidate.frameId === frameId);
  if (!frame || frameId === 0) throw new Error(`no frame ${token} in Zen tab ${tabId} — call browser_frames again`);
  const reason = frameSupport(frame.url || "", rules);
  if (reason) throw new Error(`frame ${token} cannot be inspected: ${reason}`);
  return { frameId, url: (frame.url || "").split("#")[0] };
}

async function zenFormSnapshot(params) {
  const tab = await readableTab(params);
  if (params.frameId !== undefined) {
    const frame = await zenFrame(tab.id, params.frameId, params.sites);
    const state = await formSnapshot(tab.id, frameTransport(frame.frameId));
    await browser.storage.session.set({
      ["formSnapshot:" + tab.id]: { snapshotId: state.snapshotId, url: frame.url, scope: "frame", frameId: frame.frameId },
    });
    return state;
  }
  const state = await formSnapshot(tab.id);
  await browser.storage.session.set({
    ["formSnapshot:" + tab.id]: { snapshotId: state.snapshotId, url: String(state.url || "").split("#")[0], scope: "top" },
  });
  return state;
}

async function fillZenForm(params) {
  const inFrame = params.frameId !== undefined;
  // Rechecked before every field: the page (or frame) must still be the one snapshotted.
  const committed = async () => {
    const tab = await readableTab(params);
    if (tab.status === "loading") throw new Error("navigation in progress — observe the committed page before filling");
    const frame = inFrame ? await zenFrame(tab.id, params.frameId, params.sites) : null;
    return { tab, frame };
  };
  const { tab, frame } = await committed();
  const key = "formSnapshot:" + tab.id;
  const identity = (await browser.storage.session.get(key))[key];
  if (!inFrame && identity && identity.scope === "frame") throw new Error("this form snapshot belongs to a frame — pass its frame_id");
  if (inFrame && identity && identity.scope !== "frame") throw new Error("this form snapshot is for the top-level document");
  const url = inFrame ? frame.url : (tab.url || "").split("#")[0];
  if (!identity || identity.snapshotId !== params.snapshotId || identity.url !== url || (inFrame && identity.frameId !== frame.frameId)) {
    throw new Error("stale form snapshot — call browser_form_snapshot");
  }
  const transport = inFrame ? frameTransport(frame.frameId) : send;
  const result = await withGlow(tab.id, () => fillFormFields(tab.id, params.snapshotId, params.entries, transport, committed));
  return inFrame ? { ...result, frameId: params.frameId } : result;
}

/** Insert text at the focused control, the way a paste would, without submitting. */
const INSERT_TEXT_JS = (text) => `(() => {
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (!el || el === document.body || el === document.documentElement) return { inserted: false };
  return { inserted: document.execCommand("insertText", false, ${JSON.stringify(text)}) };
})()`;

async function typeZenText(params) {
  if (typeof params.text !== "string") throw new Error("missing text");
  const tab = await readableTab(params);
  return withGlow(tab.id, async () => {
    const guard = await evaluateValue(tab.id, "(" + ordinaryTextEntryGuard.toString() + ")()", "could not inspect text-entry target");
    if (guard.allowed !== true) throw new Error(guard.reason || "text-entry target could not be verified");
    const result = await evaluateValue(tab.id, INSERT_TEXT_JS(params.text), "could not type into the page");
    if (result.inserted !== true) {
      throw new Error("nothing editable is focused in this Zen tab — focus the field first (browser_fill sets fields directly)");
    }
    return { typed: params.text.length };
  });
}

/** Every Zen tab. Zen has no agent tab group, so there is no narrower scope. */
async function listZenTabs() {
  const tabs = (await browser.tabs.query({})).filter((tab) => typeof tab.id === "number");
  const opened = await agentTabs();
  const driven = await adoptedTabs();
  return {
    browser: "zen",
    scope: "all",
    tabs: tabs.map((tab) => ({
      tabId: tab.id, windowId: tab.windowId, title: tab.title, url: tab.url, active: tab.active, discarded: tab.discarded === true,
      owned: opened.includes(tab.id), adopted: driven.includes(tab.id),
    })),
  };
}

/** Commands that change the page: they take return_state and wait_for_selector. */
const ACTIONS = new Set(["open_tab", "navigate", "click", "press", "type", "fill", "hover", "select_option", "upload_file"]);

async function handle(message, replyPort) {
  const id = message && message.id;
  // As in Chrome, a null argument means absent.
  const params = Object.fromEntries(Object.entries((message && message.params) || {}).filter(([, value]) => value !== null));
  const command = message && message.command;
  try {
    // Refuse a malformed wait before an action has side effects.
    if (ACTIONS.has(command) || command === "snapshot" || command === "form_snapshot") validateReadiness(params, ACTIONS.has(command));
    let result;
    switch (command) {
      case "ping":
        result = {
          pong: true,
          browser: "zen",
          version: browser.runtime.getManifest().version,
          capabilities: [
            "glow-leases-v1", "startup-reconciliation-v1", "indicator-cleanup-v1", "page-read-v1", "page-act-v1",
            "return-state-v1", "combobox-events-v1", "wake-tabs-v1", "tab-screenshot-v1", "hover-select-v1", "close-all-v1",
          ],
          link: { connects: link.connects, connectedForMs: Date.now() - link.connectedAt },
        };
        break;
      case "screenshot":
        result = await captureActivePage(`capture-${id}-${Date.now()}`);
        break;
      case "screenshot_tab":
        result = await screenshotZenTab(params);
        break;
      case "list_tabs":
        result = await listZenTabs();
        break;
      case "read": {
        const tab = await readableTab(params);
        result = await readPage(tab.id, params);
        break;
      }
      case "snapshot": {
        const tab = await readableTab(params);
        const readiness = params.waitForSelector !== undefined ? await waitForZenReadiness({ ...params, tabId: tab.id }) : undefined;
        result = await snapshot(tab.id, {
          offset: params.offset ?? 0, limit: params.limit ?? 250,
          changesOnly: params.changesOnly === true, caller: await callerKey(sessionOf(params)),
        });
        if (readiness) result = { ...result, readiness };
        break;
      }
      case "form_snapshot": {
        // As in Chrome: wait for the selector, read the form, and with
        // return_state add the page snapshot.
        const readiness = params.waitForSelector !== undefined ? await waitForZenReadiness(params) : undefined;
        result = await zenFormSnapshot(params);
        if (readiness) result = { ...result, readiness };
        if (params.returnState === true) result = { ...result, snapshot: await snapshot((await readableTab({ ...params, wake: false })).id, { caller: await callerKey(sessionOf(params)) }) };
        break;
      }
      case "open_tab":
        result = await openZenTab(params);
        break;
      case "navigate":
        result = await navigateZenTab(params);
        break;
      case "close_tab":
        result = await closeZenTab(params);
        break;
      case "close_all_tabs":
        result = await closeAllZenTabs(params);
        break;
      case "click":
        result = await clickZenElement(params);
        break;
      case "hover":
        result = await hoverZenElement(params);
        break;
      case "select_option":
        result = await selectZenOption(params);
        break;
      case "request_credentials": {
        const tab = await readableTab(params);
        result = await requestCredentials(null, { ...params, tabId: tab.id });
        break;
      }
      case "frames":
        result = await listZenFrames(params);
        break;
      case "press":
        result = await pressZenKey(params);
        break;
      case "use_tab":
        result = await useZenTab(params);
        break;
      case "release_tab":
        result = await releaseZenTab(params);
        break;
      case "upload_chunk":
        result = receiveUploadChunk(params);
        break;
      case "upload_file":
        result = await uploadZenFiles(params);
        break;
      case "fill":
        result = await fillZenForm(params);
        break;
      case "type":
        result = await typeZenText(params);
        break;
      default:
        throw new Error(`unknown command: ${command}`);
    }
    // A state failure must not turn a completed action into an error.
    if (ACTIONS.has(command) && params.returnState === true) {
      result = await withZenState(params, result).catch((error) => ({
        ...result, readiness: { status: "error", condition: "document_load", elapsedMs: 0, error: error.message || String(error) },
      }));
    }
    replyPort.postMessage({ id, ok: true, result });
  } catch (error) {
    replyPort.postMessage({ id, ok: false, error: error && error.message ? error.message : String(error) });
  }
}

browser.alarms.create("deskhand-reconnect", { periodInMinutes: 1 });
browser.alarms.create("deskhand-glow-sweep", { periodInMinutes: 1 });
browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "deskhand-reconnect") connect();
  if (alarm.name === "deskhand-glow-sweep") {
    void sweepExpiredGlows().then(() => cleanupStaleGlows());
  }
});
browser.runtime.onStartup.addListener(connect);
browser.runtime.onInstalled.addListener(connect);
browser.runtime.onMessage.addListener((message, sender) => {
  if (message?.type !== "deskhand-cleanup-indicators") return;
  if (sender?.url !== browser.runtime.getURL("options.html")) return;
  return cleanupStaleGlows().then((result) => ({ ok: true, ...result }));
});
connect();
void reconcileStaleGlows().then(() => cleanupStaleGlows());
