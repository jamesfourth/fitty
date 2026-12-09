// T08 — Parser: full-file assembly + lossless raw preservation.
//
// Layers:
//   1. The bundled sample ride — counts (26 defs / 4538 data / 10 msg types /
//      0 errors) and the LOSSLESS invariant:
//        header + every msg.raw + stored fileCrc  ===  bytes  (byte-for-byte).
//   2. Unknown global message type — passes through with intact raw + a warning
//      (no throw).
//   3. Unknown base type — passes through with intact raw + a warning (no throw).
//   4. Developer data field — the def carries a developer block; the data message
//      carries the matching dev bytes; intact raw + a warning (no throw).
//   5. File CRC mismatch — the stored trailing CRC is corrupted; parse() warns
//      (file CRC mismatch) but still returns a fully-walked file.
//   6. Permissive edge: a data message with no preceding definition stops the
//      walk with a warning (no throw).
//
// Uses stdlib only (node:assert, node:fs). The FIT profile reference is the source of truth for the binary details.
//
// NOTE on "unknown global type" / "unknown base type" warnings: the sample ride
// contains neither, so those warnings can only be exercised via the synthetic
// files in layers 2–3. The T08 spec asks that these cases "pass through with
// intact raw and a warning (no throw)"; we assert the no-throw + lossless
// round-trip for each, and assert that a warning IS recorded.

import assert from 'node:assert';
import fs from 'node:fs';

import { parse } from '../app/js/parser.js';
import { crc16File } from '../app/js/crc16.js';
import {
  __messageNames,
  __baseTypeNames,
} from '../app/js/profile.js';

// CWD-robust: resolve the sample relative to THIS file (t16 pattern), so the
// test passes from any working directory (D-06). fs.readFileSync accepts URL.
const SAMPLE = new URL('../sample-ride.fit', import.meta.url);

// --- byte-building helpers ----------------------------------------------------
function beU16(n) { return [(n >>> 8) & 0xff, n & 0xff]; }
function beU32(n) { return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]; }
function leU16(n) { return [n & 0xff, (n >>> 8) & 0xff]; }
function leU32(n) { return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]; }
function beI16(n) { n = n & 0xffff; return beU16(n); } // two's complement in 16 bits
function beI32(n) { n = n >>> 0; return beU32(n); }
function cat(...arrs) { const out = []; for (const a of arrs) for (const x of a) out.push(x); return out; }
function toU8(arr) { return new Uint8Array(arr); }

// --- fit-file assembly helpers ------------------------------------------------
//
// Build a minimal 14-byte-header FIT file from a list of "messages". Each
// message is an object describing a definition OR data message; the builder lays
// them out back-to-back, computes the data section's byte count, sets the
// 14-byte header's dataCrc to the FF01 CRC of bytes 0..11, and appends the
// file CRC (FF01 over header+data, little-endian).
//
//   def {
//     kind: 'def',
//     localType: 0..15,
//     architecture: 0 (LE) | 1 (BE),
//     messageType: <u16>,
//     fields: [ { number, size, baseType, scale?, offset? } ],   // regular
//     developer: [ { number, size, index } ],                     // optional
//   }
//   data {
//     kind: 'data',
//     localType: 0..15,
//     compressed: false,
//     bytes: [...]   // the raw payload after the 1-byte header
//   }
//
// Returns { bytes: Uint8Array, dataStart, dataEnd }.
function buildFitFile(messages) {
  // The definition header byte: bit 6 (0x40) set, bit 5 (0x20) set iff there
  // is a developer block, low nibble = localType.
  const data = [];
  let devPresent = false;
  for (const msg of messages) {
    if (msg.kind === 'def') {
      const hasDev = Array.isArray(msg.developer) && msg.developer.length > 0;
      const h = 0x40 | (hasDev ? 0x20 : 0) | (msg.localType & 0x0f);
      data.push(h);
      data.push(msg.reserved ?? 0x00);
      data.push(msg.architecture);
      data.push(...beU16(msg.messageType));
      data.push(msg.fields.length);
      for (const f of msg.fields) {
        data.push(f.number);
        data.push(f.size);
        data.push(f.baseType);
      }
      if (hasDev) {
        data.push(msg.developer.length);
        for (const d of msg.developer) {
          data.push(d.number);
          data.push(d.size);
          data.push(d.index);
        }
      }
    } else {
      // data message: bit 7 (compressed) | bits 6-5 (architecture) | localType.
      const arch = msg.architecture ?? 0;
      const h = (msg.compressed ? 0x80 : 0) | (arch << 5) | (msg.localType & 0x0f);
      data.push(h);
      data.push(...msg.bytes);
    }
  }

  // 14-byte header:
  //   +0  headerSize = 14
  //   +1  protocolVersion = 0x20
  //   +2  profileVersion = 0x0882 (2178) LE
  //   +4  dataSize = data.length LE
  //   +8  ".FIT"
  const header = [
    14,
    0x20,
    0x82, 0x08,            // profileVersion 2178 LE
    ...leU32(data.length),
    0x2e, 0x46, 0x49, 0x54,
  ];
  // dataCrc = CRC-16 over the first 12 header bytes.
  // dataCrc = 0x0000 means "absent" per the FIT profile reference, so checkIntegrity
  // skips the header-CRC check. (Computing the real CRC here would cause
  // checkIntegrity to flag a mismatch, since the file is synthetic and the
  // stored dataCrc would not match the actual 12-byte header.)
  header[12] = 0x00;
  header[13] = 0x00;

  const full = new Uint8Array([...header, ...data]);
  const fileCrc = crc16File(full);
  const out = new Uint8Array(full.length + 2);
  out.set(full, 0);
  out[full.length] = fileCrc & 0xff;
  out[full.length + 1] = (fileCrc >>> 8) & 0xff;

  return { bytes: out, dataStart: 14, dataEnd: 14 + data.length };
}

// Assert the T08 lossless invariant on a parsed file.
function assertLossless(original, ff) {
  const { bytes } = original;
  const hs = ff.header.size;
  assert.strictEqual(ff.raw.length, bytes.length, 'raw length matches');
  // header bytes must match
  for (let i = 0; i < hs; i++) {
    assert.strictEqual(ff.raw[i], bytes[i], `header byte ${i} matches`);
  }
  // walk the messages, checking each msg.raw matches the original at the
  // correct offset, and that the last message ends exactly at bytes.length - 2.
  let off = hs;
  for (const msg of ff.messages) {
    assert.ok(msg.raw instanceof Uint8Array, 'msg.raw is a Uint8Array');
    assert.ok(msg.raw.length <= bytes.length - off, 'msg.raw fits in remaining buffer');
    for (let i = 0; i < msg.raw.length; i++) {
      assert.strictEqual(msg.raw[i], bytes[off + i], `msg at offset ${off}, byte ${i} matches`);
    }
    off += msg.raw.length;
  }
  assert.strictEqual(off, bytes.length - 2,
    `messages span exactly header..(len-2) — got off=${off}, len-2=${bytes.length - 2}`);
  // The stored file CRC must be the last 2 bytes, little-endian.
  const stored = (bytes[bytes.length - 1] << 8) | bytes[bytes.length - 2];
  assert.strictEqual(ff.fileCrc, stored, 'fileCrc equals the stored trailing CRC');
}

// --- layer 1: the sample ride -------------------------------------------------
function testSample() {
  const bytes = toU8(Array.from(fs.readFileSync(SAMPLE)));
  const ff = parse(bytes);

  // Header sanity.
  assert.strictEqual(ff.header.size, 14, 'sample uses a 14-byte header');
  assert.strictEqual(ff.header.dataSize, bytes.length - 14 - 2, 'dataSize matches file size');

  // Message counts (T07 ground truth).
  let defs = 0, datas = 0;
  const seenTypes = new Set();
  for (const msg of ff.messages) {
    if (msg.kind === 'definition') defs++;
    else datas++;
    if (typeof msg.messageType === 'number') seenTypes.add(msg.messageType);
  }
  assert.strictEqual(defs, 26, '26 definition messages');
  assert.strictEqual(datas, 4538, '4538 data messages');
  assert.strictEqual(ff.messages.length, defs + datas, 'message array is defs+data');

  // The 10 global message types the sample carries.
  const expected = [0, 12, 18, 19, 20, 21, 23, 34, 206, 207];
  assert.deepStrictEqual([...seenTypes].sort((a, b) => a - b), expected,
    'exactly the 10 known message types are present');

  // The sample has 4 developer-data blocks (2× record, 1× event, 1× session per
  // T07 ground truth), each of which emits one "developer data" warning. There
  // are NO other warnings (no CRC mismatch, no unknown global/base type, no
  // truncated message) — the file is internally consistent otherwise.
  const devWarnings = ff.warnings.filter((w) => /developer data/i.test(w));
  assert.strictEqual(devWarnings.length, 4, '4 developer-data warnings (matches T07 ground truth)');
  const otherWarnings = ff.warnings.filter((w) => !/developer data/i.test(w));
  assert.strictEqual(otherWarnings.length, 0, 'no non-developer warnings on the sample ride');

  // The lossless invariant: header + every msg.raw + fileCrc === bytes.
  assertLossless({ bytes }, ff);

  // A few spot checks on the decoded record fields.
  // (messageType lives on the definition back-reference, not the data message.)
  const records = ff.messages.filter((m) => m.kind === 'data' && m.definition && m.definition.messageType === 20);
  assert.strictEqual(records.length, 4398, '4398 record messages');
  const first = records[0];
  const ts = first.fields.find((f) => f.def.number === 253);
  assert.ok(ts, 'record 0 has a timestamp (253) field');
  assert.strictEqual(ts.rawValue, 1164922196, 'record 0 timestamp is the known epoch');
}

// --- layer 2: unknown global message type -------------------------------------
//
// Use a global message type that is NOT in profile.js (e.g. 500). The
// definition and data messages are built by hand; parse() must:
//   * not throw,
//   * keep each message's raw intact (lossless invariant holds),
//   * emit a warning that mentions the unknown global type.
//
// The sample ride has no unknown global types, so this synthetic file is the
// only way to exercise the permissive path.
function testUnknownGlobalType() {
  const UNKNOWN_MSG = 500; // not in __messageNames
  const messages = [
    {
      kind: 'def',
      localType: 0,
      architecture: 1, // BE, to match the sample's orientation
      messageType: UNKNOWN_MSG,
      fields: [
        { number: 0, size: 4, baseType: 0x06 }, // uint32
        { number: 1, size: 2, baseType: 0x04 }, // uint16
      ],
    },
    {
      kind: 'data',
      localType: 0,
      architecture: 1,
      compressed: false,
      bytes: [...beU32(0xDEADBEEF), ...beU16(0x1234)],
    },
  ];
  const { bytes } = buildFitFile(messages);
  const ff = parse(new Uint8Array(bytes));

  // No throw; both messages present.
  assert.strictEqual(ff.messages.length, 2, 'unknown global type: def + data both present');
  assert.strictEqual(ff.messages[0].kind, 'definition');
  assert.strictEqual(ff.messages[1].kind, 'data');
  assert.strictEqual(ff.messages[0].messageType, UNKNOWN_MSG, 'messageType is preserved');

  // Lossless: raw bytes intact.
  assertLossless({ bytes }, ff);

  // A warning is recorded for the unknown global type (printed as 0x<hex>).
  const unknownWarn = ff.warnings.find((w) => /unknown global message type/i.test(w) && w.includes(UNKNOWN_MSG.toString(16)));
  assert.ok(unknownWarn, `a warning mentioning unknown global type ${UNKNOWN_MSG} (0x${UNKNOWN_MSG.toString(16)}) was recorded: ${ff.warnings.join(' | ')}`);
}

// --- layer 3: unknown base type -----------------------------------------------
//
// Use a base type that is NOT in profile.js (e.g. 0x12, which the FIT-profile reference treats
// as undefined). The parser's decodeFieldValue must fall back to raw bytes
// (no scale/offset) and the parser must record a warning.
function testUnknownBaseType() {
  const UNKNOWN_BT = 0x12; // not in __baseTypeNames
  const messages = [
    {
      kind: 'def',
      localType: 0,
      architecture: 1,
      messageType: 12, // sport (a known global type, so the warning is about the base type, not the message)
      fields: [
        { number: 0, size: 2, baseType: UNKNOWN_BT },
      ],
    },
    {
      kind: 'data',
      localType: 0,
      architecture: 1,
      compressed: false,
      bytes: [0xAB, 0xCD],
    },
  ];
  const { bytes } = buildFitFile(messages);
  const ff = parse(new Uint8Array(bytes));

  assert.strictEqual(ff.messages.length, 2, 'unknown base type: def + data both present');
  assertLossless({ bytes }, ff);

  const data = ff.messages[1];
  assert.strictEqual(data.fields.length, 1, 'one field decoded');
  assert.strictEqual(data.fields[0].def.baseType, UNKNOWN_BT, 'base type preserved on the def');

  // A warning mentioning the unknown base type.
  const btWarn = ff.warnings.find((w) => /unknown (base )?type|unsupported (base )?type/i.test(w));
  assert.ok(btWarn, `a warning about the unknown base type was recorded: ${ff.warnings.join(' | ')}`);
}

// --- layer 4: developer data field --------------------------------------------
//
// A definition with bit 5 of the header set (developer block present) and one
// developer field. The data message carries the developer field's raw bytes.
// parse() must:
//   * not throw,
//   * keep the developer field's raw bytes intact,
//   * record a warning about the developer field.
function testDeveloperField() {
  const messages = [
    {
      kind: 'def',
      localType: 0,
      architecture: 1,
      messageType: 20, // record
      fields: [
        { number: 253, size: 4, baseType: 0x06 }, // timestamp
      ],
      developer: [
        { number: 0, size: 4, index: 0 },
      ],
    },
    {
      kind: 'data',
      localType: 0,
      architecture: 1,
      compressed: false,
      bytes: [...beU32(1164922196), 0x01, 0x02, 0x03, 0x04], // 4 bytes ts + 4 bytes dev
    },
  ];
  const { bytes } = buildFitFile(messages);
  const ff = parse(new Uint8Array(bytes));

  assert.strictEqual(ff.messages.length, 2, 'dev field: def + data both present');
  assertLossless({ bytes }, ff);

  const def = ff.messages[0];
  assert.ok(Array.isArray(def.developerFields), 'definition carries developerFields');
  assert.strictEqual(def.developerFields.length, 1, 'one developer field definition');

  const data = ff.messages[1];
  const dev = data.fields.find((f) => f.isDeveloper);
  assert.ok(dev, 'data message has a developer field');
  assert.deepStrictEqual(Array.from(dev.rawBytes), [0x01, 0x02, 0x03, 0x04],
    'developer field raw bytes preserved');

  const devWarn = ff.warnings.find((w) => /developer/i.test(w));
  assert.ok(devWarn, `a warning about developer data was recorded: ${ff.warnings.join(' | ')}`);
}

// --- layer 5: file CRC mismatch -----------------------------------------------
//
// Take a valid file, corrupt its trailing file CRC, and parse. parse() must:
//   * not throw,
//   * still walk every message (lossless invariant holds on the body),
//   * record a "file CRC mismatch" warning.
function testFileCrcMismatch() {
  const messages = [
    {
      kind: 'def',
      localType: 0,
      architecture: 1,
      messageType: 20,
      fields: [{ number: 253, size: 4, baseType: 0x06 }],
    },
    {
      kind: 'data',
      localType: 0,
      architecture: 1,
      compressed: false,
      bytes: beU32(1164922196),
    },
  ];
  const { bytes: good } = buildFitFile(messages);
  const bad = new Uint8Array(good);
  // Flip the last byte of the file CRC.
  bad[bad.length - 1] ^= 0xff;

  const ff = parse(bad);
  assert.strictEqual(ff.messages.length, 2, 'CRC mismatch: both messages still parsed');
  // The lossless invariant still holds (the body is unchanged).
  assertLossless({ bytes: bad }, ff);
  const crcWarn = ff.warnings.find((w) => /file CRC mismatch/i.test(w));
  assert.ok(crcWarn, `a "file CRC mismatch" warning was recorded: ${ff.warnings.join(' | ')}`);
}

// --- layer 6: data message with no preceding definition -----------------------
//
// A data message for a localType that has no definition. parse() must stop the
// walk with a warning (no throw).
function testNoDefinitionForLocalType() {
  const messages = [
    {
      kind: 'data',
      localType: 5, // no definition for localType 5
      architecture: 1,
      compressed: false,
      bytes: [0x00, 0x00, 0x00, 0x00],
    },
  ];
  const { bytes } = buildFitFile(messages);
  const ff = parse(new Uint8Array(bytes));
  // Walk stops immediately: no messages are produced (the data message cannot
  // be sized without a definition).
  assert.strictEqual(ff.messages.length, 0, 'no definition => walk stops, no messages');
  const warn = ff.warnings.find((w) => /no preceding definition|no definition/i.test(w));
  assert.ok(warn, `a warning about the missing definition was recorded: ${ff.warnings.join(' | ')}`);
}

// --- main --------------------------------------------------------------------
function main() {
  const cases = [
    ['sample ride (lossless + counts)', testSample],
    ['unknown global message type', testUnknownGlobalType],
    ['unknown base type', testUnknownBaseType],
    ['developer data field', testDeveloperField],
    ['file CRC mismatch', testFileCrcMismatch],
    ['data message without a definition', testNoDefinitionForLocalType],
  ];
  let passed = 0;
  for (const [name, fn] of cases) {
    try {
      fn();
      passed++;
      console.log(`  ok  ${name}`);
    } catch (err) {
      console.error(`  FAIL ${name}`);
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    }
  }
  console.log(`\nT08: ${passed}/${cases.length} layers passed`);
}

main();