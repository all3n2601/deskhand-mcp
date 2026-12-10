// Synthetic frames only (ffmpeg lavfi colour sources); outputs go to a temp dir.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BAR_H, CANVAS, CLOSED, FFMPEG, PANES, POSTER_WIDTHS, computeSpeed, filterT3, paneFilter, parseArgs, parseCrop,
  closeTimes, pickTab, planFrames, resolveFramePaths, resolveMissing, resolveTool, sourceAt, trimT3,
} from "./compose-hero.mjs";

const FFPROBE = path.join(path.dirname(FFMPEG), "ffprobe");
const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "compose-hero.mjs");

// ---- pure parts --------------------------------------------------------------
assert.deepEqual(computeSpeed(40000), { speed: 1, outMs: 40000 });
assert.deepEqual(computeSpeed(45000), { speed: 1, outMs: 45000 });
assert.deepEqual(computeSpeed(90000), { speed: 3, outMs: 30000 });
assert.equal(computeSpeed(100000).speed, 3.3);
assert.equal(computeSpeed(46000).speed, 1.5);
assert.deepEqual(parseCrop("10,20,300,400"), { x: 10, y: 20, w: 300, h: 400 });
assert.throws(() => parseCrop("1,2,3"));

// layout: 1920x900; T3 1280x852 on the left, tab 640x452 over TextEdit 640x400, 48px bar below
assert.deepEqual(CANVAS, { w: 1920, h: 900 });
assert.equal(BAR_H, 48);
assert.deepEqual(PANES, { t3: { w: 1280, h: 852 }, tab: { w: 640, h: 452 }, textedit: { w: 640, h: 400 } });
assert.equal(PANES.t3.w + PANES.tab.w, CANVAS.w);
assert.equal(PANES.t3.h + BAR_H, CANVAS.h);
assert.equal(PANES.tab.h + PANES.textedit.h, PANES.t3.h);
assert.equal(POSTER_WIDTHS[0], 1920);
// the whole window by default (no crop), aspect preserved and padded
assert.doesNotMatch(paneFilter(PANES.t3, null), /crop=/);
assert.match(paneFilter(PANES.t3, null), /scale=1280:852:force_original_aspect_ratio=decrease/);
assert.match(paneFilter(PANES.t3, null), /pad=1280:852/);
assert.match(paneFilter(PANES.t3, { x: 1, y: 2, w: 3, h: 4 }), /^crop=/);

// options: --crop optional, trim options parsed and checked
{
  const o = parseArgs(["fr", "tr.json", "--title", "T"]);
  assert.equal(o.crop, undefined);
  assert.equal(o.fromMs, undefined);
  assert.equal(o.toMs, undefined);
  const t = parseArgs(["fr", "tr.json", "--title", "T", "--from-ms", "9000", "--to-ms", "92000"]);
  assert.equal(t.fromMs, 9000);
  assert.equal(t.toMs, 92000);
  assert.throws(() => parseArgs(["fr", "tr.json", "--title", "T", "--from-ms", "5", "--to-ms", "5"]), /--from-ms/);
  assert.throws(() => parseArgs(["fr", "tr.json", "--title", "T", "--from-ms", "x"]), /--from-ms/);
  assert.throws(() => parseArgs(["fr", "tr.json"]), /usage/);
}

// tools come from PATH, falling back to /opt/homebrew/bin
assert.equal(resolveTool("ffmpeg", "/a:/b", (p) => p === "/b/ffmpeg"), "/b/ffmpeg");
assert.equal(resolveTool("ffmpeg", "/a:/b", () => false), "/opt/homebrew/bin/ffmpeg");
assert.equal(resolveTool("cwebp", "", () => false), "/opt/homebrew/bin/cwebp");

// frame paths are relative to the frames dir, not the cwd
{
  const r = resolveFramePaths({
    startedAt: "s", t3: [{ ms: 0, file: "t3/0.png", title: "x" }], textedit: [{ ms: 1, file: "textedit/1.png" }],
    tabs: { 4: [{ ms: 2, file: "tabs/4/2.png", url: "u" }] },
  }, "/takes/one");
  assert.equal(r.t3[0].file, "/takes/one/t3/0.png");
  assert.equal(r.t3[0].title, "x");
  assert.equal(r.textedit[0].file, "/takes/one/textedit/1.png");
  assert.equal(r.tabs[4][0].file, "/takes/one/tabs/4/2.png");
  assert.equal(r.tabs[4][0].url, "u");
  assert.equal(r.startedAt, "s");
  assert.equal(resolveFramePaths({ t3: [{ ms: 0, file: "/abs/x.png" }] }, "/d").t3[0].file, "/abs/x.png");
}

// title filter: a frame is kept only when every T3 frame within ±1000 ms has the demo title
{
  const t3 = [];
  for (let ms = 0; ms <= 6000; ms += 500) t3.push({ ms, file: `f${ms}`, title: ms === 2500 ? "Other" : "Review Focus" });
  assert.deepEqual(filterT3(t3, "Review Focus").map((f) => f.ms), [0, 500, 1000, 4000, 4500, 5000, 5500, 6000]);
  assert.deepEqual(filterT3(t3, "Nope"), []);
  // order of the input does not matter
  assert.deepEqual(filterT3([...t3].reverse(), "Review Focus").map((f) => f.ms), [0, 500, 1000, 4000, 4500, 5000, 5500, 6000]);
}

// trim: inclusive, on the frames.json clock
{
  const t3 = [0, 1000, 2000, 3000, 4000].map((ms) => ({ ms, file: `t${ms}` }));
  assert.deepEqual(trimT3(t3, { fromMs: 1000, toMs: 3000 }).map((f) => f.ms), [1000, 2000, 3000]);
  assert.deepEqual(trimT3(t3, { fromMs: 2500 }).map((f) => f.ms), [3000, 4000]);
  assert.deepEqual(trimT3(t3, { toMs: 500 }).map((f) => f.ms), [0]);
  assert.deepEqual(trimT3(t3, {}).map((f) => f.ms), [0, 1000, 2000, 3000, 4000]);
}

// a source is gone once its newest frame is > 1500 ms old and T3 ran on past its last frame
{
  const te = [{ ms: 2000, file: "e0" }, { ms: 2300, file: "e1" }, { ms: 2600, file: "e2" }];
  assert.deepEqual(sourceAt(te, 1000, 10000), null); // not there yet
  assert.equal(sourceAt(te, 2400, 10000).file, "e1");
  assert.equal(sourceAt(te, 4100, 10000).file, "e2"); // 1500 ms old: still shown
  assert.equal(sourceAt(te, 4101, 10000), CLOSED);
  assert.equal(sourceAt(te, 9000, 10000), CLOSED);
  // the take ended with the source still captured: never closed
  assert.equal(sourceAt(te, 9000, 2600).file, "e2");
  // with polls: closed only once the source was observed after its newest frame
  assert.equal(sourceAt(te, 9000, 10000, []).file, "e2"); // capture stalled: hold the last frame
  assert.equal(sourceAt(te, 9000, 10000, [5000]), CLOSED); // observed gone at 5000
  assert.equal(sourceAt(te, 4500, 10000, [5000]).file, "e2"); // not yet observed at 4500

}

// tab pane: the live tab whose content changed most recently; closed tabs fall back to live ones
{
  const tabs = {
    A: [{ ms: 500, file: "a0", hash: "h1" }, { ms: 3000, file: "a1", hash: "h2" }, { ms: 3300, file: "a2", hash: "h2" }],
    B: [{ ms: 1000, file: "b0", hash: "g1" }, ...[1300, 1600, 1900, 2200, 2500, 2800, 3100, 3400, 3700, 4000, 4300, 4600, 4900, 5200, 5500, 5800, 6100, 6400, 6700, 7000, 7300, 7600, 7900].map((ms) => ({ ms, file: `b${ms}`, hash: "g1" }))],
  };
  const lastT3 = 10000;
  assert.equal(pickTab(tabs, 400, lastT3), null); // no tab yet: blank
  assert.equal(pickTab(tabs, 600, lastT3), "a0");
  assert.equal(pickTab(tabs, 1200, lastT3), "b0"); // B's first frame is a change
  assert.equal(pickTab(tabs, 2000, lastT3), "b1900"); // B re-captured unchanged: still B (changed last)
  assert.equal(pickTab(tabs, 3200, lastT3), "a1"); // A changed at 3000, B keeps capturing the same image
  assert.equal(pickTab(tabs, 4000, lastT3), "a2"); // unchanged recapture of A shows its newest frame
  assert.equal(pickTab(tabs, 5000, lastT3), "b4900"); // A closed (last 3300): fall back to live B
  assert.equal(pickTab(tabs, 9500, lastT3), CLOSED); // all closed
}

// plan: one entry per output frame; the last entry is the last T3 frame
{
  const frames = {
    t3: [{ ms: 0, file: "t0" }, { ms: 4000, file: "t1" }],
    textedit: [{ ms: 2000, file: "e0" }],
    tabs: { A: [{ ms: 500, file: "a0" }, { ms: 3000, file: "a1" }], B: [{ ms: 1000, file: "b0" }] },
  };
  const calls = [{ ms: 100, tool: "open_app", summary: "TextEdit" }, { ms: 2500, tool: "type_text", summary: "hi" }];
  const plan = planFrames({ frames, calls, startMs: 0, endMs: 4000, fps: 1, speed: 1 });
  assert.equal(plan.length, 5);
  assert.deepEqual(plan.map((p) => p.t3), ["t0", "t0", "t0", "t0", "t1"]); // ends on the final T3 frame
  assert.deepEqual(plan.map((p) => p.textedit), [null, null, "e0", "e0", CLOSED]); // blank, shown, closed
  assert.deepEqual(plan.map((p) => p.tab), [null, "b0", "b0", "a1", "a1"]);
  assert.deepEqual(plan.map((p) => p.caption), ["", "open_app TextEdit", "open_app TextEdit", "type_text hi", "type_text hi"]);
  const sped = planFrames({ frames, calls, startMs: 0, endMs: 4000, fps: 1, speed: 2 });
  assert.equal(sped.length, 3); // 4 s of take at 2x -> 2 s of output, plus the final frame
  assert.equal(sped[sped.length - 1].t3, "t1");
  const odd = planFrames({ frames, calls, startMs: 0, endMs: 4000, fps: 3, speed: 1.4 });
  assert.equal(odd[odd.length - 1].t3, "t1");
  // a missing source repeats its pane's previous frame; closed stays closed
  const resolved = resolveMissing(
    [{ t3: "t0", tab: "a0", textedit: null }, { t3: "gone", tab: "gone", textedit: CLOSED }],
    (f) => f !== "gone",
  );
  assert.deepEqual(resolved[1], { t3: "t0", tab: "a0", textedit: CLOSED });
}

// ---- end to end on synthetic frames -------------------------------------------
const tmp = mkdtempSync(path.join(os.tmpdir(), "compose-hero-test-"));
function solid(file, w, h, color) {
  mkdirSync(path.dirname(file), { recursive: true });
  execFileSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=${w}x${h}`, "-frames:v", "1", file]);
}
// Frame paths in frames.json are relative to the frames dir, as film-hero.mjs writes them.
function fixture(name, seconds, title = "Review Focus") {
  const dir = path.join(tmp, name);
  mkdirSync(dir, { recursive: true });
  const f = { startedAt: "2026-01-02T03:04:05.000Z", t3: [], textedit: [], tabs: { 7: [] } };
  const colors = ["red", "green", "blue", "yellow", "purple"];
  for (let s = 0, i = 0; s <= seconds; s += 5, i++) {
    solid(path.join(dir, `t3/${s * 1000}.png`), 3024, 1898, colors[i % 5]);
    f.t3.push({ ms: s * 1000, file: `t3/${s * 1000}.png`, title });
  }
  // a frame from a different thread that must be dropped
  solid(path.join(dir, "t3/2500.png"), 3024, 1898, "white");
  f.t3.push({ ms: 2500, file: "t3/2500.png", title: "Some other thread" });
  f.t3.sort((a, b) => a.ms - b.ms);
  // TextEdit is captured from 10 s to 14 s, then closes
  solid(path.join(dir, "textedit/te.png"), 1200, 800, "orange");
  for (let ms = 10000; ms <= 14000; ms += 1000) f.textedit.push({ ms, file: "textedit/te.png" });
  solid(path.join(dir, "tabs/7/tab.png"), 1000, 700, "cyan");
  f.tabs[7].push({ ms: 3000, file: "tabs/7/tab.png", url: "http://x" });
  f.tabs[7].push({ ms: 4000, file: "tabs/7/gone.png", url: "http://x" }); // missing source -> repeat last
  writeFileSync(path.join(dir, "frames.json"), JSON.stringify(f));
  writeFileSync(path.join(dir, "transcript.json"), JSON.stringify({
    startedAt: 0,
    calls: [{ ms: 1000, tool: "browser_open_tab", summary: "http://localhost" }, { ms: 12000, tool: "type_text", summary: "x".repeat(400) }],
  }));
  return dir;
}
// Runs from a cwd that is NOT the frames dir, so cwd-relative resolution would find nothing.
const elsewhere = mkdtempSync(path.join(os.tmpdir(), "compose-hero-cwd-"));
function run(dir, outName, extra = []) {
  const out = path.join(tmp, outName);
  const r = spawnSync("node", [script, dir, path.join(dir, "transcript.json"), "--title", "Review Focus", "--out-dir", out, "--fps", "2", ...extra], { encoding: "utf8", cwd: elsewhere });
  return { ...r, out };
}
function probe(file) {
  const j = JSON.parse(execFileSync(FFPROBE, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,pix_fmt:format=duration", "-of", "json", file], { encoding: "utf8" }));
  return { w: j.streams[0].width, h: j.streams[0].height, pix: j.streams[0].pix_fmt, duration: Number(j.format.duration) };
}
/** Mean RGB of a w x h region at (x, y) of the frame at time `at` (seconds; "last" = final frame). */
function regionColor(file, at, x, y, w = 60, h = 60) {
  // "last": decode the final second and keep the final pixel triple (one per frame)
  const seek = at === "last" ? ["-sseof", "-1"] : ["-ss", String(at)];
  const one = at === "last" ? [] : ["-frames:v", "1"];
  const buf = execFileSync(FFMPEG, ["-v", "error", ...seek, "-i", file, "-vf", `crop=${w}:${h}:${x}:${y},scale=1:1:flags=area`, ...one, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
  return [...buf.subarray(buf.length - 3)];
}
const isOrange = ([r, g, b]) => r > 200 && g > 120 && g < 210 && b < 60;
const isDark = ([r, g, b]) => r < 40 && g < 40 && b < 40;

try {
  // 40 s take: real time, 1920x900, run from another cwd with relative frame paths
  const a = run(fixture("a", 40), "out-a");
  assert.equal(a.status, 0, a.stderr);
  const sumA = JSON.parse(a.stdout.trim().split("\n").pop());
  assert.equal(sumA.speed, 1);
  assert.equal(sumA.durationMs, 40000);
  for (const ext of ["webm", "mp4", "webp"]) assert.ok(statSync(path.join(a.out, `hero-take.${ext}`)).size > 0, ext);
  assert.ok(sumA.bytes.webm <= 1_500_000 && sumA.bytes.mp4 <= 1_500_000 && sumA.bytes.webp <= 40_000, JSON.stringify(sumA.bytes));
  for (const ext of ["webm", "mp4"]) {
    const p = probe(path.join(a.out, `hero-take.${ext}`));
    assert.deepEqual([p.w, p.h], [1920, 900]);
    assert.ok(Math.abs(p.duration - 40) < 1, `${ext} ${p.duration}`);
  }
  assert.equal(probe(path.join(a.out, "hero-take.mp4")).pix, "yuv420p");
  const head = execFileSync("head", ["-c", "64", path.join(a.out, "hero-take.mp4")]);
  assert.ok(head.includes("ftyp"));
  // faststart: moov precedes mdat
  const mp4 = readFileSync(path.join(a.out, "hero-take.mp4"));
  assert.ok(mp4.indexOf("moov") < mp4.indexOf("mdat"));
  // hero-take.json carries the capture start
  assert.deepEqual(JSON.parse(readFileSync(path.join(a.out, "hero-take.json"), "utf8")), { durationMs: 40000, speed: 1, startedAt: "2026-01-02T03:04:05.000Z", width: 1920, height: 900 });
  // TextEdit pane (x 1280.., y 452..852): orange while captured, closed (dark) at the end
  const mp4A = path.join(a.out, "hero-take.mp4");
  assert.ok(isOrange(regionColor(mp4A, 12, 1300, 470)), `textedit at 12 s: ${regionColor(mp4A, 12, 1300, 470)}`);
  assert.ok(isDark(regionColor(mp4A, "last", 1300, 470)), `textedit at end: ${regionColor(mp4A, "last", 1300, 470)}`);
  // tab pane (x 1280.., y 0..452): closed at the end too; T3 pane shows the final frame (yellow at 40 s)
  assert.ok(isDark(regionColor(mp4A, "last", 1300, 20)), `tab at end: ${regionColor(mp4A, "last", 1300, 20)}`);
  const lastT3 = regionColor(mp4A, "last", 600, 400);
  assert.ok(lastT3[0] > 200 && lastT3[1] > 200 && lastT3[2] < 60, `t3 at end: ${lastT3}`);
  // no temp dirs left next to the out dir
  assert.deepEqual(readdirSync(tmp).filter((n) => n.includes("compose")), []);

  // 90 s take: 3.0x, ~30 s
  const b = run(fixture("b", 90), "out-b");
  assert.equal(b.status, 0, b.stderr);
  const sumB = JSON.parse(b.stdout.trim().split("\n").pop());
  assert.equal(sumB.speed, 3);
  assert.equal(sumB.durationMs, 90000);
  assert.ok(Math.abs(probe(path.join(b.out, "hero-take.webm")).duration - 30) < 1);

  // trim: --from-ms / --to-ms on the frames.json clock
  const e = run(path.join(tmp, "a"), "out-e", ["--from-ms", "5000", "--to-ms", "20000"]);
  assert.equal(e.status, 0, e.stderr);
  const sumE = JSON.parse(e.stdout.trim().split("\n").pop());
  assert.equal(sumE.durationMs, 15000);
  assert.ok(Math.abs(probe(path.join(e.out, "hero-take.webm")).duration - 15) < 1);
  // nothing in range -> clear failure
  const f = run(path.join(tmp, "a"), "out-f", ["--from-ms", "41000", "--to-ms", "50000"]);
  assert.notEqual(f.status, 0);
  assert.match(f.stderr, /no T3 frames/i);

  // title filter: nothing left -> clear failure
  const c = run(fixture("c", 10, "Not the title"), "out-c");
  assert.notEqual(c.status, 0);
  assert.match(c.stderr, /no T3 frames.*Review Focus/i);
  assert.ok(!existsSync(path.join(c.out, "hero-take.webm")));

  // budget retry: tiny budget fails after 3 tries, and the previous outputs stay untouched
  const outD = path.join(tmp, "out-d");
  mkdirSync(outD);
  for (const ext of ["webm", "mp4", "webp", "json"]) writeFileSync(path.join(outD, `hero-take.${ext}`), `old ${ext}`);
  const d = run(fixture("d", 10), "out-d", ["--max-bytes", "1000"]);
  assert.notEqual(d.status, 0);
  assert.match(d.stderr, /over budget after 3 attempts/i);
  for (const ext of ["webm", "mp4", "webp", "json"]) assert.equal(readFileSync(path.join(outD, `hero-take.${ext}`), "utf8"), `old ${ext}`);
  assert.deepEqual(readdirSync(outD).sort(), ["hero-take.json", "hero-take.mp4", "hero-take.webm", "hero-take.webp"]);
  assert.deepEqual(readdirSync(tmp).filter((n) => n.includes("compose")), []);
  assert.ok(!existsSync(path.join(tmp, "docs")));
  assert.ok(!existsSync(path.join(elsewhere, "docs")));
} finally {
  rmSync(tmp, { recursive: true, force: true });
  rmSync(elsewhere, { recursive: true, force: true });
}
console.log("compose-hero tests passed");

// a call that closed a source ends that pane at its time, even with a stalled capture
{
  const calls = [{ ms: 500, tool: "x" }, { ms: 3000, tool: "click", closes: "textedit" }, { ms: 3500, tool: "close", closes: "tab:1" }];
  assert.deepEqual(closeTimes(calls), { textedit: 3000, "tab:1": 3500 });
  const frames = {
    t3: [0, 1000, 2000, 3000, 4000].map((ms) => ({ ms, file: `t${ms}` })),
    textedit: [{ ms: 1000, file: "e1" }], // capture stalled after 1000
    tabs: { 1: [{ ms: 0, file: "a0" }], 2: [{ ms: 0, file: "b0" }] },
    polls: { textedit: [], tabs: [0, 1000, 2000, 3000, 4000] },
  };
  const plan = planFrames({ frames, calls, startMs: 0, endMs: 4000, fps: 1, speed: 1 });
  assert.deepEqual(plan.map((p) => p.textedit), [null, "e1", "e1", CLOSED, CLOSED]);
  assert.equal(pickTab(frames.tabs, 3600, 4000, [0], { "tab:1": 3500, "tab:2": 3600 }), CLOSED);
  console.log("close-call tests passed");
}
