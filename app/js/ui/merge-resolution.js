/**
 * T43 (REFACTOR.md §8.5 Phase B) — pure merge-resolution leaf, extracted
 * UNCHANGED from ui.js (D1; comments travel): fieldKeptIdentically /
 * unchangedMergeFields (T31 kept-fields caveat). Only dependency: getFieldInfo
 * via the ../profile.js facade (§9). Re-exported through the ui.js facade,
 * which keeps the frozen §6 surface unchanged (D3).
 *
 * lapSportFallbacks (T30) deliberately STAYS in ui.js: test/t30-sport-
 * resolution.js check 6 pins /export function lapSportFallbacks\(/ against
 * ui.js source text, and REFACTOR.md §12 sanctions no retarget here —
 * "the move was wrong; fix the placement instead".
 */

import { getFieldInfo } from '../profile.js';


/**
 * T31 — the fields of a merged lap whose value AND rawValue survived the
 * merge identically (the factual kept-fields caveat source). Compared by
 * field number over the target's regular (non-developer) fields: a field is
 * "kept" when both `value` and `rawValue` are pairwise equal (or both null).
 * Computed AFTER applyLapMerge — derived/merged fields never appear.
 * @param {object} beforeField the pre-merge FieldData snapshot ({number, value, rawValue})
 * @param {object} afterField the post-merge FieldData (same shape)
 * @returns {boolean}
 */
export function fieldKeptIdentically(beforeField, afterField) {
  if (!beforeField || !afterField) return false;
  const eq = (a, b) => (a === b) || (a === null && b === null) || (a === undefined && b === undefined);
  return eq(beforeField.value, afterField.value) && eq(beforeField.rawValue, afterField.rawValue);
}

/**
 * T31 — the kept-fields list for the merge caveat: for every regular field of
 * the merged target lap present in BOTH the pre-merge snapshot and the
 * post-merge message with an identical value + rawValue, returns its profile
 * name (via getFieldInfo on the message type; `field N` fallback when the
 * profile has no name). Developer fields and fields that changed are
 * excluded. Pure + Node-testable.
 * @param {object} targetType the target lap's global message type (19)
 * @param {Array<{number: number}>} beforeFields pre-merge snapshot entries ({def.number, value, rawValue})
 * @param {Array<{number: number}>} afterFields post-merge target fields
 * @returns {string[]} display names in target-field order
 */
export function unchangedMergeFields(targetType, beforeFields, afterFields) {
  if (!Array.isArray(beforeFields) || !Array.isArray(afterFields)) return [];
  const afterByNum = new Map();
  for (const f of afterFields) {
    if (f && !f.isDeveloper && f.def && typeof f.def.number === 'number') afterByNum.set(f.def.number, f);
  }
  const out = [];
  for (const b of beforeFields) {
    if (!b || b.isDeveloper || !b.def || typeof b.def.number !== 'number') continue;
    const a = afterByNum.get(b.def.number);
    if (!a) continue;
    if (!fieldKeptIdentically(b, a)) continue;
    const info = getFieldInfo(targetType, b.def.number);
    out.push(info && typeof info.name === 'string' ? info.name : `field ${b.def.number}`);
  }
  return out;
}
