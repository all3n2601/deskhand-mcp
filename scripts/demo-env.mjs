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
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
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
      COMPUTER_USE_BACKGROUND_ONLY: "1",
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

// Pure: may `stop` act on this directory? `env` is the parsed demo-env.json (or null).
export function stopRefusal(dir, tmpRoot, env) {
  const resolved = path.resolve(dir);
  if (path.dirname(resolved) !== path.resolve(tmpRoot)) return `${resolved} is not a direct child of ${tmpRoot}`;
  if (!path.basename(resolved).startsWith("dh-demo-")) return `${resolved} is not a dh-demo-* directory`;
  if (!env || typeof env !== "object") return `${resolved} has no readable demo-env.json`;
  if (env.supportDir !== resolved) return `demo-env.json in ${resolved} names a different supportDir`;
  return null;
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function start(binary, browserPath) {
  for (const [what, file] of [["server binary", binary], ["Zen binary", browserPath]]) {
    if (!existsSync(file)) { console.error(`${what} not found: ${file}`); process.exit(2); }
  }
  const supportDir = await mkdtemp(path.join(os.tmpdir(), "dh-demo-"));
  const profileDir = path.join(supportDir, "profile");
  await mkdir(profileDir);
  await writeFile(path.join(profileDir, "user.js"), [
    'user_pref("extensions.autoDisableScopes", 0);',
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
  ].join("\n"));
  const mcp = mcpEntry(binary, supportDir);
  // Nothing COMPUTER_USE_* may leak in: Identity.swift also honours
  // COMPUTER_USE_BRIDGE_SOCKET, _PROFILE, _ENV_PREFIX and _HISTORY_DIR.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COMPUTER_USE_")));
  const stripped = Object.keys(process.env).filter((key) => key.startsWith("COMPUTER_USE_"));
  if (stripped.length) console.error(`demo-env: ignoring inherited ${stripped.join(", ")}`);
  const port = await freePort();

  // Signals and a dying Zen abort startup too, so `finally` always tears down.
  let abort;
  const aborted = new Promise((resolve) => { abort = resolve; });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.once(signal, () => abort(signal));
  const browser = spawn(browserPath,
    ["--headless", "--no-remote", "--profile", profileDir, "--remote-debugging-port", String(port)],
    { env: { ...inherited, MOZ_HEADLESS: "1", ...mcp.env }, stdio: "ignore", detached: true });
  browser.once("exit", () => abort("browser exited"));
  let socket;
  let stopping = false;
  aborted.then(() => { stopping = true; });
  try {
    for (let attempt = 0; attempt < 150 && !socket && !stopping; attempt++) {
      await Promise.race([delay(200), aborted]);
      if (stopping) break;
      socket = await new Promise((resolve) => {
        const candidate = new WebSocket(`ws://127.0.0.1:${port}/session`);
        candidate.onopen = () => resolve(candidate);
        candidate.onerror = () => resolve(null);
      });
    }
    if (stopping) return;
    if (!socket) throw new Error("the browser's WebDriver BiDi endpoint never came up");
    const replies = new Map();
    let nextId = 0;
    socket.onmessage = (event) => { const m = JSON.parse(event.data); replies.get(m.id)?.(m); };
    const bidi = (method, params = {}) => Promise.race([
      new Promise((resolve) => {
        const id = ++nextId;
        replies.set(id, resolve);
        socket.send(JSON.stringify({ id, method, params }));
      }),
      delay(20000).then(() => { throw new Error(`BiDi ${method} timed out`); }),
      aborted.then(() => ({ aborted: true })),
    ]);
    const session = await bidi("session.new", { capabilities: {} });
    if (session.aborted) return;
    if (session.error) throw new Error(`BiDi session.new: ${JSON.stringify(session)}`);
    const installed = await bidi("webExtension.install", { extensionData: { type: "path", path: path.join(root, "firefox-extension") } });
    if (installed.aborted) return;
    if (installed.error) throw new Error(`webExtension.install: ${JSON.stringify(installed)}`);

    const env = { supportDir, browserPid: browser.pid, startPid: process.pid, profileDir, mcp };
    await writeFile(path.join(supportDir, "demo-env.json"), JSON.stringify(env, null, 2));
    console.log(JSON.stringify(env, null, 2));
    // Hold the BiDi session open: the temporary add-on may live only as long as it.
    await aborted;
  } finally {
    try { socket?.close(); } catch {}
    try { process.kill(-browser.pid, "SIGKILL"); } catch {}
    await delay(300);
    await rm(supportDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function stop(supportDir) {
  const dir = path.resolve(supportDir);
  let env = null;
  try { env = JSON.parse(await readFile(path.join(dir, "demo-env.json"), "utf8")); } catch {}
  const refusal = stopRefusal(dir, await realpath(os.tmpdir()).catch(() => os.tmpdir()), env)
    && stopRefusal(dir, os.tmpdir(), env);
  if (refusal) { console.error(`refusing to stop: ${refusal}`); process.exit(1); }
  if (env.startPid && alive(env.startPid)) {
    try { process.kill(env.startPid, "SIGTERM"); } catch {}
    for (let i = 0; i < 50 && alive(env.startPid); i++) await delay(100);
  }
  if (env.browserPid) {
    const command = await new Promise((resolve) => {
      execFile("ps", ["-p", String(env.browserPid), "-o", "command="], (error, out) => resolve(error ? "" : out));
    });
    if (command.includes(env.profileDir)) { try { process.kill(-env.browserPid, "SIGKILL"); } catch {} }
    else if (command) console.error(`pid ${env.browserPid} is not our Zen; not killing it`);
  }
  await rm(dir, { recursive: true, force: true });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, arg, browserPath = "/Applications/Zen.app/Contents/MacOS/zen"] = process.argv.slice(2);
  if (command === "start" && arg) await start(arg, browserPath);
  else if (command === "stop" && arg) await stop(arg);
  else { console.error("usage: demo-env.mjs start <server binary> [zen binary] | stop <support dir>"); process.exit(2); }
}
