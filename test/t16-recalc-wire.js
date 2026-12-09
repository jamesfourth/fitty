/**
 * T16 — Wire recalc into editor.
 *
 * Verifies editor.recalcSession / editor.recalcLap (SPEC §7, T16):
 *   1. Synthetic session file (12-byte header, LE, own byte builders):
 *      recalcSession recomputes avg/max heartRate, maxPower, totalDistance
 *      (T29: accumulated — the LAST odometer, not a sum) and endPositionLat
 *      (last) from the records in scope (the three record messages precede
 *      the session — standard FIT layout), splices the exact expected bytes
 *      into the session message's raw, and marks ONLY the session dirty.
 *   2. Same file: encode() output is byte-identical to the input outside the
 *      session's byte range, carries the new session bytes inside it, has the
 *      recomputed file CRC, and re-parses with zero warnings.
 *   3. Synthetic lap file: recalcLap recomputes avg/max heartRate,
 *      totalDistance (T29: accumulated — the LAST odometer), minAltitude
 *      (scale 5 / offset 500 — the min altitude value −90 → raw 2050) and
 *      endPositionLat from the lap's record scope (the two record messages
 *      precede the lap); only the lap is dirty.
 *   4. Same file: encode() output — only the lap byte range differs, file
 *      CRC recomputed, re-parse clean.
 *   5. Sample ride: recalcSession on the UNTOUCHED file SUCCEEDS (T29 — the
 *      old overflow RangeError from summing 4398 CUMULATIVE odometer
 *      snapshots, ≈79,207 km → raw 7.92e9, is gone): totalDistance is
 *      device-exact (37730.21 m / raw 3773021), the computed-field set equals
 *      the independently derived expectation (16 fields), and the byte-diff
 *      set equals {3,4,14,16,18,20} (the other 10 recompute to the
 *      device-written values); lap1/lap2 recalcs are device-exact too
 *      (33659.28 / 4070.93 m — lap2 bounded at lap1, baseline 33659.28).
 *   6. Sample ride, with every record's distance value nulled in memory
 *      (simulating records without usable distance data, so totalDistance has
 *      no finite values and is left untouched): recalcSession succeeds;
 *      every recomputed session field matches an INDEPENDENT recomputation
 *      (explicit field mapping, no name rule, no aggregator) and every
 *      non-recomputed session field is byte-identical to a pristine parse —
 *      including the T15 ground truths (maxHR 152, maxSpeed 12870,
 *      maxPower 591, maxCad 109, minAlt 10089, maxAlt 10432, avgHR 125,
 *      avgCad 80, avgPower 190, avgSpeed 8602, avgAlt 10245,
 *      startLat 478825323); only the session is dirty.
 *   7. Sample ride: the encoded output differs from the source only in the
 *      session message's byte range, the file CRC is recomputed, and the
 *      re-parse yields exactly the same (developer-data) warnings as the
 *      pristine file — no new warnings (14-byte header dataCrc + file CRC
 *      remain valid).
 *   8. Error paths: missing/malformed fitFile → TypeError; out-of-range
 *      index → RangeError; record message → TypeError (recalcSession);
 *      session message → TypeError (recalcLap); definition message →
 *      TypeError.
 *   9. Empty scope: a summary message that comes FIRST (no record messages
 *      precede it) → no change, not dirty, same reference returned.
 *   10. File C (multi-session, timestamp mode): each session recalcs over
 *      ITS OWN records — session2's scope is the records after session1
 *      (baseline 0 — a new activity), and session1 is untouched by it.
 *   11. File D (records-then-laps layout): timestamp mode bounds the laps by
 *      ts regions — lap2 = last(5000 m) − baseline(1000 m) = 4000 m; a
 *      message-order bounding would yield an EMPTY scope (the hostile
 *      silent-no-op class T29 removes).
 *   12. File O: overflow coverage preserved — a uint16 totalDistance whose
 *      accumulation-aware raw (7,000,000) exceeds 65535 STILL throws the
 *      RangeError, atomically (the old check-5 atomicity assertions, moved
 *      here unchanged).
 *
 * Convention (EXECUTION.md): stdlib node:assert/strict only, no frameworks,
 * exit non-zero on any failure.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from '../app/js/parser.js';
import { encode } from '../app/js/encoder.js';
import { crc16 } from '../app/js/crc16.js';
import { recalcSession, recalcLap, recordsInScopeCount } from '../app/js/editor.js';

const SAMPLE_PATH = new URL('../sample-ride.fit', import.meta.url);

// --- test-local byte helpers (independent of the app's buffer module) ------

const u8 = (arr) => Uint8Array.from(arr);
function u16LE(v) { return u8([v & 0xff, (v >>> 8) & 0xff]); }
function u32LE(v) { return u8([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]); }
function s32LE(v) { return u32LE(v < 0 ? (v + 0x100000000) >>> 0 : v); }
/** Big-endian two's-complement encoding of integer `raw` into `size` bytes. */
function beBytes(raw, size) {
  const out = new Uint8Array(size);
  let v = Math.floor(raw);
  for (let i = size - 1; i >= 0; i--) {
    out[i] = v & 0xff;
    v = Math.floor(v / 256);
  }
  return out;
}
function concat(arrs) {
  const total = arrs.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const a of arrs) {
    out.set(a, p);
    p += a.length;
  }
  return out;
}

/** Well-formed 12-byte-header FIT file (LE arch 0, correct file CRC). */
function buildFitFile12({ protocolVersion = 0x20, profileVersion = 0x0882, messages }) {
  const data = concat(messages);
  const h12 = new Uint8Array(12);
  h12[0] = 12;
  h12[1] = protocolVersion;
  h12[2] = profileVersion & 0xff;
  h12[3] = (profileVersion >>> 8) & 0xff;
  const ds = data.length;
  h12[4] = ds & 0xff;
  h12[5] = (ds >>> 8) & 0xff;
  h12[6] = (ds >>> 16) & 0xff;
  h12[7] = (ds >>> 24) & 0xff;
  h12[8] = 0x2e; // '.'
  h12[9] = 0x46; // 'F'
  h12[10] = 0x49; // 'I'
  h12[11] = 0x54; // 'T'
  const fileCrc = crc16(concat([h12, data]), 0, h12.length + data.length);
  return concat([h12, data, u16LE(fileCrc)]);
}

/**
 * Definition message: 0x40|localType, reserved 0, arch 0 (LE), u16LE type,
 * numFields, then 3 bytes per regular field (number, size, baseType);
 * optional developer block.
 */
function buildDefinition(localType, messageType, fields, devFields = []) {
  const parts = [
    u8([0x40 | localType, 0x00, 0x00]),
    u16LE(messageType),
    u8([fields.length]),
  ];
  for (const [num, size, base] of fields) parts.push(u8([num, size, base]));
  if (devFields.length > 0) {
    parts.push(u8([devFields.length]));
    for (const [num, size, index] of devFields) parts.push(u8([num, size, index]));
  }
  return concat(parts);
}

// --- fixtures ---------------------------------------------------------------

/**
 * File A (records BEFORE the summary, standard FIT layout): three records
 * lt1 {3,7,5,0} (hr 72/84/60, power 200/320/150, odometer snapshots
 * 10/20/30 m — T29: field 5 is accumulated, so the total is the LAST,
 * 30 m, lat 100/200/300), then a session(18) lt0 with summary fields
 * {16,17,9,21,38}. The session is the last message (index 5); its scope
 * = the three type-20 records before it. Definition messages are ignored.
 */
function buildFileA() {
  const defRecord = buildDefinition(1, 20, [
    [3, 1, 0x02],  // heartRate uint8
    [7, 2, 0x04],  // power uint16
    [5, 4, 0x06],  // distance uint32
    [0, 4, 0x05],  // positionLat sint32
  ]);
  const rec = (hr, power, dist, lat) => concat([u8([1]), u8([hr]), u16LE(power), u32LE(dist), s32LE(lat)]);
  const r1 = rec(72, 200, 1000, 100);
  const r2 = rec(84, 320, 2000, 200);
  const r3 = rec(60, 150, 3000, 300);
  const defSession = buildDefinition(0, 18, [
    [16, 1, 0x02], // avgHeartRate uint8
    [17, 1, 0x02], // maxHeartRate uint8
    [9, 4, 0x06],  // totalDistance uint32
    [21, 2, 0x04], // maxPower uint16
    [38, 4, 0x05], // endPositionLat sint32
  ]);
  const dataSession = concat([u8([0, 0, 0]), u32LE(0), u16LE(0), s32LE(0)]);
  return buildFitFile12({ messages: [defRecord, r1, r2, r3, defSession, dataSession] });
}

/**
 * File B (records BEFORE the lap): two records lt1 {3,2,5,0} (hr 50/90;
 * altitude raw 2500/2050 → values 0/−90 at scale 5 / offset 500; odometer
 * snapshots 5/15 m — T29: accumulated, the total is the LAST, 15 m; lat
 * 10/20), then a lap(19) lt0 with summary fields
 * {15,16,9,62,5}. The lap is the last message (index 4); its scope = the
 * two type-20 records before it.
 */
function buildFileB() {
  const defRecord = buildDefinition(1, 20, [
    [3, 1, 0x02],  // heartRate uint8
    [2, 2, 0x04],  // altitude uint16
    [5, 4, 0x06],  // distance uint32
    [0, 4, 0x05],  // positionLat sint32
  ]);
  const rec = (hr, alt, dist, lat) => concat([u8([1]), u8([hr]), u16LE(alt), u32LE(dist), s32LE(lat)]);
  const l1 = rec(50, 2500, 500, 10);
  const l2 = rec(90, 2050, 1500, 20);
  const defLap = buildDefinition(0, 19, [
    [15, 1, 0x02], // avgHeartRate uint8
    [16, 1, 0x02], // maxHeartRate uint8
    [9, 4, 0x06],  // totalDistance uint32
    [62, 2, 0x04], // minAltitude uint16
    [5, 4, 0x05],  // endPositionLat sint32
  ]);
  const dataLap = concat([u8([0, 0, 0]), u32LE(0), u16LE(0), s32LE(0)]);
  return buildFitFile12({ messages: [defRecord, l1, l2, defLap, dataLap] });
}

/**
 * File Empty (EMPTY scope): the session(18) summary comes FIRST — no
 * type-20 records precede it — so its scope is empty. The records after it
 * are out of scope.
 */
function buildFileEmpty() {
  const defSession = buildDefinition(0, 18, [[2, 4, 0x06]]);
  const dataSession = concat([u8([0]), u32LE(5678)]);
  const defRecord = buildDefinition(1, 20, [[5, 4, 0x06]]);
  const rec = (dist) => concat([u8([1]), u32LE(dist)]);
  const r1 = rec(100);
  const r2 = rec(200);
  return buildFitFile12({ messages: [defSession, dataSession, defRecord, r1, r2] });
}

/**
 * File C (T29 — MULTI-SESSION, timestamp mode): records A (ts 100/200,
 * odometer 1000/2000 m), session1 (field 253 ts 300), records B (ts 400/500,
 * odometer 2000/3000 m), session2 (ts 600) last. Every message carries field
 * 253, so scope selection runs in TIMESTAMP mode: recalcSession(session2)
 * bounds at session1 → scope = B only (baseline 0 — a new activity resets
 * the odometer); recalcSession(session1) → scope = A. Message indices:
 * session1 = 4, session2 = 7.
 */
function buildFileC() {
  const defRecord = buildDefinition(1, 20, [
    [253, 4, 0x06], // timestamp uint32
    [5, 4, 0x06],   // distance (odometer) uint32
  ]);
  const rec = (ts, dist) => concat([u8([1]), u32LE(ts), u32LE(dist)]);
  const defSession = buildDefinition(0, 18, [
    [253, 4, 0x06],
    [9, 4, 0x06],   // totalDistance uint32
  ]);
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

/**
 * File D (T29 — RECORDS-THEN-LAPS layout; proves TIMESTAMP mode): three
 * records (ts 100/200/300, odometer 1000/2000/5000 m) THEN lap1 (ts 100) and
 * lap2 (ts 300). A MESSAGE-ORDER bounding would put lap2's scope between the
 * two laps = EMPTY (the hostile silent-no-op class); timestamp mode bounds
 * at lap1's ts → scope = rec2+rec3, baseline = last odometer at/before ts 100
 * = 1000 → total 5000 − 1000 = 4000 m. Message indices: lap1 = 5, lap2 = 6.
 */
function buildFileD() {
  const defRecord = buildDefinition(1, 20, [
    [253, 4, 0x06],
    [5, 4, 0x06],
  ]);
  const rec = (ts, dist) => concat([u8([1]), u32LE(ts), u32LE(dist)]);
  const defLap = buildDefinition(0, 19, [
    [253, 4, 0x06],
    [9, 4, 0x06],
  ]);
  const lap = (ts, td) => concat([u8([0]), u32LE(ts), u32LE(td)]);
  return buildFitFile12({
    messages: [
      defRecord, rec(100, 100000), rec(200, 200000), rec(300, 500000),
      defLap, lap(100, 0), lap(300, 0),
    ],
  });
}

/**
 * File O (T29 — OVERFLOW coverage, moved from the old check 5): a session
 * totalDistance field with baseType uint16 size 2, and records whose last
 * odometer × 100 exceeds uint16 max (1000/5000/70000 m → raw 70000 × 100 =
 * 7,000,000 > 65,535). The accumulation-aware total (last − baseline 0 =
 * 70000 m) STILL overflows on write-back → RangeError, atomically. The
 * profile scale (100) drives the write-back; the definition's baseType
 * drives the bounds — a legitimate synthetic mismatch.
 */
function buildFileO() {
  const defRecord = buildDefinition(1, 20, [[5, 4, 0x06]]);
  const rec = (dist) => concat([u8([1]), u32LE(dist)]);
  const r1 = rec(100000);  // 1000 m
  const r2 = rec(500000);  // 5000 m
  const r3 = rec(7000000); // 70000 m → raw 7,000,000 > uint16 max
  const defSession = buildDefinition(0, 18, [[9, 2, 0x04]]); // totalDistance UINT16
  const dataSession = concat([u8([0]), u16LE(0)]);
  return buildFitFile12({ messages: [defRecord, r1, r2, r3, defSession, dataSession] });
}

// --- checks -----------------------------------------------------------------

let checks = 0;
const pass = (name) => {
  checks += 1;
  console.log(`  ok ${checks} — ${name}`);
};

const sample = new Uint8Array(readFileSync(SAMPLE_PATH));

// 1. synthetic session: exact spliced bytes + values + dirty only on session
{
  const fileA = buildFileA();
  const fitA = parse(fileA);
  assert.equal(fitA.messages.length, 6, 'file A: 6 messages');
  const s = fitA.messages[5];
  const ret = recalcSession(fitA, 5);
  assert.equal(ret, s, 'returns the session message (same reference)');
  assert.deepEqual(
    Array.from(s.raw),
    [0, 72, 84, 0xB8, 0x0B, 0x00, 0x00, 0x40, 0x01, 0x2c, 0x01, 0x00, 0x00],
    'session raw spliced: avgHR 72, maxHR 84, totalDist 3000 (LAST odometer 30 m ×100 — T29 accumulation-aware, baseline 0; the records are odometer snapshots, not increments), maxPower 320, endLat 300 — the three records precede the session (standard FIT layout)'
  );
  assert.equal(s.dirty, true, 'session marked dirty');
  assert.ok(fitA.messages.every((m, i) => (i === 5 ? true : !m.dirty)), 'only the session is dirty');
  const byNum = (n) => s.fields.find((f) => !f.isDeveloper && f.def.number === n);
  assert.equal(byNum(16).value, 72, 'avgHeartRate value');
  assert.equal(byNum(17).value, 84, 'maxHeartRate value');
  assert.equal(byNum(9).value, 30, 'totalDistance value (30 m — last odometer, T29)');
  assert.equal(byNum(21).value, 320, 'maxPower value');
  assert.equal(byNum(38).value, 300, 'endPositionLat value');
  pass('recalcSession (synthetic): exact spliced bytes, values, records-before-scope, dirty only on session');
}

// 2. synthetic session: encode → only session range differs, CRC valid
{
  const fileA = buildFileA();
  const fitA = parse(fileA);
  recalcSession(fitA, 5);
  const s = fitA.messages[5];
  const out = encode(fitA);
  assert.equal(out.length, fileA.length, 'file size unchanged');
  const expected = new Uint8Array(fileA);
  expected.set(s.raw, s.offset);
  const crc = crc16(expected, 0, expected.length - 2);
  expected[expected.length - 2] = crc & 0xff;
  expected[expected.length - 1] = (crc >>> 8) & 0xff;
  assert.deepEqual(Array.from(out), Array.from(expected), 'only the session byte range differs; file CRC recomputed');
  const fit2 = parse(out);
  assert.deepEqual(fit2.warnings, [], 're-parses with no warnings (CRCs valid)');
  assert.equal(fit2.messages.length, fitA.messages.length);
  for (let i = 0; i < fit2.messages.length; i++) {
    if (i === 5) continue;
    assert.deepEqual(Array.from(fit2.messages[i].raw), Array.from(fitA.messages[i].raw), `message ${i} byte-identical`);
  }
  const s2 = fit2.messages[5];
  assert.equal(s2.fields.find((f) => !f.isDeveloper && f.def.number === 17).value, 84, 'maxHeartRate in re-parsed edited file');
  pass('encode (synthetic session): only session range differs, file CRC valid, re-parse clean');
}

// 3. synthetic lap: exact spliced bytes (incl. scale/offset minAltitude)
{
  const fileB = buildFileB();
  const fitB = parse(fileB);
  assert.equal(fitB.messages.length, 5, 'file B: 5 messages');
  const l = fitB.messages[4];
  const ret = recalcLap(fitB, 4);
  assert.equal(ret, l, 'returns the lap message (same reference)');
  assert.deepEqual(
    Array.from(l.raw),
    [0, 70, 90, 0xDC, 0x05, 0x00, 0x00, 0x02, 0x08, 0x14, 0x00, 0x00, 0x00],
    'lap raw spliced: avgHR 70, maxHR 90, totalDist 1500 (LAST odometer 15 m ×100 — T29 accumulation-aware, baseline 0), minAlt 2050 (0x0802, LE 02 08) for −90 at scale 5 / offset 500, endLat 20 — the two records precede the lap (standard FIT layout)'
  );
  assert.equal(l.dirty, true, 'lap marked dirty');
  assert.ok(fitB.messages.every((m, i) => (i === 4 ? true : !m.dirty)), 'only the lap is dirty');
  const byNum = (n) => l.fields.find((f) => !f.isDeveloper && f.def.number === n);
  assert.equal(byNum(15).value, 70, 'avgHeartRate value');
  assert.equal(byNum(16).value, 90, 'maxHeartRate value');
  assert.equal(byNum(9).value, 15, 'totalDistance value (15 m — last odometer, T29)');
  assert.equal(byNum(62).value, -90, 'minAltitude value (scale 5 / offset 500)');
  assert.equal(byNum(5).value, 20, 'endPositionLat value');
  pass('recalcLap (synthetic): exact spliced bytes, scale/offset minAltitude, records-before-scope, dirty only on lap');
}

// 4. synthetic lap: encode → only lap range differs, CRC valid
{
  const fileB = buildFileB();
  const fitB = parse(fileB);
  recalcLap(fitB, 4);
  const l = fitB.messages[4];
  const out = encode(fitB);
  assert.equal(out.length, fileB.length, 'file size unchanged');
  const expected = new Uint8Array(fileB);
  expected.set(l.raw, l.offset);
  const crc = crc16(expected, 0, expected.length - 2);
  expected[expected.length - 2] = crc & 0xff;
  expected[expected.length - 1] = (crc >>> 8) & 0xff;
  assert.deepEqual(Array.from(out), Array.from(expected), 'only the lap byte range differs; file CRC recomputed');
  const fit2 = parse(out);
  assert.deepEqual(fit2.warnings, [], 're-parses with no warnings (CRCs valid)');
  assert.equal(fit2.messages[4].fields.find((f) => !f.isDeveloper && f.def.number === 62).value, -90, 'minAltitude in re-parsed edited file');
  pass('encode (synthetic lap): only lap range differs, file CRC valid, re-parse clean');
}

// 5. sample: untouched recalc SUCCEEDS (T29) — accumulation-aware totals are
// device-exact; the computed-field set and the byte-diff set are asserted
// against independently derived expectations.
//
// The OLD behaviour (D-01) summed the 4,398 CUMULATIVE odometer snapshots
// (≈79,207 km → raw 7.92e9 > uint32 max → RangeError — the old "≈79.2 km"
// comment here was 1000× off, per the DEBT.md D-01 note). Now:
// totalDistance = last odometer − baseline 0 = the device-written 37730.21 m.
{
  const fit = parse(sample);
  const sIdx = fit.messages.findIndex((m) => m.kind === 'data' && m.definition && m.definition.messageType === 18);
  assert.ok(sIdx >= 0, 'sample: session data message exists');
  // Lap indices found via scan — NEVER hardcoded (4065/4554 are file-layout facts).
  const lapIdxs = fit.messages.reduce(
    (a, m, i) => (m.kind === 'data' && m.definition && m.definition.messageType === 19 ? [...a, i] : a),
    []
  );
  assert.equal(lapIdxs.length, 2, 'sample: two lap messages');
  const s = fit.messages[sIdx];

  // Snapshot for the byte-diff (independent of the aggregator).
  const before = s.fields.map((f) => ({
    r: Array.from(f.rawBytes),
    rv: f.rawValue,
    v: f.value,
  }));

  recalcSession(fit, sIdx); // T29: must NOT throw

  // (a) device-exact accumulation-aware total (baseline 0: activity start).
  const td = s.fields.find((f) => !f.isDeveloper && f.def.number === 9);
  assert.equal(td.rawValue, 3773021, 'totalDistance raw 3773021 (device-exact)');
  assert.equal(td.value, 37730.21, 'totalDistance value 37730.21 m');

  // (b) ground truth: every session field whose name-rule suffix matches a
  // record field present in the sample records — derived INDEPENDENTLY
  // (explicit mapping, no name rule, no aggregator): check 6's 16-entry set
  // (13 of which this session carries) + T29's three additions — totalDistance
  // (f9, accumulated: last − baseline 0) and avg/maxTemperature (f57/f58 ←
  // record field 13, which the records DO carry).
  const MAPPING = [
    { s: 3, name: 'startPositionLat', r: 0, reduce: 'start', scale: 1, offset: 0, size: 4 },
    { s: 4, name: 'startPositionLong', r: 1, reduce: 'start', scale: 1, offset: 0, size: 4 },
    { s: 9, name: 'totalDistance', r: 5, reduce: 'last', scale: 100, offset: 0, size: 4 },
    { s: 14, name: 'avgSpeed', r: 6, reduce: 'avg', scale: 1000, offset: 0, size: 2 },
    { s: 15, name: 'maxSpeed', r: 6, reduce: 'max', scale: 1000, offset: 0, size: 2 },
    { s: 16, name: 'avgHeartRate', r: 3, reduce: 'avg', scale: 1, offset: 0, size: 1 },
    { s: 17, name: 'maxHeartRate', r: 3, reduce: 'max', scale: 1, offset: 0, size: 1 },
    { s: 18, name: 'avgCadence', r: 4, reduce: 'avg', scale: 1, offset: 0, size: 1 },
    { s: 19, name: 'maxCadence', r: 4, reduce: 'max', scale: 1, offset: 0, size: 1 },
    { s: 57, name: 'avgTemperature', r: 13, reduce: 'avg', scale: 1, offset: 0, size: 1 },
    { s: 58, name: 'maxTemperature', r: 13, reduce: 'max', scale: 1, offset: 0, size: 1 },
    { s: 20, name: 'avgPower', r: 7, reduce: 'avg', scale: 1, offset: 0, size: 2 },
    { s: 21, name: 'maxPower', r: 7, reduce: 'max', scale: 1, offset: 0, size: 2 },
    { s: 38, name: 'endPositionLat', r: 0, reduce: 'end', scale: 1, offset: 0, size: 4 },
    { s: 39, name: 'endPositionLong', r: 1, reduce: 'end', scale: 1, offset: 0, size: 4 },
    { s: 49, name: 'avgAltitude', r: 2, reduce: 'avg', scale: 5, offset: 500, size: 2 },
    { s: 50, name: 'maxAltitude', r: 2, reduce: 'max', scale: 5, offset: 500, size: 2 },
    { s: 64, name: 'minHeartRate', r: 3, reduce: 'min', scale: 1, offset: 0, size: 1 },
    { s: 71, name: 'minAltitude', r: 2, reduce: 'min', scale: 5, offset: 500, size: 2 },
  ];
  const recs = fit.messages.filter((m) => m.kind === 'data' && m.definition && m.definition.messageType === 20);
  const reduceOf = (vals, kind) => {
    switch (kind) {
      case 'avg': return vals.reduce((a, b) => a + b, 0) / vals.length;
      case 'max': return Math.max(...vals);
      case 'min': return Math.min(...vals);
      case 'start': return vals[0];
      case 'end': return vals[vals.length - 1];
      // 'last' — the accumulated total with baseline 0: last − 0 = last.
      case 'last': return vals[vals.length - 1];
    }
  };
  const expectedRaw = new Map();
  for (const e of MAPPING) {
    const vals = [];
    for (const rec of recs) {
      const f = rec.fields.find((x) => !x.isDeveloper && x.def && x.def.number === e.r);
      if (f && typeof f.value === 'number' && Number.isFinite(f.value)) vals.push(f.value);
    }
    if (vals.length === 0) continue;
    expectedRaw.set(e.s, Math.round((reduceOf(vals, e.reduce) + e.offset) * e.scale));
  }

  const sField = (n) => s.fields.find((f) => !f.isDeveloper && f.def && f.def.number === n);
  let computed = 0;
  for (const e of MAPPING) {
    const f = sField(e.s);
    if (!f) continue; // this session's definition does not carry the field
    computed += 1;
    const raw = expectedRaw.get(e.s);
    assert.equal(f.rawValue, raw, `${e.name}: rawValue (independent recomputation)`);
    assert.deepEqual(Array.from(f.rawBytes), Array.from(beBytes(raw, e.size)), `${e.name}: spliced raw bytes (BE)`);
    assert.equal(f.value, raw / e.scale - e.offset, `${e.name}: decoded value`);
  }
  assert.equal(computed, 16, 'the 16-field computed set is present in the session');

  // (c) the BYTE-diff set — probe-derived ground truth {3,4,14,16,18,20}: the
  // other 10 computed fields recompute to the device-written values (the
  // extrema/averages already agreed; totalDistance now lands exactly on
  // 3773021). The diff equality also proves everything outside the computed
  // set is untouched.
  const changed = [];
  s.fields.forEach((f, i) => {
    if (f.isDeveloper) return;
    const b = before[i];
    const rBytes = Array.from(f.rawBytes);
    const same = rBytes.length === b.r.length && rBytes.every((v, j) => v === b.r[j]);
    if (!same || f.rawValue !== b.rv || f.value !== b.v) changed.push(f.def.number);
  });
  assert.deepEqual(changed.sort((x, y) => x - y), [3, 4, 14, 16, 18, 20], 'byte-diff set (probe-derived)');
  assert.equal(s.dirty, true, 'session marked dirty');
  for (const m of fit.messages) {
    if (m === s) continue;
    assert.ok(!m.dirty, 'no other message dirty');
  }

  // (d) lap recalcs — device-exact (bounded scope + baseline; T29).
  const fitL = parse(sample);
  const lapTD = (i) => fitL.messages[i].fields.find((f) => !f.isDeveloper && f.def.number === 9);
  recalcLap(fitL, lapIdxs[0]);
  assert.equal(lapTD(lapIdxs[0]).rawValue, 3365928, 'lap1 totalDistance 33659.28 m (last in region, baseline 0)');
  recalcLap(fitL, lapIdxs[1]);
  assert.equal(lapTD(lapIdxs[1]).rawValue, 407093, 'lap2 totalDistance 4070.93 m (scope 483, baseline 33659.28)');
  assert.equal(lapTD(lapIdxs[1]).value, 4070.93, 'lap2 totalDistance value');
  pass('sample: untouched recalc succeeds device-exact (T29); 16-field computed set + byte-diff {3,4,14,16,18,20}; lap1/lap2 device-exact');
}

// 6. sample (record distances nulled): success + independent recomputation
{
  const fitRef = parse(sample); // pristine reference
  const fitW = parse(sample);
  const sIdx = fitW.messages.findIndex((m) => m.kind === 'data' && m.definition && m.definition.messageType === 18);
  const sW = fitW.messages[sIdx];
  let nulled = 0;
  for (const m of fitW.messages) {
    if (m.kind !== 'data' || !m.definition || m.definition.messageType !== 20) continue;
    const d = m.fields.find((f) => !f.isDeveloper && f.def && f.def.number === 5);
    if (d) {
      d.value = null; // simulate: records without usable distance data
      nulled += 1;
    }
  }
  assert.ok(nulled > 0, 'some records carry distance data to null');
  recalcSession(fitW, sIdx);

  // INDEPENDENT recomputation: explicit mapping, no name rule, no aggregator.
  // (session 18 field → record 20 field, reduction, scale, offset, size)
  const MAPPING = [
    { s: 3, name: 'startPositionLat', r: 0, reduce: 'start', scale: 1, offset: 0, size: 4 },
    { s: 4, name: 'startPositionLong', r: 1, reduce: 'start', scale: 1, offset: 0, size: 4 },
    { s: 14, name: 'avgSpeed', r: 6, reduce: 'avg', scale: 1000, offset: 0, size: 2 },
    { s: 15, name: 'maxSpeed', r: 6, reduce: 'max', scale: 1000, offset: 0, size: 2 },
    { s: 16, name: 'avgHeartRate', r: 3, reduce: 'avg', scale: 1, offset: 0, size: 1 },
    { s: 17, name: 'maxHeartRate', r: 3, reduce: 'max', scale: 1, offset: 0, size: 1 },
    { s: 18, name: 'avgCadence', r: 4, reduce: 'avg', scale: 1, offset: 0, size: 1 },
    { s: 19, name: 'maxCadence', r: 4, reduce: 'max', scale: 1, offset: 0, size: 1 },
    { s: 20, name: 'avgPower', r: 7, reduce: 'avg', scale: 1, offset: 0, size: 2 },
    { s: 21, name: 'maxPower', r: 7, reduce: 'max', scale: 1, offset: 0, size: 2 },
    { s: 38, name: 'endPositionLat', r: 0, reduce: 'end', scale: 1, offset: 0, size: 4 },
    { s: 39, name: 'endPositionLong', r: 1, reduce: 'end', scale: 1, offset: 0, size: 4 },
    { s: 49, name: 'avgAltitude', r: 2, reduce: 'avg', scale: 5, offset: 500, size: 2 },
    { s: 50, name: 'maxAltitude', r: 2, reduce: 'max', scale: 5, offset: 500, size: 2 },
    { s: 64, name: 'minHeartRate', r: 3, reduce: 'min', scale: 1, offset: 0, size: 1 },
    { s: 71, name: 'minAltitude', r: 2, reduce: 'min', scale: 5, offset: 500, size: 2 },
  ];
  const recs = fitW.messages.filter((m) => m.kind === 'data' && m.definition && m.definition.messageType === 20);
  assert.ok(recs.length > 4000, 'sample: thousands of records in the session scope');
  const reduceOf = (vals, kind) => {
    switch (kind) {
      case 'avg': return vals.reduce((a, b) => a + b, 0) / vals.length;
      case 'max': return Math.max(...vals);
      case 'min': return Math.min(...vals);
      case 'start': return vals[0];
      case 'end': return vals[vals.length - 1];
    }
  };
  const expectedRaw = new Map();
  for (const e of MAPPING) {
    const vals = [];
    for (const rec of recs) {
      const f = rec.fields.find((x) => !x.isDeveloper && x.def && x.def.number === e.r);
      if (f && typeof f.value === 'number' && Number.isFinite(f.value)) vals.push(f.value);
    }
    if (vals.length === 0) continue;
    expectedRaw.set(e.s, Math.round((reduceOf(vals, e.reduce) + e.offset) * e.scale));
  }

  const sField = (n) => sW.fields.find((f) => !f.isDeveloper && f.def && f.def.number === n);
  const rField = (n) => fitRef.messages[sIdx].fields.find((f) => !f.isDeveloper && f.def && f.def.number === n);
  let recomputed = 0;
  for (const e of MAPPING) {
    const f = sField(e.s);
    if (!f) continue; // the session definition does not carry this field
    if (expectedRaw.has(e.s)) {
      recomputed += 1;
      const raw = expectedRaw.get(e.s);
      assert.deepEqual(Array.from(f.rawBytes), Array.from(beBytes(raw, e.size)), `${e.name}: spliced raw bytes (BE)`);
      assert.equal(f.rawValue, raw, `${e.name}: rawValue`);
      assert.equal(f.value, raw / e.scale - e.offset, `${e.name}: decoded value`);
    } else {
      const r0 = rField(e.s);
      if (r0) {
        assert.deepEqual(Array.from(f.rawBytes), Array.from(r0.rawBytes), `${e.name}: untouched (no usable record values)`);
        assert.equal(f.rawValue, r0.rawValue, `${e.name}: rawValue untouched`);
        assert.equal(f.value, r0.value, `${e.name}: value untouched`);
      }
    }
  }
  assert.ok(recomputed >= 12, `12+ mapped fields recomputed from 4398 records (got ${recomputed})`);

  // totalDistance (9): every record distance nulled → no finite values → untouched
  const t9 = sField(9);
  if (t9) {
    const t9ref = rField(9);
    assert.ok(t9ref, 'sample session carries totalDistance');
    assert.deepEqual(Array.from(t9.rawBytes), Array.from(t9ref.rawBytes), 'totalDistance untouched (no usable distance values)');
    assert.equal(t9.rawValue, t9ref.rawValue, 'totalDistance rawValue untouched');
    assert.equal(t9.value, t9ref.value, 'totalDistance value untouched');
  }

  // every other (non-mapped) session field must be byte-identical to pristine
  const mapped = new Set(MAPPING.map((e) => e.s));
  for (const f of sW.fields) {
    if (f.isDeveloper || mapped.has(f.def.number) || f.def.number === 9) continue;
    const r0 = rField(f.def.number);
    if (r0) {
      assert.deepEqual(Array.from(f.rawBytes), Array.from(r0.rawBytes), `session field ${f.def.number} untouched`);
      assert.equal(f.rawValue, r0.rawValue, `session field ${f.def.number} rawValue untouched`);
      assert.equal(f.value, r0.value, `session field ${f.def.number} value untouched`);
    }
  }

  // T15 ground-truth cross-check (raw values)
  const gt = (n) => sField(n).rawValue;
  assert.equal(gt(15), 12870, 'maxSpeed raw 12870 (T15 ground truth)');
  assert.equal(gt(17), 152, 'maxHeartRate 152');
  assert.equal(gt(21), 591, 'maxPower 591');
  assert.equal(gt(19), 109, 'maxCadence 109');
  assert.equal(gt(71), 10089, 'minAltitude 10089');
  assert.equal(gt(50), 10432, 'maxAltitude 10432');
  assert.equal(gt(16), 125, 'avgHeartRate 125');
  assert.equal(gt(18), 80, 'avgCadence 80');
  assert.equal(gt(20), 190, 'avgPower 190');
  assert.equal(gt(14), 8602, 'avgSpeed 8602');
  assert.equal(gt(49), 10245, 'avgAltitude 10245');
  assert.equal(gt(3), 478825323, 'startPositionLat 478825323');

  assert.equal(sW.dirty, true, 'session marked dirty');
  for (const m of fitW.messages) {
    if (m === sW) continue;
    assert.ok(!m.dirty, 'no other message dirty');
  }
  pass('sample: recalc matches the independent recomputation (T15 ground truths) and touches only recomputed fields');
}

// 7. sample: encoded output differs only in the session range; CRCs valid
{
  const fitW = parse(sample);
  const sIdx = fitW.messages.findIndex((m) => m.kind === 'data' && m.definition && m.definition.messageType === 18);
  const sW = fitW.messages[sIdx];
  for (const m of fitW.messages) {
    if (m.kind !== 'data' || !m.definition || m.definition.messageType !== 20) continue;
    const d = m.fields.find((f) => !f.isDeveloper && f.def && f.def.number === 5);
    if (d) d.value = null;
  }
  recalcSession(fitW, sIdx);
  const out = encode(fitW);
  assert.equal(out.length, sample.length, 'message lengths unchanged → same file size');
  const start = sW.offset;
  const len = sW.raw.length;
  const expected = new Uint8Array(sample);
  expected.set(sW.raw, start);
  const crc = crc16(expected, 0, expected.length - 2);
  expected[expected.length - 2] = crc & 0xff;
  expected[expected.length - 1] = (crc >>> 8) & 0xff;
  assert.deepEqual(Array.from(out), Array.from(expected), 'edited sample: only the session byte range differs; file CRC recomputed');
  const fitR = parse(out);
  const fitP = parse(sample); // pristine parse = baseline warnings
  assert.deepEqual(fitR.warnings, fitP.warnings, 're-parsed edited sample: same warnings as pristine (no new warnings; 14-byte header dataCrc + file CRC valid)');
  assert.equal(fitR.messages[sIdx].fields.find((f) => !f.isDeveloper && f.def.number === 17).value, 152, 'maxHeartRate in re-parsed edited sample');
  pass('sample: encoded output differs only in the session range; header dataCrc + file CRC valid');
}

// 8. error paths
{
  const fitE = parse(buildFileA());
  assert.throws(() => recalcSession(undefined, 0), TypeError, 'non-object fitFile → TypeError');
  assert.throws(() => recalcSession({}, 0), TypeError, 'fitFile without messages → TypeError');
  assert.throws(() => recalcSession(fitE, -1), RangeError, 'negative index → RangeError');
  assert.throws(() => recalcSession(fitE, 999), RangeError, 'index past end → RangeError');
  assert.throws(() => recalcSession(fitE, 1), TypeError, 'record message (20) to recalcSession → TypeError');
  assert.throws(() => recalcLap(fitE, 5), TypeError, 'session message (18) to recalcLap → TypeError');
  assert.throws(() => recalcSession(fitE, 0), TypeError, 'definition message → TypeError');
  pass('error paths: TypeError (fitFile, wrong message kind/type, definition) + RangeError (index)');
}

// 9. empty scope: no change, not dirty, same reference
{
  const fitE = parse(buildFileEmpty());
  const s = fitE.messages[1]; // session summary FIRST — no records precede it
  const before = {
    raw: Array.from(s.raw),
    dirty: s.dirty,
    fields: s.fields.map((f) => ({ r: Array.from(f.rawBytes), rv: f.rawValue, v: f.value })),
  };
  const ret = recalcSession(fitE, 1);
  assert.equal(ret, s, 'empty scope: returns the same reference');
  assert.deepEqual(Array.from(s.raw), before.raw, 'empty scope: raw unchanged');
  assert.equal(s.dirty, before.dirty, 'empty scope: dirty flag unchanged (not dirty)');
  assert.ok(!s.dirty, 'empty scope: session not marked dirty');
  s.fields.forEach((f, i) => {
    assert.deepEqual(Array.from(f.rawBytes), before.fields[i].r, `empty scope: field ${f.def.number} unchanged`);
    assert.equal(f.rawValue, before.fields[i].rv);
    assert.equal(f.value, before.fields[i].v);
  });
  pass('empty scope: no records precede the summary → no change, not dirty');
}

// 10. File C: multi-session bounded scope (timestamp mode) — T29
{
  const fit = parse(buildFileC());
  assert.equal(fit.messages.length, 8, 'file C: 8 messages');
  const ses1Idx = 4;
  const ses2Idx = 7;
  assert.equal(fit.messages[ses1Idx].definition.messageType, 18, 'C: session1 at index 4');
  assert.equal(fit.messages[ses2Idx].definition.messageType, 18, 'C: session2 at index 7');

  // session2 bounds at session1 → scope = records B only; session1 → records A.
  assert.equal(recordsInScopeCount(fit, ses2Idx), 2, 'C: session2 scope = records B');
  assert.equal(recordsInScopeCount(fit, ses1Idx), 2, 'C: session1 scope = records A');

  const tdOf = (i) => fit.messages[i].fields.find((f) => !f.isDeveloper && f.def.number === 9);
  recalcSession(fit, ses2Idx);
  assert.equal(tdOf(ses2Idx).rawValue, 300000, 'C: session2 totalDistance = last of B (3000 m)');
  assert.equal(tdOf(ses2Idx).value, 3000, 'C: session2 totalDistance value');
  assert.equal(tdOf(ses1Idx).rawValue, 0, 'C: session1 untouched by the session2 recalc');
  assert.notEqual(fit.messages[ses1Idx].dirty, true, 'C: session1 not dirty');

  const fit2 = parse(buildFileC());
  recalcSession(fit2, ses1Idx);
  const td1 = fit2.messages[ses1Idx].fields.find((f) => !f.isDeveloper && f.def.number === 9);
  assert.equal(td1.rawValue, 200000, 'C: session1 totalDistance = last of A (2000 m)');
  pass('File C: multi-session recalc is per-activity (bounded scope, timestamp mode)');
}

// 11. File D: records-then-laps layout — timestamp mode (T29)
{
  const fit = parse(buildFileD());
  assert.equal(fit.messages.length, 7, 'file D: 7 messages');
  const lap1Idx = 5;
  const lap2Idx = 6;
  assert.equal(fit.messages[lap1Idx].definition.messageType, 19, 'D: lap1 at index 5');
  assert.equal(fit.messages[lap2Idx].definition.messageType, 19, 'D: lap2 at index 6');

  // Message-order bounding would put lap2's scope between the two laps =
  // EMPTY; timestamp mode gives rec2+rec3 (ts in (100, 300]).
  assert.equal(recordsInScopeCount(fit, lap1Idx), 1, 'D: lap1 scope = rec1 (ts ≤ 100)');
  assert.equal(recordsInScopeCount(fit, lap2Idx), 2, 'D: lap2 scope = rec2+rec3 (ts in (100, 300])');

  const tdOf = (i) => fit.messages[i].fields.find((f) => !f.isDeveloper && f.def.number === 9);
  recalcLap(fit, lap2Idx);
  assert.equal(tdOf(lap2Idx).rawValue, 400000, 'D: lap2 total = 5000 − 1000 (baseline) = 4000 m');
  assert.equal(tdOf(lap2Idx).value, 4000, 'D: lap2 totalDistance value');
  assert.equal(tdOf(lap1Idx).rawValue, 0, 'D: lap1 untouched by the lap2 recalc');

  const fit2 = parse(buildFileD());
  recalcLap(fit2, lap1Idx);
  const td1 = fit2.messages[lap1Idx].fields.find((f) => !f.isDeveloper && f.def.number === 9);
  assert.equal(td1.rawValue, 100000, 'D: lap1 total = 1000 m (baseline {})');
  pass('File D: records-then-laps recalc via timestamp mode (message-order bounding would be empty)');
}

// 12. File O: overflow RangeError + atomicity — the old check-5 atomicity
// assertions, moved here unchanged per the T29 spec (overflow coverage must
// survive the accumulation-aware total).
{
  const fit = parse(buildFileO());
  const sIdx = fit.messages.findIndex((m) => m.kind === 'data' && m.definition && m.definition.messageType === 18);
  assert.ok(sIdx >= 0, 'file O: session data message exists');
  const s = fit.messages[sIdx];
  const before = {
    raw: Array.from(s.raw),
    dirty: s.dirty,
    fields: s.fields.map((f) => ({ r: Array.from(f.rawBytes), rv: f.rawValue, v: f.value })),
  };
  const beforeAll = fit.messages.map((m) => Array.from(m.raw));
  assert.throws(
    () => recalcSession(fit, sIdx),
    RangeError,
    'File O: accumulation-aware total 70000 m → raw 7,000,000 > uint16 max → RangeError'
  );
  assert.deepEqual(Array.from(s.raw), before.raw, 'atomic: session raw unchanged');
  assert.equal(s.dirty, before.dirty, 'atomic: dirty flag unchanged');
  s.fields.forEach((f, i) => {
    assert.deepEqual(Array.from(f.rawBytes), before.fields[i].r, `atomic: field ${f.def.number} rawBytes unchanged`);
    assert.equal(f.rawValue, before.fields[i].rv, `atomic: field ${f.def.number} rawValue unchanged`);
    assert.equal(f.value, before.fields[i].v, `atomic: field ${f.def.number} value unchanged`);
  });
  fit.messages.forEach((m, i) => {
    assert.deepEqual(Array.from(m.raw), beforeAll[i], `atomic: message ${i} unchanged`);
  });
  pass('File O: overflow RangeError + atomic (old check-5 assertions, moved unchanged)');
}

console.log(`\nAll ${checks} T16 checks passed.`);