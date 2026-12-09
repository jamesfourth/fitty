#!/usr/bin/env node
/**
 * E2E smoke test: the app boots in a real browser, loads the private
 * sample .fit file through the file picker, and renders its messages.
 *
 * Style follows test/run-all.js (plain node, no framework): a default
 * export { name, run(browser) } collected by run-all-e2e.js.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

// test/e2e/t01-smoke.js → project root ('../' from a file URL rises one
// directory above the file's directory)
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SAMPLE_FIT = join(ROOT, 'sample-ride.fit');

const PORT = 8123; // distinct from serve.js default so parallel suites can't clash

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

export default {
  name: 'e2e smoke: boot, load sample .fit, render message table',
  async run(page /* , browser — reserved for multi-page tests */) {
    const { proc, url } = await startServer();
    const pageErrors = [];
    try {
      page.on('pageerror', (err) => pageErrors.push(String(err)));
      page.on('console', (msg) => {
        if (msg.type() === 'error') pageErrors.push(`console.error: ${msg.text()}`);
      });

      await page.goto(url, { waitUntil: 'networkidle' });

      // 1. Page booted: title + toolbar controls present.
      assert((await page.title()) === 'FIT File Editor', 'page title');
      assert(await page.isVisible('#file-pick-btn'), 'file pick button visible');
      assert(await page.isVisible('#table-empty'), 'empty-state message visible');
      assert(
        await page.isDisabled('#save-btn'),
        'save button starts disabled with no file loaded'
      );

      // 1b. T28 picker contract — behavioral effects (T51; REGEX-SPEC.md §5
      // category-B migration of the old t28 html/css regex checks).
      //
      // Click-target chain: clicking the visible button must open the native
      // chooser THROUGH the rendered (sr-only) input — one behavioral proof
      // of label-free, single-click-target wiring. Headless quirk: cancel
      // explicitly so the pending chooser cannot interfere with the
      // setInputFiles load below (cancelling fires no change event either
      // way). API note: this project's Playwright (1.65.2) names the method
      // setFiles; older builds called it setInputs — support either.
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        page.click('#file-pick-btn'),
      ]);
      const cancel = typeof chooser.setFiles === 'function' ? chooser.setFiles : chooser.setInputs;
      await cancel.call(chooser, []);

      // Default filename display before anything is chosen (old unit check 7).
      assert(
        (await page.textContent('#file-pick-name')) === 'No file chosen',
        'filename display defaults to "No file chosen"'
      );

      // Button: exact text + app-bar location (old html-regex checks 2–3).
      const btn = await page.$eval('#file-pick-btn', (el) => ({
        text: el.textContent,
        inAppBar: Boolean(el.closest('header.app-bar')),
      }));
      assert(btn.text === 'Open .fit file', `button text (got "${btn.text}")`);
      assert(btn.inAppBar, 'the button lives in the app bar');

      // Hidden-input attribute contract via real-DOM reads (old check 4),
      // including the label-free structure the chooser chain also proves.
      const attrs = await page.$eval('#file-picker', (el) => ({
        type: el.getAttribute('type'),
        accept: el.getAttribute('accept'),
        tabindex: el.getAttribute('tabindex'),
        ariaHidden: el.getAttribute('aria-hidden'),
        hiddenProp: el.hidden,
        srOnly: el.classList.contains('sr-only'),
        inLabel: Boolean(el.closest('label')),
      }));
      assert(attrs.type === 'file', 'input keeps type="file"');
      assert(attrs.accept === '.fit', 'input keeps accept=".fit"');
      assert(attrs.tabindex === '-1', 'input is out of the tab order');
      assert(attrs.ariaHidden === 'true', 'input is aria-hidden');
      assert(attrs.hiddenProp === false,
        'the hidden ATTRIBUTE must stay unused (breaks programmatic .click())');
      assert(attrs.srOnly, 'input carries the visually-hidden sr-only class');
      assert(attrs.inLabel === false, 'no <label> wraps #file-picker');

      // .sr-only clip pattern as COMPUTED styles (old css check 5) — the
      // real cascade evaluates what the declaration regexes guessed at;
      // programmatic clickability is proven above by the chooser event
      // itself (the dialog really opens through the hidden input).
      const pickerStyle = await page.$eval('#file-picker', (el) => {
        const cs = getComputedStyle(el);
        return {
          position: cs.position, width: cs.width, height: cs.height,
          overflow: cs.overflow, display: cs.display,
        };
      });
      assert(pickerStyle.position === 'absolute', '.sr-only: position absolute');
      assert(pickerStyle.width === '1px', '.sr-only: 1px wide');
      assert(pickerStyle.height === '1px', '.sr-only: 1px tall');
      // overflow: the app declares `hidden`, but Chromium's UA style forces
      // `clip` on form controls (probed: div→'hidden', input→'clip' on 149);
      // both values CLIP content, which is the pattern's intent — accept
      // either so the check survives engine/serialization drift.
      assert(pickerStyle.overflow === 'hidden' || pickerStyle.overflow === 'clip',
        `.sr-only: overflow clips content (got "${pickerStyle.overflow}")`);
      assert(pickerStyle.display !== 'none',
        '.sr-only must NOT be display:none (picker.click() must open the dialog)');

      // .file-pick row + .file-pick-name typography (old css check 6):
      // computed values, with the name's color/font-size compared against
      // #file-info — the .file-info pairing the old needle itself named.
      // (#file-info ships hidden, but color/font-size still resolve.)
      const typography = await page.evaluate(() => {
        const gp = getComputedStyle(document.querySelector('.file-pick'));
        const nm = getComputedStyle(document.querySelector('#file-pick-name'));
        const info = getComputedStyle(document.querySelector('#file-info'));
        return {
          display: gp.display, alignItems: gp.alignItems,
          gap: parseFloat(gp.columnGap !== '' ? gp.columnGap : gp.gap),
          nameColor: nm.color, nameSize: nm.fontSize,
          infoColor: info.color, infoSize: info.fontSize,
        };
      });
      // display: the declaration says inline-flex, but .file-pick is a
      // flex ITEM of .app-bar, so the cascade BLOCKIFIES it to 'flex'
      // (standard CSS behavior — probed on the live page). Accept either;
      // 'flex' here proves the declaration survived into the real layout.
      assert(typography.display === 'inline-flex' || typography.display === 'flex',
        `.file-pick lays out as a flex row (computed "${typography.display}" — inline-flex blockified by the app-bar)`);
      assert(typography.alignItems === 'center', '.file-pick aligns items center');
      assert(typography.gap > 0, `.file-pick spaces children with gap (got ${typography.gap})`);
      assert(typography.nameColor === typography.infoColor,
        '.file-pick-name color resolves to the shared app-bar muted value');
      assert(typography.nameSize === typography.infoSize,
        '.file-pick-name font-size matches the shared app-bar value');

      // 2. Load the sample file through the (visually hidden) input.
      if (existsSync(SAMPLE_FIT)) {
        await page.setInputFiles('#file-picker', SAMPLE_FIT);
        await page.waitForFunction(
          () => document.querySelector('#message-table-body')?.children.length > 0,
          null,
          { timeout: 10000 }
        );
        const rowCount = await page.locator('#message-table-body tr').count();
        assert(rowCount > 0, 'message table has rows after load');
        assert(!(await page.isVisible('#load-error')), 'no load error shown');
        assert(
          await page.isVisible('#file-pick-name'),
          'file name label rendered'
        );
        const name = await page.textContent('#file-pick-name');
        assert(
          /sample-ride/i.test(name || ''),
          `file name label shows the loaded file (got "${name}")`
        );
        assert(
          await page.isVisible('#data-profile-svg svg'),
          'data profile SVG rendered'
        );
      } else {
        console.log('    (sample .fit absent — UI-boot assertions only)');
      }

      // 3. No uncaught page errors during the whole session.
      assert(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`);
    } finally {
      proc.kill();
    }
  },
};