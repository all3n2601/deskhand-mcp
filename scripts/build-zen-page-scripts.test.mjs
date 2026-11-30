// The Zen extension reuses the Chrome extension's page readers verbatim, so a
// page reads the same in both browsers and the server formats one payload.
//
//   node scripts/build-zen-page-scripts.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { buildZenPageScripts, buildZenPrompt, ZEN_PAGE_SCRIPTS_PATH, ZEN_PROMPT_FILES } from "./build-zen-page-scripts.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const generated = buildZenPageScripts();

assert.equal(
  fs.readFileSync(ZEN_PAGE_SCRIPTS_PATH, "utf8"),
  generated,
  "firefox-extension/page-scripts.js is stale — run node scripts/build-zen-page-scripts.mjs",
);

const context = vm.createContext({});
vm.runInContext(generated, context, { filename: "page-scripts.js" });
const shared = vm.runInContext(`({
  readPage: typeof readPage, snapshot: typeof snapshot, formSnapshot: typeof formSnapshot,
  focusText: typeof focusText, siteRule: typeof siteRule,
  SNAPSHOT_JS: typeof SNAPSHOT_JS, FORM_SNAPSHOT_JS: typeof FORM_SNAPSHOT_JS,
  fillFormFields: typeof fillFormFields, fillValueAllowed: typeof fillValueAllowed,
  FORM_VALIDATE_JS: typeof FORM_VALIDATE_JS, FORM_APPLY_JS: typeof FORM_APPLY_JS,
  ordinaryTextEntryGuard: typeof ordinaryTextEntryGuard, evaluateValue: typeof evaluateValue,
  CLICK_TARGET_JS: typeof CLICK_TARGET_JS, CLICK_EVENTS_JS: typeof CLICK_EVENTS_JS,
  CLICK_PROBE_JS: typeof CLICK_PROBE_JS, UPLOAD_OBJECT_JS: typeof UPLOAD_OBJECT_JS,
  describeTarget: typeof describeTarget,
  requestCredentials: typeof requestCredentials, askUser: typeof askUser, finishPrompt: typeof finishPrompt,
})`, context);
assert.deepEqual({ ...shared }, {
  readPage: "function", snapshot: "function", formSnapshot: "function",
  focusText: "function", siteRule: "function",
  SNAPSHOT_JS: "string", FORM_SNAPSHOT_JS: "function",
  fillFormFields: "function", fillValueAllowed: "function",
  FORM_VALIDATE_JS: "function", FORM_APPLY_JS: "function",
  ordinaryTextEntryGuard: "function", evaluateValue: "function",
  CLICK_TARGET_JS: "function", CLICK_EVENTS_JS: "function",
  CLICK_PROBE_JS: "function", UPLOAD_OBJECT_JS: "function",
  describeTarget: "function",
  requestCredentials: "function", askUser: "function", finishPrompt: "function",
});
// Firefox's chrome.* takes callbacks; the copied credential code must use browser.*.
for (const name of ["requestCredentials", "askUser", "finishPrompt"]) {
  assert.doesNotMatch(vm.runInContext(`${name}.toString()`, context), /\bchrome\./, `${name} uses browser.*`);
}
for (const [file, text] of Object.entries(buildZenPrompt())) {
  assert.equal(fs.readFileSync(ZEN_PROMPT_FILES[file], "utf8"), text, `firefox-extension/${file} is stale — run node scripts/build-zen-page-scripts.mjs`);
}
assert.doesNotMatch(buildZenPrompt()["prompt.js"], /\bchrome\./, "the prompt page uses browser.*");
// The fill scripts interpolate the form engine when called, so it must be here too.
assert.match(vm.runInContext(`FORM_APPLY_JS("s1", { index: 0, value: "x" })`, context), /function formEngine/);

const chromeSource = fs.readFileSync(path.join(here, "../chrome-extension/background.js"), "utf8");
assert.ok(chromeSource.includes(vm.runInContext("readPage.toString()", context)), "readPage is copied, not rewritten");

console.log("Zen page scripts are current");
