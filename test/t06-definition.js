/**
 * T06 — Parser: definition messages + field definitions (js/parser.js).
 *
 * Five layers of checks, in increasing strength:
 *   1. isDefinitionMessageByte — the header-byte classifier: true for 0x40|n
 *      (all 16 local types, with or without the developer bit), false for
 *      plain data (bit 6 clear) and compressed-timestamp (bit 7 set) headers,
 *      including the both-bits-set case (0xC0|n = compressed, NOT a definition).
 *   2. Synthetic big-endian + little-endian definitions — hand-built byte
 *      vectors with known expected decodes (localType, reserved, architecture,
 *      endianness, messageType, numFields, and per-field number/size/baseType/
 *      baseTypeRaw/scale/offset), including a non-trivial profile scale/offset
 *      (altitude: scale 5, offset 500) and a bit-packed field (scale/offset null).
 *   3. Developer-block + zero-field definitions — a definition with bit 5 set
 *      (developer fields parsed with number/size/index) and a definition with
 *      numFields 0.
 *   4. Error handling — non-definition byte, out-of-range offset, too-short
 *      buffer, null input, and a truncated field list all throw RangeError.
 *   5. The real sample file — a frozen expectation table pins every
 *      definition message (offset, message/local type, architecture, field
 *      and developer-field tuples); the parser's decode is checked against
 *      the pin field-by-field, with independent sanity checks on the offsets.
 *
 * NOTE on the SPEC §6.3 divergence: the project's SPEC says scale (i8) +
 * offset (i32) follow each field in the binary and developer fields are
 * flagged by number & 0x20. The actual FIT binary (and the sample file) do
 * not do this — the binary carries no scale/offset (they come from the
 * profile) and the developer block is a separate trailing section flagged by
 * bit 5 of the header byte. Per SPEC §5.3 we follow the observed protocol
 * behaviour; this test asserts that behaviour.
 *
 * Uses stdlib node:assert/strict only. Exits non-zero on any failure.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import {
  parseDefinitionMessage,
  isDefinitionMessageByte,
} from "../app/js/parser.js";

let checks = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  checks++;
}

// ---------------------------------------------------------------------------
// Sample file (real, bundled) — 14-byte header, 26 definition messages.
// ---------------------------------------------------------------------------
const sample = new Uint8Array(
  fs.readFileSync(new URL("../sample-ride.fit", import.meta.url))
);
const SAMPLE_HEADER_SIZE = sample[0]; // 14

// ===========================================================================
// 1. isDefinitionMessageByte — the header classifier
// ===========================================================================

// All 16 local types, no developer bit → true.
for (let n = 0; n < 16; n++) {
  ok(isDefinitionMessageByte(0x40 | n) === true, `0x40|${n} (0x${(0x40 | n).toString(16)}) → true`);
}
// All 16 local types, WITH the developer bit (0x20) set → true.
for (let n = 0; n < 16; n++) {
  ok(isDefinitionMessageByte(0x60 | n) === true, `0x60|${n} (0x${(0x60 | n).toString(16)}) → true`);
}

// Plain data messages (bit 6 clear, bit 7 clear) → false, all 16 local types.
for (let n = 0; n < 16; n++) {
  ok(isDefinitionMessageByte(n) === false, `0x${n.toString(16).padStart(2, "0")} data header → false`);
}

// Compressed-timestamp headers (bit 7 set) → false, including bit 6 also set.
ok(isDefinitionMessageByte(0x80) === false, "0x80 compressed (local 0) → false");
ok(isDefinitionMessageByte(0x85) === false, "0x85 compressed (local 5) → false");
// Both bit 7 and bit 6 set = a compressed-timestamp data message, NOT a definition.
for (let n = 0; n < 16; n++) {
  ok(isDefinitionMessageByte(0xc0 | n) === false, `0xc0|${n} (0x${(0xc0 | n).toString(16)}) compressed → false`);
}
// The developer bit alone (bit 5, no bit 6) is a data message, not a definition.
ok(isDefinitionMessageByte(0x20) === false, "0x20 (dev bit only, no def bit) → false");
ok(isDefinitionMessageByte(0x23) === false, "0x23 (dev bit + local 3, no def bit) → false");

// ===========================================================================
// 2. Synthetic big-endian + little-endian definitions
// ===========================================================================

// 2a. Big-endian record (20) definition, localType 3, three fields.
//     Field 253 (timestamp, uint32), field 2 (altitude, uint16, scale 5/offset
//     500), field 8 (compressedSpeedDistance, byte, bit-packed → null/null).
const beDef = new Uint8Array([
  0x43, 0x00, 0x01, 0x00, 0x14, 0x03, // hdr, reserved, arch BE, msg 20 (BE), 3 fields
  0xfd, 0x04, 0x86, // (253, 4, 0x86) timestamp uint32
  0x02, 0x02, 0x84, // (2, 2, 0x84) altitude uint16
  0x08, 0x01, 0x0d, // (8, 1, 0x0d) compressedSpeedDistance byte
]);
const beParsed = parseDefinitionMessage(beDef, 0);
assert.deepEqual(
  {
    localType: beParsed.localType,
    reserved: beParsed.reserved,
    architecture: beParsed.architecture,
    endianness: beParsed.endianness,
    messageType: beParsed.messageType,
    numFields: beParsed.numFields,
    fields: beParsed.fields,
    developerFields: beParsed.developerFields,
    size: beParsed.size,
    offset: beParsed.offset,
  },
  {
    localType: 3,
    reserved: 0,
    architecture: 1,
    endianness: "be",
    messageType: 20,
    numFields: 3,
    fields: [
      { number: 253, size: 4, baseType: 0x06, baseTypeRaw: 0x86, scale: 1, offset: 0, endianness: "be", devId: null },
      { number: 2, size: 2, baseType: 0x04, baseTypeRaw: 0x84, scale: 5, offset: 500, endianness: "be", devId: null },
      { number: 8, size: 1, baseType: 0x0d, baseTypeRaw: 0x0d, scale: null, offset: null, endianness: "be", devId: null },
    ],
    developerFields: [],
    size: 15,
    offset: 0,
  },
  "synthetic big-endian record definition decodes exactly (incl. profile scale/offset)"
);
checks += 10; // localType, reserved, arch, endian, msgType, numFields, 3×(scale/offset), size, offset
// The bit-packed field (number 8) must have null scale AND null offset.
ok(beParsed.fields[2].scale === null && beParsed.fields[2].offset === null, "bit-packed field → null scale + offset");
// raw must be the exact 15 bytes, an independent copy.
assert.deepEqual([...beParsed.raw], [...beDef], "BE: raw slice equals the source bytes");
ok(beParsed.raw !== beDef, "BE: raw is a copy, not the same buffer");

// 2b. Little-endian session (18) definition, localType 5, two fields.
//     Field 14 (avgSpeed, uint16, scale 1000), field 7 (totalElapsedTime, uint32, scale 1000).
const leDef = new Uint8Array([
  0x45, 0x00, 0x00, 0x12, 0x00, 0x02, // hdr, reserved, arch LE, msg 18 (LE), 2 fields
  0x0e, 0x02, 0x84, // (14, 2, 0x84) avgSpeed uint16
  0x07, 0x04, 0x86, // (7, 4, 0x86) totalElapsedTime uint32
]);
const leParsed = parseDefinitionMessage(leDef, 0);
assert.deepEqual(
  {
    localType: leParsed.localType,
    reserved: leParsed.reserved,
    architecture: leParsed.architecture,
    endianness: leParsed.endianness,
    messageType: leParsed.messageType,
    numFields: leParsed.numFields,
    fields: leParsed.fields,
    developerFields: leParsed.developerFields,
    size: leParsed.size,
  },
  {
    localType: 5,
    reserved: 0,
    architecture: 0,
    endianness: "le",
    messageType: 18,
    numFields: 2,
    fields: [
      { number: 14, size: 2, baseType: 0x04, baseTypeRaw: 0x84, scale: 1000, offset: 0, endianness: "le", devId: null },
      { number: 7, size: 4, baseType: 0x06, baseTypeRaw: 0x86, scale: 1000, offset: 0, endianness: "le", devId: null },
    ],
    developerFields: [],
    size: 12,
  },
  "synthetic little-endian session definition decodes exactly (messageType read LE)"
);
checks += 9;

// 2c. Big-endian with a NON-zero reserved byte and an unknown message type:
//     scale/offset must be null (profile has no entry) but the raw decode is exact.
const unknownDef = new Uint8Array([
  0x49, 0x5a, 0x01, 0x3f, 0x99, 0x01, // hdr (local 9), reserved 0x5a, arch BE, msg 0x3f99 (BE), 1 field
  0x01, 0x02, 0x02, // (1, 2, uint8)
]);
const unknownParsed = parseDefinitionMessage(unknownDef, 0);
assert.deepEqual(
  {
    localType: unknownParsed.localType,
    reserved: unknownParsed.reserved,
    architecture: unknownParsed.architecture,
    endianness: unknownParsed.endianness,
    messageType: unknownParsed.messageType,
    numFields: unknownParsed.numFields,
    fields: unknownParsed.fields,
    developerFields: unknownParsed.developerFields,
    size: unknownParsed.size,
  },
  {
    localType: 9,
    reserved: 0x5a,
    architecture: 1,
    endianness: "be",
    messageType: 0x3f99,
    numFields: 1,
    fields: [
      { number: 1, size: 2, baseType: 0x02, baseTypeRaw: 0x02, scale: null, offset: null, endianness: "be", devId: null },
    ],
    developerFields: [],
    size: 9,
  },
  "unknown message type → scale/offset null, reserved + raw decode exact"
);
checks += 9;

// ===========================================================================
// 3. Developer-block + zero-field definitions
// ===========================================================================

// 3a. Developer block: header bit 5 (0x20) set. One regular field (timestamp),
//     then numDevFields 2 with (number, size, index) pairs.
const devDef = new Uint8Array([
  0x60, 0x00, 0x01, 0x00, 0x14, 0x01, // hdr (0x40|0x20|0), reserved, arch BE, msg 20, 1 field
  0xfd, 0x04, 0x86, // (253, 4, uint32) timestamp
  0x02, // numDevFields = 2
  0x00, 0x04, 0x00, // dev field 0: number 0, size 4, index 0
  0x01, 0x02, 0x01, // dev field 1: number 1, size 2, index 1
]);
const devParsed = parseDefinitionMessage(devDef, 0);
assert.deepEqual(
  {
    localType: devParsed.localType,
    reserved: devParsed.reserved,
    architecture: devParsed.architecture,
    endianness: devParsed.endianness,
    messageType: devParsed.messageType,
    numFields: devParsed.numFields,
    fields: devParsed.fields,
    developerFields: devParsed.developerFields,
    size: devParsed.size,
  },
  {
    localType: 0,
    reserved: 0,
    architecture: 1,
    endianness: "be",
    messageType: 20,
    numFields: 1,
    fields: [
      { number: 253, size: 4, baseType: 0x06, baseTypeRaw: 0x86, scale: 1, offset: 0, endianness: "be", devId: null },
    ],
    developerFields: [
      { number: 0, size: 4, index: 0 },
      { number: 1, size: 2, index: 1 },
    ],
    size: 16,
  },
  "developer-block definition parses regular + developer fields exactly"
);
checks += 10;
// Developer fields carry an `index` (developerDataIndex), not scale/offset/devId.
ok(typeof devParsed.developerFields[0].index === "number", "dev field has numeric index");
ok("scale" in devParsed.developerFields[0] === false, "dev field has no scale (profile lookup is for regular fields)");

// 3b. Zero-field definition: numFields 0, no developer block.
const zeroDef = new Uint8Array([0x47, 0x00, 0x00, 0x2a, 0x00, 0x00]); // hdr (local 7), reserved, arch LE, msg 42 (LE), 0 fields
const zeroParsed = parseDefinitionMessage(zeroDef, 0);
assert.deepEqual(
  {
    localType: zeroParsed.localType,
    reserved: zeroParsed.reserved,
    architecture: zeroParsed.architecture,
    endianness: zeroParsed.endianness,
    messageType: zeroParsed.messageType,
    numFields: zeroParsed.numFields,
    fields: zeroParsed.fields,
    developerFields: zeroParsed.developerFields,
    size: zeroParsed.size,
  },
  {
    localType: 7,
    reserved: 0,
    architecture: 0,
    endianness: "le",
    messageType: 42,
    numFields: 0,
    fields: [],
    developerFields: [],
    size: 6,
  },
  "zero-field definition: empty fields, size 6"
);
checks += 9;

// 3c. Developer block with numDevFields 0 (bit 5 set but no dev fields).
const devZero = new Uint8Array([
  0x64, 0x00, 0x01, 0x00, 0x14, 0x01, // hdr (local 4, dev bit), reserved, arch BE, msg 20, 1 field
  0x03, 0x01, 0x02, // (3, 1, uint8) heartRate
  0x00, // numDevFields = 0
]);
const devZeroParsed = parseDefinitionMessage(devZero, 0);
assert.deepEqual(
  {
    localType: devZeroParsed.localType,
    numFields: devZeroParsed.numFields,
    fields: devZeroParsed.fields,
    developerFields: devZeroParsed.developerFields,
    size: devZeroParsed.size,
  },
  {
    localType: 4,
    numFields: 1,
    fields: [
      { number: 3, size: 1, baseType: 0x02, baseTypeRaw: 0x02, scale: 1, offset: 0, endianness: "be", devId: null },
    ],
    developerFields: [],
    size: 10,
  },
  "developer bit set with numDevFields 0 → empty developerFields"
);
checks += 6;

// ===========================================================================
// 4. Error handling — every malformed input throws RangeError (never a silent
//    success, never a different error type).
// ===========================================================================

// 4a. Non-definition byte (plain data header) → RangeError.
assert.throws(() => parseDefinitionMessage(new Uint8Array([0x00, 0, 0, 0, 0, 0, 0, 0, 0]), 0), RangeError, "plain data byte → RangeError");
// 4b. Compressed-timestamp byte (bit 7 set, even with bit 6) → RangeError.
assert.throws(() => parseDefinitionMessage(new Uint8Array([0xc0, 0, 0, 0, 0, 0, 0, 0, 0]), 0), RangeError, "compressed (0xC0) byte → RangeError");
assert.throws(() => parseDefinitionMessage(new Uint8Array([0x80, 0, 0, 0, 0, 0, 0, 0, 0]), 0), RangeError, "compressed (0x80) byte → RangeError");
// 4c. Offset out of range → RangeError.
assert.throws(() => parseDefinitionMessage(beDef, beDef.length), RangeError, "offset == length → RangeError");
assert.throws(() => parseDefinitionMessage(beDef, -1), RangeError, "negative offset → RangeError");
assert.throws(() => parseDefinitionMessage(beDef, beDef.length + 50), RangeError, "offset past end → RangeError");
// 4d. Non-integer offset → RangeError.
assert.throws(() => parseDefinitionMessage(beDef, 1.5), RangeError, "non-integer offset → RangeError");
assert.throws(() => parseDefinitionMessage(beDef, NaN), RangeError, "NaN offset → RangeError");
// 4e. null / undefined bytes → RangeError.
assert.throws(() => parseDefinitionMessage(null, 0), RangeError, "null bytes → RangeError");
assert.throws(() => parseDefinitionMessage(undefined, 0), RangeError, "undefined bytes → RangeError");
// 4f. Buffer too short for the fixed 6-byte header → RangeError.
assert.throws(() => parseDefinitionMessage(new Uint8Array([0x40, 0, 0, 0, 0]), 0), RangeError, "5 bytes (needs 6) → RangeError");
assert.throws(() => parseDefinitionMessage(new Uint8Array(0), 0), RangeError, "empty buffer → RangeError");
// 4g. Declared field count runs past the end of the buffer → RangeError.
const truncatedFields = new Uint8Array([0x40, 0, 0, 0x00, 0x01, 0x05, 0x00, 0x01, 0x02]); // claims 5 fields but has room for <5
assert.throws(() => parseDefinitionMessage(truncatedFields, 0), RangeError, "declared fields exceed buffer → RangeError");
// 4h. Declared developer count runs past the end → RangeError.
const truncatedDev = new Uint8Array([0x60, 0, 0, 0x00, 0x01, 0x01, 0x00, 0x01, 0x02, 0x03]); // 1 field + claims 3 dev fields, truncated
assert.throws(() => parseDefinitionMessage(truncatedDev, 0), RangeError, "declared dev fields exceed buffer → RangeError");
checks += 13;

// 4i. Non-vacuity: the synthetic vectors above MUST be distinct from a corrupt
//     variant — flip a field byte and the decode must change (test is not a
//     tautology).
const corrupt = new Uint8Array(beDef);
corrupt[7] ^= 0xff; // corrupt field 0's size byte
const corruptParsed = parseDefinitionMessage(corrupt, 0);
ok(corruptParsed.fields[0].size !== beParsed.fields[0].size, "corrupted size byte changes the decoded size (not vacuous)");

// ===========================================================================
// 5. The real sample file — frozen expectation table (self-contained)
// ===========================================================================
// Every definition message the sample contains is pinned below: offset, global
// message type, local type, architecture, field count, and the exact
// (number, size, baseType) / developer (number, size, index) tuples. The pins
// are protocol facts about this file's definition structure; the test re-parses
// each offset with the module under test and compares, so no external material
// is needed at test time.

const EXPECTED_DEFS = [
  // [offset, messageType, localType, architecture, numFields,
  //  fields: [number, size, baseType][], devFields: [number, size, index][]]
  [14, 0, 0, 1, 6, [[4,4,6],[1,2,4],[0,1,0],[8,6,7],[2,2,4],[3,4,12]], []],
  [58, 207, 0, 1, 1, [[3,1,2]], []],
  [69, 206, 0, 1, 5, [[0,1,2],[1,1,2],[2,1,2],[3,7,7],[8,2,7]], []],
  [103, 206, 0, 1, 5, [[0,1,2],[1,1,2],[2,1,2],[3,15,7],[8,4,7]], []],
  [170, 206, 0, 1, 5, [[0,1,2],[1,1,2],[2,1,2],[3,16,7],[8,6,7]], []],
  [217, 206, 0, 1, 5, [[0,1,2],[1,1,2],[2,1,2],[3,17,7],[8,2,7]], []],
  [261, 206, 0, 1, 5, [[0,1,2],[1,1,2],[2,1,2],[3,18,7],[8,2,7]], []],
  [306, 206, 0, 1, 5, [[0,1,2],[1,1,2],[2,1,2],[3,14,7],[8,5,7]], []],
  [396, 206, 0, 1, 4, [[0,1,2],[1,1,2],[2,1,2],[3,17,7]], []],
  [456, 206, 0, 1, 4, [[0,1,2],[1,1,2],[2,1,2],[3,23,7]], []],
  [609, 12, 0, 1, 2, [[0,1,0],[1,1,0]], []],
  [624, 23, 0, 1, 8, [[253,4,6],[0,1,2],[2,2,4],[27,6,7],[4,2,4],[3,4,12],[25,1,0],[1,1,2]], []],
  [676, 21, 1, 1, 4, [[253,4,6],[0,1,0],[1,1,0],[3,4,6]], []],
  [705, 20, 0, 1, 9, [[253,4,6],[9,2,3],[2,2,4],[6,2,4],[0,4,5],[1,4,5],[5,4,6],[3,1,2],[7,2,4]], []],
  [764, 207, 0, 1, 1, [[3,1,2]], []],
  [775, 206, 0, 1, 5, [[0,1,2],[1,1,2],[2,1,2],[3,19,7],[8,1,7]], []],
  [820, 206, 0, 1, 5, [[0,1,2],[1,1,2],[2,1,2],[3,20,7],[8,1,7]], []],
  [866, 206, 0, 1, 5, [[0,1,2],[1,1,2],[2,1,2],[3,23,7],[8,2,7]], []],
  [916, 21, 4, 1, 4, [[253,4,6],[0,1,0],[1,1,0],[3,4,6]], []],
  [945, 20, 0, 1, 10, [[253,4,6],[13,1,1],[0,4,5],[1,4,5],[9,2,3],[3,1,2],[7,2,4],[2,2,4],[6,2,4],[5,4,6]], [[0,1,2],[1,1,2],[2,2,2]]],
  [1022, 20, 0, 1, 12, [[253,4,6],[6,2,4],[13,1,1],[0,4,5],[1,4,5],[9,2,3],[5,4,6],[3,1,2],[7,2,4],[2,2,4],[4,1,2],[30,1,2]], [[0,1,2],[1,1,2],[2,2,2]]],
  [10831, 23, 3, 1, 10, [[253,4,6],[0,1,2],[2,2,4],[27,6,7],[4,2,4],[3,4,12],[25,1,0],[1,1,2],[11,1,2],[10,2,4]], [[0,1,1]]],
  [131489, 19, 2, 1, 21, [[2,4,6],[253,4,6],[7,4,6],[8,4,6],[61,2,4],[24,1,0],[9,4,6],[13,2,4],[14,2,4],[17,1,2],[18,1,2],[19,2,4],[20,2,4],[15,1,2],[16,1,2],[21,2,4],[22,2,4],[62,2,4],[43,2,4],[42,2,4],[33,2,4]], []],
  [147663, 18, 0, 1, 29, [[5,1,0],[2,4,6],[253,4,6],[7,4,6],[8,4,6],[26,2,4],[28,1,0],[3,4,5],[4,4,5],[45,2,4],[9,4,6],[14,2,4],[15,2,4],[18,1,2],[19,1,2],[58,1,1],[57,1,1],[20,2,4],[21,2,4],[16,1,2],[17,1,2],[22,2,4],[23,2,4],[71,2,4],[50,2,4],[49,2,4],[34,2,4],[35,2,4],[36,2,4]], [[9,2,1],[10,12,1]]],
  [147842, 34, 0, 1, 5, [[253,4,6],[0,4,6],[2,1,0],[3,1,0],[4,1,0]], []],
  [147875, 23, 0, 1, 10, [[253,4,6],[0,1,2],[2,2,4],[27,3,7],[25,1,0],[21,2,11],[4,2,4],[3,4,12],[1,1,2],[11,1,2]], []],
];

// 5a. Structural sanity of the pinned offsets (independent of the parser).
ok(EXPECTED_DEFS.length === 26, `sample file has exactly 26 definition messages (pinned ${EXPECTED_DEFS.length})`);
ok(EXPECTED_DEFS[0][0] === 14, "first definition is at offset 14 (right after the 14-byte header)");
for (let i = 1; i < EXPECTED_DEFS.length; i++) {
  ok(EXPECTED_DEFS[i][0] > EXPECTED_DEFS[i - 1][0], `definition offsets strictly increasing (def ${i})`);
}
for (const [offset] of EXPECTED_DEFS) {
  ok((sample[offset] & 0x40) === 0x40 && (sample[offset] & 0x80) === 0,
    `offset ${offset}: valid definition header byte (bit 6 set, bit 7 clear)`);
}

// 5b. Field-by-field: the parser's decode must equal the pin exactly.
for (const [offset, messageType, localType, architecture, numFields, fields, devFields] of EXPECTED_DEFS) {
  const mine = parseDefinitionMessage(sample, offset);
  assert.equal(mine.localType, localType, `def @${offset}: localType`);
  assert.equal(mine.architecture, architecture, `def @${offset}: architecture`);
  assert.equal(mine.endianness, architecture === 0 ? "le" : "be", `def @${offset}: endianness`);
  assert.equal(mine.messageType, messageType, `def @${offset}: messageType`);
  assert.equal(mine.numFields, numFields, `def @${offset}: numFields`);
  assert.deepEqual(mine.fields.map((f) => [f.number, f.size, f.baseType]), fields,
    `def @${offset}: field tuples`);
  assert.deepEqual(mine.developerFields.map((d) => [d.number, d.size, d.index]), devFields,
    `def @${offset}: developer field tuples`);
  // Derived layout length + raw fidelity (independent of the pin).
  const devBlock = (sample[offset] & 0x20) === 0x20;
  const expectedLen = 6 + 3 * numFields + (devBlock ? 1 + 3 * devFields.length : 0);
  assert.equal(mine.size, expectedLen, `def @${offset}: size == derived layout length`);
  assert.deepEqual([...mine.raw], [...sample.slice(mine.offset, mine.offset + mine.size)],
    `def @${offset}: raw slice matches the file bytes`);
  ok(mine.raw !== sample, `def @${offset}: raw is a copy`);
}
checks += EXPECTED_DEFS.length * 10;

// 5c. Scale/offset spot-checks from the profile, on real sample definitions:
//     the record (20) definition's altitude field (number 2) must carry
//     scale 5 / offset 500, and its compressedSpeedDistance (number 8) must be
//     null/null (bit-packed).
let recordDefsChecked = 0;
for (const [offset, messageType] of EXPECTED_DEFS) {
  if (messageType !== 20) continue;
  const parsed = parseDefinitionMessage(sample, offset);
  const alt = parsed.fields.find((f) => f.number === 2);
  if (alt) {
    assert.equal(alt.scale, 5, "record altitude (2): scale 5 from profile");
    assert.equal(alt.offset, 500, "record altitude (2): offset 500 from profile");
    checks += 2;
  }
  const csp = parsed.fields.find((f) => f.number === 8);
  if (csp) {
    assert.equal(csp.scale, null, "record compressedSpeedDistance (8): null scale (bit-packed)");
    assert.equal(csp.offset, null, "record compressedSpeedDistance (8): null offset (bit-packed)");
    checks += 2;
  }
  recordDefsChecked++;
}
ok(recordDefsChecked > 0, "pinned table contains record (20) definitions");

// 5d. Non-vacuity: at least one pinned definition has a developer block, and
//     at least one decoded field carries a non-trivial profile scale/offset.
ok(EXPECTED_DEFS.some(([, , , , , , devFields]) => devFields.length > 0),
  "sample contains a definition with developer fields");
const anyNonTrivial = EXPECTED_DEFS.some(([offset]) =>
  parseDefinitionMessage(sample, offset).fields.some((f) => f.scale !== null && (f.scale !== 1 || f.offset !== 0)));
ok(anyNonTrivial, "sample contains a field with non-trivial profile scale/offset");

// ---------------------------------------------------------------------------
console.log(`t06-definition: OK — ${checks} checks passed`);