import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { schedule } = require('../docs/site/replay-timing.js');
const st = (startMs, endMs = startMs) => ({ startMs, endMs });

// The idle and overlap cases below use minStepMs: 0, so only real time counts.
const raw = (o) => ({ minStepMs: 0, ...o });

// speed 1, no gaps: atMs equals startMs
assert.deepEqual(schedule([st(0), st(300), st(900)], raw({ speed: 1 })),
  [{ index: 0, atMs: 0 }, { index: 1, atMs: 300 }, { index: 2, atMs: 900 }]);

// a 10 s idle gap becomes 1.5 s
{
  const r = schedule([st(0), st(500), st(10500)], raw({ speed: 1 }));
  assert.equal(r[1].atMs, 500);
  assert.equal(r[2].atMs, 2000);
}

// time while a step is still running is not idle and is kept
assert.equal(schedule([st(0, 10000), st(10000, 10100)], raw({ speed: 4 }))[1].atMs, 10000 / 4);
assert.equal(schedule([st(0, 100), st(5000, 5100)], raw({ speed: 4 }))[1].atMs, (100 + 1500) / 4);

// overlapping steps keep their order by startMs (index is the original position)
{
  const r = schedule([st(400, 5000), st(0, 100), st(0, 50), st(200, 300)], raw({ speed: 1 }));
  assert.deepEqual(r.map((x) => x.index), [1, 2, 3, 0]);
  assert.deepEqual(r.map((x) => x.atMs), [0, 0, 200, 400]);
}

// speed 4 divides the timings by 4; the default speed is 1 (no speed-up)
assert.deepEqual(schedule([st(0), st(400), st(800)], raw({ speed: 4 })).map((x) => x.atMs), [0, 100, 200]);
assert.deepEqual(schedule([st(0), st(400)], raw()).map((x) => x.atMs), [0, 400]);

// minStepMs (default 650): each reveal comes at least that long after the previous one
// (the 1990 ms idle gap is still cut to 1500 ms: 10 + 1500)
assert.deepEqual(schedule([st(0), st(10), st(2000)]).map((x) => x.atMs), [0, 650, 1510]);
assert.deepEqual(schedule([st(0), st(0), st(0)], { minStepMs: 100 }).map((x) => x.atMs), [0, 100, 200]);
{
  // 22 steps that really span 3.3 s take at least 21 x 650 ms, in startMs order
  const steps = Array.from({ length: 22 }, (_, i) => st(Math.round((i * 3300) / 21), Math.round((i * 3300) / 21) + 20)).reverse();
  const r = schedule(steps, { minStepMs: 650 });
  assert.ok(r[r.length - 1].atMs >= 21 * 650);
  for (let i = 1; i < r.length; i++) {
    assert.ok(steps[r[i].index].startMs >= steps[r[i - 1].index].startMs);
    assert.ok(r[i].atMs - r[i - 1].atMs >= 650);
  }
}

// defaults, empty input, and the recorded fixture
assert.deepEqual(schedule([]), []);
{
  const data = JSON.parse(readFileSync(new URL('../docs/site/replay.json', import.meta.url), 'utf8'));
  const r = schedule(data.steps);
  assert.equal(r.length, data.steps.length);
  assert.ok(r[r.length - 1].atMs >= (data.steps.length - 1) * 650);
  for (let i = 1; i < r.length; i++) {
    assert.ok(r[i].atMs - r[i - 1].atMs >= 650);
    assert.ok(data.steps[r[i].index].startMs >= data.steps[r[i - 1].index].startMs);
  }
}
console.log('replay-timing: ok');
