/**
 * T24 — data profile resolution: the min/max TIME-BUCKET `downsample`
 * contract (pure, Node-testable).
 *
 * Verifies `app/js/dataprofile.js` `downsample` under the T24 envelope
 * contract (tasks/T24.md):
 *
 *   1. SAMPLE resolution (acceptance #1): the sample file's 4,398 record
 *      points downsample to ≥ 1,000 and ≤ 1,500 vertices at the app cap
 *      (measured ~1,321 — the RANGE is pinned, not the exact count: float
 *      bucket arithmetic at real epoch timestamps may shift a vertex);
 *      points[0]/points[n−1] kept by object identity; the global min (1517.8)
 *      and max (1586.4) elevations kept; strictly ascending file order.
 *   2. ENVELOPE fidelity (acceptance #2): for EVERY bucket recomputed with
 *      the spec's ratio formula, the output contains that bucket's min and
 *      max elevation values; the polyline-traced ascent ≥ 99% of the raw
 *      ascent (measured 99.7%).
 *   3. CONTRACT battery (acceptance #3, synthetic fixtures): flat series →
 *      one vertex per non-empty bucket + endpoints; null elev never selected
 *      and an all-null bucket emits nothing; span === 0 → single bucket;
 *      out-of-order t clamps into [0, B−1]; tiny caps 1..7 (≤ cap always,
 *      cap 1 → [points[0]], caps ≥ 2 keep first+last in order); empty →
 *      identity reference; deterministic + pure; TypeError/RangeError paths.
 *
 * Convention (EXECUTION.md): stdlib node:assert/strict only, no frameworks,
 * exit non-zero on any failure.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from '../app/js/parser.js';
import { buildProfileData, downsample } from '../app/js/dataprofile.js';

const SAMPLE_PATH = new URL('../sample-ride.fit', import.meta.url);

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok — ${name}`);
}

const fin = (v) => typeof v === 'number' && Number.isFinite(v);

// --- the sample under the app's cap ------------------------------------------
const sample = parse(new Uint8Array(readFileSync(SAMPLE_PATH)));
const data = buildProfileData(sample);
const pts = data.points;
const n = pts.length;
const CAP = 1500; // ui.js PROFILE_MAX_POINTS
const out = downsample(pts, CAP);

// --- 1. sample resolution (acceptance #1) ------------------------------------

check('sample: ≥ 1,000 and ≤ 1,500 vertices at cap 1500 (T20 measured 7)', () => {
  assert.strictEqual(n, 4398, 'sample ground truth: 4,398 record points');
  assert.ok(out.length >= 1000 && out.length <= 1500,
    `vertices ${out.length} within [1000, 1500]`);
  assert.notStrictEqual(out, pts, 'above the cap a NEW array is returned');
});

check('sample: endpoints kept by object identity, in place', () => {
  assert.strictEqual(out[0], pts[0], 'first point (identity)');
  assert.strictEqual(out[out.length - 1], pts[n - 1], 'last point (identity)');
});

check('sample: global min 1517.8 and max 1586.4 elevations kept', () => {
  const elevs = pts.filter((p) => fin(p.elev)).map((p) => p.elev);
  const gMin = Math.min(...elevs);
  const gMax = Math.max(...elevs);
  assert.strictEqual(gMin, 1517.8, 'sample ground truth: global min');
  assert.strictEqual(gMax, 1586.4, 'sample ground truth: global max');
  assert.ok(out.some((p) => p.elev === gMin), 'global min elevation in the output');
  assert.ok(out.some((p) => p.elev === gMax), 'global max elevation in the output');
});

check('sample: strictly ascending file order (no duplicates)', () => {
  const idxOf = new Map(pts.map((p, i) => [p, i]));
  const is = out.map((p) => idxOf.get(p));
  for (let i = 1; i < is.length; i++) {
    assert.ok(is[i] > is[i - 1], `index ${is[i]} strictly after ${is[i - 1]} at position ${i}`);
  }
});

// --- 2. envelope fidelity (acceptance #2) ------------------------------------

check('sample: every bucket\'s min & max elevation values present (ratio-form recompute)', () => {
  const t0 = pts[0].t;
  const t1 = pts[n - 1].t;
  const span = t1 - t0;
  const B = Math.max(1, Math.floor((CAP - 2) / 2));
  // The spec's ratio form — clamped at both ends.
  const bucketOf = (t) => Math.min(B - 1, Math.max(0, Math.floor(((t - t0) * B) / span)));
  const mn = new Array(B).fill(Infinity);
  const mx = new Array(B).fill(-Infinity);
  for (const p of pts) {
    if (!fin(p.elev)) continue;
    const k = bucketOf(p.t);
    if (p.elev < mn[k]) mn[k] = p.elev;
    if (p.elev > mx[k]) mx[k] = p.elev;
  }
  let buckets = 0;
  for (let k = 0; k < B; k++) {
    if (mn[k] === Infinity) continue; // empty bucket (recording gap) — nothing to emit
    buckets += 1;
    assert.ok(out.some((p) => p.elev === mn[k]), `bucket ${k}: min elevation ${mn[k]} present`);
    assert.ok(out.some((p) => p.elev === mx[k]), `bucket ${k}: max elevation ${mx[k]} present`);
  }
  assert.ok(buckets > 700, `sanity: most of the ${B} buckets carry data (${buckets})`);
});

check('sample: polyline-traced ascent ≥ 99% of the raw ascent', () => {
  let ascOut = 0;
  for (let i = 1; i < out.length; i++) {
    const d = out[i].elev - out[i - 1].elev;
    if (fin(d) && d > 0) ascOut += d;
  }
  let ascTrue = 0;
  for (let i = 1; i < n; i++) {
    const a = pts[i - 1].elev;
    const b = pts[i].elev;
    if (fin(a) && fin(b) && b > a) ascTrue += b - a;
  }
  assert.ok(ascTrue > 200, `sanity: raw ascent ${ascTrue.toFixed(1)} m`);
  assert.ok(ascOut / ascTrue >= 0.99,
    `traced ascent ${ascOut.toFixed(1)} m ≥ 99% of raw ${ascTrue.toFixed(1)} m`);
});

// --- 3. contract battery (acceptance #3, synthetic fixtures) ------------------

check('contract: flat series → one vertex per non-empty bucket + endpoints, all equal-valued', () => {
  const flat = [];
  for (let i = 0; i < 50; i++) flat.push({ t: i, elev: 7, hr: null, speed: null });
  const o = downsample(flat, 10);
  // cap 10 → B = 4 buckets over t 0..49: all elev equal → min === max → one
  // first-achiever vertex per bucket, plus the last endpoint.
  const is = o.map((p) => flat.indexOf(p));
  assert.deepEqual(is, [0, 13, 25, 37, 49]);
  assert.ok(o.every((p) => p.elev === 7), 'every vertex equal-valued');
});

check('contract: null elev never selected; an all-null bucket emits nothing', () => {
  const pts2 = [];
  for (let i = 0; i < 30; i++) pts2.push({ t: i, elev: i >= 15 && i <= 21 ? null : 10, hr: null, speed: null });
  const o = downsample(pts2, 10);
  // cap 10 → B = 4 buckets (0..7, 8..14, 15..21, 22..29); bucket 2 is entirely
  // null → emits NOTHING; buckets 0/1/3 are flat → their first point each.
  const is = o.map((p) => pts2.indexOf(p));
  assert.deepEqual(is, [0, 8, 22, 29], 'no vertex from the all-null bucket 15..21');
  assert.ok(o.every((p) => fin(p.elev)), 'null elev never selected');
});

check('contract: span === 0 (all t equal) → single bucket', () => {
  const same = [];
  for (let i = 0; i < 20; i++) same.push({ t: 1000, elev: 10 + (i % 7), hr: null, speed: null });
  same[1].elev = 0;   // the global min, mid-array
  same[2].elev = 100; // the global max, mid-array
  const o = downsample(same, 5);
  // One bucket → its min (idx 1) and max (idx 2) + the endpoints (0, 19).
  const is = o.map((p) => same.indexOf(p));
  assert.deepEqual(is, [0, 1, 2, 19]);
  assert.ok(o.length <= 5);
});

check('contract: out-of-order t clamps into [0, B−1] (both ends), in file order', () => {
  const oo = [];
  for (let i = 0; i < 30; i++) oo.push({ t: 1000 + i, elev: 10, hr: null, speed: null });
  oo[7].t = 990;  // below t0 → clamps to bucket 0
  oo[7].elev = 999; // distinctive bucket-0 max
  oo[22].t = 2000; // past t1 → clamps to bucket B−1
  oo[22].elev = -5; // distinctive bucket-3 min
  const o = downsample(oo, 10);
  const is = o.map((p) => oo.indexOf(p));
  // Buckets (ratio form, span 29, B 4): 0..7 / 8..14 / 15..21 / 22..29, with
  // idx 7 (t 990) clamped into bucket 0 and idx 22 (t 2000) into bucket 3.
  assert.deepEqual(is, [0, 7, 8, 15, 22, 23, 29]);
  assert.ok(o.length <= 10, '≤ cap');
  assert.strictEqual(o[0], oo[0], 'first point');
  assert.strictEqual(o[o.length - 1], oo[29], 'last point');
});

check('contract: tiny caps 1..7 → ≤ cap; cap 1 → [points[0]]; caps ≥ 2 keep first+last in order', () => {
  const shaped = [];
  for (let i = 0; i < 29; i++) shaped.push({ t: 1000 + i, elev: 10, hr: null, speed: null });
  shaped[4].elev = 40; shaped[8].elev = 0; shaped[12].elev = 40; shaped[16].elev = 0; shaped[20].elev = 40;

  const one = downsample(shaped, 1);
  assert.strictEqual(one.length, 1, 'cap 1 → exactly one point');
  assert.strictEqual(one[0], shaped[0], 'cap 1 → [points[0]] (old stride path divided by 0 → NaN)');

  for (const cap of [2, 3, 4, 5, 6, 7]) {
    const o = downsample(shaped, cap);
    assert.ok(o.length <= cap, `cap ${cap}: ${o.length} ≤ ${cap}`);
    assert.strictEqual(o[0], shaped[0], `cap ${cap}: first point kept`);
    assert.strictEqual(o[o.length - 1], shaped[28], `cap ${cap}: last point kept`);
    const is = o.map((p) => shaped.indexOf(p));
    for (let i = 1; i < is.length; i++) {
      assert.ok(is[i] > is[i - 1], `cap ${cap}: strict file order`);
    }
    assert.deepEqual(o, downsample(shaped, cap), `cap ${cap}: deterministic`);
  }
});

check('contract: empty array → identity reference; n ≤ cap → identity', () => {
  const empty = [];
  assert.strictEqual(downsample(empty, 5), empty, 'empty → same reference');
  const few = [{ t: 0, elev: 1, hr: null, speed: null }];
  assert.strictEqual(downsample(few, 1), few, 'n ≤ cap → same reference');
});

check('contract: deterministic (two calls deep-equal) and pure (input unchanged)', () => {
  const before = JSON.stringify(pts);
  const a = downsample(pts, CAP);
  const b = downsample(pts, CAP);
  assert.deepEqual(a, b, 'two calls deep-equal');
  assert.strictEqual(JSON.stringify(pts), before, 'input array unchanged');
  assert.strictEqual(pts.length, n);
});

check('contract: error paths (non-array points, bad maxPoints)', () => {
  assert.throws(() => downsample(null, 5), TypeError);
  assert.throws(() => downsample({}, 5), TypeError);
  assert.throws(() => downsample('points', 5), TypeError);
  assert.throws(() => downsample(pts, 0), RangeError);
  assert.throws(() => downsample(pts, -3), RangeError);
  assert.throws(() => downsample(pts, 2.5), RangeError);
  assert.throws(() => downsample(pts, '10'), RangeError);
  assert.throws(() => downsample(pts, NaN), RangeError);
});

console.log(`\nT24: all ${passed} checks passed.`);