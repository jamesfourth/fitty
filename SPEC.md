# FIT File Editor — Specification

A **zero-dependency** editor for Garmin `.fit` files, built from plain HTML, CSS, and JavaScript. The JS is the runtime output of a TypeScript codebase ("derived from TS") but ships as **dependency-free ES modules** with JSDoc type annotations so no build step, transpiler, or package is required.

> Scope note: this document specifies **what** to build. No implementation code lives here.

---

## 1. Goals

1. **Open, inspect, and edit** `.fit` activity files in the browser.
2. **Lossless round-trip:** any message, field, or developer-data field that is *not* explicitly targeted by an edit must survive a parse→encode cycle **byte-for-byte**. Only the specific fields changed by an edit are rewritten.
3. **Correct binary handling** of the FIT wire format: 12- and 14-byte headers, header + file CRC-16, per-message endianness, compressed timestamp headers, bit-packed fields, and developer data.
4. **Rule-based recomputation** of lap/session summary fields from record data, driven by name-prefix rules — no hard-coded per-field mapping.

---

## 2. Hard Constraints

| # | Constraint |
|---|-----------|
| 1 | **Zero external dependencies.** Standard library only. No npm packages, no frameworks, no build tool, no CDN. Runs in a browser (ES modules) and in Node (stdlib `node:fs`, `node:process`, `node:assert`). |
| 2 | **Project folder is `fit file editor/`.** All work stays inside this folder. |
| 3 | **Lossless round-trip preservation.** Unknown global messages, unknown fields, and developer-data fields must pass through untouched, byte-for-byte. Only fields explicitly targeted by an edit are rewritten. |
| 4 | **Reference material** (local only) is the source of truth for binary details. |
| 5 | **Rule-based aggregation.** Lap/session summaries are recomputed with explicit prefix/type rules (`total_*` = sum, `avg_*` = mean, `max_*`/`min_*` = extrema) — never a hard-coded field-by-field map. |
| 6 | **Binary correctness.** Support 12- and 14-byte headers; recompute header CRC and file CRC-16; preserve architecture/endianness per definition message; handle local message types 0–15 and compressed timestamp headers. |
| 7 | The **FIT profile reference** is the authoritative source for binary details.

---

## 3. Technology Approach

- **Language:** JavaScript ES modules (`.js`), written as the JS output of TypeScript. JSDoc `@typedef` blocks carry the type information (see §5) so the "derived from TS" origin is preserved without a TS toolchain.
- **Module system:** ES modules (`import`/`export`) — works natively in modern browsers and in Node ≥ 14. No bundler.
- **Binary I/O:** operate on `Uint8Array` / `DataView`. All reads/writes are explicit about endianness.
- **Verification:** each task has a single `node …` command. Tests use the standard library `node:assert/strict` — no test framework.

---

## 4. Module Layout

Small, single-purpose files. Each module has one job and only imports what it needs.

| File | Responsibility | Depends on |
|------|----------------|------------|
| `app/index.html` | Page shell: file picker, message table container, field inspector, save button. No logic. | — |
| `app/styles.css` | All styling. No layout logic. | — |
| `app/js/index.js` | Public entry / re-exports of the library surface (`parse`, `encode`, `edit`, `recalcSummary`). | parser, encoder, editor, aggregator |
| `app/js/crc16.js` | CRC-16 (FF01, the FIT variant). Pure functions: `crc16(bytes, offset, length)`, `crc16File(bytes)`. | — |
| `app/js/buffer.js` | Endianness-aware binary reader/writer over `Uint8Array`: `readU8/U16/U32`, `readI16/I32`, `readFloat32`, `readChar`, `readBits` (bit-packed), and `writeU16/U32`… with an explicit `endian` arg. | — |
| `app/js/profile.js` | **Minimal** lookup tables (data only, no logic): message-type→name, base-type→name, and a compact field map (number → `{name, unit, scale, offset, baseType}`) for the common activity messages. | — |
| `app/js/parser.js` | Header parsing + definition/data message state machine. Produces the decoded `FitFile` model and records each message's raw byte range. Handles 12/14 headers, compressed timestamps, architecture, bit-packing, dev fields, unknown types. | buffer, profile, crc16 |
| `app/js/encoder.js` | Lossless re-encoder: raw-copy untouched messages, re-encode dirty ones, rebuild header (12/14, recompute `dataCrc` if 14) and append file CRC. | buffer, crc16 |
| `app/js/aggregator.js` | Prefix-rule engine: `recalcSummary(summaryMesg, recordMesgs, options)` computes summary fields from record fields by name-prefix rule (T29: accumulation-aware `total_*` via `options.accumulatedBaselines`). No per-field hardcoding. | profile |
| `app/js/editor.js` | High-level edit API: `setField`, `deleteField`, `recalcSession`, `recalcLap`. Marks the affected `DataMessage` dirty. | parser, aggregator |
| `app/js/ui.js` | DOM binding for the web app: load a file into a `FitFile`, render the message table, render a message's field inspector, trigger save (Blob download) via the encoder. Row/inspector **data shaping is kept in pure functions** (separate from DOM writes) so it is unit-testable in Node. | index, buffer, profile |
| `test/*.js` | One Node test file per task using `node:assert/strict`. No framework. | (the modules under test) |

*2026-12-01: all app (published) files moved under `app/`.*

Implementation was developed against the FIT profile reference material (FIT profile v21.222; Garmin FIT developer documentation): file-header layout and message state machine, field/dev-field layout, the CRC-16 table, header/CRC write order, and the name/unit tables.

---

## 5. Core Data Structures

The central design idea: **every message keeps both a decoded view *and* its exact original bytes.** The encoder emits the original bytes for any message that was not edited, which is what makes the round-trip lossless by construction.

### 5.1 The round-trip invariant

```
encode(parse(fileBytes)) === fileBytes     (byte-for-byte, when nothing is edited)
```

This must hold for the bundled sample ride file and for any conforming input. Untouched global messages, unknown fields, and developer-data fields are emitted from their stored `raw` slice and are never re-derived.

### 5.2 `FitFile`

```ts
// typedef FitFile
{
  raw: Uint8Array;        // the entire original file, unchanged
  header: FitHeader;      // parsed header
  messages: FitMessage[];  // decoded view, in file order (defs + data interleaved)
  fileCrc: number;        // stored file CRC-16 (last 2 bytes)
  warnings: string[];      // non-fatal issues (CRC mismatch, unknown types, …)
}
```

### 5.3 `FitHeader` (12- and 14-byte)

Layout **per the FIT protocol** file-header definition, confirmed against the sample file:

| offset | size | field | notes |
|--------|------|-------|-------|
| 0 | 1 | `headerSize` | 12 or 14 |
| 1 | 1 | `protocolVersion` | e.g. 0x20 |
| 2 | 2 | `profileVersion` | u16 LE |
| 4 | 4 | `dataSize` | u32 LE — bytes between header and file CRC |
| 8 | 4 | `dataType` | the 4 chars `.FIT` |
| 12 | 2 | `dataCrc` | u16 LE — **present only when `headerSize === 14`** |

```ts
// typedef FitHeader
{
  size: 12 | 14;
  dataCrc: number | null;   // the 2-byte header CRC (14-byte headers only)
  protocolVersion: number;
  profileVersion: number;
  dataSize: number;
}
```

> **Note:** In this reference's layout byte 1 is the protocol version — there is **no** separate 0x10 signature byte. Match the FIT profile reference (and the sample file), and verify offsets byte-for-byte while implementing.

### 5.4 Messages

```ts
// typedef FitMessage = DefinitionMessage | DataMessage

// typedef DefinitionMessage
{
  raw: Uint8Array;           // exact original bytes of this definition message
  offset: number;            // byte offset within the data section
  localType: number;         // 0..15
  architecture: 0 | 1;       // 0 = little-endian, 1 = big-endian
  reserved: number;
  messageType: number;        // global message type (u16, endianness per architecture)
  numFields: number;
  fields: FieldDef[];        // in wire order
}

// typedef DataMessage
{
  raw: Uint8Array;           // exact original bytes (header byte + payload)
  offset: number;
  localType: number;         // 0..15
  compressedTimestamp: boolean; // header byte bit 7
  definition: DefinitionMessage; // back-reference (the active def for this localType)
  fields: FieldData[];       // decoded values, in wire order
  dirty: boolean;            // false ⇒ encoder must emit `raw` unchanged
}

// typedef FieldDef  (from a definition message)
{
  number: number;            // field number (may carry the 0x20 dev-data bit)
  size: number;              // 0 = variable-length (strings / arrays)
  baseType: number;
  scale: number | null;      // i8
  offset: number | null;     // i32; < 8 ⇒ bit-packed, value is a bit offset
  endianness: 'le' | 'be';   // inherited from the definition's architecture
  devId: { vendor: number; index: number } | null; // set when number & 0x20
}

// typedef FieldData  (a decoded value inside a DataMessage)
{
  index: number;             // position in wire order
  def: FieldDef;
  rawBytes: Uint8Array;      // the original bytes this value came from
  rawValue: number | string | Uint8Array | null;  // pre scale/offset
  value: number | string | Uint8Array | null;     // post scale/offset (display)
}
```

### 5.5 Why this stays lossless

- The **`raw` slice** on every message is the exact source bytes. The encoder's default path for a `!dirty` message is `out.append(msg.raw)` — no re-derivation, so unknown/odd fields cannot drift.
- A **`dirty`** `DataMessage` (set by the editor) is the only case where bytes are rebuilt, and it is rebuilt from its fully decoded `FieldData[]` so that *non-edited* fields within that one message also reproduce identically.
- Header `dataSize`, the 14-byte `dataCrc`, and the trailing file `fileCrc` are all recomputed on encode, so an edited file is still a valid FIT file.

---

## 6. Binary Format Notes (what the parser/encoder must handle)

### 6.1 Header
- Detect `headerSize` ∈ {12, 14}. 14 ⇒ read the 2-byte `dataCrc`.
- `dataSize` must equal `fileLength − headerSize − 2` (file CRC). Mismatch ⇒ warning, still attempt parse.

### 6.2 Message header bytes (data messages)
- **bit 7** — 0 = normal data message, 1 = **compressed timestamp**.
- **bits 6–5** — architecture (0 = little-endian, 1 = big-endian).
- **bits 0–3** — local message type (0–15).

### 6.3 Definition message
- Header byte = `0x40 | localType` (bit 6 set identifies a definition).
- Following: architecture/reserved byte, `messageType` (u16, endian per architecture), `numFields` (u8), then `numFields` × field definitions.
- **Field definition:** `number` (u8), `size` (u8), `baseType` (u8). If `number & 0x20` (dev-data bit) is set, the field is **developer data** and is followed by `vendor` (u16) + `index` (u8) with no scale/offset. Otherwise `scale` (i8) + `offset` (i32) follow.

### 6.4 Compressed timestamp headers
When a data message's header byte has bit 7 set, its payload is a compact timestamp relative to the file's `time-from-epoch` message:
- **1-byte** (7-bit): seconds & 0x7F.
- **3-byte**: 1 low + 2 high + 1 reserved.
- **12-bit** (2-byte low + 4-bit high): profile 2.0.
The parser must recognize which form from the associated definition's timestamp field `size`, and the encoder must reproduce it. (The FIT profile reference throws on compressed-timestamp data messages — our implementation must *support* them per Constraint 6, so verify behaviour against the reference and the sample file.)

### 6.5 Bit-packed fields
A `FieldDef` with `offset < 8` (and `size == 1`) is bit-packed: `offset` is a **bit offset** within a shared byte. `buffer.readBits(byte, bitOffset, numBits, endian)` extracts it.

### 6.6 Endianness
Read `messageType`, multi-byte integers, and floats with the endianness from the definition's `architecture`. Mixed-architecture files are legal; never assume little-endian.

### 6.7 CRC-16 (FF01)
- 16-entry nibble table (values determined by the polynomial; implemented in `app/js/crc16.js`), initial value 0x0000.
- **Header `dataCrc`** (14-byte headers only) = CRC over bytes 0..11.
- **File CRC** = CRC over `header + data` (i.e. everything except the final 2 bytes), stored little-endian at the end of the file.

---

## 7. Rule-Based Aggregation (lap/session summary recalc)

`aggregator.recalcSummary(summaryMesg, recordMesgs, options)` recomputes a summary message's fields from the records it summarizes, **by name rules only**:

1. For each field in the summary message, split its name at the first `_`.
2. The **prefix** selects the reduction over the matching record field:
   - `total_*` → **sum** — with one exception (T29): when the matched record field is flagged `isAccumulated` in the profile (a cumulative counter/odometer — see rule 5), the reduction is **last finite value in scope − baseline**, where the **baseline** is the accumulated value at the scope's start boundary (`options.accumulatedBaselines`, keyed by record field number in scaled units; 0 when the scope starts at activity start).
   - `avg_*` → **arithmetic mean**
   - `max_*` → **maximum**
   - `min_*` → **minimum**
   - (optional, only if present in data) `start_*` → first, `end_*` → last

   The accumulation exception mirrors the devices' own semantics, measured on the bundled sample (`probes/tmp-debt-plan-probe.mjs`, 2026-12-05):

   | quantity | device-written value | exact formula |
   |---|---|---|
   | session `total_distance` | 37730.21 m | last record odometer |
   | lap1 `total_distance` | 33659.28 m | last odometer among records with ts ≤ lap1 ts (n=3915) |
   | lap2 `total_distance` | 4070.93 m | 37730.21 − 33659.28 = last-in-scope − last-before-lap1-boundary |

   Summing cumulative snapshots is nonsense (the sample's 4,398 snapshots sum to ≈79,207 km — raw 7.92e9, which even overflows uint32), and "last − first within scope" is wrong on all three rows (the first record odometer is 4.22 m — a NON-zero start); the baseline must be the last finite value AT/BEFORE the scope boundary.
3. The **suffix** names the record field to reduce (e.g. `total_distance` → `distance` in the record, `avg_hr` → `hr`). Match by exact suffix against the record's field names (from `profile.js`).
4. If a summary field has **no** matching record field, or an unrecognised prefix, **leave it untouched** (preserve its original value) — the lossless rule still holds.
5. Compute in the record field's **scaled units**, then write back through the summary field's own scale/offset. The accumulated reduction (rule 2) is driven entirely by **profile data** — `isAccumulated: true` on the record field (record 5 `distance`, 19 `totalCycles`, 29 `accumulatedPower`; FIT profile parity) — not per-field special-casing in code. The "no field is special-cased" principle is preserved: names + profile drive the rule.

This satisfies Constraint 5: the same code handles `total_distance`, `avg_hr`, `max_speed`, `min_cadence`, etc. without any per-field table.

### Record scope (T29)

Which records belong to a summary is **bounded** (an unbounded scope over-included multi-session files and left lap baselines undefined):

- **Timestamp mode** (the target summary carries a finite field-253 timestamp): the boundary is the nearest preceding summary's timestamp. Session recalc: the nearest preceding session (else −∞). Lap recalc: the nearest preceding lap — unless a session (18) message lies between that lap and the target in message order, in which case the session is the activity boundary. The scope is the type-20 records with `boundary < ts ≤ target.ts`; records without a finite timestamp are excluded (unplaceable). The **baseline** for accumulated fields is the last finite value AT/BEFORE the boundary, and is always 0 when the scope starts at activity start (a preceding session means a new activity — the odometer resets).
- **Fallback mode** (the target carries no finite field-253 timestamp — synthetic fixtures): the message-order equivalent. The boundary is the first same-kind summary encountered walking backward from the target (lap recalc: a preceding lap — unless a session is encountered before any lap, in which case it is an activity boundary); the scope is the type-20 records between the boundary and the target.

The editor computes scope + baselines in `selectRecordsInScope` and passes them to the aggregator as `options.accumulatedBaselines` (default `{}` — backward compatible). An empty scope recalculates nothing at the editor level; the UI (`tryRecalc`) surfaces that as a friendly error instead of a silent no-op.

---

## 8. Error Handling & Edge Cases

The parser is **permissive**: it must never throw on a conforming-but-odd file; it records `warnings` and keeps going.

- **Unknown global message type** (not in `profile.js`): parse the fields generically, keep `raw`, display a numeric/hex name. Round-trips byte-for-byte.
- **Unknown / unsupported base type or `size == 0` variable field**: decode as raw bytes, keep `raw`, flag a warning.
- **Developer data fields**: parse `vendor`/`index`, keep `raw`, never re-derive.
- **12-byte header file**: no `dataCrc`; encode must not emit one.
- **Header CRC mismatch** (14-byte): warn, still parse; recompute on encode.
- **File CRC mismatch**: warn; recompute on encode.
- **Truncated / trailing partial message**: stop at `dataSize`, warn.
- **Compressed timestamp**: handled per §6.4.
- **Multiple `time-from-epoch` messages**: use the earliest as the reference.

Every edge case above must round-trip byte-for-byte when unedited, per §5.1.

---

## 9. Verification Baseline

- **Sample file:** `sample-ride.fit` at the project root (14-byte header, ~148 KB; local-only, gitignored). Used for the flagship byte-for-byte round-trip check.
- **CRC vectors**: for the `fitFileShort` byte array (mirrored in `test/t02-crc16.js`), `crc16(bytes, 0, 12) === 0xA38E` (header CRC) and `crc16(bytes, 0, bytes.length − 2) === 0xF25D` (file CRC).
- **FIT profile reference** for any format detail (local only).