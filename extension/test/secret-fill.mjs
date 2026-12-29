// Typing a stored secret into a web password field (`secret` command of content.js), in a real headless Chromium (DevTools protocol, no
// npm packages). Pages are served by request interception, so the checks run on real https addresses with no network: the page agent
// must judge the page's own location (https, default port, a host the sites name), the focused field (a visible, writable password
// input in the tab's own document) and the value (the answer says only whether the page kept it).
//   node extension/test/secret-fill.mjs                          -> exit 0 pass, 1 fail, 77 skipped (no Chromium/Node support)
import { spawn } from "node:child_process";
import { readFileSync, existsSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const SKIP = 77;

function findChromium() {
  if (process.env.DESKHAND_CHROMIUM && existsSync(process.env.DESKHAND_CHROMIUM)) return process.env.DESKHAND_CHROMIUM;
  const root = join(homedir(), "Library/Caches/ms-playwright");
  if (!existsSync(root)) return null;
  for (const d of readdirSync(root).filter((d) => d.startsWith("chromium_headless_shell"))) {
    for (const sub of readdirSync(join(root, d))) {
      const p = join(root, d, sub, "chrome-headless-shell");
      if (existsSync(p)) return p;
    }
  }
  return null;
}

const bin = findChromium();
if (!bin || typeof WebSocket === "undefined") {
  console.log("skipped: needs Node with a global WebSocket and a Chromium (set DESKHAND_CHROMIUM)");
  process.exit(SKIP);
}

const profile = mkdtempSync(join(tmpdir(), "dh-chromium-"));
const child = spawn(bin, ["--headless", "--no-sandbox", "--disable-gpu", "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable", "--window-size=1280,1024", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
const cleanup = () => { child.kill(); try { rmSync(profile, { recursive: true, force: true }); } catch {} };
process.on("exit", cleanup);

const wsUrl = await new Promise((res, rej) => {
  let buf = "";
  const t = setTimeout(() => rej(new Error("chromium did not start")), 15000);
  child.stderr.on("data", (d) => {
    buf += d;
    const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
    if (m) { clearTimeout(t); res(m[1]); }
  });
});

const ws = new WebSocket(wsUrl);
await new Promise((r) => (ws.onopen = r));
let n = 0; const waiting = new Map();
const events = [];
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); } else if (d.method) events.forEach((f) => f(d)); };
const cdp = (method, params = {}, sessionId) => new Promise((res) => { const id = ++n; waiting.set(id, res); ws.send(JSON.stringify({ id, method, params, sessionId })); });


const PAGE = `<!doctype html><title>Create account</title>
<input id="pw" type="password" aria-label="Password">
<input id="tx" type="text" aria-label="Email">
<input id="ro" type="password" readonly aria-label="Locked password">
<input id="hid" type="password" style="display:none" aria-label="Hidden password">
<input id="eat" type="password" aria-label="Eaten password">
<iframe id="fr" srcdoc="<input id='fpw' type='password' aria-label='Framed password'>"></iframe>
<script>window.seen = []; for (const id of ["pw", "eat"]) { const e = document.getElementById(id); e.addEventListener("input", (ev) => { window.seen.push(id + ":input:" + (ev.data === null ? "null" : "data")); if (id === "eat") e.value = ""; }); e.addEventListener("change", () => window.seen.push(id + ":change")); }</script>`;
events.push(async (d) => {
  if (d.method !== "Fetch.requestPaused") return;
  const body = Buffer.from(PAGE).toString("base64");
  await cdp("Fetch.fulfillRequest", { requestId: d.params.requestId, responseCode: 200, responseHeaders: [{ name: "Content-Type", value: "text/html" }], body }, d.sessionId);
});
const { result: { targetId } } = await cdp("Target.createTarget", { url: "about:blank" });
const { result: { sessionId } } = await cdp("Target.attachToTarget", { targetId, flatten: true });
await cdp("Runtime.enable", {}, sessionId);
await cdp("Page.enable", {}, sessionId);
await cdp("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, sessionId);

const evaluate = async (expression) => {
  const r = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails));
  return r.result.result.value;
};
const contentPath = resolve(here, "../content.js");
// each page gets its own copy of the page agent, as the extension injects it
async function visit(url) {
  await cdp("Page.navigate", { url }, sessionId);
  for (let i = 0; i < 100 && !(await evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === "complete" && !!document.getElementById("pw") && document.getElementById("fr").contentDocument?.readyState === "complete"`).catch(() => false)); i++) await new Promise((r) => setTimeout(r, 50));
  await evaluate(`(globalThis.chrome ??= {}).runtime = { sendMessage: () => {} }; true`);
  await evaluate(readFileSync(contentPath, "utf8"));
}
const run = (cmd) => evaluate(`Promise.resolve(__deskhand.run(${JSON.stringify(cmd)})).then(JSON.stringify)`).then(JSON.parse);
const focus = (id) => evaluate(`document.getElementById(${JSON.stringify(id)}).focus(); true`);
const val = (id) => evaluate(`document.getElementById(${JSON.stringify(id)}).value`);
const B = (x) => JSON.stringify(x);
const SECRET = "Correct-Horse-9!";
const fill = (sites, text = SECRET) => run({ cmd: "secret", text, sites });
let failed = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : "  " + extra}`); if (!ok) failed++; };
const clean = async () => evaluate(`for (const id of ["pw","tx","ro","eat"]) document.getElementById(id).value = ""; window.seen.length = 0; document.activeElement?.blur(); true`);

const HOME = "https://hpe.wd5.myworkdayjobs.com/en-US/jobs/apply";
await visit(HOME);

// ---- where the secret goes: the page's own address ----
await clean(); await focus("pw");
let r = await fill(["*.myworkdayjobs.com"]);
check("a focused password field on a host the wildcard names takes it, and the page kept it", r.ok?.kept === true && (await val("pw")) === SECRET, B(r));
check("the answer never holds the value", !B(r).includes(SECRET) && B(r) === '{"ok":{"kept":true}}', B(r));
check("the page heard an edit it can validate (input, change), with no data in the event", (await evaluate(`window.seen.join()`)) === "pw:input:null,pw:change", await evaluate(`window.seen.join()`));
const form = await run({ cmd: "form" }); const snap = await run({ cmd: "snapshot" });
check("and no read of the page returns what the field holds", !B(form).includes(SECRET) && !B(snap).includes(SECRET), "leaked");
await clean(); await focus("pw");
r = await fill(["hpe.wd5.myworkdayjobs.com"]);
check("an exact host takes it", r.ok?.kept === true, B(r));
for (const [sites, why] of [[["myworkdayjobs.com"], "the bare domain is not a host under it"], [["*.example.com"], "another domain"], [["hpe.wd1.myworkdayjobs.com"], "another host of the same domain"], [["*.wd5.myworkdayjobs.com.evil.example"], "a lookalike"]]) {
  await clean(); await focus("pw");
  r = await fill(sites);
  check(`refused: ${why}`, r.err === "permission_denied" && (await val("pw")) === "", B(r));
}
for (const [sites, why] of [[[], "no site"], [["*"], "a bare wildcard"], [["*.github.io"], "a wildcard over a hosting domain"], [["*.co.uk"], "a wildcard over a country's second level"], [["*.com"], "a top-level wildcard"], [["1.2.3.4"], "an address"], [["https://hpe.wd5.myworkdayjobs.com"], "an address with a scheme"], [["Hpe.wd5.myworkdayjobs.com"], "upper case"], ["not a list", "not a list"]]) {
  await clean(); await focus("pw");
  r = await fill(sites);
  check(`invalid sites are refused: ${why}`, r.err === "invalid_input" && (await val("pw")) === "", B(r));
}
await focus("pw");
check("an empty value and an overlong one are refused", (await fill(["*.myworkdayjobs.com"], "")).err === "invalid_input" && (await fill(["*.myworkdayjobs.com"], "x".repeat(1001))).err === "invalid_input" && (await val("pw")) === "");

// ---- which field: a visible, writable password input of the page's own document, with focus ----
for (const [id, why] of [["tx", "a text box"], ["ro", "a read-only password"], ["hid", "a password the page hides"]]) {
  await clean();
  if (id === "hid") await evaluate(`document.getElementById("hid").style.display = "block"; document.getElementById("hid").focus(); document.getElementById("hid").style.display = "none"; true`);
  else await focus(id);
  r = await fill(["*.myworkdayjobs.com"]);
  // a field hidden after it took focus loses the focus on the next frame: either refusal (nothing typed) is the right answer
  check(`refused: ${why}`, (r.err === "unsupported" || (id === "hid" && r.err === "not_found")) && (await val(id)) === "", B(r));
}
await clean();
r = await fill(["*.myworkdayjobs.com"]);
check("refused: nothing has focus", r.err === "not_found", B(r));
await evaluate(`document.getElementById("fr").contentDocument.getElementById("fpw").focus(); true`);
r = await fill(["*.myworkdayjobs.com"]);
check("refused: focus is in a frame (the tab's own document only)", (r.err === "not_found" || r.err === "unsupported") && (await evaluate(`document.getElementById("fr").contentDocument.getElementById("fpw").value`)) === "", B(r));
// ---- a picture shows what the page shows: a filled password field turned into a plain text box is "shown" ----
await visit(HOME);
check("before anything is filled nothing is shown", (await run({ cmd: "secret_shown" })).ok?.shown === false);
await clean(); await focus("pw");
await fill(["*.myworkdayjobs.com"]);
check("a filled password field that is still a password field shows nothing", (await run({ cmd: "secret_shown" })).ok?.shown === false);
await evaluate(`document.getElementById("pw").type = "text"; true`);
r = await run({ cmd: "secret_shown" });
check("turned into a text box (a \"show password\" control) it is shown", r.ok?.shown === true && !B(r).includes(SECRET), B(r));
await evaluate(`document.getElementById("pw").type = "password"; true`);
check("and hidden again it is not", (await run({ cmd: "secret_shown" })).ok?.shown === false);
await evaluate(`document.getElementById("pw").style.webkitTextSecurity = "none"; true`);
check("a page cannot unmask a password field by style in Chrome (its own rule wins), so it is not shown", (await run({ cmd: "secret_shown" })).ok?.shown === false && (await evaluate(`getComputedStyle(document.getElementById("pw")).webkitTextSecurity`)) === "disc");
await evaluate(`document.getElementById("pw").style.webkitTextSecurity = ""; true`);
await evaluate(`document.getElementById("pw").type = "text"; document.getElementById("pw").value = ""; true`);
check("an emptied field shows nothing", (await run({ cmd: "secret_shown" })).ok?.shown === false);
// more filled fields than the list holds: nothing is forgotten, so a picture is refused from then on (never an eviction of a live field)
await visit(HOME);
await evaluate(`for (let i = 0; i < 52; i++) { const e = document.createElement("input"); e.type = "password"; e.id = "many" + i; document.body.appendChild(e); } true`);
for (let i = 0; i < 52; i++) { await focus("many" + i); await fill(["*.myworkdayjobs.com"]); }
check("52 filled fields: a picture is refused, not a field forgotten", (await run({ cmd: "secret_shown" })).ok?.shown === true);
await evaluate(`document.getElementById("pw").type = "password"; true`);
await clean(); await focus("eat");
r = await fill(["*.myworkdayjobs.com"]);
check("a page that wipes what was typed has not taken it, and the answer says so", r.ok?.kept === false, B(r));

// ---- the page agent judges the address itself ----
for (const [url, why] of [["http://hpe.wd5.myworkdayjobs.com/x", "http, not https"], ["https://hpe.wd5.myworkdayjobs.com:8443/x", "a port that is not the default"], ["https://evil.example/hpe.wd5.myworkdayjobs.com", "the name in the path"], ["https://hpe.wd5.myworkdayjobs.com.evil.example/", "a lookalike host"]]) {
  await visit(url);
  // the page really is at that address (a browser that upgrades http to https would make this check pass for the wrong reason)
  const landed = await evaluate("location.href");
  await clean(); await focus("pw");
  r = await fill(["*.myworkdayjobs.com", "hpe.wd5.myworkdayjobs.com"]);
  check(`refused on ${why}`, landed === url && r.err === "permission_denied" && (await val("pw")) === "", `${url} landed on ${landed} ${B(r)}`);
}

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
