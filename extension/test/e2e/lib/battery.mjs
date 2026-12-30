// The tools an agent works a page with, called one after another on the fixture /e2e/states.html, for the window-state and link-loss
// matrices: every one of them must answer, and the page must hold what was done. Returns one row: { tool: "ok" | "told" | what went wrong, ms }.
// "told": it cannot be done in this state (the browser draws nothing), and the answer says that and what to do. Not a failure, and not an "ok".
const oneLine = (s) => String(s).replace(/\s+/g, " ").slice(0, 260);
let seq = 0;
const TOLD = "told";

export async function battery(c, { url, skip = [], open = true } = {}) {
  const row = {}, ms = {};
  const page = (e) => c.inPage(url, e);
  const step = async (name, fn) => {
    if (skip.includes(name)) { row[name] = "-"; return; }
    const t = Date.now();
    try { row[name] = (await fn()) === TOLD ? TOLD : "ok"; } catch (e) { row[name] = oneLine(e.message ?? e); }
    ms[name] = Date.now() - t;
  };
  const good = (r) => { if (r.error) throw new Error(r.text); return r; };
  const holds = async (e, want) => { const v = await page(e); if (v !== want) throw new Error(`the page holds ${JSON.stringify(v)}, not ${JSON.stringify(want)}`); };
  const drawn = (r, what) => { if (/readiness:.*met/.test(r.text)) return; if (/TIMEOUT.*in the background/s.test(r.text)) return TOLD; throw new Error(what); };
  const token = `v${++seq}`;
  let tree = "";
  await step("read", async () => { const r = good(await c.tool("browser_read")); if (!/States/.test(r.text)) throw new Error("not the page: " + r.text); });
  await step("read_tree", async () => { tree = good(await c.tool("read_tree")).text; if (!/TextField "Full name"/.test(tree)) throw new Error("not the page: " + tree); });
  await step("fill", async () => { good(await c.tool("browser_fill", { id: c.refOf(tree, "TextField", "Full name"), text: token })); await holds(`document.getElementById("name").value`, token); });
  await step("select_option", async () => { good(await c.tool("browser_select_option", { id: tree.split("\n").map((l) => /^\s*(e\d+)\s+PopUpButton\s+"Color/.exec(l)).find(Boolean)?.[1], option: "Green" })); await holds(`document.getElementById("color").value`, "g"); });
  await step("press", async () => { const n = Number(await page(`document.getElementById("n").textContent`)); good(await c.tool("press", { id: c.refOf(tree, "Button", "Count up") })); await holds(`document.getElementById("n").textContent`, String(n + 1)); });
  await step("press_key", async () => { good(await c.tool("browser_press_key", { key: "Escape" })); await holds(`document.getElementById("key").textContent`, "Escape"); });
  await step("form_snapshot", async () => { const r = good(await c.tool("browser_form_snapshot")); if (!r.text.includes(token)) throw new Error("the value is not in it: " + r.text); });
  await step("wait_selector", async () => { const r = good(await c.tool("browser_form_snapshot", { wait_for_selector: ".late", wait_timeout_ms: 5000 })); if (!/readiness:.*met/.test(r.text)) throw new Error(r.text.slice(0, 300)); });
  await step("wait_timeout", async () => { const r = good(await c.tool("browser_form_snapshot", { wait_for_selector: ".never", wait_timeout_ms: 2500 })); if (!/TIMEOUT/.test(r.text)) throw new Error(r.text.slice(0, 300)); if (r.ms > 6500) throw new Error(`a wait of 2.5 s took ${r.ms} ms`); });
  await step("screenshot", async () => { const r = await c.tool("browser_screenshot"); if (r.error && /no picture was taken: the browser is not drawing/.test(r.text)) return TOLD; good(r); if (!r.raw.result?.content?.some((x) => x.type === "image")) throw new Error("no picture: " + r.text); });
  await step("navigate", async () => {
    url = c.url(`/e2e/states.html?nav=${token}`);
    good(await c.tool("browser_navigate", { url }));
    const r = good(await c.tool("browser_read"));
    if (!/States/.test(r.text)) throw new Error("not the page: " + r.text);
  });
  await step("frame-drawn", async () => { const r = good(await c.tool("browser_form_snapshot", { wait_for_selector: ".raf", wait_timeout_ms: 3000 })); return drawn(r, "what the page draws in a frame never came"); });
  await step("lazy", async () => { const r = good(await c.tool("browser_form_snapshot", { wait_for_selector: ".lazy", wait_timeout_ms: 3000 })); return drawn(r, "what the page draws when seen never came"); });
  if (open) await step("open_tab", async () => {
    const r = good(await c.tool("browser_open_tab", { url: c.url(`/e2e/states.html?second=${token}`) }));
    const t = /tab[ _]?(?:id )?(\d+)/i.exec(r.text)?.[1];
    if (!/States/.test(good(await c.tool("browser_read")).text)) throw new Error("the new tab is not read");
    good(await c.tool("browser_close_tab", { tab: Number(t) }));
  });
  return { row, ms, url };
}

/** The steps of a row that did not work (`expected`: ones known not to, by name). */
export const broken = (r, expected = []) => Object.entries(r.row).filter(([k, v]) => v !== "ok" && v !== "-" && v !== TOLD && !expected.includes(k));
