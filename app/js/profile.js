/**
 * Minimal FIT profile lookups — accessor module (facade; T42, REFACTOR.md
 * D2/§6/§8.3). The raw tables live in app/js/profile/:
 *
 *   profile/names.js      MESSAGE_NAMES, BASE_TYPE_NAMES (raw, unfrozen)
 *   profile/field-info.js FIELD_INFO              (raw, unfrozen)
 *
 * This module keeps the three lookup functions AND the frozen singleton
 * exports (__messageNames / __baseTypeNames / __fieldInfo): the
 * Object.freeze() calls stay HERE — the frozen singletons are the contract,
 * never freeze inside the table modules (§13).
 *
 * Contract: every lookup returns null (never throws) for unknown input, so
 * the parser can fall back to generic / hex display.
 */

import { MESSAGE_NAMES, BASE_TYPE_NAMES } from './profile/names.js';
import { FIELD_INFO } from './profile/field-info.js';

// --- lookups -------------------------------------------------------------
//
// All three are plain object lookups: any input (number, string, undefined,
// NaN, …) simply misses and yields null, so they never throw.

/**
 * Human-readable name for a global message type, or null if not covered.
 * @param {number} type
 * @returns {string|null}
 */
export function getMessageName(type) {
  return MESSAGE_NAMES[type] ?? null;
}

/**
 * Name for a base-type id (e.g. 0x06 -> "uint32"), or null if unknown.
 * @param {number} baseType
 * @returns {string|null}
 */
export function getBaseTypeName(baseType) {
  return BASE_TYPE_NAMES[baseType] ?? null;
}

/**
 * Field info for a (message, field) pair.
 *
 * T29: entries may carry `isAccumulated: true` — the field is a CUMULATIVE
 * counter/odometer (metres/cycles/watts from activity start), not a per-record
 * sample. Mirrors the FIT profile (record fields 5 `distance`,
 * 19 `totalCycles`, 29 `accumulatedPower`). The SPEC §7 name rule reads the
 * flag as PROFILE DATA: a `total_*` summary field whose matched record field
 * is accumulated reduces as (last finite value − baseline), never as a sum
 * (aggregator.js `accumulatedBaselines`; editor.js `selectRecordsInScope`).
 *
 * @param {number} messageType
 * @param {number} fieldNumber
 * @returns {{name: string, unit: string|null, scale: number|null, offset: number|null, baseType: number, isAccumulated?: boolean}|null}
 */
export function getFieldInfo(messageType, fieldNumber) {
  const msg = FIELD_INFO[messageType];
  if (!msg) return null;
  return msg[fieldNumber] ?? null;
}

// Read-only exports of the raw tables, for tests and for the parser to enumerate.
export const __messageNames = Object.freeze(MESSAGE_NAMES);
export const __baseTypeNames = Object.freeze(BASE_TYPE_NAMES);
export const __fieldInfo = Object.freeze(FIELD_INFO);
