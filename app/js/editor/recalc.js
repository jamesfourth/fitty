/**
 * editor/recalc.js — session/lap summary recalculation (T16, T29 bounded
 * scope) (T38).
 *
 * Carved out of `app/js/editor.js`: the T16 block — snapshot /
 * change-detection helpers (`snapshotFields`, `rawBytesEqual`,
 * `changedFieldIndices`, `restoreChangedFields`), scope selection
 * (`timestampOf`, `accumulatedBaselinesAt`, `selectRecordsInScope`) and the
 * recalc entry points (`recalcSummaryInScope`, `recalcSession`, `recalcLap`,
 * `recordsInScopeCount`) — plus the `SESSION_/LAP_/RECORD_MESSAGE_TYPE`
 * constants and the shared `ACCUMULATED_RECORD_FIELDS` set. Imports the
 * wire kernel from `./wire.js` and `recalcSummary` from the
 * `../aggregator.js` facade (siblings never import the `../editor.js`
 * facade). The `../editor.js` facade re-exports the three public entry
 * points unchanged (frozen §6 surface, REFACTOR.md §6) and imports the
 * four snapshot/diff helpers, `LAP_`/`RECORD_MESSAGE_TYPE` and
 * `ACCUMULATED_RECORD_FIELDS` for the merge code that stays there until
 * T39/T40 move it into `editor/merge*.js`.
 */

import {
  TIMESTAMP_FIELD_NUMBER, isDataMessage, findRegularField, applyFieldEdit,
} from './wire.js';
import { recalcSummary } from '../aggregator.js';

/** Global message types used by the summary recalculation (SPEC §7). */
const SESSION_MESSAGE_TYPE = 18;
export const LAP_MESSAGE_TYPE = 19;
export const RECORD_MESSAGE_TYPE = 20;

// --- T16: session/lap summary recalculation ---------------------------------

/**
 * Snapshot the decoded state of every field of `msg` (one entry per
 * `msg.fields` element: raw bytes copied, rawValue, decoded value). Used to
 * detect which fields a recalculation rewrote and to revert a failed one.
 * @param {object} msg a data message.
 * @returns {Array<{rawBytes: number[]|null, rawValue: *, value: *}>}
 */
export function snapshotFields(msg) {
  return msg.fields.map((f) => ({
    rawBytes: f && f.rawBytes ? Array.from(f.rawBytes) : null,
    rawValue: f ? f.rawValue : undefined,
    value: f ? f.value : undefined,
  }));
}

/**
 * True when two raw byte sequences are byte-identical (both missing → true,
 * one missing → false).
 * @param {number[]|null} a
 * @param {number[]|null} b
 * @returns {boolean}
 */
export function rawBytesEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Indices of `msg.fields` entries whose raw bytes, rawValue or decoded value
 * differ from the `snapshot` (Object.is on the scalars, so NaN === NaN).
 * @param {object} msg
 * @param {Array} snapshot from snapshotFields.
 * @returns {number[]}
 */
export function changedFieldIndices(msg, snapshot) {
  const out = [];
  for (let i = 0; i < msg.fields.length; i++) {
    const f = msg.fields[i];
    const s = snapshot[i];
    const rb = f && f.rawBytes ? Array.from(f.rawBytes) : null;
    if (
      !rawBytesEqual(rb, s.rawBytes) ||
      !Object.is(f ? f.rawValue : undefined, s.rawValue) ||
      !Object.is(f ? f.value : undefined, s.value)
    ) {
      out.push(i);
    }
  }
  return out;
}

/**
 * Revert every field of `msg` that differs from `snapshot` (rawBytes as a
 * fresh copy, rawValue, value) — keeps a failed recalculation atomic.
 * @param {object} msg
 * @param {Array} snapshot from snapshotFields.
 */
export function restoreChangedFields(msg, snapshot) {
  for (const i of changedFieldIndices(msg, snapshot)) {
    const f = msg.fields[i];
    const s = snapshot[i];
    f.rawBytes = s.rawBytes ? new Uint8Array(s.rawBytes) : null;
    f.rawValue = s.rawValue;
    f.value = s.value;
  }
}

/**
 * Finite field-253 timestamp of a message (the parser resolves compressed
 * timestamps, so `field.value` is the effective epoch seconds), or null when
 * the message carries no usable timestamp — an unplaceable message on the time
 * axis (SPEC §7 "Record scope", T29).
 * @param {object} msg a parsed message.
 * @returns {number|null}
 */
function timestampOf(msg) {
  if (!msg || !Array.isArray(msg.fields)) return null;
  const f = findRegularField(msg, TIMESTAMP_FIELD_NUMBER);
  if (!f) return null;
  return typeof f.value === 'number' && Number.isFinite(f.value) ? f.value : null;
}

/**
 * T29 — accumulation baselines at a scope boundary (SPEC §7 "Record scope"):
 * for each ACCUMULATED_RECORD_FIELDS member, the LAST finite value in file
 * order among the record wrappers matching `include` (scaled units). A field
 * with no finite value among the included records gets NO entry — the
 * aggregator defaults a missing baseline to 0.
 * @param {Array<{index: number, ts: number|null, msg: object}>} records the
 *   record stream before the target, file order.
 * @param {(r: {index: number, ts: number|null, msg: object}) => boolean} include
 *   boundary predicate (timestamp mode: `ts <= boundaryTs`; fallback mode:
 *   `index <= boundaryIndex`).
 * @returns {Object<number, number>} baselines keyed by record field number.
 */
function accumulatedBaselinesAt(records, include) {
  const baselines = {};
  for (const num of ACCUMULATED_RECORD_FIELDS) {
    let last = null;
    for (const r of records) {
      if (!include(r)) continue;
      const f = findRegularField(r.msg, num);
      if (f && typeof f.value === 'number' && Number.isFinite(f.value)) last = f.value;
    }
    if (last !== null) baselines[num] = last;
  }
  return baselines;
}

/**
 * The record (20) messages in the scope of the summary message at
 * `scopeIndex`, plus the accumulation baselines for that scope (T29 —
 * SPEC §7 "Record scope"). The scope is BOUNDED at the preceding
 * summary/activity boundary, so a multi-session file recalculates
 * per-activity (D-02) and a lap gets its own region; the baselines let the
 * aggregator reduce cumulative record fields (profile `isAccumulated`) as
 * last − baseline instead of a sum (D-01).
 *
 * Boundary determination (kind = the target's own message type):
 *
 * - TIMESTAMP MODE (target carries a finite field-253 timestamp):
 *   - Session (18): boundary = the nearest preceding session's ts (else
 *     −∞). Baselines are ALWAYS empty — a preceding session means a new
 *     activity (the odometer resets), and no preceding session means the
 *     activity start (baseline 0).
 *   - Lap (19): L = nearest preceding lap, S = nearest preceding session
 *     (finite ts each). If L exists and NO session (18) message lies between
 *     L and the target in message order: boundary = L.ts, and the baselines
 *     are the last finite value of each accumulated field among records with
 *     ts ≤ L.ts. Else (no L, or a session intervenes ⇒ L belongs to a
 *     previous activity): boundary = S.ts (else −∞), baselines empty.
 *   - Scope = type-20 records with boundary < ts ≤ target.ts. Records
 *     without a finite ts are excluded (unplaceable).
 * - FALLBACK MODE (target ts non-finite — synthetic fixtures without field
 *   253): the message-order equivalent. Walking backward from the target,
 *   the boundary is the first summary encountered of the deciding kind —
 *   session recalc: the nearest preceding session (baselines always 0); lap
 *   recalc: a preceding lap (baselines = last finite values among records at/
 *   before the boundary index), unless a session sits above any lap — then it
 *   is an activity boundary (baselines 0). No summary at all → no boundary.
 *   Scope = type-20 records between the boundary and the target (timestamps
 *   play no part).
 * - A target that is neither session nor lap (unreachable via
 *   recalcSession/recalcLap, which validate the type first; kept for the
 *   robustness of the exported recordsInScopeCount): legacy unbounded
 *   behaviour — every record before the target, empty baselines.
 *
 * Definition messages and other message types are ignored (except the
 * session/lap boundary candidates above).
 *
 * @param {object} fitFile
 * @param {number} scopeIndex index of the summary message.
 * @returns {{ records: object[], baselines: Object<number, number> }} record
 *   data messages in file order + per-accumulated-field baselines (scaled
 *   units; empty when the scope starts at the activity start).
 */
function selectRecordsInScope(fitFile, scopeIndex) {
  const target = fitFile.messages[scopeIndex];
  const targetTs = timestampOf(target);
  const kind =
    target && target.definition && typeof target.definition.messageType === 'number'
      ? target.definition.messageType
      : null;

  // One forward pass over everything before the target: the record stream
  // (with parsed timestamps), the nearest preceding session/lap WITH a finite
  // ts, the most recent session message of ANY kind (a ts-less session still
  // marks an activity boundary for the lap "intervening session" test), and
  // the highest-index summary of either kind (fallback mode).
  const records = [];
  let prevSession = null;
  let prevLap = null;
  let lastSessionIndex = -1;
  let firstSummary = null;
  for (let i = 0; i < scopeIndex; i++) {
    const m = fitFile.messages[i];
    if (!m || m.kind !== 'data' || !m.definition) continue;
    const t = typeof m.definition.messageType === 'number' ? m.definition.messageType : null;
    if (t === RECORD_MESSAGE_TYPE) {
      records.push({ index: i, ts: timestampOf(m), msg: m });
    } else if (t === SESSION_MESSAGE_TYPE || t === LAP_MESSAGE_TYPE) {
      firstSummary = { index: i, type: t };
      if (t === SESSION_MESSAGE_TYPE) {
        lastSessionIndex = i;
        const ts = timestampOf(m);
        if (ts !== null) prevSession = { index: i, ts };
      } else {
        const ts = timestampOf(m);
        if (ts !== null) prevLap = { index: i, ts };
      }
    }
  }

  // Neither session nor lap: legacy unbounded behaviour (see JSDoc).
  if (kind !== SESSION_MESSAGE_TYPE && kind !== LAP_MESSAGE_TYPE) {
    return { records: records.map((r) => r.msg), baselines: {} };
  }

  const baselines = {};
  let boundaryTs = -Infinity; // timestamp mode
  let boundaryIndex = -1; // fallback mode

  if (targetTs !== null) {
    // --- timestamp mode -------------------------------------------------------
    if (kind === SESSION_MESSAGE_TYPE) {
      // A preceding session ⇒ new activity (odometer reset); none ⇒ activity
      // start. Either way the baseline is 0 — baselines stay empty.
      boundaryTs = prevSession !== null ? prevSession.ts : -Infinity;
    } else {
      // Lap: the preceding lap bounds the region UNLESS a session message
      // lies between it and the target (then that lap belongs to a previous
      // activity and the session — or −∞ — is the boundary).
      const sessionIntervenes = prevLap !== null && lastSessionIndex > prevLap.index;
      if (prevLap !== null && !sessionIntervenes) {
        boundaryTs = prevLap.ts;
        Object.assign(
          baselines,
          accumulatedBaselinesAt(records, (r) => r.ts !== null && r.ts <= prevLap.ts)
        );
      } else {
        boundaryTs = prevSession !== null ? prevSession.ts : -Infinity;
      }
    }
    const scope = records.filter(
      (r) => r.ts !== null && r.ts > boundaryTs && r.ts <= targetTs
    );
    return { records: scope.map((r) => r.msg), baselines };
  }

  // --- fallback mode (message order — fixtures without field 253) -------------
  if (kind === SESSION_MESSAGE_TYPE) {
    // Nearest preceding session (laps are irrelevant for a session target).
    // Baselines always 0.
    boundaryIndex = lastSessionIndex;
  } else if (firstSummary !== null && firstSummary.type === SESSION_MESSAGE_TYPE) {
    // A session sits above any lap ⇒ activity boundary, baseline 0.
    boundaryIndex = firstSummary.index;
  } else if (firstSummary !== null) {
    // Preceding lap bounds the region; baselines = records at/before it.
    boundaryIndex = firstSummary.index;
    Object.assign(baselines, accumulatedBaselinesAt(records, (r) => r.index <= boundaryIndex));
  }
  const scope = records.filter((r) => r.index > boundaryIndex);
  return { records: scope.map((r) => r.msg), baselines };
}

/**
 * Shared implementation of recalcSession / recalcLap (T16).
 *
 * 1. Locates the summary message at `msgIndex` and verifies it is a data
 *    message of the expected global type (18 session / 19 lap).
 * 2. Collects the record (20) data messages in its scope plus the scope's
 *    accumulation baselines (see selectRecordsInScope — T29 bounded scope).
 * 3. Runs the aggregator's recalcSummary (SPEC §7 name rule + the T29
 *    accumulation-aware `total`, fed `options.accumulatedBaselines`). If it
 *    throws (e.g. the overflow RangeError), every partially rewritten field is
 *    reverted to its snapshot state and the error is rethrown — the failure
 *    is atomic.
 * 4. Every field the aggregator actually rewrote (diffed against the
 *    snapshot) is spliced into `msg.raw` at the T13 layout-walk offsets
 *    (applyFieldEdit) and the message is marked dirty — exactly when at
 *    least one field was rewritten; otherwise the message stays byte-
 *    identical and undirty.
 *
 * @param {object} fitFile
 * @param {number} msgIndex
 * @param {number} expectedType 18 (session) or 19 (lap).
 * @param {string} label 'session' | 'lap'.
 * @param {string} fnName 'recalcSession' | 'recalcLap' (for error messages).
 * @returns {object} the summary data message (same reference).
 * @throws {TypeError} on a missing/malformed fitFile, a non-data message, or
 *   a message of the wrong global type.
 * @throws {RangeError} on an out-of-range msgIndex, an inconsistent message
 *   layout (from applyFieldEdit), or the aggregator's overflow RangeError
 *   (after reverting any partial field changes).
 */
function recalcSummaryInScope(fitFile, msgIndex, expectedType, label, fnName) {
  if (!fitFile || typeof fitFile !== 'object') {
    throw new TypeError('editor: fitFile is required (an object with a messages[] array)');
  }
  if (!Array.isArray(fitFile.messages)) {
    throw new TypeError('editor: fitFile.messages must be an array');
  }
  if (!Number.isInteger(msgIndex) || msgIndex < 0 || msgIndex >= fitFile.messages.length) {
    throw new RangeError(`editor: msgIndex ${msgIndex} is out of range [0, ${fitFile.messages.length - 1}]`);
  }
  const msg = fitFile.messages[msgIndex];
  if (!isDataMessage(msg)) {
    throw new TypeError(
      `editor: messages[${msgIndex}] is not a data message; ${fnName} requires a ${label} (type ${expectedType}) data message`
    );
  }
  const mt = typeof msg.definition.messageType === 'number' ? msg.definition.messageType : null;
  if (mt !== expectedType) {
    throw new TypeError(
      `editor: messages[${msgIndex}] is not a ${label} (message type ${
        mt === null ? 'unknown' : `0x${mt.toString(16).padStart(4, '0')}`
      }); ${fnName} requires a ${label} (type ${expectedType})`
    );
  }

  const scope = selectRecordsInScope(fitFile, msgIndex);
  const snapshot = snapshotFields(msg);
  try {
    recalcSummary(msg, scope.records, { accumulatedBaselines: scope.baselines });
  } catch (err) {
    // Atomic failure: revert any partially rewritten fields, then rethrow.
    restoreChangedFields(msg, snapshot);
    throw err;
  }
  for (const i of changedFieldIndices(msg, snapshot)) {
    const field = msg.fields[i];
    // applyFieldEdit splices field.rawBytes into msg.raw at the layout-walk
    // offset, refreshes rawBytes/rawValue/value, and marks the message dirty.
    applyFieldEdit(fitFile, msgIndex, field, field.rawBytes, field.rawValue, field.value);
  }
  return msg;
}

/**
 * Recalculate a session (18) summary from the records in its scope: the
 * record (20) data messages the session summarizes — T29 BOUNDED scope
 * (SPEC §7 "Record scope"): timestamp-region selection bounded at the nearest
 * preceding session (message-order fallback without timestamps), baseline 0
 * for accumulated fields (a new activity resets the odometer; no preceding
 * session ⇒ activity start). Runs the SPEC §7 name rule (aggregator),
 * splices the rewritten fields into the session message's `raw`, and marks
 * ONLY the session message dirty (exactly when at least one field was
 * rewritten). An overflow (a reduced value that does not fit the summary
 * field's wire type) throws the aggregator's RangeError after reverting any
 * partial field changes.
 *
 * @param {object} fitFile a parsed FitFile (SPEC §5.4).
 * @param {number} sessionMsgIndex index into fitFile.messages of the session
 *   data message to recalculate.
 * @returns {object} the mutated session data message (same reference).
 * @throws {TypeError} on a missing/malformed fitFile, a non-data message, or
 *   a message that is not a session (type 18).
 * @throws {RangeError} on an out-of-range msgIndex, an inconsistent message
 *   layout, or the aggregator's overflow RangeError.
 */
export function recalcSession(fitFile, sessionMsgIndex) {
  return recalcSummaryInScope(fitFile, sessionMsgIndex, SESSION_MESSAGE_TYPE, 'session', 'recalcSession');
}

/**
 * Recalculate a lap (19) summary from the records in its scope: T29 BOUNDED
 * scope (SPEC §7 "Record scope") — the records between the nearest preceding
 * lap (or the intervening session's activity boundary, when a session
 * separates them) and the lap itself; accumulated fields reduce from the
 * scope baseline (the last odometer value at/before the boundary). Same
 * contract as recalcSession (see its JSDoc), for laps.
 *
 * @param {object} fitFile a parsed FitFile (SPEC §5.4).
 * @param {number} lapMsgIndex index into fitFile.messages of the lap data
 *   message to recalculate.
 * @returns {object} the mutated lap data message (same reference).
 * @throws {TypeError} on a missing/malformed fitFile, a non-data message, or
 *   a message that is not a lap (type 19).
 * @throws {RangeError} on an out-of-range msgIndex, an inconsistent message
 *   layout, or the aggregator's overflow RangeError.
 */
export function recalcLap(fitFile, lapMsgIndex) {
  return recalcSummaryInScope(fitFile, lapMsgIndex, LAP_MESSAGE_TYPE, 'lap', 'recalcLap');
}

/**
 * T29 — the number of record (20) messages in the scope of the summary at
 * `msgIndex` (the same bounded selection recalcSession/recalcLap use — see
 * selectRecordsInScope). Exported for the UI (tryRecalc surfaces an empty
 * scope as a friendly error instead of a silent no-op) and for tests.
 * @param {object} fitFile a parsed FitFile (SPEC §5.4).
 * @param {number} msgIndex index of the summary message.
 * @returns {number} record messages in scope.
 * @throws {TypeError} on a missing/malformed fitFile.
 * @throws {RangeError} on an out-of-range msgIndex.
 */
export function recordsInScopeCount(fitFile, msgIndex) {
  if (!fitFile || typeof fitFile !== 'object') {
    throw new TypeError('editor: fitFile is required (an object with a messages[] array)');
  }
  if (!Array.isArray(fitFile.messages)) {
    throw new TypeError('editor: fitFile.messages must be an array');
  }
  if (!Number.isInteger(msgIndex) || msgIndex < 0 || msgIndex >= fitFile.messages.length) {
    throw new RangeError(`editor: msgIndex ${msgIndex} is out of range [0, ${fitFile.messages.length - 1}]`);
  }
  return selectRecordsInScope(fitFile, msgIndex).records.length;
}

/**
 * Record (20) field numbers the FIT profile (v21.222) marks
 * `isAccumulated: true` (verified in-session): 5 `distance` (cumulative
 * odometer, m), 19 `totalCycles` (counter), 29 `accumulatedPower` (counter). They are
 * NOT per-sample values, so the SPEC §7 `total_*` sum rule must not reduce
 * them — applyLapMerge feeds recalcSummary shadow records with these fields
 * nulled (see the section header, rule 1).
 *
 * T29 (2026-12-05) cross-reference: profile.js now carries the same flag
 * (`isAccumulated: true` on record 5/19/29 — FIT-profile parity) and the aggregator
 * reduces `total_*` over an accumulated source as (last − baseline) — SPEC
 * §7 rule 2 amendment. This constant remains the EDITOR-side basis for scope
 * baselines: selectRecordsInScope extracts the last finite value of each of
 * these fields at/before a lap's scope boundary. applyLapMerge's shadow
 * nulling (rule 1) is unchanged — per-lap sums remain the merge semantics.
 */
export const ACCUMULATED_RECORD_FIELDS = new Set([5, 19, 29]);
