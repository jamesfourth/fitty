/**
 * T29 — Recalc correctness: accumulation-aware totals + bounded record scope.
 *
 * The headline fix for DEBT.md D-01 (the "Recalculate from records" button
 * summed cumulative odometer snapshots → overflow RangeError) and D-02 (the
 * record scope had no upper bound → multi-session files over-included).
 * Verifies the full T29 chain:
 *   1. profile.js flags record fields 5/19/29 `isAccumulated: true` (FIT-profile reference
 *      parity); field 18 `cycles` and the summary totals are NOT flagged.
 *   2. aggregator: the `total` reduction over an accumulated source is
 *      (last − baseline) with/without `options.accumulatedBaselines`;
 *      non-accumulated totals still SUM; the overflow guard still throws with
 *      options present; no-options calls stay backward compatible.
 *   3. editor scope: sample counts 4398 (session) / 3915 (lap1) / 483 (lap2)
 *      via recordsInScopeCount; File C (multi-session) and File D
 *      (records-then-laps) expectations; message-order FALLBACK mode on
 *      ts-less fixtures (including the lap baseline extraction).
 *   4. the baselines flow into the totals: lap2's device-exact 4070.93 m
 *      proves the {5: 33659.28} baseline; lap1/session prove the empty
 *      baselines (a total landing on last−0 / last−baseline is only possible
 *      through the scope's baseline object).
 *   5. tryRecalc surfaces an empty scope as the friendly error (no silent
 *      no-op).
 *   6. Device-exact recalc on structuredClone'd sample parses: session
 *      3773021 / lap1 3365928 / lap2 407093 (the T33 clone basis), with the
 *      original parse untouched.
 *
 * Convention (EXECUTION.md): stdlib node:assert/strict only, no frameworks,
 * exit non-zero on any failure.
 *
 * Verification: node "fit file editor/test/t29-recalc-correctness.js" → exit 0.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from '../app/js/parser.js';
import { getFieldInfo } from '../app/js/profile.js';
import { recalcSummary } from '../app/js/aggregator.js';
import { recalcSession, recalcLap, recordsInScopeCount } from '../app/js/editor.js';
import { tryRecalc } from '../app/js/ui.js';
import { crc16 } from '../app/js/crc16.js';

const SESSION = 18;
const LAP = 19;
const RECORD = 20;

const BT = {
  ENUM: 0x00, SINT8: 0x01, UINT8: 0x02, SINT16: 0x03, UINT16: 0x04,
  SINT32: 0x05, UINT32: 0x06, FLOAT32: 0x08, FLOAT64: 0x09,
};

let checks = 0;
const pass = (name) => {
  checks += 1;
  console.log(`  ok ${checks} — ${name}`);
};

// --- test-local byte helpers (same pattern as t16/t19) ----------------------
const u8 = (arr) => Uint8Array.from(arr);
function u16LE(v) { return u8([v & 0xff, (v >>> 8) & 0xff]); }
function u32LE(v) { return u8([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]); }
function concat(arrs) {
  const out = new Uint8Array(arrs.reduce((s, a) => s + a.length, 0));
  let p = 0;
  for (const a of arrs) { out.set(a, p); p += a.length; }
  return out;
}
/** Well-formed 12-byte-header FIT file (LE arch 0, correct file CRC). */
function buildFitFile12({ messages }) {
  const data = concat(messages);
  const h12 = new Uint8Array(12);
  h12[0] = 12; h12[1] = 0x20; h12[2] = 0x82; h12[3] = 0x08;
  const ds = data.length;
  h12[4] = ds & 0xff; h12[5] = (ds >>> 8) & 0xff; h12[6] = (ds >>> 16) & 0xff; h12[7] = (ds >>> 24) & 0xff;
  h12[8] = 0x2e; h12[9] = 0x46; h12[10] = 0x49; h12[11] = 0x54;
  const fileCrc = crc16(concat([h12, data]), 0, h12.length + data.length);
  return concat([h12, data, u16LE(fileCrc)]);
}
function buildDefinition(localType, messageType, fields) {
  const parts = [u8([0x40 | localType, 0x00, 0x00]), u16LE(messageType), u8([fields.length])];
  for (const [num, size, base] of fields) parts.push(u8([num, size, base]));
  return concat(parts);
}

// --- test-local synthetic-message builders (t15 pattern, trimmed) -----------
function sizeForBaseType(bt) {
  if (bt === BT.ENUM || bt === BT.SINT8 || bt === BT.UINT8) return 1;
  if (bt === BT.SINT16 || bt === BT.UINT16) return 2;
  if (bt === BT.SINT32 || bt === BT.UINT32 || bt === BT.FLOAT32) return 4;
  if (bt === BT.FLOAT64) return 8;
  return 0;
}
function encodeRaw(bt, raw, endian, size) {
  const bytes = new Uint8Array(size);
  const dv = new DataView(bytes.buffer);
  const le = endian === 'le';
  if (size === 1) bytes[0] = raw & 0xff;
  else if (bt === BT.UINT16) dv.setUint16(0, raw, le);
  else if (bt === BT.SINT16) dv.setInt16(0, raw, le);
  else if (bt === BT.UINT32) dv.setUint32(0, raw, le);
  else if (bt === BT.SINT32) dv.setInt32(0, raw, le);
  else if (bt === BT.FLOAT32) dv.setFloat32(0, raw, le);
  else if (bt === BT.FLOAT64) dv.setFloat64(0, raw, le);
  return bytes;
}
/** Build a FieldData exactly as the parser would from wire value `raw`. */
function makeField(msgType, number, raw) {
  const info = getFieldInfo(msgType, number);
  assert.ok(info, `profile entry missing: msg ${msgType} field ${number}`);
  const bt = info.baseType;
  const size = sizeForBaseType(bt);
  const scale = typeof info.scale === 'number' ? info.scale : 1;
  const offset = typeof info.offset === 'number' ? info.offset : 0;
  return {
    index: 0,
    def: {
      number, size, baseType: bt, baseTypeRaw: bt,
      scale: typeof info.scale === 'number' ? info.scale : null,
      offset: typeof info.offset === 'number' ? info.offset : null,
      endianness: 'le', devId: null,
    },
    rawBytes: encodeRaw(bt, raw, 'le', size),
    rawValue: raw,
    value: raw / scale - offset,
  };
}
function makeMessage(msgType, fields) {
  return {
    raw: new Uint8Array(0), offset: 0, localType: 0, compressedTimestamp: false,
    definition: {
      raw: new Uint8Array(0), offset: 0, localType: 0, reserved: 0,
      architecture: 0, endianness: 'le', messageType: msgType,
      numFields: fields.length, fields: fields.map((f) => f.def), developerFields: [], size: 0,
    },
    fields, dirty: false,
  };
}
const recMsg = (num, raw) => makeMessage(RECORD, [makeField(RECORD, num, raw)]);
const fieldOf = (msg, num) => msg.fields.find((f) => !f.isDeveloper && f.def.number === num);

// ===========================================================================
// 1. profile flags — record 5/19/29 accumulated (FIT-profile parity); others not.
// ===========================================================================
{
  for (const n of [5, 19, 29]) {
    assert.equal(getFieldInfo(RECORD, n).isAccumulated, true, `record ${n} isAccumulated`);
  }
  assert.equal(getFieldInfo(RECORD, 18).isAccumulated, undefined, 'record 18 cycles NOT flagged');
  assert.equal(getFieldInfo(RECORD, 3).isAccumulated, undefined, 'record 3 hr NOT flagged');
  assert.equal(getFieldInfo(RECORD, 253).isAccumulated, undefined, 'record 253 ts NOT flagged');
  assert.equal(getFieldInfo(SESSION, 9).isAccumulated, undefined, 'session totalDistance NOT flagged');
  assert.equal(getFieldInfo(LAP, 9).isAccumulated, undefined, 'lap totalDistance NOT flagged');
  pass('profile: record 5/19/29 isAccumulated (FIT-profile parity); 18/3/253 + summary totals not flagged');
}

// ===========================================================================
// 2. aggregator — accumulation-aware total: last − baseline, with/without the
//    option; backward compatible without options.
// ===========================================================================
{
  // Odometer snapshots (field 5, scale 100): 1234.5 / 2345.6 / 3456.7 / 4567.8 m.
  const recs = [recMsg(5, 123450), recMsg(5, 234560), recMsg(5, 345670), recMsg(5, 456780)];

  // No options (pre-T29 call shape): baseline 0 → last.
  const s0 = makeMessage(LAP, [makeField(LAP, 9, 0)]);
  recalcSummary(s0, recs);
  assert.equal(fieldOf(s0, 9).rawValue, 456780, 'no options → last − 0');

  // Explicit baseline {5: 1234.5} → 4567.8 − 1234.5 = 3333.3 m → raw 333330.
  const s1 = makeMessage(LAP, [makeField(LAP, 9, 0)]);
  recalcSummary(s1, recs, { accumulatedBaselines: { 5: 1234.5 } });
  assert.equal(fieldOf(s1, 9).rawValue, 333330, 'baseline 1234.5 → 3333.3 m');
  assert.ok(Math.abs(fieldOf(s1, 9).value - 3333.3) < 1e-9);

  // The device-measured baseline shape: {5: 33659.28} over the sample's last
  // odometer 37730.21 → 4070.93 m → raw 407093 (the lap2 ground truth).
  const s2 = makeMessage(LAP, [makeField(LAP, 9, 0)]);
  recalcSummary(s2, [recMsg(5, 3365928), recMsg(5, 3773021)], { accumulatedBaselines: { 5: 33659.28 } });
  assert.equal(fieldOf(s2, 9).rawValue, 407093, 'baseline 33659.28 → 4070.93 m (lap2 ground truth)');
  assert.equal(fieldOf(s2, 9).value, 4070.93);

  // Non-accumulated totals still SUM: session totalCycles (10) ← record
  // cycles (18, unflagged) — name pair via the profile, no hardcoding.
  assert.equal(getFieldInfo(SESSION, 10).name, 'totalCycles');
  assert.equal(getFieldInfo(RECORD, 18).name, 'cycles');
  const s3 = makeMessage(SESSION, [makeField(SESSION, 10, 0)]);
  recalcSummary(s3, [recMsg(18, 5), recMsg(18, 7), recMsg(18, 11), recMsg(18, 13)]);
  assert.equal(fieldOf(s3, 10).rawValue, 36, 'non-accumulated total sums');

  // Backward compat: a non-object options argument degrades to {} (baseline 0).
  const s4 = makeMessage(LAP, [makeField(LAP, 9, 0)]);
  recalcSummary(s4, recs, null);
  assert.equal(fieldOf(s4, 9).rawValue, 456780, 'null options → baseline 0');
  pass('aggregator: last−baseline with/without options; non-accumulated sums; null-options compatible');
}

// ===========================================================================
// 3. aggregator — the overflow guard still throws WITH options present.
// ===========================================================================
{
  // uint16 totalDistance target (synthetic def/profile mismatch): the
  // accumulation-aware total 70000 m → raw 70000×100 = 7,000,000 > 65535.
  const f9 = makeField(SESSION, 9, 0);
  const ses = makeMessage(SESSION, [{ ...f9, def: { ...f9.def, baseType: BT.UINT16, size: 2 } }]);
  const recs = [recMsg(5, 100000), recMsg(5, 500000), recMsg(5, 7000000)];
  assert.throws(() => recalcSummary(ses, recs, { accumulatedBaselines: {} }), RangeError,
    'overflow guard with options');
  assert.throws(() => recalcSummary(ses, recs), RangeError, 'overflow guard without options');
  pass('aggregator: overflow guard still throws (with AND without options)');
}

// --- sample helpers ----------------------------------------------------------
const SAMPLE_PATH = new URL('../sample-ride.fit', import.meta.url);
const sampleBytes = () => new Uint8Array(readFileSync(SAMPLE_PATH));
const findSession = (fit) =>
  fit.messages.findIndex((m) => m.kind === 'data' && m.definition && m.definition.messageType === SESSION);
const findLaps = (fit) =>
  fit.messages.reduce((a, m, i) =>
    (m.kind === 'data' && m.definition && m.definition.messageType === LAP ? [...a, i] : a), []);

// ===========================================================================
// 4. editor scope — sample counts (4398 / 3915 / 483), indices found via scan.
// ===========================================================================
{
  const fit = parse(sampleBytes());
  const sIdx = findSession(fit);
  const lapIdxs = findLaps(fit);
  assert.equal(lapIdxs.length, 2, 'sample: two laps');
  assert.equal(recordsInScopeCount(fit, sIdx), 4398, 'session scope = 4398');
  assert.equal(recordsInScopeCount(fit, lapIdxs[0]), 3915, 'lap1 scope = 3915');
  assert.equal(recordsInScopeCount(fit, lapIdxs[1]), 483, 'lap2 scope = 483');
  pass('scope: sample counts 4398 (session) / 3915 (lap1) / 483 (lap2)');
}

// ===========================================================================
// 5. File C — multi-session, timestamp mode: per-activity scope, baseline 0.
//    Records A (ts 100/200, odometer 1000/2000 m), session1 (ts 300), records
//    B (ts 400/500, odometer 2000/3000 m), session2 (ts 600).
// ===========================================================================
function buildFileC() {
  const defRecord = buildDefinition(1, RECORD, [[253, 4, 0x06], [5, 4, 0x06]]);
  const rec = (ts, dist) => concat([u8([1]), u32LE(ts), u32LE(dist)]);
  const defSession = buildDefinition(0, SESSION, [[253, 4, 0x06], [9, 4, 0x06]]);
  const ses = (ts, td) => concat([u8([0]), u32LE(ts), u32LE(td)]);
  return buildFitFile12({
    messages: [
      defRecord, rec(100, 100000), rec(200, 200000),
      defSession, ses(300, 0),
      rec(400, 200000), rec(500, 300000),
      ses(600, 0),
    ],
  });
}
{
  const fit = parse(buildFileC());
  const ses1Idx = 4;
  const ses2Idx = 7;
  assert.equal(recordsInScopeCount(fit, ses2Idx), 2, 'C: session2 scope = records B (bounded at session1)');
  assert.equal(recordsInScopeCount(fit, ses1Idx), 2, 'C: session1 scope = records A');
  recalcSession(fit, ses2Idx);
  assert.equal(fieldOf(fit.messages[ses2Idx], 9).rawValue, 300000, 'C: session2 = last of B (3000 m, baseline 0)');
  assert.equal(fieldOf(fit.messages[ses1Idx], 9).rawValue, 0, 'C: session1 untouched by the session2 recalc');
  const fit2 = parse(buildFileC());
  recalcSession(fit2, ses1Idx);
  assert.equal(fieldOf(fit2.messages[ses1Idx], 9).rawValue, 200000, 'C: session1 = last of A (2000 m)');
  pass('File C: multi-session recalc is per-activity (timestamp mode, baseline 0)');
}

// ===========================================================================
// 6. File D — records-then-laps layout, timestamp mode: the layout a
//    message-order bounding gets WRONG (lap2's scope would be empty).
//    Records ts 100/200/300, odometer 1000/2000/5000 m; lap1 (ts 100),
//    lap2 (ts 300). lap2: scope rec2+rec3, baseline = last at/before ts 100 =
//    1000 → 5000 − 1000 = 4000 m. lap1: scope rec1, baseline {} → 1000 m.
// ===========================================================================
function buildFileD() {
  const defRecord = buildDefinition(1, RECORD, [[253, 4, 0x06], [5, 4, 0x06]]);
  const rec = (ts, dist) => concat([u8([1]), u32LE(ts), u32LE(dist)]);
  const defLap = buildDefinition(0, LAP, [[253, 4, 0x06], [9, 4, 0x06]]);
  const lap = (ts, td) => concat([u8([0]), u32LE(ts), u32LE(td)]);
  return buildFitFile12({
    messages: [
      defRecord, rec(100, 100000), rec(200, 200000), rec(300, 500000),
      defLap, lap(100, 0), lap(300, 0),
    ],
  });
}
{
  const fit = parse(buildFileD());
  const lap1Idx = 5;
  const lap2Idx = 6;
  assert.equal(recordsInScopeCount(fit, lap1Idx), 1, 'D: lap1 scope = rec1 (ts ≤ 100)');
  assert.equal(recordsInScopeCount(fit, lap2Idx), 2, 'D: lap2 scope = rec2+rec3 (ts in (100, 300])');
  recalcLap(fit, lap2Idx);
  assert.equal(fieldOf(fit.messages[lap2Idx], 9).rawValue, 400000, 'D: lap2 = 5000 − 1000 (baseline) = 4000 m');
  assert.equal(fieldOf(fit.messages[lap2Idx], 9).value, 4000);
  const fit2 = parse(buildFileD());
  recalcLap(fit2, lap1Idx);
  assert.equal(fieldOf(fit2.messages[lap1Idx], 9).rawValue, 100000, 'D: lap1 = 1000 m (baseline {})');
  pass('File D: records-then-laps via timestamp mode (message-order bounding would be empty)');
}

// ===========================================================================
// 7. FALLBACK mode — ts-less fixtures (message order decides the boundary).
//    7a. multi-session: records A, session1, records B, session2 (no field
//        253 anywhere) → session2 scopes B (300000), session1 scopes A
//        (200000) — same totals as File C via the message-order path.
//    7b. standard-layout laps: rec1/rec2, lap1, rec3/rec4, lap2 (no ts) →
//        lap2 scopes rec3+rec4 with baseline = last at/before lap1 = 2000 →
//        4000 − 2000 = 2000 m; lap1 scopes rec1+rec2, baseline {} → 2000 m.
// ===========================================================================
{
  const defRecord = buildDefinition(1, RECORD, [[5, 4, 0x06]]);
  const rec = (dist) => concat([u8([1]), u32LE(dist)]);
  const defSession = buildDefinition(0, SESSION, [[9, 4, 0x06]]);
  const ses = (td) => concat([u8([0]), u32LE(td)]);
  // 7a. ts-less multi-session.
  const fileFC = buildFitFile12({
    messages: [
      defRecord, rec(100000), rec(200000),
      defSession, ses(0),
      rec(200000), rec(300000),
      ses(0),
    ],
  });
  const fitC = parse(fileFC);
  assert.equal(recordsInScopeCount(fitC, 7), 2, '7a: session2 (ts-less) scopes B');
  assert.equal(recordsInScopeCount(fitC, 4), 2, '7a: session1 (ts-less) scopes A');
  recalcSession(fitC, 7);
  assert.equal(fieldOf(fitC.messages[7], 9).rawValue, 300000, '7a: session2 = last of B');
  recalcSession(fitC, 4);
  assert.equal(fieldOf(fitC.messages[4], 9).rawValue, 200000, '7a: session1 = last of A');

  // 7b. ts-less standard-layout laps.
  const defLap = buildDefinition(0, LAP, [[9, 4, 0x06]]);
  const lap = (td) => concat([u8([0]), u32LE(td)]);
  const fileFL = buildFitFile12({
    messages: [
      defRecord, rec(100000), rec(200000),
      defLap, lap(0),
      rec(300000), rec(400000),
      lap(0),
    ],
  });
  const fitL = parse(fileFL);
  const lap1Idx = 4;
  const lap2Idx = 7;
  assert.equal(recordsInScopeCount(fitL, lap1Idx), 2, '7b: lap1 scopes rec1+rec2');
  assert.equal(recordsInScopeCount(fitL, lap2Idx), 2, '7b: lap2 scopes rec3+rec4');
  recalcLap(fitL, lap2Idx);
  assert.equal(fieldOf(fitL.messages[lap2Idx], 9).rawValue, 200000,
    '7b: lap2 = 4000 − 2000 (baseline = last at/before lap1)');
  const fitL2 = parse(fileFL);
  recalcLap(fitL2, lap1Idx);
  assert.equal(fieldOf(fitL2.messages[lap1Idx], 9).rawValue, 200000, '7b: lap1 = 2000 m (baseline {})');
  pass('fallback mode: ts-less multi-session + lap baseline extraction (message order)');
}

// ===========================================================================
// 8. tryRecalc — an empty scope is a friendly error, not a silent no-op.
//    Session FIRST (records after it are out of scope).
// ===========================================================================
{
  const defSession = buildDefinition(0, SESSION, [[2, 4, 0x06]]);
  const dataSession = concat([u8([0]), u32LE(5678)]);
  const defRecord = buildDefinition(1, RECORD, [[5, 4, 0x06]]);
  const rec = (dist) => concat([u8([1]), u32LE(dist)]);
  const fileE = buildFitFile12({
    messages: [defSession, dataSession, defRecord, rec(100), rec(200)],
  });
  const fit = parse(fileE);
  const session = fit.messages[1];
  assert.equal(recordsInScopeCount(fit, 1), 0, 'E: session-first scope is empty');
  const r = tryRecalc(fit, session);
  assert.equal(r.ok, false, 'E: tryRecalc → not ok');
  assert.equal(r.error, 'no records in scope for this summary — nothing to recalculate',
    'E: exact friendly error string');
  assert.notEqual(session.dirty, true, 'E: session untouched');
  pass('tryRecalc: empty scope → friendly error (no silent no-op)');
}

// ===========================================================================
// 9. Device-exact recalc on structuredClone'd sample parses (T33 clone basis):
//    session 3773021 / lap1 3365928 / lap2 407093; the original untouched.
// ===========================================================================
{
  const fit = parse(sampleBytes());
  const sIdx = findSession(fit);
  const lapIdxs = findLaps(fit);
  const clone = structuredClone(fit);

  recalcSession(clone, sIdx);
  recalcLap(clone, lapIdxs[0]);
  recalcLap(clone, lapIdxs[1]);

  assert.equal(fieldOf(clone.messages[sIdx], 9).rawValue, 3773021, 'clone session 37730.21 m');
  assert.equal(fieldOf(clone.messages[sIdx], 9).value, 37730.21);
  assert.equal(fieldOf(clone.messages[lapIdxs[0]], 9).rawValue, 3365928, 'clone lap1 33659.28 m');
  assert.equal(fieldOf(clone.messages[lapIdxs[0]], 9).value, 33659.28);
  assert.equal(fieldOf(clone.messages[lapIdxs[1]], 9).rawValue, 407093, 'clone lap2 4070.93 m');
  assert.equal(fieldOf(clone.messages[lapIdxs[1]], 9).value, 4070.93);

  // Independence: the original parse is untouched (f14 avgSpeed keeps its
  // device value 8581 — the clone's recalc moved it to 8602).
  assert.equal(fieldOf(fit.messages[sIdx], 14).rawValue, 8581, 'original session avgSpeed untouched');
  assert.equal(fieldOf(clone.messages[sIdx], 14).rawValue, 8602, 'clone session avgSpeed recalculated');
  assert.notEqual(fit.messages[sIdx].dirty, true, 'original session not dirty');
  pass('sample clones: device-exact 3773021 / 3365928 / 407093; original parse independent');
}

console.log(`\nAll ${checks} T29 checks passed.`);