#!/usr/bin/env node
/**
 * T32 — Save-merge: one-level undo (spec tasks/T32.md; DEBT D-04).
 * T50 conversion (REGEX-SPEC.md §5 rows A7, A7/A8, B-t32-check-2a): the
 * source-text pins are GONE — every wiring proof below EXECUTES the real
 * ui.js handlers through the T49 DOM-stub harness (test/harness/dom-stub.mjs).
 *
 * Layers:
 *   1. Snapshot sufficiency (library level — unchanged from the original t32):
 *      snapshot = structuredClone(fit); merge; restore; encode(restored)
 *      BYTE-IDENTICAL to encode(pre-merge original); message count back to
 *      pre-merge from the merged count; clone independence; ONE-LEVEL
 *      replacement semantics. Pure functions on real imports — no DOM.
 *   2. Group A — success flow (REAL handlers): load sample → merge mode →
 *      select run chip → click #save-merge-btn → undo button revealed; click
 *      #undo-merge-btn → encode(getFitFile()) BYTE-IDENTICAL to the captured
 *      pre-merge bytes, undo hidden again, undo notice on the profile info
 *      line, caveat hidden, table rebuilt, selection cleared, edited markers
 *      cleared; a SECOND undo click is a no-op (snapshot consumed).
 *   3. Group B — load-reset: a new file load after a successful merge hides
 *      the undo button and never leaks the previous file's snapshot.
 *   4. Group C — guarded clone + failure semantics (REAL runs): with
 *      globalThis.structuredClone throwing (try/finally restore), the REAL
 *      save-merge still merges and undo stays unavailable (guarded warn); a
 *      failed merge attempt (nothing to merge) reveals no undo and commits no
 *      snapshot; no unhandled promise rejection anywhere.
 *
 * Parity ledger (old pin → executed replacement; REGEX-SPEC P2):
 *   - 2a index.html static contract (#undo-merge-btn attrs/title/toolbar
 *     adjacency) → MIGRATED to e2e t03 (isHidden before merge, visible after,
 *     getAttribute('title'), shared parentElement) per §5 category B.
 *   - 2b `mergeUndo: null` state-slot pin → Group B (reload hides undo; a
 *     post-reload undo click is inert).
 *   - 2b indexOf ordering chain (clone < applyLapMerge < commit) → Group A:
 *     a clone taken AFTER the mutation could not restore pre-merge bytes;
 *     Group C proves the commit is skipped when the clone fails.
 *   - 2b try/catch-shape regex → Group C executes the guarded branch (throwing
 *     clone → merge proceeds, undo unavailable, warn emitted).
 *   - 2b commit-only-on-success + reveal → Group A (revealed only after a
 *     successful merge) + Group C (stays hidden on clone failure AND on the
 *     failed-merge branch, which returns before any commit).
 *   - 2b undo-handler needles: fitFile=mergeUndo → byte-identical restore;
 *     mergeUndo=null (consumed) → second undo click no-op; hidden=true →
 *     asserted; selection=null → getSelection()===null + #inspector-empty
 *     visible with its prompt text; mergeNotice → #data-profile-info carries
 *     'Merge undone — restored the pre-merge state'; clearMergeCaveat →
 *     #merge-caveat hidden; renderTable(buildRows) → lap row count back to 2
 *     and total <tr> count restored; renderInspector → inspector nav hidden +
 *     empty-state prompt; renderProfile → notice consumed into the info line
 *     + #data-profile-svg repopulated; updateMergeBtn → toggle re-enabled
 *     (aria-pressed 'true'); updateSaveMergeBtn → Save merge disabled with the
 *     'Select a run chip first' hint; refreshTableDirty → lap row loses its
 *     'edited' class after the restore.
 *   - 2b load-handler needles (mergeUndo=null; undo hidden) → Group B.
 *   - §3 in-test MIRROR of the guarded pattern → DELETED; Group C runs the
 *     real handler instead (strictly stronger).
 *   - Check 4 indexOf anchors + 400-char slice → superseded by Group C's
 *     failure-case execution. Residual note: the applyLapMerge-THROW branch
 *     ('Save merge failed: …') is unreachable through the real UI without
 *     mocking editor internals (P4 forbids); the exercised 'Nothing to merge'
 *     failure branch shares the same return-before-commit position, so the
 *     commit-ordering guarantee is proven at the only reachable boundary.
 *
 * stdlib only (node:assert/strict + the T49 harness). Run:
 *   node test/t32-merge-undo.js
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from '../app/js/parser.js';
import { encode } from '../app/js/encoder.js';
import { applyLapMerge } from '../app/js/editor.js';
import { buildProfileData, lapRuns } from '../app/js/dataprofile.js';
import { lapSportFallbacks, regionRecordMsgs } from '../app/js/ui.js';
import { createHarness } from './harness/dom-stub.mjs';

const TOTAL = 5; // 2 pure library-level + 3 harness-driven groups (A/B/C)
let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ok ${passed} — ${name}`);
};

const SAMPLE_PATH = new URL('../sample-ride.fit', import.meta.url);
const SAMPLE_NAME = 'sample-ride.fit';
const sampleBytes = () => new Uint8Array(readFileSync(SAMPLE_PATH));

// The sample's run label uses an EN DASH; the UI notices use an EM DASH
// (same convention as e2e t03 — spelled with escapes so codepoints cannot drift).
const EN = '\u2013';
const EM = '\u2014';
const MERGE_LABEL = `Laps 1${EN}2`;
const MERGE_CONFIRM = `Merged ${MERGE_LABEL} into one lap`;
const UNDO_NOTICE = `Merge undone ${EM} restored the pre-merge state`;

// Resolve the sample's multi-lap run the same way the save-merge handler does.
function resolveRun(fit) {
  const data = buildProfileData(fit);
  const runs = lapRuns(data.points, data.laps, lapSportFallbacks(fit, data.laps));
  const run = runs.find((r) => r.lapIdxs.length >= 2);
  assert.ok(run, 'sample must contain a multi-lap run');
  return run;
}

const lapCount = (fit) => fit.messages.filter((m) =>
  m.kind === 'data' && m.definition && m.definition.messageType === 19).length;

const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

console.log('1. snapshot sufficiency + one-level replacement (pure library level)');
await check('structuredClone snapshot restores the pre-merge file BYTE-IDENTICALLY', () => {
  const fit = parse(sampleBytes());
  const preBytes = encode(fit);
  const preCount = fit.messages.length;
  const preLaps = lapCount(fit);

  const t0 = performance.now();
  const snapshot = structuredClone(fit);
  const cloneMs = performance.now() - t0; // re-measured post-rule-2b (T31 handoff)
  console.log(`     structuredClone(fitFile): ${cloneMs.toFixed(1)} ms, ${preCount} messages`);

  const run = resolveRun(fit); // runs resolve off the LIVE file (like the handler)
  const res = applyLapMerge(fit, run.msgs, regionRecordMsgs(fit, run));
  assert.ok(res.removed.length >= 1, 'merge must remove sibling laps');
  const mergedCount = fit.messages.length;
  assert.equal(mergedCount, preCount - res.removed.length, 'merged count = pre − removed');

  // Restore = what the undo handler does: state.fitFile = snapshot.
  const restored = snapshot;
  const postBytes = encode(restored);
  assert.ok(sameBytes(postBytes, preBytes), 'restored encode must be byte-identical');
  assert.equal(lapCount(restored), preLaps, 'sibling laps must exist again after restore');
  assert.equal(restored.messages.length, preCount, 'message count back to pre-merge');

  // Independence (the measured T32 premise, re-confirmed): further mutation
  // of the snapshot's twin cannot have affected the live merged file.
  const mergedBytes = encode(fit);
  assert.ok(!sameBytes(mergedBytes, preBytes),
    'the merged file must differ from the pre-merge bytes');
});

await check('ONE level — a second snapshot replaces the first; undo returns to just-before the LATEST merge', () => {
  const fit = parse(sampleBytes());
  const originalBytes = encode(fit);

  const snap1 = structuredClone(fit); // taken at merge #1 (the only merge the sample supports)
  const run = resolveRun(fit);
  applyLapMerge(fit, run.msgs, regionRecordMsgs(fit, run));
  const mergedBytes = encode(fit);

  // Replacement semantics: whatever state the file is in when the NEXT
  // successful merge runs, the stored snapshot becomes THAT state — so undo
  // lands just before the latest merge, never further back. Model it with a
  // second snapshot of the merged state (the handler overwrites mergeUndo).
  const snap2 = structuredClone(fit); // "second merge" snapshot replaces snap1
  assert.ok(sameBytes(encode(snap1), originalBytes), 'snap1 = pre-first-merge');
  assert.ok(sameBytes(encode(snap2), mergedBytes), 'snap2 = pre-second-merge (merged state)');
  // Undo after the "second merge" restores snap2 — the merged state, NOT the
  // original file (the original is one level deeper and unreachable).
  assert.ok(sameBytes(encode(snap2), mergedBytes) && !sameBytes(encode(snap2), originalBytes),
    'undo after a second merge must NOT return to the original file');
});

// --- groups 2–4: REAL handler flows through the T49 harness -------------------

console.log('2–4. undo wiring via REAL handlers (T49 DOM-stub harness)');

const h = createHarness();

// Environment seeding mirroring the STATIC index.html contract (lines 48–58:
// save-merge ships disabled, undo ships hidden, error/caveat/chips/info ship
// hidden). This is environment setup, not app-logic mocking (P4).
h.byId('merge-laps-btn').disabled = true;
h.byId('save-merge-btn').disabled = true;
h.byId('undo-merge-btn').hidden = true;
h.byId('save-merge-error').hidden = true;
h.byId('merge-caveat').hidden = true;
h.byId('lap-chips').hidden = true;
h.byId('data-profile-info').hidden = true;
h.byId('load-error').hidden = true;

const mergeBtn = h.byId('merge-laps-btn');
const saveMergeBtn = h.byId('save-merge-btn');
const undoMergeBtn = h.byId('undo-merge-btn');
const saveMergeErrorEl = h.byId('save-merge-error');
const mergeCaveatEl = h.byId('merge-caveat');
const chipsEl = h.byId('lap-chips');
const infoEl = h.byId('data-profile-info');
const svgHolder = h.byId('data-profile-svg');
const tableBody = h.byId('message-table-body');
const inspectorNav = h.byId('inspector-nav');
const inspectorEmpty = h.byId('inspector-empty');
const saveBtn = h.byId('save-btn');

// No unhandled rejection may escape any REAL handler run (Groups A–C).
const rejections = [];
process.on('unhandledRejection', (r) => rejections.push(String(r)));

/** lap-row count cell (third <td>) for type-19 rows in the table stub. */
const lapRowCount = () => {
  const trs = tableBody.querySelectorAll('tr').filter((tr) => Number(tr.dataset.type) === 19);
  return trs.length ? Number(trs[0].children[2].textContent) : -1;
};

/** Load the sample through the REAL picker change handler; wait until idle. */
async function loadSample() {
  h.byId('file-picker').files = [h.makeFile(SAMPLE_NAME, sampleBytes())];
  await h.dispatch(h.byId('file-picker'), 'change');
  await h.flush();
  assert.ok(h.byId('load-error').hidden, 'no load error');
}

let uiExports; // bound after install (the module import itself is DOM-free, t48-pinned)

try {
  h.install();
  uiExports = await import('../app/js/ui.js');
  uiExports.init(); // the ONE init() for this process (H1 gotcha)

  // ============================ GROUP A — success flow =======================
  await check('Group A — real save-merge reveals undo; real undo restores BYTE-IDENTICALLY and clears every trace', async () => {
    await loadSample();
    const preFit = uiExports.getFitFile();
    assert.ok(preFit, 'sample loaded through the real change handler');
    const preBytes = encode(preFit);
    const preTrs = tableBody.querySelectorAll('tr').length;
    assert.equal(lapRowCount(), 2, 'table shows 2 laps before the merge');
    assert.ok(undoMergeBtn.hidden, 'undo button hidden BEFORE any merge (A7 item i)');

    // Merge-mode UI: toggle → run chip → select the run (Save merge enables).
    assert.ok(!mergeBtn.disabled, 'merge toggle enabled for the sample');
    mergeBtn.click();
    assert.equal(chipsEl.hidden, false, 'chips render in merged mode');
    assert.equal(chipsEl.children.length, 1, 'one run chip (Laps 1–2)');
    assert.match(chipsEl.children[0].textContent, new RegExp(MERGE_LABEL), 'chip names the run');

    // Select the LAP row first so the undo path must also CLEAR a live selection.
    const lapTr = tableBody.querySelectorAll('tr').find((tr) => Number(tr.dataset.type) === 19);
    lapTr.click();
    assert.ok(uiExports.getSelection(), 'lap row selected through the real tr click');

    chipsEl.children[0].click(); // real chip handler → mergeRunSel set
    assert.ok(!saveMergeBtn.disabled, 'Save merge ENABLED for the selected multi-lap run');

    // REAL save-merge handler (synchronous).
    saveMergeBtn.click();
    assert.ok(saveMergeErrorEl.hidden, 'no merge error on the success path');
    assert.equal(lapCount(uiExports.getFitFile()), 1, 'merge applied: 1 lap message');
    assert.equal(lapRowCount(), 1, 'table re-rendered: lap row count 1');
    assert.ok(!undoMergeBtn.hidden, 'undo button REVEALED after the successful merge');
    assert.equal(mergeCaveatEl.hidden, false, 'T31 kept-fields caveat visible after merge');
    assert.ok(infoEl.textContent.includes(MERGE_CONFIRM), 'merge confirmation on the info line');

    // REAL undo handler (synchronous) — the whole point of T32.
    undoMergeBtn.click();
    assert.ok(sameBytes(encode(uiExports.getFitFile()), preBytes),
      'undo restored the pre-merge file BYTE-IDENTICALLY through the REAL handler');
    assert.equal(lapCount(uiExports.getFitFile()), 2, 'both laps exist again after undo');
    assert.ok(undoMergeBtn.hidden, 'undo button hidden again after undo');
    assert.ok(infoEl.textContent.includes(UNDO_NOTICE),
      'undo notice text rides the profile info line (renderProfile consumed mergeNotice)');
    assert.ok(svgHolder.children.length > 0, 'profile re-rendered (SVG repopulated)');
    assert.ok(mergeCaveatEl.hidden, 'caveat cleared by the undo (clearMergeCaveat)');
    assert.equal(lapRowCount(), 2, 'table rebuilt with both laps (renderTable)');
    assert.equal(tableBody.querySelectorAll('tr').length, preTrs, 'total row count restored');
    assert.equal(uiExports.getSelection(), null, 'selection cleared (state.selection = null)');
    assert.ok(inspectorEmpty.textContent.includes('Select a message row'),
      'inspector re-rendered its empty state (renderInspector)');
    assert.ok(inspectorNav.hidden, 'inspector nav hidden with no selection');
    assert.ok(!mergeBtn.disabled && mergeBtn.getAttribute('aria-pressed') === 'true',
      'updateMergeBtn re-ran: toggle re-enabled, mode still on');
    assert.ok(saveMergeBtn.disabled && /Select a run chip first/.test(saveMergeBtn.title),
      'updateSaveMergeBtn re-ran: disabled with the selection hint');
    const lapTrAfter = tableBody.querySelectorAll('tr').find((tr) => Number(tr.dataset.type) === 19);
    assert.ok(!lapTrAfter.classList.contains('edited'),
      'refreshTableDirty: restored (unedited) file carries no edited markers');
    assert.ok(!saveBtn.disabled, 'restored file savable (save re-enabled)');

    // One-level consumption: a SECOND undo click is inert (mergeUndo cleared).
    const afterUndoBytes = encode(uiExports.getFitFile());
    undoMergeBtn.click();
    assert.ok(sameBytes(encode(uiExports.getFitFile()), afterUndoBytes),
      'second undo click is a no-op — snapshot consumed');
    assert.ok(undoMergeBtn.hidden, 'undo stays hidden after the inert click');
  });

  // ============================ GROUP B — load-reset =========================
  await check('Group B — a new file load after a merge resets the undo (previous snapshot never leaks)', async () => {
    // Re-merge from the restored state (merge mode persisted; chip re-rendered).
    assert.equal(chipsEl.children.length, 1, 'chip re-rendered after undo');
    chipsEl.children[0].click();
    assert.ok(!saveMergeBtn.disabled, 'Save merge enabled for the re-merge');
    saveMergeBtn.click();
    assert.ok(!undoMergeBtn.hidden, 'undo revealed after the re-merge');

    // Fresh load of the SAME file through the real change handler.
    await loadSample();
    assert.ok(undoMergeBtn.hidden, 'file load hides the undo button');
    assert.equal(lapCount(uiExports.getFitFile()), 2, 'the reloaded file is the fresh original');

    // Even a (stub-level) undo click after the reset must be inert.
    const freshBytes = encode(uiExports.getFitFile());
    undoMergeBtn.click();
    assert.ok(undoMergeBtn.hidden, 'undo stays hidden — the load reset it');
    assert.ok(sameBytes(encode(uiExports.getFitFile()), freshBytes),
      'a post-reset undo click cannot resurrect the previous snapshot');
  });

  // ============================ GROUP C — guarded clone + failure ============
  await check('Group C — REAL save-merge with a THROWING structuredClone: merge proceeds, undo unavailable, failed attempt commits nothing', async () => {
    // Fresh load (the Group B reload left the pristine 2-lap file loaded).
    const realClone = globalThis.structuredClone;
    const realWarn = console.warn;
    const warns = [];
    console.warn = (...args) => warns.push(args.map(String).join(' '));
    try {
      globalThis.structuredClone = () => { throw new TypeError('structuredClone unavailable (stub)'); };

      // Drive the REAL save-merge through the guarded snapshot branch.
      chipsEl.children[0].click(); // re-render happens on load; chip listener is live
      assert.ok(!saveMergeBtn.disabled, 'Save merge enabled for the guarded run');
      saveMergeBtn.click();

      assert.equal(lapCount(uiExports.getFitFile()), 1, 'merge STILL APPLIES with undo unavailable');
      assert.equal(lapRowCount(), 1, 'table re-rendered after the guarded merge');
      assert.ok(saveMergeErrorEl.hidden, 'no merge error — the guarded merge succeeded');
      assert.ok(undoMergeBtn.hidden, 'undo stays HIDDEN — snapshot never committed (try/catch guard)');
      assert.ok(warns.some((w) => w.includes('structuredClone unavailable')),
        'the guard branch warned (console.warn site executed)');
      const guardedMergedBytes = encode(uiExports.getFitFile());

      // Failed merge attempt on real state: nothing selected to merge. The
      // 'Nothing to merge' branch returns BEFORE any snapshot commit — the
      // same position the retired check-4 anchors pinned in source text.
      // (The applyLapMerge-throw sub-branch is UI-unreachable without mocking
      // editor internals, which P4 forbids — see the parity ledger.)
      saveMergeBtn.disabled = false; // force past the DOM gate; state stays real
      saveMergeBtn.click();
      assert.equal(saveMergeErrorEl.hidden, false, 'failure branch surfaced its error line');
      assert.match(saveMergeErrorEl.textContent, /Nothing to merge/, 'failed-attempt error text');
      assert.ok(undoMergeBtn.hidden, 'a FAILED merge reveals no undo');
      assert.ok(sameBytes(encode(uiExports.getFitFile()), guardedMergedBytes),
        'the failed attempt changed nothing');
      undoMergeBtn.click();
      assert.ok(undoMergeBtn.hidden && sameBytes(encode(uiExports.getFitFile()), guardedMergedBytes),
        'undo remains unavailable after the failed attempt (mergeUndo never committed)');
    } finally {
      globalThis.structuredClone = realClone;
      console.warn = realWarn;
    }
    assert.deepEqual(rejections, [], 'no unhandled promise rejection across all real handler runs');
  });
} finally {
  h.uninstall();
}

console.log(`\nt32-merge-undo: ${passed}/${TOTAL} checks passed`);
assert.equal(passed, TOTAL, 'all checks must pass');