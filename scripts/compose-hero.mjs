#!/usr/bin/env node
// Composes the site's hero film from the window frames film-hero.mjs captured.
//
//   node scripts/compose-hero.mjs <frames dir> <transcript.json> --title "<demo thread title>" \
//        [--crop x,y,w,h] [--from-ms n] [--to-ms n] \
//        [--out-dir docs/site/img] [--fps 10] [--max-bytes 1500000]
//
// <frames dir>/frames.json (from film-hero.mjs):
//   { startedAt, t3: [{ms, file, title}], textedit: [{ms, file}], tabs: { [tabId]: [{ms, file, url}] } }
// Every `file` is relative to <frames dir> (absolute paths are kept as they are).
// transcript.json (produced from the T3 thread by the controller):
//   { "startedAt": <epoch ms, informational>,
//     "calls": [{ "ms": <ms since capture start, same clock as frames.json>,
//                 "tool": "browser_fill", "summary": "short args summary" }] }
// The caption shows the latest call at or before each moment: "<tool> <summary>".
//
// Layout (1920x900): left 1280x852 the whole T3 window (or the --crop of it; aspect
// preserved, padded); right column 640 wide: top 640x452 the tab whose content changed
// most recently, bottom 640x400 TextEdit; a 48px caption bar along the bottom.
//
// T3 frames: a frame is kept only when every T3 frame within ±1000 ms of it carries
// --title (titles are sampled at 1 Hz, frames at 6 Hz, so a frame next to a title change
// may show the other thread). --from-ms/--to-ms trim the T3 frames to that range
// (inclusive, on the frames.json clock: ms since capture start). The take runs from the
// first to the last kept T3 frame, and the last output frame is that last T3 frame.
// Real time when <= 45 s, else scaled to ~30 s with an "N× speed" badge (N to one decimal).
//
// Tab and TextEdit panes: blank until the source's first frame. A source is closed at
// time t when its newest frame at or before t is more than 1500 ms old and T3 frames exist
// after the source's last frame (the take ran on without it); a closed pane is blank with
// a centred "TextEdit closed" / "Tab closed". The tab pane shows, among tabs that are not
// closed, the one whose content (sha1 of the frame file) changed most recently; it reads
// "Tab closed" only when every tab seen so far is closed. A source file that is missing
// repeats that pane's previous frame.
//
// Method: (1) each distinct source frame is cropped/scaled/padded to its pane size by one
// ffmpeg call (4 in parallel); (2) captions, badge and pane labels are rendered to PNGs by
// compose-hero-captions.swift (this ffmpeg build has no drawtext); (3) per-pane ffconcat
// lists at the output fps feed ONE ffmpeg filter graph (hstack/vstack/pad/overlay) that
// writes a lossless ffv1 master; (4) the master is encoded two-pass to VP9 .webm and H.264
// .mp4 (+faststart, yuv420p) with a target bitrate derived from the budget, retried up to 3
// times at lower bitrates; (5) the poster is the last composed frame, cwebp'd at the widest
// size and best quality that fits ~22 KB (40 KB at most).
// Outputs are written to a temp dir next to <out-dir> and renamed into place only after
// every encode succeeded within budget, so a failed run leaves the previous take intact.
// Requires macOS (swift, CoreText), ffmpeg (libvpx-vp9, libx264) and cwebp, found on PATH
// (else /opt/homebrew/bin).
// Writes <out-dir>/hero-take.json = { durationMs, speed, startedAt, width, height }, read by
// build-hero-replay.mjs (the caption's speed bracket and date, the <video>'s size) and by
// site-check; startedAt is frames.json's, width and height the canvas's. Prints { durationMs, speed, bytes: { webm, mp4, webp } }.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));

export const FALLBACK_BIN = "/opt/homebrew/bin";

const isExecutable = (file) => {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** The first executable `name` on PATH, else the Homebrew one. */
export function resolveTool(name, envPath = process.env.PATH ?? "", exists = isExecutable) {
  for (const dir of String(envPath).split(path.delimiter)) {
    if (dir && exists(path.join(dir, name))) return path.join(dir, name);
  }
  return path.join(FALLBACK_BIN, name);
}

export const FFMPEG = resolveTool("ffmpeg");
export const CWEBP = resolveTool("cwebp");
export const CAPTION_FONT = "Menlo"; // CoreText font name; Menlo.ttc ships in /System/Library/Fonts
export const CANVAS = { w: 1920, h: 900 };
export const BAR_H = 48;
export const PANES = { t3: { w: 1280, h: 852 }, tab: { w: 640, h: 452 }, textedit: { w: 640, h: 400 } };
export const PANE_LABELS = { tab: "Tab closed", textedit: "TextEdit closed" };
export const BG = "0x0b0d10";
export const REAL_TIME_MAX_MS = 45_000;
export const TARGET_MS = 30_000;
export const VIDEO_BUDGET = 1_500_000;
export const POSTER_BUDGET = 40_000;
export const POSTER_TARGET = 22_000;
export const POSTER_WIDTHS = [1920, 1600, 1280, 960];
export const ATTEMPTS = 3;
export const TITLE_WINDOW_MS = 1000;
export const GONE_AFTER_MS = 1500;
/** Plan value for a pane whose source has closed (vs null: not there yet). */
export const CLOSED = ":closed";
const OUTPUTS = ["hero-take.webm", "hero-take.mp4", "hero-take.webp", "hero-take.json"];

// ---- pure parts ------------------------------------------------------------

/** Real time up to 45 s, otherwise scaled to about 30 s (speed rounded to one decimal). */
export function computeSpeed(realMs) {
  if (realMs <= REAL_TIME_MAX_MS) return { speed: 1, outMs: realMs };
  const speed = Math.round((realMs / TARGET_MS) * 10) / 10;
  return { speed, outMs: realMs / speed };
}

export function parseCrop(text) {
  const parts = String(text).split(",").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n)) || parts[2] <= 0 || parts[3] <= 0) {
    throw new Error(`--crop must be x,y,w,h (got "${text}")`);
  }
  const [x, y, w, h] = parts;
  return { x, y, w, h };
}

const byMs = (list) => [...list].sort((a, b) => a.ms - b.ms);

/** frames.json with every `file` resolved against the frames dir. */
export function resolveFramePaths(frames, framesDir) {
  const fix = (list) => (list ?? []).map((f) => ({ ...f, file: path.resolve(framesDir, f.file) }));
  return {
    ...frames,
    t3: fix(frames.t3),
    textedit: fix(frames.textedit),
    tabs: Object.fromEntries(Object.entries(frames.tabs ?? {}).map(([id, list]) => [id, fix(list)])),
  };
}

/**
 * Keep only the frames from the demo thread: a frame stays only when every T3 frame within
 * ±windowMs of it has the title (titles are sampled more slowly than frames). Sorted by ms.
 */
export function filterT3(frames, title, windowMs = TITLE_WINDOW_MS) {
  const sorted = byMs(frames);
  const other = sorted.filter((f) => f.title !== title).map((f) => f.ms);
  return sorted.filter((f) => f.title === title && !other.some((ms) => Math.abs(ms - f.ms) <= windowMs));
}

/** T3 frames with fromMs <= ms <= toMs (either bound optional). */
export function trimT3(frames, { fromMs, toMs } = {}) {
  return frames.filter((f) => (fromMs === undefined || f.ms >= fromMs) && (toMs === undefined || f.ms <= toMs));
}

const latestAt = (list, ms) => {
  let hit = null;
  for (const f of list) {
    if (f.ms <= ms) hit = f;
    else break;
  }
  return hit;
};

/**
 * What a TextEdit or tab source shows at `ms` (its list sorted by ms): null before its
 * first frame; CLOSED when its newest frame is more than 1500 ms old and T3 ran on past
 * its last frame (lastT3Ms); otherwise that newest frame.
 * polls (film-hero's certain observations of that source, sorted ms) tighten CLOSED: the
 * source must also have been observed after its newest frame, so a capture that stalled
 * keeps showing its last frame instead of claiming the window closed.
 */
export function sourceAt(list, ms, lastT3Ms, polls) {
  const f = latestAt(list, ms);
  if (!f) return null;
  if (ms - f.ms > GONE_AFTER_MS && lastT3Ms > list[list.length - 1].ms
      && (!polls || polls.some((p) => p > f.ms && p <= ms))) return CLOSED;
  return f;
}

/** Each frame gets changedAt: when that tab's content last changed (an unknown hash counts as a change). */
function changeTimes(list) {
  let changedAt = null;
  return list.map((f, i) => {
    const prev = list[i - 1];
    if (!prev || f.hash == null || prev.hash == null || f.hash !== prev.hash) changedAt = f.ms;
    return { ...f, changedAt };
  });
}

/**
 * The tab pane at `ms`: the newest frame of the open tab whose content changed most
 * recently; CLOSED when every tab seen so far has closed; null before any tab.
 * tabs: { [id]: [{ms, file, hash?}] }.
 */
export function pickTab(tabs, ms, lastT3Ms, polls, closedAt = {}) {
  let best = null;
  let seen = false;
  for (const [id, list] of Object.entries(tabs ?? {})) {
    const f = ms >= (closedAt[`tab:${id}`] ?? Infinity) ? CLOSED : sourceAt(changeTimes(byMs(list)), ms, lastT3Ms, polls);
    if (f === null) continue;
    seen = true;
    if (f !== CLOSED && (!best || f.changedAt > best.changedAt)) best = f;
  }
  return best ? best.file : seen ? CLOSED : null;
}

export function captionText(call) {
  return call ? `${call.tool} ${String(call.summary ?? "").replace(/\s+/g, " ")}`.trim() : "";
}

/**
 * When the take's own calls closed a source: { textedit: ms, "tab:<id>": ms } from calls
 * carrying `closes` ("textedit" or "tab:<id>"). The transcript is the record of what the
 * agent did, so this holds even when that source's capture had stalled.
 */
export function closeTimes(calls) {
  const out = {};
  for (const c of calls ?? []) {
    if (typeof c.closes === "string" && Number.isFinite(c.ms)) out[c.closes] = Math.min(out[c.closes] ?? Infinity, c.ms);
  }
  return out;
}

/**
 * One entry per output frame: which source file each pane shows (null = not there yet,
 * CLOSED = closed) and the caption. Output frame i shows take time startMs + i * speed *
 * 1000 / fps; the last output frame shows endMs (the last T3 frame) exactly.
 */
export function planFrames({ frames, calls, startMs, endMs, fps, speed }) {
  const step = (speed * 1000) / fps;
  const count = Math.round((endMs - startMs) / step) + 1;
  const t3 = byMs(frames.t3 ?? []);
  const lastT3Ms = t3.length ? t3[t3.length - 1].ms : endMs;
  const textedit = byMs(frames.textedit ?? []);
  const tabs = Object.fromEntries(Object.entries(frames.tabs ?? {}).map(([id, list]) => [id, changeTimes(byMs(list))]));
  const sortedCalls = byMs(calls ?? []);
  const closedAt = closeTimes(calls);
  const plan = [];
  for (let i = 0; i < count; i++) {
    const ms = i === count - 1 ? endMs : Math.min(endMs, startMs + i * step);
    const te = ms >= (closedAt.textedit ?? Infinity) ? CLOSED : sourceAt(textedit, ms, lastT3Ms, frames.polls?.textedit);
    plan.push({
      t3: latestAt(t3, ms)?.file ?? t3[0]?.file ?? null,
      tab: pickTab(tabs, ms, lastT3Ms, frames.polls?.tabs, closedAt),
      textedit: te === CLOSED ? CLOSED : te?.file ?? null,
      caption: captionText(latestAt(sortedCalls, ms)),
    });
  }
  return plan;
}

/** A pane's missing source repeats that pane's previous frame (null if there is none); CLOSED stays. */
export function resolveMissing(plan, exists) {
  const last = {};
  return plan.map((entry) => {
    const next = { ...entry };
    for (const pane of ["t3", "tab", "textedit"]) {
      if (next[pane] === CLOSED) continue;
      if (next[pane] && exists(next[pane])) last[pane] = next[pane];
      else next[pane] = last[pane] ?? null;
    }
    return next;
  });
}

/** Run-length encode a per-frame list of keys into [{key, frames}]. */
export function runLengths(keys) {
  const runs = [];
  for (const key of keys) {
    if (runs.length && runs[runs.length - 1].key === key) runs[runs.length - 1].frames++;
    else runs.push({ key, frames: 1 });
  }
  return runs;
}

export function concatList(runs, fps) {
  const q = (p) => `'${p.replaceAll("'", "'\\''")}'`;
  const lines = ["ffconcat version 1.0"];
  for (const r of runs) lines.push(`file ${q(r.key)}`, `duration ${(r.frames / fps).toFixed(6)}`);
  lines.push(`file ${q(runs[runs.length - 1].key)}`); // the demuxer drops the last duration otherwise
  return lines.join("\n") + "\n";
}

/** ffmpeg filter for one source frame -> one pane: optional crop, fit (aspect kept), pad. */
export function paneFilter(pane, crop) {
  const { w, h } = pane;
  const c = crop
    ? `crop=w='min(${crop.w},iw-${crop.x})':h='min(${crop.h},ih-${crop.y})':x=${crop.x}:y=${crop.y},`
    : "";
  return `${c}scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=${BG},format=rgb24`;
}

const USAGE = 'usage: compose-hero.mjs <frames dir> <transcript.json> --title "<thread title>" [--crop x,y,w,h] [--from-ms n] [--to-ms n] [--out-dir d] [--fps n] [--max-bytes n]';

export function parseArgs(argv) {
  const opts = { fps: 10, maxBytes: VIDEO_BUDGET, outDir: path.resolve(here, "../docs/site/img") };
  const positional = [];
  const ms = (name, text) => {
    const n = Number(text);
    if (text === undefined || text === "" || !Number.isFinite(n) || n < 0) throw new Error(`${name} must be a number of ms >= 0 (got "${text}")`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--crop") opts.crop = parseCrop(argv[++i]);
    else if (a === "--title") opts.title = argv[++i];
    else if (a === "--out-dir") opts.outDir = path.resolve(argv[++i]);
    else if (a === "--fps") opts.fps = Number(argv[++i]);
    else if (a === "--max-bytes") opts.maxBytes = Number(argv[++i]);
    else if (a === "--from-ms") opts.fromMs = ms(a, argv[++i]);
    else if (a === "--to-ms") opts.toMs = ms(a, argv[++i]);
    else if (a.startsWith("--")) throw new Error(`unknown option ${a}`);
    else positional.push(a);
  }
  [opts.framesDir, opts.transcript] = positional;
  if (!opts.framesDir || !opts.transcript || !opts.title) throw new Error(USAGE);
  if (!(opts.fps > 0) || !(opts.maxBytes > 0)) throw new Error("--fps and --max-bytes must be positive");
  if (opts.fromMs !== undefined && opts.toMs !== undefined && opts.fromMs >= opts.toMs) {
    throw new Error(`--from-ms (${opts.fromMs}) must be before --to-ms (${opts.toMs})`);
  }
  return opts;
}

// ---- rendering ---------------------------------------------------------------

const ff = (args) => run(FFMPEG, ["-hide_banner", "-v", "error", "-y", ...args], { maxBuffer: 64 * 1024 * 1024 });

async function pool(items, size, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

async function normalise(work, files, pane, crop) {
  const mapped = new Map();
  const unique = [...new Set(files)];
  await pool(unique, 4, async (file) => {
    const out = path.join(work, `${pane}-${mapped.size}-${path.basename(file)}.png`.replace(/[^\w.-]/g, "_"));
    mapped.set(file, out);
    await ff(["-i", file, "-vf", paneFilter(PANES[pane], pane === "t3" ? crop : null), "-frames:v", "1", out]);
  });
  return mapped;
}

async function blank(work, pane) {
  const out = path.join(work, `blank-${pane}.png`);
  await ff(["-f", "lavfi", "-i", `color=c=${BG}:s=${PANES[pane].w}x${PANES[pane].h}`, "-frames:v", "1", "-pix_fmt", "rgb24", out]);
  return out;
}

const swift = (spec) => run("swift", [path.join(here, "compose-hero-captions.swift"), spec]);

async function renderCaptions(work, captions, badge) {
  const items = [...new Set(captions)].map((text, i) => ({ out: path.join(work, `cap-${i}.png`), text, badge }));
  const spec = path.join(work, "captions.json");
  await writeFile(spec, JSON.stringify({ width: CANVAS.w, height: BAR_H, font: CAPTION_FONT, size: 20, items }));
  await swift(spec);
  return new Map(items.map((it) => [it.text, it.out]));
}

/** Blank panes with a centred "… closed" label: { tab: png, textedit: png }. */
async function renderClosed(work) {
  const panes = Object.keys(PANE_LABELS);
  const items = panes.map((pane) => ({ out: path.join(work, `label-${pane}.png`), text: PANE_LABELS[pane] }));
  const spec = path.join(work, "labels.json");
  await writeFile(spec, JSON.stringify({
    width: PANES.tab.w, height: 48, font: CAPTION_FONT, size: 18, items,
    align: "center", background: [0, 0, 0, 0], color: [0.5, 0.55, 0.6, 1],
  }));
  await swift(spec);
  const out = {};
  for (const [i, pane] of panes.entries()) {
    out[pane] = path.join(work, `closed-${pane}.png`);
    const { w, h } = PANES[pane];
    await ff(["-f", "lavfi", "-i", `color=c=${BG}:s=${w}x${h}`, "-i", items[i].out, "-filter_complex",
      "[0:v][1:v]overlay=(W-w)/2:(H-h)/2,format=rgb24", "-frames:v", "1", out[pane]]);
  }
  return out;
}

async function encode(codec, master, dest, durationS, budget, work) {
  let kbps = Math.min(3000, Math.floor((budget * 8 * 0.85) / durationS / 1000));
  let size = Infinity;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    kbps = Math.max(1, kbps);
    const log = path.join(work, `${codec}-pass`);
    const common = codec === "vp9"
      ? ["-c:v", "libvpx-vp9", "-b:v", `${kbps}k`, "-deadline", "good", "-cpu-used", "2", "-row-mt", "1", "-pix_fmt", "yuv420p"]
      : ["-c:v", "libx264", "-b:v", `${kbps}k`, "-maxrate", `${kbps * 2}k`, "-bufsize", `${kbps * 4}k`, "-preset", "slow", "-pix_fmt", "yuv420p"];
    await ff(["-i", master, ...common, "-pass", "1", "-passlogfile", log, "-an", "-f", codec === "vp9" ? "webm" : "mp4", "-y", "/dev/null"]);
    await ff(["-i", master, ...common, "-pass", "2", "-passlogfile", log, "-an", ...(codec === "vp9" ? [] : ["-movflags", "+faststart"]), dest]);
    size = (await stat(dest)).size;
    if (size <= budget) return size;
    kbps = Math.floor(kbps * Math.min(0.8, (budget / size) * 0.85));
  }
  await rm(dest, { force: true });
  throw new Error(`${path.basename(dest)} over budget after ${ATTEMPTS} attempts (${size} > ${budget} bytes)`);
}

/** The master's final frame as webp: widest/best that fits POSTER_TARGET, else the first that fits POSTER_BUDGET. */
async function poster(master, dest, work) {
  const png = path.join(work, "last.png");
  // decode the last second and keep overwriting: the file ends up as the true last frame
  await ff(["-sseof", "-1", "-i", master, "-update", "1", png]);
  let fallback = null;
  let size = Infinity;
  for (const width of POSTER_WIDTHS) {
    for (const q of [75, 60, 45, 30]) {
      const out = path.join(work, `poster-${width}-${q}.webp`);
      await run(CWEBP, ["-quiet", "-q", String(q), "-m", "6", "-resize", String(width), "0", png, "-o", out]);
      size = (await stat(out)).size;
      if (size <= POSTER_TARGET) {
        await copyFile(out, dest);
        return size;
      }
      if (!fallback && size <= POSTER_BUDGET) fallback = { out, size };
    }
  }
  if (fallback) {
    await copyFile(fallback.out, dest);
    return fallback.size;
  }
  throw new Error(`poster over budget (${size} > ${POSTER_BUDGET} bytes)`);
}

const sha1 = (file) => createHash("sha1").update(readFileSync(file)).digest("hex");

/** Tab frames with a content hash; a missing file keeps the previous hash (no change). */
function hashTabs(tabs) {
  return Object.fromEntries(Object.entries(tabs ?? {}).map(([id, list]) => {
    let prev = null;
    return [id, byMs(list).map((f) => {
      const hash = existsSync(f.file) ? sha1(f.file) : prev;
      prev = hash;
      return { ...f, hash };
    })];
  }));
}

export async function compose(opts) {
  const framesDir = path.resolve(opts.framesDir);
  const frames = resolveFramePaths(JSON.parse(await readFile(path.join(framesDir, "frames.json"), "utf8")), framesDir);
  const transcript = JSON.parse(await readFile(opts.transcript, "utf8"));
  if (!Array.isArray(transcript.calls)) throw new Error("transcript.json needs a calls array");
  const t3 = trimT3(filterT3(frames.t3, opts.title).filter((f) => existsSync(f.file)), opts);
  if (!t3.length) {
    const range = opts.fromMs !== undefined || opts.toMs !== undefined ? ` in ${opts.fromMs ?? 0}..${opts.toMs ?? "end"} ms` : "";
    throw new Error(`no T3 frames with title "${opts.title}"${range} (of ${frames.t3.length} captured)`);
  }
  const startMs = t3[0].ms;
  const endMs = t3[t3.length - 1].ms;
  const realMs = endMs - startMs;
  const { speed } = computeSpeed(realMs);

  const plan = resolveMissing(
    planFrames({ frames: { ...frames, t3, tabs: hashTabs(frames.tabs) }, calls: transcript.calls, startMs, endMs, fps: opts.fps, speed }),
    existsSync,
  );
  const work = await mkdtemp(path.join(os.tmpdir(), "compose-hero-"));
  await mkdir(path.dirname(opts.outDir), { recursive: true });
  const stage = await mkdtemp(path.join(path.dirname(opts.outDir), `.${path.basename(opts.outDir)}.compose-`));
  try {
    const closed = await renderClosed(work);
    const maps = {};
    for (const pane of ["t3", "tab", "textedit"]) {
      const src = plan.map((p) => p[pane]).filter((f) => f && f !== CLOSED);
      maps[pane] = await normalise(work, src, pane, opts.crop);
      maps[pane].set(null, await blank(work, pane));
      if (closed[pane]) maps[pane].set(CLOSED, closed[pane]);
    }
    const badge = speed > 1 ? `${speed.toFixed(1)}× speed` : "";
    const caps = await renderCaptions(work, plan.map((p) => p.caption), badge);

    const lists = [];
    const sources = {
      t3: (p) => maps.t3.get(p.t3),
      tab: (p) => maps.tab.get(p.tab),
      textedit: (p) => maps.textedit.get(p.textedit),
      caption: (p) => caps.get(p.caption),
    };
    for (const [name, pick] of Object.entries(sources)) {
      const file = path.join(work, `${name}.ffconcat`);
      await writeFile(file, concatList(runLengths(plan.map(pick)), opts.fps));
      lists.push(file);
    }
    const master = path.join(work, "master.mkv");
    const graph = [
      ...lists.map((_, i) => `[${i}:v]fps=${opts.fps},trim=end_frame=${plan.length},setpts=PTS-STARTPTS[v${i}]`),
      "[v1][v2]vstack=inputs=2[right]",
      "[v0][right]hstack=inputs=2[panes]",
      `[panes]pad=${CANVAS.w}:${CANVAS.h}:0:0:color=${BG}[main]`,
      `[main][v3]overlay=0:${CANVAS.h - BAR_H}:format=auto,format=yuv420p[out]`,
    ].join(";");
    await ff([...lists.flatMap((l) => ["-f", "concat", "-safe", "0", "-i", l]), "-filter_complex", graph, "-map", "[out]", "-c:v", "ffv1", master]);

    const durationS = plan.length / opts.fps;
    const bytes = {};
    bytes.webm = await encode("vp9", master, path.join(stage, "hero-take.webm"), durationS, opts.maxBytes, work);
    bytes.mp4 = await encode("h264", master, path.join(stage, "hero-take.mp4"), durationS, opts.maxBytes, work);
    bytes.webp = await poster(master, path.join(stage, "hero-take.webp"), work);
    await writeFile(path.join(stage, "hero-take.json"), `${JSON.stringify({ durationMs: realMs, speed, startedAt: frames.startedAt ?? null, width: CANVAS.w, height: CANVAS.h })}\n`);
    // every output exists and fits: only now replace the previous take
    await mkdir(opts.outDir, { recursive: true });
    for (const name of OUTPUTS) await rename(path.join(stage, name), path.join(opts.outDir, name));
    return { durationMs: realMs, speed, bytes };
  } finally {
    await rm(work, { recursive: true, force: true });
    await rm(stage, { recursive: true, force: true });
  }
}

async function main() {
  try {
    console.log(JSON.stringify(await compose(parseArgs(process.argv.slice(2)))));
  } catch (error) {
    console.error(`compose-hero: ${error.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
