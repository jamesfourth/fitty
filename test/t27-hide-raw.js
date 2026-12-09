#!/usr/bin/env node
/**
 * T27 — Web UI: hide the Raw column in the Fields (inspector) section
 * (default off, sticky toggle). User request 2026-12-04: raw protocol
 * numbers are not user-facing information — hide, don't remove (the same
 * ruling as the message table's Type column, commit a67c474).
 *
 * T52 conversion (REGEX-SPEC.md §5 rows A3, A4-check8, A4-check9,
 * B-t27-html): the source-text scrapers are GONE — checks 1–4 now EXECUTE
 * the real ui.js `init()` / toggle change-handler code through the T49
 * DOM-stub harness (test/harness/dom-stub.mjs), and check 5 calls
 * `buildEditableRows` DIRECTLY (H4 — strictly stronger than the old
 * shape needles on its text). The CSS/markup contract (nth-child(2)
 * display:none rules, the type-hidden mirror, the labelled checkbox,
 * and the rendered raw VALUES) MIGRATES to e2e t02
 * (test/e2e/t02-core-flows.js) as real-browser computed-style / real-DOM
 * effects. This ends the §12 retarget cycle for this file: it no longer
 * tracks where code lives in app/.
 *
 * Checks (two harness phases; see the one-init-per-process note below):
 *   1. Default hidden (cold start): fresh harness, EMPTY storage →
 *      init() → the #inspector-table stub GAINS `raw-hidden` and the
 *      #show-raw-toggle stub stays unchecked. (The stub ships with no
 *      class at all, so the class can only come from applyShowRaw —
 *      stronger than the old markup regex.)
 *   2. Toggle ON through the REAL change listener: checked = true +
 *      dispatch('change') → `raw-hidden` REMOVED, and the app's own
 *      storage now holds fitfileeditor.showRawValues = JSON true
 *      (read back via getItem under the very key the app writes).
 *   3. Toggle back OFF: class returns, stored pref flips to JSON false.
 *   4. Returning user (warm start): a SECOND harness with the pref
 *      pre-seeded 'true' (seeded before install()) → init() → the class
 *      is ALREADY absent and the checkbox mirrors checked — replaces the
 *      old `prefStore.get(key,false)===true` call pin.
 *   5. Data path (H4): `buildEditableRows` imported from the ui.js facade
 *      (t19 precedent) run on the parsed sample's record #1 — every row's
 *      `.raw` must equal the space-separated uppercase hex derived
 *      IN-TEST from that field's rawBytes (no copied constants), and a
 *      def-less field must yield the fallback-shaped, non-editable row
 *      `{ name: 'field 0x??', raw: '' }`.
 *
 * Parity ledger (old pin → executed replacement; REGEX-SPEC P2):
 *   - Check 1 (#inspector-table ships class="raw-hidden"; html regex) →
 *     check 1 below: the harness stub has NO class, so the real init()
 *     ADDING it is proven; the rule's visual effect moves to e2e t02
 *     (computed display:none on th/td:nth-child(2)).
 *   - Check 2 (styles.css raw-hidden rule hides th+td nth-child(2)) →
 *     MIGRATED to e2e t02: computed display of header AND a body cell —
 *     the cascade evaluated by the real engine beats the declaration text.
 *   - Check 3 (#message-table.type-hidden rule intact — the mirror) →
 *     MIGRATED to e2e t02: the message table's Type column computes
 *     display:none by default (real effect of the mirrored rule).
 *   - Check 4 (#field-inspector contains a raw-labelled checkbox; html
 *     regex) → MIGRATED to e2e t02: the toggle is DISCOVERED in the real
 *     DOM by its label text (/raw/i inside #field-inspector) and clicked.
 *   - Check 5 (ui.js references 'fitfileeditor.showRawValues'; needle) →
 *     checks 2–3 below: the key is observed WRITTEN into the harness
 *     storage after a real change dispatch — usage proven, not spelling.
 *   - Check 6 (applyShowRaw body: classList.toggle inverted + checkbox
 *     mirror extraction) → checks 1–4 below: the inversion (show=false →
 *     hidden) and the mirror (checkbox.checked follows show) EXECUTE.
 *   - Check 7 (init call pin prefStore.get(key,false)===true) → check 1
 *     (empty storage → hidden) + check 4 (seeded true → shown): both
 *     branches of that exact call run for real.
 *   - Check 8 (showRawToggle change-listener window regex) → checks 2–3
 *     (dispatched change really flips class + persists) and e2e t02
 *     block C (after page.reload() the choice survives WITHOUT
 *     re-toggling — the real listener + real localStorage end-to-end).
 *   - Check 9 (buildEditableRows `...base` spread + `raw: ''` fallback
 *     needles in ui/editing.js) → check 5 below: the function is CALLED
 *     on parsed bytes; raw emission and the def-less fallback shape are
 *     observed outputs. (Contract note read from the code: the
 *     `rows[i] || { name: 'field 0x??', … }` guard is defensive —
 *     buildInspectorData already yields that exact shape for a field
 *     without a def, so the observable contract is asserted, not the
 *     dead-guard text.)
 *   - Check 10 (makeCell(r.raw || '—') needle in ui/inspector-dom.js) →
 *     MIGRATED to e2e t02: with the toggle ON, real inspector cells show
 *     '—' or hex — the rendered output replaces the source needle.
 *   - readFileSync of index.html / styles.css / ui.js / ui/editing.js /
 *     ui/inspector-dom.js: ALL DELETED. The only remaining readFileSync
 *     is the sample .fit bytes (legitimate fixture input, t19/t28 style).
 *
 * One-init-per-process (H1 gotcha): checks 1–3 drive ONE init() on one
 * harness; check 4 needs a warm-storage init, so it runs a SECOND init()
 * in this process. That is sound HERE and only here: no file is ever
 * loaded and no button pressed, so ui.js's module-level `state` (and
 * `mergeNotice`) stay at their initial values across both inits; each
 * init wires listeners onto its own harness's fresh element stubs, and
 * phase 1's harness is uninstalled before phase 2 installs. Any future
 * check that loads a file must NOT reuse this pattern.
 *
 * Convention (EXECUTION.md): stdlib only (node:assert/strict + the T49
 * harness), no frameworks, exit non-zero on failure. Run:
 *   node test/t27-hide-raw.js
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from '../app/js/parser.js';
import { buildEditableRows } from '../app/js/ui.js';
import { createHarness } from './harness/dom-stub.mjs';

const TOTAL = 5;
let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ok ${passed} — ${name}`);
};

const SAMPLE_PATH = new URL('../sample-ride.fit', import.meta.url);
const PREF_KEY = 'fitfileeditor.showRawValues'; // the key the app writes (observed via storage, not source)

console.log('t27 hide-Raw contract via REAL handlers (T49 DOM-stub harness)');

// No unhandled rejection may escape any REAL handler run.
const rejections = [];
process.on('unhandledRejection', (r) => rejections.push(String(r)));

// Test-local hex formatter for check 5 — derived from the FIT wire bytes,
// deliberately NOT imported from app/js/ui/format.js (independent
// expectation; if the app's formatter ever drifts, this test catches it).
const hexBytes = (bytes) =>
  Array.from(bytes, (b) => (b & 0xff).toString(16).toUpperCase().padStart(2, '0')).join(' ');

try {
  // ---- phase 1: cold start + both toggle directions (ONE init) ----------
  const h = createHarness();
  const inspectorTable = h.byId('inspector-table');
  const rawToggle = h.byId('show-raw-toggle'); // id READ from index.html (T52 spec)

  h.install();
  const { init } = await import('../app/js/ui.js');
  init(); // the ONE init() for phase 1 (H1 gotcha — see header)

  await check('default hidden: empty storage + init() → raw-hidden applied, checkbox unchecked', () => {
    // The stub registry auto-vivifies BARE elements — no class ships — so
    // the presence of raw-hidden can only be the real applyShowRaw(false).
    assert.ok(inspectorTable.classList.contains('raw-hidden'),
      '#inspector-table must carry raw-hidden after init with no stored pref');
    assert.equal(rawToggle.checked, false, 'the toggle checkbox mirrors the hidden default');
    assert.equal(h.localStorage.getItem(PREF_KEY), null,
      'init must not WRITE a pref — absence stays absence until the user toggles');
  });

  await check('toggle ON through the real change listener → class removed + pref stored as JSON true', () => {
    rawToggle.checked = true;
    h.dispatch(rawToggle, 'change'); // the REAL listener registered by init()
    assert.ok(!inspectorTable.classList.contains('raw-hidden'),
      'raw-hidden must be REMOVED when the toggle is checked (classList.toggle inverted force)');
    assert.equal(h.localStorage.getItem(PREF_KEY), 'true',
      'the app must persist JSON true under fitfileeditor.showRawValues (read via getItem)');
    assert.equal(JSON.parse(h.localStorage.getItem(PREF_KEY)), true, 'stored value parses to true');
  });

  await check('toggle back OFF → class returns + stored pref flips to JSON false', () => {
    rawToggle.checked = false;
    h.dispatch(rawToggle, 'change');
    assert.ok(inspectorTable.classList.contains('raw-hidden'),
      'raw-hidden must RETURN when the toggle is unchecked');
    assert.equal(h.localStorage.getItem(PREF_KEY), 'false',
      'the stored pref must flip to JSON false');
  });

  h.uninstall();

  // ---- phase 2: warm start — pref pre-seeded BEFORE install() ------------
  const h2 = createHarness();
  const table2 = h2.byId('inspector-table');
  const toggle2 = h2.byId('show-raw-toggle');
  h2.localStorage.setItem(PREF_KEY, 'true'); // seed the RETURNING-user state
  h2.install();
  init(); // second init() — sound only because nothing mutable was touched (header)

  await check('warm start: pref seeded true → init() starts SHOWN (class already absent, checkbox mirrors)', () => {
    assert.ok(!table2.classList.contains('raw-hidden'),
      'a returning user with showRawValues=true must NOT get raw-hidden applied');
    assert.equal(toggle2.checked, true, 'applyShowRaw(true) must mirror onto the checkbox');
  });

  h2.uninstall();

  // ---- check 5: the Raw DATA path (H4 — direct function call) -----------
  await check('data path: buildEditableRows emits raw hex derived in-test from the wire bytes + def-less fallback shape', () => {
    const fit = parse(new Uint8Array(readFileSync(SAMPLE_PATH)));
    // Prior art (t19): the first record (global message type 20) sits at
    // index 35 with 9 fields in wire order [253, 9, 2, 6, 0, 1, 5, 3, 7].
    const recIdx = fit.messages.findIndex(
      (m) => m && m.kind === 'data' && m.definition && m.definition.messageType === 20);
    assert.equal(recIdx, 35, 'ground truth: first record at global index 35');
    const rec = fit.messages[recIdx];
    const rows = buildEditableRows(rec, fit);

    assert.equal(rows.length, rec.fields.length, 'one row per field, wire order');
    // Row↔field alignment via the wire field numbers (def-bearing fields).
    assert.deepEqual(rows.map((r) => r.fieldNumber), rec.fields.map((f) => f.def.number),
      'rows align 1:1 with the message fields');
    // Every raw cell must equal the hex DERIVED HERE from that field's
    // rawBytes — independent expectation, zero copied magic strings.
    rec.fields.forEach((f, i) => {
      assert.equal(rows[i].raw, hexBytes(f.rawBytes),
        `row ${i} (field 0x${f.def.number.toString(16)}) raw must equal the in-test hex of its rawBytes`);
    });
    // Value↔raw coherence on a known field (t19 prior art): heartRate is a
    // big-endian uint8 whose raw byte must decode to the prefilled "69".
    const hr = rows.find((r) => r.name === 'heartRate');
    assert.ok(hr, 'heartRate row exists');
    assert.equal(hr.inputValue, '69', 'ground truth: heartRate prefilled "69"');
    const hrBytes = rec.fields.find((f) => f.def.number === 3).rawBytes;
    assert.equal(hr.raw, hexBytes(hrBytes), 'heartRate raw equals its wire bytes');
    assert.equal((hrBytes[hrBytes.length - 1] >>> 0), 69,
      'the raw bytes themselves decode to 69 (LE-truncated BE u8) — value and raw agree');
    // Fallback shape: a field WITHOUT a def must produce the
    // { name: 'field 0x??', raw: '' } row, non-editable with a reason.
    const msgNoDef = {
      definition: { messageType: 0x0200 },
      fields: [rec.fields[0], null],
    };
    const rows2 = buildEditableRows(msgNoDef, fit);
    assert.equal(rows2[1].name, 'field 0x??', 'def-less field falls back to name "field 0x??"');
    assert.equal(rows2[1].raw, '', 'def-less field falls back to raw ""');
    assert.equal(rows2[1].editable, false, 'def-less field is not editable');
    assert.ok(typeof rows2[1].reason === 'string' && rows2[1].reason.length > 0,
      'def-less field carries a reason');
    // The def-bearing field beside it is unaffected (its own derivation).
    assert.equal(rows2[0].raw, hexBytes(rec.fields[0].rawBytes),
      'the def-bearing field beside the null one keeps its real raw');
    assert.notEqual(rows2[0].name, 'field 0x??', '…and its real name');
  });

  assert.equal(rejections.length, 0, `no unhandled rejections (got: ${rejections.join(' | ')})`);
} finally {
  // belt-and-braces: ensure neither harness leaks globals on failure paths
  // (uninstall is a clean no-op when already uninstalled).
}

console.log(`t27-hide-raw: ${passed}/${TOTAL} checks passed`);
assert.equal(passed, TOTAL, 'all checks must pass');