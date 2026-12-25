import type { SensorKind } from "./types.js";

/**
 * Staleness limit (docs/design/iot.md §5.3) and the server-side silent rule
 * (§10.2). Pure; times in unix seconds.
 */

const HOUR = 3600;
const DAY = 24 * HOUR;

/** Kinds whose value always drifts: a working on-change sensor of these changes within hours. */
const DRIFTING: ReadonlySet<SensorKind> = new Set(["soil_moisture", "temperature", "humidity", "battery"]);

export interface SilenceInput {
  kind: SensorKind | null;
  reportsUnchanged: boolean;
  /** Persisted median gap between seen times, null until known (≥ 24 h after accept). */
  expectedIntervalS: number | null;
  /** Last message of any kind; null when nothing came since accept. */
  lastSeen: number | null;
  /** False after an `unavailable` state; that message is the last one seen, so lastSeen is when it went. */
  available: boolean | null;
  acceptedAt: number;
}

/**
 * How long a value is carried (drawn) after it was last confirmed: periodic
 * publishers `max(3 × interval, 1 h)` (1 h while the interval is unknown),
 * on-change sensors 24 h.
 */
export function stalenessLimit(reportsUnchanged: boolean, expectedIntervalS: number | null): number {
  if (!reportsUnchanged) return DAY;
  return expectedIntervalS ? Math.max(3 * expectedIntervalS, HOUR) : HOUR;
}

/** True when an accepted sensor counts as silent at `now` (§10.2). */
export function isSilent(s: SilenceInput, now: number): boolean {
  // Time counts from accept at the earliest: a value that last changed days before accept is not silence.
  const since = Math.max(s.lastSeen ?? s.acceptedAt, s.acceptedAt);
  // Unavailable for over an hour: every sensor, from accept on (no grace).
  if (s.available === false && now - since > HOUR) return true;
  if (s.reportsUnchanged) {
    // No interval-based verdict until the interval is known (first 24 h after accept).
    if (!s.expectedIntervalS) return false;
    return now - since > Math.max(3 * s.expectedIntervalS, 2 * HOUR);
  }
  if (s.kind && DRIFTING.has(s.kind)) return now - since > 36 * HOUR;
  return now - since > 7 * DAY;
}
