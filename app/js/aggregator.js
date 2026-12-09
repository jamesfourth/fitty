/**
 * Prefix-rule summary recalculation (SPEC §7):
 * total_* → sum — EXCEPT accumulated sources, which reduce as
 * (last − baseline), avg_* → arithmetic mean, max_* → maximum, min_* →
 * minimum, start_* → first, end_* → last.
 *
 * T29 (SPEC §7 rule 2 amendment): when the matched record field is flagged
 * `isAccumulated: true` in the profile (a cumulative counter/odometer — record
 * fields 5 `distance`, 19 `totalCycles`, 29 `accumulatedPower`; FIT profile reference
 * parity), the `total` reduction is (last finite value in scope) − baseline
 * instead of a sum. The baseline comes from `options.accumulatedBaselines`
 * (keyed by RECORD field number, scaled units; default 0 = scope starts at
 * the activity start). The flag is PROFILE DATA — no field number is
 * special-cased in this module, so the no-hardcoding principle holds.
 *
 * No per-field hardcoding — the mapping is derived entirely from field names:
 * the summary field's profile name and every record field's profile name are
 * normalised camelCase → snake_case (profile.js names are camelCase, e.g.
 * `totalDistance`, while SPEC §7 states the rule in snake_case, e.g.
 * `total_distance`), the normalised summary name is split at its FIRST `_`,
 * the prefix selects the reduction, and the suffix must exactly match a record
 * field's normalised name.
 *
 * Value semantics (SPEC §7 rules 3 + 5, consistent with parser
 * `decodeFieldValue`):
 *   - Record values are reduced in SCALED units: value = raw/scale − offset
 *     with the record field's profile scale/offset. A record that lacks the
 *     matching field, or whose value is null (invalid sentinel), non-finite, or
 *     non-numeric, does not contribute.
 *   - The result is written back through the SUMMARY field's own profile
 *     scale/offset: raw = (result + offset) × scale. Integer base types round
 *     to the nearest integer (required for averages); the new rawBytes are
 *     re-encoded per the summary message definition's endianness.
 *   - field.value after the write follows the parser rule: null when the new
 *     raw is the base type's invalid sentinel, otherwise raw/scale − offset.
 *
 * NOT done here (the editor's job, T16):
 *   - marking the summary message `dirty`;
 *   - splicing the new field bytes into `msg.raw` (the file layout).
 * Untouched by design (lossless rule, SPEC §7 rule 4 + Constraint 3):
 *   - developer fields (regular and dev-block),
 *   - fields without a profile name,
 *   - names with no `_` prefix/suffix structure,
 *   - unrecognised prefixes,
 *   - summary fields with no matching record field,
 *   - summary fields with no finite record value to reduce,
 *   - summary fields that are size-0 or non-numeric base types.
 *
 * Errors:
 *   - TypeError: `summaryMesg` is not a data message (no `fields` array) or
 *     `recordMesgs` is not an array.
 *   - RangeError: a computed integer result does not fit the summary field's
 *     wire type (mirrors the editor's INT_BOUNDS validation; no silent wrap).
 *
 * T15 — implemented.
 *
 * Depends on: profile (name + scale/offset lookups only), strings
 * (shared toSnakeName — T55 dedup).
 */

import { getFieldInfo } from './profile.js';
import { toSnakeName } from './strings.js';

// --- base-type ids (SPEC §6.5; FIT profile base-type enum) --------------------
const BT_ENUM = 0x00;
const BT_SINT8 = 0x01;
const BT_UINT8 = 0x02;
const BT_SINT16 = 0x03;
const BT_UINT16 = 0x04;
const BT_SINT32 = 0x05;
const BT_UINT32 = 0x06;
const BT_FLOAT32 = 0x08;
const BT_FLOAT64 = 0x09;
const BT_UINT8Z = 0x0a;
const BT_UINT16Z = 0x0b;
const BT_UINT32Z = 0x0c;
const BT_SINT64 = 0x0e;
const BT_UINT64 = 0x0f;
const BT_UINT64Z = 0x10;

/** SPEC §7: the reduction prefixes the name rule recognises. */
const REDUCTION_PREFIXES = new Set(['total', 'avg', 'max', 'min', 'start', 'end']);

/** 64-bit wire values are capped at the double-precision safe range (editor convention). */
const MAX_ABS_64 = Number.MAX_SAFE_INTEGER;

/** [min, max] wire range for integer base types (mirror of the editor's INT_BOUNDS). */
const INT_BOUNDS = {
  [BT_ENUM]: [0, 0xff],
  [BT_SINT8]: [-0x80, 0x7f],
  [BT_UINT8]: [0, 0xff],
  [BT_SINT16]: [-0x8000, 0x7fff],
  [BT_UINT16]: [0, 0xffff],
  [BT_SINT32]: [-0x80000000, 0x7fffffff],
  [BT_UINT32]: [0, 0xffffffff],
  [BT_UINT8Z]: [0, 0xff],
  [BT_UINT16Z]: [0, 0xffff],
  [BT_UINT32Z]: [0, 0xffffffff],
  [BT_SINT64]: [-MAX_ABS_64, MAX_ABS_64],
  [BT_UINT64]: [0, MAX_ABS_64],
  [BT_UINT64Z]: [0, MAX_ABS_64],
};

/**
 * True when `raw` is the FIT "invalid" sentinel for `baseType` — an exact
 * mirror of the parser's `isInvalidRawValue` (uint8 0xFF, sint8 0x7F,
 * uint16 0xFFFF, sint16 0x7FFF, uint32 0xFFFFFFFF, sint32 0x7FFFFFFF,
 * uint64 2^64−1 as a Number (i.e. 2^64), sint64 2^63−1, z-types 0,
 * floats NaN, enum 0xFF). Decides whether the freshly written raw makes
 * `field.value` null, exactly as a re-parse would report.
 * @param {number} baseType
 * @param {number} raw
 * @returns {boolean}
 */
function isInvalidSentinel(baseType, raw) {
  switch (baseType) {
    case BT_ENUM:
    case BT_UINT8:
      return raw === 0xff;
    case BT_UINT8Z:
    case BT_UINT16Z:
    case BT_UINT32Z:
    case BT_UINT64Z:
      return raw === 0;
    case BT_SINT8:
      return raw === 0x7f;
    case BT_SINT16:
      return raw === 0x7fff;
    case BT_UINT16:
      return raw === 0xffff;
    case BT_SINT32:
      return raw === 0x7fffffff;
    case BT_UINT32:
      return raw === 0xffffffff;
    case BT_SINT64:
      return raw === 0x7fffffffffffffff;
    case BT_UINT64:
      return raw === 0xffffffffffffffff;
    case BT_FLOAT32:
    case BT_FLOAT64:
      return typeof raw === 'number' && Number.isNaN(raw);
    default:
      return false;
  }
}

/**
 * Encode a numeric wire value into exactly `size` bytes per `baseType` and
 * `endian`. Integer types must already be within INT_BOUNDS (the caller
 * validates first); 64-bit values are converted through BigInt (capped by the
 * caller at MAX_ABS_64). Floats accept any finite number (an average can
 * round-trip a fractional value into a float field).
 * @param {number} baseType
 * @param {number} raw
 * @param {'le'|'be'} endian
 * @param {number} size field size in bytes (≥ 1)
 * @returns {Uint8Array}
 * @throws {RangeError} for a non-numeric base type (string 0x07, byte 0x0d,
 *   unknown) — such fields are never writable targets.
 */
function encodeWireValue(baseType, raw, endian, size) {
  const le = endian === 'le';
  const bytes = new Uint8Array(size);
  const dv = new DataView(bytes.buffer);
  switch (baseType) {
    case BT_ENUM:
    case BT_UINT8:
    case BT_UINT8Z:
    case BT_SINT8:
      bytes[0] = raw & 0xff;
      return bytes;
    case BT_SINT16:
      dv.setInt16(0, raw, le);
      return bytes;
    case BT_UINT16:
    case BT_UINT16Z:
      dv.setUint16(0, raw, le);
      return bytes;
    case BT_SINT32:
      dv.setInt32(0, raw, le);
      return bytes;
    case BT_UINT32:
    case BT_UINT32Z:
      dv.setUint32(0, raw, le);
      return bytes;
    case BT_FLOAT32:
      dv.setFloat32(0, raw, le);
      return bytes;
    case BT_FLOAT64:
      dv.setFloat64(0, raw, le);
      return bytes;
    case BT_SINT64:
      dv.setBigInt64(0, BigInt(raw), le);
      return bytes;
    case BT_UINT64:
    case BT_UINT64Z:
      dv.setBigUint64(0, BigInt(raw), le);
      return bytes;
    default:
      throw new RangeError(
        `aggregator: base type 0x${baseType.toString(16).padStart(2, '0')} is not numeric ` +
        '(string 0x07, byte 0x0d, and unknown base types are raw-only, SPEC §8)'
      );
  }
}

/**
 * Recompute a summary message's fields from the record messages it summarizes.
 *
 * Pure name rule (SPEC §7): for every regular field of `summaryMesg` whose
 * profile name splits into a recognised prefix (total/avg/max/min/start/end)
 * plus a suffix that exactly matches a record field's profile name (after
 * camel→snake normalisation of both), the record values in scaled units are
 * reduced (sum / mean / maximum / minimum / first / last) and written back
 * through the summary field's own profile scale/offset. Everything else is
 * left untouched, so the lossless round-trip invariant holds.
 *
 * This function maintains the DECODED view only: it updates each computed
 * field's `rawValue`, `value` and `rawBytes`. It does NOT mark the message
 * dirty and does NOT splice `msg.raw` — that is the editor's job (T16), which
 * keeps the file layout untouched until an edit is committed.
 *
 * @param {object} summaryMesg session/lap DataMessage (SPEC §5.4 shape).
 * @param {object[]} recordMesgs record DataMessages it summarizes, in file order
 *   (`start_*`/`end_*` take the first/last finite value in this order).
 * @param {object} [options] T29 — `{ accumulatedBaselines }`: plain object keyed
 *   by RECORD FIELD NUMBER → baseline value (scaled units) for each accumulated
 *   field. A `total_*` field whose source record field carries `isAccumulated`
 *   reduces as (last finite value − baseline) instead of a sum. Default `{}`
 *   (baseline 0 — backward compatible: the T23 merge path and pre-T29 callers
 *   pass no options; the editor supplies scope baselines from
 *   `selectRecordsInScope`).
 * @returns {object} the summary message (mutated; same reference).
 * @throws {TypeError} when `summaryMesg` has no `fields` array or
 *   `recordMesgs` is not an array.
 * @throws {RangeError} when a computed integer result does not fit the
 *   summary field's wire type.
 */
export function recalcSummary(summaryMesg, recordMesgs, options = {}) {
  if (!summaryMesg || typeof summaryMesg !== 'object' || !Array.isArray(summaryMesg.fields)) {
    throw new TypeError('recalcSummary: summaryMesg must be a data message with a fields array');
  }
  if (!Array.isArray(recordMesgs)) {
    throw new TypeError('recalcSummary: recordMesgs must be an array');
  }

  // T29: accumulation baselines (SPEC §7 rule 2) — keyed by record field number,
  // scaled units. Non-object input degrades to {} (baseline 0 for every field).
  const baselines =
    options && typeof options === 'object' && options.accumulatedBaselines &&
    typeof options.accumulatedBaselines === 'object'
      ? options.accumulatedBaselines
      : {};

  const summaryDef = summaryMesg.definition;
  const summaryType =
    summaryDef && typeof summaryDef.messageType === 'number' ? summaryDef.messageType : null;
  const endian = summaryDef && summaryDef.endianness === 'be' ? 'be' : 'le';

  // One normalised-name index per record message: name → FIRST regular FieldData
  // carrying that name. Developer fields and fields without a profile name are
  // excluded. Empty for record messages that are malformed / unknown types.
  const recordNameIndexes = recordMesgs.map((rec) => {
    const index = new Map();
    if (!rec || !Array.isArray(rec.fields) || !rec.definition) return index;
    const recType = typeof rec.definition.messageType === 'number' ? rec.definition.messageType : null;
    if (recType === null) return index;
    for (const f of rec.fields) {
      if (f.isDeveloper || !f.def || typeof f.def.number !== 'number') continue;
      const info = getFieldInfo(recType, f.def.number);
      if (!info || typeof info.name !== 'string') continue;
      const name = toSnakeName(info.name);
      // T29: carry the field number + the profile's `isAccumulated` flag so the
      // total branch can apply the accumulation-aware reduction (SPEC §7 rule 2).
      if (!index.has(name)) {
        index.set(name, { field: f, number: f.def.number, accumulated: info.isAccumulated === true });
      }
    }
    return index;
  });

  for (const field of summaryMesg.fields) {
    if (field.isDeveloper || !field.def || typeof field.def.number !== 'number') continue;

    const info = summaryType !== null ? getFieldInfo(summaryType, field.def.number) : null;
    if (!info || typeof info.name !== 'string') continue; // no profile name → untouched

    const snake = toSnakeName(info.name);
    const us = snake.indexOf('_');
    if (us <= 0 || us >= snake.length - 1) continue; // no prefix/suffix structure → untouched
    const prefix = snake.slice(0, us);
    const suffix = snake.slice(us + 1);
    if (!REDUCTION_PREFIXES.has(prefix)) continue; // unrecognised prefix → untouched

    // Collect the scaled record values (parser semantics: value = raw/scale −
    // offset). Records lacking the field, or with a null (invalid sentinel) /
    // non-finite / non-numeric value, contribute nothing.
    const values = [];
    // T29: the FIRST contributing record's source entry — its field number keys
    // the baseline, its `isAccumulated` flag selects the reduction. (Every
    // record of a summary shares one message type in practice; a mixed-type
    // stream contributing two different field numbers for one suffix is out of
    // contract and takes the first contributor.)
    let source = null;
    for (const index of recordNameIndexes) {
      const src = index.get(suffix);
      if (!src) continue;
      const v = src.field.value;
      if (typeof v === 'number' && Number.isFinite(v)) {
        values.push(v);
        if (source === null) source = src;
      }
    }
    if (values.length === 0) continue; // no record data → untouched

    // SPEC §7 rule 2: the reduction selected by the prefix.
    let result;
    if (prefix === 'total') {
      if (source !== null && source.accumulated) {
        // T29 amendment: the source record field is a cumulative counter
        // (profile `isAccumulated`) — reduce as last − baseline, never sum.
        const baseline = baselines[source.number] ?? 0;
        result = values[values.length - 1] - baseline;
      } else {
        let s = 0;
        for (const v of values) s += v;
        result = s;
      }
    } else if (prefix === 'avg') {
      let s = 0;
      for (const v of values) s += v;
      result = s / values.length;
    } else if (prefix === 'max') {
      result = values[0];
      for (const v of values) if (v > result) result = v;
    } else if (prefix === 'min') {
      result = values[0];
      for (const v of values) if (v < result) result = v;
    } else if (prefix === 'start') {
      result = values[0];
    } else {
      result = values[values.length - 1]; // 'end'
    }

    // SPEC §7 rule 5: write back through the summary field's own scale/offset.
    const scale = typeof info.scale === 'number' && info.scale !== 0 ? info.scale : 1;
    const offset = typeof info.offset === 'number' ? info.offset : 0;
    const rawFloat = (result + offset) * scale;

    const baseType = typeof field.def.baseType === 'number' ? field.def.baseType : null;
    const size = Number.isInteger(field.def.size) && field.def.size > 0 ? field.def.size : 0;
    if (baseType === null || size === 0) continue; // not an encodable numeric target → untouched

    let raw;
    if (baseType === BT_FLOAT32 || baseType === BT_FLOAT64) {
      raw = rawFloat;
    } else {
      raw = Math.round(rawFloat);
      const bounds = INT_BOUNDS[baseType];
      if (!bounds || raw < bounds[0] || raw > bounds[1]) {
        throw new RangeError(
          `recalcSummary: ${info.name} result ${result} (raw ${raw}) does not fit ` +
          `base type 0x${baseType.toString(16).padStart(2, '0')} (range ${bounds ? bounds[0] : '?'}..${bounds ? bounds[1] : '?'})`
        );
      }
    }

    field.rawValue = raw;
    field.value = isInvalidSentinel(baseType, raw) ? null : raw / scale - offset;
    field.rawBytes = encodeWireValue(baseType, raw, endian, size);
  }

  return summaryMesg;
}