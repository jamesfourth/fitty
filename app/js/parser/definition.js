/**
 * FIT definition-message concern: definition framing constants, the
 * FieldDef / DeveloperFieldDef / DefinitionMessage typedefs,
 * `isDefinitionMessageByte`, and `parseDefinitionMessage`.
 *
 * Carved out of `app/js/parser.js` in T35 (membership map:
 * REFACTOR.md §8.1); `parser.js` remains the permanent facade. Original
 * task history for this concern:
 *   T06 — definition messages + field definitions (`parseDefinitionMessage`).
 *
 * `DEF_HEADER_BIT` and `LOCAL_TYPE_MASK` are exported for `data.js`'s framing
 * predicates (single-owner rule, REFACTOR.md §3 D1 / §8.1); every other
 * constant and typedef here is module-private.
 */

import { readU8, readU16 } from '../buffer.js';
import { getFieldInfo } from '../profile.js';

// --- Definition message (SPEC §6.3; FIT protocol definition-message format) ---
// Bit 6 (0x40) marks a definition message; bits 0–3 are the local message type.
export const DEF_HEADER_BIT = 0x40;
/** Low 4 bits of the header byte: the local message type (0..15). */
export const LOCAL_TYPE_MASK = 0x0f;
// Bit 5 (0x20) of the header byte: a developer-data block follows the fields.
const DEV_DATA_BIT = 0x20;
// The base-type id is the low 5 bits of the base-type byte; the high bit
// (0x80) is the "endianness-sensitive multi-byte type" flag (FIT profile reference).
const BASE_TYPE_MASK = 0x1f;
// Architecture byte: 0 = little-endian, 1 = big-endian (FIT protocol definition).
const ARCH_LE = 0x00;
const ARCH_BE = 0x01;
/** Fixed part of a definition message before the field list: 6 bytes. */
const DEF_FIXED_SIZE = 6;
/** Each regular field definition is exactly 3 bytes (number, size, baseType). */
const DEF_FIELD_SIZE = 3;
/** Each developer field definition is exactly 3 bytes (number, size, index). */
const DEF_DEV_FIELD_SIZE = 3;

/**
 * @typedef {object} FieldDef
 * A field definition parsed from a definition message.
 * @property {number} number       field number (bits 0–4, the 0x20 dev bit is NOT used here)
 * @property {number} size         field size in bytes (0 = variable-length, e.g. strings)
 * @property {number} baseType     base-type id, 0x00–0x10 (low 5 bits of the wire byte)
 * @property {number} baseTypeRaw  the raw base-type byte as stored (baseType | endian flag)
 * @property {number|null} scale   from the profile (T04); null when unknown / bit-packed
 * @property {number|null} offset  from the profile (T04); null when unknown / bit-packed
 * @property {'le'|'be'} endianness inherited from the definition's architecture
 * @property {{vendor: number|null, index: number}|null} devId reserved; always null —
 *                      developer fields are a separate trailing block (see
 *                      `DefinitionMessage.developerFields`), not a flag on this field.
 */

/**
 * @typedef {object} DeveloperFieldDef
 * A developer-data field definition from the trailing developer block.
 * @property {number} number  developer field number
 * @property {number} size    field size in bytes
 * @property {number} index   developerDataIndex — keys into the file's
 *                            `developerDataId` (207) messages to resolve the vendor,
 *                            and the `fieldDescription` (206) messages for name/units.
 */

/**
 * @typedef {object} DefinitionMessage
 * @property {Uint8Array} raw           exact original bytes of this definition message
 * @property {number} offset            byte offset of the message start within the file
 * @property {number} localType         local message type, 0..15
 * @property {number} reserved          the reserved byte (byte 1)
 * @property {number} architecture      the architecture byte (0 = LE, 1 = BE; raw value)
 * @property {'le'|'be'} endianness    derived: 'le' iff architecture === 0
 * @property {number} messageType       global message type (u16, endianness per architecture)
 * @property {number} numFields         count of regular field definitions
 * @property {FieldDef[]} fields        regular field definitions, in wire order
 * @property {DeveloperFieldDef[]} developerFields  developer field definitions (may be empty)
 * @property {number} size              total message length in bytes
 */

/**
 * True when `byte` is a definition-message header byte (bit 6, 0x40, set).
 * Compressed-timestamp data messages (bit 7 set) and plain data messages (bit 6
 * clear) return false. Per the FIT profile reference's dispatch, a byte with BOTH bit 7
 * and bit 6 set is a compressed-timestamp data message, not a definition — we
 * therefore require bit 7 to be clear as well.
 *
 * @param {number} byte
 * @returns {boolean}
 */
export function isDefinitionMessageByte(byte) {
  return (byte & 0x80) === 0 && (byte & DEF_HEADER_BIT) === DEF_HEADER_BIT;
}

/**
 * Parse one definition message beginning at `offset` in `bytes`.
 *
 * Layout (FIT protocol definition-message format, confirmed byte-for-byte
 * against the bundled sample file):
 * ```
 *   +0  header byte     0x40 | localType (bit 6); bit 5 (0x20) = developer block present
 *   +1  reserved        1 byte
 *   +2  architecture    1 byte: 0 = little-endian, 1 = big-endian
 *   +3  messageType     u16, endianness per architecture
 *   +5  numFields       u8
 *   +6  numFields × ( number u8, size u8, baseType u8 )
 *   then, iff bit 5 of the header is set:
 *          numDevFields u8, then numDevFields × ( number u8, size u8, index u8 )
 * ```
 *
 * **Divergence from SPEC §6.3 (documented, intentional):** the project's SPEC says
 * each field is followed by `scale (i8) + offset (i32)` in the binary and that
 * developer fields are flagged by `number & 0x20`. Neither matches the reference
 * FIT-profile reference or the sample file: the binary carries **no** scale/offset, and the
 * developer block is a separate trailing section flagged by **bit 5 of the header
 * byte**. Per SPEC §5.3 ("Match the FIT profile reference and the sample file") we follow
 * the FIT profile reference. `scale`/`offset` are filled from the T04 profile
 * (`getFieldInfo(messageType, number)`) and are `null` for unknown or bit-packed
 * fields (the profile stores those as non-scalar, so T04 emitted null).
 *
 * The message's exact `raw` slice and its file `offset` are stored so T08/T09 can
 * emit unedited definition messages unchanged (lossless round-trip).
 *
 * @param {Uint8Array|number[]} bytes
 * @param {number} offset
 * @returns {DefinitionMessage}
 * @throws {RangeError} when `bytes` is not a byte sequence, `offset` is out of
 *                      range, the byte at `offset` is not a definition header, or the
 *                      buffer is too short to hold the declared field / developer counts.
 */
export function parseDefinitionMessage(bytes, offset) {
  if (!bytes || typeof bytes.length !== 'number') {
    throw new RangeError('parseDefinitionMessage: bytes is required');
  }
  if (!Number.isInteger(offset) || offset < 0 || offset >= bytes.length) {
    throw new RangeError(
      `parseDefinitionMessage: offset ${offset} is outside [0, ${bytes.length - 1}]`
    );
  }

  const header = readU8(bytes, offset);
  if (!isDefinitionMessageByte(header)) {
    throw new RangeError(
      `parseDefinitionMessage: byte at offset ${offset} is 0x${header.toString(16).padStart(2, '0')}, not a definition header (expected 0x40 | localType)`
    );
  }

  const localType = header & LOCAL_TYPE_MASK;
  const hasDevBlock = (header & DEV_DATA_BIT) === DEV_DATA_BIT;

  // Fixed part: reserved (1) + architecture (1) + messageType (2) + numFields (1).
  if (offset + DEF_FIXED_SIZE > bytes.length) {
    throw new RangeError(
      `parseDefinitionMessage: buffer ends at ${bytes.length} but ${DEF_FIXED_SIZE} bytes of definition header are needed at ${offset}`
    );
  }

  const reserved = readU8(bytes, offset + 1);
  const architecture = readU8(bytes, offset + 2);
  // The FIT profile reference: endianness is little iff architecture === 0. We keep that
  // (any non-zero architecture byte decodes big-endian) but retain the raw value
  // so the encoder can reproduce it exactly.
  const endianness = architecture === ARCH_LE ? 'le' : 'be';
  const messageType = readU16(bytes, offset + 3, endianness);
  const numFields = readU8(bytes, offset + 5);

  const fields = [];
  for (let i = 0; i < numFields; i++) {
    const fieldOffset = offset + DEF_FIXED_SIZE + i * DEF_FIELD_SIZE;
    if (fieldOffset + DEF_FIELD_SIZE > bytes.length) {
      throw new RangeError(
        `parseDefinitionMessage: field ${i} of ${numFields} runs past the end of the buffer (${bytes.length} bytes)`
      );
    }
    const number = readU8(bytes, fieldOffset);
    const size = readU8(bytes, fieldOffset + 1);
    const baseTypeRaw = readU8(bytes, fieldOffset + 2);
    const baseType = baseTypeRaw & BASE_TYPE_MASK;
    const info = getFieldInfo(messageType, number);
    fields.push({
      number,
      size,
      baseType,
      baseTypeRaw,
      scale: info ? info.scale : null,
      offset: info ? info.offset : null,
      endianness,
      devId: null,
    });
  }

  // Developer block: only when bit 5 of the header byte is set. It follows the
  // regular fields: numDevFields (1) then numDevFields × (number, size, index).
  const developerFields = [];
  let end = offset + DEF_FIXED_SIZE + numFields * DEF_FIELD_SIZE;
  if (hasDevBlock) {
    if (end + 1 > bytes.length) {
      throw new RangeError(
        `parseDefinitionMessage: developer block at ${end} runs past the end of the buffer (${bytes.length} bytes)`
      );
    }
    const numDevFields = readU8(bytes, end);
    end += 1;
    for (let i = 0; i < numDevFields; i++) {
      const devOffset = end + i * DEF_DEV_FIELD_SIZE;
      if (devOffset + DEF_DEV_FIELD_SIZE > bytes.length) {
        throw new RangeError(
          `parseDefinitionMessage: developer field ${i} of ${numDevFields} runs past the end of the buffer (${bytes.length} bytes)`
        );
      }
      developerFields.push({
        number: readU8(bytes, devOffset),
        size: readU8(bytes, devOffset + 1),
        index: readU8(bytes, devOffset + 2),
      });
    }
    end += numDevFields * DEF_DEV_FIELD_SIZE;
  }

  const size = end - offset;
  const raw = bytes.slice(offset, end);

  return {
    raw,
    offset,
    localType,
    reserved,
    architecture,
    endianness,
    messageType,
    numFields,
    fields,
    developerFields,
    size,
  };
}
