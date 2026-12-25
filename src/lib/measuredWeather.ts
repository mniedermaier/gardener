import type { Garden } from "@/types/garden";
import type { SensorDto, SeriesDto } from "@/types/sensor";
import { assignmentTargetExists, isStale } from "./sensors";
import { gardenTimeZone, localMidnight } from "./sensorSeries";

/**
 * "Measured in the garden" (docs/design/iot.md §9.3, PR 6), pure: what the
 * whole-garden sensors (assigned to a garden, not to a bed or a map object)
 * say about the weather, beside the forecast. Air temperature and humidity
 * with their 24 h low and high, rain today and over 7 days. Inputs are the
 * polled list and the 7-day hourly series of these sensors (one request).
 */

const H = 3_600_000;
/** The series the weather page asks for (days): rain over a week, the 24 h extremes from its end. */
export const MEASURED_SERIES_DAYS = 7;

export interface MeasuredLevel {
  /** The sensor shown (the first fresh one by name), then the others of its kind. */
  sensorIds: string[];
  /** Its latest value; absent without one. */
  now?: { value: number; at: string; retained?: true };
  stale: boolean;
  /** The server judges it silent (§10.2): "no data" is said, not only greyed. */
  silent: boolean;
  /** The lowest and highest hourly extreme of the last 24 h. */
  min24?: number;
  max24?: number;
}

export interface MeasuredRain {
  sensorIds: string[];
  /** The shown rain sensor is past its staleness limit / judged silent: its sums may miss rain. */
  stale: boolean;
  silent: boolean;
  /** Since local midnight, mm (the wettest sensor of several). */
  today: number;
  /** The last 7 days of hourly sums, mm. */
  week: number;
}

export interface MeasuredWeather {
  gardenId: string;
  garden: string;
  temperature?: MeasuredLevel;
  humidity?: MeasuredLevel;
  rain?: MeasuredRain;
}

/** A sensor that measures the whole garden: accepted, assigned to a garden here, without a bed or a map object. */
export const isGardenLevel = (s: SensorDto, gardens: readonly Garden[]): boolean =>
  s.status === "accepted" && !!s.assignment && !s.assignment.bedId && !s.assignment.siteObjectId && assignmentTargetExists(gardens, s.assignment);

const isAir = (s: SensorDto) => s.kind === "temperature" && s.medium !== "soil" && s.medium !== "water";

/** The ids whose hourly series the weather page needs, sorted (one request). */
export function measuredSeriesIds(sensors: readonly SensorDto[], gardens: readonly Garden[]): string[] {
  return sensors.filter((s) => isGardenLevel(s, gardens) && (isAir(s) || s.kind === "humidity" || (s.kind === "rain" && s.valueMode !== "gauge"))).map((s) => s.id).sort();
}

function startOf(s: SensorDto): number {
  return s.assignment ? Date.parse(s.assignment.assignedAt) : -Infinity;
}

function level(group: SensorDto[], series: ReadonlyMap<string, SeriesDto>, nowMs: number): MeasuredLevel | undefined {
  if (!group.length) return undefined;
  const sorted = [...group].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const lead = sorted.find((s) => s.latest && !isStale(s, nowMs)) ?? sorted.find((s) => s.latest) ?? sorted[0];
  const out: MeasuredLevel = { sensorIds: [lead.id, ...sorted.filter((s) => s !== lead).map((s) => s.id)], stale: isStale(lead, nowMs), silent: lead.silent };
  if (lead.latest) out.now = lead.latest;
  const sd = series.get(lead.id);
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of sd?.points ?? []) {
    const t = Date.parse(String(p[0]));
    const v = typeof p[1] === "number" ? p[1] : undefined;
    if (!Number.isFinite(t) || v === undefined || t + H <= nowMs - 24 * H || t + H <= startOf(lead)) continue;
    lo = Math.min(lo, typeof p[2] === "number" ? p[2] : v);
    hi = Math.max(hi, typeof p[3] === "number" ? p[3] : v);
  }
  // The current value belongs to the last 24 h too (an on-change sensor may have no closed hour yet).
  if (out.now && !out.stale && !out.now.retained) {
    lo = Math.min(lo, out.now.value);
    hi = Math.max(hi, out.now.value);
  }
  if (Number.isFinite(lo)) {
    out.min24 = lo;
    out.max24 = hi;
  }
  return out;
}

/** Per garden with whole-garden weather sensors, in the order of `gardens`. */
export function getMeasuredWeather(sensors: readonly SensorDto[], gardens: readonly Garden[], series: ReadonlyMap<string, SeriesDto>, nowMs: number, tz = gardenTimeZone()): MeasuredWeather[] {
  const out: MeasuredWeather[] = [];
  const midnight = localMidnight(nowMs, tz);
  for (const garden of gardens) {
    const mine = sensors.filter((s) => isGardenLevel(s, gardens) && s.assignment!.gardenId === garden.id);
    const entry: MeasuredWeather = { gardenId: garden.id, garden: garden.name };
    const temperature = level(mine.filter(isAir), series, nowMs);
    const humidity = level(mine.filter((s) => s.kind === "humidity"), series, nowMs);
    if (temperature) entry.temperature = temperature;
    if (humidity) entry.humidity = humidity;
    const rains = mine.filter((s) => s.kind === "rain" && s.valueMode !== "gauge");
    if (rains.length) {
      let best: MeasuredRain | null = null;
      for (const s of rains) {
        let today = 0;
        let week = 0;
        for (const p of series.get(s.id)?.points ?? []) {
          const t = Date.parse(String(p[0]));
          if (!Number.isFinite(t) || typeof p[1] !== "number" || t + H <= startOf(s) || t + H <= nowMs - 7 * 24 * H) continue;
          week += p[1];
          if (t >= midnight) today += p[1];
        }
        const r = { today: Math.round(today * 10) / 10, week: Math.round(week * 10) / 10 };
        if (!best || r.week > best.week || (r.week === best.week && r.today > best.today)) best = { sensorIds: [s.id], stale: isStale(s, nowMs), silent: s.silent, ...r };
      }
      entry.rain = { ...best!, sensorIds: [best!.sensorIds[0], ...rains.map((s) => s.id).filter((id) => id !== best!.sensorIds[0])] };
    }
    if (entry.temperature || entry.humidity || entry.rain) out.push(entry);
  }
  return out;
}
