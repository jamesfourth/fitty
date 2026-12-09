/**
 * T19 — Web UI: editing (pure helpers).
 *
 * Verifies the PURE, Node-testable editing layer of ui.js (the DOM wiring in
 * init() is exercised headlessly by probes/tmp-t19-demo.mjs, same pattern as T18):
 *
 *   1. `messageCursor(total, current, dir)`: clamp/step incl. degenerate
 *      totals, out-of-range cursors, and non-±1 dirs.
 *   2. `fieldEditability(msg, field)`: every branch — developer, size 0,
 *      compressed-timestamp 253, no endianness, byte/unknown base (raw only),
 *      string (0x07) → kind 'string', every other writable base → 'number' —
 *      on the sample plus synthetic field objects.
 *   3. `buildEditableRows`: sample record #1 (9 rows, all editable, heartRate
 *      prefilled "69"), the dev-carrying record (3 dev rows non-editable with
 *      reasons), and a synthetic file (unknown type, unknown base, uint8z
 *      invalid sentinel → '', string field, dev field with resolvable vendor);
 *      TypeError paths; input non-mutation.
 *   4. `trySetField`: ok path (dirty mark + model value), empty/non-number/
 *      non-integer/out-of-range/bad msgIndex/bad fieldNumber/developer-field
 *      errors (setField messages pass through), and string-kind handling.
 *   5. `tryDeleteField`: ok path (value → null, raw FF for uint8, dirty),
 *      error paths.
 *   6. `tryRecalc`: sample session → T29 SUCCESS (ok:true, device-exact
 *      totalDistance 37730.21 m — the old D-01 overflow RangeError is gone);
 *      non-summary → "only session and lap"; message not in file; null
 *      fitFile; synthetic File A (session) and File B (lap) success with the
 *      T29 accumulation-aware ground-truth values (30 / 15 m).
 *   7. `typeHasDirty`: false before, true after an edit, false for other
 *      types and malformed fitFiles.
 *
 * Convention (EXECUTION.md): stdlib node:assert/strict only, no frameworks,
 * exit non-zero on any failure.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from '../app/js/parser.js';
import { crc16 } from '../app/js/crc16.js';
import {
  fieldEditability, buildEditableRows, messageCursor,
  trySetField, tryDeleteField, tryRecalc, typeHasDirty,
} from '../app/js/ui.js';

const SAMPLE_PATH = new URL('../sample-ride.fit', import.meta.url);

// --- test-local byte helpers (same pattern as t12/t16) ----------------------
const u8 = (arr) => Uint8Array.from(arr);
function u16LE(v) { return u8([v & 0xff, (v >>> 8) & 0xff]); }
function u32LE(v) { return u8([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]); }
function s32LE(v) { return u32LE(v < 0 ? (v + 0x100000000) >>> 0 : v); }
function concat(arrs) {
  const total = arrs.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const a of arrs) { out.set(a, p); p += a.length; }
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
  h12[4] = data.length & 0xff;
  h12[5] = (data.length >>> 8) & 0xff;
  h12[6] = (data.length >>> 16) & 0xff;
  h12[7] = (data.length >>> 24) & 0xff;
  h12[8] = 0x2e; h12[9] = 0x46; h12[10] = 0x49; h12[11] = 0x54;
  const fileCrc = crc16(concat([h12, data]), 0, h12.length + data.length);
  return concat([h12, data, u16LE(fileCrc)]);
}
/** Definition message: 0x40|localType (|0x20 when a dev block follows), reserved 0, arch 0 (LE), u16LE type, numFields, 3 bytes per field, optional dev block. */
function buildDefinition(localType, messageType, fields, devFields = []) {
  const parts = [u8([0x40 | localType | (devFields.length ? 0x20 : 0), 0x00, 0x00]), u16LE(messageType), u8([fields.length])];
  for (const [num, size, base] of fields) parts.push(u8([num, size, base]));
  if (devFields.length > 0) {
    parts.push(u8([devFields.length]));
    for (const [num, size, index] of devFields) parts.push(u8([num, size, index]));
  }
  return concat(parts);
}

// --- fixtures ----------------------------------------------------------------

/**
 * Synthetic inspector file: lt0 = UNKNOWN message 0x0200 with a uint8, an
 * unknown-base (0x11), a uint8z (value 0 → invalid sentinel → null), a 4-byte
 * string ("ZBC"), and a developer block (1 dev field, number 0, index 1);
 * lt1 = developerDataId (207) declaring vendor 0x1042 @ index 1;
 * lt2 = fieldDescription (206) index 1 / field 0 with units "bar".
 */
function buildFileSynthetic() {
  const def0 = buildDefinition(0, 0x0200, [
    [0, 1, 0x02], // uint8
    [1, 2, 0x11], // unknown base
    [2, 1, 0x0a], // uint8z
    [4, 4, 0x07], // string
  ], [[0, 2, 1]]);
  const def1 = buildDefinition(1, 207, [[0, 2, 0x0d], [3, 1, 0x02]]);
  const def2 = buildDefinition(2, 206, [[0, 1, 0x02], [1, 1, 0x02], [8, 4, 0x07]]);
  const data207 = u8([1, 0x42, 0x10, 0x01]);
  const data206 = u8([2, 0x01, 0x00, 0x62, 0x61, 0x72, 0x00]);
  const data0 = u8([0, 0x07, 0xaa, 0xbb, 0x00, 0x5a, 0x42, 0x43, 0x00, 0x01, 0x02]);
  return buildFitFile12({ messages: [def0, def1, def2, data207, data206, data0] });
}

/**
 * File A (T16): three records lt1 {3,7,5,0} (hr 72/84/60, power 200/320/150,
 * distance 1000/2000/3000 raw = 10/20/30 m, lat 100/200/300), then a
 * session(18) lt0 {16,17,9,21,38} as the last message (index 5).
 */
function buildFileA() {
  const defRecord = buildDefinition(1, 20, [
    [3, 1, 0x02], [7, 2, 0x04], [5, 4, 0x06], [0, 4, 0x05],
  ]);
  const rec = (hr, power, dist, lat) => concat([u8([1]), u8([hr]), u16LE(power), u32LE(dist), s32LE(lat)]);
  const defSession = buildDefinition(0, 18, [
    [16, 1, 0x02], [17, 1, 0x02], [9, 4, 0x06], [21, 2, 0x04], [38, 4, 0x05],
  ]);
  const dataSession = concat([u8([0, 0, 0]), u32LE(0), u16LE(0), s32LE(0)]);
  return buildFitFile12({ messages: [defRecord, rec(72, 200, 1000, 100), rec(84, 320, 2000, 200), rec(60, 150, 3000, 300), defSession, dataSession] });
}

/**
 * File B (T16): two records lt1 {3,2,5,0} (hr 50/90, altitude raw 2500/2050,
 * distance 500/1500 raw = 5/15 m, lat 10/20), then a lap(19) lt0
 * {15,16,9,62,5} as the last message (index 4).
 */
function buildFileB() {
  const defRecord = buildDefinition(1, 20, [
    [3, 1, 0x02], [2, 2, 0x04], [5, 4, 0x06], [0, 4, 0x05],
  ]);
  const rec = (hr, alt, dist, lat) => concat([u8([1]), u8([hr]), u16LE(alt), u32LE(dist), s32LE(lat)]);
  const defLap = buildDefinition(0, 19, [
    [15, 1, 0x02], [16, 1, 0x02], [9, 4, 0x06], [62, 2, 0x04], [5, 4, 0x05],
  ]);
  const dataLap = concat([u8([0, 0, 0]), u32LE(0), u16LE(0), s32LE(0)]);
  return buildFitFile12({ messages: [defRecord, rec(50, 2500, 500, 10), rec(90, 2050, 1500, 20), defLap, dataLap] });
}

/**
 * Dev-only file: one message (type 20) with a single regular field (num 3,
 * uint8) and a developer-block field (num 99, uint8, index 0). 99 does not
 * collide with any regular number, so `setField`/`deleteField` must reject it
 * ("developer-block fields are not editable"). The sample's dev numbers
 * (0/1/2) all collide with regular fields, so the dev-rejection path cannot
 * be exercised against the sample.
 */
function buildFileDevOnly() {
  const def = buildDefinition(0, 20, [[3, 1, 0x02]], [[99, 1, 0]]);
  const data = u8([0, 0x45, 0x06]);
  return buildFitFile12({ messages: [def, data] });
}

let checks = 0;
function pass(name) {
  checks++;
  console.log(`  ok ${checks} — ${name}`);
}
const fieldOf = (msg, num) => msg.fields.find((f) => f && f.def && f.def.number === num && !f.isDeveloper);
const sample = () => parse(new Uint8Array(readFileSync(SAMPLE_PATH)));

// =============================================================================
console.log('T19 — Web UI: editing (pure helpers)');

// --- (1) messageCursor --------------------------------------------------------
{
  assert.deepEqual(messageCursor(0, 0, 1), { index: 0, canPrev: false, canNext: false }, 'total 0 → degenerate');
  assert.deepEqual(messageCursor(-3, 5, 0), { index: 0, canPrev: false, canNext: false }, 'negative total → degenerate');
  assert.deepEqual(messageCursor(1.5, 0, 1), { index: 0, canPrev: false, canNext: false }, 'non-integer total → degenerate');
  assert.deepEqual(messageCursor(10, 0, -1), { index: 0, canPrev: false, canNext: true }, 'at start, ◀ clamps');
  assert.deepEqual(messageCursor(10, 9, 1), { index: 9, canPrev: true, canNext: false }, 'at end, ▶ clamps');
  assert.deepEqual(messageCursor(10, 4, -1), { index: 3, canPrev: true, canNext: true }, 'step −1 mid-range');
  assert.deepEqual(messageCursor(10, 4, 1), { index: 5, canPrev: true, canNext: true }, 'step +1 mid-range');
  assert.deepEqual(messageCursor(10, 100, 0), { index: 9, canPrev: true, canNext: false }, 'cursor clamped to total−1');
  assert.deepEqual(messageCursor(10, -7, 1), { index: 1, canPrev: true, canNext: true }, 'negative cursor clamped to 0 then +1');
  assert.deepEqual(messageCursor(10, 3, 0), { index: 3, canPrev: true, canNext: true }, 'dir 0 → no move');
  assert.deepEqual(messageCursor(10, 3, 2), { index: 3, canPrev: true, canNext: true }, 'dir ±2 → treated as no move');
  assert.deepEqual(messageCursor(10, 'x', 1), { index: 1, canPrev: true, canNext: true }, 'non-integer current → 0 then +1');
  assert.deepEqual(messageCursor(1, 0, 0), { index: 0, canPrev: false, canNext: false }, 'single message: neither button possible');
  pass('messageCursor: clamps, steps, degenerate totals, invalid dirs');
}

// --- (2) fieldEditability: branch matrix --------------------------------------
{
  const num = (bt, num = 5, extra = {}) => ({ def: { number: num, size: 2, baseType: bt, endianness: 'le', ...extra } });
  const plain = { compressedTimestamp: false };

  assert.deepEqual(fieldEditability(plain, { isDeveloper: true, def: num(0x02) }),
    { editable: false, reason: 'developer data is read-only (raw only)', kind: 'none' }, 'developer field');
  assert.deepEqual(fieldEditability(plain, num(0x02, 5, { size: 0 })),
    { editable: false, reason: 'variable-length (size 0) field', kind: 'none' }, 'size 0 (variable-length)');
  assert.deepEqual(fieldEditability({ compressedTimestamp: true }, num(0x02, 253)),
    { editable: false, reason: 'compressed-timestamp field 253 stores a relative offset, not a full value', kind: 'none' }, 'compressed-timestamp 253');
  assert.equal(fieldEditability(plain, num(0x02, 253)).editable, true, 'NON-compressed 253 stays editable');
  assert.deepEqual(fieldEditability(plain, num(0x02, 5, { endianness: 'x' })),
    { editable: false, reason: 'no usable endianness', kind: 'none' }, 'no usable endianness');
  assert.deepEqual(fieldEditability(plain, num(0x0d)),
    { editable: false, reason: 'byte (0x0d) field is raw-only', kind: 'none' }, 'byte (0x0d) raw-only');
  for (const bt of [0x11, 0x12, 0xff]) {
    assert.deepEqual(fieldEditability(plain, num(bt)),
      { editable: false, reason: 'unknown base type is raw-only', kind: 'none' }, `unknown base 0x${bt.toString(16)} raw-only`);
  }
  assert.deepEqual(fieldEditability(plain, num(0x07)),
    { editable: true, reason: null, kind: 'string' }, 'string (0x07) → kind string');
  for (const bt of [0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0e, 0x0f, 0x10]) {
    assert.deepEqual(fieldEditability(plain, num(bt)),
      { editable: true, reason: null, kind: 'number' }, `writable base 0x${bt.toString(16)} → kind number`);
  }
  assert.deepEqual(fieldEditability(null, null),
    { editable: false, reason: 'field has no definition', kind: 'none' }, 'missing def');
  pass('fieldEditability: every branch (dev, size 0, compressed 253, endianness, byte/unknown, string, 15 writable bases)');
}

// --- (3) sample: fieldEditability + buildEditableRows -------------------------
{
  const fit = sample();
  const recIdx = fit.messages.findIndex((m) => m && m.kind === 'data' && m.definition && m.definition.messageType === 20);
  assert.equal(recIdx, 35, 'ground truth: first record at global index 35');
  const rec = fit.messages[recIdx];
  assert.equal(rec.compressedTimestamp, false, 'sample is not compressed-timestamp');
  assert.deepEqual(rec.fields.map((f) => f.def.number), [253, 9, 2, 6, 0, 1, 5, 3, 7], 'ground truth: record #1 field order');
  assert.equal(fieldEditability(rec, fieldOf(rec, 3)).kind, 'number', 'sample heartRate editable (endianness be, uint8)');
  assert.equal(fieldEditability(rec, fieldOf(rec, 253)).editable, true, 'sample timestamp (plain uint32) editable');

  const rows = buildEditableRows(rec, fit);
  assert.equal(rows.length, 9, 'record #1: 9 rows');
  assert.deepEqual(rows.map((r) => r.fieldNumber), [253, 9, 2, 6, 0, 1, 5, 3, 7], 'fieldNumbers in wire order');
  assert.ok(rows.every((r) => r.editable && r.reason === null && r.inputKind === 'number'), 'record #1: all 9 fields editable numbers');
  const hr = rows.find((r) => r.fieldNumber === 3);
  assert.equal(hr.name, 'heartRate', 'heartRate row name');
  assert.equal(hr.inputValue, '69', 'ground truth: heartRate prefilled "69"');
  assert.equal(hr.unit, 'bpm', 'heartRate unit');

  const recDev = fit.messages.find((m) => m && m.kind === 'data' && m.definition && m.definition.messageType === 20 && m.fields.some((f) => f.isDeveloper));
  const devRows = buildEditableRows(recDev, fit);
  assert.equal(devRows.length, 13, 'dev-carrying record: 13 rows (10 regular + 3 dev)');
  assert.ok(devRows.slice(10).every((r) => !r.editable && r.inputKind === null && r.inputValue === null && typeof r.reason === 'string'), 'dev rows: non-editable, no input, reason present');
  pass('sample: fieldEditability + buildEditableRows (record #1 all editable; dev rows not)');
}

// --- (4) synthetic: buildEditableRows branches + error paths -------------------
{
  const fit = parse(buildFileSynthetic());
  const msg = fit.messages.find((m) => m.kind === 'data' && m.definition && m.definition.messageType === 0x0200);
  const rows = buildEditableRows(msg, fit);
  assert.equal(rows.length, 5, 'synthetic: 5 rows (4 regular + 1 dev)');
  assert.deepEqual(rows.map((r) => r.fieldNumber), [0, 1, 2, 4, 0], 'fieldNumbers incl. dev-block number');
  assert.equal(rows[0].inputValue, '7', 'uint8 field prefilled "7"');
  assert.equal(rows[1].editable, false, 'unknown-base field not editable');
  assert.match(rows[1].reason, /unknown base type/, 'unknown-base reason');
  assert.equal(rows[2].editable, true, 'uint8z field editable (its sentinel is a valid empty)');
  assert.equal(rows[2].inputValue, '', 'uint8z invalid sentinel (value null) → empty input');
  assert.equal(rows[3].inputKind, 'string', 'string field kind');
  assert.equal(rows[3].inputValue, 'ZBC', 'string prefilled with its value');
  assert.equal(rows[4].editable, false, 'dev row not editable');
  assert.ok(rows[4].name.startsWith('vendor:0x1042'), 'dev vendor resolved from 207');
  assert.equal(rows[4].unit, 'bar', 'dev unit resolved from 206');

  // 206 message: its string field 8 carries "bar".
  const msg206 = fit.messages.find((m) => m.kind === 'data' && m.definition && m.definition.messageType === 206);
  const r206 = buildEditableRows(msg206, fit).find((r) => r.fieldNumber === 8);
  assert.equal(r206.inputValue, 'bar', '206 units string prefilled "bar"');

  // Error paths + non-mutation.
  assert.throws(() => buildEditableRows(undefined), TypeError, 'undefined → TypeError');
  assert.throws(() => buildEditableRows({}), TypeError, 'no fields array → TypeError');
  assert.ok(!('editable' in rec0(fit)), 'buildEditableRows does not mutate the message');
  function rec0(f) { return f.messages.find((m) => m.kind === 'data' && m.definition && m.definition.messageType === 0x0200); }
  pass('synthetic: string/uint8z/unknown-base/dev rows + 206 string + TypeError paths');
}

// --- (5) trySetField: ok + error pass-through (sample) -------------------------
{
  const fit = sample();
  const recIdx = 35; // ground truth (checked above)
  const rec = fit.messages[recIdx];

  assert.deepEqual(trySetField(fit, recIdx, 3, 'number', '70'), { ok: true }, 'ok: heartRate → 70');
  assert.equal(fieldOf(rec, 3).value, 70, 'model value updated');
  assert.equal(rec.dirty, true, 'message marked dirty');
  assert.equal(typeHasDirty(fit, 20), true, 'typeHasDirty(20) true after edit');
  assert.equal(typeHasDirty(fit, 23), false, 'typeHasDirty(23) still false');

  const r1 = trySetField(fit, recIdx, 3, 'number', '   ');
  assert.equal(r1.ok, false, 'empty/blank text → not ok');
  assert.match(r1.error, /enter a value first/, 'blank-text error');
  const r2 = trySetField(fit, recIdx, 3, 'number', 'abc');
  assert.equal(r2.ok, false, 'non-number → not ok');
  assert.match(r2.error, /not a number/, 'non-number error');
  const r3 = trySetField(fit, recIdx, 3, 'number', '3.5');
  assert.equal(r3.ok, false, 'non-integer on an integer base → not ok');
  assert.match(r3.error, /integer wire value/, 'setField integer error passes through');
  const r4 = trySetField(fit, recIdx, 3, 'number', '300');
  assert.equal(r4.ok, false, 'out of uint8 range → not ok');
  assert.match(r4.error, /out of range for base 0x02 \[0, 255\]/, 'setField range error passes through');
  const r5 = trySetField(fit, 99999, 3, 'number', '70');
  assert.equal(r5.ok, false, 'bad msgIndex → not ok');
  assert.match(r5.error, /msgIndex 99999 is out of range/, 'msgIndex error passes through');
  const r6 = trySetField(fit, recIdx, 99, 'number', '70');
  assert.equal(r6.ok, false, 'absent field → not ok');
  assert.match(r6.error, /field 99 not found/, 'absent-field error passes through');
  // dev-block-only path: a field number that exists ONLY in the dev block is
  // rejected. The sample's dev numbers (0/1/2) all collide with regular
  // fields, so setField would (correctly) edit the matching regular field —
  // use the synthetic dev-only file instead.
  const devFit = parse(buildFileDevOnly());
  const devMsg = devFit.messages.find((m) => m.kind === 'data');
  const r7 = trySetField(devFit, devFit.messages.indexOf(devMsg), 99, 'number', '70');
  assert.equal(r7.ok, false, 'developer field via trySetField → not ok');
  assert.match(r7.error, /developer-block fields are not editable/, 'setField dev error passes through');
  // A failed attempt changed nothing.
  assert.equal(fieldOf(rec, 3).value, 70, 'failed attempts left the value untouched');
  assert.equal(fit.messages.filter((m) => m && m.dirty).length, 1, 'exactly one dirty message (the edited record)');
  pass('trySetField: ok + 7 error pass-throughs (blank, non-number, non-integer, range, msgIndex, absent field, dev)');
}

// --- (6) trySetField: string kind (synthetic 206 field 8) ----------------------
{
  const fit = parse(buildFileSynthetic());
  const msg206 = fit.messages.find((m) => m.kind === 'data' && m.definition && m.definition.messageType === 206);
  const idx = fit.messages.indexOf(msg206);
  const bad = trySetField(fit, idx, 8, 'string', 'abcdefghi');
  assert.equal(bad.ok, false, 'over-long string → not ok');
  assert.match(bad.error, /string/, 'setField string-length error passes through');
  assert.equal(fieldOf(msg206, 8).value, 'bar', 'value unchanged after the failed write');
  assert.deepEqual(trySetField(fit, idx, 8, 'string', 'zz'), { ok: true }, 'string write ok');
  assert.equal(fieldOf(msg206, 8).value, 'zz', 'string value updated');
  assert.equal(msg206.dirty, true, '206 message marked dirty');
  assert.equal(typeof trySetField(fit, idx, 8, 'string', 42).ok, 'boolean', 'non-string text handled without throwing');
  pass('trySetField string kind: over-length error pass-through, ok write, dirty mark');
}

// --- (7) tryDeleteField ---------------------------------------------------------
{
  const fit = sample();
  const recIdx = 35;
  const rec = fit.messages[recIdx];
  assert.deepEqual(tryDeleteField(fit, recIdx, 3), { ok: true }, 'clear heartRate ok');
  assert.equal(fieldOf(rec, 3).value, null, 'value → null (0xFF is the uint8 invalid sentinel)');
  assert.deepEqual(Array.from(fieldOf(rec, 3).rawBytes), [0xff], 'raw byte → FF');
  assert.equal(rec.dirty, true, 'message dirty after clear');
  const e1 = tryDeleteField(fit, 99999, 3);
  assert.equal(e1.ok, false, 'bad msgIndex → not ok');
  assert.match(e1.error, /out of range/, 'msgIndex error pass-through');
  const e2 = tryDeleteField(fit, recIdx, 99);
  assert.equal(e2.ok, false, 'absent field → not ok');
  assert.match(e2.error, /not found/, 'absent-field error pass-through');
  const devFit = parse(buildFileDevOnly());
  const devMsg = devFit.messages.find((m) => m.kind === 'data');
  const e3 = tryDeleteField(devFit, devFit.messages.indexOf(devMsg), 99);
  assert.equal(e3.ok, false, 'dev field → not ok');
  assert.match(e3.error, /developer-block fields are not editable/, 'dev error pass-through');
  pass('tryDeleteField: ok (null value, raw FF, dirty) + 3 error pass-throughs');
}

// --- (8) tryRecalc: sample recalc succeeds (T29) + guards -----------------------
{
  const fit = sample();
  const session = fit.messages.find((m) => m && m.kind === 'data' && m.definition && m.definition.messageType === 18);
  const rec = fit.messages[35];

  const r1 = tryRecalc(fit, rec);
  assert.equal(r1.ok, false, 'record → not ok');
  assert.match(r1.error, /only session and lap summaries/, 'non-summary error');

  const r2 = tryRecalc(fit, { kind: 'data' });
  assert.equal(r2.ok, false, 'message not in file → not ok');
  assert.match(r2.error, /not found in file/, 'not-found error');

  const r3 = tryRecalc(null, session);
  assert.equal(r3.ok, false, 'null fitFile → not ok');
  assert.match(r3.error, /no file loaded/, 'no-file error');

  // T29: the untouched sample session now recalcs successfully — the old
  // D-01 overflow RangeError ("does not fit base type 0x06") is gone; the
  // accumulation-aware total is device-exact (last odometer − baseline 0).
  const r4 = tryRecalc(fit, session);
  assert.deepEqual(r4, { ok: true }, 'untouched sample session → ok (T29)');
  assert.equal(fieldOf(session, 9).rawValue, 3773021, 'totalDistance raw 3773021 (device-exact)');
  assert.equal(fieldOf(session, 9).value, 37730.21, 'totalDistance value 37730.21 m');
  assert.equal(session.dirty, true, 'session marked dirty');
  assert.equal(typeHasDirty(fit, 18), true, 'typeHasDirty(18) true');
  pass('tryRecalc: sample recalc succeeds device-exact (T29), non-summary/not-found/no-file guards');
}

// --- (9) tryRecalc: File A session success (T29 ground truth) -------------------
{
  const fit = parse(buildFileA());
  const sessionIdx = fit.messages.findIndex((m) => m.kind === 'data' && m.definition && m.definition.messageType === 18);
  assert.equal(sessionIdx, 5, 'file A: session is the last message (index 5)');
  const session = fit.messages[sessionIdx];
  assert.deepEqual(tryRecalc(fit, session), { ok: true }, 'session recalc ok');
  assert.equal(session.dirty, true, 'session marked dirty');
  assert.equal(fit.messages.filter((m) => m && m.dirty).length, 1, 'only the session is dirty');
  assert.equal(fieldOf(session, 16).value, 72, 'avgHeartRate 72 (T16 ground truth)');
  assert.equal(fieldOf(session, 17).value, 84, 'maxHeartRate 84');
  assert.equal(fieldOf(session, 9).value, 30, 'totalDistance 30 (last odometer — T29 accumulation-aware)');
  assert.equal(fieldOf(session, 21).value, 320, 'maxPower 320');
  assert.equal(fieldOf(session, 38).value, 300, 'endPositionLat 300 (last record)');
  pass('tryRecalc file A: session success with T29 values (accumulated total 30 m), only the session dirty');
}

// --- (10) tryRecalc: File B lap success -----------------------------------------
{
  const fit = parse(buildFileB());
  const lapIdx = fit.messages.findIndex((m) => m.kind === 'data' && m.definition && m.definition.messageType === 19);
  assert.equal(lapIdx, 4, 'file B: lap is the last message (index 4)');
  const lap = fit.messages[lapIdx];
  assert.deepEqual(tryRecalc(fit, lap), { ok: true }, 'lap recalc ok');
  assert.equal(lap.dirty, true, 'lap marked dirty');
  assert.equal(fieldOf(lap, 15).value, 70, 'avgHeartRate 70 (T16 ground truth)');
  assert.equal(fieldOf(lap, 16).value, 90, 'maxHeartRate 90');
  assert.equal(fieldOf(lap, 9).value, 15, 'totalDistance 15 (last odometer — T29 accumulation-aware)');
  assert.equal(fieldOf(lap, 62).value, -90, 'minAltitude −90 (scale 5 / offset 500)');
  assert.equal(fieldOf(lap, 5).value, 20, 'endPositionLat 20 (last record)');
  pass('tryRecalc file B: lap success with T29 values (accumulated total 15 m)');
}

// --- (11) typeHasDirty: edges ----------------------------------------------------
{
  assert.equal(typeHasDirty(null, 20), false, 'null fitFile → false');
  assert.equal(typeHasDirty({}, 20), false, 'no messages array → false');
  assert.equal(typeHasDirty({ messages: [] }, 20), false, 'empty messages → false');
  pass('typeHasDirty: malformed/empty fitFiles → false');
}

console.log(`\nT19: ${checks} checks passed.`);