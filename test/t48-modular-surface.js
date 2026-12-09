/**
 * T48 — modular-decomposition closeout: pins the FROZEN EXPORT SURFACES.
 *
 * Why this file exists (REFACTOR.md D3): after the T35–T47 decomposition the
 * parent modules (`parser.js`, `editor.js`, `profile.js`, `dataprofile.js`,
 * `ui.js`) are permanent facades (D2) and their exported symbol lists are
 * part of the structural contract. Shrinking or renaming an export breaks the
 * suite or the app; adding one is allowed only when a task needs it. This
 * test turns that prose guarantee into an executable one: if any parent's
 * export set ever drifts, the suite goes red HERE first, with the exact
 * missing/extra symbol named.
 *
 * The canonical lists live in REFACTOR.md §6 ("Frozen export surfaces") —
 * the six constants below are transcribed exactly from there (document
 * order; comparison sorts both sides). UPDATE BOTH PLACES TOGETHER OR NOT AT
 * ALL: a sanctioned surface change must edit REFACTOR.md §6 AND this file in
 * the same commit.
 *
 * Also pinned (cheap drift alarm): the family submodule files exist at their
 * contracted paths (REFACTOR.md §5 layout). Existence only — extra sibling
 * files are not forbidden here, a MISSING contracted file is the bug this
 * guards against.
 *
 * Node-safety note: importing `ui.js` from Node is safe TODAY because no DOM
 * reference runs at module top level (t11 et al. already rely on this). If an
 * import-time DOM reference ever appears, that is a BUG TO FIX IN THE MODULE,
 * not to work around here.
 *
 * Convention (EXECUTION.md): stdlib node:assert/strict only, no frameworks,
 * exit non-zero on any failure.
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// §6 frozen surfaces — unchanged from REFACTOR.md §6 (document order).
// ---------------------------------------------------------------------------

const PARSER_SURFACE = [
  'parse', 'isFit', 'parseHeader', 'checkIntegrity',
  'isDefinitionMessageByte', 'parseDefinitionMessage', 'isDataMessageByte',
  'isCompressedTimestampByte', 'decodeMessageHeaderByte', 'readCompressedTimestamp',
  'parseDataMessage', 'expandBitPackedComponents',
]; // 12

const EDITOR_SURFACE = [
  'setField', 'deleteField', 'recalcSession', 'recalcLap',
  'recordsInScopeCount', 'renormalizeCompressedTimestamps', 'applyLapMerge',
]; // 7

const PROFILE_SURFACE = [
  'getMessageName', 'getBaseTypeName', 'getFieldInfo',
  '__messageNames', '__baseTypeNames', '__fieldInfo',
]; // 6

const DATAPROFILE_SURFACE = [
  'buildProfileData', 'downsample', 'dividerIndex',
  'lapRegions', 'sportName', 'sportOf', 'lapRuns', 'spliceRuns',
  'mergeRunAggregates', 'createPrefStore', 'profilePrefKey',
]; // 11

const UI_SURFACE = [
  'getSelection', 'getFitFile', 'loadFile', 'buildRows',
  'recordMsgsWithTs', 'regionRecordMsgs', 'fieldKeptIdentically',
  'unchangedMergeFields', 'lapSportFallbacks', 'init', 'buildInspectorData',
  'fieldEditability', 'buildEditableRows', 'messageCursor', 'trySetField',
  'tryDeleteField', 'tryRecalc', 'typeHasDirty', 'save', 'editedName',
]; // 20

const INDEX_SURFACE = [
  'parse', 'isFit', 'parseHeader',
  'checkIntegrity', 'encode', 'setField', 'deleteField', 'recalcSession',
  'recalcLap', 'recalcSummary',
]; // 10 (unchanged file — index.js is frozen since T01)

// ---------------------------------------------------------------------------
// 1. Export surfaces: sorted(Object.keys(module)) === sorted(§6 list).
//    Both sides sorted so the constants stay exact copies of §6's
//    document-order lists while the comparison stays order-insensitive;
//    deepStrictEqual on the sorted arrays still pins the EXACT set (count,
//    spelling, no extras — a stray `export default` shows up as 'default').
// ---------------------------------------------------------------------------

const expectations = [
  ['../app/js/parser.js', PARSER_SURFACE],
  ['../app/js/editor.js', EDITOR_SURFACE],
  ['../app/js/profile.js', PROFILE_SURFACE],
  ['../app/js/dataprofile.js', DATAPROFILE_SURFACE],
  ['../app/js/ui.js', UI_SURFACE],
  ['../app/js/index.js', INDEX_SURFACE],
];

for (const [relPath, frozen] of expectations) {
  const mod = await import(relPath); // static-style; facades are Node-safe
  const actual = Object.keys(mod).sort();
  const expected = [...frozen].sort();
  assert.equal(
    actual.length,
    frozen.length,
    `${relPath}: export count ${actual.length} != §6 list ${frozen.length}` +
      ` — surface change? Update REFACTOR.md §6 AND this file together,` +
      ` or revert the module.`,
  );
  assert.deepStrictEqual(
    actual,
    expected,
    `${relPath}: export surface drifted from REFACTOR.md §6 (D3).`,
  );
}

// ---------------------------------------------------------------------------
// 2. Family submodule files exist at their contracted paths (REFACTOR.md §5).
//    Anchored to THIS file so the test is CWD-independent.
// ---------------------------------------------------------------------------

const jsRoot = join(dirname(fileURLToPath(import.meta.url)), '..', 'app', 'js');

const FAMILY_FILES = {
  parser: ['header.js', 'definition.js', 'values.js', 'data.js', 'assemble.js'],
  editor: [
    'wire.js', 'field-edit.js', 'recalc.js', 'merge.js',
    'merge-fields.js', 'merge-timestamps.js',
  ],
  profile: ['names.js', 'field-info.js'],
  dataprofile: ['fields.js', 'points.js', 'laps.js', 'merge.js', 'prefs.js'],
  ui: [
    'format.js', 'rows.js', 'merge-resolution.js', 'inspector.js',
    'editing.js', 'save.js', 'profile-panel.js', 'table-panel.js',
    'inspector-dom.js',
  ],
};

for (const [family, files] of Object.entries(FAMILY_FILES)) {
  for (const file of files) {
    const abs = join(jsRoot, family, file);
    assert.ok(
      existsSync(abs),
      `contracted submodule missing: app/js/${family}/${file} — ` +
        `the §5 layout is part of the refactor contract (D2/D3); restore the ` +
        `file or update REFACTOR.md §5 + §6 + this test together.`,
    );
  }
}

console.log('t48: export surfaces EXACT (parser 12, editor 7, profile 6, ' +
  'dataprofile 11, ui 20, index 10) + 27 family submodule files present.');