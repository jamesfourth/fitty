/**
 * editor/merge-fields.js — merged-lap FIELD-VALUE derivation cluster
 * (T23 rule-2 classification/merging, T31 derivation support, shadow-record
 * preparation). Extracted unchanged from ../editor.js in T40; see
 * REFACTOR.md §8.2 (editor family map). Orchestration (applyLapMerge) lives
 * in ./merge.js; compressed-timestamp math in ./merge-timestamps.js.
 *
 * Import landings traced at the call sites (T40 design point 1):
 *   - ./wire.js — BT_* ids (WRITABLE_NUMERIC_BASE_TYPES), findRegularField
 *     (finiteFieldValue), writeWireValue/readBack/isInvalidSentinel/
 *     checkIntWireValue/check64WireValue (prepareFieldWrite encode path).
 *   - ../profile.js — getFieldInfo (prepareFieldWrite scale/offset encode).
 *   - ./recalc.js — ACCUMULATED_RECORD_FIELDS (shadowRecordsForMerge null-set).
 *   - ../strings.js — toSnakeName (shared camelCase → snake_case root leaf,
 *     T55 dedup; imported + re-exported here for the family).
 * Nothing here imports ../editor.js or ./merge.js (siblings never import the
 * facade or each other except merge.js -> merge-fields.js).
 */
import {
  BT_ENUM, BT_SINT8, BT_UINT8, BT_SINT16, BT_UINT16, BT_SINT32, BT_UINT32,
  BT_FLOAT32, BT_FLOAT64, BT_UINT8Z, BT_UINT16Z, BT_UINT32Z,
  BT_SINT64, BT_UINT64, BT_UINT64Z,
  findRegularField, writeWireValue, readBack, isInvalidSentinel,
  checkIntWireValue, check64WireValue,
} from './wire.js';
import { getFieldInfo } from '../profile.js'; // T23: profile scale/offset for merge writes (the parser's decode basis)
import { ACCUMULATED_RECORD_FIELDS } from './recalc.js'; // T23 rule 1: accumulated record fields nulled in shadows

/** Lap (19) field 7 = totalElapsedTime — the T22 duration-weight basis. */
const TOTAL_ELAPSED_FIELD = 7;

/** Base types prepareFieldWrite can encode (numeric; string/byte/unknown excluded). */
const WRITABLE_NUMERIC_BASE_TYPES = new Set([
  BT_ENUM, BT_SINT8, BT_UINT8, BT_SINT16, BT_UINT16, BT_SINT32, BT_UINT32,
  BT_FLOAT32, BT_FLOAT64, BT_UINT8Z, BT_UINT16Z, BT_UINT32Z,
  BT_SINT64, BT_UINT64, BT_UINT64Z,
]);

// T55 dedup: the toSnakeName body moved unchanged to the shared root leaf
// ../strings.js (L0 — the aggregator imports the same symbol from there);
// imported + re-exported here so editor/merge.js and any other in-family
// consumer keeps working unchanged (the family's public face for the symbol).
import { toSnakeName } from '../strings.js';
export { toSnakeName };

/**
 * T23 rule-2 classification of an UNTOUCHED (record-undelivable) lap field,
 * from its snake_case profile name: `total_*` → 'sum'; `max_*`/`min_*` →
 * 'max'/'min'; `avg_*` → 'avg' (duration-weighted); the `enhanced_` variants
 * (`enhanced_avg_*`, `enhanced_max_*`, `enhanced_min_*`) classify by their
 * stripped suffix. Returns null for the algorithmically DERIVED fields
 * (`normalized_power`, `total_work` — handled by the T31 derivation step in
 * applyLapMerge BEFORE this classifier runs, so they never reach here) and
 * everything else (keep the target's value: event, eventType, lapTrigger,
 * sport, intensity, leftRightBalance, timeIn*Zone — presentation-layer per
 * the 2026-12-05 user ruling — necLat/…, numLengths, activeTime,
 * wktStepIndex, metabolicCalories, … are not merged).
 * @param {string} snake normalised (snake_case) profile name
 * @returns {'sum'|'max'|'min'|'avg'|null}
 */
export function mergeFieldKind(snake) {
  if (snake.startsWith('total_')) return 'sum';
  if (snake.startsWith('max_')) return 'max';
  if (snake.startsWith('min_')) return 'min';
  if (snake.startsWith('avg_')) return 'avg';
  if (snake.startsWith('enhanced_')) {
    const rest = snake.slice('enhanced_'.length);
    if (rest.startsWith('avg_')) return 'avg';
    if (rest.startsWith('max_')) return 'max';
    if (rest.startsWith('min_')) return 'min';
  }
  return null;
}

/**
 * The finite decoded value of `msg`'s regular field `fieldNumber`, or null.
 * @param {object} msg a data message
 * @param {number} fieldNumber
 * @returns {number|null}
 */
export function finiteFieldValue(msg, fieldNumber) {
  const f = findRegularField(msg, fieldNumber);
  const v = f ? f.value : null;
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * T23 rule-2 reduction of one lap field across the run's lap messages:
 *   sum → Σ finite values; max/min → extreme; avg → duration-weighted mean
 *   (weight = each lap's field 7 totalElapsedTime when finite and > 0,
 *   else 1 — the T22 mergeRunAggregates rule).
 * Laps whose value is null/absent/non-finite do not contribute; when NO lap
 * carries a finite value the field is not mergeable (null).
 * @param {object[]} runLapMsgs the run's lap data messages (file order)
 * @param {number} fieldNumber
 * @param {'sum'|'max'|'min'|'avg'} kind
 * @returns {number|null}
 */
export function mergeLapFieldValues(runLapMsgs, fieldNumber, kind) {
  const vals = [];
  for (const lap of runLapMsgs) {
    const v = finiteFieldValue(lap, fieldNumber);
    if (v === null) continue;
    let w = 1;
    if (kind === 'avg') {
      const el = finiteFieldValue(lap, TOTAL_ELAPSED_FIELD);
      if (el !== null && el > 0) w = el;
    }
    vals.push({ v, w });
  }
  if (vals.length === 0) return null;
  if (kind === 'sum') {
    let s = 0;
    for (const x of vals) s += x.v;
    return s;
  }
  if (kind === 'max') {
    let m = vals[0].v;
    for (const x of vals) if (x.v > m) m = x.v;
    return m;
  }
  if (kind === 'min') {
    let m = vals[0].v;
    for (const x of vals) if (x.v < m) m = x.v;
    return m;
  }
  let ws = 0;
  let wsum = 0;
  for (const x of vals) { ws += x.v * x.w; wsum += x.w; }
  return wsum > 0 ? ws / wsum : null;
}

/**
 * T23 — record messages for recalcSummary with the ACCUMULATED record fields
 * (5 distance / 19 totalCycles / 29 accumulatedPower — FIT-profile reference
 * `isAccumulated: true`) nulled, so the SPEC §7 `total_*` rule cannot sum
 * cumulative counters into the merged lap (rule 1 in the section header).
 * Records carrying none of those fields pass through by reference; a cloned
 * record shares every other FieldData object (recalcSummary only READS the
 * records — it never mutates them).
 * @param {object[]} recordMsgs record (20) data messages, file order
 * @returns {object[]} shadow records (same length/order)
 */
export function shadowRecordsForMerge(recordMsgs) {
  return recordMsgs.map((rec) => {
    if (!rec || !Array.isArray(rec.fields)) return rec;
    let hasAccumulated = false;
    for (const f of rec.fields) {
      if (!f.isDeveloper && f.def && ACCUMULATED_RECORD_FIELDS.has(f.def.number) && f.value !== null && f.value !== undefined) {
        hasAccumulated = true;
        break;
      }
    }
    if (!hasAccumulated) return rec;
    return {
      ...rec,
      fields: rec.fields.map((f) => (
        !f.isDeveloper && f.def && ACCUMULATED_RECORD_FIELDS.has(f.def.number)
          ? { ...f, value: null }
          : f
      )),
    };
  });
}

/**
 * Prepare one decoded-value write for the merge core: encode `value` through
 * the field's PROFILE scale/offset (the parser's decode basis — the same
 * convention recalcSummary/aggregator uses; NOT setField's definition-based
 * inversion) into `size` bytes per the definition's base type/endianness,
 * then read the wire value back exactly as the parser would.
 *
 * Aggregator-consistent rounding: integers round to the nearest wire value
 * (averages are fractional by nature) and must fit the base type's range
 * (RangeError otherwise — the caller rolls back); floats write as-is. The
 * returned `decoded` is null when the wire value is the base type's invalid
 * sentinel, exactly as a re-parse would report.
 *
 * @param {object} msg the target data message (for its definition's message type)
 * @param {number} msgIndex (error messages only)
 * @param {object} field the FieldData to write
 * @param {number} value decoded value to encode
 * @returns {{newRaw: Uint8Array, newRawValue: number|bigint|string, decoded: number|string|null}}
 * @throws {RangeError} size-0 field, unusable endianness, non-finite value,
 *   non-writable base type, or an integer result outside the base type's range.
 */
export function prepareFieldWrite(msg, msgIndex, field, value) {
  const def = field.def;
  const size = Number.isInteger(def.size) && def.size >= 0 ? def.size : 0;
  if (size === 0) {
    throw new RangeError(`applyLapMerge: field ${def.number} in message ${msgIndex} has size 0 (variable-length); cannot write`);
  }
  const endianness = def.endianness;
  if (endianness !== 'le' && endianness !== 'be') {
    throw new RangeError(`applyLapMerge: field ${def.number} in message ${msgIndex} has no usable endianness (${String(endianness)})`);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`applyLapMerge: field ${def.number} requires a finite number, got ${String(value)}`);
  }
  const bt = def.baseType;
  if (!WRITABLE_NUMERIC_BASE_TYPES.has(bt)) {
    throw new RangeError(`applyLapMerge: field ${def.number} base type 0x${bt.toString(16).padStart(2, '0')} is not a writable numeric type`);
  }
  const info = getFieldInfo(msg.definition.messageType, def.number);
  const scale = info && typeof info.scale === 'number' && info.scale !== 0 ? info.scale : 1;
  const offset = info && typeof info.offset === 'number' ? info.offset : 0;
  const scaled = (value + offset) * scale;
  let raw;
  if (bt === BT_FLOAT32 || bt === BT_FLOAT64) {
    raw = scaled;
  } else {
    const rounded = Math.round(scaled);
    if (bt === BT_SINT64 || bt === BT_UINT64 || bt === BT_UINT64Z) {
      raw = check64WireValue(bt, rounded);
    } else {
      raw = checkIntWireValue(bt, rounded);
    }
  }
  const newRaw = new Uint8Array(size);
  writeWireValue(newRaw, 0, bt, raw, endianness, size);
  const newRawValue = readBack(bt, newRaw, endianness);
  const invalid = isInvalidSentinel(bt, newRawValue, newRaw, endianness);
  const decoded = invalid ? null : newRawValue / scale - offset;
  return { newRaw, newRawValue, decoded };
}
