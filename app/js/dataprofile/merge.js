/**
 * T41 — dataprofile/merge.js (extracted unchanged from the old
 * app/js/dataprofile.js monolith; REFACTOR.md §8.4). Merged-timeline
 * splicing and merged scalar aggregates (T22).
 */

import { fieldNumber, isFiniteNumber } from './fields.js';

/**
 * T22 — remap a run's record points onto the MERGED timeline: each lap is
 * offset by the cumulative record-span duration of the laps before it (and
 * of all previous runs), so a merged run reads as one continuous lap and
 * joins have no artificial overlap or gap. The boundary record shared by two
 * adjacent regions is emitted exactly ONCE (with the later lap's offset
 * base it is the same instant: offset advances by the previous span). The
 * check is GLOBAL across runs: a run's first region shares its boundary
 * record with the previous run's last region exactly like adjacent laps do.
 *
 * Each output point: { t, elev, hr, speed } with `t` = merged seconds-from-
 * start (NOT wall-clock). Records after the last lap's region (the T21
 * "unreported tail") are not part of any run and are omitted, matching the
 * per-lap banding.
 *
 * Pure: never mutates `points`/`runs`; deterministic.
 *
 * @param {object[]} points [{ t, elev, hr, speed }, ...] (buildProfileData output).
 * @param {object[]} runs   lapRuns() output (runs in file order).
 * @returns {object[]} merged points ([] for empty/invalid inputs).
 */
export function spliceRuns(points, runs) {
  if (!Array.isArray(points) || points.length === 0) return [];
  if (!Array.isArray(runs) || runs.length === 0) return [];
  const out = [];
  let offset = 0;
  let lastIdx = -1; // the last point index emitted (regions share boundary records GLOBALLY: region i's endIdx === region i+1's startIdx, even across runs)
  for (const run of runs) {
    if (!run || !Array.isArray(run.regions)) continue;
    for (const region of run.regions) {
      if (!region || !Number.isInteger(region.startIdx) || !Number.isInteger(region.endIdx)) continue;
      // Skip the boundary record when this region starts exactly where the
      // previous one ended (it was already emitted with the earlier offset).
      const from = region.startIdx === lastIdx ? region.startIdx + 1 : region.startIdx;
      for (let i = from; i <= region.endIdx; i++) {
        const p = points[i];
        if (!p || typeof p !== 'object') continue;
        out.push({ t: offset + (p.t - region.startT), elev: p.elev, hr: p.hr, speed: p.speed });
      }
      lastIdx = Math.max(lastIdx, region.endIdx);
      const span = region.endT - region.startT;
      offset += Number.isFinite(span) && span > 0 ? span : 0;
    }
  }
  return out;
}

// --- T22: merged scalar aggregates -------------------------------------------

// Lap (19) fields merged by SUM (decoded values: field 7/8/52 s, 9 m, 41 J …).
const SUM_LAP_FIELDS = [
  [7, 'durationS'], [8, 'timerS'], [9, 'distanceM'], [10, 'cycles'],
  [11, 'calories'], [21, 'ascentM'], [22, 'descentM'], [41, 'workJ'], [52, 'movingS'],
];
// Lap fields merged by EXTREME (max) — plus their sample-based counterparts
// below (hr/speed/elevation prefer the record stream when samples exist).
const MAX_LAP_FIELDS = [[14, 'maxSpeed'], [16, 'maxHr'], [18, 'maxCadence'], [20, 'maxPower'], [43, 'maxAltitude']];
// Lap fields merged DURATION-WEIGHTED (weight = each lap's totalElapsedTime,
// field 7; a lap without a finite elapsed time gets weight 1 — equal share).
const AVG_LAP_FIELDS = [[13, 'avgSpeed'], [15, 'avgHr'], [17, 'avgCadence'], [19, 'avgPower'], [42, 'avgAltitude']];

/**
 * T22 — merged scalar aggregates for one `lapRuns` run. Rules (per the T22
 * spec):
 *   - sums:      durationS/timerS/distanceM/cycles/calories/ascentM/descentM/
 *                workJ/movingS — sum of the finite per-lap values;
 *   - extremes:  maxSpeed/maxHr/maxCadence/maxPower/maxAltitude — max of the
 *                finite per-lap values; for hr/speed/elevation the RECORD
 *                samples in the run's span win when any exist (recomputed from
 *                source, per spec), falling back to the lap fields;
 *                minElev/maxElev — sample extremes (null without samples);
 *   - averages:  avgHr/avgSpeed — mean of the finite record samples when any
 *                exist, else duration-weighted mean of the per-lap avg fields;
 *                avgCadence/avgPower/avgAltitude — duration-weighted means
 *                (no per-lap samples exist for these).
 * Any aggregate with no finite inputs is null (never NaN, never 0-by-accident).
 *
 * NOTE (%max fields): the lap message has no %max fields (they are session-
 * only), so none arise here; had one appeared it would merge as an extreme
 * (max) — documented per the spec's "document the choice" requirement.
 *
 * Pure: never mutates `points`/`run`; deterministic.
 *
 * @param {object[]} points [{ t, elev, hr, speed }, ...] (buildProfileData output).
 * @param {object} run a lapRuns() run (uses run.regions + run.msgs).
 * @returns {object} the aggregates (all keys present; values number|null).
 */
export function mergeRunAggregates(points, run) {
  const out = {};
  for (const [, key] of SUM_LAP_FIELDS) out[key] = null;
  for (const [, key] of MAX_LAP_FIELDS) out[key] = null;
  for (const [, key] of AVG_LAP_FIELDS) out[key] = null;
  out.avgHr = null; out.avgSpeed = null; // overwritten below (sample-preferred)
  out.minElev = null; out.maxElev = null;
  if (!run || !Array.isArray(run.msgs) || !Array.isArray(run.regions)) return out;

  const msgs = run.msgs.filter((m) => m && typeof m === 'object');
  const sumOf = (num) => {
    let s = 0; let n = 0;
    for (const m of msgs) { const v = fieldNumber(m, num); if (isFiniteNumber(v)) { s += v; n++; } }
    return n > 0 ? s : null;
  };
  const maxOf = (num) => {
    let mx = null;
    for (const m of msgs) { const v = fieldNumber(m, num); if (isFiniteNumber(v) && (mx === null || v > mx)) mx = v; }
    return mx;
  };
  const wavgOf = (num) => {
    let ws = 0; let wsum = 0;
    for (const m of msgs) {
      const v = fieldNumber(m, num);
      if (!isFiniteNumber(v)) continue;
      const el = fieldNumber(m, 7);
      const w = isFiniteNumber(el) && el > 0 ? el : 1;
      ws += v * w; wsum += w;
    }
    return wsum > 0 ? ws / wsum : null;
  };

  for (const [num, key] of SUM_LAP_FIELDS) out[key] = sumOf(num);
  for (const [num, key] of MAX_LAP_FIELDS) out[key] = maxOf(num);
  for (const [num, key] of AVG_LAP_FIELDS) out[key] = wavgOf(num);

  // Record samples across the run's span (regions tile startIdx..endIdx).
  const pts = Array.isArray(points) ? points : [];
  const from = run.regions[0] ? run.regions[0].startIdx : 0;
  const to = run.regions[run.regions.length - 1] ? run.regions[run.regions.length - 1].endIdx : -1;
  const hrs = []; const speeds = []; const elevs = [];
  for (let i = Math.max(0, from); i <= Math.min(to, pts.length - 1); i++) {
    const p = pts[i];
    if (!p) continue;
    if (isFiniteNumber(p.hr)) hrs.push(p.hr);
    if (isFiniteNumber(p.speed)) speeds.push(p.speed);
    if (isFiniteNumber(p.elev)) elevs.push(p.elev);
  }
  const mean = (a) => (a.length > 0 ? a.reduce((s, v) => s + v, 0) / a.length : null);
  const extreme = (a, f) => (a.length > 0 ? (f === 'min' ? Math.min(...a) : Math.max(...a)) : null);
  const avgHrSamples = mean(hrs);
  const avgSpeedSamples = mean(speeds);
  if (avgHrSamples !== null) out.avgHr = avgHrSamples;
  if (avgSpeedSamples !== null) out.avgSpeed = avgSpeedSamples;
  const maxHrSamples = extreme(hrs, 'max');
  if (maxHrSamples !== null) out.maxHr = maxHrSamples;
  const maxSpeedSamples = extreme(speeds, 'max');
  if (maxSpeedSamples !== null) out.maxSpeed = maxSpeedSamples;
  out.minElev = extreme(elevs, 'min');
  out.maxElev = extreme(elevs, 'max');
  return out;
}
