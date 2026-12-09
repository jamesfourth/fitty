/**
 * T05 — Parser: file header (12/14) + integrity checks (js/parser.js).
 *
 * Four layers of checks, in increasing strength:
 *   1. isFit — detection: true/false matrix for the three required
 *      conditions (length ≥ 14, headerSize ∈ {12,14}, ".FIT" @ offset 8)
 *      plus defensive cases (null, empty, wrong headerSize, wrong marker).
 *   2. parseHeader — the real sample file must parse to exactly the values
 *      confirmed in T03; a synthetic 12-byte and a synthetic 14-byte file
 *      parse correctly; structurally impossible inputs throw RangeError.
 *   3. checkIntegrity — clean files (sample, synthetic 12/14) return no
 *      warnings; each of the three failure modes (dataSize mismatch, header
 *      dataCrc mismatch, file-CRC mismatch) produces exactly the right warning
 *      and never throws; a stored dataCrc of 0x0000 is treated as absent.
 *   4. Static contract table — isFit / checkIntegrity outcomes pinned for the
 *      canonical case set (clean, malformed, corrupt), per the FIT protocol
 *      file-header rules documented in SPEC §5.3.
 *
 * Uses stdlib node:assert/strict only. Exits non-zero on any failure.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { isFit, parseHeader, checkIntegrity } from "../app/js/parser.js";
import { readU16 } from "../app/js/buffer.js";
import { crc16, crc16File } from "../app/js/crc16.js";

let checks = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  checks++;
}

// ---------------------------------------------------------------------------
// Sample file (real, bundled) — 14-byte header, values confirmed in T03.
// ---------------------------------------------------------------------------
const sample = new Uint8Array(
  fs.readFileSync(new URL("../sample-ride.fit", import.meta.url))
);

// ---------------------------------------------------------------------------
// buildFit — construct a structurally valid FIT file byte sequence.
// ---------------------------------------------------------------------------
/**
 * @param {object} o
 * @param {12|14} o.headerSize
 * @param {number} [o.protocol]
 * @param {number} [o.profile]
 * @param {number} [o.dataSize]  declared dataSize (default: data.length)
 * @param {Uint8Array} [o.data]
 * @param {number} [o.dataCrc]   override; default: computed (14-byte) / absent (12-byte)
 * @param {number} [o.fileCrc]   override; default: computed
 * @returns {Uint8Array}
 */
function buildFit({
  headerSize,
  protocol = 0x20,
  profile = 0x0882,
  dataSize,
  data = new Uint8Array(0),
  dataCrc = undefined,
  fileCrc = undefined,
} = {}) {
  assert.ok(headerSize === 12 || headerSize === 14, "buildFit: headerSize must be 12 or 14");
  const total = headerSize + data.length + 2;
  const buf = new Uint8Array(total);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.length);
  buf[0] = headerSize;
  buf[1] = protocol;
  dv.setUint16(2, profile, true); // little-endian
  dv.setUint32(4, dataSize === undefined ? data.length : dataSize, true);
  buf[8] = 0x2e;
  buf[9] = 0x46;
  buf[10] = 0x49;
  buf[11] = 0x54;
  if (headerSize === 14) {
    const dc = dataCrc === undefined ? crc16(buf, 0, 12) : dataCrc;
    dv.setUint16(12, dc, true);
  }
  if (data.length > 0) buf.set(data, headerSize);
  const fc = fileCrc === undefined ? crc16File(buf) : fileCrc;
  dv.setUint16(total - 2, fc, true);
  return buf;
}

// ===========================================================================
// 1. isFit — detection
// ===========================================================================

// The real sample: 14-byte header, valid ".FIT" → true.
ok(isFit(sample) === true, "sample file → isFit true");

// Valid synthetic files → true.
ok(isFit(buildFit({ headerSize: 12, data: new Uint8Array(10) })) === true, "synthetic 12-byte → true");
ok(isFit(buildFit({ headerSize: 14, data: new Uint8Array(10) })) === true, "synthetic 14-byte → true");

// A 12-byte-header file with zero data is exactly 14 bytes (the minimum) → true.
ok(isFit(buildFit({ headerSize: 12 })) === true, "12-byte header + 0 data (14 bytes total) → true");

// Empty / null / undefined input → false, no throw.
ok(isFit(new Uint8Array(0)) === false, "empty input → false");
ok(isFit(null) === false, "null → false");
ok(isFit(undefined) === false, "undefined → false");

// Wrong size: shorter than 14 bytes → false.
ok(isFit(new Uint8Array(13)) === false, "13 bytes → false");
ok(isFit(new Uint8Array(1)) === false, "1 byte → false");

// Wrong headerSize → false (even with a perfect ".FIT" marker).
const badHeaderSize = buildFit({ headerSize: 12, data: new Uint8Array(10) });
badHeaderSize[0] = 13;
ok(isFit(badHeaderSize) === false, "headerSize 13 → false");
badHeaderSize[0] = 15;
ok(isFit(badHeaderSize) === false, "headerSize 15 → false");
badHeaderSize[0] = 0;
ok(isFit(badHeaderSize) === false, "headerSize 0 → false");

// Wrong ".FIT" marker → false (each of the four positions).
for (let i = 0; i < 4; i++) {
  const wrong = buildFit({ headerSize: 14, data: new Uint8Array(10) });
  wrong[8 + i] = wrong[8 + i] ^ 0x01;
  ok(isFit(wrong) === false, `flipped marker byte ${8 + i} → false`);
}

// Permissive input type: a plain number array with valid content → true.
const asArray = [...buildFit({ headerSize: 14, data: new Uint8Array(4) })];
ok(isFit(asArray) === true, "plain number[] with valid content → true");

// ===========================================================================
// 2. parseHeader — the precise reader
// ===========================================================================

// 2a. Sample file: exact values confirmed in T02/T03.
const sampleHeader = parseHeader(sample);
assert.deepEqual(
  sampleHeader,
  {
    size: 14,
    dataCrc: 0x41fe,
    protocolVersion: 0x20,
    profileVersion: 0x0882, // 2178
    dataSize: 147985,
  },
  "sample header parses to the T03-confirmed values"
);
checks += 5; // size, dataCrc, protocol, profile, dataSize

// Consistency: dataSize must equal length − headerSize − 2.
ok(sampleHeader.dataSize === sample.length - sampleHeader.size - 2, "sample: dataSize == len − 14 − 2");

// The stored file CRC (last 2 bytes, little-endian) is 0xCDA3 (T02 anchor)
// and matches the computed file CRC.
const sampleStoredFileCrc = readU16(sample, sample.length - 2, "le");
ok(sampleStoredFileCrc === 0xcda3, "sample stored file CRC is 0xCDA3");
ok(crc16File(sample) === 0xcda3, "sample computed file CRC is 0xCDA3");
ok(crc16(sample, 0, 12) === 0x41fe, "sample computed header dataCrc is 0x41FE");

// 2b. Synthetic 12-byte file: known inputs, dataCrc must be null.
const syn12 = buildFit({
  headerSize: 12,
  protocol: 0x10,
  profile: 0x0100, // 256
  data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
});
assert.deepEqual(
  parseHeader(syn12),
  { size: 12, dataCrc: null, protocolVersion: 0x10, profileVersion: 0x0100, dataSize: 10 },
  "synthetic 12-byte header"
);
checks += 5;

// 2c. Synthetic 14-byte file: dataCrc must equal the CRC of bytes 0..11.
const syn14 = buildFit({
  headerSize: 14,
  protocol: 0x21,
  profile: 0x0500, // 1280
  data: new Uint8Array(7),
});
const syn14Header = parseHeader(syn14);
assert.equal(syn14Header.size, 14, "synthetic 14: size");
assert.equal(syn14Header.dataCrc, crc16(syn14, 0, 12), "synthetic 14: dataCrc == CRC(0..11)");
assert.equal(syn14Header.protocolVersion, 0x21, "synthetic 14: protocol");
assert.equal(syn14Header.profileVersion, 0x0500, "synthetic 14: profile");
assert.equal(syn14Header.dataSize, 7, "synthetic 14: dataSize");
checks += 5;

// 2d. Uint8Array sub-view with non-zero byteOffset (byteOffset handling, cf. T03).
const embed = new Uint8Array(5 + sample.length);
embed.set(sample, 5);
const subView = new Uint8Array(embed.buffer, embed.byteOffset + 5, sample.length);
assert.deepEqual(parseHeader(subView), sampleHeader, "sub-view with byteOffset 5 parses identically");
checks++;

// 2e. Structurally impossible inputs → RangeError (never a silent success).
assert.throws(() => parseHeader(new Uint8Array(0)), RangeError, "0 bytes → RangeError");
assert.throws(() => parseHeader(new Uint8Array(11)), RangeError, "11 bytes → RangeError");
const badSize13 = buildFit({ headerSize: 12, data: new Uint8Array(4) });
badSize13[0] = 13;
assert.throws(() => parseHeader(badSize13), RangeError, "headerSize 13 → RangeError");
const truncated14 = new Uint8Array([
  14, 0x20, 0x82, 0x08, 0x11, 0x42, 0x02, 0x00, 0x2e, 0x46, 0x49, 0x54, 0xfe,
]); // 13 bytes, declares a 14-byte header
assert.throws(() => parseHeader(truncated14), RangeError, "13 bytes declaring 14-byte header → RangeError");
assert.throws(() => parseHeader(null), RangeError, "null → RangeError");
assert.throws(() => parseHeader(undefined), RangeError, "undefined → RangeError");
checks += 6;

// ===========================================================================
// 3. checkIntegrity — warns, never throws
// ===========================================================================

// 3a. Clean files → no warnings.
assert.deepEqual(
  checkIntegrity({ raw: sample, header: sampleHeader, fileCrc: sampleStoredFileCrc }),
  [],
  "sample file is internally consistent"
);
assert.deepEqual(
  checkIntegrity({ raw: syn12, header: parseHeader(syn12) }),
  [],
  "synthetic 12-byte file is consistent (no fileCrc passed → read from end)"
);
assert.deepEqual(
  checkIntegrity({ raw: syn14, header: parseHeader(syn14) }),
  [],
  "synthetic 14-byte file is consistent"
);
checks += 3;

// 3b. dataSize mismatch: header declares more bytes than the file contains.
const badDataSize = buildFit({ headerSize: 14, data: new Uint8Array(10), dataSize: 15 });
const warns1 = checkIntegrity({ raw: badDataSize, header: parseHeader(badDataSize) });
ok(warns1.length === 1, "dataSize mismatch → exactly one warning");
ok(warns1[0].includes("dataSize mismatch") && warns1[0].includes("15") && warns1[0].includes("10"),
  `dataSize mismatch warning names both values (got: ${warns1[0]})`);

// 3c. Header dataCrc mismatch (14-byte header, non-zero wrong value).
const badDataCrc = buildFit({ headerSize: 14, data: new Uint8Array(10), dataCrc: 0x1234 });
const warns2 = checkIntegrity({ raw: badDataCrc, header: parseHeader(badDataCrc) });
ok(warns2.length === 1, "header dataCrc mismatch → exactly one warning");
ok(warns2[0].includes("dataCrc mismatch") && warns2[0].includes("1234"),
  `header dataCrc warning names the stored value (got: ${warns2[0]})`);

// 3d. File-CRC mismatch: flip one byte of the trailing CRC.
const badFileCrc = buildFit({ headerSize: 12, data: new Uint8Array(10) });
badFileCrc[badFileCrc.length - 1] ^= 0xff;
const warns3 = checkIntegrity({ raw: badFileCrc, header: parseHeader(badFileCrc) });
ok(warns3.length === 1, "file CRC mismatch → exactly one warning");
ok(warns3[0].includes("file CRC mismatch"), `file CRC warning (got: ${warns3[0]})`);

// 3e. Explicit fileCrc parameter is honored (correct and wrong).
ok(checkIntegrity({ raw: sample, header: sampleHeader, fileCrc: 0xcda3 }).length === 0,
  "explicit correct fileCrc → no warnings");
ok(checkIntegrity({ raw: sample, header: sampleHeader, fileCrc: 0x0000 }).length === 1,
  "explicit wrong fileCrc → file-CRC warning");

// 3f. Stored dataCrc of 0x0000 is treated as absent (FIT protocol semantics) →
// no dataCrc warning, everything else still checked.
const zeroDataCrc = buildFit({ headerSize: 14, data: new Uint8Array(10), dataCrc: 0x0000 });
assert.deepEqual(checkIntegrity({ raw: zeroDataCrc, header: parseHeader(zeroDataCrc) }), [],
  "stored dataCrc 0x0000 → treated as absent, no warning");

// 3g. File too short to contain header + file CRC → warning, no throw.
const tooShort = new Uint8Array(12); // declares 14-byte header but only 12 bytes
tooShort[0] = 14;
tooShort[8] = 0x2e;
tooShort[9] = 0x46;
tooShort[10] = 0x49;
tooShort[11] = 0x54;
const warns4 = checkIntegrity({
  raw: tooShort,
  header: { size: 14, dataCrc: 0, protocolVersion: 0, profileVersion: 0, dataSize: 0 },
});
ok(warns4.length >= 1, "too-short file → at least one warning");
ok(warns4.some((w) => w.includes("too short")), `too-short warning present (got: ${warns4.join(" | ")})`);

// 3h. checkIntegrity never throws, even on garbage input.
for (const garbage of [null, undefined, {}, { raw: null }, { header: null }, { raw: new Uint8Array(1), header: { size: 14 } }]) {
  let result;
  try {
    result = checkIntegrity(garbage);
  } catch (err) {
    assert.fail(`checkIntegrity threw on ${JSON.stringify(garbage)}: ${err.message}`);
  }
  assert.ok(Array.isArray(result), `checkIntegrity(${JSON.stringify(garbage)}) returns an array`);
  checks++;
}

// 3i. Non-vacuity control: a mutated sample MUST produce a warning.
const mutated = new Uint8Array(sample);
mutated[3] ^= 0xff; // corrupt the high byte of profileVersion → header dataCrc now wrong
const warns5 = checkIntegrity({ raw: mutated, header: parseHeader(mutated) });
ok(warns5.length >= 1, "mutated sample produces at least one warning (test is not vacuous)");

// ===========================================================================
// 4. Static contract table — isFit / checkIntegrity outcomes, pinned
// ===========================================================================
// The canonical case set with its documented outcomes (FIT protocol
// file-header rules; see SPEC §5.3). Every expectation below is independently
// asserted in sections 1–3; this table pins the complete contract in one
// place so a fresh clone validates it without any external material.

// parseHeader can throw on malformed headers; wrap it for the table below.
function parseHeaderSafe(bytes) {
  try {
    return parseHeader(bytes);
  } catch {
    return { size: 14, dataCrc: 0, protocolVersion: 0, profileVersion: 0, dataSize: 0 };
  }
}

// [label, bytes, expected isFit, expected integrity: 'clean' | 'warns']
const CONTRACT_CASES = [
  ["sample (clean 14-byte)", sample, true, "clean"],
  ["synthetic 12-byte clean", syn12, true, "clean"],
  ["synthetic 14-byte clean", syn14, true, "clean"],
  ["13-byte too short", new Uint8Array(13), false, "warns"],
  ["headerSize 13", badSize13, false, "warns"],
  ["dataSize mismatch", badDataSize, true, "warns"],
  ["header dataCrc mismatch", badDataCrc, true, "warns"],
  ["file CRC mismatch", badFileCrc, true, "warns"],
  ["dataCrc stored 0x0000", zeroDataCrc, true, "clean"],
];
for (const [label, bytes, wantFit, wantIntegrity] of CONTRACT_CASES) {
  assert.equal(isFit(bytes), wantFit, `${label}: isFit must be ${wantFit}`);
  const warns = checkIntegrity({ raw: bytes, header: parseHeaderSafe(bytes) });
  if (wantIntegrity === "clean") {
    assert.deepEqual(warns, [], `${label}: clean file → no warnings`);
  } else {
    ok(warns.length >= 1, `${label}: malformed/corrupt → at least one warning`);
  }
}

// ---------------------------------------------------------------------------
