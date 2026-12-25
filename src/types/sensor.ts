/**
 * The sensor API's types and literal lists (docs/design/iot.md §3.1, §7.1),
 * the app's copy of `backend/src/iot/types.ts`. The backend is built on its
 * own and cannot share the file; `src/test/sensorTypesParity.test.ts` checks
 * that both declare the same lists and shapes. Change both files together.
 */

export const SENSOR_KINDS = [
  "soil_moisture", // %, the sensor's own 0–100 scale
  "temperature", // °C; medium says where
  "humidity", // % relative humidity
  "rain", // mm; counter or amount per message (§3.3)
  "rain_rate", // mm/h
  "battery", // %
  "water_volume", // l; counter of a water meter
  "water_flow", // l/min
  "valve", // 0 = closed, 1 = open
] as const;
export type SensorKind = (typeof SENSOR_KINDS)[number];

export const SENSOR_MEDIA = ["air", "soil", "water"] as const;
export type SensorMedium = (typeof SENSOR_MEDIA)[number];

/**
 * gauge: a level, time-weighted means. counter: total since a reset, hourly
 * rows hold deltas. amount: each message is a quantity that fell since the
 * previous one (summed per hour).
 */
export const VALUE_MODES = ["gauge", "counter", "amount"] as const;
export type SensorValueMode = (typeof VALUE_MODES)[number];

export const SENSOR_STATUSES = ["pending", "accepted", "ignored"] as const;
export type SensorStatus = (typeof SENSOR_STATUSES)[number];

export const SENSOR_SOURCES = ["ha", "mqtt", "topic"] as const;
export type SensorSource = (typeof SENSOR_SOURCES)[number];

export const SENSOR_PROBLEMS = ["unit", "value_mode", "template", "range"] as const;
export type SensorProblem = (typeof SENSOR_PROBLEMS)[number];

export const SOURCE_STATES = ["connecting", "connected", "backoff", "auth_failed", "error"] as const;
export type SourceState = (typeof SOURCE_STATES)[number];

/** Fixed detail keys; never a raw error text (it could carry a URL or a token). */
export const SOURCE_DETAILS = ["tls", "dns", "refused", "too_many_entities", "storage_error"] as const;
export type SourceDetail = (typeof SOURCE_DETAILS)[number];

/** The canonical unit each kind is stored and returned in (§3.2). */
export const CANONICAL_UNITS: Record<SensorKind, string> = {
  soil_moisture: "%",
  temperature: "°C",
  humidity: "%",
  rain: "mm",
  rain_rate: "mm/h",
  battery: "%",
  water_volume: "L",
  water_flow: "L/min",
  valve: "",
};

/**
 * The input units the server converts per kind (§3.2), in the order the
 * accept dialog offers them. Aliases (`C`, `F`, `ºC`, `l`) are accepted on
 * ingest too, but not offered.
 */
export const UNIT_CHOICES: Record<SensorKind, readonly string[]> = {
  soil_moisture: ["%"],
  temperature: ["°C", "°F", "K"],
  humidity: ["%"],
  rain: ["mm", "cm", "in"],
  rain_rate: ["mm/h", "in/h"],
  battery: ["%"],
  water_volume: ["L", "mL", "m³", "gal", "ft³"],
  water_flow: ["L/min", "L/h", "m³/h", "gal/min"],
  valve: [""],
};

/** The value modes a kind may have (§3.3); the first is its default. */
export const KIND_VALUE_MODES: Record<SensorKind, readonly SensorValueMode[]> = {
  soil_moisture: ["gauge"],
  temperature: ["gauge"],
  humidity: ["gauge"],
  rain: ["counter", "amount"],
  rain_rate: ["gauge"],
  battery: ["gauge"],
  water_volume: ["counter"],
  water_flow: ["gauge"],
  valve: ["gauge"],
};

export interface SourceStatus {
  kind: "ha" | "mqtt";
  state: SourceState;
  /** ISO time of the last state change. */
  since: string;
  detail?: SourceDetail;
  /** Messages dropped by the ingest limit in the last hour. */
  dropped?: number;
  /** Candidates not kept because the source offered more than the cap (§4.1). */
  skipped?: number;
  /** MQTT only: the MQTT_TOPICS allowlist; manual topics ("Add topic") are possible only when it is set (§4.4, §9.2). */
  topics?: string[];
}

export interface SensorDto {
  /** ^(ha|mq|tp)-[0-9a-f]{16}$ */
  id: string;
  source: SensorSource;
  status: SensorStatus;
  kind: SensorKind | null;
  suggestedKind?: SensorKind;
  medium?: SensorMedium;
  valueMode: SensorValueMode;
  name: string;
  device?: { name: string; key: string };
  /** Entity id or state topic. */
  origin: string;
  /** Canonical unit (§3.2) of `latest`; the source's unit stays server-side. */
  unit: string;
  /** The unit the source reports in (shown in the accept dialog), when known. */
  sourceUnit?: string;
  /**
   * `retained`: an MQTT value the broker replayed on subscribe (§4.3). Its
   * real time is unknown (`at` is when Gardener received it), so it is shown
   * as "last reported value" without an age and never counts as fresh.
   */
  latest?: { value: number; at: string; retained?: true };
  /** Last message of any kind (for on-change HA sensors: the last change). */
  lastSeenAt?: string;
  /** Past it the value is shown with its age and ignored by alerts (§5.3). */
  staleAfter?: string;
  /** Persisted median gap between seen times (§5.3); absent until known. */
  expectedIntervalS?: number;
  reportsUnchanged: boolean;
  available?: boolean;
  /** Server-side rule, §10.2. */
  silent: boolean;
  battery?: { value: number; at: string };
  problem?: SensorProblem;
  assignment?: AssignmentDto;
  removed?: boolean;
}

export interface AssignmentDto {
  gardenId: string;
  bedId?: string;
  siteObjectId?: string;
  assignedAt: string;
  dryBelowPct?: number;
  orphaned?: boolean;
}

/** Body of POST /api/sensors: a manual MQTT topic (§4.5), created in use. */
export interface TopicRequest {
  /** A topic without wildcards inside MQTT_TOPICS. */
  topic: string;
  kind: SensorKind;
  unit: string;
  name: string;
  medium?: SensorMedium;
  /** Path into a JSON payload (`a.b`, `a[0]`, `['key']`); absent: the payload is the value. */
  valuePath?: string;
  valueMode?: SensorValueMode;
}

/** Body of PUT /api/sensors/:id/assignment: exactly one target (§6.2, §7.2). */
export interface AssignmentRequest {
  gardenId: string;
  bedId?: string;
  siteObjectId?: string;
  /** 1–99, soil moisture sensors only. */
  dryBelowPct?: number;
}

export interface SensorListDto {
  sources: SourceStatus[];
  sensors: SensorDto[];
  limits: { maxSensors: number; accepted: number };
}

export const RESOLUTIONS = ["raw", "hour", "day"] as const;
export type Resolution = (typeof RESOLUTIONS)[number];

export interface SeriesDto {
  id: string;
  resolution: Resolution;
  valueMode: SensorValueMode;
  /**
   * raw: [t, value] (step function; the first point may be the last value before `from`, §5.3).
   * hour/day gauge: [t, mean, min, max, coverage 0..1]. hour/day counter/amount: [t, sum].
   * t = ISO bucket start; gaps are absent buckets.
   */
  points: readonly (readonly (string | number)[])[];
}

/**
 * Outcome of an irrigation run (§8). An open run (no `ended`) is `running`,
 * or already `no_flow` / `too_long` (shown as running with the problem); a
 * closed one is `ok`, `no_flow`, `too_long` or `offline`.
 */
export const RUN_OUTCOMES = ["running", "ok", "no_flow", "too_long", "offline"] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

/** One irrigation run of a valve (§8): GET /api/sensors/runs, newest first. */
export interface IrrigationRunDto {
  sensorId: string;
  /** ISO; with `sensorId` the run's identity (a reopened run keeps it). */
  started: string;
  /** Absent while the valve is open. */
  ended?: string;
  /** From the volume companion, else the flow companion; so far while running. Absent without either, or when another valve's run overlapped on the same companion. */
  liters?: number;
  outcome: RunOutcome;
  /**
   * An `offline` run whose end was never witnessed and nothing after its start
   * was heard (no valve message, no companion report): `ended` equals
   * `started` as a placeholder, so no duration can be shown.
   */
  endUnknown?: true;
}

export interface RunsDto {
  runs: IrrigationRunDto[];
}

/** Stable `code` values of `{ error, code }` answers. */
export const SENSOR_ERROR_CODES = [
  "invalid", "not_found", "unknown_sensor", "limit", "unit", "unresolved", "locked",
  "bad_range", "bad_tz", "too_many_points", "rate_limited", "not_accepted",
  "topic_not_allowed", "exists", "no_mqtt",
] as const;
export type SensorErrorCode = (typeof SENSOR_ERROR_CODES)[number];
