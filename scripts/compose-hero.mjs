#!/usr/bin/env node
// Composes the site's hero film from the window frames film-hero.mjs captured.
//
//   node scripts/compose-hero.mjs <frames dir> <transcript.json> \
//        --crop x,y,w,h --title "<demo thread title>" \
//        [--out-dir docs/site/img] [--fps 10] [--max-bytes 1500000]
//
// <frames dir>/frames.json (from film-hero.mjs):
//   { startedAt, t3: [{ms, file, title}], textedit: [{ms, file}], tabs: { [tabId]: [{ms, file, url}] } }
// transcript.json (produced from the T3 thread by the controller):
//   { "startedAt": <epoch ms, informational>,
//     "calls": [{ "ms": <ms since capture start, same clock as frames.json>,
//                 "tool": "browser_fill", "summary": "short args summary" }] }
// The caption shows the latest call at or before each moment: "<tool> <summary>".
//
// Layout (1600x900): left 900x900 the T3 crop (aspect preserved); right top 700x500 the
// most recently changed tab; right bottom 700x400 TextEdit (blank until it exists); a 48px
// caption bar over the bottom edge. Frames whose T3 title differs from --title are dropped.
// The take runs from the first to the last kept T3 frame. Real time when <= 45 s, else
// scaled to ~30 s with an "N× speed" badge (N to one decimal). A source file that is
// missing repeats that pane's previous frame.
//
// Method: (1) each distinct source frame is cropped/scaled/padded to its pane size by one
// ffmpeg call (4 in parallel); (2) captions and badge are rendered to PNGs by
// compose-hero-captions.swift (this ffmpeg build has no drawtext); (3) per-pane ffconcat
// lists at the output fps feed ONE ffmpeg filter graph (hstack/vstack/overlay) that writes
// a lossless ffv1 master; (4) the master is encoded two-pass to VP9 .webm and H.264 .mp4
// (+faststart, yuv420p) with a target bitrate derived from the budget, retried up to 3
// times at lower bitrates; (5) the poster is the last composed frame, cwebp'd within budget.
// Requires macOS (swift, CoreText), ffmpeg (libvpx-vp9, libx264) and cwebp.
// Writes <out-dir>/hero-take.json = { durationMs, speed } (read by build-hero-replay.mjs
// for the caption's speed bracket, and by site-check). Prints { durationMs, speed, bytes: { webm, mp4, webp } }.
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));

export const FFMPEG = "/opt/homebrew/bin/ffmpeg";
export const CWEBP = "/opt/homebrew/bin/cwebp";
export const CAPTION_FONT = "Menlo"; // CoreText font name; Menlo.ttc ships in /System/Library/Fonts
export const CANVAS = { w: 1600, h: 900 };
export const PANES = { t3: { w: 900, h: 900 }, tab: { w: 700, h: 500 }, textedit: { w: 700, h: 400 } };
export const BAR_H = 48;
export const BG = "0x0b0d10";
export const REAL_TIME_MAX_MS = 45_000;
export const TARGET_MS = 30_000;
export const VIDEO_BUDGET = 1_500_000;
export const POSTER_BUDGET = 40_000;
export const ATTEMPTS = 3;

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

/** Keep only the frames from the demo thread (drops e.g. the Review Focus item). */
export const filterT3 = (frames, title) => frames.filter((f) => f.title === title);

const latestAt = (list, ms) => {
  let hit = null;
  for (const f of list) {
    if (f.ms <= ms) hit = f;
    else break;
  }
  return hit;
};
const byMs = (list) => [...list].sort((a, b) => a.ms - b.ms);

export function captionText(call) {
  return call ? `${call.tool} ${String(call.summary ?? "").replace(/\s+/g, " ")}`.trim() : "";
}

/**
 * One entry per output frame: which source file each pane shows and the caption.
 * Output frame i shows take time startMs + i * speed * 1000 / fps. A pane with no frame yet
 * is null; a pane whose newest frame is older than "now" simply keeps showing it.
 */
export function planFrames({ frames, calls, startMs, endMs, fps, speed }) {
  const count = Math.max(1, Math.round(((endMs - startMs) / speed / 1000) * fps));
  const t3 = byMs(frames.t3 ?? []);
  const textedit = byMs(frames.textedit ?? []);
  const tabs = Object.values(frames.tabs ?? {}).map(byMs);
  const sortedCalls = byMs(calls ?? []);
  const plan = [];
  for (let i = 0; i < count; i++) {
    const ms = startMs + (i * speed * 1000) / fps;
    let tab = null;
    for (const list of tabs) {
      const f = latestAt(list, ms);
      if (f && (!tab || f.ms >= tab.ms)) tab = f;
    }
    plan.push({
      t3: latestAt(t3, ms)?.file ?? t3[0]?.file ?? null,
      tab: tab?.file ?? null,
      textedit: latestAt(textedit, ms)?.file ?? null,
      caption: captionText(latestAt(sortedCalls, ms)),
    });
  }
  return plan;
}

/** A pane's missing source repeats that pane's previous frame (null if there is none). */
export function resolveMissing(plan, exists) {
  const last = {};
  return plan.map((entry) => {
    const next = { ...entry };
    for (const pane of ["t3", "tab", "textedit"]) {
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

function paneFilter(pane, crop) {
  const { w, h } = pane;
  const c = crop
    ? `crop=w='min(${crop.w},iw-${crop.x})':h='min(${crop.h},ih-${crop.y})':x=${crop.x}:y=${crop.y},`
    : "";
  return `${c}scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=${BG},format=rgb24`;
}

export function parseArgs(argv) {
  const opts = { fps: 10, maxBytes: VIDEO_BUDGET, outDir: path.resolve(here, "../docs/site/img") };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--crop") opts.crop = parseCrop(argv[++i]);
    else if (a === "--title") opts.title = argv[++i];
    else if (a === "--out-dir") opts.outDir = path.resolve(argv[++i]);
    else if (a === "--fps") opts.fps = Number(argv[++i]);
    else if (a === "--max-bytes") opts.maxBytes = Number(argv[++i]);
    else if (a.startsWith("--")) throw new Error(`unknown option ${a}`);
    else positional.push(a);
  }
  [opts.framesDir, opts.transcript] = positional;
  if (!opts.framesDir || !opts.transcript || !opts.crop || !opts.title) {
    throw new Error('usage: compose-hero.mjs <frames dir> <transcript.json> --crop x,y,w,h --title "<thread title>" [--out-dir d] [--fps n] [--max-bytes n]');
  }
  if (!(opts.fps > 0) || !(opts.maxBytes > 0)) throw new Error("--fps and --max-bytes must be positive");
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
  await ff(["-f", "lavfi", "-i", `color=c=${BG}:s=${PANES[pane].w}x${PANES[pane].h}`, "-frames:v", "1", out]);
  return out;
}

async function renderCaptions(work, captions, badge) {
  const items = [...new Set(captions)].map((text, i) => ({ out: path.join(work, `cap-${i}.png`), text, badge }));
  const spec = path.join(work, "captions.json");
  await writeFile(spec, JSON.stringify({ width: CANVAS.w, height: BAR_H, font: CAPTION_FONT, size: 20, items }));
  await run("swift", [path.join(here, "compose-hero-captions.swift"), spec]);
  return new Map(items.map((it) => [it.text, it.out]));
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

async function poster(master, dest, work) {
  const png = path.join(work, "last.png");
  await ff(["-sseof", "-0.5", "-i", master, "-update", "1", "-frames:v", "1", png]);
  let size = Infinity;
  for (const width of [1600, 1280, 960]) {
    for (const q of [75, 60, 45, 30]) {
      await run(CWEBP, ["-quiet", "-q", String(q), "-m", "6", "-resize", String(width), "0", png, "-o", dest]);
      size = (await stat(dest)).size;
      if (size <= POSTER_BUDGET) return size;
    }
  }
  await rm(dest, { force: true });
  throw new Error(`poster over budget (${size} > ${POSTER_BUDGET} bytes)`);
}

export async function compose(opts) {
  const frames = JSON.parse(await readFile(path.join(opts.framesDir, "frames.json"), "utf8"));
  const transcript = JSON.parse(await readFile(opts.transcript, "utf8"));
  if (!Array.isArray(transcript.calls)) throw new Error("transcript.json needs a calls array");
  const t3 = byMs(filterT3(frames.t3 ?? [], opts.title).filter((f) => existsSync(f.file)));
  if (!t3.length) throw new Error(`no T3 frames with title "${opts.title}" (of ${(frames.t3 ?? []).length} captured)`);
  const startMs = t3[0].ms;
  const endMs = t3[t3.length - 1].ms;
  const realMs = endMs - startMs;
  const { speed, outMs } = computeSpeed(realMs);

  const plan = resolveMissing(
    planFrames({ frames: { ...frames, t3 }, calls: transcript.calls, startMs, endMs, fps: opts.fps, speed }),
    existsSync,
  );
  const work = await mkdtemp(path.join(os.tmpdir(), "compose-hero-"));
  try {
    const maps = {};
    for (const pane of ["t3", "tab", "textedit"]) {
      const src = plan.map((p) => p[pane]).filter(Boolean);
      maps[pane] = await normalise(work, src, pane, opts.crop);
      maps[pane].set(null, await blank(work, pane === "tab" ? "tab" : pane));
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
      "[v0][right]hstack=inputs=2[main]",
      `[main][v3]overlay=0:${CANVAS.h - BAR_H}:format=auto,format=yuv420p[out]`,
    ].join(";");
    await ff([...lists.flatMap((l) => ["-f", "concat", "-safe", "0", "-i", l]), "-filter_complex", graph, "-map", "[out]", "-c:v", "ffv1", master]);

    await mkdir(opts.outDir, { recursive: true });
    const durationS = plan.length / opts.fps;
    const bytes = {};
    bytes.webm = await encode("vp9", master, path.join(opts.outDir, "hero-take.webm"), durationS, opts.maxBytes, work);
    bytes.mp4 = await encode("h264", master, path.join(opts.outDir, "hero-take.mp4"), durationS, opts.maxBytes, work);
    bytes.webp = await poster(master, path.join(opts.outDir, "hero-take.webp"), work);
    await writeFile(path.join(opts.outDir, "hero-take.json"), `${JSON.stringify({ durationMs: realMs, speed })}\n`);
    return { durationMs: realMs, speed, bytes };
  } finally {
    await rm(work, { recursive: true, force: true });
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
