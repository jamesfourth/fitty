/**
 * T44 (REFACTOR.md §8.5 Phase B) — save trio leaf, extracted unchanged from
 * ui.js (D1; comments travel): save (encode), editedName, and triggerDownload.
 * Import: encode via the ../encoder.js facade (§9). save/editedName are
 * re-exported through the ui.js facade (frozen §6 surface, D3).
 * triggerDownload is NOT part of the §6 surface: ui.js's init() save-button
 * handler still calls it (the one remaining caller), so it is a module
 * EXPORT here for that wiring only — never re-exported from ui.js, never
 * imported anywhere else (traced 2026-12-06: zero other call sites).
 */

import { encode } from '../encoder.js';


// --- T12: save (encode + Blob download) -------------------------------------

/**
 * Encode the loaded FitFile into file bytes (T12).
 *
 * The pure half of "Save": runs `encode(fitFile)` (the T09 lossless
 * re-encoder) and returns the full file bytes — byte-for-byte identical to the
 * source for an unedited file. In the browser, init() wraps this in a Blob
 * download named via `editedName()`.
 *
 * @param {object} fitFile a parsed FitFile.
 * @returns {Uint8Array} the encoded file bytes.
 * @throws {TypeError} when fitFile is malformed (from encode) — including a
 *   dirty message that reEncodeDataMessage cannot rebuild (no definition).
 * @throws {RangeError} from encode on invalid header values, a dirty
 *   message that is not a DataMessage, or an inconsistent dirty-message
 *   layout (from the dirty re-encoder's own range checks).
 */
export function save(fitFile) {
  return encode(fitFile);
}

/**
 * Download name for a saved FIT file (T12): `<source>-edited.fit`.
 * "sample-ride.fit" → "sample-ride-edited.fit"; names that do not end in
 * ".fit" get "-edited.fit" appended as-is. Null/empty source falls back to
 * "file".
 * @param {string|null} sourceName
 * @returns {string}
 */
export function editedName(sourceName) {
  const name = typeof sourceName === 'string' && sourceName.length > 0 ? sourceName : 'file';
  const base = name.toLowerCase().endsWith('.fit') ? name.slice(0, name.length - 4) : name;
  return `${base}-edited.fit`;
}

/**
 * Trigger a browser download of `bytes` under `filename` (Blob + object URL).
 * Browser-only (uses document/Blob/URL) — never call from Node.
 * @param {Uint8Array} bytes
 * @param {string} filename
 */
export function triggerDownload(bytes, filename) {
  const blob = new Blob([bytes], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
