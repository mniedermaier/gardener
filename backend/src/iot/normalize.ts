import type { SensorKind, SensorValueMode } from "./types.js";

/**
 * Units, ranges, gaps and rounding (docs/design/iot.md §3.2). Pure.
 */

type Convert = (v: number) => number;

const same: Convert = (v) => v;

/** Input unit → canonical value, per kind. Keys are compared after `unitKey`. */
const UNITS: Record<SensorKind, Record<string, Convert>> = {
  soil_moisture: { "%": same },
  humidity: { "%": same },
  battery: { "%": same },
  temperature: {
    "°c": same, c: same, "ºc": same,
    "°f": (f) => ((f - 32) * 5) / 9, f: (f) => ((f - 32) * 5) / 9, "ºf": (f) => ((f - 32) * 5) / 9,
    k: (k) => k - 273.15,
  },
  rain: { mm: same, cm: (v) => v * 10, in: (v) => v * 25.4 },
  rain_rate: { "mm/h": same, "in/h": (v) => v * 25.4 },
  water_volume: {
    l: same, ml: (v) => v / 1000, "m³": (v) => v * 1000, m3: (v) => v * 1000,
    gal: (v) => v * 3.785411784, "ft³": (v) => v * 28.316846592, ft3: (v) => v * 28.316846592,
  },
  water_flow: {
    "l/min": same, "l/h": (v) => v / 60, "m³/h": (v) => (v * 1000) / 60, "m3/h": (v) => (v * 1000) / 60,
    "gal/min": (v) => v * 3.785411784,
  },
  valve: { "": same },
};

const unitKey = (unit: string) => unit.trim().toLowerCase();

/** The converter for `unit`, or null when the kind does not accept it (problem "unit"). */
export function unitConverter(kind: SensorKind, unit: string | null | undefined): Convert | null {
  return UNITS[kind][unitKey(unit ?? "")] ?? null;
}

export const acceptsUnit = (kind: SensorKind, unit: string | null | undefined) => unitConverter(kind, unit) !== null;

/** Physical range of a canonical value (else dropped, §3.2). */
export function inRange(kind: SensorKind, mode: SensorValueMode, v: number): boolean {
  switch (kind) {
    case "soil_moisture":
    case "humidity":
    case "battery":
      return v >= 0 && v <= 100;
    case "temperature":
      return v >= -60 && v <= 90;
    case "rain":
      return v >= 0 && v <= (mode === "amount" ? 500 : 1e6);
    case "rain_rate":
      return v >= 0 && v <= 500;
    case "water_volume":
      return v >= 0 && v <= 1e9;
    case "water_flow":
      return v >= 0 && v <= 1000;
    case "valve":
      return v === 0 || v === 1;
  }
}

/** Rounding step on ingest, so the change detection is stable. */
const ROUND: Record<SensorKind, number> = {
  soil_moisture: 0.1, humidity: 0.1, battery: 0.1,
  temperature: 0.01,
  rain: 0.1, rain_rate: 0.1,
  water_volume: 0.01, water_flow: 0.01,
  valve: 1,
};

export function roundValue(kind: SensorKind, v: number): number {
  const scale = 1 / ROUND[kind];
  return Math.round(v * scale) / scale;
}

/** The smallest change that writes a new raw row (§5.3). */
export const CHANGE_STEP: Record<SensorKind, number> = {
  soil_moisture: 1, humidity: 1, battery: 1,
  temperature: 0.2,
  rain: 0.1, rain_rate: 0.1,
  water_volume: 0.1,
  water_flow: 0.1,
  valve: 1,
};

/** States that are gaps, never zero (§3.2). */
const GAP_STATES = new Set(["unavailable", "unknown", "nan", "none", "", "null", "undefined"]);

/**
 * Valve states. `opening` counts as open and `closing` as still open: water
 * flows until the valve reports `closed` (decided while implementing PR 1).
 */
const VALVE_STATES: Record<string, 0 | 1> = { open: 1, opening: 1, closing: 1, on: 1, closed: 0, off: 0 };

export type Parsed =
  | { type: "value"; value: number }
  | { type: "gap"; unavailable: boolean }
  /** A number outside the physical range, or a state the kind cannot read. */
  | { type: "invalid" };

/** Longest number text accepted (trimmed); longer states are not numbers. */
export const NUMBER_TEXT_MAX = 64;
/**
 * A decimal number as text. Unambiguous (each digit can match only one way),
 * so a long run of digits followed by junk fails in linear time instead of
 * backtracking quadratically; callers also cap the length first.
 */
const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** The number in a trimmed text, or null: the one number parser for states and templates. */
export function parseNumberText(text: string): number | null {
  if (text.length > NUMBER_TEXT_MAX || !NUMBER_RE.test(text)) return null;
  return Number(text);
}

/**
 * A source's state string as a canonical value. `unit` must already be
 * accepted for the kind (`unitConverter`); a refused unit is a gap.
 */
export function parseState(kind: SensorKind, mode: SensorValueMode, unit: string | null | undefined, state: unknown): Parsed {
  if (state === null || state === undefined) return { type: "gap", unavailable: false };
  const text = String(state).trim();
  const lower = text.toLowerCase();
  if (GAP_STATES.has(lower)) return { type: "gap", unavailable: lower === "unavailable" };
  if (kind === "valve") {
    const v = VALVE_STATES[lower];
    return v === undefined ? { type: "invalid" } : { type: "value", value: v };
  }
  const raw = parseNumberText(text);
  if (raw === null) return { type: "invalid" };
  const convert = unitConverter(kind, unit);
  if (!convert || !Number.isFinite(raw)) return { type: "invalid" };
  const value = roundValue(kind, convert(raw));
  if (!Number.isFinite(value) || !inRange(kind, mode, value)) return { type: "invalid" };
  // -0 from rounding a tiny negative temperature reads oddly in JSON.
  return { type: "value", value: value === 0 ? 0 : value };
}
