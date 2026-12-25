import { createHash } from "node:crypto";
import { IOT_LIMITS } from "../limits.js";
import { acceptsUnit } from "./normalize.js";
import type { SensorKind, SensorProblem, SensorValueMode } from "./types.js";

/**
 * Which Home Assistant entities are sensors for the garden, and what kind
 * (docs/design/iot.md §4.1, §3.3, §11.3). Pure; shared with MQTT discovery
 * in PR 4.
 */

export interface HaEntityState {
  entity_id: string;
  state: unknown;
  attributes?: Record<string, unknown>;
  last_changed?: string;
  last_updated?: string;
}

export interface Candidate {
  /** entity_id (unique per source). */
  sourceKey: string;
  name: string;
  deviceName?: string;
  deviceKey?: string;
  /** Null when only a suggestion is possible (no device class). */
  kind: SensorKind | null;
  suggestedKind?: SensorKind;
  /** The unit the source reports in ("" for valves). */
  unit: string;
  valueMode: SensorValueMode;
  problem?: SensorProblem;
  /** The battery candidate of the same device, by source key (§4.1). */
  batteryKey?: string;
}

const DEVICE_CLASS_KIND: Record<string, SensorKind> = {
  moisture: "soil_moisture",
  temperature: "temperature",
  humidity: "humidity",
  precipitation: "rain",
  precipitation_intensity: "rain_rate",
  battery: "battery",
  water: "water_volume",
  volume: "water_volume",
  volume_flow_rate: "water_flow",
};

const MOISTURE_NAME = /soil|moist|feucht|humed|humid|fukt/i;
const VALVE_NAME = /valve|irrigation|sprinkler|ventil|bewässer|riego|arros|bevattn/i;

/** Control characters out, whitespace folded, cut to `max` characters. */
export function cleanText(value: unknown, max: number): string {
  // eslint-disable-next-line no-control-regex
  const text = String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  return [...text].slice(0, max).join("");
}

/** A device key within the cap: longer ones are hashed (§11.3). */
export function capDeviceKey(key: string): string {
  if (key.length <= IOT_LIMITS.deviceKeyChars) return key;
  return `h-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
}

/**
 * The device stem of an entity id: Home Assistant names an entity
 * `<domain>.<device>_<what>` by default, so `sensor.plant_1_moisture` and
 * `sensor.plant_1_battery` share the stem `plant_1`. States carry no device id
 * (that needs the entity registry, which is not on the allowlist), so this
 * heuristic groups rows and links batteries (decided while implementing PR 1).
 */
const SUFFIXES = [
  "soil_moisture", "moisture", "temperature", "temp", "humidity", "battery_level", "battery", "batterie",
  "precipitation_intensity", "precipitation", "rain_rate", "rain", "water_volume", "volume_flow_rate",
  "flow_rate", "flow", "water", "volume", "valve", "irrigation", "soil_temperature", "air_temperature",
];
export function deviceStem(entityId: string): string | undefined {
  const objectId = entityId.slice(entityId.indexOf(".") + 1);
  for (const suffix of SUFFIXES) {
    if (objectId.endsWith(`_${suffix}`) && objectId.length > suffix.length + 1) return objectId.slice(0, -(suffix.length + 1));
  }
  return undefined;
}

/** The friendly name without its trailing kind word ("Plant 1 Moisture" → "Plant 1"), if the rest is not empty. */
function deviceNameFrom(name: string): string | undefined {
  const m = /^(.+?)\s+(soil moisture|moisture|temperature|humidity|battery|precipitation|rain|flow|volume|valve|bodenfeuchte|feuchtigkeit|temperatur|batterie)$/i.exec(name);
  return m ? m[1] : undefined;
}

/** One entity as a candidate, or null when it is not relevant or its id is too long. */
export function classifyEntity(entity: HaEntityState): Candidate | null {
  const id = entity.entity_id;
  if (typeof id !== "string" || id.length > IOT_LIMITS.sourceKeyChars || !/^[a-z0-9_]+\.[a-z0-9_]+$/.test(id)) return null;
  const domain = id.slice(0, id.indexOf("."));
  const attrs = entity.attributes ?? {};
  const rawName = cleanText(attrs.friendly_name ?? id, IOT_LIMITS.nameChars) || id;
  const deviceClass = typeof attrs.device_class === "string" ? attrs.device_class : undefined;
  const stateClass = typeof attrs.state_class === "string" ? attrs.state_class : undefined;
  const rawUnit = typeof attrs.unit_of_measurement === "string" ? attrs.unit_of_measurement : "";
  const unitTooLong = rawUnit.length > IOT_LIMITS.unitChars;
  const unit = unitTooLong ? "" : cleanText(rawUnit, IOT_LIMITS.unitChars);

  let kind: SensorKind | null = null;
  let suggestedKind: SensorKind | undefined;
  if (domain === "valve") kind = "valve";
  else if (domain === "switch") {
    if (!VALVE_NAME.test(rawName) && !VALVE_NAME.test(id)) return null;
    kind = "valve";
  } else if (domain === "sensor") {
    if (deviceClass && DEVICE_CLASS_KIND[deviceClass]) kind = DEVICE_CLASS_KIND[deviceClass];
    else if (!deviceClass && unit === "%" && (MOISTURE_NAME.test(rawName) || MOISTURE_NAME.test(id))) suggestedKind = "soil_moisture";
    else return null;
  } else return null;

  let valueMode: SensorValueMode = "gauge";
  let problem: SensorProblem | undefined;
  if (kind === "rain") {
    // Without total/total_increasing it is ambiguous (§3.3): counter until the user chooses.
    valueMode = "counter";
    if (stateClass !== "total" && stateClass !== "total_increasing") problem = "value_mode";
  } else if (kind === "water_volume") valueMode = "counter";

  const unitKind = kind ?? suggestedKind;
  if (unitKind && unitKind !== "valve" && (unitTooLong || !acceptsUnit(unitKind, unit))) problem = "unit";

  const stem = deviceStem(id);
  const candidate: Candidate = { sourceKey: id, name: rawName, kind, unit: unitKind === "valve" ? "" : unit, valueMode };
  if (suggestedKind) candidate.suggestedKind = suggestedKind;
  if (problem) candidate.problem = problem;
  if (stem) {
    candidate.deviceKey = capDeviceKey(stem);
    const dn = deviceNameFrom(rawName);
    if (dn) candidate.deviceName = dn;
  }
  return candidate;
}

export interface ClassifyResult {
  candidates: Candidate[];
  /** Relevant entities beyond the cap. */
  skipped: number;
}

/**
 * All relevant entities of a `get_states` answer, at most `cap`, with each
 * battery linked to the other candidates of its device.
 */
export function classifyStates(states: readonly unknown[], cap: number = IOT_LIMITS.candidates): ClassifyResult {
  const candidates: Candidate[] = [];
  let skipped = 0;
  for (const s of states) {
    if (!s || typeof s !== "object") continue;
    const c = classifyEntity(s as HaEntityState);
    if (!c) continue;
    if (candidates.length >= cap) {
      skipped++;
      continue;
    }
    candidates.push(c);
  }
  const batteryByDevice = new Map<string, string>();
  for (const c of candidates) if (c.kind === "battery" && c.deviceKey) batteryByDevice.set(c.deviceKey, c.sourceKey);
  for (const c of candidates) {
    if (c.kind !== "battery" && c.deviceKey && batteryByDevice.has(c.deviceKey)) c.batteryKey = batteryByDevice.get(c.deviceKey);
  }
  return { candidates, skipped };
}

/** The public id: source prefix + 16 hex of sha256(source key) (§5.2). */
export function sensorId(source: "ha" | "mqtt" | "topic", sourceKey: string): string {
  const prefix = source === "ha" ? "ha" : source === "mqtt" ? "mq" : "tp";
  return `${prefix}-${createHash("sha256").update(`${source}\n${sourceKey}`).digest("hex").slice(0, 16)}`;
}

/** The medium suggested from a name (§3.1). */
export function suggestMedium(name: string): "soil" | undefined {
  return /soil|boden|sol|suelo|jord/i.test(name) ? "soil" : undefined;
}
