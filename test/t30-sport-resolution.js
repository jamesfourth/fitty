#!/usr/bin/env node

/**
 * T30 — per-lap sport resolution for merge-run grouping (Node-testable).
 *
 * Verifies:
 *   1. `lapRuns` SCALAR fallback: unchanged T22 behavior — two same-sport
 *      sport-less laps merge into one run; no fallback → singletons.
 *   2. `lapRuns` ARRAY fallback aligned to laps: [2, 5] over two sport-less
 *      laps → two runs (grouping splits). Same with a FUNCTION fallback.
 *   3. Precedence: a lap carrying its own field 25 ignores the fallback.
 *   4. `lapSportFallbacks` (ui.js, exported, pure) on a synthetic
 *      multi-session fitFile: [session1(f5=2), lap1, session2(f5=5), lap2]
 *      → [2, 5] (nearest PRECEDING session wins). A lap that precedes every
 *      session falls back to the FILE'S FIRST session sport (variant C —
 *      fuzz-proven identical to variant A's nearest-following rule); a file
 *      with no sessions at all → nulls.
 *   5. Sample (library level): the sample file's session (f5 = 2, cycling)
 *      comes AFTER its two sport-less laps (msg idx 4556 vs 4065/4554), so
 *      variant C resolves both laps to the first (only) session's sport 2
 *      and the run grouping is unchanged — ONE run of two laps (via
 *      lapRuns + sportOf).
 *   6. Wiring (T54 — replaces the old source-text static contract, which is
 *      retired per REGEX-SPEC.md §5 rows A5-check6a/b): a SYNTHETIC two-sport
 *      file (built with copies of t19's byte builders; session sports READ
 *      from dataprofile/laps.js SPORT_NAMES — 2=cycling, 5=swimming — never
 *      guessed) is parsed clean (library-level ground truth asserted first),
 *      then driven through the REAL ui.js entry path with the T49 DOM-stub
 *      harness: init() → picker change-dispatch (load) → #merge-laps-btn
 *      click → the merged-run view renders ONE CHIP PER RUN, proving the
 *      runs split at the sport boundary (2 chips — not 1 grouped run, not
 *      per-lap singletons) and each chip carries its own session's sport.
 *
 * PARITY LEDGER (T54, REGEX-SPEC.md §5):
 *   - A5-check6a (`export function lapSportFallbacks(` pin + fileSportOf
 *     absence scan + literal-null lapRuns scan over ui.js SOURCE TEXT):
 *     REMOVED. Parity — t48 pins the ui §6 20-symbol export surface exactly
 *     (lapSportFallbacks ∈ it, t48-modular-surface.js:68) and t30/t32 import
 *     and CALL it (this file + t32-merge-undo.js:100): a missing or renamed
 *     export fails those files at import, and the call-site behavior is now
 *     proven end-to-end by check 6b below instead of by regex.
 *   - A5-check6b (call-site-count==4 regex over ui.js text): CONVERTED to the
 *     behavioral fixture drive in check 6b (see above). The four call sites
 *     themselves stay unpinned — moving them is constrained only by SPEC §9
 *     layering + the t48 surface; no move is scheduled (tasks/T54.md handoff).
 *
 * Convention (EXECUTION.md): stdlib node:assert/strict only, no frameworks,
 * exit non-zero on any failure.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse, checkIntegrity } from '../app/js/parser.js';
import { crc16 } from '../app/js/crc16.js';
import { buildProfileData, lapRuns, sportOf } from '../app/js/dataprofile.js';
import { lapSportFallbacks } from '../app/js/ui.js';
import { createHarness } from './harness/dom-stub.mjs';

const SAMPLE_PATH = new URL('../sample-ride.fit', import.meta.url);

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok — ${name}`);
}

// --- synthetic message builders (parser.js decoded shape) --------------------

const dataMsg = (messageType, fields) => ({
  kind: 'data',
  definition: { messageType },
  fields: fields.map(([number, value]) => ({ def: { number }, value })),
});
const sessionMsg = (sport) => dataMsg(18, [[5, sport]]);
const lapMsg = (sport = null) =>
  dataMsg(19, sport === null ? [] : [[25, sport]]);
const recMsg = (t) => dataMsg(20, [[253, t], [2, 100], [3, 70], [6, 5]]);

const mkPoints = (n) =>
  Array.from({ length: n }, (_, i) => ({ t: 1000 + i, elev: 100 + i, hr: 70, speed: 5 }));
const mkLaps = (msgs) => msgs.map((msg, i) => ({ t: 0, label: `Lap ${i + 1}`, msg }));

// --- 1. lapRuns scalar fallback: unchanged behavior ---------------------------

await check('1: scalar fallback merges two sport-less laps into one run (T22 behavior)', () => {
  const points = mkPoints(4);
  const laps = mkLaps([lapMsg(), lapMsg()]);
  const runs = lapRuns(points, laps, 2);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].sport, 2);
  assert.equal(runs[0].lapIdxs.length, 2);
  // no fallback → sport-less laps stay singletons (conservative)
  assert.equal(lapRuns(points, laps).length, 2);
  assert.equal(lapRuns(points, laps, null).length, 2);
  // non-numeric fallback ignored (t22 fixture-F contract)
  assert.equal(lapRuns(points, laps, 'cycling').length, 2);
});

// --- 2. array + function fallbacks split the grouping -------------------------

await check('2: array fallback [2,5] splits two sport-less laps into two runs', () => {
  const points = mkPoints(4);
  const laps = mkLaps([lapMsg(), lapMsg()]);
  const runs = lapRuns(points, laps, [2, 5]);
  assert.deepEqual(runs.map((r) => r.sport), [2, 5]);
  assert.deepEqual(runs.map((r) => r.lapIdxs.length), [1, 1]);
});

await check('2b: function fallback mirrors the array result; same-sport array merges', () => {
  const points = mkPoints(4);
  const laps = mkLaps([lapMsg(), lapMsg()]);
  const byFn = lapRuns(points, laps, () => 7);
  assert.equal(byFn.length, 1);
  assert.equal(byFn[0].sport, 7);
  const sameArray = lapRuns(points, laps, [2, 2]);
  assert.equal(sameArray.length, 1);
  assert.equal(sameArray[0].sport, 2);
});

// --- 3. precedence: own field 25 wins ------------------------------------------

await check('3: a lap carrying its own field 25 ignores the fallback', () => {
  const points = mkPoints(4);
  const laps = mkLaps([lapMsg(9), lapMsg()]);
  const runs = lapRuns(points, laps, [2, 5]);
  assert.deepEqual(runs.map((r) => r.sport), [9, 5]);
  // scalar fallback also loses to own sport
  assert.deepEqual(lapRuns(points, laps, 2).map((r) => r.sport), [9, 2]);
});

// --- 4. lapSportFallbacks: multi-session resolution -----------------------------

await check('4: multi-session synthetic — nearest preceding session per lap', () => {
  const s1 = sessionMsg(2);
  const l1 = lapMsg();
  const s2 = sessionMsg(5);
  const l2 = lapMsg();
  const fitFile = { messages: [recMsg(1000), s1, l1, s2, l2] };
  const laps = mkLaps([l1, l2]);
  assert.deepEqual(lapSportFallbacks(fitFile, laps), [2, 5]);
});

await check('4b: lap before any session → file FIRST session sport (variant C); no sessions → nulls', () => {
  const s1 = sessionMsg(2);
  const l1 = lapMsg();
  const s2 = sessionMsg(5);
  const l2 = lapMsg();
  // session-first layout: lap1 precedes every session → first session (2); lap2 → s2 (5)
  const fitA = { messages: [l1, s1, s2, l2] };
  assert.deepEqual(lapSportFallbacks(fitA, mkLaps([l1, l2])), [2, 5]);
  // the floor only applies with NO preceding session — a lap after all
  // sessions still resolves to its (nearest) preceding one
  const fitD = { messages: [s1, l1, s2, l2] };
  assert.deepEqual(lapSportFallbacks(fitD, mkLaps([l1, l2])), [2, 5]);
  // no sessions at all → nulls
  const fitB = { messages: [l1] };
  assert.deepEqual(lapSportFallbacks(fitB, mkLaps([l1])), [null]);
  // permissive inputs
  assert.deepEqual(lapSportFallbacks(null, mkLaps([l1])), [null]);
  assert.deepEqual(lapSportFallbacks(fitA, []), []);
  assert.deepEqual(lapSportFallbacks(fitA, [null, {}]), [null, null]);
});

await check('4c: session WITHOUT a finite field 5 does not shadow an earlier session', () => {
  const s1 = sessionMsg(2);
  const sNoSport = dataMsg(18, [[5, null]]); // invalid sentinel value
  const l1 = lapMsg();
  const fitFile = { messages: [s1, sNoSport, l1] };
  assert.deepEqual(lapSportFallbacks(fitFile, mkLaps([l1])), [2]);
});

// --- 5. the bundled sample: session AFTER laps resolves via following -----------

await check('5: sample — both laps fall back to 2 (cycling); ONE run of two laps', () => {
  const sample = parse(new Uint8Array(readFileSync(SAMPLE_PATH)));
  const data = buildProfileData(sample);
  assert.equal(data.laps.length, 2);
  // ground truth (probe-verified): laps carry NO field 25; the single session
  // (f5 = 2) sits at message index 4556, AFTER both lap messages (4065/4554).
  assert.deepEqual(data.laps.map(sportOf), [null, null]);
  const fb = lapSportFallbacks(sample, data.laps);
  assert.deepEqual(fb, [2, 2], 'C: no preceding session → first (only) session sport');
  const runs = lapRuns(data.points, data.laps, fb);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].sport, 2);
  assert.equal(runs[0].lapIdxs.length, 2);
  assert.equal(runs[0].sportName, 'cycling');
});

// --- 6. wiring: synthetic two-sport file driven through the real ui.js path -----

// Byte helpers COPIED UNCHANGED from test/t19-ui-edit.js (T19 builder family:
// buildFitFile12 / buildDefinition / u8 / u16LE / concat) — copied, not
// imported, because t19 keeps them test-local; attribution per tasks/T54.md.
function u8(arr) { return Uint8Array.from(arr); }
function u16LE(v) { return u8([v & 0xff, (v >>> 8) & 0xff]); }
function u32LE(v) { return u8([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]); }
function concat(arrs) {
  const total = arrs.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const a of arrs) { out.set(a, p); p += a.length; }
  return out;
}
/** Well-formed 12-byte-header FIT file (LE arch 0, correct file CRC). */
function buildFitFile12({ protocolVersion = 0x20, profileVersion = 0x0882, messages }) {
  const data = concat(messages);
  const h12 = new Uint8Array(12);
  h12[0] = 12;
  h12[1] = protocolVersion;
  h12[2] = profileVersion & 0xff;
  h12[3] = (profileVersion >>> 8) & 0xff;
  h12[4] = data.length & 0xff;
  h12[5] = (data.length >>> 8) & 0xff;
  h12[6] = (data.length >>> 16) & 0xff;
  h12[7] = (data.length >>> 24) & 0xff;
  h12[8] = 0x2e; h12[9] = 0x46; h12[10] = 0x49; h12[11] = 0x54;
  const fileCrc = crc16(concat([h12, data]), 0, h12.length + data.length);
  return concat([h12, data, u16LE(fileCrc)]);
}
/** Definition message: 0x40|localType, reserved 0, arch 0 (LE), u16LE type, numFields, 3 bytes per field. */
function buildDefinition(localType, messageType, fields) {
  const parts = [u8([0x40 | localType, 0x00, 0x00]), u16LE(messageType), u8([fields.length])];
  for (const [num, size, base] of fields) parts.push(u8([num, size, base]));
  return concat(parts);
}

// Sport enum values READ from app/js/dataprofile/laps.js SPORT_NAMES (which is
// derived from the FIT profile's Sport type) — NOT guessed:
const SPORT_CYCLING = 2;   // SPORT_NAMES[2] === 'cycling'
const SPORT_SWIMMING = 5;  // SPORT_NAMES[5] === 'swimming'

/**
 * Synthetic TWO-SPORT multisport file (T54 fixture): session A (cycling) with
 * two sport-less laps, then session B (swimming) with one sport-less lap —
 * the real-world pattern from the lapSportFallbacks JSDoc (laps carry NO
 * field 25; the sport lives on the session). Each session is placed BEFORE
 * its laps so the nearest-PRECEDING rule resolves them (a lap before every
 * session would fall back to the FIRST session's sport — variant C — and the
 * boundary split could not be observed).
 *
 * Message order: 4 records (ts 1000..1003), session A, laps 1–2 (ts 1001,
 * 1002), session B, lap 3 (ts 1003). Definitions use t19/t23 base-type
 * conventions (ts u32 base 0x06, sport enum u8 base 0x00).
 */
function buildTwoSportFile() {
  const defRecord = buildDefinition(0, 20, [[253, 4, 0x06]]);
  const defSession = buildDefinition(1, 18, [[5, 1, 0x00]]);
  const defLap = buildDefinition(2, 19, [[253, 4, 0x06]]);
  const recMsg = (t) => concat([u8([0]), u32LE(t)]);
  const sessionMsg = (sport) => concat([u8([1]), u8([sport])]);
  const lapMsg = (t) => concat([u8([2]), u32LE(t)]);
  return buildFitFile12({ messages: [
    defRecord, defSession, defLap,
    recMsg(1000), recMsg(1001), recMsg(1002), recMsg(1003),
    sessionMsg(SPORT_CYCLING),
    lapMsg(1001), lapMsg(1002),
    sessionMsg(SPORT_SWIMMING),
    lapMsg(1003),
  ] });
}

await check('6: two-sport fixture parses clean — library ground truth before driving', async () => {
  const bytes = buildTwoSportFile();
  const fit = parse(bytes);
  assert.deepEqual(checkIntegrity(fit), [], 'fixture must parse clean (empty integrity issues)');
  const data = buildProfileData(fit);
  assert.equal(data.points.length, 4, 'four record points');
  assert.equal(data.laps.length, 3, 'three laps');
  // The fixture's whole point: NO lap carries its own sport (field 25).
  assert.deepEqual(data.laps.map(sportOf), [null, null, null]);
  // Nearest-PRECEDING session per lap: A(cycling) A(cycling) B(swimming).
  assert.deepEqual(lapSportFallbacks(fit, data.laps), [SPORT_CYCLING, SPORT_CYCLING, SPORT_SWIMMING]);
  const runs = lapRuns(data.points, data.laps, lapSportFallbacks(fit, data.laps));
  assert.equal(runs.length, 2, 'grouping splits at the sport boundary');
  assert.equal(runs[0].sport, SPORT_CYCLING);
  assert.equal(runs[0].sportDisplay, 'cycling');
  assert.equal(runs[1].sport, SPORT_SWIMMING);
  assert.equal(runs[1].sportDisplay, 'swimming');
});

await check('6b: real ui.js path — merged view renders one chip per run, split at the sport boundary', async () => {
  const EN = '\u2013'; // the run label uses an EN DASH (same codepoint as lapRuns labels)
  const h = createHarness();
  h.install();
  try {
    const ui = await import('../app/js/ui.js'); // module already loaded statically; cached
    ui.init(); // ONE init() per process (H1 gotcha) — this file's only init

    // Load the fixture through the picker change-dispatch (the real load path).
    const picker = h.byId('file-picker');
    picker.files = [h.makeFile('multisport-t54.fit', buildTwoSportFile())];
    await h.dispatch(picker, 'change');
    await h.flush();

    // Load completed: filename rendered, no load error.
    assert.equal(h.byId('file-pick-name').textContent, 'multisport-t54.fit');
    assert.equal(h.byId('load-error').hidden, true, 'no load error');
    const mergeBtn = h.byId('merge-laps-btn');
    assert.equal(mergeBtn.disabled, false, 'merge toggle enabled for the two-sport fixture');

    // Toggle merge mode → the merged-run view renders the chips.
    mergeBtn.click();
    const chipsEl = h.byId('lap-chips');
    assert.equal(chipsEl.hidden, false, 'chip row visible in the merged view');
    const chipTexts = chipsEl.children.map((c) => c.textContent);
    assert.equal(chipTexts.length, 2,
      `runs must split at the SPORT boundary — 2 chips, not 1 grouped and not 3 singletons (got ${chipTexts.length}: ${JSON.stringify(chipTexts)})`);
    // Chip text = `${run.label} · ${run.sportDisplay} · …` (ui/profile-panel.js).
    assert.ok(chipTexts[0].startsWith(`Laps 1${EN}2 · cycling · `), `chip 1 labels the cycling run (got "${chipTexts[0]}")`);
    assert.ok(chipTexts[1].startsWith(`Lap 3 · swimming · `), `chip 2 labels the swimming run (got "${chipTexts[1]}")`);
    assert.equal(mergeBtn.getAttribute('aria-pressed'), 'true', 'toggle reflects active merge mode');
  } finally {
    h.uninstall();
  }
});

console.log(`\nt30 sport resolution: ${passed} checks passed`);