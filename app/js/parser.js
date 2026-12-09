/**
 * FIT parser — PERMANENT FACADE (REFACTOR.md D2/D3).
 *
 * The implementation was decomposed in T35 into the `parser/` submodules
 * (membership map + rationale: REFACTOR.md §8.1). This file keeps the stable
 * import path and the frozen 12-symbol export surface (§6, pinned permanently
 * by test/t48-modular-surface.js in T48):
 *
 *   parser/header.js      isFit, parseHeader, checkIntegrity (+ header constants, hex16)
 *   parser/definition.js  isDefinitionMessageByte, parseDefinitionMessage (+ definition constants)
 *   parser/values.js      scalar-decode primitives (decodeFieldValue + private readers)
 *   parser/data.js        framing: isDataMessageByte … expandBitPackedComponents
 *   parser/assemble.js    parse() whole-file assembly (+ TFE / signature constants)
 *
 * Depends on (through the submodules): buffer (endianness-aware reads), crc16
 * (FF01 CRC-16), profile (scale/offset + name lookup for decoded fields).
 * Nothing outside `parser/` should import the submodules directly — import
 * here. Do not add, remove, or rename exports without a task that says so.
 */

export { parse } from './parser/assemble.js';
export { isFit, parseHeader, checkIntegrity } from './parser/header.js';
export {
  isDefinitionMessageByte,
  parseDefinitionMessage,
} from './parser/definition.js';
export {
  isDataMessageByte,
  isCompressedTimestampByte,
  decodeMessageHeaderByte,
  readCompressedTimestamp,
  parseDataMessage,
  expandBitPackedComponents,
} from './parser/data.js';