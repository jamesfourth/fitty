/**
 * T49 — DOM-stub test harness (REGEX-SPEC.md §4 mechanism H1): the batch's
 * shared capability for driving the REAL app entry path (`ui.js init()` +
 * DOM events) headlessly, promoting the proven tmp-tNN-demo pattern
 * (probes/tmp-t19-demo.mjs:56-100) into a maintained module.
 *
 * ── SCOPE LOCK (REGEX-SPEC.md P6 — binding) ────────────────────────────────
 * This is NOT jsdom and never will be. The element stub members below are
 * EXACTLY the DOM surface probed across `app/js/ui.js` + `app/js/ui/*.js`
 * (REGEX-SPEC.md §2, counts cited there); a member may be ADDED only when a
 * real app path demands it, and every such addition carries a comment citing
 * its app call site. No speculative members.
 *
 * Known simplifications (accepted, not debt):
 *   - Ad-hoc property writes the app makes on elements (`input.type`,
 *     `.spellcheck`, `.title`, `.className`, anchor `.href`/`.download`)
 *     land as plain fields — no declared member, no behavior implied.
 *     (App call sites: ui/inspector-dom.js:128-129,150, ui/profile-panel.js:
 *     395,412,425, ui/save.js:61-62.)
 *   - `className` writes do NOT sync with `classList` (and vice versa); no
 *     app path mixes the two on one element, so no sync is modeled.
 *   - Text-node model: `textContent` WRITE replaces children with the string;
 *     READ concatenates descendant text (children win when present). Close
 *     enough for every app read site; no mixed text+children state arises.
 *
 * Stdlib only (node builtins aren't even needed — pure JS + Map).
 */

/** Create one detached text node (document.createTextNode shape). */
function createTextNodeStub(text) {
  return { nodeType: 3, textContent: String(text) };
}

/** Concatenate a node's visible text (text nodes and elements alike). */
function textOfNode(node) {
  if (!node) return '';
  if (node.nodeType === 3) return node.textContent;
  return node.textContent == null ? '' : String(node.textContent);
}

/**
 * Create ONE stub element carrying exactly the probed surface (§2 / P6):
 * `tagName`, children array, `append/replaceChildren/remove`,
 * `classList{add,remove,toggle(force),contains}`, `dataset`, `textContent`,
 * `value/checked/hidden/disabled/files`, `click()` (records + fires),
 * `addEventListener/removeEventListener`, `setAttribute/getAttribute`,
 * `querySelectorAll` (minimal descendant TAG filter — 'tr' required by
 * ui.js selectRow + ui/table-panel.js refreshTableDirty).
 * @param {string} tagName
 * @returns {object} the element stub
 */
function createElementStub(tagName) {
  const el = {
    tagName: String(tagName).toLowerCase(),
    children: [],
    /** Observable record of programmatic/user `click()` calls (T28 parity:
     *  a test asserts the button handler invoked picker.click()). */
    clicks: [],
    dataset: {},
    listeners: {},
    value: '',
    checked: false,
    hidden: false,
    disabled: false,
    /** FileList stand-in: any array of File-likes (loadFile accepts
     *  `{ name, arrayBuffer() }` — ui.js JSDoc above loadFile). */
    files: null,
  };

  const classes = new Set();
  el.classList = {
    add: (...cs) => { for (const c of cs) classes.add(c); },
    remove: (...cs) => { for (const c of cs) classes.delete(c); },
    /** W3C force semantics: toggle(c, force) adds/removes per `force`;
     *  without force it flips. Required unchanged by applyShowRaw/applyShowTypes
     *  (ui.js) and row-marking toggles (ui/table-panel.js:51, ui.js selectRow). */
    toggle: (c, force) => {
      const on = force === undefined ? !classes.has(c) : Boolean(force);
      if (on) classes.add(c); else classes.delete(c);
      return on;
    },
    contains: (c) => classes.has(c),
  };

  // Parent link for `remove()` ONLY (documented simplification: no parent
  // traversal API is exposed). Call site: ui/save.js triggerDownload
  // (append → click → remove).
  let parent = null;

  el.append = (...nodes) => {
    for (const n of nodes) {
      if (n && typeof n === 'object') n._harnessParent = el;
      el.children.push(n);
    }
  };
  el.replaceChildren = (...nodes) => {
    el.children.length = 0;
    el.append(...nodes);
  };
  el.remove = () => {
    const p = el._harnessParent;
    if (p && Array.isArray(p.children)) {
      const i = p.children.indexOf(el);
      if (i !== -1) p.children.splice(i, 1);
    }
    el._harnessParent = null;
  };

  let text = '';
  Object.defineProperty(el, 'textContent', {
    get() {
      return el.children.length > 0
        ? el.children.map(textOfNode).join('')
        : text;
    },
    set(v) {
      el.children.length = 0; // write clears children (DOM semantics)
      text = v === undefined || v === null ? '' : String(v);
    },
  });

  el.addEventListener = (type, fn) => {
    (el.listeners[type] = el.listeners[type] || []).push(fn);
  };
  el.removeEventListener = (type, fn) => {
    const arr = el.listeners[type];
    if (!arr) return;
    const i = arr.indexOf(fn);
    if (i !== -1) arr.splice(i, 1);
  };

  /**
   * Fire `click` listeners AND record the call in `el.clicks` — the programmatic
   * `picker.click()` from the #file-pick-btn handler (ui.js init) must be
   * OBSERVABLE, so click() records first, then fires (event object `{}`).
   */
  el.click = () => {
    el.clicks.push({});
    fireEvent(el, 'click', {});
  };

  const attrs = {};
  el.setAttribute = (k, v) => { attrs[String(k)] = String(v); };
  el.getAttribute = (k) => (String(k) in attrs ? attrs[String(k)] : null);

  /**
   * Minimal descendant filter, TAG SELECTORS ONLY (bare name, e.g. 'tr').
   * The sole probed selector is 'tr' (ui.js selectRow; ui/table-panel.js
   * refreshTableDirty). Anything else returns [] — silent, never guessed.
   */
  el.querySelectorAll = (sel) => {
    const tag = String(sel).toLowerCase();
    const out = [];
    const walk = (node) => {
      for (const c of node.children) {
        if (c && c.tagName === tag) out.push(c);
        if (c && Array.isArray(c.children)) walk(c);
      }
    };
    walk(el);
    return out;
  };

  return el;
}

/** Fire one event on `el` in registration order; return the FIRST promise a
 *  handler returned (async change handlers), else undefined. Never throws on
 *  missing listeners. */
function fireEvent(el, type, evt) {
  const fns = el.listeners[type];
  let firstPromise;
  if (fns) {
    for (const fn of fns.slice()) { // snapshot: handlers may re-wire
      const r = fn(evt);
      if (firstPromise === undefined && r && typeof r.then === 'function') {
        firstPromise = r;
      }
    }
  }
  return firstPromise;
}

/** Map-backed localStorage stand-in (prefs.js contract: getItem/setItem,
 *  JSON strings; removeItem for test seeding). Call sites: dataprofile/prefs.js
 *  createPrefStore; ui.js resolveLocalStorage. */
function createLocalStorageStub() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: (k) => { map.delete(String(k)); },
  };
}

/** Blob stand-in mirroring probes/tmp-t19-demo (parts + type; no slicing semantics —
 *  call site: ui/save.js:58 triggerDownload). */
class BlobStub {
  constructor(parts, options) {
    this.parts = parts || [];
    this.type = (options && options.type) || '';
  }
}

/**
 * Create a fresh harness: its own auto-vivifying element registry + stub
 * globals. Nothing is installed until `install()` is called, and every
 * harness is independent (separate registries), but remember the H1 gotcha:
 * ONE `init()` per PROCESS — `ui.js` holds module-level state (the `state`
 * behind getFitFile/getSelection), so a new harness + second init() in the
 * same process is only sound with explicit care (see tasks/T49.md handoff).
 *
 * API (locked capability list, REGEX-SPEC.md §4 H1):
 *   { doc, byId(id), makeElement(tag), dispatch(el, type[, evt]), flush(),
 *     makeFile(name, bytesOrArrayBuffer), localStorage, install(), uninstall() }
 *
 * @returns {object} the harness
 */
export function createHarness() {
  const byIdMap = new Map(); // id → stub element (memoized)

  /**
   * Auto-vivifying registry: ANY id returns (and memoizes) a stub element —
   * no hand-maintained id list. This is what lets init()'s 33 getElementById
   * lookups (REGEX-SPEC.md §2) survive unknown future ids.
   */
  function byId(id) {
    const key = String(id);
    if (!byIdMap.has(key)) byIdMap.set(key, createElementStub('div'));
    return byIdMap.get(key);
  }

  const doc = {
    getElementById: (id) => byId(id),
    createElement: (tag) => createElementStub(tag),
    // SVG depth: structural assertions only (counts/tags) — REGEX-SPEC §7.4.
    createElementNS: (_ns, tag) => createElementStub(tag),
    createTextNode: (t) => createTextNodeStub(t),
    body: createElementStub('body'),
  };

  const localStorage = createLocalStorageStub();

  /** Install the stub globals; restores cleanly via uninstall(). Idempotent. */
  let saved = null;
  function install() {
    if (saved) return;
    const keys = ['document', 'localStorage', 'Blob', 'URL'];
    saved = {};
    for (const k of keys) {
      saved[k] = { present: k in globalThis, value: globalThis[k] };
    }
    globalThis.document = doc;
    globalThis.localStorage = localStorage;
    globalThis.Blob = BlobStub;
    // Replace (don't patch) URL: Node's native URL gains nothing here, and a
    // whole-object swap keeps uninstall a clean reference restore. Call site:
    // ui/save.js:59,66 createObjectURL/revokeObjectURL.
    globalThis.URL = {
      createObjectURL: () => 'blob:harness-stub',
      revokeObjectURL: () => {},
    };
  }

  /** Restore prior globals (absent keys are DELETED, not set to undefined —
   *  tests assert a clean round-trip). Safe to call twice. */
  function uninstall() {
    if (!saved) return;
    for (const [k, snap] of Object.entries(saved)) {
      if (snap.present) globalThis[k] = snap.value;
      else delete globalThis[k];
    }
    saved = null;
  }

  return {
    doc,
    byId,
    makeElement: (tag) => createElementStub(tag),
    /**
     * Fire `type` listeners on `el` in registration order; RETURNS the first
     * promise a handler returned (the async picker-change/load path) so
     * callers can `await` the full pipeline — never sleep-guess timings
     * (REGEX-SPEC §7.1). Returns undefined when nothing returned a promise
     * (safe to `await` regardless).
     */
    dispatch: (el, type, evt = {}) => fireEvent(el, type, evt),
    /**
     * Drain the async queue: a bounded number of macrotask turns, each of
     * which empties every microtask queued during it — ample for any chain of
     * awaits started synchronously by dispatch (loadFile → arrayBuffer →
     * parse). The GENERAL idle tool when a dispatch promise wasn't kept.
     */
    flush: async (rounds = 8) => {
      for (let i = 0; i < rounds; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    },
    /**
     * File-like for `picker.files`: loadFile accepts any object with an async
     * arrayBuffer() (ui.js JSDoc). Accepts a Uint8Array or an ArrayBuffer and
     * hands back a standalone ArrayBuffer copy (never the caller's views).
     */
    makeFile: (name, bytesOrArrayBuffer) => {
      const buffer = bytesOrArrayBuffer instanceof ArrayBuffer
        ? bytesOrArrayBuffer
        : bytesOrArrayBuffer.buffer.slice(
            bytesOrArrayBuffer.byteOffset,
            bytesOrArrayBuffer.byteOffset + bytesOrArrayBuffer.byteLength);
      return { name, arrayBuffer: async () => buffer };
    },
    localStorage,
    install,
    uninstall,
  };
}