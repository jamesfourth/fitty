/**
 * Public entry / re-exports of the library surface (SPEC §4).
 *
 * T01 scaffold — every re-export below resolves at load time; the stub
 * functions themselves throw when called until their tasks land.
 */
export { parse, isFit, parseHeader, checkIntegrity } from './parser.js';
export { encode } from './encoder.js';
export { setField, deleteField, recalcSession, recalcLap } from './editor.js';
export { recalcSummary } from './aggregator.js';