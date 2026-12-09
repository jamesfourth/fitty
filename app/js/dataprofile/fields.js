/**
 * T41 — dataprofile family kernel (extracted unchanged from the old
 * app/js/dataprofile.js monolith; see REFACTOR.md §8.4). Shared FIT type /
 * field-id constants and the small field helpers every sibling module uses.
 * This module imports nothing from the family — siblings import from here.
 */

export const RECORD_TYPE = 20;
export const LAP_TYPE = 19;
export const SESSION_TYPE = 18;

export const TS_FIELD = 253; // global timestamp
export const ELEV_FIELD = 2; // altitude (v1 default plotted metric)
export const HR_FIELD = 3; // heart rate
export const SPEED_FIELD = 6; // speed

export const SPORT_FIELD = 25; // lap (19) field 25 = sport (NOT 5 — that is endPositionLat)

// --- small field helpers ----------------------------------------------------

/**
 * The message's decoded global timestamp (field 253, non-developer), or null
 * when absent or not a finite number (invalid sentinel / unresolvable
 * compressed offset).
 * @param {object} msg a data message
 * @returns {number|null} epoch seconds
 */
export function timestampOf(msg) {
  if (!Array.isArray(msg.fields)) return null;
  const f = msg.fields.find((x) => x && x.def && x.def.number === TS_FIELD && !x.isDeveloper);
  if (f && typeof f.value === 'number' && Number.isFinite(f.value)) return f.value;
  return null;
}

/**
 * The non-developer field `number` of `msg`, as a finite number, or null
 * when absent or invalid.
 * @param {object} msg a data message
 * @param {number} number the global field number
 * @returns {number|null}
 */
export function fieldNumber(msg, number) {
  if (!Array.isArray(msg.fields)) return null;
  const f = msg.fields.find((x) => x && x.def && x.def.number === number && !x.isDeveloper);
  if (f && typeof f.value === 'number' && Number.isFinite(f.value)) return f.value;
  return null;
}

/** @param {*} v */
export function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}
