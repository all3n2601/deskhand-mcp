import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { schedule } = require('../docs/site/replay-timing.js');
const st = (startMs, endMs = startMs) => ({ startMs, endMs });

// speed 1, no gaps: atMs equals startMs
assert.deepEqual(schedule([st(0), st(300), st(900)], { speed: 1 }),
  [{ index: 0, atMs: 0 }, { index: 1, atMs: 300 }, { index: 2, atMs: 900 }]);

// a 10 s idle gap becomes 1.5 s
{
  const r = schedule([st(0), st(500), st(10500)], { speed: 1 });
  assert.equal(r[1].atMs, 500);
  assert.equal(r[2].atMs, 2000);
}

// time while a step is still running is not idle and is kept
assert.equal(schedule([st(0, 10000), st(10000, 10100)], { speed: 4 })[1].atMs, 10000 / 4);
assert.equal(schedule([st(0, 100), st(5000, 5100)], { speed: 4 })[1].atMs, (100 + 1500) / 4);

// overlapping steps keep their order by startMs (index is the original position)
{
  const r = schedule([st(400, 5000), st(0, 100), st(0, 50), st(200, 300)], { speed: 1 });
  assert.deepEqual(r.map((x) => x.index), [1, 2, 3, 0]);
  assert.deepEqual(r.map((x) => x.atMs), [0, 0, 200, 400]);
}

// speed 4 divides the timings by 4 (default speed is 4)
assert.deepEqual(schedule([st(0), st(400), st(800)], { speed: 4 }).map((x) => x.atMs), [0, 100, 200]);
assert.deepEqual(schedule([st(0), st(400)]).map((x) => x.atMs), [0, 100]);

// defaults, empty input, and the recorded fixture
assert.deepEqual(schedule([]), []);
{
  const data = JSON.parse(readFileSync(new URL('../docs/site/replay.json', import.meta.url), 'utf8'));
  const r = schedule(data.steps);
  assert.equal(r.length, data.steps.length);
  for (let i = 1; i < r.length; i++) assert.ok(r[i].atMs >= r[i - 1].atMs);
}
console.log('replay-timing: ok');
