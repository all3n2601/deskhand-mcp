#!/usr/bin/env node
// Live end-to-end test of the deep tools on macOS (docs/deep-tools.md).
//
// Drives the real server in background-only mode against TextEdit and a browser
// and checks, after every section, that the user's frontmost app never changed.
// It opens a scratch text file in TextEdit and a local fixture page (served
// from 127.0.0.1) in a new Zen tab, and closes both afterwards. The fixture's
// audio stays muted. DESKHAND_E2E_SAFARI=1 also runs the page in Safari, where
// playback is not driven: Safari loads no media in a window the user cannot see.
//
// Needs Accessibility and Screen Recording for the terminal that runs it.
//
//   node scripts/deep-tools.e2e.mjs [path/to/deskhand]
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { McpServer } from "./mcp-client.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const binary = process.argv[2] ?? path.join(root, "macos/.build/debug/deskhand");
const fixture = pathToFileURL(path.join(root, "scripts/fixtures/deep-tools.html")).href;
const scratch = mkdtempSync(path.join(tmpdir(), "deskhand-deep-"));
const noteFile = path.join(scratch, "note.txt");
const otherFile = path.join(scratch, "other.txt");
writeFileSync(noteFile, "first line\n");
writeFileSync(otherFile, "untouched\n");

const fixtures = path.join(root, "scripts/fixtures");
const http = createServer((request, response) => {
  const name = path.basename(new URL(request.url, "http://x").pathname);
  try {
    const body = readFileSync(path.join(fixtures, name));
    response.writeHead(200, { "content-type": name.endsWith(".wav") ? "audio/wav" : "text/html" }).end(body);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
const page = `http://127.0.0.1:${http.address().port}/deep-tools.html`;
const zenRunning = () => call("list_apps", {}).then((r) => r.text.includes("[app.zen-browser.zen]"));

const server = await McpServer.start(binary, {
  COMPUTER_USE_SUPPORT_DIR: scratch,
  COMPUTER_USE_BACKGROUND_ONLY: "1",
  COMPUTER_USE_BROWSER: "0",
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
const failures = [];

function check(name, condition, detail = "") {
  if (condition) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL ${name}${detail ? `\n       ${String(detail).split("\n").join("\n       ")}` : ""}`);
  }
}

/** Call a tool and check the structured envelope matches the text result. */
async function call(name, args, timeoutMs) {
  const result = await server.call(name, args, timeoutMs);
  if (result.images.length === 0) {
    const s = result.structured ?? {};
    const envelope = s.ok === !result.isError && s.text === result.text
      && (result.isError ? typeof s.error_code === "string" : s.error_code === undefined);
    if (!envelope) failures.push(`structuredContent of ${name}`);
  }
  return result;
}

async function expectError(name, tool, args, code, needle) {
  const r = await call(tool, args);
  check(name, r.isError && r.structured?.error_code === code && (!needle || r.text.includes(needle)),
    `${r.structured?.error_code}: ${r.text.slice(0, 300)}`);
  return r;
}

const idOf = (text, pattern) => (text.match(new RegExp(`\\[(e\\d+)\\] ${pattern}`)) ?? [])[1];

async function frontmost() {
  const text = (await call("list_apps", {})).text;
  const line = text.split("\n").find((row) => row.includes("FRONTMOST"));
  return (line ?? text.split("\n")[0] ?? "").split("  [")[0];
}

const before = await frontmost();
async function focusUnchanged(section) {
  const now = await frontmost();
  check(`${section}: frontmost app unchanged (${before})`, now === before, `now ${now}`);
}

try {
  console.log("protocol");
  const listed = (await server.request("tools/list", {})).tools.map((t) => t.name);
  for (const tool of ["observe_app", "wait_for_state", "edit_text", "open_resource", "list_windows",
    "manage_window", "get_media_state", "media_control"]) {
    check(`tools/list advertises ${tool}`, listed.includes(tool));
  }
  check("browser tools stay hidden with COMPUTER_USE_BROWSER=0", !listed.some((t) => t.startsWith("browser_")));

  console.log("argument edge cases");
  await expectError("wait_for_state without query", "wait_for_state", { app: "Finder" }, "invalid_arguments");
  await expectError("wait_for_state blank query", "wait_for_state", { app: "Finder", query: "  " }, "invalid_arguments");
  await expectError("wait_for_state bad condition", "wait_for_state", { app: "Finder", query: "x", condition: "changes" }, "invalid_arguments");
  await expectError("wait_for_state on an app that is not running", "wait_for_state", { app: "NoSuchAppXYZ", query: "x" }, "not_found");
  await expectError("edit_text without element_id", "edit_text", { text: "x" }, "invalid_arguments");
  await expectError("edit_text bad mode", "edit_text", { element_id: "e1", mode: "prepend", text: "x" }, "invalid_arguments");
  await expectError("edit_text replace without text", "edit_text", { element_id: "e1" }, "invalid_arguments");
  await expectError("edit_text unknown id", "edit_text", { element_id: "e99999", text: "x" }, "stale_element");
  await expectError("open_resource empty", "open_resource", { resource: "" }, "invalid_arguments");
  await expectError("open_resource relative path", "open_resource", { resource: "notes/today.txt" }, "invalid_arguments", "relative");
  await expectError("open_resource javascript: URL", "open_resource", { resource: "javascript:alert(1)" }, "invalid_arguments", "'javascript'");
  await expectError("open_resource ftp: URL", "open_resource", { resource: "ftp://example.com/f" }, "invalid_arguments", "'ftp'");
  await expectError("open_resource URL without host", "open_resource", { resource: "https://" }, "invalid_arguments", "no host");
  await expectError("open_resource missing file", "open_resource", { resource: path.join(scratch, "missing.txt") }, "not_found");
  await expectError("open_resource missing file:// URL", "open_resource", { resource: pathToFileURL(path.join(scratch, "missing.txt")).href }, "not_found");
  await expectError("open_resource activate in background-only mode", "open_resource", { resource: noteFile, activate: true }, "foreground_required");
  await expectError("open_resource unknown app", "open_resource", { resource: noteFile, app: "NoSuchAppXYZ" }, "not_found");
  await expectError("list_windows unknown app", "list_windows", { app: "NoSuchAppXYZ" }, "not_found");
  await expectError("manage_window bad action", "manage_window", { app: "Finder", action: "maximize" }, "invalid_arguments");
  await expectError("manage_window move without y", "manage_window", { app: "Finder", action: "move", x: 10 }, "invalid_arguments");
  await expectError("manage_window resize to a negative size", "manage_window", { app: "Finder", action: "resize", width: -5, height: 100 }, "invalid_arguments");
  await expectError("manage_window window out of range", "manage_window", { app: "Finder", action: "minimize", window: 99 }, "not_found", "out of range");
  await expectError("media_control bad action", "media_control", { app: "Finder", action: "stop" }, "invalid_arguments");
  await expectError("get_media_state unknown app", "get_media_state", { app: "NoSuchAppXYZ" }, "not_found");
  await expectError("observe_app unknown app", "observe_app", { app: "NoSuchAppXYZ" }, "not_found");
  await expectError("activate_app in background-only mode", "activate_app", { app: "Finder" }, "foreground_required");

  console.log("TextEdit");
  const textEditWasRunning = (await call("list_apps", {})).text.includes("[com.apple.TextEdit]");
  let r = await call("open_resource", { resource: noteFile, app: "TextEdit" });
  check("open_resource opens a file in TextEdit in the background", !r.isError && r.text.includes("in the background"), r.text);
  const textEditPid = (r.text.match(/pid (\d+)/) ?? [])[1];
  r = await call("wait_for_state", { app: "TextEdit", query: "first line", timeout_ms: 10_000 });
  check("wait_for_state sees the document appear", !r.isError && r.text.startsWith("condition met"), r.text);
  r = await call("list_windows", { app: "TextEdit" });
  check("list_windows lists note.txt with geometry", /window \d+: "note\.txt" at \(-?\d+, -?\d+\) size \d+×\d+/.test(r.text), r.text);
  const noteWindow = Number((r.text.match(/window (\d+): "note\.txt"/) ?? [])[1] ?? 0);

  r = await call("observe_app", { app: "TextEdit", query: "TextArea" });
  check("observe_app returns outline and one image", !r.isError && r.images.length === 1 && r.text.includes("TextArea"), r.text);
  r = await call("observe_app", { app: "TextEdit", screenshot: false });
  check("observe_app with screenshot false returns no image", !r.isError && r.images.length === 0);

  r = await call("get_app_state", { app: "TextEdit", query: "TextArea" });
  let area = idOf(r.text, "TextArea");
  r = await call("edit_text", { element_id: area, text: "hello" });
  check("edit_text replace in a native field goes through accessibility, verified",
    !r.isError && r.text.includes("via accessibility") && r.text.includes('verified: value is now "hello"'), r.text);
  r = await call("edit_text", { element_id: area, mode: "append", text: " world 🙂 café" });
  check("edit_text append keeps the old text and handles emoji and accents",
    !r.isError && r.text.includes('value is now "hello world 🙂 café"'), r.text);
  r = await call("edit_text", { element_id: area, mode: "append", text: "" });
  check("edit_text append of nothing is a no-op", !r.isError && r.text.startsWith("appended nothing"), r.text);
  r = await call("edit_text", { element_id: area, text: "unchecked", verify: false });
  check("edit_text verify false says it did not verify", !r.isError && r.text.includes("not verified (verify was false)"), r.text);
  r = await call("edit_text", { element_id: area, text: "two\nlines" });
  check("edit_text writes multi-line text", !r.isError && r.text.includes("verified"), r.text);
  r = await call("edit_text", { element_id: area, mode: "clear", return_state: true, state_query: "TextArea" });
  check("edit_text clear empties the field and return_state appends a read",
    !r.isError && r.text.includes('value is now ""') && r.text.includes("state after the action"), r.text);
  r = await call("wait_for_state", { app: "TextEdit", query: "two", condition: "disappears", timeout_ms: 2000 });
  check("wait_for_state disappears succeeds once the text is gone", !r.isError && r.text.includes("disappeared"), r.text);
  r = await call("wait_for_state", { app: "TextEdit", query: "zz-never-zz", timeout_ms: 300, interval_ms: 100 });
  check("wait_for_state times out with the last read attached",
    r.isError && r.structured?.error_code === "timeout" && r.text.includes("last read:") && /\(\d+ reads?\)/.test(r.text), r.text);
  r = await call("get_app_state", { app: "TextEdit" });
  const button = idOf(r.text, 'Button');
  if (button) await expectError("edit_text on a button is refused", "edit_text", { element_id: button, text: "x" }, "invalid_arguments", "not a text field");
  await call("get_app_state", { app: "TextEdit", max_elements: 1 });
  await expectError("edit_text with an id from an older snapshot", "edit_text", { element_id: area === "e1" ? "e2" : area, text: "x" }, "stale_element");
  await expectError("media_control on an app without a player", "media_control", { app: "TextEdit", action: "play" }, "not_found");

  r = await call("manage_window", { app: "TextEdit", window: noteWindow, action: "move", x: 220, y: 160 });
  check("manage_window move reports the new origin", !r.isError && r.text.startsWith("moved:") && r.text.includes("at (220, 160)"), r.text);
  r = await call("manage_window", { app: "TextEdit", window: noteWindow, action: "resize", width: 640, height: 420 });
  check("manage_window resize reports the new size", !r.isError && r.text.includes("size 640×420"), r.text);
  r = await call("manage_window", { app: "TextEdit", window: noteWindow, action: "resize", width: 1, height: 1 });
  check("manage_window resize below the minimum notes the app's limit", !r.isError && r.text.includes("the app limited it"), r.text);
  r = await call("manage_window", { app: "TextEdit", window: noteWindow, action: "move", x: -50000, y: -50000 });
  check("manage_window move off every screen notes where the system put it", !r.isError && r.text.includes("the system placed it"), r.text);
  await call("manage_window", { app: "TextEdit", window: noteWindow, action: "move", x: 220, y: 160 });
  r = await call("manage_window", { app: "TextEdit", window: noteWindow, action: "minimize" });
  check("manage_window minimize", !r.isError && r.text.startsWith("minimized:") && r.text.includes(" minimized"), r.text);
  r = await call("manage_window", { app: "TextEdit", window: noteWindow, action: "minimize" });
  check("manage_window minimize twice is a no-op", !r.isError && r.text.startsWith("already minimized"), r.text);
  await expectError("manage_window move a minimized window", "manage_window", { app: "TextEdit", window: noteWindow, action: "move", x: 1, y: 1 }, "invalid_arguments", "restore it first");
  await focusUnchanged("after minimize");
  r = await call("manage_window", { app: "TextEdit", window: noteWindow, action: "restore" });
  check("manage_window restore", !r.isError && r.text.startsWith("restored:") && !r.text.includes(" minimized"), r.text);
  r = await call("manage_window", { app: "TextEdit", window: noteWindow, action: "restore" });
  check("manage_window restore twice is a no-op", !r.isError && r.text.startsWith("already restored"), r.text);
  await focusUnchanged("after restore");

  r = await call("open_resource", { resource: otherFile, app: "com.apple.TextEdit" });
  check("open_resource accepts a bundle id", !r.isError, r.text);
  await call("wait_for_state", { app: "TextEdit", query: "untouched", timeout_ms: 10_000 });
  r = await call("list_windows", { app: "TextEdit" });
  const otherWindow = Number((r.text.match(/window (\d+): "other\.txt"/) ?? [])[1] ?? -1);
  r = await call("manage_window", { app: "TextEdit", window: otherWindow, action: "close" });
  check("manage_window close closes an unedited document", !r.isError && r.text.startsWith('closed window') && r.text.includes("other.txt"), r.text);
  r = await call("list_windows", { app: "TextEdit" });
  check("the closed window is gone from list_windows", !r.text.includes("other.txt"), r.text);
  await focusUnchanged("TextEdit");

  console.log("menu_action");
  r = await call("menu_action", { app: "TextEdit" });
  check("menu_action without a path lists the menus, not the Apple menu",
    !r.isError && r.text.includes("File") && r.text.includes("Format") && !r.text.includes("Apple"), r.text);
  r = await call("menu_action", { app: "TextEdit", path: "File" });
  check("menu_action lists a menu's items with shortcuts", !r.isError && /\n  New  ⌘N/.test(r.text) && r.text.includes("Open Recent ▸"), r.text);
  r = await call("menu_action", { app: "TextEdit", path: "format > font" });
  check("menu_action lists a submenu, matching titles case-insensitively", !r.isError && r.text.includes("Bold"), r.text);
  await expectError("menu_action unknown menu lists the menus", "menu_action", { app: "TextEdit", path: "Teleport" }, "not_found", "its menus are");
  await expectError("menu_action unknown item lists the menu", "menu_action", { app: "TextEdit", path: "File > Teleport" }, "not_found", "New");
  await expectError("menu_action refuses the Apple menu", "menu_action", { app: "TextEdit", path: "Apple > Shut Down…" }, "invalid_arguments");
  await expectError("menu_action unknown app", "menu_action", { app: "NoSuchAppXYZ", path: "File" }, "not_found");
  const windowCount = async () => Number(((await call("list_windows", { app: "TextEdit" })).text.match(/windows=(\d+)/) ?? [])[1]);
  let count = await windowCount();
  r = await call("menu_action", { app: "TextEdit", path: "file > new" });
  check("menu_action presses File > New in the background", !r.isError && r.text.startsWith("pressed File > New"), r.text);
  check("File > New opened a window", (await windowCount()) === count + 1);
  // A background TextEdit lists File > Close as disabled and may ignore it:
  // the tool must then say so, never report a press that did nothing.
  const closeUntitled = async () => {
    const list = (await call("list_windows", { app: "TextEdit" })).text;
    const index = (list.match(/window (\d+): "Untitled[^"]*"/) ?? [])[1];
    if (index === undefined) return `no Untitled window was listed:\n${list}`;
    return (await call("manage_window", { app: "TextEdit", window: Number(index), action: "close" })).text;
  };
  r = await call("menu_action", { app: "TextEdit", path: "File > Close" });
  const closed = (await windowCount()) === count;
  check("menu_action File > Close either closes the window or reports verification_failed",
    r.isError ? r.structured?.error_code === "verification_failed" && !closed : closed, r.text);
  if (!closed) await closeUntitled();
  check("the new window is gone", (await windowCount()) === count);
  r = await call("press_key", { app: "TextEdit", key: "n", modifiers: ["cmd"] });
  check("press_key cmd+n in a background app runs File > New through the menu",
    !r.isError && r.text.includes("(File > New)") && (await windowCount()) === count + 1, r.text);
  const closedAgain = await closeUntitled();
  check("and closing it takes it away again",
    closedAgain.startsWith("closed window") && (await windowCount()) === count, closedAgain);
  await focusUnchanged("menu_action");
  if ((await call("list_apps", {})).text.includes("[com.apple.Safari]")) {
    r = await call("press_key", { app: "Safari", key: "w", modifiers: ["cmd"] });
    check("press_key cmd+w in background Safari is refused: its File menu swaps Close Window and Close Tab",
      r.isError && r.structured?.error_code === "unsupported" && r.text.includes("menu_action"), r.text);
    r = await call("menu_action", { app: "Safari", path: "File > Close Tab" });
    check("menu_action reports that background Safari ignored a command it lists as disabled",
      r.isError && r.structured?.error_code === "verification_failed", r.text);
    await focusUnchanged("Safari menus");
  }

  // The web-page checks, against one browser. Zen (Gecko) closes the tab it
  // opened afterwards; Safari is opt-in because its stale background ⌘W menu
  // item cannot close a tab, so its fixture tab is left for the user to close.
  async function webPage(browser, resource, media) {
    console.log(`web page in ${browser}`);
    r = await call("open_resource", { resource, app: browser });
    check(`${browser}: open_resource opens the page in the background`, !r.isError && r.text.includes("in the background"), r.text);
    const app = (r.text.match(/pid (\d+)/) ?? [])[1] ?? browser;
    r = await call("wait_for_state", { app, query: "Tone player", timeout_ms: 20_000 });
    if (r.isError && r.text.includes("no accessibility elements")) {
      check(`${browser}: an empty accessibility tree says to use the browser tools`,
        r.text.includes("browser tools"), r.text);
      await focusUnchanged(browser);
      return app;
    }
    check(`${browser}: wait_for_state waits for the page to load`, !r.isError, r.text);
    await sleep(1000);

    r = await call("get_media_state", { app });
    check(`${browser}: get_media_state reads a paused, muted player`, r.text.includes("playback=paused") && r.text.includes("muted=yes"), r.text);
    r = await call("media_control", { app, action: "pause" });
    check(`${browser}: media_control pause on a paused player does nothing`, !r.isError && r.text.startsWith("already paused"), r.text);
    r = await call("media_control", { app, action: "mute" });
    check(`${browser}: media_control mute on a muted player does nothing`, !r.isError && r.text.startsWith("already muted"), r.text);
    if (media) {
      r = await call("media_control", { app, action: "play" });
      check(`${browser}: media_control play starts it and verifies`, !r.isError && r.text.startsWith("playing:") && r.text.includes("playback=playing"), r.text);
      r = await call("media_control", { app, action: "play" });
      check(`${browser}: media_control play while playing does nothing`, !r.isError && r.text.startsWith("already playing"), r.text);
      r = await call("get_media_state", { app });
      check(`${browser}: get_media_state reads it playing and still muted`, r.text.includes("playback=playing") && r.text.includes("muted=yes"), r.text);
      r = await call("media_control", { app, action: "toggle_play" });
      check(`${browser}: media_control toggle_play pauses it`, !r.isError && r.text.startsWith("paused:") && r.text.includes("playback=paused"), r.text);
      await focusUnchanged(`${browser} media`);
    }

    r = await call("get_app_state", { app, query: "Full name" });
    r = await call("edit_text", { element_id: idOf(r.text, 'TextField "Full name"'), text: "Ada Lovelace" });
    check(`${browser}: edit_text in a web field types and verifies`, !r.isError && r.text.includes("via keystrokes")
      && r.text.includes('value is now "Ada Lovelace"'), r.text);
    r = await call("wait_for_state", { app, query: "echo=Ada Lovelace", timeout_ms: 5000 });
    check(`${browser}: the page's own input handler saw the typed value`, !r.isError, r.text);
    r = await call("get_app_state", { app, query: "Full name" });
    r = await call("edit_text", { element_id: idOf(r.text, 'TextField "Full name"'), mode: "append", text: " Jr." });
    check(`${browser}: edit_text append in a web field`, !r.isError && r.text.includes('"Ada Lovelace Jr."'), r.text);
    r = await call("get_app_state", { app, query: "Full name" });
    r = await call("edit_text", { element_id: idOf(r.text, 'TextField "Full name"'), mode: "clear" });
    check(`${browser}: edit_text clear in a web field`, !r.isError && r.text.includes('value is now ""'), r.text);
    r = await call("wait_for_state", { app, query: "echo=empty", timeout_ms: 5000 });
    check(`${browser}: the page saw the field cleared`, !r.isError, r.text);
    r = await call("get_app_state", { app, query: "Notes" });
    r = await call("edit_text", { element_id: idOf(r.text, 'TextArea "Notes"'), text: "Line one\nLine two" });
    check(`${browser}: edit_text types multiple lines into a web text area`, !r.isError && r.text.includes("verified"), r.text);

    r = await call("get_app_state", { app, query: "Reveal later" });
    await call("click", { element_id: idOf(r.text, 'Button "Reveal later"') });
    const start = Date.now();
    r = await call("wait_for_state", { app, query: "Appeared after delay", timeout_ms: 10_000 });
    check(`${browser}: wait_for_state waits for UI that appears 1.5 s later`, !r.isError && Date.now() - start >= 1000, r.text);
    check(`${browser}: the matching outline comes back with ids`, /\[e\d+\] Button "Appeared after delay"/.test(r.text), r.text);
    await focusUnchanged(browser);
    return app;
  }

  if (await zenRunning()) {
    const zen = await webPage("Zen", page, true);
    await call("get_app_state", { app: zen, max_elements: 1 });
    r = await call("press_key", { app: zen, key: "w", modifiers: ["cmd"] });
    check("Zen: closed the fixture tab", !r.isError && r.text.includes("Close Tab"), r.text);
  } else {
    console.log("web page in Zen: skipped, Zen is not running");
  }
  if (process.env.DESKHAND_E2E_SAFARI === "1") {
    await webPage("Safari", fixture, false);
    console.log("  note: close the fixture tab in Safari by hand");
  }

  console.log("cleanup");
  if (!textEditWasRunning && textEditPid) {
    process.kill(Number(textEditPid));
    // Wait for it to exit, so a following run does not reach the dying instance.
    for (let i = 0; i < 50; i++) {
      try { process.kill(Number(textEditPid), 0); } catch { break; }
      await sleep(100);
    }
  } else {
    r = await call("list_windows", { app: "TextEdit" });
    const w = (r.text.match(/window (\d+): "note\.txt"/) ?? [])[1];
    if (w) await call("manage_window", { app: "TextEdit", window: Number(w), action: "close" });
  }
  await focusUnchanged("end");
} finally {
  server.close();
  http.close();
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log("failed:\n  " + failures.join("\n  "));
  process.exit(1);
}
