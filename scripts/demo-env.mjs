#!/usr/bin/env node
// The demo environment for filming the site's hero: a headless Zen with a
// throwaway profile and the Deskhand add-on, tied to its own support directory
// so the user's own Zen and Deskhand are never contacted.
//
//   node scripts/demo-env.mjs start <server binary> [zen binary]   (stays in the foreground)
//   node scripts/demo-env.mjs stop <support dir>
//
// `start` writes <dir>/demo-env.json and prints it. The add-on is installed
// over WebDriver BiDi as a temporary add-on, which Zen removes when the BiDi
// session ends, so `start` keeps that session open until `stop` signals it
// (or it is interrupted). Run it in the background. The demo MCP server is not
// started here: the caller spawns it from the printed `mcp` entry, and the
// add-on links once that server owns the bridge socket in <dir>.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function mcpEntry(binary, supportDir) {
  return {
    command: path.resolve(binary),
    args: [],
    env: {
      COMPUTER_USE_SUPPORT_DIR: supportDir,
      COMPUTER_USE_BROWSER: "1",
      COMPUTER_USE_AGENT_CURSOR: "0",
      COMPUTER_USE_USE_INDICATOR: "0",
    },
  };
}

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

async function start(binary, browserPath) {
  const supportDir = await mkdtemp(path.join(os.tmpdir(), "dh-demo-"));
  const profileDir = path.join(supportDir, "profile");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(profileDir);
  await writeFile(path.join(profileDir, "user.js"), [
    'user_pref("extensions.autoDisableScopes", 0);',
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
  ].join("\n"));
  const mcp = mcpEntry(binary, supportDir);
  const port = await freePort();
  const browser = spawn(browserPath,
    ["--headless", "--no-remote", "--profile", profileDir, "--remote-debugging-port", String(port)],
    { env: { ...process.env, MOZ_HEADLESS: "1", ...mcp.env }, stdio: "ignore", detached: true });
  const teardown = async () => {
    try { process.kill(-browser.pid, "SIGKILL"); } catch {}
    await delay(300);
    await rm(supportDir, { recursive: true, force: true }).catch(() => {});
  };
  try {
    let socket;
    for (let attempt = 0; attempt < 150 && !socket; attempt++) {
      await delay(200);
      socket = await new Promise((resolve) => {
        const candidate = new WebSocket(`ws://127.0.0.1:${port}/session`);
        candidate.onopen = () => resolve(candidate);
        candidate.onerror = () => resolve(null);
      });
    }
    if (!socket) throw new Error("the browser's WebDriver BiDi endpoint never came up");
    const replies = new Map();
    let nextId = 0;
    socket.onmessage = (event) => { const m = JSON.parse(event.data); replies.get(m.id)?.(m); };
    const bidi = (method, params = {}) => new Promise((resolve) => {
      const id = ++nextId;
      replies.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });
    const session = await bidi("session.new", { capabilities: {} });
    if (session.error) throw new Error(`BiDi session.new: ${JSON.stringify(session)}`);
    const installed = await bidi("webExtension.install", { extensionData: { type: "path", path: path.join(root, "firefox-extension") } });
    if (installed.error) throw new Error(`webExtension.install: ${JSON.stringify(installed)}`);

    const env = { supportDir, browserPid: browser.pid, startPid: process.pid, profileDir, mcp };
    await writeFile(path.join(supportDir, "demo-env.json"), JSON.stringify(env, null, 2));
    console.log(JSON.stringify(env, null, 2));

    // Hold the BiDi session open: the temporary add-on lives only as long as it.
    await new Promise((resolve) => {
      for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.once(signal, resolve);
      browser.once("exit", resolve);
    });
    try { socket.close(); } catch {}
  } finally {
    await teardown();
  }
}

async function stop(supportDir) {
  const dir = path.resolve(supportDir);
  if (!path.basename(dir).startsWith("dh-demo-")) throw new Error(`refusing to stop ${dir}: not a dh-demo-* directory`);
  let env;
  try { env = JSON.parse(await readFile(path.join(dir, "demo-env.json"), "utf8")); } catch {}
  if (env?.startPid) { try { process.kill(env.startPid, "SIGTERM"); } catch {} }
  if (env?.browserPid) { try { process.kill(-env.browserPid, "SIGKILL"); } catch {} }
  await delay(500);
  await rm(dir, { recursive: true, force: true });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, arg, browserPath = "/Applications/Zen.app/Contents/MacOS/zen"] = process.argv.slice(2);
  if (command === "start" && arg) await start(arg, browserPath);
  else if (command === "stop" && arg) await stop(arg);
  else { console.error("usage: demo-env.mjs start <server binary> [zen binary] | stop <support dir>"); process.exit(2); }
}
