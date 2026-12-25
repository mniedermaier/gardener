import { assignmentDto, type AssignmentRow } from "./assignments.js";
import { sensorId, type Candidate } from "./classify.js";
import type { MqttMapping } from "./discovery.js";
import { acceptsUnit } from "./normalize.js";
import { isSilent, stalenessLimit } from "./silent.js";
import type { TrackSnapshot } from "./store.js";
import { CANONICAL_UNITS, type SensorDto, type SensorKind, type SensorMedium, type SensorProblem, type SensorStatus, type SensorValueMode } from "./types.js";

/**
 * The sensors table's rows and the in-memory candidates as SensorDto
 * (docs/design/iot.md §7.1): problem, staleness and silent verdict. Pure:
 * the service passes what the recorder knows through DtoContext.
 */

export interface Overrides {
  name?: string;
  kind?: SensorKind;
  unit?: string;
  valueMode?: SensorValueMode;
  /** MQTT discovery: a JSON path instead of an unsupported value_template. */
  valuePath?: string;
}

export interface RowConfig {
  unit: string;
  batteryKey?: string;
  /** The candidate's own problem (unit / value_mode), kept so an override can resolve it. */
  sourceProblem?: SensorProblem;
  /** MQTT discovery and manual topics: how the value is read (§4.5, §4.6). */
  mqtt?: MqttMapping;
}

export interface SensorRow {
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

export interface CandidateEntry extends Candidate {
  /** Absent: Home Assistant. */
  source?: "ha" | "mqtt";
  mapping?: MqttMapping;
  discoveredAt: number;
  /** `retained`: replayed by the broker on subscribe, its time unknown. */
  latest?: { value: number; ts: number; retained?: true };
  available?: boolean;
}

/** What the DTOs need from the running service. */
export interface DtoContext {
  snapshot(sid: number): TrackSnapshot | undefined;
  /** The latest value of a linked battery. */
  battery(batteryKey: string | undefined): { value: number; at: string } | undefined;
  /** The latest retained MQTT value of an accepted sensor (shown until a value is recorded). */
  retained?(sourceKey: string): { value: number; ts: number } | undefined;
  /** Unix seconds. */
  now: number;
}

export const iso = (s: number) => new Date(s * 1000).toISOString();
/** A latest value for the DTO; a retained one keeps its mark. */
const latestDto = (l: { value: number; ts: number; retained?: true }, retained = l.retained): NonNullable<SensorDto["latest"]> =>
  retained ? { value: l.value, at: iso(l.ts), retained: true } : { value: l.value, at: iso(l.ts) };
export const parseJson = <T>(s: string | null, fallback: T): T => {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

export function effectiveProblem(kind: SensorKind | null, unit: string, cfg: Pick<RowConfig, "sourceProblem" | "mqtt">, ov: Overrides, stored: SensorProblem | null): SensorProblem | undefined {
  if (stored === "range") return "range";
  if (kind && kind !== "valve" && !acceptsUnit(kind, unit)) return "unit";
  if (cfg.sourceProblem === "value_mode" && kind === "rain" && !ov.valueMode) return "value_mode";
  if (cfg.mqtt?.templateUnsupported && !ov.valuePath) return "template";
  return undefined;
}

/** Where the value comes from, as shown: the entity id, the state topic, or the manual topic with its path. */
function originOf(sourceKey: string, mapping: MqttMapping | undefined): string {
  if (!mapping) return sourceKey;
  return mapping.valuePath ? `${mapping.stateTopic} › ${mapping.valuePath}` : mapping.stateTopic;
}

export function rowDto(r: SensorRow, c: CandidateEntry | undefined, ctx: DtoContext, assignment?: AssignmentRow): SensorDto {
  const ov = parseJson<Overrides>(r.overrides, {});
  const cfg = parseJson<RowConfig>(r.config, { unit: "" });
  const unit = ov.unit ?? cfg.unit;
  const kind = r.kind;
  const snap = ctx.snapshot(r.sid);
  const dto: SensorDto = {
    id: r.id,
    source: r.source,
    status: r.status,
    kind,
    valueMode: r.value_mode,
    name: r.name,
    origin: originOf(r.source_key, cfg.mqtt),
    unit: kind ? CANONICAL_UNITS[kind] : c?.suggestedKind ? CANONICAL_UNITS[c.suggestedKind] : "",
    reportsUnchanged: r.reports_unchanged === 1,
    silent: false,
  };
  if (!kind && c?.suggestedKind) dto.suggestedKind = c.suggestedKind;
  if (r.medium) dto.medium = r.medium;
  if (r.device_key) dto.device = { name: r.device_name ?? r.device_key, key: r.device_key };
  if (unit) dto.sourceUnit = unit;
  const problem = effectiveProblem(kind ?? c?.suggestedKind ?? null, unit, cfg, ov, r.problem);
  if (problem) dto.problem = problem;
  if (r.removed_at !== null) dto.removed = true;
  if (assignment) dto.assignment = assignmentDto(assignment);
  const battery = ctx.battery(cfg.batteryKey ?? c?.batteryKey);
  if (battery) dto.battery = battery;

  if (r.status === "accepted" && snap) {
    const interval = snap.expectedIntervalS;
    const retained = ctx.retained?.(r.source_key);
    if (snap.latest) dto.latest = { value: snap.latest.value, at: iso(snap.latest.ts) };
    // Before the first recorded value: a retained MQTT state, else the source's value from discovery.
    else if (retained) dto.latest = latestDto(retained, true);
    else if (c?.latest) dto.latest = latestDto(c.latest);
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
      ctx.now,
    );
  } else if (c?.latest) {
    dto.latest = latestDto(c.latest);
    if (c.available !== undefined) dto.available = c.available;
  } else if (r.last_value !== null && r.last_ts !== null) {
    dto.latest = { value: r.last_value, at: iso(r.last_ts) };
  }
  return dto;
}

export function candidateDto(c: CandidateEntry, ctx: DtoContext): SensorDto {
  const kind = c.kind;
  const source = c.source ?? "ha";
  const dto: SensorDto = {
    id: sensorId(source, c.sourceKey),
    source,
    status: "pending",
    kind,
    valueMode: c.valueMode,
    name: c.name,
    origin: originOf(c.sourceKey, c.mapping),
    unit: CANONICAL_UNITS[(kind ?? c.suggestedKind) as SensorKind] ?? "",
    reportsUnchanged: source !== "ha",
    silent: false,
  };
  if (c.suggestedKind) dto.suggestedKind = c.suggestedKind;
  if (c.deviceKey) dto.device = { name: c.deviceName ?? c.deviceKey, key: c.deviceKey };
  if (c.unit) dto.sourceUnit = c.unit;
  const problem = c.problem ?? (c.mapping?.templateUnsupported ? "template" : undefined);
  if (problem) dto.problem = problem;
  if (c.latest) dto.latest = latestDto(c.latest);
  if (c.available !== undefined) dto.available = c.available;
  const battery = ctx.battery(c.batteryKey);
  if (battery) dto.battery = battery;
  return dto;
}
