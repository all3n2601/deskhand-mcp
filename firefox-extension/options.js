const status = document.getElementById("status");
const button = document.getElementById("cleanup-stale");

button.addEventListener("click", async () => {
  button.disabled = true;
  status.dataset.error = "false";
  status.textContent = "Checking open tabs…";
  try {
    const result = await browser.runtime.sendMessage({ type: "deskhand-cleanup-indicators" });
    if (!result?.ok) throw new Error(result?.error || "Cleanup did not complete");
    status.textContent = `Checked ${result.tabsScanned} tabs; cleaned ${result.cleaned} stale indicators and preserved ${result.preserved} live capture indicators.`;
  } catch (error) {
    status.dataset.error = "true";
    status.textContent = `Cleanup failed: ${error?.message || error}`;
  } finally {
    button.disabled = false;
  }
});
