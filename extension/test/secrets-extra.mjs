// Secret handling and write read-back of the page agent (content.js), in a real headless Chromium (DevTools protocol, no npm
// packages). The fixture (secrets-extra.html) holds: fields a synthetic key press must not go into (a code, a masked field, a
// password, a closed shadow root), custom card-expiry dropdowns, a hidden input with a role, fields the page turns into secrets
// while they are written (append, type, select), a select whose handler detaches the chosen option, editors in and out of an
// open shadow root, a number field given text, and fields locked only by aria-disabled or aria-readonly.
//   node extension/test/secrets-extra.mjs                          -> exit 0 pass, 1 fail, 77 skipped (no Chromium/Node support)
//   DESKHAND_CONTENT=/path/to/older/content.js node extension/test/secrets-extra.mjs   -> the same checks against another copy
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
const child = spawn(bin, ["--headless", "--no-sandbox", "--disable-gpu", "--window-size=1280,1024", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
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
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); } };
const cdp = (method, params = {}, sessionId) => new Promise((res) => { const id = ++n; waiting.set(id, res); ws.send(JSON.stringify({ id, method, params, sessionId })); });

const { result: { targetId } } = await cdp("Target.createTarget", { url: pathToFileURL(join(here, "secrets-extra.html")).href });
const { result: { sessionId } } = await cdp("Target.attachToTarget", { targetId, flatten: true });
await cdp("Runtime.enable", {}, sessionId);
await new Promise((r) => setTimeout(r, 300));

const evaluate = async (expression) => {
  const r = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails));
  return r.result.result.value;
};
await evaluate(`(globalThis.chrome ??= {}).runtime = { sendMessage: () => {} }; true`);
const contentPath = process.env.DESKHAND_CONTENT ? resolve(process.env.DESKHAND_CONTENT) : resolve(here, "../content.js");
await evaluate(readFileSync(contentPath, "utf8"));

const run = (cmd) => evaluate(`Promise.resolve(__deskhand.run(${JSON.stringify(cmd)})).then(JSON.stringify)`).then(JSON.parse);
const all = (x) => [x, ...(x.children ?? []).flatMap(all)];
const snap = async () => all((await run({ cmd: "snapshot" })).ok);
const idOf = async (title) => (await snap()).find((x) => x.title === title)?.id;
const fields = async () => (await run({ cmd: "form" })).ok.fields;
const fieldOf = async (name) => (await fields()).find((f) => f.name === name);
const focus = (id) => evaluate(`document.getElementById(${JSON.stringify(id)}).focus(); true`);
const val = (id) => evaluate(`document.getElementById(${JSON.stringify(id)}).value`);
const set = async (title, value) => run({ cmd: "set", el: await idOf(title), value });
const append = async (title, text) => run({ cmd: "append", el: await idOf(title), text });
const B = (x) => JSON.stringify(x);
const noPlain = (r, ...words) => words.every((w) => !B(r).includes(w));

let failed = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : "  " + extra}`); if (!ok) failed++; };

// ---- #72.1: a synthetic key press and secrets ----
const TEXT = { key: "a", code: "KeyA", key_code: 65 };
const TAB = { key: "ArrowLeft", code: "ArrowLeft", key_code: 37 };
await evaluate(`window.keys.length = 0`);
for (const [id, why] of [["otp", "a field labelled as a verification code"], ["mask", "a field masked with CSS"], ["pw", "a password field"]]) {
  await focus(id);
  const r = await run({ cmd: "key", key: TEXT, text_key: true });
  check(`a character key is refused for ${why}`, r.err === "unsupported", B(r));
}
check("and none of those key presses reached the page", (await evaluate(`window.keys.length`)) === 0, B(await evaluate(`window.keys`)));
await focus("otp");
const nt = await run({ cmd: "key", key: TAB, text_key: false });
check("a key that types nothing may still go to a code field, but its name is not told", nt.ok && !B(nt).includes("Verification") && nt.ok.target === "AXTextField", B(nt));
await focus("mask");
const nm = await run({ cmd: "key", key: TAB, text_key: false });
check("nor the name of a masked field", nm.ok && !B(nm).includes("Scratch") , B(nm));
await evaluate(`window.focusClosed(); true`);
check("focus in a closed shadow root is on its host", (await evaluate(`document.activeElement.id`)) === "closedhost");
const rc = await run({ cmd: "key", key: TEXT, text_key: true });
check("a character key is refused where focus is inside a closed shadow root", rc.err === "unsupported", B(rc));
const rc2 = await run({ cmd: "key", key: TAB, text_key: false });
check("and the host's name is not told for a key that types nothing", rc2.ok && !B(rc2).includes("Card entry"), B(rc2));
check("no key reached the closed root", !(await evaluate(`window.keys.includes("closed:keydown")`)));
await focus("plain");
const rp = await run({ cmd: "key", key: TEXT, text_key: true });
check("an ordinary field still takes a key, and says what it is", rp.ok?.target === "AXTextField Search" && (await evaluate(`window.keys.includes("plain:keydown")`)), B(rp));

// ---- #72.2: card expiry in controls the page built ----
for (const [title, label] of [["Expiration date", "button combobox"], ["MM/YY", "div combobox"], ["Month", "a month beside a card number"]]) {
  const id = await idOf(title);
  const d = (await run({ cmd: "dropdown", el: id, wait_ms: 0, done: false })).ok;
  check(`${label} (${title}) is a secret dropdown: nothing of it is read`, d?.secret === true && d.value === undefined && d.options === undefined && noPlain(d, "04 / 28", "11 / 29", "09"), B(d));
  const dd = (await run({ cmd: "dropdown", el: id, wait_ms: 0, done: true })).ok;
  check(`${label}: not even the read-back after a choice`, dd?.secret === true && dd.value === undefined, B(dd));
  const f = await fieldOf(title);
  check(`${label}: the form lists it as a secret, unfilled`, f?.secret === true && f.unsupported?.startsWith("secret") && f.value === undefined && noPlain(f, "04 / 28", "11 / 29"), B(f));
}
const cdrop = (await run({ cmd: "dropdown", el: await idOf("Country"), wait_ms: 0, done: false })).ok;
check("an ordinary dropdown is still read", cdrop?.kind === "custom" && cdrop.secret === undefined && cdrop.value === "Norway", B(cdrop));

// ---- #72.3: a hidden input with a role (does not reproduce; guards only) ----
const tree = await snap();
const hidNode = tree.find((x) => x.title === "Session token");
check("a hidden input with a role is not given a value in the outline", !hidNode || hidNode.value === undefined, B(hidNode));
const hf = await fieldOf("Session token");
check("nor in the form list", !hf || (hf.value === undefined && noPlain(hf, "s3cret")), B(hf));
check("the page says nothing of it anywhere in the outline", !B(tree).includes("s3cret"));
const hs = await set("Session token", "x").catch(() => null);
check("and it cannot be filled", !hs?.ok && (await val("hid")) === "s3cret-hidden-value", B(hs));
// #72 point 3 does not reproduce: the browser's own style hides a hidden input with `!important`, so a page's `display: block` does
// not put it in the outline (and neither the outline nor the form list is built from anything else). These checks pin that down.
check("a page's own display:block does not put a hidden input with a role in the outline or the form list", !tree.some((x) => x.title === "Shown token") && !(await fieldOf("Shown token")) && !(await evaluate(`getComputedStyle(document.getElementById("hid2")).display === "block"`)));

// ---- #72.4: a field that becomes a secret while it is written ----
const ap1 = await append("Nickname", "ZZ");
check("append: a field the page turns into a password in its input handler is not read back", ap1.ok?.secret === true && ap1.ok.before === undefined && ap1.ok.after === undefined && noPlain(ap1, "start-"), B(ap1));
const ap2 = await append("Handle", "ZZ");
check("append: a field the page masks a moment later is not read back (it waits for the page, as set does)", ap2.ok?.secret === true && ap2.ok.after === undefined && noPlain(ap2, "start-"), B(ap2));
await focus("ty1");
const ty1 = await run({ cmd: "type", text: "ZZ" });
check("type: a field the page turns into a password in its input handler is not read back", ty1.ok?.secret === true && ty1.ok.after === undefined && noPlain(ty1, "start-"), B(ty1));
await focus("ty2");
const ty2 = await run({ cmd: "type", text: "ZZ" });
check("type: a field the page masks a moment later is not read back", ty2.ok?.secret === true && ty2.ok.after === undefined && noPlain(ty2, "start-"), B(ty2));
const s1 = await set("Plan", "Pro");
check("select: a select the page marks as a one-time code from its change handler is not read back", s1.ok?.secret === true && s1.ok.after === undefined && noPlain(s1, "Pro", "Free"), B(s1));
const s3 = await set("Tier", "High");
check("select: nor from its input handler", s3.ok?.secret === true && noPlain(s3, "High", "Low"), B(s3));
const s2 = await set("Extras", B(["One", "Three"]));
check("multiple select: nor one the page marks a moment later", s2.ok?.secret === true && s2.ok.after === undefined && noPlain(s2, "One", "Three"), B(s2));

// ---- #73: selectOption does not say verified when the option was detached ----
const dt = await set("Region", "Charlie");
check("a select whose handler removes the chosen option and resets to the first is not verified", dt.ok && dt.ok.verified === false, B(dt));
const okSel = await set("Colour", "Blue");
check("an ordinary select is still verified", okSel.ok?.verified === true && okSel.ok.after === "Blue" && okSel.ok.kind === "select", B(okSel));

// ---- #73: typing in an editor ----
const caretAt0 = (host, sel) => `(() => { const e = ${host}; e.focus(); const t = e.firstChild; const s = ${sel}; s.setBaseAndExtent(t, 0, t, 0); return true; })()`;
await evaluate(caretAt0(`document.getElementById("shadowhost").shadowRoot.getElementById("ed")`, `(document.getElementById("shadowhost").shadowRoot.getSelection?.() ?? document.getSelection())`));
const shadowSel = await evaluate(`document.activeElement.id`);
const rs = await run({ cmd: "type", text: "X" });
const shText = await evaluate(`document.getElementById("shadowhost").shadowRoot.getElementById("ed").textContent`);
check("typing into an editor in an open shadow root goes in at the caret, not at the end", shadowSel === "shadowhost" && rs.ok?.verified === true && shText === "Xabc", B([shadowSel, rs, shText]));
await evaluate(caretAt0(`document.getElementById("rich")`, `document.getSelection()`));
const rl = await run({ cmd: "type", text: "X" });
check("and in an editor outside one", rl.ok?.verified === true && (await evaluate(`document.getElementById("rich").textContent`)) === "Xabc", B(rl));
const nl1 = await run({ cmd: "type", text: "\n" });
check("a line break typed into an editor is verified (it adds no characters, only a <br>)", nl1.ok?.verified === true && (await evaluate(`document.getElementById("rich").innerHTML.includes("<br>")`)), B(nl1));
await evaluate(`document.getElementById("shadowhost").shadowRoot.getElementById("ed").focus(); true`);
const nl2 = await run({ cmd: "type", text: "\n" });
check("also in an open shadow root", nl2.ok?.verified === true && (await evaluate(`document.getElementById("shadowhost").shadowRoot.getElementById("ed").innerHTML.includes("<br>")`)), B(nl2));

// ---- #73: a value the browser will not hold ----
const nu = await set("Quantity", "abc");
check("set: text given to a number field leaves it as it was", nu.ok && nu.ok.verified === false && nu.ok.after === "5" && (await val("num")) === "5", B([nu, await val("num")]));
const nu2 = await set("Quantity", "12");
check("set: a number is still written and verified", nu2.ok?.verified === true && (await val("num")) === "12", B(nu2));

// ---- #73: one reading of the type attribute and of locked ----
const wf = await fieldOf("Odd field");
check("the form list reads the type attribute as fill does: an unknown type is not offered as fillable", !!wf?.unsupported && wf.kind === "foo", B(wf));
const ws2 = await set("Odd field", "y");
check("(fill refuses it too)", ws2.err === "unsupported", B(ws2));
for (const [title, id] of [["Locked by aria disabled", "ad"], ["Locked by aria readonly", "ar"]]) {
  const f = await fieldOf(title);
  check(`${title}: listed as not editable`, f?.editable === false, B(f));
  const s = await set(title, "new");
  const a = await append(title, "new");
  check(`${title}: set and append are refused and it keeps its value`, s.err === "unsupported" && a.err === "unsupported" && (await val(id)) === "keep", B([s, a]));
}

// ---- ordinary writes still work ----
await evaluate(`document.getElementById("plain").value = ""; true`);
const sp = await set("Search", "hello");
const apx = await append("Search", " world");
check("set and append on an ordinary field are verified", sp.ok?.verified === true && apx.ok?.verified === true && apx.ok.before === "hello" && apx.ok.after === "hello world", B([sp, apx]));
await focus("plain");
const tp = await run({ cmd: "type", text: "!" });
check("and so is type", tp.ok?.verified === true && (await val("plain")) === "hello world!", B(tp));

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
