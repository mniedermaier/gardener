import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import { IOT_LIMITS } from "../limits.js";
import { classifyEntity, classifyStates, sensorId, type HaEntityState } from "./classify.js";
import type { IotConfig, MqttConfig } from "./config.js";
import type { MqttCandidate, MqttMapping } from "./discovery.js";
import { createMqttTransport, type MqttTransport, type MqttTransportOptions } from "./mqtt.js";
import { createMqttSource, type AcceptedMqtt, type MqttSource } from "./mqttSource.js";
import { compilePath, TemplateError } from "./template.js";
import { allowedTopic, isTopicName } from "./topics.js";
import { allAssignments, deleteAssignment, getAssignment, putAssignment, assignmentDto, type AssignmentRow, type AssignmentTarget } from "./assignments.js";
import { createHaClient, type EntitiesEvent, type HaClient, type HaClientOptions } from "./homeassistant.js";
import { HaEntityCache, type IngestEvent } from "./ingest.js";
import { createIngestLimiter, type IngestLimiter } from "./limiter.js";
import { acceptsUnit, parseState, type Parsed } from "./normalize.js";
import { countPoints, querySeries, type SeriesSensor } from "./query.js";
import { candidateDto as toCandidateDto, effectiveProblem, iso, parseJson, rowDto as toRowDto, type CandidateEntry, type DtoContext, type Overrides, type RowConfig, type SensorRow } from "./dto.js";
import { applyRetention, Recorder } from "./store.js";
import { queryRuns, restoreValve, RunDetector, writeRuns, type Companions, type RunRow } from "./runs.js";
import { isSilent, stalenessLimit } from "./silent.js";
import {
  KIND_VALUE_MODES,
  type AssignmentDto, type AssignmentRequest, type IrrigationRunDto, type Resolution, type SensorDto, type SensorKind, type SensorListDto, type SensorMedium,
  type SensorSource, type SensorStatus, type SensorValueMode, type SeriesDto, type SourceDetail, type SourceState, type SourceStatus, type TopicRequest,
} from "./types.js";

/**
 * The IoT service (docs/design/iot.md §5.1): owns the Home Assistant client
 * and the MQTT source, the candidate lists, the recorder and the maintenance
 * timers. Both sources feed the same pipeline (normalize, record, silent
 * rule). Started by index.ts only when a source is configured;
 * routes/sensors.ts talks to it. Times inside are unix seconds from the
 * injectable clock.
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
  /** MQTT only: a JSON path instead of an unsupported value_template (§4.6). */
  valuePath?: string;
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
  /** Overrides for the MQTT transport (tests: backoff), or a transport of its own. */
  mqttOptions?: Partial<MqttTransportOptions>;
  mqttTransport?: (config: MqttConfig, clientId: string) => MqttTransport;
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
  /** POST /api/sensors: a manual MQTT topic, created in use (§4.5). */
  createTopic(input: TopicRequest): SensorDto;
  /** DELETE /api/sensors/:id: a manual topic goes with its readings; any other sensor is ignored and its readings purged. */
  remove(id: string): void;
  readings(q: { ids: string[]; from: number; to: number; resolution: Resolution | "auto"; tz: string }): { series: SeriesDto[] };
  /** GET /api/sensors/runs: irrigation runs overlapping [from, to), newest first (§8). */
  runs(q: { from: number; to: number; gardenId?: string }): { runs: IrrigationRunDto[] };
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
  /** Irrigation runs of the accepted valves (runs.ts); companions and their values come from the rows and the recorder. */
  const runs = new RunDetector({
    companions: (sid) => companionsOf(sid),
    current: (sid, now) => companionValue(sid, now),
    warn: (m) => log(m),
  });
  const limiter: IngestLimiter = createIngestLimiter({
    now: clock,
    warn: log,
    buckets: { "mqtt-discovery": { perSecond: IOT_LIMITS.discoveryBytesPerSecond, burst: IOT_LIMITS.discoveryBurstBytes } },
  });
  /** Retained MQTT states of accepted sensors: shown as their latest value until one is recorded, never a reading (§4.3). */
  const retainedLatest = new Map<string, { value: number; ts: number }>();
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
  let mqttState: { state: SourceState; since: number; detail?: SourceDetail } | null = null;
  let mqtt: MqttSource | null = null;
  let flushTimer: ReturnType<typeof setInterval> | null = null;
  let tickTimer: ReturnType<typeof setInterval> | null = null;

  // ---- rows ---------------------------------------------------------------

  const db = () => getDb();
  const allRows = () => db().prepare("SELECT * FROM sensors").all() as SensorRow[];
  const rowById = (id: string) => db().prepare("SELECT * FROM sensors WHERE id = ?").get(id) as SensorRow | undefined;
  /** Accepted rows of every source by source key (unique across sources; the hot path of ingest). */
  let accepted = new Map<string, SensorRow>();
  /** The accepted MQTT and manual-topic sensors as the MQTT source reads them (rebuilt with `accepted`, not per discovery message). */
  let acceptedMqttList: AcceptedMqtt[] = [];
  const loadAccepted = () => {
    accepted = new Map((db().prepare("SELECT * FROM sensors WHERE status = 'accepted'").all() as SensorRow[]).map((r) => [r.source_key, r]));
    acceptedMqttList = buildAcceptedMqtt();
  };

  const rowUnit = (r: SensorRow) => parseJson<Overrides>(r.overrides, {}).unit ?? parseJson<RowConfig>(r.config, { unit: "" }).unit;

  function trackRow(r: SensorRow, fresh: boolean) {
    if (!r.kind) return;
    recorder.track(
      { sid: r.sid, kind: r.kind, valueMode: r.value_mode, reportsUnchanged: r.reports_unchanged === 1, expectedIntervalS: r.expected_interval_s, acceptedAt: r.accepted_at ?? nowS() },
      nowS(),
      fresh,
    );
    // A valve: just accepted, its state is unknown (the first value starts no run); after a restart, its open run comes back (§8).
    if (r.kind === "valve") runs.track(r.sid, nowS(), fresh ? {} : restoreValve(db(), r.sid, nowS()));
  }

  /**
   * The flow and volume sensors in use that measure a valve's water (§8): of
   * its device, else of its exact assignment target; the lowest sid when
   * several qualify. A companion that another valve in use resolves to as
   * well is nobody's: with runs of both valves overlapping, its water (or its
   * flow, for the no-flow verdict) could not be split, so such runs get no
   * liters from it rather than the same liters twice.
   */
  function companionsOf(valveSid: number): Companions {
    const rows = [...accepted.values()];
    const d = db();
    const resolve = (vSid: number): Companions => {
      const valve = rows.find((r) => r.sid === vSid);
      if (!valve) return {};
      const place = getAssignment(d, vSid);
      const samePlace = (sid: number) => {
        const a = place && getAssignment(d, sid);
        return !!a && a.garden_id === place!.garden_id && a.bed_id === place!.bed_id && a.site_object_id === place!.site_object_id;
      };
      const pick = (kind: SensorKind) => {
        const of = rows.filter((r) => r.kind === kind && r.sid !== vSid).sort((a, b) => a.sid - b.sid);
        return (valve.device_key ? of.find((r) => r.device_key === valve.device_key) : undefined)?.sid ?? of.find((r) => samePlace(r.sid))?.sid;
      };
      const out: Companions = {};
      const flow = pick("water_flow");
      const volume = pick("water_volume");
      if (flow !== undefined) out.flow = flow;
      if (volume !== undefined) out.volume = volume;
      return out;
    };
    const mine = resolve(valveSid);
    if (mine.flow === undefined && mine.volume === undefined) return mine;
    const shared = new Set<number>();
    for (const r of rows) {
      if (r.kind !== "valve" || r.sid === valveSid) continue;
      const theirs = resolve(r.sid);
      if (theirs.flow !== undefined) shared.add(theirs.flow);
      if (theirs.volume !== undefined) shared.add(theirs.volume);
    }
    const out: Companions = {};
    if (mine.flow !== undefined && !shared.has(mine.flow)) out.flow = mine.flow;
    if (mine.volume !== undefined && !shared.has(mine.volume)) out.volume = mine.volume;
    return out;
  }

  /**
   * A companion's value for the run detector: a flow's latest l/min, a meter's
   * counter base. Known while available and, for a periodic publisher, heard
   * within its staleness limit; an on-change sensor holds its value (a flow
   * of 0 does not change for days).
   */
  function companionValue(sid: number, now: number): { value: number; known: boolean } | null {
    const snap = recorder.snapshot(sid);
    if (!snap?.latest) return null;
    const value = snap.kind === "water_volume" ? snap.counterBase ?? snap.latest.value : snap.latest.value;
    const heard = Math.max(snap.lastSeen ?? snap.latest.ts, snap.latest.ts);
    const known = snap.available !== false && (!snap.reportsUnchanged || now - heard <= stalenessLimit(true, snap.expectedIntervalS));
    return { value, known };
  }

  const silentNow = (sid: number, now: number) => {
    const snap = recorder.snapshot(sid);
    return !!snap && isSilent({ kind: snap.kind, reportsUnchanged: snap.reportsUnchanged, expectedIntervalS: snap.expectedIntervalS, lastSeen: snap.lastSeen, available: snap.available, acceptedAt: snap.acceptedAt }, now);
  };

  /** The entity ids to stream: accepted ones plus the batteries linked to them. */
  function streamed(): string[] {
    const ids = new Set<string>();
    for (const r of accepted.values()) {
      if (r.source !== "ha") continue;
      ids.add(r.source_key);
      const bk = parseJson<RowConfig>(r.config, { unit: "" }).batteryKey;
      if (bk) ids.add(bk);
    }
    return [...ids];
  }
  /** The accepted MQTT and manual-topic sensors, for the MQTT source's subscriptions. */
  const acceptedMqtt = (): Iterable<AcceptedMqtt> => acceptedMqttList;
  function buildAcceptedMqtt(): AcceptedMqtt[] {
    const out: AcceptedMqtt[] = [];
    for (const r of accepted.values()) {
      if (r.source === "ha" || !r.kind) continue;
      const cfg = parseJson<RowConfig>(r.config, { unit: "" });
      if (!cfg.mqtt) continue;
      const a: AcceptedMqtt = { key: r.source_key, kind: r.kind, mapping: cfg.mqtt };
      const path = parseJson<Overrides>(r.overrides, {}).valuePath;
      if (path) a.valuePath = path;
      if (cfg.batteryKey) a.batteryKey = cfg.batteryKey;
      out.push(a);
    }
    return out;
  }
  /** After the accepted set changed: Home Assistant re-subscribes, MQTT recomputes its subscriptions. */
  const resubscribe = () => {
    ha?.setEntities(streamed());
    mqtt?.refresh();
  };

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
      runGap(r, nowS());
      return;
    }
    if (ev.type === "seen") {
      recorder.seen(r.sid, clampTs(ev.lu, acceptedAt));
      runs.confirm(r.sid);
      return;
    }
    // Initial snapshot / add: a reading only when newer than anything heard from the sensor (its
    // last value, or a later attribute-only update, which moves lu); otherwise a reconnect would
    // add a duplicate point at the reconnect time.
    if (ev.snapshot) {
      const last = recorder.lastHeard(r.sid);
      if (last !== null && ev.lu <= last) {
        const parsed = parseState(r.kind, r.value_mode, rowUnit(r), ev.state);
        if (parsed.type === "gap" && parsed.unavailable && recorder.snapshot(r.sid)?.available !== false) {
          recorder.gap(r.sid, nowS(), true);
          runGap(r, nowS());
        } else runs.confirm(r.sid);
        return;
      }
    }
    // A snapshot is the state on (re)connect, its change not witnessed: it never starts an irrigation run (§8).
    record(r, clampTs(ev.lu, acceptedAt), parseState(r.kind, r.value_mode, rowUnit(r), ev.state), { canStart: !ev.snapshot, sourceTs: ev.lc ?? ev.lu });
  }

  /** A gap of a valve or a companion, for the run detector. */
  function runGap(r: SensorRow, ts: number) {
    if (r.kind === "valve") runs.gap(r.sid, ts, nowS());
    else if (r.kind === "water_flow" || r.kind === "water_volume") runs.companionGap(r.sid, ts);
  }

  /**
   * A normalized state of an accepted, tracked sensor at `ts`: a reading, a
   * gap, or an out-of-range strike. Valves and their companions also feed the
   * run detector: `canStart` (a live change) may start a run, `sourceTs` is
   * the source's own time of the state change (Home Assistant `lc`) for a run's end.
   */
  function record(r: SensorRow, ts: number, parsed: Parsed, run: { canStart: boolean; sourceTs?: number } = { canStart: true }) {
    if (parsed.type === "value") {
      rangeStrikes.delete(r.sid);
      setRangeProblem(r, false);
      recorder.value(r.sid, ts, parsed.value);
      if (r.kind === "valve") runs.valve(r.sid, ts, parsed.value >= 1 ? 1 : 0, { canStart: run.canStart, endTs: run.sourceTs }, nowS());
      else if (r.kind === "water_flow" || r.kind === "water_volume") runs.companionValue(r.sid, ts, parsed.value);
    } else if (parsed.type === "gap") {
      recorder.gap(r.sid, ts, parsed.unavailable);
      runGap(r, ts);
    } else {
      runs.confirm(r.sid);
      const n = (rangeStrikes.get(r.sid) ?? 0) + 1;
      rangeStrikes.set(r.sid, n);
      if (n >= RANGE_STRIKES) setRangeProblem(r, true);
      recorder.seen(r.sid, ts);
    }
    if (recorder.buffered >= 1000) flush();
  }

  /** A state message of an accepted MQTT sensor (receive time; retained ones are latest-only, §4.3). */
  function mqttValue(key: string, state: string | null, retained: boolean) {
    const r = accepted.get(key);
    if (!r?.kind || !recorder.has(r.sid)) return;
    const parsed: Parsed = state === null ? { type: "gap", unavailable: false } : parseState(r.kind, r.value_mode, rowUnit(r), state);
    if (retained) {
      // Replayed on subscribe, its time unknown: shown until a live value comes, never recorded or counted as seen.
      if (parsed.type === "value") {
        retainedLatest.set(key, { value: parsed.value, ts: nowS() });
        // A valve's retained state confirms or ends a restored run, never starts one (§8).
        if (r.kind === "valve") runs.retained(r.sid, parsed.value >= 1 ? 1 : 0, recorder.snapshot(r.sid)?.lastSeen ?? null, nowS());
      }
      return;
    }
    retainedLatest.delete(key);
    record(r, clampTs(nowS(), r.accepted_at ?? startedAt), parsed);
  }

  function mqttAvailability(key: string, available: boolean) {
    const r = accepted.get(key);
    if (!r || !recorder.has(r.sid) || available) return;
    if (recorder.snapshot(r.sid)?.available !== false) {
      recorder.gap(r.sid, nowS(), true);
      runGap(r, nowS());
    }
  }

  /** Discovery changed: rows follow it (name unless renamed, device, mapping, battery link, removal), like ingestStates for Home Assistant. */
  function mqttDiscovered({ upserts, removed }: { upserts: MqttCandidate[]; removed: string[] }) {
    if (!upserts.length && !removed.length) return;
    const d = db();
    const byKey = d.prepare("SELECT * FROM sensors WHERE source_key = ?");
    const upd = d.prepare("UPDATE sensors SET name = ?, device_name = ?, device_key = ?, config = ?, removed_at = ? WHERE sid = ?");
    let changedAccepted = false;
    const now = nowS();
    d.transaction(() => {
      for (const c of upserts) {
        const r = byKey.get(c.sourceKey) as SensorRow | undefined;
        if (!r) continue;
        const ov = parseJson<Overrides>(r.overrides, {});
        const cfg = parseJson<RowConfig>(r.config, { unit: "" });
        const nextCfg = JSON.stringify({ ...cfg, batteryKey: c.batteryKey, mqtt: c.mapping });
        const name = ov.name ? r.name : c.name;
        if (name === r.name && (c.deviceName ?? null) === r.device_name && (c.deviceKey ?? null) === r.device_key && nextCfg === r.config && r.removed_at === null) continue;
        upd.run(name, c.deviceName ?? null, c.deviceKey ?? null, nextCfg, null, r.sid);
        if (r.status === "accepted") changedAccepted = true;
      }
      for (const key of removed) {
        const r = byKey.get(key) as SensorRow | undefined;
        if (!r || r.removed_at !== null) continue;
        d.prepare("UPDATE sensors SET removed_at = ? WHERE sid = ?").run(now, r.sid);
        if (r.status === "accepted") changedAccepted = true;
      }
    })();
    if (changedAccepted) loadAccepted();
  }

  function ingestEntities(event: EntitiesEvent) {
    for (const ev of cache.apply(event, nowS())) {
      if (!limiter.take("ha")) continue;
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
      const entry: CandidateEntry = { ...c, source: "ha", discoveredAt: prev?.discoveredAt ?? now };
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

  const dtoContext = (): DtoContext => ({ snapshot: (sid) => recorder.snapshot(sid), battery: batteryFor, retained: (key) => retainedLatest.get(key), now: nowS() });
  /** The candidate of a row's source key, from Home Assistant or MQTT discovery. */
  const candidateOf = (r: SensorRow): CandidateEntry | undefined => (r.source === "ha" ? candidates.get(r.source_key) : r.source === "mqtt" ? mqtt?.candidate(r.source_key) : undefined);
  function* allCandidates(): Iterable<CandidateEntry> {
    yield* candidates.values();
    if (mqtt) yield* mqtt.candidates();
  }
  const rowDto = (r: SensorRow, c: CandidateEntry | undefined, a?: AssignmentRow) => toRowDto(r, c, dtoContext(), a ?? getAssignment(db(), r.sid));
  const candidateDto = (c: CandidateEntry) => toCandidateDto(c, dtoContext());

  function batteryFor(batteryKey: string | undefined): { value: number; at: string } | undefined {
    if (!batteryKey) return undefined;
    const tracked = accepted.get(batteryKey);
    const snap = tracked ? recorder.snapshot(tracked.sid) : undefined;
    const b = snap?.latest ?? batteryLatest.get(batteryKey) ?? mqtt?.candidate(batteryKey)?.latest;
    return b ? { value: b.value, at: iso(b.ts) } : undefined;
  }

  // ---- maintenance --------------------------------------------------------

  function flush(force = false) {
    const now = nowS();
    const rows: RunRow[] = runs.pending(now, force);
    const res = recorder.flush(now, force, rows.length ? { rows: rows.length, write: (d) => writeRuns(d, rows) } : undefined);
    if (res.ok || res.dropped) runs.written(rows);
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
    mqtt?.tick(nowS());
    const now = nowS();
    runs.tick(now, (sid) => silentNow(sid, now));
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
    if (state === "connected") valvesConnected((r) => r.source === "ha");
  }

  function setMqttState(state: SourceState, detail?: SourceDetail) {
    if (mqttState?.state === state && mqttState.detail === detail) return;
    mqttState = { state, since: nowS(), detail };
    if (state === "connected") valvesConnected((r) => r.source !== "ha");
  }

  /** A source connected: restored runs of its valves must be confirmed within RESTORE_CONFIRM_S (§8). */
  function valvesConnected(ofSource: (r: SensorRow) => boolean) {
    runs.sourceConnected([...accepted.values()].filter((r) => r.kind === "valve" && ofSource(r)).map((r) => r.sid), nowS());
  }

  /** The MQTT client id: MQTT_CLIENT_ID, else `gardener-<hex>` generated once and kept in `kv` (§4.2). */
  function mqttClientId(cfg: MqttConfig): string {
    if (cfg.clientId) return cfg.clientId;
    const d = db();
    const row = d.prepare("SELECT value FROM kv WHERE key = 'mqtt_client_id'").get() as { value: string } | undefined;
    if (row) return row.value;
    const id = `gardener-${randomBytes(6).toString("hex")}`;
    d.prepare("INSERT INTO kv (key, value) VALUES ('mqtt_client_id', ?)").run(id);
    return id;
  }

  function startMqtt(cfg: MqttConfig) {
    setMqttState("connecting");
    const clientId = mqttClientId(cfg);
    const transport = opts.mqttTransport ? opts.mqttTransport(cfg, clientId) : createMqttTransport({ config: cfg, clientId, log, ...opts.mqttOptions });
    const source = createMqttSource({
      config: cfg,
      transport,
      now: nowS,
      hooks: {
        accepted: acceptedMqtt,
        value: mqttValue,
        availability: mqttAvailability,
        discovered: mqttDiscovered,
        log,
      },
    });
    const handle = guarded("ingest", (topic: string, payload: Uint8Array, retained: boolean) => source.handle(topic, payload, retained));
    transport.onMessage((topic, payload, retained) => {
      // Classified by topic alone, before decoding: unknown topics take no token,
      // retained discovery configs on connect have their own bucket.
      const kind = source.classify(topic);
      // Discovery is charged by size: parsing a config costs about its bytes (a 16 KB device config is ~100 small ones).
      if (!kind || !(kind === "discovery" ? limiter.take("mqtt", "mqtt-discovery", Math.max(256, payload.length)) : limiter.take("mqtt"))) return;
      handle(topic, payload, retained);
      if (recorder.buffered >= 1000) guarded("flush", () => flush())();
    });
    transport.onStatus((state, detail) => setMqttState(state, detail));
    mqtt = source;
    source.refresh();
  }

  // ---- service ------------------------------------------------------------

  let stopping: Promise<void> | null = null;
  async function stopOnce() {
    ha?.stop();
    ha = null;
    const m = mqtt;
    mqtt = null;
    try {
      await m?.close();
    } catch {
      // closing anyway
    }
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
    if (row) return { row, cand: candidateOf(row) };
    const source: SensorSource | null = id.startsWith("ha-") ? "ha" : id.startsWith("mq-") ? "mqtt" : null;
    if (source === "ha") for (const c of candidates.values()) if (sensorId("ha", c.sourceKey) === id) return { cand: c };
    if (source === "mqtt" && mqtt) for (const c of mqtt.candidates()) if (sensorId("mqtt", c.sourceKey) === id) return { cand: c };
    return null;
  }


  const api: IotService = {
    start() {
      stopping = null;
      startedAt = nowS();
      lastHour = Math.floor(startedAt / HOUR);
      loadAccepted();
      // Valves last: a restored run reads its companions' state (the meter's counter base) from the recorder.
      for (const r of [...accepted.values()].sort((x, y) => Number(x.kind === "valve") - Number(y.kind === "valve"))) trackRow(r, false);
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
      if (config.mqtt) startMqtt(config.mqtt);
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
      if (discover) mqtt?.openWindow(nowS());
      const want = new Set<SensorStatus>(statuses?.length ? statuses : ["pending", "accepted"]);
      const rows = allRows();
      const assignments = allAssignments(db());
      const byKey = new Map(rows.map((r) => [r.source_key, r]));
      const sensors: SensorDto[] = [];
      for (const r of rows) if (want.has(r.status)) sensors.push(toRowDto(r, candidateOf(r), dtoContext(), assignments.get(r.sid)));
      if (want.has("pending")) for (const c of allCandidates()) if (!byKey.has(c.sourceKey)) sensors.push(candidateDto(c));
      sensors.sort((a, b) => (a.device?.name ?? a.name).localeCompare(b.device?.name ?? b.name) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

      const sources: SourceStatus[] = [];
      if (haState) {
        const s: SourceStatus = { kind: "ha", state: haState.state, since: iso(haState.since) };
        const detail = storageError ? "storage_error" : haState.detail ?? (skipped > 0 ? "too_many_entities" : undefined);
        if (detail) s.detail = detail;
        const dropped = limiter.dropped("ha");
        if (dropped) s.dropped = dropped;
        if (skipped) s.skipped = skipped;
        sources.push(s);
      }
      if (mqttState && config.mqtt) {
        const s: SourceStatus = { kind: "mqtt", state: mqttState.state, since: iso(mqttState.since) };
        const mqttSkipped = mqtt?.skipped ?? 0;
        const detail = storageError ? "storage_error" : mqttState.detail ?? (mqttSkipped > 0 ? "too_many_entities" : undefined);
        if (detail) s.detail = detail;
        const dropped = limiter.dropped("mqtt");
        if (dropped) s.dropped = dropped;
        if (mqttSkipped) s.skipped = mqttSkipped;
        if (config.mqtt.topics) s.topics = [...config.mqtt.topics];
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
      if (!row && cand?.mapping) cfg.mqtt = cand.mapping;
      const source: SensorSource = row?.source ?? cand?.source ?? "ha";
      const curKind: SensorKind | null = row ? row.kind : cand!.kind;
      const curUnit = ov.unit ?? cfg.unit;
      const curMode: SensorValueMode = row ? row.value_mode : cand!.valueMode;
      const curStatus: SensorStatus = row?.status ?? "pending";

      const kind = input.kind ?? curKind;
      const unit = input.unit ?? curUnit;
      const mode: SensorValueMode = input.valueMode ?? (input.kind && input.kind !== curKind ? KIND_VALUE_MODES[input.kind][0] : curMode);
      if (input.valuePath !== undefined) {
        // A path replaces a discovery template; Home Assistant has none, and a manual topic's path is part of what it is.
        if (source !== "mqtt") throw new IotError(400, "invalid", "A JSON path is only possible for a sensor from MQTT discovery");
        if (input.valuePath.trim()) {
          try {
            compilePath(input.valuePath.trim());
          } catch (err) {
            if (err instanceof TemplateError) throw new IotError(400, "invalid", "The JSON path is not readable (use a.b, a[0] or ['key'], at most 4 levels)");
            throw err;
          }
        }
      }
      const curPath = ov.valuePath;
      const pathChanges = input.valuePath !== undefined && (input.valuePath.trim() || undefined) !== curPath;
      const meaningChanges = (input.kind !== undefined && input.kind !== curKind) || (input.unit !== undefined && input.unit !== curUnit) || (input.valueMode !== undefined && input.valueMode !== curMode) || pathChanges;
      if (curStatus === "accepted" && meaningChanges && input.status !== "ignored") {
        throw new IotError(409, "locked", "Kind, unit, value mode and JSON path of a sensor in use cannot change; ignore it first");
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
      if (input.valuePath !== undefined) {
        const path = input.valuePath.trim();
        if (path) nextOv.valuePath = path;
        else delete nextOv.valuePath;
      }
      if (input.name !== undefined) {
        const name = input.name.trim();
        if (name) nextOv.name = name;
        else delete nextOv.name;
      }
      const sourceName = cand?.name ?? row?.name ?? id;
      const name = nextOv.name ?? (input.name !== undefined ? sourceName : row?.name ?? sourceName);
      const problem = effectiveProblem(kind, unit, cfg, nextOv, row?.problem ?? null);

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
          // HA sensors are on-change (§4.1); MQTT publishers are periodic (they report unchanged values).
          const info = d.prepare(`INSERT INTO sensors (id, source, source_key, status, kind, medium, value_mode, name, device_name, device_key, config, overrides,
            reports_unchanged, problem, discovered_at, accepted_at, ignored_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            id, source, c.sourceKey, status, kind, medium, mode, name, c.deviceName ?? null, c.deviceKey ?? null, JSON.stringify(cfg), JSON.stringify(nextOv),
            source === "ha" ? 0 : 1, storedProblem, c.discoveredAt, accepting ? now : null, status === "ignored" ? now : null,
          );
          sid = Number(info.lastInsertRowid);
        }
      })();

      if (accepting) {
        loadAccepted();
        trackRow(rowById(id)!, true);
        resubscribe();
      } else if (status === "ignored" && curStatus === "accepted") {
        runs.untrack(sid!, now);
        recorder.untrack(sid!, now);
        rangeStrikes.delete(sid!);
        loadAccepted();
        resubscribe();
      } else if (status === "accepted") {
        loadAccepted();
      }
      const fresh = rowById(id)!;
      return rowDto(fresh, candidateOf(fresh));
    },

    createTopic(input) {
      const cfgMqtt = config.mqtt;
      if (!cfgMqtt || !mqtt) throw new IotError(503, "no_mqtt", "MQTT is not configured on the server (MQTT_URL)");
      const topic = input.topic;
      if (!isTopicName(topic)) throw new IotError(400, "invalid", "A topic without + or #, at most 256 bytes");
      if (!cfgMqtt.topics || !allowedTopic(cfgMqtt.topics, topic)) throw new IotError(403, "topic_not_allowed", "The topic is not inside MQTT_TOPICS on the server");
      const path = input.valuePath?.trim() || undefined;
      if (path) {
        try {
          compilePath(path);
        } catch (err) {
          if (err instanceof TemplateError) throw new IotError(400, "invalid", "The JSON path is not readable (use a.b, a[0] or ['key'], at most 4 levels)");
          throw err;
        }
      }
      const kind = input.kind;
      const unit = kind === "valve" ? "" : input.unit;
      if (kind !== "valve" && !acceptsUnit(kind, unit)) throw new IotError(422, "unit", "This unit is not accepted for the kind");
      const mode = input.valueMode ?? KIND_VALUE_MODES[kind][0];
      if (!KIND_VALUE_MODES[kind].includes(mode)) throw new IotError(400, "invalid", "This value mode is not possible for the kind");
      const name = input.name.trim();
      if (!name) throw new IotError(400, "invalid", "A name is needed");
      // `#` cannot occur in a topic name, so `topic#path` is unambiguous.
      const sourceKey = `topic:${topic}${path ? `#${path}` : ""}`;
      const d = db();
      if (d.prepare("SELECT 1 FROM sensors WHERE source_key = ?").get(sourceKey)) throw new IotError(409, "exists", "This topic (with this path) is already a sensor");
      const { n } = d.prepare("SELECT count(*) AS n FROM sensors WHERE status = 'accepted'").get() as { n: number };
      if (n >= config.maxSensors) throw new IotError(409, "limit", `At most ${config.maxSensors} sensors can be in use`);
      const now = nowS();
      const mapping: MqttMapping = { component: "topic", stateTopic: topic };
      if (path) mapping.valuePath = path;
      const id = sensorId("topic", sourceKey);
      d.prepare(`INSERT INTO sensors (id, source, source_key, status, kind, medium, value_mode, name, config, overrides, reports_unchanged, discovered_at, accepted_at)
        VALUES (?, 'topic', ?, 'accepted', ?, ?, ?, ?, ?, '{}', 1, ?, ?)`).run(
        id, sourceKey, kind, input.medium ?? null, mode, name, JSON.stringify({ unit, mqtt: mapping } satisfies RowConfig), now, now,
      );
      loadAccepted();
      trackRow(rowById(id)!, true);
      resubscribe();
      return rowDto(rowById(id)!, undefined);
    },

    remove(id) {
      const target = knownTarget(id);
      if (!target) throw new IotError(404, "not_found", "Unknown sensor");
      const { row } = target;
      if (row?.source === "topic") {
        const now = nowS();
        runs.untrack(row.sid, now);
        runs.forget([row.sid]);
        recorder.untrack(row.sid, now);
        recorder.purge([row.sid], now);
        rangeStrikes.delete(row.sid);
        retainedLatest.delete(row.source_key);
        const d = db();
        d.transaction(() => {
          d.prepare("DELETE FROM readings_raw WHERE sid = ?").run(row.sid);
          d.prepare("DELETE FROM readings_hourly WHERE sid = ?").run(row.sid);
          d.prepare("DELETE FROM irrigation_runs WHERE sid = ?").run(row.sid);
          d.prepare("DELETE FROM sensor_assignments WHERE sid = ?").run(row.sid);
          d.prepare("DELETE FROM sensors WHERE sid = ?").run(row.sid);
        })();
        loadAccepted();
        resubscribe();
        return;
      }
      // A discovered sensor would come back with the next discovery: it is ignored instead, its readings deleted.
      if (row?.status !== "ignored") api.patch(id, { status: "ignored" });
      api.purge({ ids: [id] });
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
      // An open run of a purged valve is dropped with its rows; a run whose meter was purged starts a new base.
      runs.forget(sids);
      d.transaction(() => {
        const delRaw = d.prepare("DELETE FROM readings_raw WHERE sid = ?");
        const delHour = d.prepare("DELETE FROM readings_hourly WHERE sid = ?");
        const delRuns = d.prepare("DELETE FROM irrigation_runs WHERE sid = ?");
        const base = d.prepare("UPDATE sensors SET counter_base = NULL WHERE sid = ?");
        for (const sid of sids) {
          deleted += delRaw.run(sid).changes + delHour.run(sid).changes;
          delRuns.run(sid);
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

    runs({ from, to, gardenId }) {
      const d = db();
      const limit = IOT_LIMITS.runsPerAnswer;
      const now = nowS();
      const byKey = new Map<string, RunRow & { sensorId: string }>();
      for (const r of queryRuns(d, from, to, limit, gardenId)) byKey.set(`${r.sid}:${r.started}`, r);
      // What the detector holds and the last flush has not written yet (a run that started seconds ago, the liters so far).
      const idOf = d.prepare("SELECT id FROM sensors WHERE sid = ?");
      for (const r of runs.live(now)) {
        if (r.started >= to || (r.ended !== null && r.ended < from)) continue;
        if (gardenId !== undefined && getAssignment(d, r.sid)?.garden_id !== gardenId) continue;
        const row = idOf.get(r.sid) as { id: string } | undefined;
        if (row) byKey.set(`${r.sid}:${r.started}`, { ...r, sensorId: row.id });
      }
      const list = [...byKey.values()].sort((a, b) => b.started - a.started || a.sensorId.localeCompare(b.sensorId)).slice(0, limit);
      return {
        runs: list.map((r) => {
          const dto: IrrigationRunDto = { sensorId: r.sensorId, started: iso(r.started), outcome: r.outcome };
          if (r.ended !== null) dto.ended = iso(r.ended);
          if (r.liters !== null) dto.liters = r.liters;
          return dto;
        }),
      };
    },

    has: (id) => knownTarget(id) !== null,
    flush,
    tick,
    ingestStates,
    ingestEntities,
  };
  return api;
}
