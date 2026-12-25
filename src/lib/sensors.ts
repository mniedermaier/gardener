import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { backendFetch, isBackendAuthBlocked, subscribeBackendAuth } from "./backendFetch";
import { normalizeServerUrl, subscribeSyncToken } from "./syncToken";
import type { AssignmentDto, AssignmentRequest, IrrigationRunDto, Resolution, RunsDto, SensorDto, SensorKind, SensorListDto, SensorMedium, SensorValueMode, SeriesDto, TopicRequest } from "@/types/sensor";
import type { Bed, Garden } from "@/types/garden";
import type { Plant, WaterNeed } from "@/types/plant";
import { chartWindow, type ChartRange } from "./sensorSeries";

/**
 * The sensor API client (docs/design/iot.md §9.1, §9.4): requests through
 * backendFetch only (the token for exactly the configured URL, a 401 pauses
 * everything until the token changes), a small cache store per backend URL,
 * and reference-counted polling every 60 s while the document is visible.
 * Nothing here runs without a configured backend URL, and the same-origin
 * probe is never used: the Pages build and the store apps without a backend
 * send no sensor request.
 */

export const SENSOR_POLL_MS = 60_000;
/** Longest sensor name (the backend's IOT_LIMITS.nameChars; parity test). */
export const SENSOR_NAME_MAX = 100;
/** Longest MQTT topic in bytes and JSON path (IOT_LIMITS.topicBytes / pathChars; parity test). */
export const SENSOR_TOPIC_MAX = 256;
export const SENSOR_PATH_MAX = 128;
/** After a network error the last data stays and the next try waits this long. */
export const SENSOR_ERROR_BACKOFF_MS = 5 * 60_000;

export type SensorCacheStatus = "idle" | "ok" | "absent" | "error" | "blocked";

export interface SensorCacheEntry {
  status: SensorCacheStatus;
  /** The last list the server answered (kept through errors: "as of 12:04"). */
  data: SensorListDto | null;
  /** When `data` was fetched (ms). */
  fetchedAt: number;
}

export class SensorApiError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

const IDLE: SensorCacheEntry = { status: "idle", data: null, fetchedAt: 0 };
const entries = new Map<string, SensorCacheEntry>();
/** Backends that answered 404 (older than the sensor API): not asked again this session. */
const absent = new Set<string>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const l of listeners) l();
};

const keyOf = (url: string) => normalizeServerUrl(url);

function setEntry(url: string, next: SensorCacheEntry) {
  entries.set(keyOf(url), next);
  notify();
}

export function getSensorEntry(url: string | null): SensorCacheEntry {
  if (!url) return IDLE;
  return entries.get(keyOf(url)) ?? IDLE;
}

/**
 * True only when a backend URL is set, its token is not refused, and the
 * last GET /api/sensors answered 200 with at least one source or sensor.
 */
export function isSensorsAvailable(url: string | null): boolean {
  if (!url || isBackendAuthBlocked(url)) return false;
  const data = getSensorEntry(url).data;
  return !!data && (data.sources.length > 0 || data.sensors.length > 0);
}

async function errorOf(res: Response): Promise<SensorApiError> {
  let code = "http";
  let message = `HTTP ${res.status}`;
  try {
    const body = (await res.json()) as { error?: unknown; code?: unknown };
    if (typeof body.code === "string") code = body.code;
    if (typeof body.error === "string") message = body.error;
  } catch {
    // not JSON
  }
  return new SensorApiError(res.status, code, message);
}

/**
 * The last list body per backend (structural sharing in fetchSensors).
 * Forgotten on every local change to the list: the next answer is then taken
 * as new, even when it equals the body from before the change.
 */
const lastBody = new Map<string, string>();

/** GET /api/sensors once and update the cache. Never throws. */
export async function fetchSensors(url: string, opts: { discover?: boolean } = {}): Promise<SensorCacheEntry> {
  const prev = getSensorEntry(url);
  if (absent.has(keyOf(url))) return prev;
  if (isBackendAuthBlocked(url)) {
    setEntry(url, { ...prev, status: "blocked" });
    return getSensorEntry(url);
  }
  try {
    // All statuses: Settings lists the ignored ones too (collapsed); one cache serves every consumer.
    const res = await backendFetch(url, `/api/sensors?status=pending,accepted,ignored${opts.discover ? "&discover=1" : ""}`, { cache: "no-store" });
    if (res.status === 404) {
      absent.add(keyOf(url));
      setEntry(url, { status: "absent", data: null, fetchedAt: Date.now() });
    } else if (res.status === 401) {
      setEntry(url, { ...prev, status: "blocked" });
    } else if (!res.ok) {
      setEntry(url, { ...prev, status: "error" });
    } else {
      const text = await res.text();
      // Structural sharing: an answer equal to the last one keeps the same object, so everything
      // memoised on the list (badges, charts, alerts) stays put; only `fetchedAt` (the ages) moves.
      const same = prev.status === "ok" && prev.data !== null && lastBody.get(keyOf(url)) === text;
      const data = same ? prev.data! : (JSON.parse(text) as SensorListDto);
      if (!data || !Array.isArray(data.sensors) || !Array.isArray(data.sources)) throw new Error("bad body");
      lastBody.set(keyOf(url), text);
      setEntry(url, { status: "ok", data, fetchedAt: Date.now() });
    }
  } catch {
    setEntry(url, { ...prev, status: "error" });
  }
  return getSensorEntry(url);
}

export interface ReadingsQuery {
  ids: string[];
  from?: string;
  to?: string;
  resolution?: Resolution | "auto";
  tz?: string;
}

/** GET /api/sensors/readings: several sensors in one request. */
export async function fetchReadings(url: string, q: ReadingsQuery): Promise<SeriesDto[]> {
  const params = new URLSearchParams({ ids: q.ids.join(",") });
  if (q.from) params.set("from", q.from);
  if (q.to) params.set("to", q.to);
  params.set("resolution", q.resolution ?? "auto");
  params.set("tz", q.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC");
  const res = await backendFetch(url, `/api/sensors/readings?${params}`, { cache: "no-store" });
  if (!res.ok) throw await errorOf(res);
  return ((await res.json()) as { series: SeriesDto[] }).series;
}

export interface SensorPatch {
  status?: "accepted" | "ignored";
  kind?: SensorKind;
  medium?: SensorMedium | null;
  unit?: string;
  valueMode?: SensorValueMode;
  name?: string;
  /** MQTT discovery: a JSON path instead of an unsupported value template. */
  valuePath?: string;
}

function replaceSensor(url: string, dto: SensorDto) {
  const entry = getSensorEntry(url);
  if (!entry.data) return;
  const others = entry.data.sensors.filter((s) => s.id !== dto.id);
  const wasAccepted = entry.data.sensors.find((s) => s.id === dto.id)?.status === "accepted";
  const accepted = entry.data.limits.accepted + (dto.status === "accepted" ? 1 : 0) - (wasAccepted ? 1 : 0);
  lastBody.delete(keyOf(url));
  setEntry(url, { ...entry, data: { ...entry.data, sensors: [...others, dto], limits: { ...entry.data.limits, accepted } } });
}

/** PATCH /api/sensors/:id; the cached list shows the answer at once. Throws SensorApiError. */
export async function patchSensor(url: string, id: string, body: SensorPatch): Promise<SensorDto> {
  const res = await backendFetch(url, `/api/sensors/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await errorOf(res);
  const dto = (await res.json()) as SensorDto;
  replaceSensor(url, dto);
  return dto;
}

/**
 * Whether an MQTT topic is inside the server's MQTT_TOPICS filters (the MQTT
 * matching rules, as the server checks them); the dialog's early hint only.
 */
export function topicAllowed(filters: readonly string[], topic: string): boolean {
  const t = topic.split("/");
  return filters.some((filter) => {
    const f = filter.split("/");
    if (topic.startsWith("$") && (f[0] === "+" || f[0] === "#")) return false;
    for (let i = 0; i < f.length; i++) {
      if (f[i] === "#") return true;
      if (i >= t.length || (f[i] !== "+" && f[i] !== t[i])) return false;
    }
    return f.length === t.length;
  });
}

/** POST /api/sensors: a manual MQTT topic, created in use; the cached list shows it at once. Throws SensorApiError. */
export async function createTopicSensor(url: string, body: TopicRequest): Promise<SensorDto> {
  const res = await backendFetch(url, "/api/sensors", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await errorOf(res);
  const dto = (await res.json()) as SensorDto;
  replaceSensor(url, dto);
  return dto;
}

/** DELETE /api/sensors/:id: a manual topic is deleted with its readings. Throws SensorApiError. */
export async function deleteSensor(url: string, id: string): Promise<void> {
  const res = await backendFetch(url, `/api/sensors/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok) throw await errorOf(res);
  const entry = getSensorEntry(url);
  if (!entry.data) return;
  const gone = entry.data.sensors.find((s) => s.id === id);
  const sensors = entry.data.sensors.filter((s) => s.id !== id);
  const accepted = entry.data.limits.accepted - (gone?.status === "accepted" ? 1 : 0);
  lastBody.delete(keyOf(url));
  setEntry(url, { ...entry, data: { ...entry.data, sensors, limits: { ...entry.data.limits, accepted } } });
}

/** POST /api/sensors/purge: deletes readings on the server at once. Throws SensorApiError. */
export async function purgeReadings(url: string, target: { ids: string[] } | { all: true }): Promise<number> {
  const res = await backendFetch(url, "/api/sensors/purge", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(target),
  });
  if (!res.ok) throw await errorOf(res);
  return ((await res.json()) as { deletedReadings: number }).deletedReadings;
}

export type AssignmentInput = AssignmentRequest;

function setAssignment(url: string, id: string, assignment: AssignmentDto | undefined) {
  const entry = getSensorEntry(url);
  const sensor = entry.data?.sensors.find((s) => s.id === id);
  if (!entry.data || !sensor) return;
  const next: SensorDto = { ...sensor };
  if (assignment) next.assignment = assignment;
  else delete next.assignment;
  lastBody.delete(keyOf(url));
  setEntry(url, { ...entry, data: { ...entry.data, sensors: entry.data.sensors.map((s) => (s.id === id ? next : s)) } });
}

/** Whether `input` names the place the sensor already has (then only the dry threshold can change; the server keeps assigned_at). */
export function sameTarget(a: AssignmentDto | undefined, input: AssignmentInput): boolean {
  return !!a && a.gardenId === input.gardenId && (a.bedId ?? null) === (input.bedId ?? null) && (a.siteObjectId ?? null) === (input.siteObjectId ?? null);
}

/**
 * The request that moves a sensor to `input`, keeping its own dry threshold:
 * a PUT replaces the whole assignment, so every caller that only changes the
 * place goes through here (Settings and the bed panel alike).
 */
export function moveInput(sensor: Pick<SensorDto, "assignment">, input: AssignmentInput): AssignmentInput {
  const dry = sensor.assignment?.dryBelowPct;
  return dry !== undefined ? { ...input, dryBelowPct: dry } : input;
}

/**
 * PUT /api/sensors/:id/assignment: replaces the sensor's one assignment. A
 * target the server has not seen yet (a bed created a moment ago) comes back
 * `orphaned` and is cleared by the next sync; the app shows it at once
 * because the target exists locally. Throws SensorApiError.
 */
export async function assignSensor(url: string, id: string, body: AssignmentInput): Promise<AssignmentDto> {
  const res = await backendFetch(url, `/api/sensors/${encodeURIComponent(id)}/assignment`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await errorOf(res);
  const dto = (await res.json()) as AssignmentDto;
  setAssignment(url, id, dto);
  return dto;
}

/** DELETE /api/sensors/:id/assignment. Throws SensorApiError. */
export async function unassignSensor(url: string, id: string): Promise<void> {
  const res = await backendFetch(url, `/api/sensors/${encodeURIComponent(id)}/assignment`, { method: "DELETE" });
  if (!res.ok) throw await errorOf(res);
  setAssignment(url, id, undefined);
}

// ---- series cache ------------------------------------------------------------

/** A series answer is reused this long (§9.4). */
export const SERIES_TTL_MS = 5 * 60_000;

export interface SeriesEntry {
  status: "idle" | "ok" | "error";
  series: SeriesDto[] | null;
  /** Start of the first hourly slot (ms, a full hour). */
  fromMs: number;
  fetchedAt: number;
}

const SERIES_IDLE: SeriesEntry = { status: "idle", series: null, fromMs: 0, fetchedAt: 0 };
const seriesEntries = new Map<string, SeriesEntry>();
const seriesInFlight = new Set<string>();
/** Components showing each series key: only unused entries are evicted. */
const seriesUsers = new Map<string, number>();
const seriesKey = (url: string, ids: readonly string[], days: number) => `${keyOf(url)}|${[...ids].sort().join(",")}|${days}`;

export function getSeriesEntry(url: string | null, ids: readonly string[], days: number): SeriesEntry {
  if (!url || !ids.length) return SERIES_IDLE;
  return seriesEntries.get(seriesKey(url, ids, days)) ?? SERIES_IDLE;
}

/**
 * Drops series past their TTL that no component shows any more (another bed,
 * a closed panel), so browsing many beds does not keep every week of hours.
 * Runs on each write; an entry in use stays until its own refresh.
 */
function evictSeries(nowMs: number): void {
  for (const [key, entry] of seriesEntries) {
    if (nowMs - entry.fetchedAt >= SERIES_TTL_MS && !seriesUsers.get(key)) seriesEntries.delete(key);
  }
  for (const [key, entry] of chartEntries) {
    if (nowMs - entry.fetchedAt >= SERIES_TTL_MS && !seriesUsers.get(key)) chartEntries.delete(key);
  }
}

/** Marks a series key as shown while the calling component is mounted. */
function useSeriesKey(key: string | null): void {
  useEffect(() => {
    if (!key) return;
    seriesUsers.set(key, (seriesUsers.get(key) ?? 0) + 1);
    return () => {
      const n = (seriesUsers.get(key) ?? 1) - 1;
      if (n > 0) seriesUsers.set(key, n);
      else seriesUsers.delete(key);
    };
  }, [key]);
}

/** Number of cached series entries (tests). */
export function seriesCacheSize(): number {
  return seriesEntries.size;
}

/**
 * The hourly series of the last `days` days for several sensors in one
 * request, cached per (ids, days) for SERIES_TTL_MS. Asks only while the page
 * is visible and the backend neither refused the token nor lacks the API.
 */
export async function loadSeries(url: string, ids: readonly string[], days: number, nowMs = Date.now()): Promise<SeriesEntry> {
  const key = seriesKey(url, ids, days);
  const prev = seriesEntries.get(key) ?? SERIES_IDLE;
  if (!ids.length || seriesInFlight.has(key) || nowMs - prev.fetchedAt < SERIES_TTL_MS) return prev;
  if (!visible() || absent.has(keyOf(url)) || isBackendAuthBlocked(url)) return prev;
  const fromMs = Math.floor(nowMs / 3_600_000) * 3_600_000 - (days * 24 - 1) * 3_600_000;
  seriesInFlight.add(key);
  try {
    const series = await fetchReadings(url, { ids: [...ids].sort(), from: new Date(fromMs).toISOString(), to: new Date(nowMs).toISOString(), resolution: "hour" });
    seriesEntries.set(key, { status: "ok", series, fromMs, fetchedAt: nowMs });
  } catch {
    // Keep the last series; try again after the TTL.
    seriesEntries.set(key, { ...prev, status: "error", fetchedAt: nowMs });
  } finally {
    seriesInFlight.delete(key);
  }
  evictSeries(nowMs);
  notify();
  return seriesEntries.get(key)!;
}

/**
 * The hourly series of `ids` over `days` days, loaded on mount and refreshed
 * (at most every 5 minutes) whenever the polled sensor list updates, so it
 * never asks while the page is hidden.
 */
export function useSensorSeries(url: string | null, ids: readonly string[], days: number): SeriesEntry {
  const idKey = [...ids].sort().join(",");
  const listFetchedAt = useSyncExternalStore(subscribeSensors, () => getSensorEntry(url).fetchedAt, () => getSensorEntry(url).fetchedAt);
  useSeriesKey(url && idKey ? seriesKey(url, idKey.split(","), days) : null);
  useEffect(() => {
    // Not before the list answered (it decides whether the backend has sensors at all); then again with every list update.
    if (!url || !idKey || !listFetchedAt) return;
    void loadSeries(url, idKey.split(","), days);
  }, [url, idKey, days, listFetchedAt]);
  return useSyncExternalStore(subscribeSensors, () => getSeriesEntry(url, idKey ? idKey.split(",") : [], days), () => getSeriesEntry(url, idKey ? idKey.split(",") : [], days));
}

// ---- the detail chart (docs/design/iot.md §9.3, PR 6) ------------------------------

export interface ChartEntry {
  status: "idle" | "ok" | "error";
  /** The sensor's series for the range (resolution chosen by the server: `auto`). */
  series: SeriesDto | null;
  /** The window it was asked for (ms). */
  fromMs: number;
  toMs: number;
  /** The last request (answered or failed): the TTL counts from here. */
  fetchedAt: number;
  /** When `series` was answered ("as of 12:04" after a failed refresh). */
  answeredAt: number;
}

const CHART_IDLE: ChartEntry = { status: "idle", series: null, fromMs: 0, toMs: 0, fetchedAt: 0, answeredAt: 0 };
const chartEntries = new Map<string, ChartEntry>();
const chartInFlight = new Set<string>();
const chartKey = (url: string, id: string, range: ChartRange) => `chart|${keyOf(url)}|${id}|${range}`;

export function getChartEntry(url: string | null, id: string | null, range: ChartRange): ChartEntry {
  if (!url || !id) return CHART_IDLE;
  return chartEntries.get(chartKey(url, id, range)) ?? CHART_IDLE;
}

/**
 * The resolution a chart asks for: `auto`, except counters and amounts over
 * 24 h. There `auto` picks raw rows, which for a counter are its running
 * total ("3,620.4 mm"); hourly sums are what a bar per hour means.
 */
export function chartResolution(valueMode: SensorDto["valueMode"], range: ChartRange): Resolution | "auto" {
  return valueMode !== "gauge" && range === "24h" ? "hour" : "auto";
}

/**
 * One sensor over one range (24 h, 7 d, 30 d, 1 y) in the garden's zone
 * (chartResolution), cached per (sensor, range) for SERIES_TTL_MS like the
 * bed's trend. `force` (the retry button) asks again at once.
 */
export async function loadChart(url: string, id: string, range: ChartRange, tz: string, nowMs = Date.now(), force = false, valueMode: SensorDto["valueMode"] = "gauge"): Promise<ChartEntry> {
  const key = chartKey(url, id, range);
  const prev = chartEntries.get(key) ?? CHART_IDLE;
  if (chartInFlight.has(key) || (!force && nowMs - prev.fetchedAt < SERIES_TTL_MS)) return prev;
  if (!visible() || absent.has(keyOf(url)) || isBackendAuthBlocked(url)) return prev;
  const w = chartWindow(range, nowMs, tz);
  chartInFlight.add(key);
  try {
    const series = await fetchReadings(url, { ids: [id], from: new Date(w.fromMs).toISOString(), to: new Date(w.toMs).toISOString(), resolution: chartResolution(valueMode, range), tz });
    chartEntries.set(key, { status: "ok", series: series.find((s) => s.id === id) ?? null, fromMs: w.fromMs, toMs: w.toMs, fetchedAt: nowMs, answeredAt: nowMs });
  } catch {
    // Keep the last answer (shown as of then); the retry button or the next poll after the TTL asks again.
    chartEntries.set(key, { ...prev, status: "error", fetchedAt: nowMs });
  } finally {
    chartInFlight.delete(key);
  }
  evictSeries(nowMs);
  notify();
  return chartEntries.get(key)!;
}

/**
 * The detail chart's data for one sensor and range: loaded on mount and when
 * the range changes, refreshed (at most every 5 minutes) with the polled list,
 * never while the page is hidden. A poll that brings nothing new keeps the
 * same entry object, so the chart does not re-render.
 */
export function useSensorChart(url: string | null, id: string | null, range: ChartRange, tz: string, valueMode: SensorDto["valueMode"] = "gauge"): ChartEntry & { retry: () => void } {
  const listFetchedAt = useSyncExternalStore(subscribeSensors, () => getSensorEntry(url).fetchedAt, () => getSensorEntry(url).fetchedAt);
  useSeriesKey(url && id ? chartKey(url, id, range) : null);
  useEffect(() => {
    if (!url || !id || !listFetchedAt) return;
    void loadChart(url, id, range, tz, Date.now(), false, valueMode);
  }, [url, id, range, tz, listFetchedAt, valueMode]);
  const entry = useSyncExternalStore(subscribeSensors, () => getChartEntry(url, id, range), () => getChartEntry(url, id, range));
  const retry = useCallback(() => {
    if (url && id) void loadChart(url, id, range, tz, Date.now(), true, valueMode);
  }, [url, id, range, tz, valueMode]);
  return useMemo(() => ({ ...entry, retry }), [entry, retry]);
}

// ---- irrigation runs (docs/design/iot.md §8) -----------------------------------

/** The days of runs the app asks for: what the water page shows; the alerts read the last 24 h of them. */
export const RUNS_DAYS = 14;
/** While a valve is open the runs are asked again with every list poll, but not more often than this. */
const RUNS_MIN_INTERVAL_MS = 30_000;

export interface RunsEntry {
  status: "idle" | "ok" | "error";
  runs: IrrigationRunDto[] | null;
  fetchedAt: number;
  /** The valve states the answer was asked for (valveSignature). */
  signature: string;
}

const RUNS_IDLE: RunsEntry = { status: "idle", runs: null, fetchedAt: 0, signature: "" };
const runsEntries = new Map<string, RunsEntry>();
const runsInFlight = new Set<string>();

/** GET /api/sensors/runs: the runs overlapping the range, newest first. Throws SensorApiError. */
export async function fetchRuns(url: string, q: { from?: string; to?: string; gardenId?: string } = {}): Promise<IrrigationRunDto[]> {
  const params = new URLSearchParams();
  if (q.from) params.set("from", q.from);
  if (q.to) params.set("to", q.to);
  if (q.gardenId) params.set("gardenId", q.gardenId);
  const qs = params.toString();
  const res = await backendFetch(url, `/api/sensors/runs${qs ? `?${qs}` : ""}`, { cache: "no-store" });
  if (!res.ok) throw await errorOf(res);
  const body = (await res.json()) as RunsDto;
  if (!body || !Array.isArray(body.runs)) throw new SensorApiError(res.status, "http", "bad body");
  return body.runs;
}

export function getRunsEntry(url: string | null): RunsEntry {
  if (!url) return RUNS_IDLE;
  return runsEntries.get(keyOf(url)) ?? RUNS_IDLE;
}

/** The valves in use. */
export const valvesOf = (sensors: readonly SensorDto[]): SensorDto[] => sensors.filter((s) => s.status === "accepted" && s.kind === "valve");

/**
 * What makes the cached runs outdated: a valve that opened, closed or went
 * away changes this, so the runs are asked again with the next list poll.
 */
export function valveSignature(sensors: readonly SensorDto[]): string {
  return valvesOf(sensors).map((v) => `${v.id}:${v.latest?.value ?? "-"}:${v.latest?.at ?? "-"}:${v.available === false ? 0 : 1}`).sort().join("|");
}

/** Whether a valve in use is open now (a live value; a retained one says nothing about now). */
export const anyValveOpen = (sensors: readonly SensorDto[]): boolean => valvesOf(sensors).some((v) => v.latest?.value === 1 && !v.latest.retained);

/**
 * The runs of the last RUNS_DAYS days, one request per backend shared by
 * every consumer: asked again when the valve states changed, every list poll
 * while a valve is open (liters so far, a no-flow verdict within minutes),
 * else after SERIES_TTL_MS. Never while hidden, absent or refused.
 */
export async function loadRuns(url: string, signature: string, open: boolean, nowMs = Date.now()): Promise<RunsEntry> {
  const key = keyOf(url);
  const prev = runsEntries.get(key) ?? RUNS_IDLE;
  if (runsInFlight.has(key)) return prev;
  const age = nowMs - prev.fetchedAt;
  const changed = prev.status === "idle" || prev.signature !== signature;
  if (!changed && age < (open ? RUNS_MIN_INTERVAL_MS : SERIES_TTL_MS)) return prev;
  if (!visible() || absent.has(key) || isBackendAuthBlocked(url)) return prev;
  runsInFlight.add(key);
  try {
    const runs = await fetchRuns(url, { from: new Date(nowMs - RUNS_DAYS * 86_400_000).toISOString() });
    runsEntries.set(key, { status: "ok", runs, fetchedAt: nowMs, signature });
  } catch {
    // Keep the last runs; try again after the TTL or with the next valve change.
    runsEntries.set(key, { ...prev, status: prev.runs ? "ok" : "error", fetchedAt: nowMs, signature });
  } finally {
    runsInFlight.delete(key);
  }
  notify();
  return runsEntries.get(key)!;
}

/**
 * The irrigation runs of the configured backend for the given list: nothing
 * is asked without a valve in use. Refreshed with the polled list (so never
 * while the page is hidden).
 */
export function useIrrigationRuns(url: string | null, sensors: readonly SensorDto[] | undefined): RunsEntry {
  const signature = sensors ? valveSignature(sensors) : "";
  const open = sensors ? anyValveOpen(sensors) : false;
  const listFetchedAt = useSyncExternalStore(subscribeSensors, () => getSensorEntry(url).fetchedAt, () => getSensorEntry(url).fetchedAt);
  useEffect(() => {
    if (!url || !signature || !listFetchedAt) return;
    void loadRuns(url, signature, open);
  }, [url, signature, open, listFetchedAt]);
  const entry = useSyncExternalStore(subscribeSensors, () => getRunsEntry(url), () => getRunsEntry(url));
  return signature ? entry : RUNS_IDLE;
}

/** A run's identity, stored in `WaterEntry.irrigationRunId` (the suggestion goes once an entry has it). */
export const irrigationRunId = (r: Pick<IrrigationRunDto, "sensorId" | "started">): string => `${r.sensorId}@${r.started}`;

/** How long a run lasted, or has lasted so far, in seconds. */
export const runSeconds = (r: Pick<IrrigationRunDto, "started" | "ended">, nowMs: number): number =>
  Math.max(0, ((r.ended ? Date.parse(r.ended) : nowMs) - Date.parse(r.started)) / 1000);

/** A run that went wrong (§10.2 `irrigation_failed`). */
export const isFailedRun = (r: Pick<IrrigationRunDto, "outcome">): boolean => r.outcome === "no_flow" || r.outcome === "too_long" || r.outcome === "offline";

/** A run that watered: open with water (or open too long), or ended without a no-flow or offline verdict. */
export const runWatered = (r: Pick<IrrigationRunDto, "outcome" | "ended">): boolean =>
  r.outcome === "ok" || r.outcome === "too_long" || (r.outcome === "running" && !r.ended);

// ---- polling ---------------------------------------------------------------

interface Poller {
  url: string;
  consumers: number;
  discover: number;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  /** A poll was asked for while one was in flight (e.g. a discover consumer mounted on its answer). */
  again: boolean;
  unsub: () => void;
}

const pollers = new Map<string, Poller>();

const visible = () => typeof document === "undefined" || document.visibilityState === "visible";

function schedule(p: Poller, ms: number) {
  if (p.timer) clearTimeout(p.timer);
  p.timer = null;
  if (!p.consumers || !visible() || absent.has(keyOf(p.url))) return;
  p.timer = setTimeout(() => void poll(p), ms);
}

async function poll(p: Poller) {
  // Called early (mount, visible, token): the scheduled poll is replaced, not added.
  if (p.timer) clearTimeout(p.timer);
  p.timer = null;
  if (!p.consumers || !visible()) return;
  if (p.inFlight) {
    p.again = true;
    return;
  }
  // A refused token pauses polling until the token changes (subscribeSyncToken below).
  if (isBackendAuthBlocked(p.url)) {
    const prev = getSensorEntry(p.url);
    if (prev.status !== "blocked") setEntry(p.url, { ...prev, status: "blocked" });
    return;
  }
  p.inFlight = true;
  const entry = await fetchSensors(p.url, { discover: p.discover > 0 });
  p.inFlight = false;
  if (entry.status === "blocked" || entry.status === "absent") return;
  if (p.again) {
    p.again = false;
    return poll(p);
  }
  schedule(p, entry.status === "error" ? SENSOR_ERROR_BACKOFF_MS : SENSOR_POLL_MS);
}

function onVisibility() {
  for (const p of pollers.values()) {
    if (!visible()) {
      if (p.timer) clearTimeout(p.timer);
      p.timer = null;
    } else if (Date.now() - getSensorEntry(p.url).fetchedAt >= SENSOR_POLL_MS) void poll(p);
    else schedule(p, SENSOR_POLL_MS - (Date.now() - getSensorEntry(p.url).fetchedAt));
  }
}

/**
 * Registers a consumer of the sensor list for `url`: polls at once when the
 * cache is older than 60 s (or `discover` was just switched on), then every
 * 60 s while the document is visible and any consumer is mounted. `discover`
 * consumers (Settings → Sensors) make every poll ask for a Home Assistant
 * refresh. Returns the unregister function.
 */
export function addSensorConsumer(url: string, opts: { discover?: boolean } = {}): () => void {
  const key = keyOf(url);
  let p = pollers.get(key);
  if (!p) {
    const created: Poller = { url, consumers: 0, discover: 0, timer: null, inFlight: false, again: false, unsub: () => {} };
    // A changed token (or a retried one) restarts polling at once.
    const restart = () => {
      if (created.consumers && !created.inFlight && !isBackendAuthBlocked(created.url) && getSensorEntry(created.url).status === "blocked") void poll(created);
    };
    const a = subscribeSyncToken(restart);
    const b = subscribeBackendAuth(restart);
    created.unsub = () => {
      a();
      b();
    };
    p = created;
    pollers.set(key, p);
    if (pollers.size === 1 && typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
  }
  p.consumers++;
  if (opts.discover) p.discover++;
  const stale = Date.now() - getSensorEntry(url).fetchedAt >= SENSOR_POLL_MS;
  if (stale || opts.discover) void poll(p);
  else if (!p.timer) schedule(p, SENSOR_POLL_MS - (Date.now() - getSensorEntry(url).fetchedAt));

  const poller = p;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    poller.consumers--;
    if (opts.discover) poller.discover--;
    if (poller.consumers > 0) return;
    if (poller.timer) clearTimeout(poller.timer);
    poller.unsub();
    pollers.delete(key);
    if (pollers.size === 0 && typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
  };
}

export function subscribeSensors(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function subscribeAll(listener: () => void): () => void {
  const a = subscribeSensors(listener);
  const b = subscribeBackendAuth(listener);
  const c = subscribeSyncToken(listener);
  return () => {
    a();
    b();
    c();
  };
}

export function useSensorEntry(url: string | null): SensorCacheEntry {
  return useSyncExternalStore(subscribeSensors, () => getSensorEntry(url), () => getSensorEntry(url));
}

export function useSensorsAvailable(url: string | null): boolean {
  return useSyncExternalStore(subscribeAll, () => isSensorsAvailable(url), () => isSensorsAvailable(url));
}

// ---- pure helpers ----------------------------------------------------------

/** The sensors of one status, grouped by device (rows of a device stay together). */
export function sensorsByStatus(sensors: readonly SensorDto[], status: SensorDto["status"]): SensorDto[] {
  return sensors
    .filter((s) => s.status === status)
    .sort((a, b) => (a.device?.name ?? a.name).localeCompare(b.device?.name ?? b.name) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** The latest value of a sensor by id. */
export function latestFor(sensors: readonly SensorDto[], id: string): SensorDto["latest"] {
  return sensors.find((s) => s.id === id)?.latest;
}

/**
 * Whether a sensor's latest value is past its staleness limit (§5.3): shown
 * greyed and ignored by alerts. A retained MQTT value has no known time and
 * is never fresh.
 */
export function isStale(sensor: SensorDto, nowMs: number): boolean {
  if (!sensor.latest || sensor.latest.retained) return true;
  return !!sensor.staleAfter && Date.parse(sensor.staleAfter) < nowMs;
}

/**
 * The sensors in use on one bed. The server may still mark the assignment as
 * an orphan (the bed was created after the last sync): the bed exists here,
 * so it counts (§6.2).
 */
export function sensorsForBed(sensors: readonly SensorDto[], gardenId: string, bedId: string): SensorDto[] {
  return sensors.filter((s) => s.status === "accepted" && s.assignment?.gardenId === gardenId && s.assignment.bedId === bedId);
}

export interface BedSensorGroup {
  key: string;
  kind: SensorKind | null;
  medium?: SensorMedium;
  sensors: SensorDto[];
  /** The sensor whose value the group shows. */
  lead: SensorDto;
}

const KIND_ORDER: readonly (SensorKind | null)[] = ["soil_moisture", "temperature", "humidity", "rain", "rain_rate", "water_flow", "water_volume", "valve", "battery", null];
const MEDIUM_ORDER = ["soil", "air", "water", undefined];

/**
 * The chips of a bed (§9.3): all moisture sensors in one group whose value is
 * the **minimum** of the fresh ones (the driest spot decides; stale values
 * only when none is fresh), every other sensor on its own. Ordered moisture,
 * temperature (soil first), humidity, then the rest.
 */
export function groupBedSensors(sensors: readonly SensorDto[], nowMs: number): BedSensorGroup[] {
  const moisture = sensors.filter((s) => s.kind === "soil_moisture");
  const groups: BedSensorGroup[] = [];
  if (moisture.length) {
    const withValue = moisture.filter((s) => s.latest);
    const fresh = withValue.filter((s) => !isStale(s, nowMs));
    const pool = fresh.length ? fresh : withValue.length ? withValue : moisture;
    const lead = pool.reduce((a, b) => ((b.latest?.value ?? Infinity) < (a.latest?.value ?? Infinity) ? b : a));
    groups.push({ key: "soil_moisture", kind: "soil_moisture", sensors: moisture, lead });
  }
  for (const s of sensors) {
    if (s.kind === "soil_moisture") continue;
    groups.push({ key: s.id, kind: s.kind, medium: s.medium, sensors: [s], lead: s });
  }
  const rank = (g: BedSensorGroup) => KIND_ORDER.indexOf(g.kind) * 10 + MEDIUM_ORDER.indexOf(g.medium);
  return groups.sort((a, b) => rank(a) - rank(b) || a.lead.name.localeCompare(b.lead.name));
}

/** Whether an assignment's target exists in the local gardens (the client's rule for showing it, §6.2). */
export function assignmentTargetExists(gardens: readonly Garden[], a: AssignmentDto): boolean {
  const garden = gardens.find((g) => g.id === a.gardenId);
  if (!garden) return false;
  if (a.bedId) return garden.beds.some((b) => b.id === a.bedId);
  if (a.siteObjectId) return !!garden.site?.objects.some((o) => o.id === a.siteObjectId);
  return true;
}

/**
 * Where an assignment measures, as a person reads it (shared by the alerts,
 * the water page and the bed panel): a bed ("Tomatenbeet", or
 * "Garten · Tomatenbeet" with several gardens), a map object (its name; an
 * unnamed one by `siteKind`, which the caller translates) or the garden.
 * Null when the place is not on this device (not synced yet, deleted).
 */
export interface SensorPlace {
  gardenId: string;
  bedId?: string;
  siteObjectId?: string;
  /** "" for an unnamed map object: use `siteKind`. */
  label: string;
  siteKind?: string;
}

export function resolveSensorPlace(a: AssignmentDto | undefined, gardens: readonly Garden[]): SensorPlace | null {
  if (!a) return null;
  const garden = gardens.find((g) => g.id === a.gardenId);
  if (!garden) return null;
  if (a.bedId) {
    const bed = garden.beds.find((b) => b.id === a.bedId);
    return bed ? { gardenId: garden.id, bedId: bed.id, label: gardens.length > 1 ? `${garden.name} · ${bed.name}` : bed.name } : null;
  }
  if (a.siteObjectId) {
    const o = garden.site?.objects.find((x) => x.id === a.siteObjectId);
    if (!o) return null;
    return o.name ? { gardenId: garden.id, siteObjectId: o.id, label: o.name } : { gardenId: garden.id, siteObjectId: o.id, label: "", siteKind: o.kind };
  }
  return { gardenId: garden.id, label: garden.name };
}

/** Default dry threshold per water need, in % (§10.2). */
export const DRY_THRESHOLD_PCT: Record<WaterNeed, number> = { low: 20, medium: 30, high: 40 };

/**
 * The soil moisture below which a bed counts as dry: the assignment's
 * override, else the highest default of the crops growing in it; no crops,
 * no threshold (§10.2).
 */
export function bedDryThreshold(bed: Bed, plantMap: ReadonlyMap<string, Plant>, dryBelowPct?: number): number | undefined {
  if (dryBelowPct !== undefined) return dryBelowPct;
  let max: number | undefined;
  for (const c of bed.cells) {
    const need = plantMap.get(c.plantId)?.waterNeed;
    if (need) max = Math.max(max ?? 0, DRY_THRESHOLD_PCT[need]);
  }
  return max;
}

/**
 * The dry threshold of a bed's moisture sensors together: the highest
 * override among them (the most cautious one), else the crops' default. The
 * bed panel's meter and the dry alert (lib/sensorAlerts.ts) read the same.
 */
export function bedMoistureThreshold(bed: Bed, plantMap: ReadonlyMap<string, Plant>, sensors: readonly Pick<SensorDto, "assignment">[]): number | undefined {
  const overrides = sensors.map((s) => s.assignment?.dryBelowPct).filter((v): v is number => v !== undefined);
  return bedDryThreshold(bed, plantMap, overrides.length ? Math.max(...overrides) : undefined);
}

/**
 * An hourly series as one value per hour from `fromMs` (`hours` slots); a
 * missing bucket is `null` (a gap), and so is every hour before `startMs`
 * (the assignment: the bed shows the sensor's series from then on, §6.2).
 * Gauges give their mean, counters and amounts their sum.
 */
export function hourlySlots(series: SeriesDto | undefined, fromMs: number, hours: number, startMs = -Infinity): (number | null)[] {
  const slots: (number | null)[] = Array.from({ length: hours }, () => null);
  if (!series || series.resolution !== "hour") return slots;
  for (const p of series.points) {
    const t = Date.parse(String(p[0]));
    const v = p[1];
    if (!Number.isFinite(t) || typeof v !== "number" || t + 3_600_000 <= startMs) continue;
    const i = Math.round((t - fromMs) / 3_600_000);
    if (i >= 0 && i < hours) slots[i] = v;
  }
  return slots;
}

/** Per slot the lowest known value (several moisture sensors: the driest spot decides). */
export function minSlots(rows: ReadonlyArray<readonly (number | null)[]>): (number | null)[] {
  if (!rows.length) return [];
  return rows[0].map((_, i) => {
    let min: number | null = null;
    for (const r of rows) {
      const v = r[i];
      if (v !== null && v !== undefined && (min === null || v < min)) min = v;
    }
    return min;
  });
}

/** Tests only. */
/** Caches derived from this one (the shared sensor-alert state) forget themselves with it. */
const resetHooks = new Set<() => void>();
export function onSensorsReset(fn: () => void): void {
  resetHooks.add(fn);
}

export function resetSensors(): void {
  for (const p of pollers.values()) {
    if (p.timer) clearTimeout(p.timer);
    p.unsub();
  }
  pollers.clear();
  entries.clear();
  absent.clear();
  seriesEntries.clear();
  seriesInFlight.clear();
  seriesUsers.clear();
  chartEntries.clear();
  chartInFlight.clear();
  lastBody.clear();
  for (const fn of resetHooks) fn();
  runsEntries.clear();
  runsInFlight.clear();
  if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
  notify();
}
