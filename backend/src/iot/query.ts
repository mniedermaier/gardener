import type Database from "better-sqlite3";
import { stalenessLimit } from "./silent.js";
import type { Resolution, SensorValueMode, SeriesDto } from "./types.js";

/**
 * Reading series (docs/design/iot.md §5.3 "Query", §7.2): raw step
 * functions, hourly means with min/max/coverage, and days aggregated at query
 * time in the client's IANA zone. Times in unix seconds.
 */

const HOUR = 3600;

export interface SeriesSensor {
  sid: number | null;
  id: string;
  valueMode: SensorValueMode;
  reportsUnchanged: boolean;
  expectedIntervalS: number | null;
}

const iso = (s: number) => new Date(s * 1000).toISOString();

/** The wall-clock offset of `tz` at instant `ms`, in ms (local − UTC). */
function offsetMs(fmt: Intl.DateTimeFormat, ms: number): number {
  const p: Record<string, number> = {};
  for (const part of fmt.formatToParts(new Date(ms))) if (part.type !== "literal") p[part.type] = Number(part.value);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour === 24 ? 0 : p.hour, p.minute, p.second);
  return wall - Math.floor(ms / 1000) * 1000;
}

function zoneFormat(tz: string) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
  });
}

/** The local calendar day (y, m, d) of instant `ms` in the zone of `fmt`. */
function localDay(fmt: Intl.DateTimeFormat, ms: number): [number, number, number] {
  const local = new Date(ms + offsetMs(fmt, ms));
  return [local.getUTCFullYear(), local.getUTCMonth() + 1, local.getUTCDate()];
}

/** The UTC instant (ms) of local midnight starting day (y, m, d) in the zone of `fmt`. */
function localMidnight(fmt: Intl.DateTimeFormat, y: number, m: number, d: number): number {
  const wall = Date.UTC(y, m - 1, d);
  let guess = wall - offsetMs(fmt, wall);
  // Twice: the offset at the guess can differ from the one at the wall time (DST change that day).
  guess = wall - offsetMs(fmt, guess);
  return guess;
}

export function isValidTimeZone(tz: string): boolean {
  if (tz === "UTC") return true;
  try {
    return (Intl.supportedValuesOf("timeZone") as string[]).includes(tz);
  } catch {
    return false;
  }
}

/** Points the given resolution would return for these sensors (raw/hour: exact counts; day: computed). */
export function countPoints(db: Database.Database, sensors: SeriesSensor[], from: number, to: number, resolution: Resolution, tz: string): number {
  let n = 0;
  if (resolution === "day") {
    for (const s of sensors) n += querySeries(db, s, from, to, "day", tz).points.length;
    return n;
  }
  const st =
    resolution === "raw"
      ? db.prepare("SELECT count(*) AS n FROM readings_raw WHERE sid = ? AND ts >= ? AND ts < ?")
      : db.prepare("SELECT count(*) AS n FROM readings_hourly WHERE sid = ? AND hour >= ? AND hour < ?");
  for (const s of sensors) {
    if (s.sid === null) continue;
    const args = resolution === "raw" ? [s.sid, from, to] : [s.sid, Math.floor(from / HOUR), Math.ceil(to / HOUR)];
    n += (st.get(...args) as { n: number }).n + (resolution === "raw" ? 1 : 0);
  }
  return n;
}

interface HourRow {
  hour: number;
  wsum: number;
  secs: number;
  min: number | null;
  max: number | null;
}

const round = (v: number, d = 4) => Number(v.toFixed(d));

export function querySeries(db: Database.Database, s: SeriesSensor, from: number, to: number, resolution: Resolution, tz: string): SeriesDto {
  const out: SeriesDto = { id: s.id, resolution, valueMode: s.valueMode, points: [] };
  if (s.sid === null) return out;
  const points: (string | number)[][] = [];

  if (resolution === "raw") {
    // The last value before `from` starts the series when it is still within the staleness limit (§5.3).
    const before = db.prepare("SELECT ts, value FROM readings_raw WHERE sid = ? AND ts < ? ORDER BY ts DESC LIMIT 1").get(s.sid, from) as
      | { ts: number; value: number }
      | undefined;
    if (before && from - before.ts <= stalenessLimit(s.reportsUnchanged, s.expectedIntervalS)) points.push([iso(before.ts), before.value]);
    const rows = db.prepare("SELECT ts, value FROM readings_raw WHERE sid = ? AND ts >= ? AND ts < ? ORDER BY ts").all(s.sid, from, to) as Array<{ ts: number; value: number }>;
    for (const r of rows) points.push([iso(r.ts), r.value]);
    out.points = points;
    return out;
  }

  const gauge = s.valueMode === "gauge";
  let fromHour = Math.floor(from / HOUR);
  const fmt = resolution === "day" ? zoneFormat(tz) : null;
  if (fmt) {
    // Whole local days: start at the local midnight of `from`'s day.
    const [y, m, d] = localDay(fmt, from * 1000);
    // An hour starting before midnight (23:30 local in a :30 zone) belongs to the day before.
    fromHour = Math.ceil(localMidnight(fmt, y, m, d) / 1000 / HOUR);
  }
  const rows = db
    .prepare("SELECT hour, wsum, secs, min, max FROM readings_hourly WHERE sid = ? AND hour >= ? AND hour < ? ORDER BY hour")
    .all(s.sid, fromHour, Math.ceil(to / HOUR)) as HourRow[];

  if (!fmt) {
    for (const r of rows) {
      if (gauge) {
        if (r.secs <= 0) continue; // no covered second: a gap
        points.push([iso(r.hour * HOUR), round(r.wsum / r.secs), r.min ?? r.wsum / r.secs, r.max ?? r.wsum / r.secs, round(Math.min(1, r.secs / HOUR), 3)]);
      } else points.push([iso(r.hour * HOUR), round(r.wsum)]);
    }
    out.points = points;
    return out;
  }

  // Days: hourly rows grouped by the local day of their start (in :30/:45 zones the boundary is off by up to 45 min, Q8).
  const days = new Map<string, { start: number; wsum: number; secs: number; min: number | null; max: number | null; any: boolean }>();
  for (const r of rows) {
    const [y, m, d] = localDay(fmt, r.hour * HOUR * 1000);
    const key = `${y}-${m}-${d}`;
    let b = days.get(key);
    if (!b) {
      b = { start: localMidnight(fmt, y, m, d), wsum: 0, secs: 0, min: null, max: null, any: false };
      days.set(key, b);
    }
    b.wsum += r.wsum;
    b.secs += r.secs;
    if (gauge && r.secs > 0) {
      b.any = true;
      if (r.min !== null) b.min = b.min === null ? r.min : Math.min(b.min, r.min);
      if (r.max !== null) b.max = b.max === null ? r.max : Math.max(b.max, r.max);
    }
    if (!gauge) b.any = true;
  }
  for (const b of days.values()) {
    if (!b.any) continue;
    if (gauge) {
      const local = new Date(b.start + offsetMs(fmt, b.start));
      const next = localMidnight(fmt, local.getUTCFullYear(), local.getUTCMonth() + 1, local.getUTCDate() + 1);
      const daySecs = (next - b.start) / 1000;
      const mean = b.wsum / b.secs;
      points.push([new Date(b.start).toISOString(), round(mean), b.min ?? mean, b.max ?? mean, round(Math.min(1, b.secs / daySecs), 3)]);
    } else points.push([new Date(b.start).toISOString(), round(b.wsum)]);
  }
  out.points = points;
  return out;
}
