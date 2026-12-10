#!/usr/bin/env node
// Records the real three-agent session the site's hero replays, into
// docs/site/replay.json. Nothing in the transcript is typed by hand: every step
// is a real tool call against the real server, timed, trimmed and written.
//
//   node scripts/record-hero-replay.mjs macos/.build/release/deskhand [zen binary]
//
// The user's own windows stay clean: the browser is a headless Zen with a
// throwaway profile, desktop calls run background-only, TextEdit is quit if it
// was not running before, and nothing is screen-captured. list_apps and
// whole-browser tab lists are never recorded.
import { spawn, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "./mcp-client.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_OUTPUT = 400;
// Only used when this script launched TextEdit: discard its documents, then quit.
const TEXTEDIT_QUIT = 'tell application "TextEdit"\nrepeat while (count documents) > 0\nclose document 1 saving no\nend repeat\nquit saving no\nend tell';

export const PROMPT = "Read three pages in parallel, one agent each, then write down what each one found in TextEdit.";
export const AGENTS = [
  { id: "agent-1", page: "https://github.com/all3n2601/deskhand-mcp" },
  { id: "agent-2", page: "https://modelcontextprotocol.io/introduction" },
  { id: "agent-3", page: "https://www.npmjs.com/package/deskhand-mcp" },
];

const scrub = (text) => text.replace(/\/Users\/[^/\s"']+/g, "~");

/** Trim the output to 400 characters and hide the local home directory. */
export function sanitise(step) {
  let output = scrub(String(step.output ?? ""));
  if (output.length > MAX_OUTPUT) output = `${output.slice(0, MAX_OUTPUT - 1)}…`;
  return { ...step, args: JSON.parse(scrub(JSON.stringify(step.args ?? {}))), output };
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

/** A short name for a browser_read result: its page title, else its first heading. */
export function firstHeading(text) {
  // browser_read opens with "<page title>  [url]": the title's first segment names the page.
  const title = /^(.+?)\s+\[https?:\/\/[^\]]*\]/.exec(text.split("\n")[0] ?? "")?.[1];
  const named = title?.split(/\s[-–|·]\s|:\s/)[0].trim();
  if (named) return named.slice(0, 80);
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const generic = /navigation|menu|index|skip to|table of contents|resources|^search/i;
  const heading = lines.find((line) => (/^#{1,6}\s/.test(line) || /^(heading|h[1-6])\b/i.test(line)) && !generic.test(line));
  const picked = (heading ?? lines.find((line) => !/^(title|url|tab_id)\b/i.test(line)) ?? "").replace(/^#{1,6}\s*/, "");
  return picked.replace(/^(heading|h[1-6])\b[^"\w]*/i, "").replace(/^["'\s]+|["'\s]+$/g, "").slice(0, 80);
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
  let socket;
  let createdDocument = false;
  let launchedTextEdit = false;
  const steps = [];
  let origin = null;

  const record = async (agent, server, tool, args, { sessionId = agent, keep = true } = {}) => {
    const startedAt = performance.now();
    if (origin === null) origin = startedAt;
    const reply = await server.call(tool, sessionId ? { ...args, session_id: sessionId } : args, 90_000);
    const endedAt = performance.now();
    if (reply.isError || /^error/i.test(reply.text.trim())) throw new Error(`${agent} ${tool} failed: ${reply.text.slice(0, 300)}`);
    if (keep) {
      steps.push({
        agent, tool, args,
        startMs: Math.round(startedAt - origin), endMs: Math.round(endedAt - origin), output: reply.text,
      });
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

    const port = 9400 + Math.floor(Math.random() * 500);
    browser = spawn(browserPath, ["--headless", "--no-remote", "--profile", profile, "--remote-debugging-port", String(port)],
      { env: { ...process.env, ...baseEnv, MOZ_HEADLESS: "1" }, stdio: "ignore", detached: true });
    for (let attempt = 0; attempt < 100 && !socket; attempt++) {
      await delay(200);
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

    // Three agents, in parallel.
    const reads = await Promise.all(AGENTS.map(async ({ id, page }, index) => {
      const server = servers[index];
      const open = await record(id, server, "browser_open_tab", { browser: "zen", url: page });
      const tabId = Number(/tab_id=(\d+)/.exec(open.text)?.[1]);
      if (!tabId) throw new Error(`${id}: no tab id in ${open.text.slice(0, 200)}`);
      const read = await record(id, server, "browser_read", { browser: "zen", tab_id: tabId, max_chars: 1500 });
      const snap = await record(id, server, "browser_snapshot", { browser: "zen", tab_id: tabId });
      const link = /\[(\d+)\] a "/.exec(snap.text)?.[1];
      if (!link) throw new Error(`${id}: no link in the snapshot`);
      await record(id, server, "browser_click", { browser: "zen", tab_id: tabId, index: Number(link), return_state: true });
      await record(id, server, "browser_close_all_tabs", { browser: "zen" });
      return firstHeading(read.text);
    }));

    // The writer: agent-1's server, background-only.
    const writer = servers[0];
    const note = AGENTS.map(({ id }, index) => `${id}: ${reads[index] || "(no heading)"}`).join("\n");
    launchedTextEdit = !textEditWasRunning; // set first: a launch that throws is still quit in cleanup
    await record("writer", writer, "open_app", { app: "TextEdit", wait_for_window_ms: 5000 }, { sessionId: null });
    createdDocument = true;
    // TextEdit opens on a file chooser; File > New gives it a blank document.
    await record("writer", writer, "menu_action", { app: "TextEdit", path: "File > New" }, { sessionId: null });
    const area = await record("writer", writer, "get_app_state", { app: "TextEdit", query: "TextArea" }, { sessionId: null });
    if (!/windows=1\b/.test(area.text)) throw new Error(`expected exactly the one TextEdit window this script made: ${area.text.slice(0, 120)}`);
    const areaId = /\[(e\d+)\][^\n]*TextArea/i.exec(area.text)?.[1];
    if (!areaId) throw new Error(`no text area in TextEdit: ${area.text.slice(0, 300)}`);
    await record("writer", writer, "set_value", { element_id: areaId, value: note }, { sessionId: null });
    const back = await record("writer", writer, "get_app_state", { app: "TextEdit", query: "TextArea" }, { sessionId: null });
    if (!back.text.includes(reads[0] || "agent-1")) throw new Error(`the note did not land: ${back.text.slice(0, 300)}`);
    // File > Close is disabled for a background app, so press the window's
    // close button (the first unlabelled button, the leftmost traffic light).
    const chrome = await quiet(writer, "get_app_state", { app: "TextEdit", max_depth: 4 });
    const closeButton = /\[(e\d+)\] Button[ \t]*$/m.exec(chrome.text)?.[1];
    if (!closeButton) throw new Error(`no close button: ${chrome.text.slice(0, 300)}`);
    await record("writer", writer, "click", { app: "TextEdit", element_id: closeButton }, { sessionId: null });
    createdDocument = false;
    await record("writer", writer, "get_app_state", { app: "TextEdit" }, { sessionId: null });

    const doc = { recorded: "2026-12-10", client: "T3 Code", prompt: PROMPT, agents: AGENTS, steps: [...steps].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs).map(sanitise) };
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
    try {
      if (createdDocument && servers[0]) {
        // The close button did not run (a step threw first): if this script launched TextEdit, discard its documents and quit; otherwise leave it and warn.
        if (launchedTextEdit) execFileSync("osascript", ["-e", TEXTEDIT_QUIT]);
        else console.error("warning: could not close the recorder's TextEdit document; close it by hand");
      } else if (launchedTextEdit) {
        execFileSync("osascript", ["-e", TEXTEDIT_QUIT]);
      }
    } catch {}
    try { socket?.close(); } catch {}
    try { if (browser) process.kill(-browser.pid, "SIGKILL"); } catch {}
    for (const server of servers) try { server.close(); } catch {}
    await delay(300);
    await rm(support, { recursive: true, force: true }).catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error); process.exit(1); });
}
