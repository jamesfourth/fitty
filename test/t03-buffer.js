/**
 * t03-buffer.js — unit tests for js/buffer.js (endianness + bit packing).
 *
 * Standard library only (node:assert/strict, node:fs, node:path, node:url).
 * Exits non-zero on the first failed assertion (uncaught throw).
 *
 * Covers the T03 acceptance criteria:
 *   - readU8/U16/U32, readI16/I32, readFloat32, readChar, readBits and the
 *     writeU* counterparts, all with an explicit endian ('le' | 'be').
 *   - The real sample file's 14-byte header reads to the expected values.
 *   - readBits extracts a 7-bit value in BOTH endians (plus an exhaustive
 *     independent bit-wise reference across the whole value space).
 *   - Range/endian validation throws on bad input.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  readU8,
  readU16,
  readU32,
  readI16,
  readI32,
  readFloat32,
  readChar,
  readBits,
  writeU8,
  writeU16,
  writeU32,
  writeI16,
  writeI32,
  writeFloat32,
} from '../app/js/buffer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = path.join(__dirname, '..', 'sample-ride.fit');

let sections = 0;
let checks = 0;
function section(name) {
  sections++;
  console.log(`\n[${sections}] ${name}`);
}
function ok(a, b, msg) {
  checks++;
  assert.deepEqual(a, b, msg);
}
function eq(a, b, msg) {
  checks++;
  assert.equal(a, b, msg);
}

// ---------------------------------------------------------------------------
// 1. Single-byte read / write
// ---------------------------------------------------------------------------
section('readU8 / writeU8');
{
  const b = new Uint8Array([0x00, 0x12, 0xab, 0xff]);
  eq(readU8(b, 0), 0x00, 'readU8 @0');
  eq(readU8(b, 1), 0x12, 'readU8 @1');
  eq(readU8(b, 2), 0xab, 'readU8 @2');
  eq(readU8(b, 3), 0xff, 'readU8 @3');

  const out = new Uint8Array(4);
  writeU8(out, 0, 0x00);
  writeU8(out, 1, 0x12);
  writeU8(out, 2, 0xab);
  writeU8(out, 3, 0xff);
  ok([...out], [0x00, 0x12, 0xab, 0xff], 'writeU8 layout');
}

// ---------------------------------------------------------------------------
// 2. 16-bit endianness (hand-computed vectors)
// ---------------------------------------------------------------------------
section('readU16 / readI16 endianness');
{
  // value 0x1234
  const le = new Uint8Array([0x34, 0x12]); // low byte first
  const be = new Uint8Array([0x12, 0x34]); // high byte first
  eq(readU16(le, 0, 'le'), 0x1234, 'readU16 le');
  eq(readU16(be, 0, 'be'), 0x1234, 'readU16 be');
  // Swapping the endian on the same bytes flips the byte order:
  eq(readU16(le, 0, 'be'), 0x3412, 'le bytes read as be give 0x3412');
  eq(readU16(be, 0, 'le'), 0x3412, 'be bytes read as le give 0x3412');

  // Signed 16-bit
  eq(readI16(new Uint8Array([0xff, 0xff]), 0, 'le'), -1, 'readI16 le -1');
  eq(readI16(new Uint8Array([0xff, 0xff]), 0, 'be'), -1, 'readI16 be -1');
  eq(readI16(new Uint8Array([0xfe, 0xff]), 0, 'le'), -2, 'readI16 le -2');
  eq(readI16(new Uint8Array([0x7f, 0x7f]), 0, 'le'), 0x7f7f, 'readI16 le 0x7f7f');
  eq(readI16(new Uint8Array([0xff, 0x7f]), 0, 'le'), 32767, 'readI16 le max');
  eq(readI16(new Uint8Array([0x00, 0x80]), 0, 'le'), -32768, 'readI16 le min');
  eq(readI16(new Uint8Array([0x80, 0x80]), 0, 'le'), -32640, 'readI16 le 0x8080 -> -32640');
}

// ---------------------------------------------------------------------------
// 3. 32-bit endianness (hand-computed vectors)
// ---------------------------------------------------------------------------
section('readU32 / readI32 endianness');
{
  const le = new Uint8Array([0x78, 0x56, 0x34, 0x12]);
  const be = new Uint8Array([0x12, 0x34, 0x56, 0x78]);
  eq(readU32(le, 0, 'le'), 0x12345678, 'readU32 le');
  eq(readU32(be, 0, 'be'), 0x12345678, 'readU32 be');
  eq(readU32(le, 0, 'be'), 0x78563412, 'readU32 le-bytes-as-be');

  eq(readI32(new Uint8Array([0xff, 0xff, 0xff, 0xff]), 0, 'le'), -1, 'readI32 le -1');
  eq(readI32(new Uint8Array([0xfe, 0xff, 0xff, 0xff]), 0, 'le'), -2, 'readI32 le -2');
  eq(readI32(new Uint8Array([0x00, 0x00, 0x00, 0x80]), 0, 'le'), -0x80000000, 'readI32 le min');
}

// ---------------------------------------------------------------------------
// 4. Float32 known bit patterns, both endians
// ---------------------------------------------------------------------------
section('readFloat32 known patterns');
{
  // 1.0f = 0x3F800000 ; le bytes 00 00 80 3F ; be bytes 3F 80 00 00
  eq(readFloat32(new Uint8Array([0x00, 0x00, 0x80, 0x3f]), 0, 'le'), 1.0, '1.0f le');
  eq(readFloat32(new Uint8Array([0x3f, 0x80, 0x00, 0x00]), 0, 'be'), 1.0, '1.0f be');
  // 2.5f = 0x40200000 ; le bytes 00 00 20 40 ; be bytes 40 20 00 00
  eq(readFloat32(new Uint8Array([0x00, 0x00, 0x20, 0x40]), 0, 'le'), 2.5, '2.5f le');
  eq(readFloat32(new Uint8Array([0x40, 0x20, 0x00, 0x00]), 0, 'be'), 2.5, '2.5f be');
  // -1.5f = 0xBFC00000 ; le bytes 00 00 c0 bf ; be bytes bf c0 00 00
  eq(readFloat32(new Uint8Array([0x00, 0x00, 0xc0, 0xbf]), 0, 'le'), -1.5, '-1.5f le');
  eq(readFloat32(new Uint8Array([0xbf, 0xc0, 0x00, 0x00]), 0, 'be'), -1.5, '-1.5f be');
}

// ---------------------------------------------------------------------------
// 5. readChar (7-bit)
// ---------------------------------------------------------------------------
section('readChar');
{
  const b = new Uint8Array([0x41, 0x42, 0x00, 0xff]);
  eq(readChar(b, 0), 'A', 'readChar A');
  eq(readChar(b, 1), 'B', 'readChar B');
  eq(readChar(b, 2), '\0', 'readChar NUL terminator');
  eq(readChar(b, 3), String.fromCharCode(0x7f), 'readChar 7-bit mask of 0xFF');
}

// ---------------------------------------------------------------------------
// 6. readBits — 7-bit extraction in both endians
// ---------------------------------------------------------------------------
section('readBits 7-bit, both endians');
{
  // 0x80 = 0b10000000 (only bit 7 set)
  eq(readBits(0x80, 0, 7, 'le'), 0,  '0x80 le @0: value spans bits 0..6, all clear -> 0');
  eq(readBits(0x80, 7, 7, 'be'), 64, '0x80 be @7: MSB at bit 7, spans bits 1..7 -> 2^6 = 64');
  // 0x01 = 0b00000001 (only bit 0 set)
  eq(readBits(0x01, 0, 7, 'le'), 1,  '0x01 le @0: LSB at bit 0 -> 1');
  eq(readBits(0x01, 7, 7, 'be'), 0,  '0x01 be @7: bit 0 outside the span bits 1..7 -> 0');
  // 0x6B = 0b01101011 (bit 7 and bit 0 differ, so le and be give different results)
  eq(readBits(0x6b, 0, 7, 'le'), 0x6b, '0x6B le @0: bits 0..6 = 0b1101011 -> 0x6B');
  eq(readBits(0x6b, 7, 7, 'be'), 0x35, '0x6B be @7: bits 1..7 = 0b0110101 -> 0x35');
}

// ---------------------------------------------------------------------------
// 7. readBits — exhaustive INDEPENDENT bit-wise reference
//    (truly independent: loops over bits by hand, no DataView)
// ---------------------------------------------------------------------------
section('readBits exhaustive independent reference');
{
  function refLe(byte, bitOffset, numBits) {
    let v = 0;
    for (let i = 0; i < numBits; i++) {
      v |= ((byte >> (bitOffset + i)) & 1) << i;
    }
    return v;
  }
  function refBe(byte, bitOffset, numBits) {
    let v = 0;
    for (let k = 0; k < numBits; k++) {
      const byteBit = bitOffset - numBits + 1 + k; // k=0 is LSB .. k=numBits-1 is MSB
      v |= ((byte >> byteBit) & 1) << k;
    }
    return v;
  }

  let compared = 0;
  for (let byte = 0; byte < 256; byte++) {
    for (let numBits = 1; numBits <= 8; numBits++) {
      for (let bitOffset = 0; bitOffset <= 8 - numBits; bitOffset++) {
        eq(readBits(byte, bitOffset, numBits, 'le'), refLe(byte, bitOffset, numBits),
          `le byte=0x${byte.toString(16)} bitOffset=${bitOffset} numBits=${numBits}`);
        compared++;
      }
      for (let bitOffset = numBits - 1; bitOffset <= 7; bitOffset++) {
        eq(readBits(byte, bitOffset, numBits, 'be'), refBe(byte, bitOffset, numBits),
          `be byte=0x${byte.toString(16)} bitOffset=${bitOffset} numBits=${numBits}`);
        compared++;
      }
    }
  }
  console.log(`    compared ${compared} (byte, bitOffset, numBits, endian) combos against the reference`);
}

// ---------------------------------------------------------------------------
// 8. Write round-trips, both endians (value + explicit byte layout)
// ---------------------------------------------------------------------------
section('write* round-trips + byte layout');
{
  const u16vals = [0x0000, 0x1234, 0xffff];
  for (const v of u16vals) {
    for (const endian of ['le', 'be']) {
      const out = new Uint8Array(2);
      writeU16(out, 0, v, endian);
      eq(readU16(out, 0, endian), v, `U16 ${v} ${endian} round-trip`);
    }
  }
  // Explicit layout for 0x1234
  {
    const le = new Uint8Array(2);
    writeU16(le, 0, 0x1234, 'le');
    ok([...le], [0x34, 0x12], 'writeU16 le 0x1234 layout');
    const be = new Uint8Array(2);
    writeU16(be, 0, 0x1234, 'be');
    ok([...be], [0x12, 0x34], 'writeU16 be 0x1234 layout');
  }

  const u32vals = [0x00000000, 0x12345678, 0xffffffff];
  for (const v of u32vals) {
    for (const endian of ['le', 'be']) {
      const out = new Uint8Array(4);
      writeU32(out, 0, v, endian);
      eq(readU32(out, 0, endian), v, `U32 ${v} ${endian} round-trip`);
    }
  }
  {
    const le = new Uint8Array(4);
    writeU32(le, 0, 0x12345678, 'le');
    ok([...le], [0x78, 0x56, 0x34, 0x12], 'writeU32 le layout');
    const be = new Uint8Array(4);
    writeU32(be, 0, 0x12345678, 'be');
    ok([...be], [0x12, 0x34, 0x56, 0x78], 'writeU32 be layout');
  }

  const i16vals = [-32768, -1, 0, 1, 32767];
  for (const v of i16vals) {
    for (const endian of ['le', 'be']) {
      const out = new Uint8Array(2);
      writeI16(out, 0, v, endian);
      eq(readI16(out, 0, endian), v, `I16 ${v} ${endian} round-trip`);
    }
  }
  const i32vals = [-2147483648, -1, 0, 1, 2147483647];
  for (const v of i32vals) {
    for (const endian of ['le', 'be']) {
      const out = new Uint8Array(4);
      writeI32(out, 0, v, endian);
      eq(readI32(out, 0, endian), v, `I32 ${v} ${endian} round-trip`);
    }
  }

  const f32vals = [1.0, 2.5, -1.5, 0.0, -0.0];
  for (const v of f32vals) {
    for (const endian of ['le', 'be']) {
      const out = new Uint8Array(4);
      writeFloat32(out, 0, v, endian);
      eq(readFloat32(out, 0, endian), v, `F32 ${v} ${endian} round-trip`);
    }
  }
}

// ---------------------------------------------------------------------------
// 9. Real sample file header (14 bytes)
// ---------------------------------------------------------------------------
section('sample file 14-byte header');
{
  const bytes = new Uint8Array(fs.readFileSync(SAMPLE));
  const headerSize = readU8(bytes, 0);
  const protocolVersion = readU8(bytes, 1);
  const profileVersion = readU16(bytes, 2, 'le');
  const dataSize = readU32(bytes, 4, 'le');
  const dataType = readChar(bytes, 8) + readChar(bytes, 9) + readChar(bytes, 10) + readChar(bytes, 11);
  const dataCrc = readU16(bytes, 12, 'le');

  eq(headerSize, 14, 'headerSize');
  eq(protocolVersion, 0x20, 'protocolVersion');
  eq(profileVersion, 0x0882, 'profileVersion raw u16');
  eq(profileVersion, 2178, 'profileVersion decimal');
  eq(dataSize, 147985, 'dataSize');
  eq(dataType, '.FIT', 'dataType');
  eq(dataCrc, 0x41fe, 'dataCrc');
  eq(dataSize, bytes.length - headerSize - 2, 'dataSize == len - headerSize - 2');
}

// ---------------------------------------------------------------------------
// 10. Validation: bad input throws
// ---------------------------------------------------------------------------
section('validation errors');
{
  const b = new Uint8Array([0, 0]);
  const expectThrow = (fn, type, msg) => {
    checks++;
    assert.throws(fn, type, msg);
  };

  // Bad endian
  expectThrow(() => readU16(b, 0, 'LE'), TypeError, 'readU16 bad endian');
  expectThrow(() => readU32(b, 0, 'x'), TypeError, 'readU32 bad endian');
  expectThrow(() => readFloat32(b, 0, undefined), TypeError, 'readFloat32 undefined endian');
  expectThrow(() => writeU16(b, 0, 1, 'big'), TypeError, 'writeU16 bad endian');

  // Out-of-bounds reads
  expectThrow(() => readU16(b, 1, 'le'), RangeError, 'readU16 past end');
  expectThrow(() => readU32(b, 0, 'le'), RangeError, 'readU32 needs 4 bytes, only 2');
  expectThrow(() => readU8(b, 5, 'le'), RangeError, 'readU8 bad offset');
  expectThrow(() => readU8(b, -1), RangeError, 'readU8 negative offset');

  // Out-of-range write values
  expectThrow(() => writeU8(new Uint8Array(1), 0, 256), RangeError, 'writeU8 > 255');
  expectThrow(() => writeU8(new Uint8Array(1), 0, -1), RangeError, 'writeU8 < 0');
  expectThrow(() => writeU16(new Uint8Array(2), 0, -1, 'le'), RangeError, 'writeU16 negative');
  expectThrow(() => writeU16(new Uint8Array(2), 0, 0x10000, 'le'), RangeError, 'writeU16 > 0xFFFF');
  expectThrow(() => writeI16(new Uint8Array(2), 0, 32768, 'le'), RangeError, 'writeI16 above max');
  expectThrow(() => writeI16(new Uint8Array(2), 0, -32769, 'le'), RangeError, 'writeI16 below min');
  expectThrow(() => writeU32(new Uint8Array(4), 0, 0x100000000, 'le'), RangeError, 'writeU32 above max');
  expectThrow(() => writeU16(new Uint8Array(2), 0, 1.5, 'le'), TypeError, 'writeU16 non-integer');

  // readBits range errors
  expectThrow(() => readBits(0x80, 2, 7, 'le'), RangeError, 'readBits le overflow');
  expectThrow(() => readBits(0x80, 3, 7, 'be'), RangeError, 'readBits be underflow');
  expectThrow(() => readBits(300, 0, 7, 'le'), RangeError, 'readBits byte out of range');
  expectThrow(() => readBits(0x80, 0, 0, 'le'), RangeError, 'readBits numBits 0');
  expectThrow(() => readBits(0x80, 0, 9, 'le'), RangeError, 'readBits numBits 9');
}

// ---------------------------------------------------------------------------
console.log(`\nOK — ${sections} sections, ${checks} checks passed.`);