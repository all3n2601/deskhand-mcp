#!/usr/bin/env node
// Frame capture for filming the site's hero. Nothing is staged and no window is
// touched: T3 and TextEdit frames come from `screencapture -l <window id>`, and
// browser frames from `browser_screenshot` of the demo env's tabs.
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

const isDocumentWindow = (w) =>
  w.owner === "TextEdit" && w.layer === 0 && w.onscreen && w.title !== "" && w.w >= 300 && w.h >= 200;

/**
 * The TextEdit document window to film: keep `currentId` while it is still a
 * document window on screen, otherwise the largest titled one of reasonable
 * size. Open/Save panels, tiny and titleless windows are never picked.
 */
export function findTextEditWindow(windows, currentId = null) {
  const candidates = windows.filter(isDocumentWindow);
  if (currentId !== null && candidates.some((w) => w.id === currentId)) return candidates.find((w) => w.id === currentId);
  return candidates.sort((a, b) => b.w * b.h - a.w * a.h)[0] ?? null;
}

export function titleOf(windows, id) {
  return windows.find((w) => w.id === id)?.title ?? "";
}

export function assembleFrames({ startedAt, t3, textedit, tabs }) {
  const tabEntries = tabs instanceof Map ? [...tabs.entries()] : Object.entries(tabs ?? {});
  return { startedAt, t3, textedit, tabs: Object.fromEntries(tabEntries) };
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

/**
 * One pass over the demo tabs. A failed list yields nothing; a tab whose
 * screenshot fails (typically closed between list and screenshot) is skipped.
 * Returns [{tabId, entry: {ms, file, url}}].
 */
export async function captureTabs(server, { elapsed, write }) {
  let tabs;
  try {
    const listed = await server.call("browser_list_tabs", { browser: "zen", all: true });
    if (listed.isError) return [];
    tabs = parseTabList(listed.text);
  } catch { return []; }
  const frames = [];
  for (const tab of tabs) {
    const id = tab.id ?? tab.tab_id;
    if (id === undefined || id === null) continue;
    try {
      const ms = elapsed();
      const shot = await server.call("browser_screenshot", { browser: "zen", tab_id: id });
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
  const demo = JSON.parse(await readFile(path.join(demoDir, "demo-env.json"), "utf8"));
  const { bin: helper, dir: helperDir } = await windowHelper();
  await mkdir(path.join(outDir, "t3"), { recursive: true });
  await mkdir(path.join(outDir, "textedit"), { recursive: true });

  // McpServer spreads process.env into the child, so nothing COMPUTER_USE_* may
  // be inherited: it could point the peer at the user's own Deskhand.
  const stripped = inheritedComputerUse(process.env);
  if (stripped.length) console.error(`film-hero: ignoring inherited ${stripped.join(", ")}`);
  for (const key of stripped) delete process.env[key];
  const server = await McpServer.start(demo.mcp.command, demo.mcp.env);
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const elapsed = () => Math.round(performance.now() - t0);
  const t3 = [], textedit = [], tabs = new Map();
  let stopping = false;
  let t3Warned = false;
  let windows = [];
  let textEditId = null;
  const write = async (rel, buf) => {
    const file = path.join(outDir, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, buf);
  };
  const save = async () => {
    const tmp = path.join(outDir, "frames.json.tmp");
    await writeFile(tmp, JSON.stringify(assembleFrames({ startedAt, t3, textedit, tabs })));
    await rename(tmp, path.join(outDir, "frames.json"));
  };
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

  const finish = () => {
    if (stopping) process.exit(130); // a second signal forces the exit
    stopping = true;
  };
  process.on("SIGINT", finish);
  process.on("SIGTERM", finish);
  const refresh = async () => {
    windows = parseWindowList(await run(helper, []));
    textEditId = findTextEditWindow(windows, textEditId)?.id ?? null;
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
    every(1000 / 6, async () => {
      if (textEditId === null) return;
      const ms = elapsed();
      if (await shoot(textEditId, `textedit/${ms}.png`)) textedit.push({ ms, file: `textedit/${ms}.png` });
    }),
    every(1000 / 3, async () => {
      for (const { tabId, entry } of await captureTabs(server, { elapsed, write })) {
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
  await rm(helperDir, { recursive: true, force: true });
  console.log(`film-hero: ${t3.length} t3, ${textedit.length} textedit, ${[...tabs.values()].reduce((n, a) => n + a.length, 0)} tab frames over ${(elapsed() / 1000).toFixed(1)} s`);
  process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
