/**
 * editor/wire.js — the shared wire-value kernel of the editor family (T36).
 *
 * Carved out of `app/js/editor.js` (membership map: REFACTOR.md
 * §8.2): base-type id constants, data-message guards, field locating, the
 * in-message offset walk, and the wire-value write/read/sentinel/validation
 * primitives. All three editor lifecycles (field editing T13, summary recalc
 * T16/T29, save-the-merge T23/T31/T32) call into this module; T37–T40 peel
 * those lifecycles into sibling modules that import it directly (siblings
 * never import the `../editor.js` facade). During T36–T39 `editor.js`
 * remains a real module importing this kernel.
 *
 * Depends on: buffer (endianness-aware writes). Operates on the SPEC §5.4
 * shapes produced by parse(); never imports parser/encoder.
 */

import { writeU8, writeU16, writeU32, writeI16, writeI32, writeFloat32 } from '../buffer.js';

// --- base-type ids (SPEC §6.5; FIT profile reference stream.readValue) -------------
export const BT_ENUM = 0x00;
export const BT_SINT8 = 0x01;
export const BT_UINT8 = 0x02;
export const BT_SINT16 = 0x03;
export const BT_UINT16 = 0x04;
export const BT_SINT32 = 0x05;
export const BT_UINT32 = 0x06;
export const BT_STRING = 0x07;
export const BT_FLOAT32 = 0x08;
export const BT_FLOAT64 = 0x09;
export const BT_UINT8Z = 0x0a;
export const BT_UINT16Z = 0x0b;
export const BT_UINT32Z = 0x0c;
export const BT_BYTE = 0x0d;
export const BT_SINT64 = 0x0e;
export const BT_UINT64 = 0x0f;
export const BT_UINT64Z = 0x10;

/** Global field number of the FIT `timestamp` field. */
export const TIMESTAMP_FIELD_NUMBER = 253;

/** 64-bit wire values are capped at the double-precision safe range. */
const MAX_ABS_64 = Number.MAX_SAFE_INTEGER; // 2^53 − 1

/** [min, max] wire range for the 8/16/32-bit integer base types. */
const INT_BOUNDS = {
  [BT_ENUM]: [0, 0xff],
  [BT_SINT8]: [-128, 127],
  [BT_UINT8]: [0, 0xff],
  [BT_SINT16]: [-0x8000, 0x7fff],
  [BT_UINT16]: [0, 0xffff],
  [BT_SINT32]: [-0x80000000, 0x7fffffff],
  [BT_UINT32]: [0, 0xffffffff],
  [BT_UINT8Z]: [0, 0xff],
  [BT_UINT16Z]: [0, 0xffff],
  [BT_UINT32Z]: [0, 0xffffffff],
};

/**
 * True when `msg` is a data message (SPEC §5.4) — as opposed to a definition
 * message: it carries a FieldData `fields` array, a linked `definition`, and
 * a boolean `compressedTimestamp` flag.
 * @param {object} msg
 * @returns {boolean}
 */
export function isDataMessage(msg) {
  return (
    !!msg &&
    typeof msg === 'object' &&
    Array.isArray(msg.fields) &&
    !!msg.definition &&
    Array.isArray(msg.definition.fields) &&
    typeof msg.compressedTimestamp === 'boolean'
  );
}

/**
 * Locate the regular (non-developer) field with wire number `fieldNumber` in
 * `msg.fields`. The FIRST non-dev match wins: dev-block numbers may collide
 * with regular numbers, and dev-block fields are not editable in T13.
 * @param {object} msg a data message.
 * @param {number} fieldNumber
 * @returns {object|null} the FieldData, or null when absent.
 */
export function findRegularField(msg, fieldNumber) {
  for (const f of msg.fields) {
    if (!f.isDeveloper && f.def && f.def.number === fieldNumber) return f;
  }
  return null;
}

/**
 * Compute the in-message byte offset of every field of `msg`, mirroring
 * parseDataMessage's walk exactly:
 *   pos starts at 1 (after the 1-byte message header);
 *   each regular field consumes its definition `size` bytes, except the 253
 *   field of a compressed-timestamp message, which consumes
 *   (size > 0 ? size : 4) bytes — the 1/2/3-byte relative-offset form per
 *   the definition's timestamp field size (non-standard sizes fall back to
 *   `size` bytes, or 4 when size is not a positive integer, exactly like
 *   readCompressedTimestamp);
 *   the trailing developer block comes after, each dev field consuming its
 *   `size` bytes.
 * @param {object} msg a data message.
 * @returns {{offsets: number[], total: number}} offsets[i] = start of
 *   msg.fields[i] in message bytes (same order: regular fields, then dev);
 *   total = where the walk ends (must equal msg.raw.length for a message
 *   produced by parse()).
 */
export function computeFieldOffsets(msg) {
  const def = msg.definition;
  const tsDef = def.fields.find((f) => f.number === TIMESTAMP_FIELD_NUMBER) || null;
  const compressed = msg.compressedTimestamp === true && tsDef !== null;
  const offsets = [];
  let pos = 1;
  for (const fdef of def.fields) {
    offsets.push(pos);
    let size;
    if (compressed && fdef.number === TIMESTAMP_FIELD_NUMBER) {
      size = Number.isInteger(fdef.size) && fdef.size > 0 ? fdef.size : 4;
    } else {
      size = Number.isInteger(fdef.size) && fdef.size >= 0 ? fdef.size : 0;
    }
    pos += size;
  }
  if (Array.isArray(def.developerFields)) {
    for (const ddef of def.developerFields) {
      offsets.push(pos);
      const size = Number.isInteger(ddef.size) && ddef.size >= 0 ? ddef.size : 0;
      pos += size;
    }
  }
  return { offsets, total: pos };
}

/**
 * Write a validated wire value into `buf` at `offset` per the field's base
 * type and endianness. `raw` is a Number for 8/16/32-bit and float types
 * (NaN is allowed for floats — the deleteField path) and a BigInt for
 * 64-bit types; for base type 0x07 it is the string value (encoded 7-bit,
 * NUL-terminated, zero-padded to `size`).
 * @param {Uint8Array} buf
 * @param {number} offset
 * @param {number} baseType
 * @param {number|bigint|string} raw
 * @param {'le'|'be'} endian
 * @param {number} size the field size in bytes (for strings).
 * @throws {RangeError} on a non-7-bit string char or an over-long string.
 */
export function writeWireValue(buf, offset, baseType, raw, endian, size) {
  switch (baseType) {
    case BT_ENUM:
    case BT_UINT8:
    case BT_UINT8Z:
      writeU8(buf, offset, raw);
      return;
    case BT_SINT8:
      writeU8(buf, offset, raw & 0xff);
      return;
    case BT_SINT16:
      writeI16(buf, offset, raw, endian);
      return;
    case BT_UINT16:
    case BT_UINT16Z:
      writeU16(buf, offset, raw, endian);
      return;
    case BT_SINT32:
      writeI32(buf, offset, raw, endian);
      return;
    case BT_UINT32:
    case BT_UINT32Z:
      writeU32(buf, offset, raw, endian);
      return;
    case BT_FLOAT32:
      writeFloat32(buf, offset, raw, endian);
      return;
    case BT_FLOAT64:
      new DataView(buf.buffer, buf.byteOffset + offset, 8).setFloat64(0, raw, endian === 'le');
      return;
    case BT_SINT64:
      new DataView(buf.buffer, buf.byteOffset + offset, 8).setBigInt64(0, raw, endian === 'le');
      return;
    case BT_UINT64:
    case BT_UINT64Z:
      new DataView(buf.buffer, buf.byteOffset + offset, 8).setBigUint64(0, raw, endian === 'le');
      return;
    case BT_STRING: {
      if (typeof raw !== 'string') {
        throw new RangeError(`editor: string field requires a string value, got ${typeof raw}`);
      }
      if (raw.length > size - 1) {
        throw new RangeError(
          `editor: string value "${raw}" (${raw.length} chars) does not fit a size-${size} field (max ${size - 1} chars + NUL terminator)`
        );
      }
      for (let i = 0; i < raw.length; i++) {
        const c = raw.codePointAt(i);
        if (c > 0x7f) {
          throw new RangeError(
            `editor: FIT strings are 7-bit; U+${c.toString(16).toUpperCase()} is not representable`
          );
        }
        buf[offset + i] = c;
      }
      // Remaining bytes stay 0x00 (NUL terminator + padding) — buf is pre-zeroed.
      return;
    }
    default:
      throw new RangeError(
        `editor: base type 0x${baseType.toString(16).padStart(2, '0')} is not writable (byte 0x0d and unknown base types are raw-only, SPEC §8)`
      );
  }
}

/**
 * Re-read the wire value from freshly written bytes exactly as the parser
 * would (so field.rawValue matches what a re-parse would produce).
 * @param {number} baseType
 * @param {Uint8Array} bytes
 * @param {'le'|'be'} endian
 * @returns {number|bigint|string} number (floats may be NaN), or the decoded
 *   string for base type 0x07.
 */
export function readBack(baseType, bytes, endian) {
  const le = endian === 'le';
  const dv = (off, size) => new DataView(bytes.buffer, bytes.byteOffset + off, size);
  switch (baseType) {
    case BT_ENUM:
    case BT_UINT8:
    case BT_UINT8Z:
      return bytes[0];
    case BT_SINT8:
      return bytes[0] >= 0x80 ? bytes[0] - 0x100 : bytes[0];
    case BT_SINT16:
      return dv(0, 2).getInt16(0, le);
    case BT_UINT16:
    case BT_UINT16Z:
      return dv(0, 2).getUint16(0, le);
    case BT_SINT32:
      return dv(0, 4).getInt32(0, le);
    case BT_UINT32:
    case BT_UINT32Z:
      return dv(0, 4).getUint32(0, le);
    case BT_FLOAT32:
      return dv(0, 4).getFloat32(0, le);
    case BT_FLOAT64:
      return dv(0, 8).getFloat64(0, le);
    case BT_SINT64:
      return Number(dv(0, 8).getBigInt64(0, le));
    case BT_UINT64:
    case BT_UINT64Z:
      return Number(dv(0, 8).getBigUint64(0, le));
    case BT_STRING: {
      let s = '';
      for (let i = 0; i < bytes.length; i++) {
        const c = bytes[i] & 0x7f;
        if (c === 0) break;
        s += String.fromCharCode(c);
      }
      return s;
    }
    default:
      throw new RangeError(`editor: cannot read back base type 0x${baseType.toString(16).padStart(2, '0')}`);
  }
}

/**
 * True when `rawValue` is the FIT "invalid" sentinel for `baseType` — the
 * exact logic of the parser's isInvalidRawValue (uint8 0xFF, sint8 0x7F,
 * uint16 0xFFFF, sint16 0x7FFF, uint32 0xFFFFFFFF, sint32 0x7FFFFFFF,
 * uint64 2^64−1, sint64 2^63−1, z-types 0, floats NaN, enum 0xFF).
 * field.value becomes null exactly when this returns true, mirroring what a
 * re-parse would report.
 * @param {number} baseType
 * @param {number|string} rawValue
 * @param {Uint8Array} rawBytes
 * @param {'le'|'be'} endian
 * @returns {boolean}
 */
export function isInvalidSentinel(baseType, rawValue, rawBytes, endian) {
  switch (baseType) {
    case BT_ENUM:
    case BT_UINT8:
      return rawValue === 0xff;
    case BT_UINT8Z:
      return rawValue === 0;
    case BT_SINT8:
      return rawValue === 0x7f;
    case BT_SINT16:
      return rawValue === 0x7fff;
    case BT_UINT16:
      return rawValue === 0xffff;
    case BT_UINT16Z:
      return rawValue === 0;
    case BT_SINT32:
      return rawValue === 0x7fffffff;
    case BT_UINT32:
      return rawValue === 0xffffffff;
    case BT_UINT32Z:
      return rawValue === 0;
    case BT_FLOAT32:
    case BT_FLOAT64:
      return typeof rawValue === 'number' && Number.isNaN(rawValue);
    case BT_SINT64:
    case BT_UINT64:
    case BT_UINT64Z: {
      const v = new DataView(rawBytes.buffer, rawBytes.byteOffset, 8).getBigUint64(0, endian === 'le');
      if (baseType === BT_SINT64) return v === 0x7fffffffffffffffn;
      if (baseType === BT_UINT64) return v === 0xffffffffffffffffn;
      return v === 0n;
    }
    default:
      return false;
  }
}

/**
 * Apply a prepared field edit: replace the field's raw bytes inside the
 * message's `raw` byte sequence, update the FieldData (rawBytes, rawValue,
 * value), and mark the message dirty. The message keeps its byte length (the
 * field size does not change), so the file layout — and every other
 * message's byte range — is untouched.
 * @param {object} fitFile
 * @param {number} msgIndex
 * @param {object} field the FieldData to update.
 * @param {Uint8Array} newRaw the new field bytes (length == field size).
 * @param {number|string} newRawValue the re-read wire value.
 * @param {number|string|null} decodedValue the post-edit decoded value (null
 *   when the wire value is the base type's invalid sentinel).
 */
export function applyFieldEdit(fitFile, msgIndex, field, newRaw, newRawValue, decodedValue) {
  const msg = fitFile.messages[msgIndex];
  const size = Number.isInteger(field.def.size) && field.def.size >= 0 ? field.def.size : 0;
  if (newRaw.length !== size) {
    throw new RangeError(`editor: internal: new raw length ${newRaw.length} != field size ${size}`);
  }
  const { offsets, total } = computeFieldOffsets(msg);
  if (total !== msg.raw.length) {
    throw new RangeError(
      `editor: message ${msgIndex} layout is inconsistent (field walk ends at ${total} bytes, raw is ${msg.raw.length}); refusing to splice`
    );
  }
  const fieldPos = msg.fields.indexOf(field);
  if (fieldPos < 0) {
    throw new RangeError('editor: internal: field is not a member of msg.fields');
  }
  const inMsg = offsets[fieldPos];
  const newMsgRaw = new Uint8Array(msg.raw.length);
  newMsgRaw.set(msg.raw.subarray(0, inMsg), 0);
  newMsgRaw.set(newRaw, inMsg);
  newMsgRaw.set(msg.raw.subarray(inMsg + size), inMsg + size);
  msg.raw = newMsgRaw;
  field.rawBytes = newRaw;
  field.rawValue = newRawValue;
  field.value = decodedValue;
  msg.dirty = true;
}

/**
 * Validate the (fitFile, msgIndex, fieldNumber) triple and locate the target
 * regular field.
 * @param {object} fitFile a parsed FitFile (SPEC §5.4) with `messages[]`.
 * @param {number} msgIndex index into fitFile.messages.
 * @param {number} fieldNumber wire field number, 0..255.
 * @returns {{msg: object, field: object}} the data message and its FieldData.
 * @throws {TypeError} when fitFile/messages are missing or the message at
 *   msgIndex is not a data message.
 * @throws {RangeError} when msgIndex/fieldNumber are out of range or the
 *   field number does not exist (regular fields only — dev-block fields are
 *   not editable in T13).
 */
export function locateField(fitFile, msgIndex, fieldNumber) {
  if (!fitFile || typeof fitFile !== 'object') {
    throw new TypeError('editor: fitFile is required (an object with a messages[] array)');
  }
  if (!Array.isArray(fitFile.messages)) {
    throw new TypeError('editor: fitFile.messages must be an array');
  }
  if (!Number.isInteger(msgIndex) || msgIndex < 0 || msgIndex >= fitFile.messages.length) {
    throw new RangeError(`editor: msgIndex ${msgIndex} is out of range [0, ${fitFile.messages.length - 1}]`);
  }
  const msg = fitFile.messages[msgIndex];
  if (!isDataMessage(msg)) {
    throw new TypeError(`editor: messages[${msgIndex}] is not a data message (definition messages have no editable fields)`);
  }
  if (!Number.isInteger(fieldNumber) || fieldNumber < 0 || fieldNumber > 0xff) {
    throw new RangeError(`editor: fieldNumber ${fieldNumber} must be an integer in [0, 255]`);
  }
  const field = findRegularField(msg, fieldNumber);
  if (!field) {
    throw new RangeError(
      `editor: field ${fieldNumber} not found in message ${msgIndex} (message 0x${msg.definition.messageType.toString(16).padStart(4, '0')}, localType ${msg.localType}) — developer-block fields are not editable in T13`
    );
  }
  return { msg, field };
}

/**
 * Check an 8/16/32-bit integer wire value against the base type's range.
 * @param {number} baseType
 * @param {number} raw
 * @returns {number} the validated value.
 * @throws {RangeError} on non-integer or out-of-range values.
 */
export function checkIntWireValue(baseType, raw) {
  const bounds = INT_BOUNDS[baseType];
  const [lo, hi] = bounds;
  if (!Number.isInteger(raw)) {
    throw new RangeError(`editor: wire value must be an integer (base 0x${baseType.toString(16).padStart(2, '0')}), got ${raw}`);
  }
  if (raw < lo || raw > hi) {
    throw new RangeError(`editor: wire value ${raw} is out of range for base 0x${baseType.toString(16).padStart(2, '0')} [${lo}, ${hi}]`);
  }
  return raw;
}

/**
 * Check a 64-bit wire value: a safe integer (double-precision limit) in the
 * base type's unsigned/signed range.
 * @param {number} baseType one of 0x0e (sint64), 0x0f (uint64), 0x10 (uint64z).
 * @param {number} raw
 * @returns {bigint} the validated value as BigInt.
 * @throws {RangeError}
 */
export function check64WireValue(baseType, raw) {
  if (!Number.isInteger(raw)) {
    throw new RangeError(`editor: wire value must be an integer (base 0x${baseType.toString(16).padStart(2, '0')}), got ${raw}`);
  }
  if (baseType === BT_SINT64) {
    if (raw < -MAX_ABS_64 || raw > MAX_ABS_64) {
      throw new RangeError(`editor: sint64 wire value must be a safe integer (|v| ≤ 2^53 − 1), got ${raw}`);
    }
    return BigInt(raw);
  }
  if (raw < 0 || raw > MAX_ABS_64) {
    throw new RangeError(`editor: ${baseType === BT_UINT64 ? 'uint64' : 'uint64z'} wire value must be a safe integer in [0, 2^53 − 1], got ${raw}`);
  }
  return BigInt(raw);
}
