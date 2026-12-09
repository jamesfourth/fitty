/**
 * Data-message framing concern: header-byte predicates, compressed-timestamp
 * reading, `parseDataMessage`, and bit-packed component expansion.
 *
 * Carved out of `app/js/parser.js` in T35 (membership map:
 * REFACTOR.md §8.1); `parser.js` remains the permanent facade. Original
 * task history for this concern:
 *   T07 — data messages (compressed timestamps, bit-packing) via
 *   `parseDataMessage`.
 *
 * Imports the shared framing bits from `definition.js` (DEF_HEADER_BIT,
 * LOCAL_TYPE_MASK) and the scalar decoder from `values.js`
 * (decodeFieldValue) — single-owner rule, REFACTOR.md §3 D1.
 * `TIMESTAMP_FIELD_NUMBER` is exported for `assemble.js`'s chain-base walk.
 */

import { DEF_HEADER_BIT, LOCAL_TYPE_MASK } from './definition.js';
import { decodeFieldValue } from './values.js';

// ===========================================================================
// Data message (SPEC §6.2, §6.4, §6.5, §8; FIT protocol data-message format —
// header framing, raw field values, component expansion, scale/offset application)
// ===========================================================================
// A data message header byte: bit 7 = compressed-timestamp, bits 6–5 =
// architecture (0 LE / 1 BE), bits 0–3 = local message type. Bit 6 is CLEAR
// for data messages (bit 6 set = a definition message, handled by T06).
const COMPRESSED_TS_BIT = 0x80;
/** Right-shift to reach the architecture field (bits 6–5). */
const ARCH_SHIFT = 5;
/** Mask for the two-bit architecture field. */
const ARCH_MASK = 0x03;
/**
 * The FIT `timestamp` field number. Present (usually first) in most activity
 * messages; a compressed-timestamp data message stores a relative seconds
 * offset here instead of the full field.
 */
export const TIMESTAMP_FIELD_NUMBER = 253;

/**
 * True when the byte is a data-message header (bit 6 clear). Covers BOTH
 * plain data (bit 7 clear) and compressed-timestamp data (bit 7 set) — both
 * are data messages. Bit 6 set is a definition message (NOT data).
 *
 * @param {number} byte
 * @returns {boolean}
 */
export function isDataMessageByte(byte) {
  return Number.isInteger(byte) && byte >= 0 && byte <= 0xff && (byte & DEF_HEADER_BIT) === 0;
}

/**
 * True when the byte is a compressed-timestamp data-message header: bit 7 set
 * AND bit 6 clear. (Bit 7 set + bit 6 set is still compressed data, NOT a
 * definition — handled here and excluded from definitions in T06.)
 *
 * @param {number} byte
 * @returns {boolean}
 */
export function isCompressedTimestampByte(byte) {
  return Number.isInteger(byte) && byte >= 0 && byte <= 0xff &&
    (byte & COMPRESSED_TS_BIT) === COMPRESSED_TS_BIT &&
    (byte & DEF_HEADER_BIT) === 0;
}

/**
 * Decode a data-message header byte into its fields.
 *
 * @param {number} byte header byte (0..255).
 * @returns {{compressedTimestamp: boolean, architecture: number, localType: number}}
 *   compressedTimestamp = bit 7; architecture = bits 6–5 (0 LE / 1 BE);
 *   localType = bits 0–3.
 * @throws {RangeError} if byte is not an integer in [0,255].
 */
export function decodeMessageHeaderByte(byte) {
  if (!Number.isInteger(byte) || byte < 0 || byte > 0xff) {
    throw new RangeError(`decodeMessageHeaderByte: byte must be an integer in [0,255], got ${byte}`);
  }
  return {
    compressedTimestamp: (byte & COMPRESSED_TS_BIT) !== 0,
    architecture: (byte >> ARCH_SHIFT) & ARCH_MASK,
    localType: byte & LOCAL_TYPE_MASK,
  };
}

/**
 * Read a compressed timestamp from `bytes` at `offset`.
 *
 * The number of bytes (and bit width) is determined by the definition's
 * `timestamp` field `size` (SPEC §6.4):
 *   size 1 → 1 byte, 7-bit seconds;
 *   size 2 → 2 bytes, 12-bit seconds (low nibble of byte 1 = high 4 bits);
 *   size 3 → 3 bytes, 20-bit seconds (low nibble of byte 2 = high 4 bits).
 * No standard form exists for other sizes; for those we fall back to reading
 * `tsFieldSize` bytes as an unsigned little-endian seconds offset and record
 * a warning (permissive, SPEC §8).
 *
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} tsFieldSize the definition's timestamp field `size` (1/2/3/...).
 * @param {string[]} warnings collected warnings (mutated in place; optional).
 * @returns {{seconds: number, size: number, bits: number, rawBytes: Uint8Array}}
 * @throws {RangeError} on bad bytes/offset or a short buffer.
 */
export function readCompressedTimestamp(bytes, offset, tsFieldSize, warnings) {
  if (!bytes || typeof bytes.length !== 'number') {
    throw new RangeError('readCompressedTimestamp: bytes (Uint8Array) is required');
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError(`readCompressedTimestamp: offset must be a non-negative integer, got ${offset}`);
  }
  const warn = Array.isArray(warnings) ? warnings : [];
  let size;
  let bits;
  if (tsFieldSize === 1) { size = 1; bits = 7; }
  else if (tsFieldSize === 2) { size = 2; bits = 12; }
  else if (tsFieldSize === 3) { size = 3; bits = 20; }
  else {
    size = Number.isInteger(tsFieldSize) && tsFieldSize > 0 ? tsFieldSize : 4;
    bits = size * 8;
    warn.push(`readCompressedTimestamp: non-standard timestamp field size ${tsFieldSize}; reading ${size} bytes as unsigned LE seconds offset`);
  }
  if (offset + size > bytes.length) {
    throw new RangeError(`readCompressedTimestamp: buffer has ${bytes.length} bytes, need ${offset + size} at offset ${offset}`);
  }
  const rawBytes = bytes.slice(offset, offset + size);
  let seconds;
  if (tsFieldSize === 1) {
    seconds = rawBytes[0] & 0x7f;
  } else if (tsFieldSize === 2) {
    seconds = rawBytes[0] | (((rawBytes[1]) & 0x0f) << 8);
  } else if (tsFieldSize === 3) {
    seconds = rawBytes[0] | (rawBytes[1] << 8) | (((rawBytes[2]) & 0x0f) << 16);
  } else {
    seconds = 0;
    for (let i = 0; i < size; i++) seconds |= rawBytes[i] << (8 * i);
  }
  return { seconds, size, bits, rawBytes };
}

/**
 * Parse ONE data message (plain or compressed-timestamp) located at `offset`.
 *
 * The caller must supply the matching `definition` (from T06
 * `parseDefinitionMessage`) for this message's localType. Fields are decoded in
 * wire order using the definition's field list. A compressed-timestamp message
 * stores a relative seconds offset in the `timestamp` (253) field (1/2/3 bytes
 * per the definition's timestamp field size) instead of the full field; it is
 * resolved to an absolute epoch time against `ctx.timeFromEpoch` — the BASE
 * timestamp for this message (see below).
 *
 * Trailing developer-field data (when the definition carries a developer block)
 * is consumed so the caller's position stays aligned; it is kept as raw bytes
 * (SPEC §8: never re-derive developer data).
 *
 * @param {Uint8Array} bytes the buffer (whole file or a slice) containing the message.
 * @param {number} offset index of the message's header byte.
 * @param {object} definition a parsed DefinitionMessage (T06) with `fields[]`.
 * @param {object} [ctx] { timeFromEpoch?: number|null, warnings?: string[] }.
 *   timeFromEpoch = the BASE timestamp (epoch seconds) this message's
 *   compressed offset resolves against. parse() threads the previous
 *   message's resolvable timestamp as the base (T23 chain semantics; seeded
 *   by a time-from-epoch field 0), so the name is historical — this function
 *   only ever sees "the base for THIS message". null = no base known yet →
 *   the resolved value is null (+ warning). warnings = a list to collect
 *   permissive-decode warnings into.
 * @returns {object} the SPEC §5.4 DataMessage:
 *   { raw, offset, localType, compressedTimestamp, definition, fields, dirty }.
 *   `fields` is the array of FieldData {index, def, rawBytes, rawValue, value}
 *   in wire order (developer fields appended last, marked isDeveloper: true).
 *   `dirty` is always false (the parser never mutates a parsed message).
 * @throws {RangeError} on bad bytes/offset, a missing definition, or a
 *   short buffer (declared field/developer bytes run past the end).
 */
export function parseDataMessage(bytes, offset, definition, ctx) {
  if (!bytes || typeof bytes.length !== 'number') {
    throw new RangeError('parseDataMessage: bytes (Uint8Array) is required');
  }
  if (!Number.isInteger(offset) || offset < 0 || offset >= bytes.length) {
    throw new RangeError(`parseDataMessage: offset ${offset} is outside [0, ${bytes.length - 1}]`);
  }
  if (!definition || !Array.isArray(definition.fields)) {
    throw new RangeError('parseDataMessage: a parsed DefinitionMessage (with fields[]) is required');
  }
  const context = ctx || {};
  const warnings = Array.isArray(context.warnings) ? context.warnings : [];
  const timeFromEpoch = context.timeFromEpoch;

  const header = decodeMessageHeaderByte(bytes[offset]);
  const localType = header.localType;
  const compressed = header.compressedTimestamp;

  const timestampField = definition.fields.find((f) => f.number === TIMESTAMP_FIELD_NUMBER) || null;
  const effectiveCompressed = compressed && timestampField !== null;
  if (compressed && timestampField === null) {
    warnings.push(`parseDataMessage: compressed-timestamp header (localType ${localType}) but the definition has no timestamp (253) field; decoding payload as normal`);
  }

  let pos = offset + 1; // skip the 1-byte header
  const fields = [];

  for (let i = 0; i < definition.fields.length; i++) {
    const def = definition.fields[i];
    let rawBytes;
    let rawValue;
    let value;

    if (effectiveCompressed && def.number === TIMESTAMP_FIELD_NUMBER) {
      const comp = readCompressedTimestamp(bytes, pos, timestampField.size, warnings);
      rawBytes = comp.rawBytes;
      rawValue = comp.seconds; // the stored relative seconds offset
      if (typeof timeFromEpoch === 'number') {
        value = timeFromEpoch + comp.seconds; // resolved absolute epoch time
      } else {
        value = null;
        warnings.push(`parseDataMessage: compressed timestamp (localType ${localType}) but no time-from-epoch known yet; value null`);
      }
      pos += comp.size;
    } else {
      const size = Number.isInteger(def.size) && def.size >= 0 ? def.size : 0;
      if (size === 0) {
        rawBytes = new Uint8Array(0);
        rawValue = null;
        value = null;
        warnings.push(`parseDataMessage: field ${def.number} (localType ${localType}) has size 0 (variable-length); stored as empty raw bytes`);
      } else {
        if (pos + size > bytes.length) {
          throw new RangeError(`parseDataMessage: field ${def.number} at offset ${pos} needs ${size} bytes but buffer ends at ${bytes.length}`);
        }
        rawBytes = bytes.slice(pos, pos + size);
        const decoded = decodeFieldValue(definition.messageType, def, rawBytes);
        rawValue = decoded.rawValue;
        value = decoded.value;
      }
      pos += size;
    }

    fields.push({ index: i, def, rawBytes, rawValue, value });
  }

  // Consume trailing developer-field data (keeps the walk aligned; raw only).
  if (Array.isArray(definition.developerFields) && definition.developerFields.length > 0) {
    for (const devDef of definition.developerFields) {
      const size = Number.isInteger(devDef.size) && devDef.size >= 0 ? devDef.size : 0;
      if (pos + size > bytes.length) {
        throw new RangeError(`parseDataMessage: developer field ${devDef.number} at offset ${pos} needs ${size} bytes but buffer ends at ${bytes.length}`);
      }
      const devRaw = bytes.slice(pos, pos + size);
      fields.push({ index: fields.length, def: devDef, rawBytes: devRaw, rawValue: devRaw, value: devRaw, isDeveloper: true });
      pos += size;
    }
  }

  const raw = bytes.slice(offset, pos);

  return {
    raw,
    offset,
    localType,
    compressedTimestamp: compressed,
    definition,
    fields,
    dirty: false,
  };
}

/**
 * Expand a bit-packed parent field's value into its component sub-fields.
 *
 * Component expansion per the FIT protocol: the parent's decoded numeric
 * value is read LSB-first (bit 0 = LSB of the value)
 * and each component j takes `components[j].bits` bits starting at the running
 * bit offset. Each component's value is then scaled by the PARENT's
 * per-component scale/offset: value = extracted/scale − offset (defaults
 * scale 1, offset 0).
 *
 * This is the generic, spec-agnostic form: the caller supplies the component
 * spec (our minimal T04 profile carries no components/bits arrays, so real
 * files must pass the spec explicitly — see the scratch note in
 * scratch/t07-data.md).
 *
 * @param {number} parentValue the parent field's decoded numeric value.
 * @param {object} componentSpec { components: [{ fieldNumber, bits, scale, offset }] }
 *   `bits` is the width in bits (1..64); `scale`/`offset` are the parent's
 *   per-component scale/offset (default 1/0 when omitted).
 * @returns {Array<{fieldNumber, bits, rawValue, value}>} one entry per
 *   component, in spec order. `rawValue` = the extracted bits (before the
 *   parent's scale/offset), `value` = rawValue/scale − offset.
 * @throws {RangeError} on a non-finite parent, a bad/empty component spec,
 *   or components exceeding 64 bits.
 */
export function expandBitPackedComponents(parentValue, componentSpec) {
  if (typeof parentValue !== 'number' || !Number.isFinite(parentValue)) {
    throw new RangeError(`expandBitPackedComponents: parentValue must be a finite number, got ${parentValue}`);
  }
  if (!componentSpec || !Array.isArray(componentSpec.components) || componentSpec.components.length === 0) {
    throw new RangeError('expandBitPackedComponents: componentSpec.components (non-empty array) is required');
  }
  const parentBits = BigInt.asUintN(64, BigInt(Math.trunc(parentValue)));
  const out = [];
  let startBit = 0n;
  for (const comp of componentSpec.components) {
    const bits = comp.bits;
    if (!Number.isInteger(bits) || bits < 1 || bits > 64) {
      throw new RangeError(`expandBitPackedComponents: component.bits must be an integer in [1,64], got ${bits}`);
    }
    if (startBit + BigInt(bits) > 64n) {
      throw new RangeError(`expandBitPackedComponents: components exceed 64 bits (startBit ${startBit}, bits ${bits})`);
    }
    const mask = (1n << BigInt(bits)) - 1n;
    const extracted = Number((parentBits >> startBit) & mask);
    const scale = Number.isFinite(comp.scale) ? comp.scale : 1;
    const off = Number.isFinite(comp.offset) ? comp.offset : 0;
    const value = (extracted / scale) - off;
    out.push({ fieldNumber: comp.fieldNumber, bits, rawValue: extracted, value });
    startBit += BigInt(bits);
  }
  return out;
}
