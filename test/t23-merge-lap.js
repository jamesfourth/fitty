#!/usr/bin/env node
/**
 * T23 — save the merge: lap-merge core + compressed-timestamp renormalization.
 *
 * Repo test for `applyLapMerge` / `renormalizeCompressedTimestamps`
 * (app/js/editor.js, T23) — pure, stdlib only; synthetic fixtures plus the
 * bundled-sample e2e. Layers:
 *
 *   1. F1 — uncompressed merge (synthetic): target = first lap; 253 ← run
 *      end; record-derived averages; SHADOW records (the cumulative odometer
 *      record field 5 must NOT be summed into totalDistance — lap sums win);
 *      untouched total_/avg_/max_ classification; target-retained fields
 *      (event, lapTrigger, sport, normalizedPower); dirty discipline;
 *      encode→parse round-trip; validation battery; empty-records path.
 *   2. F2 — compressed records straddling the deletion point (acceptance #4
 *      shape): adjacent laps, chain-style offsets, records before AND after
 *      the deleted lap; merge → encode → re-parse preserves EVERY absolute
 *      timestamp. F2b — the representability wall: a compressed record
 *      BETWEEN target and run end would need a negative offset → RangeError
 *      + full rollback (message list, target raw/dirty untouched).
 *   3. F3 — compressed TARGET lap: 253 recomputed against its unchanged base
 *      (rawValue + packed bytes + round-trip); width-overflow rejection.
 *   4. F4 — renormalizer write path (unit): manual splice of a chain-base
 *      message → offset re-derived against the new chain, dirty flag set,
 *      round-trip preserves absolutes; unresolvable (no TFE) → skip+warn;
 *      negative offset → RangeError; bounds validation.
 *   5. F5 — bundled-sample e2e (acceptance #1): the "Laps 1–2" run merged →
 *      exactly 1 lap (19); startTime 1164922194, timestamp 1164926732,
 *      totalElapsedTime 4538 (4044+494), totalDistance 37730.21 (lap sums —
 *      the odometer-shadow rule); record-derived avg/max; all 4398 record
 *      timestamps AND raw bytes identical after encode→re-parse; the Save…
 *      output re-parses with the same single lap.
 *   6. F6 — multi-run (acceptance #2): merging run 1 leaves run 2's laps
 *      byte-identical; runs recomputed from the new data merge run 2.
 *
 * T23 note: parse() resolves compressed timestamps against the PREVIOUS
 * message's chain (parser.js T23), so these fixtures use chain-style offsets
 * (o = t − previous timestamped message), the TFE seeding the chain.
 *
 * Uses stdlib only (node:assert/strict, node:fs). Run: node test/t23-merge-lap.js
 * (run-all.js auto-discovers it; the sample read is URL-based, CWD-independent).
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from '../app/js/parser.js';
import { encode } from '../app/js/encoder.js';
import { applyLapMerge, renormalizeCompressedTimestamps } from '../app/js/editor.js';
import { buildProfileData, lapRuns } from '../app/js/dataprofile.js';
import { crc16 } from '../app/js/crc16.js';

let checks = 0;
const pass = (m) => { checks++; console.log(`  ✓ ${m}`); };

// --- binary builders (t17/t22 pattern) --------------------------------------
const u8 = (a) => Uint8Array.from(a);
const u16LE = (v) => u8([v & 0xff, (v >>> 8) & 0xff]);
const u32LE = (v) => u8([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
const concat = (arrs) => {
  const out = new Uint8Array(arrs.reduce((s, a) => s + a.length, 0));
  let p = 0;
  for (const a of arrs) { out.set(a, p); p += a.length; }
  return out;
};
function buildFile12(messages) {
  const data = concat(messages);
  const h = new Uint8Array(12);
  h[0] = 12; h[1] = 0x20; h[2] = 0x82; h[3] = 0x08;
  h[4] = data.length & 0xff; h[5] = (data.length >>> 8) & 0xff;
  h[8] = 0x2e; h[9] = 0x46; h[10] = 0x49; h[11] = 0x54;
  const crc = crc16(concat([h, data]), 0, h.length + data.length);
  return concat([h, data, u16LE(crc)]);
}
// definition message (LE): localType, global type, [[num, size, baseType], ...]
const defMsg = (lt, type, fields) => concat([
  u8([0x40 | lt, 0x00, 0x00]), u16LE(type), u8([fields.length]),
  ...fields.map(([n, s, b]) => u8([n, s, b])),
]);
// plain data message (header bit 7 clear)
const dataMsg = (lt, bytes) => concat([u8([lt]), bytes]);
// compressed-timestamp data message (header bit 7 set)
const cDataMsg = (lt, bytes) => concat([u8([0x80 | lt]), bytes]);
// compressed-offset packing — mirrors readCompressedTimestamp (7/12/20-bit)
const c1 = (o) => u8([o & 0x7f]);
const c2 = (o) => u8([o & 0xff, ((o >> 8) & 0x0f) << 4]);

// --- model helpers -----------------------------------------------------------
const field = (msg, num) => msg.fields.find((f) => !f.isDeveloper && f.def && f.def.number === num) || null;
const val = (msg, num) => { const f = field(msg, num); return f ? f.value : null; };
const rawArr = (msg, num) => { const f = field(msg, num); return f && f.rawBytes ? Array.from(f.rawBytes) : null; };
const dataOfType = (fit, type) => fit.messages.filter((m) => m.kind === 'data' && m.definition.messageType === type);
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

/**
 * Record (20) data messages with a finite decoded timestamp, in file order —
 * the exact filter buildProfileData uses for its points, so region point
 * indices map back to messages 1:1 (asserted in F5).
 */
function recordMsgsWithTs(fit) {
  const out = [];
  for (const m of fit.messages) {
    if (!m || m.kind !== 'data' || !m.definition || m.definition.messageType !== 20) continue;
    const f = m.fields.find((x) => !x.isDeveloper && x.def && x.def.number === 253);
    if (f && typeof f.value === 'number' && Number.isFinite(f.value)) out.push(m);
  }
  return out;
}

/**
 * The run's record messages via T21 region point indices — the exact
 * resolution the UI's Save-merge handler performs (shared boundary records
 * deduplicated by reference, file order preserved).
 */
function regionRecordMsgs(fit, run) {
  const recs = recordMsgsWithTs(fit);
  const seen = new Set();
  const out = [];
  for (const region of run.regions) {
    for (let i = region.startIdx; i <= region.endIdx; i++) {
      const m = recs[i];
      if (m && !seen.has(m)) { seen.add(m); out.push(m); }
    }
  }
  return out;
}

const T = 1164922196;   // synthetic ride start (FIT-epoch seconds)
const TFE = 1000;       // synthetic time-from-epoch

console.log('T23 — save the merge: merge core + compressed-timestamp renormalization');

// ===========================================================================
// 1. F1 — uncompressed synthetic merge (core semantics)
// ===========================================================================
console.log('F1: uncompressed merge — sums, record-derived avgs, shadow records, retained fields, round-trip');
{
  // record def: hr u8(3), distance u32(5, ACCUMULATED odometer), speed u16(6), ts u32(253)
  const REC_FIELDS = [[3, 1, 0x02], [5, 4, 0x06], [6, 2, 0x04], [253, 4, 0x06]];
  // lap def: event(0), startTime(2), totalElapsedTime(7), totalDistance(9),
  //          avgSpeed(13), avgHeartRate(15), totalAscent(21), lapTrigger(24),
  //          sport(25), normalizedPower(33), timestamp(253)
  const LAP_FIELDS = [[0, 1, 0x00], [2, 4, 0x06], [7, 4, 0x06], [9, 4, 0x06], [13, 2, 0x04],
    [15, 1, 0x02], [21, 2, 0x04], [24, 1, 0x00], [25, 1, 0x00], [33, 2, 0x04], [253, 4, 0x06]];
  const recMsg = (t, hr, distRaw, speedRaw) => dataMsg(0, concat([u8([hr]), u32LE(distRaw), u16LE(speedRaw), u32LE(t)]));
  const lapMsg = (event, start, elapsed, dist, avgSpeed, avgHr, ascent, trigger, sport, normPower, ts) =>
    dataMsg(1, concat([u8([event]), u32LE(start), u32LE(elapsed), u32LE(dist), u16LE(avgSpeed), u8([avgHr]),
      u16LE(ascent), u8([trigger]), u8([sport]), u16LE(normPower), u32LE(ts)]));
  const fileF1 = buildFile12([
    defMsg(0, 20, REC_FIELDS),
    recMsg(T, 60, 1000, 4000),        // odometer 10.00 m, speed 4.0
    recMsg(T + 50, 70, 2000, 4000),   // odometer 20.00 m (cumulative!), speed 4.0
    recMsg(T + 100, 80, 3000, 8000),  // odometer 30.00 m, speed 8.0
    recMsg(T + 150, 90, 4000, 8000),  // odometer 40.00 m, speed 8.0
    defMsg(1, 19, LAP_FIELDS),
    lapMsg(0, T, 100000, 50000, 5000, 60, 10, 0, 2, 200, T + 100),
    lapMsg(7, T + 100, 100000, 60000, 6000, 80, 20, 1, 2, 210, T + 200),
  ]);

  const fit = parse(fileF1);
  const laps = dataOfType(fit, 19);
  const recs = dataOfType(fit, 20);
  assert.equal(laps.length, 2, 'F1: two laps parsed');
  assert.equal(recs.length, 4, 'F1: four records parsed');

  const res = applyLapMerge(fit, [laps[0], laps[1]], recs);
  assert.equal(res.targetMsg, laps[0], 'F1: target = the run FIRST lap');
  assert.deepEqual(res.removed, [laps[1]], 'F1: removed = the remaining laps');
  assert.deepEqual(res.warnings, [], 'F1: no warnings');

  // message list: the sibling lap is gone, everything else stays
  assert.equal(dataOfType(fit, 19).length, 1, 'F1: exactly one lap (19) data message left');
  assert.equal(fit.messages.indexOf(laps[1]), -1, 'F1: the removed lap is out of the message list');
  assert.equal(fit.messages.indexOf(laps[0]) >= 0, true, 'F1: the target stays in place');

  const t = res.targetMsg;
  assert.equal(val(t, 253), T + 200, 'F1: 253 ← the run END (last lap timestamp)');
  assert.equal(val(t, 2), T, 'F1: startTime unchanged (already the run start)');
  assert.equal(val(t, 7), 200, 'F1: totalElapsedTime = 100+100 s (untouched total_ → lap sum)');
  assert.ok(near(val(t, 9), 1100), `F1: totalDistance = 500+600 = 1100 m (lap sums — the odometer records were SHADOWED, not summed; got ${val(t, 9)})`);
  assert.equal(val(t, 21), 30, 'F1: totalAscent = 10+20 (lap sum)');
  assert.ok(near(val(t, 13), 6.0), `F1: avgSpeed = record-derived mean(4,4,8,8) = 6.0 (record wins over the 5.5 lap-weighted; got ${val(t, 13)})`);
  assert.ok(near(val(t, 15), 75), `F1: avgHeartRate = record-derived mean(60..90) = 75 (got ${val(t, 15)})`);
  assert.equal(val(t, 0), 0, 'F1: event keeps the TARGET value (0, not lap2 7)');
  assert.equal(val(t, 24), 0, 'F1: lapTrigger keeps the target value (not summed)');
  assert.equal(val(t, 25), 2, 'F1: sport keeps the target value');
  assert.equal(val(t, 33), 200, 'F1: normalizedPower keeps the target value (v1 limitation)');

  // dirty discipline: only the target is dirty
  assert.equal(t.dirty, true, 'F1: target marked dirty');
  for (const r of recs) assert.equal(r.dirty, false, 'F1: records untouched (clean)');

  // round-trip: encode → re-parse preserves the merged lap + record bytes
  const fitB = parse(encode(fit));
  const lapB = dataOfType(fitB, 19)[0];
  assert.ok(lapB, 'F1: re-parse finds the merged lap');
  assert.equal(lapB.dirty, false, 'F1: re-parsed lap is clean');
  assert.equal(val(lapB, 253), T + 200, 'F1: round-trip 253');
  assert.equal(val(lapB, 2), T, 'F1: round-trip startTime');
  assert.equal(val(lapB, 7), 200, 'F1: round-trip elapsed sum');
  assert.ok(near(val(lapB, 9), 1100), 'F1: round-trip distance sum');
  assert.equal(val(lapB, 21), 30, 'F1: round-trip ascent sum');
  assert.ok(near(val(lapB, 13), 6.0), 'F1: round-trip avgSpeed');
  assert.ok(near(val(lapB, 15), 75), 'F1: round-trip avgHeartRate');
  assert.equal(val(lapB, 0), 0, 'F1: round-trip event');
  assert.equal(val(lapB, 33), 200, 'F1: round-trip normalizedPower');
  assert.deepEqual(Array.from(lapB.raw), Array.from(t.raw), 'F1: re-encoded merged lap is byte-identical to msg.raw');
  const recsB = dataOfType(fitB, 20);
  assert.equal(recsB.length, 4, 'F1: all four records survive');
  recsB.forEach((r, i) => assert.deepEqual(Array.from(r.raw), Array.from(recs[i].raw), `F1: record ${i} byte-identical`));
  pass('F1: merge semantics + dirty discipline + round-trip');

  // empty-records path: nothing record-derived; the avg falls back to the
  // duration-weighted lap rule ((5.0×100 + 6.0×100)/200 = 5.5)
  const fitE = parse(fileF1);
  const lapsE = dataOfType(fitE, 19);
  const resE = applyLapMerge(fitE, [lapsE[0], lapsE[1]], []);
  assert.ok(near(val(resE.targetMsg, 13), 5.5), `F1b: empty records → avgSpeed duration-weighted = 5.5 (got ${val(resE.targetMsg, 13)})`);
  assert.ok(near(val(resE.targetMsg, 15), 70), 'F1b: avgHeartRate weighted = (60×100+80×100)/200 = 70');
  assert.ok(near(val(resE.targetMsg, 9), 1100), 'F1b: distance still the lap sum');
  pass('F1b: empty record set → per-lap rules carry the merge');

  // validation battery (each throws before any mutation)
  const fitV = parse(fileF1);
  const lapsV = dataOfType(fitV, 19);
  const recsV = dataOfType(fitV, 20);
  assert.throws(() => applyLapMerge(fitV, [lapsV[0]], recsV), RangeError, 'F1c: single-lap run → RangeError');
  assert.throws(() => applyLapMerge(fitV, [], recsV), RangeError, 'F1c: empty run → RangeError');
  assert.throws(() => applyLapMerge(fitV, [lapsV[0], recsV[0]], recsV), TypeError, 'F1c: non-lap in runLapMsgs → TypeError');
  assert.throws(() => applyLapMerge(fitV, [lapsV[1], lapsV[0]], recsV), RangeError, 'F1c: non-file-order run → RangeError');
  assert.throws(() => applyLapMerge(fitV, [lapsV[0], lapsV[1]], [lapsV[0]]), TypeError, 'F1c: non-record in runRecordMsgs → TypeError');
  const foreign = dataOfType(parse(fileF1), 20); // messages from ANOTHER parse instance
  assert.throws(() => applyLapMerge(fitV, [lapsV[0], lapsV[1]], foreign), RangeError, 'F1c: non-member records → RangeError');
  const foreignLap = dataOfType(parse(fileF1), 19);
  assert.throws(() => applyLapMerge(fitV, [foreignLap[0], lapsV[1]], recsV), RangeError, 'F1c: non-member lap → RangeError');
  assert.equal(fitV.messages.length, 8, 'F1c: validation failures left the file untouched');
  pass('F1c: validation battery (7 throws, no mutation)');
}// ===========================================================================
// 2. F2 — compressed records straddling the deletion point (acceptance #4)
// ===========================================================================
console.log('F2: compressed records straddling the deletion point — absolutes survive merge + re-encode');
{
  // Layout: [defTfe, tfe(1000), defRecC, recA(1010), recB(1020), defLap,
  //          lap1(253=1020), lap2(253=1030), recC(1040), recD(1050)]
  // Chain-style offsets: recA o=10 (vs TFE), recB o=10 (vs recA),
  // recC o=10 (vs lap2's 1030), recD o=10 (vs recC). The laps are ADJACENT
  // (no compressed record between them — such a record would need a negative
  // offset against the merged lap's new end timestamp: see F2b).
  const defTfe = defMsg(0, 129, [[0, 4, 0x06]]);
  const tfeMsg = dataMsg(0, u32LE(TFE));
  const defRecC = defMsg(1, 20, [[253, 2, 0x04]]); // compressed ts field, size 2 → 12-bit
  const defLap = defMsg(2, 19, [[7, 4, 0x06], [253, 4, 0x06]]);
  const lapMsgU = (elapsed, ts) => dataMsg(2, concat([u32LE(elapsed), u32LE(ts)]));
  const fileF2 = buildFile12([
    defTfe, tfeMsg, defRecC,
    cDataMsg(1, c2(10)),            // recA → 1010
    cDataMsg(1, c2(10)),            // recB → 1020
    defLap,
    lapMsgU(20000, 1020),           // lap1: 20 s, ends 1020
    lapMsgU(30000, 1030),           // lap2: 30 s, ends 1030
    cDataMsg(1, c2(10)),            // recC → 1040 (base lap2)
    cDataMsg(1, c2(10)),            // recD → 1050 (base recC)
  ]);
  const fit = parse(fileF2);
  const [rA, rB, rC, rD] = [fit.messages[3], fit.messages[4], fit.messages[8], fit.messages[9]];
  assert.equal(val(rA, 253), 1010, 'F2: recA resolves (TFE chain)');
  assert.equal(val(rB, 253), 1020, 'F2: recB resolves (chain from recA)');
  assert.equal(val(rC, 253), 1040, 'F2: recC resolves (chain from lap2)');
  assert.equal(val(rD, 253), 1050, 'F2: recD resolves (chain from recC)');
  const laps = dataOfType(fit, 19);
  assert.equal(laps.length, 2, 'F2: two laps');

  const res = applyLapMerge(fit, [laps[0], laps[1]], [rA, rB]);
  assert.equal(val(res.targetMsg, 253), 1030, 'F2: merged 253 = run end (lap2 timestamp)');
  assert.equal(val(res.targetMsg, 7), 50, 'F2: elapsed = 20+30 s (lap sums; the ts-only records derive nothing)');
  assert.deepEqual(res.warnings, [], 'F2: no warnings');
  assert.equal(dataOfType(fit, 19).length, 1, 'F2: one lap left');

  // encode → re-parse: EVERY record timestamp equals its pre-merge absolute
  const fitB = parse(encode(fit));
  const recsB = dataOfType(fitB, 20);
  assert.deepEqual(recsB.map((m) => val(m, 253)), [1010, 1020, 1040, 1050],
    'F2: all four record absolutes survive (chain re-derived through the rewritten target)');
  assert.equal(dataOfType(fitB, 19).length, 1, 'F2: re-parse sees the single merged lap');
  assert.equal(val(dataOfType(fitB, 19)[0], 253), 1030, 'F2: re-parse merged lap timestamp');
  pass('F2: compressed chain straddling the deletion point — round-trip preserves every absolute');

  // F2b — the representability wall + atomic rollback
  // [TFE][recA 1010][lap1 253=1020][recB 1030 compressed][lap2 253=1040][recC 1050]
  const fileF2b = buildFile12([
    defTfe, tfeMsg, defRecC,
    cDataMsg(1, c2(10)),                          // recA → 1010
    defMsg(2, 19, [[7, 4, 0x06], [253, 4, 0x06]]), // lap definition (localType 2)
    lapMsgU(20000, 1020),                         // lap1 ends 1020
    cDataMsg(1, c2(10)),                          // recB → 1030 (base lap1) — BETWEEN the laps
    lapMsgU(30000, 1040),                         // lap2 ends 1040
    cDataMsg(1, c2(10)),                          // recC → 1050 (base lap2)
  ]);
  const fitW = parse(fileF2b);
  const lapsW = dataOfType(fitW, 19);
  const recsW = dataOfType(fitW, 20);
  assert.equal(val(recsW[1], 253), 1030, 'F2b: the between-laps record resolves pre-merge');
  const beforeLen = fitW.messages.length;
  const beforeRaws = fitW.messages.map((m) => Array.from(m.raw));
  const beforeDirty = fitW.messages.map((m) => m.dirty === true);
  assert.throws(() => applyLapMerge(fitW, [lapsW[0], lapsW[1]], recsW), RangeError,
    'F2b: compressed record between target and run end → negative offset → RangeError');
  assert.equal(fitW.messages.length, beforeLen, 'F2b: rollback — message list length restored');
  fitW.messages.forEach((m, i) => {
    assert.deepEqual(Array.from(m.raw), beforeRaws[i], `F2b: rollback — message ${i} raw restored`);
    assert.equal(m.dirty === true, beforeDirty[i], `F2b: rollback — message ${i} dirty restored`);
  });
  pass('F2b: the representability wall rejects atomically (full rollback)');
}

// ===========================================================================
// 3. F3 — compressed TARGET lap (253 recomputed against its unchanged base)
// ===========================================================================
console.log('F3: compressed target lap — offset recomputed against the unchanged base + overflow rejection');
{
  const defTfe = defMsg(0, 129, [[0, 4, 0x06]]);
  const tfeMsg = dataMsg(0, u32LE(TFE));
  const defRecC = defMsg(1, 20, [[253, 2, 0x04]]);
  // COMPRESSED lap definition: elapsed u32(7) + ts size 2(253) — wire order 7 then 253
  const defLapC = defMsg(2, 19, [[7, 4, 0x06], [253, 2, 0x04]]);
  // recA o=10 → 1010 (base TFE); lap1 o=10 → 1020 (base recA); lap2 o=20 → 1040 (base lap1)
  const fileF3 = buildFile12([
    defTfe, tfeMsg, defRecC,
    cDataMsg(1, c2(10)),
    defLapC,
    cDataMsg(2, concat([u32LE(20000), c2(10)])),
    cDataMsg(2, concat([u32LE(30000), c2(20)])),
  ]);
  const fit = parse(fileF3);
  const laps = dataOfType(fit, 19);
  const recA = fit.messages[3];
  assert.equal(val(recA, 253), 1010, 'F3: recA resolves');
  assert.equal(val(laps[0], 253), 1020, 'F3: compressed lap1 resolves (1010+10)');
  assert.equal(val(laps[1], 253), 1040, 'F3: compressed lap2 resolves (1020+20)');

  const res = applyLapMerge(fit, [laps[0], laps[1]], [recA]);
  const t = res.targetMsg;
  // run end = 1040; target base = recA's 1010 (unchanged — every deletion sits after the target)
  assert.equal(val(t, 253), 1040, 'F3: merged compressed 253 = run end');
  assert.equal(field(t, 253).rawValue, 30, 'F3: rawValue recomputed = 1040 − 1010 = 30');
  assert.deepEqual(rawArr(t, 253), [30 & 0xff, ((30 >> 8) & 0x0f) << 4], 'F3: rawBytes repacked (12-bit form)');
  assert.equal(t.dirty, true, 'F3: target dirty');
  assert.deepEqual(res.warnings, [], 'F3: no warnings');

  const fitB = parse(encode(fit));
  const lapB = dataOfType(fitB, 19)[0];
  assert.equal(val(lapB, 253), 1040, 'F3: re-parse: merged lap 253 = 1010 + 30 = 1040');
  assert.equal(val(dataOfType(fitB, 20)[0], 253), 1010, 'F3: re-parse: recA unchanged');
  pass('F3: compressed target 253 recomputed against its unchanged base + round-trip');

  // width overflow: a 1-BYTE compressed lap form (max 127 s) cannot carry
  // runEnd − base = 2000 − 1010 = 990 → RangeError, atomic
  const defLapB = defMsg(2, 19, [[7, 4, 0x06], [253, 1, 0x02]]);
  const defLapU = defMsg(3, 19, [[7, 4, 0x06], [253, 4, 0x06]]);
  const fileF3b = buildFile12([
    defTfe, tfeMsg, defRecC,
    cDataMsg(1, c2(10)),                       // recA → 1010
    defLapB,
    cDataMsg(2, concat([u32LE(20000), c1(10)])), // lap1 compressed 1-byte → 1020
    defLapU,
    dataMsg(3, concat([u32LE(30000), u32LE(2000)])), // lap2 uncompressed → 2000
  ]);
  const fitO = parse(fileF3b);
  const lapsO = dataOfType(fitO, 19);
  const recsO = dataOfType(fitO, 20);
  assert.equal(val(lapsO[0], 253), 1020, 'F3b: 1-byte compressed lap1 resolves');
  assert.equal(val(lapsO[1], 253), 2000, 'F3b: uncompressed lap2 resolves');
  const beforeLen = fitO.messages.length;
  assert.throws(() => applyLapMerge(fitO, [lapsO[0], lapsO[1]], recsO), RangeError,
    'F3b: offset 990 > 127 (1-byte form) → RangeError');
  assert.equal(fitO.messages.length, beforeLen, 'F3b: nothing deleted on rejection');
  pass('F3b: compressed-offset width overflow rejects atomically');
}// ===========================================================================
// 4. F4 — renormalizeCompressedTimestamps (unit: the write path itself)
// ===========================================================================
console.log('F4: renormalizer unit — manual splice, re-derivation, skip/warn, wall, bounds');
{
  const defTfe = defMsg(0, 129, [[0, 4, 0x06]]);
  const tfeMsg = dataMsg(0, u32LE(TFE));
  const defRecC = defMsg(1, 20, [[253, 2, 0x04]]);
  // [defTfe, tfe, defRecC, recA(1010), recB(1030), recC(1050)] — chain o=10/20/20
  const buildChain = () => buildFile12([
    defTfe, tfeMsg, defRecC,
    cDataMsg(1, c2(10)), cDataMsg(1, c2(20)), cDataMsg(1, c2(20)),
  ]);
  const fit = parse(buildChain());
  assert.deepEqual(dataOfType(fit, 20).map((m) => val(m, 253)), [1010, 1030, 1050], 'F4: chain resolves');

  // Simulate an external deletion of recB (the chain base of recC), then
  // renormalize from recC's new index: its stored offset 20 (vs the gone
  // recB 1030) must become 40 (vs recA 1010) — dirty, re-encodable.
  fit.messages.splice(4, 1); // recB out; recC now at index 4
  const res = renormalizeCompressedTimestamps(fit, 4);
  assert.equal(res.changed, 1, 'F4: one message re-written');
  assert.equal(res.skipped, 0, 'F4: nothing skipped');
  assert.deepEqual(res.warnings, [], 'F4: no warnings');
  const recC = fit.messages[4];
  assert.equal(field(recC, 253).rawValue, 40, 'F4: offset re-derived = 1050 − 1010 = 40');
  assert.equal(val(recC, 253), 1050, 'F4: the resolved absolute is UNCHANGED');
  assert.equal(recC.dirty, true, 'F4: the changed message is dirty (encoder re-encodes it)');
  assert.equal(fit.messages[3].dirty, false, 'F4: recA stays clean');
  const fitB = parse(encode(fit));
  assert.deepEqual(dataOfType(fitB, 20).map((m) => val(m, 253)), [1010, 1050],
    'F4: encode→re-parse preserves both absolutes through the new chain');
  pass('F4: write path — splice + re-derivation + dirty + round-trip');

  // unchanged offsets stay CLEAN (base value identical → no write, no dirty)
  const fitU = parse(buildChain());
  fitU.messages.splice(4, 1); // recB out — but recC's base VALUE is unchanged...
  const resU = renormalizeCompressedTimestamps(fitU, 3);
  // walk from recB's old slot: recB gone; recC base = recA 1010 → offset 40 ≠ 20 → changes.
  // (A true no-op case: renormalize where nothing moved:)
  assert.equal(resU.changed, 1, 'F4: (sanity) recC still rewrites after recB removal');
  const fitN = parse(buildChain());
  const resN = renormalizeCompressedTimestamps(fitN, 3);
  assert.equal(resN.changed, 0, 'F4: untouched chain → zero changes');
  assert.equal(resN.skipped, 0, 'F4: untouched chain → nothing skipped');
  assert.equal(fitN.messages[4].dirty, false, 'F4: untouched chain → nothing dirty');
  pass('F4: unchanged chains are left clean (no spurious dirty)');

  // unresolvable (no TFE anywhere): value null → skip + warn, bytes untouched
  const fitX = parse(buildFile12([defRecC, cDataMsg(1, c2(10))]));
  assert.equal(val(fitX.messages[1], 253), null, 'F4: no TFE → unresolvable at parse');
  const resX = renormalizeCompressedTimestamps(fitX, 0);
  assert.equal(resX.changed, 0, 'F4: unresolvable → nothing changed');
  assert.equal(resX.skipped, 1, 'F4: unresolvable → skipped');
  assert.equal(resX.warnings.length, 1, 'F4: unresolvable → one warning');
  assert.match(resX.warnings[0], /unresolvable/, 'F4: warning explains');
  assert.equal(fitX.messages[1].dirty, false, 'F4: unresolvable bytes untouched');
  pass('F4: unresolvable compressed timestamps skip + warn');

  // negative offset → RangeError, nothing applied
  const fitW = parse(buildChain());
  fitW.messages[5].fields[0].value = 1005; // simulate an inconsistent state (< base recB 1030)
  const beforeDirty = fitW.messages.map((m) => m.dirty === true);
  assert.throws(() => renormalizeCompressedTimestamps(fitW, 4), RangeError, 'F4: negative offset → RangeError');
  fitW.messages.forEach((m, i) => assert.equal(m.dirty === true, beforeDirty[i], 'F4: nothing applied on rejection'));
  pass('F4: negative offset rejects (phase-1 atomicity)');

  // bounds validation + empty walk
  const fitV = parse(buildChain());
  assert.throws(() => renormalizeCompressedTimestamps(fitV, -1), RangeError, 'F4: fromIndex −1 → RangeError');
  assert.throws(() => renormalizeCompressedTimestamps(fitV, fitV.messages.length + 1), RangeError, 'F4: fromIndex past end → RangeError');
  const resV = renormalizeCompressedTimestamps(fitV, fitV.messages.length);
  assert.equal(resV.changed, 0, 'F4: fromIndex == length → no-op');
  pass('F4: bounds validation');
}

// ===========================================================================
// 5. F5 — the bundled sample (acceptance #1, headless Save… path)
// ===========================================================================
console.log('F5: bundled sample — acceptance #1 (merge the "Laps 1–2" run, Save… round-trip)');
{
  const SAMPLE_URL = new URL('../sample-ride.fit', import.meta.url);
  const fit = parse(readFileSync(SAMPLE_URL));
  const data = buildProfileData(fit);
  // The sample's laps carry NO sport (field 25) — the session does (field 5 =
  // cycling): the T22 session-sport fallback the UI applies (fileSportOf).
  const sessMsg = fit.messages.find((m) => m.kind === 'data' && m.definition.messageType === 18);
  const fallbackSport = val(sessMsg, 5);
  const runs = lapRuns(data.points, data.laps, fallbackSport);
  assert.equal(runs.length, 1, 'F5: the sample is one run');
  assert.equal(runs[0].lapIdxs.length, 2, 'F5: the run holds both laps');
  assert.equal(runs[0].label, 'Laps 1–2', 'F5: the run label');

  // Pre-merge ground truth: every record's timestamp + raw bytes
  const recs = recordMsgsWithTs(fit);
  assert.equal(recs.length, data.points.length, 'F5: the message mapper mirrors buildProfileData 1:1');
  assert.equal(recs.length, 4398, 'F5: 4398 records');
  const preTs = recs.map((m) => val(m, 253));
  const preRaw = recs.map((m) => Array.from(m.raw));

  // The UI's resolution: T21 region point indices → record messages (boundary dedup)
  const runRecs = regionRecordMsgs(fit, runs[0]);
  assert.equal(runRecs.length, 4398, 'F5: the run covers the whole record stream (T21 tiling)');

  const res = applyLapMerge(fit, runs[0].msgs, runRecs);
  const t = res.targetMsg;
  assert.deepEqual(res.warnings, [], 'F5: no warnings');
  assert.equal(dataOfType(fit, 19).length, 1, 'F5: exactly 1 lap (19) data message');

  // acceptance #1 values
  assert.equal(val(t, 2), 1164922194, 'F5: startTime 1164922194 (unchanged — the run start)');
  assert.equal(val(t, 253), 1164926732, 'F5: timestamp 1164926732 (the run END)');
  assert.equal(val(t, 7), 4538, 'F5: totalElapsedTime 4538 = 4044 + 494');
  assert.ok(near(val(t, 9), 37730.21, 1e-6), `F5: totalDistance 37730.21 = lap1+lap2 sums (odometer-shadowed; got ${val(t, 9)})`);
  assert.equal(val(t, 8), 4399, 'F5: totalTimerTime 4399 = 3916 + 483');
  assert.equal(val(t, 21), 186, 'F5: totalAscent 186 = 175 + 11');
  assert.equal(val(t, 22), 181, 'F5: totalDescent 181 = 158 + 23');
  // record-derived (T15 name rule; profile-scale rounding mirrored)
  const speeds = runRecs.map((m) => val(m, 6)).filter((v) => v !== null);
  const expAvgSpeed = Math.round((speeds.reduce((s, v) => s + v, 0) / speeds.length) * 1000) / 1000;
  assert.equal(val(t, 13), expAvgSpeed, 'F5: avgSpeed record-derived (mean of 4392 finite record speeds)');
  assert.equal(val(t, 14), Math.max(...speeds), 'F5: maxSpeed record-derived');
  const hrs = runRecs.map((m) => val(m, 3)).filter((v) => v !== null);
  assert.equal(val(t, 15), Math.round(hrs.reduce((s, v) => s + v, 0) / hrs.length), 'F5: avgHeartRate record-derived');
  assert.equal(val(t, 16), Math.max(...hrs), 'F5: maxHeartRate record-derived');
  // T31 (rev 2.1): normalizedPower is now DERIVED from the run's records
  // (pinned WKO 30 s moving avg over all 4392 power samples: 215.98 →
  // rounds to 216 — the device's own session value). The v1 "keeps the
  // target 214" assertion pinned the superseded limitation; rev-2.1 spec's
  // "no t23 test changes" line is unsatisfiable against its own acceptance
  // criterion "never kept from the first lap" — updated here (handoff note).
  assert.equal(val(t, 33), 216, 'F5: normalizedPower DERIVED from records (215.98 → 216; T31 rev 2.1)');
  // totalWork (41) absent from the sample's laps — derivation must be absent-safe.
  assert.equal(val(t, 41), null, 'F5: totalWork stays absent (field not carried by the target lap)');
  assert.equal(val(t, 24), 0, 'F5: lapTrigger keeps the target value');
  assert.equal(val(t, 61), 1, 'F5: repetitionNum keeps the target value');

  // Save… path: encode → re-parse — the merged file carries the single lap and
  // ALL 4398 record timestamps AND raw bytes are identical (compressed chain
  // N/A here — the sample is uncompressed; the assert is the byte-stability proof)
  const out = encode(fit);
  const fitB = parse(out);
  const lapsB = dataOfType(fitB, 19);
  assert.equal(lapsB.length, 1, 'F5: Save… output re-parses with the same single lap');
  assert.equal(val(lapsB[0], 2), 1164922194, 'F5: output startTime');
  assert.equal(val(lapsB[0], 253), 1164926732, 'F5: output timestamp');
  assert.equal(val(lapsB[0], 7), 4538, 'F5: output elapsed');
  assert.ok(near(val(lapsB[0], 9), 37730.21, 1e-6), 'F5: output distance');
  const recsB = recordMsgsWithTs(fitB);
  assert.equal(recsB.length, 4398, 'F5: output keeps all 4398 records');
  recsB.forEach((m, i) => {
    assert.equal(val(m, 253), preTs[i], `F5: record ${i} timestamp identical`);
    assert.deepEqual(Array.from(m.raw), preRaw[i], `F5: record ${i} raw bytes identical`);
  });
  pass('F5: acceptance #1 — sample merge values + byte-stable records + Save… round-trip');
}// ===========================================================================
// 6. F6 — multi-run file (acceptance #2): runs merge independently
// ===========================================================================
console.log('F6: multi-run — merging run 1 leaves run 2 byte-identical; recomputed indices merge run 2');
{
  // 4 laps: L1,L2 cycling (sport 2), L3,L4 running (sport 17); laps carry
  // field 25 directly (no session fallback needed). 5 records span the ride.
  const LAP_FIELDS = [[2, 4, 0x06], [7, 4, 0x06], [25, 1, 0x00], [253, 4, 0x06]];
  const recMsg = (t) => dataMsg(0, concat([u8([70]), u32LE(t)]));
  const lapMsg = (start, elapsed, sport, ts) => dataMsg(1, concat([u32LE(start), u32LE(elapsed), u8([sport]), u32LE(ts)]));
  const fileF6 = buildFile12([
    defMsg(0, 20, [[3, 1, 0x02], [253, 4, 0x06]]),
    recMsg(T), recMsg(T + 100), recMsg(T + 200), recMsg(T + 300), recMsg(T + 400),
    defMsg(1, 19, LAP_FIELDS),
    lapMsg(T, 100000, 2, T + 100),        // L1 cycling
    lapMsg(T + 100, 100000, 2, T + 200),  // L2 cycling
    lapMsg(T + 200, 100000, 17, T + 300), // L3 running
    lapMsg(T + 300, 100000, 17, T + 400), // L4 running
  ]);
  const fit = parse(fileF6);
  let data = buildProfileData(fit);
  let runs = lapRuns(data.points, data.laps, null);
  assert.equal(runs.length, 2, 'F6: two runs');
  assert.equal(runs[0].sport, 2, 'F6: run 1 = cycling');
  assert.equal(runs[1].sport, 17, 'F6: run 2 = running');

  const laps = dataOfType(fit, 19);
  const recs = recordMsgsWithTs(fit);
  assert.equal(recs.length, 5, 'F6: five records');
  const l3RawBefore = Array.from(laps[2].raw);
  const l4RawBefore = Array.from(laps[3].raw);

  // Merge run 1 (cycling): records via the T21 region tiling (boundary dedup)
  const run1Recs = regionRecordMsgs(fit, runs[0]);
  const resA = applyLapMerge(fit, runs[0].msgs, run1Recs);
  assert.equal(val(resA.targetMsg, 253), T + 200, 'F6: run 1 merged 253 = L2 end');
  assert.equal(val(resA.targetMsg, 7), 200, 'F6: run 1 elapsed = 100+100 s');
  assert.equal(val(resA.targetMsg, 25), 2, 'F6: merged lap keeps sport 2');
  assert.equal(dataOfType(fit, 19).length, 3, 'F6: three laps left');
  // run 2's laps untouched — byte-identical, still members
  assert.deepEqual(Array.from(laps[2].raw), l3RawBefore, 'F6: L3 raw byte-identical');
  assert.deepEqual(Array.from(laps[3].raw), l4RawBefore, 'F6: L4 raw byte-identical');
  assert.equal(fit.messages.indexOf(laps[2]) >= 0, true, 'F6: L3 still present');
  assert.equal(fit.messages.indexOf(laps[3]) >= 0, true, 'F6: L4 still present');
  assert.equal(laps[2].dirty, false, 'F6: L3 clean');
  assert.equal(laps[3].dirty, false, 'F6: L4 clean');

  // Recompute runs from the NEW data (indices shifted): run 1 is now a
  // single-lap run (nothing to merge), run 2 still has two laps → merge it.
  data = buildProfileData(fit);
  runs = lapRuns(data.points, data.laps, null);
  assert.equal(runs.length, 2, 'F6: recomputed — still two runs');
  assert.equal(runs[0].lapIdxs.length, 1, 'F6: recomputed run 1 is single-lap (merged)');
  assert.equal(runs[1].lapIdxs.length, 2, 'F6: recomputed run 2 still has both laps');
  const lapsB = dataOfType(fit, 19); // [merged-L1L2, L3, L4]
  const run2Recs = regionRecordMsgs(fit, runs[1]);
  const resB = applyLapMerge(fit, [lapsB[1], lapsB[2]], run2Recs);
  assert.equal(val(resB.targetMsg, 253), T + 400, 'F6: run 2 merged 253 = L4 end');
  assert.equal(val(resB.targetMsg, 25), 17, 'F6: merged lap keeps sport 17');
  assert.equal(dataOfType(fit, 19).length, 2, 'F6: two laps left (one per run)');
  const fitB = parse(encode(fit));
  assert.deepEqual(dataOfType(fitB, 19).map((m) => val(m, 253)), [T + 200, T + 400], 'F6: round-trip — both merged laps');
  pass('F6: acceptance #2 — independent run merges + recomputed indices');
}

console.log(`\nt23-merge-lap: all ${checks} checks passed`);