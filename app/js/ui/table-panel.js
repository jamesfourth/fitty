/**
 * T46 (REFACTOR.md §8.5 Phase C) — message-table renderer factory.
 *
 * The message-type summary table (Message/Type/Count/First/Last rows) moved
 * here unchanged from ui.js's init(): the row painting (renderTable) and the
 * T19 "edited" dot repaint (refreshTableDirty). The pure row DATA builder
 * (buildRows) lives in ./rows.js (T43); this module owns only the DOM
 * painting half, with semantics identical to the pre-T46 closures (D1*):
 * same element ops, same order, same classes/ids/dataset keys.
 *
 * Frozen DOM contract (D4): each row is a <tr> carrying data-type (decimal
 * type id as string) and five cells built by makeCell from ./format.js —
 * name, hex type (`0x` + hex4), count, first ts, last ts; dirty rows get the
 * `edited` class (toggled, never removed-and-readded differently), driven by
 * typeHasDirty from ./editing.js. Row clicks notify the caller through
 * onSelect(row) — selection state stays owned by init().
 *
 * Deps object (the ONLY channel out, D5):
 *   - tableBody:   the #message-table-body <tbody> element ref
 *   - getFitFile:  read-only accessor for the loaded FitFile (null when none)
 *                  — dirty state lives on the file's messages, so no state
 *                  object is captured here
 *   - onSelect:    callback invoked with the row object on a row click
 *                  (init bridges this to its selectRow)
 *
 * Returns { renderTable(rows), refreshTableDirty() } — the pre-T46 closure
 * names kept unchanged so the moved definitions ARE these identifiers and
 * every ui.js call site keeps its exact text.
 *
 * Node-import safety: no DOM access at module top level and no import of
 * ../ui.js (cycle ban) — everything document-facing happens inside the
 * factory's returned functions.
 */

import { hex4, formatTs, makeCell } from './format.js';
import { typeHasDirty } from './editing.js';

/**
 * Build the message-table panel. Call once from init() with live element
 * refs; the returned functions may then be called any time (including
 * before a file is loaded — render([]) simply clears the body).
 */
export function createTablePanel({ tableBody, getFitFile, onSelect }) {
  // T19 — "edited" dot: marks every table row whose type has a dirty data
  // message (typeHasDirty); refreshed on load and after every successful
  // edit/recalc. One fresh snapshot at entry (same value the guard checks).
  const refreshTableDirty = () => {
    const fitFile = getFitFile();
    if (!fitFile) return;
    for (const tr of tableBody.querySelectorAll('tr')) {
      tr.classList.toggle('edited', typeHasDirty(fitFile, Number(tr.dataset.type)));
    }
  };

  // Paint one row set: clear the body, append one <tr> per row (data-type +
  // five formatted cells), wire the click to onSelect, then refresh the
  // edited markers (T19 semantics on every (re)load).
  const renderTable = (rows) => {
    tableBody.replaceChildren();
    for (const row of rows) {
      const tr = document.createElement('tr');
      tr.dataset.type = String(row.type);
      tr.append(
        makeCell(row.name),
        makeCell(`0x${hex4(row.type)}`),
        makeCell(String(row.count)),
        makeCell(formatTs(row.first)),
        makeCell(formatTs(row.last)),
      );
      tr.addEventListener('click', () => onSelect(row));
      tableBody.append(tr);
    }
    refreshTableDirty(); // T19: refresh the edited markers on (re)load
  };

  return { renderTable, refreshTableDirty };
}