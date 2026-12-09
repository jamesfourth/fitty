/**
 * T43 (REFACTOR.md §8.5 Phase B) — pure display-formatter leaf, extracted
 * UNCHANGED from ui.js (D1; comments travel). Hex / FIT-date / duration /
 * cell helpers used by the message table, the inspector and the profile
 * panels. FIT_EPOCH_OFFSET_SECONDS is OWNED here — whoever formats dates
 * imports it back (ui.js still does, inside renderProfile's fmtTick).
 *
 * DOM note: makeCell touches `document` only INSIDE its function body,
 * exactly as it did in ui.js — this module stays import-time side-effect
 * free (loadable in Node by the unit suite).
 * None of these symbols were part of the frozen §6 export surface of ui.js,
 * so ui.js re-imports them privately; no §6 re-export applies.
 */


/**
 * Seconds between the Unix epoch (1970-01-01) and the FIT epoch.
 *
 * FIT `date_time` fields are NOT Unix-epoch: per the FIT profile they are the
 * number of seconds since 1989-12-31T00:00:00Z (the "FIT epoch"). That is
 * exactly 631065600 s (~20 years) after the Unix epoch. JavaScript `Date` is
 * Unix-epoch based, so every rendered date must add this offset before
 * converting. See FIT profile "Working with Date Time Values".
 */
export const FIT_EPOCH_OFFSET_SECONDS = 631065600;

/**
 * Uppercase 4-digit zero-padded hex, e.g. 207 → "00CF", 20 → "0014".
 * (The `0x%04X` display format from the T11 spec.)
 * @param {number} v
 * @returns {string}
 */
export function hex4(v) {
  return v.toString(16).toUpperCase().padStart(4, '0');
}

/**
 * 2-digit uppercase hex, e.g. 253 → "FD", 1 → "01".
 * @param {number} v
 * @returns {string}
 */
export function hex2(v) {
  return v.toString(16).toUpperCase().padStart(2, '0');
}

/**
 * Space-separated uppercase hex for a byte sequence (e.g. "45 6F 4D 54");
 * empty/missing input → "".
 * @param {Uint8Array|number[]|null} bytes
 * @returns {string}
 */
export function bytesToHex(bytes) {
  if (!bytes || typeof bytes.length !== 'number') return '';
  const out = [];
  for (let i = 0; i < bytes.length; i++) {
    out.push((bytes[i] & 0xff).toString(16).toUpperCase().padStart(2, '0'));
  }
  return out.join(' ');
}

/**
 * Format a FIT-epoch timestamp as local `YYYY-MM-DD HH:MM:SS`; null/invalid → "—".
 * `fitEpochSeconds` is seconds since the FIT epoch (1989-12-31), so the fixed
 * FIT→Unix offset is added before building the (Unix-epoch based) Date.
 * @param {number|null} fitEpochSeconds
 * @returns {string}
 */
export function formatTs(fitEpochSeconds) {
  if (typeof fitEpochSeconds !== 'number' || !Number.isFinite(fitEpochSeconds)) return '—';
  const d = new Date((fitEpochSeconds + FIT_EPOCH_OFFSET_SECONDS) * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function makeCell(text) {
  const td = document.createElement('td');
  td.textContent = text;
  return td;
}

// --- T22 display helpers (pure) ----------------------------------------------

/**
 * T22 — elapsed-seconds formatter for the merged timeline: `H:MM:SS` (≥ 1 h)
 * or `M:SS`; non-finite/negative → "—".
 * @param {number|null} sec
 * @returns {string}
 */
export function fmtElapsed(sec) {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '—';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(ss)}` : `${m}:${p(ss)}`;
}

/**
 * T22 — local wall-clock `HH:MM:SS` from FIT-epoch seconds (merged-view info
 * line); null/invalid → "—".
 * @param {number|null} fitEpochSeconds
 * @returns {string}
 */
export function fmtClock(fitEpochSeconds) {
  if (typeof fitEpochSeconds !== 'number' || !Number.isFinite(fitEpochSeconds)) return '—';
  const d = new Date((fitEpochSeconds + FIT_EPOCH_OFFSET_SECONDS) * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * T22 — meters → "12.34 km" (≥ 1000 m) or "850 m"; non-finite → "—".
 * @param {number|null} m
 * @returns {string}
 */
export function fmtDistM(m) {
  if (typeof m !== 'number' || !Number.isFinite(m)) return '—';
  return m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m)} m`;
}

/**
 * T22 — number → display string with `digits` decimals (integers print bare);
 * non-finite → "—".
 * @param {number|null} v
 * @param {number} [digits]
 * @returns {string}
 */
export function fmtNum(v, digits = 1) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return Number.isInteger(v) ? String(v) : v.toFixed(digits);
}
