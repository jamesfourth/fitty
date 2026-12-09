/**
 * T41 — dataprofile/points.js (extracted unchanged from the old
 * app/js/dataprofile.js monolith; REFACTOR.md §8.4). Point extraction +
 * min/max time-bucket decimation (T20/T24).
 */

import { RECORD_TYPE, LAP_TYPE, SESSION_TYPE, ELEV_FIELD, HR_FIELD, SPEED_FIELD,
       timestampOf, fieldNumber, isFiniteNumber } from './fields.js';

// --- buildProfileData -------------------------------------------------------

/**
 * Shape a FitFile into the data-profile panel's input (T20).
 *
 *   { points, laps, session }
 *
 *   points[] — one entry per record (20) DATA message with a finite decoded
 *              timestamp (field 253), in FILE ORDER:
 *                { t, elev, hr, speed }
 *              t     — the record's epoch seconds;
 *              elev  — decoded altitude (field 2), null when absent/invalid;
 *              hr    — heart rate (field 3), null when absent/invalid;
 *              speed — speed (field 6), null when absent/invalid.
 *              Unknown files / other record layouts simply yield fewer or
 *              null fields.
 *
 *   laps[] — one per lap (19) DATA message with a finite timestamp, in file
 *            order: { t, label, msg } with label "Lap N" (1-based, file
 *            order) and `msg` = the source data message (object reference, so
 *            the renderer can match the selected inspector message exactly).
 *            NOTE: `t` is the lap's timestamp (253) — the moment the lap
 *            ENDED. The record range each lap covers is computed by
 *            lapRegions() (lap 1 starts at the first record; lap i starts
 *            where lap i−1 ended).
 *
 *   session — { t } of the FIRST session (18) DATA message's timestamp, or
 *            null when none.
 *
 * Does not mutate the input.
 *
 * @param {object} fitFile a parsed FitFile ({ messages: [...] }).
 * @returns {{points: object[], laps: object[], session: object|null}}
 * @throws {TypeError} when fitFile is not an object with a messages array
 *          (same convention as ui.buildRows).
 */
export function buildProfileData(fitFile) {
  if (!fitFile || typeof fitFile !== 'object' || !Array.isArray(fitFile.messages)) {
    throw new TypeError('buildProfileData: a FitFile (object with a messages[] array) is required');
  }
  const points = [];
  const laps = [];
  let session = null;

  for (const msg of fitFile.messages) {
    if (!msg || msg.kind !== 'data' || !msg.definition || typeof msg.definition !== 'object') continue;
    const type = msg.definition.messageType;
    if (type !== RECORD_TYPE && type !== LAP_TYPE && type !== SESSION_TYPE) continue;
    const t = timestampOf(msg);
    if (t === null) continue; // no finite timestamp → not plottable

    if (type === RECORD_TYPE) {
      points.push({ t, elev: fieldNumber(msg, ELEV_FIELD), hr: fieldNumber(msg, HR_FIELD), speed: fieldNumber(msg, SPEED_FIELD) });
    } else if (type === LAP_TYPE) {
      laps.push({ t, label: `Lap ${laps.length + 1}`, msg });
    } else if (session === null) {
      session = { t };
    }
  }

  return { points, laps, session };
}

// --- downsample -------------------------------------------------------------

/**
 * Min/max TIME-BUCKET decimation of a point series (T24 — the standard
 * dense-time-series envelope elevation charts draw): per time bucket the
 * FIRST-achieving min and max elevation point are kept, so the rendered ridge
 * carries full texture instead of T20's strict-extrema hunting (which
 * collapsed plateau-dominated, quantized altitude series to a handful of
 * vertices). Deterministic and pure: it never mutates `points` and returns a
 * new array above the cap.
 *
 *   - points.length ≤ maxPoints → IDENTITY: the same array reference.
 *   - Otherwise B = max(1, floor((maxPoints − 2) / 2)) time buckets over
 *     [t0, t1], t0 = points[0].t, t1 = points[n−1].t, span = t1 − t0.
 *     Bucket assignment is the ratio form (no iterative float width), clamped
 *     at BOTH ends so out-of-order t can never index outside the array:
 *       k = min(B − 1, max(0, floor((t − t0) · B / span))).
 *     span === 0 (every t equal) → every point lands in bucket 0.
 *   - Per bucket, considering ONLY points with finite `elev`: the min point
 *     and the max point (each the FIRST achiever in file order) are emitted
 *     in file order; min === max → a single vertex. A bucket with no
 *     finite-elev point emits NOTHING (recording gaps → no vertices; the
 *     polyline bridges them exactly as it bridges null elevations today).
 *   - points[0] and points[n−1] are ALWAYS included (dedup by object
 *     identity) and inserted in FILE ORDER — not appended (appending breaks
 *     the order guarantee whenever the first record is not bucket 0's
 *     extremum).
 *   - Output is strictly in file order and deterministic (two calls
 *     deep-equal).
 *   - Cap guarantee: output length ≤ maxPoints, ALWAYS. Worst-case bucket
 *     emission is 2B + 2 ≤ maxPoints for maxPoints ≥ 4; for maxPoints ∈ {2,
 *     3} — or any residual overflow — a deterministic uniform-stride
 *     fallback (endpoints included) takes over; maxPoints === 1 →
 *     [points[0]].
 *
 * Inherent to bucketing: a local extremum that is NOT its bucket's min/max
 * MAY be dropped — at display resolution a dropped wiggle is sub-bucket-wide.
 * TIME buckets (not index buckets) because x is linear in t, so equal-time
 * buckets ≈ equal pixel columns; index buckets would smear unevenly across
 * recording gaps.
 *
 * A point whose `elev` is not finite (null/absent) is never a bucket
 * extremum; a point whose `t` is not finite never lands in a bucket (the
 * endpoints are always kept regardless).
 *
 * @param {object[]} points [{ t, elev, hr, speed }, ...] in file order.
 * @param {number} maxPoints integer ≥ 1.
 * @returns {object[]} the downsampled points (same reference when ≤ cap).
 * @throws {TypeError} when points is not an array.
 * @throws {RangeError} when maxPoints is not an integer ≥ 1.
 */
export function downsample(points, maxPoints) {
  if (!Array.isArray(points)) {
    throw new TypeError('downsample: points must be an array');
  }
  if (!Number.isInteger(maxPoints) || maxPoints < 1) {
    throw new RangeError('downsample: maxPoints must be an integer >= 1');
  }

  const n = points.length;
  if (n <= maxPoints) return points; // identity (same reference)
  if (maxPoints === 1) return [points[0]]; // (the stride path divides by maxPoints − 1 → NaN here)

  // Min/max TIME-BUCKET envelope. Ratio-form bucket index, clamped at both
  // ends; span === 0 (or inverted) → everything in bucket 0; non-finite t →
  // k === −1, never bucketed.
  const t0 = points[0] ? points[0].t : NaN;
  const t1 = points[n - 1] ? points[n - 1].t : NaN;
  const span = t1 - t0;
  const B = Math.max(1, Math.floor((maxPoints - 2) / 2));
  const bucketOf = (t) => {
    if (!(span > 0)) return 0;
    const k = Math.floor(((t - t0) * B) / span);
    if (!Number.isFinite(k)) return -1;
    return k < 0 ? 0 : (k > B - 1 ? B - 1 : k);
  };

  // Per-bucket first-achiever min/max of the finite-elev points (strict <
  // and > keep the FIRST achiever in file order).
  const mnV = new Array(B).fill(Infinity);
  const mnI = new Array(B).fill(-1);
  const mxV = new Array(B).fill(-Infinity);
  const mxI = new Array(B).fill(-1);
  for (let i = 0; i < n; i++) {
    const p = points[i];
    const v = p ? p.elev : null;
    if (!isFiniteNumber(v)) continue; // null/invalid elevation is never an extremum
    const k = bucketOf(p.t);
    if (k < 0) continue;
    if (v < mnV[k]) { mnV[k] = v; mnI[k] = i; }
    if (v > mxV[k]) { mxV[k] = v; mxI[k] = i; }
  }

  // Kept indices: every bucket's min/max (min === max → the same index; the
  // set dedups) + the endpoints. Emitting by scanning i ascending gives
  // strictly file order with the endpoints INSERTED IN PLACE (never appended).
  const keep = new Set([0, n - 1]);
  for (let k = 0; k < B; k++) {
    if (mnI[k] >= 0) { keep.add(mnI[k]); keep.add(mxI[k]); }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep.has(i)) out.push(points[i]);

  // Cap guarantee: 2B + 2 ≤ maxPoints for maxPoints ≥ 4, so the bucket path
  // cannot overflow there; the stride fallback is the safety net for the tiny
  // caps {2, 3} and any residual overflow.
  if (out.length > maxPoints) {
    const seen = new Set();
    const o2 = [];
    for (let k = 0; k < maxPoints; k++) {
      const i = Math.round((k * (n - 1)) / (maxPoints - 1));
      if (seen.has(i)) continue;
      seen.add(i);
      o2.push(points[i]);
    }
    return o2;
  }
  return out;
}
