// T07 — Parser: data messages, compressed timestamps, bit-packing.
//
// Layers (mirrors the T06 test structure):
//   1. data-header byte classification + decode
//   2. synthetic normal record (BE) — full field decode w/ scale/offset
//   3. synthetic LE record — little-endian multi-byte reads
//   4. size-0 (variable-length) field
//   5. string field (base-type 0x07)
//   6. compressed timestamps (1/2/3 byte) + TFE resolution + fallback
//   7. bit-packed component expansion (LSB-first)
//   8. error handling (every malformed input throws RangeError)
//   9. the real sample file — walked end-to-end (4538 data messages, 4398
//      records) with static expected-value pins on the record decodes
//
// Uses stdlib only (node:assert, node:fs, node:readline). Layer 9 expectations
// are frozen static values — no external material is needed at test time.

import assert from 'node:assert';
import fs from 'node:fs';

import {
  isDataMessageByte,
  isCompressedTimestampByte,
  decodeMessageHeaderByte,
  readCompressedTimestamp,
  parseDataMessage,
  parseDefinitionMessage,
  expandBitPackedComponents,
} from '../app/js/parser.js';
import { getFieldInfo } from '../app/js/profile.js';

// --- byte-building helpers (big/little endian, two's-complement safe) -------
function beU16(n) { return [(n >>> 8) & 0xff, n & 0xff]; }
function beU32(n) { return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]; }
function leU16(n) { return [n & 0xff, (n >>> 8) & 0xff]; }
function leU32(n) { return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]; }
function beF32(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setFloat32(0, n, false);
  return Array.from(b);
}
function cat(...arrs) { const out = []; for (const a of arrs) for (const x of a) out.push(x); return out; }

function near(a, b, eps = 1e-9) { return Math.abs(a - b) <= eps; }

// ===========================================================================
// 1. Data-header byte classification + decode
// ===========================================================================

// 1a. isDataMessageByte: bit 6 clear => data (both plain and compressed).
assert.strictEqual(isDataMessageByte(0x00), true, '0x00 plain data');
assert.strictEqual(isDataMessageByte(0x0f), true, '0x0f plain data localType 15');
assert.strictEqual(isDataMessageByte(0x80), true, '0x80 compressed, localType 0');
assert.strictEqual(isDataMessageByte(0x9f), true, '0x9f compressed, localType 15');
assert.strictEqual(isDataMessageByte(0x20), true, '0x20 (BE, localType 0) data');
assert.strictEqual(isDataMessageByte(0x30), true, '0x30 (BE, localType 0) data');

// 1b. isDataMessageByte: bit 6 set => definition (NOT data).
assert.strictEqual(isDataMessageByte(0x40), false, '0x40 definition');
assert.strictEqual(isDataMessageByte(0x42), false, '0x42 definition localType 2');
assert.strictEqual(isDataMessageByte(0x60), false, '0x60 definition localType 0');
assert.strictEqual(isDataMessageByte(0x7f), false, '0x7f definition localType 15');

// 1c. isDataMessageByte: non-bytes / out of range => false (never throw).
assert.strictEqual(isDataMessageByte(-1), false, 'negative => false');
assert.strictEqual(isDataMessageByte(256), false, '256 => false');
assert.strictEqual(isDataMessageByte(1.5), false, 'non-integer => false');
assert.strictEqual(isDataMessageByte(NaN), false, 'NaN => false');
assert.strictEqual(isDataMessageByte('0x10'), false, 'string => false');
assert.strictEqual(isDataMessageByte(null), false, 'null => false');

// 1d. isCompressedTimestampByte: bit 7 set AND bit 6 clear.
assert.strictEqual(isCompressedTimestampByte(0x80), true, '0x80 compressed');
assert.strictEqual(isCompressedTimestampByte(0x82), true, '0x82 compressed localType 2');
assert.strictEqual(isCompressedTimestampByte(0xa0), true, '0xa0 compressed BE localType 0');
assert.strictEqual(isCompressedTimestampByte(0xa2), true, '0xa2 compressed BE localType 2');
assert.strictEqual(isCompressedTimestampByte(0x00), false, '0x00 plain, not compressed');
assert.strictEqual(isCompressedTimestampByte(0x20), false, '0x20 BE plain, not compressed');
// bit 7 set + bit 6 set is NOT valid data: bit 6 set marks a definition
// message (T06 rule), so these are definitions, not compressed data.
assert.strictEqual(isCompressedTimestampByte(0xc0), false, '0xc0 bit6 set => definition, not compressed data');
assert.strictEqual(isCompressedTimestampByte(0xc2), false, '0xc2 bit6 set => definition, not compressed data');
assert.strictEqual(isCompressedTimestampByte(-1), false, 'negative => false');
assert.strictEqual(isCompressedTimestampByte(1.5), false, 'non-integer => false');

// 1e. decodeMessageHeaderByte: fields.
assert.deepStrictEqual(decodeMessageHeaderByte(0x00), { compressedTimestamp: false, architecture: 0, localType: 0 }, '0x00');
assert.deepStrictEqual(decodeMessageHeaderByte(0x02), { compressedTimestamp: false, architecture: 0, localType: 2 }, '0x02');
assert.deepStrictEqual(decodeMessageHeaderByte(0x20), { compressedTimestamp: false, architecture: 1, localType: 0 }, '0x20 BE');
assert.deepStrictEqual(decodeMessageHeaderByte(0x23), { compressedTimestamp: false, architecture: 1, localType: 3 }, '0x23 BE');
assert.deepStrictEqual(decodeMessageHeaderByte(0x80), { compressedTimestamp: true, architecture: 0, localType: 0 }, '0x80 compressed');
assert.deepStrictEqual(decodeMessageHeaderByte(0x82), { compressedTimestamp: true, architecture: 0, localType: 2 }, '0x82 compressed');
assert.deepStrictEqual(decodeMessageHeaderByte(0xa2), { compressedTimestamp: true, architecture: 1, localType: 2 }, '0xa2 compressed BE');
assert.deepStrictEqual(decodeMessageHeaderByte(0xc0), { compressedTimestamp: true, architecture: 2, localType: 0 }, '0xc0 bits 6-5 = 10');
assert.deepStrictEqual(decodeMessageHeaderByte(0xe0), { compressedTimestamp: true, architecture: 3, localType: 0 }, '0xe0 bits 6-5 = 11');

// 1f. decodeMessageHeaderByte: bad input => RangeError.
assert.throws(() => decodeMessageHeaderByte(-1), RangeError, 'negative');
assert.throws(() => decodeMessageHeaderByte(256), RangeError, '256');
assert.throws(() => decodeMessageHeaderByte(1.5), RangeError, 'non-integer');
assert.throws(() => decodeMessageHeaderByte('0x10'), RangeError, 'string');
assert.throws(() => decodeMessageHeaderByte(NaN), RangeError, 'NaN');

// ===========================================================================
// 2. Synthetic normal record (big-endian) — full field decode w/ scale/offset
// ===========================================================================

// A faithful analog of the sample's record (20) definition: localType 2,
// 9 fields in wire order. Big-endian (arch 1).
const recDef = new Uint8Array(cat(
  [0x42],                 // header: 0x40 | localType 2
  [0x00],                 // reserved
  [0x01],                 // arch BE
  beU16(20),             // message 20
  [0x09],                 // numFields 9
  [0xfd, 0x04, 0x86],   // 253 timestamp u32 (BE flag)
  [0x09, 0x02, 0x83],   // 9   grade     s16
  [0x02, 0x02, 0x84],   // 2   altitude  u16
  [0x06, 0x02, 0x84],   // 6   speed     u16
  [0x00, 0x04, 0x85],   // 0   posLat    s32
  [0x01, 0x04, 0x85],   // 1   posLong   s32
  [0x05, 0x04, 0x86],   // 5   distance  u32
  [0x03, 0x01, 0x02],   // 3   heartRate u8
  [0x07, 0x02, 0x84],   // 7   power     u16
));

const recData = new Uint8Array(cat(
  [0x02],                 // data header: plain, BE (arch 1 => bit5), localType 2 => 0x22
  beU32(2000000),        // 253 timestamp (absolute epoch, scale 1)
  beU16(500),            // 9   grade (s16)  -> /100
  beU16(10089),          // 2   altitude (u16) -> /5 - 500
  beU16(2749),           // 6   speed (u16)    -> /1000
  beU32(478825323),      // 0   posLat (s32)
  beU32(-1254183759),    // 1   posLong (s32)
  beU32(422),            // 5   distance (u32) -> /100
  [0x45],                // 3   heartRate (u8) = 69
  beU16(250),            // 7   power (u16)
));

// Concatenate def + data into one buffer (mirrors the file layout), then parse.
const recBuf = new Uint8Array(cat(Array.from(recDef), Array.from(recData)));
const recParsedDef = parseDefinitionMessage(recBuf, 0);
const recParsed = parseDataMessage(recBuf, recParsedDef.size, recParsedDef, { timeFromEpoch: null, warnings: [] });

assert.strictEqual(recParsedDef.localType, 2, 'def localType 2');
assert.strictEqual(recParsedDef.endianness, 'be', 'def endianness be');
assert.strictEqual(recParsedDef.messageType, 20, 'def message 20');
assert.strictEqual(recParsedDef.numFields, 9, 'def 9 fields');
assert.strictEqual(recParsed.localType, 2, 'data localType 2');
assert.strictEqual(recParsed.compressedTimestamp, false, 'data not compressed');
assert.strictEqual(recParsed.dirty, false, 'data dirty false');
assert.strictEqual(recParsed.fields.length, 9, 'data 9 fields');
// raw slice covers header + all 25 data bytes = 26 bytes total.
assert.strictEqual(recParsed.raw.length, 26, 'data raw length 26');
assert.strictEqual(recParsed.offset, recParsedDef.size, 'data offset = def size');

const f253 = recParsed.fields[0];
const f9 = recParsed.fields[1];
const f2 = recParsed.fields[2];
const f6 = recParsed.fields[3];
const f0 = recParsed.fields[4];
const f1 = recParsed.fields[5];
const f5 = recParsed.fields[6];
const f3 = recParsed.fields[7];
const f7 = recParsed.fields[8];

assert.strictEqual(f253.def.number, 253, 'field 0 is timestamp');
assert.strictEqual(f253.rawValue, 2000000, 'timestamp raw');
assert.strictEqual(f253.value, 2000000, 'timestamp value (scale 1)');

assert.strictEqual(f9.def.number, 9, 'field 1 is grade');
assert.strictEqual(f9.rawValue, 500, 'grade raw s16');
assert.ok(near(f9.value, 5.0), `grade value /100 = ${f9.value}`);

assert.strictEqual(f2.def.number, 2, 'field 2 is altitude');
assert.strictEqual(f2.rawValue, 10089, 'altitude raw u16');
assert.ok(near(f2.value, 1517.8), `altitude value /5-500 = ${f2.value}`);

assert.strictEqual(f6.def.number, 6, 'field 3 is speed');
assert.strictEqual(f6.rawValue, 2749, 'speed raw u16');
assert.ok(near(f6.value, 2.749), `speed value /1000 = ${f6.value}`);

assert.strictEqual(f0.def.number, 0, 'field 4 is posLat');
assert.strictEqual(f0.rawValue, 478825323, 'posLat raw s32');
assert.strictEqual(f0.value, 478825323, 'posLat value (scale 1)');

assert.strictEqual(f1.def.number, 1, 'field 5 is posLong');
assert.strictEqual(f1.rawValue, -1254183759, 'posLong raw s32 (negative)');
assert.strictEqual(f1.value, -1254183759, 'posLong value (scale 1)');

assert.strictEqual(f5.def.number, 5, 'field 6 is distance');
assert.strictEqual(f5.rawValue, 422, 'distance raw u32');
assert.ok(near(f5.value, 4.22), `distance value /100 = ${f5.value}`);

assert.strictEqual(f3.def.number, 3, 'field 7 is heartRate');
assert.strictEqual(f3.rawValue, 69, 'heartRate raw u8');
assert.strictEqual(f3.value, 69, 'heartRate value (scale 1)');

assert.strictEqual(f7.def.number, 7, 'field 8 is power');
assert.strictEqual(f7.rawValue, 250, 'power raw u16');
assert.strictEqual(f7.value, 250, 'power value (scale 1)');

// rawBytes for each field must match the source bytes exactly.
assert.deepStrictEqual(Array.from(f253.rawBytes), beU32(2000000), 'timestamp rawBytes');
assert.deepStrictEqual(Array.from(f2.rawBytes), beU16(10089), 'altitude rawBytes');
assert.deepStrictEqual(Array.from(f3.rawBytes), [0x45], 'heartRate rawBytes');

// ===========================================================================
// 2b. Synthetic Z-type fields (uint8z/uint16z/uint32z) — zero is the
//     "not set" (invalid) sentinel, mirroring the FIT profile reference.
// ===========================================================================
//
// The FIT profile reference's BaseTypeDefinitions marks the "z" (zero) variants with
// invalid = 0 (NOT 0xFF like their non-z siblings): a raw value of 0 means
// "not set" and must decode to null. The sample file's Z fields live in
// message 0 (file_id, field 3, uint32z) and message 23 (event, fields 3 &
// 21) — NOT in message 20 (records) — so the record-only cross-validation
// (9c) never compares them; this synthetic vector is the direct check.
// Message 250 is unknown to the profile (scale 1 / offset 0), so a non-zero
// raw value decodes to value === raw.

const zDef = new Uint8Array(cat(
  [0x40],                 // header: 0x40 | localType 0
  [0x00],                 // reserved
  [0x01],                 // arch BE
  beU16(250),            // message 250 (unknown to profile -> scale 1, offset 0)
  [0x03],                 // numFields 3
  [0x00, 0x01, 0x0a],   // 0  a  u8z  (1 byte, no endian flag)
  [0x01, 0x02, 0x8b],   // 1  b  u16z (2 bytes, BE flag)
  [0x02, 0x04, 0x8c],   // 2  c  u32z (4 bytes, BE flag)
));

// All-zero payload: every Z field is "not set" -> value must be null.
const zZero = new Uint8Array(cat(
  [0x20],                 // data header: plain, BE (bit5 => 0x20), localType 0
  [0x00],                // 0  u8z  = 0  (invalid)
  [0x00, 0x00],         // 1  u16z = 0  (invalid)
  [0x00, 0x00, 0x00, 0x00], // 2  u32z = 0 (invalid)
));

// Non-zero payload: each Z field is a real value -> value === raw (scale 1).
const zNonZero = new Uint8Array(cat(
  [0x20],                 // data header
  [0x05],                // 0  u8z  = 5
  beU16(100),            // 1  u16z = 100 (BE)
  beU32(70000),          // 2  u32z = 70000 (BE)
));

const zParsedDef = parseDefinitionMessage(new Uint8Array(cat(Array.from(zDef), Array.from(zZero))), 0);
const zParsedZero = parseDataMessage(new Uint8Array(cat(Array.from(zDef), Array.from(zZero))), zParsedDef.size, zParsedDef, { timeFromEpoch: null, warnings: [] });
assert.strictEqual(zParsedZero.fields.length, 3, 'z def 3 fields');
assert.strictEqual(zParsedZero.fields[0].value, null, 'u8z raw 0 -> null (not set)');
assert.strictEqual(zParsedZero.fields[1].value, null, 'u16z raw 0 -> null (not set)');
assert.strictEqual(zParsedZero.fields[2].value, null, 'u32z raw 0 -> null (not set)');
// rawValue / rawBytes are still kept for a not-set field.
assert.strictEqual(zParsedZero.fields[0].rawValue, 0, 'u8z rawValue kept (0)');
assert.deepStrictEqual(Array.from(zParsedZero.fields[2].rawBytes), [0, 0, 0, 0], 'u32z rawBytes kept');

const zParsedNZ = parseDataMessage(new Uint8Array(cat(Array.from(zDef), Array.from(zNonZero))), zParsedDef.size, zParsedDef, { timeFromEpoch: null, warnings: [] });
assert.strictEqual(zParsedNZ.fields[0].value, 5, 'u8z raw 5 -> value 5 (scale 1)');
assert.strictEqual(zParsedNZ.fields[1].value, 100, 'u16z raw 100 -> value 100 (scale 1)');
assert.strictEqual(zParsedNZ.fields[2].value, 70000, 'u32z raw 70000 -> value 70000 (scale 1)');

// ===========================================================================
// 3. Synthetic LE record — little-endian multi-byte reads
// ===========================================================================

const leDef = new Uint8Array(cat(
  [0x45],                 // header: 0x40 | localType 5
  [0x00],                 // reserved
  [0x00],                 // arch LE
  leU16(20),             // message 20
  [0x02],                 // numFields 2
  [0x05, 0x04, 0x06],   // 5 distance u32 (LE, no BE flag)
  [0x03, 0x01, 0x02],   // 3 heartRate u8
));

const leData = new Uint8Array(cat(
  [0x05],                 // data header: plain, LE, localType 5
  leU32(422),            // distance u32 LE
  [0x45],                // heartRate 69
));

const leBuf = new Uint8Array(cat(Array.from(leDef), Array.from(leData)));
const leParsedDef = parseDefinitionMessage(leBuf, 0);
const leParsed = parseDataMessage(leBuf, leParsedDef.size, leParsedDef, { timeFromEpoch: null, warnings: [] });

assert.strictEqual(leParsedDef.endianness, 'le', 'LE def endianness');
assert.strictEqual(leParsed.fields.length, 2, 'LE 2 fields');
assert.strictEqual(leParsed.fields[0].def.number, 5, 'LE field 0 distance');
assert.strictEqual(leParsed.fields[0].rawValue, 422, 'LE distance raw u32');
assert.ok(near(leParsed.fields[0].value, 4.22), `LE distance value /100 = ${leParsed.fields[0].value}`);
assert.strictEqual(leParsed.fields[1].def.number, 3, 'LE field 1 heartRate');
assert.strictEqual(leParsed.fields[1].rawValue, 69, 'LE heartRate raw');

// ===========================================================================
// 4. size-0 (variable-length) field
// ===========================================================================

// A definition with a field of size 0 (e.g. an optional/absent field).
const sz0Def = new Uint8Array(cat(
  [0x41],                 // 0x40 | localType 1
  [0x00], [0x00],        // reserved, arch LE
  leU16(20),
  [0x02],                 // numFields 2
  [0x05, 0x04, 0x06],   // 5 distance u32
  [0x09, 0x00, 0x00],   // 9 size 0 baseType 0 (variable-length)
));

const sz0Data = new Uint8Array(cat(
  [0x01],                 // data header: plain, LE, localType 1
  leU32(422),            // distance
  // field 9 has size 0 => no bytes
));

const sz0Buf = new Uint8Array(cat(Array.from(sz0Def), Array.from(sz0Data)));
const sz0ParsedDef = parseDefinitionMessage(sz0Buf, 0);
const sz0Warnings = [];
const sz0Parsed = parseDataMessage(sz0Buf, sz0ParsedDef.size, sz0ParsedDef, { timeFromEpoch: null, warnings: sz0Warnings });

assert.strictEqual(sz0Parsed.fields.length, 2, 'size0 2 fields');
assert.strictEqual(sz0Parsed.fields[0].def.number, 5, 'size0 field 0 distance');
assert.strictEqual(sz0Parsed.fields[0].rawValue, 422, 'size0 distance raw');
assert.strictEqual(sz0Parsed.fields[1].def.number, 9, 'size0 field 1 is the size-0 field');
assert.strictEqual(sz0Parsed.fields[1].rawBytes.length, 0, 'size0 field rawBytes empty');
assert.strictEqual(sz0Parsed.fields[1].rawValue, null, 'size0 field rawValue null');
assert.strictEqual(sz0Parsed.fields[1].value, null, 'size0 field value null');
assert.ok(sz0Warnings.some((w) => w.includes('size 0')), 'size0 warning recorded');
// raw slice covers only the distance bytes (size-0 field contributes 0 bytes).
assert.strictEqual(sz0Parsed.raw.length, 1 + 4, 'size0 raw length = header + distance');

// ===========================================================================
// 5. string field (base-type 0x07)
// ===========================================================================

// A message with a string field. Use message 0 (fileId) style: a single
// string field of size 16.
const strDef = new Uint8Array(cat(
  [0x40],                 // 0x40 | localType 0
  [0x00], [0x00],        // reserved, arch LE
  leU16(0),              // message 0
  [0x01],                 // numFields 1
  [0x00, 0x10, 0x07],   // field 0, size 16, baseType string (0x07)
));

const strText = 'SampleRide';
const strBytes = [];
for (let i = 0; i < 16; i++) strBytes.push(i < strText.length ? strText.charCodeAt(i) : 0x00);

const strData = new Uint8Array(cat([0x00], strBytes)); // data header LE localType 0

const strBuf = new Uint8Array(cat(Array.from(strDef), Array.from(strData)));
const strParsedDef = parseDefinitionMessage(strBuf, 0);
const strParsed = parseDataMessage(strBuf, strParsedDef.size, strParsedDef, { timeFromEpoch: null, warnings: [] });

assert.strictEqual(strParsed.fields.length, 1, 'string 1 field');
assert.strictEqual(strParsed.fields[0].def.number, 0, 'string field 0');
assert.strictEqual(strParsed.fields[0].rawValue, 'SampleRide', `string rawValue (got ${strParsed.fields[0].rawValue})`);
assert.strictEqual(strParsed.fields[0].value, 'SampleRide', 'string value === rawValue');

// ===========================================================================
// 6. Compressed timestamps
// ===========================================================================

// 6a. readCompressedTimestamp direct checks (1/2/3 byte + fallback).
{
  const w = [];
  const r1 = readCompressedTimestamp(new Uint8Array([6, 99, 99, 99]), 0, 1, w);
  assert.deepStrictEqual({ seconds: r1.seconds, size: r1.size, bits: r1.bits }, { seconds: 6, size: 1, bits: 7 }, '1-byte 7-bit');
  assert.strictEqual(r1.rawBytes.length, 1, '1-byte rawBytes');

  const r2 = readCompressedTimestamp(new Uint8Array([0x34, 0x12, 0, 0]), 0, 2, w);
  assert.deepStrictEqual({ seconds: r2.seconds, size: r2.size, bits: r2.bits }, { seconds: 564, size: 2, bits: 12 }, '2-byte 12-bit (52 | (18&0xf)<<8)');

  const r3 = readCompressedTimestamp(new Uint8Array([1, 2, 3, 0]), 0, 3, w);
  assert.deepStrictEqual({ seconds: r3.seconds, size: r3.size, bits: r3.bits }, { seconds: 197121, size: 3, bits: 20 }, '3-byte 20-bit');

  const r4 = readCompressedTimestamp(new Uint8Array([1, 2, 3, 4, 0, 0]), 0, 4, w);
  assert.strictEqual(r4.size, 4, 'fallback size 4');
  assert.strictEqual(r4.seconds, 0x04030201, 'fallback u32 LE seconds');
  assert.ok(w.length >= 1, 'fallback warning recorded');
}

// 6b. Compressed timestamp through parseDataMessage (1-byte form).
// Definition: localType 3, message 20, ONE field: timestamp (253) size 1 (u8).
// Data: compressed header (bit7 set) + 1-byte seconds offset.
{
  const TFE = 1164922190;
  const cDef = new Uint8Array(cat(
    [0x43],                 // 0x40 | localType 3
    [0x00], [0x01],        // reserved, arch BE
    beU16(20),
    [0x01],                 // numFields 1
    [0xfd, 0x01, 0x02],   // 253 timestamp, size 1, baseType u8
  ));
  const cData = new Uint8Array([0x83, 0x06]); // compressed, BE (bit5), localType 3; seconds=6
  const cBuf = new Uint8Array(cat(Array.from(cDef), Array.from(cData)));
  const cParsedDef = parseDefinitionMessage(cBuf, 0);
  const cWarnings = [];
  const cParsed = parseDataMessage(cBuf, cParsedDef.size, cParsedDef, { timeFromEpoch: TFE, warnings: cWarnings });
  assert.strictEqual(cParsed.compressedTimestamp, true, 'compressed flag true');
  assert.strictEqual(cParsed.fields.length, 1, 'compressed 1 field');
  assert.strictEqual(cParsed.fields[0].def.number, 253, 'compressed field is timestamp');
  assert.strictEqual(cParsed.fields[0].rawValue, 6, 'compressed rawValue = seconds offset');
  assert.strictEqual(cParsed.fields[0].value, TFE + 6, `compressed value = TFE+6 (got ${cParsed.fields[0].value})`);
  assert.strictEqual(cParsed.raw.length, 2, 'compressed raw = header + 1 byte');
}

// 6c. Compressed timestamp with 2-byte (12-bit) form.
{
  const TFE = 1000000;
  const cDef = new Uint8Array(cat(
    [0x43], [0x00], [0x01], beU16(20), [0x01],
    [0xfd, 0x02, 0x84],   // 253 timestamp, size 2, baseType u16 (BE flag)
  ));
  // seconds = 0x1234 low 12 bits: use bytes [0x34, 0x12] => 52 | (18<<8) = 564
  const cData = new Uint8Array([0x83, 0x34, 0x12]);
  const cBuf = new Uint8Array(cat(Array.from(cDef), Array.from(cData)));
  const cParsedDef = parseDefinitionMessage(cBuf, 0);
  const cParsed = parseDataMessage(cBuf, cParsedDef.size, cParsedDef, { timeFromEpoch: TFE, warnings: [] });
  assert.strictEqual(cParsed.fields[0].rawValue, 564, '12-bit rawValue');
  assert.strictEqual(cParsed.fields[0].value, TFE + 564, '12-bit value = TFE+564');
}

// 6d. Compressed timestamp with 3-byte (20-bit) form.
{
  const TFE = 5000;
  const cDef = new Uint8Array(cat(
    [0x43], [0x00], [0x01], beU16(20), [0x01],
    [0xfd, 0x03, 0x86],   // 253 timestamp, size 3, baseType u32 (BE flag)
  ));
  const cData = new Uint8Array([0x83, 1, 2, 3]); // seconds = 197121
  const cBuf = new Uint8Array(cat(Array.from(cDef), Array.from(cData)));
  const cParsedDef = parseDefinitionMessage(cBuf, 0);
  const cParsed = parseDataMessage(cBuf, cParsedDef.size, cParsedDef, { timeFromEpoch: TFE, warnings: [] });
  assert.strictEqual(cParsed.fields[0].rawValue, 197121, '20-bit rawValue');
  assert.strictEqual(cParsed.fields[0].value, TFE + 197121, '20-bit value = TFE+197121');
}

// 6e. Compressed timestamp with NO known TFE => value null + warning.
{
  const cDef = new Uint8Array(cat(
    [0x43], [0x00], [0x01], beU16(20), [0x01],
    [0xfd, 0x01, 0x02],
  ));
  const cData = new Uint8Array([0x83, 0x06]);
  const cBuf = new Uint8Array(cat(Array.from(cDef), Array.from(cData)));
  const cParsedDef = parseDefinitionMessage(cBuf, 0);
  const cWarnings = [];
  const cParsed = parseDataMessage(cBuf, cParsedDef.size, cParsedDef, { timeFromEpoch: null, warnings: cWarnings });
  assert.strictEqual(cParsed.fields[0].value, null, 'no TFE => value null');
  assert.ok(cWarnings.some((w) => w.includes('time-from-epoch')), 'no TFE warning recorded');
}

// 6f. Compressed header but definition lacks a timestamp (253) field =>
//      decode payload as normal + warning (permissive, SPEC §8).
{
  const cDef = new Uint8Array(cat(
    [0x41], [0x00], [0x00], leU16(20), [0x01],
    [0x03, 0x01, 0x02],   // only heartRate (u8), no timestamp field
  ));
  const cData = new Uint8Array([0x81, 0x45]); // compressed flag set, localType 1, hr=69
  const cBuf = new Uint8Array(cat(Array.from(cDef), Array.from(cData)));
  const cParsedDef = parseDefinitionMessage(cBuf, 0);
  const cWarnings = [];
  const cParsed = parseDataMessage(cBuf, cParsedDef.size, cParsedDef, { timeFromEpoch: null, warnings: cWarnings });
  assert.strictEqual(cParsed.compressedTimestamp, true, 'compressed flag still true');
  assert.strictEqual(cParsed.fields.length, 1, 'no-ts 1 field');
  assert.strictEqual(cParsed.fields[0].def.number, 3, 'no-ts field is heartRate');
  assert.strictEqual(cParsed.fields[0].rawValue, 69, 'no-ts decoded as normal u8');
  assert.ok(cWarnings.some((w) => w.includes('no timestamp (253) field')), 'no-ts warning recorded');
}

// ===========================================================================
// 7. Bit-packed component expansion (LSB-first)
// ===========================================================================

// 7a. Pure 12+4 extraction of a u16 parent 0xABCD.
{
  const r = expandBitPackedComponents(0xabcd, {
    components: [
      { fieldNumber: 78, bits: 12, scale: 1, offset: 0 },
      { fieldNumber: 77, bits: 4, scale: 1, offset: 0 },
    ],
  });
  assert.strictEqual(r.length, 2, '2 components');
  assert.strictEqual(r[0].fieldNumber, 78, 'component 0 fieldNumber');
  assert.strictEqual(r[0].bits, 12, 'component 0 bits');
  assert.strictEqual(r[0].rawValue, 3021, `0xABCD low 12 bits = 0xBCD (got ${r[0].rawValue})`);
  assert.strictEqual(r[0].value, 3021, 'component 0 value (scale 1)');
  assert.strictEqual(r[1].fieldNumber, 77, 'component 1 fieldNumber');
  assert.strictEqual(r[1].bits, 4, 'component 1 bits');
  assert.strictEqual(r[1].rawValue, 10, `0xABCD bits 12-15 = 0xA (got ${r[1].rawValue})`);
  assert.strictEqual(r[1].value, 10, 'component 1 value (scale 1)');
}

// 7b. Same parent with non-trivial parent per-component scale/offset.
{
  const r = expandBitPackedComponents(0xabcd, {
    components: [
      { fieldNumber: 78, bits: 12, scale: 5, offset: 500 },
      { fieldNumber: 77, bits: 4, scale: 1, offset: 0 },
    ],
  });
  assert.ok(near(r[0].value, 3021 / 5 - 500), `component 0 scaled = ${r[0].value}`);
  assert.strictEqual(r[1].value, 10, 'component 1 unscaled');
}

// 7c. 64-bit parent: verify high-bit extraction (LSB-first across 64 bits).
{
  // parent = 0x0001_2345_0000_0001 (a Number, < 2^53 so exact).
  //   low 32 bits  (bits 0-31)  = 0x0000_0001 = 1
  //   high 32 bits (bits 32-63) = 0x0001_2345 = 74565
  const parent = 0x0001234500000001;
  const r = expandBitPackedComponents(parent, {
    components: [
      { fieldNumber: 1, bits: 32, scale: 1, offset: 0 },
      { fieldNumber: 2, bits: 32, scale: 1, offset: 0 },
    ],
  });
  assert.strictEqual(r[0].rawValue, 1, 'low 32 bits = 1');
  assert.strictEqual(r[1].rawValue, 0x12345, 'high 32 bits = 0x12345');
}

// 7d. Default scale/offset when omitted.
{
  const r = expandBitPackedComponents(0xabcd, { components: [{ fieldNumber: 9, bits: 8 }] });
  assert.strictEqual(r[0].rawValue, 0xcd, 'default: low 8 bits');
  assert.strictEqual(r[0].value, 0xcd, 'default: value === rawValue');
}

// 7e. Error cases.
assert.throws(() => expandBitPackedComponents(NaN, { components: [{ fieldNumber: 1, bits: 8 }] }), RangeError, 'NaN parent');
assert.throws(() => expandBitPackedComponents(Infinity, { components: [{ fieldNumber: 1, bits: 8 }] }), RangeError, 'Infinity parent');
assert.throws(() => expandBitPackedComponents(1, {}), RangeError, 'missing components');
assert.throws(() => expandBitPackedComponents(1, { components: [] }), RangeError, 'empty components');
assert.throws(() => expandBitPackedComponents(1, { components: [{ fieldNumber: 1, bits: 0 }] }), RangeError, 'bits 0');
assert.throws(() => expandBitPackedComponents(1, { components: [{ fieldNumber: 1, bits: 65 }] }), RangeError, 'bits 65');
assert.throws(() => expandBitPackedComponents(1, { components: [{ fieldNumber: 1, bits: 40 }, { fieldNumber: 2, bits: 40 }] }), RangeError, 'exceeds 64 bits');
assert.throws(() => expandBitPackedComponents('x', { components: [{ fieldNumber: 1, bits: 8 }] }), RangeError, 'non-number parent');

// ===========================================================================
// 8. parseDataMessage / readCompressedTimestamp error handling
// ===========================================================================

// 8a. parseDataMessage bad bytes/offset.
const anyDef = parseDefinitionMessage(recBuf, 0);
assert.throws(() => parseDataMessage(null, 0, anyDef, {}), RangeError, 'null bytes');
assert.throws(() => parseDataMessage(recBuf, -1, anyDef, {}), RangeError, 'negative offset');
assert.throws(() => parseDataMessage(recBuf, recBuf.length, anyDef, {}), RangeError, 'offset == length');
assert.throws(() => parseDataMessage(recBuf, 0, null, {}), RangeError, 'null definition');
assert.throws(() => parseDataMessage(recBuf, 0, {}, {}), RangeError, 'definition without fields');

// 8b. parseDataMessage short buffer (declared field runs past the end).
{
  // A definition claiming 4 bytes for distance but only 2 data bytes present.
  const d = new Uint8Array(cat(
    [0x45], [0x00], [0x00], leU16(20), [0x01],
    [0x05, 0x04, 0x06],
  ));
  const data = new Uint8Array([0x05, 0x0a, 0x00]); // only 2 bytes for a 4-byte field
  const buf = new Uint8Array(cat(Array.from(d), Array.from(data)));
  const pDef = parseDefinitionMessage(buf, 0);
  assert.throws(() => parseDataMessage(buf, pDef.size, pDef, {}), RangeError, 'short buffer');
}

// 8c. readCompressedTimestamp bad input.
assert.throws(() => readCompressedTimestamp(null, 0, 1, []), RangeError, 'null bytes');
assert.throws(() => readCompressedTimestamp(new Uint8Array([1]), -1, 1, []), RangeError, 'negative offset');
assert.throws(() => readCompressedTimestamp(new Uint8Array([1]), 0, 3, []), RangeError, 'short buffer for 3-byte');

// ===========================================================================
// 9. The real sample file — end-to-end walk + static expected-value pins
// ===========================================================================

const sample = new Uint8Array(fs.readFileSync(new URL('../sample-ride.fit', import.meta.url)));

// 9a. Walk the file: thread the localType->DefinitionMessage
//      map, decode every data message, and track the (absent) TFE.
const headerSize = sample[0];
const dataSize = new DataView(sample.buffer, sample.byteOffset + 4, 4).getUint32(0, true);
const dataEnd = headerSize + dataSize;
const localDefs = {};
const myRecords = [];
const walkWarnings = [];
const seenMsgTypes = new Set();
let timeFromEpoch = null;
let dataCount = 0;
let defCount = 0;
let pos = headerSize;
while (pos < dataEnd) {
  const b = sample[pos];
  if ((b & 0x40) === 0x40 && (b & 0x80) === 0) {
    const d = parseDefinitionMessage(sample, pos);
    localDefs[d.localType] = d;
    seenMsgTypes.add(d.messageType);
    defCount += 1;
    pos += d.size;
  } else {
    const lt = b & 0x0f;
    const d = localDefs[lt];
    assert.ok(d, `a definition for localType ${lt} must exist before its data at offset ${pos}`);
    const msg = parseDataMessage(sample, pos, d, { timeFromEpoch, warnings: walkWarnings });
    dataCount += 1;
    if (d.messageType === 20) myRecords.push(msg);
    if (d.messageType === 129) {
      const t = msg.fields.find((f) => f.def && f.def.number === 0 && !f.isDeveloper);
      if (t && typeof t.value === 'number') {
        timeFromEpoch = timeFromEpoch == null ? t.value : Math.min(timeFromEpoch, t.value);
      }
    }
    pos += msg.raw.length;
  }
}
assert.strictEqual(defCount, 26, `our walk should see 26 definitions (got ${defCount})`);
assert.strictEqual(dataCount, 4538, `our walk should decode 4538 data messages (got ${dataCount})`);
assert.strictEqual(pos, dataEnd, `our walk must land exactly on dataEnd (pos ${pos} vs ${dataEnd})`);
assert.strictEqual(myRecords.length, 4398, `our record count (got ${myRecords.length})`);

// ===========================================================================
// 9b. Static expected-value pins (self-contained)
// ===========================================================================
// Frozen facts about this sample's record decodes (scaled values, sentinel
// handling, aggregates), captured from the protocol-validated decode of the
// file. No external material is needed at test time.

const PIN_COMPARED_FIELD_COUNT = 52587;
const PIN_INVALID_FIELD_COUNT = 184;
const PIN_INVALID_FIELDS = [
  [46, "leftRightBalance"],
  [47, "leftRightBalance"],
  [48, "leftRightBalance"],
  [49, "leftRightBalance"],
  [50, "leftRightBalance"],
  [113, "cadence"],
  [115, "leftRightBalance"],
  [116, "leftRightBalance"],
  [117, "leftRightBalance"],
  [142, "leftRightBalance"],
  [143, "leftRightBalance"],
  [195, "leftRightBalance"],
  [196, "leftRightBalance"],
  [197, "leftRightBalance"],
  [198, "leftRightBalance"],
  [199, "leftRightBalance"],
  [200, "power"],
  [200, "cadence"],
  [200, "leftRightBalance"],
  [201, "leftRightBalance"],
  [202, "leftRightBalance"],
  [203, "leftRightBalance"],
  [204, "leftRightBalance"],
  [205, "leftRightBalance"],
  [206, "leftRightBalance"],
  [207, "speed"],
  [207, "grade"],
  [207, "leftRightBalance"],
  [208, "speed"],
  [208, "grade"],
  [208, "leftRightBalance"],
  [209, "grade"],
  [209, "leftRightBalance"],
  [247, "cadence"],
  [249, "leftRightBalance"],
  [257, "leftRightBalance"],
  [258, "leftRightBalance"],
  [259, "leftRightBalance"],
  [260, "leftRightBalance"],
  [297, "leftRightBalance"],
  [317, "cadence"],
  [317, "leftRightBalance"],
  [318, "leftRightBalance"],
  [319, "leftRightBalance"],
  [391, "cadence"],
  [488, "cadence"],
  [491, "leftRightBalance"],
  [492, "leftRightBalance"],
  [493, "leftRightBalance"],
  [494, "leftRightBalance"],
  [495, "leftRightBalance"],
  [496, "leftRightBalance"],
  [497, "leftRightBalance"],
  [498, "leftRightBalance"],
  [564, "leftRightBalance"],
  [565, "leftRightBalance"],
  [566, "leftRightBalance"],
  [567, "leftRightBalance"],
  [568, "leftRightBalance"],
  [569, "leftRightBalance"],
  [570, "leftRightBalance"],
  [571, "leftRightBalance"],
  [572, "leftRightBalance"],
  [573, "leftRightBalance"],
  [574, "speed"],
  [574, "leftRightBalance"],
  [575, "grade"],
  [575, "leftRightBalance"],
  [688, "cadence"],
  [702, "cadence"],
  [703, "grade"],
  [1173, "cadence"],
  [1175, "leftRightBalance"],
  [1176, "leftRightBalance"],
  [1177, "leftRightBalance"],
  [1178, "leftRightBalance"],
  [1179, "leftRightBalance"],
  [1180, "leftRightBalance"],
  [1181, "leftRightBalance"],
  [1182, "leftRightBalance"],
  [1183, "leftRightBalance"],
  [1184, "leftRightBalance"],
  [1185, "leftRightBalance"],
  [1186, "leftRightBalance"],
  [1187, "grade"],
  [1187, "leftRightBalance"],
  [1443, "cadence"],
  [1509, "leftRightBalance"],
  [1510, "leftRightBalance"],
  [1511, "leftRightBalance"],
  [1512, "leftRightBalance"],
  [1513, "leftRightBalance"],
  [1514, "leftRightBalance"],
  [1515, "leftRightBalance"],
  [1516, "leftRightBalance"],
  [2325, "leftRightBalance"],
  [2326, "leftRightBalance"],
  [2327, "leftRightBalance"],
  [2328, "leftRightBalance"],
  [2329, "leftRightBalance"],
  [2330, "leftRightBalance"],
  [2331, "leftRightBalance"],
  [2436, "cadence"],
  [2438, "leftRightBalance"],
  [2439, "leftRightBalance"],
  [2440, "leftRightBalance"],
  [2784, "cadence"],
  [2786, "leftRightBalance"],
  [2787, "leftRightBalance"],
  [2788, "leftRightBalance"],
  [2789, "leftRightBalance"],
  [2790, "leftRightBalance"],
  [2791, "leftRightBalance"],
  [2979, "leftRightBalance"],
  [2980, "leftRightBalance"],
  [2981, "leftRightBalance"],
  [2982, "leftRightBalance"],
  [2983, "leftRightBalance"],
  [2984, "leftRightBalance"],
  [2985, "leftRightBalance"],
  [2986, "leftRightBalance"],
  [2987, "leftRightBalance"],
  [2988, "leftRightBalance"],
  [2989, "leftRightBalance"],
  [2990, "leftRightBalance"],
  [2991, "leftRightBalance"],
  [3429, "leftRightBalance"],
  [3452, "leftRightBalance"],
  [3534, "leftRightBalance"],
  [3535, "leftRightBalance"],
  [3616, "cadence"],
  [3618, "leftRightBalance"],
  [3619, "leftRightBalance"],
  [3620, "leftRightBalance"],
  [3621, "leftRightBalance"],
  [3622, "leftRightBalance"],
  [3623, "leftRightBalance"],
  [3907, "leftRightBalance"],
  [3908, "leftRightBalance"],
  [3909, "leftRightBalance"],
  [3910, "leftRightBalance"],
  [3911, "leftRightBalance"],
  [3912, "leftRightBalance"],
  [3913, "leftRightBalance"],
  [3914, "leftRightBalance"],
  [3915, "leftRightBalance"],
  [3916, "leftRightBalance"],
  [3917, "leftRightBalance"],
  [3918, "leftRightBalance"],
  [3919, "leftRightBalance"],
  [3920, "leftRightBalance"],
  [3921, "leftRightBalance"],
  [3992, "cadence"],
  [3994, "leftRightBalance"],
  [3995, "leftRightBalance"],
  [3996, "leftRightBalance"],
  [3997, "leftRightBalance"],
  [3998, "leftRightBalance"],
  [4071, "leftRightBalance"],
  [4072, "leftRightBalance"],
  [4073, "leftRightBalance"],
  [4074, "leftRightBalance"],
  [4075, "leftRightBalance"],
  [4076, "leftRightBalance"],
  [4142, "cadence"],
  [4158, "cadence"],
  [4179, "cadence"],
  [4192, "positionLat"],
  [4192, "positionLong"],
  [4196, "cadence"],
  [4218, "cadence"],
  [4281, "leftRightBalance"],
  [4282, "leftRightBalance"],
  [4283, "leftRightBalance"],
  [4284, "leftRightBalance"],
  [4285, "leftRightBalance"],
  [4289, "cadence"],
  [4291, "speed"],
  [4291, "grade"],
  [4292, "grade"],
  [4343, "cadence"],
  [4396, "speed"],
  [4397, "speed"],
  [4397, "grade"],
];
const PIN_PINNED_RECORDS = {
  0: { "timestamp": 1164922196, "grade": 0, "altitude": 1517.8, "speed": 2.749, "positionLat": 478825323, "positionLong": -1254183759, "distance": 4.22, "heartRate": 69, "power": 0 },
  2199: { "timestamp": 1164924523, "speed": 7.722, "temperature": 0, "positionLat": 479034265, "positionLong": -1255165835, "grade": 0.85, "distance": 17362.91, "heartRate": 120, "power": 232, "altitude": 1561, "cadence": 91, "leftRightBalance": 55 },
  4397: { "timestamp": 1164926728, "speed": null, "temperature": 3, "positionLat": 478825622, "positionLong": -1254181552, "grade": null, "distance": 37730.21, "heartRate": 105, "power": 0, "altitude": 1523.4, "cadence": 0, "leftRightBalance": 37 },
};
const PIN_FIELD_SUMS = {
  "timestamp": 5123337984258,
  "grade": 835.0800000000038,
  "altitude": 6812886.599999981,
  "speed": 37779.9100000001,
  "positionLat": 2106039858724,
  "positionLong": -5517064767412,
  "distance": 79207097.99999997,
  "heartRate": 548115,
  "power": 835742,
  "temperature": 20764,
  "cadence": 351600,
  "leftRightBalance": 213599,
};
const PIN_FIELD_MINS = {
  "timestamp": 1164922196,
  "grade": -6.28,
  "altitude": 1517.8,
  "speed": 0,
  "positionLat": 478430862,
  "positionLong": -1255167943,
  "distance": 4.22,
  "heartRate": 63,
  "power": 0,
  "temperature": 0,
  "cadence": 0,
  "leftRightBalance": 0,
};
const PIN_FIELD_MAXS = {
  "timestamp": 1164926728,
  "grade": 8.31,
  "altitude": 1586.4,
  "speed": 12.87,
  "positionLat": 479470483,
  "positionLong": -1254181552,
  "distance": 37730.21,
  "heartRate": 152,
  "power": 591,
  "temperature": 22,
  "cadence": 109,
  "leftRightBalance": 100,
};

function profileFieldMap(rec) {
  const m = {};
  for (const f of rec.fields) {
    if (f.isDeveloper) continue;
    const info = getFieldInfo(20, f.def.number);
    if (!info) continue;
    m[info.name] = f.value;
  }
  return m;
}

// Pinned full-record field maps (first / middle / last record).
for (const idx of Object.keys(PIN_PINNED_RECORDS).map(Number)) {
  assert.deepStrictEqual(profileFieldMap(myRecords[idx]), PIN_PINNED_RECORDS[idx],
    `record ${idx}: full non-developer field map must equal the pin`);
}

// Field accounting: valid (non-null) vs invalid-sentinel (null) fields.
let validFields = 0;
let nullFields = 0;
for (const rec of myRecords) {
  for (const v of Object.values(profileFieldMap(rec))) {
    if (v === null) nullFields++; else validFields++;
  }
}
assert.strictEqual(validFields, PIN_COMPARED_FIELD_COUNT, "valid (non-null) field count");
assert.strictEqual(nullFields, PIN_INVALID_FIELD_COUNT, "invalid-sentinel (null) field count");

// Every pinned invalid-sentinel location carries a null value.
for (const [i, name] of PIN_INVALID_FIELDS) {
  const map = profileFieldMap(myRecords[i]);
  assert.ok(name in map, `pinned invalid field ${name} present on record ${i}`);
  assert.strictEqual(map[name], null, `record ${i} field ${name}: invalid sentinel must decode to null`);
}

// Global aggregates over every record (fixed iteration order → deterministic sums).
const sums = {}; const mins = {}; const maxs = {};
for (const rec of myRecords) {
  for (const [name, v] of Object.entries(profileFieldMap(rec))) {
    if (typeof v === "number" && Number.isFinite(v)) {
      sums[name] = (sums[name] ?? 0) + v;
      mins[name] = mins[name] === undefined ? v : Math.min(mins[name], v);
      maxs[name] = maxs[name] === undefined ? v : Math.max(maxs[name], v);
    }
  }
}
assert.deepStrictEqual(Object.keys(sums).sort(), Object.keys(PIN_FIELD_SUMS).sort(),
  "numeric field set");
for (const name of Object.keys(PIN_FIELD_SUMS)) {
  assert.ok(near(sums[name], PIN_FIELD_SUMS[name], 1e-6),
    `sum(${name}): ${sums[name]} != ${PIN_FIELD_SUMS[name]}`);
  assert.strictEqual(mins[name], PIN_FIELD_MINS[name], `min(${name})`);
  assert.strictEqual(maxs[name], PIN_FIELD_MAXS[name], `max(${name})`);
}

// 9c. The sample has no time-from-epoch message, so the walk never resolved a
//     TFE (records carry absolute timestamps). Confirm we tracked none.
assert.strictEqual(timeFromEpoch, null, "sample has no TFE; walk should keep timeFromEpoch null");

// 9d. Non-record message types decoded without error (event 21, session 18,
//     fileId 0, event settings 23, data fields 206/207, etc.) — the walk
//     above already decoded all 4538; just assert we saw several types.
for (const t of [0, 12, 18, 19, 20, 21, 23, 34, 206, 207]) {
  assert.ok(seenMsgTypes.has(t), `walk should have seen message type ${t}`);
}

console.log("T07: all assertions passed");
console.log(`  - data messages decoded (sample): ${dataCount}`);
console.log(`  - record decodes validated against static pins: ${myRecords.length} records (${validFields} fields)`);
