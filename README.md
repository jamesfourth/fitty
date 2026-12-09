# FIT File Editor

A browser-based viewer and editor for Garmin **FIT** (`.fit`) activity files. It
parses a `.fit` file entirely in the browser — 12- and 14-byte headers,
CRC-16 (FF01), definition and data messages, compressed timestamps, bit-packed
fields, big-endian files, developer-data fields, and unknown message/field
types — shows a message table with a per-field inspector, and re-encodes the
file on save.

The app itself stays dependency-free: plain ES modules
(`app/js/*.js`) that run in any modern browser. The dev tooling (test suite,
dev server, build script) targets **Node 22.x** — the version pinned in
`package.json` `engines` and used by Vercel builds. There is no build step
for development — for deployment, an optional bundling build
(esbuild, dev-only) produces a single minified bundle in `dist/`; see
**Build & deploy** below.

## Running the app

The app is an ES-module app (`import`/`export` in `app/js/*.js`, and
`app/index.html` uses `<script type="module">`). Browsers block module loading
from `file://` URLs (the origin is `null` and module fetches are treated as
cross-origin), so **do not open `app/index.html` by double-clicking** — it
fails with a CORS error in every major browser. Serve `app/` over HTTP
instead.

From the project root (this directory):

```
node serve.js            # → http://localhost:8080
node serve.js 9000       # custom port (the PORT env var works too)
```

`serve.js` is a stdlib-only dev server (`node:http`); any static file server
that serves `app/` works the same way. Then open the printed URL in a browser
and load a `.fit` file with the **Open .fit file** picker.

## Build & deploy

For deployment (e.g. Vercel), the app can be bundled into a single minified
ES module instead of shipping 39 individual files:

```
npm install                     # once — installs dev tooling (esbuild, playwright)
npm run build                   # → dist/
```

`build.mjs` (project root) wipes and rebuilds `dist/`: it copies the static
assets (`index.html`, `styles.css`, `favicon.svg`) from `app/` and bundles
`app/js/ui.js` — pulling in the entire module graph — into one minified
`dist/js/ui.js` via esbuild. Deploy `dist/` as the static site root; any
static host works the same way.

Development does **not** require the build: `npm run serve` keeps serving the
unbundled `app/` over HTTP. The two paths share the same entry point
(`app/js/ui.js` exporting `init()`), so what you test locally is what gets
bundled.

## What you can do in the UI

- **Load** a `.fit` file → the **message table** lists one row per global
  message type (profile name, hex type, data-message count, first/last
  timestamps), in order of first appearance.
- **Click a row** → the **field inspector** shows that type's first data
  message field by field: name, raw wire bytes (hex), decoded value, unit.
- **Save…** → re-encodes the file and downloads it as `<name>-edited.fit`.

Field editing and summary recalculation are exposed as a small ES-module
library alongside the UI: `setField` / `deleteField` / `recalcSession` /
`recalcLap` in `app/js/editor.js`, `recalcSummary` in `app/js/aggregator.js`,
and the full surface (`parse`, `encode`, …) via `app/js/index.js`. The
inspector currently renders fields read-only; the editing API is exercised by
the test suite (and can be called directly against a loaded file, e.g. from
the browser console).

## The lossless guarantee

Every parsed message keeps both a decoded view **and its exact original
bytes**. On save:

- **Unedited file:** the output is **byte-for-byte identical** to the input.
- **Edited file:** only the edited field's bytes are rewritten (plus the
  recomputed file CRC at the end of the file). Every other message —
  including unknown message types, unknown fields, and developer-data fields
  — passes through untouched, byte-for-byte.

Structurally odd files are handled permissively: integrity problems (bad
header `dataCrc`, bad file CRC, truncated messages) produce warnings, not
crashes, and `encode()` writes the corrected canonical form.

## Tests

One Node test file per build task, stdlib `node:assert/strict` only, no
framework. Run the whole suite:

```
npm test                 # or: node test/run-all.js
```

The runner executes every `test/tNN-*.js` sequentially and reports a
PASS/FAIL line per file; it exits non-zero on any failure and works from any
working directory (test CWD is pinned to the project root). Tests that need
local-only resources which are not part of the public repo (the sample `.fit`
fixture) are SKIPped with a reason
instead of failing — on a fresh clone the self-contained tests run and the
rest skip cleanly. DOM-dependent
checks share the stub harness `test/harness/dom-stub.mjs` — they exercise
behavior, never match the app's source text.

### E2E tests (headless browser)

The production app stays **zero-dependency**. For testing only, the project
root has a `package.json` whose single dev dependency is **Playwright** —
used to drive headless Chromium against the real app over HTTP (module
loading, file picker, rendering) where the stdlib suite can't reach; its
checks are effect-level contract checks on the running page, not source-text
pins.

```
npm install                     # once — installs playwright
npx playwright install chromium  # once — downloads the test browser
npm run test:e2e                 # runs test/e2e/run-all-e2e.js
```

Each `test/e2e/tNN-*.js` default-exports `{ name, run(page, browser) }`; the
runner gives every test a fresh browser context. If the Playwright CDN is
unreachable (some sandboxes), `test/e2e/browser.mjs` falls back to a system
Chromium (`apk add chromium`, Homebrew `chromium`, …) or whatever
`$PLAYWRIGHT_CHROMIUM_PATH` points at — Playwright drives any modern
Chromium the same way.

> **Rule:** nothing under `app/` or `serve.js` may ever import from
> `node_modules`. Playwright and esbuild appear only in `test/e2e/`,
> `build.mjs`, and `package.json` `devDependencies`.

## Project map

| Path | What it is |
|------|-----------|
| `app/` | The published app: `index.html`, `styles.css`, `js/*.js` |
| `SPEC.md` | The full specification (data model, binary-format notes, aggregation rules, edge cases) — **read this before changing anything** |
| `test/` | Node test suite (one file per task) + `run-all.js`; `test/e2e/` is the Playwright headless-browser suite |
| `package.json` | Dev-only tooling manifest (esbuild bundling, Playwright e2e testing); the app itself has no runtime dependencies |
| `build.mjs` | Deployment build script: copies statics + bundles/minifies `app/js/` into `dist/` (esbuild, dev-only) |
| `dist/` | Build output (generated by `npm run build`); deploy this as the static site |
| `serve.js` | Stdlib-only dev server for `app/` (internal tool) |

The published app (`app/js/`) is 39 ES modules — seven single-concern libraries,
plus five permanent **facades** whose export surfaces are frozen contract and
pinned by `test/t48-modular-surface.js`:

```
app/js/
├── index.js          public library surface (frozen since T01)
├── crc16.js          CRC-16/FF01 over the FIT framing
├── buffer.js         little/big-endian field read/write + bit packing
├── derivations.js    NP / work / IF derived-value math
├── strings.js        shared string helpers (toSnakeName camelCase → snake_case)
├── encoder.js        lossless + dirty-field re-encode (save path)
├── aggregator.js     summary-recalculation math
│
├── parser.js         facade → parser/{header, definition, values, data,
│                     assemble}.js — binary FIT decoding
├── editor.js         facade → editor/{wire, field-edit, recalc, merge,
│                     merge-fields, merge-timestamps}.js — field editing,
│                     summary recalc, lap merge
├── profile.js        slim lookups → profile/{names, field-info}.js
├── dataprofile.js    facade → dataprofile/{fields, points, laps, merge,
│                     prefs}.js — profile points, lap geometry, merge math
└── ui.js             composition root (state + `init()`) → ui/{format,
                      rows, merge-resolution, inspector, editing, save,
                      profile-panel, table-panel, inspector-dom}.js
```

Consumers import the facades, never the submodules directly.