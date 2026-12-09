#!/usr/bin/env node
/**
 * T28 — Web UI: file picker — one click target (button), no stray control,
 * visible filename. User-reported UI issue 2026-12-04: the native
 * `<input type="file">` shadow-DOM chrome (read as a stray checkbox) sat
 * between the visual button and the filename, all wrapped in a `<label>`
 * that made the WHOLE label a click target.
 *
 * T51 conversion (REGEX-SPEC.md §5 rows A1, A2, B-t28-html, B-t28-css): the
 * source-text scrapers are GONE — every check below EXECUTES the real ui.js
 * `init()` / picker change-handler code through the T49 DOM-stub harness
 * (test/harness/dom-stub.mjs). The asset-side contract (no-label markup,
 * button text/location, input attribute contract, clip-pattern CSS) MIGRATES
 * to e2e t01 (test/e2e/t01-smoke.js) as real-browser effects: the
 * filechooser click-target chain plus getAttribute/computed-style reads.
 *
 * Checks (one `init()` for the process — H1 gotcha — driving everything):
 *   1. Click-target chain: `click` on #file-pick-btn makes #file-picker
 *      record a programmatic click (harness `clicks` array) — the
 *      null-guarded button wiring EXECUTES (A1).
 *   2. Filename display, BOTH paths: an empty-files `change` resets
 *      #file-pick-name to 'No file chosen'; a chosen file's `change` shows
 *      its name SYNCHRONOUSLY, before `await loadFile` (A1).
 *   3. Pipeline outcome — table (A2): the body stub gains <tr> rows, the
 *      empty state hides, Save enables, the info line names the file.
 *   4. Pipeline outcome — profile (A2): the holder gains an <svg> child
 *      (structural only, REGEX-SPEC §7.4) and the profile empty state hides.
 *   5. Pipeline outcome — merge controls (A2): the merge toggle ENABLES
 *      (multi-lap sample) with aria-pressed 'false' and the chip slot stays
 *      reserved; save-merge stays disabled with its 'Turn on "Merge laps" …'
 *      hint; then the REAL toggle click flips pressed, renders the run chip,
 *      and persists the pref under `fitfileeditor.mergeLaps.ride.fit` — a key
 *      derived from `state.sourceName` (profilePrefKey), so the
 *      chosen-file → sourceName propagation is observed too.
 *
 * Parity ledger (old pin → executed replacement; REGEX-SPEC P2):
 *   - Check 1 (no <label> wraps #file-picker; html regex scan) → MIGRATED to
 *     e2e t01: the filechooser chain (clicking #file-pick-btn fires
 *     'filechooser' through the RENDERED input) plus
 *     `#file-picker.closest('label') === null` in a real-DOM read.
 *   - Check 2 (button existence/text/app-bar location; html regex) →
 *     MIGRATED to e2e t01: textContent === 'Open .fit file' and
 *     `closest('header.app-bar') !== null` in a real-DOM read (visibility
 *     was already asserted by the existing boot checks).
 *   - Check 3 (#file-pick-name default text; html regex) → MIGRATED to e2e
 *     t01 (pre-load textContent === 'No file chosen'); the unit side proves
 *     the APP WRITES that exact string on the bail path (check 2 below).
 *   - Check 4 (hidden-input attribute contract; html regex) → MIGRATED to
 *     e2e t01 real-DOM reads: type/accept/tabindex/aria-hidden attributes,
 *     `el.hidden === false` (the hidden ATTRIBUTE stays unused), and
 *     classList.contains('sr-only').
 *   - Check 5 (.sr-only clip-pattern CSS; css regex) → MIGRATED to e2e t01
 *     COMPUTED styles: position absolute, 1px × 1px, overflow hidden, and
 *     display ≠ none — the pattern's EFFECT evaluated by the real cascade.
 *     The legacy `clip`/`white-space` declarations have no computed-style
 *     equivalent worth pinning (clip computes to 'auto' in modern engines);
 *     their intent — invisible yet programmatically clickable — is proven
 *     STRONGER by the e2e chooser event: the dialog really opens.
 *   - Check 6 (.file-pick / .file-pick-name typography; css regex) →
 *     MIGRATED to e2e t01 computed styles: inline-flex, align-items center,
 *     gap > 0; and .file-pick-name's computed color/font-size EQUAL those of
 *     `#file-info` (the `.file-info` pairing the old needle itself named) —
 *     the shared var(--muted)/0.9rem values resolved by the cascade.
 *   - Check 8 needles (getElementById lookups; `if (pickBtn)` listener
 *     wiring) → check 1 below: dispatching a real click on the button stub
 *     records exactly ONE programmatic click on the picker stub.
 *   - Check 9 needles (pickName lookup; `textContent = file.name`;
 *     !file-bail reset) → check 2 below: both paths execute; the
 *     set-before-await ordering is additionally proven (name shows while the
 *     load is still pending) — stronger than the shape needle.
 *   - Check 10 (lazy change-handler extraction + 7 pipeline needles):
 *       n1 `const file = picker.files && picker.files[0];` → check 2 (both
 *         branches can only run if the expression reads files[0]).
 *       n2 `state.sourceName = file.name;` → check 5 (the persisted pref key
 *         `fitfileeditor.mergeLaps.ride.fit` is built FROM state.sourceName
 *         via profilePrefKey — its presence proves the propagation).
 *       n3 `const fitFile = await loadFile(file);` → checks 3–5 (the real
 *         sample bytes parse and render; a rejection would surface in
 *         #load-error, whose absence is asserted).
 *       n4 `renderTable(buildRows(fitFile));` → check 3 (<tr> rows in the
 *         body stub).
 *       n5 `renderProfile();` → check 4 (holder gains the <svg>).
 *       n6 `updateMergeBtn();` → check 5 (disabled flip, aria-pressed, chip
 *         slot reservation).
 *       n7 `updateSaveMergeBtn();` → check 5 (disabled + exact title).
 *     Additions STRONGER than the needles (no parity debt): #table-empty
 *     hidden, Save enabled, info-line text, chips render + persist on toggle.
 *   - readFileSync of index.html / styles.css / ui.js: ALL DELETED. The only
 *     remaining readFileSync is the sample .fit bytes (legitimate fixture
 *     input, same as t32).
 *
 * Environment seeding mirrors the STATIC index.html shipping states (merge/
 * save-merge buttons ship disabled; undo/chips-slot/info/errors ship hidden)
 * — environment setup, not app-logic mocking (P4). Deliberate exception:
 * #file-pick-name is NOT seeded to 'No file chosen' — starting from the
 * stub's empty string lets check 2 prove the handler WROTE the text rather
 * than observing an unchanged field.
 *
 * stdlib only (node:assert/strict + the T49 harness). Run:
 *   node test/t28-file-picker.js
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHarness } from './harness/dom-stub.mjs';

const TOTAL = 5;
let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ok ${passed} — ${name}`);
};

const SAMPLE_PATH = new URL('../sample-ride.fit', import.meta.url);
const sampleBytes = () => new Uint8Array(readFileSync(SAMPLE_PATH));
const CHOSEN_NAME = 'ride.fit'; // synthetic name; the BYTES are the real sample

console.log('t28 picker contract via REAL handlers (T49 DOM-stub harness)');

const h = createHarness();

// Static-markup shipping states (index.html dp-toolbar + error lines).
h.byId('save-btn').disabled = true;
h.byId('merge-laps-btn').disabled = true;
h.byId('save-merge-btn').disabled = true;
h.byId('undo-merge-btn').hidden = true;
h.byId('save-merge-error').hidden = true;
h.byId('merge-caveat').hidden = true;
h.byId('lap-chips-slot').hidden = true;
h.byId('lap-chips').hidden = true;
h.byId('data-profile-info').hidden = true;
h.byId('profile-stats').hidden = true;
h.byId('load-error').hidden = true;

const picker = h.byId('file-picker');
const pickBtn = h.byId('file-pick-btn');
const pickName = h.byId('file-pick-name');
const tableBody = h.byId('message-table-body');
const emptyEl = h.byId('table-empty');
const infoEl = h.byId('file-info');
const saveBtn = h.byId('save-btn');
const svgHolder = h.byId('data-profile-svg');
const profileEmpty = h.byId('data-profile-empty');
const mergeBtn = h.byId('merge-laps-btn');
const saveMergeBtn = h.byId('save-merge-btn');
const chipsSlotEl = h.byId('lap-chips-slot');
const chipsEl = h.byId('lap-chips');

// No unhandled rejection may escape any REAL handler run.
const rejections = [];
process.on('unhandledRejection', (r) => rejections.push(String(r)));

let loadPromise; // assigned in check 2; awaited by check 3

try {
  h.install();
  const { init } = await import('../app/js/ui.js');
  init(); // the ONE init() for this process (H1 gotcha)

  await check('click on #file-pick-btn drives picker.click() (sole click-target chain executes)', () => {
    h.dispatch(pickBtn, 'click');
    assert.equal(picker.clicks.length, 1,
      'the button handler must call picker.click() exactly once (harness records it)');
  });

  await check('filename display — both paths: bail resets to "No file chosen"; chosen file shows its name', () => {
    picker.files = [];
    h.dispatch(picker, 'change'); // synchronous bail path (no promise)
    assert.equal(pickName.textContent, 'No file chosen',
      'the !file branch must reset the display (from the unseeded empty stub)');

    picker.files = [h.makeFile(CHOSEN_NAME, sampleBytes())];
    loadPromise = h.dispatch(picker, 'change'); // async load pipeline
    assert.equal(pickName.textContent, CHOSEN_NAME,
      'the chosen name must show SYNCHRONOUSLY — before `await loadFile`');
  });

  await check('pipeline outcome — table: rows rendered, empty state hidden, Save enabled, info line names the file', async () => {
    await loadPromise;
    await h.flush();
    assert.ok(h.byId('load-error').hidden, 'no load error (the real sample parsed)');
    const trs = tableBody.querySelectorAll('tr');
    assert.ok(trs.length > 0, `message table body must gain <tr> rows (got ${trs.length})`);
    assert.equal(emptyEl.hidden, true, 'empty-state message hidden after load');
    assert.equal(saveBtn.disabled, false, 'Save enables on successful load');
    assert.ok(infoEl.textContent.startsWith(`${CHOSEN_NAME} \u2014 `)
      && infoEl.textContent.includes('data messages'),
      `info line must name the loaded file (got "${infoEl.textContent}")`);
  });

  await check('pipeline outcome — profile: SVG holder repopulated (structural), profile empty state hidden', () => {
    assert.ok(svgHolder.children.length > 0, 'data-profile holder must gain children (renderProfile)');
    assert.equal(svgHolder.children[0].tagName, 'svg', 'the child is the profile <svg> (§7.4: structure only)');
    assert.equal(profileEmpty.hidden, true, 'profile empty-state hidden after a successful render');
  });

  await check('pipeline outcome — merge controls reflect the loaded run state; toggle persists the sourceName-derived pref', () => {
    // updateMergeBtn post-load: the multi-lap sample IS mergeable.
    assert.equal(mergeBtn.disabled, false, 'merge toggle enabled for the multi-lap sample');
    assert.equal(mergeBtn.getAttribute('aria-pressed'), 'false', 'merge mode off by default');
    assert.equal(chipsSlotEl.hidden, false, 'chip slot reserved for a mergeable file');
    // updateSaveMergeBtn post-load: nothing selected yet.
    assert.equal(saveMergeBtn.disabled, true, 'save-merge disabled until a run is selected');
    assert.equal(saveMergeBtn.title, 'Turn on "Merge laps" and select a run to merge',
      'save-merge carries the selection hint');

    // The REAL merge-mode toggle (synchronous — T50 discovery): flips the
    // pressed state, renders the run chip, and persists via
    // profilePrefKey(state.sourceName, 'mergeLaps') — n2's observable.
    mergeBtn.click();
    assert.equal(mergeBtn.getAttribute('aria-pressed'), 'true', 'toggle click flips aria-pressed');
    assert.equal(chipsEl.hidden, false, 'chips render in merged mode');
    assert.equal(chipsEl.children.length, 1, 'the sample has exactly one run chip');
    assert.equal(h.localStorage.getItem(`fitfileeditor.mergeLaps.${CHOSEN_NAME}`), 'true',
      'the persisted pref key is derived from state.sourceName (the picker-chosen name)');
  });

  assert.equal(rejections.length, 0, `no unhandled rejections (got: ${rejections.join(' | ')})`);
} finally {
  h.uninstall();
}

console.log(`t28-file-picker: ${passed}/${TOTAL} checks passed`);
assert.equal(passed, TOTAL, 'all checks must pass');