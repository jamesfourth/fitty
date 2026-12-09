/**
 * T13 — Editor: targeted field edit (single-field dirty mark).
 *
 * Verifies `setField`/`deleteField` from app/js/editor.js against
 *   (a) the bundled sample ride (sample — its record messages are
 *       BIG-ENDIAN, architecture byte 1), and
 *   (b) synthetic files covering the remaining branches:
 *
 *   1. Sample: setField on heartRate (field 3, uint8, scale 1) of the first
 *      record message (msgIndex 35, file offset 738, 26 bytes, BE): the
 *      field byte flips 0x45 → 0x96, value 150, and ONLY that message is
 *      marked dirty.
 *   2. Sample: the "re-encoded file" (original bytes with the edited
 *      message's raw spliced in + trailing 2-byte file CRC recomputed —
 *      exactly what T14's encoder must emit) re-parses cleanly (4564
 *      messages, checkIntegrity []) and is byte-identical to the original
 *      everywhere EXCEPT the edited message's byte range and the trailing
 *      file-CRC bytes; every other message's raw is untouched.
 *   3. Sample: setField on altitude (field 2, uint16 BE, scale 5, offset
 *      500) with value 999.8 → raw 7499 = 0x1D4B (BE bytes 1D 4B) —
 *      exercises the scale/offset inversion and FP tolerance; re-parses to
 *      ≈999.8.
 *   4. Sample: deleteField — heartRate (uint8 → 0xFF), altitude (uint16 BE
 *      → FF FF), temperature (sint8 → 0x7F) on the dev-carrying record
 *      (@991); all three re-parse as null and every other field is
 *      unchanged.
 *   5. Synthetic LE file, UNKNOWN message types (0x0200/0x0300/0x0400/
 *      0x0500): generic edit by field number across every base type
 *      (uint8, uint16, uint8z, uint16z, uint32, uint32z, sint16, sint32,
 *      float32, float64, uint64, sint64, string) with exact expected wire
 *      bytes (node-verified constants); invalid-sentinel round-trips (u8z 0
 *      → null, u8 0xFF → null, float NaN → null); deleteField on
 *      uint32/float32/string.
 *   6. Synthetic BIG-ENDIAN definition: multi-byte fields encode BE
 *      (u16 0x1234 → 12 34, u32 0x0A0B0C0D → 0A 0B 0C 0D).
 *   7. Synthetic compressed-timestamp message: a NON-timestamp field (20) is
 *      editable; the timestamp field (253) throws RangeError (its wire form
 *      is a 1/2/3-byte relative offset).
 *   8. Synthetic message with a developer block: editing a dev-block-only
 *      field number (7) throws RangeError; a regular field with the same
 *      number still works; the dev bytes stay untouched.
 *   9. Error paths: missing fitFile (TypeError), definition message instead
 *      of data (TypeError), msgIndex/fieldNumber out of range (RangeError),
 *      absent field, size-0 field, string/number type mismatch,
 *      non-integer wire value, out-of-range values (u8 300, sint16 32768,
 *      u32 2^32, u64 2^53, s64 −2^53), non-finite float, over-long and
 *      non-7-bit strings.
 *
 * Convention (EXECUTION.md): stdlib node:assert/strict only, no frameworks,
 * exit non-zero on any failure.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse, checkIntegrity } from '../app/js/parser.js';
import { crc16 } from '../app/js/crc16.js';
import { writeU16, writeU32 } from '../app/js/buffer.js';
import { setField, deleteField } from '../app/js/editor.js';

const SAMPLE_PATH = new URL('../sample-ride.fit', import.meta.url);

// --- tiny byte helpers (same pattern as t09/t11/t12) -----------------------
function u16LE(v) {
  return new Uint8Array([v & 0xff, (v >> 8) & 0xff]);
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

/**
 * Build a well-formed FIT file with CORRECT CRCs from a header config and an
 * array of already-encoded message byte sequences (in file order).
 */
function buildFitFile({ headerSize, protocolVersion, profileVersion, messages }) {
  const data = concat(messages);
  const h12 = new Uint8Array(12);
  h12[0] = headerSize;
  h12[1] = protocolVersion;
  writeU16(h12, 2, profileVersion, 'le');
  writeU32(h12, 4, data.length, 'le');
  h12[8] = 0x2e; // '.'
  h12[9] = 0x46; // 'F'
  h12[10] = 0x49; // 'I'
  h12[11] = 0x54; // 'T'
  const header = headerSize === 14 ? concat([h12, u16LE(crc16(h12, 0, 12))]) : h12;
  const fileCrc = crc16(concat([header, data]), 0, header.length + data.length);
  return concat([header, data, u16LE(fileCrc)]);
}

/**
 * The "re-encoded file" for a single edited (dirty) message: the original
 * bytes with the message's (already-spliced) raw written at its file offset,
 * and the trailing 2-byte file CRC recomputed. This is byte-for-byte what
 * T14's encoder must produce for dirty messages — the header/dataSize are
 * unchanged because the message keeps its byte length.
 */
function buildEditedFileBytes(original, msg) {
  const out = new Uint8Array(original);
  out.set(msg.raw, msg.offset);
  const len = out.length;
  const crc = crc16(out, 0, len - 2);
  out[len - 2] = crc & 0xff;
  out[len - 1] = (crc >> 8) & 0xff;
  return out;
}

/** The regular (non-dev) FieldData with wire number `num`, or null. */
const fieldByNum = (msg, num) => msg.fields.find((f) => !f.isDeveloper && f.def && f.def.number === num);

/** Assert every byte outside `ranges` is identical in a and b; returns the list of diffing indices. */
function assertOnlyRangedDiffs(a, b, ranges, label) {
  assert.equal(a.length, b.length, `${label}: same length`);
  const diffs = [];
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      const ok = ranges.some(([s, e]) => i >= s && i < e);
      assert.ok(ok, `${label}: unexpected byte difference at index ${i} (outside the edited ranges)`);
      diffs.push(i);
    }
  }
  return diffs;
}

// =============================================================================
// Synthetic files
// =============================================================================

/**
 * LE file, all four message types UNKNOWN to the profile (0x0200–0x0500):
 *   lt 0 → 0x0200: 13 regular fields, one per base type of interest:
 *        0 u8, 1 u16, 2 u8z, 3 u16z, 4 u32, 5 u32z, 6 sint16, 7 sint32,
 *        8 float32, 9 float64, 10 uint64, 11 sint64, 12 string(5).
 *   lt 1 → 0x0300: BIG-ENDIAN definition; fields 5 u16, 6 u32, 7 u8 size 0
 *        (variable-length, non-writable).
 *   lt 2 → 0x0400: compressed-timestamp message (header 0x82): field 253
 *        (u8, size 1 → 1-byte relative offset) + field 20 (u16).
 *   lt 3 → 0x0500: field 5 (u8) + developer block (dev field number 7,
 *        size 2, index 1) — 7 exists ONLY in the dev block.
 */
function buildFileSyntheticAll() {
  const def0 = Uint8Array.from([
    0x40, // header: definition, localType 0
    0x00, // reserved
    0x00, // architecture LE
    0x00, 0x02, // messageType 0x0200 LE — unknown
    0x0d, // numFields = 13
    0x00, 0x01, 0x02, // field 0: num 0, size 1, base 0x02 (uint8)
    0x01, 0x02, 0x04, // field 1: num 1, size 2, base 0x04 (uint16)
    0x02, 0x01, 0x0a, // field 2: num 2, size 1, base 0x0a (uint8z)
    0x03, 0x02, 0x0b, // field 3: num 3, size 2, base 0x0b (uint16z)
    0x04, 0x04, 0x06, // field 4: num 4, size 4, base 0x06 (uint32)
    0x05, 0x04, 0x0c, // field 5: num 5, size 4, base 0x0c (uint32z)
    0x06, 0x02, 0x03, // field 6: num 6, size 2, base 0x03 (sint16)
    0x07, 0x04, 0x05, // field 7: num 7, size 4, base 0x05 (sint32)
    0x08, 0x04, 0x08, // field 8: num 8, size 4, base 0x08 (float32)
    0x09, 0x08, 0x09, // field 9: num 9, size 8, base 0x09 (float64)
    0x0a, 0x08, 0x0f, // field 10: num 10, size 8, base 0x0f (uint64)
    0x0b, 0x08, 0x0e, // field 11: num 11, size 8, base 0x0e (sint64)
    0x0c, 0x05, 0x07, // field 12: num 12, size 5, base 0x07 (string)
  ]);
  const def1 = Uint8Array.from([
    0x41, // header: definition, localType 1
    0x00, // reserved
    0x01, // architecture BIG-ENDIAN
    0x00, 0x03, // messageType 0x0300 LE (the local byte pair is LE per the wire; the definition's architecture marks its data as BE)
    0x03, // numFields = 3
    0x05, 0x02, 0x04, // field 0: num 5, size 2, base 0x04 (uint16)
    0x06, 0x04, 0x06, // field 1: num 6, size 4, base 0x06 (uint32)
    0x07, 0x00, 0x02, // field 2: num 7, size 0, base 0x02 (uint8, variable-length)
  ]);
  const def2 = Uint8Array.from([
    0x42, // header: definition, localType 2
    0x00, // reserved
    0x00, // architecture LE
    0x00, 0x04, // messageType 0x0400 LE — unknown
    0x02, // numFields = 2
    0xfd, 0x01, 0x02, // field 0: num 253 (0xfd), size 1, base 0x02 (uint8)
    0x14, 0x02, 0x04, // field 1: num 20 (0x14), size 2, base 0x04 (uint16)
  ]);
  const def3 = Uint8Array.from([
    0x63, // header: definition + dev block (0x40|0x20), localType 3
    0x00, // reserved
    0x00, // architecture LE
    0x00, 0x05, // messageType 0x0500 LE — unknown
    0x01, // numFields = 1
    0x05, 0x01, 0x02, // field 0: num 5, size 1, base 0x02 (uint8)
    0x01, // numDevFields = 1
    0x07, 0x02, 0x01, // dev: number 7, size 2, index 1
  ]);

  const data0 = concat([
    Uint8Array.from([0x00]), // header: data, localType 0
    Uint8Array.from([0x07]), // f0 (u8) = 7
    Uint8Array.from([0x02, 0x01]), // f1 (u16) = 0x0102 LE
    Uint8Array.from([0x00]), // f2 (u8z) = 0 → invalid sentinel
    Uint8Array.from([0x00, 0x00]), // f3 (u16z) = 0
    Uint8Array.from([0x06, 0x05, 0x04, 0x03]), // f4 (u32) = 0x03040506 LE
    Uint8Array.from([0x00, 0x00, 0x00, 0x00]), // f5 (u32z) = 0
    Uint8Array.from([0xff, 0xff]), // f6 (sint16) = −1
    Uint8Array.from([0xff, 0xff, 0xff, 0xff]), // f7 (sint32) = −1
    Uint8Array.from([0x00, 0x00, 0x60, 0x40]), // f8 (float32) = 3.5 LE
    concat([u16LE(0), u16LE(0), u16LE(0), u16LE(0x4002)]), // f9 (float64) = 2.25 LE (0x4002000000000000)
    concat([u16LE(0x2ff2), u16LE(0x73ce), u16LE(0x0b3a), u16LE(0x0000)]), // f10 (uint64) = 12345678901234 LE (0xB3A73CE2FF2)
    concat([u16LE(0xd00e), u16LE(0x8c31), u16LE(0xf4c5), u16LE(0xffff)]), // f11 (sint64) = −12345678901234 LE
    Uint8Array.from([0x61, 0x62, 0x00, 0x00, 0x00]), // f12 (string, size 5) = "ab"
  ]);
  const data1 = concat([
    Uint8Array.from([0x01]), // header: data, localType 1
    Uint8Array.from([0x12, 0x34]), // f0 (u16 BE) = 0x1234 (high byte first)
    Uint8Array.from([0x0d, 0x0c, 0x0b, 0x0a]), // f1 (u32 BE) = 0x0d0c0b0a
    // f2 (u8, size 0) consumes no bytes
  ]);
  const data2 = Uint8Array.from([
    0x82, // header: data + compressed timestamp (0x80), localType 2
    0x35, // field 253: 1-byte compressed offset = 53 s
    0x01, 0x02, // field 20 (u16) = 0x0201 LE = 513
  ]);
  const data3 = Uint8Array.from([
    0x03, // header: data, localType 3
    0x09, // field 5 (u8) = 9
    0xaa, 0xbb, // developer field data (2 bytes)
  ]);

  return buildFitFile({
    headerSize: 12,
    protocolVersion: 0x20,
    profileVersion: 0x0882,
    messages: [def0, def1, def2, def3, data0, data1, data2, data3],
  });
}

/** Message-index helpers for the synthetic file (defs 0–3, data 4–7). */
const IDX_DATA0 = 4;
const IDX_DATA1 = 5;
const IDX_DATA2 = 6;
const IDX_DATA3 = 7;
const IDX_DEF0 = 0;

// =============================================================================
console.log('T13 — targeted field edit (single-field dirty mark)');

let checks = 0;
function pass(name) {
  checks++;
  console.log(`  ok ${checks} — ${name}`);
}

// =============================================================================
// (1) Sample: setField on heartRate (u8) of the first record message
// =============================================================================
{
  const sample = new Uint8Array(readFileSync(SAMPLE_PATH));
  const fit = parse(sample);
  assert.equal(fit.messages.length, 4564, 'sample: 4564 messages');

  const recIdx = fit.messages.findIndex((m) => m.kind === 'data' && m.definition && m.definition.messageType === 20);
  const rec = fit.messages[recIdx];
  assert.equal(recIdx, 35, 'sample: first record msgIndex 35');
  assert.equal(rec.offset, 738, 'sample: first record @738');
  assert.equal(rec.raw.length, 26, 'sample: first record 26 bytes');
  assert.equal(rec.definition.endianness, 'be', 'sample: record definition is BIG-ENDIAN (architecture byte 1)');
  assert.deepEqual(rec.fields.map((f) => f.def.number), [253, 9, 2, 6, 0, 1, 5, 3, 7], 'sample: first-record wire order (probe-confirmed)');

  // Ground truth (T12 scratch + probe): heartRate (3) raw 0x45 → 69.
  const hr0 = fieldByNum(rec, 3);
  assert.equal(hr0.value, 69, 'sample: heartRate ground truth 69');
  assert.equal(sample[rec.offset + 23], 0x45, 'sample: original heartRate byte 0x45 at file offset 761 (in-msg 23)');

  const ret = setField(fit, recIdx, 3, 150);
  assert.equal(ret, rec, 'setField returns the mutated message');

  // FieldData updated.
  assert.equal(hr0.value, 150, 'sample: heartRate value now 150');
  assert.equal(hr0.rawValue, 150, 'sample: heartRate rawValue 150 (scale 1, offset 0)');
  assert.deepEqual(Array.from(hr0.rawBytes), [0x96], 'sample: heartRate raw bytes 0x96');
  assert.equal(rec.raw[23], 0x96, 'sample: msg.raw spliced at in-msg offset 23');

  // Only this message is dirty.
  const dirty = fit.messages.filter((m) => m.dirty);
  assert.equal(dirty.length, 1, 'sample: exactly one dirty message');
  assert.equal(dirty[0], rec, 'sample: the dirty one is the edited message');

  // Every other byte of msg.raw unchanged (header byte 0x00 + the 25 field bytes).
  const before = new Uint8Array([
    0x00, // message header: data, localType 0
    0x45, 0x6f, 0x4d, 0x54, // ts 1164922196 BE
    0x00, 0x00, // grade
    0x27, 0x69, // altitude
    0x0a, 0xbd, // speed
    0x1c, 0x8a, 0x4b, 0x6b, // lat
    0xb5, 0x3e, 0xac, 0xb1, // lng
    0x00, 0x00, 0x01, 0xa6, // distance
    0x96, // heartRate (edited)
    0x00, 0x00, // power
  ]);
  assert.deepEqual(Array.from(rec.raw), Array.from(before), 'sample: msg.raw is byte-exact (only the heartRate byte changed)');
  pass('sample: setField(heartRate=150) — raw 0x96, value 150, single dirty message, rest of msg.raw untouched');
}

// =============================================================================
// (2) Sample: edited file re-parses cleanly; byte-identical except the range
// =============================================================================
{
  const sample = new Uint8Array(readFileSync(SAMPLE_PATH));
  const fit = parse(sample);
  const recIdx = 35;
  const rec = fit.messages[recIdx];
  setField(fit, recIdx, 3, 150);

  const edited = buildEditedFileBytes(sample, rec);
  assert.equal(edited.length, sample.length, 'edited: same file length (message keeps its byte length)');

  // (a) parses cleanly with valid CRCs.
  const fit2 = parse(edited);
  assert.equal(fit2.messages.length, 4564, 'edited: 4564 messages');
  assert.equal(fit2.header.size, 14, 'edited: 14-byte header intact');
  assert.equal(fit2.header.dataSize, 147985, 'edited: dataSize unchanged (147985)');
  assert.deepEqual(checkIntegrity({ raw: edited, header: fit2.header, fileCrc: fit2.fileCrc }), [], 'edited: checkIntegrity clean (dataSize + file CRC valid)');

  // (b) shows the new value at the target field.
  const hr2 = fieldByNum(fit2.messages[recIdx], 3);
  assert.equal(hr2.value, 150, 'edited: re-parsed heartRate is 150');
  assert.equal(hr2.rawValue, 150, 'edited: re-parsed heartRate rawValue 150');

  // (c) byte-identical everywhere except the edited message range + file CRC.
  const mStart = rec.offset;
  const mEnd = rec.offset + rec.raw.length;
  const diffs = assertOnlyRangedDiffs(sample, edited, [[mStart, mEnd], [sample.length - 2, sample.length]], 'edited');
  assert.ok(diffs.length >= 1 && diffs.every((i) => i >= mStart && i < mEnd || i >= sample.length - 2), 'edited: at least one byte differs inside the edited range (and the CRC bytes)');
  assert.equal(edited[mStart + 23], 0x96, 'edited: 0x96 at file offset 761');

  // Every other message is byte-for-byte unchanged in the re-parsed file.
  for (let i = 0; i < fit.messages.length; i++) {
    if (i === recIdx) continue;
    assert.deepEqual(Array.from(fit2.messages[i].raw), Array.from(fit.messages[i].raw), `edited: message ${i} raw unchanged`);
  }
  pass('sample: edited file — clean re-parse (4564 msgs, checkIntegrity []), value 150, diffs confined to message range + file CRC');
}

// =============================================================================
// (3) Sample: altitude — scale/offset inversion + BIG-ENDIAN multi-byte
// =============================================================================
{
  const sample = new Uint8Array(readFileSync(SAMPLE_PATH));
  const fit = parse(sample);
  const rec = fit.messages[35];
  const alt0 = fieldByNum(rec, 2);
  assert.equal(alt0.value, 1517.8, 'sample: altitude ground truth 1517.8 (raw 10089, scale 5, offset 500)');
  assert.equal(alt0.def.scale, 5, 'sample: altitude scale 5');
  assert.equal(alt0.def.offset, 500, 'sample: altitude offset 500');

  setField(fit, 35, 2, 999.8);
  const alt = fieldByNum(rec, 2);
  assert.equal(alt.rawValue, 7499, 'sample: altitude raw (999.8+500)×5 = 7499');
  assert.deepEqual(Array.from(alt.rawBytes), [0x1d, 0x4b], 'sample: altitude bytes 1D 4B (BIG-ENDIAN 0x1D4B = 7499)');
  assert.ok(Math.abs(alt.value - 999.8) < 1e-9, 'sample: altitude value ≈ 999.8 (7499/5 − 500)');
  assert.equal(rec.dirty, true, 'sample: message dirty');

  const edited = buildEditedFileBytes(sample, rec);
  const fit2 = parse(edited);
  assert.deepEqual(checkIntegrity({ raw: edited, header: fit2.header, fileCrc: fit2.fileCrc }), [], 'altitude: edited file checkIntegrity clean');
  const alt2 = fieldByNum(fit2.messages[35], 2);
  assert.ok(Math.abs(alt2.value - 999.8) < 1e-9, 'altitude: re-parsed value ≈ 999.8');
  assert.equal(alt2.rawValue, 7499, 'altitude: re-parsed rawValue 7499');
  // The other fields of the message (e.g. heartRate) are untouched.
  assert.equal(fieldByNum(fit2.messages[35], 3).value, 69, 'altitude: heartRate still 69 in the re-parsed file');
  pass('sample: setField(altitude=999.8) — scale/offset inversion (raw 7499) + BE bytes 1D 4B, re-parse clean');
}

// =============================================================================
// (4) Sample: deleteField — u8, u16 BE, sint8
// =============================================================================
{
  const sample = new Uint8Array(readFileSync(SAMPLE_PATH));
  const fit = parse(sample);

  // heartRate (3, uint8) + altitude (2, uint16 BE) on the first record.
  deleteField(fit, 35, 3);
  deleteField(fit, 35, 2);
  const rec = fit.messages[35];
  const hr = fieldByNum(rec, 3);
  const alt = fieldByNum(rec, 2);
  assert.deepEqual(Array.from(hr.rawBytes), [0xff], 'delete: heartRate u8 → 0xFF');
  assert.equal(hr.value, null, 'delete: heartRate value null (invalid sentinel)');
  assert.deepEqual(Array.from(alt.rawBytes), [0xff, 0xff], 'delete: altitude u16 BE → FF FF');
  assert.equal(alt.value, null, 'delete: altitude value null');
  assert.equal(rec.dirty, true, 'delete: one dirty message after two edits to it');
  assert.equal(fit.messages.filter((m) => m.dirty).length, 1, 'delete: still exactly one dirty message');

  // temperature (13, sint8) on the dev-carrying record @991 (T12 ground truth: 22).
  const rec2 = fit.messages.find((m) => m.kind === 'data' && m.definition && m.definition.messageType === 20 && m.fields.some((f) => f.isDeveloper));
  assert.equal(rec2.offset, 991, 'sample: dev-carrying record @991');
  const temp0 = fieldByNum(rec2, 13);
  assert.equal(temp0.value, 22, 'sample: temperature ground truth 22');
  const rec2Idx = fit.messages.indexOf(rec2);
  deleteField(fit, rec2Idx, 13);
  const temp = fieldByNum(rec2, 13);
  assert.deepEqual(Array.from(temp.rawBytes), [0x7f], 'delete: temperature sint8 → 0x7F');
  assert.equal(temp.value, null, 'delete: temperature value null');
  assert.equal(fit.messages.filter((m) => m.dirty).length, 2, 'delete: two dirty messages (records 35 and 991)');

  // Re-parsed: all three fields null, everything else untouched.
  const edited = concat([
    buildEditedFileBytes(sample, rec), // applies rec @738 (hr+alt)
  ]);
  const both = new Uint8Array(sample);
  both.set(rec.raw, rec.offset);
  both.set(rec2.raw, rec2.offset);
  const len = both.length;
  const crc = crc16(both, 0, len - 2);
  both[len - 2] = crc & 0xff;
  both[len - 1] = (crc >> 8) & 0xff;
  const fit2 = parse(both);
  assert.deepEqual(checkIntegrity({ raw: both, header: fit2.header, fileCrc: fit2.fileCrc }), [], 'delete: two-message edit re-parses clean');
  assert.equal(fieldByNum(fit2.messages[35], 3).value, null, 'delete: re-parsed heartRate null');
  assert.equal(fieldByNum(fit2.messages[35], 2).value, null, 'delete: re-parsed altitude null');
  const temp2 = fieldByNum(fit2.messages[rec2Idx], 13);
  assert.equal(temp2.value, null, 'delete: re-parsed temperature null');
  // Untouched neighbours: speed (6) on record 35 still 2.749; temperature's neighbours.
  assert.ok(Math.abs(fieldByNum(fit2.messages[35], 6).value - 2.749) < 1e-9, 'delete: speed (field 6) untouched (2.749)');
  assert.equal(fieldByNum(fit2.messages[rec2Idx], 3).value, 69, 'delete: heartRate of the @991 record untouched (69)');
  void edited;
  pass('sample: deleteField — u8 0xFF, u16 BE FF FF, sint8 0x7F → null on re-parse; neighbours untouched');
}

// =============================================================================
// (5) Synthetic LE, unknown types: every base type by field number
// =============================================================================
{
  const syn = buildFileSyntheticAll();
  const fit = parse(syn);
  assert.equal(fit.messages.length, 8, 'synthetic: 8 messages (4 defs + 4 data)');

  const msg = fit.messages[IDX_DATA0];
  // Ground truth from the file as built.
  assert.equal(fieldByNum(msg, 0).value, 7, 'synthetic: f0 = 7');
  assert.equal(fieldByNum(msg, 2).value, null, 'synthetic: f2 (u8z 0) = null (invalid sentinel)');
  assert.equal(fieldByNum(msg, 6).value, -1, 'synthetic: f6 (sint16) = −1');
  assert.equal(fieldByNum(msg, 8).value, 3.5, 'synthetic: f8 (float32) = 3.5');
  assert.equal(fieldByNum(msg, 9).value, 2.25, 'synthetic: f9 (float64) = 2.25');
  assert.equal(fieldByNum(msg, 10).value, 12345678901234, 'synthetic: f10 (uint64) = 12345678901234');
  assert.equal(fieldByNum(msg, 11).value, -12345678901234, 'synthetic: f11 (sint64) = −12345678901234');
  assert.equal(fieldByNum(msg, 12).value, 'ab', 'synthetic: f12 (string) = "ab"');

  // uint8 (0)
  setField(fit, IDX_DATA0, 0, 42);
  assert.deepEqual(Array.from(fieldByNum(msg, 0).rawBytes), [0x2a], 'synthetic: u8 42 → 2A');
  assert.equal(fieldByNum(msg, 0).value, 42, 'synthetic: u8 value 42 (unknown type 0x0200 — no profile scale, generic edit)');

  // uint16 (1) LE
  setField(fit, IDX_DATA0, 1, 0x5678);
  assert.deepEqual(Array.from(fieldByNum(msg, 1).rawBytes), [0x78, 0x56], 'synthetic: u16 0x5678 → LE 78 56');

  // uint8z (2): 7, then 0 → null
  setField(fit, IDX_DATA0, 2, 7);
  assert.deepEqual(Array.from(fieldByNum(msg, 2).rawBytes), [0x07], 'synthetic: u8z 7 → 07');
  assert.equal(fieldByNum(msg, 2).value, 7, 'synthetic: u8z value 7');
  setField(fit, IDX_DATA0, 2, 0);
  assert.equal(fieldByNum(msg, 2).value, null, 'synthetic: u8z 0 → null (z-invalid)');

  // uint16z (3)
  setField(fit, IDX_DATA0, 3, 0xBEEF);
  assert.deepEqual(Array.from(fieldByNum(msg, 3).rawBytes), [0xef, 0xbe], 'synthetic: u16z 0xBEEF → LE EF BE');

  // uint32 (4) LE
  setField(fit, IDX_DATA0, 4, 0x11223344);
  assert.deepEqual(Array.from(fieldByNum(msg, 4).rawBytes), [0x44, 0x33, 0x22, 0x11], 'synthetic: u32 0x11223344 → LE 44 33 22 11');

  // uint32z (5): 0 → null
  setField(fit, IDX_DATA0, 5, 0);
  assert.equal(fieldByNum(msg, 5).value, null, 'synthetic: u32z 0 → null');
  setField(fit, IDX_DATA0, 5, 99);
  assert.deepEqual(Array.from(fieldByNum(msg, 5).rawBytes), [0x63, 0x00, 0x00, 0x00], 'synthetic: u32z 99 → LE 63 00 00 00');

  // sint16 (6)
  setField(fit, IDX_DATA0, 6, -12345);
  assert.deepEqual(Array.from(fieldByNum(msg, 6).rawBytes), [0xc7, 0xcf], 'synthetic: sint16 −12345 → 0xCFC7 → LE C7 CF');
  assert.equal(fieldByNum(msg, 6).value, -12345, 'synthetic: sint16 value −12345');

  // sint32 (7)
  setField(fit, IDX_DATA0, 7, -305419896);
  assert.deepEqual(Array.from(fieldByNum(msg, 7).rawBytes), [0x88, 0xa9, 0xcb, 0xed], 'synthetic: sint32 −305419896 → 0xEDCBA988 → LE 88 A9 CB ED');

  // float32 (8): 3.5 → LE 00 00 60 40
  setField(fit, IDX_DATA0, 8, 3.5);
  assert.deepEqual(Array.from(fieldByNum(msg, 8).rawBytes), [0x00, 0x00, 0x60, 0x40], 'synthetic: float32 3.5 → LE 00 00 60 40');
  assert.equal(fieldByNum(msg, 8).value, 3.5, 'synthetic: float32 value 3.5');

  // float64 (9): 2.25 → LE 00 00 00 00 00 00 02 40
  setField(fit, IDX_DATA0, 9, 2.25);
  assert.deepEqual(Array.from(fieldByNum(msg, 9).rawBytes), [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0x40], 'synthetic: float64 2.25 → LE 00 00 00 00 00 00 02 40');
  assert.equal(fieldByNum(msg, 9).value, 2.25, 'synthetic: float64 value 2.25');

  // uint64 (10): 12345678901234 → LE F2 2F CE 73 3A 0B 00 00
  setField(fit, IDX_DATA0, 10, 12345678901234);
  assert.deepEqual(Array.from(fieldByNum(msg, 10).rawBytes), [0xf2, 0x2f, 0xce, 0x73, 0x3a, 0x0b, 0x00, 0x00], 'synthetic: uint64 12345678901234 → LE F2 2F CE 73 3A 0B 00 00');
  assert.equal(fieldByNum(msg, 10).value, 12345678901234, 'synthetic: uint64 value round-trips');

  // sint64 (11): −12345678901234 → LE 0E D0 31 8C C5 F4 FF FF
  setField(fit, IDX_DATA0, 11, -12345678901234);
  assert.deepEqual(Array.from(fieldByNum(msg, 11).rawBytes), [0x0e, 0xd0, 0x31, 0x8c, 0xc5, 0xf4, 0xff, 0xff], 'synthetic: sint64 −12345678901234 → LE 0E D0 31 8C C5 F4 FF FF');
  assert.equal(fieldByNum(msg, 11).value, -12345678901234, 'synthetic: sint64 value round-trips');

  // string (12): "abc" → 61 62 63 00 00
  setField(fit, IDX_DATA0, 12, 'abc');
  assert.deepEqual(Array.from(fieldByNum(msg, 12).rawBytes), [0x61, 0x62, 0x63, 0x00, 0x00], 'synthetic: string "abc" → 61 62 63 00 00');
  assert.equal(fieldByNum(msg, 12).value, 'abc', 'synthetic: string value "abc"');

  // deleteField: uint32 (4) → FF FF FF FF → null; float32 (8) → NaN → null; string (12) → zeros → ''.
  deleteField(fit, IDX_DATA0, 4);
  assert.deepEqual(Array.from(fieldByNum(msg, 4).rawBytes), [0xff, 0xff, 0xff, 0xff], 'synthetic: delete u32 → FF×4');
  assert.equal(fieldByNum(msg, 4).value, null, 'synthetic: deleted u32 value null');
  deleteField(fit, IDX_DATA0, 8);
  assert.equal(fieldByNum(msg, 8).value, null, 'synthetic: delete float32 → NaN → null');
  deleteField(fit, IDX_DATA0, 12);
  assert.deepEqual(Array.from(fieldByNum(msg, 12).rawBytes), [0x00, 0x00, 0x00, 0x00, 0x00], 'synthetic: delete string → zero-filled');
  assert.equal(fieldByNum(msg, 12).value, '', 'synthetic: deleted string value ""');

  // Only ONE message is dirty (all edits hit IDX_DATA0).
  const dirty = fit.messages.filter((m) => m.dirty);
  assert.equal(dirty.length, 1, 'synthetic: exactly one dirty message');
  assert.equal(dirty[0], msg, 'synthetic: the dirty one is msg 4');

  // The edited file re-parses cleanly.
  const edited = buildEditedFileBytes(syn, msg);
  const fit2 = parse(edited);
  assert.equal(fit2.messages.length, 8, 'synthetic: edited file still 8 messages');
  assert.deepEqual(checkIntegrity({ raw: edited, header: fit2.header, fileCrc: fit2.fileCrc }), [], 'synthetic: edited file checkIntegrity clean');
  assert.equal(fieldByNum(fit2.messages[IDX_DATA0], 0).value, 42, 'synthetic: re-parsed f0 = 42');
  assert.equal(fieldByNum(fit2.messages[IDX_DATA0], 2).value, null, 'synthetic: re-parsed f2 (u8z 0) null');
  assert.equal(fieldByNum(fit2.messages[IDX_DATA0], 12).value, '', 'synthetic: re-parsed f12 ""');
  pass('synthetic LE unknown types: all 13 base types edited by field number with exact wire bytes; deleteField sentinels; re-parse clean');
}

// =============================================================================
// (6) Synthetic BIG-ENDIAN definition
// =============================================================================
{
  const syn = buildFileSyntheticAll();
  const fit = parse(syn);
  const msg = fit.messages[IDX_DATA1];
  assert.equal(msg.definition.endianness, 'be', 'synthetic: msg 5 definition is BE');
  assert.equal(fieldByNum(msg, 5).value, 0x1234, 'synthetic: BE u16 ground truth 0x1234');
  assert.equal(fieldByNum(msg, 6).value, 0x0d0c0b0a, 'synthetic: BE u32 ground truth 0x0d0c0b0a');

  setField(fit, IDX_DATA1, 5, 0x1234);
  assert.deepEqual(Array.from(fieldByNum(msg, 5).rawBytes), [0x12, 0x34], 'synthetic: BE u16 0x1234 → 12 34 (high byte first)');
  setField(fit, IDX_DATA1, 6, 0x0A0B0C0D);
  assert.deepEqual(Array.from(fieldByNum(msg, 6).rawBytes), [0x0a, 0x0b, 0x0c, 0x0d], 'synthetic: BE u32 0x0A0B0C0D → 0A 0B 0C 0D');

  // size-0 field (7, variable-length u8) is not writable.
  assert.throws(() => setField(fit, IDX_DATA1, 7, 5), RangeError, 'synthetic: size-0 (variable-length) field → RangeError');
  assert.throws(() => deleteField(fit, IDX_DATA1, 7), RangeError, 'synthetic: size-0 field deleteField → RangeError');

  const edited = buildEditedFileBytes(syn, msg);
  const fit2 = parse(edited);
  assert.deepEqual(checkIntegrity({ raw: edited, header: fit2.header, fileCrc: fit2.fileCrc }), [], 'synthetic: BE edited file checkIntegrity clean');
  assert.equal(fieldByNum(fit2.messages[IDX_DATA1], 5).value, 0x1234, 'synthetic: BE re-parse u16 0x1234');
  assert.equal(fieldByNum(fit2.messages[IDX_DATA1], 6).value, 0x0A0B0C0D, 'synthetic: BE re-parse u32 0x0A0B0C0D');
  pass('synthetic BE: multi-byte edits encode big-endian; size-0 field refused; re-parse clean');
}

// =============================================================================
// (7) Synthetic compressed-timestamp message
// =============================================================================
{
  const syn = buildFileSyntheticAll();
  const fit = parse(syn);
  const msg = fit.messages[IDX_DATA2];
  assert.equal(msg.compressedTimestamp, true, 'synthetic: msg 6 uses compressed timestamps');
  assert.equal(fieldByNum(msg, 20).value, 513, 'synthetic: field 20 ground truth 513');

  // The non-timestamp field IS editable.
  setField(fit, IDX_DATA2, 20, 772);
  const f20 = fieldByNum(msg, 20);
  assert.equal(f20.value, 772, 'synthetic: field 20 now 772');
  assert.deepEqual(Array.from(f20.rawBytes), [0x04, 0x03], 'synthetic: field 20 → LE 04 03 (0x0304 = 772)');
  // The compressed timestamp byte (0x35, 53 s) is untouched.
  assert.equal(msg.raw[1], 0x35, 'synthetic: compressed timestamp byte untouched');
  assert.equal(msg.dirty, true, 'synthetic: message dirty');

  // The timestamp field 253 of a compressed message is NOT settable.
  assert.throws(() => setField(fit, IDX_DATA2, 253, 100), RangeError, 'synthetic: compressed-timestamp field 253 → RangeError');
  assert.throws(() => deleteField(fit, IDX_DATA2, 253), RangeError, 'synthetic: compressed-timestamp field 253 deleteField → RangeError');
  // And its raw byte is still 0x35 (the failed calls must not mutate).
  assert.equal(msg.raw[1], 0x35, 'synthetic: failed 253 calls left the message untouched');

  const edited = buildEditedFileBytes(syn, msg);
  const fit2 = parse(edited);
  assert.deepEqual(checkIntegrity({ raw: edited, header: fit2.header, fileCrc: fit2.fileCrc }), [], 'synthetic: compressed msg edited file checkIntegrity clean');
  assert.equal(fieldByNum(fit2.messages[IDX_DATA2], 20).value, 772, 'synthetic: re-parsed field 20 = 772');
  pass('synthetic compressed-timestamp: non-ts field editable; field 253 refused (RangeError); ts byte intact; re-parse clean');
}

// =============================================================================
// (8) Synthetic message with a developer block
// =============================================================================
{
  const syn = buildFileSyntheticAll();
  const fit = parse(syn);
  const msg = fit.messages[IDX_DATA3];
  assert.equal(msg.fields.length, 2, 'synthetic: 1 regular + 1 dev field');
  assert.equal(msg.fields[1].isDeveloper, true, 'synthetic: second field is developer');
  assert.equal(fieldByNum(msg, 5).value, 9, 'synthetic: field 5 ground truth 9');

  // 7 exists ONLY in the dev block → not editable.
  assert.throws(() => setField(fit, IDX_DATA3, 7, 5), RangeError, 'synthetic: dev-block-only field number → RangeError');
  assert.throws(() => deleteField(fit, IDX_DATA3, 7), RangeError, 'synthetic: dev-block-only field number deleteField → RangeError');

  // The regular field 5 still works, and the dev bytes stay untouched.
  setField(fit, IDX_DATA3, 5, 15);
  assert.equal(fieldByNum(msg, 5).value, 15, 'synthetic: field 5 now 15');
  assert.deepEqual(Array.from(msg.raw), [0x03, 0x0f, 0xaa, 0xbb], 'synthetic: msg.raw = header, 0F, dev AA BB (dev untouched)');

  const edited = buildEditedFileBytes(syn, msg);
  const fit2 = parse(edited);
  assert.deepEqual(checkIntegrity({ raw: edited, header: fit2.header, fileCrc: fit2.fileCrc }), [], 'synthetic: dev-block msg edited file checkIntegrity clean');
  assert.equal(fieldByNum(fit2.messages[IDX_DATA3], 5).value, 15, 'synthetic: re-parsed field 5 = 15');
  assert.deepEqual(Array.from(fit2.messages[IDX_DATA3].fields[1].rawBytes), [0xaa, 0xbb], 'synthetic: re-parsed dev field raw AA BB');
  pass('synthetic dev block: dev-only number refused; regular field edited; dev bytes preserved through re-parse');
}

// =============================================================================
// (9) Error paths
// =============================================================================
{
  const syn = buildFileSyntheticAll();
  const fit = parse(syn);

  // Structural → TypeError.
  assert.throws(() => setField(undefined, 0, 0, 1), TypeError, 'setField(undefined) → TypeError');
  assert.throws(() => setField(null, 0, 0, 1), TypeError, 'setField(null) → TypeError');
  assert.throws(() => setField({}, 0, 0, 1), TypeError, 'setField({}) (no messages) → TypeError');
  assert.throws(() => deleteField(fit, IDX_DEF0, 0), TypeError, 'definition message (not data) → TypeError');

  // Index/field → RangeError.
  assert.throws(() => setField(fit, -1, 0, 1), RangeError, 'msgIndex −1 → RangeError');
  assert.throws(() => setField(fit, 999, 0, 1), RangeError, 'msgIndex 999 → RangeError');
  assert.throws(() => setField(fit, IDX_DATA0, -1, 1), RangeError, 'fieldNumber −1 → RangeError');
  assert.throws(() => setField(fit, IDX_DATA0, 256, 1), RangeError, 'fieldNumber 256 → RangeError');
  assert.throws(() => setField(fit, IDX_DATA0, 99, 1), RangeError, 'absent field 99 → RangeError');

  // Value type/value problems → RangeError.
  assert.throws(() => setField(fit, IDX_DATA0, 0, '42'), RangeError, 'string value on numeric field → RangeError');
  assert.throws(() => setField(fit, IDX_DATA0, 12, 42), RangeError, 'numeric value on string field → RangeError');
  assert.throws(() => setField(fit, IDX_DATA0, 0, 2.5), RangeError, 'u8 2.5 (non-integer wire) → RangeError');
  assert.throws(() => setField(fit, IDX_DATA0, 0, 300), RangeError, 'u8 300 (out of range) → RangeError');
  assert.throws(() => setField(fit, IDX_DATA0, 6, 32768), RangeError, 'sint16 32768 (out of range) → RangeError');
  assert.throws(() => setField(fit, IDX_DATA0, 4, 2 ** 32), RangeError, 'u32 2^32 (out of range) → RangeError');
  assert.throws(() => setField(fit, IDX_DATA0, 10, 2 ** 53), RangeError, 'uint64 2^53 (beyond safe integers) → RangeError');
  assert.throws(() => setField(fit, IDX_DATA0, 11, -(2 ** 53)), RangeError, 'sint64 −2^53 (beyond safe integers) → RangeError');
  assert.throws(() => setField(fit, IDX_DATA0, 8, Infinity), RangeError, 'float32 Infinity (non-finite) → RangeError');
  assert.throws(() => setField(fit, IDX_DATA0, 12, 'toolongstring'), RangeError, 'over-long string (9 > size 5 − 1) → RangeError');
  assert.throws(() => setField(fit, IDX_DATA0, 12, 'a\u00e9'), RangeError, 'non-7-bit string char → RangeError');

  // Scale/offset non-integer wire (synthetic msg 4, unknown type → scale 1;
  // use the sample's altitude scale 5 via a fractional value that breaks).
  const sample = new Uint8Array(readFileSync(SAMPLE_PATH));
  const sf = parse(sample);
  assert.throws(() => setField(sf, 35, 2, 999.7), RangeError, 'altitude 999.7 → raw 7498.5 (non-integer wire) → RangeError');

  // Failed calls must not have marked anything dirty.
  assert.equal(fit.messages.filter((m) => m.dirty).length, 0, 'error paths: no message marked dirty');
  pass('error paths: TypeError (structure) vs RangeError (indices/values); failed calls leave no mutation');
}

// =============================================================================
console.log(`\nT13: all ${checks} checks passed`);