// deskhand service worker. Holds the native-messaging connection to `deskhand-browser-host`,
// turns commands from the daemon into calls on the page agent (content.js), and forwards
// page events back. It decides nothing: policy, leases and auditing live in the daemon. The one thing it
// remembers is which tabs the daemon had it open or take over, so that it never closes any other tab and can
// close the ones it opened if the daemon goes away.
const api = globalThis.browser ?? globalThis.chrome;
const HOST = "dev.deskhand.engine";
const BROWSER = typeof browser !== "undefined" && navigator.userAgent.includes("Firefox") ? "firefox" : "chrome";

let port = null;
// The history of the link to the daemon, for the options page: why it dropped and when it came back. Kept in session storage so it
// outlives the worker being stopped, which is when a reconnect goes missing. Nothing in it comes from a page: only these words and
// the browser's own error text for a port.
const LINK_LOG = "linkLog";
const LINK_LOG_MAX = 60;
let linkLog = null; // loaded on first use
function diagnose(ev, detail) {
  const entry = { t: Date.now(), ev, ...(detail ?? {}) };
  const store = api.storage?.session;
  if (!store) return;
  linkLog = (linkLog ?? store.get(LINK_LOG).then((r) => (Array.isArray(r?.[LINK_LOG]) ? r[LINK_LOG] : []), () => [])).then((list) => {
    const last = list[list.length - 1];
    if (last && last.ev === entry.ev && last.why === entry.why) list = list.slice(0, -1).concat({ ...last, t: entry.t, n: (last.n ?? 1) + 1 }); // the same thing again (a daemon that is not running, every 30 s): counted, not listed
    else list = list.concat(entry).slice(-LINK_LOG_MAX);
    return Promise.resolve(store.set({ [LINK_LOG]: list })).then(() => list, () => list);
  });
}
// wave2/browser: tabs the daemon asked us to open (created) or to take over (adopted). Only these can be closed.
// A set whose every change is written to session storage (kept while the browser runs, gone when it quits, so a tab id means the
// same tab): the worker may be stopped and started again while tabs of the agent's are open, and `reapOrphans` must know which.
class Remembered extends Set {
  add(v) { super.add(v); rememberOwned(); return this; }
  delete(v) { const had = super.delete(v); if (had) rememberOwned(); return had; }
  clear() { const had = this.size > 0; super.clear(); if (had) rememberOwned(); }
}
const created = new Remembered();
const adopted = new Set();
const owned = (id) => created.has(id) || adopted.has(id);
// Tabs the person's Clean up let go of while the daemon still thought it held them. The daemon is not told (see `cleanUp`), so until a
// new `select` takes the tab over again, every command that writes to it or asks for a credential is refused here as not_found.
const released = new Set();
// A count per tab that goes up each time the worker lets the tab go (the daemon released or closed it, the person's Clean up did, the tab went
// away) or the requests on it are cancelled (by tab, a revert, a release). A request that began while the worker held the tab and is still under way when this changes is dropped: ownership checked once at
// the start is not ownership at the end (a credential prompt must not open, nor fill, for a tab let go of in between, even if it was taken
// over again meanwhile).
const letGoCount = new Map();
const letGo = (id) => letGoCount.set(id, (letGoCount.get(id) ?? 0) + 1);
const letGoOf = (id) => letGoCount.get(id) ?? 0;
// Commands that change a page or ask for a credential. (Reads of a tab the daemon was never given are allowed, as before; the debugger
// commands and the tab commands already check `owned`.)
const WRITES = new Set(["click", "append", "set", "hover", "key", "key_probe", "type", "secret", "focus", "scroll", "dropdown", "credentials"]);
let watching = false;
const watched = new Set(); // tabs the page agent was told to watch: `watch: false` must reach each of them, not only the one in front

// ---- R6.6: keepalive, watchdog and reconnect --------------------------------------------------------------------
// The port to the native host is the only link to the daemon. It goes down when the worker is stopped (the browser
// closes it) and then nothing reconnects until the worker runs again; and a host or daemon that stops answering
// leaves it open but useless. So: after a lost connection a run of quick retries (QUICK_RETRY_MS, about 31 s), then an alarm
// every 30 s (every 60 s for a person whose daemon has not answered for a while, never slower: see BACKOFF) that reconnects if
// the port is gone; the worker also connects when it starts, when the browser starts and when the extension is installed or
// updated. While connected the worker pings the daemon and, after MAX_UNANSWERED pings with
// nothing heard back, tears the port down and connects again. Each message on the port also counts as activity, so
// a worker in use is not suspended. The watchdog only runs when the daemon's `ready` says it answers pings (an older
// daemon never would), and the alarm only where the browser has `alarms` (feature-detected). Both manifests declare it: Firefox
// suspends its MV3 event page when idle just as Chrome stops a worker, and without the alarm a suspended page never reconnected
// (seen in real Firefox, R6.5).
const PING_EVERY_MS = 5000;
const MAX_UNANSWERED = 3; // 15 to 20 s of silence: the check runs every 5 s, and the third unanswered ping is judged at the next one
const STABLE_MS = 20000; // a connection must stay up this long before the next outage starts its backoff from 1 s again
const KEEPALIVE = "deskhand-keepalive";
const PERIOD_MIN = 0.5; // 30 s: the shortest period Chrome 120 and later allow
// The retries right after a connection is lost; once they are used up the alarm is the only trigger, until a connection has stayed up
// for STABLE_MS (a daemon that was restarted is back within the first 31 s of these; a later one is found by the alarm).
// They start close together: a daemon that was restarted is there again in well under a second, and a call the agent makes meanwhile waits
// for this link (the daemon gives it about 14 s), so gaps of 8 and 16 s made that call fail.
const QUICK_RETRY_MS = [250, 500, 1000, 1000, 2000, 2000, 3000, 3000, 4000, 5000, 5000, 5000];
// A person who never runs the daemon should not have the browser start a native host every 30 s for ever: after this many
// failed attempts in a row without the daemon ever answering, the alarm slows down to once a minute, never more, and it goes
// back to 30 s as soon as a connection succeeds. The alarm's own period is what remembers this across worker restarts.
const BACKOFF = [[0, PERIOD_MIN], [10, 1]]; // [failed attempts so far, alarm period in minutes]
const periodFor = (n) => BACKOFF.reduce((m, [from, min]) => (n >= from ? min : m), PERIOD_MIN);
const failuresFor = (min) => BACKOFF.find(([, m]) => m === min)?.[0];
let failures = 0;
let quickUsed = 0; // quick retries used since the last connection that stayed up, or that ended for another reason than being replaced
let replaced = false; // another connection of this browser (a second profile) took this one's place at the daemon
let period = PERIOD_MIN;
function setPeriod(min) {
  if (min === period || !(api.alarms?.create && api.alarms?.onAlarm)) return;
  period = min;
  try { Promise.resolve(api.alarms.create(KEEPALIVE, { periodInMinutes: min })).catch(() => {}); } catch (_) {}
}
function failed() { failures++; setPeriod(periodFor(failures)); if (period > PERIOD_MIN) stagger(false); } // one attempt that never heard from the daemon
function answered() { failures = 0; setPeriod(PERIOD_MIN); stagger(true); }
// A worker the browser stopped comes back with the alarm, up to 30 s later: longer than a call waits for the link. Two more alarms, 10 and 20 s
// after the first, bring it back within 10 s. Only for a person whose daemon answers: once it has not for a while they go.
const STAGGER = [["deskhand-keepalive-2", 10_000], ["deskhand-keepalive-3", 20_000]];
const isKeepalive = (name) => name === KEEPALIVE || STAGGER.some(([n]) => n === name);
function stagger(on) {
  if (!(api.alarms?.create && api.alarms?.onAlarm && api.alarms?.clear)) return;
  for (const [name, after] of STAGGER) {
    try {
      if (!on) { Promise.resolve(api.alarms.clear(name)).catch(() => {}); continue; }
      Promise.resolve(api.alarms.get?.(name)).then((a) => a ? undefined : api.alarms.create(name, { when: Date.now() + PERIOD_MIN * 60_000 + after, periodInMinutes: PERIOD_MIN })).catch(() => {});
    } catch (_) { /* the first alarm is enough */ }
  }
}
let reconnectTimer = null;
let watchdogTimer = null;
let stableTimer = null;
let daemonPings = false; // the daemon said it answers pings
let unanswered = 0;
let heard = false; // the daemon sent anything on the current port

function connect() {
  if (reconnectTimer !== null) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (port) return;
  let p;
  try {
    p = api.runtime.connectNative(HOST);
  } catch (_) {
    failed();
    return schedule();
  }
  port = p;
  heard = false;
  daemonPings = false;
  unanswered = 0;
  p.onMessage.addListener((msg) => {
    if (port !== p) return; // a port that was torn down says nothing more
    unanswered = 0; // anything from the daemon shows it is there
    if (!heard) { heard = true; answered(); }
    if (msg?.type === "ready") {
      // Two profiles of one browser replace each other's connection at the daemon, and each would then reconnect at once and take it
      // back, for ever: for them the quick retries start over only after the connection has stayed up. The daemon says when that is what
      // happened (`replaced`); without it a link that was up starts over at once, so that one lost twice in a row comes back as fast.
      if (stableTimer !== null) clearTimeout(stableTimer);
      stableTimer = setTimeout(() => { stableTimer = null; if (port === p) { quickUsed = 0; replaced = false; } }, STABLE_MS);
      if (msg.says_replaced === 1 && !replaced) quickUsed = 0;
      daemonPings = typeof msg.ping === "number" && msg.ping >= 1;
      if (typeof msg.tab_lease_s === "number" && msg.tab_lease_s >= 0) { leaseMs = Math.min(msg.tab_lease_s, 86400) * 1000; rememberOwned(); } // how long the daemon wants a lost agent's tabs kept
      diagnose("ready", { lease_s: leaseMs / 1000 });
      return;
    }
    if (msg?.type === "ping") { try { p.postMessage({ type: "pong" }); } catch (_) { dropped(p); } return; }
    if (msg?.type === "pong") return;
    if (msg?.type === "replaced") { replaced = true; return; }
    return onCommand(msg, p);
  });
  p.onDisconnect.addListener(() => {
    // read it so the browser does not log an unchecked error (Firefox puts it on the port)
    const why = String(api.runtime.lastError?.message ?? p.error?.message ?? "");
    diagnose("port closed", { why: why.slice(0, 120) });
    // a host the browser cannot find (no native-messaging manifest) or may not use is not there a few seconds later either: only the
    // alarm tries again
    dropped(p, /not found|no such native application|forbidden/i.test(why));
  });
  // `ping: 1`: this extension answers the daemon's pings (R6.6), so the daemon may judge it by them
  try {
    p.postMessage({ type: "hello", browser: BROWSER, extension_version: api.runtime.getManifest().version, ping: 1, hold: 1, owner: 1 });
  } catch (_) {
    return dropped(p); // the port closed already
  }
  watchdog();
}

// The port `p` is gone (the host exited, the daemon closed, or the watchdog gave up on it): clean up after the agent
// and try again later.
function dropped(p, hopeless = false) {
  if (port !== p) return; // already handled
  port = null;
  if (!heard) failed(); // it never heard the daemon: the host started and found none, or could not start
  if (watchdogTimer !== null) { clearTimeout(watchdogTimer); watchdogTimer = null; } // the next port gets a full period
  if (stableTimer !== null) { clearTimeout(stableTimer); stableTimer = null; } // it did not stay up long enough to count
  holdCreated(); // the agent is gone: the tabs it opened are kept for a while (see `held`), the person's tabs it took over are let go
  for (const id of [...prompts.keys()]) finishPrompt(id, { cancelled: true }); // and nobody is waiting for what the person would type
  schedule(hopeless);
}

function schedule(hopeless = false) {
  if (reconnectTimer !== null) return; // one attempt pending at a time
  if (hopeless) quickUsed = QUICK_RETRY_MS.length; // retrying in seconds cannot install a manifest
  if (quickUsed >= QUICK_RETRY_MS.length) return; // the alarm is the only trigger now (and a browser without alarms: the next start of the worker)
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, QUICK_RETRY_MS[quickUsed++]);
}

function watchdog() {
  if (watchdogTimer !== null) return;
  watchdogTimer = setTimeout(() => {
    watchdogTimer = null;
    const p = port;
    if (!p) return; // connect() starts it again
    if (daemonPings) {
      if (unanswered >= MAX_UNANSWERED) {
        // the host or the daemon stopped answering with the port still open: drop it (disconnect() does not fire our
        // own onDisconnect) and connect again, which starts a new host
        try { p.disconnect(); } catch (_) {}
        dropped(p);
        return;
      }
      unanswered++;
      try { p.postMessage({ type: "ping" }); } catch (_) { dropped(p); return; }
    }
    watchdog();
  }, PING_EVERY_MS);
}

// the alarm survives the worker being stopped and starts it again; its listener must be added at the top level
if (api.alarms?.create && api.alarms?.onAlarm) {
  api.alarms.onAlarm.addListener((a) => {
    if (!isKeepalive(a?.name)) return;
    if (!port) connect();
    sweepHeld().catch(() => {}); // a lease that ran out while the worker was stopped is closed when it wakes
  });
  // Look first: creating it again on every start of the worker would restart its period each time. Neither failure may go
  // unhandled (Chrome answers with a promise, Firefox with nothing).
  try {
    Promise.resolve(api.alarms.get?.(KEEPALIVE))
      .then((a) => {
        const known = failuresFor(a?.periodInMinutes);
        if (known === undefined || heard) {
          // none yet, an odd one, or the daemon has answered since this worker started: the plain period
          period = PERIOD_MIN;
          return a?.periodInMinutes === PERIOD_MIN ? undefined : api.alarms.create(KEEPALIVE, { periodInMinutes: PERIOD_MIN });
        }
        // a worker that was stopped and started again picks the back-off up where the alarm left it: no daemon has answered for a
        // while, so each wake makes one attempt (not a run of quick retries, which would start a native host every few seconds
        // for someone who never runs the daemon)
        period = a.periodInMinutes;
        failures = Math.max(failures, known);
        setPeriod(periodFor(failures));
        if (known > 0) {
          quickUsed = QUICK_RETRY_MS.length;
          if (reconnectTimer !== null) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        }
      })
      .catch(() => {});
  } catch (_) {}
}

// The browser starting and the extension being installed or updated are reasons to connect now (the worker evaluating, at the bottom, is
// the third). `connect` does nothing while a port is open, and brings a pending retry forward.
api.runtime.onStartup?.addListener(() => connect());
api.runtime.onInstalled?.addListener(() => connect());

// An answer goes back on the port the command came in on, and only while that port is the current one: after a
// reconnect the daemon numbers its commands from 1 again, so a late answer must not be taken for a new command's.
const replyOn = (from) => (id, body) => { if (from && port === from) { try { from.postMessage({ id, ...body }); } catch (_) {} } };

async function listTabs() {
  const focused = await api.tabs.query({ active: true, lastFocusedWindow: true });
  const focusedId = focused[0]?.id;
  const tabs = await api.tabs.query({});
  tabs.sort((a, b) => a.windowId - b.windowId || a.index - b.index);
  return tabs.map((t) => ({ tab: t.id, title: t.title ?? "", url: t.url ?? "", active: t.id === focusedId, showing: !!t.active, loading: t.status === "loading", held: held.has(t.id), ...(owners.has(t.id) && (created.has(t.id) || held.has(t.id)) ? { owner: owners.get(t.id) } : {}) }));
}

// Why a browser call failed, from its message alone (the message is never passed on: it can carry a page's address). `not_found`: the tab
// or frame is gone (closed, or a frame the page removed). `unsupported`: a page the browser forbids scripting. `unavailable`: a
// moment that may pass (no page agent in the document yet, the page navigating, a port that closed). Anything else: `fallback`.
const GONE = /No tab with id|Invalid tab ID|tab was closed|No frame with id|Frame with ID \d+ was removed|frame was removed|Frame not found|No window with id/i;
const TRANSIENT = /Tabs cannot be edited|Receiving end does not exist|Could not establish connection|context invalidated|message port closed|disconnected/i;
const failureOf = (e, fallback) => {
  const m = String(e?.message ?? e ?? "");
  return GONE.test(m) ? "not_found" : TRANSIENT.test(m) ? "unavailable" : fallback;
};
// Reads can be asked again when the page agent was not answering yet; nothing that writes, presses or asks for a credential is (it may
// have run, and would run twice). A command whose page agent was not there at all (`AGENT_MISSING`) never ran, so any of them may be sent again.
const READS = new Set(["snapshot", "text", "form", "frames", "at", "secret_shown"]);
const AGENT_MISSING = "agent_missing";
const INJECT_RETRY_MS = [100, 250]; // a page that is still being replaced by the one it is navigating to: bounded, 350 ms in all
const afterMs = (ms) => new Promise((r) => setTimeout(r, ms));

// Run a command in a tab's page agent, injecting it first if needed. Pages the browser
// forbids scripting (chrome://, the web store, PDF viewer) answer "unsupported"; a tab or frame that is gone, "not_found"; a page agent
// that did not answer (a document that was replaced between the injection and the command, as right after a tab opens), "unavailable"
// after a short bounded retry. With `frameId` the command runs in
// that one frame of the tab (R6.2: a frame of another origin), never in the tab's own document.
// `stillValid`, when given, is asked once the page agent is in and before the command (the one that carries a person's typed values, for
// one) is sent: nothing waits between its answer and the call, so a tab let go of during the injection is never written to.
async function inPage(tabId, cmd, frameId, stillValid) {
  const target = frameId === undefined ? { tabId } : { tabId, frameIds: [frameId] };
  let last = "unavailable";
  for (let attempt = 0; attempt <= INJECT_RETRY_MS.length; attempt++) {
    if (attempt > 0) await afterMs(INJECT_RETRY_MS[attempt - 1]);
    let retry = false;
    try {
      await api.scripting.executeScript({ target, files: ["content.js"] });
      if (stillValid && !stillValid()) return { err: "not_found" };
      const [res] = await api.scripting.executeScript({
        target,
        func: (c) => (globalThis.__deskhand ? globalThis.__deskhand.run(c) : { err: "agent_missing" }),
        args: [cmd],
      });
      const r = res?.result;
      if (r === undefined || r === null) { last = "unavailable"; retry = READS.has(cmd?.cmd); } // it may have run: asked again only if that is harmless
      else if (r.err === AGENT_MISSING) { last = "unavailable"; retry = true; } // it never ran
      else return r;
    } catch (e) {
      last = failureOf(e, "unsupported");
      retry = last === "unavailable" && READS.has(cmd?.cmd);
    }
    if (!retry) break;
  }
  return { err: last };
}

// ---- R6.2: frames of another origin ------------------------------------------------------------------------------
// The page agent of the tab's own document cannot enter a frame of another origin (the browser gives it no document for one).
// The extension can: its script is injected into that one frame, by id. What this file does about it is small on purpose, and
// decides nothing:
//  - `xframes` says which direct child frames the tab has, each with the address it shows right now (the frame's own
//    `location.href`) and where it sits among the page's frames. Only that: nothing of a frame's content is read, and no
//    frame is entered. The daemon holds the site policy: it judges every address, and asks for the frames it allows.
//  - a command for a frame (`frame`, the id this file gave out, and `expect_url`, the address the daemon judged) is run in that
//    frame only if it is one of four reads and writes (`snapshot`, `text`, `form`, `set`: a click, a key, a hover, a file, a
//    credential are never sent into a frame of another origin), and the page agent there refuses it unless the frame still shows
//    exactly that address, has an origin of its own (not a sandboxed or opaque one), and is not the tab's own document.
// No permission is added: `scripting` and `<all_urls>` already reach every frame of a tab (see docs/extension-permissions.md).
const FRAME_CMDS = new Set(["snapshot", "text", "form", "set"]);
const MAX_PROBED = 50;
// Runs inside each frame (it is serialised: no closure may be used). A direct child of the tab's document says where it sits among
// the document's frames, by looking itself up in `window.parent.frames`, which a parent of any origin lets be read.
function probeFrame() {
  try {
    if (window === window.top) return null;
    if (window.parent !== window.top) return { child: false };
    let index = -1;
    for (let i = 0; i < window.parent.length; i++) if (window.parent[i] === window) { index = i; break; }
    return { child: true, index, url: String(location.href), origin: String(window.origin) };
  } catch (_) { return null; }
}
async function xframes(msg) {
  let tab;
  try { tab = await api.tabs.get(msg.tab); } catch (_) { return { err: "not_found" }; } // closed
  // the page the daemon judged is the page whose frames are listed
  if (typeof msg.expect_url !== "string" || (tab.url ?? tab.pendingUrl) !== msg.expect_url) return { err: "not_found" };
  try {
    const res = await api.scripting.executeScript({ target: { tabId: msg.tab, allFrames: true }, func: probeFrame });
    const frames = [];
    for (const r of res ?? []) {
      const v = r?.result;
      if (!v?.child || !Number.isInteger(r.frameId) || r.frameId <= 0 || !Number.isInteger(v.index) || v.index < 0) continue;
      if (frames.length >= MAX_PROBED) break;
      frames.push({ frame: r.frameId, index: v.index, url: v.url, origin: v.origin });
    }
    return { ok: { frames } };
  } catch (e) {
    return { err: failureOf(e, "unsupported") };
  }
}


// ---- wave2/browser: tabs, navigation and the visible page ----------------------------------------
const LOAD_WAIT_MS = 8000; // the daemon waits 10 s for an answer
const isWeb = (u) => typeof u === "string" && /^https?:\/\//i.test(u); // sanity only: which sites are allowed is the daemon's decision

// The tabs the daemon opens live in a window of their own, opened without focus. A tab can only be photographed
// while it is showing in its window, and in a window of its own the agent can show whichever of its tabs it wants
// without changing anything the person sees or types into.
let agentWindow = null;

async function agentWindowId() {
  if (agentWindow === null) return null;
  try { await api.windows.get(agentWindow); return agentWindow; } catch (_) { agentWindow = null; return null; }
}

// Opens go one at a time: two at once (two sessions, no window yet) must not make two windows.
let openChain = Promise.resolve();

// A tab a window starts with and nobody uses: blank or the browser's new-tab page. Never a pinned one.
const BLANK_URLS = new Set(["", "about:blank", "about:newtab", "about:home", "chrome://newtab/", "chrome://new-tab-page/", "edge://newtab/"]);
const isBlankTab = (t) => BLANK_URLS.has(String(t?.url || t?.pendingUrl || "").toLowerCase());

// The tab returned is always the one made here with `tabs.create`: a window opened with the address would report its first tab,
// and a browser that puts the person's pinned or essential tabs into a new window (Zen) makes that first tab one of theirs.
// ---- the agent's tabs as a tab group in the person's own window (Chrome) ----
// The default where the browser has tab groups: the tabs the daemon opens are background tabs, collected in one labelled group in the
// window the person is using, so the strip shows which tabs are the agent's and nothing else of theirs moves. The person can choose a
// window of its own instead (options page, `tabMode` "window"), and that is also what a browser without tab groups does.
const GROUP_TITLE = "Deskhand";
const GROUP_COLOR = "blue";
const canGroup = () => typeof api.tabs.group === "function" && typeof api.tabGroups?.update === "function";
let agentGroup = null; // the tab group the agent's tabs are in
async function windowModeChosen() {
  try { return (await api.storage.local.get("tabMode")).tabMode === "window"; } catch (_) { return false; }
}
// the window the group is in while it exists, else the window the person last used (never a popup or an app window)
async function groupWindowId() {
  if (agentGroup !== null) {
    try { return (await api.tabGroups.get(agentGroup)).windowId; } catch (_) { agentGroup = null; }
  }
  try {
    const w = await api.windows.getLastFocused({ windowTypes: ["normal"] });
    return w && w.type === "normal" && typeof w.id === "number" ? w.id : null;
  } catch (_) { return null; }
}
// A background tab in the group, or null when this cannot be done (no window of the person's): the caller then uses a window of its own.
async function openInGroup(url) {
  const windowId = await groupWindowId();
  if (windowId === null) return null;
  const t = await api.tabs.create({ url, windowId, active: false });
  try {
    if (agentGroup !== null) {
      await api.tabs.group({ groupId: agentGroup, tabIds: [t.id] });
    } else {
      agentGroup = await api.tabs.group({ tabIds: [t.id], createProperties: { windowId } });
      await api.tabGroups.update(agentGroup, { title: GROUP_TITLE, color: GROUP_COLOR });
    }
  } catch (_) { /* the tab is the agent's even where the browser would not group it */ }
  return t;
}
// a tab the agent no longer holds is the person's: out of the group, so the strip does not call it the agent's
const ungroup = (id) => { try { Promise.resolve(api.tabs.ungroup?.(id)).catch(() => {}); } catch (_) { /* no such call, or the tab is gone */ } };
api.tabGroups?.onRemoved?.addListener((g) => { if (g.id === agentGroup) agentGroup = null; });

// ---- tabs kept for a while ------------------------------------------------------------------------------------------------------
// A tab the agent opened outlives the link to its daemon (the daemon died, restarted, or the worker was stopped) and the end of its
// session, for a lease: the page, and the form half filled in it, stay as they are, in the "Deskhand" group, and the next session can
// take them over (`select`, which makes them its own again). When the lease runs out a tab that is still in the group is closed; one
// the person moved out of it or into use is left alone. The daemon says how long (`tab_lease_s` in its `ready`; 0 = close at once, as
// before); a worker that has never heard from one keeps them 15 minutes.
//   created: the ones the daemon holds now, remembered so a stopped worker can hold them when it starts again
//   held:    id -> when the lease ends
const OWNED_KEY = "ownedTabs";
const DEFAULT_LEASE_MS = 15 * 60 * 1000;
let leaseMs = DEFAULT_LEASE_MS;
const held = new Map();
// Whose each of those tabs is, in the daemon's words: a hash of a secret only that client has (`owner` in `open_tab` and `select`; none from
// a client that gave no name). After the daemon or the link was gone, `reclaim` gives the tabs marked with an owner back to that owner and to
// nobody else; a `select` by another makes the tab that one's.
//   owners: tab id -> owner, for tabs created, held and adopted
//   lastOf: owner -> the tab it was working in, kept when the tab is not its any more so that it can be told so
const owners = new Map();
const lastOf = new Map();
const OWNER = /^[0-9a-f]{64}$/;
const MAX_OWNERS = 64;
function workIn(owner, id) { // `owner` opened, chose or moved tab `id`
  if (typeof owner !== "string" || !OWNER.test(owner)) { owners.delete(id); return; }
  owners.set(id, owner);
  lastOf.delete(owner); // the newest is last
  lastOf.set(owner, id);
  while (lastOf.size > MAX_OWNERS) lastOf.delete(lastOf.keys().next().value);
}
let sweepTimer = null;
let cleanups = 0; // how many times the person's Clean up has run: what a restore began before one is not held after it
let reaping = Promise.resolve(); // what was kept before this worker started is read before anything new is written over it
function rememberOwned() {
  const state = { created: [...created], held: [...held], lease_ms: leaseMs, owners: [...owners], last: [...lastOf], alive: Date.now() };
  reaping.then(() => api.storage.session?.set({ [OWNED_KEY]: state })).catch(() => {}); // no session storage: nothing is kept
  keepOnDisk();
}
// The same, in short, on disk: session storage is emptied when the extension is reloaded or updated and when the browser quits, and the tabs
// are still there afterwards (after a restart, if the browser opens its last pages again, under new ids). What is written is what it takes to
// know them again and nothing that says where the agent was: the tab's id, its owner, when its lease ends, and a salted hash of its address.
const DISK_KEY = "keptTabs";
const DISK_SOON_MS = 300;
let diskTimer = null;
async function addressMark(salt, url) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}\n${url}`));
  return [...new Uint8Array(d)].slice(0, 16).map((x) => x.toString(16).padStart(2, "0")).join("");
}
function keepOnDisk() {
  if (diskTimer !== null || !api.storage?.local?.set) return;
  diskTimer = setTimeout(() => { diskTimer = null; reaping.then(writeDisk).catch(() => {}); }, DISK_SOON_MS);
}
async function writeDisk() {
  const ids = [...new Set([...created, ...held.keys()])];
  if (ids.length === 0 || leaseMs === 0) { await api.storage.local.remove?.(DISK_KEY); return; }
  const salt = crypto.randomUUID(), tabs = [];
  for (const id of ids) {
    const t = await api.tabs.get(id).catch(() => null);
    if (t && isWeb(t.url)) tabs.push({ id, owner: owners.get(id), until: held.get(id), mark: await addressMark(salt, t.url) });
  }
  await api.storage.local.set({ [DISK_KEY]: { salt, at: Date.now(), lease_ms: leaseMs, tabs, last: [...lastOf].filter(([, id]) => tabs.some((t) => t.id === id)) } });
}
// Tabs an extension that was reloaded, or a browser that was restarted, left behind. A tab is known by its id and its address together; after a
// restart by its address alone, and then only if one tab has it and that tab is in a "Deskhand" group. Anything less certain is the person's.
async function restoreFromDisk(kept) {
  const generation = cleanups, now = Date.now();
  const all = await api.tabs.query({});
  const marks = new Map();
  for (const t of all) { const u = t.url || t.pendingUrl; if (isWeb(u)) marks.set(t.id, await addressMark(kept.salt, u)); }
  const left = [];
  for (const k of kept.tabs) {
    const until = Math.min(Number.isFinite(k.until) ? k.until : kept.at + kept.lease_ms, now + leaseMs);
    if (!(until > now)) continue;
    let id = marks.get(k.id) === k.mark ? k.id : null;
    if (id === null) {
      const same = all.filter((t) => marks.get(t.id) === k.mark);
      if (same.length === 1 && kept.tabs.filter((x) => x.mark === k.mark).length === 1 && same[0].groupId >= 0 && (await inAgentSpace(same[0]))) id = same[0].id;
    }
    if (id === null) { left.push(k); continue; }
    if (created.has(id) || adopted.has(id) || released.has(id) || held.has(id) || generation !== cleanups) continue;
    held.set(id, until);
    if (typeof k.owner === "string" && OWNER.test(k.owner)) {
      owners.set(id, k.owner);
      if (kept.last?.some?.(([o, was]) => o === k.owner && was === k.id)) lastOf.set(k.owner, id);
    }
  }
  return left;
}
const DISK_AGAIN_MS = [1500, 4000]; // a browser that is starting opens its last pages a moment after this worker starts
async function readDisk() {
  let kept;
  try { kept = (await api.storage.local?.get(DISK_KEY))?.[DISK_KEY]; } catch (_) { return; }
  if (!kept || typeof kept.salt !== "string" || !Array.isArray(kept.tabs) || !Number.isFinite(kept.at) || !Number.isFinite(kept.lease_ms)) return;
  leaseMs = Math.min(Math.max(kept.lease_ms, 0), 86400_000);
  let left = await restoreFromDisk(kept);
  if (left.length > 0) void (async () => {
    for (const ms of DISK_AGAIN_MS) {
      await afterMs(ms);
      left = await restoreFromDisk({ ...kept, tabs: left });
      rememberOwned(); scheduleSweep();
      if (left.length === 0) return;
    }
  })().catch(() => {});
}
async function restoreHeld() {
  let was;
  try { was = (await api.storage.session?.get(OWNED_KEY))?.[OWNED_KEY]; } catch (_) { return; }
  if (!was) { await readDisk().catch(() => {}); rememberOwned(); scheduleSweep(); return; }
  for (const e of Array.isArray(was.owners) ? was.owners : []) if (Array.isArray(e) && Number.isInteger(e[0]) && OWNER.test(String(e[1])) && !owners.has(e[0])) owners.set(e[0], e[1]);
  for (const e of Array.isArray(was.last) ? was.last : []) if (Array.isArray(e) && OWNER.test(String(e[0])) && Number.isInteger(e[1]) && !lastOf.has(e[0])) lastOf.set(e[0], e[1]);
  if (Number.isFinite(was.alive)) lastAlive = was.alive;
  if (Number.isFinite(was.lease_ms) && was.lease_ms >= 0) leaseMs = was.lease_ms;
  const generation = cleanups;
  const now = Date.now();
  const ids = new Map();
  for (const id of Array.isArray(was.created) ? was.created : []) ids.set(id, now + leaseMs); // it was the agent's when the worker stopped
  for (const e of Array.isArray(was.held) ? was.held : []) if (Array.isArray(e) && Number.isFinite(e[1])) ids.set(e[0], e[1]);
  for (const [id, until] of ids) {
    if (!Number.isInteger(id) || created.has(id) || adopted.has(id)) continue;
    try { await api.tabs.get(id); } catch (_) { continue; } // gone
    // a command, or the person's Clean up, may have come in while the tab was looked up: it is not held over that
    if (created.has(id) || adopted.has(id) || released.has(id) || generation !== cleanups) continue;
    held.set(id, leaseMs > 0 ? until : 0);
  }
  rememberOwned();
  await sweepHeld();
}
// The lease of a tab ran out (or the person's Clean up was pressed): closed only if it is still where the agent put it.
async function inAgentSpace(t) {
  if (t.groupId !== undefined && t.groupId >= 0 && api.tabGroups?.get) {
    try { return (await api.tabGroups.get(t.groupId)).title === GROUP_TITLE; } catch (_) { return false; }
  }
  return agentWindow !== null && t.windowId === agentWindow;
}
// The machine slept (or the worker was stopped for long): the time since it last ran is not time the agent had to come back in, so a lease that
// ran out meanwhile gets a little more. The alarm runs at least once a minute while the machine is awake.
const SLEPT_MS = 150_000;
const WAKE_GRACE_MS = 120_000;
let lastAlive = Date.now();
function noteAwake() {
  const now = Date.now(), slept = now - lastAlive > SLEPT_MS;
  lastAlive = now;
  if (!slept) return;
  for (const [id, until] of held) if (until > 0 && until < now + WAKE_GRACE_MS) held.set(id, now + WAKE_GRACE_MS);
  diagnose("woke after a long gap");
}
async function sweepHeld() {
  noteAwake();
  if (held.size > 0) rememberOwned(); // when this last ran is kept with them: a worker that was stopped tells a long gap from a short one
  const now = Date.now();
  for (const [id, until] of [...held]) {
    if (until > now) continue;
    held.delete(id);
    rememberOwned();
    try { const t = await api.tabs.get(id); if (await inAgentSpace(t)) await api.tabs.remove(id); else { ungroup(id); keepLoaded(id, false); } } catch (_) { /* gone already */ }
    owners.delete(id);
  }
  scheduleSweep();
}
function scheduleSweep() {
  if (sweepTimer !== null) { clearTimeout(sweepTimer); sweepTimer = null; }
  if (held.size === 0) return;
  const next = Math.min(...held.values()) - Date.now();
  sweepTimer = setTimeout(() => { sweepTimer = null; sweepHeld(); }, Math.min(Math.max(next, 1000), 60_000)); // at least once a minute, so that a long gap is seen as one
}
// The agent's tab is kept instead of closed. `ms` <= 0 closes it, as before leases existed.
function hold(id, ms) {
  detach(id); letGo(id); declined.delete(id);
  created.delete(id);
  if (ms > 0) { if (held.size === 0) lastAlive = Date.now(); held.set(id, Date.now() + ms); rememberOwned(); scheduleSweep(); return; }
  owners.delete(id);
  api.tabs.remove(id).catch(() => {});
}
// The link to the daemon is gone: whatever the agent opened is kept for the lease, what it took over is let go.
function holdCreated() {
  const mine = [...created];
  for (const id of adopted) { detach(id); letGo(id); owners.delete(id); }
  adopted.clear();
  declined.clear();
  released.clear(); // the daemon that was told nothing of Clean up is gone: a new session starts with nothing let go
  for (const id of mine) hold(id, leaseMs);
}

function openForAgent(url) {
  const run = openChain.then(async () => {
    if (canGroup() && !(await windowModeChosen())) {
      const t = await openInGroup(url);
      if (t) return t;
    }
    const w = await agentWindowId();
    if (w !== null) return api.tabs.create({ url, windowId: w, active: true });
    const win = await api.windows.create({ url: "about:blank", focused: false });
    agentWindow = win.id;
    let t;
    try {
      t = await api.tabs.create({ url, windowId: win.id, active: true });
    } catch (e) {
      agentWindow = null;
      try { await api.windows.remove(win.id); } catch (_) { /* gone already */ }
      throw e;
    }
    // the window's starter tab (the blank one it was opened with) is not wanted; a pinned tab, or any tab with something in it, is the person's
    try {
      for (const s of await api.tabs.query({ windowId: win.id })) if (s.id !== t.id && !s.pinned && isBlankTab(s)) api.tabs.remove(s.id).catch(() => {});
    } catch (_) { /* the starter stays */ }
    return t;
  });
  openChain = run.catch(() => {});
  return run;
}

function closeCreated() {
  for (const id of [...created, ...adopted]) { detach(id); letGo(id); }
  declined.clear();
  released.clear(); // the daemon that was told nothing of Clean up is gone: a new session starts with nothing let go
  for (const id of created) api.tabs.remove(id).catch(() => {});
  created.clear();
  adopted.clear();
}

// The session of the client named `owner` is back (a new daemon, or a new link to the same one): the tabs marked as its own are its again.
// Only those: the mark is compared here, on what this worker wrote down when that client had the tab opened or took it. The answer says which
// they are, which one it was working in, and, when that one is not among them (one of the person's it had taken over, which was let go; or
// closed), which it was and whether it is still open.
async function reclaim(msg) {
  if (typeof msg.owner !== "string" || !OWNER.test(msg.owner)) return { err: "invalid_input" };
  await reaping; // what was kept before this worker started is known first
  const back = [];
  for (const [id, owner] of [...owners]) {
    if (owner !== msg.owner || !(held.has(id) || created.has(id))) continue;
    try { await api.tabs.get(id); } catch (_) { continue; } // closed
    if (owners.get(id) !== msg.owner) continue; // taken by another while it was looked up
    if (held.delete(id)) created.add(id);
    if (created.has(id)) back.push(id);
  }
  if (back.length > 0) { rememberOwned(); for (const id of back) keepLoaded(id, true); await Promise.all(back.map((id) => attach(id))); }
  const last = lastOf.get(msg.owner);
  if (last === undefined) return { ok: { tabs: back } };
  if (back.includes(last)) return { ok: { tabs: back, current: last } };
  const open = await api.tabs.get(last).then(() => true, () => false);
  return { ok: { tabs: back, lost: last, open } };
}

// ---- a tab that works whatever the browser does with it ----
// The agent's tab is in the background of a window the person uses, often for long, and a browser saves on such tabs: it unloads them (Memory
// Saver: the page is gone until it is loaded again), freezes them (nothing in them runs) and does not draw them (a hidden page gets no
// frames, so what it draws in one, or when it is scrolled into view, never comes).
//   - its own tabs are asked not to be unloaded, for as long as they are its own;
//   - one that was unloaded or has crashed is loaded again before a command goes to it. A command that would change the page is not sent then: it
//     was meant for the page before (`why: "reloaded"`);
//   - one that is frozen is shown for a moment, which wakes it, and the person's tab is put back.
const keepLoaded = (id, on) => { if (BROWSER === "chrome") { try { Promise.resolve(api.tabs.update(id, { autoDiscardable: !on })).catch(() => {}); } catch (_) { /* an older browser */ } } };
const GLANCE_MS = 80; // enough for a frame (50 ms were, in Chrome 160)
// Show the tab in its window for the time `during` takes (or a frame's), then put back the one that was showing. The window is not brought to
// the front. False when the tab is showing already, or is gone.
async function glance(id, during = () => afterMs(GLANCE_MS)) {
  const t = await api.tabs.get(id).catch(() => null);
  if (!t || t.active) return false;
  const front = (await api.tabs.query({ active: true, windowId: t.windowId }).catch(() => []))[0];
  try { await api.tabs.update(id, { active: true }); await during(); } finally { if (front && front.id !== id) await putBack(id, front.id); }
  return true;
}
const PAGE_WRITES = new Set(["click", "append", "set", "hover", "key", "type", "secret", "focus", "scroll", "upload", "trusted_key", "trusted_type", "type_probe", "credentials"]);
// Make sure there is a page that can answer in a tab of the agent's; what to answer instead when there is not.
async function awake(id, cmd) {
  if (!owned(id)) return null;
  let t = await api.tabs.get(id).catch(() => null);
  if (!t) return { err: "not_found", why: "closed" };
  if (t.discarded === true || t.status === "unloaded") {
    await api.tabs.reload(id);
    await settle(id, false);
    t = await api.tabs.get(id).catch(() => null);
    if (!t) return { err: "not_found", why: "closed" };
    if (t.status === "unloaded") return { err: "unavailable", why: "crashed" };
    await attach(id);
    return PAGE_WRITES.has(cmd) ? { err: "not_found", why: "reloaded" } : null;
  }
  if (t.frozen === true) {
    await glance(id);
    if ((await api.tabs.get(id).catch(() => null))?.frozen === true) return { err: "unavailable", why: "frozen" };
  }
  return null;
}
// A wait for something the page draws, in a page that is not drawn. When a first look finds nothing, the page is shown for a moment, once
// per page, unless the person is in that window (their keys would go to it) or the window is minimized (nothing is drawn there either), and
// their tab is put back. If nothing came, the answer says the page is in the background (`undrawn`).
const glanced = new Set(); // tabs whose page as it is now has been shown
const FIRST_LOOK_MS = 700, SHOWN_LOOK_MS = 500;
async function waitDrawn(msg) {
  const look = (ms) => unlessDialog(msg.tab, () => inPage(msg.tab, { ...msg, wait_ms: ms }));
  const total = Math.max(0, Number(msg.wait_ms) || 0);
  const t = await api.tabs.get(msg.tab).catch(() => null);
  const drawn = !t || dbg.has(msg.tab) || !created.has(msg.tab);
  if (drawn || total === 0) return look(total);
  const showing = async () => { const w = await api.windows.get(t.windowId).catch(() => null); return { focused: w?.focused !== false, minimized: w?.state === "minimized" }; };
  if (t.active && !(await showing()).minimized) return look(total);
  let waited = 0;
  const step = async (ms) => { const r = await look(ms); if (r.ok) { waited += r.ok.waited_ms ?? 0; r.ok.waited_ms = waited; } return r; };
  let r = await step(Math.min(FIRST_LOOK_MS, total));
  if (r.err || r.ok.visible > 0) return r;
  const w = await showing();
  if (!t.active && !w.focused && !w.minimized && !glanced.has(msg.tab)) {
    glanced.add(msg.tab);
    await glance(msg.tab, async () => { r = await step(Math.min(SHOWN_LOOK_MS, Math.max(total - waited, GLANCE_MS))); });
    if (r.err || r.ok.visible > 0) return r;
  }
  if (total - waited > 0) r = await step(total - waited);
  if (r.ok && !(r.ok.visible > 0) && r.ok.page_hidden === true) r.ok.undrawn = true;
  return r;
}
// ---- a tab the agent's page opened ----
// A link that opens a new tab, a popup: when the agent's own click opened one, it is the agent's too. It joins the group, is marked with the
// same owner, and the tab the person was looking at comes back to the front. Which tab that is, the browser does not say: `openerTabId` is the
// tab that is showing (the person's, when the agent's page is in the background), and the agent's page when the person presses Cmd+T in front
// of it. So it is known by its address: the one the clicked link names (`opens`, from the page agent), or the one the debugger says the page is
// opening, for a few seconds after the agent sent that page something, and for one tab. Any other tab is the person's.
const CHILD_MS = 5000;
const CHILD_LOOKS = 20, CHILD_LOOK_MS = 50; // a new tab has no address yet when the browser announces it
const lastInput = new Map(); // tab -> when the agent last sent it input
const opening = new Map();   // tab -> { url, t, since }: what it is about to open, and when it was sent the input that does
const childOf = new Map();   // tab -> { t, child }: the last tab it opened
const showingIn = new Map(); // window -> the tab showing in it, to put back
const recently = (id) => created.has(id) && owners.has(id) && Date.now() - (lastInput.get(id) ?? 0) <= CHILD_MS;
function expectChild(id, url) { if (isWeb(url) && recently(id)) opening.set(id, { url, t: Date.now(), since: lastInput.get(id) }); }
async function openedBy(id, made) {
  for (let i = 0; i < CHILD_LOOKS; i++) {
    if (![...lastInput.keys()].some(recently)) return null; // the agent did nothing lately: not its doing
    const t = await api.tabs.get(id).catch(() => null);
    if (!t) return null;
    for (const [from, o] of opening) {
      if (!recently(from) || Date.now() - o.t > CHILD_MS) { opening.delete(from); continue; }
      if (made < o.since) continue; // it was there before the input: the person's
      if (t.pendingUrl === o.url || t.url === o.url) { opening.delete(from); return from; }
    }
    await afterMs(CHILD_LOOK_MS);
  }
  return null;
}
async function adoptChild(t) {
  if (t.pinned || created.has(t.id)) return;
  const made = Date.now();
  const before = showingIn.get(t.windowId); // now: the browser says next that the new tab is showing
  const from = await openedBy(t.id, made);
  if (from === null || created.has(t.id) || adopted.has(t.id)) return;
  owners.set(t.id, owners.get(from));
  created.add(t.id);
  rememberOwned();
  keepLoaded(t.id, true);
  const parent = await api.tabs.get(from).catch(() => null);
  if (parent && parent.windowId === t.windowId) {
    if (parent.groupId >= 0 && canGroup()) { try { await api.tabs.group({ groupId: parent.groupId, tabIds: [t.id] }); } catch (_) { /* it is the agent's all the same */ } }
    if (before !== undefined && before !== from && before !== t.id) await putBack(t.id, before);
  }
  childOf.set(from, { t: Date.now(), child: t.id });
  await attach(t.id);
}
const expects = (id, sentAt) => (opening.get(id)?.t ?? 0) >= sentAt; // not one an earlier click still waits for
// After a click: the tab it opened, once the browser has made it. Not waited for when nothing says that one is coming.
async function childAfter(id, sentAt) {
  const got = () => { const c = childOf.get(id); return c && c.t >= sentAt && created.has(c.child) ? c.child : null; };
  for (let i = 0; i < CHILD_LOOKS && got() === null && (expects(id, sentAt) || i < 2); i++) await afterMs(CHILD_LOOK_MS);
  return got();
}
api.tabs.onCreated?.addListener((t) => { adoptChild(t).catch(() => {}); });
api.tabs.onActivated.addListener(({ tabId, windowId }) => { if (windowId !== undefined) setTimeout(() => showingIn.set(windowId, tabId), 0); });
Promise.resolve(api.tabs.query({ active: true })).then((l) => { for (const t of l ?? []) if (!showingIn.has(t.windowId)) showingIn.set(t.windowId, t.id); }).catch(() => {});
// The browser gave the tab another id (some versions do when they unload one): it is the same tab.
api.tabs.onReplaced?.addListener((now, was) => {
  if (owners.has(was)) { owners.set(now, owners.get(was)); owners.delete(was); }
  for (const [o, id] of lastOf) if (id === was) lastOf.set(o, now);
  if (held.has(was)) { held.set(now, held.get(was)); held.delete(was); rememberOwned(); }
  if (created.delete(was)) created.add(now);
  if (adopted.delete(was)) adopted.add(now);
});

// Wait for a tab to finish a navigation that is starting now. Resolves true if it is still loading when time runs out.
function settle(tabId, sawLoading, ms = LOAD_WAIT_MS) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (still) => {
      if (done) return;
      done = true;
      api.tabs.onUpdated.removeListener(on);
      clearTimeout(limit);
      clearTimeout(grace);
      resolve(still);
    };
    const on = (id, info) => {
      if (id !== tabId) return;
      if (info.status === "loading") sawLoading = true;
      if (info.status === "complete" && sawLoading) finish(false);
    };
    api.tabs.onUpdated.addListener(on);
    const limit = setTimeout(() => finish(true), ms);
    // a navigation that never reports "loading" (an address that is already shown) is complete if the tab says so
    const grace = setTimeout(async () => {
      if (sawLoading) return;
      try { if ((await api.tabs.get(tabId)).status === "complete") finish(false); } catch (_) { finish(false); }
    }, 1500);
  });
}

// Where a tab ended up once `settling` is over, or at once when a dialog (an alert while it loads, "leave this page?") holds it: with the
// debugger that is known, and nothing goes on until it is answered.
async function landing(tabId, settling) {
  const r = await unlessDialog(tabId, async () => ({ still: await settling }));
  if (r.err && dbg.get(tabId)?.dialog) return { ...(await landed(tabId, true)), dialog: true };
  return landed(tabId, r.err ? await settling : r.still);
}
async function landed(tabId, loading) {
  const t = await api.tabs.get(tabId);
  // while it is still loading, `url` is the page being left: report the one being loaded, which is what the daemon must judge
  return { tab: t.id, url: (loading ? t.pendingUrl || t.url : t.url || t.pendingUrl) || "", title: t.title ?? "", loading };
}

function b64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// Shrink the picture so its longer side is at most maxSide (the daemon's limit on a message is far above this).
async function shrink(dataUrl, maxSide) {
  const raw = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
  const bmp = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  const long = Math.max(bmp.width, bmp.height);
  if (long <= maxSide) return { png_b64: raw, width: bmp.width, height: bmp.height };
  const k = maxSide / long;
  const w = Math.max(1, Math.round(bmp.width * k));
  const h = Math.max(1, Math.round(bmp.height * k));
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext("2d").drawImage(bmp, 0, 0, w, h);
  const out = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
  return { png_b64: b64(out), width: w, height: h };
}

// The tab must be the visible tab of its window, at the address the daemon judged, both before and after the
// capture; a picture of anything else is dropped. Needs the host permission <all_urls> the extension already
// has (captureVisibleTab asks for "activeTab" or <all_urls>): no permission was added for this.
// A tab of the agent's in the person's own window is shown for the picture and the tab that was showing is put back afterwards.
async function screenshot(msg) {
  const st = { restoreTo: null };
  try { return await shoot(msg, st); } finally { if (st.restoreTo !== null) await putBack(msg.tab, st.restoreTo); }
}
async function putBack(shown, to) {
  try { if ((await api.tabs.get(shown)).active) await api.tabs.update(to, { active: true }); } catch (_) { /* a tab that is gone stays gone */ }
}
async function shoot(msg, st) {
  const get = () => api.tabs.get(msg.tab).catch(() => null); // a tab that closed meanwhile is not_found, not a failure of the browser
  let before = await get();
  if (!before) return { err: "not_found" };
  if (typeof msg.expect_url === "string" && before.url !== msg.expect_url) return { err: "not_found" };
  // a password field that was filled with a secret and has since been turned into a plain text field must not be in the picture (see `probe`)
  const st0 = owned(msg.tab) ? await attach(msg.tab) : null;
  if (st0) { const r = await shootAttached(msg, before); if (r) return r; }
  if (!before.active) {
    // only a tab the daemon opened, wherever the person has moved it since: never one of theirs
    if (!created.has(msg.tab)) return { err: "not_found" };
    if (before.windowId !== agentWindow) {
      // the person's window: what they were looking at comes back when the picture is taken
      const front = (await api.tabs.query({ active: true, windowId: before.windowId }).catch(() => []))[0];
      if (front && front.id !== msg.tab) st.restoreTo = front.id;
    }
    await api.tabs.update(msg.tab, { active: true });
    await new Promise((r) => setTimeout(r, 150)); // let the window paint it
    before = await get();
    if (!before || !before.active || (typeof msg.expect_url === "string" && before.url !== msg.expect_url)) return { err: "not_found" };
  }
  // a picture shows what the page shows: a password field that was filled with a secret and has since been turned into a plain text
  // field ("show password") would show it. Checked before and after the capture; the picture is dropped if either says so.
  // An answer that is not a plain "no" is a refusal: only a page the browser forbids scripting (where nothing can have been filled)
  // is photographed without one.
  const probe = () => secretProbe(msg.tab);
  const first = await probe();
  if (first) return first;
  const dataUrl = await capture(before.windowId);
  if (dataUrl === null) return { err: "unavailable", why: "not_drawn" };
  const after = await get();
  if (!after || !after.active || after.url !== before.url) return { err: "not_found" };
  const last = await probe();
  if (last) return last;
  const side = Math.min(Math.max(Number(msg.max_side) || 1568, 64), 4096);
  let pic;
  try { pic = await shrink(dataUrl, side); } catch (_) { return { err: "unavailable" }; }
  return { ok: { ...pic, restored: st.restoreTo !== null } };
}

// The picture, or null when the browser has none to give: a window it is not drawing (minimized, hidden, covered, on another Space). One that has
// only just come to be drawn takes a moment, so it is asked again a few times.
// For some such windows the browser never answers at all, so each ask is given up on after a while.
const CAPTURE_AGAIN_MS = [250, 500];
const CAPTURE_MS = 2500;
async function capture(windowId) {
  for (let i = 0; ; i++) {
    let gaveUp = false;
    const late = afterMs(CAPTURE_MS).then(() => { gaveUp = true; return null; });
    try { const u = await Promise.race([api.tabs.captureVisibleTab(windowId, { format: "png" }), late]); if (u) return u; } catch (_) { /* below */ }
    if (gaveUp) return null;
    if (i >= CAPTURE_AGAIN_MS.length) return null;
    await afterMs(CAPTURE_AGAIN_MS[i]);
  }
}
async function secretProbe(tab) {
  const r = await inPage(tab, { cmd: "secret_shown" });
  if (r.ok?.shown === false || r.err === "unsupported") return null;
  return { err: r.ok?.shown === true ? "permission_denied" : "unavailable" };
}
// With the debugger attached the page is drawn and photographed where it is: no tab changes in the person's window, and it works in one that is
// minimized or covered. Null when the browser would not (the other way is tried then).
const ATTACHED_SHOT_MS = 4000;
async function shootAttached(msg, before) {
  const first = await unlessDialog(msg.tab, () => secretProbe(msg.tab).then((r) => r ?? { ok: true }));
  if (first.err) return first;
  const shot = await unlessDialog(msg.tab, () => Promise.race([
    api.debugger.sendCommand({ tabId: msg.tab }, "Page.captureScreenshot", { format: "png" }).then((r) => ({ data: r?.data }), () => ({})),
    afterMs(ATTACHED_SHOT_MS).then(() => ({})),
  ]));
  if (shot.err) return shot;
  if (typeof shot.data !== "string" || shot.data === "") return null;
  const after = await api.tabs.get(msg.tab).catch(() => null);
  if (!after || after.url !== before.url) return { err: "not_found" };
  const last = await secretProbe(msg.tab);
  if (last) return last;
  try { return { ok: { ...(await shrink(`data:image/png;base64,${shot.data}`, Math.min(Math.max(Number(msg.max_side) || 1568, 64), 4096))), restored: true } }; } catch (_) { return null; }
}

// ---- the debugger (optional) ------------------------------------------------------------------------------
// Chrome does not allow `debugger` as an optional permission, so the extension holds it, and uses it only while the person has
// turned the switch on in the extension's options page (`debugger` in extension storage, off until then). With it the extension can do what a page script cannot: press a key the browser treats as a person's (Enter that submits a form, Tab
// that moves focus), answer a JavaScript dialog, and keep what went wrong in the page. It is attached only to tabs the daemon
// opened or took over, and detached when they are let go. While it is attached Chrome does hand this code the `Network` events
// with request and response headers (which can carry cookies) and some posted form data, but `onDebugEvent` ignores those fields
// and never stores or forwards them: it keeps only the address (no query, fragment or credentials), the status of an error, and the
// short error text. The extension never asks for a response body or the cookies (docs/extension-privacy.md, docs/extension-permissions.md).
// Firefox has no such API: everything here answers "unsupported" there.
const MAX_PAGE_ERRORS = 50;
const declined = new Set(); // tabs the person cancelled the "debugging this browser" bar on: not attached again until they are let go or the switch is toggled
const dbg = new Map();      // tab id -> { dialog, dialogs, errors, dropped, urls, waiters }
const attaching = new Map(); // tab id -> promise of the state, while the attach is under way
const debuggerSupported = () => BROWSER === "chrome";

let wired = false;
function wireDebugger() {
  if (wired) return true;
  if (!debuggerSupported() || !api.debugger) return false;
  api.debugger.onEvent.addListener(onDebugEvent);
  api.debugger.onDetach.addListener((src, reason) => { // the person closed the "debugging this browser" bar, or the tab went away
    if (reason === "canceled_by_user") declined.add(src.tabId);
    const st = dbg.get(src.tabId);
    dbg.delete(src.tabId);
    typeBinds.delete(src.tabId); // a judgement made with the debugger is not used without it
    for (const w of st?.waiters ?? []) w(false); // detached: no dialog opened, so the command is not claimed to have run into one
  });
  wired = true;
  return true;
}

// On only if the person turned the switch on, read fresh every time, and the API is there.
async function debuggerOn() {
  if (!debuggerSupported() || !api.storage?.local) return false;
  try { return (await api.storage.local.get("debugger")).debugger === true && wireDebugger(); } catch (_) { return false; }
}

// Text the page wrote can hold an address with a query or credentials in it: every address in it is cut to scheme, host and path.
const scrub = (t) => String(t ?? "").replace(/https?:\/\/[^\s"'<>)\]]+/gi, (m) => noQuery(m) || "[address]");
const noQuery = (u) => { try { const x = new URL(u); return `${x.protocol}//${x.host}${x.pathname}`; } catch (_) { return ""; } };
const short = (t, n = 300) => scrub(String(t ?? "").replace(/\s+/g, " ").trim()).slice(0, n);

function note(st, entry) {
  st.errors.push(entry);
  if (st.errors.length > MAX_PAGE_ERRORS) { st.errors.shift(); st.dropped++; }
}

function onDebugEvent(src, method, p) {
  const st = dbg.get(src.tabId);
  if (!st) return;
  switch (method) {
    case "Page.javascriptDialogOpening":
      st.dialog = { id: `d${++st.dialogs}`, kind: short(p.type, 20), message: short(p.message, 500) };
      for (const w of [...st.waiters]) w(true);
      break;
    case "Page.javascriptDialogClosed": st.dialog = null; break;
    case "Page.windowOpen": expectChild(src.tabId, p.url); break;
    // the worlds the browser runs scripts in: ours (the page agent's) is the one whose origin is this extension
    case "Runtime.executionContextCreated": if (p.context?.origin === ownOrigin()) st.worlds.set(p.context.id, true); break;
    case "Runtime.executionContextDestroyed": st.worlds.delete(p.executionContextId); break;
    case "Runtime.executionContextsCleared": st.worlds.clear(); break;
    case "Runtime.exceptionThrown": {
      const d = p.exceptionDetails ?? {};
      note(st, { kind: "exception", text: short((d.exception?.description || d.text || "").split("\n")[0]), url: noQuery(d.url) });
      break;
    }
    case "Runtime.consoleAPICalled":
      if (p.type === "error") note(st, { kind: "console", text: short((p.args ?? []).map((a) => a.value ?? a.description ?? a.type).join(" ")) });
      break;
    case "Log.entryAdded": {
      const e = p.entry ?? {};
      if (e.level === "error" && e.source !== "network") note(st, { kind: "console", text: short(e.text), url: noQuery(e.url) });
      break;
    }
    case "Page.frameNavigated":
      if (!p.frame?.parentId && p.frame?.url === "about:blank") { st.errors.length = 0; st.dropped = 0; } // a tab sent to a blank page keeps nothing of the page it left
      break;
    case "Network.requestWillBeSent":
      if (p.type === "Document" && p.requestId === p.loaderId) { st.errors.length = 0; st.dropped = 0; st.urls.clear(); } // a new page: what it says is not the last page's
      st.urls.set(p.requestId, noQuery(p.request?.url));
      if (st.urls.size > 300) st.urls.delete(st.urls.keys().next().value);
      break;
    case "Network.responseReceived": {
      const status = Number(p.response?.status);
      if (status >= 400) note(st, { kind: "request", text: short(p.response?.statusText || "error response", 100), url: noQuery(p.response?.url), status });
      break;
    }
    case "Network.loadingFailed":
      if (!p.canceled) note(st, { kind: "request", text: short(p.errorText || "failed", 100), url: st.urls.get(p.requestId) ?? "", status: 0 });
      break;
    default: break;
  }
}

wireDebugger();
// turning the switch off lets go of every tab at once
api.storage?.onChanged?.addListener((changes, area) => {
  if (area !== "local" || !changes.debugger) return;
  declined.clear();
  if (changes.debugger.newValue !== true) for (const id of [...dbg.keys()]) detach(id);
});
// the switch is only ever flipped from the options page: not by a content script in a web page's world
try { api.storage?.local?.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" }); } catch (_) { /* older browsers */ }
// Let go of every tab the browser still shows as attached to this extension, and say how many were really let go. A restarted
// service worker has forgotten which tabs it held, so this does not look at `dbg`. It also does not look at the switch (audit B11):
// a person who turned the switch off while the worker was suspended or had crashed would otherwise keep Chrome's "started debugging
// this browser" bar on those tabs for good. Detaching needs no permission beyond the manifest's, and a target that another client
// (DevTools, another extension) holds refuses the detach, which is not counted.
async function detachAttached(known = []) {
  if (!debuggerSupported() || typeof api.debugger?.detach !== "function") return 0;
  const ids = new Set(known);
  try {
    if (typeof api.debugger.getTargets === "function") for (const t of await api.debugger.getTargets()) if (t.attached && t.tabId !== undefined) ids.add(t.tabId);
  } catch (_) { /* none */ }
  let n = 0;
  await Promise.all([...ids].map(async (id) => {
    dbg.delete(id);
    typeBinds.delete(id);
    try { await api.debugger.detach({ tabId: id }); n++; } catch (_) { /* not attached to us */ }
  }));
  return n;
}
void detachAttached();

// The person's own "let go of everything" (the options page's Clean up button): for when a provider or the browser stopped halfway and
// something is left. It never closes a tab, never touches a tab the daemon did not hand us, and says what it did.
//   detached: debugger attachments let go (Chrome's debugging bar goes with them), whatever the switch says
//   released: tabs this worker held for the daemon (opened or taken over) that it holds no longer; they stay open and are the person's
//   prompts:  credential prompts that were waiting, answered "cancelled" so nobody waits for them
// The daemon is not told (that needs a protocol change), so the extension itself refuses it: every command that writes to a released tab or
// asks for a credential on it answers not_found, as for a closed tab, until a `select` takes the tab over again (`released`, `WRITES`).
async function cleanUp() {
  await reaping; // what the worker kept when it was stopped is read first, so that it is let go of too
  cleanups++;
  const prompting = prompts.size;
  for (const id of [...prompts.keys()]) finishPrompt(id, { cancelled: true });
  const mine = new Set([...created, ...adopted]);
  const kept = [...held.keys()]; // what an earlier session left: let go too
  held.clear();
  rememberOwned(); // what is kept on disk goes too, or a worker that starts again would hold them again
  scheduleSweep();
  for (const id of [...created, ...kept]) { ungroup(id); keepLoaded(id, false); } // left open, the person's from here
  owners.clear();
  lastOf.clear();
  for (const id of mine) { released.add(id); letGo(id); }
  created.clear();
  adopted.clear();
  declined.clear();
  for (const [id, st] of [...dbg]) for (const w of st.waiters) w(false); // a command waiting on a dialog is not claimed to have met one
  const detached = await detachAttached([...dbg.keys()]);
  return { detached, released: mine.size + kept.length, prompts: prompting };
}

// Attach to a tab the daemon owns, if the person allowed the debugger. Null when it is not allowed or cannot be done.
function attach(tabId) {
  if (dbg.has(tabId)) return Promise.resolve(dbg.get(tabId));
  if (attaching.has(tabId)) return attaching.get(tabId);
  const run = (async () => {
    if (!owned(tabId) || declined.has(tabId) || !(await debuggerOn())) return null;
    try { await api.debugger.attach({ tabId }, "1.3"); } catch (_) { return null; }
    // the tab may have been let go, or the switch turned off, while the attach was under way: then it is not kept
    if (!owned(tabId) || !(await debuggerOn())) { Promise.resolve(api.debugger.detach({ tabId })).catch(() => {}); return null; }
    const st = { dialog: null, dialogs: 0, errors: [], dropped: 0, urls: new Map(), waiters: new Set(), worlds: new Map() };
    dbg.set(tabId, st);
    const send = (m, params) => api.debugger.sendCommand({ tabId }, m, params).catch(() => {});
    // a detach during these (released, closed, reverted, Clean up, the switch turned off) takes `st` out of `dbg` and lets the tab go:
    // an attach that ran on is not resolved with that dead state
    const gone = () => dbg.get(tabId) !== st;
    await send("Page.enable");
    if (gone()) return null;
    await send("Runtime.enable");
    if (gone()) return null;
    await send("Log.enable");
    if (gone()) return null;
    await send("Network.enable", { maxTotalBufferSize: 1024, maxResourceBufferSize: 1024 }); // only addresses and statuses are kept
    if (gone()) return null;
    await send("Emulation.setFocusEmulationEnabled", { enabled: true }); // a tab in the background still takes keys
    return gone() ? null : st;
  })().finally(() => attaching.delete(tabId));
  attaching.set(tabId, run);
  return run;
}

function detach(tabId) {
  const st = dbg.get(tabId);
  if (!st) return;
  dbg.delete(tabId);
  typeBinds.delete(tabId);
  for (const w of st.waiters) w(false); // not a dialog (see unlessDialog)
  Promise.resolve(api.debugger.detach({ tabId })).catch(() => {});
}

// A page command that would hang behind an open dialog answers "conflict" instead (the daemon says a dialog is open). A dialog that
// opens while the command is on its way is marked `opened`: the command was sent, and the dialog came while it was on its way (a click whose
// handler calls alert() is that: the click happened, it is not a refusal). That the dialog is the command's own is likely, not proved: a
// dialog already due from the page (a timer) looks the same, which is why the daemon's answer says so and reads nothing back.
async function unlessDialog(tabId, work) {
  const st = dbg.get(tabId);
  if (!st) return work();
  if (st.dialog) return { err: "conflict" };
  let wake;
  // woken by a dialog (`true`) or by the debugger going away (`false`): only the first is `opened`, the second is a plain conflict
  const opened = new Promise((res) => { wake = (dialog) => res(dialog === true ? { err: "conflict", opened: true } : { err: "conflict" }); st.waiters.add(wake); });
  try { return await Promise.race([work(), opened]); } finally { st.waiters.delete(wake); }
}

const KEYS = {
  Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", vk: 9 },
  Escape: { key: "Escape", code: "Escape", vk: 27 },
  Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  Delete: { key: "Delete", code: "Delete", vk: 46 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  Home: { key: "Home", code: "Home", vk: 36 },
  End: { key: "End", code: "End", vk: 35 },
  PageUp: { key: "PageUp", code: "PageUp", vk: 33 },
  PageDown: { key: "PageDown", code: "PageDown", vk: 34 },
};
// The keys shift may go with: it extends the selection, and does nothing else a page could read as a shortcut.
const SHIFTABLE = new Set(["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown", "Home", "End"]);
// The keys that move the caret or delete next to it: the answer says where the caret is afterwards.
const CARET_KEYS = new Set([...SHIFTABLE, "PageUp", "PageDown", "Backspace", "Delete"]);
const SHIFT = 8; // Input.dispatchKeyEvent's modifier bit
// The keys that change the value of a control rather than move a caret in it (the page agent's `control`): Up and Down step
// a number; on a select, a radio, a range, a date or time input, a color input or a slider, spin button or radio widget, any
// arrow, Home, End, Page Up or Page Down picks another value. Those are refused there: browser_fill and browser_select_option
// set such values and read them back.
const VALUE_KEYS = new Set(["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);
// On a date, time, month or week input Backspace and Delete clear the part of it that is selected (the month, say): they
// change its value too.
const DATE_CONTROLS = new Set(["date", "time", "datetime-local", "month", "week"]);
function changesValue(control, key) {
  if (typeof control !== "string" || control === "") return false;
  if (key === "Backspace" || key === "Delete") return DATE_CONTROLS.has(control);
  if (control === "number") return ["ArrowUp", "ArrowDown", "PageUp", "PageDown"].includes(key);
  return VALUE_KEYS.has(key);
}

// On macOS, Chrome does what a key does in a text field through an editing command that the system's key bindings name;
// a key sent through the debugger carries none unless it is given, so it is given here (the names are the system's,
// without the colon). Home and End in a text field move to the start and end of the line, as on Windows and Linux
// (a Mac keyboard's Home scrolls instead): elsewhere they scroll the page, as there.
const IS_MAC = /Mac/i.test(globalThis.navigator?.platform ?? "") || /Mac OS X|Macintosh/.test(globalThis.navigator?.userAgent ?? "");
function macCommands(name, shift, editable) {
  const pair = {
    ArrowLeft: ["moveLeft", "moveLeftAndModifySelection"],
    ArrowRight: ["moveRight", "moveRightAndModifySelection"],
    ArrowUp: ["moveUp", "moveUpAndModifySelection"],
    ArrowDown: ["moveDown", "moveDownAndModifySelection"],
    Home: editable ? ["moveToBeginningOfLine", "moveToBeginningOfLineAndModifySelection"] : ["scrollToBeginningOfDocument", "moveToBeginningOfDocumentAndModifySelection"],
    End: editable ? ["moveToEndOfLine", "moveToEndOfLineAndModifySelection"] : ["scrollToEndOfDocument", "moveToEndOfDocumentAndModifySelection"],
    PageUp: ["scrollPageUp", "pageUpAndModifySelection"],
    PageDown: ["scrollPageDown", "pageDownAndModifySelection"],
    Backspace: ["deleteBackward", "deleteBackward"],
    Delete: ["deleteForward", "deleteForward"],
  }[name];
  return IS_MAC && pair ? [pair[shift ? 1 : 0]] : [];
}

// A character as a US keyboard types it: the key, the physical key and the key code a page's handler reads (an input mask
// reads `key` or `keyCode`), and whether shift is held. Anything else (accents, other scripts, emoji) has no one key, and is
// put in as the browser puts in text from an input method: a trusted edit with no key events.
const PUNCT = { " ": ["Space", 32], "-": ["Minus", 189], "=": ["Equal", 187], "[": ["BracketLeft", 219], "]": ["BracketRight", 221], "\\": ["Backslash", 220], ";": ["Semicolon", 186], "'": ["Quote", 222], ",": ["Comma", 188], ".": ["Period", 190], "/": ["Slash", 191], "`": ["Backquote", 192] };
const SHIFTED = { "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/", "~": "`", "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0" };
function charKey(ch) {
  if (/^[a-z]$/.test(ch)) return { key: ch, code: `Key${ch.toUpperCase()}`, windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0), modifiers: 0 };
  if (/^[A-Z]$/.test(ch)) return { key: ch, code: `Key${ch}`, windowsVirtualKeyCode: ch.charCodeAt(0), modifiers: SHIFT };
  if (/^[0-9]$/.test(ch)) return { key: ch, code: `Digit${ch}`, windowsVirtualKeyCode: ch.charCodeAt(0), modifiers: 0 };
  if (PUNCT[ch]) return { key: ch, code: PUNCT[ch][0], windowsVirtualKeyCode: PUNCT[ch][1], modifiers: 0 };
  const base = SHIFTED[ch];
  if (base !== undefined) {
    const k = /^[0-9]$/.test(base) ? [`Digit${base}`, base.charCodeAt(0)] : PUNCT[base];
    return { key: ch, code: k[0], windowsVirtualKeyCode: k[1], modifiers: SHIFT };
  }
  return null;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// The debugger tabs the daemon may use: its own, with the switch on. Anything else is refused before it is touched.
async function debugTab(msg) {
  if (!debuggerSupported()) return { err: "unsupported" };
  if (!owned(msg.tab)) return { err: "not_found" };
  if (!(await debuggerOn())) return { err: "permission_denied" };
  if (typeof msg.expect_url === "string") {
    let t; try { t = await api.tabs.get(msg.tab); } catch (_) { return { err: "not_found" }; }
    if (t.url !== msg.expect_url) return { err: "not_found" };
  }
  const st = await attach(msg.tab);
  return st ? { st } : { err: "unavailable" };
}

async function trustedKey(msg) {
  const k = KEYS[msg.key];
  if (!k) return { err: "invalid_input" };
  const shift = msg.shift === true;
  if (shift && !SHIFTABLE.has(msg.key)) return { err: "invalid_input" }; // shift only selects: never shift+Tab, shift+Enter...
  const d = await debugTab(msg);
  if (d.err) return d;
  if (d.st.dialog) return { err: "conflict" };
  const deletes = msg.key === "Backspace" || msg.key === "Delete";
  // A key that deletes is guarded: if focus moves before it arrives, the page agent holds it back. Whatever way this ends
  // (a refusal, a key the browser would not send, a dialog, an answer that never came), a guard that was armed and not read
  // back is stood down: the person's own keys in this tab go where they type.
  let armed = deletes;
  let guard; // the page agent's name for the guard it armed
  try {
    const probe = await unlessDialog(msg.tab, () => inPage(msg.tab, { cmd: "key_probe", mark: true, guard: deletes, expect_url: msg.expect_url }));
    if (probe.err) return probe;
    const seen = probe.ok;
    guard = seen.guard;
    armed = deletes && guard !== undefined; // the probe answered: a guard that was not armed (a field with nothing to guard) has nothing to stand down
    const refused = refuseKey(msg, seen, deletes);
    if (refused) return refused;
    const modifiers = shift ? SHIFT : 0;
    const commands = macCommands(msg.key, shift, seen.editable === true);
    const send = (type, extra = {}) => api.debugger.sendCommand({ tabId: msg.tab }, "Input.dispatchKeyEvent", { type, key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers, ...extra });
    // a key that opens a dialog (a form's onsubmit asking confirm()) is not acknowledged until the dialog is answered: the answer is that it is open
    const pressed = await unlessDialog(msg.tab, async () => {
      try {
        await send(k.text ? "keyDown" : "rawKeyDown", { ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}), ...(commands.length ? { commands } : {}) });
        await send("keyUp");
        return { ok: true };
      } catch (_) { return { err: "unavailable" }; }
    });
    if (pressed.err === "conflict") return { ok: { target: seen.target, submit: seen.submit, dialog: true } };
    if (pressed.err) return pressed;
    await wait(CARET_KEYS.has(msg.key) ? 50 : 200); // let the page act on it
    let moved;
    if (msg.key === "Tab") {
      const after = await unlessDialog(msg.tab, () => inPage(msg.tab, { cmd: "key_probe", moved: true }));
      if (after.ok) moved = { moved: after.ok.moved, target: after.ok.target };
    } else if (CARET_KEYS.has(msg.key)) {
      // where the caret is now, in the field the key went to (nothing if focus left it, or it became a secret)
      const after = await unlessDialog(msg.tab, () => inPage(msg.tab, { cmd: "key_probe", moved: true }));
      if (after.ok) armed = false; // the page agent read its guard back, and it is down
      if (after.ok?.held === true) moved = { held: true, why: after.ok.why === "refused" ? "refused" : "moved" }; // held back: focus moved, or the field became a secret, before the key arrived
      else if (after.ok?.unguarded === true) moved = { unguarded: true }; // a page listener kept the key from the guard: where it went cannot be told
      else if (after.ok && after.ok.moved === false) {
        const now = await unlessDialog(msg.tab, () => inPage(msg.tab, { cmd: "key_probe" }));
        if (now.ok?.caret) moved = { caret: now.ok.caret };
      }
    }
    return { ok: { target: seen.target, submit: seen.submit, dialog: !!dbg.get(msg.tab)?.dialog, ...(moved ?? {}) } };
  } finally {
    if (armed) await standDown(msg.tab, guard);
  }
}

// Stand the page agent's key guard down: the one named by `guard`, the one armed by the real check numbered `check` (a check
// whose answer never came, so its guard's name is not known: it is also told never to arm one for that check, should the check
// itself arrive late), or whichever is armed. Behind an open dialog the page runs nothing until it is answered: the stand-down
// is sent all the same and not waited for, and when it runs it takes down only what it names (with no name, the guard is armed
// for at most two seconds and stops guarding then anyway).
async function standDown(tabId, guard, check) {
  const cmd = { cmd: "guard_off", ...(guard !== undefined ? { guard } : {}), ...(check !== undefined ? { check } : {}) };
  if (dbg.get(tabId)?.dialog) { void pageRun(tabId, cmd); return; }
  await unlessDialog(tabId, () => pageRun(tabId, cmd));
}

// Why a real key may not be pressed where focus is (the page agent's `key_probe`), or null when it may.
function refuseKey(msg, seen, deletes) {
  // focus inside a closed shadow root: what is there cannot be told, so only Tab (which leaves) and Escape go to it
  if (seen.kind === "opaque" && msg.key !== "Tab" && msg.key !== "Escape") return { err: "unsupported" };
  if (deletes && (seen.secret || !seen.focused || seen.kind === "frame")) return { err: seen.focused && !seen.secret && seen.kind !== "frame" ? "not_found" : "unsupported" }; // never into a password field, nor into a frame
  if (msg.key === "Enter" && (seen.kind === "frame" || seen.kind === "file")) return { err: "unsupported" };
  if (msg.key === "Tab" && seen.kind === "frame") return { err: "unsupported" }; // focus inside a frame: where Tab would go cannot be told
  if (CARET_KEYS.has(msg.key) && seen.kind === "frame") return { err: "unsupported" }; // what a key does inside a frame cannot be told
  if ((msg.key === "ArrowUp" || msg.key === "ArrowDown") && seen.select) return { err: "unsupported" }; // it changes a select's choice (on a Mac it opens its menu): browser_select_option
  // in a one-line text box Up and Down move no caret: a real one can highlight a browser autofill or password-manager
  // suggestion (which a later Enter would take). The daemon sends those as synthetic keys, which the browser ignores.
  if ((msg.key === "ArrowUp" || msg.key === "ArrowDown") && seen.single_line === true) return { err: "unsupported" };
  if (changesValue(seen.control, msg.key)) return { err: "unsupported" }; // it would change the control's value: browser_fill or browser_select_option
  // the control Enter would press is the one the daemon judged: if the page changed it since, nothing is sent
  if (msg.key === "Enter" && (typeof msg.expect_submit !== "string" || seen.submit !== msg.expect_submit || seen.kind !== msg.expect_kind)) return { err: "conflict" };
  return null;
}

// The page agent is already in the page (a probe put it there): only run a command, without loading it again. Each key of
// real typing asks it something, so this is the cheap way.
async function pageRun(tabId, cmd) {
  try {
    const [res] = await api.scripting.executeScript({ target: { tabId }, func: (c) => globalThis.__deskhand?.run(c) ?? { err: "not_found" }, args: [cmd] });
    return res?.result ?? { err: "unavailable" };
  } catch (e) {
    return { err: failureOf(e, "unsupported") };
  }
}

// Whether the field the page agent marked has its own key listeners (an input mask that builds its value from key presses):
// then only real keys fill it, whatever a synthetic edit seems to leave in it. The page agent's own world hands over the
// element by the token of its probe; the debugger lists only the listeners of the world an object belongs to, so the same
// element is looked up again in the page's own world (where the page's listeners are) and its listeners read there. Nothing
// runs in the page for this.
async function listensForKeys(tabId, st, token) {
  const send = (m, p) => api.debugger.sendCommand({ tabId }, m, p);
  const release = (objectId) => { if (objectId) Promise.resolve(send("Runtime.releaseObject", { objectId })).catch(() => {}); };
  for (const contextId of st.worlds.keys()) {
    let r;
    try { r = await send("Runtime.evaluate", { contextId, expression: `globalThis.__deskhand?.typeElement(${JSON.stringify(token)}) ?? null`, returnByValue: false }); } catch (_) { continue; } // a world that is gone
    const ours = r?.result?.objectId;
    if (!ours) continue;
    let theirs = null;
    try {
      const node = await send("DOM.describeNode", { objectId: ours });
      const backendNodeId = node?.node?.backendNodeId;
      if (backendNodeId === undefined) return false;
      theirs = (await send("DOM.resolveNode", { backendNodeId }))?.object?.objectId ?? null; // no context named: the page's own world
      if (!theirs) return false;
      const l = await send("DOMDebugger.getEventListeners", { objectId: theirs, depth: 0 });
      return (l?.listeners ?? []).some((x) => x.type === "keydown" || x.type === "keypress" || x.type === "keyup");
    } catch (_) { return false; } finally { release(ours); release(theirs); }
  }
  return false;
}

// Before `type`: may the text go in as real keys (a text field or text area, not a rich editor), and is the field driven by
// key presses (then it is typed with real keys straight away). Key-driven means both: it looks like an input mask (it asks
// for digits, or shows a pattern like MM/DD/YYYY) and it has key listeners of its own. A field that only listens for keys (a
// search box with suggestions) gets the synthetic insert first. Nothing is typed here. The field judged is remembered with the
// text: `trusted_type` types only that text, into only that element. Reading the listeners can wait on a page that opened a
// dialog, so it is given up when one opens (`conflict`) or after a while (`unavailable`: the synthetic insert then).
const typeBinds = new Map(); // tab -> { token, text }
const LISTENERS_WAIT_MS = 2000;
async function typeProbe(msg) {
  if (typeof msg.text !== "string") return { err: "invalid_input" };
  const d = await debugTab(msg);
  if (d.err) return d;
  if (d.st.dialog) return { err: "conflict" };
  typeBinds.delete(msg.tab);
  const token = crypto.randomUUID();
  const p = await unlessDialog(msg.tab, () => inPage(msg.tab, { cmd: "real_probe", text: msg.text, token, expect_url: msg.expect_url }));
  if (p.err) return p;
  if (!p.ok.real) return { ok: { real: false, key_driven: false } };
  let keyDriven = false;
  if (p.ok.masked === true) {
    const l = await unlessDialog(msg.tab, () => Promise.race([
      listensForKeys(msg.tab, d.st, token).then((v) => ({ ok: v })),
      wait(LISTENERS_WAIT_MS).then(() => ({ err: "unavailable" })),
    ]));
    if (l.err) return l;
    keyDriven = l.ok === true;
  }
  typeBinds.set(msg.tab, { token, text: msg.text });
  return { ok: { real: true, key_driven: keyDriven } };
}

// Type text as a person's keys, a piece at a time (the daemon sends a long text in pieces, the first with `first` and the whole
// text, which the page agent judges and marks the field for). Before every key the page agent says focus is still on that field
// and it is still not a secret: if not, typing stops there and the answer says why. A character a US keyboard has is a key down
// with its text and a key up; any other character, and a line break (never an Enter key, which could send), goes in as text from
// an input method would. Then the field is read back.
const MAX_TYPE_PIECE = 64;
// A page that takes long over each key (a slow keydown handler) is not typed into past this: the daemon waits 10 s for an
// answer, and a key that goes in after it has given up would be typed again by a retry. The time runs from the start (the
// first piece's probe included), and every wait on the page or on the browser is raced against it: no new key is started
// after it, and a key already started is always let up (a key down is never left held). Typing stops, and the answer says
// how far it got (`stopped: "slow"`); at most the one key already on its way may still arrive after the answer.
const TYPE_DEADLINE_MS = 5000;
// the read-back after the last key is given this long (the page may still be busy with it): the answer stays inside the 10 s
const READ_WAIT_MS = 2000;
const LATE = Object.freeze({ late: true });
let checkSeq = 0; // numbers each real_check, so a read-back can tell the page agent which one never answered
// Why typing stopped, when more than one thing says so. That the page agent could not see where a key went (`unguarded`)
// says the most; then what it found about a key or the field (held back, moved, refused, gone); that the page was slow or the
// browser stopped answering says the least, and gives way to either.
function stopFor(now, found) {
  if (now === "dialog") return now;
  if (found === "unguarded") return found;
  return now === null || now === "slow" || now === "unavailable" ? found : now;
}
async function trustedType(msg) {
  const chars = typeof msg.text === "string" ? [...msg.text] : [];
  if (chars.length === 0 || chars.length > MAX_TYPE_PIECE) return { err: "invalid_input" };
  const d = await debugTab(msg);
  if (d.err) return d;
  if (d.st.dialog) return { err: "conflict" };
  if (msg.first === true && typeof msg.all !== "string") return { err: "invalid_input" };
  let late = false;
  let timer;
  const over = new Promise((res) => { timer = setTimeout(() => { late = true; res(LATE); }, TYPE_DEADLINE_MS); });
  const inTime = (p) => Promise.race([p, over]);
  const send = (m, p) => api.debugger.sendCommand({ tabId: msg.tab }, m, p);
  let typed = 0;
  let stopped = null;
  let heldBack = false; // a key the page agent's guard held back (focus moved, or the field became a secret, before it arrived)
  // what came last, for what the read-back says of the guard: a key ("key"), a check that passed and armed the guard with no
  // key after it ("check"), a check whose answer never came in time ("lost", with its number), or a check that stopped typing
  let last = "none";
  let lostN;
  // What may still be armed in the page, for the stand-down on any way out that does not end with the read-back (a dialog, a
  // dialog that opened before the read-back was sent, anything thrown): the guard the last check armed, by its name, and a
  // check that was sent and whose answer was not seen (it may have armed one: by its number, and it is told never to).
  let guardId;
  let pendingN;
  let readSent = false; // the read-back was sent: it stands the guard down itself, whenever the page runs it
  try {
    try {
      if (msg.first === true) {
        // only the field type_probe judged, for only the text it judged: if focus moved, or the page replaced the field, nothing
        const bind = typeBinds.get(msg.tab);
        typeBinds.delete(msg.tab);
        if (!bind || bind.text !== msg.all) return { err: "conflict" };
        const p = await inTime(unlessDialog(msg.tab, () => inPage(msg.tab, { cmd: "real_probe", text: msg.all, bind: bind.token, expect_url: msg.expect_url })));
        if (p === LATE) return { err: "unavailable" }; // nothing was typed
        if (p.err) return p;
        if (!p.ok.real) return { err: "unsupported" };
      }
      for (const raw of chars) {
        const ch = raw === "\r" ? "\n" : raw;
        if (late) { stopped = "slow"; break; } // the key before this one is checked by the read-back
        const n = ++checkSeq;
        pendingN = n;
        const c = await inTime(unlessDialog(msg.tab, () => pageRun(msg.tab, { cmd: "real_check", n, expect_url: msg.expect_url })));
        if (c === LATE) { stopped = "slow"; last = "lost"; lostN = n; break; }
        if (c.err === "conflict") { stopped = "dialog"; break; } // (the check may have armed a guard all the same: pendingN says so)
        pendingN = undefined; // answered
        guardId = undefined; // the check took down the guard of the key before it
        if (c.err) { stopped = "gone"; break; } // the page moved or the page agent is gone
        guardId = c.ok.guard; // a check that passed armed one
        if (c.ok.held === true) { typed = Math.max(0, typed - 1); heldBack = true; } // the last key was held back by the guard: it did not go in
        if (!c.ok.same) { stopped = c.ok.unguarded === true ? "unguarded" : c.ok.why; last = "none"; break; }
        last = "check";
        if (late) { stopped = "slow"; break; } // the check took the rest of the time: no new key after the deadline
        const k = ch === "\n" ? null : charKey(ch);
        const r = await unlessDialog(msg.tab, async () => {
          try {
            if (k) {
              const down = send("Input.dispatchKeyEvent", { type: "keyDown", ...k, text: ch, unmodifiedText: ch });
              down.catch(() => {});
              const gotDown = await inTime(down);
              // the key up follows the key down whatever the time: a key is never left held down
              const up = send("Input.dispatchKeyEvent", { type: "keyUp", ...k });
              up.catch(() => {});
              if (gotDown === LATE || (await inTime(up)) === LATE) return LATE;
            } else if ((await inTime(send("Input.insertText", { text: ch }))) === LATE) {
              return LATE;
            }
            return { ok: true };
          } catch (_) { return { err: "unavailable" }; }
        });
        last = "key";
        if (r === LATE) { typed++; stopped = "slow"; break; } // sent, and still on its way: the read-back says whether it went in
        if (r.err === "conflict") { typed++; stopped = "dialog"; break; } // the key went, and the page opened a dialog
        if (r.err) { stopped = "unavailable"; break; }
        typed++;
      }
    } finally {
      clearTimeout(timer);
    }
    const held = heldBack ? { held_back: true } : {};
    // a dialog: the page runs nothing until it is answered, so the field is not read; the guard is stood down (below) when it can be
    if (stopped === "dialog" || dbg.get(msg.tab)?.dialog) return { ok: { typed, stopped: "dialog", dialog: true, ...held } };
    await wait(50); // let the page act on the last key
    const readCmd = { cmd: "real_read", ...(last === "key" ? {} : last === "lost" ? { last: "lost", n: lostN } : { last: "check" }) };
    // (a dialog that opens before the read-back is sent answers conflict without sending it: the guard is stood down below)
    const read = await Promise.race([unlessDialog(msg.tab, () => { readSent = true; return pageRun(msg.tab, readCmd); }), wait(READ_WAIT_MS).then(() => LATE)]);
    // (a read-back that is late or waits behind a dialog still runs when the page gets to it, and stands the guard down then)
    if (read === LATE) return { ok: { typed, stopped: stopFor(stopped, "slow"), unread: true, ...held } };
    if (read.err === "conflict") return { ok: { typed, stopped: stopped ?? "dialog", dialog: true, ...held } };
    // the read-back speaks only for the last key sent: one the guard held back did not go in; one it never saw went somewhere
    if (read.ok?.held === true) { typed = Math.max(0, typed - 1); heldBack = true; stopped = stopFor(stopped, read.ok.why === "refused" ? "refused" : "moved"); }
    if (read.ok?.unguarded === true) stopped = stopFor(stopped, "unguarded");
    const { held: _held, why: _why, unguarded: _unguarded, ...fields } = read.ok ?? {};
    return { ok: { typed, ...(stopped ? { stopped } : {}), ...(heldBack ? { held_back: true } : {}), ...fields } };
  } finally {
    if (!readSent && (guardId !== undefined || pendingN !== undefined)) await standDown(msg.tab, guardId, pendingN);
  }
}

const ownOrigin = () => `chrome-extension://${api.runtime.id}`;

// Put local files in a file input of an agent tab, the way the picker would: the page agent remembers the input it was told to
// use (nothing is written into the page: a mark in the page could be seen, and moved to another input, by the page's script),
// the debugger asks the page agent's own world for that element, sets its files, and the page agent reads back what it holds.
// `clear` empties it again (the daemon asks when what it holds is not what was sent). Which files may go was judged by the
// daemon; the paths here are only what it sent.
async function uploadFiles(msg) {
  const clearing = msg.clear === true;
  const list = clearing ? [] : msg.files;
  const ok = Array.isArray(list) && (clearing || (list.length >= 1 && list.length <= 20)) && list.every((f) => typeof f === "string" && f.length > 0 && f.length <= 4096);
  if (!ok || typeof msg.el !== "string") return { err: "invalid_input" };
  const d = await debugTab(msg);
  if (d.err) return d;
  if (d.st.dialog) return { err: "conflict" };
  const token = crypto.randomUUID();
  const marked = await unlessDialog(msg.tab, () => inPage(msg.tab, { cmd: "file_mark", el: msg.el, count: Math.max(list.length, 1), token, expect_url: msg.expect_url }));
  if (marked.err) return marked;
  const send = (method, params) => api.debugger.sendCommand({ tabId: msg.tab }, method, params);
  let failed = null;
  const set = await unlessDialog(msg.tab, async () => {
    try {
      let objectId = null;
      for (const contextId of d.st.worlds.keys()) {
        let r;
        try { r = await send("Runtime.evaluate", { contextId, expression: `globalThis.__deskhand?.fileTarget(${JSON.stringify(token)}) ?? null`, returnByValue: false }); } catch (_) { continue; } // a world that is gone
        if (r?.result?.objectId) { objectId = r.result.objectId; break; }
      }
      if (!objectId) return { err: "not_found" };
      try { await send("DOM.setFileInputFiles", { files: list, objectId }); } finally { send("Runtime.releaseObject", { objectId }).catch(() => {}); }
      await wait(150); // let the page act on it
      return { ok: true };
    } catch (_) { return { err: "unsupported" }; }
  });
  // a handler that opens a dialog stops the page: the files are in, and what the field holds cannot be read until it is answered
  if (set.err === "conflict") return { ok: { dialog: true } };
  const done = await unlessDialog(msg.tab, () => inPage(msg.tab, { cmd: "file_done" }));
  if (done.err === "conflict") return { ok: { dialog: true } };
  if (set.err) failed = set.err;
  if (failed) return { err: failed };
  return done.err ? { err: done.err } : { ok: done.ok };
}

async function debugCommand(msg) {
  switch (msg.cmd) {
    case "upload": return uploadFiles(msg);
    case "trusted_key": return trustedKey(msg);
    case "type_probe": return typeProbe(msg);
    case "trusted_type": return trustedType(msg);
    case "page_state": {
      // Firefox (and Zen) have no debugger API: say so, as every other debugger command does, rather than "the switch is off",
      // which would send the person looking for an options switch this browser does not have (R6.5)
      if (!debuggerSupported()) return { err: "unsupported" };
      if (!owned(msg.tab)) return { err: "not_found" };
      const on = await debuggerOn(); // reads only: nothing is attached for this
      const dialog = dbg.get(msg.tab)?.dialog ?? null;
      return { ok: { debugger: on, attached: dbg.has(msg.tab), dialog } };
    }
    case "dialog": {
      const d = await debugTab({ ...msg, expect_url: undefined }); // a dialog blocks the page: its address is read only to be judged by the daemon
      if (d.err) return d;
      if (!d.st.dialog || d.st.dialog.id !== msg.dialog) return { err: "not_found" };
      try {
        await api.debugger.sendCommand({ tabId: msg.tab }, "Page.handleJavaScriptDialog", { accept: msg.accept === true, ...(typeof msg.prompt_text === "string" ? { promptText: msg.prompt_text } : {}) });
      } catch (_) { return { err: "unavailable" }; }
      d.st.dialog = null;
      return { ok: {} };
    }
    case "page_errors": {
      const d = await debugTab({ ...msg, expect_url: undefined });
      if (d.err) return d;
      return { ok: { entries: d.st.errors, dropped: d.st.dropped } };
    }
    default: return null;
  }
}

async function tabCommand(msg) {
  switch (msg.cmd) {
    case "open_tab": {
      if (!isWeb(msg.url)) return { err: "invalid_input" };
      const t = await openForAgent(msg.url);
      if (!t || t.pinned) return { err: "unavailable" }; // never claim a pinned tab (it may be the person's): it would be closed on disconnect
      workIn(msg.owner, t.id);
      created.add(t.id);
      keepLoaded(t.id, true);
      const settling = settle(t.id, t.status === "loading"); // started first: the page may finish loading while the debugger attaches
      await attach(t.id); // so a dialog the page opens while it loads is seen (only if the person turned the switch on)
      return { ok: await landing(t.id, settling) };
    }
    case "navigate": {
      if (!isWeb(msg.url) || !owned(msg.tab)) return { err: isWeb(msg.url) ? "not_found" : "invalid_input" };
      if (owners.has(msg.tab)) { workIn(owners.get(msg.tab), msg.tab); rememberOwned(); }
      await api.tabs.update(msg.tab, { url: msg.url });
      return { ok: await landing(msg.tab, settle(msg.tab, false)) };
    }
    case "select": {
      let t;
      try { t = await api.tabs.get(msg.tab); } catch (_) { return { err: "not_found" }; } // closed
      if (typeof msg.expect_url === "string" && t.url !== msg.expect_url) return { err: "not_found" }; // moved since the daemon looked
      // shows the tab in its window (the window is not brought to the front), unless the daemon said to leave it where
      // it is: then the person's view is untouched and the page is driven in the background
      if (msg.show !== false) await api.tabs.update(msg.tab, { active: true });
      workIn(msg.owner, msg.tab); // whoever takes it is its owner from here
      if (held.delete(msg.tab)) { rememberOwned(); created.add(msg.tab); keepLoaded(msg.tab, true); } // one an earlier session left: it is the agent's again, and closed with it
      else if (!created.has(msg.tab)) { adopted.add(msg.tab); rememberOwned(); }
      else rememberOwned();
      released.delete(msg.tab); // taken over again, on purpose
      await attach(msg.tab);
      return { ok: await landed(msg.tab, false) };
    }
    case "close": {
      if (!owned(msg.tab)) return { err: "not_found" }; // never a tab we were not given
      created.delete(msg.tab);
      adopted.delete(msg.tab);
      letGo(msg.tab);
      detach(msg.tab);
      declined.delete(msg.tab);
      await api.tabs.remove(msg.tab);
      return { ok: {} };
    }
    case "hold": { // the daemon's session ended: what it opened is kept for the lease (`lease_s`, 0 = closed at once), what it took over is let go
      cancelPrompts(msg.tab);
      if (created.has(msg.tab)) hold(msg.tab, Math.min(Math.max(Number(msg.lease_s) || 0, 0), 86400) * 1000);
      else if (adopted.has(msg.tab)) { adopted.delete(msg.tab); owners.delete(msg.tab); letGo(msg.tab); detach(msg.tab); declined.delete(msg.tab); }
      return { ok: {} };
    }
    case "end": { // a client's session ended: what is still marked as its and the daemon never named (a tab its page opened) is kept or closed too
      if (typeof msg.owner !== "string" || !OWNER.test(msg.owner)) return { err: "invalid_input" };
      for (const id of [...created]) if (owners.get(id) === msg.owner) { cancelPrompts(id); hold(id, Math.min(Math.max(Number(msg.lease_s) || 0, 0), 86400) * 1000); }
      return { ok: {} };
    }
    case "reclaim": return reclaim(msg);
    case "release": {
      owners.delete(msg.tab);
      if (created.has(msg.tab) || held.has(msg.tab)) keepLoaded(msg.tab, false);
      cancelPrompts(msg.tab);
      if (held.delete(msg.tab)) { rememberOwned(); ungroup(msg.tab); } // an earlier session's: the person's from here
      if (created.has(msg.tab)) ungroup(msg.tab); // it stays open, and is the person's from here
      created.delete(msg.tab);
      adopted.delete(msg.tab);
      letGo(msg.tab);
      detach(msg.tab);
      declined.delete(msg.tab);
      return { ok: {} };
    }
    case "revert": { // the daemon found the tab somewhere it may not be: close it, or blank it
      if (!owned(msg.tab)) return { err: "not_found" };
      cancelPrompts(msg.tab);
      const held = dbg.get(msg.tab);
      if (held) { held.errors.length = 0; held.dropped = 0; held.dialog = null; } // nothing the page it was on said is kept
      if (msg.close === true) {
        created.delete(msg.tab);
        adopted.delete(msg.tab);
        letGo(msg.tab);
        detach(msg.tab);
        declined.delete(msg.tab);
        released.delete(msg.tab);
        await api.tabs.remove(msg.tab);
      } else {
        await api.tabs.update(msg.tab, { url: "about:blank" });
      }
      return { ok: {} };
    }
    case "screenshot": return screenshot(msg);
    default: return null;
  }
}

// ---- credentials: the person types what the model must never see ---------------------------------------------------------------
// A small window of the extension asks the person for the fields the agent named, under the origin the browser reports for the
// tab (never a word of the page's or the model's). What they type goes from that window to this worker and straight into the
// page's fields; the daemon is told which ids were filled and nothing else, and no value is logged or kept past the fill.
//
// The daemon must not wait for a person (it serves every session from one lock): `credentials` opens the window and answers at
// once with a ticket. The person's answer, the deadline, a cancel, the tab moving or going away, or the daemon disconnecting each
// end the request here, where the fill (if any) is done and its outcome kept (it holds no value) for `credentials_status` to hand
// over once.
const PROMPT_PAGE = "prompt.html";
const CRED_DEFAULT_MS = 180000, CRED_MIN_MS = 10000, CRED_MAX_MS = 600000, CRED_KEEP_MS = 900000;
const CRED_KINDS = ["username", "email", "password", "code", "text"];
const prompts = new Map();  // prompt id -> { ticket, tab, expectUrl, spec, windowId, timer, from }: waiting for the person
const inflight = new Map(); // ticket -> the prompt, until its outcome is stored (the fill may still be running)
const outcomes = new Map(); // ticket -> { ok } | { err }: ended, not yet asked for
const plain = (t, n) => String(t ?? "").replace(/[\p{Cf}\p{Cc}\u115f\u1160\u3164\u2800]/gu, " ").replace(/\s+/g, " ").trim().slice(0, n); // no bidi or zero-width characters in what is shown

const closeWindow = (windowId) => { try { Promise.resolve(api.windows.remove(windowId)).catch(() => {}); } catch (_) { /* already gone */ } };

// The prompt ends: the window goes, and the answer (or why there is none) is turned into an outcome.
function finishPrompt(id, answer) {
  const p = prompts.get(id);
  if (!p) return;
  prompts.delete(id);
  clearTimeout(p.timer);
  if (p.windowId !== null) closeWindow(p.windowId);
  complete(p, answer).catch(() => ({ err: "unavailable" })).then((outcome) => {
    inflight.delete(p.ticket);
    outcomes.set(p.ticket, outcome);
    setTimeout(() => outcomes.delete(p.ticket), CRED_KEEP_MS); // one nobody asked for is forgotten
  });
}

async function complete(p, answer) {
  const origin = p.spec.origin;
  if (answer.approved !== true) return { ok: { origin, outcome: answer.timedOut ? "timed_out" : "cancelled" } };
  // the daemon went away (or went away and came back: a new session, which has not been given this tab), or the page moved while the
  // person typed: never fill another page with what was meant for this one
  const sameSession = () => port !== null && port === p.from;
  if (!sameSession()) return { ok: { origin, outcome: "cancelled" } };
  const now = await api.tabs.get(p.tab).catch(() => null);
  if (!sameSession()) return { ok: { origin, outcome: "cancelled" } }; // it went away and came back while the tab was looked up
  if (!now || now.url !== p.expectUrl) return { err: "conflict" };
  if (!owned(p.tab) || letGoOf(p.tab) !== p.held) return { ok: { origin, outcome: "cancelled" } }; // let go of while the person typed: nothing is filled
  const entries = p.spec.fields.filter((f) => typeof answer.values[f.el] === "string").map((f) => ({ token: f.token, value: answer.values[f.el] }));
  const stillValid = () => sameSession() && owned(p.tab) && letGoOf(p.tab) === p.held;
  const r = await unlessDialog(p.tab, () => inPage(p.tab, { cmd: "cred_fill", entries, expect_url: p.expectUrl }, undefined, stillValid));
  if (r.err === "not_found" && !stillValid()) return { ok: { origin, outcome: "cancelled" } }; // let go of while the page agent was going in
  if (r.err) return { err: r.err };
  const byToken = new Map(p.spec.fields.map((f) => [f.token, f.el]));
  const ids = (list) => (Array.isArray(list) ? list : []).map((t) => byToken.get(t)).filter(Boolean);
  // a field the person was shown that was left out of the entries (a blank answer) is reported as empty by the page agent; one it
  // never heard of is one it could not find
  return { ok: { origin, outcome: "filled", filled: ids(r.ok.filled), empty: ids(r.ok.empty), rejected: ids(r.ok.rejected), gone: ids(r.ok.gone) } };
}

// every prompt of a tab ends as a cancel: the tab went, was let go, moved to another address, or the agent withdrew it
function cancelPrompts(tab) {
  letGo(tab); // also ends a request still being described, which has no prompt to cancel yet
  for (const [id, p] of [...prompts]) if (p.tab === tab) finishPrompt(id, { cancelled: true });
}

api.windows?.onRemoved?.addListener((windowId) => {
  for (const [id, p] of [...prompts]) if (p.windowId === windowId) finishPrompt(id, { cancelled: true }); // closing the window is saying no
});
api.tabs.onRemoved.addListener((tabId) => cancelPrompts(tabId));
api.tabs.onUpdated.addListener((tabId, info) => {
  if (typeof info?.url !== "string") return;
  for (const [id, p] of [...prompts]) if (p.tab === tabId && info.url !== p.expectUrl) finishPrompt(id, { cancelled: true }); // what the person was shown is not what is there now
});

// Only the extension's own prompt page, for this very request, may read it or answer it. The page is in a window of the extension, so
// its sender has a tab too: what tells it from a content script (whose sender.url is the web page it runs in) is its address, which
// carries the request's unguessable id. No web page can reach this worker with a message at all (nothing is `externally_connectable`),
// and none can load the prompt page (nothing is web accessible).
function fromPrompt(sender, id, p) {
  if (sender?.id !== api.runtime.id || sender.url !== `${api.runtime.getURL(PROMPT_PAGE)}#${id}`) return false;
  return p.windowId === null || sender.tab?.windowId === undefined || sender.tab.windowId === p.windowId;
}

function onPromptMessage(m, sender, respond) {
  const id = String(m.id);
  const p = prompts.get(id);
  if (!p || !fromPrompt(sender, id, p)) return false;
  if (m.type === "deskhand-prompt-init") { respond(p.spec.shown); return false; }
  if (m.type === "deskhand-prompt-answer") {
    if (m.approved === true && m.values && typeof m.values === "object") {
      const values = {};
      for (const f of p.spec.fields) if (typeof m.values[f.el] === "string") values[f.el] = m.values[f.el];
      finishPrompt(id, { approved: true, values });
    } else {
      finishPrompt(id, { cancelled: true });
    }
  }
  return false;
}

const secureOrigin = (u) => u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname));

// Open the window and say so: the answer comes later, through `credentials_status`.
async function credentials(msg, from = port) {
  const els = msg.els;
  if (!Array.isArray(els) || els.length < 1 || els.length > 6 || new Set(els).size !== els.length || !els.every((e) => typeof e === "string" && /^\d+(\.\d+)*$/.test(e))) return { err: "invalid_input" };
  const kinds = Array.isArray(msg.kinds) ? msg.kinds : [];
  if (!owned(msg.tab)) return { err: "not_found" }; // audit B14: the daemon checks this too; the extension does not rely on that
  const held = letGoOf(msg.tab);
  let tab;
  try { tab = await api.tabs.get(msg.tab); } catch (_) { return { err: "not_found" }; } // closed
  if (!tab.url || tab.url !== msg.expect_url || !isWeb(tab.url)) return { err: "not_found" };
  const url = new URL(tab.url);
  const described = await unlessDialog(msg.tab, () => inPage(msg.tab, { cmd: "cred_describe", els, expect_url: msg.expect_url }));
  if (described.err) return described;
  const fields = described.ok.fields.map((f, i) => {
    // what the person is asked for follows the field: one the page treats as secret (a password, a one-time code or card detail by
    // its autocomplete, a masked or "password"-labelled one) is always asked for as a masked input, whatever the agent called it
    const kind = f.type === "password" || f.secret === true ? "password" : CRED_KINDS.includes(kinds[i]) ? kinds[i] : f.type === "email" ? "email" : "text";
    return { el: f.el, token: f.token, kind, label: plain(f.label, 60) };
  });
  const origin = url.origin;
  const shown = { origin, secure: secureOrigin(url), reason: plain(msg.reason, 300), fields: fields.map((f) => ({ el: f.el, kind: f.kind, label: f.label })) };
  const wanted = Number.isFinite(msg.timeout_ms) ? msg.timeout_ms : CRED_DEFAULT_MS;
  const ms = Math.min(Math.max(wanted, CRED_MIN_MS), CRED_MAX_MS);
  // the tab may have been let go while the page was looked at: no prompt is opened for it (nothing between this and `prompts.set` waits)
  if (!owned(msg.tab) || letGoOf(msg.tab) !== held) return { err: "not_found" };
  const id = crypto.randomUUID(), ticket = crypto.randomUUID();
  const p = { ticket, from, tab: msg.tab, held, expectUrl: msg.expect_url, spec: { origin, fields, shown }, windowId: null, timer: setTimeout(() => finishPrompt(id, { timedOut: true }), ms) };
  prompts.set(id, p);
  inflight.set(ticket, p);
  try {
    const win = await api.windows.create({ url: `${api.runtime.getURL(PROMPT_PAGE)}#${id}`, type: "popup", width: 440, height: Math.min(330 + 64 * fields.length, 720), focused: true });
    if (prompts.has(id)) p.windowId = win?.id ?? null; else if (win?.id !== undefined) closeWindow(win.id);
  } catch (_) {
    prompts.delete(id); inflight.delete(ticket); clearTimeout(p.timer);
    return { err: "unavailable" };
  }
  return { ok: { ticket, origin } };
}

// The outcome of a request: what the person did, or that they have not yet. Asking again gives the same answer (a reply that was lost on
// the way is not an answer that is gone); the daemon ends it with `credentials_cancel`, or it is forgotten after a while.
function credentialsStatus(msg) {
  const ticket = String(msg.ticket);
  if (outcomes.has(ticket)) return outcomes.get(ticket);
  return inflight.has(ticket) ? { ok: { outcome: "pending" } } : { err: "not_found" };
}

// The agent withdraws a request (it was stopped, gave up waiting, or never heard the ticket): the window closes and nothing is filled. By
// ticket, or by tab when the ticket never reached the daemon. It also ends a finished one, whose outcome is then forgotten.
function credentialsCancel(msg) {
  if (typeof msg.tab === "number") cancelPrompts(msg.tab);
  if (typeof msg.ticket === "string") {
    for (const [id, p] of [...prompts]) if (p.ticket === msg.ticket) finishPrompt(id, { cancelled: true });
    outcomes.delete(msg.ticket);
  }
  return { ok: {} };
}

// A prompt window whose request this worker does not know (the worker was restarted: the requests lived in its memory) is of no use to
// anyone and would sit there with a live button: close it.
async function closeOrphanPrompts() {
  try {
    const wins = await api.windows?.getAll?.({ populate: true });
    const page = api.runtime.getURL(PROMPT_PAGE);
    // a prompt this worker opened since it started (a `credentials` call that got in before the windows were listed) is live, not left over
    const live = (t) => { const u = String(t.url || t.pendingUrl || ""); return u.startsWith(page) && !prompts.has(u.split("#")[1] ?? ""); };
    for (const w of wins ?? []) if ((w.tabs ?? []).some(live)) closeWindow(w.id);
  } catch (_) { /* nothing to close */ }
}
void closeOrphanPrompts();

// Commands that need the page of the tab to answer.
const PAGE_CMDS = new Set(["snapshot", "text", "form", "frames", "at", "wait_selector", "dropdown", "xframes", "screenshot", "key_probe", ...PAGE_WRITES]);
const SENDS_INPUT = new Set(["click", "key", "type", "secret", "set", "append"]);

async function onCommand(msg, from = port) {
  if (msg.type === "ready") return;
  const { id, cmd } = msg;
  if (id === undefined) return;
  const reply = replyOn(from);
  // an error goes with the word that says more, when there is one
  const said = (r) => (r.err ? { err: r.err, ...(typeof r.why === "string" ? { why: r.why } : {}) } : { ok: r.ok });
  try {
    if (cmd === "tabs") return reply(id, { ok: await listTabs() });
    if (WRITES.has(cmd) && released.has(msg.tab)) return reply(id, { err: "not_found" }); // let go by Clean up: not ours any more
    // a page that was unloaded, crashed or frozen in the background is there again before anything is asked of it
    if (PAGE_CMDS.has(cmd)) { const r = await awake(msg.tab, cmd); if (r) return reply(id, said(r)); }
    if (SENDS_INPUT.has(cmd) || cmd === "trusted_key" || cmd === "trusted_type") lastInput.set(msg.tab, Date.now());
    // a command for a frame of another origin (R6.2), whatever it is, never goes anywhere but through here: four commands, and the
    // page agent in the frame checks the rest
    if (msg.frame !== undefined) {
      if (!FRAME_CMDS.has(cmd) || !Number.isInteger(msg.frame) || msg.frame <= 0 || typeof msg.expect_url !== "string") return reply(id, { err: "unsupported" });
      const r = await unlessDialog(msg.tab, () => inPage(msg.tab, { ...msg, third_party: true }, msg.frame));
      if (SENDS_INPUT.has(cmd) && r.err === "conflict" && r.opened) return reply(id, { ok: { dialog: true } }); // as for the tab's own document (below)
      return reply(id, said(r));
    }
    if (cmd === "xframes") {
      const r = await unlessDialog(msg.tab, () => xframes(msg));
      return reply(id, said(r));
    }
    if (cmd === "watch") {
      watching = msg.on === true;
      if (watching) {
        const active = (await listTabs()).find((t) => t.active);
        if (active) { watched.add(active.tab); await inPage(active.tab, { cmd: "watch", on: true }); }
      } else {
        // every tab that was watched (each one the person switched to since), not only the one in front
        const was = [...watched];
        watched.clear();
        await Promise.all(was.map((tab) => pageRun(tab, { cmd: "watch", on: false }).catch(() => {})));
      }
      return reply(id, { ok: {} });
    }
    if (["open_tab", "navigate", "select", "close", "release", "hold", "end", "reclaim", "revert", "screenshot"].includes(cmd)) {
      const r = await tabCommand(msg);
      return reply(id, said(r));
    }
    if (["trusted_key", "type_probe", "trusted_type", "page_state", "dialog", "page_errors", "upload"].includes(cmd)) {
      const r = await debugCommand(msg);
      return reply(id, said(r));
    }
    if (["credentials", "credentials_status", "credentials_cancel"].includes(cmd)) {
      const r = cmd === "credentials" ? await credentials(msg, from) : cmd === "credentials_status" ? credentialsStatus(msg) : credentialsCancel(msg);
      return reply(id, said(r));
    }
    if (cmd === "dropdown") { // browser_select_option on a dropdown the page built: reads only (see content.js)
      const r = await unlessDialog(msg.tab, () => inPage(msg.tab, msg));
      return reply(id, said(r));
    }
    if (["snapshot", "text", "form", "frames", "at", "wait_selector", "click", "append", "set", "hover", "key", "key_probe", "type", "secret", "focus", "scroll"].includes(cmd)) {
      const sentAt = Date.now();
      const r = cmd === "wait_selector" ? await waitDrawn(msg) : await unlessDialog(msg.tab, () => inPage(msg.tab, msg));
      if (cmd === "click" && r.ok) {
        const opens = r.ok.opens;
        delete r.ok.opens; // for this worker only: an address nobody has judged
        if (typeof opens === "string") expectChild(msg.tab, opens);
        if (typeof opens === "string" || expects(msg.tab, sentAt)) { const child = await childAfter(msg.tab, sentAt); if (child !== null) r.ok.opened = child; }
      }
      // a click, key, text, value or append during which a dialog (alert, confirm, prompt) opened: most likely its own handler's, so it took effect,
      // the page is held behind the dialog, and nothing could be read back. Not a refusal; the answer says so, and that it is not known (below)
      if (SENDS_INPUT.has(cmd) && r.err === "conflict" && r.opened) return reply(id, { ok: { dialog: true } });
      return reply(id, said(r));
    }
    reply(id, { err: "unsupported" });
  } catch (e) {
    // a tab that closed under the command is not a browser that failed; the message is read here and never sent on
    reply(id, { err: failureOf(e, "unavailable") });
  }
}

// Page events -> daemon
api.runtime.onMessage.addListener((m, sender, respond) => {
  if (typeof m?.type === "string" && m.type.startsWith("deskhand-prompt-")) return onPromptMessage(m, sender, respond);
  // the options page's Clean up button, and nothing else: not a content script (its sender.url is the web page's), not a web page
  if (m?.type === "deskhand-cleanup") {
    if (sender?.id !== api.runtime.id || String(sender.url ?? "").split("#")[0] !== api.runtime.getURL("options.html")) return false;
    cleanUp().then(respond, () => respond({ err: "failed" }));
    return true;
  }
  // the page agent of a background tab waiting to look again (`lookAgain` in content.js): a page's own timers are slowed there, this one is not
  if (m?.type === "deskhand-sleep") {
    if (sender?.id !== api.runtime.id || !sender.tab) return false;
    setTimeout(() => respond(true), Math.min(Math.max(Number(m.ms) || 0, 0), 1000));
    return true;
  }
  if (m?.type === "deskhand-event" && sender.tab && watching) {
    try { port?.postMessage({ type: "event", tab: sender.tab.id, url: m.url, event: m.event }); } catch (_) { /* the port closed: its onDisconnect follows */ }
  }
});

// Keep watching the tab the user is on.
async function rewatch(tabId) {
  if (watching && tabId !== undefined) { watched.add(tabId); await inPage(tabId, { cmd: "watch", on: true }); }
}
api.tabs.onRemoved.addListener((tabId) => { letGo(tabId); released.delete(tabId); declined.delete(tabId); watched.delete(tabId); created.delete(tabId); adopted.delete(tabId); owners.delete(tabId); lastInput.delete(tabId); opening.delete(tabId); childOf.delete(tabId); glanced.delete(tabId); if (held.delete(tabId)) rememberOwned(); dbg.delete(tabId); typeBinds.delete(tabId); });
api.tabs.onActivated.addListener(({ tabId }) => rewatch(tabId));
api.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === "loading") glanced.delete(tabId); // a new page, not shown yet
  if (typeof info.url === "string" && (created.has(tabId) || held.has(tabId))) keepOnDisk(); // known by its address
  if (info.status === "complete" && tab.active) rewatch(tabId);
});

diagnose("worker started");
reaping = restoreHeld().catch(() => {}); // before the first command can arrive
connect();
