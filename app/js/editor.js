/**
 * editor.js — stable FACADE for the high-level edit API (REFACTOR.md D2/§6).
 *
 * T40 (2026-12-06): the monolith is fully decomposed. This file holds NO
 * logic — only the re-exports of the frozen §6 surface (7 symbols). The
 * implementations live in the editor/ submodules:
 *
 *   wire.js              wire kernel: base-type constants, field locate/walk,
 *                        raw-value encode/decode checks, applyFieldEdit splice
 *   field-edit.js        setField / deleteField — T13 single-field edits
 *   recalc.js            session/lap summary recalculation from records
 *                        (T16, bounded scope per T29)
 *   merge-timestamps.js  compressed-timestamp chain math (T23)
 *   merge-fields.js      merged-lap field-value derivation (T23 rules 1–2,
 *                        T31 NP/work support)
 *   merge.js             applyLapMerge orchestration (T23/T31 "Save merge")
 *
 * Do not add exports here unless a task needs them (§6 frozen-surface
 * contract); consumers (ui.js, index.js) keep importing this facade (D2/D3).
 */

export { setField, deleteField } from './editor/field-edit.js';
export { recalcSession, recalcLap, recordsInScopeCount } from './editor/recalc.js';
export { renormalizeCompressedTimestamps } from './editor/merge-timestamps.js';
export { applyLapMerge } from './editor/merge.js';
