/**
 * T44 (REFACTOR.md §8.5 Phase B) — pure field-inspector leaf, extracted
 * UNCHANGED from ui.js (D1; comments travel): the T12 inspector data builder
 * plus its exclusively-owned private helpers (inspectorValue,
 * resolveDeveloperVendor, resolveDeveloperUnit — traced: their only callers
 * were inside buildInspectorData). Imports: getFieldInfo via the ../profile.js
 * facade (§9); bytesToHex/hex2 from sibling ./format.js (T43).
 * buildInspectorData is re-exported through the ui.js facade, which keeps the
 * frozen §6 surface unchanged (D3); the private helpers are NOT exported.
 */

import { getFieldInfo } from '../profile.js';
import { bytesToHex, hex2 } from './format.js';


// --- T12: field inspector (pure, Node-testable) -----------------------------

/**
 * Display string for a decoded field value (T12).
 * - finite number → String(value);
 * - string → as-is (may be empty; the UI renders "" as "—");
 * - null/undefined (invalid sentinel, size-0 field) → "—";
 * - Uint8Array (base 0x0d byte, unknown base types, developer fields) →
 *   "—" ("raw only": only the Raw column carries the hex);
 * - anything else → "—".
 * @param {*} value
 * @returns {string}
 */
function inspectorValue(value) {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '—';
  return '—';
}

/**
 * Resolve the vendor of a developer field (T12).
 *
 * Mirrors the FIT profile reference's #addDeveloperDataIdToProfile: developer-data-id
 * (207) DATA messages are keyed by their developerDataIndex (field 3); the
 * vendor is the u16 little-endian value of the developerId (field 0, 2
 * bytes) of the matching message. Unresolvable (no fitFile, no matching 207
 * message, or that message carries no developerId field) → 0x0000.
 *
 * @param {object|null} fitFile
 * @param {number} developerDataIndex
 * @returns {number} vendor, 0..0xFFFF
 */
function resolveDeveloperVendor(fitFile, developerDataIndex) {
  if (!fitFile || !Array.isArray(fitFile.messages) || !Number.isInteger(developerDataIndex)) {
    return 0x0000;
  }
  for (const msg of fitFile.messages) {
    if (!msg || msg.kind !== 'data' || !msg.definition || msg.definition.messageType !== 207) {
      continue;
    }
    const idxField = msg.fields.find((f) => f && f.def && f.def.number === 3 && !f.isDeveloper);
    if (!idxField || idxField.value !== developerDataIndex) continue;
    const idField = msg.fields.find((f) => f && f.def && f.def.number === 0 && !f.isDeveloper);
    if (idField && idField.rawBytes && idField.rawBytes.length >= 2) {
      return (idField.rawBytes[0] | (idField.rawBytes[1] << 8)) & 0xffff;
    }
    return 0x0000; // matching message found, but it declares no developerId
  }
  return 0x0000;
}

/**
 * Resolve the unit of a developer field from fieldDescription (206) data
 * messages (T12): the message whose developerDataIndex (field 0) equals the
 * dev field's index AND whose fieldDefinitionNumber (field 1) equals the dev
 * field's number provides its units (field 8, a string). No match → "".
 *
 * @param {object|null} fitFile
 * @param {number} developerDataIndex
 * @param {number} fieldNumber
 * @returns {string}
 */
function resolveDeveloperUnit(fitFile, developerDataIndex, fieldNumber) {
  if (!fitFile || !Array.isArray(fitFile.messages) || !Number.isInteger(developerDataIndex)) {
    return '';
  }
  for (const msg of fitFile.messages) {
    if (!msg || msg.kind !== 'data' || !msg.definition || msg.definition.messageType !== 206) {
      continue;
    }
    const get = (num) => {
      const f = msg.fields.find((x) => x && x.def && x.def.number === num && !x.isDeveloper);
      return f ? f.value : undefined;
    };
    if (get(0) !== developerDataIndex || get(1) !== fieldNumber) continue;
    const units = get(8);
    return typeof units === 'string' ? units : '';
  }
  return '';
}

/**
 * Pure field-inspector data builder (no DOM) (T12).
 *
 * One row per field of `dataMessage`, in wire order (developer fields last —
 * exactly the parser's `fields` order):
 *
 *   { name, raw, value, unit }   — all four are strings.
 *
 *   name   : regular field — the profile.js field name, or `field 0xNN`
 *            (field number as 2-digit uppercase hex) when not covered.
 *            developer field — `vendor:0x%04X index N` (see
 *            resolveDeveloperVendor), where N is the field's
 *            developerDataIndex.
 *   raw    : the field's rawBytes as space-separated uppercase hex
 *            (e.g. "45 6F 4D 54"); "" for a zero-length field.
 *   value  : the decoded value — numbers/strings as-is (see
 *            inspectorValue); "—" when the parser left it null (invalid
 *            sentinel / size-0) or when it is a raw byte sequence (base
 *            0x0d, unknown base types, and all developer fields — "raw only").
 *   unit   : regular field — the profile unit, or "" when there is none.
 *            developer field — from fieldDescription (206) (see
 *            resolveDeveloperUnit).
 *
 * `buildInspectorData(msg)` without a fitFile is still complete for regular
 * fields; developer-field vendors fall back to 0x0000 and their units to "".
 *
 * Does not mutate the input.
 *
 * @param {object} dataMessage a parsed data message (SPEC §5.4) with fields[].
 * @param {object} [fitFile] the FitFile the message came from (used for
 *   developer-field vendor + unit resolution).
 * @returns {object[]} rows, in wire order.
 * @throws {TypeError} when dataMessage is not an object with a fields array.
 */
export function buildInspectorData(dataMessage, fitFile = null) {
  if (!dataMessage || typeof dataMessage !== 'object' || !Array.isArray(dataMessage.fields)) {
    throw new TypeError('buildInspectorData: a data message (object with a fields[] array) is required');
  }
  const messageType =
    dataMessage.definition && Number.isInteger(dataMessage.definition.messageType)
      ? dataMessage.definition.messageType
      : null;

  return dataMessage.fields.map((f) => {
    if (!f || typeof f !== 'object' || !f.def) {
      return { name: 'field 0x??', raw: '', value: '—', unit: '' };
    }

    const raw = bytesToHex(f.rawBytes);

    if (f.isDeveloper) {
      const vendor = resolveDeveloperVendor(fitFile, f.def.index);
      return {
        name: `vendor:0x${vendor.toString(16).toUpperCase().padStart(4, '0')} index ${f.def.index}`,
        raw,
        value: '—', // developer data is never decoded (raw only)
        unit: resolveDeveloperUnit(fitFile, f.def.index, f.def.number),
      };
    }

    const info = messageType != null ? getFieldInfo(messageType, f.def.number) : null;
    const name = info && info.name ? info.name : `field 0x${hex2(f.def.number)}`;
    const unit = info && typeof info.unit === 'string' ? info.unit : '';
    return { name, raw, value: inspectorValue(f.value), unit };
  });
}
