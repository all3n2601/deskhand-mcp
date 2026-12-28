export const title = "the options page's Clean up: it lets go of the debugger and of the tabs the agent held, and closes nothing";
export const rows = "audit B11";
export async function run(c) {
  const { assert, check, tool, delay } = c;
  assert((await c.setDebugger(true)) === "on", "the switch is not on");
  const url = await c.open("/page");
  // what the browser says is attached to this extension, asked of the service worker itself (the page cannot see it)
  const attachedToUs = async () => {
    const sw = (await c.cdp("Target.getTargets")).result.targetInfos.find((t) => t.type === "service_worker" && t.url === `chrome-extension://${c.extensionId}/background.js`);
    assert(sw, "no service worker");
    const { result: { sessionId } } = await c.cdp("Target.attachToTarget", { targetId: sw.targetId, flatten: true });
    const v = await c.cdp("Runtime.evaluate", { expression: `chrome.debugger.getTargets().then((l) => l.filter((t) => t.attached && t.type === "page").map((t) => t.url))`, returnByValue: true, awaitPromise: true }, sessionId);
    await c.cdp("Target.detachFromTarget", { sessionId });
    return v.result?.result?.value ?? [];
  };
  const cleanUp = async () => {
    const { result: { targetId } } = await c.cdp("Target.createTarget", { url: `chrome-extension://${c.extensionId}/options.html` });
    const { result: { sessionId } } = await c.cdp("Target.attachToTarget", { targetId, flatten: true });
    const ev = async (expression) => (await c.cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)).result?.result?.value;
    // the button exists as soon as it is parsed, but its click handler is attached by options.js, which runs just after: click
    // only once the page has finished loading, or a slow machine clicks a button that does nothing yet (and the status stays empty)
    for (let i = 0; i < 100 && !(await ev(`document.readyState === "complete" && !!document.getElementById("cleanup-run")`)); i++) await delay(100);
    await ev(`document.getElementById("cleanup-run").click(); true`);
    let text = "";
    for (let i = 0; i < 100 && !text; i++) { await delay(100); text = await ev(`document.getElementById("cleanup-status").textContent`); }
    await c.cdp("Target.closeTarget", { targetId });
    return text;
  };

  await check("the debugger is attached to the agent's tab once a debugger tool has used it", async () => {
    const r = await tool("browser_page_errors");
    assert(!r.error, r.text);
    const list = await attachedToUs();
    assert(list.some((u) => u.startsWith(url)), `not attached: ${JSON.stringify(list)}`);
  });
  let said = "";
  await check("Clean up says what it let go of: one debugger attachment, the tab it held, no prompt", async () => {
    said = await cleanUp();
    assert(/Let go of 1 debugger attachment, 1 tab \(left open\) and 0 waiting prompts\./.test(said), said);
    return said;
  });
  await check("nothing is attached to the extension any more, though the switch is still on", async () => {
    const list = await attachedToUs();
    assert(list.length === 0, `still attached: ${JSON.stringify(list)}`);
  });
  await check("the tab is still open (Clean up closes nothing) and the daemon's next command on it is refused, not a hang", async () => {
    assert((await c.pages()).some((p) => p.startsWith(url)), `the tab is gone: ${(await c.pages()).join(", ")}`);
    const r = await tool("browser_page_errors", {}, 20_000);
    assert(r.error || /not_found|no tab|not found|release|not yours|adopt/i.test(r.text), r.text);
    return r.text.slice(0, 160);
  });
  await check("Clean up a second time finds nothing and says so", async () => {
    const again = await cleanUp();
    assert(/Let go of 0 debugger attachments, 0 tabs \(left open\) and 0 waiting prompts\./.test(again), again);
  });
}
