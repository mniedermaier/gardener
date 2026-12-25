import type Database from "better-sqlite3";
import { IOT_LIMITS } from "../limits.js";
import { classifyEntity, classifyStates, sensorId, type Candidate, type HaEntityState } from "./classify.js";
import type { IotConfig } from "./config.js";
import { createHaClient, type EntitiesEvent, type HaClient, type HaClientOptions } from "./homeassistant.js";
import { HaEntityCache, type IngestEvent } from "./ingest.js";
import { createIngestLimiter, type IngestLimiter } from "./limiter.js";
import { acceptsUnit, parseState } from "./normalize.js";
import { countPoints, querySeries, type SeriesSensor } from "./query.js";
import { isSilent, stalenessLimit } from "./silent.js";
import { applyRetention, Recorder } from "./store.js";
import {
  CANONICAL_UNITS, KIND_VALUE_MODES,
  type Resolution, type SensorDto, type SensorKind, type SensorListDto, type SensorMedium, type SensorProblem,
  type SensorStatus, type SensorValueMode, type SeriesDto, type SourceDetail, type SourceState, type SourceStatus,
} from "./types.js";

/**
 * The IoT service (docs/design/iot.md §5.1): owns the Home Assistant client,
 * the candidate list, the recorder and the maintenance timers. Started by
 * index.ts only when a source is configured; routes/sensors.ts talks to it.
 * Times inside are unix seconds from the injectable clock.
 */

const HOUR = 3600;
/** get_states at most this often on demand (§4.1). */
const DISCOVER_THROTTLE_S = 30;
const FLUSH_MS = 10_000;
const TICK_MS = 60_000;
/** Out-of-range values in a row that set problem "range" (§11.3). */
const RANGE_STRIKES = 10;

interface Overrides {
  name?: string;
  kind?: SensorKind;
  unit?: string;
  valueMode?: SensorValueMode;
}

interface RowConfig {
  unit: string;
  batteryKey?: string;
  /** The candidate's own problem (unit / value_mode), kept so an override can resolve it. */
  sourceProblem?: SensorProblem;
}

interface SensorRow {
  sid: number;
  id: string;
  source: "ha" | "mqtt" | "topic";
  source_key: string;
  status: SensorStatus;
  kind: SensorKind | null;
  medium: SensorMedium | null;
  value_mode: SensorValueMode;
  name: string;
  device_name: string | null;
  device_key: string | null;
  config: string;
  overrides: string | null;
  reports_unchanged: number;
  expected_interval_s: number | null;
  last_value: number | null;
  last_ts: number | null;
  last_seen: number | null;
  available: number | null;
  problem: SensorProblem | null;
  discovered_at: number;
  accepted_at: number | null;
  removed_at: number | null;
  ignored_at: number | null;
}

interface CandidateEntry extends Candidate {
  discoveredAt: number;
  latest?: { value: number; ts: number };
  available?: boolean;
}

export interface PatchInput {
  status?: "accepted" | "ignored";
  kind?: SensorKind;
  medium?: SensorMedium | null;
  unit?: string;
  valueMode?: SensorValueMode;
  name?: string;
}

export class IotError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

export interface IotServiceOptions {
  config: IotConfig;
  getDb: () => Database.Database;
  now?: () => Date;
  /** Overrides for the Home Assistant client (tests: backoff, ping, timers). */
  haOptions?: Partial<HaClientOptions>;
  /** Tests drive flush and tick by hand. */
  timers?: boolean;
  log?: (msg: string) => void;
}

export interface IotService {
  start(): void;
  stop(): Promise<void>;
  list(opts?: { statuses?: SensorStatus[]; discover?: boolean }): SensorListDto;
  patch(id: string, input: PatchInput): SensorDto;
  purge(target: { ids: string[] } | { all: true }): { deletedReadings: number };
  readings(q: { ids: string[]; from: number; to: number; resolution: Resolution | "auto"; tz: string }): { series: SeriesDto[] };
  /** Known sensor (row or candidate). */
  has(id: string): boolean;
  /** Tests and the timers. */
  flush(force?: boolean): void;
  tick(): void;
  ingestStates(states: unknown[]): void;
  ingestEntities(event: EntitiesEvent, initial: boolean): void;
}

const iso = (s: number) => new Date(s * 1000).toISOString();
const parseJson = <T>(s: string | null, fallback: T): T => {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

export function createIotService(opts: IotServiceOptions): IotService {
  const { config, getDb } = opts;
  const clock = opts.now ?? (() => new Date());
  const nowS = () => Math.floor(clock().getTime() / 1000);
  const log = opts.log ?? ((m: string) => console.warn(m));
  const recorder = new Recorder(getDb);
  const limiter: IngestLimiter = createIngestLimiter({ now: clock, warn: log });
  const cache = new HaEntityCache();

  const candidates = new Map<string, CandidateEntry>();
  let skipped = 0;
  const rangeStrikes = new Map<number, number>();
  /** Latest values of linked batteries that are not accepted themselves (memory only). */
  const batteryLatest = new Map<string, { value: number; ts: number }>();

  let startedAt = nowS();
  let lastDiscover = -Infinity;
  let lastHour = Math.floor(nowS() / HOUR);
  let storageError = false;
  let haState: { state: SourceState; since: number; detail?: SourceDetail } | null = null;
  let ha: HaClient | null = null;
  let flushTimer: ReturnType<typeof setInterval> | null = null;
  let tickTimer: ReturnType<typeof setInterval> | null = null;

  // ---- rows ---------------------------------------------------------------

  const db = () => getDb();
  const allRows = () => db().prepare("SELECT * FROM sensors").all() as SensorRow[];
  const rowById = (id: string) => db().prepare("SELECT * FROM sensors WHERE id = ?").get(id) as SensorRow | undefined;
  /** Accepted Home Assistant rows by entity id (the hot path of ingest). */
  let accepted = new Map<string, SensorRow>();
  const loadAccepted = () => {
    accepted = new Map((db().prepare("SELECT * FROM sensors WHERE status = 'accepted' AND source = 'ha'").all() as SensorRow[]).map((r) => [r.source_key, r]));
  };

  const rowUnit = (r: SensorRow) => parseJson<Overrides>(r.overrides, {}).unit ?? parseJson<RowConfig>(r.config, { unit: "" }).unit;

  function trackRow(r: SensorRow, fresh: boolean) {
    if (!r.kind) return;
    recorder.track(
      { sid: r.sid, kind: r.kind, valueMode: r.value_mode, reportsUnchanged: r.reports_unchanged === 1, expectedIntervalS: r.expected_interval_s, acceptedAt: r.accepted_at ?? nowS() },
      nowS(),
      fresh,
    );
  }

  /** The entity ids to stream: accepted ones plus the batteries linked to them. */
  function streamed(): string[] {
    const ids = new Set<string>();
    for (const r of accepted.values()) {
      ids.add(r.source_key);
      const bk = parseJson<RowConfig>(r.config, { unit: "" }).batteryKey;
      if (bk) ids.add(bk);
    }
    return [...ids];
  }
  const resubscribe = () => ha?.setEntities(streamed());

  // ---- ingest -------------------------------------------------------------

  /** A reading's time: `lu` clamped to [max(accept, start, now − 1 h), now + 1 min] (§4.1, §5.3). */
  function clampTs(lu: number, acceptedAt: number): number {
    const now = nowS();
    const lower = Math.max(acceptedAt, startedAt, now - HOUR);
    return Math.floor(Math.min(Math.max(lu, lower), now + 60));
  }

  function setRangeProblem(r: SensorRow, on: boolean) {
    if (on === (r.problem === "range")) return;
    const problem = on ? "range" : null;
    db().prepare("UPDATE sensors SET problem = ? WHERE sid = ?").run(problem, r.sid);
    r.problem = problem;
  }

  function handle(ev: IngestEvent) {
    const r = accepted.get(ev.key);
    if (!r) {
      // A linked battery that is not accepted itself: latest in memory only.
      if (ev.type === "state") {
        const parsed = parseState("battery", "gauge", "%", ev.state);
        if (parsed.type === "value") batteryLatest.set(ev.key, { value: parsed.value, ts: Math.floor(Math.min(ev.lu, nowS())) });
        else batteryLatest.delete(ev.key);
      }
      return;
    }
    if (!r.kind || !recorder.has(r.sid)) return;
    const acceptedAt = r.accepted_at ?? startedAt;
    if (ev.type === "removed") {
      recorder.gap(r.sid, nowS(), true);
      return;
    }
    if (ev.type === "seen") {
      recorder.seen(r.sid, clampTs(ev.lu, acceptedAt));
      return;
    }
    // Initial snapshot / add: a reading only when newer than the last stored one; otherwise a
    // reconnect would add a duplicate point at the reconnect time.
    if (ev.snapshot) {
      const last = recorder.lastTs(r.sid);
      if (last !== null && ev.lu <= last) {
        const parsed = parseState(r.kind, r.value_mode, rowUnit(r), ev.state);
        if (parsed.type === "gap" && parsed.unavailable && recorder.snapshot(r.sid)?.available !== false) recorder.gap(r.sid, nowS(), true);
        return;
      }
    }
    const ts = clampTs(ev.lu, acceptedAt);
    const parsed = parseState(r.kind, r.value_mode, rowUnit(r), ev.state);
    if (parsed.type === "value") {
      rangeStrikes.delete(r.sid);
      setRangeProblem(r, false);
      recorder.value(r.sid, ts, parsed.value);
    } else if (parsed.type === "gap") {
      recorder.gap(r.sid, ts, parsed.unavailable);
    } else {
      const n = (rangeStrikes.get(r.sid) ?? 0) + 1;
      rangeStrikes.set(r.sid, n);
      if (n >= RANGE_STRIKES) setRangeProblem(r, true);
      recorder.seen(r.sid, ts);
    }
    if (recorder.buffered >= 1000) flush();
  }

  function ingestEntities(event: EntitiesEvent, _initial: boolean) {
    for (const ev of cache.apply(event, nowS())) {
      if (!limiter.take()) continue;
      handle(ev);
    }
  }

  /** A get_states answer: refresh the candidates and the rows' names and removal marks. */
  function ingestStates(states: unknown[]) {
    const now = nowS();
    const result = classifyStates(states);
    skipped = result.skipped;
    const byKey = new Map<string, HaEntityState>();
    for (const s of states) if (s && typeof s === "object" && typeof (s as HaEntityState).entity_id === "string") byKey.set((s as HaEntityState).entity_id, s as HaEntityState);
    const next = new Map<string, CandidateEntry>();
    for (const c of result.candidates) {
      const prev = candidates.get(c.sourceKey);
      const entry: CandidateEntry = { ...c, discoveredAt: prev?.discoveredAt ?? now };
      const st = byKey.get(c.sourceKey);
      const kind = c.kind ?? c.suggestedKind;
      if (st && kind) {
        const parsed = parseState(kind, c.valueMode, c.unit, st.state);
        const at = Date.parse(st.last_updated ?? "") / 1000;
        if (parsed.type === "value") entry.latest = { value: parsed.value, ts: Math.floor(Number.isFinite(at) ? Math.min(at, now) : now) };
        entry.available = !(parsed.type === "gap" && parsed.unavailable);
        if (kind === "battery" && parsed.type === "value") batteryLatest.set(c.sourceKey, entry.latest!);
      }
      next.set(c.sourceKey, entry);
    }
    candidates.clear();
    for (const [k, v] of next) candidates.set(k, v);

    // Rows follow Home Assistant: name (unless renamed), device, battery link, removal.
    const tx = db().transaction(() => {
      const upd = db().prepare("UPDATE sensors SET name = ?, device_name = ?, device_key = ?, config = ?, removed_at = ? WHERE sid = ?");
      for (const r of allRows()) {
        if (r.source !== "ha") continue;
        const c = next.get(r.source_key) ?? (byKey.has(r.source_key) ? classifyEntity(byKey.get(r.source_key)!) : null);
        const ov = parseJson<Overrides>(r.overrides, {});
        const cfg = parseJson<RowConfig>(r.config, { unit: "" });
        if (!c) {
          upd.run(r.name, r.device_name, r.device_key, r.config, byKey.has(r.source_key) ? null : r.removed_at ?? now, r.sid);
          continue;
        }
        const nextCfg: RowConfig = { ...cfg, batteryKey: c.batteryKey };
        upd.run(ov.name ? r.name : c.name, c.deviceName ?? null, c.deviceKey ?? null, JSON.stringify(nextCfg), null, r.sid);
      }
    });
    tx();
    loadAccepted();
    resubscribe();
  }

  // ---- DTOs ---------------------------------------------------------------

  function batteryFor(batteryKey: string | undefined): { value: number; at: string } | undefined {
    if (!batteryKey) return undefined;
    const tracked = accepted.get(batteryKey);
    const snap = tracked ? recorder.snapshot(tracked.sid) : undefined;
    const b = snap?.latest ?? batteryLatest.get(batteryKey);
    return b ? { value: b.value, at: iso(b.ts) } : undefined;
  }

  function effectiveProblem(kind: SensorKind | null, unit: string, sourceProblem: SensorProblem | undefined, ov: Overrides, stored: SensorProblem | null): SensorProblem | undefined {
    if (stored === "range") return "range";
    if (kind && kind !== "valve" && !acceptsUnit(kind, unit)) return "unit";
    if (sourceProblem === "value_mode" && kind === "rain" && !ov.valueMode) return "value_mode";
    if (sourceProblem === "template") return "template";
    return undefined;
  }

  function rowDto(r: SensorRow, c: CandidateEntry | undefined): SensorDto {
    const ov = parseJson<Overrides>(r.overrides, {});
    const cfg = parseJson<RowConfig>(r.config, { unit: "" });
    const unit = ov.unit ?? cfg.unit;
    const kind = r.kind;
    const snap = recorder.snapshot(r.sid);
    const dto: SensorDto = {
      id: r.id,
      source: r.source,
      status: r.status,
      kind,
      valueMode: r.value_mode,
      name: r.name,
      origin: r.source_key,
      unit: kind ? CANONICAL_UNITS[kind] : c?.suggestedKind ? CANONICAL_UNITS[c.suggestedKind] : "",
      reportsUnchanged: r.reports_unchanged === 1,
      silent: false,
    };
    if (!kind && c?.suggestedKind) dto.suggestedKind = c.suggestedKind;
    if (r.medium) dto.medium = r.medium;
    if (r.device_key) dto.device = { name: r.device_name ?? r.device_key, key: r.device_key };
    if (unit) dto.sourceUnit = unit;
    const problem = effectiveProblem(kind ?? c?.suggestedKind ?? null, unit, cfg.sourceProblem, ov, r.problem);
    if (problem) dto.problem = problem;
    if (r.removed_at !== null) dto.removed = true;
    const battery = batteryFor(cfg.batteryKey ?? c?.batteryKey);
    if (battery) dto.battery = battery;

    if (r.status === "accepted" && snap) {
      const interval = snap.expectedIntervalS;
      if (snap.latest) dto.latest = { value: snap.latest.value, at: iso(snap.latest.ts) };
      // Just accepted, before the first streamed value: Home Assistant's value from discovery.
      else if (c?.latest) dto.latest = { value: c.latest.value, at: iso(c.latest.ts) };
      if (snap.lastSeen !== null) dto.lastSeenAt = iso(snap.lastSeen);
      if (interval) dto.expectedIntervalS = interval;
      if (snap.available !== null) dto.available = snap.available;
      if (snap.latest) {
        // An unavailable sensor's value is stale from the moment it went; otherwise it holds for the staleness limit
        // after it was last confirmed (periodic publishers confirm with every message).
        const limit = stalenessLimit(snap.reportsUnchanged, interval);
        const lastSeen = snap.lastSeen ?? snap.latest.ts;
        const staleAt = snap.available === false ? lastSeen : (snap.reportsUnchanged ? Math.max(lastSeen, snap.latest.ts) : snap.latest.ts) + limit;
        dto.staleAfter = iso(Math.max(snap.latest.ts, staleAt));
      }
      dto.silent = isSilent(
        { kind: snap.kind, reportsUnchanged: snap.reportsUnchanged, expectedIntervalS: interval, lastSeen: snap.lastSeen, available: snap.available, acceptedAt: snap.acceptedAt },
        nowS(),
      );
    } else if (c?.latest) {
      dto.latest = { value: c.latest.value, at: iso(c.latest.ts) };
      if (c.available !== undefined) dto.available = c.available;
    } else if (r.last_value !== null && r.last_ts !== null) {
      dto.latest = { value: r.last_value, at: iso(r.last_ts) };
    }
    return dto;
  }

  function candidateDto(c: CandidateEntry): SensorDto {
    const kind = c.kind;
    const dto: SensorDto = {
      id: sensorId("ha", c.sourceKey),
      source: "ha",
      status: "pending",
      kind,
      valueMode: c.valueMode,
      name: c.name,
      origin: c.sourceKey,
      unit: CANONICAL_UNITS[(kind ?? c.suggestedKind) as SensorKind] ?? "",
      reportsUnchanged: false,
      silent: false,
    };
    if (c.suggestedKind) dto.suggestedKind = c.suggestedKind;
    if (c.deviceKey) dto.device = { name: c.deviceName ?? c.deviceKey, key: c.deviceKey };
    if (c.unit) dto.sourceUnit = c.unit;
    if (c.problem) dto.problem = c.problem;
    if (c.latest) dto.latest = { value: c.latest.value, at: iso(c.latest.ts) };
    if (c.available !== undefined) dto.available = c.available;
    const battery = batteryFor(c.batteryKey);
    if (battery) dto.battery = battery;
    return dto;
  }

  // ---- maintenance --------------------------------------------------------

  function flush(force = false) {
    const res = recorder.flush(nowS(), force);
    if (res.ok) storageError = false;
    else if (res.dropped) storageError = true;
  }

  function hourly() {
    const now = nowS();
    recorder.hourlyTick(now);
    flush();
    try {
      applyRetention(db(), now, config.rawDays, config.hourlyDays);
    } catch (err) {
      log(`[gardener] sensor retention failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function tick() {
    const hour = Math.floor(nowS() / HOUR);
    if (hour !== lastHour) {
      lastHour = hour;
      hourly();
    }
  }

  function setHaState(state: SourceState, detail?: SourceDetail) {
    if (haState?.state === state && haState.detail === detail) return;
    haState = { state, since: nowS(), detail };
  }

  // ---- service ------------------------------------------------------------

  function knownTarget(id: string): { row?: SensorRow; cand?: CandidateEntry } | null {
    const row = rowById(id);
    if (row) return { row, cand: candidates.get(row.source_key) };
    for (const c of candidates.values()) if (sensorId("ha", c.sourceKey) === id) return { cand: c };
    return null;
  }

  return {
    start() {
      startedAt = nowS();
      lastHour = Math.floor(startedAt / HOUR);
      loadAccepted();
      for (const r of accepted.values()) trackRow(r, false);
      if (config.ha) {
        setHaState("connecting");
        ha = createHaClient({
          wsUrl: config.ha.wsUrl,
          token: config.ha.token,
          log,
          ...opts.haOptions,
          events: {
            status: (state, detail) => setHaState(state, detail),
            states: (list) => ingestStates(list),
            entities: (event, initial) => ingestEntities(event, initial),
          },
        });
        ha.setEntities(streamed());
        ha.start();
      }
      if (opts.timers !== false) {
        flushTimer = setInterval(() => flush(), FLUSH_MS);
        tickTimer = setInterval(() => tick(), TICK_MS);
        flushTimer.unref?.();
        tickTimer.unref?.();
      }
    },

    async stop() {
      ha?.stop();
      ha = null;
      if (flushTimer) clearInterval(flushTimer);
      if (tickTimer) clearInterval(tickTimer);
      flushTimer = tickTimer = null;
      try {
        recorder.carryAll(nowS());
        flush(true);
      } catch (err) {
        log(`[gardener] final sensor flush failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    list({ statuses, discover } = {}) {
      if (discover && ha && nowS() - lastDiscover >= DISCOVER_THROTTLE_S) {
        if (ha.requestStates()) lastDiscover = nowS();
      }
      const want = new Set<SensorStatus>(statuses?.length ? statuses : ["pending", "accepted"]);
      const rows = allRows();
      const byKey = new Map(rows.filter((r) => r.source === "ha").map((r) => [r.source_key, r]));
      const sensors: SensorDto[] = [];
      for (const r of rows) if (want.has(r.status)) sensors.push(rowDto(r, candidates.get(r.source_key)));
      if (want.has("pending")) for (const c of candidates.values()) if (!byKey.has(c.sourceKey)) sensors.push(candidateDto(c));
      sensors.sort((a, b) => (a.device?.name ?? a.name).localeCompare(b.device?.name ?? b.name) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

      const sources: SourceStatus[] = [];
      if (haState) {
        const s: SourceStatus = { kind: "ha", state: haState.state, since: iso(haState.since) };
        const detail = storageError ? "storage_error" : haState.detail ?? (skipped > 0 ? "too_many_entities" : undefined);
        if (detail) s.detail = detail;
        const dropped = limiter.dropped();
        if (dropped) s.dropped = dropped;
        if (skipped) s.skipped = skipped;
        sources.push(s);
      }
      const acceptedCount = rows.filter((r) => r.status === "accepted").length;
      return { sources, sensors, limits: { maxSensors: config.maxSensors, accepted: acceptedCount } };
    },

    patch(id, input) {
      const target = knownTarget(id);
      if (!target) throw new IotError(404, "not_found", "Unknown sensor");
      const { row, cand } = target;
      const now = nowS();
      const ov = parseJson<Overrides>(row?.overrides ?? null, {});
      const cfg: RowConfig = row ? parseJson<RowConfig>(row.config, { unit: "" }) : { unit: cand!.unit, batteryKey: cand!.batteryKey, sourceProblem: cand!.problem === "range" ? undefined : cand!.problem };
      const curKind: SensorKind | null = row ? row.kind : cand!.kind;
      const curUnit = ov.unit ?? cfg.unit;
      const curMode: SensorValueMode = row ? row.value_mode : cand!.valueMode;
      const curStatus: SensorStatus = row?.status ?? "pending";

      const kind = input.kind ?? curKind;
      const unit = input.unit ?? curUnit;
      const mode: SensorValueMode = input.valueMode ?? (input.kind && input.kind !== curKind ? KIND_VALUE_MODES[input.kind][0] : curMode);
      const meaningChanges = (input.kind !== undefined && input.kind !== curKind) || (input.unit !== undefined && input.unit !== curUnit) || (input.valueMode !== undefined && input.valueMode !== curMode);
      if (curStatus === "accepted" && meaningChanges && input.status !== "ignored") {
        throw new IotError(409, "locked", "Kind, unit and value mode of a sensor in use cannot change; ignore it first");
      }
      if (input.unit !== undefined) {
        if (!kind) throw new IotError(400, "invalid", "Set the kind before the unit");
        if (!acceptsUnit(kind, input.unit)) throw new IotError(422, "unit", "This unit is not accepted for the kind");
      }
      if (kind && !KIND_VALUE_MODES[kind].includes(mode)) throw new IotError(400, "invalid", "This value mode is not possible for the kind");

      const nextOv: Overrides = { ...ov };
      if (input.kind !== undefined) nextOv.kind = input.kind;
      if (input.unit !== undefined) nextOv.unit = input.unit;
      if (input.valueMode !== undefined) nextOv.valueMode = input.valueMode;
      if (input.name !== undefined) {
        const name = input.name.trim();
        if (name) nextOv.name = name;
        else delete nextOv.name;
      }
      const sourceName = cand?.name ?? row?.name ?? id;
      const name = nextOv.name ?? (input.name !== undefined ? sourceName : row?.name ?? sourceName);
      const problem = effectiveProblem(kind, unit, cfg.sourceProblem, nextOv, row?.problem ?? null);

      const status = input.status ?? curStatus;
      const accepting = input.status === "accepted" && curStatus !== "accepted";
      if (input.status === "accepted") {
        if (!kind) throw new IotError(422, "unresolved", "Choose what the sensor measures first");
        if (problem === "unit" || problem === "value_mode" || problem === "template") throw new IotError(422, "unresolved", "Resolve the sensor's problem in the same request");
      }
      if (accepting) {
        const { n } = db().prepare("SELECT count(*) AS n FROM sensors WHERE status = 'accepted'").get() as { n: number };
        if (n >= config.maxSensors) throw new IotError(409, "limit", `At most ${config.maxSensors} sensors can be in use`);
      }
      const medium = input.medium === undefined ? row?.medium ?? null : input.medium;
      const storedProblem = problem === "range" ? "range" : null;

      const d = db();
      let sid: number;
      d.transaction(() => {
        if (row) {
          d.prepare(`UPDATE sensors SET status = ?, kind = ?, medium = ?, value_mode = ?, name = ?, config = ?, overrides = ?, problem = ?,
            accepted_at = ?, ignored_at = ?, counter_base = CASE WHEN ? THEN NULL ELSE counter_base END WHERE sid = ?`).run(
            status, kind, medium, mode, name, JSON.stringify(cfg), JSON.stringify(nextOv), storedProblem,
            accepting ? now : row.accepted_at,
            status === "ignored" ? (curStatus === "ignored" ? row.ignored_at : now) : null,
            accepting ? 1 : 0, row.sid,
          );
          sid = row.sid;
        } else {
          const c = cand!;
          const info = d.prepare(`INSERT INTO sensors (id, source, source_key, status, kind, medium, value_mode, name, device_name, device_key, config, overrides,
            reports_unchanged, problem, discovered_at, accepted_at, ignored_at) VALUES (?, 'ha', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`).run(
            id, c.sourceKey, status, kind, medium, mode, name, c.deviceName ?? null, c.deviceKey ?? null, JSON.stringify(cfg), JSON.stringify(nextOv),
            storedProblem, c.discoveredAt, accepting ? now : null, status === "ignored" ? now : null,
          );
          sid = Number(info.lastInsertRowid);
        }
      })();

      if (accepting) {
        loadAccepted();
        trackRow(rowById(id)!, true);
        resubscribe();
      } else if (status === "ignored" && curStatus === "accepted") {
        recorder.untrack(sid!, now);
        rangeStrikes.delete(sid!);
        loadAccepted();
        resubscribe();
      } else if (status === "accepted") {
        loadAccepted();
      }
      const fresh = rowById(id)!;
      return rowDto(fresh, candidates.get(fresh.source_key));
    },

    purge(target) {
      const d = db();
      let sids: number[];
      if ("all" in target) sids = (d.prepare("SELECT sid FROM sensors").all() as Array<{ sid: number }>).map((r) => r.sid);
      else {
        sids = [];
        for (const id of new Set(target.ids)) {
          const t = knownTarget(id);
          if (!t) throw new IotError(404, "not_found", "Unknown sensor");
          if (t.row) sids.push(t.row.sid);
        }
      }
      let deleted = 0;
      // Buffered rows go first, so a flush cannot write them back after the delete.
      recorder.purge(sids, nowS());
      d.transaction(() => {
        const delRaw = d.prepare("DELETE FROM readings_raw WHERE sid = ?");
        const delHour = d.prepare("DELETE FROM readings_hourly WHERE sid = ?");
        const base = d.prepare("UPDATE sensors SET counter_base = NULL WHERE sid = ?");
        for (const sid of sids) {
          deleted += delRaw.run(sid).changes + delHour.run(sid).changes;
          base.run(sid);
        }
      })();
      return { deletedReadings: deleted };
    },

    readings({ ids, from, to, resolution, tz }) {
      const sensors: SeriesSensor[] = [];
      for (const id of ids) {
        const t = knownTarget(id);
        if (!t) throw new IotError(404, "unknown_sensor", `Unknown sensor ${id}`);
        const snap = t.row ? recorder.snapshot(t.row.sid) : undefined;
        sensors.push({
          sid: t.row?.sid ?? null,
          id,
          valueMode: t.row?.value_mode ?? t.cand?.valueMode ?? "gauge",
          reportsUnchanged: t.row ? t.row.reports_unchanged === 1 : false,
          expectedIntervalS: snap?.expectedIntervalS ?? t.row?.expected_interval_s ?? null,
        });
      }
      const d = db();
      const order: Resolution[] = ["raw", "hour", "day"];
      let res: Resolution;
      if (resolution === "auto") {
        const span = to - from;
        res = span <= 2 * 86_400 && from >= nowS() - config.rawDays * 86_400 ? "raw" : span <= 92 * 86_400 ? "hour" : "day";
        // Never fails on size: falls back to the next coarser level.
        while (res !== "day" && countPoints(d, sensors, from, to, res, tz) > IOT_LIMITS.maxPoints) res = order[order.indexOf(res) + 1];
      } else {
        res = resolution;
        if (countPoints(d, sensors, from, to, res, tz) > IOT_LIMITS.maxPoints) throw new IotError(400, "too_many_points", `More than ${IOT_LIMITS.maxPoints} points; choose a coarser resolution or a shorter range`);
      }
      return { series: sensors.map((s) => querySeries(d, s, from, to, res, tz)) };
    },

    has: (id) => knownTarget(id) !== null,
    flush,
    tick,
    ingestStates,
    ingestEntities,
  };
}
