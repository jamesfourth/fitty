/**
 * T09 — Encoder: lossless round-trip (no edits).
 *
 * Verifies `encode(parse(bytes)) === bytes` byte-for-byte for:
 *   1. the bundled sample ride (sample-ride.fit),
 *   2. a synthetic 12-byte-header file (no header dataCrc),
 *   3. a synthetic 14-byte-header file containing an UNKNOWN global message
 *      type AND a developer-data field.
 *
 * Plus: the lossless invariant (Σ msg.raw === header.dataSize), a clean
 * checkIntegrity on the re-encoded output, input non-mutation, and the
 * error paths (bad headerSize, dirty message).
 *
 * Convention (EXECUTION.md): stdlib node:assert/strict only, no frameworks,
 * exit non-zero on any failure.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse, checkIntegrity } from '../app/js/parser.js';
import { encode } from '../app/js/encoder.js';
import { crc16 } from '../app/js/crc16.js';
import { writeU16, writeU32 } from '../app/js/buffer.js';

const SAMPLE_PATH = new URL('../sample-ride.fit', import.meta.url);

// --- tiny byte helpers -----------------------------------------------------
function u16LE(v) {
  return new Uint8Array([v & 0xff, (v >> 8) & 0xff]);
}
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

/**
 * Build a well-formed FIT file with CORRECT CRCs from a header config and an
 * array of already-encoded message byte sequences (in file order). Because the
 * dataCrc (14-byte) and file CRC are computed over the actual bytes, the file
 * is well-formed and `encode(parse(file)) === file` byte-for-byte.
 */
function buildFitFile({ headerSize, protocolVersion, profileVersion, messages }) {
  const data = concat(messages);
  const dataSize = data.length;
  const h12 = new Uint8Array(12);
  h12[0] = headerSize;
  h12[1] = protocolVersion;
  writeU16(h12, 2, profileVersion, 'le');
  writeU32(h12, 4, dataSize, 'le');
  h12[8] = 0x2e; // '.'
  h12[9] = 0x46; // 'F'
  h12[10] = 0x49; // 'I'
  h12[11] = 0x54; // 'T'
  const header = headerSize === 14 ? concat([h12, u16LE(crc16(h12, 0, 12))]) : h12;
  const fileCrc = crc16(concat([header, data]), 0, header.length + data.length);
  return concat([header, data, u16LE(fileCrc)]);
}

/**
 * Synthetic 12-byte file: a known `file_id` (type 0) message, 3 fields, no dev
 * block. 12-byte header (no dataCrc).
 */
function buildFile12() {
  const def = Uint8Array.from([
    0x40, // header: definition, localType 0
    0x00, // reserved
    0x00, // architecture LE
    0x00, 0x00, // messageType 0 (file_id) LE
    0x03, // numFields
    0x00, 0x01, 0x02, // field 0: num 0, size 1, base 0x02 (uint8)
    0x01, 0x01, 0x02, // field 1: num 1, size 1, base 0x02 (uint8)
    0x02, 0x02, 0x04, // field 2: num 2, size 2, base 0x04 (uint16)
  ]);
  const data = Uint8Array.from([
    0x00, // header: data, localType 0
    0x04, // field 0 = 4
    0x00, // field 1 = 0
    0x02, 0x01, // field 2 = 0x0102 (258) LE
  ]);
  return buildFitFile({ headerSize: 12, protocolVersion: 0x20, profileVersion: 0x0882, messages: [def, data] });
}

/**
 * Synthetic 14-byte file: an UNKNOWN global message type (0x01FF) with 2
 * regular fields AND one developer-data field. 14-byte header (real dataCrc).
 */
function buildFile14UnknownDev() {
  const def = Uint8Array.from([
    0x60, // header: definition (0x40) + dev block (0x20), localType 0
    0x00, // reserved
    0x00, // architecture LE
    0xff, 0x01, // messageType 0x01FF (511) LE — unknown
    0x02, // numFields
    0x00, 0x01, 0x02, // field 0: num 0, size 1, base 0x02 (uint8)
    0x01, 0x04, 0x08, // field 1: num 1, size 4, base 0x08 (float32)
    0x01, // numDevFields
    0x00, 0x02, 0x00, // dev field 0: num 0, size 2, index 0
  ]);
  const f = new DataView(new ArrayBuffer(4));
  f.setFloat32(0, 1.0, true); // 1.0f LE
  const data = Uint8Array.from([
    0x00, // header: data, localType 0
    0x07, // field 0 = 7
    f.getUint8(0), f.getUint8(1), f.getUint8(2), f.getUint8(3), // field 1 = 1.0f
    0xab, 0xcd, // dev field 0 (2 bytes)
  ]);
  return buildFitFile({ headerSize: 14, protocolVersion: 0x20, profileVersion: 0x0882, messages: [def, data] });
}

// --- helpers for assertions --------------------------------------------------
function bytesEqual(a, b, label) {
  assert.equal(b.length, a.length, `${label}: output length ${b.length} !== input length ${a.length}`);
  for (let i = 0; i < a.length; i++) {
    assert.equal(b[i], a[i], `${label}: byte mismatch at offset ${i} (in 0x${a[i].toString(16)} vs out 0x${b[i].toString(16)})`);
  }
}
function sumRaw(fit) {
  let s = 0;
  for (const m of fit.messages) s += m.raw.length;
  return s;
}

let checks = 0;
function pass(name) {
  checks++;
  console.log(`  ok ${checks} — ${name}`);
}

// =============================================================================
console.log('T09 — lossless round-trip');

// --- (1) the bundled sample ride -------------------------------------------
{
  const sample = new Uint8Array(readFileSync(SAMPLE_PATH));
  const fit = parse(sample);
  const out = encode(fit);
  bytesEqual(sample, out, 'sample');
  // lossless invariant: Σ msg.raw === header.dataSize, and the rebuild
  // reproduced the stored dataCrc (14-byte header) and file CRC.
  assert.equal(sumRaw(fit), fit.header.dataSize, 'sample: Σ msg.raw === header.dataSize');
  assert.equal(fit.header.size, 14, 'sample: 14-byte header');
  assert.equal(fit.header.dataCrc, 0x41fe, 'sample: stored dataCrc 0x41fe');
  // the re-encoded output is internally consistent (0 integrity warnings).
  assert.deepEqual(checkIntegrity({ raw: out, header: fit.header }), [], 'sample: checkIntegrity clean on output');
  pass('sample: encode(parse(sample)) === sample byte-for-byte');
}

// --- (2) synthetic 12-byte file (no header dataCrc) -------------------------
{
  const file = buildFile12();
  const fit = parse(file);
  assert.equal(fit.header.size, 12, '12-byte: header.size');
  assert.equal(fit.header.dataCrc, null, '12-byte: dataCrc is null');
  assert.equal(fit.messages.length, 2, '12-byte: 2 messages (def + data)');
  assert.equal(sumRaw(fit), fit.header.dataSize, '12-byte: Σ msg.raw === header.dataSize');
  assert.deepEqual(fit.warnings, [], '12-byte: no warnings (known type, no dev)');
  const out = encode(fit);
  bytesEqual(file, out, '12-byte');
  assert.deepEqual(checkIntegrity({ raw: out, header: fit.header }), [], '12-byte: checkIntegrity clean on output');
  pass('12-byte synthetic: encode(parse(file)) === file byte-for-byte');
}

// --- (3) synthetic 14-byte file with unknown message type + dev field -------
{
  const file = buildFile14UnknownDev();
  const fit = parse(file);
  assert.equal(fit.header.size, 14, '14-byte: header.size');
  assert.equal(fit.messages.length, 2, '14-byte: 2 messages (def + data)');
  assert.equal(sumRaw(fit), fit.header.dataSize, '14-byte: Σ msg.raw === header.dataSize');
  // permissive warnings: unknown global message type AND developer data.
  assert.ok(fit.warnings.some((w) => /unknown global message type/i.test(w)), '14-byte: unknown message type warning');
  assert.ok(fit.warnings.some((w) => /developer data/i.test(w)), '14-byte: developer data warning');
  // the unknown definition carries one developer field.
  const def = fit.messages[0];
  assert.equal(def.messageType, 0x01ff, '14-byte: unknown global type 0x01ff');
  assert.equal(def.developerFields.length, 1, '14-byte: 1 developer field');
  const out = encode(fit);
  bytesEqual(file, out, '14-byte unknown+dev');
  assert.deepEqual(checkIntegrity({ raw: out, header: fit.header }), [], '14-byte: checkIntegrity clean on output');
  pass('14-byte synthetic (unknown type + dev): encode(parse(file)) === file byte-for-byte');
}

// --- (4) input non-mutation -----------------------------------------------
{
  const file = buildFile12();
  const fit = parse(file);
  const beforeHeader = JSON.stringify(fit.header);
  const beforeMsgCount = fit.messages.length;
  const beforeRawLen = fit.messages.map((m) => m.raw.length).join(',');
  encode(fit);
  assert.equal(JSON.stringify(fit.header), beforeHeader, 'non-mutation: header unchanged');
  assert.equal(fit.messages.length, beforeMsgCount, 'non-mutation: message count unchanged');
  assert.equal(fit.messages.map((m) => m.raw.length).join(','), beforeRawLen, 'non-mutation: raw lengths unchanged');
  pass('encode does not mutate the input FitFile');
}

// --- (5) error paths -------------------------------------------------------
{
  assert.throws(() => encode(undefined), TypeError, 'encode(undefined) throws TypeError');
  assert.throws(() => encode({ header: { size: 13, protocolVersion: 0, profileVersion: 0 }, messages: [] }), RangeError, 'bad headerSize 13 throws RangeError');
  assert.throws(() => encode({ header: { size: 12, protocolVersion: 0, profileVersion: 0 }, messages: [{ dirty: true, raw: new Uint8Array(2) }] }), RangeError, 'dirty message throws RangeError (T14)');
  assert.throws(() => encode({ header: { size: 12, protocolVersion: 0, profileVersion: 0 }, messages: [{ raw: null }] }), TypeError, 'missing raw throws TypeError');
  pass('error paths: bad input / dirty message / missing raw all throw');
}

console.log(`\nT09: ${checks} checks passed.`);