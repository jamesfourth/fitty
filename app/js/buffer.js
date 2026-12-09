/**
 * Endianness-aware binary reader/writer over Uint8Array.
 *
 * T03 implementation. Every multi-byte read/write takes an explicit `endian`
 * ('le' | 'be') — never assume an endianness. Single-byte operations (readU8,
 * writeU8, readChar) have no endianness.
 *
 * Semantics follow the FIT protocol's binary conventions: endian-flagged
 * multi-byte access (DataView get/set) and LSB-first bit numbering (bit 0 =
 * LSB of the value). 'le' therefore means the low byte/bit comes first;
 * 'be' means the high byte/bit comes first.
 */

const LE = 'le';
const BE = 'be';

/**
 * Assert `endian` is a recognized value.
 * @param {string} endian
 */
function assertEndianness(endian) {
  if (endian !== LE && endian !== BE) {
    throw new TypeError(`endian must be 'le' or 'be', got ${JSON.stringify(endian)}`);
  }
}

/**
 * @param {string} endian
 * @returns {boolean} true when little-endian
 */
function isLittleEndian(endian) {
  return endian === LE;
}

/**
 * Validate that a read of `size` bytes starting at `offset` fits in `bytes`.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} size
 */
function checkRange(bytes, offset, size) {
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError(`offset must be a non-negative integer, got ${offset}`);
  }
  if (!Number.isInteger(size) || size < 0) {
    throw new RangeError(`size must be a non-negative integer, got ${size}`);
  }
  if (offset + size > bytes.length) {
    throw new RangeError(
      `access at offset ${offset} with size ${size} exceeds buffer length ${bytes.length}`
    );
  }
}

/**
 * Build a DataView positioned at `offset` for `size` bytes of `bytes`,
 * correctly handling Uint8Array sub-views (non-zero byteOffset).
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} size
 * @returns {DataView}
 */
function viewAt(bytes, offset, size) {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, size);
}

/**
 * Validate an unsigned integer of `bits` bits.
 * @param {number} value
 * @param {number} bits
 * @param {string} name
 */
function checkUInt(value, bits, name) {
  if (!Number.isInteger(value)) {
    throw new TypeError(`${name} must be an integer, got ${value}`);
  }
  const max = 2 ** bits;
  if (value < 0 || value >= max) {
    throw new RangeError(`${name} must be in [0, ${max - 1}], got ${value}`);
  }
}

/**
 * Validate a two's-complement signed integer of `bits` bits.
 * @param {number} value
 * @param {number} bits
 * @param {string} name
 */
function checkSInt(value, bits, name) {
  if (!Number.isInteger(value)) {
    throw new TypeError(`${name} must be an integer, got ${value}`);
  }
  const half = 2 ** (bits - 1);
  if (value < -half || value >= half) {
    throw new RangeError(`${name} must be in [${-half}, ${half - 1}], got ${value}`);
  }
}

/**
 * Read one unsigned byte.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {number} 0..255
 */
export function readU8(bytes, offset) {
  checkRange(bytes, offset, 1);
  return bytes[offset];
}

/**
 * Read an unsigned 16-bit value.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {'le'|'be'} endian
 * @returns {number} 0..65535
 */
export function readU16(bytes, offset, endian) {
  assertEndianness(endian);
  checkRange(bytes, offset, 2);
  return viewAt(bytes, offset, 2).getUint16(0, isLittleEndian(endian));
}

/**
 * Read an unsigned 32-bit value.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {'le'|'be'} endian
 * @returns {number} 0..2^32-1
 */
export function readU32(bytes, offset, endian) {
  assertEndianness(endian);
  checkRange(bytes, offset, 4);
  return viewAt(bytes, offset, 4).getUint32(0, isLittleEndian(endian));
}

/**
 * Read a two's-complement signed 16-bit value.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {'le'|'be'} endian
 * @returns {number} -32768..32767
 */
export function readI16(bytes, offset, endian) {
  assertEndianness(endian);
  checkRange(bytes, offset, 2);
  return viewAt(bytes, offset, 2).getInt16(0, isLittleEndian(endian));
}

/**
 * Read a two's-complement signed 32-bit value.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {'le'|'be'} endian
 * @returns {number} -2^31..2^31-1
 */
export function readI32(bytes, offset, endian) {
  assertEndianness(endian);
  checkRange(bytes, offset, 4);
  return viewAt(bytes, offset, 4).getInt32(0, isLittleEndian(endian));
}

/**
 * Read an IEEE-754 single-precision (32-bit) float.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {'le'|'be'} endian
 * @returns {number}
 */
export function readFloat32(bytes, offset, endian) {
  assertEndianness(endian);
  checkRange(bytes, offset, 4);
  return viewAt(bytes, offset, 4).getFloat32(0, isLittleEndian(endian));
}

/**
 * Read one 7-bit character (FIT strings use 0x00 as the terminator, and each
 * byte carries a 7-bit payload in its low bits).
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {string} a single character
 */
export function readChar(bytes, offset) {
  checkRange(bytes, offset, 1);
  return String.fromCharCode(bytes[offset] & 0x7f);
}

/**
 * Extract a bit-packed value from a single byte.
 *
 * 'le' (protocol bit numbering: bit 0 = LSB of the value):
 *   `bitOffset` is the index of the value's least significant bit, counting
 *   up from bit 0. The value occupies byte bits [bitOffset, bitOffset+numBits-1].
 *
 * 'be':
 *   `bitOffset` is the index of the value's most significant bit. The value
 *   occupies byte bits [bitOffset-numBits+1, bitOffset].
 *
 * @param {number} byte the source byte (0..255)
 * @param {number} bitOffset bit offset within the byte (0..7)
 * @param {number} numBits number of bits to extract (1..8)
 * @param {'le'|'be'} endian
 * @returns {number} the extracted value
 */
export function readBits(byte, bitOffset, numBits, endian) {
  assertEndianness(endian);
  if (!Number.isInteger(byte) || byte < 0 || byte > 0xff) {
    throw new RangeError(`byte must be an integer in [0,255], got ${byte}`);
  }
  if (!Number.isInteger(bitOffset) || bitOffset < 0 || bitOffset > 7) {
    throw new RangeError(`bitOffset must be an integer in [0,7], got ${bitOffset}`);
  }
  if (!Number.isInteger(numBits) || numBits < 1 || numBits > 8) {
    throw new RangeError(`numBits must be an integer in [1,8], got ${numBits}`);
  }
  const mask = (1 << numBits) - 1;
  if (endian === LE) {
    if (bitOffset + numBits > 8) {
      throw new RangeError(
        `readBits('le') at bitOffset ${bitOffset} with ${numBits} bits overflows the byte`
      );
    }
    return (byte >>> bitOffset) & mask;
  }
  // BE
  if (bitOffset - (numBits - 1) < 0) {
    throw new RangeError(
      `readBits('be') at bitOffset ${bitOffset} with ${numBits} bits underflows the byte`
    );
  }
  return (byte >>> (bitOffset - numBits + 1)) & mask;
}

/**
 * Write one unsigned byte.
 * @param {Uint8Array} out
 * @param {number} offset
 * @param {number} value 0..255
 */
export function writeU8(out, offset, value) {
  checkRange(out, offset, 1);
  checkUInt(value, 8, 'value');
  out[offset] = value;
}

/**
 * Write an unsigned 16-bit value.
 * @param {Uint8Array} out
 * @param {number} offset
 * @param {number} value 0..65535
 * @param {'le'|'be'} endian
 */
export function writeU16(out, offset, value, endian) {
  assertEndianness(endian);
  checkRange(out, offset, 2);
  checkUInt(value, 16, 'value');
  viewAt(out, offset, 2).setUint16(0, value, isLittleEndian(endian));
}

/**
 * Write an unsigned 32-bit value.
 * @param {Uint8Array} out
 * @param {number} offset
 * @param {number} value 0..2^32-1
 * @param {'le'|'be'} endian
 */
export function writeU32(out, offset, value, endian) {
  assertEndianness(endian);
  checkRange(out, offset, 4);
  checkUInt(value, 32, 'value');
  viewAt(out, offset, 4).setUint32(0, value, isLittleEndian(endian));
}

/**
 * Write a two's-complement signed 16-bit value.
 * @param {Uint8Array} out
 * @param {number} offset
 * @param {number} value -32768..32767
 * @param {'le'|'be'} endian
 */
export function writeI16(out, offset, value, endian) {
  assertEndianness(endian);
  checkRange(out, offset, 2);
  checkSInt(value, 16, 'value');
  viewAt(out, offset, 2).setInt16(0, value, isLittleEndian(endian));
}

/**
 * Write a two's-complement signed 32-bit value.
 * @param {Uint8Array} out
 * @param {number} offset
 * @param {number} value -2^31..2^31-1
 * @param {'le'|'be'} endian
 */
export function writeI32(out, offset, value, endian) {
  assertEndianness(endian);
  checkRange(out, offset, 4);
  checkSInt(value, 32, 'value');
  viewAt(out, offset, 4).setInt32(0, value, isLittleEndian(endian));
}

/**
 * Write an IEEE-754 single-precision (32-bit) float.
 * @param {Uint8Array} out
 * @param {number} offset
 * @param {number} value
 * @param {'le'|'be'} endian
 */
export function writeFloat32(out, offset, value, endian) {
  assertEndianness(endian);
  checkRange(out, offset, 4);
  if (typeof value !== 'number') {
    throw new TypeError(`value must be a number, got ${value}`);
  }
  viewAt(out, offset, 4).setFloat32(0, value, isLittleEndian(endian));
}