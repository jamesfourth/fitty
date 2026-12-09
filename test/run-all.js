#!/usr/bin/env node
/**
 * T18 — full-regression runner: runs every `test/tNN-*.js` SEQUENTIALLY and
 * reports a PASS/FAIL line per file.
 *
 * Design:
 *   - Each test spawns as its own `node <file>` process (fresh module state —
 *     no cross-test contamination), started only after the previous one exits.
 *   - The child CWD is pinned to the PROJECT ROOT (the parent of `test/`):
 *     t08 and t15 read the sample `.fit` via a CWD-relative path, so this
 *     keeps the suite green no matter where run-all.js itself is launched
 *     from (e.g. the workspace root).
 *   - Child stdout/stderr are captured; PASS lines print bare, FAIL lines are
 *     followed by the captured output (indented) for diagnosis.
 *
 * Exit codes:
 *   0 — every non-skipped test file passed (skips are reported, never fatal)
 *   1 — at least one test file failed
 *   2 — no test files found (runner misconfiguration)
 *
 * Local-only resources (fresh-clone gating):
 *   One working-copy resource is intentionally never part of the public
 *   repo — the sample `.fit` fixture (`*.fit` is gitignored). Tests that
 *   need it cannot run on a fresh clone; the runner SKIPs them with a
 *   reason instead of failing. The REQUIRES manifest below is the single
 *   place that knows which test needs what. Wherever the fixture exists
 *   (development machine, CI with fixtures provisioned) the full suite
 *   runs exactly as before.
 *
 * Convention (EXECUTION.md): stdlib only, no frameworks.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const testDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = dirname(testDir);
const SELF = 'run-all.js';

// tNN-*.js, sorted; run-all.js itself never matches the tNN- pattern.
const files = readdirSync(testDir)
  .filter((f) => f !== SELF && /^t\d{2}-.+\.js$/.test(f))
  .sort();

// --- Local-only resources (fresh-clone gating) ------------------------------
const LOCAL_RESOURCES = {
  'sample-ride.fit': join(projectRoot, 'sample-ride.fit'),
};

// Which test file needs which local-only resource. Grounded empirically on a
// fresh clone: t02/t04/t17/t48 pass with nothing present; the other 24 fail
// on the missing fixture. If a new test starts using one of these resources,
// add its row here.
const REQUIRES = {
  't03-buffer.js': ['sample-ride.fit'],
  't05-header.js': ['sample-ride.fit'],
  't06-definition.js': ['sample-ride.fit'],
  't07-data.js': ['sample-ride.fit'],
  't08-parse-file.js': ['sample-ride.fit'],
  't09-roundtrip.js': ['sample-ride.fit'],
  't11-ui-rows.js': ['sample-ride.fit'],
  't12-ui-inspector.js': ['sample-ride.fit'],
  't13-edit-field.js': ['sample-ride.fit'],
  't14-encode-dirty.js': ['sample-ride.fit'],
  't15-aggregate.js': ['sample-ride.fit'],
  't16-recalc-wire.js': ['sample-ride.fit'],
  't19-ui-edit.js': ['sample-ride.fit'],
  't20-profile.js': ['sample-ride.fit'],
  't21-lap-regions.js': ['sample-ride.fit'],
  't23-merge-lap.js': ['sample-ride.fit'],
  't24-profile-resolution.js': ['sample-ride.fit'],
  't27-hide-raw.js': ['sample-ride.fit'],
  't28-file-picker.js': ['sample-ride.fit'],
  't29-recalc-correctness.js': ['sample-ride.fit'],
  't30-sport-resolution.js': ['sample-ride.fit'],
  't31-merge-derivations.js': ['sample-ride.fit'],
  't32-merge-undo.js': ['sample-ride.fit'],
  't49-harness.js': ['sample-ride.fit'],
};

if (files.length === 0) {
  console.error(`run-all: no test files matching tNN-*.js in ${testDir}`);
  process.exit(2);
}

const indent = (s) => s
  .replace(/\n$/, '')
  .split('\n')
  .map((l) => `        ${l}`)
  .join('\n');

console.log(`FIT File Editor — ${files.length} test files (sequential, CWD: ${projectRoot})`);
console.log('');

const failed = [];
const skipped = [];
const t0 = Date.now();

for (const f of files) {
  const missing = (REQUIRES[f] ?? []).filter((r) => !existsSync(LOCAL_RESOURCES[r]));
  if (missing.length > 0) {
    skipped.push(f);
    console.log(`  SKIP  ${f} — needs local-only resource(s): ${missing.join(', ')}`);
    continue;
  }

  const res = spawnSync(process.execPath, [join(testDir, f)], {
    cwd: projectRoot,
    encoding: 'utf8',
  });

  if (res.error) {
    failed.push(f);
    console.log(`  FAIL  ${f} (spawn error: ${res.error.message})`);
    continue;
  }

  if (res.status === 0) {
    console.log(`  PASS  ${f}`);
  } else {
    failed.push(f);
    console.log(`  FAIL  ${f} (exit ${res.status})`);
    if (res.stdout) console.log(indent(res.stdout));
    if (res.stderr) console.log(indent(res.stderr));
  }
}

const seconds = ((Date.now() - t0) / 1000).toFixed(1);
console.log('');
const ran = files.length - skipped.length;
console.log(`${ran - failed.length}/${ran} passed in ${seconds}s`
  + (skipped.length > 0 ? ` — ${skipped.length} skipped` : ''));

if (skipped.length > 0) {
  console.log('');
  console.log('Skipped tests need a working-copy resource that is never');
  console.log('committed (the sample .fit fixture). It runs automatically');
  console.log('wherever it exists.');
}

if (failed.length > 0) {
  console.error(`Failed: ${failed.join(', ')}`);
  process.exit(1);
}