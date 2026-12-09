/**
 * T04 — minimal profile lookup tables (js/profile.js).
 *
 * Three layers of checks, in increasing strength:
 *   1. Hard-coded expected values (self-contained) for the task's acceptance
 *      criteria examples and the covered message / base-type names.
 *   2. Structural validation of every covered message and field.
 *   3. Static pin of the covered field table — every covered field's
 *      name/unit/scale/offset/baseType must match the frozen expected-value
 *      table (FIT profile v21.222 data) exactly.
 *
 * Uses stdlib node:assert/strict only. Exits non-zero on any failure.
 */

import assert from "node:assert/strict";
import {
  getMessageName,
  getBaseTypeName,
  getFieldInfo,
  __messageNames,
  __baseTypeNames,
  __fieldInfo,
} from "../app/js/profile.js";

let checks = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  checks++;
}

// ---------------------------------------------------------------------------
// 1a. getMessageName — covered messages
// ---------------------------------------------------------------------------
const EXPECTED_MSG_NAMES = {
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
for (const [num, name] of Object.entries(EXPECTED_MSG_NAMES)) {
  assert.equal(getMessageName(Number(num)), name, `message ${num} should be ${name}`);
  checks++;
}

// Unknown / out-of-range lookups return null and never throw.
assert.equal(getMessageName(259), null, "259 is not a covered activity message");
assert.equal(getMessageName(0x1234), null, "large unknown type -> null");
assert.equal(getMessageName(undefined), null, "undefined -> null");
assert.equal(getMessageName(-1), null, "negative -> null");
assert.equal(getMessageName("nope"), null, "string -> null");
checks += 5;

// ---------------------------------------------------------------------------
// 1b. getBaseTypeName — FIT profile base-type table
// ---------------------------------------------------------------------------
const EXPECTED_BASE_TYPES = {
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
  0x10: "uint64z", // NOTE: 0x10 is uint64z in the FIT-profile reference — there is no "timestamp" base type
};
for (const [id, name] of Object.entries(EXPECTED_BASE_TYPES)) {
  assert.equal(getBaseTypeName(Number(id)), name, `base type ${id} should be ${name}`);
  checks++;
}
// Unknown base type -> null, no throw.
assert.equal(getBaseTypeName(0x7f), null, "0x7f -> null");
assert.equal(getBaseTypeName(999), null, "999 -> null");
assert.equal(getBaseTypeName(undefined), null, "undefined -> null");
checks += 3;

// ---------------------------------------------------------------------------
// 1c. getFieldInfo — the task's acceptance-criteria examples
// ---------------------------------------------------------------------------
// record.distance  = u32, scale 100, unit m, isAccumulated (T29: cumulative
// odometer — FIT-profile parity; the SPEC §7 total_* rule reduces it last−baseline)
assert.deepEqual(
  getFieldInfo(20, 5),
  { name: "distance", unit: "m", scale: 100, offset: 0, baseType: 0x06, isAccumulated: true },
  "record.distance"
);
// record.heartRate = u8, unit bpm  (the task calls this record.hr)
assert.deepEqual(
  getFieldInfo(20, 3),
  { name: "heartRate", unit: "bpm", scale: 1, offset: 0, baseType: 0x02 },
  "record.heartRate"
);
// session.totalDistance = u32, scale 100, unit m
assert.deepEqual(
  getFieldInfo(18, 9),
  { name: "totalDistance", unit: "m", scale: 100, offset: 0, baseType: 0x06 },
  "session.totalDistance"
);
// session.avgSpeed = u16, scale 1000, unit m/s
assert.deepEqual(
  getFieldInfo(18, 14),
  { name: "avgSpeed", unit: "m/s", scale: 1000, offset: 0, baseType: 0x04 },
  "session.avgSpeed"
);
// record.timestamp (common field 253) = u32, unit s
assert.deepEqual(
  getFieldInfo(20, 253),
  { name: "timestamp", unit: "s", scale: 1, offset: 0, baseType: 0x06 },
  "record.timestamp"
);
// Unknown (message, field) pairs -> null, no throw.
assert.equal(getFieldInfo(999, 1), null, "unknown message -> null");
assert.equal(getFieldInfo(20, 9999), null, "unknown field -> null");
assert.equal(getFieldInfo(), null, "no args -> null");
assert.equal(getFieldInfo(undefined, undefined), null, "undefined args -> null");
checks += 9;

// ---------------------------------------------------------------------------
// 2. Structural validation of the whole FIELD_INFO table
// ---------------------------------------------------------------------------
const COVERAGE = [0, 12, 18, 19, 20, 21, 23, 34, 206, 207];
// Exactly the covered messages, no more.
assert.deepEqual(Object.keys(__fieldInfo).map(Number).sort((a, b) => a - b), COVERAGE,
  "covered message set");
checks++;

const validBaseTypes = new Set(Object.keys(__baseTypeNames).map(Number));
let fieldCount = 0;
for (const msgNum of COVERAGE) {
  const table = __fieldInfo[msgNum];
  ok(table && typeof table === "object", `message ${msgNum} has a field table`);
  for (const fnum of Object.keys(table)) {
    const f = table[fnum];
    fieldCount++;
    // exactly the five documented keys, plus the OPTIONAL `isAccumulated` flag
    // (T29 — cumulative counter/odometer, present only when true)
    const keys = Object.keys(f).sort();
    const coreKeys = ["baseType", "name", "offset", "scale", "unit"];
    if (keys.length === 6) {
      assert.deepEqual(keys, ["baseType", "isAccumulated", "name", "offset", "scale", "unit"],
        `field ${msgNum}.${fnum} keys`);
      assert.equal(f.isAccumulated, true, `field ${msgNum}.${fnum} isAccumulated must be true when present`);
    } else {
      assert.deepEqual(keys, coreKeys, `field ${msgNum}.${fnum} has exactly the five keys`);
    }
    ok(typeof f.name === "string" && f.name.length > 0, `field ${msgNum}.${fnum} name is a non-empty string`);
    ok(f.unit === null || typeof f.unit === "string", `field ${msgNum}.${fnum} unit is string|null`);
    ok(f.scale === null || (typeof f.scale === "number" && Number.isFinite(f.scale)), `field ${msgNum}.${fnum} scale is number|null`);
    ok(f.offset === null || (typeof f.offset === "number" && Number.isFinite(f.offset)), `field ${msgNum}.${fnum} offset is number|null`);
    ok(validBaseTypes.has(f.baseType), `field ${msgNum}.${fnum} baseType ${f.baseType} is a known id`);
  }
}
ok(fieldCount === 457, `expected 457 covered fields, got ${fieldCount}`);

// ---------------------------------------------------------------------------
// 3. Static pin of the covered field table (FIT profile v21.222 data)
// ---------------------------------------------------------------------------
// Every covered descriptor is frozen below as a static expected value:
// [name, unit, scale, offset, baseType] (+ optional isAccumulated flag). The
// live table must equal the pin exactly — any drift is a hard failure, and no
// external material is needed at test time. (Table provenance: derived from
// the FIT profile v21.222 — see app/js/profile/field-info.js.)

const EXPECTED_FIELDS = {
  0: {
    0: ["type", null, 1, 0, 0x2],
    1: ["manufacturer", null, 1, 0, 0x4],
    2: ["product", null, 1, 0, 0x4],
    3: ["serialNumber", null, 1, 0, 0xc],
    4: ["timeCreated", null, 1, 0, 0x6],
    5: ["number", null, 1, 0, 0x4],
    8: ["productName", null, 1, 0, 0x7],
  },
  12: {
    0: ["sport", null, 1, 0, 0x2],
    1: ["subSport", null, 1, 0, 0x2],
    3: ["name", null, 1, 0, 0x7],
  },
  18: {
    0: ["event", null, 1, 0, 0x2],
    1: ["eventType", null, 1, 0, 0x2],
    2: ["startTime", null, 1, 0, 0x6],
    3: ["startPositionLat", "semicircles", 1, 0, 0x5],
    4: ["startPositionLong", "semicircles", 1, 0, 0x5],
    5: ["sport", null, 1, 0, 0x2],
    6: ["subSport", null, 1, 0, 0x2],
    7: ["totalElapsedTime", "s", 1000, 0, 0x6],
    8: ["totalTimerTime", "s", 1000, 0, 0x6],
    9: ["totalDistance", "m", 100, 0, 0x6],
    10: ["totalCycles", "cycles", 1, 0, 0x6],
    11: ["totalCalories", "kcal", 1, 0, 0x4],
    13: ["totalFatCalories", "kcal", 1, 0, 0x4],
    14: ["avgSpeed", "m/s", 1000, 0, 0x4],
    15: ["maxSpeed", "m/s", 1000, 0, 0x4],
    16: ["avgHeartRate", "bpm", 1, 0, 0x2],
    17: ["maxHeartRate", "bpm", 1, 0, 0x2],
    18: ["avgCadence", "rpm", 1, 0, 0x2],
    19: ["maxCadence", "rpm", 1, 0, 0x2],
    20: ["avgPower", "watts", 1, 0, 0x4],
    21: ["maxPower", "watts", 1, 0, 0x4],
    22: ["totalAscent", "m", 1, 0, 0x4],
    23: ["totalDescent", "m", 1, 0, 0x4],
    24: ["totalTrainingEffect", null, 10, 0, 0x2],
    25: ["firstLapIndex", null, 1, 0, 0x4],
    26: ["numLaps", null, 1, 0, 0x4],
    27: ["eventGroup", null, 1, 0, 0x2],
    28: ["trigger", null, 1, 0, 0x2],
    29: ["necLat", "semicircles", 1, 0, 0x5],
    30: ["necLong", "semicircles", 1, 0, 0x5],
    31: ["swcLat", "semicircles", 1, 0, 0x5],
    32: ["swcLong", "semicircles", 1, 0, 0x5],
    33: ["numLengths", "lengths", 1, 0, 0x4],
    34: ["normalizedPower", "watts", 1, 0, 0x4],
    35: ["trainingStressScore", "tss", 10, 0, 0x4],
    36: ["intensityFactor", "if", 1000, 0, 0x4],
    37: ["leftRightBalance", null, 1, 0, 0x4],
    38: ["endPositionLat", "semicircles", 1, 0, 0x5],
    39: ["endPositionLong", "semicircles", 1, 0, 0x5],
    41: ["avgStrokeCount", "strokes/lap", 10, 0, 0x6],
    42: ["avgStrokeDistance", "m", 100, 0, 0x4],
    43: ["swimStroke", "swim_stroke", 1, 0, 0x2],
    44: ["poolLength", "m", 100, 0, 0x4],
    45: ["thresholdPower", "watts", 1, 0, 0x4],
    46: ["poolLengthUnit", null, 1, 0, 0x2],
    47: ["numActiveLengths", "lengths", 1, 0, 0x4],
    48: ["totalWork", "J", 1, 0, 0x6],
    49: ["avgAltitude", "m", 5, 500, 0x4],
    50: ["maxAltitude", "m", 5, 500, 0x4],
    51: ["gpsAccuracy", "m", 1, 0, 0x2],
    52: ["avgGrade", "%", 100, 0, 0x3],
    53: ["avgPosGrade", "%", 100, 0, 0x3],
    54: ["avgNegGrade", "%", 100, 0, 0x3],
    55: ["maxPosGrade", "%", 100, 0, 0x3],
    56: ["maxNegGrade", "%", 100, 0, 0x3],
    57: ["avgTemperature", "C", 1, 0, 0x1],
    58: ["maxTemperature", "C", 1, 0, 0x1],
    59: ["totalMovingTime", "s", 1000, 0, 0x6],
    60: ["avgPosVerticalSpeed", "m/s", 1000, 0, 0x3],
    61: ["avgNegVerticalSpeed", "m/s", 1000, 0, 0x3],
    62: ["maxPosVerticalSpeed", "m/s", 1000, 0, 0x3],
    63: ["maxNegVerticalSpeed", "m/s", 1000, 0, 0x3],
    64: ["minHeartRate", "bpm", 1, 0, 0x2],
    65: ["timeInHrZone", "s", 1000, 0, 0x6],
    66: ["timeInSpeedZone", "s", 1000, 0, 0x6],
    67: ["timeInCadenceZone", "s", 1000, 0, 0x6],
    68: ["timeInPowerZone", "s", 1000, 0, 0x6],
    69: ["avgLapTime", "s", 1000, 0, 0x6],
    70: ["bestLapIndex", null, 1, 0, 0x4],
    71: ["minAltitude", "m", 5, 500, 0x4],
    78: ["activeTime", "s", 1000, 0, 0x6],
    79: ["avgStrokesPerLength", "strokes/length", 10, 0, 0x4],
    80: ["avgSwolf", null, 1, 0, 0x4],
    82: ["playerScore", null, 1, 0, 0x4],
    83: ["opponentScore", null, 1, 0, 0x4],
    84: ["opponentName", null, 1, 0, 0x7],
    85: ["strokeCount", "counts", 1, 0, 0x4],
    86: ["zoneCount", "counts", 1, 0, 0x4],
    87: ["maxBallSpeed", "m/s", 100, 0, 0x4],
    88: ["avgBallSpeed", "m/s", 100, 0, 0x4],
    89: ["avgVerticalOscillation", "mm", 10, 0, 0x4],
    90: ["avgStanceTimePercent", "percent", 100, 0, 0x4],
    91: ["avgStanceTime", "ms", 10, 0, 0x4],
    92: ["avgFractionalCadence", "rpm", 128, 0, 0x2],
    93: ["maxFractionalCadence", "rpm", 128, 0, 0x2],
    94: ["totalFractionalCycles", "cycles", 128, 0, 0x2],
    95: ["avgTotalHemoglobinConc", "g/dL", 100, 0, 0x4],
    96: ["minTotalHemoglobinConc", "g/dL", 100, 0, 0x4],
    97: ["maxTotalHemoglobinConc", "g/dL", 100, 0, 0x4],
    98: ["avgSaturatedHemoglobinPercent", "%", 10, 0, 0x4],
    99: ["minSaturatedHemoglobinPercent", "%", 10, 0, 0x4],
    100: ["maxSaturatedHemoglobinPercent", "%", 10, 0, 0x4],
    101: ["avgLeftTorqueEffectiveness", "percent", 2, 0, 0x2],
    102: ["avgRightTorqueEffectiveness", "percent", 2, 0, 0x2],
    103: ["avgLeftPedalSmoothness", "percent", 2, 0, 0x2],
    104: ["avgRightPedalSmoothness", "percent", 2, 0, 0x2],
    105: ["avgCombinedPedalSmoothness", "percent", 2, 0, 0x2],
    106: ["numSegmentLaps", null, 1, 0, 0x4],
    107: ["frontGearShiftCount", null, 1, 0, 0x4],
    108: ["rearGearShiftCount", null, 1, 0, 0x4],
    110: ["sportProfileName", null, 1, 0, 0x7],
    111: ["sportIndex", null, 1, 0, 0x2],
    112: ["timeStanding", "s", 1000, 0, 0x6],
    113: ["standCount", null, 1, 0, 0x4],
    114: ["avgLeftPco", "mm", 1, 0, 0x1],
    115: ["avgRightPco", "mm", 1, 0, 0x1],
    116: ["avgLeftPowerPhase", "degrees", 0.7111111, 0, 0x2],
    117: ["avgLeftPowerPhasePeak", "degrees", 0.7111111, 0, 0x2],
    118: ["avgRightPowerPhase", "degrees", 0.7111111, 0, 0x2],
    119: ["avgRightPowerPhasePeak", "degrees", 0.7111111, 0, 0x2],
    120: ["avgPowerPosition", "watts", 1, 0, 0x4],
    121: ["maxPowerPosition", "watts", 1, 0, 0x4],
    122: ["avgCadencePosition", "rpm", 1, 0, 0x2],
    123: ["maxCadencePosition", "rpm", 1, 0, 0x2],
    124: ["enhancedAvgSpeed", "m/s", 1000, 0, 0x6],
    125: ["enhancedMaxSpeed", "m/s", 1000, 0, 0x6],
    126: ["enhancedAvgAltitude", "m", 5, 500, 0x6],
    127: ["enhancedMinAltitude", "m", 5, 500, 0x6],
    128: ["enhancedMaxAltitude", "m", 5, 500, 0x6],
    129: ["avgLevMotorPower", "watts", 1, 0, 0x4],
    130: ["maxLevMotorPower", "watts", 1, 0, 0x4],
    131: ["levBatteryConsumption", "percent", 2, 0, 0x2],
    132: ["avgVerticalRatio", "percent", 100, 0, 0x4],
    133: ["avgStanceTimeBalance", "percent", 100, 0, 0x4],
    134: ["avgStepLength", "mm", 10, 0, 0x4],
    137: ["totalAnaerobicTrainingEffect", null, 10, 0, 0x2],
    139: ["avgVam", "m/s", 1000, 0, 0x4],
    140: ["avgDepth", "m", 1000, 0, 0x6],
    141: ["maxDepth", "m", 1000, 0, 0x6],
    142: ["surfaceInterval", "s", 1, 0, 0x6],
    143: ["startCns", "percent", 1, 0, 0x2],
    144: ["endCns", "percent", 1, 0, 0x2],
    145: ["startN2", "percent", 1, 0, 0x4],
    146: ["endN2", "percent", 1, 0, 0x4],
    147: ["avgRespirationRate", null, 1, 0, 0x2],
    148: ["maxRespirationRate", null, 1, 0, 0x2],
    149: ["minRespirationRate", null, 1, 0, 0x2],
    150: ["minTemperature", "C", 1, 0, 0x1],
    155: ["o2Toxicity", "OTUs", 1, 0, 0x4],
    156: ["diveNumber", null, 1, 0, 0x6],
    168: ["trainingLoadPeak", null, 65536, 0, 0x5],
    169: ["enhancedAvgRespirationRate", "Breaths/min", 100, 0, 0x4],
    170: ["enhancedMaxRespirationRate", "Breaths/min", 100, 0, 0x4],
    180: ["enhancedMinRespirationRate", null, 100, 0, 0x4],
    181: ["totalGrit", "kGrit", 1, 0, 0x8],
    182: ["totalFlow", "Flow", 1, 0, 0x8],
    183: ["jumpCount", null, 1, 0, 0x4],
    186: ["avgGrit", "kGrit", 1, 0, 0x8],
    187: ["avgFlow", "Flow", 1, 0, 0x8],
    192: ["workoutFeel", null, 1, 0, 0x2],
    193: ["workoutRpe", null, 1, 0, 0x2],
    194: ["avgSpo2", "percent", 1, 0, 0x2],
    195: ["avgStress", "percent", 1, 0, 0x2],
    196: ["metabolicCalories", "kcal", 1, 0, 0x4],
    197: ["sdrrHrv", "mS", 1, 0, 0x2],
    198: ["rmssdHrv", "mS", 1, 0, 0x2],
    199: ["totalFractionalAscent", "m", 100, 0, 0x2],
    200: ["totalFractionalDescent", "m", 100, 0, 0x2],
    208: ["avgCoreTemperature", "C", 100, 0, 0x4],
    209: ["minCoreTemperature", "C", 100, 0, 0x4],
    210: ["maxCoreTemperature", "C", 100, 0, 0x4],
    211: ["avgGradeAdjustedSpeed", "m/s", 1000, 0, 0x6],
    253: ["timestamp", "s", 1, 0, 0x6],
    254: ["messageIndex", null, 1, 0, 0x4],
  },
  19: {
    0: ["event", null, 1, 0, 0x2],
    1: ["eventType", null, 1, 0, 0x2],
    2: ["startTime", null, 1, 0, 0x6],
    3: ["startPositionLat", "semicircles", 1, 0, 0x5],
    4: ["startPositionLong", "semicircles", 1, 0, 0x5],
    5: ["endPositionLat", "semicircles", 1, 0, 0x5],
    6: ["endPositionLong", "semicircles", 1, 0, 0x5],
    7: ["totalElapsedTime", "s", 1000, 0, 0x6],
    8: ["totalTimerTime", "s", 1000, 0, 0x6],
    9: ["totalDistance", "m", 100, 0, 0x6],
    10: ["totalCycles", "cycles", 1, 0, 0x6],
    11: ["totalCalories", "kcal", 1, 0, 0x4],
    12: ["totalFatCalories", "kcal", 1, 0, 0x4],
    13: ["avgSpeed", "m/s", 1000, 0, 0x4],
    14: ["maxSpeed", "m/s", 1000, 0, 0x4],
    15: ["avgHeartRate", "bpm", 1, 0, 0x2],
    16: ["maxHeartRate", "bpm", 1, 0, 0x2],
    17: ["avgCadence", "rpm", 1, 0, 0x2],
    18: ["maxCadence", "rpm", 1, 0, 0x2],
    19: ["avgPower", "watts", 1, 0, 0x4],
    20: ["maxPower", "watts", 1, 0, 0x4],
    21: ["totalAscent", "m", 1, 0, 0x4],
    22: ["totalDescent", "m", 1, 0, 0x4],
    23: ["intensity", null, 1, 0, 0x2],
    24: ["lapTrigger", null, 1, 0, 0x2],
    25: ["sport", null, 1, 0, 0x2],
    26: ["eventGroup", null, 1, 0, 0x2],
    27: ["necLat", "semicircles", 1, 0, 0x5],
    28: ["necLong", "semicircles", 1, 0, 0x5],
    29: ["swcLat", "semicircles", 1, 0, 0x5],
    30: ["swcLong", "semicircles", 1, 0, 0x5],
    32: ["numLengths", "lengths", 1, 0, 0x4],
    33: ["normalizedPower", "watts", 1, 0, 0x4],
    34: ["leftRightBalance", null, 1, 0, 0x4],
    35: ["firstLengthIndex", null, 1, 0, 0x4],
    37: ["avgStrokeDistance", "m", 100, 0, 0x4],
    38: ["swimStroke", null, 1, 0, 0x2],
    39: ["subSport", null, 1, 0, 0x2],
    40: ["numActiveLengths", "lengths", 1, 0, 0x4],
    41: ["totalWork", "J", 1, 0, 0x6],
    42: ["avgAltitude", "m", 5, 500, 0x4],
    43: ["maxAltitude", "m", 5, 500, 0x4],
    44: ["gpsAccuracy", "m", 1, 0, 0x2],
    45: ["avgGrade", "%", 100, 0, 0x3],
    46: ["avgPosGrade", "%", 100, 0, 0x3],
    47: ["avgNegGrade", "%", 100, 0, 0x3],
    48: ["maxPosGrade", "%", 100, 0, 0x3],
    49: ["maxNegGrade", "%", 100, 0, 0x3],
    50: ["avgTemperature", "C", 1, 0, 0x1],
    51: ["maxTemperature", "C", 1, 0, 0x1],
    52: ["totalMovingTime", "s", 1000, 0, 0x6],
    53: ["avgPosVerticalSpeed", "m/s", 1000, 0, 0x3],
    54: ["avgNegVerticalSpeed", "m/s", 1000, 0, 0x3],
    55: ["maxPosVerticalSpeed", "m/s", 1000, 0, 0x3],
    56: ["maxNegVerticalSpeed", "m/s", 1000, 0, 0x3],
    57: ["timeInHrZone", "s", 1000, 0, 0x6],
    58: ["timeInSpeedZone", "s", 1000, 0, 0x6],
    59: ["timeInCadenceZone", "s", 1000, 0, 0x6],
    60: ["timeInPowerZone", "s", 1000, 0, 0x6],
    61: ["repetitionNum", null, 1, 0, 0x4],
    62: ["minAltitude", "m", 5, 500, 0x4],
    63: ["minHeartRate", "bpm", 1, 0, 0x2],
    70: ["activeTime", "s", 1000, 0, 0x6],
    71: ["wktStepIndex", null, 1, 0, 0x4],
    73: ["avgSwolf", null, 1, 0, 0x4],
    74: ["opponentScore", null, 1, 0, 0x4],
    75: ["strokeCount", "counts", 1, 0, 0x4],
    76: ["zoneCount", "counts", 1, 0, 0x4],
    77: ["avgVerticalOscillation", "mm", 10, 0, 0x4],
    78: ["avgStanceTimePercent", "percent", 100, 0, 0x4],
    79: ["avgStanceTime", "ms", 10, 0, 0x4],
    80: ["avgFractionalCadence", "rpm", 128, 0, 0x2],
    81: ["maxFractionalCadence", "rpm", 128, 0, 0x2],
    82: ["totalFractionalCycles", "cycles", 128, 0, 0x2],
    83: ["playerScore", null, 1, 0, 0x4],
    84: ["avgTotalHemoglobinConc", "g/dL", 100, 0, 0x4],
    85: ["minTotalHemoglobinConc", "g/dL", 100, 0, 0x4],
    86: ["maxTotalHemoglobinConc", "g/dL", 100, 0, 0x4],
    87: ["avgSaturatedHemoglobinPercent", "%", 10, 0, 0x4],
    88: ["minSaturatedHemoglobinPercent", "%", 10, 0, 0x4],
    89: ["maxSaturatedHemoglobinPercent", "%", 10, 0, 0x4],
    90: ["avgStrokesPerLength", "strokes / length", 10, 0, 0x4],
    91: ["avgLeftTorqueEffectiveness", "percent", 2, 0, 0x2],
    92: ["avgRightTorqueEffectiveness", "percent", 2, 0, 0x2],
    93: ["avgLeftPedalSmoothness", "percent", 2, 0, 0x2],
    94: ["avgRightPedalSmoothness", "percent", 2, 0, 0x2],
    95: ["avgCombinedPedalSmoothness", "percent", 2, 0, 0x2],
    96: ["frontGearShiftCount", null, 1, 0, 0x4],
    97: ["rearGearShiftCount", null, 1, 0, 0x4],
    98: ["timeStanding", "s", 1000, 0, 0x6],
    99: ["standCount", null, 1, 0, 0x4],
    100: ["avgLeftPco", "mm", 1, 0, 0x1],
    101: ["avgRightPco", "mm", 1, 0, 0x1],
    102: ["avgLeftPowerPhase", "degrees", 0.7111111, 0, 0x2],
    103: ["avgLeftPowerPhasePeak", "degrees", 0.7111111, 0, 0x2],
    104: ["avgRightPowerPhase", "degrees", 0.7111111, 0, 0x2],
    105: ["avgRightPowerPhasePeak", "degrees", 0.7111111, 0, 0x2],
    106: ["avgPowerPosition", "watts", 1, 0, 0x4],
    107: ["maxPowerPosition", "watts", 1, 0, 0x4],
    108: ["avgCadencePosition", "rpm", 1, 0, 0x2],
    109: ["maxCadencePosition", "rpm", 1, 0, 0x2],
    110: ["enhancedAvgSpeed", "m/s", 1000, 0, 0x6],
    111: ["enhancedMaxSpeed", "m/s", 1000, 0, 0x6],
    112: ["enhancedAvgAltitude", "m", 5, 500, 0x6],
    113: ["enhancedMinAltitude", "m", 5, 500, 0x6],
    114: ["enhancedMaxAltitude", "m", 5, 500, 0x6],
    115: ["avgLevMotorPower", "watts", 1, 0, 0x4],
    116: ["maxLevMotorPower", "watts", 1, 0, 0x4],
    117: ["levBatteryConsumption", "percent", 2, 0, 0x2],
    118: ["avgVerticalRatio", "percent", 100, 0, 0x4],
    119: ["avgStanceTimeBalance", "percent", 100, 0, 0x4],
    120: ["avgStepLength", "mm", 10, 0, 0x4],
    121: ["avgVam", "m/s", 1000, 0, 0x4],
    122: ["avgDepth", "m", 1000, 0, 0x6],
    123: ["maxDepth", "m", 1000, 0, 0x6],
    124: ["minTemperature", "C", 1, 0, 0x1],
    136: ["enhancedAvgRespirationRate", "Breaths/min", 100, 0, 0x4],
    137: ["enhancedMaxRespirationRate", "Breaths/min", 100, 0, 0x4],
    147: ["avgRespirationRate", null, 1, 0, 0x2],
    148: ["maxRespirationRate", null, 1, 0, 0x2],
    149: ["totalGrit", "kGrit", 1, 0, 0x8],
    150: ["totalFlow", "Flow", 1, 0, 0x8],
    151: ["jumpCount", null, 1, 0, 0x4],
    153: ["avgGrit", "kGrit", 1, 0, 0x8],
    154: ["avgFlow", "Flow", 1, 0, 0x8],
    155: ["metabolicCalories", "kcal", 1, 0, 0x4],
    156: ["totalFractionalAscent", "m", 100, 0, 0x2],
    157: ["totalFractionalDescent", "m", 100, 0, 0x2],
    158: ["avgCoreTemperature", "C", 100, 0, 0x4],
    159: ["minCoreTemperature", "C", 100, 0, 0x4],
    160: ["maxCoreTemperature", "C", 100, 0, 0x4],
    161: ["avgGradeAdjustedSpeed", "m/s", 1000, 0, 0x6],
    253: ["timestamp", "s", 1, 0, 0x6],
    254: ["messageIndex", null, 1, 0, 0x4],
  },
  20: {
    0: ["positionLat", "semicircles", 1, 0, 0x5],
    1: ["positionLong", "semicircles", 1, 0, 0x5],
    2: ["altitude", "m", 5, 500, 0x4],
    3: ["heartRate", "bpm", 1, 0, 0x2],
    4: ["cadence", "rpm", 1, 0, 0x2],
    5: ["distance", "m", 100, 0, 0x6, true],
    6: ["speed", "m/s", 1000, 0, 0x4],
    7: ["power", "watts", 1, 0, 0x4],
    8: ["compressedSpeedDistance", "m/s", null, null, 0xd],
    9: ["grade", "%", 100, 0, 0x3],
    10: ["resistance", null, 1, 0, 0x2],
    11: ["timeFromCourse", "s", 1000, 0, 0x5],
    12: ["cycleLength", "m", 100, 0, 0x2],
    13: ["temperature", "C", 1, 0, 0x1],
    17: ["speed1s", "m/s", 16, 0, 0x2],
    18: ["cycles", "cycles", 1, 0, 0x2],
    19: ["totalCycles", "cycles", 1, 0, 0x6, true],
    28: ["compressedAccumulatedPower", "watts", 1, 0, 0x4],
    29: ["accumulatedPower", "watts", 1, 0, 0x6, true],
    30: ["leftRightBalance", null, 1, 0, 0x2],
    31: ["gpsAccuracy", "m", 1, 0, 0x2],
    32: ["verticalSpeed", "m/s", 1000, 0, 0x3],
    33: ["calories", "kcal", 1, 0, 0x4],
    39: ["verticalOscillation", "mm", 10, 0, 0x4],
    40: ["stanceTimePercent", "percent", 100, 0, 0x4],
    41: ["stanceTime", "ms", 10, 0, 0x4],
    42: ["activityType", null, 1, 0, 0x2],
    43: ["leftTorqueEffectiveness", "percent", 2, 0, 0x2],
    44: ["rightTorqueEffectiveness", "percent", 2, 0, 0x2],
    45: ["leftPedalSmoothness", "percent", 2, 0, 0x2],
    46: ["rightPedalSmoothness", "percent", 2, 0, 0x2],
    47: ["combinedPedalSmoothness", "percent", 2, 0, 0x2],
    48: ["time128", "s", 128, 0, 0x2],
    49: ["strokeType", null, 1, 0, 0x2],
    50: ["zone", null, 1, 0, 0x2],
    51: ["ballSpeed", "m/s", 100, 0, 0x4],
    52: ["cadence256", "rpm", 256, 0, 0x4],
    53: ["fractionalCadence", "rpm", 128, 0, 0x2],
    54: ["totalHemoglobinConc", "g/dL", 100, 0, 0x4],
    55: ["totalHemoglobinConcMin", "g/dL", 100, 0, 0x4],
    56: ["totalHemoglobinConcMax", "g/dL", 100, 0, 0x4],
    57: ["saturatedHemoglobinPercent", "%", 10, 0, 0x4],
    58: ["saturatedHemoglobinPercentMin", "%", 10, 0, 0x4],
    59: ["saturatedHemoglobinPercentMax", "%", 10, 0, 0x4],
    62: ["deviceIndex", null, 1, 0, 0x2],
    67: ["leftPco", "mm", 1, 0, 0x1],
    68: ["rightPco", "mm", 1, 0, 0x1],
    69: ["leftPowerPhase", "degrees", 0.7111111, 0, 0x2],
    70: ["leftPowerPhasePeak", "degrees", 0.7111111, 0, 0x2],
    71: ["rightPowerPhase", "degrees", 0.7111111, 0, 0x2],
    72: ["rightPowerPhasePeak", "degrees", 0.7111111, 0, 0x2],
    73: ["enhancedSpeed", "m/s", 1000, 0, 0x6],
    78: ["enhancedAltitude", "m", 5, 500, 0x6],
    81: ["batterySoc", "percent", 2, 0, 0x2],
    82: ["motorPower", "watts", 1, 0, 0x4],
    83: ["verticalRatio", "percent", 100, 0, 0x4],
    84: ["stanceTimeBalance", "percent", 100, 0, 0x4],
    85: ["stepLength", "mm", 10, 0, 0x4],
    87: ["cycleLength16", "m", 100, 0, 0x4],
    91: ["absolutePressure", "Pa", 1, 0, 0x6],
    92: ["depth", "m", 1000, 0, 0x6],
    93: ["nextStopDepth", "m", 1000, 0, 0x6],
    94: ["nextStopTime", "s", 1, 0, 0x6],
    95: ["timeToSurface", "s", 1, 0, 0x6],
    96: ["ndlTime", "s", 1, 0, 0x6],
    97: ["cnsLoad", "percent", 1, 0, 0x2],
    98: ["n2Load", "percent", 1, 0, 0x4],
    99: ["respirationRate", "s", 1, 0, 0x2],
    108: ["enhancedRespirationRate", "Breaths/min", 100, 0, 0x4],
    114: ["grit", null, 1, 0, 0x8],
    115: ["flow", null, 1, 0, 0x8],
    116: ["currentStress", null, 100, 0, 0x4],
    117: ["ebikeTravelRange", "km", 1, 0, 0x4],
    118: ["ebikeBatteryLevel", "percent", 1, 0, 0x2],
    119: ["ebikeAssistMode", "depends on sensor", 1, 0, 0x2],
    120: ["ebikeAssistLevelPercent", "percent", 1, 0, 0x2],
    123: ["airTimeRemaining", "s", 1, 0, 0x6],
    124: ["pressureSac", "bar/min", 100, 0, 0x4],
    125: ["volumeSac", "L/min", 100, 0, 0x4],
    126: ["rmv", "L/min", 100, 0, 0x4],
    127: ["ascentRate", "m/s", 1000, 0, 0x5],
    129: ["po2", "percent", 100, 0, 0x2],
    139: ["coreTemperature", "C", 100, 0, 0x4],
    253: ["timestamp", "s", 1, 0, 0x6],
  },
  21: {
    0: ["event", null, 1, 0, 0x2],
    1: ["eventType", null, 1, 0, 0x2],
    2: ["data16", null, 1, 0, 0x4],
    3: ["data", null, 1, 0, 0x6],
    4: ["eventGroup", null, 1, 0, 0x2],
    7: ["score", null, 1, 0, 0x4],
    8: ["opponentScore", null, 1, 0, 0x4],
    9: ["frontGearNum", null, 1, 0, 0xa],
    10: ["frontGear", null, 1, 0, 0xa],
    11: ["rearGearNum", null, 1, 0, 0xa],
    12: ["rearGear", null, 1, 0, 0xa],
    13: ["deviceIndex", null, 1, 0, 0x2],
    14: ["activityType", null, 1, 0, 0x2],
    15: ["startTimestamp", "s", 1, 0, 0x6],
    21: ["radarThreatLevelMax", null, 1, 0, 0x2],
    22: ["radarThreatCount", null, 1, 0, 0x2],
    23: ["radarThreatAvgApproachSpeed", "m/s", 10, 0, 0x2],
    24: ["radarThreatMaxApproachSpeed", "m/s", 10, 0, 0x2],
    253: ["timestamp", "s", 1, 0, 0x6],
  },
  23: {
    0: ["deviceIndex", null, 1, 0, 0x2],
    1: ["deviceType", null, 1, 0, 0x2],
    2: ["manufacturer", null, 1, 0, 0x4],
    3: ["serialNumber", null, 1, 0, 0xc],
    4: ["product", null, 1, 0, 0x4],
    5: ["softwareVersion", null, 100, 0, 0x4],
    6: ["hardwareVersion", null, 1, 0, 0x2],
    7: ["cumOperatingTime", "s", 1, 0, 0x6],
    10: ["batteryVoltage", "V", 256, 0, 0x4],
    11: ["batteryStatus", null, 1, 0, 0x2],
    18: ["sensorPosition", null, 1, 0, 0x2],
    19: ["descriptor", null, 1, 0, 0x7],
    20: ["antTransmissionType", null, 1, 0, 0xa],
    21: ["antDeviceNumber", null, 1, 0, 0xb],
    22: ["antNetwork", null, 1, 0, 0x2],
    25: ["sourceType", null, 1, 0, 0x2],
    27: ["productName", null, 1, 0, 0x7],
    32: ["batteryLevel", "%", 1, 0, 0x2],
    253: ["timestamp", "s", 1, 0, 0x6],
  },
  34: {
    0: ["totalTimerTime", "s", 1000, 0, 0x6],
    1: ["numSessions", null, 1, 0, 0x4],
    2: ["type", null, 1, 0, 0x2],
    3: ["event", null, 1, 0, 0x2],
    4: ["eventType", null, 1, 0, 0x2],
    5: ["localTimestamp", null, 1, 0, 0x6],
    6: ["eventGroup", null, 1, 0, 0x2],
    253: ["timestamp", null, 1, 0, 0x6],
  },
  206: {
    0: ["developerDataIndex", null, 1, 0, 0x2],
    1: ["fieldDefinitionNumber", null, 1, 0, 0x2],
    2: ["fitBaseTypeId", null, 1, 0, 0x2],
    3: ["fieldName", null, 1, 0, 0x7],
    4: ["array", null, 1, 0, 0x2],
    5: ["components", null, 1, 0, 0x7],
    6: ["scale", null, 1, 0, 0x2],
    7: ["offset", null, 1, 0, 0x1],
    8: ["units", null, 1, 0, 0x7],
    9: ["bits", null, 1, 0, 0x7],
    10: ["accumulate", null, 1, 0, 0x7],
    13: ["fitBaseUnitId", null, 1, 0, 0x4],
    14: ["nativeMesgNum", null, 1, 0, 0x4],
    15: ["nativeFieldNum", null, 1, 0, 0x2],
  },
  207: {
    0: ["developerId", null, 1, 0, 0xd],
    1: ["applicationId", null, 1, 0, 0xd],
    2: ["manufacturerId", null, 1, 0, 0x4],
    3: ["developerDataIndex", null, 1, 0, 0x2],
    4: ["applicationVersion", null, 1, 0, 0x6],
  },
};

// Expand the compact pin into descriptor form and compare wholesale.
const expectedFieldInfo = {};
let pinnedFieldCount = 0;
for (const [msgNum, fields] of Object.entries(EXPECTED_FIELDS)) {
  expectedFieldInfo[msgNum] = {};
  for (const [fnum, v] of Object.entries(fields)) {
    const [name, unit, scale, offset, baseType, isAccumulated] = v;
    expectedFieldInfo[msgNum][fnum] = isAccumulated === true
      ? { name, unit, scale, offset, baseType, isAccumulated: true }
      : { name, unit, scale, offset, baseType };
    pinnedFieldCount++;
  }
}
assert.deepEqual(__fieldInfo, expectedFieldInfo,
  "field-info table must equal the static pin (FIT profile v21.222) exactly");
checks++;
ok(pinnedFieldCount === 457, `pin covers 457 fields (got ${pinnedFieldCount})`);

// ---------------------------------------------------------------------------
console.log(`t04-profile: OK — ${checks} checks passed, 457 fields pinned to static expected values`);
