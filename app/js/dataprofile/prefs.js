/**
 * T41 — dataprofile/prefs.js (extracted unchanged from the old
 * app/js/dataprofile.js monolith; REFACTOR.md §8.4). Injectable JSON
 * preference store (T22) — zero DOM/localStorage access at module level.
 */

// --- T22: per-profile preference store (pure, injectable) ---------------------

/**
 * T22 — a tiny JSON preference store over an injectable `storage` (the
 * browser passes `localStorage`; tests pass a Map-backed stub). Every method
 * is permissive: a missing/throwing storage, unreadable or corrupt JSON all
 * degrade to the fallback / a no-op — a preference must never crash the app.
 *
 *   get(key, fallback) → parsed value, or `fallback`
 *   set(key, value)    → true when written, false otherwise
 *
 * @param {{getItem?: function, setItem?: function}|null} storage
 * @returns {{get: function, set: function}}
 */
export function createPrefStore(storage) {
  const canGet = Boolean(storage) && typeof storage.getItem === 'function';
  const canSet = Boolean(storage) && typeof storage.setItem === 'function';
  return {
    get(key, fallback = null) {
      if (!canGet) return fallback;
      try {
        const raw = storage.getItem(key);
        if (raw === null || raw === undefined) return fallback;
        return JSON.parse(raw);
      } catch (err) {
        return fallback; // corrupt JSON / throwing storage → fallback
      }
    },
    set(key, value) {
      if (!canSet) return false;
      try {
        storage.setItem(key, JSON.stringify(value));
        return true;
      } catch (err) {
        return false; // quota / throwing storage → no-op
      }
    },
  };
}

/**
 * T22 — the storage key for a per-profile preference. Preferences are sticky
 * per source file (same name → same preference); a missing/empty file name
 * falls back to "current".
 * @param {string|null} sourceName the loaded file's name
 * @param {string} prefName the preference (e.g. "mergeLaps")
 * @returns {string}
 */
export function profilePrefKey(sourceName, prefName) {
  const name = typeof sourceName === 'string' && sourceName.trim() !== '' ? sourceName.trim() : 'current';
  return `fitfileeditor.${prefName}.${name}`;
}
