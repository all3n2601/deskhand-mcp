#!/usr/bin/env node
// Records the real three-agent session the site's hero replays, into
// docs/site/replay.json. Nothing in the transcript is typed by hand: every step
// is a real tool call against the real server, timed, trimmed and written.
//
//   node scripts/record-hero-replay.mjs macos/.build/release/deskhand [zen binary]
//
// The user's own windows stay clean: the browser is a headless Zen with a
// throwaway profile on a free local port, desktop calls run background-only, and
// nothing is screen-captured. list_apps and whole-browser tab lists are never
// recorded. TextEdit must not be running at the start; if it restores any
// document on launch (an unsaved draft, say) the recorder stops and touches nothing.
// Otherwise it closes only the document it made, by name, without saving, and
// quits TextEdit only when no document is left. Ctrl-C, SIGTERM and a browser
// that fails to start run the same cleanup.
import { spawn, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "./mcp-client.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_OUTPUT = 400;

// Stored as replay.json's "prompt" (the key is kept for compatibility). It
// describes what this script does; no language model is involved.
export const TASK = "Three Deskhand clients each open one page in a background tab, read it and follow a link, in parallel; then one client writes a line per page into a new TextEdit document and closes it without saving.";
export const CLIENT = "scripts/record-hero-replay.mjs";
export const AGENTS = [
  { id: "agent-1", page: "https://github.com/all3n2601/deskhand-mcp" },
  { id: "agent-2", page: "https://modelcontextprotocol.io/introduction" },
  { id: "agent-3", page: "https://www.npmjs.com/package/deskhand-mcp" },
];

const scrub = (text) => text.replace(/\/Users\/[^/\s"']+/g, "~");

/**
 * Trim the output to 400 characters and hide the local home directory. A step
 * may carry `focus`, text its output must keep (the id a later call acts on):
 * when that text falls past the cut, the output keeps its head, then "…", then
 * the line holding it. `focus` itself is not kept.
 */
export function sanitise(step) {
  const { focus, ...rest } = step;
  let output = scrub(String(rest.output ?? ""));
  if (output.length > MAX_OUTPUT) {
    const line = focus ? output.split("\n").find((l) => l.includes(focus)) : undefined;
    const head = output.slice(0, MAX_OUTPUT - 1);
    if (line && !head.includes(focus)) {
      const tail = `\n…\n${line.trim()}`.slice(0, MAX_OUTPUT - 1);
      output = `${output.slice(0, MAX_OUTPUT - 1 - tail.length)}${tail}…`;
    } else {
      output = `${head}…`;
    }
  }
  return { ...rest, args: JSON.parse(scrub(JSON.stringify(rest.args ?? {}))), output };
}

/** Hide the public repo slug (URL or breadcrumb) so only a real leak of the login is left to find. */
export function withoutPublicSlug(jsonText) {
  return jsonText.replace(/all3n2601(?:\/|\\n|\s)+deskhand-mcp\b/gi, "owner/deskhand-mcp");
}

export function assertNoUserName(jsonText, login) {
  if (login && jsonText.toLowerCase().includes(login.toLowerCase())) {
    throw new Error("transcript mentions the local user");
  }
}

// Page-title segments that only name the site, never the page.
const SITE_BRANDS = /^(github|npm|npmjs(\.com)?)$/i;

/** Cut text to about `max` characters at a word boundary, marking the cut with "…". */
export function clipWords(text, max = 80) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.–-]+$/, "")}…`;
}

/** A short line naming what a browser_read result is about: from its page title, else its first heading. */
export function firstHeading(text) {
  // browser_read opens with "<page title>  [url]". Drop the segments that only
  // name the site (GitHub, npm); on GitHub, "owner/repo: description" keeps the description.
  const title = /^(.+?)\s+\[https?:\/\/[^\]]*\]/.exec(text.split("\n")[0] ?? "")?.[1];
  const segments = (title ?? "").split(/\s+[-–|·]\s+/).map((part) => part.trim()).filter((part) => part && !SITE_BRANDS.test(part));
  const named = segments.map((part) => /^[\w.-]+\/[\w.-]+:\s+(.+)$/.exec(part)?.[1] ?? part)[0];
  if (named) return clipWords(named);
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const generic = /navigation|menu|index|skip to|table of contents|resources|^search/i;
  const heading = lines.find((line) => (/^#{1,6}\s/.test(line) || /^(heading|h[1-6])\b/i.test(line)) && !generic.test(line));
  const picked = (heading ?? lines.find((line) => !/^(title|url|tab_id)\b/i.test(line)) ?? "").replace(/^#{1,6}\s*/, "");
  return clipWords(picked.replace(/^(heading|h[1-6])\b[^"\w]*/i, "").replace(/^["'\s]+|["'\s]+$/g, ""));
}

// What each agent clicks after its snapshot: the first link whose label matches
// one of its intents, tried in order, so the click shows the page's own content
// rather than whatever link comes first (a site banner, a chat invite).
export const LINK_INTENTS = {
  "agent-1": [/^readme(\.md)?$/i, /^[\w.-]+\.(md|json|mjs|js|ts|swift|rs|toml|yml)$/i, /^code$/i],
  "agent-2": [/^architecture( overview)?$/i, /^quickstart$/i, /^build an mcp server$/i, /^(get|getting) started$/i],
  "agent-3": [/^readme$/i, /^repository$/i, /github\.com\/[\w.-]+\/deskhand/i],
};
// Links never worth following when no intent matches.
const CHROME_LINK = /skip to|sign (in|up)|log ?in|discord|homepage|learn how|2fa|cookie|privacy|terms|^$/i;

/** The snapshot index of the link to click: the first link matching an intent, else the first ordinary link. */
export function chooseLink(snapshotText, intents = []) {
  const links = [...snapshotText.matchAll(/\[(\d+)\] a "([^"]*)"/g)].map((m) => ({ index: Number(m[1]), label: m[2].trim() }));
  for (const intent of intents) {
    const hit = links.find((link) => intent.test(link.label));
    if (hit) return hit.index;
  }
  return (links.find((link) => !CHROME_LINK.test(link.label)) ?? links[0])?.index;
}

// ---- TextEdit: read its state, close only the recorder's document ----

/** The windows a get_app_state result lists: its header's count and each window's title. */
export function appWindows(stateText) {
  const count = Number(/\bwindows=(\d+)/.exec(stateText)?.[1] ?? NaN);
  const titles = [...stateText.matchAll(/^── window \d+: "(.*)"/gm)].map((m) => m[1]);
  return { count, titles };
}

export const RESTORED_MESSAGE = "TextEdit restored documents on launch; close or save them, quit TextEdit, then re-run";

/**
 * Read-only: the names of TextEdit's open documents, one per line ("" for none).
 * Guarded, so it never launches TextEdit; it activates and changes nothing. A
 * window that is no document (the Open panel TextEdit can show at launch) is not listed.
 */
export function documentNamesScript() {
  return [
    'if application "TextEdit" is running then',
    'tell application "TextEdit"',
    "set AppleScript's text item delimiters to linefeed",
    "return (name of every document) as text",
    "end tell",
    "end if",
    'return ""',
  ].join("\n");
}

/** The document names in documentNamesScript's output. */
export function documentNames(output) {
  return String(output ?? "").split("\n").map((name) => name.trim()).filter(Boolean);
}

/** Throws, naming them, if TextEdit (just launched by the recorder) already has documents: restored drafts. */
export function assertNoRestoredDocuments(output) {
  const names = documentNames(output);
  if (names.length) throw new Error(`${RESTORED_MESSAGE} (open: ${names.map((n) => JSON.stringify(n)).join(", ")})`);
}

/** The name of the one document TextEdit has after the recorder's File > New. */
export function createdDocumentName(output) {
  const names = documentNames(output);
  if (names.length !== 1) {
    throw new Error(`expected exactly the one TextEdit document this script made, found ${names.length}: ${names.map((n) => JSON.stringify(n)).join(", ")}`);
  }
  return names[0];
}

/** The id of the TextArea in the window titled `docName` of a get_app_state result (not another window's). */
export function textAreaIn(stateText, docName) {
  const section = stateText.split(/^(?=── window \d+:)/m).find((part) => appWindows(part).titles[0] === docName);
  return /\[(e\d+)\][^\n]*TextArea/i.exec(section ?? "")?.[1];
}

/** An AppleScript string literal. */
export function appleScriptString(text) {
  return `"${String(text).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t")}"`;
}

/** Closes, without saving, only the documents named `name`; does nothing if TextEdit is not running. */
export function closeDocumentScript(name) {
  return [
    'if application "TextEdit" is running then',
    'tell application "TextEdit"',
    `close (every document whose name is ${appleScriptString(name)}) saving no`,
    "end tell",
    "end if",
  ].join("\n");
}

/** Quits TextEdit only when it has no document open; prints "quit", "left running" or "not running". */
export function quitIfNoDocumentsScript() {
  return [
    'if application "TextEdit" is running then',
    'tell application "TextEdit"',
    "if (count documents) is 0 then",
    "quit",
    'return "quit"',
    "end if",
    "end tell",
    'return "left running"',
    "end if",
    'return "not running"',
  ].join("\n");
}

/**
 * What cleanup does to TextEdit, from what the recorder did to it: nothing if it
 * didn't launch it; only a warning if TextEdit shows windows the recorder didn't
 * make; else close the recorder's own document by name (if still open) and quit
 * only when no document is left.
 */
export function textEditCleanupPlan({ launched, leaveAlone, docName, docOpen }) {
  if (!launched) return [];
  if (leaveAlone) return [{ warn: `${leaveAlone}: the recorder closed nothing and left TextEdit running.` }];
  const plan = [];
  if (docOpen) {
    plan.push(docName
      ? { script: closeDocumentScript(docName) }
      : { warn: "warning: the recorder's TextEdit document has no known name; close it by hand (Don't Save)" });
  }
  plan.push({ script: quitIfNoDocumentsScript(), ifLeftRunning: "warning: TextEdit still has a document open, so it was left running" });
  return plan;
}

/** A free TCP port on 127.0.0.1, so the browser's BiDi endpoint can't collide with another browser's. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function main() {
  const binary = process.argv[2] && path.resolve(process.argv[2]);
  const browserPath = process.argv[3] || "/Applications/Zen.app/Contents/MacOS/zen";
  if (!binary) {
    console.error("usage: node scripts/record-hero-replay.mjs <server binary> [zen binary]");
    process.exit(2);
  }

  const support = await mkdtemp(path.join(os.tmpdir(), "deskhand-hero-"));
  const profile = path.join(support, "profile");
  await mkdir(profile);
  await writeFile(path.join(profile, "user.js"), [
    'user_pref("extensions.autoDisableScopes", 0);',
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
  ].join("\n"));

  const textEditWasRunning = (() => { try { execFileSync("pgrep", ["-x", "TextEdit"]); return true; } catch { return false; } })();
  const baseEnv = {
    COMPUTER_USE_SUPPORT_DIR: support, COMPUTER_USE_AGENT_CURSOR: "0",
    COMPUTER_USE_USE_INDICATOR: "0", COMPUTER_USE_BROWSER: "1",
  };
  const servers = [];
  let browser;
  let browserError = null;
  let socket;
  // What the recorder did to TextEdit, so cleanup undoes exactly that and no more.
  // leaveAlone: a reason to touch nothing in TextEdit (it shows windows the recorder didn't make).
  const textEdit = { launched: false, leaveAlone: null, docName: null, docOpen: false };
  const steps = [];
  let origin = null;

  const osascript = (script) => execFileSync("osascript", ["-e", script], { encoding: "utf8" }).trim();
  const cleanTextEdit = () => {
    for (const action of textEditCleanupPlan(textEdit)) {
      if (action.warn) console.error(action.warn);
      if (action.script && osascript(action.script) === "left running" && action.ifLeftRunning) console.error(action.ifLeftRunning);
    }
  };
  let cleaning = null;
  const cleanup = () => (cleaning ??= (async () => {
    try { cleanTextEdit(); } catch (error) { console.error(`warning: TextEdit cleanup failed: ${error.message}`); }
    try { socket?.close(); } catch {}
    try { if (browser?.pid) process.kill(-browser.pid, "SIGKILL"); } catch {}
    for (const server of servers) try { server.close(); } catch {}
    await delay(300);
    await rm(support, { recursive: true, force: true }).catch(() => {});
  })());
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      console.error(`\n${signal}: cleaning up`);
      cleanup().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
    });
  }

  // Returns the reply; a kept step is also at reply.step (to set its `focus`, see sanitise).
  const record = async (agent, server, tool, args, { sessionId = agent, keep = true } = {}) => {
    const startedAt = performance.now();
    if (origin === null) origin = startedAt;
    const reply = await server.call(tool, sessionId ? { ...args, session_id: sessionId } : args, 90_000);
    const endedAt = performance.now();
    if (reply.isError || /^error/i.test(reply.text.trim())) throw new Error(`${agent} ${tool} failed: ${reply.text.slice(0, 300)}`);
    if (keep) {
      reply.step = {
        agent, tool, args,
        startMs: Math.round(startedAt - origin), endMs: Math.round(endedAt - origin), output: reply.text,
      };
      steps.push(reply.step);
    }
    return reply;
  };
  const quiet = (server, tool, args) => server.call(tool, args, 30_000); // not recorded

  try {
    if (textEditWasRunning) throw new Error("TextEdit is open: close it before recording, so the recorder can't touch your documents");
    // The first server becomes the bridge owner; the others join as peers.
    servers.push(await McpServer.start(binary, { ...baseEnv, COMPUTER_USE_BACKGROUND_ONLY: "1" }));
    servers.push(await McpServer.start(binary, baseEnv));
    servers.push(await McpServer.start(binary, baseEnv));

    const port = await freePort();
    browser = spawn(browserPath, ["--headless", "--no-remote", "--profile", profile, "--remote-debugging-port", String(port)],
      { env: { ...process.env, ...baseEnv, MOZ_HEADLESS: "1" }, stdio: "ignore", detached: true });
    // A wrong browser path fails here, not as an uncaught 'error' that would skip cleanup.
    browser.on("error", (error) => { browserError = error; });
    for (let attempt = 0; attempt < 100 && !socket; attempt++) {
      await delay(200);
      if (browserError) throw new Error(`the browser did not start (${browserPath}): ${browserError.message}`);
      socket = await new Promise((resolve) => {
        const candidate = new WebSocket(`ws://127.0.0.1:${port}/session`);
        candidate.onopen = () => resolve(candidate);
        candidate.onerror = () => resolve(null);
      });
    }
    if (!socket) throw new Error("the browser's WebDriver BiDi endpoint did not come up");
    const replies = new Map();
    let bidiId = 0;
    socket.onmessage = (event) => { const message = JSON.parse(event.data); replies.get(message.id)?.(message); };
    const bidi = (method, params = {}) => new Promise((resolve) => {
      const id = ++bidiId;
      replies.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });
    if ((await bidi("session.new", { capabilities: {} })).error) throw new Error("no BiDi session");
    const installed = await bidi("webExtension.install", { extensionData: { type: "path", path: path.join(root, "firefox-extension") } });
    if (installed.error) throw new Error(`add-on install failed: ${JSON.stringify(installed)}`);

    let linked = false;
    for (let attempt = 0; attempt < 100 && !linked; attempt++) {
      const probe = await quiet(servers[0], "browser_list_tabs", { browser: "zen", session_id: "probe" });
      linked = !probe.isError && !/^error/i.test(probe.text.trim());
      if (!linked) await delay(100);
    }
    if (!linked) throw new Error("the add-on did not connect to the server");

    // Three clients, in parallel.
    const reads = await Promise.all(AGENTS.map(async ({ id, page }, index) => {
      const server = servers[index];
      const open = await record(id, server, "browser_open_tab", { browser: "zen", url: page });
      const tabId = Number(/tab_id=(\d+)/.exec(open.text)?.[1]);
      if (!tabId) throw new Error(`${id}: no tab id in ${open.text.slice(0, 200)}`);
      const read = await record(id, server, "browser_read", { browser: "zen", tab_id: tabId, max_chars: 1500 });
      const snap = await record(id, server, "browser_snapshot", { browser: "zen", tab_id: tabId });
      const link = chooseLink(snap.text, LINK_INTENTS[id]);
      if (link === undefined) throw new Error(`${id}: no link in the snapshot`);
      snap.step.focus = `[${link}] a "`;
      await record(id, server, "browser_click", { browser: "zen", tab_id: tabId, index: link, return_state: true });
      await record(id, server, "browser_close_all_tabs", { browser: "zen" });
      return firstHeading(read.text);
    }));

    // The writer: agent-1's server, background-only.
    const writer = servers[0];
    const note = AGENTS.map(({ id }, index) => `${id}: ${reads[index] || "(no heading)"}`).join("\n");
    textEdit.launched = true; // set first: a launch that throws is still cleaned up
    await record("writer", writer, "open_app", { app: "TextEdit", wait_for_window_ms: 5000 }, { sessionId: null });
    // Before making anything, check TextEdit came up with no document: one now is a
    // restored draft of the user's, so stop and touch nothing. (A read-only
    // AppleScript query, not recorded; the Open panel TextEdit may show is no document.)
    try { assertNoRestoredDocuments(osascript(documentNamesScript())); } catch (error) {
      textEdit.leaveAlone = "TextEdit restored documents on launch";
      throw error;
    }
    // File > New gives TextEdit a blank document: the only one the recorder may close.
    textEdit.docOpen = true;
    await record("writer", writer, "menu_action", { app: "TextEdit", path: "File > New" }, { sessionId: null });
    try { textEdit.docName = createdDocumentName(osascript(documentNamesScript())); } catch (error) {
      textEdit.leaveAlone = "TextEdit has a document the recorder didn't make (close the recorder's new Untitled document by hand, Don't Save)";
      throw error;
    }
    const area = await record("writer", writer, "get_app_state", { app: "TextEdit", query: "TextArea" }, { sessionId: null });
    const areaId = textAreaIn(area.text, textEdit.docName);
    if (!areaId) throw new Error(`no text area in TextEdit: ${area.text.slice(0, 300)}`);
    await record("writer", writer, "set_value", { element_id: areaId, value: note }, { sessionId: null });
    const back = await record("writer", writer, "get_app_state", { app: "TextEdit", query: "TextArea" }, { sessionId: null });
    if (!back.text.includes((reads[0] || "agent-1").slice(0, 40))) throw new Error(`the note did not land: ${back.text.slice(0, 300)}`);
    // File > Close is disabled for a background app, so press the window's
    // close button (the first unlabelled button, the leftmost traffic light).
    // This read is recorded so the click's element id is explained.
    const chrome = await record("writer", writer, "get_app_state", { app: "TextEdit", query: "Button", max_depth: 4 }, { sessionId: null });
    const closeButton = /\[(e\d+)\] Button[ \t]*$/m.exec(chrome.text)?.[1];
    if (!closeButton) throw new Error(`no close button: ${chrome.text.slice(0, 300)}`);
    chrome.step.focus = `[${closeButton}] Button`;
    await record("writer", writer, "click", { app: "TextEdit", element_id: closeButton }, { sessionId: null });
    const after = await record("writer", writer, "get_app_state", { app: "TextEdit" }, { sessionId: null });
    textEdit.docOpen = appWindows(after.text).titles.includes(textEdit.docName);
    if (textEdit.docOpen) throw new Error(`the close button left "${textEdit.docName}" open`);

    const doc = { recorded: "2026-12-10", client: CLIENT, prompt: TASK, agents: AGENTS, steps: [...steps].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs).map(sanitise) };
    const json = `${JSON.stringify(doc, null, 2)}\n`;
    // The public owner/repo slug on a page we read (URL or breadcrumb) is not the local user leaking.
    const leaks = withoutPublicSlug(json);
    try { assertNoUserName(leaks, os.userInfo().username); } catch (error) {
      const login = os.userInfo().username.toLowerCase();
      for (const m of leaks.toLowerCase().matchAll(new RegExp(login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")))
        console.error("  ...", JSON.stringify(leaks.slice(Math.max(0, m.index - 50), m.index + 40)));
      throw error;
    }
    await writeFile(path.join(root, "docs/site/replay.json"), json);
    const overlap = AGENTS.map((a) => {
      const own = steps.filter((s) => s.agent === a.id);
      return `${a.id}: ${Math.min(...own.map((s) => s.startMs))}-${Math.max(...own.map((s) => s.endMs))} ms`;
    });
    console.log(`wrote docs/site/replay.json with ${steps.length} steps\n${overlap.join("\n")}\n${note}`);
  } finally {
    await cleanup();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error); process.exit(1); });
}
