/**
 * FIT message / base-type name tables — DATA ONLY, exported RAW.
 *
 * Moved unchanged from app/js/profile.js (T42, REFACTOR.md §8.3). The objects
 * are intentionally UNFROZEN here: profile.js freezes them into the frozen
 * singleton exports __messageNames / __baseTypeNames (§13 gotcha — freezing
 * inside this module would drift from the facade contract).
 *
 * Provenance: derived from the FIT profile (v21.222), so names match the
 * profile exactly. Reference material was consulted.
 */

// Message-type -> human-readable name (the activity messages the sample ride uses).
export const MESSAGE_NAMES = {
  0: "fileId",
  12: "sport",
  18: "session",
  19: "lap",
  20: "record",
  21: "event",
  23: "deviceInfo",
  34: "activity",
  206: "fieldDescription",
  207: "developerDataId",
};

// Base-type id -> name. Full base-type table from the FIT profile reference.
// Note: 0x10 is uint64z in the FIT-profile reference; there is no 'timestamp' base type.
export const BASE_TYPE_NAMES = {
  0x00: "enum",
  0x01: "sint8",
  0x02: "uint8",
  0x03: "sint16",
  0x04: "uint16",
  0x05: "sint32",
  0x06: "uint32",
  0x07: "string",
  0x08: "float32",
  0x09: "float64",
  0x0a: "uint8z",
  0x0b: "uint16z",
  0x0c: "uint32z",
  0x0d: "byte",
  0x0e: "sint64",
  0x0f: "uint64",
  0x10: "uint64z",
};
