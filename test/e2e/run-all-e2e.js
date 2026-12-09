#!/usr/bin/env node
/**
 * E2E test runner (Playwright, headless Chromium).
 *
 * Runs every t*-*.js file in this directory. Each module default-exports
 * { name, run(browser) }; one browser is shared across tests, each test
 * gets a fresh page (and, where relevant, its own dev-server instance).
 *
 * This is the only place Playwright is imported. Production code stays
 * zero-dependency — playwright lives in devDependencies only.
 *
 * Usage:  npm run test:e2e
 *   or:   node test/e2e/run-all-e2e.js
 *
 * Browser resolution: test/e2e/browser.mjs prefers Playwright's bundled
 * Chromium, then falls back to a system Chromium (see that file).
 *
 * Fresh-clone gating: every e2e test drives the app with the sample .fit
 * fixture (local-only; `*.fit` is gitignored) and the suite needs the
 * Playwright stack (devDependency). When either is absent the whole suite
 * SKIPS cleanly with a reason (exit 0) instead of crashing — so a fresh
 * clone stays green. Where both exist, behavior is unchanged.
 */

import { readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const projectRoot = resolve(HERE, '..', '..');

const files = (await readdir(HERE))
  .filter((f) => /^t\d+-.*\.js$/.test(f))
  .sort();

if (files.length === 0) {
  console.error('e2e: no t*-*.js test files found');
  process.exit(1);
}

// --- Fresh-clone gating ------------------------------------------------------
// Load browser.mjs dynamically: on a fresh clone `playwright` is not
// installed yet, and a static import would crash the runner before it could
// report anything useful.
let launchBrowser = null;
let browserLoadError = null;
try {
  ({ launchBrowser } = await import('./browser.mjs'));
} catch (err) {
  browserLoadError = err;
}

const skipReasons = [];
if (!existsSync(join(projectRoot, 'sample-ride.fit'))) {
  skipReasons.push('sample .fit fixture (local-only; *.fit is gitignored)');
}
if (browserLoadError) {
  skipReasons.push(`Playwright stack (${browserLoadError.code || browserLoadError.message})`);
}
if (skipReasons.length > 0) {
  console.log(`e2e: SKIPPED — 0/${files.length} tests run; missing: ${skipReasons.join('; ')}`);
  console.log('e2e: provide the local-only sample fixture, run `npm install`,');
  console.log('     and ensure a launchable Chromium to enable the e2e suite.');
  process.exit(0);
}

let browser;
try {
  browser = await launchBrowser();
} catch (err) {
  console.error(`e2e: cannot launch browser — ${err.message}`);
  process.exit(1);
}
console.log(''); // (browser.mjs already reported which candidate launched)

let passed = 0;
let failed = 0;
const failures = [];

for (const file of files) {
  const mod = await import(pathToFileURL(join(HERE, file)).href);
  const { name, run } = mod.default;
  const t0 = Date.now();
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await run(page, browser);
    console.log(`PASS  ${file}  ${name}  (${Date.now() - t0}ms)`);
    passed++;
  } catch (err) {
    console.error(`FAIL  ${file}  ${name}`);
    console.error(`      ${err.stack || err.message}`);
    failed++;
    failures.push(file);
  } finally {
    await context.close();
  }
}

await browser.close();

console.log(`\ne2e: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error(`failed files: ${failures.join(', ')}`);
  process.exit(1);
}