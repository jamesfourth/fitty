/**
 * Lossless re-encoder (SPEC §5.1, §5.4, §6.7).
 *
 * T09 — lossless round-trip (no edits): `encode(fitFile)` reproduces the
 * original file byte-for-byte for an unedited file, i.e.
 *   `encode(parse(bytes)) === bytes`.
 * T14 — re-encoding dirty (edited) messages: a dirty DataMessage's `raw` bytes
 *   are replaced by a re-encoding from its decoded fields (see
 *   `reEncodeDataMessage` below). The result is byte-identical to the
 *   message's `raw` when the message was produced by `parse` and then edited
 *   via `editor.setField`/`deleteField`, because:
 *     (a) the in-message field layout is walked in the exact same order as
 *         the parser's `parseDataMessage`,
 *     (b) the source of truth for every non-253 field is its `rawBytes`
 *         (which, for an edited field, was spliced into `msg.raw` by T13's
 *         `applyFieldEdit`), and
 *     (c) a 253 field of an effective compressed-timestamp message is
 *         re-encoded from `field.rawValue` (the relative seconds offset) using
 *         the same byte layout as the parser's `readCompressedTimestamp`.
 *
 * Strategy (mirrors the parser's lossless invariant):
 *   1. REBUILD the header (12 or 14 bytes) from `header.{size, protocolVersion,
 *      profileVersion}`, with `dataSize` = the SUM of every message's `raw`
 *      length (never the stored `header.dataSize`), and — for 14-byte headers
 *      only — `dataCrc` = FF01 over the 12 header bytes (0..11).
 *   2. APPEND each message's bytes in file order:
 *        - non-dirty message → its `raw` unchanged (definitions and data
 *          interleaved, exactly as `parse` stored them);
 *        - dirty DataMessage → `reEncodeDataMessage(msg)` (T14).
 *   3. APPEND the recomputed file CRC-16 (FF01 over header + data, i.e.
 *      everything except the final 2 bytes) as u16 LE.
 *
 * Why the rebuild is byte-for-byte identical for a well-formed file: the
 * rebuilt 12/14 header bytes equal the original (same size / protocolVersion /
 * profileVersion / dataSize), the recomputed `dataCrc` equals the stored one
 * (the original was correctly formed), and the recomputed file CRC equals the
 * stored one. A file whose stored CRCs are wrong is "corrected" — the output
 * is the canonical form, so a correct round-trip requires a well-formed input.
 *
 * Depends on: buffer (endianness-aware writes), crc16 (FF01 CRC-16).
 *
 * Protocol reference: the FIT file-header layout and the "recompute CRCs
 * on write" behaviour follow the FIT protocol's file-format definition (see
 * SPEC.md §5.3 and §6.7). For dirty DataMessages we rebuild bytes
 * field-by-field (the FIT profile reference has no lossless re-encoder — it
 * never re-encodes a message that was already parsed).
 */

import { writeU8, writeU16, writeU32 } from './buffer.js';
import { crc16 } from './crc16.js';

/** 14-byte header = carries a 2-byte header CRC (dataCrc). */
const HEADER_SIZE_WITH_CRC = 14;
/** 12-byte header = no header CRC (dataCrc is null). */
const HEADER_SIZE_WITHOUT_CRC = 12;
/** The trailing file CRC is always 2 bytes, little-endian. */
const FILE_CRC_SIZE = 2;
/** The 12 header bytes that precede `dataCrc` (the range it is computed over). */
const HEADER_CRC_INPUT_SIZE = 12;
/** The 4-byte `dataType` marker ".FIT" (0x2E 0x46 0x49 0x54). */
const FIT_DATA_TYPE = [0x2e, 0x46, 0x49, 0x54];
/** Data-message header bit 7 (0x80): compressed-timestamp form. */
const DATA_COMPRESSED_TS_BIT = 0x80;
/** The wire field number of the FIT `timestamp` field (253 = 0xFD). */
const TIMESTAMP_FIELD_NUMBER = 253;

/**
 * Re-encode one dirty DataMessage (SPEC §5.4, §6.4) from its parsed field
 * data into a fresh byte sequence, mirroring the parser's `parseDataMessage`
 * field walk byte-for-byte:
 *
 *   +0  header byte     PRESERVED from msg.raw[0] (T13 does not modify it).
 *       The architecture bits in a data-message header are informational only
 *       (the parser reads endianness from the DEFINITION message, not the
 *       data header), so reconstructing from def.endianness would corrupt
 *       the byte (e.g. BE + localType 0 → 0x40, a definition-header byte).
 *       A manually-constructed message without msg.raw falls back to
 *       reconstructing from the message's own flags.
 *   +1  regular fields, in `definition.fields` order:
 *         - field 253 of an EFFECTIVE compressed-timestamp message
 *           (compressedTimestamp flag set AND the definition has a 253 field)
 *           → re-encode `field.rawValue` (relative seconds) using the
 *             `readCompressedTimestamp` byte layout (1/2/3 bytes, or the
 *             parser's LE u32 fallback for non-standard sizes).
 *         - field 253 NOT in an effective compressed message (the
 *           message's compressedTimestamp flag is clear) → emit `rawBytes`
 *             unchanged (a plain 4-byte epoch seconds).
 *         - every other field → emit `field.rawBytes` unchanged (size 0
 *           emits 0 bytes — the variable-length form; the editor T13
 *           refuses to write such fields, so a dirty message with a
 *           size-0 field only arises via a pre-set dirty flag).
 *   +N  developer block (if `definition.developerFields` is non-empty):
 *         each dev field's `rawBytes` unchanged, in `developerFields` order.
 *
 * Why `rawBytes` (not `rawValue`) is the source of truth for every
 * non-253 field: 64-bit types have `rawValue` as a Number (lost precision)
 * but `rawBytes` holds the exact wire; developer fields, byte/unknown-base-
 * type fields, and bit-packed parents all store their wire bytes in
 * `rawBytes`. A T13 edit splices the new field raw into `msg.raw` AND sets
 * `field.rawBytes` to the same new bytes, so the rebuilt message is
 * byte-identical to `msg.raw` for a parse-then-edit flow.
 *
 * Why `rawValue` is the source of truth for an effective compressed 253:
 * the parser stores the relative seconds as `field.rawValue` (a Number) and
 * the wire bytes as `field.rawBytes`; after a T13 edit the 253 field is
 * NOT editable (setField throws RangeError on it), so its rawBytes remain
 * the original. We re-encode from `rawValue` so that the re-encoding logic
 * is independent of the exact raw-bytes layout (the byte layout is derived
 * from `tsField.size`, matching the parser). For an unedited compressed
 * message this yields the same bytes as the original (the parser's
 * `readCompressedTimestamp` decoded `rawValue` from those same bytes).
 *
 * @param {object} msg a DataMessage (SPEC §5.4):
 *   `{ raw, offset, localType, compressedTimestamp, definition, fields, dirty }`
 *   where `definition` is `{ endianness, fields, developerFields, ... }`.
 * @returns {Uint8Array} the re-encoded message bytes.
 * @throws {TypeError} when `msg`/`msg.definition`/`msg.fields` is missing.
 * @throws {RangeError} on a negative/overflow `rawValue` for a compressed
 *   timestamp (outside the form's bit width), or a missing/inconsistent
 *   `rawBytes` on any field (defensive; a parse-produced message never hits
 *   this, but a manually-constructed one may).
 */
export function reEncodeDataMessage(msg) {
  if (!msg || typeof msg !== 'object') {
    throw new TypeError('reEncodeDataMessage: msg is required');
  }
  const def = msg.definition;
  if (!def || !Array.isArray(def.fields)) {
    throw new TypeError('reEncodeDataMessage: msg.definition.fields (array) is required');
  }
  if (!Array.isArray(msg.fields)) {
    throw new TypeError('reEncodeDataMessage: msg.fields (array) is required');
  }
  if (typeof msg.localType !== 'number' || msg.localType < 0 || msg.localType > 0xf) {
    throw new RangeError(`reEncodeDataMessage: msg.localType must be 0..15, got ${msg.localType}`);
  }
  const compressedFlag = msg.compressedTimestamp === true;
  const tsDef = def.fields.find((f) => f.number === TIMESTAMP_FIELD_NUMBER) || null;
  const effectiveCompressed = compressedFlag && tsDef !== null;

  // --- header byte --------------------------------------------------------
  // CRITICAL: the data-message header byte is PRESERVED from `msg.raw[0]`,
  // NOT reconstructed from `def.endianness`. The architecture bits (bits 6–5)
  // in a data-message header are informational only — they do NOT affect how
  // the message bytes are interpreted (the parser reads the architecture from
  // the DEFINITION message, not the data header). Reconstructing from
  // `def.endianness` would produce 0x40 | localType for a BE message with
  // localType 0, which is byte-identical to a definition-header byte and
  // would corrupt the output. T13 edits never modify the header byte, so
  // `msg.raw[0]` is the original byte.
  let headerByte;
  if (msg.raw && typeof msg.raw.length === 'number' && msg.raw.length >= 1) {
    headerByte = msg.raw[0];
  } else {
    // Fallback for a manually-constructed message without msg.raw: reconstruct
    // from the message's flags. (A parse-produced message always has msg.raw.)
    const archBits = def.endianness === 'be' ? 0x40 : 0x00;
    headerByte = (compressedFlag ? DATA_COMPRESSED_TS_BIT : 0) | archBits | (msg.localType & 0x0f);
  }

  // --- compute the total message length (walk, mirroring parseDataMessage)
  let totalLen = 1; // header byte
  for (const fdef of def.fields) {
    let size;
    if (effectiveCompressed && fdef.number === TIMESTAMP_FIELD_NUMBER) {
      size = Number.isInteger(fdef.size) && fdef.size > 0 ? fdef.size : 4;
    } else {
      size = Number.isInteger(fdef.size) && fdef.size >= 0 ? fdef.size : 0;
    }
    totalLen += size;
  }
  if (Array.isArray(def.developerFields)) {
    for (const ddef of def.developerFields) {
      const size = Number.isInteger(ddef.size) && ddef.size >= 0 ? ddef.size : 0;
      totalLen += size;
    }
  }
  // Sanity: for a parse-produced message, this must equal msg.raw.length.
  // (The editor T13 keeps the message byte-length unchanged across an edit.)
  if (msg.raw && typeof msg.raw.length === 'number' && msg.raw.length !== totalLen) {
    throw new RangeError(
      `reEncodeDataMessage: field walk ends at ${totalLen} bytes but msg.raw is ${msg.raw.length}; message layout is inconsistent (refusing to emit)`
    );
  }

  // --- allocate and fill --------------------------------------------------
  const out = new Uint8Array(totalLen);
  out[0] = headerByte;
  let pos = 1;

  // The parser's parseDataMessage pushes regular fields in definition.fields
  // order (dev fields appended after), so the i-th regular def corresponds
  // to msg.fields[i] for i < def.fields.length, and the i-th dev def to
  // msg.fields[def.fields.length + i].
  for (let i = 0; i < def.fields.length; i++) {
    const fdef = def.fields[i];
    const field = msg.fields[i];
    if (!field || !field.rawBytes) {
      throw new RangeError(`reEncodeDataMessage: msg.fields[${i}] is missing or has no rawBytes (field ${fdef.number})`);
    }
    let size;
    if (effectiveCompressed && fdef.number === TIMESTAMP_FIELD_NUMBER) {
      size = Number.isInteger(fdef.size) && fdef.size > 0 ? fdef.size : 4;
    } else {
      size = Number.isInteger(fdef.size) && fdef.size >= 0 ? fdef.size : 0;
    }
    if (size === 0) {
      // Variable-length field: emits no bytes (the parser stores rawBytes
      // empty and rawValue null for these; the editor T13 refuses to write
      // them, so a dirty message with a size-0 field only arises via a
      // pre-set dirty flag on an unedited field).
      continue;
    }
    if (effectiveCompressed && fdef.number === TIMESTAMP_FIELD_NUMBER) {
      // Re-encode the relative seconds offset per the parser's
      // readCompressedTimestamp layout. `field.rawValue` is the decoded
      // seconds (a Number). For sizes 1/2/3 the layout masks high bits of
      // the upper byte(s) to zero (7/12/20-bit forms); for other sizes the
      // parser falls back to a size-byte unsigned LE seconds offset.
      const secs = field.rawValue;
      if (!Number.isInteger(secs) || secs < 0) {
        throw new RangeError(
          `reEncodeDataMessage: compressed timestamp rawValue must be a non-negative integer, got ${secs}`
        );
      }
      if (fdef.size === 1) {
        if (secs > 0x7f) throw new RangeError(`reEncodeDataMessage: compressed ts (1-byte) out of range: ${secs} > 0x7f`);
        out[pos] = secs & 0x7f;
      } else if (fdef.size === 2) {
        if (secs > 0x0fff) throw new RangeError(`reEncodeDataMessage: compressed ts (2-byte) out of range: ${secs} > 0x0fff`);
        out[pos] = secs & 0xff;
        out[pos + 1] = ((secs >> 8) & 0x0f) << 4; // high nibble only
      } else if (fdef.size === 3) {
        if (secs > 0x0fffff) throw new RangeError(`reEncodeDataMessage: compressed ts (3-byte) out of range: ${secs} > 0x0fffff`);
        out[pos] = secs & 0xff;
        out[pos + 1] = (secs >> 8) & 0xff;
        out[pos + 2] = ((secs >> 16) & 0x0f) << 4; // high nibble only
      } else {
        // Non-standard size: parser reads `size` bytes as unsigned LE.
        // Mirror that: emit the value as `size`-byte unsigned LE.
        for (let b = 0; b < size; b++) {
          out[pos + b] = (secs >> (8 * b)) & 0xff;
        }
      }
    } else {
      // Non-253 field (or 253 in a non-effective-compressed message):
      // emit `field.rawBytes` unchanged. The length must match `size`.
      const rb = field.rawBytes;
      if (typeof rb.length !== 'number' || rb.length !== size) {
        throw new RangeError(
          `reEncodeDataMessage: field ${fdef.number} rawBytes length ${rb.length} != definition size ${size}`
        );
      }
      out.set(rb, pos);
    }
    pos += size;
  }

  // --- developer block (after the regular fields, in developerFields order)
  if (Array.isArray(def.developerFields)) {
    const devStartIdx = def.fields.length;
    for (let i = 0; i < def.developerFields.length; i++) {
      const ddef = def.developerFields[i];
      const field = msg.fields[devStartIdx + i];
      if (!field || !field.rawBytes) {
        throw new RangeError(`reEncodeDataMessage: dev field ${ddef.number} is missing rawBytes (msg.fields[${devStartIdx + i}])`);
      }
      const size = Number.isInteger(ddef.size) && ddef.size >= 0 ? ddef.size : 0;
      if (size === 0) continue;
      const rb = field.rawBytes;
      if (typeof rb.length !== 'number' || rb.length !== size) {
        throw new RangeError(
          `reEncodeDataMessage: dev field ${ddef.number} rawBytes length ${rb.length} != definition size ${size}`
        );
      }
      out.set(rb, pos);
      pos += size;
    }
  }

  // pos must equal totalLen (defensive; the walk is deterministic).
  if (pos !== totalLen) {
    throw new RangeError(`reEncodeDataMessage: internal: filled ${pos} bytes, expected ${totalLen}`);
  }
  return out;
}

/**
 * Encode a parsed FitFile back into file bytes (SPEC §5.1, §5.4).
 *
 * For an unedited file (`encode(parse(bytes))`) the result is `bytes`
 * byte-for-byte: the header is rebuilt from its fields (with `dataSize`
 * recomputed as the sum of message raw lengths, and `dataCrc` recomputed for
 * 14-byte headers), every non-dirty message's `raw` is emitted unchanged in
 * file order, and the file CRC-16 is recomputed and appended.
 *
 * For a file with dirty DataMessages (T14), each dirty message is re-encoded
 * from its decoded fields via `reEncodeDataMessage`; the header's `dataSize`
 * is still the sum of the (re-encoded) message lengths. The result equals
 * the original file with each dirty message's byte range replaced by its
 * re-encoding, and the trailing file CRC recomputed. For a parse-then-edit
 * flow (T13), the re-encoding is byte-identical to the message's `raw`, so
 * the output equals `buildEditedFileBytes(original, msg)` from the T13 test.
 *
 * @param {object} fitFile a parsed FitFile (SPEC §5.4):
 *   `{ raw, header, messages, fileCrc, warnings }` where `header` is
 *   `{ size: 12|14, protocolVersion, profileVersion, dataSize, dataCrc }` and
 *   `messages` is the in-order array of Definition/Data messages, each carrying
 *   its exact `raw` bytes and a (possibly absent) `dirty` flag.
 * @returns {Uint8Array} the encoded file bytes (header + data + file CRC).
 * @throws {TypeError} on a missing/malformed `fitFile`, `header`, or `messages`,
 *   a message without a usable `raw` byte sequence, or a dirty message whose
 *   re-encoding fails input validation (reEncodeDataMessage).
 * @throws {RangeError} on an invalid `header.size` (not 12 or 14), an
 *   out-of-range `protocolVersion`/`profileVersion`, a dirty message that is
 *   not a DataMessage, or a dirty message with an inconsistent field layout
 *   (from reEncodeDataMessage).
 */
export function encode(fitFile) {
  // --- input guard ---------------------------------------------------------
  if (!fitFile || typeof fitFile !== 'object') {
    throw new TypeError('encode: fitFile is required');
  }
  const { header, messages } = fitFile;
  if (!header || typeof header.size !== 'number') {
    throw new TypeError('encode: fitFile.header (with a numeric .size) is required');
  }
  if (!Array.isArray(messages)) {
    throw new TypeError('encode: fitFile.messages must be an array');
  }

  const headerSize = header.size;
  if (headerSize !== HEADER_SIZE_WITHOUT_CRC && headerSize !== HEADER_SIZE_WITH_CRC) {
    throw new RangeError(
      `encode: invalid headerSize ${headerSize} (must be ${HEADER_SIZE_WITHOUT_CRC} or ${HEADER_SIZE_WITH_CRC})`
    );
  }
  if (!Number.isInteger(header.protocolVersion) || header.protocolVersion < 0 || header.protocolVersion > 255) {
    throw new RangeError(`encode: header.protocolVersion must be 0..255, got ${header.protocolVersion}`);
  }
  if (!Number.isInteger(header.profileVersion) || header.profileVersion < 0 || header.profileVersion > 65535) {
    throw new RangeError(
      `encode: header.profileVersion must be 0..65535, got ${header.profileVersion}`
    );
  }

  // --- gather the data section: every non-dirty message's raw, in file order
  // `dataSize` is the SUM of the emitted raw lengths — this is the value the
  // rebuilt header carries (SPEC §6.1: dataSize = bytes between header and CRC).
  const body = [];
  let dataBytes = 0;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') {
      throw new TypeError(`encode: messages[${i}] is missing or not an object`);
    }
    let raw;
    if (msg.dirty) {
      // T14: re-encode the dirty DataMessage from its decoded fields.
      // The result is byte-identical to msg.raw for a parse-then-edit flow
      // (T13 splices the new field raw into msg.raw AND updates rawBytes).
      const kind = msg.kind || (Array.isArray(msg.fields) ? 'data' : 'definition');
      if (kind !== 'data') {
        throw new RangeError(
          `encode: messages[${i}] is dirty but is not a DataMessage (kind=${kind}); only data messages are editable (T13/T14)`
        );
      }
      raw = reEncodeDataMessage(msg);
    } else {
      raw = msg.raw;
    }
    if (!raw || typeof raw.length !== 'number') {
      throw new TypeError(`encode: messages[${i}].raw is missing or not a byte sequence`);
    }
    body.push(raw);
    dataBytes += raw.length;
  }

  // --- allocate: header + data + 2-byte file CRC ---------------------------
  const totalSize = headerSize + dataBytes + FILE_CRC_SIZE;
  const out = new Uint8Array(totalSize);

  // --- rebuild the header (12 or 14) --------------------------------------
  writeU8(out, 0, headerSize); //                 +0  headerSize
  writeU8(out, 1, header.protocolVersion); //      +1  protocolVersion
  writeU16(out, 2, header.profileVersion, 'le'); // +2  profileVersion (u16 LE)
  writeU32(out, 4, dataBytes, 'le'); //            +4  dataSize (u32 LE, recomputed)
  for (let i = 0; i < FIT_DATA_TYPE.length; i++) { // +8  ".FIT"
    out[8 + i] = FIT_DATA_TYPE[i];
  }
  if (headerSize === HEADER_SIZE_WITH_CRC) {
    // +12 dataCrc = FF01 over the 12 header bytes (0..11), u16 LE.
    writeU16(out, 12, crc16(out, 0, HEADER_CRC_INPUT_SIZE), 'le');
  }

  // --- append each message's raw unchanged, in file order -------------------
  let pos = headerSize;
  for (const raw of body) {
    out.set(raw, pos);
    pos += raw.length;
  }

  // --- append the recomputed file CRC (FF01 over header + data) ------------
  // Everything except the final 2 bytes. (crc16 is computed over the same range
  // the reference `crc16File` uses, so a correct input round-trips byte-for-byte.)
  const fileCrc = crc16(out, 0, totalSize - FILE_CRC_SIZE);
  writeU16(out, totalSize - FILE_CRC_SIZE, fileCrc, 'le');

  return out;
}