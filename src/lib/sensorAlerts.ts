import { gardenTimeZone, localMidnight } from "./sensorSeries";
import type { Bed, Garden } from "@/types/garden";
import type { Plant } from "@/types/plant";
import type { IrrigationRunDto, SensorDto, SeriesDto } from "@/types/sensor";
import type { SiteObject } from "@/types/site";
import type { AlertConfig } from "@/store/settingsSlice";
import { PROTECTED_ENVIRONMENTS, type AlertSeverity, type WeatherAlert } from "./weatherAlerts";
import { assignmentTargetExists, bedMoistureThreshold, isFailedRun, isStale, resolveSensorPlace, runSeconds, runWatered } from "./sensors";
import { toISODate } from "./format";

/**
 * Sensor alerts (docs/design/iot.md §10), pure: the same sensors, series and
 * gardens give the same alerts on every device, with ids that name the
 * condition (`sensor-dry-<bedId>`, `sensor-frost-<target>`,
 * `sensor-silent-<sensorId>`), so "Not today" and the water task match
 * across reloads and devices. No episode state is stored: hysteresis comes
 * from replaying the last 24 hourly minima plus the current value.
 *
 * Inputs are the polled sensor list (latest values, `staleAfter`, `silent`,
 * assignments) and the 24 h hourly series of the assigned moisture,
 * greenhouse temperature and rain sensors. A value past `staleAfter` never
 * drives an alert. Irrigation runs (`runs`, §8) give `irrigation_failed`
 * and `irrigation_done`, and tell a dry bed that it is being watered.
 */

/** The hourly series the rules replay (§10.2). */
export const ALERT_SERIES_HOURS = 24;
/** An open dry alert closes only this many points above the threshold. */
export const DRY_CLEAR_POINTS = 5;
/** This far below the threshold a dry bed is urgent. */
export const DRY_DANGER_POINTS = 10;
/** An open measured frost closes only this much above the frost threshold (°C). */
export const FROST_CLEAR_C = 2;
/** A measured frost is reported this long after it was open (h). */
export const FROST_WINDOW_HOURS = 12;
/** A battery at or below this needs changing soon (%). */
export const LOW_BATTERY_PCT = 10;
/** A failed irrigation run is reported this long (h, §10.2). */
export const RUN_ALERT_HOURS = 24;
/** After a run watered a dry bed, the water task waits this long (h): the soil and its sensor need time. */
export const IRRIGATION_SETTLE_HOURS = 2;
/** A run open this long is `too_long` (the server's TOO_LONG_S, §8); named in the alert. */
export const RUN_TOO_LONG_S = 4 * 3600;

const H = 3_600_000;

export interface SensorAlertInput {
  /** The polled list (all statuses; only accepted sensors with a local target count). */
  sensors: readonly SensorDto[];
  /** 24 h hourly series by sensor id (moisture, greenhouse air temperature, rain). */
  series: ReadonlyMap<string, SeriesDto>;
  gardens: readonly Garden[];
  plants: ReadonlyMap<string, Plant>;
  config: AlertConfig;
  /** Irrigation runs of the last days, newest first (GET /api/sensors/runs); absent: no runs known. */
  runs?: readonly IrrigationRunDto[];
}

/** Sensor alerts are on unless switched off (`undefined` on data from older builds). */
export const sensorAlertsOn = (config: Pick<AlertConfig, "sensorAlerts">): boolean => config.sensorAlerts !== false;

/** One point of a replay: an hour's minimum (`t` = bucket start, `d` = its length) or the current value (no `d`). */
interface Point {
  t: number;
  v: number;
  d?: number;
}

/** Accepted sensors whose assignment points at something this device has (§6.2). */
export function assignedSensors(sensors: readonly SensorDto[], gardens: readonly Garden[]): SensorDto[] {
  return sensors.filter((s) => s.status === "accepted" && s.assignment && assignmentTargetExists(gardens, s.assignment));
}

/** Ids whose 24 h hourly series the alerts and the sensor card need, sorted (one request, §9.4). */
export function alertSeriesIds(sensors: readonly SensorDto[], gardens: readonly Garden[]): string[] {
  const ids = assignedSensors(sensors, gardens)
    .filter((s) => (s.kind === "soil_moisture" && s.assignment!.bedId) || frostTarget(s, gardens) || isGardenRain(s))
    .map((s) => s.id);
  return [...new Set(ids)].sort();
}

const isAirTemperature = (s: SensorDto) => s.kind === "temperature" && s.medium !== "soil" && s.medium !== "water";
const isGardenRain = (s: SensorDto) => s.kind === "rain" && !s.assignment?.bedId && !s.assignment?.siteObjectId;

/** The protected bed or greenhouse a temperature sensor measures the air of, with its display name. */
function frostTarget(s: SensorDto, gardens: readonly Garden[]): { key: string; gardenId: string; bed?: Bed; object?: SiteObject } | null {
  const a = s.assignment;
  if (!a || !isAirTemperature(s)) return null;
  const garden = gardens.find((g) => g.id === a.gardenId);
  if (!garden) return null;
  if (a.bedId) {
    const bed = garden.beds.find((b) => b.id === a.bedId);
    return bed && PROTECTED_ENVIRONMENTS.includes(bed.environmentType) ? { key: bed.id, gardenId: garden.id, bed } : null;
  }
  if (a.siteObjectId) {
    const object = garden.site?.objects.find((o) => o.id === a.siteObjectId);
    return object?.kind === "greenhouse" ? { key: object.id, gardenId: garden.id, object } : null;
  }
  return null;
}

interface FrostTargetGroup {
  key: string;
  gardenId: string;
  bed?: Bed;
  object?: SiteObject;
  sensors: SensorDto[];
}

/** The air temperature sensors grouped by the protected bed or greenhouse they measure (frost rule and key values). */
function frostTargets(sensors: readonly SensorDto[], gardens: readonly Garden[]): FrostTargetGroup[] {
  const targets = new Map<string, FrostTargetGroup>();
  for (const s of sensors) {
    const target = frostTarget(s, gardens);
    if (!target) continue;
    const entry = targets.get(target.key) ?? { key: target.key, gardenId: target.gardenId, bed: target.bed, object: target.object, sensors: [] };
    entry.sensors.push(s);
    targets.set(target.key, entry);
  }
  return [...targets.values()];
}

/**
 * The hourly minima of the sensors since `fromMs` (each from its assignment
 * on: earlier readings were taken elsewhere), the lowest of them per hour,
 * in time order. Missing hours are simply absent: an interior gap.
 */
function hourlyMinima(sensors: readonly SensorDto[], series: ReadonlyMap<string, SeriesDto>, fromMs: number): Point[] {
  const byHour = new Map<number, number>();
  for (const s of sensors) {
    const sd = series.get(s.id);
    if (!sd || sd.resolution !== "hour") continue;
    const startMs = s.assignment ? Date.parse(s.assignment.assignedAt) : -Infinity;
    for (const p of sd.points) {
      const t = Date.parse(String(p[0]));
      // Gauge rows: [t, mean, min, max, coverage]; the minimum decides (the driest or coldest moment of the hour).
      const v = typeof p[2] === "number" ? p[2] : p[1];
      // A bucket counts when its hour reaches past `fromMs` (one straddling the start is in).
      if (!Number.isFinite(t) || typeof v !== "number" || t + H <= fromMs || t + H <= startMs) continue;
      const prev = byHour.get(t);
      if (prev === undefined || v < prev) byHour.set(t, v);
    }
  }
  return [...byHour].map(([t, v]) => ({ t, v, d: H })).sort((a, b) => a.t - b.t);
}

/** The lowest current value of the sensors that are not stale, with its time; null when none is fresh. */
function freshMinimum(sensors: readonly SensorDto[], nowMs: number): Point | null {
  let best: Point | null = null;
  for (const s of sensors) {
    if (!s.latest || isStale(s, nowMs)) continue;
    // The value still stands now (it is not stale): a span from its reading to `nowMs`, so an
    // on-change sensor's frost read 14 h ago and unchanged since counts in a 12 h window.
    const t = Date.parse(s.latest.at);
    const p = { t, v: s.latest.value, d: Math.max(0, nowMs - t) };
    if (!best || p.v < best.v) best = p;
  }
  return best;
}

/**
 * Stateless hysteresis (§10.2): replays the points in order; the state opens
 * when `opens(v)` and closes only when `closes(v)`. Returns the final state,
 * whether an episode was open at any moment at or after `windowStart`, and
 * the lowest point of those episodes: the value a person is told about, even
 * when it fell just before the window.
 *
 * An hourly bucket is a span: its own value counts for the window when any
 * part of the hour reaches into it (one straddling the start is in). A state
 * carried open from earlier lasted until the point's start `t`, so that
 * counts only when `t` is in the window; a bucket that closes the episode was
 * clear for its whole hour.
 */
export function replay(
  points: readonly Point[],
  opens: (v: number) => boolean,
  closes: (v: number) => boolean,
  windowStart = Infinity,
): { open: boolean; openInWindow: boolean; lowest: Point | null } {
  let open = false;
  let openInWindow = false;
  let lowest: Point | null = null;
  let episode: Point[] = [];
  let episodeInWindow = false;
  const finish = () => {
    if (episodeInWindow) {
      openInWindow = true;
      // On a tie the latest point wins: "measured at" names the most recent time it was that cold.
      for (const p of episode) if (!lowest || p.v <= lowest.v) lowest = p;
    }
    episode = [];
    episodeInWindow = false;
  };
  for (const p of points) {
    if (open && p.t >= windowStart) episodeInWindow = true;
    if (!open && opens(p.v)) {
      open = true;
      episode = [p];
    } else if (open && closes(p.v)) {
      open = false;
      finish();
      continue;
    } else if (open) episode.push(p);
    if (open && (p.d ? p.t + p.d > windowStart : p.t >= windowStart)) episodeInWindow = true;
  }
  if (open) finish();
  return { open, openInWindow, lowest };
}

function bedLabel(garden: Garden, bed: Bed, gardens: readonly Garden[]): string {
  return gardens.length > 1 ? `${garden.name} · ${bed.name}` : bed.name;
}

/** Moisture sensors per bed of the local gardens (only beds that have one). */
function moistureByBed(sensors: readonly SensorDto[], gardens: readonly Garden[]): Array<{ garden: Garden; bed: Bed; sensors: SensorDto[] }> {
  const out: Array<{ garden: Garden; bed: Bed; sensors: SensorDto[] }> = [];
  for (const garden of gardens) {
    for (const bed of garden.beds) {
      const here = sensors.filter((s) => s.kind === "soil_moisture" && s.assignment?.gardenId === garden.id && s.assignment.bedId === bed.id);
      if (here.length) out.push({ garden, bed, sensors: here });
    }
  }
  return out;
}

/**
 * `soil_dry` per bed: the driest moisture value below the bed's threshold.
 * The replay keeps its state across an interior gap (hours without data
 * followed by fresh values); a trailing gap (no fresh current value) closes
 * it, because there is nothing current to judge (§10.2).
 */
function dryAlerts(input: SensorAlertInput, sensors: readonly SensorDto[], nowMs: number): WeatherAlert[] {
  const alerts: WeatherAlert[] = [];
  for (const { garden, bed, sensors: group } of moistureByBed(sensors, input.gardens)) {
    const threshold = bedMoistureThreshold(bed, input.plants, group);
    if (threshold === undefined) continue;
    // Only sensors with a current value are judged: a stale one's dry past says nothing about the bed now.
    const fresh = group.filter((x) => x.latest && !isStale(x, nowMs));
    const current = freshMinimum(fresh, nowMs);
    if (!current) continue;
    const points = [...hourlyMinima(fresh, input.series, nowMs - ALERT_SERIES_HOURS * H), current];
    const { open } = replay(points, (v) => v < threshold, (v) => v >= threshold + DRY_CLEAR_POINTS);
    if (!open) continue;
    const name = bedLabel(garden, bed, input.gardens);
    const irrigation = bedIrrigation(input, sensors, garden.id, bed.id, nowMs);
    alerts.push({
      ...(irrigation ? { irrigation } : {}),
      id: `sensor-dry-${bed.id}`,
      type: "soil_dry",
      severity: current.v <= threshold - DRY_DANGER_POINTS ? "danger" : "warning",
      titleKey: "alerts.sensorDryTitle",
      // While its valve waters the bed (and the task waits), "Heute gießen." would contradict the irrigation line.
      descriptionKey: current.v >= threshold ? "alerts.sensorDryRecoveringDesc" : irrigation?.holdsTask ? "alerts.sensorDryWateredDesc" : "alerts.sensorDryDesc",
      titleParams: { bed: name },
      descriptionParams: { bed: name, moisture: current.v, dryBelow: threshold, clearAt: threshold + DRY_CLEAR_POINTS },
      target: { gardenId: garden.id, bedId: bed.id },
    });
  }
  return alerts;
}

/**
 * The irrigation of a dry bed (decided in PR 5): the newest run of a valve on
 * the bed that is running, watered today (local day), or ended less than
 * IRRIGATION_SETTLE_HOURS ago (also across midnight: a run at 23:30 still
 * holds the task at 00:15, shown as "Zuletzt bewässert" rather than "Heute").
 * The alert stays (it closes when the moisture recovers, §10.5); only the
 * water task waits while the run is on and IRRIGATION_SETTLE_HOURS after it.
 */
function bedIrrigation(input: SensorAlertInput, sensors: readonly SensorDto[], gardenId: string, bedId: string, nowMs: number): WeatherAlert["irrigation"] {
  const valves = new Set(sensors.filter((s) => s.kind === "valve" && s.assignment?.gardenId === gardenId && s.assignment.bedId === bedId).map((s) => s.id));
  if (!valves.size || !input.runs?.length) return undefined;
  const today = toISODate(new Date(nowMs));
  const settling = (ended: string) => nowMs - Date.parse(ended) < IRRIGATION_SETTLE_HOURS * H;
  const run = input.runs
    .filter((r) => valves.has(r.sensorId) && runWatered(r) && (!r.ended || toISODate(new Date(r.ended)) === today || settling(r.ended)))
    .sort((a, b) => Date.parse(b.started) - Date.parse(a.started))[0];
  if (!run) return undefined;
  const out: NonNullable<WeatherAlert["irrigation"]> = run.ended
    ? { state: toISODate(new Date(run.ended)) === today ? "done" : "earlier", started: run.started, ended: run.ended, holdsTask: settling(run.ended) }
    : { state: "running", started: run.started, holdsTask: true };
  if (run.liters !== undefined) out.liters = run.liters;
  return out;
}

/**
 * `greenhouse_frost_measured` per protected bed or greenhouse: the air there
 * at or below the frost threshold, reported while that episode (closed only
 * FROST_CLEAR_C above the threshold) was open within the last 12 h. The
 * text names the lowest value of that episode and when it was measured (the
 * hour it fell in, or the time of the current value).
 */
function frostAlerts(input: SensorAlertInput, sensors: readonly SensorDto[], nowMs: number): WeatherAlert[] {
  if (!input.config.greenhouseAlerts) return [];
  const threshold = input.config.frostThresholdC;
  const alerts: WeatherAlert[] = [];
  const windowStart = nowMs - FROST_WINDOW_HOURS * H;
  for (const target of frostTargets(sensors, input.gardens)) {
    const key = target.key;
    const current = freshMinimum(target.sensors, nowMs);
    const points = hourlyMinima(target.sensors, input.series, nowMs - ALERT_SERIES_HOURS * H);
    if (current) points.push(current);
    const { lowest } = replay(points, (v) => v <= threshold, (v) => v >= threshold + FROST_CLEAR_C, windowStart);
    if (!lowest) continue;
    const garden = input.gardens.find((g) => g.id === target.gardenId)!;
    const name = target.bed ? bedLabel(garden, target.bed, input.gardens) : target.object?.name ?? "";
    const severity: AlertSeverity = lowest.v <= 0 ? "danger" : "warning";
    alerts.push({
      id: `sensor-frost-${key}`,
      type: "greenhouse_frost_measured",
      severity,
      titleKey: "alerts.sensorFrostTitle",
      descriptionKey: "alerts.sensorFrostDesc",
      // An unnamed greenhouse on the map: the UI names its kind.
      titleParams: { name, ...(name ? {} : { siteKind: "greenhouse" }) },
      descriptionParams: { name, measured: lowest.v, measuredAt: new Date(lowest.t).toISOString(), threshold, ...(name ? {} : { siteKind: "greenhouse" }) },
      target: target.bed ? { gardenId: target.gardenId, bedId: target.bed.id } : { gardenId: target.gardenId, siteObjectId: key },
    });
  }
  return alerts;
}

/** The place of an assigned sensor (resolveSensorPlace; assignedSensors keeps only places on this device). */
function placeOf(s: SensorDto, gardens: readonly Garden[]): { place: string; siteKind?: string } {
  const p = resolveSensorPlace(s.assignment, gardens);
  if (!p) return { place: "" };
  return p.siteKind ? { place: p.label, siteKind: p.siteKind } : { place: p.label };
}

/**
 * `sensor_silent` per assigned sensor: the server's verdict (§10.2), or a
 * battery at LOW_BATTERY_PCT or below as the same alert with a battery text.
 */
function silentAlerts(input: SensorAlertInput, sensors: readonly SensorDto[]): WeatherAlert[] {
  const alerts: WeatherAlert[] = [];
  for (const s of sensors) {
    const lowBattery = s.battery !== undefined && s.battery.value <= LOW_BATTERY_PCT;
    if (!s.silent && !lowBattery) continue;
    const { place, siteKind } = placeOf(s, input.gardens);
    const lastSeen = s.lastSeenAt ?? (s.latest?.retained ? undefined : s.latest?.at);
    const params: Record<string, string | number> = { name: s.name, place, ...(siteKind ? { siteKind } : {}) };
    alerts.push(s.silent
      ? {
        id: `sensor-silent-${s.id}`,
        type: "sensor_silent",
        severity: "info",
        titleKey: "alerts.sensorSilentTitle",
        descriptionKey: lastSeen ? "alerts.sensorSilentDesc" : "alerts.sensorSilentDescNever",
        titleParams: { name: s.name },
        descriptionParams: lastSeen ? { ...params, lastSeen } : params,
        target: { ...s.assignment!, sensorId: s.id },
      }
      : {
        id: `sensor-silent-${s.id}`,
        type: "sensor_silent",
        severity: "info",
        titleKey: "alerts.sensorBatteryTitle",
        descriptionKey: "alerts.sensorBatteryDesc",
        titleParams: { name: s.name },
        descriptionParams: { ...params, battery: s.battery!.value },
        target: { ...s.assignment!, sensorId: s.id },
      });
  }
  return alerts;
}

/**
 * Irrigation runs of the assigned valves (§10.2): `irrigation_failed` (danger)
 * for every run with `no_flow`, `too_long` or `offline` in the last 24 h
 * (`sensor-run-<sensorId>-<started>`), and `irrigation_done` (info) for the
 * last `ok` run of today per valve (`sensor-run-<sensorId>-<day>`).
 */
function runAlerts(input: SensorAlertInput, sensors: readonly SensorDto[], nowMs: number): WeatherAlert[] {
  if (!input.runs?.length) return [];
  const alerts: WeatherAlert[] = [];
  const today = toISODate(new Date(nowMs));
  const since = nowMs - RUN_ALERT_HOURS * H;
  for (const v of sensors) {
    if (v.kind !== "valve") continue;
    const mine = input.runs.filter((r) => r.sensorId === v.id);
    if (!mine.length) continue;
    const { place, siteKind } = placeOf(v, input.gardens);
    const base: Record<string, string | number> = { name: v.name, place, ...(siteKind ? { siteKind } : {}) };
    const target = { ...v.assignment!, sensorId: v.id };
    for (const r of mine) {
      if (!isFailedRun(r) || (r.ended ? Date.parse(r.ended) : nowMs) < since) continue;
      const params: Record<string, string | number> = { ...base, started: r.started, durationS: runSeconds(r, nowMs), limitS: RUN_TOO_LONG_S };
      if (r.ended) params.ended = r.ended;
      if (r.liters !== undefined) params.liters = r.liters;
      const descriptionKey = r.outcome === "no_flow" ? "alerts.irrigationNoFlowDesc"
        : r.outcome === "offline" ? "alerts.irrigationOfflineDesc"
          : r.ended ? "alerts.irrigationTooLongEndedDesc" : "alerts.irrigationTooLongDesc";
      alerts.push({
        id: `sensor-run-${v.id}-${r.started}`,
        type: "irrigation_failed",
        severity: "danger",
        titleKey: "alerts.irrigationFailedTitle",
        descriptionKey,
        titleParams: { place, ...(siteKind ? { siteKind } : {}) },
        descriptionParams: params,
        target,
      });
    }
    const done = mine
      .filter((r) => r.outcome === "ok" && r.ended && toISODate(new Date(r.ended)) === today)
      .sort((a, b) => Date.parse(b.ended!) - Date.parse(a.ended!))[0];
    if (done) {
      const params: Record<string, string | number> = { ...base, started: done.started, ended: done.ended!, durationS: runSeconds(done, nowMs) };
      if (done.liters !== undefined) params.liters = done.liters;
      alerts.push({
        id: `sensor-run-${v.id}-${today}`,
        type: "irrigation_done",
        severity: "info",
        titleKey: "alerts.irrigationDoneTitle",
        descriptionKey: done.liters !== undefined ? "alerts.irrigationDoneDesc" : "alerts.irrigationDoneDescNoLiters",
        titleParams: { place, ...(siteKind ? { siteKind } : {}) },
        descriptionParams: params,
        target,
      });
    }
  }
  return alerts;
}

/** Every sensor alert as of `nowMs` (the list's fetch time keeps rendering pure). Off with `alerts.sensorAlerts: false`. */
export function getSensorAlerts(input: SensorAlertInput, nowMs: number): WeatherAlert[] {
  if (!sensorAlertsOn(input.config)) return [];
  const sensors = assignedSensors(input.sensors, input.gardens);
  if (!sensors.length) return [];
  return [...dryAlerts(input, sensors, nowMs), ...frostAlerts(input, sensors, nowMs), ...runAlerts(input, sensors, nowMs), ...silentAlerts(input, sensors)];
}

// ---- the sensor card's facts (§10.7) ----------------------------------------

/** A bed whose moisture cannot be judged: no sensor has a current value. */
export interface MoistureGap {
  gardenId: string;
  bedId: string;
  bed: string;
  /** Whole hours since the newest value; absent when there never was one. */
  hours?: number;
}

/**
 * Beds with moisture sensors but no fresh value: "Bed 2: no data for 26 h"
 * on Heute (info, not an alert), so the time between a dry alert closed by
 * the trailing gap and the sensor's silent verdict is never quiet. Left out
 * when every one of the bed's sensors already has its silent alert.
 */
export function getMoistureGaps(input: Omit<SensorAlertInput, "series">, nowMs: number): MoistureGap[] {
  const sensors = assignedSensors(input.sensors, input.gardens);
  const out: MoistureGap[] = [];
  for (const { garden, bed, sensors: group } of moistureByBed(sensors, input.gardens)) {
    if (freshMinimum(group, nowMs)) continue;
    if (sensorAlertsOn(input.config) && group.every((s) => s.silent)) continue;
    const newest = Math.max(...group.map((s) => (s.latest && !s.latest.retained ? Date.parse(s.latest.at) : -Infinity)));
    out.push({
      gardenId: garden.id,
      bedId: bed.id,
      bed: bedLabel(garden, bed, input.gardens),
      ...(Number.isFinite(newest) ? { hours: Math.max(0, Math.floor((nowMs - newest) / H)) } : {}),
    });
  }
  return out;
}

export interface GreenhouseFacts {
  /** Bed or site object id. */
  key: string;
  gardenId: string;
  bedId?: string;
  /** "" for an unnamed greenhouse on the map (the UI names its kind). */
  name: string;
  /** The lowest current air temperature, when fresh. */
  now?: { value: number; at: string };
  /** The lowest hourly minimum of the last 12 h (with the current value). */
  min12h?: number;
}

export interface GardenSensorFacts {
  gardenId: string;
  garden: string;
  /** The bed with the lowest fresh moisture value. */
  driest?: { bedId: string; bed: string; value: number; at: string; dryBelow?: number };
  greenhouses: GreenhouseFacts[];
  /** Rain since local midnight from a whole-garden rain sensor (the highest of several), mm. */
  rainToday?: number;
  /** Rain of the last 24 hourly buckets from the same sensors (the watering advice, PR 6), mm. */
  rain24h?: number;
}

/** The key values per garden below the alerts on Heute (§10.7): driest bed, greenhouse now / 12 h minimum, rain today. */
export function getSensorFacts(input: SensorAlertInput, nowMs: number): GardenSensorFacts[] {
  const sensors = assignedSensors(input.sensors, input.gardens);
  const facts: GardenSensorFacts[] = [];
  for (const garden of input.gardens) {
    const mine = sensors.filter((s) => s.assignment!.gardenId === garden.id);
    if (!mine.length) continue;
    const entry: GardenSensorFacts = { gardenId: garden.id, garden: garden.name, greenhouses: [] };

    for (const { bed, sensors: group } of moistureByBed(mine, [garden])) {
      const current = freshMinimum(group, nowMs);
      if (!current || (entry.driest && entry.driest.value <= current.v)) continue;
      entry.driest = { bedId: bed.id, bed: bedLabel(garden, bed, input.gardens), value: current.v, at: new Date(current.t).toISOString(), dryBelow: bedMoistureThreshold(bed, input.plants, group) };
    }

    for (const t of frostTargets(mine, input.gardens)) {
      const key = t.key;
      const current = freshMinimum(t.sensors, nowMs);
      const points = hourlyMinima(t.sensors, input.series, nowMs - FROST_WINDOW_HOURS * H);
      if (current) points.push(current);
      entry.greenhouses.push({
        key,
        gardenId: garden.id,
        ...(t.bed ? { bedId: t.bed.id } : {}),
        name: t.bed ? bedLabel(garden, t.bed, input.gardens) : t.object?.name ?? "",
        ...(current ? { now: { value: current.v, at: new Date(current.t).toISOString() } } : {}),
        ...(points.length ? { min12h: Math.min(...points.map((p) => p.v)) } : {}),
      });
    }

    // The garden's local midnight (one helper for every "today": lib/sensorSeries).
    const midnight = localMidnight(nowMs, gardenTimeZone());
    for (const s of mine.filter(isGardenRain)) {
      const sd = input.series.get(s.id);
      if (!sd) continue;
      const startMs = Date.parse(s.assignment!.assignedAt);
      let sum = 0;
      let day = 0;
      for (const p of sd.points) {
        const t = Date.parse(String(p[0]));
        if (t + H <= startMs || typeof p[1] !== "number") continue;
        if (t >= midnight) sum += p[1];
        // Exactly the 24 latest hourly buckets, the current one included.
        if (t >= Math.floor(nowMs / H) * H - (ALERT_SERIES_HOURS - 1) * H) day += p[1];
      }
      entry.rainToday = Math.max(entry.rainToday ?? 0, Math.round(sum * 10) / 10);
      entry.rain24h = Math.max(entry.rain24h ?? 0, Math.round(day * 10) / 10);
    }
    facts.push(entry);
  }
  return facts;
}

// ---- forecast and measurement together (§10.3) -------------------------------

const SEVERITY_ORDER: Record<AlertSeverity, number> = { info: 0, warning: 1, danger: 2 };

/**
 * Folds a measured greenhouse frost into the forecast's cold warning of the
 * same bed (`gh-cold-<bedId>`): one card with the forecast's text, a
 * "Measured: …" line (`descriptionParams.measured`, `measuredAt`) and the
 * higher severity; the measured alert's id joins `mergedIds`. Without a
 * forecast warning for that bed the measured alert stays among the sensor
 * alerts; forecast warnings exist only while the forecast is loaded, so in
 * every other weather state it stays in the sensor card. Never drops the
 * forecast.
 */
export function mergeMeasuredFrost(
  weather: readonly WeatherAlert[],
  sensor: readonly WeatherAlert[],
): { weather: WeatherAlert[]; sensor: WeatherAlert[] } {
  const measured = new Map<string, WeatherAlert>();
  for (const a of sensor) if (a.type === "greenhouse_frost_measured" && a.target?.bedId) measured.set(`gh-cold-${a.target.bedId}`, a);
  const merged = new Set<string>();
  const out = weather.map((w) => {
    const m = w.type === "greenhouse_cold" ? measured.get(w.id) : undefined;
    if (!m) return w;
    merged.add(m.id);
    return {
      ...w,
      severity: SEVERITY_ORDER[m.severity] > SEVERITY_ORDER[w.severity] ? m.severity : w.severity,
      descriptionParams: { ...w.descriptionParams, measured: m.descriptionParams!.measured, measuredAt: m.descriptionParams!.measuredAt },
      mergedIds: [...(w.mergedIds ?? []), m.id],
    };
  });
  return { weather: out, sensor: sensor.filter((a) => !merged.has(a.id)) };
}
