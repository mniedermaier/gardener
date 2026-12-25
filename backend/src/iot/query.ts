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

/**
 * The local midnights (UTC ms) of every local day touching [from, to), plus
 * the midnight after the last one. Computed once per zone and range (a few
 * Intl calls per day) and cached, so a day query over many sensors and
 * years walks its rows against plain numbers.
 */
const boundaryCache = new Map<string, number[]>();
function dayBoundaries(tz: string, from: number, to: number): number[] {
  const key = `${tz}|${from}|${to}`;
  const hit = boundaryCache.get(key);
  if (hit) return hit;
  const fmt = zoneFormat(tz);
  const [y, m, d] = localDay(fmt, from * 1000);
  const out: number[] = [];
  for (let i = 0; ; i++) {
    const b = localMidnight(fmt, y, m, d + i);
    out.push(b);
    if (b >= to * 1000) break;
  }
  if (out.length < 2) out.push(localMidnight(fmt, y, m, d + 1));
  if (boundaryCache.size >= 16) boundaryCache.delete(boundaryCache.keys().next().value!);
  boundaryCache.set(key, out);
  return out;
}

/** The first hour of the day query: local midnight of `from`'s day (an hour starting before it belongs to the day before). */
const firstDayHour = (bounds: number[]) => Math.ceil(bounds[0] / 1000 / HOUR);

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
    // Days with data, by a walk over the hour column against the day boundaries (no Intl per row).
    const bounds = dayBoundaries(tz, from, to);
    const st = db.prepare("SELECT hour, secs FROM readings_hourly WHERE sid = ? AND hour >= ? AND hour < ? ORDER BY hour");
    for (const s of sensors) {
      if (s.sid === null) continue;
      const gauge = s.valueMode === "gauge";
      let i = 0;
      let last = -1;
      for (const r of st.iterate(s.sid, firstDayHour(bounds), Math.ceil(to / HOUR)) as Iterable<{ hour: number; secs: number }>) {
        if (gauge && r.secs <= 0) continue;
        const ms = r.hour * HOUR * 1000;
        while (i < bounds.length - 2 && ms >= bounds[i + 1]) i++;
        if (i !== last) {
          n++;
          last = i;
        }
      }
    }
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
  const bounds = resolution === "day" ? dayBoundaries(tz, from, to) : null;
  const fromHour = bounds ? firstDayHour(bounds) : Math.floor(from / HOUR);
  const rows = db
    .prepare("SELECT hour, wsum, secs, min, max FROM readings_hourly WHERE sid = ? AND hour >= ? AND hour < ? ORDER BY hour")
    .all(s.sid, fromHour, Math.ceil(to / HOUR)) as HourRow[];

  if (!bounds) {
    for (const r of rows) {
      if (gauge) {
        if (r.secs <= 0) continue; // no covered second: a gap
        points.push([iso(r.hour * HOUR), round(r.wsum / r.secs), r.min ?? r.wsum / r.secs, r.max ?? r.wsum / r.secs, round(Math.min(1, r.secs / HOUR), 3)]);
      } else points.push([iso(r.hour * HOUR), round(r.wsum)]);
    }
    out.points = points;
    return out;
  }

  // Days: hourly rows grouped by the local day of their start (in :30/:45 zones the boundary is off by up to 45 min, Q8),
  // walking the sorted rows against the precomputed midnights.
  let i = 0;
  let b: { wsum: number; secs: number; min: number | null; max: number | null; any: boolean } | null = null;
  let bi = -1;
  const close = () => {
    if (!b || !b.any) return;
    const start = bounds[bi];
    if (gauge) {
      const daySecs = (bounds[bi + 1] - start) / 1000;
      const mean = b.wsum / b.secs;
      points.push([new Date(start).toISOString(), round(mean), b.min ?? mean, b.max ?? mean, round(Math.min(1, b.secs / daySecs), 3)]);
    } else points.push([new Date(start).toISOString(), round(b.wsum)]);
  };
  for (const r of rows) {
    const ms = r.hour * HOUR * 1000;
    while (i < bounds.length - 2 && ms >= bounds[i + 1]) i++;
    if (i !== bi) {
      close();
      b = { wsum: 0, secs: 0, min: null, max: null, any: false };
      bi = i;
    }
    const cur = b!;
    cur.wsum += r.wsum;
    cur.secs += r.secs;
    if (gauge && r.secs > 0) {
      cur.any = true;
      if (r.min !== null) cur.min = cur.min === null ? r.min : Math.min(cur.min, r.min);
      if (r.max !== null) cur.max = cur.max === null ? r.max : Math.max(cur.max, r.max);
    }
    if (!gauge) cur.any = true;
  }
  close();
  out.points = points;
  return out;
}
