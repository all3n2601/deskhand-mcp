export const title = "tabs kept for a lease: a daemon killed or a session ended mid-form leaves the tab and what was typed; the next session takes it over";
export const rows = "tab lease";
export async function run(c) {
  const { assert, check, tool, delay } = c;
  const until = async (ok, ms) => { const t0 = performance.now(); while (performance.now() - t0 < ms) { if (await ok()) return Math.round(performance.now() - t0); await delay(100); } return null; };
  const ask = async (expression) => {
    const sw = (await c.cdp("Target.getTargets")).result.targetInfos.find((t) => t.type === "service_worker" && t.url === `chrome-extension://${c.extensionId}/background.js`);
    assert(sw, "no service worker");
    const { result: { sessionId } } = await c.cdp("Target.attachToTarget", { targetId: sw.targetId, flatten: true });
    const v = await c.cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
    await c.cdp("Target.detachFromTarget", { sessionId });
    return v.result?.result?.value;
  };
  const groupOf = (url) => ask(`(async () => { const [t] = (await chrome.tabs.query({})).filter((t) => (t.url || "").startsWith(${JSON.stringify(url)})); if (!t) return null; const g = t.groupId >= 0 ? await chrome.tabGroups.get(t.groupId) : null; return { id: t.id, title: g?.title ?? null }; })()`);
  const back = async () => { const t = await until(() => /answers pings/.test(c.bridgeLine()), 90_000); assert(t !== null, `the extension never reattached: ${c.bridgeLine()}`); };
  const tabLineOf = async (url) => {
    const r = await tool("browser_tabs", {}, 30_000);
    assert(!r.error, r.text);
    return r.text.split("\n").find((l) => l.includes(url)) ?? "";
  };

  // the daemon is told to keep a lost agent's tabs for two minutes; the extension hears it when it attaches
  c.env.DESKHAND_TAB_LEASE_SECS = "120";
  await c.killDaemon("SIGKILL");
  await c.startDaemon();
  await back();

  const url = c.url("/page?held=link");
  await check("a form half filled, then the daemon is killed: the tab stays open, in the Deskhand group, with what was typed", async () => {
    await c.open("/page?held=link");
    const t = (await tool("read_tree")).text;
    const f = await tool("browser_fill", { id: c.refOf(t, "TextField", "Full name"), text: "half way" });
    assert(!f.error, f.text);
    await c.killDaemon("SIGKILL");
    await delay(1500);
    const g = await groupOf(url);
    assert(g, `the tab is gone: ${(await c.pages()).join(", ")}`);
    assert(g.title === "Deskhand", `not in the group: ${JSON.stringify(g)}`);
    assert((await c.inPage(url, `document.getElementById("name").value`)) === "half way", "the typed text is gone");
  });
  await check("the daemon is back and the extension attaches: the tab is listed as kept from an earlier session, not as yours", async () => {
    await c.startDaemon();
    await back();
    const line = await tabLineOf(url);
    assert(/kept from an earlier session/.test(line) && !/yours/.test(line), line || "the tab is not listed");
    return line.slice(0, 120);
  });
  let id;
  await check("a select takes it over: it is the agent's again, the field still holds the text, and a fill continues it", async () => {
    id = Number(/^tab (\d+)/.exec(await tabLineOf(url))[1]);
    const r = await tool("browser_select_tab", { tab: id, show: false });
    assert(!r.error && /yours: you opened it/.test(r.text), r.text);
    assert(/yours: you opened it/.test(await tabLineOf(url)), "not listed as yours");
    const t = (await tool("read_tree")).text;
    assert(/half way/.test(t), "the page agent does not see the text: " + t.slice(0, 300));
    const f = await tool("browser_fill", { id: c.refOf(t, "TextField", "Full name"), text: "finished" });
    assert(!f.error && (await c.inPage(url, `document.getElementById("name").value`)) === "finished", f.text);
  });
  await check("a session that ends leaves its tab too: the MCP process is killed, the tab stays, and the next one finds it kept", async () => {
    c.stopMcp();
    await delay(1500);
    assert(await groupOf(url), "the tab was closed with its session");
    await c.startMcp();
    const line = await tabLineOf(url);
    assert(/kept from an earlier session/.test(line), line || "not listed");
  });
  await check("taken over and closed, it is gone: nothing is left behind for the next scenario", async () => {
    id = Number(/^tab (\d+)/.exec(await tabLineOf(url))[1]);
    assert(!(await tool("browser_select_tab", { tab: id, show: false })).error, "select failed");
    assert(!(await tool("browser_close_tab", { tab: id })).error, "close failed");
    assert(await until(async () => !(await groupOf(url)), 5000) !== null, "still open");
  });
  await check("a kept tab that nobody takes over is closed when the lease ends", async () => {
    // a lease of a minute is the shortest the daemon gives; the extension is the one counting, so shorten it there instead
    await c.killDaemon("SIGKILL");
    c.env.DESKHAND_TAB_LEASE_SECS = "60";
    await c.startDaemon();
    await back();
    await c.open("/page?held=expire");
    const u2 = c.url("/page?held=expire");
    c.stopMcp();
    await delay(1000);
    assert(await groupOf(u2), "closed at once");
    // the extension's clock: the lease it was given ends 60 s after the session did
    const t = await until(async () => !(await groupOf(u2)), 90_000);
    assert(t !== null, "still open after the lease");
    await c.startMcp();
    return `closed ${t} ms after`;
  });

  // back to the suite's default: tabs go with their session
  c.env.DESKHAND_TAB_LEASE_SECS = "0";
  await c.killDaemon("SIGKILL");
  await c.startDaemon();
  await back();
}
