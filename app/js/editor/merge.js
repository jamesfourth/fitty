/**
 * editor/merge.js — applyLapMerge ORCHESTRATION: the T23/T31 "Save merge"
 * mutation path. Extracted unchanged from ../editor.js in T40; see
 * REFACTOR.md §8.2 (editor family map). Field-value derivation lives in
 * ./merge-fields.js; compressed-chain math in ./merge-timestamps.js;
 * snapshot/restore + scope helpers in ./recalc.js; wire kernel in ./wire.js.
 *
 * Import landings traced at the call sites (T40 design point 1):
 *   - ../derivations.js — normalizedPower/totalWork: called ONLY here
 *     (rule-2b derivedValue), so they travel to merge.js, not merge-fields.
 *   - ../profile.js — getFieldInfo: called BOTH here (rule-2 name lookup for
 *     the classifier) and in merge-fields.js (prepareFieldWrite scale/
 *     offset), so both modules import it (never duplicated code — just the
 *     two import clauses, per call site).
 * applyLapMerge keeps the editor.js-frozen export name (REFACTOR.md §6).
 */
import {
  TIMESTAMP_FIELD_NUMBER, isDataMessage, findRegularField, computeFieldOffsets,
  applyFieldEdit,
} from './wire.js';
import { recalcSummary } from '../aggregator.js';
import { normalizedPower, totalWork } from '../derivations.js'; // T31: recomputable merge metrics from the run's records
import { getFieldInfo } from '../profile.js'; // T23: profile field names for the rule-2 classifier
import {
  snapshotFields, rawBytesEqual, changedFieldIndices, restoreChangedFields,
  LAP_MESSAGE_TYPE, RECORD_MESSAGE_TYPE,
} from './recalc.js';
import { renormalizeCompressedTimestamps, normalizeCompressedSize, compressedOffsetBounds, packCompressedTimestamp, scanBackwardTimestamp } from './merge-timestamps.js';
import {
  toSnakeName, mergeFieldKind, finiteFieldValue, mergeLapFieldValues,
  shadowRecordsForMerge, prepareFieldWrite,
} from './merge-fields.js';

// --- T23: save the merge — collapse a lap run into its first lap ------------
//
// The T22 merged lap VIEW is display-only; these two functions are the
// explicit, verified MUTATION path ("Save merge"). `applyLapMerge` rewrites
// the run's FIRST lap message (the target) with the merged aggregates, sets
// its timestamp (253) to the run's END, and deletes the run's remaining lap
// messages from `fitFile.messages`; `renormalizeCompressedTimestamps` then
// re-derives every effective-compressed timestamp offset at/after a change
// point against the new previous-message chain (FIT resolves a compressed
// timestamp against the PREVIOUS message's timestamp — parser.js T23).
//
// Field-value rules (T23 spec, decided in-session):
//   1. Record-derived summaries — recalcSummary (T15 aggregator, SPEC §7
//      name rule) runs on SHADOW records: the FIT profile marks
//      record fields 5 `distance` (odometer), 19 `totalCycles` and 29
//      `accumulatedPower` `isAccumulated: true` (cumulative counters); the
//      name rule would sum them into nonsense (on the bundled sample the
//      distance sum even overflows uint32 — recalcLap/recalcSession throw by
//      design, t16 §5). Nulling them in the shadows leaves the corresponding
//      total_* lap fields UNTOUCHED, so rule 2 sums them per-lap instead
//      (acceptance #1: totalDistance = lap1 + lap2).
//      T29 (2026-12-05) cross-reference: the name rule is now
//      accumulation-aware (profile `isAccumulated` + `options.
//      accumulatedBaselines` — SPEC §7 rule 2 amendment), so the recalc
//      BUTTON path no longer sums/throws; applyLapMerge still calls
//      recalcSummary WITHOUT options on these shadow records (baseline 0 —
//      inert, since the accumulated fields are absent from the shadows) and
//      rule 2's per-lap sum remains the correct merge semantics. T23 is
//      deliberately NOT refactored in T29.
//   2. Fields recalcSummary leaves untouched are classified by their profile
//      name: `total_*` → SUM of the run's finite per-lap values; `max_*` /
//      `min_*` (and `enhanced_max_*` / `enhanced_min_*`) → extreme; `avg_*`
//      (and `enhanced_avg_*`) → DURATION-WEIGHTED mean (weight = each lap's
//      field 7 totalElapsedTime, 1 when absent — the T22 mergeRunAggregates
//      rule). Algorithmically DERIVED where recomputable from the run's
//      records (T31 rev 2.1): `normalizedPower` (lap 33) and `totalWork`
//      (lap 41) — derivations.js; NP rounds to integer (uint16 scale 1; the
//      device writes integers), work is written only when the target lap
//      already carries the field. Everything else (event, eventType,
//      lapTrigger, sport, intensity, timeIn*Zone, …) keeps the target's
//      value — v2: derived where recomputable (T31 rev 2.1); zones/calories
//      are presentation-layer per the user ruling (2026-12-05).
//   3. Field 2 (startTime) is unchanged (the target already IS the run's
//      start); field 253 ← the run's END = the LAST lap's 253, falling back
//      to the last run record's timestamp; when no source exists the target's
//      253 is kept (+ warning). A compressed target 253 is recomputed against
//      its UNCHANGED base (the nearest preceding resolvable timestamp — the
//      target precedes every deletion, so its base is untouched).
//   4. Deletion never orphans a definition the target still uses; orphaned
//      definitions (none arise here) would encode fine — the encoder emits
//      the message list as-is.
//
// Atomicity: every failure mode throws before any mutation (plan phase) or
// rolls the target message back AND re-inserts the deleted siblings before
// rethrowing. An unrepresentable compressed offset (negative or wider than
// the 1/2/3-byte form — e.g. an effective-compressed record sitting BETWEEN
// the target and the run's new end timestamp) rejects the whole merge.

/**
 * T31 (rev 2.1) — LAP profile field numbers the merge DERIVES algorithmically
 * from the run's records instead of keeping/summing them: 33 `normalizedPower`
 * (uint16 scale 1 — written as an integer, the device convention) and
 * 41 `totalWork` (uint32 scale 1 — written only when the target lap already
 * carries the field; absent on the bundled sample). Both are excluded from
 * the rule-2 name classifier: `total_work` would otherwise match the
 * `total_*` sum rule (per-lap sums — superseded by the derivation).
 * `intensityFactor` is NOT here (rev 2.1 errata: field 36 is SESSION-only;
 * the lap profile skips 36 — derivations.intensityFactor stays unwired).
 */
const DERIVED_NP_FIELD = 33;
const DERIVED_WORK_FIELD = 41;

/**
 * T23 — apply one run's merge to the parsed FIT: collapse the run's lap (19)
 * messages into its FIRST message (the target) and delete the rest.
 *
 *   - `runLapMsgs` — the run's lap data messages in FILE ORDER (T22 `lapRuns`
 *     run.msgs); at least TWO are required (a single-lap run has nothing to
 *     merge — the UI disables the action for it).
 *   - `runRecordMsgs` — the run's record (20) data messages in FILE ORDER
 *     (T21 region point indices mapped back to messages; the shared boundary
 *     record deduplicated) — the aggregator's record source.
 *
 * What the target receives (rules in the section header):
 *   1. record-derived summaries via recalcSummary on SHADOW records
 *      (accumulated record fields 5/19/29 nulled — see rule 1);
 *   2. untouched `total_*`/`max_*`/`min_*`/`avg_*` fields merged per-lap
 *      (sum / extreme / duration-weighted);
 *   3. field 253 ← the run's END (last lap's 253, else the last run record's
 *      timestamp); a compressed target 253 is recomputed against its
 *      unchanged base; field 2 (startTime) is unchanged.
 * Everything else keeps the target's values. All writes go through
 * applyFieldEdit (T13 splice semantics: rawBytes/rawValue/value + dirty).
 *
 * After the target is rewritten the remaining lap messages are spliced out
 * of `fitFile.messages` (descending index order — definition messages are
 * untouched), then `renormalizeCompressedTimestamps(fitFile, targetIndex + 1)`
 * re-derives the compressed chain after the target (the target's own 253 may
 * have moved; deletions may have removed chain bases). Walking from the
 * target+1 (rather than the spec's first-deletion position) also covers
 * messages sitting BETWEEN the target and the first deletion, whose chain
 * base is the rewritten target 253 — untouched messages compute an unchanged
 * offset and stay clean.
 *
 * Atomicity: plan-phase failures (validation, aggregator overflow,
 * unrepresentable compressed offsets) throw BEFORE any mutation; failures
 * after the deletion roll the target back and re-insert the siblings before
 * rethrowing. A message list that cannot represent the merged chain (e.g. an
 * effective-compressed record between the target and the run's new end
 * timestamp — its offset would go negative) rejects the whole merge.
 *
 * @param {object} fitFile a parsed FitFile (SPEC §5.4) with `messages[]`.
 * @param {object[]} runLapMsgs the run's lap (19) data messages, file order
 *   (≥ 2; every message must be a member of fitFile.messages).
 * @param {object[]} runRecordMsgs the run's record (20) data messages, file
 *   order (may be empty — then nothing is record-derived and the per-lap
 *   rules carry the merge).
 * @returns {{targetMsg: object, removed: object[], warnings: string[]}} the
 *   rewritten target (same reference), the deleted lap messages (in the order
 *   given), and non-fatal notes (timestamp fallbacks/keeps, renormalization
 *   skips).
 * @throws {TypeError} on a missing/malformed fitFile or a non-data/wrong-type
 *   message in either input array.
 * @throws {RangeError} on a run of fewer than two laps, out-of-range or
 *   non-member messages, sibling indices that are not strictly increasing
 *   after the target, an inconsistent target layout, an aggregator overflow,
 *   or an unrepresentable compressed timestamp offset.
 */
export function applyLapMerge(fitFile, runLapMsgs, runRecordMsgs) {
  if (!fitFile || typeof fitFile !== 'object') {
    throw new TypeError('applyLapMerge: fitFile is required (an object with a messages[] array)');
  }
  if (!Array.isArray(fitFile.messages)) {
    throw new TypeError('applyLapMerge: fitFile.messages must be an array');
  }
  if (!Array.isArray(runLapMsgs) || runLapMsgs.length < 2) {
    throw new RangeError(`applyLapMerge: runLapMsgs must be an array of at least two lap messages (got ${Array.isArray(runLapMsgs) ? runLapMsgs.length : typeof runLapMsgs}) — a single-lap run has nothing to merge`);
  }
  if (!Array.isArray(runRecordMsgs)) {
    throw new TypeError('applyLapMerge: runRecordMsgs must be an array of record (20) data messages (file order)');
  }

  const lapMsgs = [];
  const lapIdxs = [];
  for (const m of runLapMsgs) {
    if (!isDataMessage(m)) {
      throw new TypeError('applyLapMerge: runLapMsgs entries must be data messages (lap 19)');
    }
    const mt = typeof m.definition.messageType === 'number' ? m.definition.messageType : null;
    if (mt !== LAP_MESSAGE_TYPE) {
      throw new TypeError(`applyLapMerge: runLapMsgs entries must be lap (type ${LAP_MESSAGE_TYPE}) data messages, got type ${mt === null ? 'unknown' : mt}`);
    }
    const idx = fitFile.messages.indexOf(m);
    if (idx < 0) {
      throw new RangeError('applyLapMerge: a runLapMsgs message is not a member of fitFile.messages');
    }
    if (lapIdxs.length > 0 && idx <= lapIdxs[lapIdxs.length - 1]) {
      throw new RangeError(`applyLapMerge: runLapMsgs must be in file order with strictly increasing indices (got ${lapIdxs[lapIdxs.length - 1]} then ${idx})`);
    }
    lapMsgs.push(m);
    lapIdxs.push(idx);
  }
  const targetIdx = lapIdxs[0];
  const target = lapMsgs[0];
  const siblingMsgs = lapMsgs.slice(1);
  const siblingIdxs = lapIdxs.slice(1);

  for (const r of runRecordMsgs) {
    if (!isDataMessage(r)) {
      throw new TypeError('applyLapMerge: runRecordMsgs entries must be data messages (record 20)');
    }
    const mt = typeof r.definition.messageType === 'number' ? r.definition.messageType : null;
    if (mt !== RECORD_MESSAGE_TYPE) {
      throw new TypeError(`applyLapMerge: runRecordMsgs entries must be record (type ${RECORD_MESSAGE_TYPE}) data messages, got type ${mt === null ? 'unknown' : mt}`);
    }
    if (fitFile.messages.indexOf(r) < 0) {
      throw new RangeError('applyLapMerge: a runRecordMsgs message is not a member of fitFile.messages');
    }
  }

  // Target layout must be splice-consistent before anything is planned.
  const targetLayout = computeFieldOffsets(target);
  if (targetLayout.total !== target.raw.length) {
    throw new RangeError(`applyLapMerge: target message layout is inconsistent (field walk ends at ${targetLayout.total} bytes, raw is ${target.raw.length}); refusing`);
  }

  const warnings = [];
  const origRaw = target.raw;
  const origDirty = target.dirty;
  const snapshot = snapshotFields(target);
  const restoreTarget = () => {
    target.raw = origRaw;
    target.dirty = origDirty;
    restoreChangedFields(target, snapshot);
  };
  const reinsertSiblings = () => {
    for (let k = 0; k < siblingMsgs.length; k++) {
      fitFile.messages.splice(siblingIdxs[k], 0, siblingMsgs[k]);
    }
  };

  // --- PLAN (nothing is mutated until every step below has succeeded) -------
  const planned = []; // { field, newRaw, newRawValue, decoded } for rule-2 fields
  let plannedTs = null; // { field, newRaw, newRawValue, decoded } for field 253
  try {
    // Rule 1: record-derived summaries — SHADOW records (accumulated fields
    // nulled so total_distance/total_cycles/… stay untouched for rule 2).
    recalcSummary(target, shadowRecordsForMerge(runRecordMsgs));
    const derivedIdxs = new Set(changedFieldIndices(target, snapshot));

    // Rule 2: untouched total_*/max_*/min_*/avg_* fields, merged per-lap.
    for (let fi = 0; fi < target.fields.length; fi++) {
      const field = target.fields[fi];
      if (derivedIdxs.has(fi)) continue; // record-derived wins (rule 1)
      if (field.isDeveloper || !field.def || typeof field.def.number !== 'number') continue;
      const num = field.def.number;
      if (num === TIMESTAMP_FIELD_NUMBER) continue; // rule 3
      if (num === DERIVED_NP_FIELD || num === DERIVED_WORK_FIELD) continue; // T31 rule 2b — derived below
      const info = getFieldInfo(target.definition.messageType, num);
      if (!info || typeof info.name !== 'string') continue; // no profile name → untouched
      const kind = mergeFieldKind(toSnakeName(info.name));
      if (kind === null) continue; // not mergeable → keep the target's value (v1 limitation)
      const result = mergeLapFieldValues(lapMsgs, num, kind);
      if (result === null || !Number.isFinite(result)) continue; // no lap data → untouched
      const prepared = prepareFieldWrite(target, targetIdx, field, result);
      if (rawBytesEqual(prepared.newRaw, field.rawBytes)) continue; // identical bytes → no write, no dirty
      planned.push({ field, ...prepared });
    }

    // Rule 2b (T31 rev 2.1): algorithmic derivations from the run's records —
    // NP FIRST, then work (independent of NP). Both write only when finite;
    // NP rounds to integer (the device writes integers: 214/227/216). Work is
    // written only when the target lap carries field 41 (absent on the sample
    // — the path exists for files whose device wrote it). No FTP lookup and
    // no IF write here (session-only field).
    const derivedValue = (fieldNumber, compute, asInteger) => {
      const field = findRegularField(target, fieldNumber);
      if (field === null || field.isDeveloper) return;
      if (derivedIdxs.has(target.fields.indexOf(field))) return; // rule 1 wins (never fires for 33/41)
      let value;
      try {
        value = compute();
      } catch (err) {
        throw new RangeError(`applyLapMerge: derivation of field ${fieldNumber} failed: ${err && err.message ? err.message : String(err)}`);
      }
      if (value === null || !Number.isFinite(value)) return; // untouched
      if (asInteger) value = Math.round(value);
      const prepared = prepareFieldWrite(target, targetIdx, field, value);
      if (rawBytesEqual(prepared.newRaw, field.rawBytes)) return; // identical → no write
      planned.push({ field, ...prepared });
    };
    derivedValue(DERIVED_NP_FIELD, () => normalizedPower(runRecordMsgs), true);
    derivedValue(DERIVED_WORK_FIELD, () => totalWork(runRecordMsgs), true);

    // Rule 3: timestamp (253) ← the run's END.
    const lastLap = lapMsgs[lapMsgs.length - 1];
    let runEnd = finiteFieldValue(lastLap, TIMESTAMP_FIELD_NUMBER);
    if (runEnd === null && runRecordMsgs.length > 0) {
      const lastRecord = runRecordMsgs[runRecordMsgs.length - 1];
      runEnd = finiteFieldValue(lastRecord, TIMESTAMP_FIELD_NUMBER);
      if (runEnd !== null) {
        warnings.push(`applyLapMerge: the run's last lap carries no resolvable timestamp — the merged timestamp fell back to the last record's (${runEnd})`);
      }
    }
    const tsField = findRegularField(target, TIMESTAMP_FIELD_NUMBER);
    if (tsField === null) {
      if (runEnd !== null) {
        warnings.push('applyLapMerge: the target lap has no timestamp (253) field — the timestamp was not merged');
      }
    } else if (runEnd === null) {
      warnings.push('applyLapMerge: no run-end timestamp source (the last lap and the run records carry none) — the target timestamp is kept');
    } else if (target.compressedTimestamp === true) {
      // Compressed target: recompute the RELATIVE offset against the target's
      // UNCHANGED base (the nearest preceding resolvable timestamp — every
      // deletion sits AFTER the target, so its base is untouched).
      const tsDef = target.definition.fields.find((f) => f.number === TIMESTAMP_FIELD_NUMBER);
      const tsSize = Number.isInteger(tsDef.size) && tsDef.size > 0 ? tsDef.size : 0;
      if (tsSize === 0) {
        throw new RangeError('applyLapMerge: the target uses a compressed timestamp with a non-standard field size (0); its timestamp cannot be rewritten by the merge');
      }
      const base = scanBackwardTimestamp(fitFile, targetIdx - 1);
      if (base === null) {
        warnings.push('applyLapMerge: the target timestamp is a compressed offset with no resolvable base before it — the target timestamp is kept');
      } else {
        const size = normalizeCompressedSize(tsSize);
        const newOffset = runEnd - base;
        const maxOffset = compressedOffsetBounds(size);
        if (newOffset < 0 || newOffset > maxOffset) {
          throw new RangeError(`applyLapMerge: the merged timestamp ${runEnd} is not representable as a compressed offset against base ${base} (offset ${newOffset}, ${size}-byte form max ${maxOffset}) — refusing`);
        }
        if (newOffset !== tsField.rawValue) {
          plannedTs = {
            field: tsField,
            newRaw: packCompressedTimestamp(newOffset, tsSize),
            newRawValue: newOffset,
            decoded: runEnd,
          };
        }
      }
    } else {
      const prepared = prepareFieldWrite(target, targetIdx, tsField, runEnd);
      if (!rawBytesEqual(prepared.newRaw, tsField.rawBytes)) {
        plannedTs = { field: tsField, ...prepared };
      }
    }
  } catch (err) {
    restoreTarget(); // recalcSummary may have rewritten the decoded view
    throw err;
  }

  // --- APPLY target field splices (T13 pattern; indices still valid) --------
  try {
    for (const fi of changedFieldIndices(target, snapshot)) {
      const field = target.fields[fi];
      applyFieldEdit(fitFile, targetIdx, field, field.rawBytes, field.rawValue, field.value);
    }
    for (const p of planned) {
      applyFieldEdit(fitFile, targetIdx, p.field, p.newRaw, p.newRawValue, p.decoded);
    }
    if (plannedTs) {
      applyFieldEdit(fitFile, targetIdx, plannedTs.field, plannedTs.newRaw, plannedTs.newRawValue, plannedTs.decoded);
    }
  } catch (err) {
    restoreTarget();
    throw err;
  }

  // --- DELETE the run's remaining lap messages (descending index order) ----
  for (let k = siblingIdxs.length - 1; k >= 0; k--) {
    fitFile.messages.splice(siblingIdxs[k], 1);
  }

  // --- RENORMALIZE the compressed chain after the target ---------------------
  let renorm = { changed: 0, skipped: 0, warnings: [] };
  try {
    renorm = renormalizeCompressedTimestamps(fitFile, targetIdx + 1);
  } catch (err) {
    // The helper is two-phase: a throw here happens during its PLAN phase
    // (nothing applied) — roll the deletions and the target back, then rethrow.
    reinsertSiblings();
    restoreTarget();
    throw err;
  }

  return { targetMsg: target, removed: siblingMsgs, warnings: warnings.concat(renorm.warnings) };
}
