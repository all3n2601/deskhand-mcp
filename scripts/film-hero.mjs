#!/usr/bin/env node
// Frame capture for filming the site's hero. Nothing is staged and no window is
// touched: T3 frames come from `screencapture -l <window id>`, TextEdit frames
// from Deskhand's read-only `screenshot` (it works on a hidden app), and browser
// frames from `browser_screenshot` of the demo env's tabs.
//
//   node scripts/film-hero.mjs <demo dir> <out dir> --t3-window <id> [--seconds 240]
//
// Writes <out>/t3/<ms>.png, <out>/textedit/<ms>.png, <out>/tabs/<tabId>/<ms>.png
// and <out>/frames.json. Stops on SIGINT/SIGTERM or after --seconds.
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "./mcp-client.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

// ---- pure parts ------------------------------------------------------------

/** Parse the window helper's JSON lines; anything malformed is dropped. */
export function parseWindowList(text) {
  const windows = [];
  for (const line of String(text).split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let row;
    try { row = JSON.parse(trimmed); } catch { continue; }
    if (!Number.isInteger(row.id) || typeof row.owner !== "string") continue;
    windows.push({
      id: row.id,
      owner: row.owner,
      title: typeof row.title === "string" ? row.title : "",
      layer: Number.isInteger(row.layer) ? row.layer : 0,
      onscreen: row.onscreen === true,
      w: Number(row.w) || 0,
      h: Number(row.h) || 0,
    });
  }
  return windows;
}

/** Names of the COMPUTER_USE_* variables an environment carries; none may reach the demo server. */
export function inheritedComputerUse(env) {
  return Object.keys(env).filter((key) => key.startsWith("COMPUTER_USE_"));
}

export function titleOf(windows, id) {
  return windows.find((w) => w.id === id)?.title ?? "";
}

export function assembleFrames({ startedAt, t3, textedit, tabs, polls }) {
  const tabEntries = tabs instanceof Map ? [...tabs.entries()] : Object.entries(tabs ?? {});
  const out = { startedAt, t3, textedit, tabs: Object.fromEntries(tabEntries) };
  // polls: times a source was observed for certain (frame taken, or known to be
  // gone). compose-hero shows a pane as closed only when polls continued after
  // its last frame, so a stalled capture never reads as a closed window.
  if (polls) out.polls = polls;
  return out;
}

// browser_list_tabs answers in text: `  tab_id=1  Title  [https://url/]  (note)`.
export function parseTabList(text) {
  const tabs = [];
  for (const line of String(text).split("\n")) {
    const m = line.match(/tab_id=(\d+)\s+.*\[([^\]]*)\]/);
    if (m) tabs.push({ id: Number(m[1]), url: m[2] });
  }
  return tabs;
}

export const CALL_TIMEOUT_MS = 4000;

/**
 * One TextEdit frame through Deskhand's read-only `screenshot` (works for a
 * hidden app, raises nothing). Returns {ms, frame, observed}: frame is {ms,
 * file} or null; observed is true when the answer is certain (TextEdit not
 * running, a frame, or an error reply such as no window) and false when the
 * call threw or timed out.
 */
export async function captureTextEdit(server, { running, elapsed, write }) {
  const ms = elapsed();
  if (!running()) return { ms, frame: null, observed: true };
  try {
    const shot = await server.call("screenshot", { app: "TextEdit", format: "png", max_width: 1400 }, CALL_TIMEOUT_MS);
    if (shot.isError || !shot.images?.length) return { ms, frame: null, observed: true };
    const file = `textedit/${ms}.png`;
    await write(file, Buffer.from(shot.images[0].data, "base64"));
    return { ms, frame: { ms, file }, observed: true };
  } catch { return { ms, frame: null, observed: false }; }
}

/**
 * One pass over the demo tabs. A failed list yields nothing; a tab whose
 * screenshot fails (typically closed between list and screenshot) is skipped.
 * Returns [{tabId, entry: {ms, file, url}}].
 */
export async function captureTabs(server, { elapsed, write, observed = () => {} }) {
  let tabs;
  try {
    const at = elapsed();
    const listed = await server.call("browser_list_tabs", { browser: "zen", all: true }, CALL_TIMEOUT_MS);
    if (listed.isError) return [];
    tabs = parseTabList(listed.text);
    observed(at);
  } catch { return []; }
  const frames = [];
  for (const tab of tabs) {
    const id = tab.id ?? tab.tab_id;
    if (id === undefined || id === null) continue;
    try {
      const ms = elapsed();
      const shot = await server.call("browser_screenshot", { browser: "zen", tab_id: id }, CALL_TIMEOUT_MS);
      if (shot.isError || !shot.images?.length) continue;
      const file = `tabs/${id}/${ms}.png`;
      await write(file, Buffer.from(shot.images[0].data, "base64"));
      frames.push({ tabId: String(id), entry: { ms, file, url: tab.url ?? "" } });
    } catch { /* tab went away */ }
  }
  return frames;
}

// ---- live capture ------------------------------------------------------------

const run = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { maxBuffer: 16 << 20 }, (error, stdout, stderr) => error ? reject(Object.assign(error, { stderr })) : resolve(stdout));
});

async function windowHelper() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "film-hero-"));
  const bin = path.join(dir, "windows");
  try {
    execFileSync("swiftc", ["-O", path.join(here, "film-hero", "windows.swift"), "-o", bin], { stdio: ["ignore", "ignore", "inherit"] });
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return { bin, dir };
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const positional = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && argv[i - 1].startsWith("--")));
  const [demoDir, outDir] = positional;
  const t3Window = Number(flag("--t3-window"));
  const seconds = Number(flag("--seconds") ?? 240);
  if (!demoDir || !outDir || !Number.isInteger(t3Window) || t3Window <= 0 || !Number.isFinite(seconds) || seconds <= 0) {
    console.error("usage: film-hero.mjs <demo dir> <out dir> --t3-window <positive id> [--seconds <positive, default 240>]");
    process.exit(2);
  }
  // TextEdit is filmed whole (its largest window), so a TextEdit that is
  // already running could put the user's own documents in the film.
  if (await run("pgrep", ["-x", "TextEdit"]).then(() => true, () => false)) {
    console.error("film-hero: TextEdit is already running; quit it first so none of your documents are filmed");
    process.exit(2);
  }
  const demo = JSON.parse(await readFile(path.join(demoDir, "demo-env.json"), "utf8"));
  const { bin: helper, dir: helperDir } = await windowHelper();
  await mkdir(path.join(outDir, "t3"), { recursive: true });
  await mkdir(path.join(outDir, "textedit"), { recursive: true });

  // McpServer spreads process.env into the child, so nothing COMPUTER_USE_* may
  // be inherited: it could point the peer at the user's own Deskhand.
  const stripped = inheritedComputerUse(process.env);
  if (stripped.length) console.error(`film-hero: ignoring inherited ${stripped.join(", ")}`);
  for (const key of stripped) delete process.env[key];
  // Two peers, so a stalled TextEdit screenshot can't hold up the tab frames
  // (in take 3 both stopped together at ~51 s).
  const server = await McpServer.start(demo.mcp.command, demo.mcp.env);
  const tabServer = await McpServer.start(demo.mcp.command, demo.mcp.env);
  // A terminal's Ctrl-C also reaches the server children; writes to a closed
  // stdin then raise EPIPE, which must not crash the run (it exited 1 before).
  server.child.stdin.on("error", () => {});
  tabServer.child.stdin.on("error", () => {});
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const elapsed = () => Math.round(performance.now() - t0);
  const t3 = [], textedit = [], tabs = new Map();
  const polls = { textedit: [], tabs: [] };
  let stopping = false;
  let t3Warned = false;
  let windows = [];
  let textEditRunning = false;
  const write = async (rel, buf) => {
    const file = path.join(outDir, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, buf);
  };
  // Saves are serialized: the periodic save can still be running when the final
  // one starts, and two writers sharing frames.json.tmp make one rename fail.
  let saving = Promise.resolve();
  const save = () => (saving = saving.catch(() => {}).then(async () => {
    const tmp = path.join(outDir, "frames.json.tmp");
    await writeFile(tmp, JSON.stringify(assembleFrames({ startedAt, t3, textedit, tabs, polls })));
    await rename(tmp, path.join(outDir, "frames.json"));
  }));
  const shoot = async (id, rel) => {
    const file = path.join(outDir, rel);
    try {
      await run("screencapture", ["-x", "-o", `-l${id}`, file]);
      if ((await stat(file)).size > 0) return true;
    } catch { /* no image */ }
    await rm(file, { force: true });
    return false;
  };
  const every = (period, fn) => (async () => {
    let next = performance.now();
    while (!stopping) {
      try { await fn(); } catch (error) { console.error(`film-hero: ${error.message}`); }
      next += period;
      const wait = next - performance.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait)); else next = performance.now();
    }
  })();

  // Late errors from calls still in flight at shutdown must not fail the run.
  for (const event of ["uncaughtException", "unhandledRejection"]) {
    process.on(event, (error) => console.error(`film-hero: ${event}: ${error?.message ?? error}`));
  }
  const finish = () => {
    if (stopping) process.exit(130); // a second signal forces the exit
    stopping = true;
  };
  process.on("SIGINT", finish);
  process.on("SIGTERM", finish);
  const refresh = async () => {
    windows = parseWindowList(await run(helper, []));
  };
  await refresh(); // titles are known from the first frame
  setTimeout(() => { stopping = true; }, seconds * 1000);

  const loops = [
    every(1000, refresh),
    every(1000 / 6, async () => {
      const ms = elapsed();
      if (!(await shoot(t3Window, `t3/${ms}.png`))) {
        if (!t3Warned) { t3Warned = true; console.error(`film-hero: cannot capture window ${t3Window} (not on screen?)`); }
      } else t3.push({ ms, file: `t3/${ms}.png`, title: titleOf(windows, t3Window) });
    }),
    every(1000, async () => {
      textEditRunning = await run("pgrep", ["-x", "TextEdit"]).then(() => true, () => false);
    }),
    // 1 Hz: the agent's own TextEdit screenshot timed out in take 3 while this ran at 3 Hz.
    every(1000, async () => {
      const { ms, frame, observed } = await captureTextEdit(server, { running: () => textEditRunning, elapsed, write });
      if (frame) textedit.push(frame);
      if (observed) polls.textedit.push(ms);
    }),
    every(1000 / 3, async () => {
      for (const { tabId, entry } of await captureTabs(tabServer, { elapsed, write, observed: (ms) => polls.tabs.push(ms) })) {
        if (!tabs.has(tabId)) tabs.set(tabId, []);
        tabs.get(tabId).push(entry);
      }
    }),
    every(3000, save),
  ];
  // In-flight MCP calls get 5 s to finish; then we stop waiting for them.
  await Promise.race([Promise.all(loops), new Promise((resolve) => {
    const wait = setInterval(() => { if (stopping) { clearInterval(wait); setTimeout(resolve, 5000).unref(); } }, 100);
  })]);
  await save();
  server.close();
  tabServer.close();
  await rm(helperDir, { recursive: true, force: true });
  console.log(`film-hero: ${t3.length} t3, ${textedit.length} textedit, ${[...tabs.values()].reduce((n, a) => n + a.length, 0)} tab frames over ${(elapsed() / 1000).toFixed(1)} s`);
  process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
