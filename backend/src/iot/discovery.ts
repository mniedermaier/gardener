import { IOT_LIMITS } from "../limits.js";
import { capDeviceKey, classifyDescriptor, cleanText, type Candidate } from "./classify.js";
import { tryCompile } from "./template.js";
import { allowedTopic, isTopicName, topicBytes } from "./topics.js";

/**
 * Home Assistant MQTT discovery (docs/design/iot.md §4.6), pure:
 * abbreviations, `~` substitution, single-component configs
 * (`<prefix>/<component>/[<node>/]<object>/config`) and device discovery
 * (`<prefix>/device/<id>/config` with a `cmps` map), turned into candidates
 * with the mapping the MQTT source needs to read their state.
 */

export interface AvailabilityTopic {
  topic: string;
  available: string;
  notAvailable: string;
  template?: string;
}

/** How a sensor's value is read from MQTT; stored in `sensors.config` (no schema step, §5.2). */
export interface MqttMapping {
  /** `topic` for a manual topic (§4.5). */
  component: "sensor" | "valve" | "switch" | "topic";
  stateTopic: string;
  /** The config's value_template, when it is inside the subset (or when it is not: then `templateUnsupported`). */
  template?: string;
  templateUnsupported?: true;
  /** Manual topics: path into the JSON payload. */
  valuePath?: string;
  /** Payloads that mean open / closed (valve, switch), compared exactly as Home Assistant does. */
  on?: string[];
  off?: string[];
  availability?: { mode: "all" | "any" | "latest"; topics: AvailabilityTopic[] };
  /** The discovery topic the entity came from. */
  configTopic?: string;
}

export interface MqttCandidate extends Candidate {
  mapping: MqttMapping;
}

export type DiscoveryResult =
  /** Not a discovery config Gardener reads, or a broken one (the previous state stays). */
  | { type: "ignore" }
  /** The entities this config topic defines now; an empty list removes all it defined before. */
  | {
    type: "config";
    configTopic: string;
    entities: MqttCandidate[];
    /**
     * Components not read (counted as skipped): past IOT_LIMITS.componentsPerDevice,
     * or refused by `admit` (the candidate list is full) before being parsed.
     */
    overflow?: number;
  };

// The keys read, as Home Assistant abbreviates them (homeassistant/components/mqtt/abbreviations.py).
const ABBREVIATIONS: Record<string, string> = {
  avty: "availability", avty_mode: "availability_mode", avty_t: "availability_topic", avty_tpl: "availability_template",
  cmps: "components", dev: "device", dev_cla: "device_class", name: "name", o: "origin", obj_id: "object_id", p: "platform",
  pl_avail: "payload_available", pl_not_avail: "payload_not_available", pl_off: "payload_off", pl_on: "payload_on",
  stat_cla: "state_class", stat_clsd: "state_closed", stat_closing: "state_closing", stat_off: "state_off", stat_on: "state_on",
  stat_open: "state_open", stat_opening: "state_opening", stat_t: "state_topic", t: "topic", uniq_id: "unique_id",
  unit_of_meas: "unit_of_measurement", val_tpl: "value_template",
};
const DEVICE_ABBREVIATIONS: Record<string, string> = {
  cns: "connections", ids: "identifiers", mf: "manufacturer", mdl: "model", name: "name", sw: "sw_version",
};
const ORIGIN_ABBREVIATIONS: Record<string, string> = { name: "name", sw: "sw_version", url: "support_url" };

const COMPONENTS = new Set(["sensor", "valve", "switch"]);
const MAX_AVAILABILITY = 8;
type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);

/** A copy with abbreviated keys expanded (own keys only; a full key wins over its abbreviation). */
function expand(obj: Obj, table: Record<string, string>): Obj {
  const out: Obj = Object.create(null);
  for (const key of Object.keys(obj)) {
    const full = table[key] ?? key;
    if (full !== key && Object.hasOwn(obj, full)) continue;
    out[full] = obj[key];
  }
  return out;
}

function expandConfig(raw: Obj): Obj {
  const cfg = expand(raw, ABBREVIATIONS);
  if (isObj(cfg.device)) cfg.device = expand(cfg.device, DEVICE_ABBREVIATIONS);
  if (isObj(cfg.origin)) cfg.origin = expand(cfg.origin, ORIGIN_ABBREVIATIONS);
  if (Array.isArray(cfg.availability)) cfg.availability = cfg.availability.map((a) => (isObj(a) ? expand(a, ABBREVIATIONS) : a));
  return cfg;
}

/**
 * Home Assistant's `~` rule: a topic value (a key ending in `topic`, and the
 * topics of the availability list) that starts or ends with `~` gets it
 * replaced by the `~` value.
 */
function substituteBase(cfg: Obj): void {
  const base = cfg["~"];
  if (typeof base !== "string") return;
  const sub = (v: string) => {
    let out = v;
    if (out.startsWith("~")) out = base + out.slice(1);
    if (v.endsWith("~") && v.length > 1) out = out.slice(0, -1) + base;
    return out;
  };
  for (const key of Object.keys(cfg)) {
    const v = cfg[key];
    if (key.endsWith("topic") && typeof v === "string" && v) cfg[key] = sub(v);
  }
  if (Array.isArray(cfg.availability)) {
    for (const a of cfg.availability) if (isObj(a) && typeof a.topic === "string" && a.topic) a.topic = sub(a.topic);
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : undefined);

/** Device info per device object: the components of one device config share it (computed once per message). */
const deviceCache = new WeakMap<object, { key?: string; name?: string }>();
function deviceInfo(dev: unknown): { key?: string; name?: string } {
  if (!isObj(dev)) return {};
  const cached = deviceCache.get(dev);
  if (cached) return cached;
  const info = readDevice(dev);
  deviceCache.set(dev, info);
  return info;
}
function readDevice(dev: Obj): { key?: string; name?: string } {
  let id: string | undefined;
  const ids = dev.identifiers;
  if (typeof ids === "string" || typeof ids === "number") id = String(ids);
  else if (Array.isArray(ids) && ids.length && (typeof ids[0] === "string" || typeof ids[0] === "number")) id = String(ids[0]);
  else if (Array.isArray(dev.connections) && Array.isArray(dev.connections[0])) id = dev.connections[0].map(String).join(":");
  const out: { key?: string; name?: string } = {};
  const key = id === undefined ? "" : cleanText(id, 4096);
  if (key) out.key = capDeviceKey(key);
  const name = cleanText(dev.name ?? "", IOT_LIMITS.nameChars);
  if (name) out.name = name;
  return out;
}

/** A usable topic of a config: no wildcard, within the cap, inside the allowlist when one is set (§4.4). */
const usable = (topic: unknown, allowlist: readonly string[] | undefined): topic is string => isTopicName(topic) && allowedTopic(allowlist, topic);

function availabilityOf(cfg: Obj, allowlist: readonly string[] | undefined): MqttMapping["availability"] | undefined {
  const topics: AvailabilityTopic[] = [];
  const add = (topic: unknown, on: unknown, off: unknown, template: unknown) => {
    // A topic outside the allowlist is not subscribed: the entity then counts as available.
    if (!usable(topic, allowlist) || topics.length >= MAX_AVAILABILITY) return;
    const t: AvailabilityTopic = { topic, available: str(on) ?? "online", notAvailable: str(off) ?? "offline" };
    if (typeof template === "string" && template.trim()) t.template = template;
    topics.push(t);
  };
  if (Array.isArray(cfg.availability)) {
    for (const a of cfg.availability) if (isObj(a)) add(a.topic, a.payload_available, a.payload_not_available, a.value_template);
  } else if (cfg.availability_topic !== undefined) {
    add(cfg.availability_topic, cfg.payload_available, cfg.payload_not_available, cfg.availability_template);
  }
  if (!topics.length) return undefined;
  const mode = cfg.availability_mode === "all" || cfg.availability_mode === "any" ? cfg.availability_mode : "latest";
  return { mode, topics };
}

/** One component config (abbreviations expanded, `~` applied) as a candidate, or null. */
function entityOf(component: string, cfg: Obj, keyFallback: string, configTopic: string, allowlist: readonly string[] | undefined): MqttCandidate | null {
  if (!COMPONENTS.has(component)) return null;
  const uniqueId = cfg.unique_id === undefined ? undefined : str(cfg.unique_id);
  if (uniqueId !== undefined && (!uniqueId || uniqueId.length > IOT_LIMITS.sourceKeyChars)) return null;
  const stateTopic = cfg.state_topic;
  if (!usable(stateTopic, allowlist)) return null;

  const device = deviceInfo(cfg.device);
  const objectId = typeof cfg.object_id === "string" ? cfg.object_id : undefined;
  const entityName = cfg.name === null ? undefined : cleanText(cfg.name ?? "", IOT_LIMITS.nameChars) || undefined;
  // Home Assistant names an entity "<device> <entity>"; a null name means the device's name alone.
  let name = entityName ?? device.name ?? cleanText(objectId ?? keyFallback.split("/").at(-1) ?? keyFallback, IOT_LIMITS.nameChars);
  if (entityName && device.name && !entityName.toLowerCase().startsWith(device.name.toLowerCase())) name = cleanText(`${device.name} ${entityName}`, IOT_LIMITS.nameChars);

  const core = classifyDescriptor({
    domain: component,
    name,
    hints: [uniqueId ?? "", objectId ?? "", stateTopic],
    deviceClass: typeof cfg.device_class === "string" ? cfg.device_class : undefined,
    stateClass: typeof cfg.state_class === "string" ? cfg.state_class : undefined,
    unit: typeof cfg.unit_of_measurement === "string" ? cfg.unit_of_measurement : "",
  });
  if (!core) return null;

  const mapping: MqttMapping = { component: component as MqttMapping["component"], stateTopic, configTopic };
  const template = cfg.value_template;
  if (typeof template === "string" && template.trim()) {
    if (template.length <= IOT_LIMITS.templateChars && tryCompile(template)) mapping.template = template;
    else mapping.templateUnsupported = true;
  }
  if (component === "switch") {
    const on = str(cfg.payload_on) ?? "ON";
    const off = str(cfg.payload_off) ?? "OFF";
    mapping.on = [str(cfg.state_on) ?? on];
    mapping.off = [str(cfg.state_off) ?? off];
  } else if (component === "valve") {
    mapping.on = [str(cfg.state_open) ?? "open", str(cfg.state_opening) ?? "opening", str(cfg.state_closing) ?? "closing"];
    mapping.off = [str(cfg.state_closed) ?? "closed"];
  }
  const availability = availabilityOf(cfg, allowlist);
  if (availability) mapping.availability = availability;

  const candidate: MqttCandidate = { sourceKey: `mqtt:${uniqueId ?? keyFallback}`, name, ...core, mapping };
  if (device.key) candidate.deviceKey = device.key;
  if (device.name) candidate.deviceName = device.name;
  return candidate;
}

/** The parts of a discovery topic after the prefix, or null when it is not one. */
function discoveryParts(topic: string, prefix: string): string[] | null {
  if (!topic.startsWith(`${prefix}/`) || !topic.endsWith("/config")) return null;
  const parts = topic.slice(prefix.length + 1).split("/");
  return parts.length === 3 || parts.length === 4 ? parts : null;
}

export const isDiscoveryTopic = (topic: string, prefix: string | null) => prefix !== null && discoveryParts(topic, prefix) !== null;

/**
 * A discovery topic Gardener reads: a component it can use (`sensor`, `valve`,
 * `switch`) or device discovery. Decided from the topic alone, before the
 * payload is decoded, so other components cost nothing.
 */
export function isRelevantDiscoveryTopic(topic: string, prefix: string | null): boolean {
  if (prefix === null) return false;
  const parts = discoveryParts(topic, prefix);
  if (!parts) return false;
  return parts[0] === "device" ? parts.length === 3 : COMPONENTS.has(parts[0]);
}

/** The subscription filters for discovery (`<prefix>/+/+/config` also covers `<prefix>/device/<id>/config`). */
export const discoveryFilters = (prefix: string) => [`${prefix}/+/+/config`, `${prefix}/+/+/+/config`];

const decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Parses one discovery message. `payload` is the raw message: over 16 KB,
 * not UTF-8 or not a JSON object, it is ignored; empty, it removes what the
 * topic defined.
 */
export function parseDiscovery(
  topic: string,
  payload: Uint8Array,
  opts: {
    prefix: string;
    allowlist?: readonly string[];
    /**
     * Whether a source key may be read at all (false: the candidate list is
     * full and it is not in it). Checked on a device component's unique id
     * before the component is expanded, so a full list costs little per message.
     */
    admit?: (sourceKey: string) => boolean;
  },
): DiscoveryResult {
  const parts = discoveryParts(topic, opts.prefix);
  if (!parts || topicBytes(topic) > IOT_LIMITS.topicBytes || !isRelevantDiscoveryTopic(topic, opts.prefix)) return { type: "ignore" };
  if (payload.length === 0) return { type: "config", configTopic: topic, entities: [] };
  if (payload.length > IOT_LIMITS.mqttConfigBytes) return { type: "ignore" };
  let raw: unknown;
  try {
    raw = JSON.parse(decoder.decode(payload));
  } catch {
    return { type: "ignore" };
  }
  if (!isObj(raw)) return { type: "ignore" };
  const fallback = parts.slice(0, -1).join("/");

  // Device discovery: shared options (device, origin, state topic, availability, ~) go into every component.
  if (parts[0] === "device" && parts.length === 3) {
    const shared = expandConfig(raw);
    const components = shared.components;
    if (!isObj(components)) return { type: "ignore" };
    delete shared.components;
    const entities: MqttCandidate[] = [];
    const ids = Object.keys(components);
    // Bounded work per message: a 16 KB config can list hundreds of components.
    let overflow = Math.max(0, ids.length - IOT_LIMITS.componentsPerDevice);
    const sharedUid = typeof shared.unique_id === "string" ? shared.unique_id : undefined;
    for (const id of overflow ? ids.slice(0, IOT_LIMITS.componentsPerDevice) : ids) {
      const comp = components[id];
      if (!isObj(comp)) continue;
      if (opts.admit) {
        const platform = comp.p ?? comp.platform;
        const uid = comp.uniq_id ?? comp.unique_id ?? sharedUid;
        if (typeof platform === "string" && COMPONENTS.has(platform) && !opts.admit(`mqtt:${typeof uid === "string" ? uid : `${fallback}/${id}`}`)) {
          overflow++;
          continue;
        }
      }
      const cfg = { ...shared, ...expandConfig(comp) };
      const platform = cfg.platform;
      delete cfg.platform;
      if (typeof platform !== "string") continue;
      // A component with nothing but its platform is a removal (Home Assistant's rule): it simply is not listed.
      if (Object.keys(comp).every((k) => k === "p" || k === "platform")) continue;
      substituteBase(cfg);
      const e = entityOf(platform, cfg, `${fallback}/${id}`, topic, opts.allowlist);
      if (e) entities.push(e);
    }
    return overflow ? { type: "config", configTopic: topic, entities, overflow } : { type: "config", configTopic: topic, entities };
  }

  const cfg = expandConfig(raw);
  substituteBase(cfg);
  const e = entityOf(parts[0], cfg, fallback, topic, opts.allowlist);
  return { type: "config", configTopic: topic, entities: e ? [e] : [] };
}
