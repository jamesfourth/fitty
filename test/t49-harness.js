#!/usr/bin/env node
/**
 * T49 — smoke test for the DOM-stub harness (test/harness/dom-stub.mjs):
 * proves the harness drives REAL handler code — every assertion below observes
 * APP-PRODUCED state (parsed rows rendered through renderTable, the raw
 * visibility class flipped by applyShowRaw, the pref key written through
 * createPrefStore), never a stub echo of what the test set directly.
 *
 * This is the regex-cleanup batch's capability gate (REGEX-SPEC.md §4 H1):
 * T50–T54 convert source-text pins into harness-driven behavioral tests, so
 * the harness itself must be proven against the real ui.js entry point first.
 *
 * Checks:
 *   1. install() + real `init()` against stubs — no throw (the auto-vivifying
 *      getElementById registry absorbs whatever ids init looks up).
 *   2. Cold-start control (storage EMPTY at init — this is the fresh-harness
 *      default branch, asserted BEFORE any toggle so no second init() is
 *      needed; H1 gotcha: one init() per process): `#inspector-table` carries
 *      `raw-hidden`, `#message-table` carries `type-hidden`, both toggles
 *      unchecked.
 *   3. Real load flow: picker.files = [makeFile(sample)]; await dispatch
 *      'change' (+ flush) → the REAL loadFile → parse → buildRows →
 *      renderTable chain ran: `#file-pick-name` shows the file name,
 *      `#message-table-body` gained <tr> children, getFitFile() holds the
 *      parsed file, Save… re-enabled, #load-error stays hidden. Plus the
 *      T28 wiring proof: clicking #file-pick-btn records a programmatic
 *      picker.click() (the real button handler ran).
 *   4. Real pref flow (toggle ids read from index.html: #show-raw-toggle →
 *      applyShowRaw/showRawPrefKey): checked=true + dispatch 'change' →
 *      `#inspector-table` LOSES `raw-hidden` AND h.localStorage holds
 *      key `fitfileeditor.showRawValues` (written through the real
 *      createPrefStore, JSON value).
 *   5. Negative controls: dispatch on a listener-less element resolves
 *      quietly (undefined); unknown-id byId does not crash the harness.
 *   6. uninstall() round-trips globalThis.document/localStorage/Blob/URL to
 *      their exact pre-install state (absent keys stay absent; Node's native
 *      URL comes back by reference).
 *
 * Convention (EXECUTION.md): stdlib node:assert/strict only, no frameworks,
 * exit non-zero on failure, CWD-independent via import.meta.url.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { createHarness } from './harness/dom-stub.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SAMPLE_NAME = 'sample-ride.fit';
const sampleBytes = new Uint8Array(readFileSync(join(here, '..', SAMPLE_NAME)));

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ok ${passed} — ${name}`);
};

const h = createHarness();

// Pre-install snapshot for the check-6 round-trip (absent-vs-present and the
// native URL reference both matter — Node exposes Blob/URL globally, not DOM).
const priorGlobals = {
  hasDocument: 'document' in globalThis,
  hasLocalStorage: 'localStorage' in globalThis,
  hasBlob: 'Blob' in globalThis,
  url: globalThis.URL,
};

let initExports; // imported AFTER install() so ui.js's top-level eval sees stubs
try {
  // --- 1. install + REAL init() --------------------------------------------
  await check('install() + real init() run headlessly against the stubs', async () => {
    h.install();
    initExports = await import('../app/js/ui.js');
    initExports.init(); // the page-script entry point — must not throw
  });

  // --- 2. cold-start defaults (empty storage = the fresh-harness branch) ----
  await check('cold start: raw-hidden + type-hidden applied by init(), toggles unchecked', () => {
    assert.ok(
      h.byId('inspector-table').classList.contains('raw-hidden'),
      '#inspector-table must carry raw-hidden with no stored pref (applyShowRaw default)');
    assert.ok(
      h.byId('message-table').classList.contains('type-hidden'),
      '#message-table must carry type-hidden with no stored pref (applyShowTypes default)');
    assert.equal(h.byId('show-raw-toggle').checked, false, 'raw toggle unchecked at init');
    assert.equal(h.byId('show-types-toggle').checked, false, 'types toggle unchecked at init');
    assert.equal(h.localStorage.getItem('fitfileeditor.showRawValues'), null,
      'storage untouched until a toggle fires (nothing writes prefs at init)');
  });

  // --- 3. real load flow through the picker change handler -------------------
  await check('picker change → real loadFile→parse→renderTable: name, rows, state', async () => {
    const picker = h.byId('file-picker');
    const pickBtn = h.byId('file-pick-btn');
    picker.files = [h.makeFile(SAMPLE_NAME, sampleBytes)];
    const pending = h.dispatch(picker, 'change'); // async handler → its promise
    await pending;
    await h.flush(); // general idle drain on top of the awaited promise

    assert.equal(h.byId('file-pick-name').textContent, SAMPLE_NAME,
      '#file-pick-name shows the app-rendered file name (T28 wiring ran)');
    const rows = h.byId('message-table-body').querySelectorAll('tr');
    assert.ok(rows.length > 0, `table body must gain <tr> children, got ${rows.length}`);
    assert.ok(rows.every((tr) => tr.tagName === 'tr' && tr.dataset.type !== undefined),
      'every rendered row is a <tr> with the dataset.type the app sets');
    const fitFile = initExports.getFitFile();
    assert.ok(fitFile, 'getFitFile() returns the parsed file (module state updated by the handler)');
    assert.ok(Array.isArray(fitFile.messages) && fitFile.messages.length > 1000,
      `sample parses to a full message list, got ${fitFile.messages && fitFile.messages.length}`);
    assert.equal(h.byId('save-btn').disabled, false, 'Save… re-enabled after successful load');
    assert.equal(h.byId('load-error').hidden, true, 'no load error surfaced');

    // T28 wiring proof: the REAL button handler calls picker.click() — the
    // stub records it (this is why click() records AND fires).
    h.dispatch(pickBtn, 'click');
    assert.equal(picker.clicks.length, 1,
      '#file-pick-btn click handler invoked picker.click() exactly once');
  });

  // --- 4. real pref flow: raw toggle → class flip + pref key ---------------
  await check('raw toggle change → raw-hidden removed + fitfileeditor.showRawValues written', () => {
    const toggle = h.byId('show-raw-toggle'); // id read from index.html (#field-inspector label)
    const inspectorTable = h.byId('inspector-table');
    toggle.checked = true; // the USER gesture: tick the checkbox
    h.dispatch(toggle, 'change'); // the REAL applyShowRaw + prefStore.set handler
    assert.ok(!inspectorTable.classList.contains('raw-hidden'),
      'applyShowRaw(true) must remove raw-hidden (classList.toggle force semantics)');
    assert.equal(toggle.checked, true, 'checkbox state stays mirrored by applyShowRaw');
    assert.equal(h.localStorage.getItem('fitfileeditor.showRawValues'), 'true',
      'the pref key must be written through createPrefStore as JSON true');
  });

  // --- 5. negative controls --------------------------------------------------
  await check('negative controls: listener-less dispatch resolves quietly; unknown byId is safe', async () => {
    const orphan = h.makeElement('div');
    const result = await h.dispatch(orphan, 'change');
    assert.equal(result, undefined, 'dispatch with no listeners returns undefined (resolves quietly)');
    const ghost = h.byId('no-such-element-anywhere');
    assert.ok(ghost, 'auto-vivifying registry hands back a stub for ANY id');
    ghost.classList.toggle('x', true); // stubs are fully functional, not hollow
    assert.ok(ghost.classList.contains('x'));
    assert.equal(h.byId('no-such-element-anywhere'), ghost, 'byId memoizes');
  });
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  // --- 6. uninstall round-trip (runs even on failure — restore hygiene) -----
  h.uninstall();
  if (process.exitCode !== 1) {
    try {
      assert.equal('document' in globalThis, priorGlobals.hasDocument,
        'globalThis.document restored to its pre-install state');
      assert.equal('localStorage' in globalThis, priorGlobals.hasLocalStorage,
        'globalThis.localStorage restored to its pre-install state');
      assert.equal('Blob' in globalThis, priorGlobals.hasBlob,
        'globalThis.Blob restored to its pre-install state');
      assert.equal(globalThis.URL, priorGlobals.url,
        'globalThis.URL is the exact pre-install reference (Node native)');
      h.uninstall(); // twice-safe
      passed += 1;
      console.log(`  ok ${passed} — uninstall() round-trips document/localStorage/Blob/URL cleanly`);
      console.log(`t49-harness: PASS — ${passed}/6 checks; harness drives real init/load/pref handlers.`);
    } catch (err) {
      console.error(err);
      process.exitCode = 1;
    }
  }
}