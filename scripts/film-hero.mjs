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
import { mkdir, mkdtemp, readFile, rename, stat, writeFile } from "node:fs/promises";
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

export function findTextEditWindow(windows) {
  return windows.find((w) => w.owner === "TextEdit" && w.layer === 0 && w.onscreen) ?? null;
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
      const shot = await server.call("browser_screenshot", { browser: "zen", tab_id: id });
      if (shot.isError || !shot.images?.length) continue;
      const ms = elapsed();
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
  execFileSync("swiftc", ["-O", path.join(here, "film-hero", "windows.swift"), "-o", bin], { stdio: ["ignore", "ignore", "inherit"] });
  return bin;
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const positional = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && argv[i - 1].startsWith("--")));
  const [demoDir, outDir] = positional;
  const t3Window = Number(flag("--t3-window"));
  const seconds = Number(flag("--seconds") ?? 240);
  if (!demoDir || !outDir || !Number.isInteger(t3Window)) {
    console.error("usage: film-hero.mjs <demo dir> <out dir> --t3-window <id> [--seconds 240]");
    process.exit(2);
  }
  const demo = JSON.parse(await readFile(path.join(demoDir, "demo-env.json"), "utf8"));
  const helper = await windowHelper();
  await mkdir(path.join(outDir, "t3"), { recursive: true });
  await mkdir(path.join(outDir, "textedit"), { recursive: true });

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
      return (await stat(file)).size > 0;
    } catch { return false; }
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

  const finish = () => { stopping = true; };
  process.on("SIGINT", finish);
  process.on("SIGTERM", finish);
  setTimeout(finish, seconds * 1000);

  const loops = [
    every(1000, async () => {
      windows = parseWindowList(await run(helper, []));
      textEditId = findTextEditWindow(windows)?.id ?? null;
    }),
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
  await Promise.all(loops);
  await save();
  server.close();
  console.log(`film-hero: ${t3.length} t3, ${textedit.length} textedit, ${[...tabs.values()].reduce((n, a) => n + a.length, 0)} tab frames over ${(elapsed() / 1000).toFixed(1)} s`);
  process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
