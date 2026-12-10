// Synthetic frames only (ffmpeg lavfi colour sources); outputs go to a temp dir.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeSpeed, filterT3, planFrames, parseCrop } from "./compose-hero.mjs";

const FFMPEG = "/opt/homebrew/bin/ffmpeg";
const FFPROBE = "/opt/homebrew/bin/ffprobe";
const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "compose-hero.mjs");

// ---- pure parts --------------------------------------------------------------
assert.deepEqual(computeSpeed(40000), { speed: 1, outMs: 40000 });
assert.deepEqual(computeSpeed(45000), { speed: 1, outMs: 45000 });
assert.deepEqual(computeSpeed(90000), { speed: 3, outMs: 30000 });
assert.equal(computeSpeed(100000).speed, 3.3);
assert.equal(computeSpeed(46000).speed, 1.5);
assert.deepEqual(parseCrop("10,20,300,400"), { x: 10, y: 20, w: 300, h: 400 });
assert.throws(() => parseCrop("1,2,3"));

const t3 = [
  { ms: 0, file: "a", title: "Review Focus" },
  { ms: 1000, file: "b", title: "Other" },
  { ms: 2000, file: "c", title: "Review Focus" },
];
assert.deepEqual(filterT3(t3, "Review Focus").map((f) => f.file), ["a", "c"]);
assert.deepEqual(filterT3(t3, "Nope"), []);

const frames = {
  t3: [{ ms: 0, file: "t0" }, { ms: 4000, file: "t1" }],
  textedit: [{ ms: 2000, file: "e0" }],
  tabs: { A: [{ ms: 500, file: "a0" }, { ms: 3000, file: "a1" }], B: [{ ms: 1000, file: "b0" }] },
};
const calls = [{ ms: 100, tool: "open_app", summary: "TextEdit" }, { ms: 2500, tool: "type_text", summary: "hi" }];
const plan = planFrames({ frames, calls, startMs: 0, endMs: 4000, fps: 1, speed: 1 });
assert.equal(plan.length, 4);
assert.deepEqual(plan.map((p) => p.t3), ["t0", "t0", "t0", "t0"]); // t=0..3000 -> t0
assert.deepEqual(plan.map((p) => p.textedit), [null, null, "e0", "e0"]); // blank before it exists, then repeats last
assert.deepEqual(plan.map((p) => p.tab), [null, "b0", "b0", "a1"]); // most recently changed tab wins
assert.deepEqual(plan.map((p) => p.caption), ["", "open_app TextEdit", "open_app TextEdit", "type_text hi"]);
const sped = planFrames({ frames, calls, startMs: 0, endMs: 4000, fps: 1, speed: 2 });
assert.equal(sped.length, 2); // 4 s of take at 2x -> 2 s of output

// ---- end to end on synthetic frames -------------------------------------------
const tmp = mkdtempSync(path.join(os.tmpdir(), "compose-hero-test-"));
function solid(file, w, h, color) {
  execFileSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=${w}x${h}`, "-frames:v", "1", file]);
}
function fixture(name, seconds, title = "Review Focus") {
  const dir = path.join(tmp, name);
  mkdirSync(dir, { recursive: true });
  const f = { startedAt: 0, t3: [], textedit: [], tabs: { 7: [] } };
  const colors = ["red", "green", "blue", "yellow", "purple"];
  for (let s = 0, i = 0; s <= seconds; s += 5, i++) {
    const t = path.join(dir, `t3-${s}.png`);
    solid(t, 3024, 1898, colors[i % 5]);
    f.t3.push({ ms: s * 1000, file: t, title });
  }
  // a frame from a different thread that must be dropped
  const other = path.join(dir, "t3-other.png");
  solid(other, 3024, 1898, "white");
  f.t3.push({ ms: 2500, file: other, title: "Some other thread" });
  f.t3.sort((a, b) => a.ms - b.ms);
  const te = path.join(dir, "te.png");
  solid(te, 1200, 800, "orange");
  f.textedit.push({ ms: 10000, file: path.join(dir, "te.png") });
  const tab = path.join(dir, "tab.png");
  solid(tab, 1000, 700, "cyan");
  f.tabs[7].push({ ms: 3000, file: tab, url: "http://x" });
  f.tabs[7].push({ ms: 6000, file: path.join(dir, "gone.png"), url: "http://x" }); // missing source -> repeat last
  writeFileSync(path.join(dir, "frames.json"), JSON.stringify(f));
  writeFileSync(path.join(dir, "transcript.json"), JSON.stringify({
    startedAt: 0,
    calls: [{ ms: 1000, tool: "browser_open_tab", summary: "http://localhost" }, { ms: 12000, tool: "type_text", summary: "x".repeat(400) }],
  }));
  return dir;
}
function run(dir, outName, extra = []) {
  const out = path.join(tmp, outName);
  const r = spawnSync("node", [script, dir, path.join(dir, "transcript.json"), "--crop", "100,100,2000,2000", "--title", "Review Focus", "--out-dir", out, "--fps", "2", ...extra], { encoding: "utf8" });
  return { ...r, out };
}
function probe(file) {
  const j = JSON.parse(execFileSync(FFPROBE, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,pix_fmt:format=duration", "-of", "json", file], { encoding: "utf8" }));
  return { w: j.streams[0].width, h: j.streams[0].height, pix: j.streams[0].pix_fmt, duration: Number(j.format.duration) };
}

try {
  // 40 s take: real time, 1600x900
  const a = run(fixture("a", 40), "out-a");
  assert.equal(a.status, 0, a.stderr);
  const sumA = JSON.parse(a.stdout.trim().split("\n").pop());
  assert.equal(sumA.speed, 1);
  assert.equal(sumA.durationMs, 40000);
  for (const ext of ["webm", "mp4", "webp"]) assert.ok(statSync(path.join(a.out, `hero-take.${ext}`)).size > 0, ext);
  assert.ok(sumA.bytes.webm <= 1_500_000 && sumA.bytes.mp4 <= 1_500_000 && sumA.bytes.webp <= 40_000, JSON.stringify(sumA.bytes));
  for (const ext of ["webm", "mp4"]) {
    const p = probe(path.join(a.out, `hero-take.${ext}`));
    assert.deepEqual([p.w, p.h], [1600, 900]);
    assert.ok(Math.abs(p.duration - 40) < 1, `${ext} ${p.duration}`);
  }
  assert.equal(probe(path.join(a.out, "hero-take.mp4")).pix, "yuv420p");
  const head = execFileSync("head", ["-c", "64", path.join(a.out, "hero-take.mp4")]);
  assert.ok(head.includes("ftyp"));
  // faststart: moov precedes mdat
  const mp4 = execFileSync("cat", [path.join(a.out, "hero-take.mp4")]);
  assert.ok(mp4.indexOf("moov") < mp4.indexOf("mdat"));

  // 90 s take: 3.0x, ~30 s
  const b = run(fixture("b", 90), "out-b");
  assert.equal(b.status, 0, b.stderr);
  const sumB = JSON.parse(b.stdout.trim().split("\n").pop());
  assert.equal(sumB.speed, 3);
  assert.equal(sumB.durationMs, 90000);
  assert.ok(Math.abs(probe(path.join(b.out, "hero-take.webm")).duration - 30) < 1);

  // title filter: nothing left -> clear failure
  const c = run(fixture("c", 10, "Not the title"), "out-c");
  assert.notEqual(c.status, 0);
  assert.match(c.stderr, /no T3 frames.*Review Focus/i);
  assert.ok(!existsSync(path.join(c.out, "hero-take.webm")));

  // budget retry: tiny budget fails after 3 tries
  const d = run(fixture("d", 10), "out-d", ["--max-bytes", "1000"]);
  assert.notEqual(d.status, 0);
  assert.match(d.stderr, /over budget after 3 attempts/i);
  assert.ok(!existsSync(path.join(tmp, "docs")));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log("compose-hero tests passed");
