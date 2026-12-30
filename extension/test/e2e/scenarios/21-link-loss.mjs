import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { battery, broken } from "../lib/battery.mjs";
export const title = "the link to the browser is lost in every way it can be: the same agent goes on in the same tab, and nobody gets another's";
export const rows = "link loss";

/** A second agent: another `deskhand mcp` process on the same daemon. */
function agent(c) {
  const p = spawn(c.deskhand, ["mcp", "--socket", c.sock], { stdio: ["pipe", "pipe", "ignore"], env: c.env });
  let n = 0; const waiting = new Map();
  createInterface({ input: p.stdout }).on("line", (l) => { try { const m = JSON.parse(l); waiting.get(m.id)?.(m); waiting.delete(m.id); } catch {} });
  const rpc = (method, params) => new Promise((res) => { waiting.set(++n, res); p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n"); });
  const stop = () => { try { p.kill("SIGKILL"); } catch {} };
  c.cleanups.push(stop);
  return {
    stop,
    start: async () => { await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "deskhand-e2e", version: "0" } }); p.stdin.write(`{"jsonrpc":"2.0","method":"notifications/initialized"}\n`); },
    tool: async (name, args = {}) => { const r = await rpc("tools/call", { name, arguments: { app: "Chrome", ...args } }); return { text: (r.result?.content ?? []).map((x) => x.text ?? "").join("\n"), error: r.result?.isError === true || !!r.error }; },
  };
}

export async function run(c) {
  const { assert, tool, delay, refOf } = c;
  const matrix = [];
  const js = JSON.stringify;
  const name = (url) => c.inPage(url, `document.getElementById("name").value`);
  const tabLine = (text, part) => text.split("\n").find((l) => l.includes(part)) ?? "";
  // tabs are kept for the agent's return, as they are outside this suite
  c.env.DESKHAND_TAB_LEASE_SECS = "900";
  await c.killDaemon("SIGKILL"); await c.startDaemon();
  assert((await c.waitUp()) !== null, "setup: the extension never attached");

  // an extension loaded from a folder comes back after a reload only in a profile with developer mode on, which is how a person has it
  {
    const { result: { targetId } } = await c.cdp("Target.createTarget", { url: "chrome://extensions" });
    const { result: { sessionId } } = await c.cdp("Target.attachToTarget", { targetId, flatten: true });
    await delay(1000);
    await c.cdp("Runtime.evaluate", { expression: "chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true })", awaitPromise: true }, sessionId);
    await c.cdp("Target.closeTarget", { targetId });
  }

  let n = 0;
  /**
   * One way to lose the link. A form is half filled, `lose` happens, and the very next call is a page call of the same agent: it must be
   * served (it may wait), in the same tab, with what was typed still there; then every tool works.
   */
  const lost = async (state, lose, { write = null, most = 25_000 } = {}) => {
    await c.check(state, async () => {
      const entry = { state }; matrix.push(entry);
      try {
        const url = c.url(`/e2e/states.html?lost=${++n}`);
        const o = await tool("browser_open_tab", { url });
        assert(!o.error, o.text);
        await c.ready(url);
        const typed = `half ${n}`;
        const tree = (await tool("read_tree")).text;
        const f = await tool("browser_fill", { id: refOf(tree, "TextField", "Full name"), text: typed });
        assert(!f.error, f.text);
        const undo = await lose(url);
        const w = write && await tool(write.tool, write.args(tree), 60_000);
        if (w) { entry.first = w.error ? w.text.slice(0, 300) : "ok"; entry.first_ms = w.ms; assert(!w.error, () => `${write.tool} (${w.ms} ms): ${w.text.slice(0, 400)}`); assert((await c.inPage(url, write.holds)) === write.want, "the page does not hold it"); }
        const r = await tool("browser_form_snapshot", {}, 60_000);
        if (w) { r.ms = w.ms; } else {
        entry.first = r.error ? r.text.slice(0, 300) : "ok"; entry.first_ms = r.ms; }
        await undo?.();
        assert(!r.error, () => `the first call afterwards (${r.ms} ms): ${r.text.slice(0, 400)}`);
        assert(r.ms < most, `the first call took ${r.ms} ms`);
        assert(r.text.includes(typed), () => `it is not the page that was being filled: ${r.text.slice(0, 300)}`);
        assert((await name(url)) === typed, "what was typed is gone from the page");
        const b = await battery(c, { url });
        entry.row = b.row;
        const bad = broken(b);
        assert(bad.length === 0, () => bad.map(([k, v]) => `${k}: ${v}`).join("\n"));
        return `first call answered after ${r.ms} ms`;
      } catch (e) { entry.error = String(e.message ?? e); throw e; } finally {
        // on to the next with the link up and none of this one's tabs open
        await c.waitUp();
        for (const l of (await tool("browser_tabs")).text.split("\n")) { const m = /^tab (\d+) .*\[yours/.exec(l); if (m) await tool("browser_close_tab", { tab: Number(m[1]) }); }
      }
    });
  };

  const killHost = () => { const p = c.hostPids(); assert(p.length > 0, "no native host"); for (const x of p) process.kill(x, "SIGKILL"); };
  await lost("the native host is killed", async () => { killHost(); });
  await lost("the native host is killed, and the next call is a tab list", async () => { killHost(); const r = await tool("browser_tabs"); assert(!r.error, `browser_tabs: ${r.text.slice(0, 300)}`); });
  const select = { tool: "browser_select_option", args: (t) => ({ id: /(e\d+)\s+PopUpButton\s+"Color/.exec(t)[1], option: "Green" }), holds: `document.getElementById("color").value`, want: "g" };
  const press = { tool: "press", args: (t) => ({ id: refOf(t, "Button", "Count up") }), holds: `document.getElementById("n").textContent`, want: "1" };
  await lost("the native host is killed, and the next call chooses an option", async () => { killHost(); }, { write: select });
  await lost("the native host is killed, and the next call presses a button (once)", async () => { killHost(); }, { write: press });
  await lost("the native host is killed five times in a row", async () => { for (let i = 0; i < 5; i++) { killHost(); await c.waitUp(); } killHost(); });
  await lost("the daemon is killed and started again mid-form", async () => { await c.killDaemon("SIGKILL"); await c.startDaemon(); });
  // what an id stands for is what was last read, and the new session has read nothing
  await c.check("the daemon is killed and started again: a press by an id read before that is refused with nothing done, and one by a fresh read works", async () => {
    const url = c.url("/e2e/states.html?lost=press");
    assert(!(await tool("browser_open_tab", { url })).error, "setup"); await c.ready(url);
    const args = press.args((await tool("read_tree")).text);
    await c.killDaemon("SIGKILL"); await c.startDaemon();
    const r = await tool(press.tool, args);
    matrix.push({ state: "the daemon is killed and started again, next call a press by an old id", first: r.text.slice(0, 300), first_ms: r.ms });
    assert(r.error && /read(_tree| the page) again/.test(r.text) && (await c.inPage(url, press.holds)) === "0", r.text);
    const again = await tool(press.tool, press.args((await tool("read_tree")).text));
    assert(!again.error && (await c.inPage(url, press.holds)) === "1", again.text);
  });
  // browser_select_option reads the page itself and looks for the control by what it is, so an old id may work; but not for what is at its old place now
  await c.check("the daemon is killed and started again, and the page has changed: a choice by an id read before goes to that control, not to the one now in its place", async () => {
    const url = c.url("/e2e/states.html?lost=id");
    assert(!(await tool("browser_open_tab", { url })).error, "setup"); await c.ready(url);
    const args = select.args((await tool("read_tree")).text);
    await c.inPage(url, `(() => { const l = document.getElementById("color").closest("label"), o = l.cloneNode(true); o.firstChild.data = "Shade "; o.querySelector("select").id = "other"; l.before(o); return 1; })()`);
    await c.killDaemon("SIGKILL"); await c.startDaemon();
    const r = await tool(select.tool, args);
    matrix.push({ state: "the daemon is killed and started again, the page changed, next call a choice by an old id", first: r.text.slice(0, 300), first_ms: r.ms });
    const [color, other] = [await c.inPage(url, select.holds), await c.inPage(url, `document.getElementById("other").value`)];
    assert(!r.error && color === "g" && other === "", `${r.text} (Color ${js(color)}, Shade ${js(other)})`);
  });
  await lost("the daemon is killed and is away for 20 s", async () => { await c.killDaemon("SIGKILL"); await delay(20_000); await c.startDaemon(); });
  await lost("the daemon ends in order (SIGTERM) and is started again", async () => { await c.killDaemon("SIGTERM"); await c.startDaemon(); });
  await lost("the browser stops the extension's service worker", async (url) => {
    const t = (await c.cdp("Target.getTargets")).result.targetInfos.find((x) => x.url === url);
    const { result: { sessionId } } = await c.cdp("Target.attachToTarget", { targetId: t.targetId, flatten: true });
    await c.cdp("ServiceWorker.enable", {}, sessionId);
    const r = await c.cdp("ServiceWorker.stopAllWorkers", {}, sessionId);
    await c.cdp("Target.detachFromTarget", { sessionId });
    assert(!r.error, js(r.error));
  }, { most: 40_000 });
  await lost("the extension is reloaded (as an update does)", async () => { await c.worker("setTimeout(() => chrome.runtime.reload(), 50), true"); await delay(400); });
  if (process.platform !== "win32") await lost("everything stands still for 50 s, then goes on (the machine slept)", async () => {
    // the browser, its host and the daemon are stopped together, as sleep does
    const tree = (pid) => { const kids = spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map(Number); return [pid, ...kids.flatMap(tree)]; };
    const all = [...new Set([...tree(c.browserPid()), ...c.hostPids(), c.daemon.pid])];
    for (const p of all) try { process.kill(p, "SIGSTOP"); } catch {}
    try { await delay(50_000); } finally { for (const p of all) try { process.kill(p, "SIGCONT"); } catch {} }
  });

  // one agent has the browser at a time, for as long as its lease lasts after its last action (30 s): the other waits its turn
  const turn = (call) => async (name, args) => { for (let i = 0; ; i++) { const r = await call(name, args); if (!r.error || !/locked/.test(r.text) || i > 45) return r; await delay(1000); } };
  await c.check("two agents at once: after the daemon was killed each goes on in its own tab, and cannot see the other's as its own or take it", async () => {
    const entry = { state: "two agents, the daemon killed" }; matrix.push(entry);
    const b = agent(c);
    try {
      await b.start();
      const url = { a: c.url("/e2e/states.html?of=a"), b: c.url("/e2e/states.html?of=b") }, call = { a: turn(tool), b: turn(b.tool) }, typed = { a: "from a", b: "from b" };
      for (const w of ["a", "b"]) {
        const o = await call[w]("browser_open_tab", { url: url[w] }); assert(!o.error, `${w}: ${o.text}`);
        await c.ready(url[w]);
        const f = await call[w]("browser_fill", { id: refOf((await call[w]("read_tree")).text, "TextField", "Full name"), text: typed[w] }); assert(!f.error, `${w}: ${f.text}`);
      }
      await c.killDaemon("SIGKILL"); await c.startDaemon();
      // b first: it was a's tab that was opened first
      const list = { b: (await call.b("browser_tabs")).text, a: (await call.a("browser_tabs")).text };
      for (const [w, other] of [["b", "a"], ["a", "b"]]) {
        assert(/yours/.test(tabLine(list[w], `of=${w}`)), `${w} was not given its tab back: ${list[w]}`);
        assert(!/yours|kept from/.test(tabLine(list[w], `of=${other}`)), `${w} is offered the other's tab: ${list[w]}`);
        const id = Number(/^tab (\d+)/.exec(tabLine(list[w], `of=${other}`))[1]);
        for (const [t, args] of [["browser_select_tab", { tab: id, show: false }], ["browser_close_tab", { tab: id }]]) { const r = await call[w](t, args); assert(r.error && /not_found/.test(r.text), `${w}: ${t} on the other's tab: ${r.text}`); }
      }
      for (const w of ["a", "b"]) {
        const r = await call[w]("browser_form_snapshot");
        assert(!r.error && r.text.includes(typed[w]) && !r.text.includes(typed[w === "a" ? "b" : "a"]), `${w} reads: ${r.text.slice(0, 300)}`);
        assert((await name(url[w])) === typed[w], `${w}'s text is gone`);
      }
      entry.first = "ok";
      return `b sees: ${tabLine(list.b, "of=a")}`;
    } catch (e) { entry.error = String(e.message ?? e); throw e; } finally { b.stop(); }
  });
  await c.check("an agent whose process is new is given nothing: the tab of the one before is listed as kept, and taken over only by choosing it", async () => {
    const url = c.url("/e2e/states.html?of=old");
    assert(!(await tool("browser_open_tab", { url })).error, "setup");
    c.stopMcp(); await c.startMcp(); await delay(800);
    const line = tabLine((await tool("browser_tabs")).text, "of=old");
    assert(/kept from an earlier session/.test(line) && !/yours/.test(line), line || "not listed");
    const id = Number(/^tab (\d+)/.exec(line)[1]);
    assert((await tool("browser_navigate", { url: c.url("/page"), tab: id })).error, "it could be navigated without being taken over");
    assert(!(await tool("browser_select_tab", { tab: id, show: false })).error && /States/.test((await tool("browser_read")).text), "it cannot be taken over");
    await tool("browser_close_tab", { tab: id });
    return line;
  });
  await c.check("neither what an agent calls itself by nor its hash is in the audit log or in what the daemon says", async () => {
    const owners = await c.worker(`chrome.storage.session.get("ownedTabs").then((s) => JSON.stringify([s.ownedTabs?.owners, s.ownedTabs?.last]))`);
    const hashes = [...new Set(owners.match(/[0-9a-f]{64}/g) ?? [])];
    assert(hashes.length > 0, `the extension keeps no owner: ${owners}`);
    for (const h of hashes) assert(!c.audit().includes(h) && !c.daemonErr.includes(h), "an owner's hash was written down");
    assert(!/client_token/.test(c.audit() + c.daemonErr), "the token's field was written down");
    return `${hashes.length} owners known to the extension`;
  });

  writeFileSync(join(c.artifacts, "link-loss.json"), js(matrix, null, 1));
  // back to the suite's default: tabs go with their session
  c.env.DESKHAND_TAB_LEASE_SECS = "0";
  await c.killDaemon("SIGKILL"); await c.startDaemon();
  await c.waitUp();
}
