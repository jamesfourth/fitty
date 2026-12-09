/**
 * T15 — Aggregator: prefix-rule summary recalculation.
 *
 * Verifies `recalcSummary(summaryMesg, recordMesgs)` (app/js/aggregator.js)
 * against SPEC §7:
 *   - `total_*` → sum (T29: EXCEPT accumulated sources — profile
 *     `isAccumulated` — which reduce as last − baseline), `avg_*` → mean,
 *     `max_*` → maximum, `min_*` → minimum, `start_*` → first, `end_*` →
 *     last — derived purely from profile field names (camelCase→snake_case
 *     normalisation, split at the first `_`); no per-field table. The test
 *     exercises pre-planned names AND one the test author did not pre-plan
 *     (`maxPower` from record `power`), computed by the same rule.
 *   - computation in scaled units (parser semantics: value = raw/scale −
 *     offset); write-back through the summary field's own profile
 *     scale/offset, encoded per the summary message's endianness (LE and BE).
 *   - lossless: fields with an unrecognised prefix, no matching record field,
 *     a near-miss suffix, no finite record data, dev fields, and unknown
 *     message types are left untouched. Invalid sentinels (e.g. heartRate
 *     0xFF) are skipped, not reduced.
 *   - out-of-wire-range results throw RangeError (no silent wrap); bad
 *     arguments throw TypeError.
 *   - end-to-end on the bundled sample ride (BE, 1 session, 4398 records):
 *     recomputed extrema/averages match the record data; every uncomputed
 *     field, the dev block, `msg.raw`, and the `dirty` flag are untouched.
 *
 * All synthetic messages are built in this file; the test-side encoder and
 * sentinel helpers are independent of the aggregator's internals.
 *
 * Verification: node "fit file editor/test/t15-aggregate.js" → exit 0.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { recalcSummary } from '../app/js/aggregator.js';
import { parse } from '../app/js/parser.js';
import { getFieldInfo } from '../app/js/profile.js';

const SESSION = 18;
const LAP = 19;
const RECORD = 20;

const BT = {
  ENUM: 0x00, SINT8: 0x01, UINT8: 0x02, SINT16: 0x03, UINT16: 0x04,
  SINT32: 0x05, UINT32: 0x06, FLOAT32: 0x08, FLOAT64: 0x09,
  UINT8Z: 0x0a, UINT16Z: 0x0b, UINT32Z: 0x0c,
  SINT64: 0x0e, UINT64: 0x0f, UINT64Z: 0x10,
};

let checks = 0;

function check(label) {
  checks += 1;
  console.log(`  ok ${checks} — ${label}`);
}

const bytesEq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

function sizeForBaseType(bt) {
  if (bt === BT.ENUM || bt === BT.SINT8 || bt === BT.UINT8 || bt === BT.UINT8Z) return 1;
  if (bt === BT.SINT16 || bt === BT.UINT16 || bt === BT.UINT16Z) return 2;
  if (bt === BT.SINT32 || bt === BT.UINT32 || bt === BT.UINT32Z || bt === BT.FLOAT32) return 4;
  if (bt === BT.FLOAT64 || bt === BT.SINT64 || bt === BT.UINT64 || bt === BT.UINT64Z) return 8;
  return 0; // string 0x07, byte 0x0d, unknown
}

// Parser isInvalidRawValue semantics (test-side copy).
function isSentinel(bt, raw) {
  switch (bt) {
    case BT.ENUM:
    case BT.UINT8: return raw === 0xff;
    case BT.UINT8Z:
    case BT.UINT16Z:
    case BT.UINT32Z:
    case BT.UINT64Z: return raw === 0;
    case BT.SINT8: return raw === 0x7f;
    case BT.SINT16: return raw === 0x7fff;
    case BT.UINT16: return raw === 0xffff;
    case BT.SINT32: return raw === 0x7fffffff;
    case BT.UINT32: return raw === 0xffffffff;
    case BT.FLOAT32:
    case BT.FLOAT64: return Number.isNaN(raw);
    default: return false;
  }
}

// Independent wire encoder (test-side copy of the parser/editor convention).
function encodeRaw(bt, raw, endian, size) {
  const bytes = new Uint8Array(size);
  const le = endian === 'le';
  const dv = new DataView(bytes.buffer);
  switch (bt) {
    case BT.ENUM: case BT.UINT8: case BT.UINT8Z: case BT.SINT8:
      bytes[0] = raw & 0xff; break;
    case BT.SINT16: dv.setInt16(0, raw, le); break;
    case BT.UINT16: case BT.UINT16Z: dv.setUint16(0, raw, le); break;
    case BT.SINT32: dv.setInt32(0, raw, le); break;
    case BT.UINT32: case BT.UINT32Z: dv.setUint32(0, raw, le); break;
    case BT.FLOAT32: dv.setFloat32(0, raw, le); break;
    case BT.FLOAT64: dv.setFloat64(0, raw, le); break;
    case BT.SINT64: dv.setBigInt64(0, BigInt(raw), le); break;
    case BT.UINT64: case BT.UINT64Z: dv.setBigUint64(0, BigInt(raw), le); break;
    default: throw new RangeError(`test: cannot encode base type 0x${bt.toString(16)}`);
  }
  return bytes;
}

/**
 * Build a FieldData exactly as the parser would from wire value `raw` for
 * (msgType, number): def from the profile, rawBytes = the encoded wire bytes,
 * rawValue = raw, value = null when raw is the base type's invalid sentinel,
 * otherwise raw/scale − offset (profile scale/offset).
 */
function makeField(msgType, number, raw, endian = 'le') {
  const info = getFieldInfo(msgType, number);
  assert.ok(info, `profile entry missing: msg ${msgType} field ${number}`);
  const bt = info.baseType;
  const size = sizeForBaseType(bt);
  const scale = typeof info.scale === 'number' ? info.scale : 1;
  const offset = typeof info.offset === 'number' ? info.offset : 0;
  return {
    index: 0,
    def: {
      number,
      size,
      baseType: bt,
      baseTypeRaw: bt,
      scale: typeof info.scale === 'number' ? info.scale : null,
      offset: typeof info.offset === 'number' ? info.offset : null,
      endianness: endian,
      devId: null,
    },
    rawBytes: encodeRaw(bt, raw, endian, size),
    rawValue: raw,
    value: isSentinel(bt, raw) ? null : raw / scale - offset,
  };
}

/** Build a DataMessage (SPEC §5.4 shape) with a synthetic DefinitionMessage. */
function makeMessage(msgType, fields, endian = 'le') {
  return {
    raw: new Uint8Array(0),
    offset: 0,
    localType: 0,
    compressedTimestamp: false,
    definition: {
      raw: new Uint8Array(0),
      offset: 0,
      localType: 0,
      reserved: 0,
      architecture: endian === 'le' ? 0 : 1,
      endianness: endian,
      messageType: msgType,
      numFields: fields.length,
      fields: fields.map((f) => f.def),
      developerFields: [],
      size: 0,
    },
    fields,
    dirty: false,
  };
}

function fieldByName(msg, name) {
  const t = msg.definition.messageType;
  for (const f of msg.fields) {
    if (f.isDeveloper) continue;
    const info = getFieldInfo(t, f.def.number);
    if (info && info.name === name) return f;
  }
  return null;
}

function snapshotFields(msg) {
  return msg.fields.map((f) => ({
    rawValue: f.rawValue,
    value: f.value,
    rawBytes: [...f.rawBytes],
    isDeveloper: !!f.isDeveloper,
  }));
}

// ===========================================================================
// 1. total_* over an ACCUMULATED record field (T29) — lap.totalDistance
//    (uint32, scale 100, LE) from record distance (field 5 — profile
//    `isAccumulated: true`, a cumulative odometer). The reduction is
//    (last − baseline), NOT a sum. 4 synthetic odometer snapshots.
// ===========================================================================
{
  const recs = [
    makeMessage(RECORD, [makeField(RECORD, 5, 123450)]),
    makeMessage(RECORD, [makeField(RECORD, 5, 234560)]),
    makeMessage(RECORD, [makeField(RECORD, 5, 345670)]),
    makeMessage(RECORD, [makeField(RECORD, 5, 456780)]),
  ];
  assert.equal(getFieldInfo(RECORD, 5).isAccumulated, true, 'record 5 flagged accumulated');
  const summary = makeMessage(LAP, [makeField(LAP, 9, 0)]);
  assert.equal(recalcSummary(summary, recs), summary);
  const f = fieldByName(summary, 'totalDistance');
  // baseline 0 (default): last odometer 4567.8 m → raw 456780
  assert.equal(f.rawValue, 456780);
  assert.ok(Math.abs(f.value - 4567.8) < 1e-9, `value ${f.value}`);
  assert.ok(bytesEq(f.rawBytes, encodeRaw(BT.UINT32, 456780, 'le', 4)),
    `rawBytes ${[...f.rawBytes]}`);
  check('accumulated total: lap.totalDistance = last 4567.8 m − baseline 0 → raw 456780 (LE uint32)');

  // 1a. same fixture + an explicit baseline → last − baseline
  const summaryB = makeMessage(LAP, [makeField(LAP, 9, 0)]);
  recalcSummary(summaryB, recs, { accumulatedBaselines: { 5: 1234.5 } });
  const fb = fieldByName(summaryB, 'totalDistance');
  // 4567.8 − 1234.5 = 3333.3 m → raw 333330
  assert.equal(fb.rawValue, 333330);
  assert.ok(Math.abs(fb.value - 3333.3) < 1e-9, `value ${fb.value}`);
  assert.ok(bytesEq(fb.rawBytes, encodeRaw(BT.UINT32, 333330, 'le', 4)),
    `rawBytes ${[...fb.rawBytes]}`);
  check('accumulated total with baseline {5: 1234.5}: 4567.8 − 1234.5 = 3333.3 m → raw 333330');

  // 1b. NON-accumulated totals still SUM: session.totalCycles (field 10) ←
  //     record cycles (field 18 — NOT flagged; name pair verified via the
  //     profile, no hardcoding).
  assert.equal(getFieldInfo(SESSION, 10).name, 'totalCycles');
  assert.equal(getFieldInfo(RECORD, 18).name, 'cycles');
  assert.equal(getFieldInfo(RECORD, 18).isAccumulated, undefined, 'record 18 not accumulated');
  const recsC = [
    makeMessage(RECORD, [makeField(RECORD, 18, 5)]),
    makeMessage(RECORD, [makeField(RECORD, 18, 7)]),
    makeMessage(RECORD, [makeField(RECORD, 18, 11)]),
    makeMessage(RECORD, [makeField(RECORD, 18, 13)]),
  ];
  const summaryC = makeMessage(SESSION, [makeField(SESSION, 10, 0)]);
  recalcSummary(summaryC, recsC);
  const fc = fieldByName(summaryC, 'totalCycles');
  assert.equal(fc.rawValue, 36, '5+7+11+13');
  assert.equal(fc.value, 36);
  assert.ok(bytesEq(fc.rawBytes, encodeRaw(BT.UINT32, 36, 'le', 4)),
    `rawBytes ${[...fc.rawBytes]}`);
  check('non-accumulated total still sums: session.totalCycles = 5+7+11+13 = 36');
}

// ===========================================================================
// 2. avg_* → mean — lap.avgHeartRate (uint8, scale 1) from record heartRate.
// ===========================================================================
{
  const recs = [
    makeMessage(RECORD, [makeField(RECORD, 3, 120)]),
    makeMessage(RECORD, [makeField(RECORD, 3, 140)]),
    makeMessage(RECORD, [makeField(RECORD, 3, 160)]),
  ];
  const summary = makeMessage(LAP, [makeField(LAP, 15, 0)]);
  recalcSummary(summary, recs);
  const f = fieldByName(summary, 'avgHeartRate');
  assert.equal(f.rawValue, 140);
  assert.equal(f.value, 140);
  assert.ok(bytesEq(f.rawBytes, encodeRaw(BT.UINT8, 140, 'le', 1)));
  check('avg_* mean: lap.avgHeartRate = (120+140+160)/3 = 140');
}

// ===========================================================================
// 3. max_* → maximum — lap.maxSpeed (uint16, scale 1000) from record speed.
// ===========================================================================
{
  const recs = [
    makeMessage(RECORD, [makeField(RECORD, 6, 1234)]),
    makeMessage(RECORD, [makeField(RECORD, 6, 1567)]),
    makeMessage(RECORD, [makeField(RECORD, 6, 2100)]),
    makeMessage(RECORD, [makeField(RECORD, 6, 999)]),
  ];
  const summary = makeMessage(LAP, [makeField(LAP, 14, 0)]);
  recalcSummary(summary, recs);
  const f = fieldByName(summary, 'maxSpeed');
  // values: 1.234, 1.567, 2.1, 0.999 → max 2.1 → raw = round(2.1×1000) = 2100
  assert.equal(f.rawValue, 2100);
  assert.ok(Math.abs(f.value - 2.1) < 1e-12, `value ${f.value}`);
  assert.ok(bytesEq(f.rawBytes, encodeRaw(BT.UINT16, 2100, 'le', 2)));
  check('max_* maximum: lap.maxSpeed = 2.1 m/s → raw 2100');
}

// ===========================================================================
// 4. min_* → minimum — session.minHeartRate (uint8) from record heartRate.
//    (The spec's `min_cadence` example: no min* cadence field exists in the
//    profile, so the min prefix is exercised via session.minHeartRate and
//    session.minAltitude below.)
// ===========================================================================
{
  const recs = [
    makeMessage(RECORD, [makeField(RECORD, 3, 120)]),
    makeMessage(RECORD, [makeField(RECORD, 3, 95)]),
    makeMessage(RECORD, [makeField(RECORD, 3, 160)]),
    makeMessage(RECORD, [makeField(RECORD, 3, 140)]),
  ];
  const summary = makeMessage(SESSION, [makeField(SESSION, 64, 200)]);
  recalcSummary(summary, recs);
  const f = fieldByName(summary, 'minHeartRate');
  assert.equal(f.rawValue, 95);
  assert.equal(f.value, 95);
  assert.ok(bytesEq(f.rawBytes, encodeRaw(BT.UINT8, 95, 'le', 1)));
  check('min_* minimum: session.minHeartRate = min(120, 95, 160, 140) = 95');
}

// ===========================================================================
// 5. min with non-trivial scale/offset — session.minAltitude (uint16,
//    scale 5, offset 500) from record altitude (scale 5, offset 500).
// ===========================================================================
{
  const recs = [
    makeMessage(RECORD, [makeField(RECORD, 2, 2800)]), // (2800/5)−500 = 60
    makeMessage(RECORD, [makeField(RECORD, 2, 2950)]), // 90
    makeMessage(RECORD, [makeField(RECORD, 2, 2550)]), // 10
  ];
  const summary = makeMessage(SESSION, [makeField(SESSION, 71, 0)]);
  recalcSummary(summary, recs);
  const f = fieldByName(summary, 'minAltitude');
  // min value 10 → raw = (10 + 500) × 5 = 2550
  assert.equal(f.rawValue, 2550);
  assert.equal(f.value, 10);
  assert.ok(bytesEq(f.rawBytes, encodeRaw(BT.UINT16, 2550, 'le', 2)));
  check('min with scale 5 / offset 500: session.minAltitude raw 2550 (value 10 m)');
}

// ===========================================================================
// 6. NOT pre-planned by this test: lap.maxPower (uint16, scale 1) from
//    record power — computed purely by the prefix rule.
// ===========================================================================
{
  const recs = [
    makeMessage(RECORD, [makeField(RECORD, 7, 250)]),
    makeMessage(RECORD, [makeField(RECORD, 7, 300)]),
    makeMessage(RECORD, [makeField(RECORD, 7, 275)]),
    makeMessage(RECORD, [makeField(RECORD, 7, 320)]),
    makeMessage(RECORD, [makeField(RECORD, 7, 290)]),
  ];
  const summary = makeMessage(LAP, [makeField(LAP, 20, 0)]);
  recalcSummary(summary, recs);
  const f = fieldByName(summary, 'maxPower');
  assert.equal(f.rawValue, 320);
  assert.equal(f.value, 320);
  assert.ok(bytesEq(f.rawBytes, encodeRaw(BT.UINT16, 320, 'le', 2)));
  check('unplanned name: lap.maxPower = max(250, 300, 275, 320, 290) = 320');
}

// ===========================================================================
// 7. start_* → first, end_* → last — session.startPositionLat /
//    endPositionLat (sint32, scale 1) from record positionLat.
// ===========================================================================
{
  const recs = [
    makeMessage(RECORD, [makeField(RECORD, 0, 111)]),
    makeMessage(RECORD, [makeField(RECORD, 0, 222)]),
    makeMessage(RECORD, [makeField(RECORD, 0, 333)]),
  ];
  const summary = makeMessage(SESSION, [
    makeField(SESSION, 3, 0),    // startPositionLat
    makeField(SESSION, 38, 0),   // endPositionLat
  ]);
  recalcSummary(summary, recs);
  const start = fieldByName(summary, 'startPositionLat');
  const end = fieldByName(summary, 'endPositionLat');
  assert.equal(start.rawValue, 111);
  assert.equal(end.rawValue, 333);
  assert.ok(bytesEq(start.rawBytes, encodeRaw(BT.SINT32, 111, 'le', 4)));
  assert.ok(bytesEq(end.rawBytes, encodeRaw(BT.SINT32, 333, 'le', 4)));
  check('start_* first / end_* last: positionLat 111 → 333');
}

// ===========================================================================
// 8. Left untouched (lossless rule):
//    - totalAscent: known prefix, no `ascent` record field → untouched
//    - totalFatCalories: near-miss suffix (record has `calories`, not
//      `fat_calories`) → untouched, while totalCalories IS computed
//    - event: no `_` in the name → untouched
//    - numLengths / firstLapIndex: unrecognised prefixes → untouched
//    - developer field → untouched
// ===========================================================================
{
  const devField = {
    index: 6,
    def: { number: 9, size: 2, index: 1 },
    rawBytes: new Uint8Array([1, 2]),
    rawValue: new Uint8Array([1, 2]),
    value: new Uint8Array([1, 2]),
    isDeveloper: true,
  };
  const summary = makeMessage(SESSION, [
    makeField(SESSION, 22, 7777),  // totalAscent — no record match
    makeField(SESSION, 13, 8888),  // totalFatCalories — near-miss suffix
    makeField(SESSION, 11, 0),     // totalCalories — IS computed (10+20=30)
    makeField(SESSION, 0, 5),      // event — no underscore
    makeField(SESSION, 33, 9999),  // numLengths — prefix `num`
    makeField(SESSION, 25, 42),    // firstLapIndex — prefix `first`
    devField,
  ]);
  const before = snapshotFields(summary);
  const recs = [
    makeMessage(RECORD, [makeField(RECORD, 33, 10)]),
    makeMessage(RECORD, [makeField(RECORD, 33, 20)]),
  ];
  recalcSummary(summary, recs);
  const calc = fieldByName(summary, 'totalCalories');
  assert.equal(calc.rawValue, 30, 'totalCalories should be computed');
  assert.equal(calc.value, 30);
  summary.fields.forEach((f, i) => {
    if (f.def.number === 11 || f.isDeveloper) return; // computed / dev checked below
    assert.equal(f.rawValue, before[i].rawValue, `field ${f.def.number} rawValue changed`);
    assert.equal(f.value, before[i].value, `field ${f.def.number} value changed`);
    assert.ok(bytesEq(f.rawBytes, before[i].rawBytes), `field ${f.def.number} rawBytes changed`);
  });
  assert.ok(bytesEq(devField.rawBytes, new Uint8Array([1, 2])), 'dev field rawBytes changed');
  check('untouched: totalAscent, totalFatCalories (near-miss), event, numLengths, firstLapIndex, dev field');
}

// ===========================================================================
// 9. Invalid sentinels are skipped, not reduced: heartRate 0xFF (value null)
//    contributes nothing to min or avg.
// ===========================================================================
{
  const recs = [
    makeMessage(RECORD, [makeField(RECORD, 3, 0xff)]), // invalid → value null
    makeMessage(RECORD, [makeField(RECORD, 3, 150)]),
    makeMessage(RECORD, [makeField(RECORD, 3, 0xff)]), // invalid → value null
    makeMessage(RECORD, [makeField(RECORD, 3, 170)]),
  ];
  const minMsg = makeMessage(SESSION, [makeField(SESSION, 64, 0)]);
  const avgMsg = makeMessage(LAP, [makeField(LAP, 15, 0)]);
  recalcSummary(minMsg, recs);
  recalcSummary(avgMsg, recs);
  const minF = fieldByName(minMsg, 'minHeartRate');
  const avgF = fieldByName(avgMsg, 'avgHeartRate');
  assert.equal(minF.rawValue, 150, 'min must skip 0xFF sentinels');
  assert.equal(avgF.rawValue, 160, 'avg must skip 0xFF sentinels: (150+170)/2');
  check('sentinels skipped: 0xFF heartRate excluded from min (150) and avg (160)');
}

// ===========================================================================
// 10. Empty record list → no-op; record field present in only some records →
//     reduction over the records that have it.
// ===========================================================================
{
  const summary = makeMessage(LAP, [makeField(LAP, 16, 99)]);
  const before = snapshotFields(summary);
  assert.equal(recalcSummary(summary, []), summary);
  summary.fields.forEach((f, i) => {
    assert.equal(f.rawValue, before[i].rawValue);
    assert.equal(f.value, before[i].value);
    assert.ok(bytesEq(f.rawBytes, before[i].rawBytes));
  });
  const partial = makeMessage(LAP, [makeField(LAP, 16, 0)]);
  const recs = [
    makeMessage(RECORD, [makeField(RECORD, 3, 200)]),
    makeMessage(RECORD, [makeField(RECORD, 5, 100)]), // no heartRate field
  ];
  recalcSummary(partial, recs);
  assert.equal(fieldByName(partial, 'maxHeartRate').rawValue, 200);
  check('empty records → untouched; field in 1 of 2 records → max 200');
}

// ===========================================================================
// 11. Big-endian write-back: summary definition endianness 'be' encodes
//     uint16 raw 2100 as [0x08, 0x34], not [0x34, 0x08].
// ===========================================================================
{
  const summary = makeMessage(LAP, [makeField(LAP, 14, 0, 'be')], 'be');
  const recs = [
    makeMessage(RECORD, [makeField(RECORD, 6, 1234)]),
    makeMessage(RECORD, [makeField(RECORD, 6, 1567)]),
    makeMessage(RECORD, [makeField(RECORD, 6, 2100)]),
  ];
  recalcSummary(summary, recs);
  const f = fieldByName(summary, 'maxSpeed');
  assert.equal(f.rawValue, 2100);
  assert.deepEqual([...f.rawBytes], [0x08, 0x34], 'BE uint16 bytes');
  check('BE write-back: maxSpeed raw 2100 → bytes [0x08, 0x34]');
}

// ===========================================================================
// 12. Rounding: an average that lands on x.5 in raw units rounds to nearest.
//     speed 1234 + 1235 → mean value 1.2345 → raw = round(1234.5) = 1235.
// ===========================================================================
{
  const summary = makeMessage(LAP, [makeField(LAP, 13, 0)]);
  const recs = [
    makeMessage(RECORD, [makeField(RECORD, 6, 1234)]),
    makeMessage(RECORD, [makeField(RECORD, 6, 1235)]),
  ];
  recalcSummary(summary, recs);
  const f = fieldByName(summary, 'avgSpeed');
  assert.equal(f.rawValue, 1235);
  assert.ok(Math.abs(f.value - 1.235) < 1e-12, `value ${f.value}`);
  check('rounding: avg speed raw round(1234.5) = 1235');
}

// ===========================================================================
// 13. Overflow: 40000 + 40000 = 80000 does not fit lap.totalCalories
//     (uint16, max 65535) → RangeError, no silent wrap.
// ===========================================================================
{
  const summary = makeMessage(LAP, [makeField(LAP, 11, 0)]);
  const recs = [
    makeMessage(RECORD, [makeField(RECORD, 33, 40000)]),
    makeMessage(RECORD, [makeField(RECORD, 33, 40000)]),
  ];
  assert.throws(() => recalcSummary(summary, recs), RangeError);
  check('overflow: totalCalories 80000 > uint16 max → RangeError');
}

// ===========================================================================
// 14. Bad arguments throw TypeError; unknown message types (not in the
//     profile) are a silent no-op (no name → no computation).
// ===========================================================================
{
  assert.throws(() => recalcSummary(null, []), TypeError);
  assert.throws(() => recalcSummary({ fields: [] }, 'not-an-array'), TypeError);
  const unknown = makeMessage(12345, [makeField(LAP, 17, 99)]);
  const before = snapshotFields(unknown);
  const recs = [makeMessage(12345, [makeField(RECORD, 3, 100)])];
  assert.equal(recalcSummary(unknown, recs), unknown);
  unknown.fields.forEach((f, i) => {
    assert.equal(f.rawValue, before[i].rawValue);
    assert.equal(f.value, before[i].value);
    assert.ok(bytesEq(f.rawBytes, before[i].rawBytes));
  });
  check('TypeError on bad args; unknown message type → untouched no-op');
}

// ===========================================================================
// 15. End-to-end on the bundled sample ride (14-byte header, BE, 1 session,
//     4398 records).
//     (a) T29: the accumulation-aware total SUCCEEDS on the untouched sample
//     — the old behaviour summed 4,398 CUMULATIVE odometer snapshots (≈79,207 km
//     → raw 7.92e9 > uint32 max 4294967295 → RangeError, the D-01 defect).
//     Now: last odometer − baseline 0 = the device-written 37730.21 m →
//     raw 3773021.
//     (b) With that one field removed from the in-memory session, the
//     remaining recomputed extrema/averages match the record data and every
//     uncomputed field, the dev block, msg.raw, and the dirty flag are
//     untouched (marking dirty / splicing raw is the editor's job, T16).
// ===========================================================================
{
  const load = () => {
    const bytes = new Uint8Array(readFileSync('sample-ride.fit'));
    const fit = parse(bytes);
    const ses = fit.messages.find(
      (m) => m.definition && m.definition.messageType === SESSION && Array.isArray(m.fields)
    );
    const recs = fit.messages.filter(
      (m) => m.definition && m.definition.messageType === RECORD && Array.isArray(m.fields)
    );
    assert.ok(ses, 'sample file has a session (18) message');
    assert.ok(recs.length > 1000, `expected many records, got ${recs.length}`);
    assert.equal(ses.definition.endianness, 'be');
    return { ses, recs };
  };

  // (a) T29: accumulation-aware total — last odometer − baseline 0 =
  // 37730.21 m → raw 3773021 (the old cumulative-sum RangeError is gone).
  {
    const { ses, recs } = load();
    recalcSummary(ses, recs); // must NOT throw
    const td = fieldByName(ses, 'totalDistance');
    assert.equal(td.rawValue, 3773021);
    assert.ok(Math.abs(td.value - 37730.21) < 1e-9, `value ${td.value}`);
    check('sample file: totalDistance = last odometer 37730.21 m → raw 3773021 (accumulation-aware)');
  }

  // (b) the remaining 13 computed fields + the lossless invariants.
  {
    const { ses, recs } = load();
    const td = ses.fields.findIndex((x) => !x.isDeveloper && x.def.number === 9);
    assert.ok(td >= 0, 'session carries the totalDistance field');
    ses.fields.splice(td, 1); // in-memory only; the file stays untouched

    const rawBefore = [...ses.raw];
    const snap = snapshotFields(ses);

    // Finite scaled values per record field number (independent of aggregator).
    const fin = (num) =>
      recs.flatMap((r) =>
        r.fields
          .filter(
            (f) =>
              !f.isDeveloper &&
              f.def.number === num &&
              typeof f.value === 'number' &&
              Number.isFinite(f.value)
          )
          .map((f) => f.value)
      );

    const hr = fin(3);
    const speed = fin(6);
    const cad = fin(4);
    const pow = fin(7);
    const alt = fin(2);
    const lat = fin(0);
    const lon = fin(1);

    recalcSummary(ses, recs);
    const f = (name) => fieldByName(ses, name);

    // Extrema — asserted both as the independently computed record extremum
    // and as an absolute anchor (the device's stored values agree too).
    assert.equal(f('maxHeartRate').rawValue, Math.max(...hr));
    assert.equal(f('maxHeartRate').rawValue, 152);
    assert.equal(f('maxSpeed').rawValue, Math.round(Math.max(...speed) * 1000));
    assert.equal(f('maxSpeed').rawValue, 12870);
    assert.equal(f('maxPower').rawValue, Math.max(...pow));
    assert.equal(f('maxPower').rawValue, 591);
    assert.equal(f('maxCadence').rawValue, Math.max(...cad));
    assert.equal(f('maxCadence').rawValue, 109);
    assert.equal(f('minAltitude').rawValue, Math.round((Math.min(...alt) + 500) * 5));
    assert.equal(f('minAltitude').rawValue, 10089);
    assert.equal(f('maxAltitude').rawValue, Math.round((Math.max(...alt) + 500) * 5));
    assert.equal(f('maxAltitude').rawValue, 10432);

    // Averages — raw = round((mean + offset) × scale), with absolute anchors.
    assert.equal(f('avgHeartRate').rawValue, Math.round(hr.reduce((a, b) => a + b, 0) / hr.length));
    assert.equal(f('avgHeartRate').rawValue, 125);
    assert.equal(f('avgCadence').rawValue, Math.round(cad.reduce((a, b) => a + b, 0) / cad.length));
    assert.equal(f('avgCadence').rawValue, 80);
    assert.equal(f('avgPower').rawValue, Math.round(pow.reduce((a, b) => a + b, 0) / pow.length));
    assert.equal(f('avgPower').rawValue, 190);
    assert.equal(f('avgSpeed').rawValue, Math.round((speed.reduce((a, b) => a + b, 0) / speed.length) * 1000));
    assert.equal(f('avgSpeed').rawValue, 8602);
    assert.equal(f('avgAltitude').rawValue, Math.round(((alt.reduce((a, b) => a + b, 0) / alt.length) + 500) * 5));
    assert.equal(f('avgAltitude').rawValue, 10245);

    // start_* — first record values, encoded BE (sint32).
    assert.equal(f('startPositionLat').rawValue, lat[0]);
    assert.equal(f('startPositionLat').rawValue, 478825323);
    assert.equal(f('startPositionLong').rawValue, lon[0]);
    assert.ok(bytesEq(f('maxSpeed').rawBytes, encodeRaw(BT.UINT16, 12870, 'be', 2)), 'BE uint16 bytes');
    assert.ok(bytesEq(f('startPositionLat').rawBytes, encodeRaw(BT.SINT32, lat[0], 'be', 4)), 'BE sint32 bytes');

    // Lossless: everything outside the computed field set (incl. the dev
    // block, timestamps, event fields) is byte-identical; msg.raw and dirty
    // are untouched. (avg/maxTemperature ARE computed — the records carry
    // field 13 — but they recompute to the device values 5/22, so they land
    // in the byte-identical set anyway.)
    const computed = new Set([3, 4, 14, 15, 16, 17, 18, 19, 20, 21, 49, 50, 71]);
    ses.fields.forEach((fl, i) => {
      if (fl.isDeveloper || computed.has(fl.def.number)) return;
      assert.equal(fl.rawValue, snap[i].rawValue, `field ${fl.def.number} rawValue changed`);
      assert.equal(fl.value, snap[i].value, `field ${fl.def.number} value changed`);
      assert.ok(bytesEq(fl.rawBytes, snap[i].rawBytes), `field ${fl.def.number} rawBytes changed`);
    });
    assert.ok(bytesEq(ses.raw, rawBefore), 'msg.raw changed');
    assert.equal(ses.dirty, false, 'dirty was set (that is the editor\'s job, T16)');
    check(`sample file: ${recs.length} records → 13 session fields recomputed, all else untouched`);
  }
}
console.log(`t15-aggregate: ${checks} checks passed`);