#!/usr/bin/env node
// Real Chromium regression, dependency-free CDP; never uses the user's profile.
// node scripts/snapshot-dom.test.mjs --chrome <Chrome for Testing binary>
// Add --source <background.js> to run against a baseline; --suite snapshot or
// --suite readiness isolates either root-cause regression. Default: both.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import vm from "node:vm";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const option = (name) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
};
const suite = option("--suite") || "all";
assert.ok(["all", "snapshot", "readiness", "shadow", "audit-r1", "audit-r2", "audit-r3", "upload", "forms", "frames", "fill", "secret-review", "async-review", "stable"].includes(suite), "invalid --suite");
const chromePath = option("--chrome");
if (!chromePath) throw new Error("provide --chrome <Chrome for Testing binary>");
if (suite === "all" || suite === "audit-r3") {
  // Exercise the actual profile-root declaration without creating a profile or
  // writing into the checkout, even when testing the pre-fix runner.
  const runner = fs.readFileSync(option("--runner-source") || fileURLToPath(import.meta.url), "utf8");
  const declaration = runner.split(String.fromCharCode(10)).find((line) => line.startsWith("const scratch ="));
  assert.ok(declaration, "missing scratch declaration");
  for (const env of [{}, { TMPDIR: "designated-scratch" }]) {
    const actual = vm.runInNewContext(declaration + "; scratch", {
      process: { env }, path, root, os: { tmpdir: () => "system-temp-fixture" },
    });
    assert.equal(actual, env.TMPDIR || "system-temp-fixture", "profile fallback must be outside the checkout");
  }
  console.log("PASS scratch override and absent-TMPDIR fallback stay outside the checkout");
  if (suite === "audit-r3") process.exit(0);
}
const scratch = process.env.TMPDIR || os.tmpdir();
fs.mkdirSync(scratch, { recursive: true });
const profile = fs.mkdtempSync(path.join(scratch, "snapshot-dom-"));
const chrome = spawn(chromePath, [
  `--user-data-dir=${profile}`,
  "--headless=new",
  "--remote-debugging-port=0",
  "--no-first-run",
  ...(process.platform === "linux" ? ["--no-sandbox"] : []),
  "about:blank",
], { detached: process.platform !== "win32", stdio: ["ignore", "ignore", "pipe"] });
let chromeLog = "";
chrome.stderr.on("data", (chunk) => (chromeLog += chunk));
chrome.on("error", (error) => (chromeLog += error.message));
let socket;
try {
  let port;
  for (let n = 0; n < 100; n++) {
    try {
      port = Number(fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]);
      break;
    } catch {}
    if (!chrome.pid || chrome.exitCode !== null || chrome.signalCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(port, `Chromium did not start:\n${chromeLog}`);
  // DevTools publishes its port before the initial page target is ready.
  let target;
  for (let n = 0; n < 100 && !target; n++) {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    target = targets.find((entry) => entry.type === "page" && entry.webSocketDebuggerUrl);
    if (!target) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(target, `Chromium did not publish a page target:\n${chromeLog}`);
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    const reply = JSON.parse(event.data);
    pending.get(reply.id)?.(reply);
    pending.delete(reply.id);
  });
  async function command(method, params) {
    const current = ++id;
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(current);
        reject(new Error(`CDP timeout: ${method}`));
      }, 10000);
      pending.set(current, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
    });
    socket.send(JSON.stringify({ id: current, method, params }));
    const reply = await result;
    assert.ok(!reply.error, JSON.stringify(reply));
    return reply.result;
  }
  async function evaluate(expression) {
    const result = await command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    assert.ok(!result.exceptionDetails, JSON.stringify(result));
    return result.result.value;
  }
  const source = fs.readFileSync(option("--source") || path.join(root, "chrome-extension/background.js"), "utf8").split(String.fromCharCode(13)).join("");
  const start = source.includes("function isElementVisibleInPage(") ? "function isElementVisibleInPage(" : "const SNAPSHOT_JS =";
  const declaration = source.slice(source.indexOf(start), source.indexOf("\nasync function snapshot("));
  const expression = vm.runInNewContext(declaration + "\nSNAPSHOT_JS");
  // The in-page press a background tab gets (CLICK_JS before 0.9.2).
  const [clickName, clickEnd] = source.includes("const CLICK_EVENTS_JS =")
    ? ["CLICK_EVENTS_JS", "\nasync function evaluateValue("]
    : ["CLICK_JS", "\n/// Click a snapshotted element"];
  const clickDeclaration = source.slice(source.indexOf(`const ${clickName} =`), source.indexOf(clickEnd));
  // The shadow-root-aware lookups the page scripts share (none before #46).
  const domDeclaration = source.includes("function pageDomInPage(")
    ? source.slice(source.indexOf(source.includes("function isElementVisibleInPage(") ? "function isElementVisibleInPage(" : "function pageDomInPage("), source.indexOf("\n/// A compact outline")) : "";
  const domArgument = domDeclaration ? `, (${vm.runInNewContext(domDeclaration + "; pageDomInPage").toString()})()` : "";
  const click = vm.runInNewContext(domDeclaration + clickDeclaration + `\n${clickName}`);
  const snapshot = (options = {}) => evaluate(expression.slice(0, -2) + `(${JSON.stringify(options)})`);
  // A fresh page: element numbers restart, as after a navigation. Use keep() to
  // swap the body inside the same document and keep the numbering state.
  const set = (html) => evaluate(`delete document.__deskhandSnapshot; document.documentElement.removeAttribute('data-cu-next'); document.body.innerHTML = ${JSON.stringify(html)}; true`);
  const keep = (html) => evaluate(`document.body.innerHTML = ${JSON.stringify(html)}; true`);
  const buttons = (count, prefix = "Background") => Array.from({ length: count }, (_, i) => `<button>${prefix} ${i}</button>`).join("");
  if (suite === "upload") {
    const file=path.join(profile,'resume.pdf'); fs.writeFileSync(file,'%PDF-1.4 fixture');
    const metadata=[{name:'resume.pdf',size:fs.statSync(file).size}];
    const uploadDeclaration=source.slice(source.indexOf('const UPLOAD_OBJECT_JS ='),source.indexOf('\n/// Click a snapshotted element.',source.indexOf('const UPLOAD_OBJECT_JS =')));
    let attachments=0;
    const upload=vm.runInNewContext(domDeclaration+uploadDeclaration+'; uploadFileToInput',{
      send:(_tab,method,params)=>{if(method==='DOM.setFileInputFiles')attachments++;return command(method,params);},
    });
    const observedInput=async html=>{
      await set(html); const view=await snapshot();
      const field=view.elements.find(el=>el.fileInput); assert.ok(field,'file input must be discoverable');
      return {index:field.i,identity:view.uploadIdentity};
    };
    let field=await observedInput('<input type="file" aria-label="Resume">');
    await evaluate('window.uploadEvents={input:0,change:0,submit:0}; for(const kind of ["input","change","submit"]) window.addEventListener(kind,()=>window.uploadEvents[kind]++); true');
    let result=await upload(1,field.index,[file],metadata,field.identity);
    assert.equal(result.status,'selected'); assert.equal(result.files[0].size,metadata[0].size);
    assert.deepEqual(await evaluate('window.uploadEvents'),{input:1,change:1,submit:0});
    console.log('PASS real CDP exact metadata, single input/change, zero submit');

    field=await observedInput('<input type="file">');
    await evaluate('window.uploadEvents={input:0,change:0,submit:0}; document.querySelector("input").addEventListener("change",event=>event.target.value=""); true');
    result=await upload(1,field.index,[file],metadata,field.identity);
    assert.equal(result.status,'selected'); assert.equal(result.inputCleared,true);
    assert.deepEqual(await evaluate('window.uploadEvents'),{input:1,change:1,submit:0});
    console.log('PASS synchronous input clearing preserves selection evidence without retry');

    field=await observedInput('<input type="file">');
    const before=attachments;
    await evaluate('document.body.append(document.querySelector("input").cloneNode(true)); true');
    await assert.rejects(()=>upload(1,field.index,[file],metadata,field.identity),/stale|ambiguous/);
    assert.equal(attachments,before);
    console.log('PASS cloned index refuses before CDP');

    field=await observedInput('<input type="file">');
    await snapshot();
    await assert.rejects(()=>upload(1,field.index,[file],metadata,field.identity),/stale/);
    assert.equal(attachments,before);
    console.log('PASS stale snapshot generation refuses before CDP');

    field=await observedInput('<input type="file">');
    result=await upload(1,field.index,[file],[{...metadata[0],size:999}],field.identity);
    assert.equal(result.status,'attachment_unverified'); assert.equal(result.attachmentAttempted,true);
    console.log('PASS same-name wrong-size verification remains uncertain after attachment');

    field=await observedInput('<label for="resume">Resume PDF</label><div aria-hidden="true"><input id="resume" type="file" style="display:none"></div>');
    assert.equal((await snapshot()).elements.find(el=>el.fileInput).label,'Resume PDF');
    console.log('PASS hidden aria-hidden upload target has associated label');

    await set('<div inert><dialog><input type="file" style="display:none"></dialog><input type="file"></div>');
    await evaluate('document.querySelector("dialog").showModal(); true');
    assert.equal((await snapshot()).elements.filter(el=>el.fileInput).length,1);
    await set('<div hidden><input type="file"></div><div style="display:none"><input type="file"></div><div inert><input type="file"></div>');
    assert.equal((await snapshot()).elements.filter(el=>el.fileInput).length,0);
    console.log('PASS modal escapes ancestor inert; inactive templates stay excluded');
    const guardSource=source.slice(source.indexOf('function ordinaryTextEntryGuard()'),source.indexOf('async function typeText('));
    const guard=vm.runInNewContext(guardSource+'; ordinaryTextEntryGuard');
    for(const html of ['<input type="password">','<input autocomplete="one-time-code">','<input autocomplete="section-login current-password">','<input autocomplete="one-time-code webauthn">','<input autocomplete="section-card cc-csc">']) {
      await set(html); await evaluate('document.querySelector("input").focus(); true');
      assert.equal((await evaluate('('+guard.toString()+')()')).allowed,false);
    }
    await set('<input type="text">'); await evaluate('document.querySelector("input").focus(); true');
    assert.equal((await evaluate('('+guard.toString()+')()')).allowed,true);
    console.log('PASS real password/code focus refused; ordinary text allowed');

  }
  if (suite === "all" || suite === "stable") {
    const numberOf = (view, label) => view.elements.find((el) => el.label === label)?.i;
    await evaluate("delete document.__deskhandSnapshot; true");
    await set("<button>A</button><button>B</button>");
    let view = await snapshot();
    const a = numberOf(view, "A"), b = numberOf(view, "B");
    await evaluate("document.body.insertBefore(Object.assign(document.createElement('button'), { textContent: 'N' }), document.body.firstChild); true");
    view = await snapshot();
    assert.equal(numberOf(view, "A"), a);
    assert.equal(numberOf(view, "B"), b);
    assert.ok(numberOf(view, "N") >= 2, "inserted element gets a fresh number");
    assert.deepEqual(view.elements.map((el) => el.label), ["N", "A", "B"], "rows stay in document order");
    console.log("PASS insert above keeps numbers");

    await evaluate("Array.from(document.querySelectorAll('button')).find((el) => el.textContent === 'B').remove(); document.body.append(Object.assign(document.createElement('button'), { textContent: 'C' })); true");
    view = await snapshot();
    assert.notEqual(numberOf(view, "C"), b);
    assert.ok(numberOf(view, "C") > b);
    console.log("PASS removed number is never reused");

    const find = "Array.from(document.querySelectorAll('button')).find((el) => el.textContent === 'A')";
    await evaluate(`${find}.hidden = true; true`);
    view = await snapshot();
    assert.equal(numberOf(view, "A"), undefined);
    assert.equal(await evaluate("document.querySelectorAll('[data-cu-idx]').length"), view.elements.length);
    assert.equal(await evaluate(`${find}.hasAttribute('data-cu-idx')`), false);
    await evaluate(`${find}.hidden = false; true`);
    view = await snapshot();
    assert.equal(numberOf(view, "A"), a);
    assert.equal(await evaluate(`${find}.getAttribute('data-cu-idx')`), String(a));
    console.log("PASS hidden element loses its attribute, then gets its number back");

    const used = Math.max(...view.elements.map((el) => el.i));
    await keep("<button>A</button>");
    view = await snapshot();
    assert.ok(numberOf(view, "A") > used, "replaced body gets new numbers");
    console.log("PASS body replaced");

    // A new document has neither the page record nor the DOM high-water mark.
    await evaluate("delete document.__deskhandSnapshot; document.documentElement.removeAttribute('data-cu-next'); document.querySelectorAll('[data-cu-idx]').forEach((el) => el.removeAttribute('data-cu-idx')); true");
    view = await snapshot();
    assert.equal(numberOf(view, "A"), 0);
    console.log("PASS new document restarts");

    await evaluate("delete document.__deskhandSnapshot; true");
    await set(buttons(300, "P"));
    const all = await snapshot({ offset: 0, limit: 250 });
    // Shift numbers away from positions, then page by position.
    await evaluate("for (const t of ['Y', 'Z']) document.body.insertBefore(Object.assign(document.createElement('button'), { textContent: t }), document.body.firstChild); true");
    view = await snapshot({ offset: 250, limit: 60 });
    assert.equal(view.total, 302);
    assert.equal(view.nextOffset, null);
    assert.equal(view.elements.length, 52);
    assert.equal(view.elements[0].label, "P 248");
    assert.equal(view.elements[0].i, numberOf(all, "P 248"));
    assert.notEqual(view.elements[0].i, 250, "number is the stable id, not the position");
    console.log("PASS paging positions");

    // Change lists.
    const chg = (extra = {}) => snapshot({ changesOnly: true, caller: "k1", ...extra });
    const nums = (rows) => rows.map((r) => r.i);
    const FIRST = "first snapshot of this page for this caller";
    await set("<button>One</button><button>Two</button><button>Three</button><button>Four</button><button>Five</button>");
    view = await chg();
    assert.equal(view.fullReason, FIRST);
    assert.equal(view.elements.length, 5);
    view = await snapshot({ changesOnly: true });
    assert.equal(view.fullReason, FIRST, "no caller, no baseline");
    console.log("PASS first changes_only is full");

    view = await chg();
    assert.equal(view.mode, "changes");
    assert.deepEqual([view.added, view.changed, view.removed], [[], [], []]);
    assert.equal(view.unchanged, view.total);
    assert.equal(view.total, 5);
    console.log("PASS nothing changed");

    const btn = (t) => `Array.from(document.querySelectorAll('button')).find((el) => el.textContent === ${JSON.stringify(t)})`;
    const two = await evaluate(`${btn("Two")}.getAttribute('data-cu-idx')`);
    await evaluate(`${btn("Two")}.textContent = 'Two (2)'; true`);
    view = await chg();
    assert.deepEqual(nums(view.changed), [Number(two)]);
    assert.deepEqual([view.added, view.removed], [[], []]);
    assert.equal(view.changed[0].label, "Two (2)");
    assert.equal(view.unchanged, 4);
    await evaluate("(() => { const [first, , third] = document.querySelectorAll('button'); [first.textContent, third.textContent] = [third.textContent, first.textContent]; })(); true");
    view = await chg();
    assert.equal(view.changed.length, 2, "swapped recycled rows are both changed");
    assert.deepEqual([view.added, view.removed], [[], []]);
    console.log("PASS label change is changed");

    await set(Array.from({ length: 40 }, (_, i) => `<button style="display:block;margin-bottom:60px">T ${i}</button>`).join(""));
    await chg();
    await evaluate("scrollTo(0, 500); true");
    view = await chg();
    assert.equal(view.mode, "changes");
    assert.deepEqual([view.added, view.changed, view.removed], [[], [], []]);
    await evaluate("scrollTo(0, 0); true");
    console.log("PASS scroll is not a change");

    // The dialog's controls are in scope before and after, so only the page's controls move.
    await set('<button>P1</button><button>P2</button><button>P3</button><div id="m" role="dialog" aria-modal="false" style="position:fixed;left:0;bottom:0;background:white"><button>D1</button><button>D2</button><button>D3</button><button>D4</button></div>');
    view = await chg();
    const pageNums = nums(view.elements).slice(0, 3);
    await evaluate("(() => { const m = document.getElementById('m'); m.setAttribute('aria-modal', 'true'); m.style.inset = '0'; })(); true");
    view = await chg();
    assert.equal(view.scope, "modal");
    assert.deepEqual(view.removed, pageNums);
    assert.deepEqual([view.added, view.changed], [[], []]);
    await evaluate("(() => { const m = document.getElementById('m'); m.setAttribute('aria-modal', 'false'); m.style.inset = ''; })(); true");
    view = await chg();
    assert.deepEqual(nums(view.added), pageNums);
    assert.ok(view.added.every((r) => r.back === true), "returning rows are marked back");
    assert.deepEqual(view.removed, []);
    console.log("PASS modal hides page then returns");

    await set("<button>A1</button><button>A2</button><button>A3</button><button>A4</button>");
    await chg();
    await snapshot({ changesOnly: true, caller: "k2" });
    await evaluate("document.querySelector('button').textContent = 'A1x'; true");
    view = await snapshot({ changesOnly: true, caller: "k2" });
    assert.equal(view.changed.length, 1);
    view = await chg();
    assert.equal(view.mode, "changes");
    assert.equal(view.changed.length, 1, "k1 still sees its own change");
    console.log("PASS two callers");

    await set(buttons(10, "Q"));
    await chg();
    await keep(buttons(8, "R") + buttons(2, "Q"));
    view = await chg();
    assert.equal(view.fullReason, "most of the page changed");
    assert.equal(view.elements.length, 10);
    view = await chg();
    assert.equal(view.mode, "changes", "fallback recorded the rows it returned");
    assert.equal(view.removed.length, 10, "rows out of scope after a fallback are reported removed next time");
    console.log("PASS 60% fallback");

    await set(buttons(1000, "W"));
    for (let from = 0; from < 1000; from += 250) await snapshot({ caller: "k1", offset: from, limit: 250 });
    await evaluate("document.body.insertAdjacentHTML('beforeend', " + JSON.stringify(buttons(300, "X")) + "); true");
    view = await chg();
    assert.equal(view.fullReason, "too many changes");
    assert.equal(view.elements.length, 250);
    assert.equal(view.total, 1300);
    console.log("PASS 250 fallback");

    await set(buttons(1000, "V"));
    for (let from = 0; from < 1000; from += 250) await snapshot({ caller: "k1", offset: from, limit: 250 });
    await keep(buttons(1000, "U"));
    view = await chg();
    assert.equal(view.fullReason, "most of the page changed", "the 60% rule is checked before the 250 cap");
    console.log("PASS fallback order");

    // A one-control dialog over a long page: the full list (1 row) is shorter
    // than a change list naming every removed number.
    await set(buttons(50, "L") + '<div id="dlg"><button>Close dialog</button></div>');
    await chg();
    await evaluate("const d = document.getElementById('dlg'); d.setAttribute('role','dialog'); d.setAttribute('aria-modal','true'); d.style.cssText='position:fixed;inset:0;background:white'; true");
    view = await chg();
    assert.equal(view.fullReason, "most of the page changed", "a tiny modal sends the full list, not 50 removed numbers");
    assert.deepEqual(view.elements.map((row) => row.label), ["Close dialog"]);
    console.log("PASS small dialog over a long page sends the full list");

    await set(buttons(400, "G"));
    await snapshot({ caller: "k1", offset: 0, limit: 250 });
    await snapshot({ caller: "k1", offset: 250, limit: 250 });
    view = await chg();
    assert.equal(view.mode, "changes");
    assert.deepEqual(view.added, []);
    console.log("PASS paged baseline accumulates");

    await set(buttons(1000, "L"));
    view = await chg();
    assert.equal(view.fullReason, FIRST);
    assert.equal(view.elements.length, 250);
    const target = await evaluate("document.querySelectorAll('button')[10].getAttribute('data-cu-idx')");
    await evaluate("document.querySelectorAll('button')[10].textContent = 'L ten'; true");
    view = await chg();
    assert.equal(view.mode, "changes");
    assert.equal(view.fullReason, undefined);
    assert.deepEqual(nums(view.changed), [Number(target)]);
    assert.deepEqual([view.added, view.removed], [[], []]);
    assert.equal(view.unlisted, 750);
    assert.equal(view.unchanged, 249);
    await evaluate("document.body.append(Object.assign(document.createElement('button'), { textContent: 'Tail' })); true");
    view = await chg();
    assert.deepEqual(view.added.map((r) => r.label), ["Tail"]);
    assert.ok(!view.added[0].back);
    assert.equal(view.unlisted, 750);
    for (let from = 250; from < 1001; from += 250) await snapshot({ caller: "k1", offset: from, limit: 250 });
    view = await chg();
    assert.equal(view.mode, "changes");
    assert.equal(view.unlisted, 0);
    assert.deepEqual([view.added, view.changed, view.removed], [[], [], []]);
    console.log("PASS unlisted rows on a long page");

    await set(buttons(3, "H"));
    await chg();
    await evaluate("delete document.__deskhandSnapshot; true");
    view = await chg();
    assert.equal(view.fullReason, FIRST);
    console.log("PASS reload falls back");

    // A lost page record inside a live document must not restart numbering.
    await set(buttons(4, "R"));
    view = await snapshot();
    const oldMax = Math.max(...nums(view.elements));
    const oldFirst = view.elements[0].i;
    await evaluate("delete document.__deskhandSnapshot; true");
    view = await snapshot();
    assert.ok(Math.min(...nums(view.elements)) > oldMax, "every number after a loss is above the old maximum");
    assert.equal(await evaluate(`document.querySelectorAll('[data-cu-idx="${oldFirst}"]').length`), 0, "the retired number resolves to nothing");
    await evaluate("delete document.__deskhandSnapshot; document.documentElement.removeAttribute('data-cu-next'); true");
    view = await snapshot();
    assert.ok(Math.min(...nums(view.elements)) > oldMax + 4 - 1, "with the high-water mark gone, existing indexes still seed the counter");
    console.log("PASS lost record keeps numbers retired");

    // A change-only snapshot still refreshes the upload identity.
    await set('<button>Go</button><input type="file" aria-label="Resume">');
    view = await chg();
    const stored = view.uploadIdentity;
    view = await chg();
    assert.equal(view.mode, "changes");
    assert.ok(view.uploadIdentity && view.uploadIdentity.nonce !== stored.nonce);
    assert.equal(await evaluate("document.__deskhandUploadSnapshot.nonce"), view.uploadIdentity.nonce, "stored identity matches the page's current nonce");
    assert.equal(await evaluate("document.__deskhandUploadSnapshot.nodes.size"), 1);
    console.log("PASS change-only snapshot carries the upload identity");

    // A baseline past 5,000 rows is dropped.
    await set(buttons(5001, "Z"));
    for (let from = 0; from < 5001; from += 250) await snapshot({ caller: "big", offset: from, limit: 250 });
    assert.equal(await evaluate("document.__deskhandSnapshot.baselines.has('big')"), false, "baseline over the cap is dropped");
    view = await snapshot({ changesOnly: true, caller: "big" });
    assert.equal(view.fullReason, FIRST);
    await set(buttons(300, "Y"));
    await snapshot({ caller: "small", offset: 0, limit: 250 });
    assert.equal(await evaluate("document.__deskhandSnapshot.baselines.has('small')"), true);
    console.log("PASS baseline cap");

    // expect_label: the lookups refuse, with nothing dispatched, when a number now names another control.
    const lookups = vm.runInNewContext(
      source.slice(source.indexOf("function isElementVisibleInPage("), source.indexOf("\n/// A compact outline")) + "\n" +
      source.slice(source.indexOf("const CLICK_TARGET_JS ="), source.indexOf("\n/// What the click probe has seen")) +
      "\n" + source.slice(source.indexOf("const SELECT_MAX_VALUES"), source.indexOf("async function selectOption")) +
      "\n({ CLICK_TARGET_JS, SELECT_OPTION_JS })");
    await set('<button id="b">  Save   draft </button><input id="pw" type="password" value="hunter2"><select id="s"><option>One</option></select>');
    await evaluate("window.clicks = 0; document.getElementById('b').addEventListener('click', () => window.clicks++); window.moves = 0; addEventListener('mousemove', () => window.moves++, true); true");
    view = await snapshot();
    const bIndex = numberOf(view, "Save draft");
    for (const expected of ["Save draft", "save   DRAFT"]) {
      const found = await evaluate(lookups.CLICK_TARGET_JS(bIndex, expected));
      assert.equal(found.ok, true, `${expected}: ${JSON.stringify(found)}`);
    }
    assert.equal((await evaluate(lookups.CLICK_TARGET_JS(bIndex))).ok, true, "no expectation, no check");
    assert.equal((await evaluate(lookups.CLICK_TARGET_JS(bIndex, "Save"))).ok, false, "a shortened expectation is a different label");
    const refused = await evaluate(lookups.CLICK_TARGET_JS(bIndex, "Delete"));
    assert.deepEqual(refused, { ok: false, reason: `element [${bIndex}] now reads "Save draft", not "Delete" \u2014 read the change list or snapshot again` });
    assert.deepEqual(await evaluate("[window.clicks, window.moves]"), [0, 0], "nothing dispatched");
    assert.equal((await evaluate(lookups.CLICK_TARGET_JS(bIndex, 'x"</script>`${1}\\'))).ok, false, "odd text is escaped, not run");
    console.log("PASS click lookup honours expect_label");


    const pwIndex = (await snapshot()).elements.find((el) => el.tag === "input[password]").i;
    assert.equal((await evaluate(lookups.CLICK_TARGET_JS(pwIndex, ""))).ok, true);
    const pwRefused = await evaluate(lookups.CLICK_TARGET_JS(pwIndex, "x"));
    assert.equal(pwRefused.ok, false);
    assert.equal(pwRefused.reason, `element [${pwIndex}] now reads "", not "x" \u2014 read the change list or snapshot again`);
    assert.ok(!pwRefused.reason.includes("hunter2"));
    assert.equal((await evaluate(lookups.CLICK_TARGET_JS(bIndex, ""))).ok, false, "an empty expectation does not match a labelled control");
    console.log("PASS expect_label never leaks or matches a secret value");

    const sIndex = (await snapshot()).elements.find((el) => el.tag === "select").i;
    const sLabel = await evaluate(`document.getElementById("s").getAttribute("data-cu-idx") && 1`);
    assert.equal(sLabel, 1);
    const selectRefused = await evaluate(lookups.SELECT_OPTION_JS(sIndex, ["One"], "Country"));
    assert.equal(selectRefused.ok, false);
    assert.match(selectRefused.reason, /^element \[\d+\] now reads "One", not "Country"/);
    assert.equal((await evaluate(lookups.SELECT_OPTION_JS(sIndex, ["One"], "One"))).ok, true);
    console.log("PASS select lookup honours expect_label");

    // A lengthened label is a different control; only a 90+ character expectation is a prefix.
    await set('<button>Delete account</button>');
    const delIndex = numberOf(await snapshot(), "Delete account");
    const lengthened = await evaluate(lookups.CLICK_TARGET_JS(delIndex, "Delete"));
    assert.equal(lengthened.ok, false);
    assert.match(lengthened.reason, /now reads "Delete account", not "Delete"/);
    const longLabel = "Please confirm that you have read the terms and conditions in full before you continue ok";
    const longText = longLabel + " and more words that the snapshot cuts off";
    assert.ok(longLabel.length >= 90 - 5 && longText.length > 90);
    await set(`<button>${longText}</button>`);
    const longIndex = (await snapshot()).elements[0].i;
    const cut = (await snapshot()).elements[0].label;
    assert.ok(cut.length >= 88 && cut.length <= 90, cut);
    assert.equal((await evaluate(lookups.CLICK_TARGET_JS(longIndex, cut))).ok, true, "the exact snapshot label matches");
    assert.equal((await evaluate(lookups.CLICK_TARGET_JS(longIndex, longText))).ok, true, "an untruncated copy of a cut label matches by prefix");
    assert.equal((await evaluate(lookups.CLICK_TARGET_JS(longIndex, cut.slice(0, 60)))).ok, false, "a short prefix does not");
    console.log("PASS expect_label is equality, with prefix only at 90 characters");
  }
  if (suite === "all" || suite === "snapshot") {
    await set(`<main aria-hidden="true">${buttons(260)}</main><div role="dialog" aria-modal="true" style="position:fixed;inset:0;background:white"><input aria-label="Domain"><button>Next</button><button>Verify</button></div>`);
    const modal = await snapshot();
    console.log(`original reproduction: ${modal.elements.length} controls; labels=${modal.elements.slice(0, 3).map((el) => el.label).join(", ")}`);
    assert.deepEqual(modal.elements.map((el) => el.label), ["Domain", "Next", "Verify"]);
    assert.equal(modal.scope, "modal");
    console.log("PASS appended modal excludes 260 hidden background controls");
    // Keep evaluating the original target after activating a different tab.
    const foreground = await command("Target.createTarget", { url: "about:blank" });
    await command("Target.activateTarget", { targetId: foreground.targetId });
    assert.deepEqual((await snapshot()).elements.map((el) => el.label), ["Domain", "Next", "Verify"]);
    console.log("PASS modal snapshot works in a background tab");

    await set(`${buttons(260)}<div role="dialog" style="position:fixed;inset:0;background:white"><button>Foreground</button></div>`);
    assert.deepEqual((await snapshot()).elements.map((el) => el.label), ["Foreground"]);
    console.log("PASS modal budget excludes ordinary covered background");

    await set('<div role="dialog" style="position:fixed;inset:0;z-index:20;background:white"><button>Top</button></div><div role="dialog" style="position:fixed;inset:0;z-index:10;background:white"><button>Under</button></div>');
    assert.equal((await snapshot()).elements[0].label, "Top");
    await evaluate('document.body.innerHTML += \'<dialog><button>Native top layer</button></dialog>\'; document.querySelector("dialog").showModal(); true');
    assert.equal((await snapshot()).elements[0].label, "Native top layer");
    await evaluate('document.querySelector("dialog").innerHTML += \'<div role="alertdialog" style="position:fixed;inset:100px;background:white"><button>Nested native</button></div>\'; true');
    assert.deepEqual((await snapshot()).elements.map((el) => el.label), ["Nested native"]);
    console.log("PASS painted stacking and native modal top layer");

    await set('<div inert><dialog><button>Escaped inert</button><span inert><button>Still inert</button></span></dialog></div><button>Background</button>');
    await evaluate('document.querySelector("dialog").showModal(); true');
    assert.deepEqual((await snapshot()).elements.map((el) => el.label), ["Escaped inert"]);
    console.log("PASS native modal escapes ancestor inertness, not explicit descendant inertness");

    await set('<button>Page action</button><dialog open><button>Modeless</button></dialog>');
    assert.deepEqual((await snapshot()).elements.map((el) => el.label), ["Page action", "Modeless"]);
    await set('<button>Page action</button><div role="dialog" aria-modal="false"><button>Explicitly nonmodal</button></div>');
    assert.equal((await snapshot()).scope, "page");
    assert.equal((await snapshot()).total, 2);
    console.log("PASS modeless and explicitly nonmodal dialogs retain page controls");

    await set('<div style="position:fixed;inset:0;z-index:30"><div role="dialog" style="position:absolute;inset:0;background:white"><button>High context</button></div></div><div style="position:fixed;inset:0;z-index:10"><div role="dialog" style="position:absolute;inset:0;z-index:9999;background:white"><button>Low context</button></div></div>');
    assert.equal((await snapshot()).elements[0].label, "High context");
    await set('<div role="dialog" style="position:fixed;inset:0;background:white"><button>Parent</button><div role="alertdialog" style="position:fixed;inset:100px;background:white"><button>Nested</button></div></div>');
    assert.deepEqual((await snapshot()).elements.map((el) => el.label), ["Nested"]);
    console.log("PASS stacking contexts and nested topmost dialog");

    await set(`${buttons(260)}<div aria-modal="true" style="position:fixed;inset:0;background:white;overflow:auto">${buttons(300, "Modal")}</div>`);
    const modalFirst = await snapshot({ limit: 100 });
    assert.equal(modalFirst.total, 300);
    assert.equal(modalFirst.nextOffset, 100);
    const modalLast = await snapshot({ offset: 200, limit: 100 });
    assert.equal(modalLast.elements[0].label, "Modal 200");
    assert.equal(modalLast.elements[0].i, 200);
    assert.equal(modalLast.nextOffset, null);
    await evaluate('globalThis.savedHitTest = document.elementsFromPoint; document.elementsFromPoint = () => []; true');
    assert.equal((await snapshot()).scope, "modal");
    await evaluate('document.elementsFromPoint = globalThis.savedHitTest; delete globalThis.savedHitTest; true');
    console.log("PASS large modal pagination and background-tab hit-test fallback");

    await set('<div aria-hidden="true"><button>Hidden</button></div><div inert><button>Inert</button></div><div style="opacity:0"><button>Transparent</button></div><div hidden><button>Gone</button></div><button style="position:absolute;top:2000px">Offscreen</button><input type="password" value="DO-NOT-LEAK">');
    const accessible = await snapshot();
    assert.deepEqual(accessible.elements.map((el) => el.label), ["Offscreen", ""]);
    assert.equal(accessible.elements[0].inView, false);
    assert.ok(!JSON.stringify(accessible).includes("DO-NOT-LEAK"));
    console.log("PASS hidden/inert ancestors excluded, offscreen retained, password protected");

    await set(buttons(520, "Control"));
    const first = await snapshot();
    assert.equal(first.elements.length, 250);
    assert.equal(first.total, 520);
    assert.equal(first.truncated, true);
    assert.equal(first.nextOffset, 250);
    const second = await snapshot({ offset: first.nextOffset, limit: 250 });
    assert.equal(second.elements[0].i, 250);
    assert.equal(second.elements[0].label, "Control 250");
    assert.equal(await evaluate('document.querySelector(\'[data-cu-idx="0"]\').innerText'), "Control 0");
    assert.equal(await evaluate('document.querySelectorAll(\'[data-cu-idx="250"]\').length'), 1);
    await evaluate('document.querySelector(\'[data-cu-idx="250"]\').onclick = () => document.title = "clicked page two"; true');
    assert.equal((await evaluate(click(second.elements[0].i))).ok, true);
    assert.equal(await evaluate("document.title"), "clicked page two");
    const last = await snapshot({ offset: second.nextOffset });
    assert.equal(last.elements.length, 20);
    assert.equal(last.truncated, false);
    assert.equal(last.nextOffset, null);
    assert.equal((await snapshot({ offset: 1000 })).elements.length, 0);
    await evaluate('document.querySelector(\'[data-cu-idx="0"]\').hidden = true; true');
    await snapshot();
    assert.equal(await evaluate('document.querySelectorAll(\'button[hidden][data-cu-idx]\').length'), 0);
    console.log("PASS bounded pagination, unique actionable global indices, stale-index cleanup");

    // Radix, MUI and Headless UI render an open select's options in a portal
    // at the end of <body>, outside the dialog that owns the select.
    const dialog = '<div role="dialog" aria-modal="true" style="position:fixed;inset:0;background:white"><input role="combobox" aria-label="Country" aria-controls="countries" aria-expanded="true"><button>Save</button></div>';
    await set(`${buttons(10)}${dialog}<div role="listbox" id="countries" style="position:fixed;top:40px;left:0;width:200px;background:white;z-index:5"><div role="option">Canada</div><div role="option">France</div></div>`);
    assert.deepEqual((await snapshot()).elements.map((el) => el.label), ["Country", "Save", "Canada France", "Canada", "France"]);
    await set(`${buttons(10)}${dialog.replace(' aria-controls="countries"', "")}<div role="listbox" style="position:fixed;top:40px;left:0;width:200px;background:white;z-index:5"><div role="option">Painted on top</div></div>`);
    assert.deepEqual((await snapshot()).elements.map((el) => el.label), ["Country", "Save", "Painted on top", "Painted on top"]);
    await set(`${buttons(10)}${dialog.replace(' aria-controls="countries"', "")}<div popover id="menu"><button>Popover item</button></div>`);
    await evaluate('document.getElementById("menu").showPopover(); true');
    assert.deepEqual((await snapshot()).elements.map((el) => el.label), ["Country", "Save", "Popover item"]);
    console.log("PASS a modal keeps its portalled listbox, painted-on-top options and open popovers");

    await set('<button>Behind</button><div role="dialog" aria-modal="true" style="position:fixed;left:0;top:0;width:0;height:0;overflow:visible"><div style="position:fixed;inset:0;background:white"><button>Inside</button></div></div>');
    const drawn = await snapshot();
    assert.equal(drawn.scope, "modal");
    assert.deepEqual(drawn.elements.map((el) => el.label), ["Inside"]);
    console.log("PASS a zero-size dialog wrapper is scoped by the box it draws");

    await set('<div role="dialog" aria-modal="true" style="position:fixed;inset:0;background:white"><button><img alt="Google" width="40" height="40"></button><button><svg width="40" height="40"><title>Apple</title><rect width="40" height="40"></rect></svg></button></div>');
    assert.deepEqual((await snapshot()).elements.map((el) => el.label), ["Google", "Apple"]);
    console.log("PASS logo-only choices are named from the picture");

    const hoverJs = vm.runInNewContext(source.slice(source.indexOf("const HOVER_WAIT_MS"), source.indexOf("async function hoverSeen")) + "\nCLICK_HOVER_JS");
    await evaluate(`window.__cuClickProbe = { seen: { hover: false, press: false } };
      addEventListener("mousemove", () => { if (window.__cuClickProbe) window.__cuClickProbe.seen.hover = true; }, true);
      setTimeout(() => dispatchEvent(new MouseEvent("mousemove", { bubbles: true })), 40);
      true`);
    const hovered = await evaluate(hoverJs);
    assert.equal(hovered.hover, true);
    console.log("PASS a hover that arrives after the probe is read still counts");

    const selectFn = vm.runInNewContext(
      `${domDeclaration}\n${source.slice(source.indexOf("const SELECT_MAX_VALUES"), source.indexOf("async function selectOption"))}\nSELECT_OPTION_JS`,
    );
    await set('<select id="role" aria-label="Role"><option value="eng">Engineer</option><option value="des" disabled>Designer</option><option value="pm">Product</option></select>');
    await evaluate('window.selectEvents={input:0,change:0}; const el=document.getElementById("role"); for (const kind of ["input","change"]) el.addEventListener(kind,()=>window.selectEvents[kind]++); true');
    const selectIndex = (await snapshot()).elements.find((el) => el.tag.startsWith("select")).i;
    const chosen = await evaluate(selectFn(selectIndex, ["Product"]));
    assert.equal(chosen.ok, true, JSON.stringify(chosen));
    assert.equal(chosen.changed, true);
    assert.deepEqual(chosen.selected, ["Product"]);
    assert.equal(await evaluate('document.getElementById("role").value'), "pm");
    assert.deepEqual(await evaluate("window.selectEvents"), { input: 1, change: 1 });
    const again = await evaluate(selectFn(selectIndex, ["pm"]));
    assert.equal(again.changed, false);
    assert.deepEqual(await evaluate("window.selectEvents"), { input: 1, change: 1 });
    assert.equal(await evaluate('document.getElementById("role").value'), "pm");
    const missing = await evaluate(selectFn(selectIndex, ["Nope"]));
    assert.equal(missing.ok, false);
    assert.ok(missing.missing.includes("Nope"));
    assert.equal(await evaluate('document.getElementById("role").value'), "pm");
    const disabled = await evaluate(selectFn(selectIndex, ["Designer"]));
    assert.equal(disabled.ok, false);
    assert.match(disabled.reason, /disabled/);
    assert.equal(await evaluate('document.getElementById("role").value'), "pm");
    console.log("PASS native select chooses by label, skips a repeat, and refuses a missing or disabled option");

    const hoverFn = vm.runInNewContext(
      `${domDeclaration}\n${source.slice(source.indexOf("const HOVER_EVENTS_JS"), source.indexOf("async function hoverElement"))}\nHOVER_EVENTS_JS`,
    );
    await set('<button id="menu">Menu</button><div id="opened" hidden>Open</div>');
    await evaluate(`document.getElementById("menu").addEventListener("mouseover", () => { document.getElementById("opened").hidden = false; });
      document.getElementById("menu").addEventListener("click", () => { document.body.dataset.clicked = "yes"; });
      true`);
    const hoverIndex = (await snapshot()).elements.find((el) => el.label === "Menu").i;
    const menuHover = await evaluate(hoverFn(hoverIndex));
    assert.equal(menuHover.ok, true);
    assert.equal(await evaluate('document.getElementById("opened").hidden'), false);
    assert.equal(await evaluate("document.body.dataset.clicked"), undefined);
    console.log("PASS hover page events open a menu and do not press");
  }


  if (suite === "all" || suite === "shadow") {
    // #46: LinkedIn renders its invitation dialog inside the open shadow root
    // of #interop-outlet, over the profile's own Connect/Message buttons.
    // Document-level queries and hit tests stop at the host, so the snapshot
    // listed the background and a wait for [role=dialog] timed out.
    assert.ok(domDeclaration, "the extension has no shadow-root-aware page lookups");
    const pageDom = `(${vm.runInNewContext(domDeclaration + "; pageDomInPage").toString()})()`;
    const profile = '<main><h1>Alex Example</h1><button id="connect">Connect</button><button id="message">Message</button><button>More</button></main><div id="interop-outlet"></div>';
    const invitation = '<div style="position:fixed;inset:0;background:rgba(0,0,0,.6)"><div role="dialog" aria-labelledby="invite-title" style="position:fixed;top:25%;left:25%;width:50%;height:50%;background:white"><h2 id="invite-title">Add a note to your invitation?</h2><button aria-label="Dismiss">x</button><button id="add-note">Add a note</button><button id="send">Send without a note</button></div></div>';
    const openInvitation = (delay = 0) => evaluate(`(() => {
      const open = () => {
        const outlet = document.getElementById('interop-outlet');
        const root = outlet.shadowRoot || outlet.attachShadow({ mode: 'open' });
        root.innerHTML = ${JSON.stringify(invitation)};
      };
      if (${delay}) setTimeout(open, ${delay}); else open();
      return true;
    })()`);
    await set(profile);
    await evaluate(`document.getElementById('connect').onclick = () => (window.backgroundClicks = (window.backgroundClicks || 0) + 1); true`);
    const before = await snapshot();
    assert.deepEqual(before.elements.map((el) => el.label), ["Connect", "Message", "More"]);
    const staleConnect = before.elements.find((el) => el.label === "Connect").i;
    await openInvitation();
    const blocked = await snapshot();
    console.log(`shadow dialog: scope=${blocked.scope}; labels=${blocked.elements.map((el) => el.label).join(", ")}`);
    assert.equal(blocked.scope, "modal");
    assert.deepEqual(blocked.elements.map((el) => el.label), ["Dismiss", "Add a note", "Send without a note"]);
    assert.equal(blocked.total, 3);
    console.log("PASS a dialog in an open shadow root scopes the snapshot to its controls");

    // Background controls are not indexed while the dialog blocks them, and
    // the number Connect had a snapshot ago names nothing now (numbers are
    // stable, so it is not handed to a dialog control).
    assert.equal(await evaluate("document.getElementById('connect').hasAttribute('data-cu-idx')"), false);
    await evaluate(`document.getElementById('interop-outlet').shadowRoot.getElementById('add-note').onclick = () => (window.noteClicks = (window.noteClicks || 0) + 1); true`);
    assert.equal((await evaluate(click(staleConnect))).ok, false);
    assert.equal(await evaluate("window.backgroundClicks"), undefined, "a stale index clicked the blocked background");
    const addNote = blocked.elements.find((el) => el.label === "Add a note");
    assert.equal((await evaluate(click(addNote.i))).ok, true);
    assert.equal(await evaluate("window.noteClicks"), 1);
    assert.equal((await evaluate(click(blocked.total + 1000))).ok, false, "an index past the snapshot must not resolve");
    assert.equal(await evaluate("window.backgroundClicks"), undefined);
    // A press at the button's centre lands on it, not on the shadow host.
    assert.equal(await evaluate(`(() => {
      const dom = ${pageDom};
      const target = dom.byIndex(${addNote.i});
      const r = target.getBoundingClientRect();
      return dom.hit(r.left + r.width / 2, r.top + r.height / 2) === target;
    })()`), true);
    console.log("PASS blocked background controls cannot be clicked; shadow controls click and hit-test by index");

    // A background tab can lack a hit-test stack; the shadow dialog still wins.
    await evaluate('globalThis.savedHitTest = document.elementsFromPoint; document.elementsFromPoint = () => []; true');
    assert.equal((await snapshot()).scope, "modal");
    await evaluate('document.elementsFromPoint = globalThis.savedHitTest; delete globalThis.savedHitTest; true');
    console.log("PASS shadow dialog without a hit-test stack");

    // Readiness searches the same roots the snapshot does.
    const visible = vm.runInNewContext(declaration + "; isElementVisibleInPage");
    const selectorCode = source.slice(source.indexOf("function visibleSelectorInPage("), source.indexOf("/** Poll an explicit condition"));
    const selector = vm.runInNewContext(selectorCode + "; visibleSelectorInPage");
    const ready = (target) => evaluate(`(${selector.toString()})(${JSON.stringify(target)}, ${visible.toString()}, ${pageDom})`);
    assert.equal((await ready("[role='dialog']")).met, true);
    assert.equal((await ready("#send")).met, true);
    await set(profile);
    assert.equal((await ready("[role='dialog']")).met, false);
    console.log("PASS wait_for_selector matches inside open shadow roots");

    // browser_read: innerText skips shadow content, so the dialog's text was
    // missing from the page text too. It must appear once, after the page's.
    await openInvitation();
    const readCode = source.slice(source.indexOf("function readPageInPage("), source.indexOf("\n/**\n * Keep the lines"));
    const read = await evaluate(`(${vm.runInNewContext(readCode + "; readPageInPage").toString()})(false, ${pageDom})`);
    assert.equal(read.text.split("Add a note to your invitation?").length, 2, read.text);
    assert.ok(read.text.indexOf("Connect") < read.text.indexOf("Add a note to your invitation?"), read.text);
    console.log("PASS browser_read includes a shadow root's rendered text once");

    // Slotted light children render inside the shadow dialog; nested shadow
    // roots are searched; a hidden host hides everything it renders.
    await set('<button>Page</button><x-modal><button>Slotted</button></x-modal><div id="hidden-host" hidden></div>');
    await evaluate(`(() => {
      const host = document.querySelector('x-modal');
      host.attachShadow({ mode: 'open' }).innerHTML = '<div role="dialog" aria-modal="true" style="position:fixed;inset:0;background:white"><slot></slot><x-inner></x-inner></div>';
      host.shadowRoot.querySelector('x-inner').attachShadow({ mode: 'open' }).innerHTML = '<button>Nested shadow</button>';
      document.getElementById('hidden-host').attachShadow({ mode: 'open' }).innerHTML = '<button>Hidden host</button>';
      return true;
    })()`);
    const slotted = await snapshot();
    assert.equal(slotted.scope, "modal");
    assert.deepEqual(slotted.elements.map((el) => el.label).sort(), ["Nested shadow", "Slotted"]);
    console.log("PASS slotted and nested-shadow controls belong to the dialog; a hidden host hides its shadow");

    // Frames are not searched; say how many there were rather than imply none.
    await set('<button>Page</button><iframe style="width:300px;height:200px" srcdoc="<button>In frame</button>"></iframe><iframe style="width:1px;height:1px"></iframe>');
    const framed = await snapshot();
    assert.equal(framed.frames, 1);
    assert.deepEqual(framed.elements.map((el) => el.label), ["Page"]);
    const missing = await ready("#nowhere");
    assert.equal(missing.met, false);
    assert.equal(missing.frames, 1);
    console.log("PASS snapshot and readiness report the visible frames they could not search");
  }

  if (suite === "all" || suite === "audit-r1") {
    await set('<nav><a href="#a">Home</a><a href="#b">Pricing</a><button>Sign in</button></nav><main><button id="buy">Buy now</button></main><div role="dialog" style="position:fixed;left:0;right:0;bottom:0;height:80px;background:white"><button>Accept cookies</button></div>');
    const banner = await snapshot();
    assert.equal(banner.scope, "page", "a modeless cookie banner must not suppress the page");
    assert.deepEqual(banner.elements.map((el) => el.label), ["Home", "Pricing", "Sign in", "Buy now", "Accept cookies"]);
    await evaluate('document.getElementById("buy").onclick = () => globalThis.pageActionClicked = true; true');
    assert.equal((await evaluate(click(banner.elements.find((el) => el.label === "Buy now").i))).ok, true);
    assert.equal(await evaluate("globalThis.pageActionClicked"), true);
    await set('<main><button>Buy now</button><button>Checkout</button></main><div role="alertdialog" style="position:fixed;right:10px;bottom:10px;width:300px;height:200px;background:white"><textarea aria-label="Message"></textarea><button>Send</button></div>');
    const chat = await snapshot();
    assert.equal(chat.scope, "page", "a corner widget must not suppress the page");
    assert.deepEqual(chat.elements.map((el) => el.label), ["Buy now", "Checkout", "Message", "Send"]);
    // A missing background-tab hit-test stack must not promote this widget.
    await evaluate('globalThis.savedHitTest = document.elementsFromPoint; document.elementsFromPoint = () => []; true');
    assert.equal((await snapshot()).scope, "page");
    await evaluate('document.elementsFromPoint = globalThis.savedHitTest; delete globalThis.savedHitTest; true');
    console.log("PASS modeless cookie/chat widgets preserve indexed page actions, including absent hit tests");
  }

  if (suite === "all" || suite === "audit-r2") {
    await set('<label style="display:inline-block;position:relative;padding:8px;border:1px solid">Upload resume<input id="upload" type="file" aria-label="Upload resume" style="position:absolute;inset:0;opacity:0"></label><label style="display:inline-block;position:relative;width:80px;height:30px">Toggle<input id="toggle" type="checkbox" aria-label="Enable notifications" style="position:absolute;inset:0;opacity:0;width:80px;height:30px"></label>');
    const controls = await snapshot();
    assert.deepEqual(controls.elements.map((el) => el.label), ["Upload resume", "Enable notifications"], "transparent native hit targets must remain indexed");
    const toggle = controls.elements.find((el) => el.tag === "input[checkbox]");
    assert.equal((await evaluate(click(toggle.i))).ok, true);
    assert.equal(await evaluate('document.getElementById("toggle").checked'), true);
    const visible = vm.runInNewContext(declaration + "; isElementVisibleInPage");
    const selectorCode = source.slice(source.indexOf("function visibleSelectorInPage("), source.indexOf("/** Poll an explicit condition"));
    const selector = vm.runInNewContext(selectorCode + "; visibleSelectorInPage");
    const ready = (target) => evaluate(`(${selector.toString()})(${JSON.stringify(target)}, ${visible.toString()}${domArgument})`);
    assert.equal((await ready("#toggle")).met, true);
    await set('<button>Page action</button><div id="transparent-dialog" role="dialog" aria-modal="true" style="position:fixed;inset:0;opacity:0"><button>Hidden modal control</button></div>');
    assert.equal((await snapshot()).scope, "page", "a fully transparent dialog is not a visible modal");
    assert.equal((await ready("#transparent-dialog")).met, false, "a transparent container must not satisfy visible readiness");
    console.log("PASS transparent native inputs stay indexed/clickable/ready while transparent containers stay hidden");
  }

  if (suite === "all" || suite === "readiness") {
    const between = (first, last) => {
      const begin = source.indexOf(first);
      const end = source.indexOf(last, begin);
      assert.ok(begin >= 0 && end > begin, `missing source boundary: ${first}`);
      return source.slice(begin, end);
    };
    const tab = { status: "complete" };
    const context = vm.createContext({
      setTimeout, Date, TextEncoder, crypto,
      chrome: { tabs: { get: async () => tab }, storage: {session: (() => { const kept = {}; return {set: async (items) => Object.assign(kept, items), get: async (key) => (key in kept ? {[key]: kept[key]} : {})}; })()} },
      requireClientId: () => "test",
      checkTab: async () => {},
      send: async (_tabId, _method, params) => {
        try { return { result: { value: await evaluate(params.expression) } }; }
        catch (error) { return { exceptionDetails: { text: error.message } }; }
      },
    });
    vm.runInContext(
      between(start, "async function clickAt") +
      clickDeclaration +
      between("const sleep =", "/**\n * The page's readable text"), context,
    );
    const extension = (code) => vm.runInContext(code, context);
    const openDelayedDialog = async () => {
      await set(`<button id="open">Open dialog</button><main aria-hidden="true">${buttons(260)}</main>`);
      await evaluate(`(() => {
        window.clicks = 0;
        document.getElementById('open').onclick = () => {
          window.clicks++;
          setTimeout(() => {
            const modal = document.createElement('div');
            modal.setAttribute('role', 'dialog');
            modal.style.cssText = 'position:fixed;inset:0;background:white';
            modal.innerHTML = '<h1>Connect your Domain</h1><input aria-label="Domain"><button>Next</button>';
            document.body.append(modal);
          }, 1100);
        };
      })()`);
      const initial = await extension("snapshot(1)");
      const index = initial.elements.find((el) => el.label === "Open dialog").i;
      assert.equal((await evaluate(extension(`${clickName}(${index})`))).ok, true);
    };
    await openDelayedDialog();
    const before = Date.now();
    const result = await extension('withState({tabId:1,returnState:true,waitForSelector:"[role=dialog] button",waitTimeoutMs:3000},{ok:true})');
    const rendered = await evaluate("document.querySelector('[role=dialog] button') !== null");
    console.log(`post-click wait ${Date.now() - before}ms; Next=${result.snapshot.elements.some((el) => el.label === "Next")}; dialogRendered=${rendered}`);
    assert.equal(rendered, true, "snapshot returned before the delayed dialog rendered");
    assert.ok(result.snapshot.elements.some((el) => el.label === "Next"), "snapshot returned before the delayed dialog rendered");
    assert.equal(result.readiness.status, "met");
    assert.equal(result.snapshot.scope, "modal");
    assert.deepEqual(await evaluate("[window.clicks, document.querySelectorAll('[role=dialog]').length]"), [1, 1]);
    console.log("PASS delayed same-document dialog with 260 background controls, one click only");

    await openDelayedDialog();
    const timedOut = await extension('withState({tabId:1,returnState:true,waitForSelector:"[role=dialog] button",waitTimeoutMs:0},{ok:true})');
    assert.equal(timedOut.ok, true);
    assert.equal(timedOut.readiness.status, "timeout");
    const observed = await extension('waitForReadiness({tabId:1,waitForSelector:"[role=dialog] button",waitTimeoutMs:3000})');
    assert.equal(observed.status, "met");
    assert.ok((await extension("snapshot(1)")).elements.some((el) => el.label === "Next"));
    assert.deepEqual(await evaluate("[window.clicks, document.querySelectorAll('[role=dialog]').length]"), [1, 1]);
    console.log("PASS timeout preserves action success and read-only re-observation does not replay it");

    await set('<button id="ready">Ready</button>');
    tab.status = "loading";
    assert.equal((await extension('waitForReadiness({tabId:1,waitForSelector:"#ready",waitTimeoutMs:100})')).status, "met");
    tab.status = "complete";
    const unconfigured = await extension("withState({tabId:1,returnState:true},{ok:true})");
    assert.equal(unconfigured.readiness.status, "not_requested");
    console.log("PASS explicit condition independent of resource loading; no implicit SPA-readiness claim");

    await set('<div aria-hidden="true"><button id="aria-hidden">Hidden</button></div><div inert><button id="inert">Inert</button></div><div style="opacity:0"><button id="transparent">Transparent</button></div><button id="revealed" style="display:none">Soon</button>');
    for (const selector of ["#aria-hidden", "#inert", "#transparent"]) {
      assert.equal((await extension(`waitForReadiness({tabId:1,waitForSelector:${JSON.stringify(selector)},waitTimeoutMs:0})`)).status, "timeout");
    }
    await evaluate('setTimeout(() => { document.getElementById("revealed").style.display = "block"; }, 600); true');
    const hiddenStart = Date.now();
    assert.equal((await extension('waitForReadiness({tabId:1,waitForSelector:"#revealed",waitTimeoutMs:2000})')).status, "met");
    assert.ok(Date.now() - hiddenStart >= 450);
    console.log("PASS shared hidden/inert/opacity rules and delayed visible match");

    const invalid = await extension('withState({tabId:1,returnState:true,waitForSelector:"[",waitTimeoutMs:0},{ok:true})');
    assert.equal(invalid.ok, true);
    assert.equal(invalid.readiness.status, "error");
    assert.equal(invalid.readiness.error, "invalid CSS selector");
    const malicious = '[id="x"]); window.injected = true; //';
    assert.equal((await extension(`waitForReadiness({tabId:1,waitForSelector:${JSON.stringify(malicious)},waitTimeoutMs:0})`)).status, "error");
    assert.equal(await evaluate("window.injected"), undefined);
    console.log("PASS invalid CSS reported separately from action success; selector cannot inject script");
  }
  if (suite === 'secret-review' || suite === 'async-review') {
    const formBlock=source.slice(source.indexOf('// FORM_PAGE_START'),source.indexOf('// FORM_PAGE_END'));
    const helpers=source.slice(source.indexOf('function isElementVisibleInPage('),source.indexOf('\nasync function snapshot('));
    const api=vm.runInNewContext(helpers+formBlock+';({formSnapshot,fillFormFields})');
    const transport=(_tab,method,params)=>command(method,params);
    if(suite==='secret-review') {
      for(const auto of ['section-login current-password','one-time-code webauthn','section-card cc-csc','section-login new-password']) {
        await set('<label>Secure value<input autocomplete="'+auto+'" value="PRIVATE-SECRET"></label>');
        const view=await api.formSnapshot(1,transport);
        assert.equal(view.fields[0].secret,true,auto);
        assert.equal(JSON.stringify(view).includes('PRIVATE-SECRET'),false);
        assert.equal(JSON.stringify(await snapshot()).includes('PRIVATE-SECRET'),false,'general snapshot must also omit token-list secrets');
        await assert.rejects(()=>api.fillFormFields(1,view.snapshotId,[{index:0,value:'no'}],transport),/secure field/);
      }
      console.log('PASS autocomplete token-list secrets omitted and refused before mutation');
    } else {
      for(const schedule of ['queueMicrotask(fn)','setTimeout(fn,0)']) {
        await set('<label>Trigger<input id="trigger" type="checkbox"></label><label>Later<input id="later"></label>');
        await evaluate('document.getElementById("trigger").addEventListener("change",()=>{const fn=()=>{const l=document.createElement("label");l.innerHTML="Dependent<input required>";document.body.append(l);};'+schedule+';});true');
        let view=await api.formSnapshot(1,transport);
        let result=await api.fillFormFields(1,view.snapshotId,[{index:0,value:true},{index:1,value:'must stay empty'}],transport);
        assert.equal(result.status,'stopped',schedule); assert.equal(result.reason,'structure changed');
        assert.equal(await evaluate('document.getElementById("later").value'),'');
        await set('<label>Name<input id="name" value="old"></label>');
        await evaluate('document.getElementById("name").addEventListener("change",()=>{const fn=()=>document.getElementById("name").value="old";'+schedule+';});true');
        view=await api.formSnapshot(1,transport);
        result=await api.fillFormFields(1,view.snapshotId,[{index:0,value:'new'}],transport);
        assert.equal(result.status,'stopped',schedule); assert.equal(result.reason,'value not retained');
      }
      console.log('PASS microtask and timer dependent fields and reverted values stop the batch');
    }
  }
  if (suite === "all" || suite === "forms") {
    const { pathToFileURL } = await import("node:url");
    const fixture = path.join(root, "scripts/fixtures/application-form.html");
    const formBlock = source.slice(source.indexOf("// FORM_PAGE_START"), source.indexOf("// FORM_PAGE_END"));
    const helpers = source.slice(source.indexOf("function isElementVisibleInPage("), source.indexOf("\nasync function snapshot("));
    assert.ok(formBlock.includes("function formEngine("), "form page script missing");
    const formApi = vm.runInNewContext(`${helpers}\n${formBlock}\n({ formSnapshot, fillFormFields })`, { setTimeout, clearTimeout });
    const transport = (_tab, method, params) => command(method, params);
    transport.trustedInput = true;
    const raw = async (expression) => {
      const result = await command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      assert.ok(!result.exceptionDetails, JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    const openFixture = async () => {
      await command("Page.navigate", { url: pathToFileURL(fixture).href });
      for (let n = 0; n < 50; n++) {
        try {
          if (await raw("document.readyState === 'complete' && !!document.getElementById('full-name')")) return;
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("application form fixture did not load");
    };
    const watchEvents = () => raw(`window.formEvents={input:0,change:0,submit:0,keydown:0};
      for (const kind of ["input","change","submit","keydown"]) document.addEventListener(kind, () => window.formEvents[kind]++, true);
      true`);
    const field = (view, name) => view.fields.find((item) => item.name === name);
    const valueOf = (id) => raw(`document.getElementById(${JSON.stringify(id)}).value`);
    await openFixture();
    await watchEvents();
    const uploadBefore = await snapshot();
    const view = await formApi.formSnapshot(1, transport);
    assert.equal(await raw("document.__deskhandUploadSnapshot.nonce"), uploadBefore.uploadIdentity.nonce);
    assert.equal(view.framesNotInspected, true);
    assert.match(view.framesMessage, /use browser_frames/);
    const dumped = JSON.stringify(view);
    for (const secret of ["s3cret-value", "123456", "FRAME-SECRET", "Careers home"]) assert.equal(dumped.includes(secret), false, secret);
    assert.equal(view.fields.some((item) => "x" in item || "y" in item), false);
    const fullName = field(view, "Full name");
    assert.equal(fullName.name, "Full name");
    assert.equal(fullName.value, "Wrong Person");
    assert.equal(field(view, "Phone").name, "Phone");
    assert.equal(field(view, "Phone").value, "");
    const badEmail = field(view, "Contact email");
    assert.equal(badEmail.required, true);
    assert.equal(badEmail.invalid, true);
    assert.match(badEmail.validation, /valid email/i);
    assert.equal(field(view, "Password").secret, true);
    assert.equal(field(view, "Password").value, undefined);
    assert.equal(field(view, "Verification code").unsupported, "secure field");
    assert.equal(field(view, "Resume").unsupported, "file input");
    assert.equal(field(view, "Apply")?.unsupported, "submit control", view.fields.map((item) => `${item.name}:${item.type}`).join(", "));
    assert.equal(field(view, "School").type, "combobox");
    assert.equal(field(view, "School").editable, false);
    assert.equal(field(view, "School").value, "State University");
    assert.equal(field(view, "School").unsupported, undefined);
    assert.equal(field(view, "Visa country"), undefined);
    console.log("PASS form snapshot separates labels from values and reports frames, secrets, and unsupported controls");

    const eight = ["Full name", "Last name", "Email", "Phone", "Years", "Summary", "Remote", "Role"].map((name) => field(view, name));
    assert.equal(eight.length, 8);
    const eightValues = ["Ada Lovelace", "Febi", "ada@example.com", "555-0100", "5", "Builds reliable form fills.", true, "eng"];
    const entries = eight.map((item, index) => ({ index: item.index, value: eightValues[index] }));
    let result = await formApi.fillFormFields(1, view.snapshotId, entries, transport);
    assert.equal(result.status, "filled");
    assert.equal(result.count, 8);
    assert.deepEqual(await raw("window.formEvents"), { input: 8, change: 8, submit: 0, keydown: 0 });
    assert.equal(await valueOf("full-name"), "Ada Lovelace");
    assert.equal(await valueOf("last-name"), "Febi");
    assert.equal(await valueOf("email"), "ada@example.com");
    assert.equal(await valueOf("phone"), "555-0100");
    assert.equal(await valueOf("years"), "5");
    assert.equal(await valueOf("summary"), "Builds reliable form fills.");
    assert.equal(await raw("document.getElementById('remote').checked"), true);
    assert.equal(await valueOf("role"), "eng");
    console.log("PASS eight independent fields retain values with no submit");

    await raw("window.formEvents={input:0,change:0,submit:0,keydown:0}; true");
    const refused = [field(view, "Full name"), field(view, "Password"), field(view, "Resume"), field(view, "Apply"), field(view, "School")];
    await assert.rejects(() => formApi.fillFormFields(1, view.snapshotId, refused.map((item) => ({ index: item.index, value: item.name === "School" ? "Other" : "nope" })), transport), /secure field|file input|submit control|custom control/);
    assert.deepEqual(await raw("window.formEvents"), { input: 0, change: 0, submit: 0, keydown: 0 });
    assert.equal(await valueOf("full-name"), "Ada Lovelace");
    assert.equal(await valueOf("password"), "s3cret-value");
    console.log("PASS secure, file, submit, and custom controls refuse before mutation");

    const yes = view.fields.find((item) => item.group === "auth" && item.option === "yes");
    const no = view.fields.find((item) => item.group === "auth" && item.option === "no");
    await assert.rejects(() => formApi.fillFormFields(1, view.snapshotId, [{ index: yes.index, value: "yes" }, { index: no.index, value: "no" }], transport), /radio group/);
    await assert.rejects(() => formApi.fillFormFields(1, view.snapshotId, [{ index: yes.index, value: "no" }], transport), /not its option/);
    await assert.rejects(() => formApi.fillFormFields(1, view.snapshotId, [{ index: field(view, "Role").index, value: "ceo" }], transport), /not an option/);
    assert.equal(await raw("document.querySelector('input[value=yes]').checked"), false);
    result = await formApi.fillFormFields(1, view.snapshotId, [{ index: yes.index, value: "yes" }], transport);
    assert.equal(result.status, "filled");
    assert.equal(await raw("document.querySelector('input[value=yes]').checked"), true);
    assert.equal(await raw("document.querySelector('input[value=no]').checked"), false);
    result = await formApi.fillFormFields(1, view.snapshotId, [{ index: field(view, "Skills").index, value: ["py", "js"] }], transport);
    assert.equal(result.status, "filled");
    assert.deepEqual(await raw("Array.from(document.getElementById('skills').selectedOptions, option => option.value).sort()"), ["js", "py"]);
    await assert.rejects(() => formApi.fillFormFields(1, view.snapshotId, [{ index: field(view, "Locked").index, value: "changed" }], transport), /disabled/);
    assert.equal(await valueOf("locked"), "keep");
    console.log("PASS radio, select, multiple, and disabled plans are validated before mutation");

    const startDate = field(view, "Start date");
    assert.equal(startDate.type, "date");
    assert.equal(startDate.value, "");
    assert.equal(startDate.format, "YYYY-MM-DD");
    assert.equal(field(view, "Start time").format, "HH:MM");
    assert.equal(field(view, "Graduation month").value, "2025-05");
    assert.equal(field(view, "Graduation month").format, "YYYY-MM");
    assert.equal(startDate.unsupported, undefined);
    await raw("window.formEvents={input:0,change:0,submit:0,keydown:0}; true");
    for (const [name, value] of [["Start date", "12/01/2026"], ["Start date", "2026-02-30"], ["Start time", "9:30pm"], ["Graduation month", "2026-13"], ["Start date", 20261201]]) {
      await assert.rejects(() => formApi.fillFormFields(1, view.snapshotId, [{ index: field(view, name).index, value }], transport), /needs|unsupported value/, `${name}=${value}`);
    }
    assert.deepEqual(await raw("window.formEvents"), { input: 0, change: 0, submit: 0, keydown: 0 });
    assert.equal(await valueOf("start-date"), "");
    result = await formApi.fillFormFields(1, view.snapshotId, [
      { index: startDate.index, value: "2026-12-01" },
      { index: field(view, "Start time").index, value: "09:30" },
      { index: field(view, "Graduation month").index, value: "2026-06" },
    ], transport);
    assert.equal(result.status, "filled");
    assert.equal(await valueOf("start-date"), "2026-12-01");
    assert.equal(await valueOf("start-time"), "09:30");
    assert.equal(await valueOf("grad-month"), "2026-06");
    assert.deepEqual(await raw("window.formEvents"), { input: 3, change: 3, submit: 0, keydown: 0 });
    result = await formApi.fillFormFields(1, view.snapshotId, [{ index: startDate.index, value: "" }], transport);
    assert.equal(result.status, "filled");
    assert.equal(await valueOf("start-date"), "");
    console.log("PASS date, time and month inputs are format-checked, filled, read back and clearable");

    await raw("window.formEvents={input:0,change:0,submit:0,keydown:0}; true");
    result = await formApi.fillFormFields(1, view.snapshotId, [
      { index: field(view, "Visa needed").index, value: true },
      { index: field(view, "Notes").index, value: "should not land" },
    ], transport);
    assert.equal(result.status, "stopped");
    assert.equal(result.reason, "structure changed");
    assert.equal(result.rollback, false);
    assert.equal(JSON.stringify(result.applied), JSON.stringify([field(view, "Visa needed").index]));
    assert.equal(JSON.stringify(result.remaining), JSON.stringify([field(view, "Notes").index]));
    assert.equal(result.newFields.some((item) => item.name === "Visa country" && item.required === true), true);
    assert.equal(await valueOf("notes"), "");
    assert.equal(await raw("document.getElementById('visa-country').required"), true);
    assert.deepEqual(await raw("window.formEvents.submit"), 0);
    console.log("PASS a new required dependent field stops the batch without a rollback");

    const bad = await formApi.formSnapshot(1, transport);
    assert.equal(field(bad, "Full name").name, "Full name");
    assert.equal(field(bad, "Full name").value, "Ada Lovelace");
    const contact = bad.fields.find((item) => item.name === "Contact email");
    result = await formApi.fillFormFields(1, bad.snapshotId, [{ index: contact.index, value: "still-bad" }], transport);
    assert.equal(result.status, "filled");
    assert.match(result.validation[0].message, /valid email/i);
    assert.equal(await valueOf("bad-email"), "still-bad");
    console.log("PASS retained invalid values are reported without being hidden");

    await assert.rejects(() => formApi.fillFormFields(1, view.snapshotId, [{ index: fullName.index, value: "Stale" }], transport), /stale/);
    await raw("document.getElementById('full-name').after(document.getElementById('full-name').cloneNode(true)); true");
    await assert.rejects(() => formApi.fillFormFields(1, bad.snapshotId, [{ index: bad.fields.find((item) => item.name === "Full name").index, value: "Clone" }], transport), /cloned|replaced|stale/);
    assert.equal(await raw("document.querySelectorAll('#full-name')[0].value"), "Ada Lovelace");
    await raw("const node = document.querySelector('#last-name'); node.replaceWith(node.cloneNode(true)); true");
    await assert.rejects(() => formApi.fillFormFields(1, bad.snapshotId, [{ index: bad.fields.find((item) => item.name === "Last name").index, value: "Replacement" }], transport), /cloned|replaced|stale/);
    assert.equal(await valueOf("last-name"), "Febi");
    console.log("PASS stale, cloned, and replaced targets fail closed");

    await command("Page.navigate", { url: "about:blank" });
    for (let n = 0; n < 50; n++) {
      try { if (await raw("location.href === 'about:blank' && document.readyState === 'complete'")) break; } catch {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await assert.rejects(() => formApi.fillFormFields(1, bad.snapshotId, [{ index: 0, value: "After navigation" }], transport), /stale/);
    console.log("PASS navigation drops the form snapshot identity");

    await raw(`document.body.innerHTML = ${JSON.stringify(`
      <div id="school" role="combobox" aria-label="School" style="position:absolute;top:20px;left:20px;width:240px;height:36px;line-height:36px">State</div>
      <input id="country" role="combobox" aria-label="Country" aria-controls="countries" value="" style="position:absolute;top:140px;left:20px;width:240px;height:32px">
      <div id="countries" role="listbox" hidden style="position:absolute;top:180px;left:20px;width:240px;background:white"></div>
      <div id="city" role="combobox" aria-label="City" aria-controls="cities" style="position:absolute;top:280px;left:20px;width:240px;height:36px;line-height:36px">Lyon</div>
      <div id="cities" role="listbox" hidden style="position:absolute;top:320px;left:20px;width:240px;background:white"><div role="option" style="height:28px">Paris</div></div>
      <div id="untouched" role="combobox" aria-label="Untouched" style="position:absolute;top:420px;left:20px;width:240px;height:36px">Keep</div>
    `)};
    document.getElementById("school").addEventListener("click", (event) => {
      window.schoolClicks = (window.schoolClicks || 0) + 1;
      window.schoolTrusted = event.isTrusted;
      if (document.getElementById("school-list")) return;
      const list = document.createElement("div");
      list.id = "school-list";
      list.setAttribute("role", "listbox");
      list.style.cssText = "position:absolute;top:64px;left:20px;width:240px;background:white;z-index:2";
      for (const name of ["State University", "Other School"]) {
        const option = document.createElement("div");
        option.setAttribute("role", "option");
        option.textContent = name;
        option.style.height = "28px";
        option.addEventListener("click", () => {
          document.getElementById("school").textContent = name;
          list.remove();
        });
        list.append(option);
      }
      const closed = document.createElement("div");
      closed.setAttribute("role", "option");
      closed.setAttribute("aria-disabled", "true");
      closed.textContent = "Closed";
      closed.style.height = "28px";
      closed.addEventListener("click", () => { document.getElementById("school").dataset.closed = "1"; });
      list.append(closed);
      document.body.append(list);
    });
    const country = document.getElementById("country");
    const countryList = document.getElementById("countries");
    country.addEventListener("input", () => {
      const query = country.value;
      setTimeout(() => {
        countryList.hidden = false;
        countryList.replaceChildren();
        for (const name of ["Canada", "Cameroon", "Germany", "Mexico", "Mexico"]) {
          if (!name.toLowerCase().includes(query.trim().toLowerCase())) continue;
          const option = document.createElement("div");
          option.setAttribute("role", "option");
          option.textContent = name;
          option.style.height = "28px";
          option.addEventListener("click", () => {
            country.value = name;
            country.dataset.chosen = name;
            countryList.hidden = true;
          });
          countryList.append(option);
        }
      }, 300);
    });
    document.getElementById("city").addEventListener("click", () => { document.getElementById("cities").hidden = false; });
    document.querySelector("#cities [role=option]").addEventListener("click", () => {
      document.getElementById("city").textContent = "Wrong";
      document.getElementById("cities").hidden = true;
    });
    window.entered = 0; window.submitted = 0;
    document.addEventListener("keydown", (event) => { if (event.key === "Enter") window.entered++; if (event.key === "Escape") window.escaped = (window.escaped || 0) + 1; }, true);
    document.addEventListener("submit", () => { window.submitted++; }, true);
    true`);
    let combo = await formApi.formSnapshot(1, transport);
    const school = field(combo, "School");
    const countryField = field(combo, "Country");
    assert.equal(school.type, "combobox");
    assert.equal(school.editable, false);
    assert.equal(school.value, "State");
    assert.equal(school.unsupported, undefined);
    assert.equal(countryField.type, "combobox");
    assert.equal(countryField.editable, true);
    assert.equal(countryField.value, "");
    await assert.rejects(() => formApi.fillFormFields(1, combo.snapshotId, [{ index: school.index, value: "   " }], transport), /option text/);
    result = await formApi.fillFormFields(1, combo.snapshotId, [
      { index: school.index, value: "Other School" },
      { index: countryField.index, value: "Canada" },
    ], transport);
    assert.equal(result.status, "filled", JSON.stringify(result));
    assert.equal(result.count, 2);
    assert.equal(await raw("document.getElementById('school').textContent"), "Other School");
    assert.equal(await raw("document.getElementById('country').value"), "Canada");
    assert.equal(await raw("window.schoolTrusted"), true);
    assert.equal(await raw("window.entered"), 0);
    assert.equal(await raw("window.submitted"), 0);
    console.log("PASS combobox snapshot and exact option fill do not submit");

    combo = await formApi.formSnapshot(1, transport);
    result = await formApi.fillFormFields(1, combo.snapshotId, [{ index: field(combo, "Country").index, value: "Narnia" }], transport);
    assert.equal(result.status, "stopped");
    assert.match(result.reason, /no matching option/);
    assert.match(result.reason, /typed filter text may remain/);
    assert.equal(result.original, "Canada");
    assert.equal(result.options.includes("Narnia"), false);
    assert.equal(await raw("document.getElementById('country').dataset.chosen"), "Canada");
    result = await formApi.fillFormFields(1, combo.snapshotId, [{ index: field(combo, "Country").index, value: "Mexico" }], transport);
    assert.equal(result.status, "stopped");
    assert.match(result.reason, /several matching options/);
    assert.equal(result.options.filter((text) => text === "Mexico").length, 2);
    assert.equal(await raw("document.getElementById('country').dataset.chosen"), "Canada");
    result = await formApi.fillFormFields(1, combo.snapshotId, [{ index: field(combo, "School").index, value: "Closed" }], transport);
    assert.equal(result.status, "stopped");
    assert.match(result.reason, /no matching option/);
    assert.equal(result.options.includes("Closed"), false);
    assert.equal(await raw("document.getElementById('school').dataset.closed"), undefined);
    assert.equal(await raw("window.entered"), 0);
    assert.ok(await raw("window.escaped") >= 1);
    console.log("PASS missing, ambiguous, and disabled combobox options stop without a guess");

    combo = await formApi.formSnapshot(1, transport);
    result = await formApi.fillFormFields(1, combo.snapshotId, [{ index: field(combo, "City").index, value: "Paris" }], transport);
    assert.equal(result.status, "stopped");
    assert.equal(result.reason, "value not retained");
    assert.equal(result.mismatch.expected, "Paris");
    assert.equal(result.mismatch.observed, "Wrong");
    console.log("PASS combobox readback mismatch is reported");

    const zen = (tab, method, params) => {
      if (method !== "Runtime.evaluate") throw new Error(`${method} is not available in Zen`);
      return command(method, params);
    };
    const zenView = await formApi.formSnapshot(1, zen);
    assert.equal(field(zenView, "Untouched").unsupported, "needs real browser input");
    await assert.rejects(() => formApi.fillFormFields(1, zenView.snapshotId, [{ index: field(zenView, "Untouched").index, value: "Keep" }], zen), /real browser input/);
    assert.equal(await raw("document.getElementById('untouched').textContent"), "Keep");
    console.log("PASS Zen transport refuses a combobox before changing it");
  }
  if (suite === "all" || suite === "fill") {
    const formBlock = source.slice(source.indexOf("// FORM_PAGE_START"), source.indexOf("// FORM_PAGE_END"));
    const helpers = source.slice(source.indexOf("function isElementVisibleInPage("), source.indexOf("\nasync function snapshot("));
    const formApi = vm.runInNewContext(`${helpers}\n${formBlock}\n({ formSnapshot, fillFormFields })`, { setTimeout, clearTimeout });
    const transport = (_tab, method, params) => command(method, params);
    transport.trustedInput = true;
    const raw = async (expression) => {
      const result = await command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      assert.ok(!result.exceptionDetails, JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    const set = (html) => raw(`document.body.innerHTML = ${JSON.stringify(html)}; true`);
    await set('<span id="title" contenteditable="true" aria-label="Title">Old title</span><div role="combobox" aria-label="School">State</div>');
    await raw(`document.getElementById("title").addEventListener("input", (event) => { event.target.contentEditable = "false"; }); true`);
    let view = await formApi.formSnapshot(1, transport);
    assert.equal(view.fields.find((item) => item.name === "School").type, "combobox");
    assert.equal(view.fields.find((item) => item.name === "School").editable, false);
    assert.equal(view.fields.find((item) => item.name === "School").unsupported, undefined);
    const title = view.fields.find((item) => item.name === "Title");
    assert.equal(title.type, "contenteditable");
    assert.equal(title.unsupported, undefined);
    assert.equal(title.value, "Old title");
    let result = await formApi.fillFormFields(1, view.snapshotId, [{ index: title.index, value: "New title" }], transport);
    assert.equal(result.status, "filled", JSON.stringify(result));
    assert.equal(result.matches, null);
    assert.match(result.note, /stopped editing/);
    assert.equal(await raw(`document.getElementById("title").textContent`), "New title");
    assert.equal(await raw(`document.getElementById("title").isContentEditable`), false);
    console.log("PASS inline editor keeps a fill that locked the field");

    await set('<span id="title" contenteditable="true" aria-label="Title">Old title</span>');
    await raw(`document.getElementById("title").addEventListener("input", () => {
      const current = document.getElementById("title");
      const next = document.createElement("span");
      next.id = "title";
      next.textContent = current.textContent;
      current.replaceWith(next);
    }); true`);
    view = await formApi.formSnapshot(1, transport);
    const swapping = view.fields.find((item) => item.name === "Title");
    result = await formApi.fillFormFields(1, view.snapshotId, [{ index: swapping.index, value: "Swapped title" }], transport);
    assert.equal(result.status, "filled", JSON.stringify(result));
    assert.equal(result.matches, null);
    assert.match(result.note, /replaced the element/);
    assert.equal(await raw(`document.getElementById("title").textContent`), "Swapped title");
    console.log("PASS inline editor keeps a fill after the page replaces the element");

    await set('<div id="notes" contenteditable="true" aria-label="Notes">draft</div>');
    view = await formApi.formSnapshot(1, transport);
    const notes = view.fields.find((item) => item.name === "Notes");
    result = await formApi.fillFormFields(1, view.snapshotId, [{ index: notes.index, value: "final notes" }], transport);
    assert.equal(result.status, "filled", JSON.stringify(result));
    assert.equal(result.note, undefined);
    assert.equal(await raw(`document.getElementById("notes").textContent`), "final notes");
    console.log("PASS contenteditable fill reads the value back");

    // React learns a checkbox or radio from its click, comparing the node against
    // a value it tracks through an instance `checked` setter. The page below
    // keeps that contract, and a re-render writes the page state back to the DOM.
    await set('<label>Remote <input id="remote" type="checkbox"></label><label>Yes <input id="yes" type="radio" name="auth" value="yes"></label><label>No <input id="no" type="radio" name="auth" value="no"></label>');
    await raw(`(() => {
      const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "checked");
      const state = { remote: false, auth: "" };
      const inputs = Array.from(document.querySelectorAll("input"));
      const tracked = new Map();
      const render = () => {
        for (const el of inputs) el.checked = el.type === "radio" ? state.auth === el.value : state.remote;
      };
      for (const el of inputs) {
        tracked.set(el, false);
        Object.defineProperty(el, "checked", {
          configurable: true,
          get() { return proto.get.call(this); },
          set(value) { tracked.set(this, !!value); proto.set.call(this, value); },
        });
        el.addEventListener("click", () => {
          const now = proto.get.call(el);
          if (now === tracked.get(el)) return;
          tracked.set(el, now);
          if (el.type === "radio") state.auth = el.value; else state.remote = now;
          render();
        });
      }
      window.reactLike = { state, render };
      return true;
    })()`);
    view = await formApi.formSnapshot(1, transport);
    result = await formApi.fillFormFields(1, view.snapshotId, [
      { index: view.fields.find((item) => item.name === "Remote").index, value: true },
      { index: view.fields.find((item) => item.group === "auth" && item.option === "yes").index, value: "yes" },
    ], transport);
    assert.equal(result.status, "filled", JSON.stringify(result));
    assert.deepEqual(await raw("window.reactLike.state"), { remote: true, auth: "yes" }, "the page must learn the checkbox and radio from the fill");
    await raw("window.reactLike.render(); true");
    assert.deepEqual(await raw("[remote.checked, yes.checked, no.checked]"), [true, true, false], "a re-render must keep the fill");
    console.log("PASS checkbox and radio fills reach a page that tracks them by click");
  }
  if (suite === "all" || suite === "frames") {
    const http = await import("node:http");
    const fixtures = path.join(root, "scripts/fixtures/frames");
    const pages = Object.fromEntries(["parent.html", "child-a.html", "child-b.html", "child-next.html", "nested-parent.html"].map((name) => [
      "/" + name,
      fs.readFileSync(path.join(fixtures, name)),
    ]));
    const cross = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><label>Full name <input value=\"CROSS-SECRET\"></label>");
    });
    const site = http.createServer((req, res) => {
      const name = new URL(req.url, "http://127.0.0.1").pathname;
      const body = pages[name];
      res.writeHead(body ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
      res.end(body || "missing");
    });
    await new Promise((resolve) => cross.listen(0, "127.0.0.1", resolve));
    await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
    try {
      const formBlock = source.slice(source.indexOf("// FORM_PAGE_START"), source.indexOf("// FORM_PAGE_END"));
      const helpers = source.slice(source.indexOf("function isElementVisibleInPage("), source.indexOf("\nasync function snapshot("));
      const formApi = vm.runInNewContext(`${helpers}\n${formBlock}\n({ formSnapshot, fillFormFields, listFrames, frameSnapshot, frameFill })`, { URL });
      const transport = (_tab, method, params) => command(method, params);
      const raw = async (expression) => {
        const result = await command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
        assert.ok(!result.exceptionDetails, JSON.stringify(result.exceptionDetails));
        return result.result.value;
      };
      const parentURL = `http://127.0.0.1:${site.address().port}/parent.html?token=PARENT-SECRET`;
      await command("Page.navigate", { url: parentURL });
      for (let n = 0; n < 50; n++) {
        try {
          if (await raw("document.getElementById('a')?.contentDocument?.getElementById('full-name') && document.getElementById('b')?.contentDocument?.getElementById('full-name') && document.getElementById('srcdoc')?.contentDocument?.getElementById('srcdoc-name')")) break;
        } catch {}
        if (n === 49) throw new Error("frame fixture did not load");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await raw(`document.getElementById('cross').src = ${JSON.stringify(`http://127.0.0.1:${cross.address().port}/embed?token=CROSS-SECRET`)}`);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const listed = await formApi.listFrames(1, transport);
      const dumped = JSON.stringify(listed.frames);
      for (const secret of ["PARENT-SECRET", "CROSS-SECRET", "OPAQUE-SECRET", "SHADOW-SECRET", "child-secret", "token=", "654321"]) {
        assert.equal(dumped.includes(secret), false, secret);
      }
      assert.equal(listed.frames.some((frame) => "x" in frame || "y" in frame), false);
      const byTitle = (title) => listed.frames.find((frame) => frame.title === title);
      const nested=byTitle("Nested child");
      const sandboxSame=byTitle("Same-origin sandbox");
      assert.ok(nested,"nested fixture must be loaded"); assert.ok(sandboxSame);
      assert.equal(nested.supported,false); assert.match(nested.reason,/nested frame/);
      assert.equal(sandboxSame.supported,false); assert.match(sandboxSame.reason,/sandboxed frame/);
      let worldsCreated=0;
      const refuseTransport=(tab,method,params)=>{if(method==='Page.createIsolatedWorld')worldsCreated++;return transport(tab,method,params);};
      await assert.rejects(()=>formApi.frameSnapshot(1,nested.frameId,refuseTransport),/nested frame/);
      await assert.rejects(()=>formApi.frameSnapshot(1,sandboxSame.frameId,refuseTransport),/sandboxed frame/);
      assert.equal(worldsCreated,0);
      console.log('PASS nested and same-origin sandboxed frames refuse before isolated-world creation');
      const siblingA = byTitle("Sibling A");
      const siblingB = byTitle("Sibling B");
      const srcdoc = byTitle("Srcdoc form");
      const opaque = byTitle("Opaque sandbox");
      const shadow = byTitle("Closed shadow");
      const crossFrame = byTitle("Cross origin");
      assert.equal(siblingA.supported, true, JSON.stringify(siblingA));
      assert.equal(siblingB.supported, true);
      assert.equal(srcdoc.supported, true, JSON.stringify(srcdoc));
      assert.equal(srcdoc.srcdoc, true);
      assert.equal(opaque.supported, false, JSON.stringify(opaque));
      assert.match(opaque.reason, /opaque/);
      assert.equal(shadow.supported, false, JSON.stringify(shadow));
      assert.match(shadow.reason, /closed shadow/);
      assert.equal(crossFrame.supported, false, JSON.stringify(crossFrame));
      assert.match(crossFrame.reason, /cross-origin|did not load/);
      assert.equal(siblingA.path.includes("?"), false);
      console.log("PASS frame list identifies same-origin siblings and srcdoc, and refuses opaque, closed-shadow, and cross-origin frames");

      const parentView = await formApi.formSnapshot(1, transport);
      assert.equal(parentView.framesNotInspected, true);
      assert.equal(parentView.fields.find((field) => field.name === "Full name").value, "Parent Person");
      const childView = await formApi.frameSnapshot(1, siblingA.frameId, transport);
      assert.equal(childView.state.frameId, siblingA.frameId);
      assert.equal(childView.state.fields.find((field) => field.name === "Full name").value, "Child A");
      assert.equal(JSON.stringify(childView.state).includes("child-secret"), false);
      assert.equal(JSON.stringify(childView.state).includes("654321"), false);
      const siblingView = await formApi.frameSnapshot(1, siblingB.frameId, transport);
      assert.equal(siblingView.state.fields.find((field) => field.name === "Full name").value, "Child B");
      await assert.rejects(() => formApi.frameFill(1, siblingB.frameId, childView.state.snapshotId, [{ index: childView.state.fields.find((field) => field.name === "Full name").index, value: "Crossed" }], childView.frame, transport), /replaced or navigated|different frame|stale/);
      assert.equal(await raw("document.getElementById('a').contentDocument.getElementById('full-name').value"), "Child A");
      assert.equal(await raw("document.getElementById('b').contentDocument.getElementById('full-name').value"), "Child B");
      assert.equal(await raw("document.getElementById('parent-name').value"), "Parent Person");
      console.log("PASS identical labels stay in the selected frame and a sibling token does not cross");

      const name = childView.state.fields.find((field) => field.name === "Full name");
      const notes = childView.state.fields.find((field) => field.name === "Notes");
      let filled = await formApi.frameFill(1, siblingA.frameId, childView.state.snapshotId, [{ index: name.index, value: "Ada Lovelace" }, { index: notes.index, value: "Kept" }], childView.frame, transport);
      assert.equal(filled.status, "filled");
      assert.equal(await raw("document.getElementById('a').contentDocument.getElementById('full-name').value"), "Ada Lovelace");
      assert.equal(await raw("document.getElementById('b').contentDocument.getElementById('notes').value"), "Stay B");
      assert.equal(await raw("document.getElementById('parent-name').value"), "Parent Person");
      assert.equal(await raw("window.parentSubmits"), 0);
      assert.equal(await raw("document.getElementById('a').contentDocument.defaultView.formEvents.submit"), 0);
      console.log("PASS child fill leaves the parent, sibling, and submit count unchanged");

      const secure = ["Password", "Verification code", "Resume", "Apply"].map((label) => childView.state.fields.find((field) => field.name === label));
      await assert.rejects(() => formApi.frameFill(1, siblingA.frameId, childView.state.snapshotId, secure.map((field) => ({ index: field.index, value: field.name === "Resume" ? "x" : "nope" })), childView.frame, transport), /secure field|file input|submit control/);
      assert.equal(await raw("document.getElementById('a').contentDocument.getElementById('password').value"), "child-secret");
      assert.equal(await raw("document.getElementById('a').contentDocument.defaultView.formEvents.submit"), 0);
      assert.equal(await raw("window.parentSubmits"), 0);
      console.log("PASS frame password, code, file, and submit controls are refused before mutation");

      const fresh = await formApi.frameSnapshot(1, siblingA.frameId, transport);
      const freshVisa = fresh.state.fields.find((field) => field.name === "Visa needed");
      const freshNotes = fresh.state.fields.find((field) => field.name === "Notes");
      filled = await formApi.frameFill(1, siblingA.frameId, fresh.state.snapshotId, [
        { index: freshVisa.index, value: true },
        { index: freshNotes.index, value: "should not land" },
      ], fresh.frame, transport);
      assert.equal(filled.status, "stopped");
      assert.equal(filled.rollback, false);
      assert.equal(JSON.stringify(filled.applied), JSON.stringify([freshVisa.index]));
      assert.equal(JSON.stringify(filled.remaining), JSON.stringify([freshNotes.index]));
      assert.equal(await raw("document.getElementById('a').contentDocument.getElementById('notes').value"), "Kept");
      assert.equal(await raw("document.getElementById('a').contentDocument.getElementById('visa-country').required"), true);
      console.log("PASS a frame's new dependent field stops the batch without replay or rollback");

      const src = await formApi.frameSnapshot(1, srcdoc.frameId, transport);
      const srcName = src.state.fields.find((field) => field.name === "Full name");
      filled = await formApi.frameFill(1, srcdoc.frameId, src.state.snapshotId, [{ index: srcName.index, value: "Srcdoc Ada" }], src.frame, transport);
      assert.equal(filled.status, "filled");
      assert.equal(await raw("document.getElementById('srcdoc').contentDocument.getElementById('srcdoc-name').value"), "Srcdoc Ada");
      assert.equal(await raw("document.getElementById('parent-name').value"), "Parent Person");
      console.log("PASS same-origin srcdoc can be snapshotted and filled");

      await assert.rejects(() => formApi.frameSnapshot(1, opaque.frameId, transport), /opaque/);
      await assert.rejects(() => formApi.frameSnapshot(1, shadow.frameId, transport), /closed shadow/);
      await assert.rejects(() => formApi.frameSnapshot(1, crossFrame.frameId, transport), /cross-origin|did not load|opaque|not inspectable/);
      assert.equal(await raw("document.getElementById('parent-name').value"), "Parent Person");
      console.log("PASS unsupported frames refuse before a child snapshot");

      const beforeNav = await formApi.frameSnapshot(1, siblingB.frameId, transport);
      await raw("document.getElementById('b').src = 'child-next.html'");
      for (let n = 0; n < 50; n++) {
        try {
          if (await raw("document.getElementById('b').contentDocument?.getElementById('full-name')?.value === 'After navigation'")) break;
        } catch {}
        if (n === 49) throw new Error("child navigation did not commit");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await assert.rejects(() => formApi.frameFill(1, siblingB.frameId, beforeNav.state.snapshotId, [{ index: 0, value: "Mutated" }], beforeNav.frame, transport), /replaced or navigated|document changed|stale/);
      assert.equal(await raw("document.getElementById('b').contentDocument.getElementById('full-name').value"), "After navigation");
      console.log("PASS child navigation after a snapshot is refused before mutation");

      const replaced = await formApi.frameSnapshot(1, siblingA.frameId, transport);
      await raw(`const next = document.createElement('iframe'); next.id = 'a'; next.title = 'Sibling A'; next.src = 'child-a.html'; next.style.cssText = 'width:480px;height:260px;border:0'; document.getElementById('a').replaceWith(next); true`);
      for (let n = 0; n < 50; n++) {
        try {
          if (await raw("document.getElementById('a').contentDocument?.getElementById('full-name')?.value === 'Child A'")) break;
        } catch {}
        if (n === 49) throw new Error("replacement frame did not load");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await assert.rejects(() => formApi.frameFill(1, siblingA.frameId, replaced.state.snapshotId, [{ index: 0, value: "Replaced" }], replaced.frame, transport), /replaced or navigated|unknown frame|stale/);
      assert.equal(await raw("document.getElementById('a').contentDocument.getElementById('full-name').value"), "Child A");
      assert.equal(await raw("window.parentSubmits"), 0);
      console.log("PASS replacing the iframe refuses the old frame token before mutation");
    } finally {
      cross.close();
      site.close();
    }
  }
} finally {
  socket?.close();
  const exited = chrome.pid && chrome.exitCode === null && chrome.signalCode === null
    ? new Promise((resolve) => chrome.once("exit", resolve)) : null;
  if (chrome.pid) {
    try {
      // POSIX Chromium children can outlive their launcher and keep writing.
      // Signal only this test's private process group, even after launcher exit.
      if (process.platform === "win32") chrome.kill();
      else process.kill(-chrome.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  if (exited) await exited;
  // Children can release profile files a moment after the group is terminated.
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
