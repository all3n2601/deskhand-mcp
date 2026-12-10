importScripts("draft-preservation-core.js");
// Deskhand desktop control — Chrome side.
//
// The agent works in tabs it owns. Ownership is acquired two ways:
//
//   - `open_tab` creates a new background tab and collects it into a labelled
//     tab group. The user's own tabs are untouched and they keep browsing.
//   - `use_tab` adopts a tab the user already had open, on request, so the
//     agent can drive a page that is already signed in / mid-flow rather than
//     re-opening it. An adopted tab is never moved into the group and never
//     closed on cleanup — releasing it just hands it back.
//
// Page interaction goes through the DevTools protocol rather than synthetic
// mouse input, which is what makes it work in a *background* tab: a window only
// renders its active tab, so anything coordinate-based would be blind the
// moment the user switches away.
//
// Commands arrive from the desktop app over native messaging; every reply
// carries the originating request id.

// Embedder configuration. `scripts/build-extension.mjs` rewrites the block
// between the markers to build a variant for an app that runs the server under
// its own identity (its own native-messaging host name, its own group title).
// @embed-config-begin
/**
 * Native-messaging hosts to connect to — every one of them, at the same time.
 * Each host is a separate desktop bridge: `dev.deskhand.embedded` is the one
 * an embedding app registers for the server it bundles, and
 * `dev.deskhand.desktop` is the standalone server's (npx, a
 * checkout, another MCP client). Connecting to only the first that answered
 * left whichever server did not own that host without a browser. A host with no
 * manifest on this machine simply stays disconnected.
 */
const NATIVE_HOSTS = ["dev.deskhand.embedded", "dev.deskhand.desktop"];
/** Title of the agent's tab group. */
const GROUP_TITLE = "Deskhand";
// @embed-config-end
/**
 * Chrome's tab-group palette. Two MCP clients sharing one window are told apart
 * by colour, not by an id in the group title: the strip is narrow, and a hash
 * next to the product name reads as noise rather than as information.
 */
const GROUP_COLORS = ["blue", "cyan", "purple", "pink", "green", "yellow", "orange", "red", "grey"];
const OWNED_STATE_KEY = "ownedState";
const DEFAULT_LEASE_TTL_MS = 3 * 60 * 1000;
const MIN_LEASE_TTL_MS = 60 * 1000;
const MAX_LEASE_TTL_MS = 60 * 60 * 1000;
const SUSPEND_GAP_MS = 150 * 1000;
const WAKE_LEASE_GRACE_MS = 60 * 1000;
const CURSOR_STALE_MS = 30 * 1000;
const EXTENSION_VERSION = chrome.runtime.getManifest?.().version ?? "unknown";

/**
 * Per-MCP-client ownership. Cursor, an embedding app (and extra MCP children) share
 * one extension via the desktop bridge; each process has its own clientId so
 * one client's cleanup cannot close another client's tabs.
 *
 * `tabs` is every owned tab; `adopted` is the subset that was the user's. The
 * favicon an adopted tab had before it was badged is kept in the page itself
 * (see applyFavicon), so a release can put the tab back the way we found it.
 *
 * @typedef {{ tabs: Set<number>, adopted: Set<number>, groupId: number|null,
 *   lastSeenAt: number, leaseExpiresAt: number }} ClientOwned
 * @type {Map<string, ClientOwned>}
 */
const clients = new Map();
/** tabId → clientId, for assertOwned / favicon listeners / onRemoved. */
const tabOwner = new Map();
/** Tabs we have attached the debugger to, so we detach exactly once. */
const attached = new Set();
/**
 * One native-messaging connection per host in NATIVE_HOSTS. Commands are
 * answered on the port they arrived on, so two bridges never see each other's
 * replies. Tab ownership is keyed by the MCP process's client id, not by the
 * port, so a bridge that reconnects (or re-elects its owner) keeps its tabs.
 *
 * @typedef {{ port: any, reconnectTimer: any, quickRetries: number }} HostLink
 * @type {Map<string, HostLink>}
 */
const hostLinks = new Map(NATIVE_HOSTS.map((host) => [host, { port: null, reconnectTimer: null, quickRetries: 0 }]));
/** Quick retries since the last message; the minute alarm takes over after. */
const QUICK_RETRY_LIMIT = 5;
/**
 * Link history for `diagnostics`: worker starts, alarms, connects and drops,
 * newest last. Kept in storage.session so it outlives the worker sleeping,
 * which is exactly when a reconnect goes missing.
 */
const DIAGNOSTICS_KEY = "cuDiagnostics";
const DIAGNOSTICS_LIMIT = 200;
let diagnostics = [];
let diagnosticsLoaded = null;
function diagnose(kind, detail = {}) {
  diagnostics.push({ at: Date.now(), kind, ...detail });
  if (diagnostics.length > DIAGNOSTICS_LIMIT) diagnostics = diagnostics.slice(-DIAGNOSTICS_LIMIT);
  diagnosticsLoaded ??= Promise.resolve(chrome.storage.session.get(DIAGNOSTICS_KEY)).then(
    (stored) => { diagnostics = [...(stored?.[DIAGNOSTICS_KEY] ?? []), ...diagnostics].slice(-DIAGNOSTICS_LIMIT); },
    () => {});
  void diagnosticsLoaded.then(() => chrome.storage.session.set({ [DIAGNOSTICS_KEY]: diagnostics })).catch(() => {});
}
diagnose("worker-start");
let stateReady = null;
let lastLeaseSweepAt = 0;

function requireClientId(params) {
  const clientId = params && typeof params.clientId === "string" ? params.clientId.trim() : "";
  if (!clientId) throw new Error("clientId is required");
  return clientId;
}

/** @returns {ClientOwned} */
function clientState(clientId) {
  let state = clients.get(clientId);
  if (!state) {
    const now = Date.now();
    state = {
      tabs: new Set(), adopted: new Set(), groupId: null,
      lastSeenAt: now, leaseExpiresAt: now + DEFAULT_LEASE_TTL_MS,
    };
    clients.set(clientId, state);
  }
  return state;
}

function renewLease(state, requestedTtlMs) {
  const requested = Number(requestedTtlMs);
  const ttl = Number.isFinite(requested)
    ? Math.min(MAX_LEASE_TTL_MS, Math.max(MIN_LEASE_TTL_MS, requested))
    : DEFAULT_LEASE_TTL_MS;
  state.lastSeenAt = Date.now();
  state.leaseExpiresAt = state.lastSeenAt + ttl;
  return state.leaseExpiresAt;
}

function groupColorFor(clientId) {
  // Stable per client, so a reconnecting agent lands back on its own colour
  // rather than repainting the group the user has been watching.
  let hash = 0;
  for (let i = 0; i < clientId.length; i++) hash = (hash * 31 + clientId.charCodeAt(i)) >>> 0;
  return GROUP_COLORS[hash % GROUP_COLORS.length];
}

async function persistOwnedState() {
  try {
    const serialized = {};
    for (const [clientId, state] of clients) {
      serialized[clientId] = {
        tabs: Array.from(state.tabs),
        adopted: Array.from(state.adopted),
        groupId: state.groupId,
        processId: state.processId,
        sessionId: state.sessionId,
        lastSeenAt: state.lastSeenAt,
        leaseExpiresAt: state.leaseExpiresAt,
      };
    }
    await chrome.storage.session.set({
      [OWNED_STATE_KEY]: { clients: serialized, lastLeaseSweepAt },
    });
  } catch {
    // Storage can fail in restricted contexts; ownership still works in-memory.
  }
}

async function restoreOwnedState() {
  try {
    const stored = await chrome.storage.session.get(OWNED_STATE_KEY);
    const state = stored?.[OWNED_STATE_KEY];
    if (!state || typeof state !== "object") return;
    lastLeaseSweepAt = Number.isFinite(state.lastLeaseSweepAt) ? state.lastLeaseSweepAt : 0;

    clients.clear();
    tabOwner.clear();

    // Legacy single-owner shape: { tabs, groupId }.
    if (Array.isArray(state.tabs)) {
      const legacy = clientState("legacy");
      for (const tabId of state.tabs) {
        if (typeof tabId !== "number") continue;
        try {
          await chrome.tabs.get(tabId);
          if (await drafts.readMarker(tabId)) continue;
          legacy.tabs.add(tabId);
          tabOwner.set(tabId, "legacy");
        } catch {
          // Tab closed while the service worker was asleep.
        }
      }
      // The legacy shape predates adoption, so every restored tab is agent-created.
      legacy.groupId = typeof state.groupId === "number" ? state.groupId : null;
      if (legacy.groupId !== null) {
        try {
          await chrome.tabGroups.get(legacy.groupId);
        } catch {
          legacy.groupId = null;
        }
      }
      await persistOwnedState();
      return;
    }

    const serialized = state.clients && typeof state.clients === "object" ? state.clients : {};
    for (const [clientId, entry] of Object.entries(serialized)) {
      if (!entry || typeof entry !== "object") continue;
      const next = clientState(clientId);
      next.processId = typeof entry.processId === "string" ? entry.processId : clientId;
      next.sessionId = typeof entry.sessionId === "string" ? entry.sessionId : null;
      next.lastSeenAt = typeof entry.lastSeenAt === "number" ? entry.lastSeenAt : Date.now();
      next.leaseExpiresAt = typeof entry.leaseExpiresAt === "number"
        ? entry.leaseExpiresAt
        : next.lastSeenAt + DEFAULT_LEASE_TTL_MS;
      for (const tabId of Array.isArray(entry.tabs) ? entry.tabs : []) {
        if (typeof tabId !== "number") continue;
        try {
          await chrome.tabs.get(tabId);
          if (await drafts.readMarker(tabId)) continue;
          next.tabs.add(tabId);
          tabOwner.set(tabId, clientId);
        } catch {
          // Tab closed while the service worker was asleep.
        }
      }
      for (const item of Array.isArray(entry.adopted) ? entry.adopted : []) {
        // 0.4.0 stored [tabId, favIconUrl] pairs; later versions store bare ids.
        const tabId = Array.isArray(item) ? item[0] : item;
        // Only tabs that survived the ownership restore above can stay adopted.
        if (typeof tabId === "number" && next.tabs.has(tabId)) next.adopted.add(tabId);
      }
      next.groupId = typeof entry.groupId === "number" ? entry.groupId : null;
      if (next.groupId !== null) {
        try {
          await chrome.tabGroups.get(next.groupId);
        } catch {
          next.groupId = null;
        }
      }
    }
    await persistOwnedState();
  } catch {
    // Fresh start if session storage is unavailable.
  }
}

function ensureStateReady() {
  if (!stateReady) stateReady = restoreOwnedState();
  return stateReady;
}

async function cleanupExpiredLeases(now = Date.now()) {
  const gap = lastLeaseSweepAt > 0 ? now - lastLeaseSweepAt : Number.POSITIVE_INFINITY;
  lastLeaseSweepAt = now;
  // Both sides of the lease sleep with the computer. Chrome may deliver its
  // overdue alarm before the native bridge's overdue heartbeat, so one normal
  // alarm period of grace prevents wake-up from looking like an owner crash.
  if (gap > SUSPEND_GAP_MS) {
    for (const state of clients.values()) {
      if (Number.isFinite(state.leaseExpiresAt) && state.leaseExpiresAt <= now) {
        state.leaseExpiresAt = now + WAKE_LEASE_GRACE_MS;
      }
    }
    await persistOwnedState();
    return [];
  }
  const expired = [...clients.entries()]
    .filter(([, state]) => Number.isFinite(state.leaseExpiresAt) && state.leaseExpiresAt <= now)
    .map(([clientId]) => clientId);
  const results = [];
  for (const clientId of expired) {
    const state = clients.get(clientId);
    if (!state || state.leaseExpiresAt > now) continue;
    results.push(await enqueue(clientId, () => closeAllTabs(clientId)));
  }
  await persistOwnedState();
  return results;
}

// ── native messaging ────────────────────────────────────────────────────────

/** Connect every configured host that is not connected already. */
function connect() {
  for (const host of NATIVE_HOSTS) connectHost(host);
}

function connectHost(host) {
  const link = hostLinks.get(host);
  if (!link || link.port) return;
  let sessionPort;
  try {
    sessionPort = chrome.runtime.connectNative(host);
  } catch (error) {
    // Chrome throws for a malformed host name; nothing to retry.
    diagnose("connect-failed", { host, error: String(error?.message ?? error) });
    return;
  }
  diagnose("connect", { host });
  link.port = sessionPort;
  sessionPort.onMessage.addListener((msg) => {
    link.quickRetries = 0;
    void handleCommand(msg, sessionPort);
  });
  sessionPort.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError;
    if (link.port !== sessionPort) return;
    link.port = null;
    diagnose("disconnect", { host, error: error?.message ?? null });
    // No manifest for this host (that server is not installed here) or it is
    // not allowed for this extension: retrying in seconds cannot help, so
    // leave it to the minute alarm, which also notices a later install.
    if (/not found|forbidden|invalid/i.test(String(error?.message ?? ""))) return;
    // Losing the transport is not the end of every task. In particular, an
    // owning MCP process can exit while peers elect a replacement. Keep their
    // tabs and ownership; only explicit client/session cleanup may close them.
    // Retry quickly so a re-elected owner is picked up within seconds, but back
    // off: with no MCP server running every attempt spawns a native host.
    if (link.reconnectTimer === null && link.quickRetries < QUICK_RETRY_LIMIT) {
      const delay = 1000 * 2 ** link.quickRetries;
      link.quickRetries += 1;
      link.reconnectTimer = setTimeout(() => {
        link.reconnectTimer = null;
        connectHost(host);
      }, delay);
    }
  });
}

// The desktop app comes and goes with the user's session, so reconnect on a
// schedule. An alarm rather than setTimeout: a service worker is terminated
// when idle and timers do not survive that, which would strand the connection
// until the user reloaded the extension by hand.
// Chrome clamps alarm periods to a minute, so ask for what we will get.
chrome.alarms.create("cu-reconnect", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "cu-reconnect") diagnose("alarm", { name: alarm.name });
  if (alarm.name === "cu-reconnect") connect();
  if (alarm.name === "cu-lease-sweep") {
    void ensureStateReady().then(async () => {
      await cleanupExpiredLeases();
      await cleanupStaleIndicators();
    });
  }
});
chrome.alarms.create("cu-lease-sweep", { periodInMinutes: 1 });
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
// Connect as soon as the service worker evaluates. onStartup/onInstalled alone
// can miss unpacked loads; content-script pings also wake us via onMessage.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "cu-wake") {
    diagnose("wake", { from: "page" });
    connect();
    return;
  }
  if (msg?.type !== "cu-cleanup-indicators") return;
  if (sender?.url !== chrome.runtime.getURL("options.html")) return;
  void cleanupStaleIndicators({ removeAllCursors: msg.removeAllCursors === true }).then(
    (result) => sendResponse({ ok: true, ...result }),
    (error) => sendResponse({ ok: false, error: String(error?.message ?? error) }),
  );
  return true;
});
connect();
void ensureStateReady().then(async () => {
  await cleanupExpiredLeases();
  await cleanupStaleIndicators();
});

function reply(portRef, id, result) {
  try {
    portRef?.postMessage({ id, ok: true, result });
  } catch {
    // Port went away mid-command; drop the reply.
  }
}

function replyError(portRef, id, message) {
  try {
    portRef?.postMessage({ id, ok: false, error: String(message) });
  } catch {
    // Port went away mid-command; drop the reply.
  }
}

// ── tab + group management ──────────────────────────────────────────────────

// Commands for one task run in order. Different tasks never share this queue.
// Register queues before starting work, so process cleanup also sees queued opens.
const commandQueues = new Map();
function enqueue(clientId, task) {
  const run = (commandQueues.get(clientId) ?? Promise.resolve()).then(task);
  const tail = run.catch(() => {});
  commandQueues.set(clientId, tail);
  void tail.then(() => {
    if (commandQueues.get(clientId) === tail) commandQueues.delete(clientId);
  });
  return run;
}

async function ensureGroup(clientId, tabId) {
    const state = clientState(clientId);
    // Re-create the group if the user dismissed it or Chrome dropped it.
    if (state.groupId !== null) {
      try {
        await chrome.tabGroups.get(state.groupId);
      } catch {
        state.groupId = null;
      }
    }
    if (state.groupId === null) {
      state.groupId = await chrome.tabs.group({ tabIds: [tabId] });
      await chrome.tabGroups.update(state.groupId, {
        title: state.sessionId ? `${GROUP_TITLE} · ${state.sessionId}` : GROUP_TITLE,
        color: groupColorFor(clientId),
      });
    } else {
      await chrome.tabs.group({ groupId: state.groupId, tabIds: [tabId] });
    }
    // Agent tabs get the pointer favicon (not the Deskhand toolbar logo) as soon as
    // they join the group, so the strip reads as "agent-owned" before the first click.
    await markTab(tabId);
    await persistOwnedState();
    return state.groupId;
}

async function openTab(clientId, url) {
  // active:false is the whole point — the user stays on whatever they were doing.
  const tab = await chrome.tabs.create({ url: url || "about:blank", active: false });
  const state = clientState(clientId);
  state.tabs.add(tab.id);
  tabOwner.set(tab.id, clientId);
  await ensureGroup(clientId, tab.id);
  await persistOwnedState();
  keepBadged(tab.id);
  return { tabId: tab.id, url: tab.url, title: tab.title, clientId };
}

/// Pages replace their favicon on load (Spotify, YouTube, …). Re-apply the
/// pointer whenever the document finishes, and also when the tab's own icon
/// changes, so the strip stays on the agent cursor rather than the site logo.
function keepBadged(tabId) {
  chrome.tabs.onUpdated.addListener(function badge(id, info) {
    if (id !== tabId) return;
    if (info.status === "complete" || info.favIconUrl) markTab(tabId);
    if (!tabOwner.has(tabId)) chrome.tabs.onUpdated.removeListener(badge);
  });
}

/**
 * When the agent last clicked or pressed a key in a tab, by tab id. A tab that
 * opens from one of the agent's tabs shortly after such an action was opened by
 * the agent (a target=_blank link, a window.open popup), so it belongs to that
 * task. Without the time bound, a link the user clicks in a tab the agent holds
 * would be claimed too — and then closed by the agent's cleanup.
 *
 * @type {Map<number, { clientId: string, at: number }>}
 */
const agentInputAt = new Map();
const CHILD_TAB_WINDOW_MS = 10_000;
const drafts = DeskhandDraftPreservation.create({
  chrome, assertOwned, clientState, forgetTab, persistOwnedState, agentInputAt,
  hideCursor, detachTab, unmarkTab,
});


function noteAgentInput(clientId, tabId) {
  agentInputAt.set(tabId, { clientId, at: Date.now() });
}

/// Take ownership of a tab the agent's own action opened. It is agent-created,
/// not adopted, so the task's cleanup closes it like any tab it opened itself.
function claimChildTab(tab) {
  const openerId = tab.openerTabId;
  if (typeof tab.id !== "number" || typeof openerId !== "number") return;
  if (tabOwner.has(tab.id)) return;
  const input = agentInputAt.get(openerId);
  if (!input || Date.now() - input.at > CHILD_TAB_WINDOW_MS) return;
  const clientId = tabOwner.get(openerId);
  // The opener changed hands (released, closed) since the action.
  if (clientId === undefined || clientId !== input.clientId) return;
  // Ownership is recorded now, synchronously, so a list_tabs or cleanup that is
  // already queued sees the child; grouping waits its turn in the task's queue.
  const state = clientState(clientId);
  state.tabs.add(tab.id);
  tabOwner.set(tab.id, clientId);
  void persistOwnedState();
  keepBadged(tab.id);
  void enqueue(clientId, async () => {
    if (tabOwner.get(tab.id) !== clientId) return;
    try {
      await ensureGroup(clientId, tab.id);
    } catch {
      // A popup window cannot hold a tab group. The tab is still the task's,
      // and cleanup closes it wherever it is.
      await markTab(tab.id).catch(() => {});
    }
  }).catch(() => {});
}

const CLOSED_LOG_LIMIT = 50;
const CLOSED_SHOWN_MS = 60 * 60_000;
/** tabId already written to the closure log, so onRemoved does not write it again. */
const closureNoted = new Set();
let closedLog = [];

function closerName(entry) {
  const pid = /^mcp-\d+-(\d+)$/.exec(String(entry.processId || ""))?.[1];
  const server = pid ? `MCP server pid ${pid}` : `MCP client ${entry.processId || "unknown"}`;
  return entry.sessionId ? `${server}, session_id "${entry.sessionId}"` : server;
}

function closedAgo(at) {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 90) return `${seconds}s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 3600)}h`;
}

function describeClosed(entry) {
  const who = closerName(entry);
  const how = {
    close_tab: `closed by browser_close_tab from ${who}`,
    close_all_tabs: `closed by browser_close_all_tabs from ${who}`,
    server_exit: `closed by the cleanup of ${who}, which ran when that MCP server exited or lost its link to the browser bridge`,
    outside: `closed outside the agent (by the user, by the page itself, or by Chrome) while ${who} owned it`,
  }[entry.reason] ?? `closed (${entry.reason}) while ${who} owned it`;
  return `${how}, ${closedAgo(entry.at)} ago`;
}

function noteClosed(clientId, tabId, reason) {
  const state = clients.get(clientId);
  const entry = {
    tabId, title: "", url: "", at: Date.now(), reason,
    processId: state?.processId ?? clientId,
    sessionId: state?.sessionId ?? null,
  };
  closureNoted.add(tabId);
  closedLog.push(entry);
  if (closedLog.length > CLOSED_LOG_LIMIT) closedLog = closedLog.slice(-CLOSED_LOG_LIMIT);
  return chrome.tabs.get(tabId).then((info) => {
    entry.title = String(info?.title || "").slice(0, 80);
    entry.url = String(info?.url || "").slice(0, 200);
    return chrome.storage.session.set({ closedTabs: closedLog });
  }).catch(() => {});
}

function recentClosures(clientId) {
  const state = clients.get(clientId);
  const cutoff = Date.now() - CLOSED_SHOWN_MS;
  return closedLog.filter((entry) => entry.at >= cutoff && (
    entry.processId === state?.processId || entry.processId === clientId || entry.sessionId === state?.sessionId
  )).map((entry) => ({
    tabId: entry.tabId, title: entry.title, url: entry.url, reason: entry.reason,
    ago: closedAgo(entry.at), detail: describeClosed(entry),
  }));
}

async function listTabs(clientId, all = false) {
  const state = clientState(clientId);
  const out = [];
  if (all) {
    // Every tab in every window, so the agent can pick one the user already has
    // open and adopt it with use_tab. Ownership is reported per tab rather than
    // filtered out: an unowned row is still a valid use_tab target.
    for (const tab of await chrome.tabs.query({})) {
      if (typeof tab.id !== "number") continue;
      const owner = tabOwner.get(tab.id);
      out.push({
        tabId: tab.id,
        windowId: tab.windowId,
        title: tab.title,
        url: tab.url,
        active: tab.active,
        owned: owner === clientId,
        adopted: state.adopted.has(tab.id),
        // A tab held by a peer MCP client is not ours to take.
        otherAgent: owner !== undefined && owner !== clientId,
        attachable: isAttachable(tab.url),
      });
    }
    return { groupId: state.groupId, tabs: out, clientId, scope: "all", recentlyClosed: recentClosures(clientId) };
  }
  // Snapshot first: the loop drops ids for tabs the user closed behind us.
  const known = Array.from(state.tabs);
  for (const tabId of known) {
    try {
      const tab = await chrome.tabs.get(tabId);
      out.push({
        tabId,
        title: tab.title,
        url: tab.url,
        active: tab.active,
        owned: true,
        adopted: state.adopted.has(tabId),
      });
    } catch {
      forgetTab(clientId, tabId);
    }
  }
  return { groupId: state.groupId, tabs: out, clientId, scope: "agent", recentlyClosed: recentClosures(clientId) };
}

/// Chrome refuses a debugger attach on its own pages and on the Web Store, so
/// adopting one would hand back a tab_id that fails on the first snapshot.
function isAttachable(url) {
  const target = String(url || "");
  if (!target || target === "about:blank") return true;
  if (/^(chrome|devtools|chrome-extension|edge|about):/i.test(target)) return false;
  if (/^https:\/\/chromewebstore\.google\.com\//i.test(target)) return false;
  if (/^https:\/\/chrome\.google\.com\/webstore/i.test(target)) return false;
  return true;
}

/// Drop every trace of one tab from one client's bookkeeping.
function forgetTab(clientId, tabId) {
  const state = clients.get(clientId);
  if (state) {
    state.tabs.delete(tabId);
    state.adopted.delete(tabId);
  }
  if (tabOwner.get(tabId) === clientId) {
    tabOwner.delete(tabId);
    attached.delete(tabId);
  }
}

/// Take over a tab the user already had open. The tab keeps its place in the
/// strip — no group move, no activation, no reload — because the user may be
/// looking straight at it.
async function adoptTab(clientId, tabId) {
  if (typeof tabId !== "number") throw new Error("tabId is required");
  const tab = await chrome.tabs.get(tabId).catch(() => {
    throw new Error(`there is no open tab with id ${tabId} — call list_tabs with all:true`);
  });
  if (!isAttachable(tab.url)) {
    throw new Error(`Chrome does not allow automating ${tab.url || "that page"}`);
  }
  const owner = tabOwner.get(tabId);
  if (owner !== undefined && owner !== clientId) {
    throw new Error(`tab ${tabId} is already being used by another agent`);
  }
  const state = clientState(clientId);
  const alreadyOwned = state.tabs.has(tabId);
  state.tabs.add(tabId);
  tabOwner.set(tabId, clientId);
  // Only tabs that arrived through adoption are release-on-cleanup; one that
  // the agent opened itself stays agent-created even if use_tab is called on it.
  if (!alreadyOwned) state.adopted.add(tabId);
  await persistOwnedState();
  // Badge it the way agent-opened tabs are badged: with a user tab especially,
  // the strip is the only place they can see the agent has it.
  if (state.adopted.has(tabId)) await markTab(tabId);
  return {
    tabId,
    url: tab.url,
    title: tab.title,
    windowId: tab.windowId,
    adopted: state.adopted.has(tabId),
    clientId,
  };
}

/// Hand an adopted tab back to the user: detach the debugger, clear the agent
/// cursor, restore the favicon we replaced. The tab itself is left alone.
async function releaseTab(clientId, tabId) {
  const state = clientState(clientId);
  if (!state.adopted.has(tabId)) {
    if (state.tabs.has(tabId)) {
      throw new Error(`tab ${tabId} was opened by the agent — close it with close_tab`);
    }
    throw new Error(`tab ${tabId} is not one of this agent's tabs`);
  }
  await hideCursor(tabId);
  await detachTab(tabId);
  await unmarkTab(tabId);
  forgetTab(clientId, tabId);
  if (state.tabs.size === 0 && state.groupId === null) clients.delete(clientId);
  await persistOwnedState();
  return { released: tabId, clientId };
}

/// Close a captured set of one client's agent tabs. Only mutates that client's
/// ownership so a peer MCP client's tabs survive.
async function closeOwnedTabs(clientId, ids, expectedGroupId, reason = "close_all_tabs") {
  const state = clients.get(clientId);
  let released = 0;
  let closed = 0;
  const warnings = [];
  for (const id of ids) {
    if (tabOwner.get(id) !== clientId) continue;
    // A verified release marker wins over stale ownedState after a crash.
    // Unreadable storage cannot justify destroying a possibly preserved draft.
    let marker, markerUnknown = false;
    try { marker = await drafts.readMarker(id); }
    catch { markerUnknown = true; }
    if (marker || markerUnknown) {
      await hideCursor(id).catch(() => {});
      await detachTab(id).catch(() => {});
      await unmarkTab(id).catch(() => {});
      forgetTab(clientId, id);
      agentInputAt.delete(id);
      released += 1;
      if (markerUnknown) warnings.push(`tab ${id}: preservation storage unavailable; retained rather than closed`);
      continue;
    }
    // An adopted tab is the user's. Cleanup hands it back; it is never closed,
    // which is the whole reason adoption is tracked separately from ownership.
    if (state?.adopted.has(id)) {
      await hideCursor(id);
      await detachTab(id);
      await unmarkTab(id);
      forgetTab(clientId, id);
      released += 1;
      continue;
    }
    closed += 1;
    noteClosed(clientId, id, reason);
    if (state) state.tabs.delete(id);
    tabOwner.delete(id);
    attached.delete(id);
    try {
      await chrome.tabs.remove(id);
    } catch {
      // Already closed by the user; nothing to do.
    }
  }
  if (state && expectedGroupId !== null && state.groupId === expectedGroupId) {
    try {
      const remaining = await chrome.tabs.query({ groupId: expectedGroupId });
      // Ungroup stragglers that are not part of this client's owned set — a
      // reconnect may already have placed new agent tabs in this same group.
      const leftover = remaining.filter((t) => !state.tabs.has(t.id));
      if (leftover.length) {
        await chrome.tabs.ungroup(leftover.map((t) => t.id));
        // They are out of the agent group now, so they should stop wearing its
        // pointer. A client that still owns one re-badges on its next command.
        for (const t of leftover) await unmarkTab(t.id);
      }
    } catch {
      // The group is already gone.
    }
    if (state.groupId === expectedGroupId && state.tabs.size === 0) {
      state.groupId = null;
    }
  }
  if (state && state.tabs.size === 0 && state.groupId === null) {
    clients.delete(clientId);
  }
  await persistOwnedState();
  return { closed, released, clientId, warnings };
}

async function closeAllTabs(clientId, reason = "close_all_tabs") {
  const state = clientState(clientId);
  return closeOwnedTabs(clientId, Array.from(state.tabs), state.groupId, reason);
}

function assertOwned(clientId, tabId) {
  if (tabOwner.get(tabId) !== clientId) {
    const entry = closedLog.findLast((logged) => logged.tabId === tabId);
    const why = entry ? ` — it was ${describeClosed(entry)}` : "";
    throw new Error(`tab ${tabId} is not one of this agent's tabs${why}`);
  }
}

// ── JavaScript dialogs and page problems ────────────────────────────────────
// alert, confirm, prompt and beforeunload pause the page. Page reports them
// and Page.handleJavaScriptDialog answers them without raising the tab.
// A dialog that opened before attach is invisible. Runtime stays off except
// during a page-errors call, which takes Chrome's replay and turns it off.

const dialogs = new Map();
const closedDialogs = new Map();
const captures = new Map();
const replays = new Map();
let dialogCount = 0;
const PAGE_PROBLEM_LIMIT = 50;
const PAGE_PROBLEM_TEXT = 300;
const DIALOG_MESSAGE_MAX = 2000;
const REPLAY_SETTLE_MS = 100;

function forgetPage(tabId) {
  dialogs.delete(tabId);
  closedDialogs.delete(tabId);
  captures.delete(tabId);
  replays.delete(tabId);
}

function publicDialog(dialog) {
  return {
    id: dialog.id, type: dialog.type, message: dialog.message,
    ...(dialog.type === "prompt" ? { defaultPrompt: dialog.defaultPrompt } : {}),
  };
}

function dialogLabel(dialog) {
  return `JavaScript ${dialog.type} dialog ${dialog.id}: "${dialog.message}"`;
}

function dialogPendingError(tabId, dialog) {
  return new Error(
    `not started: tab ${tabId} is showing a ${dialogLabel(dialog)}. The page is paused until it is answered, ` +
      `so nothing else can run in it: call browser_handle_dialog with dialog_id=${dialog.id} to accept or dismiss it`,
  );
}

function requireNoDialog(tabId) {
  const dialog = dialogs.get(tabId);
  if (dialog) throw dialogPendingError(tabId, dialog);
}

function agoText(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 90) return `${seconds}s`;
  if (seconds < 5400) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h`;
}

function redactUrl(url) {
  const text = String(url ?? "");
  if (!text) return "";
  if (/^data:/i.test(text)) return `${text.slice(0, Math.min(60, text.search(/[,;]|$/)))},…`;
  try {
    const parsed = new URL(text);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.href.slice(0, PAGE_PROBLEM_TEXT);
  } catch {
    return text.split(/[?#]/)[0].slice(0, PAGE_PROBLEM_TEXT);
  }
}

function redactText(text) {
  const plain = String(text ?? "")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@"'<>]+@/gi, "$1")
    .replace(/\b((?:https?|wss?|ftp|file|blob):\/\/?[^\s?#"'<>()]*)[?#][^\s"'<>()]*/gi, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > PAGE_PROBLEM_TEXT ? `${plain.slice(0, PAGE_PROBLEM_TEXT - 1)}…` : plain;
}

function pageProblem(method, params) {
  if (method === "Runtime.exceptionThrown") {
    const details = params?.exceptionDetails ?? {};
    const first = String(details.exception?.description ?? "").split("\n")[0];
    const text = [details.text, first].filter(Boolean).join(" ") || "Uncaught exception";
    return { kind: "exception", at: params.timestamp, text: redactText(text), url: redactUrl(details.url) || undefined };
  }
  if (method === "Runtime.consoleAPICalled") {
    if (params?.type !== "error" && params?.type !== "assert") return null;
    const parts = (params.args ?? []).map((arg) => arg.value !== undefined ? String(arg.value) : String(arg.description ?? ""));
    return { kind: `console.${params.type}`, at: params.timestamp, text: redactText(parts.join(" ")), url: undefined };
  }
  if (method === "Log.entryAdded") {
    const entry = params?.entry ?? {};
    if (entry.level !== "error") return null;
    if (entry.source === "network") {
      const status = /status of (\d{3})/.exec(entry.text ?? "");
      const failure = /(net::ERR_[A-Z0-9_]+)/.exec(entry.text ?? "");
      const text = status ? `HTTP ${status[1]}` : failure ? failure[1] : redactText(entry.text);
      return { kind: "request", at: entry.timestamp, text, url: redactUrl(entry.url) || undefined };
    }
    return { kind: "error", at: entry.timestamp, text: redactText(entry.text), url: redactUrl(entry.url) || undefined };
  }
  return null;
}

function recordProblem(capture, problem) {
  if (!capture || !problem) return;
  const at = Number.isFinite(problem.at) ? problem.at : Date.now();
  const last = capture.entries.at(-1);
  if (last && last.kind === problem.kind && last.text === problem.text && last.url === problem.url) {
    last.repeats = (last.repeats ?? 1) + 1;
    last.at = at;
    return;
  }
  capture.entries.push({ ...problem, at });
  if (capture.entries.length > PAGE_PROBLEM_LIMIT) {
    capture.entries.shift();
    capture.dropped += 1;
  }
}

async function replayRuntime(tabId) {
  if (dialogs.has(tabId)) {
    return { failed: `exceptions and console errors cannot be read while the page waits on JavaScript dialog ${dialogs.get(tabId).id}` };
  }
  const replay = { since: -Infinity, entries: [], dropped: 0 };
  replays.set(tabId, replay);
  try {
    await chrome.debugger.sendCommand({ tabId }, "Runtime.enable");
    await new Promise((resolve) => setTimeout(resolve, REPLAY_SETTLE_MS));
    return { replay };
  } catch {
    return { failed: "Chrome did not hand over the page's exceptions and console errors" };
  } finally {
    if (replays.get(tabId) === replay) replays.delete(tabId);
    await chrome.debugger.sendCommand({ tabId }, "Runtime.disable").catch(() => {});
  }
}

async function pageProblems(tabId) {
  const capture = captures.get(tabId) ?? { since: Date.now(), entries: [], dropped: 0 };
  const { replay, failed } = await replayRuntime(tabId);
  const merged = [...capture.entries, ...(replay?.entries ?? [])].sort((a, b) => a.at - b.at);
  const kept = merged.slice(-PAGE_PROBLEM_LIMIT);
  const now = Date.now();
  return {
    tabId,
    since: agoText(now - capture.since),
    ...(failed ? { note: failed } : {}),
    limit: PAGE_PROBLEM_LIMIT,
    dropped: capture.dropped + (replay?.dropped ?? 0) + Math.max(0, merged.length - kept.length),
    entries: kept.map((entry) => ({
      kind: entry.kind, ago: agoText(now - entry.at), text: entry.text,
      ...(entry.url ? { url: entry.url } : {}),
      ...(entry.repeats ? { repeats: entry.repeats } : {}),
    })),
  };
}

chrome.debugger.onEvent?.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (tabId === undefined || !attached.has(tabId)) return;
  if (method === "Page.javascriptDialogOpening") {
    const message = String(params?.message ?? "");
    const dialog = {
      id: `d${++dialogCount}`,
      type: String(params?.type ?? "alert"),
      message: message.length > DIALOG_MESSAGE_MAX ? `${message.slice(0, DIALOG_MESSAGE_MAX - 1)}…` : message,
      defaultPrompt: String(params?.defaultPrompt ?? ""),
    };
    dialogs.set(tabId, dialog);
    return;
  }
  if (method === "Page.javascriptDialogClosed") {
    const dialog = dialogs.get(tabId);
    if (dialog) {
      dialogs.delete(tabId);
      closedDialogs.set(tabId, { ...dialog, accepted: params?.result === true, byAgent: false });
    }
    return;
  }
  const problem = pageProblem(method, params);
  if (method.startsWith("Runtime.")) recordProblem(replays.get(tabId), problem);
  else recordProblem(captures.get(tabId), problem);
});

async function handleDialog(tabId, { action, promptText, dialogId }) {
  if (action !== "accept" && action !== "dismiss") throw new Error("action must be accept or dismiss");
  if (promptText !== undefined && typeof promptText !== "string") throw new Error("prompt_text must be a string");
  const dialog = dialogs.get(tabId);
  if (!dialog) {
    const closed = closedDialogs.get(tabId);
    if (dialogId !== undefined && closed?.id === dialogId) {
      throw new Error(`dialog ${dialogId} is no longer open: it was already ${closed.accepted ? "accepted" : "dismissed"}. Nothing was answered`);
    }
    throw new Error(`tab ${tabId} has no JavaScript dialog open, so nothing was answered. A dialog that opened before the agent attached cannot be seen or answered`);
  }
  if (dialogId !== undefined && dialogId !== dialog.id) {
    throw new Error(`dialog ${dialogId} is no longer open; tab ${tabId} now shows ${dialogLabel(dialog)}. Nothing was answered`);
  }
  const text = dialog.type === "prompt" && action === "accept" ? (promptText ?? dialog.defaultPrompt) : undefined;
  await chrome.debugger.sendCommand({ tabId }, "Page.handleJavaScriptDialog", {
    accept: action === "accept", ...(text !== undefined ? { promptText: text } : {}),
  });
  if (dialogs.get(tabId) === dialog) dialogs.delete(tabId);
  closedDialogs.set(tabId, { ...dialog, accepted: action === "accept", byAgent: true });
  return { tabId, action, dialog: publicDialog(dialog), ...(text !== undefined && promptText === undefined ? { promptDefault: true } : {}) };
}

// ── DevTools protocol ───────────────────────────────────────────────────────

async function attach(tabId) {
  if (attached.has(tabId)) return;
  await chrome.debugger.attach({ tabId }, "1.3");
  attached.add(tabId);
  captures.set(tabId, { since: Date.now(), entries: [], dropped: 0 });
  // Page reports JavaScript dialogs. Log reports failed requests. Runtime
  // stays off until a page-errors call, so a page cannot see a debugger
  // sitting on the console between calls.
  await Promise.all(["Page.enable", "Log.enable"].map((method) =>
    chrome.debugger.sendCommand({ tabId }, method).catch(() => {})));
}

// Chrome ends a session on its own when the user cancels the "is debugging
// this browser" bar, DevTools takes the tab, or the renderer goes away.
// Forget it, so the next command attaches again instead of failing forever.
chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId !== undefined) {
    attached.delete(source.tabId);
    forgetPage(source.tabId);
  }
});

/// Let go of a tab's debugger session, clearing Chrome's "is debugging this
/// browser" banner. Safe to call for a tab that was never attached.
async function detachTab(tabId) {
  if (!attached.has(tabId)) return true;
  try {
    await chrome.debugger.detach({ tabId });
    attached.delete(tabId);
    return true;
  } catch {
    return false;
  }
}

async function send(tabId, method, params = {}) {
  await attach(tabId);
  return chrome.debugger.sendCommand({ tabId }, method, params);
}
// Real mouse and key input exists only on the Chrome debugging transport.
send.trustedInput = true;

/** Shared by snapshots and explicit readiness checks, serialized into the page. */
function isElementVisibleInPage(el) {
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return false;
  // Styled labels often use transparent native controls as real hit targets.
  // Do not extend this exception to containers: a faded-out dialog is not ready.
  const transparentControl = el.matches('input,button,select,textarea');
  let escapedInert = false;
  // Walk the flat tree (slot, then shadow host), so a hidden host or a hidden
  // slot hides the shadow content and slotted children it renders.
  for (let node = el; node; node = node.assignedSlot || node.parentElement || node.parentNode?.host || null) {
    if (node.hidden || node.getAttribute("aria-hidden")?.toLowerCase() === "true") return false;
    if (node.inert && !escapedInert) return false;
    // Native showModal() escapes ancestor inertness, not its own inert subtrees.
    if (node.matches("dialog:modal")) escapedInert = true;
    const style = getComputedStyle(node);
    if (style.display === "none" || style.contentVisibility === "hidden" ||
        (Number(style.opacity) === 0 && (node !== el || !transparentControl))) return false;
  }
  const style = getComputedStyle(el);
  return style.visibility !== "hidden" && style.visibility !== "collapse";
}

/**
 * DOM lookups that reach into open shadow roots, serialized into the page.
 * Sites render dialogs inside web components (LinkedIn's invitation dialog
 * lives in the shadow root of `#interop-outlet`), where document-level
 * queries, `contains` and hit tests stop at the host. Closed shadow roots and
 * child frames stay out of reach, so results count the visible frames they
 * could not search.
 */
function pageDomInPage() {
  // Matches in a document, shadow root or element, then in every open shadow
  // root inside it, nested ones included.
  const queryAll = (root, selector) => {
    const out = [...root.querySelectorAll(selector)];
    const visit = (scope) => {
      for (const el of scope.querySelectorAll("*")) {
        if (!el.shadowRoot) continue;
        out.push(...el.shadowRoot.querySelectorAll(selector));
        visit(el.shadowRoot);
      }
    };
    if (root.shadowRoot) {
      out.push(...root.shadowRoot.querySelectorAll(selector));
      visit(root.shadowRoot);
    }
    visit(root);
    return out;
  };
  const parent = (node) => node.assignedSlot || node.parentElement || node.parentNode?.host || null;
  // Whether `node` renders inside `ancestor`, across shadow boundaries and slots.
  const contains = (ancestor, node) => {
    if (!ancestor || !node) return false;
    if (ancestor.contains(node)) return true;
    for (let at = parent(node); at; at = parent(at)) if (at === ancestor) return true;
    return false;
  };
  // Everything painted at a point, topmost first, with each shadow host's
  // own painted content ahead of the host itself.
  const stack = (x, y) => {
    const expand = (root) => {
      const out = [];
      for (const el of root.elementsFromPoint(x, y) || []) {
        if (root !== document && el.getRootNode() !== root) continue;
        if (el.shadowRoot && el.shadowRoot !== root) out.push(...expand(el.shadowRoot));
        out.push(el);
      }
      return out;
    };
    return expand(document);
  };
  // The element a press at a point would land on, not its shadow host.
  const hit = (x, y) => {
    let at = document.elementFromPoint(x, y);
    while (at?.shadowRoot) {
      const inner = at.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === at || inner.getRootNode() !== at.shadowRoot) break;
      at = inner;
    }
    return at;
  };
  const byIndex = (index) => queryAll(document, '[data-cu-idx="' + index + '"]')[0] || null;
  const byId = (from, id) => from.getRootNode().getElementById?.(id) || document.getElementById(id);
  return { queryAll, contains, stack, hit, byIndex, byId };
}

/// The label a snapshot row shows for an element. One copy, used by the
/// snapshot and by the action lookups' expect_label check, so they cannot drift.
/// `dom` is pageDomInPage's result and `visible` is isElementVisibleInPage.
function snapshotLabelInPage(el, dom, visible) {
  const fileInput = el.matches('input[type="file"]') && !el.disabled;
  // A password field's value is the secret itself: never let it reach the
  // model as a label (browser_request_credentials fills these instead).
  const secret = (el.tagName === 'INPUT' && el.type === 'password') || (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/).some(token => ['current-password','new-password','one-time-code','cc-csc'].includes(token));
  // A control drawn only as a picture has no text. Name it from an image alt,
  // an SVG title, or a label inside it, so a logo-only choice is not blank.
  const pictureName = () => {
    let looked = 0;
    for (const inner of dom.queryAll(el, 'img[alt],svg title,[aria-label],[title]')) {
      if (++looked > 20) break;
      const shown = inner.localName === 'title' ? inner.closest('svg') : inner;
      if (!shown || !visible(shown)) continue;
      const name = (inner.localName === 'title' ? inner.textContent
        : inner.getAttribute('aria-label') || inner.getAttribute('alt') || inner.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
      if (name) return name;
    }
    return '';
  };
  return (el.getAttribute('aria-label') || (fileInput ? Array.from(el.labels || [], l => l.innerText).join(' ') : '') || (secret ? '' : el.innerText) || (secret || fileInput ? '' : el.value) ||
          el.getAttribute('title') || el.getAttribute('placeholder') || pictureName() || '')
    .replace(/\s+/g, ' ').trim().slice(0, 90).trim();
}

/// Whether an element still reads what the caller last saw. Returns null when
/// it does (or no label was expected), else the refusal. Case and spacing are
/// ignored and the label must equal the expectation: a lengthened label
/// ("Delete" now "Delete account") is a different control. Only an expectation
/// of 90 or more characters is compared by prefix, since a snapshot label is
/// cut at 90. An empty label matches only an empty expectation.
function labelRefusalInPage(index, current, expected) {
  if (typeof expected !== 'string') return null;
  const norm = (text) => text.replace(/\s+/g, ' ').trim();
  const full = norm(expected);
  const want = full.slice(0, 90);
  const now = current.toLowerCase();
  const wanted = full.toLowerCase();
  const matches = now === '' || wanted === '' ? now === wanted : now === wanted || (wanted.length >= 90 && now === wanted.slice(0, 90).trim());
  return matches ? null : 'element [' + index + '] now reads "' + current + '", not "' + want + '" — read the change list or snapshot again';
}

/// A compact outline of the interactive elements on the page, with ids the
/// agent can click. Mirrors the accessibility-tree tools on the desktop side.
const SNAPSHOT_JS = `((options = {}) => {
  const offset = options.offset ?? 0;
  const limit = options.limit ?? 250;
  const changesOnly = options.changesOnly === true;
  const caller = typeof options.caller === 'string' && options.caller ? options.caller : '';
  const built = [];
  const uploadIdentity = { nonce: Array.from(crypto.getRandomValues(new Uint32Array(4)),n=>n.toString(16)).join('-'), url: location.href.split('#')[0] };
  const uploadNodes = new Map();
  document.__deskhandUploadSnapshot = { ...uploadIdentity, nodes: uploadNodes };
  const sel = 'a,button,input,textarea,select,cfc-select,mat-option,[role=button],[role=link],[role=textbox],[role=combobox],[role=listbox],[role=option],[role=menu],[role=menuitem],[aria-haspopup],[contenteditable=true],summary';
  // Numbers belong to the element for the life of this document: a WeakMap
  // remembers each node's number, and numbers are never reused.
  const dom = (${pageDomInPage.toString()})();
  // The record can be lost inside a live document (the Zen add-on reloading, or
  // a page replacing the expando). A high-water mark in the DOM, which both
  // browser worlds share, keeps the numbering from restarting at 0: a lost record
  // retires every old number, so none lands on a different element.
  const root = document.documentElement;
  const storedNext = () => { const n = Number(root && root.getAttribute('data-cu-next')); return Number.isInteger(n) && n > 0 ? n : 0; };
  let state = document.__deskhandSnapshot;
  if (!state || typeof state !== 'object' || !(state.ids instanceof WeakMap) || !Number.isInteger(state.next) || !(state.baselines instanceof Map)) {
    let seed = storedNext();
    for (const old of dom.queryAll(document, '[data-cu-idx]')) {
      const n = Number(old.getAttribute('data-cu-idx'));
      if (Number.isInteger(n) && n + 1 > seed) seed = n + 1;
    }
    state = document.__deskhandSnapshot = { ids: new WeakMap(), next: seed, baselines: new Map() };
  } else if (storedNext() > state.next) state.next = storedNext();
  let position = 0;
  // Clear the previous snapshot's indices first. An element hidden since then
  // would otherwise keep its old number, and querySelector, which returns the
  // first match, could send a click or a credential fill to it instead.
  for (const old of dom.queryAll(document, '[data-cu-idx]')) old.removeAttribute('data-cu-idx');
  // Accessibility-hidden/inert ancestors are not actionable. Do not use viewport
  // intersection here: indexed click scrolls reachable offscreen controls into view.
  const visible = ${isElementVisibleInPage.toString()};
  // A dialog wrapper can have no box of its own while its content fills the
  // window (Fluent UI). Measure, and judge visible, by the first sized descendant.
  const drawn = new Map();
  const drawnOf = (dialog) => {
    if (drawn.has(dialog)) return drawn.get(dialog);
    let at = { el: dialog, r: dialog.getBoundingClientRect() };
    if (at.r.width < 2 || at.r.height < 2) {
      for (const inner of dom.queryAll(dialog, '*')) {
        const r = inner.getBoundingClientRect();
        if (r.width >= 2 && r.height >= 2) { at = { el: inner, r }; break; }
      }
    }
    drawn.set(dialog, at);
    return at;
  };
  const snapshotLabel = (el) => (${snapshotLabelInPage.toString()})(el, dom, visible);
  // Native modal dialogs live in Chrome's top layer, above ordinary z-indexes.
  // For custom dialogs, use paint order at their visible centre, not DOM order
  // or raw z-index (which is only meaningful inside a stacking context).
  // Modeless native dialogs and explicit aria-modal=false keep page controls.
  const dialogs = Array.from(dom.queryAll(document, 'dialog:modal,[role=dialog]:not([aria-modal=false i]),[role=alertdialog]:not([aria-modal=false i]),[aria-modal=true i]')).filter((dialog) => {
    if (!visible(drawnOf(dialog).el)) return false;
    if (dialog.matches('dialog:modal,[aria-modal=true i]')) return true;
    // An implicit ARIA dialog is not automatically modal. Preserve full-page
    // overlays, but never let a corner widget or bottom banner hide the page.
    const x = innerWidth / 2, y = innerHeight / 2;
    const r = drawnOf(dialog).r;
    if (x < r.left || x >= r.right || y < r.top || y >= r.bottom) return false;
    const painted = dom.stack(x, y);
    return !painted.length || dom.contains(dialog, painted[0]);
  });
  const native = dialogs.filter((dialog) => dialog.matches(':modal'));
  // Keep nested custom dialogs inside the native top layer eligible too.
  const candidates = dialogs.filter((dialog) => !native.length || native.some((layer) => dom.contains(layer, dialog))).reverse();
  let modal = null;
  for (const candidate of candidates) {
    const r = drawnOf(candidate).r;
    const left = Math.max(0, r.left), right = Math.min(innerWidth, r.right);
    const top = Math.max(0, r.top), bottom = Math.min(innerHeight, r.bottom);
    if (left >= right || top >= bottom) continue;
    const painted = dom.stack((left + right) / 2, (top + bottom) / 2);
    // The first dialog in the hit-test stack wins, including nested dialogs.
    for (const hit of painted) {
      const owner = candidates.find((dialog) => dom.contains(dialog, hit));
      if (owner) { modal = owner; break; }
    }
    if (modal) break;
  }
  // A background tab can lack a hit-test stack. Keep its visible dialog usable
  // rather than falling back to the background document and losing it again.
  if (!modal) modal = candidates.find((dialog) => {
    const r = drawnOf(dialog).r;
    return r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
  }) || null;
  // A select, combobox or menu inside the modal often renders its options in a
  // portal at the end of <body>, outside the dialog. Those stay in scope: roots
  // the modal's controls point at (aria-controls/aria-owns), open popovers, and
  // any control painted on top of the modal: inside the modal's rectangle, and
  // the topmost element at its own centre.
  const floating = [];
  if (modal) {
    for (const owner of dom.queryAll(modal, '[aria-controls],[aria-owns]')) {
      const ids = ((owner.getAttribute('aria-controls') || '') + ' ' + (owner.getAttribute('aria-owns') || '')).split(/\\s+/);
      for (const id of ids) {
        const root = id && dom.byId(owner, id);
        if (root && !dom.contains(modal, root)) floating.push(root);
      }
    }
    try {
      for (const pop of dom.queryAll(document, ':popover-open')) {
        if (!dom.contains(modal, pop) && !dom.contains(pop, modal)) floating.push(pop);
      }
    } catch {}
  }
  const bounds = modal ? drawnOf(modal).r : null;
  const inScope = (el) => {
    if (!modal || dom.contains(modal, el)) return true;
    if (floating.some((root) => dom.contains(root, el))) return true;
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (x < Math.max(0, bounds.left) || y < Math.max(0, bounds.top) ||
        x >= Math.min(innerWidth, bounds.right) || y >= Math.min(innerHeight, bounds.bottom)) return false;
    const hit = dom.hit(x, y);
    return !!hit && (hit === el || dom.contains(el, hit));
  };
  let frames = 0;
  for (const el of dom.queryAll(document, sel + ',iframe,frame')) {
    // Hidden native file controls are deliberately exposed for attachment only;
    // click still applies ordinary visibility/hit-target checks.
    const fileInput = el.matches('input[type="file"]') && !el.disabled;
    let uploadOnly = fileInput;
    if (uploadOnly) {
      let escapedInert = false;
      for (let node = el; node; node = node.assignedSlot || node.parentElement || node.parentNode?.host || null) {
        if ((node.inert && !escapedInert) || (node !== el && (node.hidden || getComputedStyle(node).display === 'none'))) {
          uploadOnly = false; break;
        }
        if (node.matches('dialog:modal')) escapedInert = true;
      }
    }
    if (!inScope(el) || (!visible(el) && !uploadOnly)) continue;
    // A frame's controls are its own document's, which this does not search.
    // Count the ones big enough to hold a form, not tracking pixels or ads.
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      const r = el.getBoundingClientRect();
      if (r.width >= 100 && r.height >= 40) frames++;
      continue;
    }
    const at = position++;
    let index = state.ids.get(el);
    if (index === undefined) { index = state.next++; state.ids.set(el, index); }
    // Tag the full selected scope so numbers stay global and earlier pages remain
    // actionable when paging an unchanged UI. Only label/serialize this page.
    el.setAttribute('data-cu-idx', String(index));
    if (fileInput) uploadNodes.set(index, el);
    if (!changesOnly && (at < offset || at >= offset + limit)) continue;
    const r = el.getBoundingClientRect();
    const label = snapshotLabel(el);
    const kind = el.tagName === 'INPUT' && el.type && el.type !== 'text' ? '[' + el.type + ']' : '';
    const row = {
      i: index,
      tag: el.tagName.toLowerCase() + kind,
      label,
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      inView: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth,
    };
    if (el.tagName === 'INPUT' && el.type === 'file') {
      row.fileInput = true;
      row.multiple = !!el.multiple;
      if (el.accept) row.accept = el.accept;
      row.selectedCount = el.files ? el.files.length : 0;
    }
    built.push(row);
  }
  if (root) root.setAttribute('data-cu-next', String(state.next));
  // What the agent is shown for a row, minus coordinates and inView, so
  // scrolling never reports every element as changed.
  const fingerprint = (row) => JSON.stringify([row.tag, row.label, row.fileInput, row.multiple, row.accept, row.selectedCount]);
  // A caller's baseline accumulates everything it has been shown.
  const record = (rows) => {
    if (!caller) return;
    let base = state.baselines.get(caller);
    if (!base) { base = { rows: new Map(), seen: new Set(), nextAt: 0 }; state.baselines.set(caller, base); }
    for (const row of rows) { base.rows.set(row.i, fingerprint(row)); base.seen.add(row.i); }
    base.nextAt = state.next;
    // Bounded memory: a baseline that grows past the cap is dropped, and the
    // next change list for this caller falls back to a full snapshot.
    if (base.rows.size > 5000) state.baselines.delete(caller);
  };
  const full = (fullReason) => {
    const rows = changesOnly ? built.slice(0, 250) : built;
    const from = changesOnly ? 0 : offset;
    const size = changesOnly ? 250 : limit;
    record(rows);
    const end = Math.min(position, from + rows.length);
    const payload = { title: document.title, url: location.href, elements: rows,
      scope: modal ? 'modal' : 'page', total: position, offset: from, limit: size, frames, uploadIdentity,
      truncated: end < position, nextOffset: end < position ? end : null };
    if (fullReason) payload.fullReason = fullReason;
    return payload;
  };
  if (!changesOnly) return full('');
  const base = caller ? state.baselines.get(caller) : null;
  if (!base) return full('first snapshot of this page for this caller');
  const now = new Set(built.map((row) => row.i));
  const added = [], changed = [];
  // A row the caller was never shown, that already existed when it last looked,
  // is unlisted: not new, and not something it has seen to compare against.
  let unlisted = 0;
  for (const row of built) {
    const before = base.rows.get(row.i);
    if (before === undefined) {
      if (base.seen.has(row.i)) added.push({ ...row, back: true });
      else if (row.i >= (base.nextAt ?? 0)) added.push(row);
      else unlisted++;
    } else if (before !== fingerprint(row)) changed.push(row);
  }
  if (added.length + changed.length > position * 0.6) return full('most of the page changed');
  if (added.length + changed.length > 250) return full('too many changes');
  const removed = Array.from(base.rows.keys()).filter((i) => !now.has(i)).sort((x, y) => x - y);
  // When most of what the caller saw left scope (a small dialog opened over a
  // long page), the full list is no longer than the change list: send it.
  if (removed.length && position <= added.length + changed.length + 1) return full('most of the page changed');
  for (const i of removed) base.rows.delete(i);
  record(added.concat(changed));
  return { title: document.title, url: location.href, scope: modal ? 'modal' : 'page', mode: 'changes',
    added, changed, removed, unchanged: position - added.length - changed.length - unlisted, unlisted, total: position, frames, uploadIdentity };
})()`;

/**
 * A page-safe stand-in for a client id: the first 16 hex characters of an
 * HMAC-SHA-256 of it, keyed by a random per-install secret kept in
 * storage.session. Unlike a bare hash it is not the same on every site and a
 * page cannot compute it. A lost secret only changes the key, which makes the
 * next change list a full snapshot.
 */
async function callerKey(id) {
  const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  let secret = (await chrome.storage.session.get("callerSecret"))?.callerSecret;
  if (typeof secret !== "string" || !/^[0-9a-f]{64}$/.test(secret)) {
    secret = hex(crypto.getRandomValues(new Uint8Array(32)));
    await chrome.storage.session.set({ callerSecret: secret });
  }
  const bytes = Uint8Array.from(secret.match(/../g), (pair) => parseInt(pair, 16));
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(String(id)));
  return hex(new Uint8Array(mac).slice(0, 8));
}

async function snapshot(tabId, { offset = 0, limit = 250, changesOnly = false, caller = null } = {}) {
  // Zen loads this function without the Chrome dialog map.
  const dialog = typeof dialogs !== "undefined" ? dialogs.get(tabId) : undefined;
  if (dialog) return { jsDialog: publicDialog(dialog), title: "", url: "", elements: [] };
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 2147483647) throw new Error("offset must be an integer from 0 to 2147483647");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 250) throw new Error("limit must be an integer from 1 to 250");
  const res = await send(tabId, "Runtime.evaluate", {
    expression: SNAPSHOT_JS.slice(0, -2) + `(${JSON.stringify({ offset, limit, changesOnly: changesOnly === true, caller: caller || "" })})`,
    returnByValue: true,
  });
  if (res?.exceptionDetails) throw new Error(res.exceptionDetails.text || "evaluate failed");
  const value = res.result.value;
  if (value?.uploadIdentity) await chrome.storage.session.set({ ["uploadSnapshot:" + tabId]: value.uploadIdentity });
  return value;
}

async function clickAt(tabId, x, y) {
  // Show the same agent pointer the desktop overlay uses, painted into the page.
  const cursor = await paintCursor(tabId, x, y);
  // A hover first, then press/release carrying the button bitmask. Single-page
  // apps route clicks through pointer/hover handlers, and without the leading
  // mouseMoved (or with buttons unset) the press lands on nothing.
  await send(tabId, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
    button: "none",
    buttons: 0,
    pointerType: "mouse",
  });
  await send(tabId, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    buttons: 1,
    clickCount: 1,
    pointerType: "mouse",
  });
  await send(tabId, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    buttons: 0,
    clickCount: 1,
    pointerType: "mouse",
  });
  await markTab(tabId);
  return { clicked: { x, y }, cursor };
}

/// The agent cursor, drawn into the page itself so a controlled tab shows the
/// same pointer as the desktop overlay. Fixed-position, pointer-events:none and
/// max z-index, so it is purely decorative and cannot intercept anything.
///
/// Uses the PNG rendered from BubbleView in AgentCursor.swift (not a hand-traced
/// SVG) so Chrome and desktop stay pixel-matched: same glow, fill, rim, shape.
/// The overlay asset is the 2x render (224px shown at 112 CSS px) so it stays as
/// crisp as the desktop panel on Retina/HiDPI displays; the 1x file is kept for
/// the tab favicon.
/// Motion mirrors the desktop overlay: slow fade-in, cubic flight with tip
/// following path tangent, and fade-out after Computer Use tools stop (not a
/// short idle after the last pixel move).
const CURSOR_IMG_URL = chrome.runtime.getURL("icons/cursor-224.png");
const CURSOR_HOTSPOT = 56; // OverlayController.hotspot — tip at centre of 112×112
const CURSOR_VISUAL_SCALE = 0.8;
const CURSOR_FADE_IN_MS = 500;
const CURSOR_FADE_OUT_MS = 350;
/**
 * MCP has no notification for "the model finished its turn". Treat a short
 * gap after the last pointer action as the end instead. The old 8s grace made
 * a completed session look active (and background-tab timer throttling could
 * stretch it further), so keep only enough debounce to bridge a rapid chain.
 */
const CURSOR_TASK_FADE_MS = 750;

const PAINT_CURSOR_JS = `
  (function paint(x, y, src, fadeInMs, fadeOutMs, taskFadeMs, hotspot, visualScale) {
    const ID = '__deskhandAgentCursor';
    const easeInOut = (t) => t * t * (3 - 2 * t);
    const bezier = (p0, p1, p2, p3, t) => {
      const u = 1 - t;
      return u*u*u*p0 + 3*u*u*t*p1 + 3*u*t*t*p2 + t*t*t*p3;
    };
    const bezierTan = (p0, p1, p2, p3, t) => {
      const u = 1 - t;
      return 3*u*u*(p1-p0) + 6*u*t*(p2-p1) + 3*t*t*(p3-p2);
    };

    let el = document.getElementById(ID);
    if (!el) {
      el = document.createElement('div');
      el.id = ID;
      el.style.cssText = 'position:fixed;left:0;top:0;width:112px;height:112px;' +
        'pointer-events:none;z-index:2147483647;opacity:0;will-change:transform,opacity;' +
        'transform-origin:' + hotspot + 'px ' + hotspot + 'px;';
      // Same artwork as desktop BubbleView / DeskhandAgentCursor (cursor-224.png, 2x).
      const img = document.createElement('img');
      img.src = src;
      img.width = 112;
      img.height = 112;
      img.alt = '';
      img.draggable = false;
      img.style.cssText = 'display:block;width:112px;height:112px;' +
        'transform-origin:' + hotspot + 'px ' + hotspot + 'px;will-change:transform;';
      el.appendChild(img);
      (document.documentElement || document.body).appendChild(el);
      el.__cu = { x: x, y: y, tilt: 0, arc: 1, raf: 0, breatheRaf: 0, phase: 0 };
    } else {
      const img = el.querySelector('img');
      if (img && img.src !== src) img.src = src;
    }

    const st = el.__cu || (el.__cu = { x: x, y: y, tilt: 0, arc: 1, raf: 0, breatheRaf: 0, phase: 0 });
    if (st.raf) { cancelAnimationFrame(st.raf); st.raf = 0; }
    clearTimeout(el.__cuhide);
    el.dataset.deskhandLastActiveAt = String(Date.now());

    // Idle breathe matches BubbleView: scale 1 + 0.03*sin(phase) on the artwork.
    const ensureBreathe = () => {
      if (st.breatheRaf) return;
      const tick = () => {
        const img = el.querySelector('img');
        if (!img || parseFloat(getComputedStyle(el).opacity) < 0.05) {
          st.breatheRaf = 0;
          if (img) img.style.transform = '';
          return;
        }
        st.phase = (st.phase || 0) + 0.045;
        const breathe = 1 + 0.03 * Math.sin(st.phase);
        img.style.transform = 'scale(' + (visualScale * breathe) + ')';
        st.breatheRaf = requestAnimationFrame(tick);
      };
      st.breatheRaf = requestAnimationFrame(tick);
    };

    const place = (px, py, tilt) => {
      st.x = px; st.y = py; st.tilt = tilt;
      el.style.transform = 'translate(' + (px - hotspot) + 'px,' + (py - hotspot) +
        'px) rotate(' + tilt + 'rad)';
    };

    const fromX = st.x;
    const fromY = st.y;
    const dx = x - fromX;
    const dy = y - fromY;
    const dist = Math.hypot(dx, dy);
    const fresh = parseFloat(getComputedStyle(el).opacity) < 0.05;

    let waitMs = 80;
    if (fresh) {
      place(x, y, 0);
      el.style.transition = 'opacity ' + fadeInMs + 'ms ease-out';
      // Force style flush so the opacity transition runs from 0.
      void el.offsetWidth;
      el.style.opacity = '1';
      ensureBreathe();
      waitMs = fadeInMs + 40;
    } else if (dist < 3) {
      el.style.transition = 'opacity ' + fadeInMs + 'ms ease-out';
      el.style.opacity = '1';
      place(x, y, 0);
      ensureBreathe();
      waitMs = 60;
    } else {
      el.style.transition = 'opacity 120ms linear';
      el.style.opacity = '1';
      ensureBreathe();
      st.arc *= -1;
      const handle = Math.min(72, Math.max(22, dist * 0.18));
      const nx = -dy / dist;
      const ny = dx / dist;
      let sdx, sdy;
      if (Math.abs(st.tilt) > 0.08) {
        sdx = Math.sin(-st.tilt);
        sdy = -Math.cos(-st.tilt);
      } else {
        sdx = dx / dist;
        sdy = dy / dist;
      }
      const depart = Math.min(handle, dist * 0.28);
      const c1x = fromX + sdx * depart + nx * Math.min(36, dist * 0.10) * st.arc;
      const c1y = fromY + sdy * depart + ny * Math.min(36, dist * 0.10) * st.arc;
      // Approach from below so final tangent is screen-up → tip upright on land.
      const approach = Math.min(handle * 0.85, Math.max(20, dist * 0.16));
      const c2x = x;
      const c2y = y + approach;
      const duration = Math.min(0.85, Math.max(0.28, 0.20 + dist / 1100.0));
      waitMs = Math.round(duration * 1000) + 40;
      const t0 = performance.now();
      const tick = (now) => {
        const u = Math.min(1, (now - t0) / (duration * 1000));
        const t = easeInOut(u);
        const px = bezier(fromX, c1x, c2x, x, t);
        const py = bezier(fromY, c1y, c2y, y, t);
        const tx = bezierTan(fromX, c1x, c2x, x, t);
        const ty = bezierTan(fromY, c1y, c2y, y, t);
        let tilt = st.tilt;
        const len = Math.hypot(tx, ty);
        if (len > 0.001) {
          const desired = -Math.atan2(tx, -ty);
          let delta = desired - tilt;
          while (delta > Math.PI) delta -= Math.PI * 2;
          while (delta < -Math.PI) delta += Math.PI * 2;
          tilt += delta * Math.min(1, 0.12 + t * 0.55);
        }
        if (u >= 1) tilt = 0;
        place(px, py, tilt);
        if (u < 1) {
          st.raf = requestAnimationFrame(tick);
        } else {
          st.raf = 0;
          place(x, y, 0);
        }
      };
      st.raf = requestAnimationFrame(tick);
    }

    el.__cuhide = setTimeout(function () {
      if (st.breatheRaf) { cancelAnimationFrame(st.breatheRaf); st.breatheRaf = 0; }
      const img = el.querySelector('img');
      if (img) img.style.transform = '';
      el.style.transition = 'opacity ' + fadeOutMs + 'ms ease';
      el.style.opacity = '0';
    }, taskFadeMs);

    return {
      ok: true,
      waitMs: waitMs,
      fresh: fresh,
      dist: dist
    };
  })
`;

async function paintCursor(tabId, x, y) {
  try {
    const res = await send(tabId, "Runtime.evaluate", {
      expression:
        `(() => {` +
        `  const r = (${PAINT_CURSOR_JS})(${Number(x)}, ${Number(y)}, ${JSON.stringify(CURSOR_IMG_URL)},` +
        `    ${CURSOR_FADE_IN_MS}, ${CURSOR_FADE_OUT_MS}, ${CURSOR_TASK_FADE_MS}, ${CURSOR_HOTSPOT}, ${CURSOR_VISUAL_SCALE});` +
        `  const el = document.getElementById('__deskhandAgentCursor');` +
        `  if (!el) return { ok: false, reason: 'paint produced no element' };` +
        `  const img = el.querySelector('img');` +
        `  return Object.assign({}, r, {` +
        `    hasGlow: !!(img && /cursor-(?:112|224)\\.png/.test(img.src)),` +
        `    darkFill: !!(img && /cursor-(?:112|224)\\.png/.test(img.src)),` +
        `    transform: el.style.transform || ''` +
        `  });` +
        `})()`,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      return { ok: false, reason: res.exceptionDetails.text || "paint evaluate failed" };
    }
    const value = res?.result?.value || { ok: false, reason: "empty paint result" };
    const waitMs = Math.max(0, Math.min(1200, Number(value.waitMs) || 0));
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    return value;
  } catch (e) {
    // Decorative only — a paint failure must never fail the click.
    return { ok: false, reason: e && e.message ? e.message : String(e) };
  }
}

async function hideCursor(tabId) {
  try {
    const result = await send(tabId, "Runtime.evaluate", {
      expression:
        `(() => {` +
        `  const el = document.getElementById('__deskhandAgentCursor');` +
        `  if (!el) return false;` +
        `  clearTimeout(el.__cuhide);` +
        `  if (el.__cu && el.__cu.raf) cancelAnimationFrame(el.__cu.raf);` +
        `  if (el.__cu && el.__cu.breatheRaf) cancelAnimationFrame(el.__cu.breatheRaf);` +
        `  if (el.__cu) { el.__cu.raf = 0; el.__cu.breatheRaf = 0; }` +
        `  const img = el.querySelector('img');` +
        `  if (img) img.style.transform = '';` +
        `  el.style.transition = 'opacity ${CURSOR_FADE_OUT_MS}ms ease';` +
        `  el.style.opacity = '0';` +
        `  return true;` +
        `})()`,
      returnByValue: true,
    });
    return !result?.exceptionDetails;
  } catch {
    return false;
  }
}

/// Find a snapshotted element, bring it to the middle of the view, and say
/// whether real input can reach it: only in a tab Chrome is showing, and only
/// when the element itself is what a press at its centre would hit. When it
/// can, a probe records which trusted events land on it, so the click can
/// check its hover reached the element before pressing anything.
const CLICK_TARGET_JS = (index, expectLabel = null) => `(() => {
  const dom = (${pageDomInPage.toString()})();
  const el = dom.byIndex(${index});
  if (!el) return { ok: false, reason: 'element ${index} is no longer on the page' };
  // Refuse before scrolling or any event: the number may now be another control.
  const refusal = (${labelRefusalInPage.toString()})(${index}, (${snapshotLabelInPage.toString()})(el, dom, ${isElementVisibleInPage.toString()}), ${JSON.stringify(typeof expectLabel === "string" ? expectLabel : null)});
  if (refusal) return { ok: false, reason: refusal };
  // Instant, so a page with smooth scrolling is not measured mid-flight.
  el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const label = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('title') || '')
    .replace(/\\s+/g, ' ').trim().slice(0, 60);
  const hit = dom.hit(x, y);
  const shown = document.visibilityState === 'visible';
  const reachable = shown && !!hit && (hit === el || dom.contains(el, hit));
  const found = { ok: true, tag: el.tagName.toLowerCase(), label, href: el.href || null, x, y, reachable };
  window.__cuClickProbe?.done();
  delete window.__cuClickProbe;
  if (!reachable) return { ...found, why: shown ? 'another element covers it' : 'the tab is in the background' };
  const seen = { hover: false, press: false };
  const kinds = { pointerover: 'hover', pointermove: 'hover', mousemove: 'hover', pointerdown: 'press', mousedown: 'press' };
  const listener = (e) => { if (e.isTrusted && e.composedPath().includes(el)) seen[kinds[e.type]] = true; };
  for (const type in kinds) addEventListener(type, listener, true);
  window.__cuClickProbe = { seen, done: () => { for (const type in kinds) removeEventListener(type, listener, true); } };
  return found;
})()`;

/// What the click probe has seen; `finish` also removes it. Gone means the
/// document it was installed in is gone too: the press navigated.
const CLICK_PROBE_JS = (finish) => `(() => {
  const probe = window.__cuClickProbe;
  if (!probe) return { gone: true };
  if (${finish}) { probe.done(); delete window.__cuClickProbe; }
  return { ...probe.seen };
})()`;

/// The press as page events, for a tab real input cannot reach. Carries what
/// a real mouse press carries (button state, pointer type, a click count), so
/// controls that check those (menus that open only when buttons === 1) still
/// respond; and, like a real press, a cancelled pointerdown suppresses the
/// mouse events and a cancelled mousedown keeps focus where it was.
const CLICK_EVENTS_JS = (index) => `(() => {
  const el = (${pageDomInPage.toString()})().byIndex(${index});
  if (!el) return { ok: false, reason: 'element ${index} is no longer on the page' };
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const base = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y,
                 screenX: screenX + x, screenY: screenY + outerHeight - innerHeight + y, button: 0, buttons: 0 };
  const pointer = { pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1 };
  const fire = (Type, type, init) => el.dispatchEvent(new Type(type, { ...base, ...init }));
  fire(PointerEvent, 'pointerover', pointer);
  fire(PointerEvent, 'pointerenter', { ...pointer, bubbles: false, cancelable: false });
  fire(MouseEvent, 'mouseover', {});
  fire(MouseEvent, 'mouseenter', { bubbles: false, cancelable: false });
  fire(PointerEvent, 'pointermove', pointer);
  fire(MouseEvent, 'mousemove', {});
  const mouse = fire(PointerEvent, 'pointerdown', { ...pointer, buttons: 1, pressure: 0.5 });
  if (mouse && fire(MouseEvent, 'mousedown', { buttons: 1, detail: 1 })) el.focus?.();
  fire(PointerEvent, 'pointerup', pointer);
  if (mouse) fire(MouseEvent, 'mouseup', { detail: 1 });
  // A dispatched click still runs the element's activation (links follow,
  // checkboxes toggle); el.click() would say detail 0 and no pointer type.
  fire(PointerEvent, 'click', { ...pointer, detail: 1 });
  return { ok: true };
})()`;

async function evaluateValue(tabId, expression, failure) {
  const res = await send(tabId, "Runtime.evaluate", { expression, returnByValue: true, userGesture: true });
  if (res?.exceptionDetails) throw new Error(res.exceptionDetails.text || failure);
  return res?.result?.value || {};
}

/// How long a hover may take to reach the page. Chrome dispatches mouse moves
/// with the next frame, so the move can land after Input.dispatchMouseEvent
/// has answered. Reading the probe once at once then refuses a click that
/// has not moved as "real input landed somewhere else".
const HOVER_WAIT_MS = 400;
const CLICK_HOVER_JS = `new Promise((done) => {
  const probe = window.__cuClickProbe;
  if (!probe) return done({ gone: true });
  if (probe.seen.hover) return done({ ...probe.seen });
  const types = ['pointerover', 'pointermove', 'mousemove'];
  let timer;
  const finish = () => {
    clearTimeout(timer);
    for (const type of types) removeEventListener(type, check, true);
    done({ ...probe.seen });
  };
  const check = () => { if (probe.seen.hover) finish(); };
  for (const type of types) addEventListener(type, check, true);
  timer = setTimeout(finish, ${HOVER_WAIT_MS});
})`;

async function hoverSeen(tabId, failure) {
  const res = await send(tabId, "Runtime.evaluate", {
    expression: CLICK_HOVER_JS,
    returnByValue: true,
    userGesture: true,
    awaitPromise: true,
  });
  if (res?.exceptionDetails) throw new Error(res.exceptionDetails.text || failure);
  return res?.result?.value || {};
}

/** Resolve exactly the original node from the last observed document. */
const UPLOAD_OBJECT_JS = (index, identity) => `(() => {
  const expected = ${JSON.stringify(identity)};
  const state = document.__deskhandUploadSnapshot;
  const dom = (${pageDomInPage.toString()})();
  const matches = dom.queryAll(document, '[data-cu-idx="${index}"]');
  if (!state || state.nonce !== expected.nonce || state.url !== expected.url || location.href.split('#')[0] !== expected.url || matches.length !== 1) return null;
  const el = matches[0];
  if (state.nodes.get(${index}) !== el || !el.isConnected || el.tagName !== 'INPUT' || el.type !== 'file' || el.disabled) return null;
  return el;
})()`;

// Functions execute on the captured object, never resolve a mutable index again.
function prepareUploadInPage(identity) {
  const state = this.ownerDocument.__deskhandUploadSnapshot;
  if (!this.isConnected || this.ownerDocument !== document || state?.nonce !== identity.nonce || location.href.split('#')[0] !== identity.url || this.type !== 'file' || this.disabled) return {ok:false};
  const record = { captured: [] };
  const listen = event => {
    if (event.target === this && this.files?.length) record.captured = Array.from(this.files, f => ({name:f.name,size:f.size}));
  };
  window.addEventListener('input', listen, true);
  window.addEventListener('change', listen, true);
  this.__deskhandUploadRecord = {record, listen};
  return {ok:true, multiple:this.multiple, accept:this.accept, label:this.getAttribute('aria-label') || this.labels?.[0]?.innerText || ''};
}
function verifyUploadInPage() {
  return {
    live: this.isConnected ? Array.from(this.files || [], f => ({ name: f.name, size: f.size })) : [],
    captured: this.__deskhandUploadRecord?.record.captured || [],
    connected: this.isConnected,
  };
}
function cleanupUploadInPage() {
  const record = this.__deskhandUploadRecord;
  if (record) {
    window.removeEventListener('input', record.listen, true);
    window.removeEventListener('change', record.listen, true);
    delete this.__deskhandUploadRecord;
  }
}
async function uploadFileToInput(tabId, index, files, expectedFiles, identity, beforeAttach = async () => {}) {
  if (!Number.isInteger(index) || index < 0) throw new Error("index must be an element index from browser_snapshot");
  if (!Array.isArray(files) || !files.length) throw new Error("files must be a non-empty list of absolute paths");
  if (!identity?.nonce || !identity?.url) throw new Error("stale snapshot — call browser_snapshot before attachment");
  if (!Array.isArray(expectedFiles) || expectedFiles.length !== files.length || expectedFiles.some(f => typeof f.name !== 'string' || !Number.isSafeInteger(f.size) || f.size < 0)) throw new Error("server-validated file metadata is required");
  const resolved = await send(tabId, "Runtime.evaluate", {expression:UPLOAD_OBJECT_JS(index, identity), returnByValue:false});
  const objectId = resolved?.result?.objectId;
  if (resolved?.exceptionDetails || !objectId) throw new Error("stale, ambiguous or non-file target — call browser_snapshot again");
  let attempted = false;
  const invoke = async (fn, args = []) => {
    const reply = await send(tabId, "Runtime.callFunctionOn", {objectId, functionDeclaration:fn.toString(), arguments:args.map(value=>({value})), returnByValue:true});
    if (reply.exceptionDetails) throw new Error("captured upload target is unavailable");
    return reply.result?.value;
  };
  try {
    const prep = await invoke(prepareUploadInPage, [identity]);
    if (!prep?.ok) throw new Error("upload target changed before attachment");
    if (!prep.multiple && files.length > 1) throw new Error("this file input accepts only one file");
    await beforeAttach();
    // Recheck document/type immediately before sending the exact captured object.
    const current = await send(tabId, "Runtime.evaluate", {expression:UPLOAD_OBJECT_JS(index,identity),returnByValue:false});
    if (current?.result?.objectId) await send(tabId,"Runtime.releaseObject",{objectId:current.result.objectId});
    else throw new Error("upload target changed before attachment");
    attempted = true;
    await send(tabId, "DOM.setFileInputFiles", {objectId, files});
    const observed = await invoke(verifyUploadInPage);
    const keys = list => list.map(f=>JSON.stringify([f.name,f.size])).sort();
    const expected = JSON.stringify(keys(expectedFiles));
    const matches = list => Array.isArray(list) && list.every(f=>typeof f.name==='string' && Number.isSafeInteger(f.size)) && JSON.stringify(keys(list))===expected;
    const liveMatches = matches(observed?.live);
    if (!liveMatches && !matches(observed?.captured)) throw new Error("selection metadata did not match the requested names and byte sizes");
    return {status:"selected",index,selectedCount:expectedFiles.length,files:expectedFiles,inputCleared:!liveMatches,inputReplaced:observed?.connected===false,multiple:prep.multiple,accept:prep.accept || null};
  } catch (error) {
    if (!attempted) throw error;
    return {status:"attachment_unverified",attachmentAttempted:true,index,message:"Attachment was attempted; inspect the application before any retry. " + (error?.message || "verification unavailable")};
  } finally {
    try { await invoke(cleanupUploadInPage); } catch {}
    try { await send(tabId,"Runtime.releaseObject",{objectId}); } catch {}
  }
}

/// Click a snapshotted element.
///
/// In a tab Chrome is showing, this is a real press through the DevTools input
/// pipeline: trusted events, exactly as a person's mouse makes them. A
/// background tab is not composited, so Chrome drops real input sent to it;
/// there the press is played as page events on the node itself instead, which
/// works whether or not the tab is rendered, the whole point of working in a
/// tab the user is not looking at. `route` says which one ran, and `target`
/// which element it was, so an ignored click can be told from a stale index.
async function clickElement(tabId, index, expectLabel) {
  // The index is spliced into the scripts that run in the page, so only a
  // plain snapshot index may reach them: anything else would run as page script.
  if (!Number.isInteger(index) || index < 0) {
    throw new Error("index must be an element index from browser_snapshot");
  }
  const found = await evaluateValue(tabId, CLICK_TARGET_JS(index, expectLabel), "click failed");
  if (!found.ok) throw new Error(found.reason || "click failed");
  const { x, y } = found;
  let route = "page-events";
  let why = found.why;
  if (found.reachable) {
    try {
      // Hover first and check it reached the element: a press at a point the
      // page reads differently (zoom, a layout shift) would hit something else.
      await send(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0, pointerType: "mouse" });
      if ((await hoverSeen(tabId, "click failed")).hover) {
        const press = { x, y, button: "left", clickCount: 1, pointerType: "mouse" };
        await send(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", ...press, buttons: 1 });
        await send(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", ...press, buttons: 0 });
        // A press that navigated took the probe (or the whole context) with
        // it. Otherwise not pressed means not delivered, so the page events
        // below are not a second click.
        const seen = await evaluateValue(tabId, CLICK_PROBE_JS(true), "click failed").catch(() => ({ gone: true }));
        if (seen.press || seen.gone) route = "input";
        else why = "real input did not reach it";
      } else {
        why = "real input landed somewhere else";
      }
    } finally {
      await evaluateValue(tabId, CLICK_PROBE_JS(true), "click failed").catch(() => {});
    }
  }
  if (route !== "input") {
    const fired = await evaluateValue(tabId, CLICK_EVENTS_JS(index), "click failed");
    if (!fired.ok) throw new Error(fired.reason || "click failed");
  }
  const cursor = await paintCursor(tabId, x, y);
  await markTab(tabId);
  return {
    ok: true, tag: found.tag, href: found.href, x, y, route,
    ...(route === "input" ? {} : { why }),
    target: describeTarget(index, found), cursor,
  };
}

/// Pointer arrival as page events when real input cannot reach a background tab.
/// Handlers that open menus on hover respond. CSS :hover does not.
const HOVER_EVENTS_JS = (index) => `(() => {
  const el = (${pageDomInPage.toString()})().byIndex(${index});
  if (!el) return { ok: false, reason: 'element ${index} is no longer on the page' };
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const base = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, button: 0, buttons: 0 };
  const pointer = { pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1 };
  const fire = (Type, type, init) => el.dispatchEvent(new Type(type, { ...base, ...init }));
  fire(PointerEvent, 'pointerover', pointer);
  fire(PointerEvent, 'pointerenter', { ...pointer, bubbles: false, cancelable: false });
  fire(MouseEvent, 'mouseover', {});
  fire(MouseEvent, 'mouseenter', { bubbles: false, cancelable: false });
  fire(PointerEvent, 'pointermove', pointer);
  fire(MouseEvent, 'mousemove', {});
  return { ok: true };
})()`;

async function hoverElement(tabId, index, expectLabel) {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error("index must be an element index from browser_snapshot");
  }
  const found = await evaluateValue(tabId, CLICK_TARGET_JS(index, expectLabel), "hover failed");
  if (!found.ok) throw new Error(found.reason || "hover failed");
  if (found.why === "another element covers it") {
    await evaluateValue(tabId, CLICK_PROBE_JS(true), "hover failed").catch(() => {});
    throw new Error(`not hovered: ${describeTarget(index, found)} cannot be reached — ${found.why}`);
  }
  const { x, y } = found;
  let route = "page-events";
  let why = found.why;
  if (found.reachable) {
    try {
      await send(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0, pointerType: "mouse" });
      const seen = await hoverSeen(tabId, "hover failed").catch(() => ({ gone: true }));
      if (seen.hover || seen.gone) route = "input";
      else why = "real input did not reach it";
    } finally {
      await evaluateValue(tabId, CLICK_PROBE_JS(true), "hover failed").catch(() => {});
    }
  }
  if (route !== "input") {
    const fired = await evaluateValue(tabId, HOVER_EVENTS_JS(index), "hover failed");
    if (!fired.ok) throw new Error(fired.reason || "hover failed");
  }
  const cursor = await paintCursor(tabId, x, y);
  await markTab(tabId);
  return {
    hovered: true, x, y, route,
    ...(route === "input" ? {} : { why }),
    target: describeTarget(index, found), cursor,
  };
}

const SELECT_MAX_VALUES = 100;
/// Choose a native select by value or visible label. Chrome draws the popup
/// outside the page, so a snapshot and a click cannot reach the option.
const SELECT_OPTION_JS = (index, wanted, expectLabel = null) => `(() => {
  const dom = (${pageDomInPage.toString()})();
  const el = dom.byIndex(${index});
  if (!el) return { ok: false, reason: 'element ${index} is no longer on the page — call browser_snapshot again' };
  const refusal = (${labelRefusalInPage.toString()})(${index}, (${snapshotLabelInPage.toString()})(el, dom, ${isElementVisibleInPage.toString()}), ${JSON.stringify(typeof expectLabel === "string" ? expectLabel : null)});
  if (refusal) return { ok: false, reason: refusal };
  const clean = (text) => String(text || '').replace(/\\s+/g, ' ').trim();
  if (el.tagName !== 'SELECT') {
    const role = el.getAttribute('role');
    return { ok: false, reason: 'element ${index} is ' + el.tagName.toLowerCase() + (role ? '[role=' + role + ']' : '') +
      ', not a native select. A custom dropdown is opened with browser_click, then its option is clicked' };
  }
  if (el.matches(':disabled')) return { ok: false, reason: 'element ${index} is disabled' };
  const wanted = ${JSON.stringify(wanted)};
  if (wanted.length > 1 && !el.multiple) {
    return { ok: false, reason: 'element ${index} takes one choice (it has no multiple attribute) and ' + wanted.length + ' were given' };
  }
  const options = [...el.options];
  const label = (option) => clean(option.label || option.text);
  const pick = (value) => options.find((option) => option.value === value) ||
    options.find((option) => label(option) === clean(value)) ||
    options.find((option) => label(option).toLowerCase() === clean(value).toLowerCase());
  const listed = () => options.slice(0, 40).map((option) => ({ value: option.value, label: label(option), disabled: option.disabled }));
  const chosen = [];
  const missing = [];
  for (const value of wanted) {
    const option = pick(value);
    if (!option) missing.push(value);
    else if (option.disabled) return { ok: false, reason: 'option "' + label(option) + '" of element ${index} is disabled' };
    else if (!chosen.includes(option)) chosen.push(option);
  }
  if (missing.length) return { ok: false, missing, options: listed(), more: Math.max(0, options.length - 40) };
  const before = options.map((option) => option.selected);
  if (el.multiple) for (const option of options) option.selected = chosen.includes(option);
  else chosen[0].selected = true;
  const changed = options.some((option, at) => option.selected !== before[at]);
  if (changed) {
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  const name = clean(el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.getAttribute('name') || el.id).slice(0, 60);
  return { ok: true, tag: 'select', label: name, changed, selected: [...el.selectedOptions].map(label) };
})()`;

async function selectOption(tabId, index, values, expectLabel) {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error("index must be an element index from browser_snapshot");
  }
  const wanted = typeof values === "string" ? [values] : values;
  if (!Array.isArray(wanted) || wanted.length === 0 || wanted.length > SELECT_MAX_VALUES ||
      !wanted.every((value) => typeof value === "string")) {
    throw new Error(`values must list 1 to ${SELECT_MAX_VALUES} option values or labels, as strings`);
  }
  const result = await evaluateValue(tabId, SELECT_OPTION_JS(index, wanted, expectLabel), "select failed");
  if (!result.ok && result.missing) {
    const options = (result.options || [])
      .map((option) => `"${option.label}"${option.value !== option.label ? ` (value "${option.value}")` : ""}${option.disabled ? " disabled" : ""}`)
      .join(", ");
    throw new Error(
      `nothing chosen: element ${index} has no option ${result.missing.map((value) => JSON.stringify(value)).join(" or ")}. ` +
        `Its options: ${options || "none"}${result.more ? `, and ${result.more} more` : ""}`,
    );
  }
  if (!result.ok) throw new Error(result.reason || "select failed");
  await markTab(tabId);
  return { selected: result.selected, changed: result.changed, target: describeTarget(index, result) };
}

function describeTarget(index, { tag, label }) {
  return `[${index}] ${tag}${label ? ` "${label}"` : ""}`;
}

function ordinaryTextEntryGuard() {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  if (!el || ['IFRAME','FRAME'].includes(el.tagName)) return {allowed:false,reason:'focused frame is unsupported; inspect a supported target'};
  if (el.type === 'password' || (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/).some(token => ['one-time-code','current-password','new-password','cc-csc'].includes(token))) return {allowed:false,reason:'secure field: use browser_request_credentials, not browser_type'};
  return {allowed:true};
}
async function typeText(tabId, text) {
  const guard = await evaluateValue(tabId, '(' + ordinaryTextEntryGuard.toString() + ')()', 'could not inspect text-entry target');
  if (guard.allowed !== true) throw new Error(guard.reason || 'text-entry target could not be verified');
  await send(tabId, "Input.insertText", { text });
  await markTab(tabId);
  return { typed: text.length };
}

/// Watch the next Tab keydown, so the follow-up can tell a page that handled
/// the key itself (an editor indenting, a widget trapping focus) from one where
/// nothing happened.
const TAB_PROBE_JS = `(() => {
  const probe = { before: document.activeElement };
  probe.listener = (e) => {
    if (e.key !== 'Tab') return;
    probe.event = e;
  };
  addEventListener('keydown', probe.listener, true);
  window.__cuTabProbe = probe;
  return true;
})()`;

/// Finish a Tab press. Chrome runs its own focus traversal only in a page that
/// has focus, and an agent tab in the background never does: the keystroke
/// reaches the page's handlers and then focus stays put, so the next type lands
/// in the field the agent meant to leave. When that happens, move focus to the
/// next element in sequential focus order the way the browser would have.
const TAB_FINISH_JS = `(() => {
  const probe = window.__cuTabProbe;
  delete window.__cuTabProbe;
  if (probe) removeEventListener('keydown', probe.listener, true);
  const name = (el) => {
    if (!el || el === document.body || el === document.documentElement) return null;
    const label = el.getAttribute('aria-label') || el.labels?.[0]?.innerText ||
      el.getAttribute('placeholder') || el.getAttribute('name') || el.getAttribute('title') ||
      (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? '' : el.innerText) || el.id || '';
    const index = el.getAttribute('data-cu-idx');
    return (index !== null ? '[' + index + '] ' : '') + el.tagName.toLowerCase() +
      (label ? ' "' + String(label).trim().replace(/\\s+/g, ' ').slice(0, 60) + '"' : '');
  };
  const before = probe ? probe.before : null;
  const active = document.activeElement;
  if (probe && active !== before) return { moved: true, focused: name(active) };
  if (probe?.event?.defaultPrevented) return { moved: false, handled: true, focused: name(active) };
  if (active && (active.tagName === 'IFRAME' || active.tagName === 'FRAME' || active.shadowRoot)) {
    return { moved: false, reason: 'focus is inside a frame or component the extension cannot step through' };
  }
  const shown = (el) => {
    if (el.disabled || el.closest('[inert]') || !el.getClientRects().length) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.visibility !== 'collapse';
  };
  // A radio group is one stop: its checked button, or its first if none is.
  const radioStop = (el) => {
    if (el.type !== 'radio' || !el.name) return true;
    const scope = el.form || document;
    const group = Array.from(scope.querySelectorAll('input[type=radio]'))
      .filter((r) => r.name === el.name && shown(r));
    const checked = group.find((r) => r.checked);
    return checked ? checked === el : group[0] === el;
  };
  const sel = 'a[href], area[href], button, input:not([type=hidden]), select, textarea, iframe, ' +
    'summary, [contenteditable]:not([contenteditable=false]), [tabindex]';
  const stops = Array.from(document.querySelectorAll(sel))
    .filter((el) => el.tabIndex >= 0 && shown(el) && radioStop(el));
  const order = stops.filter((el) => el.tabIndex > 0).sort((a, b) => a.tabIndex - b.tabIndex)
    .concat(stops.filter((el) => el.tabIndex === 0));
  const at = order.indexOf(active);
  let next;
  if (at >= 0) next = order[at + 1];
  else if (active && active !== document.body && active !== document.documentElement) {
    next = order.find((el) => active.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
  } else next = order[0];
  if (!next) return { moved: false, reason: 'focus is already on the last element of the page' };
  next.focus();
  if (document.activeElement !== next) return { moved: false, reason: 'the next element refused focus' };
  // Tabbing into a text field selects its contents, as it does for a person.
  if (next.tagName === 'TEXTAREA' || (next.tagName === 'INPUT' && typeof next.select === 'function' &&
      /^(text|search|url|tel|email|password|number)$/.test(next.type))) {
    try { next.select(); } catch {}
  }
  return { moved: true, focused: name(next) };
})()`;

async function pressKey(tabId, key) {
  const map = {
    Enter: { windowsVirtualKeyCode: 13, code: "Enter", key: "Enter", text: "\r" },
    Tab: { windowsVirtualKeyCode: 9, code: "Tab", key: "Tab" },
    Escape: { windowsVirtualKeyCode: 27, code: "Escape", key: "Escape" },
    Backspace: { windowsVirtualKeyCode: 8, code: "Backspace", key: "Backspace" },
  };
  const spec = map[key];
  if (!spec) throw new Error(`unsupported key: ${key}`);
  if (key === "Tab") await send(tabId, "Runtime.evaluate", { expression: TAB_PROBE_JS, returnByValue: true });
  await send(tabId, "Input.dispatchKeyEvent", { type: "keyDown", ...spec });
  await send(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...spec });
  if (key !== "Tab") return { pressed: key };
  const res = await send(tabId, "Runtime.evaluate", { expression: TAB_FINISH_JS, returnByValue: true });
  const focus = res?.result?.value || {};
  // Reporting success when focus stayed put sent the next type into the wrong
  // field, so an unmoved Tab is an error the agent can act on.
  if (!focus.moved && !focus.handled) {
    throw new Error(
      `Tab did not move focus (${focus.reason || "the page did not respond"}) — ` +
        "click the field you want with browser_click instead",
    );
  }
  return { pressed: key, focused: focus.focused ?? null, handledByPage: focus.handled === true };
}

/** A tiny screencast keeps a background tab composited so a capture can finish. */
const SCREENCAST_HOLD = { format: "jpeg", quality: 1, maxWidth: 32, maxHeight: 32 };

async function screenshot(tabId) {
  requireNoDialog(tabId);
  // Page.captureScreenshot waits for a compositor frame. A tab Chrome is not
  // showing often has none, so the first capture stalls. A running screencast
  // makes Chrome keep drawing it. captureVisibleTab would photograph the user's
  // screen instead, so it is not used.
  const view = await evaluateValue(
    tabId,
    "({ width: innerWidth, height: innerHeight })",
    "could not measure the page",
  );
  const cast = await send(tabId, "Page.startScreencast", SCREENCAST_HOLD).then(() => true, () => false);
  try {
    const res = await send(tabId, "Page.captureScreenshot", { format: "png" });
    if (!res?.data) throw new Error("Chrome did not hand back a frame of this tab");
    return { data: res.data, cssWidth: view.width, cssHeight: view.height };
  } finally {
    if (cast) await send(tabId, "Page.stopScreencast").catch(() => {});
  }
}

async function navigate(tabId, url) {
  await chrome.tabs.update(tabId, { url });
  return { tabId, url };
}

// ── "the agent is using this tab" indicator ─────────────────────────────────
//
// Toolbar icon = Deskhand logo (manifest icons/). Tab favicon = the site's own icon,
// dimmed, under the Computer Use cursor — composited into one SVG so the strip
// still says *which site* a tab is while saying the agent is holding it.
//
// An extension cannot set a tab's favicon directly, but it can replace the
// page's icon link, which is what Chrome renders in the tab strip. Pages
// rewrite their own favicon (YouTube does it for notifications), so this is
// re-applied on group join, load, favicon changes, and after each interaction.
//
// Both layers are inlined as data URLs. An SVG used as an image renders in
// secure static mode and fetches nothing external, so an <image href> pointing
// at the extension or at the site's server would come out blank.

/**
 * Ink box of the pointer inside icons/cursor-224.png. The art is mostly glow,
 * and Chrome scales the whole canvas into 16px: cropping to the arrow is the
 * difference between a recognisable pointer and four grey pixels.
 */
const CURSOR_CROP = { canvas: 224, x: 105, y: 108, size: 58 };
/** Lets us recognise our own badge when Chrome hands it back as favIconUrl. */
const BADGE_MARK = "agent-favicon-badge";
/** tabId → { pageUrl, icon }: the site's real icon, kept behind the badge. */
const siteFavicons = new Map();
/** icons/cursor-224.png inlined once per service-worker life. */
let cursorInlined = null;

async function toDataUrl(href) {
  if (href.startsWith("data:")) return href;
  try {
    const res = await fetch(href);
    if (!res.ok) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return `data:${res.headers.get("content-type") || "image/png"};base64,${btoa(binary)}`;
  } catch {
    // Blocked host, offline, or a favicon the page never actually serves.
    return null;
  }
}

function inlineCursor() {
  cursorInlined ??= toDataUrl(chrome.runtime.getURL("icons/cursor-224.png"));
  return cursorInlined;
}

function isBadge(href) {
  return (
    typeof href === "string" &&
    href.startsWith("data:image/svg+xml,") &&
    decodeURIComponent(href).includes(BADGE_MARK)
  );
}

/// The site icon to draw under the pointer. Once badged, the tab reports our
/// own SVG as its favicon, so re-reading it would nest the badge in itself on
/// every re-apply; the cached original stands in until the page navigates.
async function siteFavicon(tabId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
  const cached = siteFavicons.get(tabId);
  if (cached && cached.pageUrl === tab.url) return cached.icon;
  if (!tab.favIconUrl || isBadge(tab.favIconUrl)) return cached?.icon ?? null;
  const icon = await toDataUrl(tab.favIconUrl);
  siteFavicons.set(tabId, { pageUrl: tab.url, icon });
  return icon;
}

function escapeAttribute(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function badgeHref(cursor, site) {
  const scale = 32 / CURSOR_CROP.size;
  const size = (CURSOR_CROP.canvas * scale).toFixed(2);
  const layers = site
    ? [`<image href="${escapeAttribute(site)}" width="32" height="32" opacity="0.3"/>`]
    : [];
  layers.push(
    `<image href="${escapeAttribute(cursor)}" x="${(-CURSOR_CROP.x * scale).toFixed(2)}" y="${(-CURSOR_CROP.y * scale).toFixed(2)}" width="${size}" height="${size}"/>`,
  );
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" data-badge="${BADGE_MARK}" width="32" height="32" viewBox="0 0 32 32">${layers.join("")}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function applyFavicon(badge) {
  const links = Array.from(
    document.querySelectorAll("link[rel~='icon'], link[rel='shortcut icon']"),
  );
  if (links.length === 0) {
    const link = document.createElement("link");
    link.rel = "icon";
    link.dataset.agentFaviconAdded = "true";
    (document.head ?? document.documentElement).appendChild(link);
    links.push(link);
  }
  for (const link of links) {
    // Already wearing this exact badge: leaving it alone stops the favicon
    // listener that brought us here from re-triggering on our own write.
    if (link.getAttribute("href") === badge) continue;
    // Remember the real icon once: a re-apply must not record the badge as it.
    if (link.dataset.agentFaviconBadge !== "true") {
      link.dataset.agentFaviconOriginal = link.getAttribute("href") ?? "";
      link.dataset.agentFaviconBadge = "true";
    }
    link.href = badge;
  }
}

function restoreFavicon() {
  for (const link of document.querySelectorAll("link[data-agent-favicon-badge='true']")) {
    if (link.dataset.agentFaviconAdded === "true") {
      link.remove();
      continue;
    }
    const original = link.dataset.agentFaviconOriginal;
    delete link.dataset.agentFaviconBadge;
    delete link.dataset.agentFaviconOriginal;
    if (original) link.href = original;
    else link.removeAttribute("href");
  }
}

/** A visible, non-interactive notice inside every tab Deskhand currently owns. */
function applyTabGlow() {
  const id = "deskhand-tab-glow";
  let glow = document.getElementById(id);
  if (!glow) {
    glow = document.createElement("div");
    glow.id = id;
    glow.setAttribute("aria-hidden", "true");
    glow.textContent = "Deskhand is using this tab";
    (document.documentElement || document.body).appendChild(glow);
  }
  Object.assign(glow.style, {
    position: "fixed",
    inset: "0",
    zIndex: "2147483647",
    boxSizing: "border-box",
    border: "2px solid rgba(184, 174, 255, .95)",
    borderRadius: "8px",
    boxShadow: "inset 0 0 14px rgba(154, 139, 255, .8), 0 0 18px rgba(154, 139, 255, .65)",
    color: "white",
    font: "600 12px/1.2 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
    padding: "8px 10px",
    textAlign: "right",
    textShadow: "0 1px 3px rgba(0, 0, 0, .8)",
    pointerEvents: "none",
  });
}

function removeTabGlow() {
  document.getElementById("deskhand-tab-glow")?.remove();
}

/**
 * Remove stale visual artifacts without hiding a live ownership cue. This
 * function runs inside a page, so it must stay self-contained.
 */
function cleanupIndicatorsInPage(options) {
  const result = { cursorRemoved: 0, glowRemoved: 0, faviconsRestored: 0 };
  const cursor = document.getElementById("__deskhandAgentCursor");
  if (cursor) {
    const lastActiveAt = Number(cursor.dataset.deskhandLastActiveAt);
    const stale = !Number.isFinite(lastActiveAt) || lastActiveAt <= options.staleBefore;
    if (options.removeAllCursors || stale) {
      clearTimeout(cursor.__cuhide);
      if (cursor.__cu?.raf) cancelAnimationFrame(cursor.__cu.raf);
      if (cursor.__cu?.breatheRaf) cancelAnimationFrame(cursor.__cu.breatheRaf);
      cursor.remove();
      result.cursorRemoved = 1;
    }
  }
  if (options.removeOwnership) {
    const glow = document.getElementById("deskhand-tab-glow");
    if (glow) {
      glow.remove();
      result.glowRemoved = 1;
    }
    for (const link of document.querySelectorAll("link[data-agent-favicon-badge='true']")) {
      result.faviconsRestored += 1;
      if (link.dataset.agentFaviconAdded === "true") {
        link.remove();
        continue;
      }
      const original = link.dataset.agentFaviconOriginal;
      delete link.dataset.agentFaviconBadge;
      delete link.dataset.agentFaviconOriginal;
      if (original) link.href = original;
      else link.removeAttribute("href");
    }
  }
  return result;
}

async function cleanupStaleIndicators({ now = Date.now(), removeAllCursors = false } = {}) {
  await ensureStateReady();
  const openTabs = await chrome.tabs.query({});
  const summary = {
    tabsScanned: openTabs.length,
    inaccessibleTabs: 0,
    cursorsRemoved: 0,
    glowsRemoved: 0,
    faviconsRestored: 0,
  };
  await Promise.all(openTabs.map(async (tab) => {
    if (typeof tab.id !== "number") return;
    const owner = tabOwner.get(tab.id);
    try {
      const executions = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: cleanupIndicatorsInPage,
        args: [{
          removeOwnership: owner === undefined,
          removeAllCursors,
          staleBefore: now - CURSOR_STALE_MS,
        }],
      });
      const result = executions?.[0]?.result;
      summary.cursorsRemoved += Number(result?.cursorRemoved) || 0;
      summary.glowsRemoved += Number(result?.glowRemoved) || 0;
      summary.faviconsRestored += Number(result?.faviconsRestored) || 0;
    } catch {
      // Browser-internal pages and the Web Store reject script injection.
      summary.inaccessibleTabs += 1;
    }
  }));
  return summary;
}

async function markTab(tabId) {
  try {
    const [cursor, site] = await Promise.all([inlineCursor(), siteFavicon(tabId)]);
    if (cursor) {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: applyFavicon,
        args: [badgeHref(cursor, site)],
      });
    }
    await chrome.scripting.executeScript({ target: { tabId }, func: applyTabGlow });
  } catch {
    // Chrome's own pages (chrome://, the Web Store) refuse injection; the tab
    // still works, it just cannot show the badge.
  }
}

/// Put the site's own icon back, for a tab that leaves the agent group but
/// stays open.
async function unmarkTab(tabId) {
  siteFavicons.delete(tabId);
  try {
    await chrome.scripting.executeScript({ target: { tabId }, func: restoreFavicon });
    await chrome.scripting.executeScript({ target: { tabId }, func: removeTabGlow });
    return true;
  } catch {
    return false;
  }
}

// ── reading, settling, credentials, site rules ──────────────────────────────

const sleep = (ms) => new Promise((resume) => setTimeout(resume, ms));

/** Validate the wait contract before an action can have side effects. */
function validateReadiness(p, action = false) {
  if (p.changesOnly === true) {
    if (p.offset !== undefined || p.limit !== undefined) throw new Error("changes_only cannot be combined with offset or limit");
    if (action && p.returnState !== true) throw new Error("changes_only requires return_state=true on actions");
  }
  if (p.waitForSelector === undefined && p.waitTimeoutMs === undefined) return;
  if (typeof p.waitForSelector !== "string" || !p.waitForSelector.trim() || p.waitForSelector.length > 2000) {
    throw new Error("wait_for_selector must be a nonempty CSS selector (at most 2000 characters)");
  }
  if (testsValueAttribute(p.waitForSelector)) {
    throw new Error("wait_for_selector cannot test an element's value attribute");
  }
  if (action && p.returnState !== true) throw new Error("wait_for_selector requires return_state=true on actions");
  if (p.waitTimeoutMs !== undefined && (!Number.isInteger(p.waitTimeoutMs) || p.waitTimeoutMs < 0 || p.waitTimeoutMs > 10000)) {
    throw new Error("wait_timeout_ms must be an integer from 0 to 10000");
  }
}

/**
 * Whether a selector reads the `value` attribute. React mirrors a controlled
 * input's value into it, password fields included, so a wait on
 * `input[type=password][value^="a"]` would answer met/timeout one guessed
 * character at a time — the password the agent is never meant to see.
 * Escapes and comments are undone first, so `[\76 alue]` is caught too.
 */
function testsValueAttribute(selector) {
  const plain = selector
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\\([0-9a-fA-F]{1,6})[ \t\n\r\f]?/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
    })
    .replace(/\\([\s\S])/g, "$1");
  return /\[\s*(?:[\w*-]*\|)?value\s*(?:[~|^$*]?=|\])/i.test(plain);
}

/**
 * A visible match in the top-level document or an open shadow root inside it,
 * not arbitrary application readiness. A selector is matched within each
 * root, so it cannot name a host and something in its shadow tree at once.
 * Child frames are not searched; `frames` counts the visible ones so a
 * timeout can say so.
 */
function visibleSelectorInPage(selector, visible, dom) {
  let matches;
  try {
    matches = dom.queryAll(document, selector);
  } catch {
    return { error: "invalid CSS selector" };
  }
  if (matches.some(visible)) return { met: true };
  const frames = dom.queryAll(document, "iframe,frame").filter((frame) => {
    const r = frame.getBoundingClientRect();
    return r.width >= 100 && r.height >= 40 && visible(frame);
  }).length;
  return { met: false, frames };
}

/** Poll an explicit condition, including delayed same-document rendering. */
async function waitForReadiness(p) {
  validateReadiness(p);
  const start = Date.now();
  const deadline = start + (p.waitTimeoutMs ?? 8000);
  const outcome = (status, extra = {}) => ({
    status, condition: "visible_selector", selector: p.waitForSelector,
    elapsedMs: Date.now() - start, ...extra,
  });
  while (true) {
    // Recheck on every observation: the action or a redirect may leave the
    // allowed site during the wait. Never evaluate selectors on a blocked page.
    await checkTab(requireClientId(p), p.tabId, p.sites, "read");
    // An explicit DOM condition is independent of document/resource loading.
    // In particular, a slow image must not hide an already-rendered dialog.
    let res;
    try {
      res = await send(p.tabId, "Runtime.evaluate", {
        expression: `(${visibleSelectorInPage.toString()})(${JSON.stringify(p.waitForSelector)}, ${isElementVisibleInPage.toString()}, (${pageDomInPage.toString()})())`,
        returnByValue: true,
      });
    } catch (error) {
      // A navigation committing mid-wait destroys the execution context; the
      // new document is the one to observe, so poll again until the deadline.
      if (Date.now() >= deadline) return outcome("error", { error: error.message || "evaluate failed" });
      await sleep(Math.min(100, deadline - Date.now()));
      continue;
    }
    if (res?.exceptionDetails) return outcome("error", { error: res.exceptionDetails.text || "evaluate failed" });
    const value = res?.result?.value;
    if (value?.error) return outcome("error", { error: value.error });
    if (value?.met === true) return outcome("met");
    if (Date.now() >= deadline) return outcome("timeout", value?.frames ? { frames: value.frames } : {});
    await sleep(Math.min(100, deadline - Date.now()));
  }
}

/** Navigation settling is only a heuristic; tab.complete says nothing about SPAs. */
async function settle(tabId, pauseMs = 350, loadBudgetMs = 8000) {
  const start = Date.now();
  await sleep(pauseMs);
  const deadline = Date.now() + loadBudgetMs;
  while (true) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status !== "loading") return { status: "not_requested", condition: "document_load", elapsedMs: Date.now() - start };
    if (Date.now() >= deadline) return { status: "timeout", condition: "document_load", elapsedMs: Date.now() - start };
    await sleep(Math.min(150, deadline - Date.now()));
  }
}

/** Attach current state and separate action success from readiness/timeout. */
async function withState(p, result) {
  if (p.returnState !== true) return result;
  const readiness = p.waitForSelector !== undefined ? await waitForReadiness(p) : await settle(p.tabId);
  await checkTab(requireClientId(p), p.tabId, p.sites, "read");
  return { ...result, readiness, snapshot: await snapshot(p.tabId, { changesOnly: p.changesOnly === true, caller: await callerKey(requireClientId(p)) }) };
}

/**
 * The page's readable text, run inside the page. Headings are marked with `#`
 * so the model can see the structure; everything else is innerText, which
 * respects CSS visibility and includes content scrolled out of view.
 */
function readPageInPage(includeLinks, dom) {
  const root = document.body;
  const out = { title: document.title, url: location.href, text: "", links: [] };
  if (!root) return out;
  const heads = new Map();
  for (const h of dom.queryAll(root, "h1,h2,h3,h4,h5,h6")) {
    const t = (h.innerText || "").replace(/\s+/g, " ").trim();
    if (t && !heads.has(t)) heads.set(t, Number(h.tagName[1]));
  }
  // innerText stops at shadow roots, so a web component's own text (a dialog
  // rendered inside one) follows the page's: one block per open shadow root,
  // from its rendered children only (a hidden one's innerText is its source).
  const blocks = [root.innerText || ""];
  for (const host of dom.queryAll(root, "*")) {
    if (!host.shadowRoot) continue;
    const shown = [...host.shadowRoot.children].filter((child) =>
      child.checkVisibility ? child.checkVisibility() : child.getClientRects().length > 0);
    const text = shown.map((child) => child.innerText || "").join("\n").trim();
    if (text) blocks.push(text);
  }
  const lines = [];
  for (const raw of blocks.join("\n\n").split("\n")) {
    const line = raw.replace(/[ \t ]+/g, " ").trim();
    if (!line) {
      if (lines.length && lines[lines.length - 1] !== "") lines.push("");
      continue;
    }
    const level = heads.get(line);
    lines.push(level ? "#".repeat(level) + " " + line : line);
  }
  out.text = lines.join("\n").trim();
  if (includeLinks) {
    const seen = new Set();
    for (const a of dom.queryAll(root, "a[href]")) {
      const href = a.href;
      if (!/^https?:/.test(href) || seen.has(href)) continue;
      const label = (a.innerText || a.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 90);
      if (!label) continue;
      seen.add(href);
      out.links.push({ text: label, href });
      if (out.links.length >= 150) break;
    }
  }
  return out;
}

/**
 * Keep the lines that mention `query`, each with its neighbours and the
 * nearest heading above it, so a match still says which section it is from.
 */
function focusText(text, query) {
  const needle = query.trim().toLowerCase();
  const lines = text.split("\n");
  const keep = new Set();
  let matches = 0;
  lines.forEach((line, index) => {
    if (!line.toLowerCase().includes(needle)) return;
    matches++;
    for (let j = index - 1; j <= index + 1; j++) if (j >= 0 && j < lines.length) keep.add(j);
    for (let j = index - 1; j >= 0; j--) {
      if (lines[j].startsWith("#")) {
        keep.add(j);
        break;
      }
    }
  });
  const out = [];
  let last = -2;
  for (const index of [...keep].sort((a, b) => a - b)) {
    if (index !== last + 1 && out.length) out.push("…");
    if (lines[index] !== "" || (out.length && out[out.length - 1] !== "…")) out.push(lines[index]);
    last = index;
  }
  return { text: out.join("\n").trim(), matches };
}

const READ_DEFAULT_CHARS = 20000;
const READ_MAX_CHARS = 200000;

async function readPage(tabId, { query, maxChars, offset, includeLinks } = {}) {
  const res = await send(tabId, "Runtime.evaluate", {
    expression: `(${readPageInPage.toString()})(${includeLinks === true}, (${pageDomInPage.toString()})())`,
    returnByValue: true,
  });
  if (res?.exceptionDetails) throw new Error(res.exceptionDetails.text || "could not read the page");
  const page = res.result.value || {};
  let text = page.text || "";
  let matches;
  if (typeof query === "string" && query.trim()) {
    ({ text, matches } = focusText(text, query));
  }
  const limit = Math.min(Math.max(Number.isInteger(maxChars) ? maxChars : READ_DEFAULT_CHARS, 1), READ_MAX_CHARS);
  const start = Math.min(Math.max(Number.isInteger(offset) ? offset : 0, 0), text.length);
  const end = Math.min(start + limit, text.length);
  return {
    title: page.title,
    url: page.url,
    text: text.slice(start, end),
    offset: start,
    end,
    total: text.length,
    ...(matches === undefined ? {} : { matches }),
    ...(includeLinks === true ? { links: page.links || [] } : {}),
  };
}

// Site rules. The server reads the user's policy file and passes its `sites`
// rules with every call; this side enforces them because only the extension
// knows which page a tab is on at the moment of the action.

/** Most specific matching rule for a URL: "allow", "ask" or "block". */
function siteRule(rules, url) {
  if (!Array.isArray(rules) || rules.length === 0) return "allow";
  let host;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "allow";
    // "bank.example." is the same site as "bank.example"; a trailing dot must
    // not take a host out from under its rule.
    host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    return "allow";
  }
  let best = null;
  for (const entry of rules) {
    if (!entry || typeof entry.pattern !== "string") continue;
    const pattern = entry.pattern.trim().toLowerCase().replace(/^\*\./, "").replace(/\.+$/, "");
    const matches = pattern === "*" || host === pattern || host.endsWith("." + pattern);
    if (!matches) continue;
    const specificity = pattern === "*" ? 0 : pattern.length;
    if (!best || specificity > best.specificity) best = { rule: entry.rule, specificity };
  }
  return best && ["allow", "ask", "block"].includes(best.rule) ? best.rule : "allow";
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return String(url);
  }
}

/** clientId → origins the user approved for that task, for "ask" rules. */
const approvedOrigins = new Map();

function foregroundRequired(action) {
  throw new Error(
    `foreground_required: background-only mode refused to ${action} because it would interfere ` +
    "with the user's foreground work. Run a separate session without " +
    "COMPUTER_USE_BACKGROUND_ONLY=1 only after the user grants a foreground handoff",
  );
}

async function checkSite(clientId, url, rules, action, backgroundOnly = false) {
  const rule = siteRule(rules, url);
  if (rule === "allow") return;
  const origin = originOf(url);
  if (rule === "block") {
    throw new Error(`${origin} is blocked by the user's Computer Use policy — do not try to reach it another way`);
  }
  if (approvedOrigins.get(clientId)?.has(origin)) return;
  if (backgroundOnly) foregroundRequired(`show an approval window for ${origin}`);
  const answer = await askUser({ kind: "approve", origin, action });
  if (answer.approved !== true) {
    throw new Error(
      answer.timedOut
        ? `the user did not answer the request to use ${origin}; ask them in the conversation before retrying`
        : `the user declined to let the agent use ${origin}`,
    );
  }
  if (!approvedOrigins.has(clientId)) approvedOrigins.set(clientId, new Set());
  approvedOrigins.get(clientId).add(origin);
}

/** Check the page a tab is showing right now, for commands that act on a tab. */
async function checkTab(clientId, tabId, rules, action, backgroundOnly = false) {
  if (!Array.isArray(rules) || rules.length === 0) return;
  const tab = await chrome.tabs.get(tabId);
  await checkSite(clientId, tab.pendingUrl || tab.url || "", rules, action, backgroundOnly);
}

// Prompts the user answers in a small extension window: approving a site under
// an "ask" rule, and typing credentials the model must never see. The window
// shows the origin Chrome reports for the tab, not anything the model wrote.

const PROMPT_PAGE = "prompt.html";
const PROMPT_TIMEOUT_MS = 120000;
/** promptId → { spec, resolve, windowId, timer } */
const prompts = new Map();
let nextPromptId = 1;

function finishPrompt(id, answer) {
  const entry = prompts.get(id);
  if (!entry) return;
  prompts.delete(id);
  clearTimeout(entry.timer);
  if (entry.windowId !== null) chrome.windows?.remove(entry.windowId).catch(() => {});
  entry.resolve(answer);
}

async function askUser(spec, timeoutMs = PROMPT_TIMEOUT_MS) {
  const id = String(nextPromptId++);
  const answer = new Promise((resolve) => {
    prompts.set(id, { spec, resolve, windowId: null, timer: null });
  });
  const entry = prompts.get(id);
  entry.timer = setTimeout(() => finishPrompt(id, { timedOut: true }), timeoutMs);
  try {
    // A first guess; the page grows its window to fit once it has rendered.
    const height = spec.kind === "credentials" ? 330 + 64 * (spec.fields?.length ?? 1) : 300;
    const win = await chrome.windows.create({
      url: chrome.runtime.getURL(`${PROMPT_PAGE}#${id}`),
      type: "popup",
      width: 440,
      height: Math.min(height, 720),
      focused: true,
    });
    if (prompts.has(id)) entry.windowId = win?.id ?? null;
    else if (win?.id !== undefined) chrome.windows.remove(win.id).catch(() => {});
  } catch (error) {
    finishPrompt(id, { failed: String(error?.message ?? error) });
  }
  return answer;
}

chrome.windows?.onRemoved?.addListener((windowId) => {
  for (const [id, entry] of prompts) {
    if (entry.windowId === windowId) finishPrompt(id, { cancelled: true });
  }
});

// Only the extension's own prompt page may read or answer a prompt. A content
// script runs inside a web page, and its sender.url is that page.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string" || !msg.type.startsWith("cu-prompt-")) return;
  if (!String(sender?.url ?? "").startsWith(chrome.runtime.getURL(PROMPT_PAGE))) return;
  const entry = prompts.get(String(msg.id));
  if (msg.type === "cu-prompt-init") {
    sendResponse(entry ? entry.spec : null);
    return;
  }
  if (!entry) return;
  if (msg.type === "cu-prompt-answer") {
    if (entry.spec.kind === "credentials" && msg.approved === true) {
      const values = {};
      for (const field of entry.spec.fields) {
        const value = msg.values?.[field.index];
        if (typeof value === "string") values[field.index] = value;
      }
      finishPrompt(String(msg.id), { approved: true, values });
    } else {
      finishPrompt(String(msg.id), { approved: msg.approved === true, cancelled: msg.approved !== true });
    }
  }
});

/** Describe snapshot elements by index, inside the page, for the credential prompt. */
function describeFieldsInPage(indices, dom) {
  return indices.map((index) => {
    const el = dom.byIndex(index);
    if (!el) return { index, found: false };
    const byId = el.id ? el.getRootNode().querySelector?.(`label[for="${CSS.escape(el.id)}"]`) : null;
    const label = (el.getAttribute("aria-label") || byId?.innerText || el.closest("label")?.innerText ||
      el.getAttribute("placeholder") || el.getAttribute("name") || el.getAttribute("autocomplete") || "")
      .replace(/\s+/g, " ").trim().slice(0, 60);
    const editable = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable;
    return { index, found: true, editable, type: el.tagName === "INPUT" ? el.type : el.tagName.toLowerCase(), label };
  });
}

/**
 * Put values into snapshot elements the way typing would, so frameworks that
 * listen for input events (React, Vue) see the change. Runs inside the page.
 */
function fillFieldsInPage(entries, dom) {
  const filled = [];
  const missing = [];
  for (const { index, value } of entries) {
    const el = dom.byIndex(index);
    if (!el) {
      missing.push(index);
      continue;
    }
    el.focus();
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
      if (setter) setter.call(el, value);
      else el.value = value;
    } else if (el.isContentEditable) {
      el.textContent = value;
    } else {
      missing.push(index);
      continue;
    }
    el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText" }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    filled.push(index);
  }
  return { filled, missing };
}

const CREDENTIAL_KINDS = ["username", "email", "password", "code", "text"];
const CREDENTIAL_TIMEOUT_MS = 180000;
const CREDENTIAL_MAX_TIMEOUT_MS = 600000;

async function requestCredentials(clientId, p) {
  const fields = Array.isArray(p.fields) ? p.fields : [];
  if (fields.length === 0 || fields.length > 6) {
    throw new Error("fields must list 1 to 6 inputs by their browser_snapshot index");
  }
  const indices = fields.map((field) => field?.index);
  if (!indices.every((index) => Number.isInteger(index) && index >= 0)) {
    throw new Error("each field needs an index from browser_snapshot");
  }
  if (new Set(indices).size !== indices.length) throw new Error("each field index may appear once");
  const tab = await chrome.tabs.get(p.tabId);
  const url = tab.url || "";
  const described = await send(p.tabId, "Runtime.evaluate", {
    expression: `(${describeFieldsInPage.toString()})(${JSON.stringify(indices)}, (${pageDomInPage.toString()})())`,
    returnByValue: true,
  });
  if (described?.exceptionDetails) throw new Error("could not inspect the page's fields");
  const info = described.result.value || [];
  const lost = info.filter((field) => !field.found).map((field) => field.index);
  if (lost.length) throw new Error(`element ${lost.join(", ")} is no longer on the page — call browser_snapshot again`);
  const readOnly = info.filter((field) => !field.editable).map((field) => field.index);
  if (readOnly.length) throw new Error(`element ${readOnly.join(", ")} is not a text field`);
  const spec = {
    kind: "credentials",
    origin: originOf(url),
    secure: url.startsWith("https:") || /^http:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(url),
    reason: typeof p.reason === "string" ? p.reason.slice(0, 300) : "",
    fields: fields.map((field, position) => {
      const page = info[position];
      const kind = CREDENTIAL_KINDS.includes(field.kind)
        ? field.kind
        : page.type === "password" ? "password" : page.type === "email" ? "email" : "text";
      return { index: field.index, kind, label: page.label, pageType: page.type };
    }),
  };
  const timeout = Math.min(
    Math.max(Number.isFinite(p.timeoutMs) ? p.timeoutMs : CREDENTIAL_TIMEOUT_MS, 10000),
    CREDENTIAL_MAX_TIMEOUT_MS,
  );
  const answer = await askUser(spec, timeout);
  if (answer.approved !== true) {
    return {
      origin: spec.origin,
      cancelled: answer.cancelled === true,
      timedOut: answer.timedOut === true,
      failed: answer.failed,
    };
  }
  // The page may have navigated while the user typed. Never fill a different site.
  const now = await chrome.tabs.get(p.tabId);
  if (originOf(now.url || "") !== spec.origin) {
    throw new Error(`the tab left ${spec.origin} while the user was typing; nothing was filled`);
  }
  const entries = spec.fields
    .filter((field) => typeof answer.values[field.index] === "string")
    .map((field) => ({ index: field.index, value: answer.values[field.index] }));
  const res = await send(p.tabId, "Runtime.evaluate", {
    expression: `(${fillFieldsInPage.toString()})(${JSON.stringify(entries)}, (${pageDomInPage.toString()})())`,
    returnByValue: true,
    userGesture: true,
  });
  if (res?.exceptionDetails) throw new Error("could not fill the fields");
  await markTab(p.tabId);
  const outcome = res.result.value || { filled: [], missing: [] };
  return { origin: spec.origin, filled: outcome.filled, missing: outcome.missing };
}

// FORM_PAGE_START
// Form snapshot and fill. Indices and node identity belong to this snapshot
// only (data-cu-form + the document map), so a cloned attribute or a replaced
// node cannot receive a later fill. Upload keeps its own map and listeners.
function formEngine() {
  const textOf = (node, control) => {
    if (!node || node === control) return "";
    const clone = node.cloneNode(true);
    clone.querySelectorAll("input,textarea,select,button").forEach((child) => child.remove());
    return (clone.textContent || "").replace(/\s+/g, " ").trim();
  };
  const accessibleName = (el, dom) => {
    const ids = (el.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean);
    if (ids.length) {
      const name = ids.map((id) => textOf(dom.byId(el, id), el)).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
      if (name) return name.slice(0, 120);
    }
    const aria = (el.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
    if (aria) return aria.slice(0, 120);
    const labels = el.labels ? Array.from(el.labels) : [];
    const fromLabels = labels.map((label) => textOf(label, el)).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
    if (fromLabels) return fromLabels.slice(0, 120);
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT") return "";
    const clone = el.cloneNode(true);
    clone.querySelectorAll("input,textarea,select").forEach((child) => child.remove());
    return (clone.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120);
  };
  const secretAuto = (el) => {
    const auto = (el.getAttribute("autocomplete") || "").toLowerCase().trim();
    return auto.split(/\s+/).some(token => ["one-time-code", "current-password", "new-password", "cc-csc"].includes(token));
  };
  // Native date and time inputs take one fixed text format whatever the locale
  // shows; the browser itself decides whether a string is a real date.
  const DATE_FORMATS = { date: "YYYY-MM-DD", time: "HH:MM", month: "YYYY-MM", week: "YYYY-Www", "datetime-local": "YYYY-MM-DDTHH:MM" };
  const acceptsDateValue = (type, value) => {
    const probe = document.createElement("input");
    probe.type = type;
    probe.value = value;
    return probe.value === value;
  };
  const norm = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
  const shownText = (el) => {
    const raw = el.tagName === "INPUT" || el.tagName === "TEXTAREA" ? el.value : (el.innerText || el.textContent || "");
    return norm(raw).slice(0, 200);
  };
  const classify = (el) => {
    const role = (el.getAttribute("role") || "").toLowerCase();
    if (el.tagName === "INPUT") {
      const type = (el.type || "text").toLowerCase();
      if (type === "password" || secretAuto(el)) return { type: type === "password" ? "password" : type, kind: "secret" };
      if (type === "hidden") return { type: "hidden", kind: "omit" };
      if (type === "file") return { type: "file", kind: "file" };
      if (type === "submit" || type === "button" || type === "reset" || type === "image") return { type, kind: "submit" };
      if (type === "checkbox") return { type: "checkbox", kind: "checkbox" };
      if (type === "radio") return { type: "radio", kind: "radio" };
    }
    // A combobox is filled by its option text, not by writing the control.
    // Native select, checkbox, radio, file and secret inputs stay what they are.
    if (role === "combobox") {
      return { type: "combobox", kind: "combobox", editable: el.tagName === "INPUT" || el.tagName === "TEXTAREA" };
    }
    if (el.tagName === "BUTTON") return { type: "submit", kind: "submit" };
    // An inline editor is a real text field. It often stops being editable, or
    // the page swaps the node, as soon as the text arrives. Filling it is
    // still a text write; the readback decides whether the text stayed.
    if (el.isContentEditable && el.tagName !== "INPUT" && el.tagName !== "TEXTAREA") return { type: "contenteditable", kind: "contenteditable" };
    if (el.tagName === "TEXTAREA") return secretAuto(el) ? { type: "textarea", kind: "secret" } : { type: "textarea", kind: "text" };
    if (el.tagName === "SELECT") return { type: "select", kind: el.multiple ? "select-multiple" : "select" };
    if (el.tagName === "INPUT") {
      const type = (el.type || "text").toLowerCase();
      if (["text", "email", "search", "tel", "url", "number"].includes(type)) return { type, kind: "text" };
      if (DATE_FORMATS[type]) return { type, kind: "date" };
      return { type, kind: "custom" };
    }
    return { type: role || el.tagName.toLowerCase(), kind: "custom" };
  };
  const fileVisible = (el) => {
    let escapedInert = false;
    for (let node = el; node; node = node.assignedSlot || node.parentElement || node.parentNode?.host || null) {
      if ((node.inert && !escapedInert) || (node !== el && (node.hidden || getComputedStyle(node).display === "none"))) return false;
      if (node.matches && node.matches("dialog:modal")) escapedInert = true;
    }
    return true;
  };
  const includeControl = (el, visible) => {
    if (el.tagName === "INPUT" && (el.type || "").toLowerCase() === "hidden") return false;
    if (el.tagName === "BUTTON" && (el.type || "submit") !== "submit" && (el.getAttribute("role") || "").toLowerCase() !== "combobox") return false;
    if (el.tagName === "INPUT" && (el.type || "").toLowerCase() === "file") return fileVisible(el);
    return visible(el);
  };
  const currentModal = (dom, visible) => {
    const dialogs = dom.queryAll(document, "dialog:modal,[aria-modal=true i]").filter((dialog) => {
      try { return visible(dialog); } catch { return false; }
    });
    return dialogs.length ? dialogs[dialogs.length - 1] : null;
  };
  const catalog = (dom, visible) => {
    const modal = currentModal(dom, visible);
    const sel = "input,textarea,select,button,[contenteditable=true],[role=textbox],[role=combobox],[role=checkbox],[role=radio],[role=listbox],[role=spinbutton]";
    const seen = new Set();
    const out = [];
    for (const el of dom.queryAll(document, sel)) {
      if (seen.has(el) || !includeControl(el, visible)) continue;
      if (modal && !dom.contains(modal, el)) continue;
      seen.add(el);
      out.push(el);
    }
    return out;
  };
  const validationText = (el, dom) => {
    const invalid = el.getAttribute("aria-invalid") === "true" || (el.willValidate && el.validity && !el.validity.valid);
    if (!invalid) return "";
    const errId = (el.getAttribute("aria-errormessage") || "").split(/\s+/).find(Boolean);
    if (errId) {
      const text = textOf(dom.byId(el, errId), el);
      if (text) return text.slice(0, 160);
    }
    return el.willValidate && el.validity && !el.validity.valid && el.validationMessage ? String(el.validationMessage).slice(0, 160) : "";
  };
  const optionsOf = (el) => {
    const options = [];
    let optionsTruncated = false;
    for (const opt of Array.from(el.options || [])) {
      if (options.length >= 40) { optionsTruncated = true; break; }
      options.push({ value: opt.value, label: (opt.label || opt.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80) });
    }
    return { options, optionsTruncated };
  };
  const describeField = (el, index, dom, trustedInput = true) => {
    const info = classify(el);
    if (info.kind === "omit") return null;
    const field = {
      index,
      name: accessibleName(el, dom),
      type: info.type,
      required: !!(el.required || el.getAttribute("aria-required") === "true"),
      invalid: !!((el.willValidate && el.validity && !el.validity.valid) || el.getAttribute("aria-invalid") === "true"),
    };
    if (info.kind === "checkbox" || info.kind === "radio") field.checked = !!el.checked;
    if (info.kind === "radio") {
      field.option = el.value;
      if (el.name) field.group = el.name;
    }
    if (info.kind === "secret") {
      field.secret = true;
      field.unsupported = "secure field";
    } else if (info.kind === "file") field.unsupported = "file input";
    else if (info.kind === "submit") field.unsupported = "submit control";
    else if (info.kind === "custom") field.unsupported = "custom control";
    else if (info.kind === "combobox") {
      field.editable = info.editable === true;
      field.value = shownText(el);
      if (el.disabled || el.getAttribute("aria-disabled") === "true") {
        field.disabled = true;
        field.unsupported = "disabled control";
      } else if (el.readOnly || el.getAttribute("aria-readonly") === "true") {
        field.readOnly = true;
        field.unsupported = "read-only control";
      } else if (trustedInput !== true) field.unsupported = "needs real browser input";
    }
    else if (el.disabled) {
      field.disabled = true;
      field.unsupported = "disabled control";
    } else if (el.readOnly && info.kind !== "checkbox" && info.kind !== "radio") {
      field.readOnly = true;
      field.unsupported = "read-only control";
    } else if (info.kind === "text") field.value = String(el.value ?? "").slice(0, 4000);
    else if (info.kind === "contenteditable") field.value = String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 4000);
    else if (info.kind === "date") {
      field.value = String(el.value ?? "");
      field.format = DATE_FORMATS[info.type];
    }
    else if (info.kind === "select" || info.kind === "select-multiple") {
      const listed = optionsOf(el);
      field.options = listed.options;
      if (listed.optionsTruncated) field.optionsTruncated = true;
      if (info.kind === "select-multiple") {
        field.multiple = true;
        field.value = Array.from(el.selectedOptions, (opt) => opt.value);
      } else field.value = String(el.value ?? "");
    }
    const message = validationText(el, dom);
    if (field.invalid && message) field.validation = message;
    return field;
  };
  const resolve = (snapshotId, index, dom) => {
    const state = document.__deskhandFormSnapshot;
    if (!state || state.snapshotId !== snapshotId || state.url !== location.href.split("#")[0]) return null;
    if (!Number.isInteger(index) || index < 0) return null;
    const matches = dom.queryAll(document, '[data-cu-form="' + index + '"]');
    if (matches.length !== 1) return null;
    const el = state.nodes.get(index);
    if (!el || el !== matches[0] || !el.isConnected || el.ownerDocument !== document) return null;
    return el;
  };
  const snapshot = (dom, visible, trustedInput = true) => {
    const snapshotId = Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16)).join("-");
    const url = location.href.split("#")[0];
    const nodes = new Map();
    document.__deskhandFormSnapshot = { snapshotId, url, nodes };
    for (const old of dom.queryAll(document, "[data-cu-form]")) old.removeAttribute("data-cu-form");
    const fields = [];
    catalog(dom, visible).forEach((el, index) => {
      el.setAttribute("data-cu-form", String(index));
      nodes.set(index, el);
      const field = describeField(el, index, dom, trustedInput === true);
      if (field) fields.push(field);
    });
    let frames = 0;
    for (const frame of dom.queryAll(document, "iframe,frame")) {
      const rect = frame.getBoundingClientRect();
      if (rect.width >= 100 && rect.height >= 40) frames++;
    }
    const result = { title: document.title, url: location.href, snapshotId, fields, frames };
    if (frames > 0) {
      result.framesNotInspected = true;
      result.framesMessage = frames + " embedded frame" + (frames === 1 ? "" : "s") + " not inspected; use browser_frames for supported same-origin child forms";
    }
    return result;
  };
  const validate = (snapshotId, entries, dom, _visible, trustedInput = true) => {
    const state = document.__deskhandFormSnapshot;
    if (!state || state.snapshotId !== snapshotId || state.url !== location.href.split("#")[0]) {
      return { ok: false, error: "stale form snapshot — call browser_form_snapshot" };
    }
    if (!Array.isArray(entries) || entries.length < 1 || entries.length > 40) return { ok: false, error: "entries must list 1 to 40 fields" };
    const errors = [];
    const seen = new Set();
    const groups = new Map();
    for (const entry of entries) {
      if (!entry || !Number.isInteger(entry.index) || entry.index < 0) {
        errors.push("each entry needs an index from browser_form_snapshot");
        continue;
      }
      if (seen.has(entry.index)) {
        errors.push("duplicate index " + entry.index + " — each field may be filled once");
        continue;
      }
      seen.add(entry.index);
      const el = resolve(snapshotId, entry.index, dom);
      if (!el) {
        errors.push("index " + entry.index + " is stale, cloned, replaced, or not in this form snapshot");
        continue;
      }
      const info = classify(el);
      if (info.kind === "secret") errors.push("index " + entry.index + " is a secure field — use browser_request_credentials, not browser_fill");
      else if (info.kind === "file") errors.push("index " + entry.index + " is a file input — use browser_upload_file, not browser_fill");
      else if (info.kind === "submit") errors.push("index " + entry.index + " is a submit control — browser_fill does not submit");
      else if (info.kind === "custom" || info.kind === "omit") errors.push("index " + entry.index + " is an unsupported custom control");
      else if (info.kind === "combobox") {
        if (el.disabled || el.getAttribute("aria-disabled") === "true") errors.push("index " + entry.index + " is disabled");
        else if (el.readOnly || el.getAttribute("aria-readonly") === "true") errors.push("index " + entry.index + " is read-only");
        else if (trustedInput !== true) errors.push("index " + entry.index + " needs real browser input");
        else if (typeof entry.value !== "string" || !norm(entry.value)) errors.push("index " + entry.index + " combobox needs the option text");
      }
      else if (el.disabled) errors.push("index " + entry.index + " is disabled");
      else if (el.readOnly && info.kind !== "checkbox" && info.kind !== "radio") errors.push("index " + entry.index + " is read-only");
      else if (info.kind === "checkbox") {
        if (typeof entry.value !== "boolean") errors.push("index " + entry.index + " checkbox needs a boolean");
      } else if (info.kind === "radio") {
        const group = el.name || ("index:" + entry.index);
        if (groups.has(group)) errors.push("radio group " + group + " has more than one entry");
        groups.set(group, entry.index);
        if (typeof entry.value !== "string" || entry.value !== el.value) errors.push("index " + entry.index + " radio value is not its option");
      } else if (info.kind === "select" || info.kind === "select-multiple") {
        const options = Array.from(el.options, (opt) => opt.value);
        if (info.kind === "select-multiple") {
          if (!Array.isArray(entry.value) || entry.value.some((item) => typeof item !== "string") || new Set(entry.value).size !== entry.value.length || entry.value.some((item) => !options.includes(item))) {
            errors.push("index " + entry.index + " select values are not its options");
          }
        } else if (typeof entry.value !== "string" || !options.includes(entry.value)) errors.push("index " + entry.index + " select value is not an option");
      } else if (info.kind === "date") {
        if (typeof entry.value !== "string") errors.push("index " + entry.index + " needs a string");
        else if (!acceptsDateValue(info.type, entry.value)) errors.push("index " + entry.index + " " + info.type + " input needs " + DATE_FORMATS[info.type] + " or an empty string");
      } else if (info.kind === "text" || info.kind === "contenteditable") {
        if (typeof entry.value !== "string") errors.push("index " + entry.index + " needs a string");
        else if (info.kind === "text" && el.maxLength > 0 && entry.value.length > el.maxLength) errors.push("index " + entry.index + " is longer than maxlength");
      } else errors.push("index " + entry.index + " is an unsupported custom control");
    }
    return errors.length ? { ok: false, error: errors.join("; ") } : { ok: true };
  };
  const dispatchInput = (el) => {
    el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertReplacementText" }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const writeControl = (el, info, value) => {
    if (info.kind === "checkbox" || info.kind === "radio") {
      // A framework such as React learns a checkbox or radio from its click, and
      // ignores a value written past its tracker. Activate the control instead;
      // the readback still reports a page that cancels or reverts the click.
      const want = info.kind === "radio" ? true : value;
      if (el.checked !== want) el.click();
      return;
    }
    if (info.kind === "select-multiple") {
      const setter = Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, "selected")?.set;
      if (!setter) throw new Error("native setter unavailable");
      const wanted = new Set(value);
      for (const opt of el.options) setter.call(opt, wanted.has(opt.value));
      dispatchInput(el);
      return;
    }
    if (info.kind === "contenteditable") {
      const doc = el.ownerDocument;
      el.focus();
      const selection = doc.getSelection?.();
      const range = doc.createRange();
      range.selectNodeContents(el);
      selection?.removeAllRanges();
      selection?.addRange(range);
      // insertText fires the input event an inline editor listens for. A page
      // that removes contenteditable inside that event has still taken the text.
      if (doc.execCommand?.("insertText", false, value) === true) return;
      el.textContent = value;
      dispatchInput(el);
      return;
    }
    const proto = info.kind === "select" ? HTMLSelectElement.prototype : (el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype);
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (!setter) throw new Error("native setter unavailable");
    setter.call(el, value);
    dispatchInput(el);
  };
  const readControl = (el, info) => {
    if (info.kind === "checkbox") return !!el.checked;
    if (info.kind === "radio") return el.checked ? el.value : null;
    if (info.kind === "select-multiple") return Array.from(el.selectedOptions, (opt) => opt.value);
    return el.value;
  };
  const sameValue = (info, expected, observed) => {
    if (info.kind === "select-multiple") {
      return Array.isArray(observed) && Array.isArray(expected) && JSON.stringify([...observed].sort()) === JSON.stringify([...expected].sort());
    }
    return observed === expected;
  };
  const apply = async (snapshotId, entry, dom, visible) => {
    const el = resolve(snapshotId, entry.index, dom);
    if (!el) return { status: "unknown", reason: "target identity changed" };
    const plan = validate(snapshotId, [entry], dom, visible);
    if (!plan.ok) return { status: "stopped", reason: plan.error };
    const before = new Set(catalog(dom, visible));
    const info = classify(el);
    if (info.kind === "combobox") return { status: "stopped", reason: "combobox is applied by the browser input path" };
    let reached = false;
    const onInput = (event) => { if (event.target === el) reached = true; };
    const view = info.kind === "contenteditable" ? el.ownerDocument.defaultView : null;
    view?.addEventListener("input", onInput, true);
    try { writeControl(el, info, entry.value); }
    catch {
      view?.removeEventListener("input", onInput, true);
      return { status: "unknown", reason: "native setter failed" };
    }
    // Drain event microtasks and the next timer turn before deciding values stuck.
    // Longer remote work is not implied complete by this bounded observation.
    await new Promise(resolve => setTimeout(resolve, 0));
    view?.removeEventListener("input", onInput, true);
    if (info.kind === "contenteditable") {
      const norm = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
      const shown = (node) => norm(node ? (node.innerText || node.textContent) : "");
      const expected = norm(entry.value);
      const observed = shown(el);
      const sameNode = resolve(snapshotId, entry.index, dom) === el && el.isConnected
        && document.__deskhandFormSnapshot?.nodes?.get(entry.index) === el;
      const taken = "the text reached the field, then the page replaced the element, so its value could not be read back — call browser_form_snapshot before filling again";
      const locked = "the text reached the field, then the page stopped editing it — call browser_form_snapshot before filling again";
      if (sameNode && observed === expected) {
        const result = { status: "applied" };
        if (!el.isContentEditable) { result.matches = null; result.note = locked; }
        const message = validationText(el, dom);
        if (message) result.validation = message;
        return result;
      }
      // The editor is gone, but the input event ran or the text is still on
      // the node we wrote. That is a fill that landed, not a missing field.
      if (!sameNode && (reached || observed === expected)) {
        return { status: "applied", matches: null, note: taken };
      }
      if (sameNode) return { status: "mismatch", expected: entry.value, observed };
      return { status: "unknown", reason: "field node changed during fill" };
    }
    if (classify(el).kind === "secret") return {status:"unknown", reason:"field became secure during fill"};
    if (resolve(snapshotId, entry.index, dom) !== el) return {status:"unknown",reason:"target identity changed during fill"};
    if (!el.isConnected || document.__deskhandFormSnapshot?.nodes?.get(entry.index) !== el) {
      return { status: "unknown", reason: "field node changed during fill" };
    }
    const observed = readControl(el, info);
    if (!sameValue(info, entry.value, observed)) return { status: "mismatch", expected: entry.value, observed };
    const fresh = catalog(dom, visible).filter((node) => !before.has(node));
    let removed = false;
    for (const node of document.__deskhandFormSnapshot.nodes.values()) if (!node.isConnected) removed = true;
    const result = { status: "applied" };
    const message = validationText(el, dom);
    if (message) result.validation = message;
    if (fresh.length || removed) {
      result.structureChanged = true;
      result.newFields = fresh.map((node) => ({
        name: accessibleName(node, dom),
        type: classify(node).type,
        required: !!(node.required || node.getAttribute("aria-required") === "true"),
      }));
    }
    return result;
  };
  const centre = (node) => {
    const rect = node.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  };
  const prepareCombobox = (snapshotId, index, dom, visible) => {
    const el = resolve(snapshotId, index, dom);
    if (!el || classify(el).kind !== "combobox") return { ok: false, reason: "target identity changed" };
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return { ok: false, reason: "combobox has no visible box" };
    window.__deskhandListboxes = new Set(dom.queryAll(document, "[role=listbox]").filter((box) => {
      try { return visible(box); } catch { return false; }
    }));
    return { ok: true, ...centre(el), editable: el.tagName === "INPUT" || el.tagName === "TEXTAREA", original: shownText(el) };
  };
  const controlledPopup = (el, dom, visible) => {
    const ids = `${el.getAttribute("aria-controls") || ""} ${el.getAttribute("aria-owns") || ""}`.split(/\s+/).filter(Boolean);
    for (const id of ids) {
      const node = dom.byId(el, id);
      if (!node) continue;
      try { if (visible(node)) return node; } catch { /* a detached id is not the popup */ }
    }
    const seen = window.__deskhandListboxes;
    return dom.queryAll(document, "[role=listbox]").find((box) => {
      try { return visible(box) && !(seen && seen.has(box)); } catch { return false; }
    }) || null;
  };
  const scanCombobox = (snapshotId, index, dom, visible) => {
    const el = resolve(snapshotId, index, dom);
    if (!el) return { ok: false, options: [], open: false };
    const popup = controlledPopup(el, dom, visible);
    if (!popup) return { ok: true, options: [], open: false };
    const nodes = [];
    if (popup.getAttribute("role") === "option") nodes.push(popup);
    for (const opt of popup.querySelectorAll("[role=option]")) nodes.push(opt);
    const options = [];
    let truncated = false;
    for (const opt of nodes) {
      if (opt.getAttribute("aria-disabled") === "true" || opt.disabled) continue;
      try { if (!visible(opt)) continue; } catch { continue; }
      if (options.length >= 40) { truncated = true; break; }
      opt.scrollIntoView({ block: "nearest", inline: "nearest" });
      options.push({ text: norm(opt.innerText || opt.textContent || "").slice(0, 200), ...centre(opt) });
    }
    return { ok: true, options, truncated, open: true };
  };
  const readCombobox = (snapshotId, index, dom, visible, expected) => {
    const el = resolve(snapshotId, index, dom);
    if (!el) return { ok: false, observed: "", closed: false };
    const shown = shownText(el);
    const wanted = norm(expected).toLowerCase();
    let selected = false;
    for (const opt of dom.queryAll(document, "[role=option]")) {
      if (opt.getAttribute("aria-selected") === "true" && norm(opt.innerText || opt.textContent).toLowerCase() === wanted) selected = true;
    }
    const popup = controlledPopup(el, dom, visible);
    const expanded = el.getAttribute("aria-expanded");
    const open = expanded === "true" || !!popup;
    return { ok: shown.toLowerCase() === wanted || selected, observed: shown, closed: !open };
  };
  const comboboxFocused = (snapshotId, index, dom) => {
    const el = resolve(snapshotId, index, dom);
    if (!el) return { ok: false };
    if (document.activeElement !== el) el.focus();
    if (typeof el.setSelectionRange === "function") el.setSelectionRange(0, String(el.value || "").length);
    return { ok: true, focused: document.activeElement === el };
  };
  const fieldKind = (snapshotId, index, dom) => {
    const el = resolve(snapshotId, index, dom);
    if (!el) return { kind: "missing" };
    const info = classify(el);
    return { kind: info.kind, editable: info.editable === true };
  };
  return { snapshot, validate, apply, prepareCombobox, scanCombobox, readCombobox, comboboxFocused, fieldKind };
}

const FORM_SNAPSHOT_JS = (trustedInput) => `(() => (${formEngine.toString()})().snapshot((${pageDomInPage.toString()})(), ${isElementVisibleInPage.toString()}, ${trustedInput === true}))()`;
const FORM_VALIDATE_JS = (snapshotId, entries, trustedInput) => `(() => (${formEngine.toString()})().validate(${JSON.stringify(snapshotId)}, ${JSON.stringify(entries)}, (${pageDomInPage.toString()})(), ${isElementVisibleInPage.toString()}, ${trustedInput === true}))()`;
const FORM_APPLY_JS = (snapshotId, entry) => `(() => (${formEngine.toString()})().apply(${JSON.stringify(snapshotId)}, ${JSON.stringify(entry)}, (${pageDomInPage.toString()})(), ${isElementVisibleInPage.toString()}))()`;
const FORM_KIND_JS = (snapshotId, index) => `(() => (${formEngine.toString()})().fieldKind(${JSON.stringify(snapshotId)}, ${JSON.stringify(index)}, (${pageDomInPage.toString()})()))()`;
const FORM_COMBO_PREPARE_JS = (snapshotId, index) => `(() => (${formEngine.toString()})().prepareCombobox(${JSON.stringify(snapshotId)}, ${JSON.stringify(index)}, (${pageDomInPage.toString()})(), ${isElementVisibleInPage.toString()}))()`;
const FORM_COMBO_SCAN_JS = (snapshotId, index) => `(() => (${formEngine.toString()})().scanCombobox(${JSON.stringify(snapshotId)}, ${JSON.stringify(index)}, (${pageDomInPage.toString()})(), ${isElementVisibleInPage.toString()}))()`;
const FORM_COMBO_READ_JS = (snapshotId, index, expected) => `(() => (${formEngine.toString()})().readCombobox(${JSON.stringify(snapshotId)}, ${JSON.stringify(index)}, (${pageDomInPage.toString()})(), ${isElementVisibleInPage.toString()}, ${JSON.stringify(expected)}))()`;
const FORM_COMBO_FOCUS_JS = (snapshotId, index) => `(() => (${formEngine.toString()})().comboboxFocused(${JSON.stringify(snapshotId)}, ${JSON.stringify(index)}, (${pageDomInPage.toString()})()))()`;

function fillValueAllowed(value) {
  if (typeof value === "string") return value.length <= 20000;
  if (typeof value === "boolean") return true;
  return Array.isArray(value) && value.length >= 1 && value.length <= 40 && value.every((item) => typeof item === "string" && item.length <= 20000) && new Set(value).size === value.length;
}

async function formSnapshot(tabId, transport = send) {
  const res = await transport(tabId, "Runtime.evaluate", { expression: FORM_SNAPSHOT_JS(transport.trustedInput === true), returnByValue: true });
  if (res?.exceptionDetails) throw new Error(res.exceptionDetails.text || "form snapshot failed");
  const value = res?.result?.value;
  if (!value?.snapshotId || !Array.isArray(value.fields)) throw new Error("form snapshot failed");
  for (const field of value.fields) if (field?.secret) delete field.value;
  return value;
}

function matchingOptions(options, wanted) {
  const target = String(wanted ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  return (options || []).filter((option) => String(option?.text ?? "").replace(/\s+/g, " ").trim().toLowerCase() === target);
}

async function trustedClick(tabId, transport, x, y) {
  await transport(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0, pointerType: "mouse" });
  const press = { x, y, button: "left", clickCount: 1, pointerType: "mouse" };
  await transport(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", ...press, buttons: 1 });
  await transport(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", ...press, buttons: 0 });
}

async function pressEscape(tabId, transport) {
  const spec = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
  await transport(tabId, "Input.dispatchKeyEvent", { type: "rawKeyDown", ...spec });
  await transport(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...spec });
}

async function dismissCombobox(tabId, transport, evaluate) {
  // A trusted Escape in headless Chrome is handled by the browser and navigates
  // to chrome://settings/help. Automated Chrome still gets a key on the focused
  // control; the user's Chrome gets the trusted key.
  if (await evaluate("navigator.webdriver === true")) {
    await evaluate(`(() => { const target = document.activeElement || document.body || document; target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true })); return true; })()`);
    return;
  }
  await pressEscape(tabId, transport);
}

async function applyCombobox(tabId, snapshotId, entry, transport, evaluate) {
  const prepared = await evaluate(FORM_COMBO_PREPARE_JS(snapshotId, entry.index));
  if (!prepared?.ok) return { status: "unknown", reason: prepared?.reason || "combobox target missing" };
  await trustedClick(tabId, transport, prepared.x, prepared.y);
  if (prepared.editable) {
    const focused = await evaluate(FORM_COMBO_FOCUS_JS(snapshotId, entry.index));
    // insertText goes to the focused node. Selecting the whole page would
    // replace the document, so an unfocused combobox is not typed into.
    if (!focused?.focused) return { status: "unknown", reason: "combobox did not take focus" };
    await transport(tabId, "Input.insertText", { text: entry.value });
  }
  const started = Date.now();
  let lastKey = null;
  let stableSince = Date.now();
  let latest = [];
  let matches = [];
  while (Date.now() - started < 2000) {
    const scan = await evaluate(FORM_COMBO_SCAN_JS(snapshotId, entry.index));
    const options = Array.isArray(scan?.options) ? scan.options : [];
    const key = JSON.stringify(options.map((option) => option.text));
    if (key !== lastKey) {
      lastKey = key;
      stableSince = Date.now();
    }
    latest = options;
    matches = matchingOptions(options, entry.value);
    const stableFor = Date.now() - stableSince;
    if (matches.length === 1 && stableFor >= 120) break;
    if (options.length > 0 && matches.length !== 1 && stableFor >= 350) break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  if (matches.length !== 1) {
    await dismissCombobox(tabId, transport, evaluate);
    const listed = latest.slice(0, 40).map((option) => option.text);
    const why = matches.length === 0 ? "no matching option" : "several matching options";
    const typed = prepared.editable ? "; the typed filter text may remain" : "";
    return {
      status: "stopped",
      reason: `${why}; options: ${listed.map((text) => JSON.stringify(text)).join(", ") || "none"}; value was ${JSON.stringify(prepared.original)}${typed}`,
      options: listed,
      original: prepared.original,
    };
  }
  await trustedClick(tabId, transport, matches[0].x, matches[0].y);
  const closeStarted = Date.now();
  let read = null;
  do {
    read = await evaluate(FORM_COMBO_READ_JS(snapshotId, entry.index, entry.value));
    if (read?.ok || read?.closed || Date.now() - closeStarted > 1000) break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  } while (true);
  if (!read?.ok) return { status: "mismatch", expected: entry.value, observed: read?.observed ?? "" };
  return { status: "applied" };
}

async function fillFormFields(tabId, snapshotId, entries, transport = send, beforeEach = async () => {}) {
  if (typeof snapshotId !== "string" || !snapshotId.trim() || snapshotId.length > 200) throw new Error("stale form snapshot — call browser_form_snapshot");
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 40) throw new Error("entries must list 1 to 40 fields");
  const seen = new Set();
  for (const entry of entries) {
    if (!entry || !Number.isInteger(entry.index) || entry.index < 0) throw new Error("each entry needs an index from browser_form_snapshot");
    if (seen.has(entry.index)) throw new Error(`duplicate index ${entry.index} — each field may be filled once`);
    seen.add(entry.index);
    if (!fillValueAllowed(entry.value)) throw new Error(`index ${entry.index} has an unsupported value`);
  }
  const evaluate = async (expression) => {
    const res = await transport(tabId, "Runtime.evaluate", { expression, returnByValue: true, userGesture: true, awaitPromise: true });
    if (res?.exceptionDetails) throw new Error(res.exceptionDetails.text || "form fill failed");
    return res?.result?.value;
  };
  const guard = async () => {
    try { await beforeEach(); return ""; }
    catch (error) { return error?.message || "page changed"; }
  };
  const blocked = await guard();
  if (blocked) throw new Error(blocked);
  const trustedInput = transport.trustedInput === true;
  const planned = await evaluate(FORM_VALIDATE_JS(snapshotId, entries, trustedInput));
  if (!planned || planned.ok !== true) throw new Error(planned?.error || "form plan was not valid");
  const applied = [];
  const validation = [];
  for (let i = 0; i < entries.length; i++) {
    const changed = await guard();
    if (changed) {
      if (!applied.length) throw new Error(changed);
      return { status: "stopped", reason: changed, applied, remaining: entries.slice(i).map((entry) => entry.index), validation, rollback: false };
    }
    let outcome;
    try {
      const described = await evaluate(FORM_KIND_JS(snapshotId, entries[i].index));
      outcome = described?.kind === "combobox"
        ? await applyCombobox(tabId, snapshotId, entries[i], transport, evaluate)
        : await evaluate(FORM_APPLY_JS(snapshotId, entries[i]));
    }
    catch (error) {
      return { status: "unknown", applied, remaining: entries.slice(i).map((entry) => entry.index), stoppedAt: entries[i].index, message: error?.message || "form fill failed", rollback: false };
    }
    if (!outcome || outcome.status === "unknown") {
      return { status: "unknown", applied, remaining: entries.slice(i).map((entry) => entry.index), stoppedAt: entries[i].index, message: outcome?.reason || "fill outcome unknown", rollback: false };
    }
    if (outcome.status === "mismatch") {
      return { status: "stopped", reason: "value not retained", applied, remaining: entries.slice(i).map((entry) => entry.index), mismatch: { index: entries[i].index, expected: outcome.expected, observed: outcome.observed }, validation, rollback: false };
    }
    if (outcome.status !== "applied") {
      return {
        status: "stopped",
        reason: outcome.reason || outcome.status,
        applied,
        remaining: entries.slice(i).map((entry) => entry.index),
        ...(Array.isArray(outcome.options) ? { options: outcome.options } : {}),
        ...(outcome.original !== undefined ? { original: outcome.original } : {}),
        validation,
        rollback: false,
      };
    }
    applied.push(entries[i].index);
    if (outcome.validation) validation.push({ index: entries[i].index, message: outcome.validation });
    if (outcome.note) {
      const remaining = entries.slice(i + 1).map((entry) => entry.index);
      if (remaining.length) {
        return { status: "stopped", reason: outcome.note, applied, remaining, note: outcome.note, matches: null, validation, rollback: false };
      }
      return { status: "filled", applied, count: applied.length, note: outcome.note, matches: null, ...(validation.length ? { validation } : {}) };
    }
    if (outcome.structureChanged) {
      return { status: "stopped", reason: "structure changed", applied, remaining: entries.slice(i + 1).map((entry) => entry.index), newFields: outcome.newFields || [], validation, rollback: false };
    }
  }
  return { status: "filled", applied, count: applied.length, ...(validation.length ? { validation } : {}) };
}

// Same-origin frame identity. Handles are derived from the parent loader, the
// CDP frame id, the child loader and the frame element, so a navigation or a
// replaced iframe cannot reuse a previous handle. Cross-origin, opaque and
// closed-shadow frames are listed and then refused; this path never attaches
// to an out-of-process frame and never reads a denied document.
function frameHandle(parts) {
  let hash = 2166136261;
  const text = parts.map((part) => String(part ?? "")).join("\0");
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return "f" + (hash >>> 0).toString(16).padStart(8, "0");
}

function optionalFrameId(value) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > 64) throw new Error("frame_id must be the id from browser_frames");
  return value.trim();
}

function frameElementProbe() {
  let closed = false;
  let node = this;
  while (node) {
    const scope = node.getRootNode ? node.getRootNode() : null;
    if (scope && scope.host) {
      if (scope.mode === "closed") closed = true;
      node = scope.host;
    } else break;
  }
  const title = (this.getAttribute && (this.getAttribute("title") || this.getAttribute("name")) || "").replace(/\s+/g, " ").trim().slice(0, 80);
  return { connected: !!this.isConnected, closed, sandboxed: !!this.hasAttribute?.("sandbox"), title };
}

function frameOriginProbe() {
  try {
    const win = this.contentWindow;
    if (!win) return { missing: true };
    return { origin: String(win.origin || ""), href: String(win.location.href || "").split("#")[0] };
  } catch {
    return { opaque: true };
  }
}

function publicFrameLocation(url, securityOrigin) {
  const bare = String(url || "").split("#")[0];
  if (bare === "about:srcdoc" || bare.startsWith("about:srcdoc")) {
    const origin = securityOrigin && securityOrigin !== "null" ? securityOrigin : "null";
    return { origin, path: "", srcdoc: true, shown: "about:srcdoc" };
  }
  try {
    const parsed = new URL(bare);
    if (parsed.protocol === "file:") {
      const origin = securityOrigin && securityOrigin !== "null" ? securityOrigin : "file://";
      return { origin, path: parsed.pathname, srcdoc: false, shown: `file://${parsed.pathname}` };
    }
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      const origin = securityOrigin && securityOrigin !== "null" ? securityOrigin : parsed.origin;
      return { origin, path: parsed.pathname, srcdoc: false, shown: `${parsed.origin}${parsed.pathname}` };
    }
  } catch {}
  const origin = securityOrigin && securityOrigin !== "null" ? securityOrigin : "null";
  return { origin, path: "", srcdoc: false, shown: bare.split("?")[0] || origin };
}

function framePolicyUrl(childUrl, securityOrigin) {
  if (/^https?:\/\//i.test(childUrl)) return childUrl;
  if (/^https?:\/\//i.test(securityOrigin)) return securityOrigin.replace(/\/$/, "") + "/";
  return childUrl || securityOrigin || "";
}

function originsAgree(securityOrigin, locationOrigin) {
  if (securityOrigin === locationOrigin) return true;
  return securityOrigin === "file://" && locationOrigin === "null";
}

function frameBinding(frame) {
  return {
    frameId: frame.frameId,
    cdpFrameId: frame.cdpFrameId,
    loaderId: frame.loaderId,
    backendNodeId: frame.backendNodeId,
    parentLoaderId: frame.parentLoaderId,
    childUrl: frame.childUrl,
    origin: frame.origin,
  };
}

function sameFrame(live, expected) {
  if (!live || !expected) return false;
  return live.frameId === expected.frameId
    && live.cdpFrameId === expected.cdpFrameId
    && live.loaderId === expected.loaderId
    && live.backendNodeId === expected.backendNodeId
    && live.parentLoaderId === expected.parentLoaderId
    && live.childUrl === expected.childUrl
    && live.origin === expected.origin;
}

function flattenFrameTree(node) {
  const out = [];
  for (const child of node?.childFrames || []) {
    out.push(child.frame);
    out.push(...flattenFrameTree(child));
  }
  return out;
}

async function frameCommand(transport, tabId, method, params) {
  try {
    return { value: await transport(tabId, method, params) };
  } catch (error) {
    return { error };
  }
}

async function frameElementInfo(tabId, backendNodeId, transport) {
  const resolved = await frameCommand(transport, tabId, "DOM.resolveNode", { backendNodeId });
  const objectId = resolved.value?.object?.objectId;
  if (!objectId) return { connected: false, closed: false, title: "" };
  const called = await frameCommand(transport, tabId, "Runtime.callFunctionOn", {
    objectId,
    functionDeclaration: frameElementProbe.toString(),
    returnByValue: true,
  });
  await frameCommand(transport, tabId, "Runtime.releaseObject", { objectId });
  return called.value?.result?.value || { connected: false, closed: false, title: "" };
}

function usableOrigin(origin) {
  return !!origin && origin !== "null" && origin !== "://";
}

function srcdocUrl(url) {
  return url === "about:srcdoc" || String(url || "").startsWith("about:srcdoc");
}

function worldLocationAgrees(frame, value) {
  if (!value || typeof value.href !== "string" || typeof value.origin !== "string") return false;
  if (value.href !== frame.childUrl) return false;
  if (frame.elementOrigin && (srcdocUrl(frame.childUrl) || frame.childUrl === "about:blank")) {
    return value.origin === "null" || originsAgree(frame.origin, value.origin);
  }
  return originsAgree(frame.origin, value.origin);
}

async function probeFrameElement(tabId, backendNodeId, transport) {
  const resolved = await frameCommand(transport, tabId, "DOM.resolveNode", { backendNodeId });
  const objectId = resolved.value?.object?.objectId;
  if (!objectId) return { missing: true };
  const called = await frameCommand(transport, tabId, "Runtime.callFunctionOn", {
    objectId,
    functionDeclaration: frameOriginProbe.toString(),
    returnByValue: true,
  });
  await frameCommand(transport, tabId, "Runtime.releaseObject", { objectId });
  return called.value?.result?.value || { missing: true };
}

async function assertFrameDocument(tabId, frame, contextId, transport) {
  if (frame.elementOrigin) {
    const element = await probeFrameElement(tabId, frame.backendNodeId, transport);
    const href = String(element?.href || "").split("#")[0];
    if (!element || element.opaque || element.missing || element.origin !== frame.origin || href !== frame.childUrl) {
      throw new Error("stale frame — the frame document changed");
    }
  }
  let probed;
  try {
    probed = await transport(tabId, "Runtime.evaluate", {
      contextId,
      expression: "({ origin: location.origin, href: location.href.split('#')[0] })",
      returnByValue: true,
    });
  } catch {
    throw new Error("frame document is not inspectable");
  }
  const value = probed?.result?.value;
  if (probed?.exceptionDetails || !worldLocationAgrees(frame, value)) throw new Error("stale frame — the frame document changed");
}

async function listFrames(tabId, transport = send, options = {}) {
  const tree = await transport(tabId, "Page.getFrameTree", {});
  const parent = tree?.frameTree?.frame;
  if (!parent?.id || !parent.loaderId) throw new Error("could not list frames");
  await frameCommand(transport, tabId, "DOM.getDocument", { depth: 0, pierce: true });
  const parentShown = publicFrameLocation(parent.url || "", parent.securityOrigin || "");
  const rules = options.rules;
  const frames = [];
  const bindings = [];
  const used = new Set();
  for (const child of flattenFrameTree(tree.frameTree)) {
    if (!child?.id) continue;
    const childUrl = String(child.url || "").split("#")[0];
    const origin = child.securityOrigin || "";
    const shown = publicFrameLocation(child.url || "", origin);
    const policyUrl = framePolicyUrl(childUrl, origin);
    const owner = await frameCommand(transport, tabId, "DOM.getFrameOwner", { frameId: child.id });
    const backendNodeId = owner.value?.backendNodeId;
    let element = { connected: false, closed: false, title: "" };
    if (Number.isInteger(backendNodeId)) element = await frameElementInfo(tabId, backendNodeId, transport);
    let supported = true;
    let reason = "";
    let inspectOrigin = false;
    const blocked = Array.isArray(rules) && rules.length > 0 && siteRule(rules, policyUrl) === "block";
    const srcdocLike = childUrl === "about:srcdoc" || childUrl.startsWith("about:srcdoc") || childUrl === "about:blank";
    if (child.parentId !== parent.id) {
      supported = false;
      reason = "nested frame";
    } else if (element.sandboxed) {
      supported = false;
      reason = "sandboxed frame";
    } else if (!Number.isInteger(backendNodeId) || element.connected === false) {
      supported = false;
      reason = "detached frame";
    } else if (element.closed) {
      supported = false;
      reason = "closed shadow root";
    } else if (child.unreachableUrl || !child.url) {
      supported = false;
      reason = child.unreachableUrl ? "frame did not load" : "frame is loading";
    } else if (blocked) {
      supported = false;
      reason = `${usableOrigin(shown.origin) ? shown.origin : "null"} is blocked by the user's Computer Use policy — do not try to reach it another way`;
    } else if (!usableOrigin(origin) || srcdocLike) {
      inspectOrigin = true;
    } else if (origin !== parent.securityOrigin) {
      supported = false;
      reason = "cross-origin frame";
    } else if (/^(javascript|data):/i.test(childUrl)) {
      supported = false;
      reason = "unsupported frame url";
    }
    let base = frameHandle([parent.loaderId, child.id, child.loaderId || "", backendNodeId || ""]);
    while (used.has(base)) base += "x";
    used.add(base);
    const binding = {
      frameId: base,
      cdpFrameId: child.id,
      loaderId: child.loaderId || "",
      backendNodeId: backendNodeId ?? null,
      parentLoaderId: parent.loaderId,
      childUrl,
      origin,
      shown: shown.shown,
      srcdoc: shown.srcdoc === true,
      policyUrl,
      supported,
      reason,
      title: element.title || "",
    };
    if (inspectOrigin && binding.supported) {
      const probed = await probeFrameElement(tabId, backendNodeId, transport);
      const href = String(probed?.href || "").split("#")[0];
      const sameParent = probed && !probed.opaque && !probed.missing && usableOrigin(probed.origin) && probed.origin === parent.securityOrigin;
      if (!sameParent) {
        binding.supported = false;
        binding.reason = probed && usableOrigin(probed.origin) ? "cross-origin frame" : "opaque frame origin";
        binding.origin = probed && usableOrigin(probed.origin) ? probed.origin : "null";
        binding.elementOrigin = false;
      } else if (/^(javascript|data):/i.test(href)) {
        binding.supported = false;
        binding.reason = "unsupported frame url";
        binding.elementOrigin = false;
      } else {
        const next = publicFrameLocation(href, probed.origin);
        binding.origin = probed.origin;
        binding.childUrl = href;
        binding.shown = next.shown;
        binding.srcdoc = next.srcdoc === true || srcdocUrl(childUrl);
        binding.policyUrl = framePolicyUrl(href, probed.origin);
        binding.reason = "";
        binding.elementOrigin = true;
      }
    }
    bindings.push(binding);
    const visible = publicFrameLocation(binding.srcdoc ? "about:srcdoc" : binding.childUrl, usableOrigin(binding.origin) ? binding.origin : "null");
    const pub = {
      frameId: binding.frameId,
      title: binding.title,
      origin: blocked ? (usableOrigin(shown.origin) ? shown.origin : "null") : visible.origin,
      path: blocked ? "" : visible.path,
      supported: binding.supported,
    };
    if (binding.srcdoc && binding.supported) pub.srcdoc = true;
    if (!binding.supported) pub.reason = binding.reason;
    frames.push(pub);
  }
  const knownOwners = new Set(bindings.map((frame) => frame.backendNodeId).filter((id) => Number.isInteger(id)));
  const knownFrames = new Set(bindings.map((frame) => frame.cdpFrameId).filter(Boolean));
  const search = await frameCommand(transport, tabId, "DOM.performSearch", { query: "iframe" });
  const searchId = search.value?.searchId;
  const resultCount = search.value?.resultCount || 0;
  if (searchId && resultCount > 0) {
    const results = await frameCommand(transport, tabId, "DOM.getSearchResults", {
      searchId,
      fromIndex: 0,
      toIndex: Math.min(resultCount, 100),
    });
    await frameCommand(transport, tabId, "DOM.discardSearchResults", { searchId });
    for (const nodeId of results.value?.nodeIds || []) {
      const described = await frameCommand(transport, tabId, "DOM.describeNode", { nodeId });
      const node = described.value?.node;
      if (!node || node.nodeName !== "IFRAME" || !Number.isInteger(node.backendNodeId) || knownOwners.has(node.backendNodeId)) continue;
      if (node.frameId && knownFrames.has(node.frameId)) continue;
      const element = await frameElementInfo(tabId, node.backendNodeId, transport);
      const probed = element.closed || element.connected === false ? null : await probeFrameElement(tabId, node.backendNodeId, transport);
      let reason = "opaque frame origin";
      let origin = "null";
      let childUrl = "";
      if (element.connected === false) reason = "detached frame";
      else if (element.closed) reason = "closed shadow root";
      else if (probed && usableOrigin(probed.origin) && probed.origin !== parent.securityOrigin) {
        reason = "cross-origin frame";
        origin = probed.origin;
        childUrl = String(probed.href || "").split("#")[0];
      } else if (probed && probed.origin === parent.securityOrigin && usableOrigin(probed.origin)) {
        reason = "frame document is not inspectable";
        origin = probed.origin;
        childUrl = String(probed.href || "").split("#")[0];
      }
      const policyUrl = framePolicyUrl(childUrl, origin);
      const blocked = Array.isArray(rules) && rules.length > 0 && siteRule(rules, policyUrl) === "block";
      if (blocked) reason = `${usableOrigin(origin) ? origin : "null"} is blocked by the user's Computer Use policy — do not try to reach it another way`;
      let base = frameHandle([parent.loaderId, "unlisted", "", node.backendNodeId]);
      while (used.has(base)) base += "x";
      used.add(base);
      const shown = publicFrameLocation(srcdocUrl(childUrl) ? "about:srcdoc" : childUrl, usableOrigin(origin) ? origin : "null");
      const binding = {
        frameId: base,
        cdpFrameId: "",
        loaderId: "",
        backendNodeId: node.backendNodeId,
        parentLoaderId: parent.loaderId,
        childUrl,
        origin: usableOrigin(origin) ? origin : "null",
        shown: shown.shown,
        srcdoc: false,
        policyUrl,
        supported: false,
        reason,
        title: element.title || "",
        elementOrigin: false,
      };
      bindings.push(binding);
      const pub = {
        frameId: binding.frameId,
        title: binding.title,
        origin: blocked ? (usableOrigin(origin) ? origin : "null") : shown.origin,
        path: blocked ? "" : shown.path,
        supported: false,
        reason,
      };
      frames.push(pub);
    }
  }
  return {
    parentOrigin: parentShown.origin,
    parentPath: parentShown.path,
    parentUrl: String(parent.url || "").split("#")[0],
    parentLoaderId: parent.loaderId,
    frames,
    bindings,
  };
}

async function findFrame(tabId, frameId, transport, options) {
  const listed = await listFrames(tabId, transport, options);
  return { listed, frame: listed.bindings.find((frame) => frame.frameId === frameId) || null };
}

async function frameSnapshot(tabId, frameId, transport = send, options = {}) {
  const found = await findFrame(tabId, frameId, transport, options);
  if (!found.frame) throw new Error("unknown frame — call browser_frames");
  if (options.checkSite) await options.checkSite(found.frame.policyUrl);
  if (!found.frame.supported) throw new Error(found.frame.reason || "frame is unsupported");
  const context = await frameCommand(transport, tabId, "Page.createIsolatedWorld", { frameId: found.frame.cdpFrameId, worldName: "deskhand-form" });
  const contextId = context.value?.executionContextId;
  if (!Number.isInteger(contextId)) throw new Error("frame document is not inspectable");
  await assertFrameDocument(tabId, found.frame, contextId, transport);
  const reading = (id, method, params = {}) => (
    method === "Runtime.evaluate" ? transport(id, method, { ...params, contextId }) : transport(id, method, params)
  );
  reading.trustedInput = transport.trustedInput === true;
  const state = await formSnapshot(tabId, reading);
  if (String(state.url || "").split("#")[0] !== found.frame.childUrl) throw new Error("stale frame — the frame document changed");
  const after = await findFrame(tabId, frameId, transport, options);
  if (!after.frame || !sameFrame(after.frame, found.frame)) throw new Error("stale frame — the frame document changed");
  return {
    state: { ...state, url: found.frame.shown, frameId: found.frame.frameId, scope: "frame" },
    frame: frameBinding(found.frame),
  };
}

async function frameFill(tabId, frameId, snapshotId, entries, expected, transport = send, options = {}) {
  let contextId;
  const refresh = async () => {
    if (options.beforeMutation) await options.beforeMutation();
    const found = await findFrame(tabId, frameId, transport, options);
    if (!found.frame || !sameFrame(found.frame, expected)) throw new Error("stale frame — the frame was replaced or navigated");
    if (options.checkSite) await options.checkSite(found.frame.policyUrl);
    if (!found.frame.supported) throw new Error(found.frame.reason || "frame is unsupported");
    const context = await frameCommand(transport, tabId, "Page.createIsolatedWorld", { frameId: found.frame.cdpFrameId, worldName: "deskhand-form" });
    const next = context.value?.executionContextId;
    if (!Number.isInteger(next)) throw new Error("frame document is not inspectable");
    await assertFrameDocument(tabId, found.frame, next, transport);
    return next;
  };
  const evaluating = (id, method, params = {}) => {
    if (method === "Runtime.evaluate") {
      if (!Number.isInteger(contextId)) throw new Error("stale frame — the frame document changed");
      return transport(id, method, { ...params, contextId });
    }
    return transport(id, method, params);
  };
  evaluating.trustedInput = transport.trustedInput === true;
  return fillFormFields(tabId, snapshotId, entries, evaluating, async () => {
    contextId = await refresh();
  });
}
// FORM_PAGE_END

// ── dispatch ────────────────────────────────────────────────────────────────

const handlers = {
  ping: async () => ({
    pong: true,
    version: EXTENSION_VERSION,
    capabilities: ["ownership-leases-v1", "session-isolation-v1", "indicator-cleanup-v1"],
  }),
  // Why the link to Chrome dropped or stayed down: read it once reconnected.
  diagnostics: async () => {
    await diagnosticsLoaded;
    const alarms = await Promise.resolve(chrome.alarms.getAll?.()).catch(() => null);
    return { now: Date.now(), events: diagnostics, alarms: alarms ?? [] };
  },
  renew_lease: async (p) => ({
    renewed: true,
    expiresAt: clientState(requireClientId(p)).leaseExpiresAt,
    version: EXTENSION_VERSION,
  }),
  open_tab: async (p) => {
    const clientId = requireClientId(p);
    if (p.url) await checkSite(clientId, p.url, p.sites, "open", p.backgroundOnly === true);
    return openTab(clientId, p.url);
  },
  list_tabs: async (p) => listTabs(requireClientId(p), p.all === true),
  use_tab: async (p) => {
    const clientId = requireClientId(p);
    await checkTab(clientId, p.tabId, p.sites, "take over", p.backgroundOnly === true);
    return adoptTab(clientId, p.tabId);
  },
  release_tab: async (p) => releaseTab(requireClientId(p), p.tabId),
  preserve_tab: async (p) => drafts.preserve(requireClientId(p), p.tabId),
  select_tab: async (p) => {
    const clientId = requireClientId(p);
    assertOwned(clientId, p.tabId);
    // The tool contract is "make one of the agent's tabs the visible one. Does
    // not affect the user's tabs" — but activating unconditionally yanked the
    // window away from whatever the user was doing, mid-typing, which is the
    // one thing openTab's `active:false` exists to prevent. Everything the
    // agent needs (insertText, dispatchKeyEvent, Page.captureScreenshot) works
    // on a background tab, so focus only moves when the user is already
    // looking at an agent tab; otherwise the tab stays in the background and
    // the reply says so (#43). `bringToFront` is the explicit opt-in for the
    // cases that need the tab truly shown (native keyboard input, screenshot):
    // it activates the tab and raises its window.
    const target = await chrome.tabs.get(p.tabId);
    const [active] = await chrome.tabs.query({ active: true, windowId: target.windowId });
    const alreadyActive = active?.id === p.tabId;
    const userIsOnAgentTab = active?.id !== undefined && tabOwner.get(active.id) === clientId;
    const force = p.bringToFront === true;
    if (p.backgroundOnly === true && !alreadyActive && (force || userIsOnAgentTab)) {
      foregroundRequired("make a browser tab visible");
    }
    if (!alreadyActive && (force || userIsOnAgentTab)) {
      await chrome.tabs.update(p.tabId, { active: true });
    }
    if (force) await chrome.windows.update(target.windowId, { focused: true });
    const [now] = await chrome.tabs.query({ active: true, windowId: target.windowId });
    return {
      tabId: p.tabId,
      activated: now?.id === p.tabId,
      windowFocused: force,
      userTabActive: !(now?.id !== undefined && tabOwner.get(now.id) === clientId),
    };
  },
  close_all_tabs: async (p) => closeAllTabs(requireClientId(p)),
  close_tab: async (p) => {
    const clientId = requireClientId(p);
    assertOwned(clientId, p.tabId);
    // Closing a tab the user opened would destroy their work, so an adopted tab
    // is released instead. The reply says which happened.
    if (clientState(clientId).adopted.has(p.tabId)) return releaseTab(clientId, p.tabId);
    noteClosed(clientId, p.tabId, "close_tab");
    await chrome.tabs.remove(p.tabId);
    forgetTab(clientId, p.tabId);
    await persistOwnedState();
    return { closed: p.tabId };
  },
  navigate: async (p) => {
    validateReadiness(p, true);
    const clientId = requireClientId(p);
    assertOwned(clientId, p.tabId);
    await checkSite(clientId, p.url, p.sites, "open", p.backgroundOnly === true);
    return withState(p, await navigate(p.tabId, p.url));
  },
  snapshot: async (p) => {
    validateReadiness(p);
    const clientId = requireClientId(p);
    assertOwned(clientId, p.tabId);
    await checkTab(clientId, p.tabId, p.sites, "read", p.backgroundOnly === true);
    const readiness = p.waitForSelector !== undefined ? await waitForReadiness(p) : undefined;
    await checkTab(clientId, p.tabId, p.sites, "read", p.backgroundOnly === true);
    const state = await snapshot(p.tabId, { offset: p.offset, limit: p.limit, changesOnly: p.changesOnly === true, caller: await callerKey(clientId) });
    return readiness ? { ...state, readiness } : state;
  },
  read: async (p) => {
    const clientId = requireClientId(p);
    assertOwned(clientId, p.tabId);
    await checkTab(clientId, p.tabId, p.sites, "read", p.backgroundOnly === true);
    return readPage(p.tabId, { query: p.query, maxChars: p.maxChars, offset: p.offset, includeLinks: p.includeLinks });
  },
  handle_dialog: async (p) => {
    const clientId = requireClientId(p);
    assertOwned(clientId, p.tabId);
    return handleDialog(p.tabId, { action: p.action, promptText: p.promptText, dialogId: p.dialogId });
  },
  page_errors: async (p) => {
    const clientId = requireClientId(p);
    assertOwned(clientId, p.tabId);
    await checkTab(clientId, p.tabId, p.sites, "read errors in", p.backgroundOnly === true);
    return pageProblems(p.tabId);
  },
  hover: async (p) => {
    const clientId = requireClientId(p);
    assertOwned(clientId, p.tabId);
    requireNoDialog(p.tabId);
    await checkTab(clientId, p.tabId, p.sites, "hover in", p.backgroundOnly === true);
    if (!Number.isInteger(p.index) || p.index < 0) {
      throw new Error("index must be an element index from browser_snapshot");
    }
    return hoverElement(p.tabId, p.index, p.expectLabel);
  },
  select_option: async (p) => {
    const clientId = requireClientId(p);
    assertOwned(clientId, p.tabId);
    await checkTab(clientId, p.tabId, p.sites, "choose in", p.backgroundOnly === true);
    return selectOption(p.tabId, p.index, p.values, p.expectLabel);
  },
  click: async (p) => {
    validateReadiness(p, true);
    const clientId = requireClientId(p);
    assertOwned(clientId, p.tabId);
    requireNoDialog(p.tabId);
    if (p.index === undefined && p.expectLabel !== undefined) throw new Error("expect_label needs an index from browser_snapshot");
    await checkTab(clientId, p.tabId, p.sites, "click in", p.backgroundOnly === true);
    noteAgentInput(clientId, p.tabId);
    const result = p.index !== undefined ? await clickElement(p.tabId, p.index, p.expectLabel) : await clickAt(p.tabId, p.x, p.y);
    return withState(p, result);
  },
  type: async (p) => {
    validateReadiness(p, true);
    const clientId = requireClientId(p);
    assertOwned(clientId, p.tabId);
    await checkTab(clientId, p.tabId, p.sites, "type in", p.backgroundOnly === true);
    return withState(p, await typeText(p.tabId, p.text));
  },
  press: async (p) => {
    validateReadiness(p, true);
    const clientId = requireClientId(p);
    assertOwned(clientId, p.tabId);
    await checkTab(clientId, p.tabId, p.sites, "press keys in", p.backgroundOnly === true);
    noteAgentInput(clientId, p.tabId);
    return withState(p, await pressKey(p.tabId, p.key));
  },
  upload_file: async (p) => {
    validateReadiness(p, true);
    const clientId = requireClientId(p);
    assertOwned(clientId, p.tabId);
    const committed = async () => {
      assertOwned(clientId, p.tabId);
      const tab = await chrome.tabs.get(p.tabId);
      if (tab.pendingUrl && tab.pendingUrl !== tab.url) throw new Error("navigation in progress — observe the committed page before attachment");
      await checkSite(clientId, tab.url || "", p.sites, "upload to", p.backgroundOnly === true);
      return tab;
    };
    const tab = await committed();
    const key = "uploadSnapshot:" + p.tabId;
    const identity = (await chrome.storage.session.get(key))[key];
    if (identity?.url !== tab.url?.split('#')[0]) throw new Error("stale upload snapshot — call browser_snapshot");
    const result = await uploadFileToInput(p.tabId,p.index,p.files,p.expectedFiles,identity,committed);
    try {
      await markTab(p.tabId);
      await committed();
      return await withState(p,result);
    } catch (error) {
      return {...result,postStateError:error?.message || "post-attachment observation unavailable"};
    }
  },
  frames: async (p) => {
    const clientId = requireClientId(p);
    assertOwned(clientId, p.tabId);
    const tab = await chrome.tabs.get(p.tabId);
    if (tab.pendingUrl && tab.pendingUrl !== tab.url) throw new Error("navigation in progress — observe the committed page before reading frames");
    await checkTab(clientId, p.tabId, p.sites, "read", p.backgroundOnly === true);
    const listed = await listFrames(p.tabId, send, { rules: p.sites });
    const parentUrl = (tab.url || "").split("#")[0];
    if (listed.parentUrl && parentUrl && listed.parentUrl !== parentUrl) throw new Error("stale frame — parent document changed");
    return { parentOrigin: listed.parentOrigin, parentPath: listed.parentPath, frames: listed.frames };
  },
  form_snapshot: async (p) => {
    validateReadiness(p);
    const clientId = requireClientId(p);
    assertOwned(clientId, p.tabId);
    const frameId = optionalFrameId(p.frameId);
    const committedRead = async () => {
      assertOwned(clientId, p.tabId);
      const tab = await chrome.tabs.get(p.tabId);
      if (tab.pendingUrl && tab.pendingUrl !== tab.url) throw new Error("navigation in progress — observe the committed page before reading forms");
      await checkSite(clientId, tab.url || "", p.sites, "read", p.backgroundOnly === true);
    };
    await committedRead();
    const readiness = p.waitForSelector !== undefined ? await waitForReadiness(p) : undefined;
    await committedRead();
    if (frameId) {
      const tab = await chrome.tabs.get(p.tabId);
      if (tab.pendingUrl && tab.pendingUrl !== tab.url) throw new Error("navigation in progress — observe the committed page before reading frames");
      const parentUrl = (tab.url || "").split("#")[0];
      const current = await listFrames(p.tabId, send, { rules: p.sites });
      if (current.parentUrl && parentUrl && current.parentUrl !== parentUrl) throw new Error("stale frame — parent document changed");
      const opened = await frameSnapshot(p.tabId, frameId, send, {
        rules: p.sites,
        checkSite: (url) => checkSite(clientId, url, p.sites, "read", p.backgroundOnly === true),
      });
      const after = await listFrames(p.tabId, send, { rules: p.sites });
      if (after.parentUrl && parentUrl && after.parentUrl !== parentUrl) throw new Error("stale frame — parent document changed");
      await chrome.storage.session.set({
        ["formSnapshot:" + p.tabId]: { snapshotId: opened.state.snapshotId, url: (tab.url || "").split("#")[0], scope: "frame", frame: opened.frame },
      });
      return readiness ? { ...opened.state, readiness } : opened.state;
    }
    const state = await formSnapshot(p.tabId);
    const url = String(state.url || "").split("#")[0];
    await chrome.storage.session.set({ ["formSnapshot:" + p.tabId]: { snapshotId: state.snapshotId, url, scope: "top" } });
    return readiness ? { ...state, readiness } : state;
  },
  fill: async (p) => {
    validateReadiness(p, true);
    const clientId = requireClientId(p);
    const frameId = optionalFrameId(p.frameId);
    const committed = async () => {
      assertOwned(clientId, p.tabId);
      const tab = await chrome.tabs.get(p.tabId);
      if (tab.pendingUrl && tab.pendingUrl !== tab.url) throw new Error("navigation in progress — observe the committed page before filling");
      await checkSite(clientId, tab.url || "", p.sites, "fill", p.backgroundOnly === true);
      return tab;
    };
    const tab = await committed();
    const key = "formSnapshot:" + p.tabId;
    const identity = (await chrome.storage.session.get(key))[key];
    const parentUrl = (tab.url || "").split("#")[0];
    if (frameId) {
      if (!identity || identity.snapshotId !== p.snapshotId || identity.url !== parentUrl) throw new Error("stale form snapshot — call browser_form_snapshot");
      if (identity.scope !== "frame" || !identity.frame) throw new Error("this form snapshot is for the top-level document");
      if (identity.frame.frameId !== frameId) throw new Error("this form snapshot belongs to a different frame");
      const result = await frameFill(p.tabId, frameId, p.snapshotId, p.entries, identity.frame, send, {
        rules: p.sites,
        checkSite: (url) => checkSite(clientId, url, p.sites, "fill", p.backgroundOnly === true),
        beforeMutation: committed,
      });
      try {
        await markTab(p.tabId);
        await committed();
        return await withState(p, { ...result, frameId });
      } catch (error) {
        return { ...result, frameId, postStateError: error?.message || "post-fill observation unavailable" };
      }
    }
    if (identity?.scope === "frame") throw new Error("this form snapshot belongs to a frame");
    if (!identity || identity.snapshotId !== p.snapshotId || identity.url !== parentUrl) {
      throw new Error("stale form snapshot — call browser_form_snapshot");
    }
    const result = await fillFormFields(p.tabId, p.snapshotId, p.entries, send, committed);
    try {
      await markTab(p.tabId);
      await committed();
      return await withState(p, result);
    } catch (error) {
      return { ...result, postStateError: error?.message || "post-fill observation unavailable" };
    }
  },
  screenshot: async (p) => {
    const clientId = requireClientId(p);
    assertOwned(clientId, p.tabId);
    await checkTab(clientId, p.tabId, p.sites, "look at", p.backgroundOnly === true);
    return screenshot(p.tabId);
  },
  request_credentials: async (p) => {
    const clientId = requireClientId(p);
    assertOwned(clientId, p.tabId);
    if (p.backgroundOnly === true) foregroundRequired("show a credential window");
    await checkTab(clientId, p.tabId, p.sites, "sign in to", false);
    return requestCredentials(clientId, p);
  },
};

async function handleCommand(msg, replyPort) {
  await ensureStateReady();
  const { id, command, params: raw = {} } = msg || {};
  // MCP clients may send null for an optional argument they did not set, and
  // the hosts pass it through; null means absent everywhere below.
  const params = Object.fromEntries(Object.entries(raw ?? {}).filter(([, value]) => value !== null));
  try {
    const processId = requireClientId(params);
    if (command === "close_client_tabs") {
      // Snapshot queues too: an open may be waiting to create its client state.
      const keys = new Set([...clients.keys(), ...commandQueues.keys()]);
      const owned = [...keys].filter((key) => key === processId ||
        clients.get(key)?.processId === processId);
      const results = await Promise.all(owned.map((key) => enqueue(key, () => closeAllTabs(key, "server_exit"))));
      return reply(replyPort, id, { closed: results.reduce((n, r) => n + r.closed, 0),
        released: results.reduce((n, r) => n + r.released, 0), warnings: results.flatMap(r=>r.warnings || []) });
    }
    const handler = handlers[command];
    if (!handler) throw new Error(`unknown command: ${command}`);
    const sessionId = params.sessionId;
    if (sessionId !== undefined && (typeof sessionId !== "string" ||
        !sessionId.trim() || sessionId.length > 128)) {
      throw new Error("session_id must be a nonblank string of at most 128 characters");
    }
    // JSON tuple encoding prevents session ids from colliding across processes.
    const clientId = sessionId === undefined ? processId : JSON.stringify([processId, sessionId]);
    const state = clientState(clientId);
    state.processId = processId;
    state.sessionId = sessionId ?? null;
    renewLease(state, params.leaseTtlMs);
    const result = await enqueue(clientId, () => {
      // A preceding cleanup may have removed the state while this waited.
      const current = clientState(clientId);
      Object.assign(current, { processId, sessionId: sessionId ?? null });
      renewLease(current, params.leaseTtlMs);
      return Promise.resolve(handler({ ...params, clientId })).then(async (value) => {
        await persistOwnedState();
        return value;
      });
    });
    reply(replyPort, id, result);
  } catch (e) {
    replyError(replyPort, id, e && e.message ? e.message : e);
  }
}

chrome.tabs.onCreated.addListener(claimChildTab);

chrome.tabs.onRemoved.addListener((tabId) => {
  siteFavicons.delete(tabId);
  agentInputAt.delete(tabId);
  const clientId = tabOwner.get(tabId);
  if (clientId && !closureNoted.has(tabId)) void noteClosed(clientId, tabId, "outside");
  closureNoted.delete(tabId);
  if (!tabOwner.has(tabId) && !attached.has(tabId)) return;
  if (clientId) {
    const state = clients.get(clientId);
    state?.tabs.delete(tabId);
    state?.adopted.delete(tabId);
  }
  tabOwner.delete(tabId);
  attached.delete(tabId);
  void persistOwnedState();
});

void ensureStateReady().then(connect);
