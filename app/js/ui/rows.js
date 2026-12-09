/**
 * T43 (REFACTOR.md §8.5 Phase B) — pure row-builder leaf, extracted UNCHANGED
 * from ui.js (D1; comments travel): buildRows / recordMsgsWithTs /
 * regionRecordMsgs plus the messageName(type) wrapper. Facade import per §9
 * (../profile.js); sibling import ./format.js for hex4. Re-exported through
 * the ui.js facade, which keeps the frozen §6 surface unchanged (D3).
 */

import { getMessageName } from '../profile.js';
import { hex4 } from './format.js';


// --- pure row builder (Node-testable, DOM-free) ------------------------------

/**
 * Display name for a global message type: the profile name, or
 * `0x%04X (unknown)` when the type is not covered by profile.js.
 * @param {number} type
 * @returns {string}
 */
export function messageName(type) {
  const name = getMessageName(type);
  return name != null ? name : `0x${hex4(type)} (unknown)`;
}

/**
 * Pure row builder for the message table (T11). No DOM.
 *
 * One row per global message type present in the file, in order of FIRST
 * APPEARANCE (file order):
 *   { type, name, count, first, last }
 *   - type   : the u16 global message type.
 *   - name   : profile name, or `0x%04X (unknown)` for uncovered types.
 *   - count  : number of DATA messages of this type (0 when only a
 *              definition is present).
 *   - first  : the first finite timestamp (global field 253, non-developer,
 *              file order) among the type's data messages, in epoch seconds —
 *              null when no data message carries one (e.g. file_id has no
 *              timestamp field, or a compressed-timestamp value is
 *              unresolvable because no timestamp precedes it).
 *   - last   : the last such timestamp (file order), or null.
 *
 * Timestamps: a compressed-timestamp message's 253 field holds the absolute
 * epoch seconds when the parser resolved it against the previous-message
 * chain (T23; a time-from-epoch message seeds the chain); a plain uint32
 * timestamp decodes directly (scale 1, offset 0). Any non-finite `value`
 * (null / undefined) is treated as "no timestamp for that message".
 *
 * Does not mutate the input FitFile.
 *
 * @param {object} fitFile a parsed FitFile ({ messages: [...] , ... }).
 * @returns {object[]} rows, in order of first appearance of each type.
 * @throws {TypeError} when `fitFile` is not an object with a messages array.
 */
export function buildRows(fitFile) {
  if (!fitFile || typeof fitFile !== 'object' || !Array.isArray(fitFile.messages)) {
    throw new TypeError('buildRows: a FitFile (object with a messages[] array) is required');
  }
  const rows = [];
  const byType = new Map();

  for (const msg of fitFile.messages) {
    if (!msg || (msg.kind !== 'definition' && msg.kind !== 'data')) continue;

    const type = msg.kind === 'data'
      ? (msg.definition && msg.definition.messageType)
      : msg.messageType;
    if (typeof type !== 'number' || !Number.isInteger(type)) continue;

    let row = byType.get(type);
    if (!row) {
      row = { type, name: messageName(type), count: 0, first: null, last: null };
      byType.set(type, row);
      rows.push(row); // order of first appearance
    }

    if (msg.kind !== 'data') continue;
    row.count += 1;

    // Global field 253 (timestamp), non-developer. FieldData = { index, def,
    // rawBytes, rawValue, value } — the field's global number is `f.def.number`.
    const tsField = Array.isArray(msg.fields)
      ? msg.fields.find((f) => f && f.def && f.def.number === 253 && !f.isDeveloper) || null
      : null;
    if (tsField && typeof tsField.value === 'number' && Number.isFinite(tsField.value)) {
      if (row.first === null) row.first = tsField.value;
      row.last = tsField.value;
    }
  }

  return rows;
}

// --- T23 Save-merge resolution (pure, Node-testable) -------------------------

/**
 * T23 — the record (20) data messages with a finite decoded timestamp (field
 * 253), in file order: the exact filter buildProfileData applies to its
 * points, so T21/T22 region point indices map back to record messages 1:1.
 * @param {object} fitFile a parsed FitFile ({ messages: [...] })
 * @returns {object[]} record data messages with a finite timestamp, file order
 * @throws {TypeError} when fitFile is not an object with a messages array
 */
export function recordMsgsWithTs(fitFile) {
  if (!fitFile || typeof fitFile !== 'object' || !Array.isArray(fitFile.messages)) {
    throw new TypeError('recordMsgsWithTs: a FitFile (object with a messages[] array) is required');
  }
  const out = [];
  for (const m of fitFile.messages) {
    if (!m || m.kind !== 'data' || !m.definition || m.definition.messageType !== 20) continue;
    const f = Array.isArray(m.fields)
      ? m.fields.find((x) => x && x.def && x.def.number === 253 && !x.isDeveloper)
      : null;
    if (f && typeof f.value === 'number' && Number.isFinite(f.value)) out.push(m);
  }
  return out;
}

/**
 * T23 — the run's record messages via the T21 region point indices (the
 * Save-merge resolution): the union of the run's regions' inclusive point
 * ranges mapped back to record messages, the boundary record shared between
 * adjacent regions deduplicated by reference, file order preserved — the same
 * record span the merged view aggregates.
 * @param {object} fitFile a parsed FitFile
 * @param {object} run a lapRuns() run ({ regions })
 * @returns {object[]} record data messages (file order)
 * @throws {TypeError} when fitFile is malformed or run/regions are missing
 */
export function regionRecordMsgs(fitFile, run) {
  if (!run || !Array.isArray(run.regions)) {
    throw new TypeError('regionRecordMsgs: run must be a lapRuns() run with a regions[] array');
  }
  const recs = recordMsgsWithTs(fitFile);
  const seen = new Set();
  const out = [];
  for (const region of run.regions) {
    if (!region || !Number.isInteger(region.startIdx) || !Number.isInteger(region.endIdx)) continue;
    for (let i = region.startIdx; i <= region.endIdx; i++) {
      const m = recs[i];
      if (m && !seen.has(m)) { seen.add(m); out.push(m); }
    }
  }
  return out;
}
