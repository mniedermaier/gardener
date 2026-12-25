import { createHash } from "node:crypto";
import { IOT_LIMITS } from "../limits.js";
import { cleanText, linkBatteries } from "./classify.js";
import type { MqttConfig } from "./config.js";
import { discoveryFilters, isDiscoveryTopic, isRelevantDiscoveryTopic, parseDiscovery, type MqttCandidate, type MqttMapping } from "./discovery.js";
import type { CandidateEntry } from "./dto.js";
import type { MqttSubscription, MqttTransport } from "./mqtt.js";
import { parseState } from "./normalize.js";
import { compilePath, safeJson, tryCompile, type Program } from "./template.js";
import { allowedTopic } from "./topics.js";
import type { SensorKind } from "./types.js";

/**
 * The MQTT source (docs/design/iot.md §4.3–§4.6) between the transport and
 * the service: discovery candidates (in memory, like Home Assistant's),
 * subscriptions, availability, and reading a value out of a state message.
 * Accepted sensors are handed to the service, which records them through the
 * same pipeline as Home Assistant's; pending ones only keep a latest value.
 */

/** Candidates kept between discovery messages; `mapping` says how to read them. */
export interface MqttCandidateEntry extends CandidateEntry {
  mapping: MqttMapping;
}

/** An accepted MQTT or manual-topic sensor, as the service describes it. */
export interface AcceptedMqtt {
  key: string;
  kind: SensorKind;
  mapping: MqttMapping;
  /** The user's JSON path (resolves an unsupported template). */
  valuePath?: string;
  batteryKey?: string;
}

export interface MqttSourceHooks {
  accepted(): Iterable<AcceptedMqtt>;
  /** A state message of an accepted sensor: the state string, or null for a gap. */
  value(key: string, state: string | null, retained: boolean): void;
  /** The availability of an accepted sensor changed. */
  availability(key: string, available: boolean): void;
  /** Discovery changed candidates (upserts include accepted ones) or removed them. */
  discovered(change: { upserts: MqttCandidate[]; removed: string[] }): void;
  log(msg: string): void;
}

export interface MqttSource {
  /**
   * What a topic is, before any decoding: a discovery config, a routed state
   * or availability topic, or nothing to read (takes no ingest token).
   */
  classify(topic: string): "discovery" | "state" | null;
  /** One broker message (after the ingest limit). */
  handle(topic: string, payload: Uint8Array, retained: boolean): void;
  /** Recomputes routes and subscriptions (after accept, ignore, delete or a discovery change). */
  refresh(): void;
  /** Settings › Sensors is open: subscribe the state topics of pending sensors for a while (§4.4). */
  openWindow(nowS: number): void;
  /** Maintenance: closes the pending window when Settings stopped asking. */
  tick(nowS: number): void;
  candidates(): IterableIterator<MqttCandidateEntry>;
  candidate(key: string): MqttCandidateEntry | undefined;
  /** Distinct candidates over the cap (not counting ones removed since). */
  readonly skipped: number;
  /** Compiled templates and paths held (for tests: only those in use stay). */
  readonly compiledPrograms: number;
  /** Sizes of the per-topic and per-key bookkeeping (for tests: bounded by what is held). */
  readonly bookkeeping: { owners: number; ownerOf: number; lastConfig: number; fingerprints: number; skippedTopics: number };
  close(): Promise<void>;
}

/** How long the pending window stays open after the last `?discover=1` (the client polls every 60 s). */
const WINDOW_S = 150;
const decoder = new TextDecoder("utf-8", { fatal: true });

type Route = { key: string; role: "state" } | { key: string; role: "availability"; index: number };

interface Reader {
  program: Program | null;
}

export function createMqttSource({
  config, transport, hooks, now,
}: {
  config: MqttConfig;
  transport: MqttTransport;
  hooks: MqttSourceHooks;
  now: () => number;
}): MqttSource {
  const candidates = new Map<string, MqttCandidateEntry>();
  /** Which keys each config topic defines (a removal only removes its own). */
  const owners = new Map<string, Set<string>>();
  /** The config topic that owns each key (the reverse of `owners`). */
  const ownerOf = new Map<string, string>();
  /** The last availability payload per key and availability topic. */
  const availSeen = new Map<string, Map<number, boolean>>();
  /** The last availability verdict per key (latest mode: the last message of any topic). */
  const availNow = new Map<string, boolean>();
  const programs = new Map<string, Program | null>();
  let routes = new Map<string, Route[]>();
  let accepted = new Map<string, AcceptedMqtt>();
  const subscribed = new Map<string, 0 | 1>();
  let windowUntil = 0;
  /**
   * Entities not kept per config topic (over the candidate cap, or past the
   * components a device config may list): counts, not keys, so memory is
   * bounded by the number of topics (IOT_LIMITS.skippedTopics). A new config
   * of a topic replaces its count; `skippedTotal` is kept in step.
   */
  const skippedBy = new Map<string, number>();
  let skippedTotal = 0;
  const setSkipped = (configTopic: string, n: number) => {
    const before = skippedBy.get(configTopic) ?? 0;
    if (n > 0 && (skippedBy.has(configTopic) || skippedBy.size < IOT_LIMITS.skippedTopics)) skippedBy.set(configTopic, n);
    else {
      skippedBy.delete(configTopic);
      n = 0;
    }
    skippedTotal += n - before;
  };
  /**
   * The last payload per config topic (a hash) with the number of keys it
   * owned: a retained config replayed unchanged is dropped before it is parsed.
   * Not kept for topics with skipped entities (a freed slot must be able to take them).
   */
  const lastConfig = new Map<string, { hash: string; owned: number }>();
  /** What each candidate's config said last (to tell a replayed config from a changed one). */
  const fingerprints = new Map<string, string>();
  let lastDropLog = -Infinity;

  const prefix = config.discoveryPrefix;
  const allowlist = config.topics;

  const compiled = (key: string, make: () => Program | null) => {
    if (!programs.has(key)) programs.set(key, make());
    return programs.get(key) ?? null;
  };
  const templateProgram = (t: string) => compiled(`t:${t}`, () => tryCompile(t));
  const pathProgram = (p: string) =>
    compiled(`p:${p}`, () => {
      try {
        return compilePath(p);
      } catch {
        return null;
      }
    });

  /** The reader of a sensor: the user's path, the manual topic's path, the config's template, else the raw payload. */
  function reader(mapping: MqttMapping, valuePath?: string): Reader | null {
    const path = valuePath ?? mapping.valuePath;
    if (path) return { program: pathProgram(path) };
    if (mapping.templateUnsupported) return null;
    if (mapping.template) return { program: templateProgram(mapping.template) };
    return { program: null };
  }

  /** The state string of a message for `kind` (valve payloads mapped to on/off), or null for a gap; undefined: unreadable. */
  function stateOf(kind: SensorKind | null, mapping: MqttMapping, valuePath: string | undefined, text: string, json: () => unknown): string | null | undefined {
    const r = reader(mapping, valuePath);
    if (!r) return undefined;
    let value: string | number;
    if (r.program) {
      const res = r.program.run(text, json);
      if (res.type === "gap") return null;
      value = res.value;
    } else value = text;
    const s = String(value);
    if (kind === "valve") {
      if (mapping.on?.includes(s)) return "on";
      if (mapping.off?.includes(s)) return "off";
      // A valve reporting its position: open when above 0.
      if (mapping.component === "valve" && /^\s*\d+(\.\d+)?\s*$/.test(s)) return Number(s) > 0 ? "on" : "off";
    }
    return s;
  }

  function availabilityOf(key: string, mapping: MqttMapping, index: number, text: string, json: () => unknown): boolean | undefined {
    const conf = mapping.availability;
    const at = conf?.topics[index];
    if (!conf || !at) return undefined;
    let payload: string = text;
    if (at.template) {
      const p = templateProgram(at.template);
      if (!p) return undefined;
      const res = p.run(text, json);
      if (res.type === "gap") return undefined;
      payload = String(res.value);
    }
    const state = payload === at.available ? true : payload === at.notAvailable ? false : undefined;
    if (state === undefined) return undefined;
    const seen = availSeen.get(key) ?? new Map<number, boolean>();
    seen.set(index, state);
    availSeen.set(key, seen);
    if (conf.mode === "latest") return state;
    const known = conf.topics.map((_, i) => seen.get(i));
    // all: available only when every topic says so; any: when one does (an unknown topic counts as not yet available).
    return conf.mode === "all" ? known.every((v) => v === true) : known.some((v) => v === true);
  }

  // ---- routes and subscriptions -------------------------------------------------------

  /** Drops compiled programs no sensor uses any more (a device republishing its config with new templates). */
  function prunePrograms() {
    const used = new Set<string>();
    const note = (mapping: MqttMapping, valuePath?: string) => {
      const path = valuePath ?? mapping.valuePath;
      if (path) used.add(`p:${path}`);
      if (mapping.template) used.add(`t:${mapping.template}`);
      for (const a of mapping.availability?.topics ?? []) if (a.template) used.add(`t:${a.template}`);
    };
    for (const a of accepted.values()) note(a.mapping, a.valuePath);
    for (const c of candidates.values()) note(c.mapping);
    for (const k of programs.keys()) if (!used.has(k)) programs.delete(k);
  }

  function refresh() {
    accepted = new Map([...hooks.accepted()].map((a) => [a.key, a]));
    prunePrograms();
    const next = new Map<string, Route[]>();
    const add = (topic: string, route: Route) => {
      if (!allowedTopic(allowlist, topic)) return;
      const list = next.get(topic) ?? [];
      list.push(route);
      next.set(topic, list);
    };
    const addMapping = (key: string, mapping: MqttMapping) => {
      add(mapping.stateTopic, { key, role: "state" });
      mapping.availability?.topics.forEach((a, index) => add(a.topic, { key, role: "availability", index }));
    };
    for (const a of accepted.values()) {
      addMapping(a.key, a.mapping);
      // The battery linked to an accepted sensor is read too (its latest value only, unless it is accepted itself).
      const battery = a.batteryKey ?? candidates.get(a.key)?.batteryKey;
      const b = battery ? candidates.get(battery) : undefined;
      if (b && !accepted.has(b.sourceKey)) addMapping(b.sourceKey, b.mapping);
    }
    if (windowUntil > now()) {
      let pendingTopics = 0;
      for (const c of candidates.values()) {
        if (accepted.has(c.sourceKey)) continue;
        if (!next.has(c.mapping.stateTopic) && ++pendingTopics > IOT_LIMITS.pendingTopics) break;
        addMapping(c.sourceKey, c.mapping);
      }
    }
    routes = next;

    const want = new Map<string, 0 | 1>();
    if (prefix !== null) for (const f of discoveryFilters(prefix)) want.set(f, 1);
    for (const topic of routes.keys()) if (!want.has(topic)) want.set(topic, 0);
    const add_: MqttSubscription[] = [];
    for (const [topic, qos] of want) if (subscribed.get(topic) !== qos) add_.push({ topic, qos });
    const remove = [...subscribed.keys()].filter((t) => !want.has(t));
    for (const t of remove) subscribed.delete(t);
    for (const s of add_) subscribed.set(s.topic, s.qos);
    if (remove.length) transport.unsubscribe(remove);
    if (add_.length) transport.subscribe(add_);
  }

  // ---- discovery ----------------------------------------------------------------------

  function discover(topic: string, payload: Uint8Array) {
    const hash = payload.length ? createHash("sha1").update(payload).digest("base64") : "";
    const last = lastConfig.get(topic);
    if (last && last.hash === hash && (owners.get(topic)?.size ?? 0) === last.owned) return;
    const res = parseDiscovery(topic, payload, {
      prefix: prefix!,
      allowlist,
      admit: (key) => candidates.size < IOT_LIMITS.candidates || candidates.has(key),
    });
    if (res.type === "ignore") return;
    const before = owners.get(res.configTopic) ?? new Set<string>();
    const keys = new Set<string>();
    let skippedNow = res.overflow ?? 0;
    const upserts: MqttCandidate[] = [];
    for (const e of res.entities) {
      const prev = candidates.get(e.sourceKey);
      if (!prev && candidates.size >= IOT_LIMITS.candidates) {
        skippedNow++;
        continue;
      }
      keys.add(e.sourceKey);
      const fp = JSON.stringify(e);
      // A replayed, unchanged config (every retained config on each reconnect) changes nothing.
      if (prev && fingerprints.get(e.sourceKey) === fp && before.has(e.sourceKey)) continue;
      fingerprints.set(e.sourceKey, fp);
      // Another config topic may own the key (a device moved to device discovery): the newer one wins.
      const owner = ownerOf.get(e.sourceKey);
      if (owner !== undefined && owner !== res.configTopic) {
        const set = owners.get(owner);
        set?.delete(e.sourceKey);
        // The old topic owns nothing now: forget it entirely (one id under ever-new topics must not grow the maps).
        if (set && !set.size) {
          owners.delete(owner);
          lastConfig.delete(owner);
        }
      }
      ownerOf.set(e.sourceKey, res.configTopic);
      const entry: MqttCandidateEntry = { ...e, source: "mqtt", discoveredAt: prev?.discoveredAt ?? now() };
      if (prev?.latest && prev.mapping.stateTopic === e.mapping.stateTopic) entry.latest = prev.latest;
      if (prev?.available !== undefined) entry.available = prev.available;
      candidates.set(e.sourceKey, entry);
      upserts.push(e);
    }
    setSkipped(res.configTopic, skippedNow);
    const removed = [...before].filter((k) => !keys.has(k));
    const remember = () => {
      if (keys.size && !skippedNow) lastConfig.set(res.configTopic, { hash, owned: keys.size });
      else lastConfig.delete(res.configTopic);
    };
    // Nothing new, nothing gone: no battery linking, no hook, no refresh.
    if (!upserts.length && !removed.length) {
      remember();
      return;
    }
    for (const k of removed) {
      if (ownerOf.get(k) === res.configTopic) ownerOf.delete(k);
      candidates.delete(k);
      fingerprints.delete(k);
      availSeen.delete(k);
      availNow.delete(k);
    }
    if (keys.size) owners.set(res.configTopic, keys);
    else owners.delete(res.configTopic);
    remember();
    linkBatteries([...candidates.values()]);
    for (const u of upserts) {
      const c = candidates.get(u.sourceKey);
      if (c?.batteryKey) u.batteryKey = c.batteryKey;
      else delete u.batteryKey;
    }
    hooks.discovered({ upserts, removed });
    refresh();
  }

  // ---- state and availability ---------------------------------------------------------

  function handle(topic: string, payload: Uint8Array, retained: boolean) {
    if (prefix !== null && isDiscoveryTopic(topic, prefix)) {
      discover(topic, payload);
      return;
    }
    const list = routes.get(topic);
    if (!list) return;
    if (payload.length > IOT_LIMITS.mqttStateBytes) {
      const t = now();
      if (t - lastDropLog >= 60) {
        lastDropLog = t;
        hooks.log(`[gardener] dropped an MQTT message of ${payload.length} bytes on ${cleanText(topic, 80)} (over 4 KB).`);
      }
      return;
    }
    let text: string;
    try {
      text = decoder.decode(payload);
    } catch {
      return;
    }
    let parsed: unknown;
    let parsedDone = false;
    const json = () => {
      if (!parsedDone) {
        parsedDone = true;
        parsed = safeJson(text);
      }
      return parsed;
    };
    for (const route of list) {
      const acc = accepted.get(route.key);
      const cand = candidates.get(route.key);
      const mapping = acc?.mapping ?? cand?.mapping;
      if (!mapping) continue;
      if (route.role === "availability") {
        const state = availabilityOf(route.key, mapping, route.index, text, json);
        if (state === undefined || availNow.get(route.key) === state) continue;
        availNow.set(route.key, state);
        if (acc) hooks.availability(route.key, state);
        else if (cand) cand.available = state;
        continue;
      }
      const kind = acc?.kind ?? cand?.kind ?? cand?.suggestedKind ?? null;
      const state = stateOf(kind, mapping, acc?.valuePath, text, json);
      if (state === undefined) continue;
      if (acc) {
        hooks.value(route.key, state, retained);
      } else if (cand && kind) {
        const p = parseState(kind, cand.valueMode, cand.unit, state);
        if (p.type === "value") cand.latest = retained ? { value: p.value, ts: now(), retained: true } : { value: p.value, ts: now() };
        if (p.type === "gap" && p.unavailable) cand.available = false;
      }
    }
  }

  return {
    classify(topic) {
      if (prefix !== null && isDiscoveryTopic(topic, prefix)) return isRelevantDiscoveryTopic(topic, prefix) ? "discovery" : null;
      return routes.has(topic) ? "state" : null;
    },
    handle,
    refresh,
    openWindow(nowS) {
      const wasOpen = windowUntil > nowS;
      windowUntil = nowS + WINDOW_S;
      if (!wasOpen) refresh();
    },
    tick(nowS) {
      if (windowUntil && windowUntil <= nowS) {
        windowUntil = 0;
        refresh();
      }
    },
    candidates: () => candidates.values(),
    candidate: (key) => candidates.get(key),
    get skipped() {
      return skippedTotal;
    },
    get compiledPrograms() {
      return programs.size;
    },
    get bookkeeping() {
      return { owners: owners.size, ownerOf: ownerOf.size, lastConfig: lastConfig.size, fingerprints: fingerprints.size, skippedTopics: skippedBy.size };
    },
    close: () => transport.close(),
  };
}
