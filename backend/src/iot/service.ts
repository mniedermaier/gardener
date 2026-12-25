import type Database from "better-sqlite3";
import { IOT_LIMITS } from "../limits.js";
import { classifyEntity, classifyStates, sensorId, type HaEntityState } from "./classify.js";
import type { IotConfig } from "./config.js";
import { allAssignments, deleteAssignment, getAssignment, putAssignment, assignmentDto, type AssignmentRow, type AssignmentTarget } from "./assignments.js";
import { createHaClient, type EntitiesEvent, type HaClient, type HaClientOptions } from "./homeassistant.js";
import { HaEntityCache, type IngestEvent } from "./ingest.js";
import { createIngestLimiter, type IngestLimiter } from "./limiter.js";
import { acceptsUnit, parseState } from "./normalize.js";
import { countPoints, querySeries, type SeriesSensor } from "./query.js";
import { candidateDto as toCandidateDto, effectiveProblem, iso, parseJson, rowDto as toRowDto, type CandidateEntry, type DtoContext, type Overrides, type RowConfig, type SensorRow } from "./dto.js";
import { applyRetention, Recorder } from "./store.js";
import {
  KIND_VALUE_MODES,
  type AssignmentDto, type AssignmentRequest, type Resolution, type SensorDto, type SensorKind, type SensorListDto, type SensorMedium,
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

export interface PatchInput {
  status?: "accepted" | "ignored";
  kind?: SensorKind;
  medium?: SensorMedium | null;
  unit?: string;
  valueMode?: SensorValueMode;
  name?: string;
}

export type AssignInput = AssignmentRequest;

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
  /** PUT /api/sensors/:id/assignment: replaces the sensor's one assignment (§6.2). */
  assign(id: string, input: AssignInput): AssignmentDto;
  /** DELETE /api/sensors/:id/assignment; false when there was none. */
  unassign(id: string): boolean;
  readings(q: { ids: string[]; from: number; to: number; resolution: Resolution | "auto"; tz: string }): { series: SeriesDto[] };
  /** Known sensor (row or candidate). */
  has(id: string): boolean;
  /** Tests and the timers. */
  flush(force?: boolean): void;
  tick(): void;
  ingestStates(states: unknown[]): void;
  ingestEntities(event: EntitiesEvent): void;
}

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
  /** One log line per failure streak (cleared by a successful flush). */
  let failureLogged = false;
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
    // Initial snapshot / add: a reading only when newer than anything heard from the sensor (its
    // last value, or a later attribute-only update, which moves lu); otherwise a reconnect would
    // add a duplicate point at the reconnect time.
    if (ev.snapshot) {
      const last = recorder.lastHeard(r.sid);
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

  function ingestEntities(event: EntitiesEvent) {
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

  const dtoContext = (): DtoContext => ({ snapshot: (sid) => recorder.snapshot(sid), battery: batteryFor, now: nowS() });
  const rowDto = (r: SensorRow, c: CandidateEntry | undefined, a?: AssignmentRow) => toRowDto(r, c, dtoContext(), a ?? getAssignment(db(), r.sid));
  const candidateDto = (c: CandidateEntry) => toCandidateDto(c, dtoContext());

  function batteryFor(batteryKey: string | undefined): { value: number; at: string } | undefined {
    if (!batteryKey) return undefined;
    const tracked = accepted.get(batteryKey);
    const snap = tracked ? recorder.snapshot(tracked.sid) : undefined;
    const b = snap?.latest ?? batteryLatest.get(batteryKey);
    return b ? { value: b.value, at: iso(b.ts) } : undefined;
  }

  // ---- maintenance --------------------------------------------------------

  function flush(force = false) {
    const res = recorder.flush(nowS(), force);
    if (res.ok) {
      storageError = false;
      failureLogged = false;
    } else if (res.dropped) storageError = true;
  }

  /**
   * Runs work that comes from the socket or a timer. A database error there
   * must not become an uncaughtException (it would end the process): it is
   * logged once, shown as `storage_error`, and the work is retried by the next
   * message, flush or tick; a successful flush clears the state.
   */
  function guarded<A extends unknown[]>(what: string, fn: (...args: A) => void): (...args: A) => void {
    return (...args: A) => {
      try {
        fn(...args);
      } catch (err) {
        storageError = true;
        if (!failureLogged) {
          failureLogged = true;
          log(`[gardener] sensor ${what} failed: ${err instanceof Error ? err.message : String(err)}. Retrying.`);
        }
      }
    };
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
      hourly();
      // Only after it succeeded: a failed hourly run is retried by the next tick.
      lastHour = hour;
    }
  }

  function setHaState(state: SourceState, detail?: SourceDetail) {
    if (haState?.state === state && haState.detail === detail) return;
    haState = { state, since: nowS(), detail };
  }

  // ---- service ------------------------------------------------------------

  let stopping: Promise<void> | null = null;
  async function stopOnce() {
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
  }

  function knownTarget(id: string): { row?: SensorRow; cand?: CandidateEntry } | null {
    const row = rowById(id);
    if (row) return { row, cand: candidates.get(row.source_key) };
    for (const c of candidates.values()) if (sensorId("ha", c.sourceKey) === id) return { cand: c };
    return null;
  }

  return {
    start() {
      stopping = null;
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
            states: guarded("ingest", (list: unknown[]) => ingestStates(list)),
            entities: guarded("ingest", (event: EntitiesEvent) => ingestEntities(event)),
          },
        });
        ha.setEntities(streamed());
        ha.start();
      }
      if (opts.timers !== false) {
        flushTimer = setInterval(guarded("flush", () => flush()), FLUSH_MS);
        tickTimer = setInterval(guarded("maintenance", () => tick()), TICK_MS);
        flushTimer.unref?.();
        tickTimer.unref?.();
      }
    },

    stop() {
      // Idempotent: the shutdown may call it from two paths; the second waits for the first.
      stopping ??= stopOnce();
      return stopping;
    },

    list({ statuses, discover } = {}) {
      if (discover && ha && nowS() - lastDiscover >= DISCOVER_THROTTLE_S) {
        if (ha.requestStates()) lastDiscover = nowS();
      }
      const want = new Set<SensorStatus>(statuses?.length ? statuses : ["pending", "accepted"]);
      const rows = allRows();
      const assignments = allAssignments(db());
      const byKey = new Map(rows.filter((r) => r.source === "ha").map((r) => [r.source_key, r]));
      const sensors: SensorDto[] = [];
      for (const r of rows) if (want.has(r.status)) sensors.push(toRowDto(r, candidates.get(r.source_key), dtoContext(), assignments.get(r.sid)));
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

    assign(id, input) {
      const row = rowById(id);
      // A pending candidate has no row yet: known, but not in use.
      if (!row && !knownTarget(id)) throw new IotError(404, "not_found", "Unknown sensor");
      if (!row || row.status !== "accepted") throw new IotError(409, "not_accepted", "Use the sensor before assigning it");
      if (input.dryBelowPct !== undefined && row.kind !== "soil_moisture") throw new IotError(400, "invalid", "A dry threshold is only possible for a soil moisture sensor");
      const target: AssignmentTarget = { gardenId: input.gardenId };
      if (input.bedId !== undefined) target.bedId = input.bedId;
      if (input.siteObjectId !== undefined) target.siteObjectId = input.siteObjectId;
      return assignmentDto(putAssignment(db(), row.sid, target, input.dryBelowPct ?? null, nowS()));
    },

    unassign(id) {
      const row = rowById(id);
      if (!row) throw new IotError(404, "not_found", "Unknown sensor");
      return deleteAssignment(db(), row.sid);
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
