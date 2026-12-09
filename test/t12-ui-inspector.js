/**
 * T12 — Web UI: field inspector + save/download.
 *
 * Verifies the PURE parts of the T12 UI layer (Node-testable, DOM-free):
 *   1. `buildInspectorData(dataMessage) → rows[]` on the bundled sample ride:
 *      the first record message (9 fields, no dev) and the first record
 *      message WITH developer fields (13 rows = 10 regular + 3 dev), in wire
 *      order with exact name / raw hex / decoded value / unit. Without a
 *      fitFile, developer rows show `vendor:0x0000 index 2`.
 *   2. With the fitFile, developer-field units come from fieldDescription
 *      (206): record dev field 2 @ index 2 → "m" (radar_nearest_distance);
 *      deviceInfo dev field 0 @ index 1 → "%" (charge). Vendors stay 0x0000
 *      because the sample's developerDataId (207) messages declare no
 *      developerId field.
 *   3. `buildInspectorData` on a SYNTHETIC file that exercises the remaining
 *      branches: unknown message type + unknown field number → `field 0xNN`;
 *      unknown base type → raw only (value "—"); uint8z invalid sentinel
 *      (0) → "—"; developer field with a resolvable vendor (0x1042) and unit
 *      ("bar") from the file's 207/206 messages.
 *   4. `save(fitFile)`: on the sample the encoded bytes are byte-for-byte
 *      identical to the source (T09 lossless guarantee), the result re-parses
 *      cleanly (4564 messages, checkIntegrity === [], fileCrc 0xcda3,
 *      dataSize 147985), and re-saving is idempotent.
 *   5. `save` error paths: missing/malformed FitFile → TypeError; a dirty
 *      message with no definition → TypeError (post-T14: save() re-encodes
 *      dirty messages via reEncodeDataMessage, whose input validation rejects
 *      the missing definition; the pre-T14 RangeError no longer exists).
 *   6. `editedName`: <source>.fit → <source>-edited.fit (incl. non-.fit and
 *      null/empty fallbacks).
 *   7. `buildInspectorData` error paths (null / no fields array) and
 *      non-mutation of the input message.
 *
 * Convention (EXECUTION.md): stdlib node:assert/strict only, no frameworks,
 * exit non-zero on any failure.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse, checkIntegrity } from '../app/js/parser.js';
import { crc16 } from '../app/js/crc16.js';
import { writeU16, writeU32 } from '../app/js/buffer.js';
import { buildInspectorData, save, editedName } from '../app/js/ui.js';

const SAMPLE_PATH = new URL('../sample-ride.fit', import.meta.url);

// --- tiny byte helpers (same pattern as t09/t11) ---------------------------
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
  const h12 = new Uint8Array(12);
  h12[0] = headerSize;
  h12[1] = protocolVersion;
  writeU16(h12, 2, profileVersion, 'le');
  writeU32(h12, 4, data.length, 'le');
  h12[8] = 0x2e; // '.'
  h12[9] = 0x46; // 'F'
  h12[10] = 0x49; // 'I'
  h12[11] = 0x54; // 'T'
  const header = headerSize === 14 ? concat([h12, u16LE(crc16(h12, 0, 12))]) : h12;
  const fileCrc = crc16(concat([header, data]), 0, header.length + data.length);
  return concat([header, data, u16LE(fileCrc)]);
}

/**
 * Synthetic 12-byte file exercising the remaining inspector branches:
 *   lt 0 → UNKNOWN message 0x0200: uint8 field 0, unknown-base(0x11) field 1
 *        (size 2), uint8z field 2 (invalid sentinel 0), + developer block
 *        (1 dev field: number 0, size 2, index 1).
 *   lt 1 → developerDataId (207): developerId [0x42, 0x10] → vendor 0x1042,
 *        developerDataIndex 1.
 *   lt 2 → fieldDescription (206): developerDataIndex 1, fieldDefinitionNumber
 *        0, units "bar".
 */
function buildFileSyntheticDev() {
  const def0 = Uint8Array.from([
    0x60, // header: definition + dev block (0x40|0x20), localType 0
    0x00, // reserved
    0x00, // architecture LE
    0x00, 0x02, // messageType 0x0200 LE — unknown
    0x03, // numFields
    0x00, 0x01, 0x02, // field 0: num 0, size 1, base 0x02 (uint8)
    0x01, 0x02, 0x11, // field 1: num 1, size 2, base 0x11 (UNKNOWN)
    0x02, 0x01, 0x0a, // field 2: num 2, size 1, base 0x0a (uint8z)
    0x01, // numDevFields
    0x00, 0x02, 0x01, // dev: number 0, size 2, index 1
  ]);
  const def1 = Uint8Array.from([
    0x41, // header: definition, localType 1
    0x00, // reserved
    0x00, // architecture LE
    0xcf, 0x00, // messageType 207 (0x00CF, developerDataId) LE
    0x02, // numFields
    0x00, 0x02, 0x0d, // field 0: num 0, size 2, base 0x0d (byte)
    0x03, 0x01, 0x02, // field 3: num 3, size 1, base 0x02 (uint8)
  ]);
  const def2 = Uint8Array.from([
    0x42, // header: definition, localType 2
    0x00, // reserved
    0x00, // architecture LE
    0xce, 0x00, // messageType 206 (0x00CE, fieldDescription) LE
    0x03, // numFields
    0x00, 0x01, 0x02, // field 0: num 0, size 1, base 0x02 (uint8)
    0x01, 0x01, 0x02, // field 1: num 1, size 1, base 0x02 (uint8)
    0x08, 0x08, 0x07, // field 8: num 8, size 8, base 0x07 (string)
  ]);
  const data207 = Uint8Array.from([
    0x01, // header: data, localType 1
    0x42, 0x10, // developerId → u16 LE vendor 0x1042
    0x01, // developerDataIndex = 1
  ]);
  const data206 = Uint8Array.from([
    0x02, // header: data, localType 2
    0x01, // developerDataIndex = 1
    0x00, // fieldDefinitionNumber = 0
    0x62, 0x61, 0x72, 0x00, 0x00, 0x00, 0x00, 0x00, // units "bar"
  ]);
  const data0 = Uint8Array.from([
    0x00, // header: data, localType 0
    0x07, // field 0 (uint8) = 7
    0xaa, 0xbb, // field 1 (unknown base) raw
    0x00, // field 2 (uint8z) = 0 → invalid sentinel → null
    0x01, 0x02, // developer field data (2 bytes)
  ]);
  return buildFitFile({
    headerSize: 12,
    protocolVersion: 0x20,
    profileVersion: 0x0882,
    messages: [def0, def1, def2, data207, data206, data0],
  });
}

let checks = 0;
function pass(name) {
  checks++;
  console.log(`  ok ${checks} — ${name}`);
}
const firstData = (fit, type) => fit.messages.find((m) => m.kind === 'data' && m.definition && m.definition.messageType === type);
const devRow = (rows) => rows.find((r) => r.name.startsWith('vendor:'));

// =============================================================================
console.log('T12 — field inspector + save/download (pure functions)');

// --- (1) editedName helper --------------------------------------------------
{
  assert.equal(editedName('sample-ride.fit'), 'sample-ride-edited.fit', '.fit → -edited.fit');
  assert.equal(editedName('UPPER.FIT'), 'UPPER-edited.fit', 'case-insensitive .fit suffix');
  assert.equal(editedName('noext'), 'noext-edited.fit', 'non-.fit name gets suffix appended');
  assert.equal(editedName(null), 'file-edited.fit', 'null → file-edited.fit');
  assert.equal(editedName(''), 'file-edited.fit', 'empty → file-edited.fit');
  pass('editedName: <source>.fit → <source>-edited.fit (+ fallbacks)');
}

// --- (2) sample: first record message (no dev) + first WITH dev ----------
{
  const sample = new Uint8Array(readFileSync(SAMPLE_PATH));
  const fit = parse(sample);

  // The sample carries THREE record definitions: the first (9 fields, no dev
  // block), then two with 3 dev fields each (index 2). So the very first
  // record message has no developer rows, and the first dev-carrying record
  // is the 13-field message at offset 991.
  const rec = firstData(fit, 20);
  assert.ok(rec, 'sample: first record data message exists');
  const rows0 = buildInspectorData(rec);
  assert.equal(rows0.length, 9, 'sample record #1: 9 rows (no dev block)');
  assert.ok(!rows0.some((r) => r.name.startsWith('vendor:')), 'sample record #1: no dev rows');
  assert.deepEqual(rows0[0], { name: 'timestamp', raw: '45 6F 4D 54', value: '1164922196', unit: 's' }, 'sample record #1: timestamp row');

  const recDev = fit.messages.find((m) => m.kind === 'data' && m.definition && m.definition.messageType === 20 && m.fields.some((f) => f.isDeveloper));
  assert.equal(recDev.offset, 991, 'sample: first dev-carrying record is @ 991');
  const rows = buildInspectorData(recDev);
  assert.equal(rows.length, 13, 'sample record w/ dev: 13 rows (10 regular + 3 dev)');

  const expected = [
    { name: 'timestamp', raw: '45 6F 4D 55', value: '1164922197', unit: 's' },
    { name: 'temperature', raw: '16', value: '22', unit: 'C' },
    { name: 'positionLat', raw: '1C 8A 4A 91', value: '478825105', unit: 'semicircles' },
    { name: 'positionLong', raw: 'B5 3E AB 5F', value: '-1254184097', unit: 'semicircles' },
    { name: 'grade', raw: '00 00', value: '0', unit: '%' },
    { name: 'heartRate', raw: '45', value: '69', unit: 'bpm' },
    { name: 'power', raw: '00 00', value: '0', unit: 'watts' },
    { name: 'altitude', raw: '27 69', value: '1517.8', unit: 'm' },
    { name: 'speed', raw: '0B AF', value: '2.991', unit: 'm/s' },
    { name: 'distance', raw: '00 00 02 79', value: '6.33', unit: 'm' },
    { name: 'vendor:0x0000 index 2', raw: '00', value: '—', unit: '' },
    { name: 'vendor:0x0000 index 2', raw: '00', value: '—', unit: '' },
    { name: 'vendor:0x0000 index 2', raw: '00 00', value: '—', unit: '' },
  ];
  assert.deepEqual(rows, expected, 'sample record w/ dev: exact rows (wire order, dev last)');
  pass('sample records: no-dev message 9 rows; dev-carrying message 13 rows, exact name/raw/value/unit');
}

// --- (3) sample: with fitFile, dev units from fieldDescription (206) --------
{
  const sample = new Uint8Array(readFileSync(SAMPLE_PATH));
  const fit = parse(sample);

  const rec = fit.messages.find((m) => m.kind === 'data' && m.definition && m.definition.messageType === 20 && m.fields.some((f) => f.isDeveloper));
  const rows = buildInspectorData(rec, fit);
  const recDev = rows.filter((r) => r.name.startsWith('vendor:'));
  assert.equal(recDev.length, 3, 'record: 3 dev rows');
  // Sample 206 fieldDescriptions, index 2: field 0 radar_threat_level (""),
  // field 1 radar_vehicle_count (""), field 2 radar_nearest_distance ("m").
  assert.equal(recDev[0].name, 'vendor:0x0000 index 2', 'record dev 0: vendor 0x0000 (207 declares no developerId)');
  assert.equal(recDev[0].unit, '', 'record dev 0: unit "" (radar_threat_level)');
  assert.equal(recDev[1].unit, '', 'record dev 1: unit "" (radar_vehicle_count)');
  assert.equal(recDev[2].unit, 'm', 'record dev 2: unit "m" (radar_nearest_distance)');
  assert.equal(recDev[2].value, '—', 'record dev 2: raw only');

  const devInfo = fit.messages.find((m) => m.kind === 'data' && m.definition && m.definition.messageType === 23 && m.fields.some((f) => f.isDeveloper));
  assert.equal(devInfo.offset, 10871, 'sample: first dev-carrying deviceInfo is @ 10871');
  const infoRows = buildInspectorData(devInfo, fit);
  const infoDev = infoRows.filter((r) => r.name.startsWith('vendor:'));
  assert.equal(infoDev.length, 1, 'deviceInfo: 1 dev row');
  assert.equal(infoDev[0].name, 'vendor:0x0000 index 1', 'deviceInfo dev: vendor 0x0000 index 1');
  assert.equal(infoDev[0].unit, '%', 'deviceInfo dev: unit "%" (206 index 1, field 0 = charge)');
  pass('sample + fitFile: dev units resolved from fieldDescription (206); vendors 0x0000 (undeclared)');
}

// --- (4) synthetic file: unknown type/base, uint8z invalid, dev vendor+unit --
{
  const file = buildFileSyntheticDev();
  const fit = parse(file);
  assert.equal(fit.messages.length, 6, 'synthetic: 6 messages (3 defs + 3 data)');
  assert.ok(fit.warnings.some((w) => /unknown global message type 0x200/.test(w)), 'synthetic: unknown type warned');
  assert.ok(fit.warnings.some((w) => /unknown base type 0x11 on field 1/.test(w)), 'synthetic: unknown base warned');
  assert.ok(fit.warnings.some((w) => /developer data on message 0x200/.test(w)), 'synthetic: dev data warned');

  const msg = firstData(fit, 0x0200);
  assert.ok(msg, 'synthetic: data message for 0x0200 exists');

  const withFile = buildInspectorData(msg, fit);
  assert.deepEqual(withFile, [
    { name: 'field 0x00', raw: '07', value: '7', unit: '' }, // unknown type → `field 0xNN`
    { name: 'field 0x01', raw: 'AA BB', value: '—', unit: '' }, // unknown base → raw only
    { name: 'field 0x02', raw: '00', value: '—', unit: '' }, // uint8z 0 = invalid sentinel
    { name: 'vendor:0x1042 index 1', raw: '01 02', value: '—', unit: 'bar' }, // dev: vendor + 206 unit
  ], 'synthetic: exact rows (unknown field names, unknown base, invalid sentinel, dev vendor+unit)');

  const withoutFile = buildInspectorData(msg);
  assert.equal(withoutFile[3].name, 'vendor:0x0000 index 1', 'synthetic no fitFile: vendor falls back to 0x0000');
  assert.equal(withoutFile[3].unit, '', 'synthetic no fitFile: dev unit falls back to ""');
  pass('synthetic: field 0xNN, unknown-base raw-only, uint8z invalid, vendor:0x1042 index 1 + unit "bar"');
}

// --- (5) save on the sample: byte-identical + re-parses cleanly ------------
{
  const sample = new Uint8Array(readFileSync(SAMPLE_PATH));
  const fit = parse(sample);
  const saved = save(fit);
  assert.equal(saved.length, sample.length, 'save: same length as source');
  assert.deepEqual(Array.from(saved), Array.from(sample), 'save: byte-for-byte identical to the unedited source');

  // The "downloaded file" re-parses cleanly:
  const fit2 = parse(saved);
  assert.equal(fit2.messages.length, 4564, 're-parse: 4564 messages (4538 data + 26 defs)');
  assert.equal(fit2.header.size, 14, 're-parse: 14-byte header');
  assert.equal(fit2.header.dataSize, 147985, 're-parse: dataSize 147985');
  assert.equal(fit2.fileCrc, 0xcda3, 're-parse: fileCrc 0xcda3');
  assert.deepEqual(checkIntegrity({ raw: saved, header: fit2.header, fileCrc: fit2.fileCrc }), [], 're-parse: checkIntegrity clean (no warnings)');

  // Idempotent: saving the re-parsed file yields the same bytes.
  assert.deepEqual(Array.from(save(fit2)), Array.from(sample), 'save is idempotent on the re-parsed file');
  pass('save: byte-identical output, re-parse clean (4564 msgs, checkIntegrity []), idempotent');
}

// --- (6) save error paths ----------------------------------------------------
{
  assert.throws(() => save(undefined), TypeError, 'save(undefined) → TypeError');
  assert.throws(() => save(null), TypeError, 'save(null) → TypeError');
  assert.throws(() => save({}), TypeError, 'save({}) — no header — → TypeError');

  // Post-T14: dirty messages are NO LONGER refused — save() re-encodes them
  // via reEncodeDataMessage. This synthetic dirty message has no definition,
  // so the re-encoder's input validation throws TypeError (the pre-T14
  // RangeError naming T14 no longer exists).
  const dirtyFit = {
    raw: new Uint8Array(0),
    header: { size: 12, dataCrc: null, protocolVersion: 0x20, profileVersion: 0x0882, dataSize: 3 },
    messages: [{ kind: 'data', raw: new Uint8Array([1, 2, 3]), dirty: true }],
    fileCrc: 0,
    warnings: [],
  };
  assert.throws(() => save(dirtyFit), TypeError, 'save(dirty message without definition) → TypeError (re-encoder input validation, post-T14)');
  assert.throws(() => save(dirtyFit), /reEncodeDataMessage/, 'error message names the re-encoder');
  pass('save error paths: malformed → TypeError; definition-less dirty message → TypeError (re-encoder validation; T14 now re-encodes dirty messages)');
}

// --- (7) buildInspectorData error paths + non-mutation ------------------------
{
  assert.throws(() => buildInspectorData(null), TypeError, 'buildInspectorData(null) → TypeError');
  assert.throws(() => buildInspectorData(undefined), TypeError, 'buildInspectorData(undefined) → TypeError');
  assert.throws(() => buildInspectorData({}), TypeError, 'buildInspectorData({}) — no fields — → TypeError');
  assert.throws(() => buildInspectorData({ fields: 'nope' }), TypeError, 'buildInspectorData(fields not array) → TypeError');

  const sample = new Uint8Array(readFileSync(SAMPLE_PATH));
  const fit = parse(sample);
  const rec = fit.messages.find((m) => m.kind === 'data' && m.definition && m.definition.messageType === 20 && m.fields.some((f) => f.isDeveloper));
  const snapshot = JSON.stringify(rec.fields.map((f) => ({
    n: f.def.number,
    i: f.def && f.def.index,
    r: Array.from(f.rawBytes),
    v: f.value,
    d: f.isDeveloper,
  })));
  buildInspectorData(rec);
  buildInspectorData(rec, fit);
  const after = JSON.stringify(rec.fields.map((f) => ({
    n: f.def.number,
    i: f.def && f.def.index,
    r: Array.from(f.rawBytes),
    v: f.value,
    d: f.isDeveloper,
  })));
  assert.equal(after, snapshot, 'buildInspectorData does not mutate the data message');
  pass('error paths throw TypeError; input message not mutated');
}

console.log(`\nT12: ${checks} checks passed.`);