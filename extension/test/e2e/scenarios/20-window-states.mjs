import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { battery, broken } from "../lib/battery.mjs";
import * as mac from "../lib/mac.mjs";
export const title = "the agent's tab works whatever happens to the browser's windows (real windows)";
export const rows = "window states";
export const headed = true;
export const platforms = ["darwin"];

export async function run(c) {
  const { assert, check, tool, delay, worker } = Object.assign(Object.create(c), { worker: c.worker });
  const matrix = [];
  const only = process.env.DESKHAND_E2E_STATES?.split(",").filter(Boolean);
  const js = (v) => JSON.stringify(v);
  const front0 = mac.frontPid();
  const withDebugger = process.env.DESKHAND_E2E_DEBUGGER === "1"; // the whole matrix once more with the extension's debugger switch on
  if (withDebugger) await c.setDebugger(true);
  const tabsNow = () => worker(`chrome.tabs.query({}).then((l) => l.map((t) => ({ id: t.id, url: t.url || t.pendingUrl, active: t.active, windowId: t.windowId, index: t.index, groupId: t.groupId, discarded: t.discarded, frozen: t.frozen })))`);
  const winsNow = () => worker(`chrome.windows.getAll().then((l) => l.map((w) => ({ id: w.id, state: w.state, type: w.type, left: w.left, top: w.top, width: w.width, height: w.height })))`);
  const update = (win, o) => worker(`chrome.windows.update(${win}, ${js(o)}).then(() => true)`);
  const until = async (ok, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ok()) return true; await delay(150); } return false; };
  let n = 0;
  /** With no window open the browser stops its extensions: open one, as the person would, and wait until ours is attached. */
  const wakeExtension = async () => {
    if (await worker("true").catch(() => false)) return;
    await c.cdp("Target.createTarget", { url: "about:blank", newWindow: true, background: true });
    assert((await c.waitUp()) !== null, "the extension did not come back with a window");
  };
  /** The person's window with their own page in it, and the agent's tab beside it. */
  const fresh = async () => {
    await wakeExtension();
    // from the last state: every window but one goes, that one back to normal
    if (mac.isHidden(c.browserPid())) mac.unhideApp(c.browserPid());
    const person = c.url(`/page?person=${++n}`);
    const win = await worker(`(async () => {
      const w = await chrome.windows.create({ url: ${js(person)}, focused: false, left: 60, top: 60, width: 820, height: 600 });
      for (const o of await chrome.windows.getAll()) if (o.id !== w.id) await chrome.windows.remove(o.id).catch(() => {});
      return w.id;
    })()`);
    await delay(500);
    const url = c.url(`/e2e/states.html?state=${n}`);
    const r = await tool("browser_open_tab", { url });
    assert(!r.error, () => `setup: ${r.text}`);
    const tabs = await tabsNow();
    const tab = tabs.find((t) => t.url === url);
    assert(tab, () => `setup: the agent's tab is not there: ${js(tabs)}`);
    const me = tabs.find((t) => t.url === person);
    return { win, tab: tab.id, group: tab.groupId, url, person: me.id, home: tab.windowId };
  };
  /** One state: `enter` puts the browser in it (and may return a function that undoes it, or options for the battery). */
  const state = async (name, enter, opts = {}) => {
    if (only && !only.includes(name)) return;
    await check(name, async () => {
      let undo;
      const entry = { state: name };
      matrix.push(entry);
      try {
        const s = await fresh();
        const got = await enter(s);
        undo = typeof got === "function" ? got : undefined;
        const seen = await c.inPage(s.url, "document.visibilityState").catch(() => "?");
        const r = await battery(c, { url: s.url, ...opts });
        Object.assign(entry, r, { visibility: seen });
        const after = opts.after ? await opts.after(s) : null;
        const bad = broken(r).concat(withDebugger ? Object.entries(r.row).filter(([, v]) => v === "told") : []); // with it nothing depends on what is drawn
        assert(bad.length === 0, () => bad.map(([k, v]) => `${k}: ${v}`).join("\n"));
        return `the tab was ${seen}; slowest ${Math.max(...Object.values(r.ms))} ms${after ? `; ${after}` : ""}`;
      } catch (e) { entry.error = String(e.message ?? e); throw e; } finally { try { await undo?.(); } catch (e) { c.log(`  (undo: ${e.message})`); } }
    });
  };
  const personStillInFront = async (s) => { const t = (await tabsNow()).find((x) => x.id === s.person); assert(t?.active, "the person's tab lost the front of its window"); return "the person's tab is still in front"; };
  const stays = (want) => async (s) => { const w = (await winsNow()).find((x) => x.id === s.home); assert(w?.state === want, `the window is ${w?.state}, it was ${want}`); return `the window is still ${want}`; };

  await state("background tab", async () => {}, { after: personStillInFront });
  await state("tab in front", async (s) => { await worker(`chrome.tabs.update(${s.tab}, { active: true }).then(() => true)`); });
  await state("window minimized", async (s) => { await update(s.win, { state: "minimized" }); await delay(1200); }, { after: stays("minimized") });
  await state("minimized, tab in front", async (s) => { await worker(`chrome.tabs.update(${s.tab}, { active: true }).then(() => true)`); await update(s.win, { state: "minimized" }); await delay(1200); }, { after: stays("minimized") });
  await state("minimized during a call", async (s) => {
    const call = tool("browser_form_snapshot", { wait_for_selector: ".never", wait_timeout_ms: 3000 });
    await delay(800); await update(s.win, { state: "minimized" });
    const r = await call;
    assert(!r.error && /TIMEOUT/.test(r.text) && r.ms < 7000, `the call under way: ${r.ms} ms ${r.text.slice(0, 200)}`);
  });
  await state("covered by another app", async (s) => { const w = (await winsNow()).find((x) => x.id === s.win); const off = mac.cover({ left: w.left - 20, top: w.top - 20, width: w.width + 40, height: w.height + 40 }); await delay(2500); return off; }, { after: personStillInFront });
  await state("app hidden", async () => { mac.hideApp(c.browserPid()); await delay(1500); assert(mac.isHidden(c.browserPid()), "the app is not hidden"); return () => mac.unhideApp(c.browserPid()); }, { after: async () => { assert(mac.isHidden(c.browserPid()), "the app came out of hiding"); return "still hidden"; } });
  await state("fullscreen, another Space in front", async (s) => {
    await update(s.win, { state: "fullscreen" }); await delay(2000);
    mac.activate(front0); await delay(1500); // back to the Space of whoever was in front: the browser's is another one now
    return async () => { await update(s.win, { state: "normal" }); await delay(1500); mac.activate(front0); };
  }, { after: stays("fullscreen") });
  await state("hidden for longer than the browser's grace", async () => { await delay(15_000); }); // timers of a hidden page then wake once a minute (the run shortens the grace to 10 s)
  await state("the person switches tabs", async (s) => { await worker(`(async () => { await chrome.tabs.update(${s.tab}, { active: true }); await chrome.tabs.create({ windowId: ${s.win}, active: true, url: "about:blank" }); return true; })()`); });
  await state("moved to another window", async (s) => { await worker(`(async () => { const w = await chrome.windows.create({ url: "about:blank", focused: false, left: 200, top: 120, width: 600, height: 500 }); await chrome.tabs.move(${s.tab}, { windowId: w.id, index: -1 }); return true; })()`); });
  await state("torn off into a window of its own", async (s) => { await worker(`chrome.windows.create({ tabId: ${s.tab}, focused: false, left: 200, top: 120, width: 600, height: 500 }).then(() => true)`); });
  await state("moved out of the group", async (s) => { await worker(`chrome.tabs.ungroup(${s.tab}).then(() => true)`); });
  await state("group collapsed", async (s) => { await worker(`chrome.tabGroups.update(${s.group}, { collapsed: true }).then(() => true)`); }, { after: personStillInFront });
  await state("tabs dragged about", async (s) => { await worker(`(async () => { for (let i = 0; i < 3; i++) await chrome.tabs.create({ windowId: ${s.win}, index: 0, active: false, url: "about:blank" }); await chrome.tabs.move(${s.person}, { index: -1 }); return true; })()`); });
  await state("several windows, another one focused last", async () => { await worker(`(async () => { for (let i = 0; i < 2; i++) await chrome.windows.create({ url: "about:blank", focused: false, left: 100 + 40 * i, top: 100, width: 500, height: 400 }); return true; })()`); });
  await state("discarded by Memory Saver", async (s) => { await delay(900); const d = await worker(`chrome.tabs.discard(${s.tab}).then((t) => t ? t.discarded : null, (e) => String(e))`); return void c.log(`  discard said ${js(d)}; ${js((await tabsNow()).filter((t) => t.url === s.url))}`); });
  await state("frozen", async (s) => {
    const t = (await c.cdp("Target.getTargets")).result.targetInfos.find((x) => x.url === s.url);
    const { result: { sessionId } } = await c.cdp("Target.attachToTarget", { targetId: t.targetId, flatten: true });
    const f = await c.cdp("Page.setWebLifecycleState", { state: "frozen" }, sessionId);
    await c.cdp("Target.detachFromTarget", { sessionId });
    assert(!f.error, js(f.error)); await delay(500);
  });
  await state("crashed", async (s) => {
    const t = (await c.cdp("Target.getTargets")).result.targetInfos.find((x) => x.url === s.url);
    const { result: { sessionId } } = await c.cdp("Target.attachToTarget", { targetId: t.targetId, flatten: true });
    await c.cdp("Page.crash", {}, sessionId, 1500); await c.cdp("Target.detachFromTarget", { sessionId }); await delay(800);
  });

  // ---- states in which the agent's tab, or every window, is gone: what is said, and that an open works ----
  const special = async (name, fn) => { if (only && !only.includes(name)) return; await check(name, async () => { const e = { state: name }; matrix.push(e); try { const note = await fn(await fresh(), e); e.note = note; return note; } catch (x) { e.error = String(x.message ?? x); throw x; } }); };
  const openWorks = async (e) => {
    const url = c.url(`/e2e/states.html?again=${++n}`);
    const o = await tool("browser_open_tab", { url });
    assert(!o.error, () => `browser_open_tab: ${o.text}`);
    Object.assign(e, await battery(c, { url }));
    const bad = broken(e);
    assert(bad.length === 0, () => bad.map(([k, v]) => `${k}: ${v}`).join("\n"));
  };
  await special("the person closes the window the tab is in", async (s, e) => {
    await worker(`(async () => { await chrome.windows.create({ url: ${js(c.url("/page?other=1"))}, focused: false, left: 300, top: 200, width: 500, height: 400 }); await chrome.windows.remove(${s.home}); return true; })()`);
    await delay(500);
    const tree = await tool("read_tree"), read = await tool("browser_read"), fill = await tool("browser_press_key", { key: "Escape" });
    for (const r of [read, fill]) assert(r.error && /closed/.test(r.text) && /browser_open_tab/.test(r.text), () => `it does not say that the tab was closed: ${r.text.slice(0, 300)}`);
    assert(!/TextField "Full name"/.test(tree.text), () => "read_tree reads the person's own page instead: " + tree.text.slice(0, 300));
    await openWorks(e);
    return read.text.slice(0, 200);
  });
  // the browser itself takes the extension away then: all there is to do is to say so, and to work again once a window is there
  const noExtension = async (e, windowsClosed) => {
    const o = await tool("browser_open_tab", { url: c.url("/e2e/states.html?none=1") });
    assert(o.error && /window/.test(o.text) && o.ms < 25_000, () => `browser_open_tab (${o.ms} ms): ${o.text}`);
    e.told = o.text;
    await wakeExtension();
    await openWorks(e);
    return `${windowsClosed}: refused in ${o.ms} ms with "${o.text.slice(0, 400)}"; works again once a window is open`;
  };
  await special("no window open at all", async (s, e) => {
    await worker(`(async () => { for (const w of await chrome.windows.getAll()) await chrome.windows.remove(w.id); return true; })()`);
    await delay(800);
    assert(c.browserPid() !== null, "the browser quit with its last window");
    if (!(await worker("true").catch(() => false))) return noExtension(e, "no window");
    const f = mac.frontPid();
    await openWorks(e);
    assert(mac.frontPid() === f, "opening a tab took the front");
  });
  await special("only an incognito window", async (s, e) => {
    const made = await worker(`(async () => { const w = await chrome.windows.create({ incognito: true, focused: false, url: "about:blank" }).catch((e) => String(e)); for (const o of await chrome.windows.getAll()) if (!o.incognito) await chrome.windows.remove(o.id); return typeof w === "string" ? w : true; })()`);
    await delay(800);
    if (!(await worker("true").catch(() => false))) return noExtension(e, `only an incognito window (${made})`);
    await openWorks(e);
    return `incognito window: ${made}`;
  });
  await special("a page that opens a tab (target=_blank)", async (s) => {
    const t = (await tool("read_tree")).text;
    const p = await tool("press", { id: c.refOf(t, "Link", "Open child") });
    assert(!p.error, p.text);
    await until(async () => (await tabsNow()).some((x) => x.url?.includes("child=1")), 2500);
    const child = (await tabsNow()).find((x) => x.url?.includes("child=1"));
    assert(child, "no tab opened");
    const line = (await tool("browser_tabs")).text.split("\n").find((l) => l.includes("child=1")) ?? "";
    assert(/yours/.test(line), `the child is not the agent's: ${line}`);
    await personStillInFront(s);
    assert(!(await tool("browser_select_tab", { tab: child.id, show: false })).error && /blank/.test((await tool("browser_read")).text), "the child is not read");
    return `${line}; press said: ${p.text.slice(0, 160)}`;
  });
  await special("a page that opens a popup window", async (s) => {
    const t = (await tool("read_tree")).text;
    const p = await tool("press", { id: c.refOf(t, "Button", "Pop out") });
    await until(async () => (await tabsNow()).some((x) => x.url?.includes("popup=1")), 2500);
    const pop = (await tabsNow()).find((x) => x.url?.includes("popup=1"));
    if (!pop) return `the browser blocked it (a synthetic click is no gesture); press said: ${p.text.slice(0, 160)}`;
    const line = (await tool("browser_tabs")).text.split("\n").find((l) => l.includes("popup=1")) ?? "";
    assert(/yours/.test(line), `the popup is not the agent's: ${line}`);
    return line;
  });
  for (const dbg of [false, true]) {
    const w = dbg ? "debugger on" : "debugger off";
    await special(`alert in the background tab (${w})`, async (s) => {
      await c.setDebugger(dbg);
      try {
        if (dbg) await tool("browser_page_errors");
        const t = (await tool("read_tree")).text;
        const p = await tool("press", { id: c.refOf(t, "Button", "Show alert") });
        const r = await tool("browser_read");
        const said = `press (${p.ms} ms): ${p.text.slice(0, 220)} | read (${r.ms} ms): ${r.text.slice(0, 260)}`;
        assert(p.ms < 12_000 && r.ms < 12_000, said);
        if (dbg) assert(/dialog/.test(p.text + r.text), said); // without it the browser closes an alert in a background tab by itself, and nothing is held up
        if (dbg) { const d = await tool("browser_dialog"); const id = /\bd\d+\b/.exec(d.text)?.[0]; const h = await tool("browser_handle_dialog", { dialog: id, accept: true }); assert(!h.error && !(await tool("browser_read")).error, `${d.text} / ${h.text}`); }
        else { const nav = await tool("browser_open_tab", { url: c.url("/e2e/states.html?afteralert=1") }); assert(!nav.error, () => `after the alert, an open: ${nav.text}`); }
        return said;
      } finally { await c.setDebugger(withDebugger); }
    });
    await special(`beforeunload (${w})`, async () => {
      await c.setDebugger(dbg);
      try {
        const url = c.url("/e2e/states.html?unload=1");
        assert(!(await tool("browser_navigate", { url })).error, "setup navigate");
        const t = (await tool("read_tree")).text;
        await tool("browser_fill", { id: c.refOf(t, "TextField", "Full name"), text: "typed" });
        if (dbg) await tool("browser_press_key", { key: "Tab" });
        const r = await tool("browser_navigate", { url: c.url("/e2e/states.html?after=1") });
        const said = `navigate (${r.ms} ms): ${r.text.slice(0, 260)}`;
        if (dbg) {
          assert(/dialog is open/.test(r.text) && r.ms < 4000, said);
          const id = /\bd\d+\b/.exec((await tool("browser_dialog")).text)?.[0];
          const h = await tool("browser_handle_dialog", { dialog: id, accept: true });
          assert(!h.error, h.text);
          await until(async () => (await c.pages()).some((p) => p.includes("after=1")), 3000);
        }
        assert(!r.error && (await c.pages()).some((p) => p.includes("after=1")), said);
        return said;
      } finally { await c.setDebugger(withDebugger); }
    });
  }
  // ---- the browser is quit and started again ----
  // with the lease a person has: this harness runs without one (no scenario leaves a tab behind), and then nothing is kept
  await special("the browser is quit and started again", async (_s, e) => {
    c.env.DESKHAND_TAB_LEASE_SECS = "900";
    await c.killDaemon("SIGKILL"); await c.startDaemon();
    assert((await c.waitUp()) !== null, "the extension never attached to the new daemon");
    try {
      const url = c.url("/e2e/states.html?kept=1");
      assert(!(await tool("browser_open_tab", { url })).error, "setup open_tab");
      await delay(1000); // what is written to disk is written a moment later
      await c.quitBrowser();
      const during = tool("browser_tabs", {}, 60_000);
      await delay(500);
      await c.startBrowser(["--restore-last-session"]);
      const r = await during;
      assert(!r.error, () => `a call made while the browser was coming back: ${r.text.slice(0, 260)} (${r.ms} ms)`);
      assert((await c.waitUp()) !== null, "the extension never attached again");
      // the browser opens its last pages a moment after the extension starts, which looks for them again after 1.5 and 4 s
      const look = async () => (await tool("browser_tabs")).text.split("\n").find((l) => l.includes(url));
      const back = await until(async () => /yours: you opened it/.test((await look()) ?? ""), 9000);
      const again = (await look()) ?? "(the tab was not restored)";
      assert(back, `the tab is not the agent's again: ${again}`);
      const page = await tool("browser_read");
      assert(page.text.includes(url), `the agent goes on in another page: ${page.text.slice(0, 200)}`);
      await openWorks(e);
      return `the tab after the restart: ${again}; the call waited ${r.ms} ms`;
    } finally {
      c.env.DESKHAND_TAB_LEASE_SECS = "0";
      await c.killDaemon("SIGKILL"); await c.startDaemon(); await c.waitUp();
    }
  });

  writeFileSync(join(c.artifacts, "matrix.json"), JSON.stringify(matrix, null, 1));
  // nothing is left on the screen: the windows go with the browser when the run ends; the front goes back to whoever had it
  if (mac.frontPid() !== front0) mac.activate(front0);
}
