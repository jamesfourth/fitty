/**
 * T41 — dataprofile/laps.js (extracted unchanged from the old
 * app/js/dataprofile.js monolith; REFACTOR.md §8.4). Lap geometry, sport
 * resolution and merged-run grouping (T21/T22/T30).
 */

import { SPORT_FIELD, fieldNumber, isFiniteNumber } from './fields.js';

// --- dividerIndex -----------------------------------------------------------

/**
 * The index of the FIRST point whose `t` is at or after `lapTime` — i.e.
 * where a lap's divider line goes (the lap's START on the record stream).
 * For lap 1 (whose timestamp sits at/before the first record) this is 0.
 * When no point qualifies (lap after the last record) the LAST index is
 * returned; for an empty/invalid input, 0.
 *
 * @param {object[]} points [{ t, ... }, ...] in file order.
 * @param {number} lapTime the lap message's epoch seconds.
 * @returns {number} an index into `points` (0 when points is empty).
 */
export function dividerIndex(points, lapTime) {
  if (!Array.isArray(points) || points.length === 0) return 0;
  if (!isFiniteNumber(lapTime)) return 0;
  for (let i = 0; i < points.length; i++) {
    const t = points[i] && points[i].t;
    if (isFiniteNumber(t) && t >= lapTime) return i;
  }
  return points.length - 1;
}

// --- lapRegions -------------------------------------------------------------

/**
 * Per-lap record regions (T21): maps each lap (19) entry from
 * `buildProfileData` to the inclusive range of `points` (record points, file
 * order) that the lap covers.
 *
 * FIT lap semantics (verified on the sample file + the FIT profile reference's
 * profile, lap message 19): a lap's `timestamp` (field 253) is the moment the
 * lap ENDED; the lap's start is its field 2 (`startTime`) — which in a
 * well-formed file equals the previous lap's 253, and lap 1's start is the
 * ride start (the first record). Therefore:
 *
 *   region 0 (lap 1):   [first record, first record at/after lap 1's 253]
 *   region i (lap i+1): [first record at/after lap i's 253,
 *                        first record at/after lap i+1's 253]
 *
 * Each region: { label, t, startIdx, endIdx, startT, endT }
 *   t        — the lap's own 253 (its END time);
 *   startIdx — index into `points` where the region begins (inclusive);
 *   endIdx   — index into `points` where the region ends (inclusive);
 *   startT   — points[startIdx].t;  endT — points[endIdx].t.
 *
 * The record at/after which a lap's 253 falls is INCLUSIVE in the region.
 * Records after the LAST lap's 253 are NOT banded (they belong to an
 * unreported tail). When a lap's 253 is past every record (the sample's lap
 * 2: 1164926732 > last record 1164926728) the dividerIndex fallback puts
 * the region end at the last record, so in the sample the two regions tile
 * the whole record stream.
 *
 * Defensive clamps keep regions contiguous and ordered even for odd files:
 * startIdx ≥ previous region's endIdx (no overlap / no gaps between bands);
 * endIdx ≥ startIdx (a lap cannot end before it starts).
 *
 * Permissive: empty or non-array `points`/`laps` → `[]`; a null/missing lap
 * entry never throws (its times fall back to 0 / the previous lap).
 * Pure + deterministic: never mutates the inputs; two calls deep-equal.
 *
 * @param {object[]} points [{ t, elev, hr, speed }, ...] in file order (buildProfileData output).
 * @param {object[]} laps   [{ t, label, msg }, ...] in file order (buildProfileData output).
 * @returns {object[]} one region per lap, in file order ([] when either input is empty).
 */
export function lapRegions(points, laps) {
  if (!Array.isArray(points) || points.length === 0) return [];
  if (!Array.isArray(laps) || laps.length === 0) return [];

  const lapAt = (i) => (laps[i] && typeof laps[i] === 'object' ? laps[i] : { t: null, label: `Lap ${i + 1}` });

  const regions = [];
  let prevEnd = -1;
  for (let i = 0; i < laps.length; i++) {
    const lap = lapAt(i);
    const prev = i > 0 ? lapAt(i - 1).t : null;
    let startIdx = i === 0 ? 0 : dividerIndex(points, prev);
    let endIdx = dividerIndex(points, lap.t);
    if (startIdx < prevEnd) startIdx = prevEnd; // no overlap with the previous region
    if (endIdx < startIdx) endIdx = startIdx;   // a lap cannot end before it starts
    regions.push({
      label: lap.label != null ? lap.label : `Lap ${i + 1}`,
      t: lap.t,
      startIdx,
      endIdx,
      startT: points[startIdx].t,
      endT: points[endIdx].t,
    });
    prevEnd = endIdx;
  }
  return regions;
}

// --- T22: merged lap view (pure helpers) -------------------------------------
//
// An opt-in "merged" viewing mode: consecutive laps sharing the same sport
// become ONE run that reads like a single continuous lap. Everything here is
// a UI/data-access concern — the parsed FIT is never mutated.

// sport enum value → name, derived from the FIT profile's Sport
// enum (the goals-only "all" sentinel is excluded). Unknown values fall
// back to `sport N` in the UI.
const SPORT_NAMES = {
  0: "generic",
  1: "running",
  2: "cycling",
  3: "transition",
  4: "fitnessEquipment",
  5: "swimming",
  6: "basketball",
  7: "soccer",
  8: "tennis",
  9: "americanFootball",
  10: "training",
  11: "walking",
  12: "crossCountrySkiing",
  13: "alpineSkiing",
  14: "snowboarding",
  15: "rowing",
  16: "mountaineering",
  17: "hiking",
  18: "multisport",
  19: "paddling",
  20: "flying",
  21: "eBiking",
  22: "motorcycling",
  23: "boating",
  24: "driving",
  25: "golf",
  26: "hangGliding",
  27: "horsebackRiding",
  28: "hunting",
  29: "fishing",
  30: "inlineSkating",
  31: "rockClimbing",
  32: "sailing",
  33: "iceSkating",
  34: "skyDiving",
  35: "snowshoeing",
  36: "snowmobiling",
  37: "standUpPaddleboarding",
  38: "surfing",
  39: "wakeboarding",
  40: "waterSkiing",
  41: "kayaking",
  42: "rafting",
  43: "windsurfing",
  44: "kitesurfing",
  45: "tactical",
  46: "jumpmaster",
  47: "boxing",
  48: "floorClimbing",
  49: "baseball",
  50: "diving",
  51: "shooting",
  52: "winterSport",
  53: "grinding",
  54: "hiit",
  55: "videoGaming",
  56: "racket",
  57: "wheelchairPushWalk",
  58: "wheelchairPushRun",
  59: "meditation",
  60: "paraSport",
  61: "discGolf",
  62: "teamSport",
  63: "cricket",
  64: "rugby",
  65: "hockey",
  66: "lacrosse",
  67: "volleyball",
  68: "waterTubing",
  69: "wakesurfing",
  70: "waterSport",
  71: "archery",
  72: "mixedMartialArts",
  73: "motorSports",
  74: "snorkeling",
  75: "dance",
  76: "jumpRope",
  77: "poolApnea",
  78: "mobility",
  79: "geocaching",
  80: "canoeing",
};

/**
 * The FIT profile's name for a sport enum value, or null when the value is not a
 * known integer enum member (the UI then shows `sport N` / "unknown sport").
 * @param {*} sport
 * @returns {string|null}
 */
export function sportName(sport) {
  if (!Number.isInteger(sport)) return null;
  return Object.prototype.hasOwnProperty.call(SPORT_NAMES, sport) ? SPORT_NAMES[sport] : null;
}

/**
 * The sport (lap field 25) of a `buildProfileData` lap entry, as a finite
 * number, or null when absent/invalid or the entry has no message. T22's
 * merge key: only laps with the SAME finite sport value may merge; a null
 * sport (unknown) makes the lap its own singleton run (conservative).
 * @param {object|null} lap a lap entry ({ t, label, msg })
 * @returns {number|null}
 */
export function sportOf(lap) {
  if (!lap || typeof lap !== 'object' || !lap.msg || typeof lap.msg !== 'object') return null;
  return fieldNumber(lap.msg, SPORT_FIELD);
}

/**
 * T22 — group consecutive same-sport laps into merged "runs" on top of the
 * T21 `lapRegions` segmentation. One run per maximal consecutive stretch of
 * laps sharing the same finite sport value; a sport change (or an unknown
 * sport) always starts a new run, so runs never span a sport boundary.
 *
 * Each run:
 *   { sport, sportName, sportDisplay, firstLap, lastLap, lapIdxs, msgs,
 *     label, regions, startIdx, endIdx, startT, endT, boundaries }
 *     sport/sportName — the run's sport enum value + FIT-profile sport name (null when unknown);
 *                      sportDisplay — sportName, `sport N`, or "unknown sport";
 *     firstLap/lastLap — 1-based lap numbers (file order);
 *     lapIdxs        — indices into the input `laps` array;
 *     msgs           — the run's lap source messages (references);
 *     label          — "Laps N–M" (or "Lap N" for a singleton);
 *     regions        — the run's lapRegions entries (one per lap, in order);
 *     startIdx/endIdx/startT/endT — the merged span (first/last sub-region);
 *     boundaries     — the internal lap-boundary record times (sub-region
 *                      starts after the first); length = laps in run − 1.
 *
 * Merge key + sport fallback: a lap's own sport (field 25) is the key; when a
 * lap carries NO sport field — the common real-world pattern (the sample file's laps omit it; the sport lives on the session) — it inherits
 * `fallbackSport` when given. `fallbackSport` (T30) may be:
 *   - a NUMBER — one scalar fallback for every sport-less lap (today's
 *     behavior, unchanged);
 *   - an ARRAY aligned to `laps` — per-lap fallback (`array[i]` for
 *     `laps[i]`; non-finite entries → null);
 *   - a FUNCTION `(lap) => number|null` — per-lap fallback computed from the
 *     lap entry (exceptions count as null).
 * Per-lap precedence: the lap's own field 25 (sportOf) > the per-lap
 * fallback (array element / function result, when finite) > the scalar
 * fallback (when finite) > null. With none, the sport is unknown and the
 * lap forms its own singleton run (conservative: unknown sports never
 * merge). Per-SESSION resolution (nearest preceding session message) is the
 * caller's job — ui.js `lapSportFallbacks` (T30) supplies it as an array.
 *
 * Permissive: empty/non-array points or laps → []; null lap entries never
 * throw. Pure + deterministic: never mutates the inputs; two calls deep-equal.
 *
 * @param {object[]} points [{ t, elev, hr, speed }, ...] (buildProfileData output).
 * @param {object[]} laps   [{ t, label, msg }, ...] (buildProfileData output).
 * @param {number|Array<number|null>|Function|null} [fallbackSport] sport
 *        inherited by sport-less laps: a scalar number, an array aligned to
 *        `laps`, or `(lap) => number|null` (T30). Non-finite values are null.
 * @returns {object[]} runs, in file order.
 */
export function lapRuns(points, laps, fallbackSport = null) {
  if (!Array.isArray(points) || points.length === 0) return [];
  if (!Array.isArray(laps) || laps.length === 0) return [];

  const scalarFallback = typeof fallbackSport === 'number' && Number.isFinite(fallbackSport) ? fallbackSport : null;
  // Per-lap fallback (T30): an array aligned to `laps`, or a function of the
  // lap entry. Everything else (number, null, any other type) → no per-lap
  // fallback. Non-finite results (including fn exceptions) count as null.
  const perLapFallback = Array.isArray(fallbackSport)
    ? (i) => {
        const v = fallbackSport[i];
        return typeof v === 'number' && Number.isFinite(v) ? v : null;
      }
    : typeof fallbackSport === 'function'
      ? (i, lap) => {
          try {
            const v = fallbackSport(lap);
            return typeof v === 'number' && Number.isFinite(v) ? v : null;
          } catch {
            return null;
          }
        }
      : null;
  const effectiveSport = (lap, i) => {
    const s = sportOf(lap);
    if (s !== null) return s;
    if (perLapFallback) {
      const v = perLapFallback(i, lap);
      if (v !== null) return v;
    }
    return scalarFallback;
  };

  const regions = lapRegions(points, laps);
  const runs = [];
  let cur = null;
  for (let i = 0; i < laps.length; i++) {
    const lap = laps[i] && typeof laps[i] === 'object' ? laps[i] : null;
    const sport = effectiveSport(lap, i);
    const mergeable = sport !== null && cur !== null && cur.sport === sport;
    if (mergeable) {
      cur.lapIdxs.push(i);
      cur.msgs.push(lap.msg);
      cur.regions.push(regions[i]);
      cur.boundaries.push(regions[i].startT);
    } else {
      cur = {
        sport,
        sportName: sportName(sport),
        sportDisplay: sportName(sport) != null ? sportName(sport) : (sport !== null ? `sport ${sport}` : 'unknown sport'),
        lapIdxs: [i],
        msgs: [lap ? lap.msg : null],
        regions: [regions[i]],
        boundaries: [],
      };
      runs.push(cur);
    }
  }
  for (const run of runs) {
    const first = run.regions[0];
    const last = run.regions[run.regions.length - 1];
    run.firstLap = run.lapIdxs[0] + 1;
    run.lastLap = run.lapIdxs[run.lapIdxs.length - 1] + 1;
    run.label = run.lapIdxs.length > 1 ? `Laps ${run.firstLap}–${run.lastLap}` : `Lap ${run.firstLap}`;
    run.startIdx = first.startIdx;
    run.endIdx = last.endIdx;
    run.startT = first.startT;
    run.endT = last.endT;
  }
  return runs;
}
