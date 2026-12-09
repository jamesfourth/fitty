/**
 * FIT file-header concern: header-size/dataType constants, `isFit`,
 * `parseHeader`, `checkIntegrity`, and the private `hex16` helper.
 *
 * Carved out of `app/js/parser.js` in T35 (membership map:
 * REFACTOR.md §8.1); `parser.js` remains the permanent facade. Original
 * task history for this concern:
 *   T05 — file header (12/14) + integrity checks.
 *
 * Protocol reference: the FIT file-header reading rules — header-size/
 * dataType detection (`isFIT`), integrity checks — per the FIT protocol's
 * file-format definition (see SPEC.md §5.3). Our `checkIntegrity` returns a
 * list of human-readable warnings instead of a single boolean.
 *
 * SPEC §5.3 notes the layout: byte 1 is the protocol version and there is
 * NO separate 0x10 signature byte. We match the protocol definition and the
 * bundled sample file.
 */

import { readU8, readU16, readU32 } from '../buffer.js';
import { crc16, crc16File } from '../crc16.js';

/** 14-byte header = a header that carries a 2-byte header CRC (dataCrc). */
const HEADER_SIZE_WITH_CRC = 14;
/** 12-byte header = no header CRC (dataCrc is null). */
const HEADER_SIZE_WITHOUT_CRC = 12;
/** The trailing file CRC is always 2 bytes, little-endian. */
const FILE_CRC_SIZE = 2;
/**
 * The 4-byte `dataType` marker. ".FIT" as raw bytes:
 * 0x2E ('.'), 0x46 ('F'), 0x49 ('I'), 0x54 ('T').
 */
const FIT_DATA_TYPE = [0x2e, 0x46, 0x49, 0x54];
/** A stored header dataCrc of 0x0000 is treated as "absent" (FIT profile reference). */
const ABSENT_HEADER_CRC = 0x0000;

/**
 * @typedef {object} FitHeader
 * @property {12|14} size         header size in bytes.
 * @property {number|null} dataCrc 2-byte header CRC (14-byte headers only);
 *                                 null for 12-byte headers.
 * @property {number} protocolVersion 1-byte protocol version (e.g. 0x20).
 * @property {number} profileVersion  u16 LE profile version (e.g. 0x0882 = 2178).
 * @property {number} dataSize       u32 LE byte count between header and file CRC.
 */

/**
 * True only for byte sequences that look like FIT files.
 *
 * A sequence passes when ALL of the following hold:
 *   1. length ≥ 14 (the minimum size of any valid FIT file: a 12-byte header
 *      with zero data plus the trailing 2-byte file CRC),
 *   2. `headerSize` (byte 0) is 12 or 14,
 *   3. the 4 bytes at offset 8 are exactly ".FIT".
 *
 * This is a detection helper: it is permissive about the input type (anything
 * with a numeric `length` and index access works) and NEVER throws — empty
 * input, null, wrong size, or a wrong ".FIT" all return `false`.
 *
 * Note: the FIT profile reference's `isFIT` additionally requires `length ≥
 * headerSize + 2` (room for the file CRC). We keep the looser ≥ 14 floor
 * here per the T05 contract; the stricter structural check happens in
 * `checkIntegrity`.
 *
 * @param {Uint8Array|number[]} bytes
 * @returns {boolean}
 */
export function isFit(bytes) {
  if (!bytes || typeof bytes.length !== 'number') {
    return false;
  }
  if (bytes.length < 14) {
    return false;
  }
  const headerSize = bytes[0];
  if (headerSize !== HEADER_SIZE_WITH_CRC && headerSize !== HEADER_SIZE_WITHOUT_CRC) {
    return false;
  }
  for (let i = 0; i < FIT_DATA_TYPE.length; i++) {
    if (bytes[8 + i] !== FIT_DATA_TYPE[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Parse a 12- or 14-byte FIT header (SPEC §5.3); `dataCrc` is null for
 * 12-byte headers.
 *
 * Throws (RangeError) when the buffer is structurally incapable of holding the
 * declared header: too short to read a 12-byte header, an invalid headerSize
 * value, or a 14-byte header with fewer than 14 bytes present. The caller is
 * expected to gate on `isFit` first; this is the precise reader.
 *
 * @param {Uint8Array|number[]} bytes
 * @returns {FitHeader}
 */
export function parseHeader(bytes) {
  if (!bytes || typeof bytes.length !== 'number') {
    throw new RangeError('parseHeader: bytes is required');
  }
  if (bytes.length < HEADER_SIZE_WITHOUT_CRC) {
    throw new RangeError(
      `parseHeader: buffer has ${bytes.length} bytes, need at least ${HEADER_SIZE_WITHOUT_CRC} for a header`
    );
  }
  const headerSize = readU8(bytes, 0);
  if (headerSize !== HEADER_SIZE_WITH_CRC && headerSize !== HEADER_SIZE_WITHOUT_CRC) {
    throw new RangeError(
      `parseHeader: invalid headerSize ${headerSize} (must be ${HEADER_SIZE_WITHOUT_CRC} or ${HEADER_SIZE_WITH_CRC})`
    );
  }
  if (bytes.length < headerSize) {
    throw new RangeError(
      `parseHeader: buffer has ${bytes.length} bytes, need at least ${headerSize} for the declared header`
    );
  }
  const protocolVersion = readU8(bytes, 1);
  const profileVersion = readU16(bytes, 2, 'le');
  const dataSize = readU32(bytes, 4, 'le');
  const dataCrc =
    headerSize === HEADER_SIZE_WITH_CRC ? readU16(bytes, 12, 'le') : null;
  return { size: headerSize, dataCrc, protocolVersion, profileVersion, dataSize };
}

/**
 * Integrity checks for a parsed FitFile (SPEC §6.1, §6.7, §8). Warns — never
 * throws. Each failing check appends a human-readable string to the returned
 * array; an empty array means the file is internally consistent.
 *
 * Checks performed:
 *   1. `header.dataSize` vs `raw.length − header.size − 2` (the file CRC).
 *   2. Header `dataCrc` (14-byte headers only). A stored value of 0x0000 is
 *      treated as absent (no check) to match the FIT profile reference.
 *   3. Stored file CRC (last 2 bytes, little-endian) vs the CRC-16 computed
 *      over `header + data` (i.e. everything except those final 2 bytes).
 *
 * @param {object} fitFile
 * @param {Uint8Array} fitFile.raw   the entire original file, unchanged.
 * @param {FitHeader} fitFile.header parsed header (from `parseHeader`).
 * @param {number} [fitFile.fileCrc] the stored file CRC-16 (last 2 bytes). When
 *                                    omitted, it is read from the end of `raw`.
 * @returns {string[]} warnings (empty when everything is consistent)
 */
export function checkIntegrity(fitFile) {
  const warnings = [];
  try {
    if (!fitFile || typeof fitFile !== 'object') {
      return ['checkIntegrity: fitFile is required'];
    }
    const { raw, header, fileCrc } = fitFile;
    if (!raw || typeof raw.length !== 'number') {
      return ['checkIntegrity: fitFile.raw is missing or not a byte sequence'];
    }
    if (!header || typeof header.size !== 'number') {
      return ['checkIntegrity: fitFile.header is missing or malformed'];
    }

    const headerSize = header.size;
    const len = raw.length;
    const expectedDataBytes = len - headerSize - FILE_CRC_SIZE;

    // (1) dataSize vs actual data bytes.
    if (typeof header.dataSize !== 'number') {
      warnings.push('checkIntegrity: header.dataSize is missing');
    } else if (expectedDataBytes < 0) {
      warnings.push(
        `checkIntegrity: file is too short to contain a ${headerSize}-byte header plus the ${FILE_CRC_SIZE}-byte file CRC (${len} bytes total)`
      );
    } else if (header.dataSize !== expectedDataBytes) {
      warnings.push(
        `checkIntegrity: dataSize mismatch (header says ${header.dataSize}, file contains ${expectedDataBytes})`
      );
    }

    // (2) header dataCrc — 14-byte headers only; stored 0x0000 means absent.
    if (headerSize === HEADER_SIZE_WITH_CRC && typeof header.dataCrc === 'number') {
      if (header.dataCrc !== ABSENT_HEADER_CRC) {
        const computed = crc16(raw, 0, 12);
        if (header.dataCrc !== computed) {
          warnings.push(
            `checkIntegrity: header dataCrc mismatch (stored 0x${hex16(header.dataCrc)}, computed 0x${hex16(computed)})`
          );
        }
      }
    }

    // (3) file CRC — last 2 bytes, little-endian, vs CRC over header + data.
    if (len >= FILE_CRC_SIZE) {
      const storedFileCrc =
        typeof fileCrc === 'number' ? fileCrc : readU16(raw, len - FILE_CRC_SIZE, 'le');
      const computedFileCrc = crc16File(raw);
      if (storedFileCrc !== computedFileCrc) {
        warnings.push(
          `checkIntegrity: file CRC mismatch (stored 0x${hex16(storedFileCrc)}, computed 0x${hex16(computedFileCrc)})`
        );
      }
    }
  } catch (err) {
    warnings.push(`checkIntegrity: unexpected error: ${err && err.message ? err.message : String(err)}`);
  }
  return warnings;
}

/**
 * Format a 16-bit value as a zero-padded 4-digit hex string.
 * @param {number} value 0..0xFFFF
 * @returns {string}
 */
function hex16(value) {
  return value.toString(16).padStart(4, '0');
}
