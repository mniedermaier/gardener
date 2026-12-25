import * as SunCalc from "suncalc";

export interface SunPosition {
  altitude: number; // radians above horizon
  azimuth: number;  // radians from south (clockwise)
  azimuthDeg: number;
  altitudeDeg: number;
}

export interface DaylightInfo {
  sunrise: string;
  sunset: string;
  daylightHours: number;
  solarNoon: string;
  maxAltitudeDeg: number;
}

const DEG_TO_RAD = Math.PI / 180;

export function getSunPosition(
  date: Date,
  lat: number,
  lon: number,
): SunPosition {
  // SunCalc v2 returns degrees, azimuth north-based clockwise (0 = N, 180 = S)
  const pos = SunCalc.getPosition(date, lat, lon);
  return {
    altitude: pos.altitude * DEG_TO_RAD,
    azimuth: (pos.azimuth - 180) * DEG_TO_RAD, // radians from south
    altitudeDeg: pos.altitude,
    azimuthDeg: pos.azimuth,
  };
}

export function getDaylightInfo(
  date: Date,
  lat: number,
  lon: number,
): DaylightInfo {
  // Local noon of the given day: SunCalc picks the solar day around the instant.
  const times = SunCalc.getTimes(new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12), lat, lon);
  const noonPos = SunCalc.getPosition(times.solarNoon, lat, lon);

  // At high latitudes the sun may never rise or set — sunrise/sunset are then null
  const hasRiseAndSet = times.sunrise !== null && times.sunset !== null;
  const daylightHours = hasRiseAndSet
    ? Math.round(
        ((times.sunset!.getTime() - times.sunrise!.getTime()) /
          (1000 * 60 * 60)) *
          10,
      ) / 10
    : times.alwaysUp
      ? 24
      : 0;

  return {
    sunrise: formatTime(times.sunrise),
    sunset: formatTime(times.sunset),
    daylightHours,
    solarNoon: formatTime(times.solarNoon),
    maxAltitudeDeg: Math.round(noonPos.altitude),
  };
}

export function getMonthlyDaylight(
  lat: number,
  lon: number,
  year: number,
): Array<{ month: number; daylightHours: number; maxAltitude: number }> {
  const results = [];
  for (let month = 0; month < 12; month++) {
    // Use the 15th of each month as representative
    const date = new Date(year, month, 15, 12, 0, 0);
    const info = getDaylightInfo(date, lat, lon);
    results.push({
      month: month + 1,
      daylightHours: info.daylightHours,
      maxAltitude: info.maxAltitudeDeg,
    });
  }
  return results;
}

function formatTime(date: Date | null): string {
  if (!date) return "--:--";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

// --- the sun on the property map (docs/design/property-map.md §9) ---------------------------

/** One sample of the sun's path: azimuth from north, clockwise; altitude above the horizon. */
export interface SunSample {
  time: Date;
  azimuthDeg: number;
  altitudeDeg: number;
}

/** A day's sun: rise, set and noon, or which polar case it is (`polar` set, no rise and set). */
export interface SunDay {
  sunrise: Date | null;
  sunset: Date | null;
  solarNoon: Date;
  /** "day": the sun does not set; "night": it does not rise; null: it rises and sets. */
  polar: "day" | "night" | null;
}

const validDate = (d: Date | null | undefined): d is Date => d instanceof Date && !Number.isNaN(d.getTime());

const HOUR_MS = 3_600_000;

/**
 * The garden's noon on the calendar day of `date` (its year, month and day as
 * the device shows them): 12:00 mean solar time at `lon`, i.e. 12:00 UTC −
 * lon / 15 h. The garden's sun day is asked there, whatever the device's time
 * zone, so the path always runs from the garden's own sunrise to its sunset.
 */
export function gardenNoon(date: Date, lon: number): Date {
  return new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate(), 12) - (lon / 15) * HOUR_MS);
}

/** Start of the garden's mean solar day of `date` (garden noon − 12 h): the origin of a time of day there. */
export function gardenDayStart(date: Date, lon: number): number {
  return gardenNoon(date, lon).getTime() - 12 * HOUR_MS;
}

/** The calendar day it is in the garden at `now` (mean solar time), as a device-local noon with that date. */
export function gardenToday(now: Date, lon: number): Date {
  const g = new Date(now.getTime() + (lon / 15) * HOUR_MS);
  return new Date(g.getUTCFullYear(), g.getUTCMonth(), g.getUTCDate(), 12);
}

/** More than this many hours between the device's zone and the garden's longitude: say whose clock the times are on. */
export const ZONE_HINT_HOURS = 2;

/**
 * "Today" for the sun layer: the device's own calendar date while its zone
 * is the garden's (within ZONE_HINT_HOURS: civil midnight, not mean solar
 * midnight, starts the day: Madrid at 00:30 CEST is already the next day,
 * although its mean solar time is still 22:47), the garden's mean solar date
 * beyond that (a garden far away may be a day ahead or behind).
 */
export function sunToday(now: Date, lon: number): Date {
  if (zoneGapHours(now, lon) <= ZONE_HINT_HOURS) return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
  return gardenToday(now, lon);
}

/**
 * Hours between the device's UTC offset at `instant` and the garden's
 * longitude zone (round(lon / 15)): times are shown in the device's zone, so
 * a large gap needs saying.
 */
export function zoneGapHours(instant: Date, lon: number): number {
  return Math.abs(-instant.getTimezoneOffset() / 60 - Math.round(lon / 15));
}

/** The garden's sun on the calendar day of `date`, asked at the garden's noon (SunCalc picks the solar day around the instant). */
export function getSunDay(date: Date, lat: number, lon: number): SunDay {
  const times = SunCalc.getTimes(gardenNoon(date, lon), lat, lon);
  const solarNoon = times.solarNoon;
  if (validDate(times.sunrise) && validDate(times.sunset) && times.sunset > times.sunrise) {
    return { sunrise: times.sunrise, sunset: times.sunset, solarNoon, polar: null };
  }
  return { sunrise: null, sunset: null, solarNoon, polar: SunCalc.getPosition(solarNoon, lat, lon).altitude > 0 ? "day" : "night" };
}

function sample(time: Date, lat: number, lon: number): SunSample {
  const p = getSunPosition(time, lat, lon);
  return { time, azimuthDeg: p.azimuthDeg, altitudeDeg: p.altitudeDeg };
}

/**
 * The sun's path from sunrise to sunset: sunrise, every whole `stepMinutes`
 * of the clock in between (13:00, 13:15 …), and sunset. Empty on a polar day
 * or night (there is no rise and set to run between).
 */
export function getSunPath(date: Date, lat: number, lon: number, stepMinutes = 15): SunSample[] {
  const day = getSunDay(date, lat, lon);
  if (!day.sunrise || !day.sunset) return [];
  const step = Math.max(1, Math.round(stepMinutes)) * 60_000;
  const rise = day.sunrise.getTime();
  const set = day.sunset.getTime();
  // Whole steps of the local clock: the time-zone offset of the day, so 15 min steps land on :00/:15/:30/:45.
  const offset = day.sunrise.getTimezoneOffset() * 60_000;
  const out: SunSample[] = [sample(day.sunrise, lat, lon)];
  for (let t = Math.floor((rise - offset) / step) * step + step + offset; t < set; t += step) {
    if (t > rise) out.push(sample(new Date(t), lat, lon));
  }
  out.push(sample(day.sunset, lat, lon));
  return out;
}

/**
 * Unit vector in site coordinates (x right, y down) pointing TOWARDS the
 * azimuth `azDeg` (from north, clockwise), given the map's `northDeg` (the
 * clockwise angle from "map up" to true north).
 */
export function siteDirection(azDeg: number, northDeg: number): { x: number; y: number } {
  const theta = ((northDeg + azDeg) * Math.PI) / 180;
  return { x: Math.sin(theta), y: -Math.cos(theta) };
}

/** Below this the sun is too low for a meaningful shadow; it also bounds the length (1 / tan 2° ≈ 28.6 × the height). */
export const MIN_SHADOW_ALTITUDE_DEG = 2;

/**
 * Where the shadow of a point `heightCm` above the ground falls, in site cm;
 * null when the sun is at most 2° high. The length is height / tan(altitude);
 * the direction is away from the sun.
 */
export function shadowOffsetCm(heightCm: number, sun: Pick<SunSample, "azimuthDeg" | "altitudeDeg">, northDeg: number): { dx: number; dy: number } | null {
  if (!(heightCm > 0) || !(sun.altitudeDeg > MIN_SHADOW_ALTITUDE_DEG)) return null;
  const length = heightCm / Math.tan((sun.altitudeDeg * Math.PI) / 180);
  const d = siteDirection(sun.azimuthDeg, northDeg);
  return { dx: -d.x * length, dy: -d.y * length };
}

type Pt = [x: number, y: number];

const cross = (o: Pt, a: Pt, b: Pt) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

/** Convex hull (Andrew's monotone chain), counter-clockwise in a y-up frame, without collinear points. */
export function convexHull(points: readonly Pt[]): Pt[] {
  const pts = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (pts.length < 3) return pts;
  const lower: Pt[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Pt[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  return [...lower.slice(0, -1), ...upper.slice(0, -1)];
}

/**
 * The shadow of a convex footprint whose top is moved by `offset`: the
 * convex hull of the footprint and the moved footprint. Exact for prisms
 * (buildings, greenhouses, pots); trees and shrubs count as cylinders.
 */
export function shadowPolygon(footprint: readonly Pt[], offset: { dx: number; dy: number }): Pt[] {
  return convexHull([...footprint, ...footprint.map(([x, y]) => [x + offset.dx, y + offset.dy] as Pt)]);
}
