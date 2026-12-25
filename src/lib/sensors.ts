import { useSyncExternalStore } from "react";
import { backendFetch, isBackendAuthBlocked, subscribeBackendAuth } from "./backendFetch";
import { normalizeServerUrl, subscribeSyncToken } from "./syncToken";
import type { Resolution, SensorDto, SensorKind, SensorListDto, SensorMedium, SensorValueMode, SeriesDto } from "@/types/sensor";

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
      const data = (await res.json()) as SensorListDto;
      if (!data || !Array.isArray(data.sensors) || !Array.isArray(data.sources)) throw new Error("bad body");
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
}

function replaceSensor(url: string, dto: SensorDto) {
  const entry = getSensorEntry(url);
  if (!entry.data) return;
  const others = entry.data.sensors.filter((s) => s.id !== dto.id);
  const wasAccepted = entry.data.sensors.find((s) => s.id === dto.id)?.status === "accepted";
  const accepted = entry.data.limits.accepted + (dto.status === "accepted" ? 1 : 0) - (wasAccepted ? 1 : 0);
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

/** Tests only. */
export function resetSensors(): void {
  for (const p of pollers.values()) {
    if (p.timer) clearTimeout(p.timer);
    p.unsub();
  }
  pollers.clear();
  entries.clear();
  absent.clear();
  if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
  notify();
}
