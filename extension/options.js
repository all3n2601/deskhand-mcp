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
