const status = document.getElementById("status");
const buttons = [...document.querySelectorAll("button")];

async function runCleanup(removeAllCursors) {
  buttons.forEach((button) => { button.disabled = true; });
  status.dataset.error = "false";
  status.textContent = "Checking open tabs…";
  try {
    const result = await chrome.runtime.sendMessage({
      type: "cu-cleanup-indicators",
      removeAllCursors,
    });
    if (!result?.ok) throw new Error(result?.error || "Cleanup did not complete");
    status.textContent = `Checked ${result.tabsScanned} tabs; removed ${result.cursorsRemoved} cursors, ${result.glowsRemoved} orphaned glows, and restored ${result.faviconsRestored} favicon badges.${result.inaccessibleTabs ? ` ${result.inaccessibleTabs} browser-internal tabs could not be inspected.` : ""}`;
  } catch (error) {
    status.dataset.error = "true";
    status.textContent = `Cleanup failed: ${error?.message || error}`;
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
  }
}

document.getElementById("cleanup-stale").addEventListener("click", () => runCleanup(false));
document.getElementById("remove-cursors").addEventListener("click", () => runCleanup(true));
