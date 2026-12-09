/**
 * editor/merge-timestamps.js — T39: the T23 compressed-timestamp cluster
 * carved out of editor.js: FIT compressed-timestamp size maths,
 * packing, backward chain-base scans, and the save-merge renormalization
 * (`renormalizeCompressedTimestamps`). No behavior change; REFACTOR.md §3
 * D1–D3. `renormalizeCompressedTimestamps` is re-exported by ../editor.js
 * (the frozen §6 surface); the other exports are family-internal — the
 * residual merge code in editor.js imports them until T40 lands merge-fields.
 */

// Kernel (wire) symbols the moved code calls (import trace: T39).
import {
  TIMESTAMP_FIELD_NUMBER, isDataMessage, findRegularField,
  computeFieldOffsets, applyFieldEdit,
} from './wire.js';

/** Global message type of time-from-epoch (129) + its local-timestamp field. */
const TFE_MESSAGE_TYPE = 129;
const TFE_LOCAL_TIMESTAMP_FIELD = 0;

/**
 * The effective wire size of a compressed-timestamp form: 1/2/3 per the
 * definition's timestamp field size; the parser's 4-byte unsigned-LE fallback
 * for any other size (readCompressedTimestamp). Size 0 (non-standard, the
 * parser already warns) normalises to 4 as well.
 * @param {*} tsSize the definition's timestamp field `size`
 * @returns {number} 1 | 2 | 3 | 4
 */
export function normalizeCompressedSize(tsSize) {
  if (tsSize === 1 || tsSize === 2 || tsSize === 3) return tsSize;
  return 4;
}

/**
 * The largest unsigned offset the compressed form's width can carry: 7/12/20
 * bits for the standard 1/2/3-byte forms; 2^(8·size)−1 for the LE fallback
 * (size ≤ 6; beyond that unbounded — Number cannot represent it anyway).
 * @param {number} size normalised form size (normalizeCompressedSize)
 * @returns {number}
 */
export function compressedOffsetBounds(size) {
  if (size === 1) return 0x7f;
  if (size === 2) return 0x0fff;
  if (size === 3) return 0x0fffff;
  if (size >= 4 && size <= 6) return Math.pow(256, size) - 1;
  return Infinity;
}

/**
 * Pack a relative-seconds offset into the compressed-timestamp wire form —
 * the exact inverse of parser.readCompressedTimestamp and identical to
 * encoder.reEncodeDataMessage's 253 layout: 1 byte = 7-bit seconds; 2 bytes
 * = low byte + high nibble of byte 2; 3 bytes = two low bytes + high nibble
 * of byte 3; otherwise `size` bytes unsigned LE.
 * @param {number} secs non-negative integer offset
 * @param {number} tsSize the definition's timestamp field size
 * @returns {Uint8Array}
 */
export function packCompressedTimestamp(secs, tsSize) {
  if (tsSize === 1) {
    return Uint8Array.of(secs & 0x7f);
  }
  if (tsSize === 2) {
    return Uint8Array.of(secs & 0xff, ((secs >> 8) & 0x0f) << 4);
  }
  if (tsSize === 3) {
    return Uint8Array.of(secs & 0xff, (secs >> 8) & 0xff, ((secs >> 16) & 0x0f) << 4);
  }
  const size = normalizeCompressedSize(tsSize);
  const out = new Uint8Array(size);
  for (let b = 0; b < size; b++) {
    out[b] = Math.floor(secs / Math.pow(256, b)) % 256;
  }
  return out;
}

/**
 * The message's resolvable ABSOLUTE timestamp (epoch seconds), or null:
 * a TFE (129) contributes its field 0 (rawValue); any other data message
 * with a regular field 253 contributes that field's decoded `value` (the
 * absolute — a plain uint32 epoch, or the parser-resolved base+offset for a
 * compressed message; null when the parser could not resolve it). Definition
 * messages and messages without a timestamp contribute null. Mirrors the
 * chain-base advance in parser.parse() (T23).
 * @param {object} msg a FitMessage (SPEC §5.4)
 * @returns {number|null}
 */
export function messageTimestampOf(msg) {
  if (!isDataMessage(msg)) return null;
  const mt = typeof msg.definition.messageType === 'number' ? msg.definition.messageType : null;
  if (mt === TFE_MESSAGE_TYPE) {
    const f = findRegularField(msg, TFE_LOCAL_TIMESTAMP_FIELD);
    return f && typeof f.rawValue === 'number' && Number.isFinite(f.rawValue) ? f.rawValue : null;
  }
  const f = findRegularField(msg, TIMESTAMP_FIELD_NUMBER);
  return f && typeof f.value === 'number' && Number.isFinite(f.value) ? f.value : null;
}

/**
 * Scan backwards for the nearest resolvable absolute timestamp at or before
 * `fromIndex` (the chain base seed). Returns null when no message carries
 * one (a compressed offset then has no base — unresolvable).
 * @param {object} fitFile
 * @param {number} fromIndex
 * @returns {number|null}
 */
export function scanBackwardTimestamp(fitFile, fromIndex) {
  const end = Math.min(fromIndex, fitFile.messages.length - 1);
  for (let i = end; i >= 0; i--) {
    const ts = messageTimestampOf(fitFile.messages[i]);
    if (ts !== null) return ts;
  }
  return null;
}

/**
 * T23 — re-derive every effective-compressed timestamp offset at/after
 * `fromIndex` against the CURRENT previous-message chain, so a message-list
 * change (T23 merge deletions; callable on any edit) keeps every resolved
 * absolute timestamp intact through encode → re-parse.
 *
 * Why: the T14 encoder re-encodes a dirty compressed 253 from its stored
 * RELATIVE `rawValue`, while clean messages copy their original bytes — and
 * FIT resolves a compressed timestamp against the PREVIOUS message's
 * timestamp (parser.js T23 chain semantics). Deleting a message that was
 * somebody's chain base therefore invalidates every later effective-compressed
 * offset. This helper walks `fitFile.messages` from `fromIndex`, threading the
 * chain base (seeded by scanning backwards for the nearest resolvable
 * timestamp at/before `fromIndex − 1` — a plain 253 value, a resolved
 * compressed value, or a TFE field 0), and for each effective-compressed
 * message:
 *   - the parser could not resolve its 253 (value null) or no base exists →
 *     bytes left untouched, counted in `skipped`, warned;
 *   - newOffset = (resolved absolute − base); when it differs from the stored
 *     `rawValue` the message is re-written through applyFieldEdit (new packed
 *     bytes + rawValue + dirty flag) so the encoder re-encodes it;
 *   - newOffset negative or wider than the form's unsigned width (e.g. a
 *     compressed record left BETWEEN an earlier message and a later base after
 *     deletions) → RangeError: FIT compressed offsets are unsigned and the
 *     configuration is unrepresentable — the caller must reject the edit.
 * Plain 253 messages (absolute values) and TFEs only advance the base; they
 * are never rewritten. Uncompressed files are untouched by construction.
 *
 * Two-phase and atomic: PHASE 1 walks and validates everything (including
 * each planned message's layout) without mutating; PHASE 2 applies. A throw
 * therefore always happens before any mutation.
 *
 * @param {object} fitFile a parsed FitFile (SPEC §5.4) with `messages[]`.
 * @param {number} fromIndex first message index to walk (typically the index
 *   right after the target/first changed message).
 * @returns {{changed: number, skipped: number, warnings: string[]}} `changed`
 *   = messages re-written (dirty); `skipped` = unresolvable (warned, bytes
 *   untouched); `warnings` = the per-message notes.
 * @throws {TypeError} on a missing/malformed fitFile.
 * @throws {RangeError} on an out-of-range fromIndex, an inconsistent message
 *   layout, or an unrepresentable (negative / too-wide) compressed offset.
 */
export function renormalizeCompressedTimestamps(fitFile, fromIndex) {
  if (!fitFile || typeof fitFile !== 'object') {
    throw new TypeError('renormalizeCompressedTimestamps: fitFile is required (an object with a messages[] array)');
  }
  if (!Array.isArray(fitFile.messages)) {
    throw new TypeError('renormalizeCompressedTimestamps: fitFile.messages must be an array');
  }
  if (!Number.isInteger(fromIndex) || fromIndex < 0 || fromIndex > fitFile.messages.length) {
    throw new RangeError(`renormalizeCompressedTimestamps: fromIndex ${fromIndex} is out of range [0, ${fitFile.messages.length}]`);
  }

  const warnings = [];
  let skipped = 0;

  // --- PHASE 1: walk + validate (pure; nothing is mutated here) -------------
  let base = scanBackwardTimestamp(fitFile, fromIndex - 1);
  const plan = [];
  for (let i = fromIndex; i < fitFile.messages.length; i++) {
    const msg = fitFile.messages[i];
    if (!isDataMessage(msg)) continue; // definitions never carry a chain timestamp
    const tsField = findRegularField(msg, TIMESTAMP_FIELD_NUMBER);
    const effectiveCompressed = msg.compressedTimestamp === true && tsField !== null;
    if (!effectiveCompressed) {
      const ts = messageTimestampOf(msg);
      if (ts !== null) base = ts; // plain 253 / TFE: advance the chain, never rewrite
      continue;
    }
    const absolute = typeof tsField.value === 'number' && Number.isFinite(tsField.value) ? tsField.value : null;
    if (absolute === null) {
      skipped++;
      warnings.push(`renormalizeCompressedTimestamps: message ${i} (localType ${msg.localType}) has an unresolvable compressed timestamp (the parser could not resolve it) — bytes left untouched`);
      continue;
    }
    if (base === null) {
      skipped++;
      warnings.push(`renormalizeCompressedTimestamps: message ${i} (localType ${msg.localType}) — no chain base before it; bytes left untouched`);
      continue;
    }
    const tsDef = msg.definition.fields.find((f) => f.number === TIMESTAMP_FIELD_NUMBER);
    const tsSize = Number.isInteger(tsDef.size) && tsDef.size > 0 ? tsDef.size : 0;
    if (tsSize === 0) {
      // Non-standard (the parser already warns on such definitions): the
      // applyFieldEdit splice cannot target a size-0 field — leave + warn.
      skipped++;
      warnings.push(`renormalizeCompressedTimestamps: message ${i} (localType ${msg.localType}) has a non-standard timestamp field size (0) — bytes left untouched`);
      continue;
    }
    const size = normalizeCompressedSize(tsSize);
    const newOffset = absolute - base;
    const maxOffset = compressedOffsetBounds(size);
    if (newOffset < 0 || newOffset > maxOffset) {
      throw new RangeError(
        `renormalizeCompressedTimestamps: message ${i} (localType ${msg.localType}) would need a compressed timestamp offset of ${newOffset} (absolute ${absolute}, chain base ${base}) — outside the ${size}-byte form's unsigned range [0, ${maxOffset}]; FIT compressed offsets are unsigned, so this message list is unrepresentable`
      );
    }
    if (newOffset !== tsField.rawValue) {
      const { offsets, total } = computeFieldOffsets(msg);
      if (total !== msg.raw.length) {
        throw new RangeError(`renormalizeCompressedTimestamps: message ${i} layout is inconsistent (field walk ends at ${total} bytes, raw is ${msg.raw.length}); refusing`);
      }
      plan.push({
        index: i,
        msg,
        field: tsField,
        newRaw: packCompressedTimestamp(newOffset, tsSize),
        newRawValue: newOffset,
        decoded: absolute, // the resolved absolute is UNCHANGED — only the offset moves
      });
    }
    base = absolute; // the resolved absolute becomes the next message's base
  }

  // --- PHASE 2: apply (validated in phase 1; applyFieldEdit cannot throw) ---
  for (const p of plan) {
    applyFieldEdit(fitFile, p.index, p.field, p.newRaw, p.newRawValue, p.decoded);
  }

  return { changed: plan.length, skipped, warnings };
}
