/**
 * T02 — CRC-16 (FF01) test.
 *
 * Verification: node "fit file editor/test/t02-crc16.js" → exit 0.
 *
 * Uses stdlib node:assert/strict only. No frameworks. Exits non-zero on
 * any assertion failure (assert does this for us).
 */
import assert from 'node:assert/strict';

import { crc16, crc16File, __crcTable } from '../app/js/crc16.js';

// ---------------------------------------------------------------------------
// Reference vector: the `fitFileShort` sample array (transcribed for
// testing) and its expected CRC values.
//
// Expected vectors (acceptance criteria):
//   crc16(buf, 0, 12)            === 0xA38E   (14-byte header minus dataCrc)
//   crc16(buf, 0, buf.length-2)  === 0xF25D   (whole file minus trailing CRC)
// ---------------------------------------------------------------------------
const fitFileShort = [
  0x0E, 0x20, 0x8B, 0x08, 0x24, 0x00, 0x00, 0x00, 0x2E, 0x46, 0x49, 0x54, 0x8E, 0xA3, // File Header
  0x40, 0x00, 0x00, 0x00, 0x00, 0x04, 0x00, 0x01, 0x00, 0x01, 0x02, 0x84, 0x04, 0x04, 0x86, 0x08, 0x0A, 0x07, // Message Definition
  0x00, 0x04, 0x01, 0x00, 0x00, 0xCA, 0x9A, 0x3B, 0x61, 0x62, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x00, // Message
  0x5D, 0xF2, // CRC
];

const buf = Uint8Array.from(fitFileShort);

// --- 1. 16-entry table matches the reference table exactly ------------------
const expectedTable = [
  0x0000, 0xCC01, 0xD801, 0x1400, 0xF001, 0x3C00, 0x2800, 0xE401,
  0xA001, 0x6C00, 0x7800, 0xB401, 0x5000, 0x9C01, 0x8801, 0x4400,
];
assert.equal(__crcTable.length, 16, 'table must have 16 entries');
for (let i = 0; i < 16; i++) {
  assert.equal(__crcTable[i], expectedTable[i], `table[${i}] mismatch`);
}

// --- 2. Reference vectors from fitFileShort ---------------------------------
// The 14-byte header (offset 0, length 14) minus the trailing 2-byte dataCrc
// is the 12-byte header body. The reference test suite expects 0xA38E here.
assert.equal(
  crc16(buf, 0, 12),
  0xa38e,
  'crc16 over the 12-byte header body must equal 0xA38E',
);

// Whole buffer minus the trailing 2 bytes (the stored file CRC).
assert.equal(
  crc16(buf, 0, buf.length - 2),
  0xf25d,
  'crc16 over the whole file minus trailing 2 bytes must equal 0xF25D',
);

// --- 3. crc16File mirrors crc16(buf, 0, buf.length - 2) --------------------
assert.equal(
  crc16File(buf),
  0xf25d,
  'crc16File must equal the full-buffer-minus-trailing-2 CRC',
);

// --- 4. Stored dataCrc in the header matches what we compute ---------------
// In the reference file, the 2 bytes at offset 12..14 are 0x8E 0xA3 (LE).
// Per SPEC §6.7,
// dataCrc covers only the first 12 header bytes — NOT the 2 dataCrc bytes.
const storedDataCrc = buf[12] | (buf[13] << 8);
assert.equal(storedDataCrc, 0xa38e, 'stored dataCrc in header must be 0xA38E');
assert.equal(
  crc16(buf, 0, buf[0] - 2), // 12-byte header body (0..12), excluding dataCrc
  storedDataCrc,
  'computed header-body CRC must equal the stored dataCrc',
);
// Residue property: FF01 is reflected (LSB-first) and the header CRC is
// stored little-endian, so the CRC over the 12 header bytes PLUS the
// appended 2-byte dataCrc is 0x0000. (A 14-byte range is NOT dataCrc.)
assert.equal(
  crc16(buf, 0, buf[0]),
  0x0000,
  'CRC over header body + dataCrc must be 0x0000 (residue)',
);

// --- 5. Stored file CRC at the tail matches what we compute ----------------
const storedFileCrc = buf[buf.length - 2] | (buf[buf.length - 1] << 8);
assert.equal(storedFileCrc, 0xf25d, 'stored file CRC at tail must be 0xF25D');
assert.equal(crc16File(buf), storedFileCrc, 'computed file CRC must match stored');

// --- 6. Edge cases: empty slice, offset-only, and length 0 -----------------
assert.equal(crc16(buf, 0, 0), 0x0000, 'empty slice must return 0x0000');
assert.equal(crc16(buf, buf.length, 0), 0x0000, 'zero-length at the end must be 0x0000');

// Single byte: crc16 of just 0x0E. (Sanity: a non-zero input must not
// return the initial value.)
const single = crc16(buf, 0, 1);
assert.notEqual(single, 0x0000, 'crc16 of a non-zero byte must not be 0');

// --- 7. Range errors -------------------------------------------------------
assert.throws(() => crc16(buf, -1, 1), RangeError, 'negative offset must throw');
assert.throws(() => crc16(buf, 0, buf.length + 1), RangeError, 'over-long range must throw');
assert.throws(() => crc16File(Uint8Array.of(0x00)), RangeError, 'crc16File on <2 bytes must throw');

// --- 8. Pure-function check: repeated calls on the same input are stable ---
const r1 = crc16(buf, 5, 10);
const r2 = crc16(buf, 5, 10);
assert.equal(r1, r2, 'crc16 must be deterministic (no hidden state)');

console.log('t02-crc16: all assertions passed');