// app/js/derivations.js — T31: recomputable merge metrics from the run's
// RETAINED records. Pure module, zero deps, Node-testable.
//
// Scope (tasks/T31.md rev 2.1):
//   - `normalizedPower(records)` — canonical WKO/Garmin definition, PINNED:
//     finite power samples in file order (null-power samples SKIPPED, never
//     zero-filled) → 30-SAMPLE moving average (1-sample stride; the device
//     convention on 1 s sampling — time-weighted windows were rejected: no
//     device anchor, and the sample-count window matches the device within
//     1.35 W on the bundled sample) → mean of w⁴ → 4th root.
//     Fewer than 30 samples → null (field left untouched).
//   - `totalWork(records)` — right-endpoint integration
//     Σ_{i<n−1} P_i × (ts_{i+1} − ts_i) + P_{n−1} × 1 s; samples without a
//     finite ts or power are skipped; empty → null. No device anchor exists
//     in the bundled sample (the field is absent there) — the formula is
//     unambiguous calculus, that is the justification.
//   - `intensityFactor(np, ftp)` — np / ftp when both finite and ftp > 0,
//     else null. Rev 2.1: lap field 36 does NOT exist (the lap profile skips
//     36; it is session-only), so this helper is EXPORTED + unit-tested but
//     NOT wired into applyLapMerge — session-level metric refresh is a parked
//     follow-up. No FTP lookup lives here or in editor.js.
//
// Input shape: RECORD (20) data messages — the same `runRecordMsgs` shape
// `applyLapMerge` already receives (parser FieldData with `.def.number` and
// decoded `.value`). Record field numbers used: 7 `power`, 253 `timestamp`.
// "Editor reconstruction from retained records" — the device computed its
// summaries on its native stream; values here are labeled as such and are
// never claimed byte-identical to device output (measured residuals on the
// bundled sample: lap NP 0.76 / 1.35 W).

/** Record (20) field numbers: power and timestamp. */
export const RECORD_POWER_FIELD = 7;
export const RECORD_TIMESTAMP_FIELD = 253;

/** NP moving-average window (sample count) — the pinned device convention. */
export const NP_WINDOW_SAMPLES = 30;

/**
 * The finite (power, timestamp) pairs of the record messages, in file order.
 * A sample contributes only when BOTH its power and its timestamp decode to
 * finite numbers; everything else is skipped (never zero-filled, never
 * gap-closed).
 * @param {object[]} records record (20) data messages, file order
 * @returns {Array<{power: number, ts: number}>}
 */
export function finitePowerSamples(records) {
  if (!Array.isArray(records)) return [];
  const out = [];
  for (const rec of records) {
    if (!rec || !Array.isArray(rec.fields)) continue;
    let power = null;
    let ts = null;
    for (const f of rec.fields) {
      if (!f || f.isDeveloper || !f.def) continue;
      if (f.def.number === RECORD_POWER_FIELD && typeof f.value === 'number' && Number.isFinite(f.value)) power = f.value;
      else if (f.def.number === RECORD_TIMESTAMP_FIELD && typeof f.value === 'number' && Number.isFinite(f.value)) ts = f.value;
    }
    if (power !== null && ts !== null) out.push({ power, ts });
  }
  return out;
}

/**
 * Normalized power (W) of a record run — the pinned WKO definition:
 * (mean of 30-sample-window means⁴)^(1/4). Returns null when fewer than 30
 * finite (power, ts) samples exist (the field is then left untouched).
 * @param {object[]} records record (20) data messages, file order
 * @returns {number|null}
 */
export function normalizedPower(records) {
  const samples = finitePowerSamples(records);
  const win = NP_WINDOW_SAMPLES;
  const n = samples.length;
  if (n < win) return null;
  // Running window sums keep the slide O(n); every window is exactly `win`
  // samples (1-sample stride over the compacted finite-power sequence).
  let sum = 0;
  for (let i = 0; i < win; i++) sum += samples[i].power;
  let sumOfFourthPowers = 0;
  let windows = 0;
  for (let i = 0; i + win <= n; i++) {
    if (i > 0) sum += samples[i + win - 1].power - samples[i - 1].power;
    const w = sum / win;
    sumOfFourthPowers += w * w * w * w;
    windows++;
  }
  return Math.pow(sumOfFourthPowers / windows, 0.25);
}

/**
 * Total work (J) of a record run — right-endpoint integration:
 * Σ_{i<n−1} P_i × (ts_{i+1} − ts_i) + P_{n−1} × 1 s over the finite
 * (power, ts) sequence. Empty → null.
 * @param {object[]} records record (20) data messages, file order
 * @returns {number|null}
 */
export function totalWork(records) {
  const samples = finitePowerSamples(records);
  const n = samples.length;
  if (n === 0) return null;
  let work = 0;
  for (let i = 0; i + 1 < n; i++) {
    work += samples[i].power * (samples[i + 1].ts - samples[i].ts);
  }
  work += samples[n - 1].power * 1; // last sample: 1 s convention
  return work;
}

/**
 * Intensity factor — np / ftp when both finite and ftp > 0, else null.
 * EXPORTED but NOT wired into applyLapMerge (rev 2.1: intensityFactor is a
 * SESSION field; the lap profile has none — session-level refresh is a
 * parked follow-up).
 * @param {number|null} np normalized power (W)
 * @param {number|null} ftp threshold power (W)
 * @returns {number|null}
 */
export function intensityFactor(np, ftp) {
  if (typeof np !== 'number' || !Number.isFinite(np)) return null;
  if (typeof ftp !== 'number' || !Number.isFinite(ftp) || ftp <= 0) return null;
  return np / ftp;
}