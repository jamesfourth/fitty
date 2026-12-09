/**
 * T21 — data profile lap regions (Node-testable).
 *
 * Verifies `app/js/dataprofile.js` `lapRegions` (T21) — the FIT lap
 * semantics fix: a lap message's timestamp (253) is the moment the lap
 * ENDED; the lap's start is its field 2 (startTime) = the previous lap's
 * 253 (lap 1 starts at the first record / ride start).
 *
 *   1. `buildProfileData` lap entries now carry `msg` (source message
 *      reference) in addition to `{ t, label }` (t20 shape preserved).
 *   2. `lapRegions` on the bundled sample file: exactly 2 regions;
 *      r0 = Lap 1 [0, i0] (i0 = first record at/after lap 1's 253
 *      1164926238 — 67.4 min in, NOT the last record); r1 = Lap 2
 *      [i0, 4397] (lap 2's 253 1164926732 is 4 s past the last record
 *      1164926728 → dividerIndex fallback ends the region at the last
 *      record). r1.startIdx === r0.endIdx (contiguous); the regions tile
 *      the whole record stream.
 *   3. Synthetic: 1 lap → 1 region; 3 monotonic laps → 3 contiguous
 *      regions (tail after the last lap's 253 left un-banded); lap 253
 *      after the last record → region ends at the last record;
 *      non-monotonic lap 253s → clamped, no overlapping regions.
 *   4. Permissive inputs: empty/non-array points or laps → []; null lap
 *      entries never throw.
 *   5. Pure (inputs unmutated) + deterministic (two calls deep-equal).
 *
 * Convention (EXECUTION.md): stdlib node:assert/strict only, no frameworks,
 * exit non-zero on any failure.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from '../app/js/parser.js';
import { buildProfileData, lapRegions } from '../app/js/dataprofile.js';

const SAMPLE_PATH = new URL('../sample-ride.fit', import.meta.url);

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok — ${name}`);
}

// --- the bundled sample (ground truth, verified by decoding both lap msgs) ---
const sample = parse(new Uint8Array(readFileSync(SAMPLE_PATH)));
const data = buildProfileData(sample);
const pts = data.points;

// i0 — the lap-1→lap-2 boundary: first record at/after lap 1's 253.
const i0 = pts.findIndex((p) => p.t >= 1164926238);

// --- 1. buildProfileData lap entries carry msg (t20 shape preserved) --------
check('buildProfileData: lap entries are { t, label, msg } (t20 fields intact)', () => {
  assert.strictEqual(data.laps.length, 2);
  assert.deepEqual(data.laps.map((l) => l.label), ['Lap 1', 'Lap 2']);
  assert.strictEqual(data.laps[0].t, 1164926238);
  assert.strictEqual(data.laps[1].t, 1164926732);
  for (const l of data.laps) {
    assert.ok(l.msg && typeof l.msg === 'object', 'msg reference present');
    assert.strictEqual(l.msg.kind, 'data');
    assert.strictEqual(l.msg.definition.messageType, 19, 'msg is a lap (19) data message');
  }
});

// --- 2. lapRegions on the sample --------------------------------------------
const regions = lapRegions(pts, data.laps);

check('sample: exactly 2 regions, Lap 1 then Lap 2, in file order', () => {
  assert.strictEqual(regions.length, 2);
  assert.deepEqual(regions.map((r) => r.label), ['Lap 1', 'Lap 2']);
  assert.strictEqual(regions[0].t, 1164926238, 'region 0 t = lap 1 END (253)');
  assert.strictEqual(regions[1].t, 1164926732, 'region 1 t = lap 2 END (253)');
});

check('sample: region 0 (Lap 1) = [0, i0] — ride start → first record ≥ 1164926238 (67.4 min in, NOT the last record)', () => {
  const r0 = regions[0];
  assert.strictEqual(r0.startIdx, 0, 'lap 1 starts at the first record (ride start)');
  assert.ok(i0 > 0 && i0 < pts.length - 1, `boundary index ${i0} is strictly inside the record stream`);
  assert.strictEqual(r0.endIdx, i0, 'lap 1 ends at the first record at/after its 253');
  assert.strictEqual(r0.startT, 1164922196, 'startT = first record t (ground truth)');
  assert.ok(r0.endT >= 1164926238, 'endT ≥ lap 1 253 (inclusive boundary record)');
  assert.ok(r0.endT < 1164926238 + 5, 'endT is the first record ≥ the lap end (≈1.03 s cadence, not much later)');
  const dur = r0.endT - r0.startT;
  assert.ok(dur >= 4042 && dur < 4100, `lap 1 span ${dur} s ≈ totalElapsedTime 4044 s (ground truth)`);
});

check('sample: region 1 (Lap 2) = [i0, 4397] — lap 1 end → last record (lap 2 253 is 4 s past it)', () => {
  const r1 = regions[1];
  assert.strictEqual(r1.startIdx, i0, 'lap 2 starts where lap 1 ended');
  assert.strictEqual(r1.endIdx, pts.length - 1, 'lap 2 253 (1164926732) > last record → fallback to last record');
  assert.strictEqual(r1.endT, 1164926728, 'endT = last record t (ground truth)');
  const dur = r1.endT - r1.startT;
  assert.ok(dur > 400 && dur < 550, `lap 2 span ${dur} s ≈ totalElapsedTime 494 s (ground truth)`);
});

check('sample: regions are contiguous and tile the whole record stream', () => {
  assert.strictEqual(regions[1].startIdx, regions[0].endIdx, 'no gap/overlap between lap 1 and lap 2');
  assert.strictEqual(regions[0].startIdx, 0, 'first region starts at the first record');
  assert.strictEqual(regions[1].endIdx, pts.length - 1, 'last region ends at the last record');
});

// --- 3. synthetic files ------------------------------------------------------
const P = (n, t0 = 0, step = 1) => Array.from({ length: n }, (_, i) => ({ t: t0 + i * step, elev: 10, hr: null, speed: null }));

check('synthetic: 1 lap → 1 region [0, first record ≥ lap 253]', () => {
  const points = P(3, 1000);           // t 1000, 1001, 1002
  const laps = [{ t: 1001, label: 'Lap 1' }]; // lap ended at t=1001
  const r = lapRegions(points, laps);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].startIdx, 0);
  assert.strictEqual(r[0].endIdx, 1, 'first record at/after 1001 is index 1');
  assert.strictEqual(r[0].startT, 1000);
  assert.strictEqual(r[0].endT, 1001);
});

check('synthetic: 3 monotonic laps → 3 contiguous regions; tail after the last lap 253 is un-banded', () => {
  const points = P(1000);              // t 0..999
  const laps = [
    { t: 100, label: 'Lap 1' },
    { t: 200, label: 'Lap 2' },
    { t: 300, label: 'Lap 3' },
  ];
  const r = lapRegions(points, laps);
  assert.strictEqual(r.length, 3);
  assert.deepEqual(r.map((x) => x.startIdx), [0, 100, 200]);
  assert.deepEqual(r.map((x) => x.endIdx), [100, 200, 300], 'each region ends at its own lap 253 (records 301..999 are the unreported tail → not banded)');
  for (let i = 1; i < r.length; i++) {
    assert.strictEqual(r[i].startIdx, r[i - 1].endIdx, `region ${i} starts where region ${i - 1} ended`);
  }
});

check('synthetic: lap 253 after the last record → region ends at the last record (sample lap 2 case)', () => {
  const points = P(100);               // t 0..99
  const laps = [{ t: 150, label: 'Lap 1' }];
  const r = lapRegions(points, laps);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].startIdx, 0);
  assert.strictEqual(r[0].endIdx, 99, 'dividerIndex fallback: lap ended past the stream → last record');
  assert.strictEqual(r[0].endT, 99);
});

check('synthetic: non-monotonic lap 253s (lap 2 before lap 1) → clamped, no overlapping regions', () => {
  const points = P(1000);              // t 0..999
  const laps = [
    { t: 200, label: 'Lap 1' },
    { t: 100, label: 'Lap 2' },       // ends BEFORE lap 1 does (odd file)
  ];
  const r = lapRegions(points, laps);
  assert.strictEqual(r.length, 2);
  assert.deepEqual(r[0].startIdx, 0);
  assert.strictEqual(r[0].endIdx, 200);
  assert.strictEqual(r[1].startIdx, 200, 'lap 2 start clamped to lap 1 end (no overlap)');
  assert.ok(r[1].endIdx >= r[1].startIdx, 'lap 2 end clamped to ≥ its start (cannot end before it starts)');
  assert.strictEqual(r[1].endIdx, 200, 'zero-width region at the boundary (deterministic, no crash)');
});

// --- 4. permissive inputs -----------------------------------------------------
check('permissive: empty/non-array points or laps → [] (no throw)', () => {
  const laps = [{ t: 5, label: 'Lap 1' }];
  const points = P(10);
  assert.deepEqual(lapRegions([], laps), []);
  assert.deepEqual(lapRegions(null, laps), []);
  assert.deepEqual(lapRegions(undefined, laps), []);
  assert.deepEqual(lapRegions(points, []), []);
  assert.deepEqual(lapRegions(points, null), []);
  assert.deepEqual(lapRegions(points, undefined), []);
});

check('permissive: null/malformed lap entries never throw', () => {
  const points = P(10);
  const r1 = lapRegions(points, [null]);
  assert.strictEqual(r1.length, 1);
  assert.strictEqual(r1[0].label, 'Lap 1', 'missing label rebuilt from the 1-based index');
  const r2 = lapRegions(points, [{ t: 3, label: 'Lap 1' }, null]);
  assert.strictEqual(r2.length, 2);
  assert.strictEqual(r2[0].endIdx, 3);
  assert.strictEqual(r2[1].startIdx, 3, 'null lap 2 → start clamped to lap 1 end');
  assert.strictEqual(r2[1].endIdx, 3, 'null lap 2 time → dividerIndex fallback 0 → clamped to start');
});

// --- 5. purity + determinism ---------------------------------------------------
check('lapRegions is pure — points and laps are not mutated', () => {
  const points = P(20);
  const laps = [{ t: 5, label: 'Lap 1', msg: { kind: 'data' } }, { t: 15, label: 'Lap 2', msg: { kind: 'data' } }];
  const before = JSON.stringify({ points, laps });
  lapRegions(points, laps);
  assert.strictEqual(JSON.stringify({ points, laps }), before);
});

check('lapRegions is deterministic — two calls deep-equal', () => {
  const points = P(50);
  const laps = [{ t: 10, label: 'Lap 1' }, { t: 30, label: 'Lap 2' }, { t: 45, label: 'Lap 3' }];
  assert.deepEqual(lapRegions(points, laps), lapRegions(points, laps));
});

console.log(`\nT21: all ${passed} checks passed. (sample boundary index i0 = ${i0}, boundary t = ${pts[i0].t})`);