/**
 * CRC-16 (FF01, the FIT variant).
 *
 * T02 — pure, dependency-free implementation.
 * Algorithm: the FIT protocol's CRC-16 variant ("FF01") — reflected
 * polynomial 0xA001 (bit-reverse of 0x8005), initial value 0x0000,
 * evaluated nibble-wise through a 16-entry lookup table.
 *
 * The FF01 variant is a nibble-wise CRC: an initial value of 0x0000
 * is XORed through a 16-entry lookup table, processing the low nibble
 * of each byte first, then the high nibble. Each nibble step shifts
 * the running CRC right by 4 bits (masking to 12 bits) and XORs in two
 * table lookups — one keyed on the CRC's new low nibble, one keyed on
 * the input nibble.
 */

// 16-entry table, one row per possible 4-bit nibble. The values are
// mathematically determined by the polynomial — any correct implementation
// of this variant produces exactly these rows.
const CRC_TABLE = [
  0x0000, 0xCC01, 0xD801, 0x1400, 0xF001, 0x3C00, 0x2800, 0xE401,
  0xA001, 0x6C00, 0x7800, 0xB401, 0x5000, 0x9C01, 0x8801, 0x4400,
];

/**
 * Process one nibble of `value` against the running CRC.
 * Two steps per nibble:
 *   1. XOR in the table row keyed on the CRC's current low nibble.
 *   2. Shift the CRC right by 4 bits (masking to 12 bits) and XOR in
 *      the table row keyed on the input nibble.
 * @param {number} crc running CRC (0..0xFFFF)
 * @param {number} value the input nibble (0..0xF)
 * @returns {number} updated CRC (0..0xFFFF)
 */
function updateCrcNibble(crc, value) {
  // low nibble of the byte
  let tmp = CRC_TABLE[crc & 0xF];
  crc = (crc >> 4) & 0x0FFF;
  crc = (crc ^ tmp ^ CRC_TABLE[value & 0xF]) & 0xFFFF;

  // high nibble of the byte
  tmp = CRC_TABLE[crc & 0xF];
  crc = (crc >> 4) & 0x0FFF;
  crc = (crc ^ tmp ^ CRC_TABLE[(value >> 4) & 0xF]) & 0xFFFF;

  return crc;
}

/**
 * Compute CRC-16 (FF01) over a slice of a buffer.
 *
 * @param {Uint8Array|number[]} bytes source bytes (byte access via index)
 * @param {number} offset start offset in `bytes` (inclusive)
 * @param {number} length number of bytes to cover
 * @returns {number} CRC-16 of the slice (0..0xFFFF)
 * @throws {RangeError} if [offset, offset+length) is out of bounds
 */
export function crc16(bytes, offset, length) {
  if (!bytes || bytes.length === undefined) {
    throw new TypeError('crc16: bytes is required');
  }
  const total = bytes.length;
  if (offset < 0 || length < 0 || offset + length > total) {
    throw new RangeError(`crc16: range [${offset}, ${offset + length}) exceeds buffer of ${total} bytes`);
  }
  let crc = 0; // initial value 0x0000
  const end = offset + length;
  for (let i = offset; i < end; i++) {
    crc = updateCrcNibble(crc, bytes[i] & 0xFF);
  }
  return crc;
}

/**
 * Compute the FIT file CRC-16: the FF01 CRC over the whole buffer
 * minus the trailing 2 bytes (the stored file CRC itself).
 *
 * @param {Uint8Array|number[]} bytes the entire file bytes
 * @returns {number} file CRC-16 (0..0xFFFF)
 * @throws {RangeError} if the buffer is shorter than 2 bytes
 */
export function crc16File(bytes) {
  if (!bytes || bytes.length < 2) {
    throw new RangeError('crc16File: buffer must be at least 2 bytes');
  }
  return crc16(bytes, 0, bytes.length - 2);
}

/**
 * Test-only export: the 16-entry table, so the test suite can confirm
 * the table is exactly the FF01 table (not a mutated copy).
 * @readonly
 */
export const __crcTable = CRC_TABLE;