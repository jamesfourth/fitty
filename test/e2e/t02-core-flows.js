#!/usr/bin/env node
/**
 * E2E core flows (T33): load → inspect → edit → recalc (device-exact
 * totals) in a real headless browser.
 *
 * Style follows t01-smoke.js (plain node, no framework): a default export
 * { name, run(page) } collected by run-all-e2e.js. Its own dev server on a
 * DISTINCT port (8124 — t01 uses 8123, serve.js defaults to 8080) so the
 * file's failure mode is isolated. The startServer helper is a deliberate
 * copy of t01's (spec: factor into a shared module only if the copy-paste
 * grows; isolation wins otherwise).
 *
 * Ground truths (probes/tmp-t33-probe.mjs, 2026-12-06):
 *   - message table rows: record 4398 / lap 2 / session 1 (plus 7 other types)
 *   - session totalDistance (field 9, m, scale 100): stored 37730.21;
 *     editing it to 999 then recalculating restores exactly 37730.21 (T29)
 *   - lap 2 totalDistance after recalcLap: 4070.93 (T29 baseline rule)
 *   - inspector Field-cell names are camelCase profile names ("totalDistance")
 *
 * T52 additions (REGEX-SPEC.md §5 rows B-t27-html + A4-check9 — migrated
 * from the retired t27 text scrapes, real-browser effects):
 *   - Raw column hidden BY DEFAULT: computed display:none on
 *     #inspector-table th/td:nth-child(2), and the mirrored
 *     #message-table.type-hidden rule hides the Type column too.
 *   - Toggle discovery + effect: the checkbox is found in the REAL DOM by
 *     its label text (/raw/i inside #field-inspector — replaces the old
 *     markup regex); clicking it makes the Raw column visible and the
 *     cells render values ('—' placeholder or space-separated hex —
 *     replaces the makeCell(r.raw…) source needle).
 *   - Persistence across reload: page.reload() → the pref survives and
 *     the Raw column starts VISIBLE without re-toggling.
 * T53 addition (REGEX-SPEC.md §5 row B-t25 — migrated from the RETIRED
 * test/t25-focus-ring.js, this batch's FIRST whole-file retirement): the
 * focus-ring contract now lives in step 3a as computed-style checks on the
 * REAL cascade (focused 2px solid resolved-accent ring + 1px offset, blurred
 * none, non-negative spacing sweep, 11rem/100% geometry). Parity ledger:
 * comment block at step 3a.
 * Runtime delta vs the ~1.0 s baseline: see tasks/T52.md + T53.md handoffs.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, basename } from 'node:path';

// test/e2e/t02-core-flows.js → project root
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SAMPLE_FIT = join(ROOT, 'sample-ride.fit');

const PORT = 8124; // distinct from t01 (8123) and serve.js (8080)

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

/**
 * Inspector field value for the row whose Field cell matches exactly:
 * the edit input's value when the row is editable, else the Value cell text.
 */
async function fieldValue(page, name) {
  return page.evaluate((fieldName) => {
    const tr = [...document.querySelectorAll('#inspector-table-body tr')]
      .find((r) => r.cells[0] && r.cells[0].textContent.trim() === fieldName);
    if (!tr) return null;
    const input = tr.querySelector('input.field-input');
    if (input) return input.value;
    return tr.cells[2] ? tr.cells[2].textContent.trim() : null;
  }, name);
}

/** Inspector row count + whether every Field cell is non-empty. */
async function inspectorFieldNames(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('#inspector-table-body tr')]
      .map((r) => (r.cells[0] ? r.cells[0].textContent.trim() : '')));
}

export default {
  name: 'e2e core flows: load, inspect, edit, device-exact recalc',
  async run(page) {
    assert(existsSync(SAMPLE_FIT), `sample .fit missing: ${SAMPLE_FIT}`);
    const { proc, url } = await startServer();
    const pageErrors = [];
    try {
      page.on('pageerror', (err) => pageErrors.push(String(err)));
      page.on('console', (msg) => {
        if (msg.type() === 'error') pageErrors.push(`console.error: ${msg.text()}`);
      });

      await page.goto(url, { waitUntil: 'networkidle' });

      // 1. Load the sample through the picker (hidden input — T28 kept the id).
      await page.setInputFiles('#file-picker', SAMPLE_FIT);
      await page.waitForFunction(
        () => document.querySelector('#message-table-body')?.children.length > 0,
        null,
        { timeout: 10000 }
      );
      const pickName = await page.textContent('#file-pick-name');
      assert(
        pickName === basename(SAMPLE_FIT),
        `file name label shows the loaded file (got "${pickName}")`
      );
      assert(!(await page.isVisible('#load-error')), 'no load error shown');
      // The table renders the sample's known shape (T08/T11 ground truth).
      const recordRow = await rowCells(page, 'record');
      const lapRow = await rowCells(page, 'lap');
      const sessionRow = await rowCells(page, 'session');
      assert(recordRow && recordRow[2] === '4398', `record row count 4398 (got ${recordRow && recordRow[2]})`);
      assert(lapRow && lapRow[2] === '2', `lap row count 2 (got ${lapRow && lapRow[2]})`);
      assert(sessionRow && sessionRow[2] === '1', `session row count 1 (got ${sessionRow && sessionRow[2]})`);

      // 2. Click the LAP row → the inspector shows that lap's fields.
      await page.click('#message-table-body tr[data-type="19"]');
      assert(await page.isVisible('#inspector-table'), 'inspector table visible after lap row click');
      assert(
        (await page.textContent('#inspector-count')) === 'message 1 of 2',
        `lap row selects the first lap message (got "${await page.textContent('#inspector-count')}")`
      );
      const inspInfo = await page.textContent('#inspector-info');
      assert(/lap \(0x0013\)/.test(inspInfo || ''), `inspector info names the lap type (got "${inspInfo}")`);
      const fieldNames = await inspectorFieldNames(page);
      assert(fieldNames.length > 0, 'inspector has field rows');
      assert(fieldNames.every((n) => n.length > 0), 'every field row has a non-empty name');
      assert(await fieldValue(page, 'totalDistance') !== null, 'lap fields include totalDistance');

      // 2b. T52 (was t27 checks 1–3): the Raw column is hidden by DEFAULT —
      // the cascade's real verdict on #inspector-table.raw-hidden
      // th/td:nth-child(2), plus the MIRRORED type-hidden rule hiding the
      // message table's Type column (the DOM-preserving approach both share).
      const defaultCols = await page.evaluate(() => {
        const disp = (sel) => {
          const el = document.querySelector(sel);
          return el ? getComputedStyle(el).display : '(missing)';
        };
        return {
          rawTh: disp('#inspector-table th:nth-child(2)'),
          rawTd: disp('#inspector-table-body tr:first-child td:nth-child(2)'),
          typeTh: disp('#message-table th:nth-child(2)'),
          typeTd: disp('#message-table-body tr:first-child td:nth-child(2)'),
        };
      });
      assert(defaultCols.rawTh === 'none' && defaultCols.rawTd === 'none',
        `Raw column hidden by default (th=${defaultCols.rawTh}, td=${defaultCols.rawTd})`);
      assert(defaultCols.typeTh === 'none' && defaultCols.typeTd === 'none',
        `Type column hidden by default via the mirrored type-hidden rule (th=${defaultCols.typeTh}, td=${defaultCols.typeTd})`);

      // 3. Edit the lap's totalDistance input + commit (T19 flow) → the lap
      //    row gains its dirty marker. (Corrupting this field is deliberate:
      //    it proves the edit path really rewrote data, and T29's recalc
      //    contract is exercised device-exactly in step 4/5 below.)
      const fieldRow = page.locator('#inspector-table-body tr').filter({
        has: page.locator('td', { hasText: /^totalDistance$/ }),
      });
      const input = fieldRow.locator('input.field-input');
      assert(await input.count() === 1, 'totalDistance row renders exactly one edit input');

      // 3a. T53 (was test/t25-focus-ring.js — DELETED in this task; the unit
      // file's flat styles.css scanner `/([^{}]+)\{([^{}]*)\}/g` is gone and
      // its assertion families land here as computed-style checks that
      // evaluate the REAL cascade — vars, rem roots, last-wins order):
      //
      // PARITY LEDGER (t25 family → new check → why stronger/equivalent):
      //  1. focus rule sets outline+offset, pinned "2px solid var(--accent)"
      //     + "1px" (t25 §1–2) → focused outlineStyle/Width/Color/Offset;
      //     color compared against the RESOLVED --accent (hex→rgb here),
      //     never declaration text. Stronger: the cascade resolves the var,
      //     UA defaults and specificity — the regexes only guessed at them.
      //  2. right clearance ≥ 0.3rem (spec pin 0.4rem) AND "no later rule
      //     zeroes/negates it" sweep (t25 §3a) → computed marginRight in px.
      //     Computed margin-right IS the last-wins cascade verdict, so the
      //     per-rule rescan is subsumed, not approximated.
      //  3. .field-clear carries no negative left margin/offset and stays in
      //     normal flow (t25 §3b) → the non-negative-sweep family converts to
      //     what it protected: every computed margin/padding on BOTH the
      //     input and its clear button is ≥ 0, and the button's position is
      //     static (it cannot be pulled back over the ring).
      //  4. base geometry width 11rem / max-width 100% (t25 §4) → computed
      //     maxWidth is '100%' and the used width never exceeds 11rem. (Used
      //     values are what max-width clamps TO — pinning a literal 176px
      //     would test the viewport, not the contract.)
      //  + NEW contrast no text scan could make: the BLURRED input resolves
      //    outline-style none — the ring is focus-scoped, not global.
      // Record: t25 was the LAST unit test DEDICATED to reading styles.css
      // text (deleting it also ends the flat scanner's @media blind spot);
      // the only styles.css text left in test/ is t31 §5's single
      // `.merge-caveat {` needle, which T54 migrates (REGEX-SPEC §5 A6) —
      // after T54, zero styles.css text readers remain.
      const ring = await input.evaluate((el) => {
        const SPACING = ['marginTop', 'marginRight', 'marginBottom', 'marginLeft',
          'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'];
        const snap = (node) => {
          const c = getComputedStyle(node);
          const out = {};
          for (const k of ['outlineStyle', 'outlineWidth', 'outlineColor', 'outlineOffset',
            ...SPACING, 'width', 'maxWidth', 'position']) out[k] = c[k];
          return out;
        };
        el.blur();
        const blurred = snap(el);
        el.focus();
        const focused = snap(el);
        const clearBtn = el.parentElement.querySelector('button.field-clear');
        const result = {
          blurred, focused,
          clear: clearBtn ? snap(clearBtn) : null,
          accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
          rootFont: parseFloat(getComputedStyle(document.documentElement).fontSize),
        };
        el.blur(); // leave focus state clean for the fill/Enter flow below
        return result;
      });
      const hexToRgb = (hex) => {
        const m = /^#([0-9a-f]{6})$/i.exec(hex);
        assert(m, `--accent must be a 6-digit hex for the resolved-color comparison (got "${hex}")`);
        const n = parseInt(m[1], 16);
        return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
      };
      assert(ring.focused.outlineStyle === 'solid' && ring.focused.outlineWidth === '2px',
        `focused ring is 2px solid (got ${ring.focused.outlineWidth} ${ring.focused.outlineStyle})`);
      assert(ring.focused.outlineColor === hexToRgb(ring.accent),
        `focused ring color resolves to --accent ${ring.accent} (got ${ring.focused.outlineColor})`);
      assert(ring.focused.outlineOffset === '1px',
        `focused outline-offset is 1px (got ${ring.focused.outlineOffset})`);
      assert(ring.blurred.outlineStyle === 'none',
        `blurred input has no outline — the ring is focus-scoped (got ${ring.blurred.outlineStyle})`);
      const remPx = (r) => r * ring.rootFont;
      assert(Math.abs(parseFloat(ring.focused.marginRight) - remPx(0.4)) < 0.01,
        `right clearance is the pinned 0.4rem = ${remPx(0.4)}px (got ${ring.focused.marginRight})`);
      assert(parseFloat(ring.focused.marginRight) >= remPx(0.3),
        `right clearance ≥ 0.3rem keeps the ring off the clear button (got ${ring.focused.marginRight})`);
      assert(ring.clear !== null, 'the focused input\'s row carries its .field-clear button');
      for (const [label, s] of [
        ['input(focused)', ring.focused], ['input(blurred)', ring.blurred], ['.field-clear', ring.clear],
      ]) {
        for (const k of ['marginTop', 'marginRight', 'marginBottom', 'marginLeft',
          'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']) {
          assert(parseFloat(s[k]) >= 0, `${label} ${k} is non-negative (got ${s[k]})`);
        }
      }
      assert(ring.clear.position === 'static',
        `.field-clear stays in normal flow — cannot overlap the ring (got ${ring.clear.position})`);
      assert(ring.focused.maxWidth === '100%',
        `max-width resolves to 100% (got ${ring.focused.maxWidth})`);
      const ringWidthPx = parseFloat(ring.focused.width);
      assert(ringWidthPx > 0 && ringWidthPx <= remPx(11) + 0.5,
        `used width respects the 11rem ceiling (got ${ring.focused.width})`);

      await input.fill('999');
      await input.press('Enter');
      assert(await page.isHidden('#inspector-error'), 'no inspector error after commit');
      assert(
        (await fieldValue(page, 'totalDistance')) === '999',
        'edited value committed into the field'
      );
      const lapEdited = await page.evaluate(() => {
        const tr = document.querySelector('#message-table-body tr[data-type="19"]');
        return !!tr && tr.classList.contains('edited');
      });
      assert(lapEdited, 'lap row carries the edited (dirty) marker after commit');

      // 4. Click the SESSION row → Recalculate → device-exact totalDistance.
      await page.click('#message-table-body tr[data-type="18"]');
      assert(await page.isVisible('#inspector-recalc'), 'recalc button visible for session');
      await page.click('#inspector-recalc');
      assert(await page.isHidden('#inspector-error'), 'no inspector error after session recalc');
      const sessionDist = await fieldValue(page, 'totalDistance');
      assert(
        sessionDist === '37730.21',
        `session totalDistance device-exact 37730.21 (T29; got "${sessionDist}")`
      );

      // 5. Recalc LAP 2 the same way → 4070.93 (T29 baseline rule: a broken
      //    lap baseline would compute lap 2's total over the whole odometer
      //    and surface here as a different value).
      await page.click('#message-table-body tr[data-type="19"]');
      assert(
        (await page.textContent('#inspector-count')) === 'message 1 of 2',
        'lap row click resets the cursor to the first lap'
      );
      await page.click('#inspector-next');
      assert(
        (await page.textContent('#inspector-count')) === 'message 2 of 2',
        'stepped to the second lap message'
      );
      await page.click('#inspector-recalc');
      assert(await page.isHidden('#inspector-error'), 'no inspector error after lap 2 recalc');
      const lap2Dist = await fieldValue(page, 'totalDistance');
      assert(
        lap2Dist === '4070.93',
        `lap 2 totalDistance device-exact 4070.93 (T29 baseline; got "${lap2Dist}")`
      );

      // 6. T52 (was t27 check 4 + check 10): the raw toggle exists in the
      // REAL DOM — discovered by its label text, not a markup regex — and
      // clicking it reveals the Raw column WITH rendered values ('—' or hex;
      // the observed replacement for the makeCell(r.raw || '—') needle).
      const rawToggle = await page.evaluate(() => {
        const lab = [...document.querySelectorAll('#field-inspector label')]
          .find((l) => /raw/i.test(l.textContent));
        if (!lab) return null;
        const input = lab.querySelector('input[type="checkbox"]');
        return input ? { id: input.id, checked: input.checked } : null;
      });
      assert(rawToggle && rawToggle.id, 'a raw-labelled checkbox exists inside #field-inspector');
      assert(rawToggle.checked === false, 'the toggle starts unchecked (matches the hidden default)');
      await page.locator('#field-inspector label').filter({ hasText: /raw/i }).click();
      const shown = await page.evaluate(() => {
        const disp = (sel) => {
          const el = document.querySelector(sel);
          return el ? getComputedStyle(el).display : '(missing)';
        };
        const cells = [...document.querySelectorAll('#inspector-table-body tr td:nth-child(2)')]
          .map((td) => td.textContent.trim());
        const lab = [...document.querySelectorAll('#field-inspector label')]
          .find((l) => /raw/i.test(l.textContent));
        return { rawTh: disp('#inspector-table th:nth-child(2)'), cells, checked: lab.querySelector('input').checked };
      });
      assert(shown.rawTh !== 'none' && shown.rawTh !== '(missing)',
        `Raw column visible after toggle (got display=${shown.rawTh})`);
      assert(shown.checked === true, 'the checkbox reflects the shown state');
      assert(shown.cells.length > 0, 'inspector has raw cells to inspect');
      const HEX_OR_DASH = /^(—|[0-9A-F]{2}( [0-9A-F]{2})*)$/; // space-separated uppercase hex, as rendered
      assert(shown.cells.every((c) => HEX_OR_DASH.test(c)),
        `every Raw cell shows a value ('—' or hex; got ${JSON.stringify(shown.cells.slice(0, 5))})`);
      assert(shown.cells.some((c) => c !== '—'), 'at least one Raw cell carries real hex');

      // 7. T52 (was t27 check 8's persistence intent): the choice is STICKY —
      // after a real page reload the pref survives and the Raw column starts
      // visible WITHOUT re-toggling (replaces the listener-window regex).
      await page.reload({ waitUntil: 'networkidle' });
      await page.setInputFiles('#file-picker', SAMPLE_FIT);
      await page.waitForFunction(
        () => document.querySelector('#message-table-body')?.children.length > 0,
        null,
        { timeout: 10000 }
      );
      await page.click('#message-table-body tr[data-type="19"]');
      const persisted = await page.evaluate(() => {
        const disp = (sel) => {
          const el = document.querySelector(sel);
          return el ? getComputedStyle(el).display : '(missing)';
        };
        const lab = [...document.querySelectorAll('#field-inspector label')]
          .find((l) => /raw/i.test(l.textContent));
        return { rawTh: disp('#inspector-table th:nth-child(2)'), checked: lab.querySelector('input').checked };
      });
      assert(persisted.checked === true, 'after reload the toggle is still checked (pref survived)');
      assert(persisted.rawTh !== 'none' && persisted.rawTh !== '(missing)',
        `after reload the Raw column is visible without re-toggling (got display=${persisted.rawTh})`);

      // 8. No uncaught page errors during the whole session (t01 pattern).
      assert(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`);
    } finally {
      proc.kill();
    }
  },
};