#!/usr/bin/env node
/**
 * T31 — save-merge derivations + factual kept-fields caveat (spec rev 2.1).
 *
 * Repo test for `app/js/derivations.js` (pure), the applyLapMerge rule-2b
 * derivation wiring (editor.js) and the ui.js caveat helpers/wiring.
 * Layers (tasks/T31.md rev 2.1 §Tests):
 *   1. derivations units (exact) — NP const-series exactness, independent
 *      reference implementation on a fixture, <30-samples → null, null-power
 *      holes skipped; work const-series + gap convention pinned by hand;
 *      wrong-variant divergence (chunks / power-first) pins the definition;
 *      intensityFactor guards (helper only — NOT wired into the merge).
 *   2. Sample anchors — per-lap |recomputed − device| ≤ 1.5 W (measured
 *      0.76/1.35); all-records within 0.5 of 216 (measured 215.98); merged
 *      run via applyLapMerge: target NP = integer round of the all-records
 *      recompute, totalWork absent-safe, SESSION fields unchanged.
 *   3. unchangedMergeFields units (equal/unequal/dev-exclusion/empty).
 *   4. Kept-list on the sample pinned EXACTLY by the executor's measurement
 *      (probes/tmp-t31-keptlist-probe.mjs): startTime, repetitionNum, lapTrigger,
 *      maxCadence, maxHeartRate, minAltitude, maxAltitude; NP NOT in it.
 *   5. DERIVED-field write paths (T54 — replaces the old §5 static contract,
 *      retired per REGEX-SPEC.md §5 rows A6 ×3 / B-t31-asset): a synthetic
 *      two-lap merge whose target lap carries STALE normalizedPower(33)/
 *      totalWork(41) fields must come out carrying the RECOMPUTED values,
 *      expected recomputed in-test via the imported derivation functions on
 *      the very record set the merge consumed (no magic constants copied
 *      from the app).
 *
 * PARITY LEDGER (T54, REGEX-SPEC.md §5 — every deleted pin accounted for):
 *   - html/css asset pins (`#merge-caveat` id/class/hidden attribute, the
 *     `.merge-caveat` CSS rule) — MIGRATED to e2e t03: visibility of
 *     #merge-caveat in a REAL browser (plus the exact caveat text) IS the
 *     effect those source-text pins guessed at; hidden-again-on-load is
 *     proven there too (t03 caveat lifecycle step).
 *   - caveat-text pins (`clearMergeCaveat(); // T31` anchor, 'kept from the
 *     first lap' include, 'not derivable' absence over ui.js text) —
 *     MIGRATED to e2e t03: it already asserts the EXACT caveat line (which
 *     contains 'kept from the first lap') and the 'not derivable' absence,
 *     and the hidden-after-fresh-load step covers the clear-on-load wiring.
 *   - DERIVED_NP_FIELD=33 text pin — REMOVED with citation: the classifier
 *     path was ALREADY behaviorally exercised — this file's §2 asserts the
 *     sample merge's field-33 output equals the integer round of the
 *     all-records recompute through applyLapMerge, and t23 F5 pins
 *     val(t,33)=216 derived. The synthetic check below additionally proves
 *     the stale→recomputed WRITE for both constants together.
 *   - DERIVED_WORK_FIELD=41 text pin — CONVERTED (gap found while verifying:
 *     the sample file's laps carry NO field 41, so applyLapMerge's work
 *     derivation had only ever exercised its absent-safe early-return, never
 *     the write path — t23 F5 pins absence only). The §5 synthetic fixture
 *     closes that gap: a merged lap whose target carries a stale 41 comes
 *     out with the recomputed totalWork.
 *   - derivations export-loop regex — REMOVED with parity citation: this
 *     file imports and CALLS normalizedPower/totalWork/intensityFactor (§1
 *     units + §2 anchors); a missing or renamed export fails this file at
 *     import, so the regex proved nothing the module system doesn't.
 *
 * stdlib only (node:assert/strict, node:fs). Run: node test/t31-merge-derivations.js
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { crc16 } from '../app/js/crc16.js';
import { parse } from '../app/js/parser.js';
import { normalizedPower, totalWork, intensityFactor } from '../app/js/derivations.js';
import { applyLapMerge } from '../app/js/editor.js';
import { buildProfileData, lapRuns } from '../app/js/dataprofile.js';
import { lapSportFallbacks, regionRecordMsgs, unchangedMergeFields } from '../app/js/ui.js';

let checks = 0;
const pass = (m) => { checks++; console.log(`  ✓ ${m}`); };

const SAMPLE_PATH = new URL('../sample-ride.fit', import.meta.url);
const sampleBytes = () => new Uint8Array(readFileSync(SAMPLE_PATH));

// --- record-message fixture builders (parser FieldData shape) ---------------
const rec = (power, ts) => ({
  kind: 'data',
  fields: [
    { isDeveloper: false, def: { number: 7 }, value: power },
    { isDeveloper: false, def: { number: 253 }, value: ts },
  ],
});
const series = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));

// --- INDEPENDENT reference NP (different code path: explicit nested loops,
// no running sums) — pins the definition against the module ------------------
function refNP(powers, win = 30) {
  if (powers.length < win) return null;
  let acc = 0;
  let count = 0;
  for (let i = 0; i + win <= powers.length; i++) {
    let sum = 0;
    for (let j = i; j < i + win; j++) sum += powers[j];
    const w = sum / win;
    acc += w ** 4;
    count++;
  }
  return (acc / count) ** 0.25;
}
// Wrong variants (must DIVERGE on a non-constant fixture — pins the def):
function chunksNP(powers, win = 30) {
  const full = Math.floor(powers.length / win);
  if (!full) return null;
  let acc = 0;
  for (let c = 0; c < full; c++) {
    let sum = 0;
    for (let j = c * win; j < (c + 1) * win; j++) sum += powers[j];
    acc += (sum / win) ** 4;
  }
  return (acc / full) ** 0.25;
}
function powerFirstNP(powers, win = 30) {
  // The classic misreading: NO moving average — the 4th root of the mean of
  // ALL fourth powers directly (spec context table: "power-first-4th: ~236 /
  // ~277 — way off" on the sample).
  if (powers.length === 0) return null;
  let acc = 0;
  for (const p of powers) acc += p ** 4;
  return (acc / powers.length) ** 0.25;
}

console.log('1. derivations units (exact)');
{
  // const series: 200 W × 60 samples → EXACTLY 200.
  assert.equal(normalizedPower(series(60, (i) => rec(200, 1000 + i))), 200);
  // known fixture vs the independent reference — a STEP series (30 samples at
  // 0 W then 31 at 300 W): high variance, so the wrong NP variants diverge
  // measurably (a periodic low-variance series hides the chunk difference).
  const fixture = series(61, (i) => rec(i < 30 ? 0 : 300, 2000 + i));
  const pw = fixture.map((r) => r.fields[0].value);
  const got = normalizedPower(fixture);
  assert.ok(Math.abs(got - refNP(pw)) < 1e-9, `module NP ${got} ≠ reference ${refNP(pw)}`);
  // < 30 samples → null.
  assert.equal(normalizedPower(series(29, (i) => rec(200, i))), null);
  assert.equal(normalizedPower([]), null);
  // null-power holes SKIPPED, never zero-filled: holey series ≡ reference NP
  // over exactly its finite-power subsequence (41 samples here — comparing
  // against a different-length series would change the window count).
  const holePowers = [150, ...series(40, (i) => 100 + (i % 5) * 20)];
  const holey = [rec(150, 0), rec(null, 1), ...series(40, (i) => rec(100 + (i % 5) * 20, 10 + i))];
  assert.ok(Math.abs(normalizedPower(holey) - refNP(holePowers)) < 1e-9,
    'null-power sample must be skipped, not zero-filled');
  // a zero-filled implementation would give a MATERIALLY different value on a
  // dense-hole fixture (every other sample null: skip → 30 samples ≈ const;
  // zero-fill → 60 samples half-zero → far lower). One hole alone shifts NP
  // by <1 W (4th-power mean dilution), so the discrimination uses density.
  const denseHoley = series(60, (i) => rec(i % 2 === 0 ? 200 : null, i));
  const denseSkip = normalizedPower(denseHoley); // 30 finite samples @ 200 → 200
  const denseZero = normalizedPower(series(60, (i) => rec(i % 2 === 0 ? 200 : 0, i)));
  assert.ok(Math.abs(denseSkip - 200) < 1e-9, `dense skip → 200 (got ${denseSkip})`);
  assert.ok(Math.abs(denseZero - denseSkip) > 50, `zero-fill must diverge (skip ${denseSkip} vs zero ${denseZero})`);
  // ts-less samples are skipped too (no finite ts → not a sample): the 40
  // surviving samples must equal the reference over exactly those powers.
  const noTs = [rec(150, null), ...series(40, (i) => rec(100 + (i % 5) * 20, 10 + i))];
  const noTsPowers = series(40, (i) => 100 + (i % 5) * 20);
  assert.ok(Math.abs(normalizedPower(noTs) - refNP(noTsPowers)) < 1e-9, 'ts-less sample skipped');
  // wrong variants DIVERGE on the fixture (pins the moving-average definition;
  // spec context: on the real sample chunks Δ≈0.5–20 W, power-first Δ≈20–50 W).
  assert.ok(Math.abs(chunksNP(pw) - got) > 1, `chunks variant must diverge (got Δ${Math.abs(chunksNP(pw) - got)})`);
  assert.ok(Math.abs(powerFirstNP(pw) - got) > 1, 'power-first variant must diverge');
  // totalWork: const 200 W × 60 × 1 s → EXACTLY 12000 J.
  assert.equal(totalWork(series(60, (i) => rec(200, 1000 + i))), 12000);
  assert.equal(totalWork([]), null);
  // gap fixture — right-endpoint convention PINNED BY HAND:
  //   (100, t=0), (200, t=2), (300, t=5)  →  100×2 + 200×3 + 300×1 = 1100 J
  assert.equal(totalWork([rec(100, 0), rec(200, 2), rec(300, 5)]), 1100);
  // intensityFactor (helper only — NOT wired into the merge, rev 2.1).
  assert.ok(Math.abs(intensityFactor(216, 265) - 0.8150943396226415) < 1e-12);
  assert.equal(intensityFactor(216, 0), null);
  assert.equal(intensityFactor(216, null), null);
  assert.equal(intensityFactor(216, -5), null);
  assert.equal(intensityFactor(null, 265), null);
  pass('derivations units — NP def pinned (const exact / reference match / holes / wrong-variant divergence), work convention, IF guards');
}

console.log('2. sample anchors + merge integration');
{
  const fit = parse(sampleBytes());
  const field = (msg, num) => {
    const f = msg.fields.find((x) => x && x.def && x.def.number === num && !x.isDeveloper);
    return f && typeof f.value === 'number' ? f.value : null;
  };
  const laps = [];
  const records = [];
  let session = null;
  for (const m of fit.messages) {
    if (m.kind !== 'data' || !m.definition) continue;
    if (m.definition.messageType === 19) laps.push(m);
    else if (m.definition.messageType === 20) records.push(m);
    else if (m.definition.messageType === 18) session = m;
  }
  const lapT = laps.map((l) => field(l, 253));
  const region = (t0, t1) => records.filter((r) => {
    const t = field(r, 253);
    return t !== null && (t0 === null || t > t0) && (t1 === null || t <= t1);
  });
  // per-lap residuals ≤ 1.5 W (measured 0.76 / 1.35 in the spec context table).
  const lapRecs = [region(null, lapT[0]), region(lapT[0], lapT[1])];
  lapRecs.forEach((recs, k) => {
    const np = normalizedPower(recs);
    const dev = field(laps[k], 33);
    assert.ok(np !== null && Math.abs(np - dev) <= 1.5, `lap${k + 1} NP residual ${np} vs ${dev} > 1.5`);
  });
  // all-records within 0.5 of 216 (measured 215.98).
  const npAll = normalizedPower(records);
  assert.ok(Math.abs(npAll - 216) <= 0.5, `all-records NP ${npAll} vs 216`);

  // merged run via applyLapMerge on a fresh clone of the file.
  const fit2 = parse(sampleBytes());
  const data = buildProfileData(fit2);
  const runs = lapRuns(data.points, data.laps, lapSportFallbacks(fit2, data.laps));
  const run = runs[0];
  assert.ok(run.lapIdxs.length >= 2, 'sample has a multi-lap run');
  const preSession = JSON.stringify(session.fields.map((f) => [f.def?.number, f.value, f.rawValue]));
  const res = applyLapMerge(fit2, run.msgs, regionRecordMsgs(fit2, run));
  const t = res.targetMsg;
  // target NP = integer round of the all-records recompute, within 1.5 W of ALL-records recompute
  const mergedNP = field(t, 33);
  assert.equal(mergedNP, Math.round(npAll), `merged NP ${mergedNP} ≠ round(${npAll})`);
  assert.ok(Math.abs(npAll - mergedNP) <= 1.5, 'merged NP within 1.5 W of the all-records recompute');
  // totalWork absent-safe: the sample's laps carry no field 41 — no crash, no new field.
  const hadWorkBefore = laps.some((l) => field(l, 41) !== null);
  const hasWorkAfter = field(t, 41) !== null;
  assert.equal(hasWorkAfter, hadWorkBefore, 'totalWork absent-safe (no new field invented)');
  // SESSION message fields unchanged pre/post merge (rev 2.1: merge is lap-only).
  const postSession = JSON.stringify(fit2.messages.find((m) => m.kind === 'data' && m.definition?.messageType === 18)
    .fields.map((f) => [f.def?.number, f.value, f.rawValue]));
  assert.equal(postSession, preSession, 'session fields unchanged by the merge');
  pass(`sample anchors — lap residuals ≤1.5 W, all-records ${npAll.toFixed(2)} ≈ 216, merged NP=${mergedNP}, work absent-safe, session untouched`);
}

console.log('3. unchangedMergeFields units');
{
  const mk = (num, value, rawValue, isDeveloper = false) => ({
    def: { number: num }, value, rawValue, isDeveloper,
  });
  // equal → kept (named via the lap profile — 99 IS `standCount` there);
  // unknown message type → `field N` fallback naming.
  const before = [mk(2, 1164922194, 1164922194), mk(33, 214, 214), mk(99, 'x', 'x'), mk(7, 100, 100, true)];
  const after = [mk(2, 1164922194, 1164922194), mk(33, 216, 216), mk(99, 'x', 'x'), mk(7, 999, 999, true)];
  const kept = unchangedMergeFields(19, before, after);
  assert.deepEqual(kept, ['startTime', 'standCount'], 'only identical non-dev fields kept, profile-named');
  assert.deepEqual(unchangedMergeFields(999, [mk(2, 1, 1)], [mk(2, 1, 1)]), ['field 2'], 'no profile → `field N` fallback');
  // dev fields excluded even when identical.
  const devOnly = unchangedMergeFields(19, [mk(7, 1, 1, true)], [mk(7, 1, 1, true)]);
  assert.deepEqual(devOnly, [], 'developer fields excluded');
  // empty inputs → [].
  assert.deepEqual(unchangedMergeFields(19, [], []), []);
  assert.deepEqual(unchangedMergeFields(19, before, null), [], 'malformed after → []');
  pass('unchangedMergeFields — equal/unequal, dev exclusion, fallback naming, empty');
}

console.log('4. kept-list on the sample (pinned by executor measurement)');
{
  const fit = parse(sampleBytes());
  const data = buildProfileData(fit);
  const runs = lapRuns(data.points, data.laps, lapSportFallbacks(fit, data.laps));
  const run = runs[0];
  const preFields = run.msgs[0].fields.map((f) => ({
    def: f.def ? { number: f.def.number } : null,
    isDeveloper: !!f.isDeveloper,
    value: f.value === undefined ? null : f.value,
    rawValue: f.rawValue === undefined ? null : f.rawValue,
  }));
  const res = applyLapMerge(fit, run.msgs, regionRecordMsgs(fit, run));
  const kept = unchangedMergeFields(res.targetMsg.definition.messageType, preFields, res.targetMsg.fields);
  // EXACT pin from probes/tmp-t31-keptlist-probe.mjs (2026-12-06): startTime-class +
  // repetitionNum/lapTrigger + single-contributor extremes (lap 2 lacks them,
  // so the per-lap reduction reproduces lap 1's bytes → no write).
  assert.deepEqual(kept, ['startTime', 'repetitionNum', 'lapTrigger', 'maxCadence', 'maxHeartRate', 'minAltitude', 'maxAltitude']);
  assert.ok(!kept.includes('normalizedPower'), 'NP must NOT be in the kept list (derived)');
  pass('sample kept-list pinned exactly; NP derived out');
}

console.log('5. DERIVED-field write paths (synthetic stale→recomputed merge)');
{
  // Byte helpers COPIED UNCHANGED from test/t19-ui-edit.js (T19 builder
  // family — buildFitFile12/buildDefinition/u8/u16LE/u32LE/concat; kept
  // test-local there, so copied with attribution per tasks/T54.md). The
  // fixture goes through the REAL parser so field defs carry production
  // size/baseType/endian metadata — the shape prepareFieldWrite requires.
  const b8 = (arr) => Uint8Array.from(arr);
  const b16 = (v) => b8([v & 0xff, (v >>> 8) & 0xff]);
  const b32 = (v) => b8([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
  const bcat = (arrs) => {
    const total = arrs.reduce((s, a) => s + a.length, 0);
    const out = new Uint8Array(total);
    let p = 0;
    for (const a of arrs) { out.set(a, p); p += a.length; }
    return out;
  };
  const buildFile12 = ({ messages }) => {
    const data = bcat(messages);
    const h12 = new Uint8Array(12);
    h12[0] = 12; h12[1] = 0x20; h12[2] = 0x82; h12[3] = 0x08;
    h12[4] = data.length & 0xff; h12[5] = (data.length >>> 8) & 0xff;
    h12[6] = (data.length >>> 16) & 0xff; h12[7] = (data.length >>> 24) & 0xff;
    h12[8] = 0x2e; h12[9] = 0x46; h12[10] = 0x49; h12[11] = 0x54;
    const fileCrc = crc16(bcat([h12, data]), 0, h12.length + data.length);
    return bcat([h12, data, b16(fileCrc)]);
  };
  const defMsg = (localType, messageType, fields) => {
    const parts = [b8([0x40 | localType, 0x00, 0x00]), b16(messageType), b8([fields.length])];
    for (const [num, size, base] of fields) parts.push(b8([num, size, base]));
    return bcat(parts);
  };

  // record def: distance u32(5, accum odometer — the shape applyLapMerge's
  // shadow-record handling expects), power u16(7), ts u32(253)
  const REC_FIELDS = [[5, 4, 0x06], [7, 2, 0x04], [253, 4, 0x06]];
  // lap def: STALE normalizedPower(33, u16) + totalWork(41, u32) + ts(253)
  const LAP_FIELDS = [[33, 2, 0x04], [41, 4, 0x06], [253, 4, 0x06]];
  const T0 = 1164922196; // synthetic ride start (FIT epoch seconds)
  const N = 60;          // ≥ 30 samples so normalizedPower is non-null
  const recBytes = (i) => bcat([b8([0]), b32(i * 10), b16(150 + (i % 7) * 20), b32(T0 + i)]);
  const lapBytes = (np, work, ts) => bcat([b8([1]), b16(np), b32(work), b32(ts)]);
  const file = buildFile12({ messages: [
    defMsg(0, 20, REC_FIELDS),
    ...series(N, (i) => recBytes(i)),
    defMsg(1, 19, LAP_FIELDS),
    lapBytes(1, 2, T0 + 29),   // lap A: stale NP=1 W, stale work=2 J
    lapBytes(3, 4, T0 + 59),   // lap B: stale values irrelevant (target = first)
  ] });

  const fit = parse(file);
  const msgs = (type) => fit.messages.filter((m) => m.kind === 'data' && m.definition?.messageType === type);
  const laps = msgs(19);
  const recs = msgs(20);
  assert.equal(laps.length, 2, 'two laps parsed');
  assert.equal(recs.length, N, 'all records parsed');

  // Independent expected values: recomputed IN-TEST via the imported
  // derivation functions on the exact record set the merge consumes —
  // parity by construction, nothing copied from editor/merge.js.
  const expNP = Math.round(normalizedPower(recs));
  const expWork = Math.round(totalWork(recs));
  assert.ok(expNP !== null && Number.isFinite(expNP), 'fixture powers yield a finite NP');
  assert.ok(expWork !== null && Number.isFinite(expWork), 'fixture records yield finite work');
  assert.ok(expNP !== 1 && expWork !== 2, 'expected values must differ from the stale ones (else the write assertion proves nothing)');

  const res = applyLapMerge(fit, laps, recs);
  const t = res.targetMsg;
  const valOf = (msg, num) => {
    const f = msg.fields.find((x) => x && x.def && x.def.number === num && !x.isDeveloper);
    return f && typeof f.value === 'number' ? f.value : null;
  };
  const gotNP = valOf(t, 33);
  const gotWork = valOf(t, 41);
  assert.equal(gotNP, expNP, `merged lap field 33 = recomputed NP (stale 1 → ${expNP}; got ${gotNP})`);
  assert.equal(gotWork, expWork, `merged lap field 41 = recomputed work (stale 2 → ${expWork}; got ${gotWork})`);
  pass(`DERIVED write paths — stale 33/41 overwritten with in-test recomputed NP=${expNP} work=${expWork}`);
}

console.log(`\nt31-merge-derivations: all ${checks} checks passed`);