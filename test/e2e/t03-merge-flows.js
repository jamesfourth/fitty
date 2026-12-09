#!/usr/bin/env node
/**
 * E2E merge flows (T33): Merge-laps toggle → run chip → Save merge (T31
 * confirmation naming the recomputed normalizedPower + the rev-2 FACTUAL
 * kept-fields caveat) → Undo merge (T32) → re-merge → Save… download →
 * re-parse the downloaded bytes in a fresh Node process (ONE lap message,
 * 4,398 records intact, CRC/size integrity clean).
 *
 * Style follows t01-smoke.js (plain node, no framework): a default export
 * { name, run(page) } collected by run-all-e2e.js. Its own dev server on a
 * DISTINCT port (8125 — t01 8123, t02 8124, serve.js 8080) so the file's
 * failure mode is isolated; startServer is a deliberate copy of t01's.
 *
 * Ground truths (probes/tmp-t33-probe.mjs, 2026-12-06):
 *   - sample = ONE run "Laps 1–2" (en dash), sportDisplay "cycling"
 *   - merge confirmation: "Merged Laps 1–2 into one lap — recomputed:
 *     normalizedPower" (em dash; totalWork NOT named — the sample lap has
 *     no field 41, T31 absent-safe rule)
 *   - caveat: "Merged Laps 1–2 into one lap — kept from the first lap:
 *     startTime, repetitionNum, lapTrigger, maxCadence, maxHeartRate,
 *     minAltitude, maxAltitude"
 *   - undo notice: "Merge undone — restored the pre-merge state"
 *   - merged re-parse: 1 lap msg, 4398 record msgs, checkIntegrity []
 *   - download name: "sample-ride-edited.fit"
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';

// test/e2e/t03-merge-flows.js → project root
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SAMPLE_FIT = join(ROOT, 'sample-ride.fit');

const PORT = 8125; // distinct from t01 (8123), t02 (8124), serve.js (8080)

// The sample's run label uses an EN DASH; the UI notices use an EM DASH.
// Spelled with escapes so the exact codepoints cannot drift in this source.
const EN = '\u2013';
const EM = '\u2014';
const RUN_LABEL = `Laps 1${EN}2`;
const MERGE_CONFIRM = `Merged ${RUN_LABEL} into one lap ${EM} recomputed: normalizedPower`;
const UNDO_CONFIRM = `Merge undone ${EM} restored the pre-merge state`;
const KEPT_FIELDS = [
  'startTime', 'repetitionNum', 'lapTrigger',
  'maxCadence', 'maxHeartRate', 'minAltitude', 'maxAltitude',
];
const MERGE_CAVEAT =
  `Merged ${RUN_LABEL} into one lap ${EM} kept from the first lap: ${KEPT_FIELDS.join(', ')}`;
const DOWNLOAD_NAME = 'sample-ride-edited.fit';

function assert(cond, msg) {
  if (!cond) throw new Error(`assertion failed: ${msg}`);
}

/** Start `node serve.js <port>` and wait until it answers on PORT. */
function startServer() {
  const proc = spawn(process.execPath, [join(ROOT, 'serve.js'), String(PORT)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const url = `http://127.0.0.1:${PORT}/index.html`;
  let stderr = '';
  proc.stderr.on('data', (chunk) => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`serve.js did not start within 5s (stderr: ${stderr.trim()})`));
    }, 5000);
    proc.stdout.on('data', async (chunk) => {
      try {
        const res = await fetch(url);
        if (res.ok) {
          clearTimeout(timer);
          resolve({ proc, url });
        }
      } catch { /* not serving yet */ }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(
        `serve.js exited early (code ${code}) — port ${PORT} in use? stderr: ${stderr.trim()}`
      ));
    });
  });
}

/** Message-table row cells (trimmed) for the row whose Message cell matches. */
async function rowCells(page, name) {
  return page.evaluate((rowName) => {
    const tr = [...document.querySelectorAll('#message-table-body tr')]
      .find((r) => r.cells[0] && r.cells[0].textContent.trim() === rowName);
    return tr ? [...tr.cells].map((c) => c.textContent.trim()) : null;
  }, name);
}

/** Wait until the profile info line (#data-profile-info) contains `needle`. */
function waitForInfo(page, needle) {
  return page.waitForFunction(
    (n) => (document.querySelector('#data-profile-info')?.textContent || '').includes(n),
    needle,
    { timeout: 5000 }
  );
}

/** Wait until #lap-chips is visible and carries exactly one run chip. */
function waitForOneChip(page) {
  return page.waitForFunction(
    () => {
      const chips = document.querySelector('#lap-chips');
      return !!chips && !chips.hidden && chips.querySelectorAll('.dp-chip').length === 1;
    },
    null,
    { timeout: 5000 }
  );
}

/**
 * Re-parse a .fit file in a FRESH Node process using the app's own library
 * (spec: spawn `node --input-type=module -e` importing app/js/index.js).
 * Returns { lap, record, issues } — data-message counts for types 19/20 and
 * checkIntegrity's warning list (empty array = clean). Throws on any
 * non-zero exit (parse error, bad CRC crash, …).
 */
function reparseInNode(filePath) {
  const libUrl = pathToFileURL(join(ROOT, 'app/js/index.js')).href;
  const code = [
    `const { readFileSync } = await import('node:fs');`,
    `const lib = await import(${JSON.stringify(libUrl)});`,
    `const fit = lib.parse(readFileSync(${JSON.stringify(filePath)}));`,
    `const count = (t) => fit.messages.filter((m) => m && m.kind === 'data'`,
    `  && m.definition && m.definition.messageType === t).length;`,
    `console.log(JSON.stringify({ lap: count(19), record: count(20),`,
    `  issues: lib.checkIntegrity(fit) }));`,
  ].join('\n');
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8',
    timeout: 30000,
  });
  if (res.status !== 0) {
    throw new Error(`re-parse failed (exit ${res.status}): ${(res.stderr || '').trim()}`);
  }
  return JSON.parse(res.stdout.trim().split('\n').pop());
}

export default {
  name: 'e2e merge flows: merge, caveat, undo, re-merge, save + re-parse',
  async run(page) {
    assert(existsSync(SAMPLE_FIT), `sample .fit missing: ${SAMPLE_FIT}`);
    const { proc, url } = await startServer();
    const pageErrors = [];
    const tmpFit = join(tmpdir(), `t33-merged-${process.pid}.fit`);
    try {
      page.on('pageerror', (err) => pageErrors.push(String(err)));
      page.on('console', (msg) => {
        if (msg.type() === 'error') pageErrors.push(`console.error: ${msg.text()}`);
      });

      await page.goto(url, { waitUntil: 'networkidle' });

      // 1. Load the sample; toggle Merge laps → one run chip (T30: the
      //    sample is one 2-lap run).
      await page.setInputFiles('#file-picker', SAMPLE_FIT);
      await page.waitForFunction(
        () => document.querySelector('#message-table-body')?.children.length > 0,
        null,
        { timeout: 10000 }
      );
      assert(await page.isEnabled('#merge-laps-btn'), 'merge toggle enabled for the 2-lap sample');

      // T50 (REGEX-SPEC §5 B-t32-check-2a migration): the undo-button static
      // contract that t32 used to prove by scraping index.html source text —
      // now observed in the real DOM. Hidden before any merge, carries the
      // discarded-edits title, and sits in the same toolbar as Save merge.
      assert(await page.isHidden('#undo-merge-btn'),
        'undo button hidden BEFORE any merge (migrated from t32 check 2a)');
      assert(
        (await page.getAttribute('#undo-merge-btn', 'title')) ===
          'Restore the state before the last merge (edits made after it are discarded)',
        'undo button title carries the discarded-edits semantics'
      );
      assert(
        await page.evaluate(() => {
          const save = document.querySelector('#save-merge-btn');
          const undo = document.querySelector('#undo-merge-btn');
          return !!save && !!undo && save.parentElement === undo.parentElement;
        }),
        '#save-merge-btn and #undo-merge-btn share the same toolbar parent (adjacency)'
      );

      await page.click('#merge-laps-btn');
      await waitForOneChip(page);
      const chipText = await page.textContent('#lap-chips .dp-chip');
      assert(chipText.includes(RUN_LABEL), `run chip names the run (got "${chipText}")`);

      // 2. Select the run → Save merge enables → click → T31 confirmation
      //    (names the recomputed normalizedPower) + rev-2 FACTUAL caveat.
      await page.click('#lap-chips .dp-chip');
      assert(
        await page.evaluate(() =>
          document.querySelector('#lap-chips .dp-chip')?.classList.contains('dp-chip-sel')),
        'chip carries the selected style'
      );
      assert(await page.isEnabled('#save-merge-btn'), 'Save merge enabled once a run is selected');
      await page.click('#save-merge-btn');
      await waitForInfo(page, MERGE_CONFIRM);
      const infoText = await page.textContent('#data-profile-info');
      assert(infoText.includes(MERGE_CONFIRM), `merge confirmation text (got "${infoText}")`);
      assert(
        !infoText.includes('totalWork'),
        'sample lap has no totalWork field — the confirmation must not name it (T31 absent-safe)'
      );
      assert(await page.isVisible('#merge-caveat'), 'kept-fields caveat visible after merge');
      const caveat = await page.textContent('#merge-caveat');
      assert(
        caveat === MERGE_CAVEAT,
        `caveat is the exact rev-2 factual kept-fields line (got "${caveat}")`
      );
      assert(
        !caveat.includes('not derivable'),
        'caveat uses rev-2 factual framing (rev-1 "not derivable" wording must never appear)'
      );
      assert(await page.isVisible('#undo-merge-btn'), 'Undo merge revealed after a successful merge');
      // T50: the reveal transition itself is part of the migrated 2a contract —
      // re-check the title survived the reveal (state mutation never touches it).
      assert(
        (await page.getAttribute('#undo-merge-btn', 'title')) ===
          'Restore the state before the last merge (edits made after it are discarded)',
        'undo button title intact after the reveal'
      );
      assert(await page.isHidden('#save-error'), 'no merge error shown');
      const lapMerged = await rowCells(page, 'lap');
      assert(lapMerged && lapMerged[2] === '1', `merged file shows ONE lap row count (got ${lapMerged && lapMerged[2]})`);

      // 3. Undo merge (T32) → notice, caveat hidden, both laps restored.
      await page.click('#undo-merge-btn');
      await waitForInfo(page, UNDO_CONFIRM);
      assert(await page.isHidden('#merge-caveat'), 'caveat hidden after undo');
      assert(await page.isHidden('#undo-merge-btn'), 'Undo merge hidden again after undo');
      const lapRestored = await rowCells(page, 'lap');
      assert(lapRestored && lapRestored[2] === '2', `undo restored both laps (got ${lapRestored && lapRestored[2]})`);

      // 4. Re-merge (selection was consumed by the first merge), then Save…
      //    → capture the download → re-parse the bytes in Node.
      await waitForOneChip(page);
      await page.click('#lap-chips .dp-chip');
      assert(await page.isEnabled('#save-merge-btn'), 'Save merge enabled for the re-merge');
      await page.click('#save-merge-btn');
      await waitForInfo(page, MERGE_CONFIRM);

      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 10000 }),
        page.click('#save-btn'),
      ]);
      assert(
        download.suggestedFilename() === DOWNLOAD_NAME,
        `download name (got "${download.suggestedFilename()}")`
      );
      await download.saveAs(tmpFit);
      const result = reparseInNode(tmpFit);
      assert(result.lap === 1, `downloaded merged file has ONE lap message (got ${result.lap})`);
      assert(result.record === 4398, `downloaded file keeps all 4398 records (got ${result.record})`);
      assert(
        Array.isArray(result.issues) && result.issues.length === 0,
        `downloaded file parses clean (integrity issues: ${JSON.stringify(result.issues)})`
      );

      // T54 (REGEX-SPEC §5 A6/B-t31-asset migration): the t31 §5 static pins
      // over index.html/styles.css/ui.js source text (#merge-caveat id/class/
      // hidden, .merge-caveat rule, clearMergeCaveat anchor) die here — the
      // caveat-visible-with-exact-text assertions above plus this
      // clear-on-fresh-load step ARE the effects those pins guessed at. The
      // freshly downloaded merged file doubles as the "new file" (distinct
      // name) — no second fixture needed. Precondition first: the re-merge
      // just above re-showed the caveat, so the hidden-after-load assertion
      // below observes a real visible→hidden transition, not a vacuous pass.
      assert(await page.isVisible('#merge-caveat'),
        'caveat re-visible after the re-merge (precondition for the clear-on-load step)');
      await page.setInputFiles('#file-picker', tmpFit);
      await page.waitForFunction(
        (name) => document.querySelector('#file-pick-name')?.textContent === name,
        tmpFit.split('/').pop(),
        { timeout: 10000 }
      );
      assert(await page.isHidden('#merge-caveat'),
        'caveat hidden after loading a fresh file (migrated from t31 §5 clear-on-load pin)');

      // 5. No uncaught page errors during the whole session (t01 pattern).
      assert(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`);
    } finally {
      proc.kill();
      rmSync(tmpFit, { force: true });
    }
  },
};