export const title = "a tab the agent opens goes into the \"Deskhand\" group of the person's window, in the background, and a picture puts their tab back";
export const rows = "tab group";
export async function run(c) {
  const { assert, check, tool } = c;
  // asked of the service worker itself: the page cannot see tabs, groups or windows
  const ask = async (expression) => {
    const sw = (await c.cdp("Target.getTargets")).result.targetInfos.find((t) => t.type === "service_worker" && t.url === `chrome-extension://${c.extensionId}/background.js`);
    assert(sw, "no service worker");
    const { result: { sessionId } } = await c.cdp("Target.attachToTarget", { targetId: sw.targetId, flatten: true });
    const v = await c.cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
    await c.cdp("Target.detachFromTarget", { sessionId });
    assert(!v.result?.exceptionDetails, JSON.stringify(v.result?.exceptionDetails));
    return v.result?.result?.value;
  };
  const world = () => ask(`(async () => {
    const tabs = await chrome.tabs.query({});
    const groups = await chrome.tabGroups.query({});
    const wins = await chrome.windows.getAll({ windowTypes: ["normal"] });
    return { tabs: tabs.map((t) => ({ id: t.id, url: t.url, active: t.active, windowId: t.windowId, groupId: t.groupId })), groups: groups.map((g) => ({ id: g.id, title: g.title, color: g.color, windowId: g.windowId })), windows: wins.map((w) => w.id) };
  })()`);

  const before = await world();
  const front = before.tabs.filter((t) => t.active);
  assert(before.windows.length >= 1, "no normal window to put a tab in");
  assert(front.length >= 1, "no tab of the person's is in front: the checks below would pass for nothing");
  // an address of its own: an earlier scenario may have left a tab at /page open (the person's to close), and it must not be mistaken for this one
  const url = await c.open("/page?group=first");
  let after;
  await check("the tab opens in the person's window, not a new one", async () => {
    after = await world();
    assert(after.windows.length === before.windows.length, `windows ${before.windows.length} -> ${after.windows.length}`);
    const mine = after.tabs.find((t) => t.url?.startsWith(url));
    assert(mine, "the tab is not there");
    assert(before.windows.includes(mine.windowId), `it opened in window ${mine.windowId}, not one of ${before.windows}`);
  });
  await check("it is in a group named Deskhand, and in the background", async () => {
    const mine = after.tabs.find((t) => t.url?.startsWith(url));
    assert(mine.groupId > 0, `not grouped: ${mine.groupId}`);
    const g = after.groups.find((x) => x.id === mine.groupId);
    assert(g && g.title === "Deskhand", JSON.stringify(g));
    assert(!mine.active, "it took the front");
    for (const t of front) assert(after.tabs.find((x) => x.id === t.id)?.active, `the person's tab ${t.id} lost the front`);
    return `group ${g.id} ${g.color}`;
  });
  await check("a second tab joins the same group", async () => {
    const second = await c.open("/page?second=1");
    const w = await world();
    const a = w.tabs.find((t) => t.url?.startsWith(second));
    assert(a && a.groupId > 0, JSON.stringify(a));
    assert(w.groups.filter((g) => g.title === "Deskhand").length === 1, `groups: ${JSON.stringify(w.groups)}`);
    assert(w.tabs.filter((t) => t.groupId === a.groupId).length >= 2, "the second tab is alone in its group");
  });
  await check("a picture works, and the person's tab is in front again afterwards", async () => {
    const r = await tool("browser_screenshot");
    assert(!r.error, r.text);
    assert(r.raw.result?.content?.some((x) => x.type === "image"), "no picture came back");
    const w = await world();
    for (const t of front) assert(w.tabs.find((x) => x.id === t.id)?.active, `the person's tab ${t.id} is not in front`);
    assert(w.windows.length === before.windows.length, "a window appeared");
  });
  await check("closing the agent's tab removes the group's tab and leaves the person's alone", async () => {
    const list = (await tool("browser_tabs")).text.split("\n");
    for (const l of list) { const m = /^tab (\d+) .*\[yours/.exec(l); if (m) await tool("browser_close_tab", { tab: Number(m[1]) }); }
    const w = await world();
    assert(!w.tabs.some((t) => t.url?.startsWith(url)), "the agent's tab is still open");
    for (const t of front) assert(w.tabs.some((x) => x.id === t.id), `the person's tab ${t.id} is gone`);
  });
}
