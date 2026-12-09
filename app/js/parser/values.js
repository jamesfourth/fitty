/**
 * Scalar-decode primitives: the local 64-bit/float64/sint8 readers, FIT
 * null-terminated string decoding, invalid-sentinel detection, and
 * `decodeFieldValue` (base-type switch + profile scale/offset).
 *
 * Carved out of `app/js/parser.js` in T35 (membership map:
 * REFACTOR.md §8.1); `parser.js` remains the permanent facade. Consumed by
 * `data.js` (`parseDataMessage`); only `decodeFieldValue` is exported — the
 * rest are module-private. Note: base-type ids appear here as literal switch
 * cases, so this module consumes none of the mask/arch constants (those stay
 * owned by `definition.js` per §8.1 — nothing duplicated).
 */

import { readU8, readU16, readI16, readU32, readI32, readFloat32 } from '../buffer.js';
import { getFieldInfo } from '../profile.js';

// --- local read helpers (64-bit / float64 / sint8) not in buffer.js -------
function readSInt8(bytes, offset) {
  const v = readU8(bytes, offset);
  return v >= 0x80 ? v - 0x100 : v;
}
function readFloat64(bytes, offset, endian) {
  if (!Number.isInteger(offset) || offset < 0 || offset + 8 > bytes.length) {
    throw new RangeError(`readFloat64: offset ${offset} + 8 exceeds buffer length ${bytes.length}`);
  }
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getFloat64(0, endian === 'le');
}
function readBigUint64(bytes, offset, endian) {
  if (!Number.isInteger(offset) || offset < 0 || offset + 8 > bytes.length) {
    throw new RangeError(`readBigUint64: offset ${offset} + 8 exceeds buffer length ${bytes.length}`);
  }
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getBigUint64(0, endian === 'le');
}
function readBigInt64(bytes, offset, endian) {
  if (!Number.isInteger(offset) || offset < 0 || offset + 8 > bytes.length) {
    throw new RangeError(`readBigInt64: offset ${offset} + 8 exceeds buffer length ${bytes.length}`);
  }
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getBigInt64(0, endian === 'le');
}

/**
 * Decode a FIT null-terminated 7-bit string from raw bytes (stops at the first
 * 0x00). Used for base-type 0x07 (string) fields.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function decodeFitString(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i] & 0x7f;
    if (c === 0x00) break;
    s += String.fromCharCode(c);
  }
  return s;
}

/**
 * True when `rawValue` is the FIT "invalid" sentinel for base type `bt`.
 *
 * The FIT spec assigns each base type an "invalid" value meaning "not set /
 * not measured": uint8 0xFF, sint8 0x7F, uint16 0xFFFF, sint16 0x7FFF,
 * uint32 0xFFFFFFFF, sint32 0x7FFFFFFF, float NaN, uint64 2^64-1,
 * sint64 2^63-1, enum 0xFF. The "z" (zero) variants — uint8z, uint16z,
 * uint32z, uint64z — use 0 as the invalid sentinel (a raw 0 means "not
 * set"), unlike their non-z siblings. The reference decoder maps an invalid
 * raw value to null and then skips the field in the emitted message; we
 * mirror that observable behaviour.
 *
 * 64-bit types are compared on `rawBytes` (as BigInt) because a Number cannot
 * hold them exactly.
 *
 * @param {number} bt the field's base type.
 * @param {number} rawValue the decoded (unsigned/signed) number.
 * @param {Uint8Array} rawBytes the field's raw bytes (for 64-bit compare).
 * @param {string} endian 'be' or 'le'.
 * @returns {boolean}
 */
function isInvalidRawValue(bt, rawValue, rawBytes, endian) {
  switch (bt) {
    case 0x00: // enum (1 byte)
    case 0x02: // uint8
      return rawValue === 0xff;
    case 0x0a: // uint8z  — 0 is the "not set" sentinel (z = zero invalid)
      return rawValue === 0x00;
    case 0x01: // sint8
      return rawValue === 0x7f;
    case 0x03: // sint16
      return rawValue === 0x7fff;
    case 0x04: // uint16
      return rawValue === 0xffff;
    case 0x0b: // uint16z — 0 is the "not set" sentinel (z = zero invalid)
      return rawValue === 0x0000;
    case 0x05: // sint32
      return rawValue === 0x7fffffff;
    case 0x06: // uint32
      return rawValue === 0xffffffff;
    case 0x0c: // uint32z — 0 is the "not set" sentinel (z = zero invalid)
      return rawValue === 0x00000000;
    case 0x08: // float32
    case 0x09: // float64
      return typeof rawValue === 'number' && Number.isNaN(rawValue);
    case 0x0e: // sint64
      return big64(rawBytes, endian) === 0x7fffffffffffffffn;
    case 0x0f: // uint64
      return big64(rawBytes, endian) === 0xffffffffffffffffn;
    case 0x10: // uint64z — 0 is the "not set" sentinel (z = zero invalid)
      return big64(rawBytes, endian) === 0x0n;
    default:
      return false;
  }
}

/**
 * Read 8 bytes as an unsigned 64-bit BigInt, honouring endianness.
 * @param {Uint8Array} rawBytes exactly 8 bytes.
 * @param {string} endian 'be' or 'le'.
 * @returns {bigint}
 */
function big64(rawBytes, endian) {
  const b = endian === 'le' ? [...rawBytes].reverse() : [...rawBytes];
  let v = 0n;
  for (const byte of b) v = (v << 8n) | BigInt(byte);
  return v;
}

/**
 * Decode a single field's raw bytes into {rawValue, value} according to the
 * field's base type, endianness, and the profile's scale/offset.
 *
 * - `rawValue` = the value BEFORE scale/offset (the raw decoded number, or the
 *   raw byte array / decoded string for non-numeric types).
 * - `value` = the value AFTER scale/offset (for numeric fields): raw/scale −
 *   offset (the standard FIT scale/offset formula). For non-numeric
 *   fields, value === rawValue.
 *
 * @param {number} messageType the global message type (for profile lookup).
 * @param {object} def the field definition ({number, size, baseType, endianness, ...}).
 * @param {Uint8Array} rawBytes the field's raw bytes.
 * @returns {{rawValue: (number|string|Uint8Array|null), value: (number|string|Uint8Array|null)}}
 */
export function decodeFieldValue(messageType, def, rawBytes) {
  const endian = def.endianness;
  const bt = def.baseType;
  const len = rawBytes.length;
  let rawValue = null;
  let isNumeric = false;
  let isString = false;

  switch (bt) {
    case 0x00: // enum (1 byte)
    case 0x02: // uint8
    case 0x0a: // uint8z
      if (len >= 1) { rawValue = readU8(rawBytes, 0); isNumeric = true; }
      break;
    case 0x01: // sint8
      if (len >= 1) { rawValue = readSInt8(rawBytes, 0); isNumeric = true; }
      break;
    case 0x04: // uint16
    case 0x0b: // uint16z
      if (len >= 2) { rawValue = readU16(rawBytes, 0, endian); isNumeric = true; }
      break;
    case 0x03: // sint16
      if (len >= 2) { rawValue = readI16(rawBytes, 0, endian); isNumeric = true; }
      break;
    case 0x06: // uint32
    case 0x0c: // uint32z
      if (len >= 4) { rawValue = readU32(rawBytes, 0, endian); isNumeric = true; }
      break;
    case 0x05: // sint32
      if (len >= 4) { rawValue = readI32(rawBytes, 0, endian); isNumeric = true; }
      break;
    case 0x08: // float32
      if (len >= 4) { rawValue = readFloat32(rawBytes, 0, endian); isNumeric = true; }
      break;
    case 0x09: // float64
      if (len >= 8) { rawValue = readFloat64(rawBytes, 0, endian); isNumeric = true; }
      break;
    case 0x0f: // uint64
    case 0x10: // uint64z
      if (len >= 8) { rawValue = Number(readBigUint64(rawBytes, 0, endian)); isNumeric = true; }
      break;
    case 0x0e: // sint64
      if (len >= 8) { rawValue = Number(readBigInt64(rawBytes, 0, endian)); isNumeric = true; }
      break;
    case 0x07: // string
      rawValue = decodeFitString(rawBytes);
      isString = true;
      break;
    case 0x0d: // byte (developer/byte data — keep raw)
      rawValue = rawBytes;
      break;
    default:
      // Unknown base type → keep raw bytes (permissive, SPEC §8).
      rawValue = rawBytes;
      break;
  }

  let value;
  if (isString) {
    value = rawValue;
  } else if (rawValue === rawBytes) {
    // Non-numeric raw byte array (byte / unknown types): value === rawValue.
    value = rawValue;
  } else if (isNumeric && typeof rawValue === 'number') {
    if (isInvalidRawValue(bt, rawValue, rawBytes, endian)) {
      // Raw value is the FIT "invalid" sentinel for this base type: the field
      // is "not set". The reference decoder maps it to null — value
      // is null; rawValue/rawBytes are kept so the editor can re-derive.
      value = null;
    } else {
      const info = getFieldInfo(messageType, def.number);
      const scale = info && typeof info.scale === 'number' ? info.scale : 1;
      const off = info && typeof info.offset === 'number' ? info.offset : 0;
      value = (rawValue / scale) - off;
    }
  } else {
    value = rawValue;
  }

  return { rawValue, value };
}
