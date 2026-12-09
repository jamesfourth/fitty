/**
 * T14 — Encoder: re-encoding dirty messages.
 *
 * Verifies `encode` from app/js/encoder.js now handles dirty DataMessages
 * (previously it threw RangeError "re-encoding dirty messages is T14"):
 *
 *   1. Sample (sample, 14-byte header, BIG-ENDIAN records): parse, then
 *      `setField` on the first record (msgIndex 35, offset 738, 26 bytes)
 *      — heartRate (field 3, u8) → 150. `encode(fit)` must equal
 *      `buildEditedFileBytes(sample, msg)` byte-for-byte (the T13
 *      handoff's canonical "re-encoded file"), and re-parsing the output
 *      must give 4564 messages with checkIntegrity [].
 *   2. Sample: setField on TWO different fields of the same message
 *      (heartRate → 150 AND altitude → 999.8). `encode(fit)` must still
 *      equal `buildEditedFileBytes` — the re-encoding walks the field
 *      layout and emits each field's rawBytes unchanged, so multiple edits
 *      on the same message compose.
 *   3. Sample: setField on TWO DIFFERENT messages (first record's
 *      heartRate → 150 AND the dev-carrying record @991's heartRate →
 *      150). `encode(fit)` must equal the original with BOTH messages'
 *      byte ranges replaced by their re-encoded bytes (i.e. the
 *      "double-edited" file) and a recomputed trailing file CRC.
 *   4. Synthetic LE file, UNKNOWN message types (0x0200/0x0300/0x0400/
 *      0x0500) — the same file as T13's buildFileSyntheticAll. Mark a
 *      single field in each of the four data messages dirty (one per
 *      localType: data0 field 1 u16 → 0x1234, data1 field 0 u16 BE →
 *      0x1234, data2 field 20 u16 → 0x1234, data3 field 5 u8 → 0x12).
 *      `encode(fit)` must equal the "manually spliced" file: original
 *      bytes with each message's byte range replaced by the re-encoding
 *      (which, for these hand-set rawBytes, equals the field's new
 *      bytes) plus a recomputed trailing file CRC. For data0 (13 fields),
 *      the re-encoding must be byte-identical to msg.raw (the 13 rawBytes
 *      are exactly the in-message bytes).
 *   5. Synthetic: hand-computed message — a minimal 3-field definition
 *      (u16 LE, u8, one bit-packed field u32) with a data message whose
 *      rawBytes are hand-set to specific values. `reEncodeDataMessage(msg)`
 *      must match a hand-built byte sequence byte-for-byte, exercising the
 *      header byte, the field walk, and the developer-block skip.
 *   6. Synthetic: dirty message with a developer block — a 1-field
 *      definition (u8) + 1 dev field (size 2). Mark dirty; the re-encoded
 *      message must keep the dev bytes unchanged (they are not editable,
 *      so rawBytes is the source of truth).
 *   7. Synthetic: dirty message with a compressed-timestamp 253 field —
 *      a 2-field definition (253 u8 size 1, 20 u16), header byte 0x82
 *      (compressed + LE). Mark dirty; the re-encoded 253 field must
 *      re-encode `rawValue` (the relative seconds) to the same 1-byte
 *      form as the original (0x35 = 53 s), and the rest of the message
 *      must be byte-identical.
 *   8. Synthetic: 64-bit field on a dirty message — a u64 field whose
 *      rawValue is a Number (lost precision) but whose rawBytes hold the
 *      exact 8-byte wire. The re-encoding must copy rawBytes unchanged
 *      (NOT re-derive from rawValue), so the 64-bit wire is preserved
 *      even though Number cannot represent it.
 *   9. Synthetic: size-0 field on a dirty message (pre-set dirty flag on
 *      an unedited field) — the re-encoding must emit 0 bytes for that
 *      field (the variable-length form), matching the parser's walk.
 *  10. Error paths: dirty definition message (RangeError — only data
 *      messages are editable), missing msg (TypeError), missing
 *      definition.fields (TypeError), missing msg.fields (TypeError),
 *      localType out of range (RangeError), compressed 253 rawValue
 *      negative / > form width (RangeError), rawBytes length mismatch
 *      (RangeError), walk-total vs msg.raw mismatch (RangeError).
 *
 * Convention (EXECUTION.md): stdlib node:assert/strict only, no frameworks,
 * exit non-zero on any failure.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse, checkIntegrity } from '../app/js/parser.js';
import { crc16 } from '../app/js/crc16.js';
import { writeU16, writeU32 } from '../app/js/buffer.js';
import { encode, reEncodeDataMessage } from '../app/js/encoder.js';
import { setField } from '../app/js/editor.js';

const SAMPLE_PATH = new URL('../sample-ride.fit', import.meta.url);

// --- tiny byte helpers (same pattern as t09/t11/t12/t13) -------------------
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
function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Build a well-formed FIT file with CORRECT CRCs from a header config and an
 * array of already-encoded message byte sequences (in file order). Same as T13.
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
 * The "re-encoded file" for one edited (dirty) message: the original bytes
 * with the message's (already-spliced) raw written at its file offset, and
 * the trailing 2-byte file CRC recomputed. For multiple dirty messages, the
 * `edits` array lists [offset, raw] pairs in file order; each is spliced
 * into the output and the trailing CRC is recomputed once at the end.
 * This is byte-for-byte what T14's `encode` must produce for dirty
 * messages (the header/dataSize are unchanged because each message keeps
 * its byte length).
 */
function buildEditedFileBytes(original, edits) {
  const out = new Uint8Array(original);
  for (const [offset, raw] of edits) {
    out.set(raw, offset);
  }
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
console.log('T14 — encoder: re-encoding dirty messages');

let checks = 0;
function pass(name) {
  checks++;
  console.log(`  ok ${checks} — ${name}`);
}

// =============================================================================
// (1) Sample: setField on heartRate of the first record; encode equals the
//     T13 canonical "re-encoded file" and re-parses cleanly.
// =============================================================================
{
  const sample = new Uint8Array(readFileSync(SAMPLE_PATH));
  const fit = parse(sample);
  assert.equal(fit.messages.length, 4564, 'sample: 4564 messages');

  const recIdx = 35;
  const rec = fit.messages[recIdx];
  assert.equal(rec.offset, 738, 'sample: first record @738');
  assert.equal(rec.raw.length, 26, 'sample: first record 26 bytes');
  assert.equal(rec.definition.endianness, 'be', 'sample: record definition is BIG-ENDIAN');

  setField(fit, recIdx, 3, 150); // heartRate → 150
  assert.equal(rec.dirty, true, 'sample: the edited message is dirty');

  const encoded = encode(fit);
  const expected = buildEditedFileBytes(sample, [[rec.offset, rec.raw]]);
  assert.ok(bytesEqual(encoded, expected), 'sample: encode(fit) === buildEditedFileBytes(sample, [msg]) byte-for-byte');

  // Re-parse the encoded output: must be clean.
  const fit2 = parse(encoded);
  assert.equal(fit2.messages.length, 4564, 'sample: encoded output re-parses to 4564 messages');
  assert.deepEqual(checkIntegrity(fit2), [], 'sample: encoded output has valid CRCs (checkIntegrity [])');

  // The heartRate field of the re-parsed record must be 150.
  const rec2 = fit2.messages[recIdx];
  const hr2 = fieldByNum(rec2, 3);
  assert.equal(hr2.value, 150, 'sample: re-parsed heartRate value 150');

  // The byte ranges outside the edited message + trailing CRC are untouched.
  const ranges = [[rec.offset, rec.offset + rec.raw.length], [sample.length - 2, sample.length]];
  assertOnlyRangedDiffs(sample, encoded, ranges, 'sample: diffs confined to edited message + file CRC');
  pass('sample: encode(fit) after setField(heartRate=150) equals T13 canonical re-encoded file; re-parse clean');
}

// =============================================================================
// (2) Sample: TWO fields edited on the SAME message; encode still equals the
//     canonical re-encoded file (the re-encoding composes multiple edits).
// =============================================================================
{
  const sample = new Uint8Array(readFileSync(SAMPLE_PATH));
  const fit = parse(sample);
  const recIdx = 35;
  const rec = fit.messages[recIdx];

  // heartRate (field 3, u8, scale 1) → 150.
  setField(fit, recIdx, 3, 150);
  // altitude (field 2, u16 BE, scale 5, offset 500) → 999.8.
  setField(fit, recIdx, 2, 999.8);

  assert.equal(rec.dirty, true, 'sample: the edited message is dirty (after 2 edits)');
  // The 26-byte msg.raw must now have both the heartRate byte (in-msg 23)
  // AND the altitude bytes (in-msg 7-8) changed.
  assert.equal(rec.raw[23], 150, 'sample: heartRate byte 0x96 in msg.raw');
  // altitude raw 7499 = 0x1D4B, BE → bytes 1D 4B at in-msg 7-8.
  assert.deepEqual([rec.raw[7], rec.raw[8]], [0x1d, 0x4b], 'sample: altitude BE bytes 1D 4B in msg.raw');

  const encoded = encode(fit);
  const expected = buildEditedFileBytes(sample, [[rec.offset, rec.raw]]);
  assert.ok(bytesEqual(encoded, expected), 'sample: encode(fit) with 2 edits equals canonical re-encoded file');

  const fit2 = parse(encoded);
  assert.equal(fit2.messages.length, 4564, 'sample: encoded output re-parses to 4564 messages');
  assert.deepEqual(checkIntegrity(fit2), [], 'sample: encoded output has valid CRCs');

  const rec2 = fit2.messages[recIdx];
  const hr2 = fieldByNum(rec2, 3);
  const alt2 = fieldByNum(rec2, 2);
  assert.equal(hr2.value, 150, 'sample: re-parsed heartRate 150');
  assert.ok(Math.abs(alt2.value - 999.8) < 1e-9, 'sample: re-parsed altitude ≈ 999.8');
  pass('sample: encode(fit) after 2 edits on the same message equals canonical re-encoded file; re-parse clean');
}

// =============================================================================
// (3) Sample: TWO DIFFERENT messages edited; encode equals the canonical
//     double-edited file.
// =============================================================================
{
  const sample = new Uint8Array(readFileSync(SAMPLE_PATH));
  const fit = parse(sample);

  // First record (msgIndex 35) — heartRate → 150.
  const rec1Idx = 35;
  const rec1 = fit.messages[rec1Idx];
  setField(fit, rec1Idx, 3, 150);

  // Dev-carrying record (@991, 13 fields, BE) — heartRate → 150.
  // (From T12/T13 scratch: the @991 record has 13 fields including
  // temperature(13) sint8 at in-msg 5; heartRate is one of them.)
  const rec2Idx = fit.messages.findIndex(
    (m) => m.kind === 'data' && m.offset === 991 && m.definition.messageType === 20
  );
  assert.ok(rec2Idx > 0, 'sample: dev-carrying record @991 exists');
  const rec2 = fit.messages[rec2Idx];
  setField(fit, rec2Idx, 3, 150);

  // Both messages are dirty.
  assert.equal(rec1.dirty, true, 'sample: rec1 dirty');
  assert.equal(rec2.dirty, true, 'sample: rec2 dirty');
  const dirtyCount = fit.messages.filter((m) => m.dirty).length;
  assert.equal(dirtyCount, 2, 'sample: exactly 2 dirty messages');

  const encoded = encode(fit);
  const expected = buildEditedFileBytes(sample, [
    [rec1.offset, rec1.raw],
    [rec2.offset, rec2.raw],
  ]);
  assert.ok(bytesEqual(encoded, expected), 'sample: encode(fit) with 2 dirty messages equals canonical double-edited file');

  const fit2 = parse(encoded);
  assert.equal(fit2.messages.length, 4564, 'sample: encoded output re-parses to 4564 messages');
  assert.deepEqual(checkIntegrity(fit2), [], 'sample: encoded output has valid CRCs');

  // Both heartRates are 150 in the re-parsed file.
  const hr1 = fieldByNum(fit2.messages[rec1Idx], 3);
  const hr2 = fieldByNum(fit2.messages[rec2Idx], 3);
  assert.equal(hr1.value, 150, 'sample: re-parsed rec1 heartRate 150');
  assert.equal(hr2.value, 150, 'sample: re-parsed rec2 heartRate 150');

  // Diffs confined to the two edited messages + trailing CRC.
  const ranges = [
    [rec1.offset, rec1.offset + rec1.raw.length],
    [rec2.offset, rec2.offset + rec2.raw.length],
    [sample.length - 2, sample.length],
  ];
  assertOnlyRangedDiffs(sample, encoded, ranges, 'sample: diffs confined to the 2 edited messages + file CRC');
  pass('sample: encode(fit) after 2 edits on 2 different messages equals canonical double-edited file; re-parse clean');
}

// =============================================================================
// (4) Synthetic LE file (T13's buildFileSyntheticAll): mark one field in
//     each of the four data messages dirty; encode equals the canonical
//     spliced file. data0 (13 fields) re-encodes byte-identical to msg.raw.
// =============================================================================
{
  // Re-build the same synthetic file as T13 (same layout, same bytes).
  const def0 = Uint8Array.from([
    0x40, 0x00, 0x00, 0x00, 0x02, 0x0d,
    0x00, 0x01, 0x02, // f0: num 0, size 1, u8
    0x01, 0x02, 0x04, // f1: num 1, size 2, u16
    0x02, 0x01, 0x0a, // f2: num 2, size 1, u8z
    0x03, 0x02, 0x0b, // f3: num 3, size 2, u16z
    0x04, 0x04, 0x06, // f4: num 4, size 4, u32
    0x05, 0x04, 0x0c, // f5: num 5, size 4, u32z
    0x06, 0x02, 0x03, // f6: num 6, size 2, sint16
    0x07, 0x04, 0x05, // f7: num 7, size 4, sint32
    0x08, 0x04, 0x08, // f8: num 8, size 4, float32
    0x09, 0x08, 0x09, // f9: num 9, size 8, float64
    0x0a, 0x08, 0x0f, // f10: num 10, size 8, uint64
    0x0b, 0x08, 0x0e, // f11: num 11, size 8, sint64
    0x0c, 0x05, 0x07, // f12: num 12, size 5, string
  ]);
  const def1 = Uint8Array.from([
    0x41, 0x00, 0x01, 0x00, 0x03, 0x03,
    0x05, 0x02, 0x04, // f0: num 5, size 2, u16 (BE)
    0x06, 0x04, 0x06, // f1: num 6, size 4, u32 (BE)
    0x07, 0x00, 0x02, // f2: num 7, size 0, u8 (variable-length)
  ]);
  const def2 = Uint8Array.from([
    0x42, 0x00, 0x00, 0x00, 0x04, 0x02,
    0xfd, 0x01, 0x02, // f0: num 253, size 1, u8 (compressed ts)
    0x14, 0x02, 0x04, // f1: num 20, size 2, u16
  ]);
  const def3 = Uint8Array.from([
    0x63, 0x00, 0x00, 0x00, 0x05, 0x01,
    0x05, 0x01, 0x02, // f0: num 5, size 1, u8
    0x01, // numDevFields = 1
    0x07, 0x02, 0x01, // dev: number 7, size 2, index 1
  ]);

  const data0 = concat([
    Uint8Array.from([0x00]), // header: data, localType 0
    Uint8Array.from([0x07]), // f0 (u8) = 7
    Uint8Array.from([0x02, 0x01]), // f1 (u16) = 0x0102 LE
    Uint8Array.from([0x00]), // f2 (u8z) = 0
    Uint8Array.from([0x00, 0x00]), // f3 (u16z) = 0
    Uint8Array.from([0x06, 0x05, 0x04, 0x03]), // f4 (u32)
    Uint8Array.from([0x00, 0x00, 0x00, 0x00]), // f5 (u32z) = 0
    Uint8Array.from([0xff, 0xff]), // f6 (sint16) = -1
    Uint8Array.from([0xff, 0xff, 0xff, 0xff]), // f7 (sint32) = -1
    Uint8Array.from([0x00, 0x00, 0x60, 0x40]), // f8 (float32) = 3.5
    concat([u16LE(0), u16LE(0), u16LE(0), u16LE(0x4002)]), // f9 (float64) = 2.25
    concat([u16LE(0x2ff2), u16LE(0x73ce), u16LE(0x0b3a), u16LE(0x0000)]), // f10 (uint64)
    concat([u16LE(0xd00e), u16LE(0x8c31), u16LE(0xf4c5), u16LE(0xffff)]), // f11 (sint64)
    Uint8Array.from([0x61, 0x62, 0x00, 0x00, 0x00]), // f12 (string, size 5) = "ab"
  ]);
  const data1 = concat([
    Uint8Array.from([0x01]), // header: data, localType 1
    Uint8Array.from([0x12, 0x34]), // f0 (u16 BE) = 0x1234
    Uint8Array.from([0x0d, 0x0c, 0x0b, 0x0a]), // f1 (u32 BE) = 0x0d0c0b0a
    // f2 (u8, size 0) consumes no bytes
  ]);
  const data2 = Uint8Array.from([
    0x82, // header: data + compressed ts, localType 2
    0x35, // field 253: 1-byte compressed offset = 53 s
    0x01, 0x02, // field 20 (u16) = 0x0201 LE = 513
  ]);
  const data3 = Uint8Array.from([
    0x03, // header: data, localType 3
    0x09, // field 5 (u8) = 9
    0xaa, 0xbb, // developer field data (2 bytes)
  ]);

  const file = buildFitFile({
    headerSize: 12,
    protocolVersion: 0x20,
    profileVersion: 0x0882,
    messages: [def0, def1, def2, def3, data0, data1, data2, data3],
  });

  const fit = parse(file);
  // The synthetic file's messages: defs 0-3, data 4-7 (data0=4, data1=5, data2=6, data3=7).
  const d0 = fit.messages[4];
  const d1 = fit.messages[5];
  const d2 = fit.messages[6];
  const d3 = fit.messages[7];

  // --- (4a) data0: mark field 1 (u16 LE) dirty by editing its rawBytes.
  // The re-encoding must be byte-identical to msg.raw for data0 (13 fields,
  // all with concrete rawBytes).
  const f1 = fieldByNum(d0, 1);
  // Set a new value on field 1 (u16 LE): rawValue 0x1234 → bytes 34 12.
  const newRaw1 = new Uint8Array([0x34, 0x12]);
  f1.rawBytes = newRaw1;
  f1.rawValue = 0x1234;
  // Splice into msg.raw (mirroring T13's applyFieldEdit): in-msg offset of
  // field 1 = 1 (header) + 1 (f0 size 1) = 2.
  const inMsgOff1 = 2;
  d0.raw = concat([
    d0.raw.subarray(0, inMsgOff1),
    newRaw1,
    d0.raw.subarray(inMsgOff1 + 2),
  ]);
  d0.dirty = true;

  const encoded = encode(fit);
  const expected = buildEditedFileBytes(file, [[d0.offset, d0.raw]]);
  assert.ok(bytesEqual(encoded, expected), 'synthetic: encode(fit) with dirty data0 equals canonical spliced file');

  // The re-encoded data0 must equal d0.raw (the spliced 13-field message).
  const re0 = reEncodeDataMessage(d0);
  assert.ok(bytesEqual(re0, d0.raw), 'synthetic: reEncodeDataMessage(data0) === data0.raw (13-field byte-identical)');

  const fit2 = parse(encoded);
  assert.equal(fit2.messages.length, fit.messages.length, 'synthetic: encoded output re-parses to same message count');
  assert.deepEqual(checkIntegrity(fit2), [], 'synthetic: encoded output has valid CRCs');
  const f1_2 = fieldByNum(fit2.messages[4], 1);
  assert.equal(f1_2.rawValue, 0x1234, 'synthetic: re-parsed data0 field 1 rawValue 0x1234');

  // --- (4b) data1 (BE): mark field 0 (u16 BE) dirty.
  const f0be = fieldByNum(d1, 5); // num 5, u16 BE
  const newRawBe = new Uint8Array([0x12, 0x34]); // 0x1234 BE
  f0be.rawBytes = newRawBe;
  f0be.rawValue = 0x1234;
  // in-msg offset of field 0 = 1 (after header).
  const inMsgOffBe = 1;
  d1.raw = concat([
    d1.raw.subarray(0, inMsgOffBe),
    newRawBe,
    d1.raw.subarray(inMsgOffBe + 2),
  ]);
  d1.dirty = true;

  const encoded2 = encode(fit);
  const expected2 = buildEditedFileBytes(file, [
    [d0.offset, d0.raw],
    [d1.offset, d1.raw],
  ]);
  assert.ok(bytesEqual(encoded2, expected2), 'synthetic: encode(fit) with dirty data0+data1 equals canonical double-spliced file');

  const re1 = reEncodeDataMessage(d1);
  assert.ok(bytesEqual(re1, d1.raw), 'synthetic: reEncodeDataMessage(data1 BE) === data1.raw (BE bytes 12 34)');

  // --- (4c) data2 (compressed-ts): mark field 20 (u16 LE) dirty.
  const f20 = fieldByNum(d2, 20);
  const newRaw20 = new Uint8Array([0x34, 0x12]); // 0x1234 LE
  f20.rawBytes = newRaw20;
  f20.rawValue = 0x1234;
  // in-msg offset of field 20 = 1 (header) + 1 (ts size 1) = 2.
  const inMsgOff20 = 2;
  d2.raw = concat([
    d2.raw.subarray(0, inMsgOff20),
    newRaw20,
    d2.raw.subarray(inMsgOff20 + 2),
  ]);
  d2.dirty = true;

  const encoded3 = encode(fit);
  const expected3 = buildEditedFileBytes(file, [
    [d0.offset, d0.raw],
    [d1.offset, d1.raw],
    [d2.offset, d2.raw],
  ]);
  assert.ok(bytesEqual(encoded3, expected3), 'synthetic: encode(fit) with dirty data0+data1+data2 equals canonical triple-spliced file');

  const re2 = reEncodeDataMessage(d2);
  assert.ok(bytesEqual(re2, d2.raw), 'synthetic: reEncodeDataMessage(data2 compressed-ts) === data2.raw (ts byte 0x35 preserved)');

  // --- (4d) data3 (dev block): mark field 5 (u8) dirty.
  const f5 = fieldByNum(d3, 5);
  const newRaw5 = new Uint8Array([0x42]);
  f5.rawBytes = newRaw5;
  f5.rawValue = 0x42;
  // in-msg offset of field 5 = 1 (after header).
  const inMsgOff5 = 1;
  d3.raw = concat([
    d3.raw.subarray(0, inMsgOff5),
    newRaw5,
    d3.raw.subarray(inMsgOff5 + 1),
  ]);
  d3.dirty = true;

  const encoded4 = encode(fit);
  const expected4 = buildEditedFileBytes(file, [
    [d0.offset, d0.raw],
    [d1.offset, d1.raw],
    [d2.offset, d2.raw],
    [d3.offset, d3.raw],
  ]);
  assert.ok(bytesEqual(encoded4, expected4), 'synthetic: encode(fit) with all 4 dirty data messages equals canonical 4-way spliced file');

  const re3 = reEncodeDataMessage(d3);
  assert.ok(bytesEqual(re3, d3.raw), 'synthetic: reEncodeDataMessage(data3 dev block) === data3.raw (dev bytes aa bb preserved)');

  // Re-parse the 4-way encoded output: must be clean.
  const fit4 = parse(encoded4);
  assert.deepEqual(checkIntegrity(fit4), [], 'synthetic: 4-way encoded output has valid CRCs');
  pass('synthetic: all 4 dirty data messages re-encode byte-identical to msg.raw; encode equals canonical spliced file; re-parse clean');
}

// =============================================================================
// (5) Hand-computed 3-field message: u16 LE, u8, u32 (bit-packed parent).
//     reEncodeDataMessage must match a hand-built byte sequence.
// =============================================================================
{
  // Minimal definition: 3 fields, all LE, localType 0.
  const defFields = [
    { number: 10, size: 2, baseType: 0x04, baseTypeRaw: 0x04, scale: 1, offset: 0, endianness: 'le', devId: null }, // u16 LE
    { number: 11, size: 1, baseType: 0x02, baseTypeRaw: 0x02, scale: 1, offset: 0, endianness: 'le', devId: null }, // u8
    { number: 12, size: 4, baseType: 0x06, baseTypeRaw: 0x06, scale: null, offset: null, endianness: 'le', devId: null }, // u32 (bit-packed parent, scale/offset null)
  ];
  const definition = {
    raw: new Uint8Array(0),
    offset: 0,
    localType: 0,
    reserved: 0,
    architecture: 0, // LE
    endianness: 'le',
    messageType: 0x0600, // unknown
    numFields: 3,
    fields: defFields,
    developerFields: [],
    size: 0,
  };

  // Data message: header byte 0x00 (data, localType 0, no compressed ts).
  // Fields in wire order:
  //   f0 (u16 LE) rawBytes = 0x12 0x34 → rawValue 0x3412 (LE) = 13330.
  //   f1 (u8)     rawBytes = 0x7F       → rawValue 0x7F = 127.
  //   f2 (u32)    rawBytes = 0x0A 0x0B 0x0C 0x0D → rawValue 0x0D0C0B0A (LE) = 2205396266.
  const fields = [
    { index: 0, def: defFields[0], rawBytes: new Uint8Array([0x12, 0x34]), rawValue: 0x3412, value: 0x3412 },
    { index: 1, def: defFields[1], rawBytes: new Uint8Array([0x7f]), rawValue: 0x7f, value: 0x7f },
    { index: 2, def: defFields[2], rawBytes: new Uint8Array([0x0a, 0x0b, 0x0c, 0x0d]), rawValue: 0x0d0c0b0a, value: 0x0d0c0b0a },
  ];
  const msg = {
    // raw: the 1 (header) + 2 + 1 + 4 = 8-byte message.
    raw: new Uint8Array([0x00, 0x12, 0x34, 0x7f, 0x0a, 0x0b, 0x0c, 0x0d]),
    offset: 0,
    localType: 0,
    compressedTimestamp: false,
    definition,
    fields,
    dirty: true,
  };

  const re = reEncodeDataMessage(msg);
  // Expected: 0x00 (header) + 12 34 (u16 LE) + 7f (u8) + 0a 0b 0c 0d (u32).
  const expected = new Uint8Array([0x00, 0x12, 0x34, 0x7f, 0x0a, 0x0b, 0x0c, 0x0d]);
  assert.ok(bytesEqual(re, expected), 'hand-computed: reEncodeDataMessage matches hand-built 8-byte sequence');
  assert.ok(bytesEqual(re, msg.raw), 'hand-computed: reEncodeDataMessage === msg.raw (byte-identical)');
  pass('hand-computed: 3-field message (u16 LE, u8, u32 bit-packed) re-encodes to the exact hand-built byte sequence');
}

// =============================================================================
// (6) Dirty message with a developer block: the re-encoding keeps dev bytes
//     unchanged (they are not editable; rawBytes is the source of truth).
// =============================================================================
{
  // 1 regular field (u8) + 1 dev field (size 2), LE, localType 0.
  const defFields = [
    { number: 5, size: 1, baseType: 0x02, baseTypeRaw: 0x02, scale: 1, offset: 0, endianness: 'le', devId: null },
  ];
  const definition = {
    raw: new Uint8Array(0),
    offset: 0,
    localType: 0,
    reserved: 0,
    architecture: 0,
    endianness: 'le',
    messageType: 0x0700,
    numFields: 1,
    fields: defFields,
    developerFields: [{ number: 7, size: 2, index: 1 }],
    size: 0,
  };
  const fields = [
    { index: 0, def: defFields[0], rawBytes: new Uint8Array([0x2a]), rawValue: 0x2a, value: 0x2a },
    { index: 1, def: definition.developerFields[0], rawBytes: new Uint8Array([0xde, 0xad]), rawValue: new Uint8Array([0xde, 0xad]), value: new Uint8Array([0xde, 0xad]), isDeveloper: true },
  ];
  const msg = {
    raw: new Uint8Array([0x00, 0x2a, 0xde, 0xad]),
    offset: 0,
    localType: 0,
    compressedTimestamp: false,
    definition,
    fields,
    dirty: true,
  };
  const re = reEncodeDataMessage(msg);
  // Expected: 0x00 (header) + 2a (u8) + de ad (dev 2 bytes).
  const expected = new Uint8Array([0x00, 0x2a, 0xde, 0xad]);
  assert.ok(bytesEqual(re, expected), 'dev-block: reEncodeDataMessage keeps dev bytes de ad unchanged');
  assert.ok(bytesEqual(re, msg.raw), 'dev-block: reEncodeDataMessage === msg.raw');
  pass('dev-block: dirty message with a developer block re-encodes dev bytes unchanged (rawBytes is the source of truth)');
}

// =============================================================================
// (7) Dirty compressed-timestamp message: the 253 field re-encodes rawValue
//     (relative seconds) to the same 1-byte form; the rest is byte-identical.
// =============================================================================
{
  // 2 fields: 253 (u8, size 1, compressed ts) + 20 (u16, size 2), LE, localType 2.
  const defFields = [
    { number: 253, size: 1, baseType: 0x02, baseTypeRaw: 0x02, scale: 1, offset: 0, endianness: 'le', devId: null },
    { number: 20, size: 2, baseType: 0x04, baseTypeRaw: 0x04, scale: 1, offset: 0, endianness: 'le', devId: null },
  ];
  const definition = {
    raw: new Uint8Array(0),
    offset: 0,
    localType: 2,
    reserved: 0,
    architecture: 0,
    endianness: 'le',
    messageType: 0x0800,
    numFields: 2,
    fields: defFields,
    developerFields: [],
    size: 0,
  };
  const fields = [
    // 253: rawValue = 53 (relative seconds); rawBytes = 0x35 (1-byte form).
    { index: 0, def: defFields[0], rawBytes: new Uint8Array([0x35]), rawValue: 53, value: null },
    // 20: rawValue 0x0201 LE = 513; rawBytes = 01 02.
    { index: 1, def: defFields[1], rawBytes: new Uint8Array([0x01, 0x02]), rawValue: 0x0201, value: 0x0201 },
  ];
  const msg = {
    raw: new Uint8Array([0x82, 0x35, 0x01, 0x02]),
    offset: 0,
    localType: 2,
    compressedTimestamp: true,
    definition,
    fields,
    dirty: true,
  };
  const re = reEncodeDataMessage(msg);
  // Expected: 0x82 (header: compressed + LE + localType 2) + 35 (253, 53s) + 01 02 (u16 LE 0x0201).
  const expected = new Uint8Array([0x82, 0x35, 0x01, 0x02]);
  assert.ok(bytesEqual(re, expected), 'compressed-ts: reEncodeDataMessage matches expected 4-byte sequence (0x82 35 01 02)');
  assert.ok(bytesEqual(re, msg.raw), 'compressed-ts: reEncodeDataMessage === msg.raw');

  // Also: a 2-byte compressed-ts (12-bit) form. rawValue 0x0842 = 2114 (≤ 0x0fff).
  // Layout: byte0 = 0x42, byte1 = ((2114 >> 8) & 0x0f) << 4 = (0x08 & 0x0f) << 4 = 0x80.
  const def2Fields = [
    { number: 253, size: 2, baseType: 0x02, baseTypeRaw: 0x02, scale: 1, offset: 0, endianness: 'le', devId: null },
    { number: 20, size: 2, baseType: 0x04, baseTypeRaw: 0x04, scale: 1, offset: 0, endianness: 'le', devId: null },
  ];
  const def2 = { ...definition, localType: 3, fields: def2Fields, developerFields: [] };
  const f2 = [
    { index: 0, def: def2Fields[0], rawBytes: new Uint8Array([0x42, 0x80]), rawValue: 0x0842, value: null },
    { index: 1, def: def2Fields[1], rawBytes: new Uint8Array([0x01, 0x02]), rawValue: 0x0201, value: 0x0201 },
  ];
  const msg2 = {
    raw: new Uint8Array([0x83, 0x42, 0x80, 0x01, 0x02]),
    offset: 0,
    localType: 3,
    compressedTimestamp: true,
    definition: def2,
    fields: f2,
    dirty: true,
  };
  const re2 = reEncodeDataMessage(msg2);
  const expected2 = new Uint8Array([0x83, 0x42, 0x80, 0x01, 0x02]);
  assert.ok(bytesEqual(re2, expected2), 'compressed-ts (2-byte 12-bit): reEncodeDataMessage matches expected 5-byte sequence');
  assert.ok(bytesEqual(re2, msg2.raw), 'compressed-ts (2-byte): reEncodeDataMessage === msg2.raw');
  pass('compressed-ts: dirty 253 re-encodes rawValue (1-byte 7-bit + 2-byte 12-bit) to the same wire; rest byte-identical');
}

// =============================================================================
// (8) 64-bit field on a dirty message: rawValue is a Number (lost precision)
//     but rawBytes holds the exact wire. Re-encoding must copy rawBytes
//     unchanged (NOT re-derive from rawValue).
// =============================================================================
{
  // 1 field: uint64 (base 0x0f), size 8, LE, localType 0.
  const defFields = [
    { number: 30, size: 8, baseType: 0x0f, baseTypeRaw: 0x0f, scale: 1, offset: 0, endianness: 'le', devId: null },
  ];
  const definition = {
    raw: new Uint8Array(0),
    offset: 0,
    localType: 0,
    reserved: 0,
    architecture: 0,
    endianness: 'le',
    messageType: 0x0900,
    numFields: 1,
    fields: defFields,
    developerFields: [],
    size: 0,
  };
  // The 8-byte wire: 0x01 0x02 0x03 0x04 0x05 0x06 0x07 0x08 (LE u64).
  // The true u64 value is 0x0807060504030201 = 5837366993994857473, which
  // exceeds Number.MAX_SAFE_INTEGER (2^53-1 ≈ 9.007e15), so the parser's
  // Number(rawValue) has lost precision. But rawBytes holds the exact wire.
  const wire = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]);
  const rawValueAsNumber = Number(BigInt('0x0807060504030201')); // lossy
  const fields = [
    { index: 0, def: defFields[0], rawBytes: wire, rawValue: rawValueAsNumber, value: rawValueAsNumber },
  ];
  const msg = {
    raw: new Uint8Array([0x00, ...wire]),
    offset: 0,
    localType: 0,
    compressedTimestamp: false,
    definition,
    fields,
    dirty: true,
  };
  const re = reEncodeDataMessage(msg);
  // The re-encoding must be byte-identical to msg.raw (the 8-byte wire is
  // copied from rawBytes, NOT re-derived from the lossy Number rawValue).
  const expected = new Uint8Array([0x00, ...wire]);
  assert.ok(bytesEqual(re, expected), '64-bit: reEncodeDataMessage copies rawBytes unchanged (8-byte wire preserved)');
  assert.ok(bytesEqual(re, msg.raw), '64-bit: reEncodeDataMessage === msg.raw');
  // Sanity: rawValueAsNumber has lost precision (differs from the true value).
  assert.notEqual(BigInt(Math.trunc(rawValueAsNumber)), BigInt('0x0807060504030201'), '64-bit: Number rawValue has lost precision (as expected)');
  pass('64-bit: dirty u64 field re-encodes from rawBytes (exact wire), not from the lossy Number rawValue');
}

// =============================================================================
// (9) Size-0 field on a dirty message (pre-set dirty flag on an unedited
//     field): the re-encoding emits 0 bytes for that field (variable-length).
// =============================================================================
{
  // 2 fields: f0 (u8, size 1) + f1 (u8, size 0 = variable-length), LE, localType 0.
  const defFields = [
    { number: 40, size: 1, baseType: 0x02, baseTypeRaw: 0x02, scale: 1, offset: 0, endianness: 'le', devId: null },
    { number: 41, size: 0, baseType: 0x02, baseTypeRaw: 0x02, scale: null, offset: null, endianness: 'le', devId: null },
  ];
  const definition = {
    raw: new Uint8Array(0),
    offset: 0,
    localType: 0,
    reserved: 0,
    architecture: 0,
    endianness: 'le',
    messageType: 0x0a00,
    numFields: 2,
    fields: defFields,
    developerFields: [],
    size: 0,
  };
  const fields = [
    { index: 0, def: defFields[0], rawBytes: new Uint8Array([0x05]), rawValue: 0x05, value: 0x05 },
    { index: 1, def: defFields[1], rawBytes: new Uint8Array(0), rawValue: null, value: null },
  ];
  const msg = {
    raw: new Uint8Array([0x00, 0x05]), // header + f0 (1 byte); f1 (size 0) emits nothing.
    offset: 0,
    localType: 0,
    compressedTimestamp: false,
    definition,
    fields,
    dirty: true,
  };
  const re = reEncodeDataMessage(msg);
  // Expected: 0x00 (header) + 05 (f0 u8). f1 (size 0) emits 0 bytes.
  const expected = new Uint8Array([0x00, 0x05]);
  assert.ok(bytesEqual(re, expected), 'size-0: reEncodeDataMessage emits 0 bytes for the size-0 field');
  assert.ok(bytesEqual(re, msg.raw), 'size-0: reEncodeDataMessage === msg.raw');
  pass('size-0: dirty message with a variable-length (size 0) field re-encodes 0 bytes for it (matches the parser walk)');
}

// =============================================================================
// (10) Error paths.
// =============================================================================
{
  // (10a) Dirty definition message: only data messages are editable.
  const defMsg = {
    kind: 'definition',
    dirty: true,
    raw: new Uint8Array([0x40, 0x00]),
    offset: 0,
    localType: 0,
    // No fields array (definitions don't carry FieldData).
  };
  const fitDef = {
    header: { size: 12, protocolVersion: 0x20, profileVersion: 0x0882, dataSize: 2, dataCrc: null },
    messages: [defMsg],
    raw: new Uint8Array(0),
    fileCrc: null,
    warnings: [],
  };
  assert.throws(() => encode(fitDef), RangeError, 'dirty definition: encode throws RangeError');

  // (10b) reEncodeDataMessage with missing msg → TypeError.
  assert.throws(() => reEncodeDataMessage(null), TypeError, 'missing msg: TypeError');
  assert.throws(() => reEncodeDataMessage({}), TypeError, 'missing definition: TypeError');

  // (10c) reEncodeDataMessage with missing definition.fields → TypeError.
  assert.throws(
    () => reEncodeDataMessage({ localType: 0, compressedTimestamp: false, fields: [], definition: { fields: null } }),
    TypeError,
    'missing definition.fields: TypeError'
  );

  // (10d) reEncodeDataMessage with missing msg.fields → TypeError.
  assert.throws(
    () =>
      reEncodeDataMessage({
        localType: 0,
        compressedTimestamp: false,
        fields: null,
        definition: { fields: [], developerFields: [] },
      }),
    TypeError,
    'missing msg.fields: TypeError'
  );

  // (10e) localType out of range → RangeError.
  assert.throws(
    () =>
      reEncodeDataMessage({
        localType: 16,
        compressedTimestamp: false,
        fields: [],
        definition: { fields: [], developerFields: [] },
      }),
    RangeError,
    'localType 16: RangeError'
  );

  // (10f) Compressed 253 with negative rawValue → RangeError.
  const defTs = {
    number: 253,
    size: 1,
    baseType: 0x02,
    baseTypeRaw: 0x02,
    scale: 1,
    offset: 0,
    endianness: 'le',
    devId: null,
  };
  assert.throws(
    () =>
      reEncodeDataMessage({
        localType: 0,
        compressedTimestamp: true,
        fields: [{ index: 0, def: defTs, rawBytes: new Uint8Array([0]), rawValue: -1, value: null }],
        definition: { fields: [defTs], developerFields: [] },
        raw: new Uint8Array([0x80, 0x00]),
      }),
    RangeError,
    'compressed ts negative rawValue: RangeError'
  );

  // (10g) Compressed 253 (1-byte) with rawValue > 0x7f → RangeError.
  assert.throws(
    () =>
      reEncodeDataMessage({
        localType: 0,
        compressedTimestamp: true,
        fields: [{ index: 0, def: defTs, rawBytes: new Uint8Array([0x80]), rawValue: 0x100, value: null }],
        definition: { fields: [defTs], developerFields: [] },
        raw: new Uint8Array([0x80, 0x00]),
      }),
    RangeError,
    'compressed ts 1-byte overflow: RangeError'
  );

  // (10h) rawBytes length mismatch → RangeError.
  const defU8 = { number: 50, size: 1, baseType: 0x02, baseTypeRaw: 0x02, scale: 1, offset: 0, endianness: 'le', devId: null };
  assert.throws(
    () =>
      reEncodeDataMessage({
        localType: 0,
        compressedTimestamp: false,
        fields: [{ index: 0, def: defU8, rawBytes: new Uint8Array([0x01, 0x02]), rawValue: 0x0102, value: 0x0102 }],
        definition: { fields: [defU8], developerFields: [] },
        raw: new Uint8Array([0x00, 0x01]),
      }),
    RangeError,
    'rawBytes length mismatch: RangeError'
  );

  // (10i) Walk-total vs msg.raw mismatch → RangeError.
  // A message whose msg.raw is 3 bytes but the field walk ends at 2.
  assert.throws(
    () =>
      reEncodeDataMessage({
        localType: 0,
        compressedTimestamp: false,
        fields: [{ index: 0, def: defU8, rawBytes: new Uint8Array([0x01]), rawValue: 0x01, value: 0x01 }],
        definition: { fields: [defU8], developerFields: [] },
        raw: new Uint8Array([0x00, 0x01, 0x02]), // 3 bytes; walk ends at 2.
      }),
    RangeError,
    'walk-total vs msg.raw mismatch: RangeError'
  );
  pass('error paths: dirty definition (RangeError), missing msg/fields (TypeError), localType/compressed-ts/rawBytes/walk (RangeError)');
}

// =============================================================================
console.log(`\nT14: ${checks} checks passed.`);