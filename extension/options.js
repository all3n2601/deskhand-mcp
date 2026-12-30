// The switch for the debugger tools. Chrome does not let an extension hold the `debugger` permission as an optional one, so the
// extension holds it and this switch, which is off until the person turns it on here, is what lets the service worker use it.
// The service worker reads `debugger` from storage before every use and lets go of every tab the moment it is turned off.
const api = globalThis.browser ?? globalThis.chrome;
const state = document.getElementById("state");
const button = document.getElementById("toggle");
const errorEl = document.getElementById("error");

function render(on) {
  state.textContent = on ? "on" : "off";
  button.textContent = on ? "Turn off" : "Turn on";
  button.dataset.on = String(on);
  button.setAttribute("aria-checked", String(on));
}

async function show() {
  try {
    const on = (await api.storage.local.get("debugger")).debugger === true;
    errorEl.hidden = true;
    render(on);
  } catch (_) {
    errorEl.textContent = "Could not read extension storage.";
    errorEl.hidden = false;
  }
}

button.addEventListener("click", async () => {
  button.disabled = true;
  try {
    const next = button.dataset.on !== "true";
    await api.storage.local.set({ debugger: next });
    errorEl.hidden = true;
    render(next);
  } catch (_) {
    errorEl.textContent = "Could not save your setting.";
    errorEl.hidden = false;
  } finally {
    button.disabled = false;
  }
});

api.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.debugger) void show();
});
void show();

// Clean up: ask the service worker to let go of everything it holds (see `cleanUp` in background.js).
const cleanupButton = document.getElementById("cleanup-run");
const cleanupStatus = document.getElementById("cleanup-status");
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
cleanupButton.addEventListener("click", async () => {
  cleanupButton.disabled = true;
  try {
    const r = await api.runtime.sendMessage({ type: "deskhand-cleanup" });
    if (!r || r.err) throw new Error("no answer");
    cleanupStatus.textContent = `Let go of ${plural(r.detached, "debugger attachment", "debugger attachments")}, ${plural(r.released, "tab", "tabs")} (left open) and ${plural(r.prompts, "waiting prompt", "waiting prompts")}.`;
  } catch (_) {
    cleanupStatus.textContent = "Could not clean up: the extension did not answer. Reload it from the browser's extensions page.";
  } finally {
    cleanupButton.disabled = false;
  }
});

// Where deskhand's tabs open: a tab group in the person's window (default), or a window of their own (`tabMode` "window" in storage).
const tabModeButton = document.getElementById("tabmode");
const tabModeState = document.getElementById("tabmode-state");
function renderTabMode(own) {
  tabModeState.textContent = own ? "in a window of their own" : "in a tab group in your window";
  tabModeButton.textContent = own ? "Turn off" : "Turn on";
  tabModeButton.dataset.on = String(own);
  tabModeButton.setAttribute("aria-checked", String(own));
}
async function showTabMode() {
  try { renderTabMode((await api.storage.local.get("tabMode")).tabMode === "window"); } catch (_) { /* the debugger switch above says the storage cannot be read */ }
}
tabModeButton.addEventListener("click", async () => {
  tabModeButton.disabled = true;
  try {
    const next = tabModeButton.dataset.on !== "true";
    if (next) await api.storage.local.set({ tabMode: "window" }); else await api.storage.local.remove("tabMode");
    renderTabMode(next);
  } catch (_) {
    errorEl.textContent = "Could not save your setting.";
    errorEl.hidden = false;
  } finally {
    tabModeButton.disabled = false;
  }
});
api.storage.onChanged.addListener((changes, area) => { if (area === "local" && changes.tabMode) void showTabMode(); });
void showTabMode();

// The history of the link to the daemon (`linkLog` in session storage, written by the worker): words, times and counts only.
const linkList = document.getElementById("link-list");
async function showLink() {
  let list = [];
  try { list = (await api.storage.session.get("linkLog")).linkLog; } catch (_) { /* no session storage here */ }
  linkList.textContent = "";
  for (const e of Array.isArray(list) ? list : []) {
    const li = document.createElement("li");
    const why = typeof e.why === "string" && e.why ? `: ${e.why}` : "";
    const lease = typeof e.lease_s === "number" ? ` (tabs kept ${e.lease_s} s when it drops)` : "";
    const times = e.n > 1 ? ` (${e.n} times, last at ${new Date(e.t).toLocaleTimeString()})` : "";
    li.textContent = `${new Date(e.t).toLocaleTimeString()}  ${String(e.ev)}${why}${lease}${times}`;
    linkList.appendChild(li);
  }
  if (!linkList.children.length) linkList.textContent = "Nothing yet.";
}
document.getElementById("link-refresh").addEventListener("click", () => { void showLink(); });
void showLink();
