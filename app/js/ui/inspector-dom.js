/**
 * T47 (REFACTOR.md §8.5 Phase C) — field-inspector DOM panel factory.
 *
 * The inspector half of init()'s renderers moved here unchanged from ui.js:
 * the field-table painting (renderInspector — nav bar state, per-field edit
 * inputs with clear buttons, non-editable rows with their one-line reasons),
 * the ◀/▶ message stepping (stepMessage) and its nav wiring, and the
 * Recalculate button wiring for session/lap rows. The pure DATA leaves stay
 * put and are imported DIRECTLY as siblings (§9 L6→L5, never through
 * ../ui.js): messageCursor/buildEditableRows/trySetField/tryDeleteField/
 * tryRecalc from ./editing.js (T19/T44) and makeCell/hex4 from ./format.js
 * (T43). buildInspectorData (./inspector.js) is NOT needed here — T19's
 * editable-row path goes through buildEditableRows, which spreads the
 * inspector data rows internally; no call site in the moved code touches it.
 * Semantics identical to the pre-T47 closures (D1*): same element ops, same
 * order, same classes/ids/dataset keys, same event wiring.
 *
 * Frozen DOM contract (D4): rows are <tr> = name cell + raw cell + value cell
 * + unit cell (makeCell-built); edit inputs carry `.field-input`, clear
 * buttons `.field-clear` (t25's CSS focus-ring anchors), non-editable reason
 * spans `.edit-reason`; the raw cell renders `r.raw || '—'` ALWAYS — the
 * Raw column is hidden via the #inspector-table.raw-hidden CSS class (T27),
 * never by skipping the cell. Nav ids (#inspector-nav/-count/-prev/-next/-
 * recalc) unchanged.
 *
 * Deps object (the ONLY channel out, D5):
 *   - inspectorTable/Body/Nav/Count/Prev/Next/Recalc/Info/Empty:
 *       the nine #inspector-* element refs init() looks up (all null-guarded,
 *       exactly as the old closures guarded them)
 *   - getSelection: () => state.selection — the selection lives in ui.js's
 *       state; the panel reads AND mutates sel.index through this accessor
 *       (same object the old closures touched directly; never reassigned)
 *   - getFitFile:   () => state.fitFile — read lazily at every use site the
 *       old closures read state.fitFile (entry snapshot for the render-time
 *       reads; fresh call inside the click-time commit/clear/recalc closures)
 *   - clearInspectorError / setInspectorError: the T19 error-line plumbing
 *       (stays in ui.js init — plain setter callbacks)
 *   - refreshTableDirty: the message-table dirty repaint (table-panel.js,
 *       bridged by init) — success paths refresh table + profile
 *   - renderProfile: init()'s profile-panel wrapper — every successful
 *       mutation and every step re-renders the profile (T20/T21)
 * No preference/state reads of its own: the raw-hidden toggle is pure CSS
 * (applyShowRaw stays in ui.js) and the painting never consults it.
 *
 * Returns { renderInspector, stepMessage } — the pre-T47 closure names kept
 * unchanged. The factory WIRES the nav prev/next clicks and the recalc
 * handler itself (their bodies only touch deps, so they travel with the
 * panel); init() keeps selectRow and every state mutation.
 *
 * Node-import safety: no DOM access at module top level and no import of
 * ../ui.js (cycle ban) — everything document-facing happens inside the
 * factory's returned functions.
 */

import { hex4, makeCell } from './format.js';
import { messageCursor, buildEditableRows, trySetField, tryDeleteField,
         tryRecalc } from './editing.js';

/**
 * Build the field-inspector panel. Call once from init() with live element
 * refs and glue callbacks; the returned functions may then be called any
 * time (including before a file is loaded — renderInspector clears to the
 * empty state when there is no selection).
 */
export function createInspectorPanel({
  inspectorTable, inspectorBody, inspectorNav, inspectorCount,
  inspectorPrev, inspectorNext, inspectorRecalc, inspectorInfo, inspectorEmpty,
  getSelection, getFitFile,
  clearInspectorError, setInspectorError,
  refreshTableDirty, renderProfile,
}) {
  // Field inspector (T12 base; T19 editing): renders the fields of the
  // SELECTED data message — selection.index into selection.messages
  // (file order) — with a nav bar (◀ / "message N of M" / ▶, plus
  // Recalculate for session/lap types). Editable rows render a text input
  // prefilled with inputValue (+ a small clear button) in the Value cell —
  // commit on Enter or change (blur); non-editable rows keep the plain value
  // plus a muted one-line reason. Row data comes from buildEditableRows.
  const renderInspector = () => {
    const clear = () => {
      if (inspectorTable) inspectorTable.hidden = true;
      if (inspectorBody) inspectorBody.replaceChildren();
      if (inspectorNav) inspectorNav.hidden = true;
      if (inspectorInfo) {
        inspectorInfo.textContent = '';
        inspectorInfo.hidden = true;
      }
      if (inspectorEmpty) {
        inspectorEmpty.textContent = 'Select a message row to inspect its fields.';
        inspectorEmpty.hidden = false;
      }
    };
    const sel = getSelection();
    if (!sel || !Array.isArray(sel.messages) || sel.messages.length === 0) {
      clear();
      if (inspectorEmpty && sel && sel.row) {
        inspectorEmpty.textContent = `${sel.row.name} has no data messages to inspect.`;
      }
      return;
    }

    const total = sel.messages.length;
    const cursor = messageCursor(total, typeof sel.index === 'number' ? sel.index : 0, 0);
    sel.index = cursor.index;
    const fitFile = getFitFile(); // entry snapshot — same value at both render-time reads below
    const msg = sel.messages[sel.index];
    const msgIndex = fitFile ? fitFile.messages.indexOf(msg) : -1;

    if (inspectorNav) inspectorNav.hidden = false;
    if (inspectorCount) inspectorCount.textContent = `message ${sel.index + 1} of ${total}`;
    if (inspectorPrev) inspectorPrev.disabled = !cursor.canPrev;
    if (inspectorNext) inspectorNext.disabled = !cursor.canNext;
    const isSummary = sel.row.type === 18 || sel.row.type === 19;
    if (inspectorRecalc) {
      inspectorRecalc.hidden = !isSummary;
      inspectorRecalc.disabled = !isSummary;
    }

    const rows = buildEditableRows(msg, fitFile);
    if (inspectorBody) {
      inspectorBody.replaceChildren();
      for (const r of rows) {
        const tr = document.createElement('tr');
        tr.append(makeCell(r.name), makeCell(r.raw || '—'));
        const valueTd = document.createElement('td');
        if (r.editable) {
          const input = document.createElement('input');
          input.type = 'text';
          input.className = 'field-input';
          input.value = r.inputValue;
          input.spellcheck = false;
          const commit = () => {
            if (input.dataset.t19done === `${r.fieldNumber}:${input.value}`) return;
            const res = trySetField(getFitFile(), msgIndex, r.fieldNumber, r.inputKind, input.value);
            if (res.ok) {
              input.dataset.t19done = `${r.fieldNumber}:${input.value}`;
              clearInspectorError();
              renderInspector();
              refreshTableDirty();
              renderProfile(); // T20: edited record values change the profile
            } else {
              setInspectorError(res.error); // keep the input text for correction
            }
          };
          input.addEventListener('keydown', (ev) => { if (ev && ev.key === 'Enter') commit(); });
          input.addEventListener('change', commit);
          valueTd.append(input);
          const clearBtn = document.createElement('button');
          clearBtn.type = 'button';
          clearBtn.className = 'field-clear';
          clearBtn.textContent = 'clear';
          clearBtn.title = 'Set the field to its invalid (cleared) value';
          clearBtn.addEventListener('click', () => {
            const res = tryDeleteField(getFitFile(), msgIndex, r.fieldNumber);
            if (res.ok) {
              clearInspectorError();
              renderInspector();
              refreshTableDirty();
              renderProfile(); // T20
            } else {
              setInspectorError(res.error);
            }
          });
          valueTd.append(clearBtn);
        } else {
          valueTd.append(document.createTextNode(r.value));
          if (r.reason) {
            const reason = document.createElement('span');
            reason.className = 'edit-reason';
            reason.textContent = r.reason;
            valueTd.append(reason);
          }
        }
        tr.append(valueTd, makeCell(r.unit || '—'));
        inspectorBody.append(tr);
      }
    }
    if (inspectorInfo) {
      inspectorInfo.textContent = `${sel.row.name} (0x${hex4(sel.row.type)})`;
      inspectorInfo.hidden = false;
    }
    if (inspectorTable) inspectorTable.hidden = false;
    if (inspectorEmpty) inspectorEmpty.hidden = true;
  };

  // T19 — message navigation: ◀ / ▶ step the selection index (messageCursor);
  // moving to a different message clears any stale error line.
  const stepMessage = (dir) => {
    const sel = getSelection();
    if (!sel || !Array.isArray(sel.messages) || sel.messages.length === 0) return;
    sel.index = messageCursor(sel.messages.length, sel.index, dir).index;
    clearInspectorError();
    renderInspector();
    renderProfile(); // T21: stepping between lap messages moves the region highlight
  };

  // T19 — inspector nav bar (◀ / ▶) + Recalculate from records (session/lap
  // rows only): recalc targets the message at the current cursor position.
  if (inspectorPrev) inspectorPrev.addEventListener('click', () => stepMessage(-1));
  if (inspectorNext) inspectorNext.addEventListener('click', () => stepMessage(1));
  if (inspectorRecalc) {
    inspectorRecalc.addEventListener('click', () => {
      const sel = getSelection();
      const fitFile = getFitFile();
      if (!sel || !fitFile) return;
      const msg = sel.messages[sel.index];
      if (!msg) return;
      const res = tryRecalc(fitFile, msg);
      if (res.ok) {
        clearInspectorError();
        renderInspector();
        refreshTableDirty();
        renderProfile(); // T20
      } else {
        setInspectorError(res.error);
      }
    });
  }

  return { renderInspector, stepMessage };
}