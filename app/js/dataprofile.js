/**
 * T41 — facade for the dataprofile family (REFACTOR.md D2/§6; pattern:
 * T35 parser family, T36–T40 editor family). The implementation lives in
 * app/js/dataprofile/ — one concern per submodule:
 *
 *   dataprofile/fields.js  shared type/field-id constants + helpers (kernel)
 *   dataprofile/points.js  buildProfileData, downsample (T20/T24)
 *   dataprofile/laps.js    dividerIndex, lapRegions, sportName, sportOf,
 *                          lapRuns (T20/T21/T22/T30)
 *   dataprofile/merge.js   spliceRuns, mergeRunAggregates (T22)
 *   dataprofile/prefs.js   createPrefStore, profilePrefKey (T22)
 *
 * This path is the family's stable internal API: consumers (tests, ui.js)
 * keep importing from here; submodules import siblings, never this facade.
 * Frozen export surface (§6, 11 symbols): buildProfileData, downsample,
 * dividerIndex, lapRegions, sportName, sportOf, lapRuns, spliceRuns,
 * mergeRunAggregates, createPrefStore, profilePrefKey.
 *
 * Input shape (unchanged): a parsed FitFile ({ messages: [...] }) as
 * produced by parser.js; data messages carry `definition.messageType`,
 * `compressedTimestamp`, and decoded `fields[]` (value = raw/scale − offset,
 * null for the invalid sentinel). All functions here are pure and Node-
 * testable; the SVG panel renderer lives in ui.js.
 */

export { buildProfileData, downsample } from './dataprofile/points.js';
export { dividerIndex, lapRegions, sportName, sportOf, lapRuns } from './dataprofile/laps.js';
export { spliceRuns, mergeRunAggregates } from './dataprofile/merge.js';
export { createPrefStore, profilePrefKey } from './dataprofile/prefs.js';
