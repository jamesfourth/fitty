/**
 * T11 — Web UI: file load + message table.
 *
 * Verifies the PURE parts of the UI layer (Node-testable, DOM-free):
 *   1. `buildRows(fitFile) → rows[]` on the bundled sample ride:
 *      - one row per global message type, in order of first appearance;
 *      - exact names, counts, and first/last timestamp (epoch seconds) per type;
 *      - Σ counts === number of data messages (4538);
 *      - rows are plain JSON-able data (no DOM references) and the input
 *        FitFile is not mutated.
 *   2. `buildRows` on a synthetic file with an UNKNOWN global message type:
 *      the row name is `0x01FF (unknown)`.
 *   3. `buildRows` on a synthetic file of a KNOWN type (record, 20) with a
 *      uint32 timestamp (253) field: first/last come from the timestamp values.
 *   4. `loadFile` with a File-like object (File → ArrayBuffer → Uint8Array →
 *      parse) returns a FitFile; invalid inputs reject with TypeError.
 *   5. `buildRows` error paths: missing messages array throws TypeError; an
 *      empty messages array yields an empty row list.
 *
 * The module import itself is the "no console errors" proxy for Node: ui.js
 * must load with no DOM access at top level (only init() touches the DOM).
 *
 * Convention (EXECUTION.md): stdlib node:assert/strict only, no frameworks,
 * exit non-zero on any failure.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from '../app/js/parser.js';
import { crc16 } from '../app/js/crc16.js';
import { writeU16, writeU32 } from '../app/js/buffer.js';
import {
  buildRows,
  loadFile,
  getSelection,
  getFitFile,
  buildInspectorData,
  save,
} from '../app/js/ui.js';

const SAMPLE_PATH = new URL('../sample-ride.fit', import.meta.url);

// --- tiny byte helpers (same pattern as t09) --------------------------------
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
 * array of already-encoded message byte sequences (in file order).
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
 * Synthetic 12-byte file: ONE message of UNKNOWN global type 0x01FF with a
 * single uint8 field (no timestamp).
 */
function buildFileUnknownType() {
  const def = Uint8Array.from([
    0x40, // header: definition, localType 0
    0x00, // reserved
    0x00, // architecture LE
    0xff, 0x01, // messageType 0x01FF (511) LE — unknown
    0x01, // numFields
    0x00, 0x01, 0x02, // field 0: num 0, size 1, base 0x02 (uint8)
  ]);
  const data = Uint8Array.from([
    0x00, // header: data, localType 0
    0x05, // field 0 = 5
  ]);
  return buildFitFile({ headerSize: 12, protocolVersion: 0x20, profileVersion: 0x0882, messages: [def, data] });
}

/**
 * Synthetic 12-byte file: a KNOWN `record` (type 20) definition carrying a
 * uint32 timestamp (253) plus one uint8 field, and TWO data messages with
 * timestamps 1000 and 2000 (epoch seconds).
 */
function buildFileRecordWithTs() {
  const def = Uint8Array.from([
    0x40, // header: definition, localType 0
    0x00, // reserved
    0x00, // architecture LE
    0x14, 0x00, // messageType 20 (0x0014 = record) LE
    0x02, // numFields
    0xfd, 0x04, 0x06, // field 0: num 253 (0xFD), size 4, base 0x06 (uint32)
    0x01, 0x01, 0x02, // field 1: num 1, size 1, base 0x02 (uint8)
  ]);
  const data1 = Uint8Array.from([
    0x00, // header: data, localType 0
    0xe8, 0x03, 0x00, 0x00, // timestamp = 1000 LE
    0x05, // field 1 = 5
  ]);
  const data2 = Uint8Array.from([
    0x00, // header: data, localType 0
    0xd0, 0x07, 0x00, 0x00, // timestamp = 2000 LE
    0x06, // field 1 = 6
  ]);
  return buildFitFile({ headerSize: 12, protocolVersion: 0x20, profileVersion: 0x0882, messages: [def, data1, data2] });
}

/** File-like object for loadFile: async arrayBuffer() over the given bytes. */
function fakeFile(name, bytes) {
  return { name, arrayBuffer: async () => bytes.slice().buffer };
}

let checks = 0;
function pass(name) {
  checks++;
  console.log(`  ok ${checks} — ${name}`);
}

// =============================================================================
console.log('T11 — file load + message table (pure functions)');

// --- (1) module import + exports (Node, no DOM at top level) ---------------
{
  assert.equal(typeof buildRows, 'function', 'buildRows is exported');
  assert.equal(typeof loadFile, 'function', 'loadFile is exported');
  assert.equal(typeof getSelection, 'function', 'getSelection is exported (T12 handoff)');
  assert.equal(typeof getFitFile, 'function', 'getFitFile is exported (T12 handoff)');
  assert.equal(getSelection(), null, 'initial selection is null');
  assert.equal(getFitFile(), null, 'initial FitFile is null');
  // T12 (2026-12-02): buildInspectorData/save are implemented — bad input
  // now yields TypeError (buildInspectorData: no fields array; save: no header).
  assert.throws(() => buildInspectorData({}), TypeError, 'buildInspectorData({}) throws TypeError (no fields)');
  assert.throws(() => save({}), TypeError, 'save({}) throws TypeError (no header)');
  pass('module imports in Node without DOM; exports + T12 stubs intact');
}

// --- (2) buildRows on the bundled sample ride -------------------------------
{
  const sample = new Uint8Array(readFileSync(SAMPLE_PATH));
  const fit = parse(sample);
  const snapshot = JSON.stringify({ header: fit.header, warnings: fit.warnings, n: fit.messages.length });

  const rows = buildRows(fit);
  assert.equal(rows.length, 10, 'sample: 10 message types');

  // Order of first appearance in the file (probe-verified ground truth).
  assert.deepEqual(
    rows.map((r) => r.type),
    [0, 207, 206, 12, 23, 21, 20, 19, 18, 34],
    'sample: rows in first-appearance order',
  );

  // Σ counts === number of data messages.
  assert.equal(rows.reduce((s, r) => s + r.count, 0), 4538, 'sample: Σ counts = 4538 data messages');
  assert.equal(fit.messages.filter((m) => m.kind === 'data').length, 4538, 'sample: 4538 data messages in FitFile');

  const byType = (t) => rows.find((r) => r.type === t);
  const expect = (type, name, count, first, last) => {
    const r = byType(type);
    assert.ok(r, `sample: row for type ${type} exists`);
    assert.equal(r.name, name, `sample: type ${type} name`);
    assert.equal(r.count, count, `sample: type ${type} count`);
    assert.equal(r.first, first, `sample: type ${type} first`);
    assert.equal(r.last, last, `sample: type ${type} last`);
  };
  // Ground truth (probed from the sample, 2026-12-02):
  expect(0, 'fileId', 1, null, null);
  expect(207, 'developerDataId', 2, null, null);
  expect(206, 'fieldDescription', 19, null, null);
  expect(12, 'sport', 1, null, null);
  expect(23, 'deviceInfo', 15, 1164922196, 1164926732);
  expect(21, 'event', 98, 1164922196, 1164926728);
  expect(20, 'record', 4398, 1164922196, 1164926728);
  expect(19, 'lap', 2, 1164926238, 1164926732);
  expect(18, 'session', 1, 1164926732, 1164926732);
  expect(34, 'activity', 1, 1164926732, 1164926732);

  // Rows are pure JSON-able data (no DOM nodes, no functions, no Uint8Arrays
  // in the row objects).
  assert.deepEqual(JSON.parse(JSON.stringify(rows)), rows, 'sample: rows are plain JSON-able data');

  // buildRows must not mutate the FitFile.
  assert.equal(JSON.stringify({ header: fit.header, warnings: fit.warnings, n: fit.messages.length }), snapshot, 'sample: buildRows does not mutate the FitFile');
  pass('sample: 10 rows, exact names/counts/first+last timestamps, pure + non-mutating');
}

// --- (3) buildRows on an unknown message type -------------------------------
{
  const file = buildFileUnknownType();
  const fit = parse(file);
  assert.ok(fit.warnings.some((w) => /unknown global message type/i.test(w)), 'unknown: parser warned');
  const rows = buildRows(fit);
  assert.equal(rows.length, 1, 'unknown: 1 row');
  assert.equal(rows[0].type, 0x01ff, 'unknown: type 0x01ff');
  assert.equal(rows[0].name, '0x01FF (unknown)', 'unknown: name is 0x%04X (unknown)');
  assert.equal(rows[0].count, 1, 'unknown: 1 data message');
  assert.equal(rows[0].first, null, 'unknown: no timestamp');
  assert.equal(rows[0].last, null, 'unknown: no timestamp');
  pass('unknown type 0x01FF → "0x01FF (unknown)", count 1, null timestamps');
}

// --- (4) buildRows on a known type with a uint32 timestamp -----------------
{
  const file = buildFileRecordWithTs();
  const fit = parse(file);
  assert.deepEqual(fit.warnings, [], 'record-ts: no warnings (known type, no dev)');
  const rows = buildRows(fit);
  assert.equal(rows.length, 1, 'record-ts: 1 row');
  assert.equal(rows[0].type, 20, 'record-ts: type 20');
  assert.equal(rows[0].name, 'record', 'record-ts: profile name');
  assert.equal(rows[0].count, 2, 'record-ts: 2 data messages');
  assert.equal(rows[0].first, 1000, 'record-ts: first = 1000');
  assert.equal(rows[0].last, 2000, 'record-ts: last = 2000');
  pass('record with uint32 timestamp: count 2, first 1000, last 2000');
}

// --- (5) loadFile (File → ArrayBuffer → Uint8Array → parse) ----------------
{
  const sample = new Uint8Array(readFileSync(SAMPLE_PATH));
  const fit = await loadFile(fakeFile('sample-ride.fit', sample));
  assert.equal(fit.messages.length, 4564, 'loadFile: 4564 messages (4538 data + 26 defs)');
  assert.equal(fit.header.size, 14, 'loadFile: 14-byte header');
  assert.equal(fit.header.dataSize, 147985, 'loadFile: dataSize 147985');
  assert.equal(fit.fileCrc, 0xcda3, 'loadFile: fileCrc 0xcda3');
  assert.deepEqual(buildRows(fit).map((r) => r.type), [0, 207, 206, 12, 23, 21, 20, 19, 18, 34], 'loadFile: buildRows works on the loaded file');

  // Invalid inputs → TypeError (surfaced as a message by the UI, not a crash).
  await assert.rejects(() => loadFile(null), TypeError, 'loadFile(null) rejects TypeError');
  await assert.rejects(() => loadFile(undefined), TypeError, 'loadFile(undefined) rejects TypeError');
  await assert.rejects(() => loadFile({ name: 'x.fit' }), TypeError, 'loadFile(no arrayBuffer) rejects TypeError');
  const failing = { name: 'bad.fit', arrayBuffer: async () => { throw new Error('disk error'); } };
  await assert.rejects(() => loadFile(failing), /disk error/, 'loadFile propagates arrayBuffer failure');
  pass('loadFile: sample → FitFile (4564 msgs); null/missing/arrayBuffer-fail → clean errors');
}

// --- (6) buildRows error paths ----------------------------------------------
{
  assert.throws(() => buildRows(undefined), TypeError, 'buildRows(undefined) throws TypeError');
  assert.throws(() => buildRows(null), TypeError, 'buildRows(null) throws TypeError');
  assert.throws(() => buildRows({}), TypeError, 'buildRows({}) — no messages — throws TypeError');
  assert.throws(() => buildRows({ messages: 'nope' }), TypeError, 'buildRows(messages not array) throws TypeError');
  assert.deepEqual(buildRows({ messages: [] }), [], 'buildRows(empty messages) → []');
  pass('error paths: bad inputs throw TypeError; empty file → empty rows');
}

console.log(`\nT11: ${checks} checks passed.`);