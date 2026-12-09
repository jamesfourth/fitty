/**
 * Whole-file assembly: `parse()` — the message state machine that threads
 * local-type definitions and the compressed-timestamp chain base — plus the
 * permissive-profile heuristics (`isKnownMessage`, `isKnownBaseType`,
 * `looksLikeFit`) and the TFE / signature / local-type-count constants.
 *
 * Carved out of `app/js/parser.js` in T35 (membership map:
 * REFACTOR.md §8.1); `parser.js` remains the permanent facade. Original
 * task history for this concern:
 *   T08 — full-file assembly: `parse(bytes) → FitFile` walks the data section
 *   in order, threading localType definitions, the compressed-timestamp chain
 *   base, and a permissive-warnings array; the lossless raw-preservation
 *   invariant is `header + every msg.raw + fileCrc === bytes`.
 *   T23 — the chain base is the PREVIOUS message's resolvable timestamp (FIT
 *   semantics): seeded by a time-from-epoch message's field 0 and advanced by
 *   every message carrying a resolvable timestamp. (T07 resolved every
 *   compressed timestamp against the EARLIEST TFE instead; T23's merge
 *   renormalization requires the true previous-message chain.)
 */

import { parseHeader, checkIntegrity } from './header.js';
import { parseDefinitionMessage } from './definition.js';
import { parseDataMessage, TIMESTAMP_FIELD_NUMBER } from './data.js';
import { __messageNames, __baseTypeNames } from '../profile.js';

// Global message number of the time-from-epoch (TFE) message. T23: a TFE's
// field 0 SEEDS the compressed-timestamp chain base (FIT resolves relative
// seconds against the previous message's timestamp; a TFE is the canonical
// "previous timestamp" at a file start). (profile.js carries no global-129
// entry, so the sample ride has no TFE; only synthetic files exercise this.)
const TIME_FROM_EPOCH_MESG = 129;
// Within a TFE message, field 0 is the "local timestamp" (epoch seconds).
const TFE_FIELD = 0;
// The 4-byte ".FIT" dataType marker (also the min length for a valid file).
const FIT_SIGNATURE = 0x2e464954; // ".FIT" as a u32
// Local types 0..15 (the low nibble of a message header byte).
const NUM_LOCAL_TYPES = 16;

/**
 * True when `messageType` is a known global message type per the T04 profile
 * (SPEC §8: an unknown global message type is a permissive case — warn, but
 * still parse and preserve raw).
 * @param {number} messageType
 * @returns {boolean}
 */
function isKnownMessage(messageType) {
  return Object.prototype.hasOwnProperty.call(__messageNames, messageType);
}

/**
 * True when `baseType` is a known base type per the T04 profile (SPEC §8: an
 * unknown / unsupported base type is a permissive case — decode as raw bytes,
 * warn, preserve raw).
 * @param {number} baseType
 * @returns {boolean}
 */
function isKnownBaseType(baseType) {
  return Object.prototype.hasOwnProperty.call(__baseTypeNames, baseType);
}

/**
 * True when the buffer looks like the start of a FIT file (SPEC §6.1).
 *
 * Checks, in order: length ≥ 16 (14-byte header + 2-byte file CRC floor),
 * headerSize (byte 0) ∈ {12,14}, and the 4 bytes at offset 8 equal ".FIT".
 * Never throws; returns false for null / too-short / malformed input.
 *
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
function looksLikeFit(bytes) {
  if (!bytes || typeof bytes.length !== 'number') return false;
  if (bytes.length < 16) return false;
  const hs = bytes[0];
  if (hs !== 12 && hs !== 14) return false;
  // 4 bytes at offset 8, read little-endian (".FIT" = 0x2E 0x46 0x49 0x54).
  return (
    bytes[8] === 0x2e &&
    bytes[9] === 0x46 &&
    bytes[10] === 0x49 &&
    bytes[11] === 0x54
  );
}

/**
 * Parse a whole FIT file into the FitFile model (SPEC §5.2).
 *
 * Walks the data section in order, threading the active definition per local
 * type (0..15), the compressed-timestamp chain base (T23: the previous
 * message's resolvable timestamp, seeded by message-129 field 0), and a
 * permissive-warnings array. Definitions and data messages are kept
 * interleaved, in file order, in `messages[]`.
 *
 * **Permissive (SPEC §8) — never throws** on a conforming-but-odd file:
 * unknown global message types, unknown base types, developer-data fields,
 * size-0 variable-length fields, missing TFE, and CRC mismatches are all
 * recorded as warnings; the message's `raw` bytes are always preserved so the
 * encoder can round-trip untouched. Only a structurally impossible input
 * (null / not a byte sequence) returns a partial result with a warning rather
 * than throwing, and a malformed header that defeats `parseHeader` is
 * surfaced as a warning too.
 *
 * **Lossless invariant (SPEC §5.1):** concatenating the `header` bytes + every
 * `msg.raw` + the stored 2-byte `fileCrc` reproduces the original `bytes`
 * exactly — the T08 acceptance check for the sample ride.
 *
 * @param {Uint8Array} bytes the whole file.
 * @returns {object} FitFile per SPEC §5.2:
 *   { raw, header, messages, fileCrc, warnings }.
 */
export function parse(bytes) {
  const warnings = [];

  // --- input guard (the one case we do not attempt a full walk) ------------
  if (!bytes || typeof bytes.length !== 'number' || bytes.length === 0) {
    return {
      raw: bytes instanceof Uint8Array ? bytes : new Uint8Array(0),
      header: null,
      messages: [],
      fileCrc: null,
      warnings: ['parse: input is missing or not a non-empty byte sequence; returning an empty FitFile'],
    };
  }

  if (!looksLikeFit(bytes)) {
    warnings.push('parse: does not look like a FIT file (headerSize/.FIT signature check failed); still attempting to parse');
  }

  // --- header (SPEC §5.3) ---------------------------------------------------
  let header;
  try {
    header = parseHeader(bytes);
  } catch (err) {
    warnings.push(`parse: could not read the file header (${err.message}); stopping after a null header`);
    return { raw: bytes, header: null, messages: [], fileCrc: null, warnings };
  }

  // --- stored file CRC (last 2 bytes, little-endian; SPEC §6.7) ------------
  let fileCrc = null;
  if (bytes.length >= 2) {
    fileCrc = (bytes[bytes.length - 1] << 8) | bytes[bytes.length - 2];
  }

  // --- message state machine (SPEC §5.2, §6.2, §6.3, §6.4) -----------------
  const messages = [];
  const localDefs = new Array(NUM_LOCAL_TYPES).fill(null);
  // T23 — the compressed-timestamp chain base: the resolvable absolute
  // timestamp of the most recent message so far. A compressed timestamp
  // resolves against the PREVIOUS message's timestamp (FIT semantics), so the
  // base is seeded by a TFE's field 0 and advanced by every message with a
  // resolvable timestamp (a plain 253, a resolved compressed 253, or a TFE).
  // (T07 threaded the EARLIEST TFE for every message instead; with a single
  // TFE — the real-world case — the two models agree.)
  let chainBase = null;

  const dataStart = header.size;
  const dataEnd = header.size + header.dataSize;

  let pos = dataStart;
  // Guard: the walk may run to the data section's declared end, but never past
  // the actual buffer (a corrupt/short dataSize must not make us read OOB).
  const hardEnd = Math.min(dataEnd, bytes.length);

  while (pos < hardEnd) {
    const headerByte = bytes[pos];

    if (headerByte & 0x40) {
      // ---- definition message (bit 6 set, bit 7 clear) --------------------
      let def;
      try {
        def = parseDefinitionMessage(bytes, pos);
      } catch (err) {
        warnings.push(`parse: definition message at offset ${pos} failed to parse (${err.message}); stopping walk`);
        break;
      }
      localDefs[def.localType] = def;
      def.kind = 'definition'; // SPEC §5.4: FitMessage = Definition | Data
      messages.push(def);

      // SPEC §8: an unknown global message type (not in profile.js) is a
      // permissive case — the message is still parsed generically and its raw
      // bytes preserved (lossless), but we flag it.
      if (!isKnownMessage(def.messageType)) {
        warnings.push(
          `parse: unknown global message type 0x${def.messageType.toString(16)} (localType ${def.localType}); parsing generically, raw preserved`
        );
      }

      // Unknown base types on this definition (SPEC §8: permissive, warn).
      for (const f of def.fields) {
        if (!isKnownBaseType(f.baseType)) {
          warnings.push(
            `parse: unknown base type 0x${f.baseType.toString(16)} on field ${f.number} (message 0x${def.messageType.toString(16)}, localType ${def.localType}); decoding as raw bytes`
          );
        }
      }

      // Developer data fields (SPEC §8: parsed, raw kept, never re-derived; warn).
      if (Array.isArray(def.developerFields) && def.developerFields.length > 0) {
        warnings.push(
          `parse: developer data on message 0x${def.messageType.toString(16)} (localType ${def.localType}): ${def.developerFields.length} field(s); raw preserved`
        );
      }

      // Note: the TFE *value* lives in the corresponding data message (field 0);
      // it is captured in the data branch below, where it seeds/advances the
      // chain base (T23).
      pos += def.size;
      continue;
    }

    // ---- data message (bit 6 clear) ---------------------------------------
    const localType = headerByte & 0x0f;
    const def = localDefs[localType];
    if (!def) {
      // A data message before any definition for its local type: we cannot size
      // it, so we cannot walk further reliably. Record a warning and stop.
      warnings.push(`parse: data message at offset ${pos} (localType ${localType}) has no preceding definition; stopping walk`);
      break;
    }

    let data;
    try {
      data = parseDataMessage(bytes, pos, def, { timeFromEpoch: chainBase, warnings });
    } catch (err) {
      warnings.push(`parse: data message at offset ${pos} (localType ${localType}) failed to parse (${err.message}); stopping walk`);
      break;
    }
    data.kind = 'data'; // SPEC §5.4: FitMessage = Definition | Data
    messages.push(data);

    // T23 — advance the chain base: a TFE contributes its field 0; any other
    // data message contributes its own resolvable timestamp (field 253's
    // decoded value — absolute when plain, base+offset when the parser
    // resolved a compressed offset). Unresolvable/absent → the base stands.
    if (def.messageType === TIME_FROM_EPOCH_MESG) {
      const tfeField = (data.fields || []).find((f) => f.def.number === TFE_FIELD && !f.isDeveloper);
      if (tfeField && typeof tfeField.rawValue === 'number' && Number.isFinite(tfeField.rawValue)) {
        chainBase = tfeField.rawValue;
      }
    } else {
      const tsField = (data.fields || []).find((f) => f.def.number === TIMESTAMP_FIELD_NUMBER && !f.isDeveloper);
      if (tsField && typeof tsField.value === 'number' && Number.isFinite(tsField.value)) {
        chainBase = tsField.value;
      }
    }

    pos += data.raw.length;
  }

  // --- permissive integrity warnings (SPEC §8) -------------------------------
  // checkIntegrity returns a human-readable warning list (empty = consistent);
  // merge it so a single `warnings` array carries every non-fatal issue.
  warnings.push(...checkIntegrity({ raw: bytes, header, fileCrc }));

  return {
    raw: bytes,
    header,
    messages,
    fileCrc,
    warnings,
  };
}
