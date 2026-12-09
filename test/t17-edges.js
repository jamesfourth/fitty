/**
 * T17 — [xhigh] Edge-case hardening suite.
 *
 * Synthetic fixtures (no sample file) exercising the permissive (SPEC §8)
 * parser/encoder edge cases; each case has a parse check and — where
 * applicable — a round-trip check:
 *
 *   1. 12-byte header file (well-formed, LE)          → 0 warnings, byte-for-byte.
 *   2. 14-byte header with bad dataCrc                → warns (dataCrc only), still parses;
 *      the file CRC is computed over the corrupted header so it stays valid; encode()
 *      emits the corrected canonical form (differs exactly at bytes 12,13 + last 2).
 *   3. File CRC mismatch                               → warns (file CRC only), still parses;
 *      encode() corrects exactly the last 2 bytes.
 *   4. Truncated trailing message                      → the file ENDS mid-field with no
 *      trailing CRC and declares a longer dataSize; parse stops at the partial message
 *      (3 warnings: data-msg-fail, dataSize mismatch, file CRC mismatch), no exception;
 *      encode() emits only the complete messages (re-parses clean).
 *   5. Big-endian file (unedited)                    → arch byte 1, u16 BE messageType,
 *      BE fields; data header byte = 0x00|localType (no arch bits — the bundled
 *      sample's convention; the FIT profile reference derives endianness from the definition);
 *      0 warnings, byte-for-byte.
 *   6. Big-endian file (edited)                      → editor.setField on a record
 *      distance (scale 100) → raw 432100 as u32 BE (00 06 97 E4); encode() differs
 *      only in that byte range + file CRC; re-parse gives 4321/256/90.
 *   7. Unknown global type (0xFFFF) containing an     → 2 warnings (unknown global +
 *      unknown base type (0x11, wire byte 0x91)       unknown base); raw bytes kept;
 *                                                     byte-for-byte.
 *   8. Developer-data field                          → def bit 5 set + dev block; 1
 *      warning; dev bytes preserved raw; byte-for-byte.
 *   9. 12-bit compressed timestamp + multiple        → def ts field size 2 → 12-bit
 *      time-from-epoch messages (T23 chain: last     form; TFE 5000 then 4000 → the
 *      timestamp wins)                              record resolves against the
 *                                                     chain base 4000 (last TFE),
 *                                                     value 4000+3906=7906.
 *      (msg 129 is not in the T04 profile → 1
 *      "unknown global message type 0x81" warning.)
 *  10. Field with size==0 (variable-length)          → 1 warning; empty rawBytes,
 *      null rawValue/value; contributes 0 payload bytes; byte-for-byte.
 *
 * Round-trip applicability: per the T09 encoder design, encode() RECOMPUTES the
 * header dataCrc and file CRC ("a file whose stored CRCs are wrong is corrected —
 * the output is the canonical form"), so byte-for-byte round-trips are asserted
 * for the well-formed files (1, 5, 7, 8, 9, 10); for the three corrupted inputs
 * (2, 3, 4) the test instead asserts the exact corrected output + a clean re-parse.
 *
 * Invariant for ALL cases: no exception escapes parse() — only warnings.
 *
 * Convention (EXECUTION.md): stdlib node:assert/strict only, no frameworks,
 * exit non-zero on any failure.
 */

import assert from 'node:assert/strict';
import { parse } from '../app/js/parser.js';
import { encode } from '../app/js/encoder.js';
import { crc16 } from '../app/js/crc16.js';
import { setField } from '../app/js/editor.js';

// --- test-local byte helpers (independent of the app's buffer module) ------

const u8 = (arr) => Uint8Array.from(arr);
function u16LE(v) { return u8([v & 0xff, (v >>> 8) & 0xff]); }
function u16BE(v) { return u8([(v >>> 8) & 0xff, v & 0xff]); }
function u32LE(v) { return u8([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]); }
function u32BE(v) { return u8([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]); }
function concat(arrs) {
  const total = arrs.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const a of arrs) {
    out.set(a, p);
    p += a.length;
  }
  return out;
}
function setU32LE(buf, offset, v) {
  buf[offset] = v & 0xff;
  buf[offset + 1] = (v >>> 8) & 0xff;
  buf[offset + 2] = (v >>> 16) & 0xff;
  buf[offset + 3] = (v >>> 24) & 0xff;
}
/** Indices where two same-length byte sequences differ. */
function diffIndices(a, b) {
  assert.equal(a.length, b.length, 'diffIndices: inputs must have the same length');
  const out = [];
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) out.push(i);
  return out;
}

/**
 * Well-formed 12-byte-header FIT file (LE header, correct file CRC).
 */
function buildFitFile12({ protocolVersion = 0x20, profileVersion = 0x0882, messages }) {
  const data = concat(messages);
  const h = new Uint8Array(12);
  h[0] = 12;
  h[1] = protocolVersion;
  h[2] = profileVersion & 0xff;
  h[3] = (profileVersion >>> 8) & 0xff;
  setU32LE(h, 4, data.length);
  h[8] = 0x2e; h[9] = 0x46; h[10] = 0x49; h[11] = 0x54;
  const headAndData = concat([h, data]);
  const fileCrc = crc16(headAndData, 0, headAndData.length);
  return concat([headAndData, u16LE(fileCrc)]);
}

/**
 * 14-byte-header FIT file. By default the header dataCrc (FF01 over header
 * bytes 0..11) and the trailing file CRC (FF01 over header + data) are both
 * CORRECT. `dataSizeOverride` / `dataCrcOverride` / `fileCrcOverride` corrupt
 * the file; the CRCs are always computed AFTER any override is applied (so a
 * bad-dataCrc file still carries a valid file CRC, and vice versa).
 */
function buildFitFile14({
  protocolVersion = 0x20,
  profileVersion = 0x0882,
  messages,
  dataSizeOverride = null,
  dataCrcOverride = null,
  fileCrcOverride = null,
}) {
  const data = concat(messages);
  const h = new Uint8Array(14);
  h[0] = 14;
  h[1] = protocolVersion;
  h[2] = profileVersion & 0xff;
  h[3] = (profileVersion >>> 8) & 0xff;
  const ds = dataSizeOverride !== null ? dataSizeOverride : data.length;
  setU32LE(h, 4, ds);
  h[8] = 0x2e; h[9] = 0x46; h[10] = 0x49; h[11] = 0x54;
  const correctDataCrc = crc16(h, 0, 12);
  const storedDataCrc = dataCrcOverride !== null ? dataCrcOverride : correctDataCrc;
  h[12] = storedDataCrc & 0xff;
  h[13] = (storedDataCrc >>> 8) & 0xff;
  const headAndData = concat([h, data]);
  const correctFileCrc = crc16(headAndData, 0, headAndData.length);
  const storedFileCrc = fileCrcOverride !== null ? fileCrcOverride : correctFileCrc;
  return concat([headAndData, u16LE(storedFileCrc)]);
}

/**
 * Definition message: 0x40|localType (+0x20 when devFields is non-empty),
 * reserved 0, arch byte (0 LE / 1 BE), u16 messageType (LE iff arch 0),
 * numFields, then 3 bytes per regular field (number, size, baseType), then
 * the optional developer block (count + 3 bytes per dev field).
 */
function buildDefinition(localType, messageType, fields, { arch = 0, devFields = [] } = {}) {
  const parts = [
    u8([0x40 | (devFields.length > 0 ? 0x20 : 0) | localType, 0x00, arch]),
    arch === 0 ? u16LE(messageType) : u16BE(messageType),
    u8([fields.length]),
  ];
  for (const [num, size, base] of fields) parts.push(u8([num, size, base]));
  if (devFields.length > 0) {
    parts.push(u8([devFields.length]));
    for (const [num, size, index] of devFields) parts.push(u8([num, size, index]));
  }
  return concat(parts);
}

// --- checks -----------------------------------------------------------------

let checks = 0;
const pass = (name) => {
  checks += 1;
  console.log(`  ok ${checks} — ${name}`);
};

// 1. 12-byte header file (well-formed, LE): parses clean + byte-for-byte.
{
  const def = buildDefinition(0, 20, [[3, 1, 0x02]]); // record: heartRate uint8
  const data = concat([u8([0]), u8([100])]);          // hr 100
  const file = buildFitFile12({ messages: [def, data] });

  let fit;
  assert.doesNotThrow(() => { fit = parse(file); }, 'no exception escapes parse()');
  assert.equal(fit.header.size, 12, 'header size 12');
  assert.equal(fit.header.dataCrc, null, '12-byte header: dataCrc null');
  assert.deepEqual(fit.warnings, [], 'no warnings for a well-formed file');
  assert.equal(fit.messages.length, 2);
  assert.equal(fit.messages[1].fields[0].value, 100, 'heartRate decoded');

  assert.deepEqual(Array.from(encode(fit)), Array.from(file), 'byte-for-byte round-trip');
  pass('12-byte header: parses clean, 0 warnings, byte-for-byte round-trip');
}

// 2. 14-byte header with bad dataCrc: warns (still parses); file CRC over the
//    corrupted header stays valid; encode() emits the corrected canonical form.
{
  const msgs = [
    buildDefinition(0, 20, [[3, 1, 0x02]]),
    concat([u8([0]), u8([200])]),
  ];
  const good = buildFitFile14({ messages: msgs });
  const goodDataCrc = (good[13] << 8) | good[12];
  // A corrupted value that differs in BOTH stored bytes (LE: byte 12 = low,
  // byte 13 = high) and is not 0x0000 (treated as "absent" -> would not warn).
  let corrupt = (goodDataCrc ^ 0x0101) & 0xffff;
  if (corrupt === 0) corrupt = 0x0202;
  assert.notEqual(corrupt, 0, "corrupted dataCrc is not the absent value");
  assert.notEqual(corrupt, goodDataCrc, 'corrupted dataCrc differs from the correct one');
  const file = buildFitFile14({ messages: msgs, dataCrcOverride: corrupt });

  let fit;
  assert.doesNotThrow(() => { fit = parse(file); }, 'no exception escapes parse()');
  assert.equal(fit.messages.length, 2, 'still parses both messages');
  assert.equal(fit.warnings.length, 1, 'exactly one warning');
  assert.match(fit.warnings[0], /header dataCrc mismatch \(stored 0x[0-9a-f]{4}, computed 0x[0-9a-f]{4}\)/);
  assert.ok(!fit.warnings.some((w) => /file CRC mismatch/.test(w)), 'file CRC still valid (computed over the corrupted header)');
  assert.equal(fit.messages[1].fields[0].value, 200, 'data still decoded');

  const out = encode(fit);
  assert.deepEqual(diffIndices(out, file), [12, 13, file.length - 2, file.length - 1],
    'differs only at the dataCrc (bytes 12,13) + file CRC (last 2) — the corrected canonical form');
  const refit = parse(out);
  assert.deepEqual(refit.warnings, [], 're-encoded file parses clean (CRCs now consistent)');
  assert.equal(refit.messages[1].fields[0].value, 200);
  pass('14-byte header bad dataCrc: warns + still parses; encode corrects exactly 4 bytes; re-parse clean');
}

// 3. File CRC mismatch: warns (still parses); encode() corrects only the last 2 bytes.
{
  const msgs = [
    buildDefinition(0, 20, [[3, 1, 0x02]]),
    concat([u8([0]), u8([170])]),
  ];
  const good = buildFitFile14({ messages: msgs });
  const goodFileCrc = (good[good.length - 1] << 8) | good[good.length - 2];
  // Corrupt BOTH stored bytes of the file CRC (LE: low = L-2, high = L-1).
  let corrupt = (goodFileCrc ^ 0x0101) & 0xffff;
  if (corrupt === 0) corrupt = 0x0202;
  assert.notEqual(corrupt, goodFileCrc, 'corrupted file CRC differs from the correct one');
  const file = buildFitFile14({ messages: msgs, fileCrcOverride: corrupt });

  let fit;
  assert.doesNotThrow(() => { fit = parse(file); }, 'no exception escapes parse()');
  assert.equal(fit.warnings.length, 1, 'exactly one warning');
  assert.match(fit.warnings[0], /file CRC mismatch \(stored 0x[0-9a-f]{4}, computed 0x[0-9a-f]{4}\)/);
  assert.ok(!fit.warnings.some((w) => /dataCrc/.test(w)), 'header dataCrc is valid');
  assert.equal(fit.messages.length, 2, 'still parses both messages');

  const out = encode(fit);
  assert.deepEqual(diffIndices(out, file), [file.length - 2, file.length - 1],
    'only the stored file CRC bytes differ (recomputed)');
  const refit = parse(out);
  assert.deepEqual(refit.warnings, [], 're-encoded file parses clean');
  pass('file CRC mismatch: warns + still parses; encode corrects only last 2 bytes; re-parse clean');
}

// 4. Truncated trailing message: the file ENDS mid-field (no trailing CRC) while
//    the header declares the full dataSize → parse stops at the partial message
//    (3 warnings) without throwing; encode() emits only the complete messages.
{
  const defA = buildDefinition(0, 20, [[5, 4, 0x06]]);        // 9 bytes: record distance
  const dataA = concat([u8([0]), u32LE(123400)]);            // 5 bytes: 1234 m
  const defB = buildDefinition(1, 21, [[7, 2, 0x04]]);        // 9 bytes: event score
  const dataBFull = concat([u8([1]), u16LE(0x1234)]);        // 3 bytes (full)
  const dataBTrunc = dataBFull.slice(0, 2);                   // header + 1 field byte
  const declared = 9 + 5 + 9 + 3;                             // 26 — the full length

  const h = new Uint8Array(14);
  h[0] = 14; h[1] = 0x20; h[2] = 0x82; h[3] = 0x08;
  setU32LE(h, 4, declared);
  h[8] = 0x2e; h[9] = 0x46; h[10] = 0x49; h[11] = 0x54;
  const dCrc = crc16(h, 0, 12);
  h[12] = dCrc & 0xff; h[13] = (dCrc >>> 8) & 0xff;
  const file = concat([h, defA, dataA, defB, dataBTrunc]);   // 39 bytes, ends mid-field
  assert.equal(file.length, 39, 'fixture size');

  let fit;
  assert.doesNotThrow(() => { fit = parse(file); }, 'no exception escapes parse()');
  assert.equal(fit.warnings.length, 3, 'exactly three warnings');
  assert.ok(fit.warnings.some((w) => /data message at offset 37 \(localType 1\) failed to parse.*stopping walk/.test(w)),
    'truncated message stops the walk (warning at its offset)');
  assert.ok(fit.warnings.some((w) => /dataSize mismatch \(header says 26, file contains 23\)/.test(w)),
    'declared dataSize vs actual bytes');
  assert.ok(fit.warnings.some((w) => /file CRC mismatch/.test(w)),
    'the trailing "CRC" bytes are actually part of the truncated message');
  assert.equal(fit.messages.length, 3, 'only the complete messages are parsed');
  assert.equal(fit.messages[2].kind, 'definition');
  assert.equal(fit.messages[2].localType, 1, 'last complete message is defB');

  // Expected encoding: 14-byte header (dataSize 23, correct dataCrc) + defA +
  // dataA + defB + recomputed file CRC.
  const h2 = new Uint8Array(14);
  h2[0] = 14; h2[1] = 0x20; h2[2] = 0x82; h2[3] = 0x08;
  setU32LE(h2, 4, 23);
  h2[8] = 0x2e; h2[9] = 0x46; h2[10] = 0x49; h2[11] = 0x54;
  const d2 = crc16(h2, 0, 12);
  h2[12] = d2 & 0xff; h2[13] = (d2 >>> 8) & 0xff;
  const body = concat([h2, defA, dataA, defB]);
  const expected = concat([body, u16LE(crc16(body, 0, body.length))]);
  assert.deepEqual(Array.from(encode(fit)), Array.from(expected),
    'encode drops the partial message; header dataSize 23 + recomputed CRCs');
  const refit = parse(expected);
  assert.deepEqual(refit.warnings, [], 're-encoded truncated input parses clean');
  assert.equal(refit.messages.length, 3);
  pass('truncated trailing message: stops at the partial message, 3 warnings, no exception; encode → clean file');
}

// 5. Big-endian file (unedited): definition arch byte 1, u16 BE messageType,
//    BE multi-byte fields; data header byte = 0x00|localType (no arch bits —
//    the bundled sample's convention; endianness comes from the definition).
{
  const def = buildDefinition(0, 20, [[253, 4, 0x06], [3, 1, 0x02], [5, 4, 0x06]], { arch: 1 });
  const data = concat([u8([0]), u32BE(256), u8([90]), u32BE(123400)]);
  const file = buildFitFile12({ messages: [def, data] });

  let fit;
  assert.doesNotThrow(() => { fit = parse(file); }, 'no exception escapes parse()');
  assert.deepEqual(fit.warnings, [], 'no warnings');
  assert.equal(fit.messages[0].architecture, 1, 'definition arch byte 1');
  assert.equal(fit.messages[0].endianness, 'be');
  const m = fit.messages[1];
  const byNum = (n) => m.fields.find((f) => f.def.number === n);
  assert.equal(byNum(253).value, 256, 'timestamp u32 BE');
  assert.equal(byNum(3).value, 90, 'heartRate');
  assert.equal(byNum(5).value, 1234, 'distance 123400/100 (u32 BE)');

  assert.deepEqual(Array.from(encode(fit)), Array.from(file), 'byte-for-byte round-trip');
  pass('big-endian file: BE values decoded, 0 warnings, byte-for-byte round-trip');
}

// 6. Big-endian file (edited): the ONE edited case — a record inside the BE
//    file. setField(distance = 4321 m) → raw 432100 as u32 BE (00 06 97 E4);
//    encode() differs only in that byte range + file CRC; re-parse: 4321/256/90.
{
  const def = buildDefinition(0, 20, [[253, 4, 0x06], [3, 1, 0x02], [5, 4, 0x06]], { arch: 1 });
  const data = concat([u8([0]), u32BE(256), u8([90]), u32BE(123400)]);
  const file = buildFitFile12({ messages: [def, data] });

  const fit = parse(file);
  const msg = fit.messages[1];
  const edited = setField(fit, 1, 5, 4321);
  assert.equal(edited, msg, 'setField returns the message');
  assert.equal(msg.dirty, true, 'record marked dirty');
  assert.ok(!fit.messages[0].dirty, 'definition not dirty (dirty only exists on edited data messages)');
  const distField = msg.fields.find((f) => f.def.number === 5);
  assert.deepEqual(Array.from(distField.rawBytes), [0x00, 0x06, 0x97, 0xe4],
    'distance raw = 432100 as u32 BE (00 06 97 E4)');
  assert.equal(distField.value, 4321);

  const out = encode(fit);
  const distOffset = msg.offset + 1 + 4 + 1; // header(1) + ts(4) + hr(1)
  const expected = new Uint8Array(file);
  expected.set(u32BE(432100), distOffset);
  const crc = crc16(expected, 0, expected.length - 2);
  expected[expected.length - 2] = crc & 0xff;
  expected[expected.length - 1] = (crc >>> 8) & 0xff;
  assert.deepEqual(Array.from(out), Array.from(expected),
    'only the BE record distance range + file CRC differ');

  const refit = parse(out);
  assert.deepEqual(refit.warnings, [], 're-parse clean');
  const m2 = refit.messages[1];
  const byNum = (n) => m2.fields.find((f) => f.def.number === n);
  assert.equal(byNum(5).value, 4321, 'new distance (u32 BE decoded, /100)');
  assert.equal(byNum(253).value, 256, 'timestamp unchanged');
  assert.equal(byNum(3).value, 90, 'heartRate unchanged');
  pass('big-endian edited record: setField → BE raw bytes; encode correct; re-parse 4321/256/90');
}

// 7. Unknown global message type (0xFFFF) containing an unknown base type
//    (0x11, wire byte 0x91): 2 warnings, raw bytes preserved, byte-for-byte.
{
  const def = buildDefinition(0, 0xffff, [[1, 4, 0x91]]); // 0x91 & 0x1f = 0x11 (unknown)
  const data = concat([u8([0]), u8([0xde, 0xad, 0xbe, 0xef])]);
  const file = buildFitFile12({ messages: [def, data] });

  let fit;
  assert.doesNotThrow(() => { fit = parse(file); }, 'no exception escapes parse()');
  assert.equal(fit.warnings.length, 2, 'exactly two warnings');
  assert.ok(fit.warnings.some((w) => /unknown global message type 0xffff \(localType 0\); parsing generically, raw preserved/.test(w)),
    'unknown global message type warned');
  assert.ok(fit.warnings.some((w) => /unknown base type 0x11 on field 1 \(message 0xffff, localType 0\); decoding as raw bytes/.test(w)),
    'unknown base type warned');
  const fld = fit.messages[1].fields[0];
  assert.ok(fld.rawValue instanceof Uint8Array, 'unknown base type decoded as raw bytes');
  assert.deepEqual(Array.from(fld.rawValue), [0xde, 0xad, 0xbe, 0xef], 'raw bytes preserved');
  assert.equal(fld.value, fld.rawValue, 'value === rawValue for raw-only fields');
  assert.equal(fit.messages[0].fields[0].baseType, 0x11);
  assert.equal(fit.messages[0].fields[0].baseTypeRaw, 0x91);

  assert.deepEqual(Array.from(encode(fit)), Array.from(file), 'byte-for-byte round-trip');
  pass('unknown global type + unknown base type: 2 warnings, raw preserved, byte-for-byte round-trip');
}

// 8. Developer-data field: definition with the dev block (header bit 5) and a
//    data message carrying trailing developer bytes → 1 warning, raw preserved.
{
  const def = buildDefinition(0, 20, [[3, 1, 0x02]], { devFields: [[1, 2, 0]] });
  const data = concat([u8([0]), u8([100]), u8([0x11, 0x22])]);
  const file = buildFitFile12({ messages: [def, data] });

  let fit;
  assert.doesNotThrow(() => { fit = parse(file); }, 'no exception escapes parse()');
  assert.equal(fit.warnings.length, 1, 'exactly one warning');
  assert.match(fit.warnings[0], /developer data on message 0x14 \(localType 0\): 1 field\(s\); raw preserved/);
  assert.equal(fit.messages[0].developerFields.length, 1);
  assert.deepEqual(fit.messages[0].developerFields[0], { number: 1, size: 2, index: 0 });
  const m = fit.messages[1];
  assert.equal(m.fields.length, 2, 'regular + developer field');
  assert.equal(m.fields[0].value, 100, 'regular field decoded');
  assert.equal(m.fields[1].isDeveloper, true, 'trailing field is developer data');
  assert.deepEqual(Array.from(m.fields[1].rawBytes), [0x11, 0x22], 'developer bytes preserved raw');

  assert.deepEqual(Array.from(encode(fit)), Array.from(file), 'byte-for-byte round-trip');
  pass('developer data field: 1 warning, dev raw preserved, byte-for-byte round-trip');
}

// 9. 12-bit compressed timestamp + multiple time-from-epoch messages
//    (T23 chain semantics): TFE 5000 first, TFE 4000 second → the record
//    resolves against the LAST message timestamp (the chain base, 4000), not
//    the first-seen (5000). The last TFE here is also the earliest, so the
//    expected 7906 is identical under the old T07 earliest-TFE model.
//    (msg 129 is not in the T04 profile → 1 "unknown global 0x81" warning.)
{
  const defTfe = buildDefinition(0, 129, [[0, 4, 0x06]]); // TFE: local timestamp u32
  const tfe1 = concat([u8([0]), u32LE(5000)]);
  const tfe2 = concat([u8([0]), u32LE(4000)]);
  const defRec = buildDefinition(1, 20, [[253, 2, 0x06]]); // ts field size 2 → 12-bit
  const rec = concat([u8([0x80 | 1]), u8([0x42, 0x0f])]);  // 0x0F42 = 3906 s
  const file = buildFitFile14({ messages: [defTfe, tfe1, tfe2, defRec, rec] });

  let fit;
  assert.doesNotThrow(() => { fit = parse(file); }, 'no exception escapes parse()');
  assert.equal(fit.warnings.length, 1, 'exactly one warning (unknown TFE global type)');
  assert.match(fit.warnings[0], /unknown global message type 0x81 \(localType 0\); parsing generically, raw preserved/);
  assert.equal(fit.messages.length, 5);
  const m = fit.messages[4];
  assert.equal(m.compressedTimestamp, true, 'compressed-timestamp data message');
  const ts = m.fields[0];
  assert.equal(ts.rawValue, 3906, '12-bit relative seconds (0x42 | 0x0F<<8 = 0x0F42)');
  assert.equal(ts.value, 7906, 'resolved against the chain base 4000 (last TFE seen; 5000 would give 8906)');
  assert.equal(fit.messages[1].fields[0].value, 5000, 'first TFE value');
  assert.equal(fit.messages[2].fields[0].value, 4000, 'second TFE value');

  assert.deepEqual(Array.from(encode(fit)), Array.from(file), 'byte-for-byte round-trip');
  pass('12-bit compressed timestamp + multiple TFE: chain base = last TFE (4000), 1 warning, round-trips');
}

// 10. Field with size==0 (variable-length): 1 warning, empty rawBytes, null
//     rawValue/value, 0 payload bytes on the wire; byte-for-byte round-trip.
{
  const def = buildDefinition(0, 20, [[3, 1, 0x02], [8, 0, 0x07]]); // field 8: size 0 string
  const data = concat([u8([0]), u8([100])]);                       // only hr; field 8 → 0 bytes
  const file = buildFitFile12({ messages: [def, data] });

  let fit;
  assert.doesNotThrow(() => { fit = parse(file); }, 'no exception escapes parse()');
  assert.equal(fit.warnings.length, 1, 'exactly one warning');
  assert.match(fit.warnings[0], /field 8 \(localType 0\) has size 0 \(variable-length\); stored as empty raw bytes/);
  const m = fit.messages[1];
  assert.equal(m.fields.length, 2);
  assert.equal(m.fields[0].value, 100, 'regular field decoded');
  assert.equal(m.fields[1].rawBytes.length, 0, 'size-0 field: empty raw bytes');
  assert.equal(m.fields[1].rawValue, null);
  assert.equal(m.fields[1].value, null);
  assert.equal(m.raw.length, 2, 'message payload = header + hr byte only');

  assert.deepEqual(Array.from(encode(fit)), Array.from(file), 'byte-for-byte round-trip');
  pass('size==0 field: 1 warning, empty raw bytes, byte-for-byte round-trip');
}

console.log(`\nt17-edges: all ${checks} checks passed`);