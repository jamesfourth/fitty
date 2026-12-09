/**
 * DOM binding for the web app: load a .fit file into a FitFile, render the
 * message table, render a message's field inspector, trigger save (Blob download).
 * Row/inspector data shaping stays in pure, Node-testable functions (buildRows,
 * buildInspectorData) — separate from DOM writes.
 *
 * T11 (done): loadFile, buildRows, init (table + row selection).
 * T12 (done): buildInspectorData (pure field rows), save (encode), editedName;
 * init wires the field inspector and the save button.
 * T19 (done): field editing — pure helpers (fieldEditability, buildEditableRows,
 * messageCursor, trySetField, tryDeleteField, tryRecalc, typeHasDirty) plus the
 * init() wiring: inspector nav bar (◀ / N of M / ▶ / recalculate), editable
 * inputs with clear buttons, the inspector error line, and the table's
 * "edited" dirty markers.
 * T20 (done): data profile panel — the pure shaping lives in dataprofile.js
 * (buildProfileData / downsample / dividerIndex); init() renders an SVG of the
 * record stream (default metric: altitude) with one vertical divider per lap
 * message ("Lap N" labels), x-axis time ticks (local time) and y-axis
 * min/max, on file load and after every successful edit/clear/recalc.
 * T22: opt-in merged lap view — a "Merge laps" toolbar toggle (persisted per
 * source file via dataprofile.createPrefStore) splices consecutive
 * same-sport laps (lapRuns) into one continuous view on a cumulative-span
 * timeline (spliceRuns), with per-run chips, subtle lap-boundary markers,
 * merged aggregates (mergeRunAggregates) and a merged stats row per run.
 * The normal per-lap rendering path is unchanged.
 * T23: "Save merge" — an explicit button next to the toggle applies the
 * SELECTED run's merge to the loaded file (editor.applyLapMerge: the run's
 * first lap absorbs the merged summary, the siblings are deleted, the
 * compressed-timestamp chain is renormalized); the table/inspector/profile
 * re-render, the selection is repaired, and Save… outputs the merged file.
 * Pure resolution helpers recordMsgsWithTs / regionRecordMsgs sit with the
 * other Node-testable shaping functions.
 * T30: per-lap sport resolution — lapSportFallbacks (exported, pure) replaces
 * the file-wide fileSportOf fallback: every sport-less lap inherits the sport
 * of its NEAREST PRECEDING session message; a lap before any session falls
 * back to the file's FIRST session sport (variant C — fuzz-proven identical
 * to variant A's nearest-following rule; DEBT D-05); dataprofile.lapRuns
 * gained array/function fallbacks for the same purpose.
 *
 * Importing this module in the browser must be side-effect free:
 * no DOM access at top level, so index.html loads with no console errors.
 * `init()` is the only entry point that touches the DOM, and it runs only
 * when the page script calls it.
 *
 * Depends on: index (parse), profile (getMessageName), dataprofile (T20).
 */

import { parse } from './index.js';
import { applyLapMerge } from './editor.js'; // T44: setField/deleteField/recalcSession/recalcLap/recordsInScopeCount moved to ui/editing.js
import { buildProfileData, lapRuns, createPrefStore, profilePrefKey } from './dataprofile.js'; // T45: downsample/lapRegions/spliceRuns/mergeRunAggregates now imported by ui/profile-panel.js

// T43 (REFACTOR.md §8.5 Phase B) — pure ui/ leaves: display formatters
// (format.js), row builder (rows.js), merge resolution (merge-resolution.js).
// Phase C is DONE (T45–T47): every renderer call site moved into the ui/
// panels (profile-panel T45, table-panel T46, inspector-dom T47);
// recordMsgsWithTs and fieldKeptIdentically have no local callers and exist
// here purely as §6 re-exports. lapSportFallbacks STAYS defined below: t30
// pins its definition in ui.js source text (REFACTOR.md §12 — no retarget
// sanctioned for it). T47 closed the format.js import line too: hex4/makeCell
// are called by ui/inspector-dom.js only now.

// T44 (REFACTOR.md §8.5 Phase B) — pure ui/ leaves II: field-inspector data
// (inspector.js), field-editing helpers (editing.js), save trio (save.js).
// buildInspectorData + fieldEditability have no local callers and exist here
// purely as §6 re-exports. triggerDownload is imported for init()'s save
// button ONLY — deliberately not re-exported (§6 surface stays frozen at 20).
// Facade imports that moved out with the leaves: getFieldInfo (profile.js),
// encode (encoder.js), setField/deleteField/recalcSession/recalcLap/
// recordsInScopeCount (editor.js); hex2/bytesToHex came out of the format.js
// import line (no remaining ui.js callers). T47 closed the editing.js import
// line too: messageCursor/buildEditableRows/trySetField/tryDeleteField/
// tryRecalc are called by ui/inspector-dom.js directly (§9 sibling imports);
// the §6 re-exports below are separate export-from statements, untouched.
import { save, editedName, triggerDownload } from './ui/save.js';

export { buildInspectorData } from './ui/inspector.js';
export { fieldEditability, messageCursor, buildEditableRows, trySetField,
         tryDeleteField, tryRecalc, typeHasDirty } from './ui/editing.js';
export { save, editedName } from './ui/save.js';
import { buildRows, regionRecordMsgs } from './ui/rows.js';
import { unchangedMergeFields } from './ui/merge-resolution.js';
import { createProfilePanel } from './ui/profile-panel.js'; // T45: SVG data-profile renderer factory (Phase C)
import { createTablePanel } from './ui/table-panel.js'; // T46: message-table renderer factory (Phase C)
import { createInspectorPanel } from './ui/inspector-dom.js'; // T47: field-inspector renderer factory (Phase C)

// §6 frozen surface (D3) — the moved PUBLIC symbols keep their ui.js home via
// re-export; leaf modules own the definitions now.
export { buildRows, recordMsgsWithTs, regionRecordMsgs } from './ui/rows.js';
export { fieldKeptIdentically, unchangedMergeFields } from './ui/merge-resolution.js';

// --- module state (browser session) -----------------------------------------
// `selection` is stored for the field inspector (T12): { type, row, messages }
// where `messages` are the selected type's DATA messages, in file order.
// T22 adds `mergeMode` (the opt-in merged lap view, persisted per source file
// via the preference store) and `mergeRunSel` (the selected run's index in
// merged mode, or null).

const state = { fitFile: null, selection: null, sourceName: null, mergeMode: false, mergeRunSel: null, mergeUndo: null }; // T32: one-level merge-undo snapshot

// T23 — the one-shot merge confirmation ("Merged Laps N–M into one lap"),
// appended to the next non-empty profile info line by renderProfile's
// setInfo and then cleared. Set by the Save-merge handler; reset on load.
let mergeNotice = null;

/**
 * The currently selected message-type row, or null. Read by the T12 inspector.
 * @returns {{type: number, row: object, messages: object[]}|null}
 */
export function getSelection() {
  return state.selection;
}

/**
 * The currently loaded FitFile, or null.
 * @returns {object|null}
 */
export function getFitFile() {
  return state.fitFile;
}

// --- file load --------------------------------------------------------------

/**
 * Load a user-picked .fit file into a FitFile (T11).
 * File → ArrayBuffer → Uint8Array → parse(). `parse` is permissive: a struct
 * odd file still yields a FitFile (with warnings); only a missing/invalid File
 * throws (TypeError), or a read failure from arrayBuffer() rejects.
 * @param {File} file a File (or File-like object with async arrayBuffer()).
 * @returns {Promise<object>} FitFile
 */
export async function loadFile(file) {
  if (!file || typeof file.arrayBuffer !== 'function') {
    throw new TypeError('loadFile: expected a File (or File-like object with arrayBuffer())');
  }
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  return parse(bytes);
}

/**
 * T30 — per-lap sport fallbacks for the merge-run grouping key (replaces
 * T22's file-wide `fileSportOf` fallback; DEBT D-05). Collects the session
 * sports (data message type 18 with a finite field-5 value — the same field
 * read `fileSportOf` used) with their message positions, then resolves each
 * lap message (type 19) to its NEAREST PRECEDING session sport; a lap that
 * precedes every session falls back to the FILE'S FIRST session sport
 * (variant C — a 20k-case fuzz proved this identical to variant A's
 * nearest-following rule: for such a lap the nearest following session IS
 * the first session; real files such as the sample file put the session
 * AFTER the laps, so preceding-only would leave every sport-less lap
 * unresolved). A lap in a file with no session at all gets null (its own
 * singleton run — conservative, as before). Multi-session, multisport files
 * therefore never group runs across an activity sport boundary; single-
 * session files resolve identically to the old file-wide fallback.
 *
 * Real files commonly omit the sport on lap messages (the sample file does
 * — its laps have no field 25 while its session says cycling, field 5 = 2);
 * sport-less laps inherit these fallbacks so they can still merge.
 *
 * Pure + DOM-free (Node-testable like tryRecalc).
 * @param {object|null} fitFile a parsed FitFile ({ messages: [...] })
 * @param {object[]} laps buildProfileData lap entries ({ t, label, msg })
 * @returns {Array<number|null>} fallbacks aligned to `laps`
 */
export function lapSportFallbacks(fitFile, laps) {
  if (!Array.isArray(laps) || laps.length === 0) return [];
  if (!fitFile || !Array.isArray(fitFile.messages)) return laps.map(() => null);
  const messages = fitFile.messages;
  // Session sports in file order + each lap message's first position.
  const sessions = []; // { idx, sport } — ascending idx
  const lapPos = new Map(); // lap message object → first index in messages
  messages.forEach((m, i) => {
    if (!m || m.kind !== 'data' || !m.definition || typeof m.definition !== 'object') return;
    if (!Array.isArray(m.fields)) return;
    const type = m.definition.messageType;
    if (type === 18) { // session: keep finite field-5 sports with their position
      const f = m.fields.find((x) => x && x.def && x.def.number === 5 && !x.isDeveloper);
      if (f && typeof f.value === 'number' && Number.isFinite(f.value)) sessions.push({ idx: i, sport: f.value });
    } else if (type === 19 && !lapPos.has(m)) {
      lapPos.set(m, i);
    }
  });
  const fallbackFor = (lapIdx) => {
    let preceding = null;
    for (const s of sessions) {
      if (s.idx < lapIdx && (preceding === null || s.idx > preceding.idx)) preceding = s;
    }
    const pick = preceding !== null ? preceding : sessions.length > 0 ? sessions[0] : null;
    return pick !== null ? pick.sport : null;
  };
  return laps.map((l) => {
    if (!l || !l.msg) return null;
    const i = lapPos.get(l.msg);
    return i === undefined ? null : fallbackFor(i);
  });
}

/**
 * T45 — resolve the merge runs for one built profile dataset (buildProfileData
 * output): sport-grouped laps (lapRuns) over the per-lap sport fallbacks.
 * This expression deliberately lives HERE — t30's static contract counts the
 * four sport-fallback call sites in ui.js source (REFACTOR.md §12: fix the
 * placement, not the test) — and ui/profile-panel.js receives it as an
 * explicit dep instead of importing it (§9 leaf rule).
 */
const resolveRuns = (fitFile, data) => lapRuns(data.points, data.laps, lapSportFallbacks(fitFile, data.laps));

// --- DOM wiring (browser only) ----------------------------------------------

/**
 * Wire up the static page shell (file picker, message table, row selection,
 * field inspector, save button). Browser-only: touches the DOM (call it from
 * index.html, never from Node).
 */
export function init() {
  const picker = document.getElementById('file-picker');
  const tableBody = document.getElementById('message-table-body');
  const messageTable = document.getElementById('message-table'); // type-ID column visibility (CSS class only)
  const showTypesToggle = document.getElementById('show-types-toggle');
  const empty = document.getElementById('table-empty');
  const errorEl = document.getElementById('load-error');
  const infoEl = document.getElementById('file-info');
  const saveBtn = document.getElementById('save-btn');
  const saveErrorEl = document.getElementById('save-error');
  const inspectorTable = document.getElementById('inspector-table');
  const inspectorBody = document.getElementById('inspector-table-body');
  const showRawToggle = document.getElementById('show-raw-toggle'); // Raw column visibility (CSS class only, T27)
  const inspectorEmpty = document.getElementById('inspector-empty');
  const inspectorInfo = document.getElementById('inspector-info');
  const inspectorNav = document.getElementById('inspector-nav');
  const inspectorPrev = document.getElementById('inspector-prev');
  const inspectorNext = document.getElementById('inspector-next');
  const inspectorCount = document.getElementById('inspector-count');
  const inspectorRecalc = document.getElementById('inspector-recalc');
  const inspectorErrorEl = document.getElementById('inspector-error');
  const profileInfo = document.getElementById('data-profile-info');
  const profileHolder = document.getElementById('data-profile-svg');
  const profileEmpty = document.getElementById('data-profile-empty');
  const mergeBtn = document.getElementById('merge-laps-btn');
  const chipsEl = document.getElementById('lap-chips');
  const chipsSlotEl = document.getElementById('lap-chips-slot'); // T26
  const statsEl = document.getElementById('profile-stats');
  const saveMergeBtn = document.getElementById('save-merge-btn'); // T23
  const saveMergeErrorEl = document.getElementById('save-merge-error'); // T23
  const undoMergeBtn = document.getElementById('undo-merge-btn'); // T32
  const mergeCaveatEl = document.getElementById('merge-caveat'); // T31
  const pickBtn = document.getElementById('file-pick-btn'); // T28: sole click target
  const pickName = document.getElementById('file-pick-name'); // T28: app-rendered filename

  if (!picker || !tableBody) {
    console.error('init: required elements missing (file-picker / message-table-body)');
    return;
  }

  // T28 — the button is the only user-facing click target for the file
  // dialog; the (visually hidden) input's change handler below stays the
  // single load path. Null-guarded so headless probe stubs stay green.
  if (pickBtn) pickBtn.addEventListener('click', () => picker.click());

  const clearError = () => {
    if (errorEl) {
      errorEl.hidden = true;
      errorEl.textContent = '';
    }
  };

  // T19 — inspector error line: edit/clear/recalc failures surface here; it
  // is cleared on any successful action and on every row/message change.
  const setInspectorError = (msg) => {
    if (!inspectorErrorEl) return;
    inspectorErrorEl.textContent = msg;
    inspectorErrorEl.hidden = false;
  };
  const clearInspectorError = () => {
    if (!inspectorErrorEl) return;
    inspectorErrorEl.textContent = '';
    inspectorErrorEl.hidden = true;
  };

  // T23 — Save-merge error line under the dp-toolbar; cleared on every
  // successful merge and on every file load.
  const setMergeError = (msg) => {
    if (!saveMergeErrorEl) return;
    saveMergeErrorEl.textContent = msg;
    saveMergeErrorEl.hidden = false;
  };
  const clearMergeError = () => {
    if (!saveMergeErrorEl) return;
    saveMergeErrorEl.textContent = '';
    saveMergeErrorEl.hidden = true;
  };

  // T31 — factual kept-fields caveat under the dp-toolbar: names the fields
  // kept from the first lap after a save-merge (factual framing only — the
  // rev-1 "undelivable" phrasing was the error rev 2 removed).
  // Cleared at each merge attempt start and on every file load.
  const setMergeCaveat = (msg) => {
    if (!mergeCaveatEl) return;
    mergeCaveatEl.textContent = msg;
    mergeCaveatEl.hidden = false;
  };
  const clearMergeCaveat = () => {
    if (!mergeCaveatEl) return;
    mergeCaveatEl.textContent = '';
    mergeCaveatEl.hidden = true;
  };

  // T46 (REFACTOR.md §8.5 Phase C) — the message-table renderer moved to
  // ui/table-panel.js (createTablePanel): renderTable + refreshTableDirty,
  // unchanged bodies. init() keeps ALL the glue (D5): the element refs above,
  // selectRow below (bridged in as onSelect), and every state mutation.
  // Dirty-state input is read-only through getFitFile — the panel never
  // holds `state` itself. The destructured bindings keep every existing call
  // site (and the static test needles anchored on `renderTable(...)` /
  // `refreshTableDirty();`) untouched; onSelect resolves lazily (selectRow
  // is declared further down — clicks only fire after init returns).
  const tablePanel = createTablePanel({
    tableBody,
    getFitFile: () => state.fitFile,
    onSelect: (row) => selectRow(row),
  });
  const { renderTable, refreshTableDirty } = tablePanel;

  // T20 — data profile panel: renders the record stream as an inline SVG —
  // one polyline for altitude (the v1 default metric) with x-axis time ticks
  // (local time) and y-axis min/max. T21: one background band per lap (19)
  // message — lap 1 from the first record (ride start), lap i from where
  // lap i−1's timestamp (253 = the moment that lap ENDED) falls — with a
  // divider + "Lap N" label at each region's start; the region of the
  // currently selected lap message (inspector cursor on the lap row) gets
  // dp-band-sel, the other regions dp-band-dim.
  // downsample caps the displayed point count.
  // Re-rendered on file load, on row select and ◀/▶ message stepping (T21),
  // and after every successful edit/clear/recalc — no stale profile.
  // T22 — per-profile preference: the merged-lap toggle is sticky per source
  // file (createPrefStore over localStorage; permissive by construction — a
  // missing/throwing storage degrades to the default "off"). Accessing
  // localStorage can itself throw (sandboxed/opaque origins; Node without
  // --localstorage-file), hence the guarded resolve.
  const resolveLocalStorage = () => {
    try {
      return typeof localStorage !== 'undefined' && localStorage ? localStorage : null;
    } catch (err) {
      return null;
    }
  };
  const prefStore = createPrefStore(resolveLocalStorage());

  // Type-ID column visibility: the column stays in the DOM; the table simply
  // carries the `type-hidden` class (CSS hides header + cell). Default is
  // hidden; the checkbox toggles it and the choice is sticky (global pref,
  // permissive store — a missing/throwing storage degrades to "hidden").
  const showTypesPrefKey = 'fitfileeditor.showTypeIds';
  const applyShowTypes = (show) => {
    if (!messageTable) return;
    messageTable.classList.toggle('type-hidden', !show);
    if (showTypesToggle) showTypesToggle.checked = show;
  };
  applyShowTypes(prefStore.get(showTypesPrefKey, false) === true);
  if (showTypesToggle) {
    showTypesToggle.addEventListener('change', () => {
      const show = showTypesToggle.checked;
      applyShowTypes(show);
      prefStore.set(showTypesPrefKey, show);
    });
  }

  // Raw column visibility (field inspector, T27): same pattern as the
  // Type-ID column — the column stays in the DOM (row building, selection,
  // and the T19 edit inputs in the Value cell are unaffected); the table
  // simply carries the `raw-hidden` class (CSS hides header + cell).
  // Default is hidden; the checkbox toggles it and the choice is sticky
  // (global pref, permissive store — a missing/throwing storage degrades
  // to "hidden").
  const showRawPrefKey = 'fitfileeditor.showRawValues';
  const applyShowRaw = (show) => {
    if (!inspectorTable) return;
    inspectorTable.classList.toggle('raw-hidden', !show);
    if (showRawToggle) showRawToggle.checked = show;
  };
  applyShowRaw(prefStore.get(showRawPrefKey, false) === true);
  if (showRawToggle) {
    showRawToggle.addEventListener('change', () => {
      const show = showRawToggle.checked;
      applyShowRaw(show);
      prefStore.set(showRawPrefKey, show);
    });
  }
  const mergePrefKey = () => profilePrefKey(state.sourceName, 'mergeLaps');
  const loadMergePref = () => {
    state.mergeMode = prefStore.get(mergePrefKey(), false) === true;
    state.mergeRunSel = null;
  };
  // Refresh the toggle's state: disabled with a hint when there is nothing to
  // merge (no laps at all, or a single single-lap run — merging would change
  // nothing), aria-pressed reflects the active mode.
  const updateMergeBtn = () => {
    if (!mergeBtn) return;
    let runs = [];
    try {
      if (state.fitFile) {
        const d = buildProfileData(state.fitFile);
        runs = lapRuns(d.points, d.laps, lapSportFallbacks(state.fitFile, d.laps));
      }
    } catch (err) {
      runs = [];
    }
    const nothingToMerge = runs.length === 0 || (runs.length === 1 && runs[0].lapIdxs.length === 1);
    mergeBtn.disabled = nothingToMerge;
    mergeBtn.setAttribute('aria-pressed', state.mergeMode ? 'true' : 'false');
    mergeBtn.title = nothingToMerge
      ? (runs.length === 0 ? 'No lap messages to merge' : 'Nothing to merge — only one lap')
      : 'Merge consecutive same-sport laps into one continuous view';
    // T26 — reserved chip slot: open (reserve exactly one chip row) exactly
    // when chips could appear — a mergeable file is loaded. The chips row
    // only ever renders in the merged branch (mergeMode AND !nothingToMerge —
    // the same resolution as the toggle above), so !nothingToMerge already
    // covers every state chips could appear in; opening on mergeMode alone
    // would reserve an EMPTY strip where chips can never render (e.g. a
    // persisted-on mergeMode for a single-lap file, or after a T23 save-merge
    // collapsed the last multi-lap run). No file / nothing to merge → the
    // slot collapses: no gap on the empty state, and the Merge-laps toggle
    // changes content, never layout height (no graph jump).
    if (chipsSlotEl) {
      chipsSlotEl.hidden = !state.fitFile || nothingToMerge;
    }
  };

  // T23 — "Save merge" state: enabled only when the merged view has a
  // SELECTED run with at least two laps (the action applies exactly that
  // run's merge to the loaded file). Mirrors updateMergeBtn's resolution.
  const updateSaveMergeBtn = () => {
    if (!saveMergeBtn) return;
    let run = null;
    try {
      if (state.fitFile && state.mergeMode && state.mergeRunSel !== null) {
        const d = buildProfileData(state.fitFile);
        const runs = lapRuns(d.points, d.laps, lapSportFallbacks(state.fitFile, d.laps));
        run = runs[state.mergeRunSel] || null;
      }
    } catch (err) {
      run = null;
    }
    const canMerge = !!run && run.lapIdxs.length >= 2;
    saveMergeBtn.disabled = !canMerge;
    saveMergeBtn.title = !state.fitFile
      ? 'Open a .fit file first'
      : !state.mergeMode
        ? 'Turn on "Merge laps" and select a run to merge'
        : state.mergeRunSel === null
          ? 'Select a run chip first'
          : !canMerge
            ? 'Nothing to merge — the selected run has a single lap'
            : `Apply the merge: ${run.label} becomes one lap in the loaded file`;
  };

  // T45 (REFACTOR.md §8.5 Phase C) — the SVG data-profile renderers moved to
  // ui/profile-panel.js (createProfilePanel). init() keeps ALL the glue: the
  // element refs above, button handlers, mergeNotice ownership, and every
  // state mutation. The deps object is the panel's only channel out (D5);
  // `renderProfile` stays as a thin wrapper so every existing call site (and
  // the static test needles anchored on `renderProfile();`) is untouched.
  const profilePanel = createProfilePanel({
    profileInfo, profileHolder, profileEmpty, chipsEl, statsEl,
    getState: () => state,
    getMergeNotice: () => mergeNotice,
    clearMergeNotice: () => { mergeNotice = null; }, // T23: the notice stays owned here
    resolveRuns, // the t30-pinned sport-fallback run resolution (§12 placement)
    onRunToggled: (runI) => {
      state.mergeRunSel = state.mergeRunSel === runI ? null : runI;
      profilePanel.render();
      updateSaveMergeBtn(); // T23: the run selection drives the Save-merge button
    },
  });
  const renderProfile = () => profilePanel.render();

  // T47 (REFACTOR.md §8.5 Phase C) — the field-inspector renderer moved to
  // ui/inspector-dom.js (createInspectorPanel): renderInspector (+ its
  // edit-input/clear wiring), stepMessage, and the ◀/▶/Recalculate clicks —
  // unchanged bodies, the deps object the only channel out (D5). init() keeps
  // ALL the glue (D5): the element refs above, the error-line setters, the
  // selectRow bridge below, and every state mutation. Selection stays in
  // state.selection — the panel reads/mutates it through getSelection (the
  // same object the old closures touched directly). Placement: AFTER
  // renderProfile exists — the profile refresh hook is passed by value.
  const inspectorPanel = createInspectorPanel({
    inspectorTable, inspectorBody, inspectorNav, inspectorCount,
    inspectorPrev, inspectorNext, inspectorRecalc, inspectorInfo, inspectorEmpty,
    getSelection: () => state.selection,
    getFitFile: () => state.fitFile,
    clearInspectorError, setInspectorError, // error-line plumbing stays here
    refreshTableDirty, renderProfile,       // cross-panel refresh hooks (T19/T20)
  });
  const { renderInspector } = inspectorPanel; // stepMessage stays panel-internal (nav wired there)

  // Row click → store the selection for the inspector (T12) + highlight.
  const selectRow = (row) => {
    const dataMessages = (state.fitFile && Array.isArray(state.fitFile.messages) ? state.fitFile.messages : [])
      .filter((m) => m && m.kind === 'data' && m.definition && m.definition.messageType === row.type);
    state.selection = { type: row.type, row, messages: dataMessages, index: 0 }; // T19: cursor into the type's data messages
    for (const tr of tableBody.querySelectorAll('tr')) {
      tr.classList.toggle('selected', Number(tr.dataset.type) === row.type);
    }
    clearInspectorError();
    renderInspector();
    renderProfile(); // T21: row select moves/clears the lap region highlight
  };

  picker.addEventListener('change', async () => {
    const file = picker.files && picker.files[0];
    clearError();
    if (!file) {
      if (pickName) pickName.textContent = 'No file chosen'; // T28
      return;
    }
    state.selection = null;
    clearInspectorError();
    state.sourceName = file.name;
    if (pickName) pickName.textContent = file.name; // T28: app-rendered filename
    loadMergePref(); // T22: per-profile merged-view preference (sticky per file name)
    updateMergeBtn(); // T22
    clearMergeError(); // T23
    clearMergeCaveat(); // T31: a previous file's caveat never leaks
    mergeNotice = null; // T23: a previous file's confirmation never leaks
    state.mergeUndo = null; // T32: a previous file's undo never leaks
    if (undoMergeBtn) undoMergeBtn.hidden = true; // T32
    updateSaveMergeBtn(); // T23
    renderTable([]); // clear the previous table while loading
    renderInspector(); // clear the previous inspector while loading
    if (saveErrorEl) {
      saveErrorEl.textContent = '';
      saveErrorEl.hidden = true;
    }
    if (saveBtn) saveBtn.disabled = true; // re-enabled on successful load
    try {
      const fitFile = await loadFile(file);
      state.fitFile = fitFile;
      renderTable(buildRows(fitFile));
      renderProfile(); // T20: (re)draw the data profile for the new file
      updateMergeBtn(); // T22: enable/disable the toggle for this file's laps
      updateSaveMergeBtn(); // T23: disabled until a run is selected
      if (empty) empty.hidden = true;
      if (infoEl) {
        const dataCount = fitFile.messages.filter((m) => m && m.kind === 'data').length;
        infoEl.textContent = `${file.name} — ${dataCount} data messages` +
          (fitFile.warnings && fitFile.warnings.length ? ` (${fitFile.warnings.length} warnings)` : '');
      }
      if (saveBtn) saveBtn.disabled = false;
    } catch (err) {
      // Errors surface as a message, never as a crash.
      state.fitFile = null;
      renderProfile(); // T20: reset the panel to its empty state
      updateMergeBtn(); // T22: nothing to merge without a file
      updateSaveMergeBtn(); // T23
      if (errorEl) {
        errorEl.textContent = `Could not load ${file.name}: ${err && err.message ? err.message : String(err)}`;
        errorEl.hidden = false;
      }
    }
  });

  // T22 — "Merge laps" toggle: flips the per-profile merged view, persists it
  // via the preference store (sticky per source file), and re-renders.
  if (mergeBtn) {
    mergeBtn.addEventListener('click', () => {
      if (mergeBtn.disabled) return;
      state.mergeMode = !state.mergeMode;
      prefStore.set(mergePrefKey(), state.mergeMode);
      state.mergeRunSel = null;
      updateMergeBtn();
      updateSaveMergeBtn(); // T23: the run selection just cleared
      renderProfile();
    });
  }

  // T23 — "Save merge": applies the SELECTED run's merge to the loaded file
  // (the one explicit lap-level mutation path besides the T13/T19 field
  // edits). The run resolves exactly like the merged view shows it (lapRuns +
  // T21 regions → record messages); applyLapMerge rewrites the run's first
  // lap and deletes the rest; then the table/inspector/profile re-render, the
  // selection is repaired, the file is dirty (Save… was already enabled), and
  // a one-shot info line confirms. T32: a whole-file snapshot taken right
  // before the call powers the one-level "Undo merge" (kept only on success).
  if (saveMergeBtn) {
    saveMergeBtn.addEventListener('click', () => {
      if (saveMergeBtn.disabled || !state.fitFile) return;
      clearMergeError();
      let run = null;
      try {
        const data = buildProfileData(state.fitFile);
        const runs = lapRuns(data.points, data.laps, lapSportFallbacks(state.fitFile, data.laps));
        run = state.mergeRunSel !== null ? runs[state.mergeRunSel] || null : null;
      } catch (err) {
        run = null;
      }
      if (!run || run.lapIdxs.length < 2) {
        setMergeError('Nothing to merge — select a multi-lap run first.');
        return;
      }
      // T31: snapshot the target lap's fields BEFORE the merge (the merge
      // mutates them in place) so the kept-fields caveat can diff value AND
      // rawValue afterwards.
      const preTarget = run.msgs[0];
      const preFields = preTarget.fields.map((f) => ({
        def: f.def ? { number: f.def.number } : null,
        isDeveloper: !!f.isDeveloper,
        value: f.value === undefined ? null : f.value,
        rawValue: f.rawValue === undefined ? null : f.rawValue,
      }));
      clearMergeCaveat(); // T31: each attempt starts clean
      // T32 — one-level merge undo: snapshot the WHOLE parsed file
      // immediately BEFORE the merge (structuredClone was measured sound +
      // cheap: every message's raw bytes identical, fully independent).
      // The snapshot is committed to state.mergeUndo ONLY on success —
      // a failed merge rolls its own mutations back, so nothing must be
      // kept. If the clone itself fails (very old browser), the merge
      // proceeds anyway and undo simply stays unavailable.
      let undoSnap = null;
      try {
        undoSnap = structuredClone(state.fitFile);
      } catch (err) {
        console.warn('T32: structuredClone unavailable — merge undo disabled for this session');
      }
      let res;
      try {
        res = applyLapMerge(state.fitFile, run.msgs, regionRecordMsgs(state.fitFile, run));
      } catch (err) {
        setMergeError(`Save merge failed: ${err && err.message ? err.message : String(err)}`);
        return;
      }
      if (undoSnap !== null) {
        state.mergeUndo = undoSnap; // replaces any earlier snapshot — ONE level
        if (undoMergeBtn) undoMergeBtn.hidden = false;
      }
      // Repair the inspector selection: drop references to the deleted lap
      // messages; a selection ON a deleted message clears entirely.
      const removedSet = new Set(res.removed);
      const sel = state.selection;
      if (sel && Array.isArray(sel.messages)) {
        const selected = sel.messages[sel.index];
        sel.messages = sel.messages.filter((m) => !removedSet.has(m));
        if (selected && removedSet.has(selected)) {
          state.selection = null;
        } else if (sel.messages.length > 0) {
          sel.index = Math.min(Number.isInteger(sel.index) ? sel.index : 0, sel.messages.length - 1);
        }
      }
      state.mergeRunSel = null; // the selection is consumed; runs recompute below
      // T31: confirmation names the derived metrics actually written; the
      // caveat factually lists the fields kept from the first lap (computed
      // AFTER derivation, so derived/merged fields never appear in it).
      const written = [];
      const valChanged = (num) => {
        const pre = preFields.find((f) => f.def && f.def.number === num);
        const post = res.targetMsg.fields.find((f) => !f.isDeveloper && f.def && f.def.number === num);
        return !!pre && !!post && pre.value !== post.value;
      };
      if (valChanged(33)) written.push('normalizedPower');
      if (valChanged(41)) written.push('totalWork');
      mergeNotice = `Merged ${run.label} into one lap` +
        (written.length > 0 ? ` — recomputed: ${written.join(', ')}` : '');
      const keptNames = unchangedMergeFields(res.targetMsg.definition.messageType, preFields, res.targetMsg.fields);
      if (keptNames.length > 0) {
        setMergeCaveat(`Merged ${run.label} into one lap — kept from the first lap: ${keptNames.join(', ')}`);
      }
      const rows = buildRows(state.fitFile);
      renderTable(rows);
      if (state.selection) {
        const fresh = rows.find((r) => r.type === state.selection.type);
        if (fresh) state.selection.row = fresh; // refresh count/first/last
      }
      renderInspector();
      renderProfile();
      updateMergeBtn(); // the merged file may have nothing left to merge
      updateSaveMergeBtn();
      for (const w of res.warnings) console.warn('T23 save-merge:', w);
    });
  }

  // T32 — "Undo merge": restores the pre-merge snapshot taken by the last
  // SUCCESSFUL Save merge and re-renders everything. ONE level: a second
  // merge replaces the snapshot, so undo returns to just before the LATEST
  // merge. Post-merge field edits (T19) are DISCARDED — the snapshot
  // predates them (the button title carries this). Field edits themselves
  // remain without undo (out of scope — D-04 is merge-only).
  if (undoMergeBtn) {
    undoMergeBtn.addEventListener('click', () => {
      if (!state.mergeUndo) return;
      state.fitFile = state.mergeUndo;
      state.mergeUndo = null;
      undoMergeBtn.hidden = true;
      // The snapshot's messages are DIFFERENT objects from the ones the
      // inspector/table were built against — any selection repaired
      // against them is unsound here; clear it (load-path pattern).
      state.selection = null;
      clearInspectorError();
      clearMergeCaveat(); // T31: the kept-fields caveat describes the undone merge
      mergeNotice = 'Merge undone — restored the pre-merge state';
      // Full re-render mirroring the load path's set (minus parse/load).
      renderTable(buildRows(state.fitFile));
      renderInspector();
      renderProfile(); // consumes mergeNotice into the info line
      updateMergeBtn();
      updateSaveMergeBtn();
      if (saveBtn) saveBtn.disabled = false; // the restored file is savable
      refreshTableDirty(); // T19: edited markers follow the restored messages
    });
  }

  // Save (T12): encode the loaded FitFile and offer it as a Blob download
  // named <source>-edited.fit (editedName). Failures (e.g. a dirty message
  // that cannot be re-encoded) surface as a message, not a crash.
  if (saveBtn) {
    saveBtn.addEventListener('click', () => {
      if (!state.fitFile) return;
      try {
        const bytes = save(state.fitFile);
        triggerDownload(bytes, editedName(state.sourceName));
        if (saveErrorEl) {
          saveErrorEl.textContent = '';
          saveErrorEl.hidden = true;
        }
      } catch (err) {
        if (saveErrorEl) {
          saveErrorEl.textContent = `Save failed: ${err && err.message ? err.message : String(err)}`;
          saveErrorEl.hidden = false;
        }
      }
    });
  }

  updateMergeBtn(); // T22: initial toggle state (disabled until a mergeable file loads)
  updateSaveMergeBtn(); // T23: initial state (disabled until a run is selected)
}
