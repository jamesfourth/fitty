/**
 * strings.js — shared string helpers (T55 dedup). Root leaf (L0, REFACTOR.md
 * §9): zero imports, imported downward by both the aggregator (profile-name
 * side) and the editor's merge-field classifier side.
 */

/**
 * camelCase → snake_case normalization shared by the aggregator's profile-name
 * lookups and the editor's merged-field classifier (SPEC §7 "split at the
 * first `_`" contract): `totalDistance` → `total_distance`,
 * `avgHeartRate` → `avg_heart_rate`, `time128` → `time_128`. Both consumers
 * must normalise identically or the §7 split rule drifts between them.
 * @param {string} name
 * @returns {string}
 */
export function toSnakeName(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}