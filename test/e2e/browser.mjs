#!/usr/bin/env node
/**
 * Shared browser launcher for the e2e suite.
 *
 * WHY THIS EXISTS: two environment quirks make a bare `chromium.launch()`
 * unreliable across hosts:
 *
 *   1. The Playwright CDN (cdn.playwright.dev → storage.googleapis.com) is
 *      blocked in some sandboxes, so `npx playwright install chromium` may
 *      never have run.
 *   2. On Alpine (musl), the bundled browser is the Ubuntu/glibc fallback
 *      build and CANNOT execute (missing fortify symbols like __memset_chk),
 *      even though the file exists. Alpine's own `apk add chromium` works.
 *
 * So we resolve candidates in order and try each with an actual launch:
 *
 *   1. $PLAYWRIGHT_CHROMIUM_PATH if set and it exists.
 *   2. Playwright's bundled Chromium (normal `npx playwright install
 *      chromium` result — preferred on glibc dev machines).
 *   3. A system Chromium binary (Alpine /usr/bin/chromium-browser,
 *      Homebrew chromium on macOS, …).
 *
 * The first candidate that launches wins. Playwright drives any reasonably
 * modern Chromium via CDP, so the system build tests identically.
 */

import { existsSync } from 'node:fs';
import { chromium } from 'playwright';

const SYSTEM_CANDIDATES = [
  '/usr/bin/chromium-browser', // Alpine apk package
  '/usr/bin/chromium',
  '/snap/bin/chromium',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

/** Ordered candidate launch options (executablePath: undefined = Playwright default). */
export function resolveLaunchOptions() {
  const candidates = [];

  // 1. Explicit override wins.
  if (process.env.PLAYWRIGHT_CHROMIUM_PATH) {
    const p = process.env.PLAYWRIGHT_CHROMIUM_PATH;
    if (!existsSync(p)) {
      throw new Error(`PLAYWRIGHT_CHROMIUM_PATH is set to "${p}" but that file does not exist`);
    }
    candidates.push({ executablePath: p });
  }

  // 2. Playwright's bundled browser (default registry location).
  try {
    const path = chromium.executablePath();
    if (path && existsSync(path)) candidates.push({});
  } catch { /* not installed yet */ }

  // 3. System Chromium.
  for (const p of SYSTEM_CANDIDATES) {
    if (existsSync(p)) candidates.push({ executablePath: p });
  }

  if (candidates.length === 0) {
    throw new Error(
      'No Chromium found for e2e tests. Run `npx playwright install chromium`, ' +
      'or install a system Chromium (e.g. `apk add chromium`), or set ' +
      'PLAYWRIGHT_CHROMIUM_PATH to a Chromium binary.'
    );
  }
  return candidates;
}

/**
 * Launch Chromium with sandbox-friendly defaults for CI/sandbox hosts.
 * Tries each candidate with a real launch and reports which one won —
 * a present-but-unrunnable binary (e.g. glibc build on musl Alpine) simply
 * fails its launch probe and we move to the next candidate.
 */
export async function launchBrowser() {
  const candidates = resolveLaunchOptions();
  const errors = [];
  for (const options of candidates) {
    try {
      const browser = await chromium.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
        ...options,
      });
      const label = options.executablePath || 'playwright bundled';
      console.log(`e2e: browser: ${label} (${browser.version()})`);
      return browser;
    } catch (err) {
      errors.push(`${options.executablePath || 'playwright bundled'}: ${String(err.message).split('\n')[0]}`);
    }
  }
  throw new Error(`no Chromium candidate could launch:\n  ${errors.join('\n  ')}`);
}