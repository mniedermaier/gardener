import type { MqttClient } from "mqtt";
import type { MqttConfig } from "./config.js";
import { detailOf, type Timers } from "./homeassistant.js";
import type { SourceDetail, SourceState } from "./types.js";

/**
 * The MQTT transport (docs/design/iot.md §4.3). Read-only by construction:
 * `MqttTransport` has no way to publish, and only this file touches mqtt.js,
 * which it loads with `import("mqtt")` when the first transport starts, so a
 * backend without MQTT_URL never loads the package (a test checks both).
 *
 * The adapter keeps the wanted subscriptions and subscribes all of them again
 * after every connect: with `clean: true` the broker forgets them, and no
 * backlog is replayed after downtime. It reconnects on its own backoff
 * (`reconnectPeriod: 0` for mqtt.js): 1, 2, 4 … 60 s with ±20 % jitter, reset
 * after 5 minutes connected; a refused login waits 5 minutes (`auth_failed`).
 */

export interface MqttSubscription {
  topic: string;
  qos: 0 | 1;
}

export type MessageHandler = (topic: string, payload: Uint8Array, retained: boolean) => void;
export type StatusHandler = (state: SourceState, detail?: SourceDetail) => void;

/** What the IoT service can do with a broker: subscribe and listen. There is deliberately no publish. */
export interface MqttTransport {
  /** Adds subscriptions (kept and renewed after every reconnect). */
  subscribe(subs: readonly MqttSubscription[]): void;
  unsubscribe(topics: readonly string[]): void;
  /** `retained`: replayed by the broker on subscribe (MQTT 5 with retain-as-published off, so both versions agree). */
  onMessage(handler: MessageHandler): void;
  /** `connected` follows every successful (re)connect. */
  onStatus(handler: StatusHandler): void;
  close(): Promise<void>;
}

/** The part of mqtt.js the adapter uses (tests may pass a stand-in). */
export interface MqttModule {
  connect: typeof import("mqtt").connect;
}

export interface MqttTransportOptions {
  config: MqttConfig;
  clientId: string;
  /** Loads mqtt.js; default `import("mqtt")`, the only place it is loaded. */
  load?: () => Promise<MqttModule>;
  timers?: Timers;
  random?: () => number;
  log?: (msg: string) => void;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  authRetryMs?: number;
  stableMs?: number;
  connectTimeoutMs?: number;
}

/** CONNACK codes that mean the login was refused: 3.1.1 (4, 5) and 5 (0x86 bad credentials, 0x87 not authorized, 0x8C bad auth method). */
const AUTH_CODES = new Set([4, 5, 134, 135, 140]);

const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export const loadMqtt = (): Promise<MqttModule> => import("mqtt");

export function createMqttTransport(opts: MqttTransportOptions): MqttTransport {
  const { config } = opts;
  const timers = opts.timers ?? realTimers;
  const random = opts.random ?? Math.random;
  const log = opts.log ?? ((m: string) => console.warn(m));
  const base = opts.backoffBaseMs ?? 1000;
  const maxDelay = opts.backoffMaxMs ?? 60_000;
  const authRetry = opts.authRetryMs ?? 5 * 60_000;
  const stableMs = opts.stableMs ?? 5 * 60_000;
  const connectTimeout = opts.connectTimeoutMs ?? 15_000;

  const wanted = new Map<string, 0 | 1>();
  let onMessage: MessageHandler = () => {};
  let onStatus: StatusHandler = () => {};
  let mod: MqttModule | null = null;
  let client: MqttClient | null = null;
  let stopped = false;
  let attempt = 0;
  let connectedAt: number | null = null;
  let authFailed = false;
  let lastDetail: SourceDetail | undefined;
  let reconnectTimer: unknown = null;
  let subscribeErrorLogged = false;

  const status = (state: SourceState, detail?: SourceDetail) => {
    try {
      onStatus(state, detail);
    } catch {
      // A failing listener must not break the connection handling.
    }
  };

  function sendSubscribe(c: MqttClient, subs: Array<[string, 0 | 1]>) {
    if (!subs.length) return;
    const map: Record<string, { qos: 0 | 1; rap: boolean; rh: number }> = {};
    for (const [topic, qos] of subs) map[topic] = { qos, rap: false, rh: 0 };
    c.subscribe(map, (err, granted) => {
      const refused = granted?.filter((g) => g.qos === 128 || (g as { reasonCode?: number }).reasonCode === 128 || g.qos > 2) ?? [];
      if ((err || refused.length) && !subscribeErrorLogged) {
        subscribeErrorLogged = true;
        log(`[gardener] the MQTT broker refused ${refused.length || "some"} subscription(s); check the broker's ACL for Gardener's user.`);
      }
    });
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer !== null) return;
    let delay: number;
    if (authFailed) {
      status("auth_failed");
      delay = authRetry;
    } else {
      status("backoff", lastDetail);
      delay = Math.min(maxDelay, base * 2 ** attempt) * (0.8 + 0.4 * random());
      attempt++;
    }
    reconnectTimer = timers.setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function connect() {
    if (stopped || !mod) return;
    status("connecting");
    lastDetail = undefined;
    authFailed = false;
    let c: MqttClient;
    try {
      c = mod.connect(config.url, {
        clientId: opts.clientId,
        username: config.username,
        password: config.password,
        clean: true,
        keepalive: 60,
        reconnectPeriod: 0,
        resubscribe: false,
        connectTimeout,
        protocolVersion: config.protocol,
        // MQTT 5: ask the broker not to send packets over 64 KB (§11.3); 3.1.1 has no such option.
        properties: config.protocol === 5 ? { maximumPacketSize: 65_536 } : undefined,
        ca: config.ca,
        cert: config.cert,
        key: config.key,
        rejectUnauthorized: !config.tlsInsecure,
      });
    } catch (err) {
      lastDetail = detailOf(err);
      log("[gardener] cannot connect to the MQTT broker (MQTT_URL).");
      scheduleReconnect();
      return;
    }
    client = c;
    let closed = false;
    c.on("connect", () => {
      if (client !== c) return;
      connectedAt = Date.now();
      lastDetail = undefined;
      subscribeErrorLogged = false;
      status("connected");
      // Clean session: the broker forgot every subscription.
      sendSubscribe(c, [...wanted]);
    });
    c.on("message", (topic, payload, packet) => {
      if (client !== c) return;
      try {
        onMessage(topic, payload, packet.retain === true);
      } catch {
        // The service guards its own handler; nothing here may end the process.
      }
    });
    c.on("error", (err) => {
      if (client !== c) return;
      const code = (err as { code?: unknown }).code;
      if (typeof code === "number" && AUTH_CODES.has(code)) {
        if (!authFailed) log("[gardener] the MQTT broker refused the login (MQTT_USERNAME / MQTT_PASSWORD). Retrying in 5 minutes.");
        authFailed = true;
      } else lastDetail = detailOf(err) ?? lastDetail;
    });
    c.on("close", () => {
      if (client !== c || closed) return;
      closed = true;
      const wasStable = connectedAt !== null && Date.now() - connectedAt >= stableMs;
      connectedAt = null;
      client = null;
      c.end(true);
      if (wasStable) attempt = 0;
      scheduleReconnect();
    });
  }

  async function start() {
    try {
      mod = await (opts.load ?? loadMqtt)();
    } catch {
      log("[gardener] MQTT_URL is set but the mqtt package could not be loaded.");
      status("error");
      return;
    }
    connect();
  }
  // Started after the caller attached its handlers (the import is asynchronous anyway).
  queueMicrotask(() => void start());

  return {
    subscribe(subs) {
      const fresh: Array<[string, 0 | 1]> = [];
      for (const s of subs) {
        if (wanted.get(s.topic) === s.qos) continue;
        wanted.set(s.topic, s.qos);
        fresh.push([s.topic, s.qos]);
      }
      if (client && connectedAt !== null) sendSubscribe(client, fresh);
    },
    unsubscribe(topics) {
      const gone = topics.filter((t) => wanted.delete(t));
      if (gone.length && client && connectedAt !== null) client.unsubscribe(gone);
    },
    onMessage(handler) {
      onMessage = handler;
    },
    onStatus(handler) {
      onStatus = handler;
    },
    close() {
      stopped = true;
      if (reconnectTimer !== null) timers.clearTimeout(reconnectTimer);
      reconnectTimer = null;
      const c = client;
      client = null;
      connectedAt = null;
      if (!c) return Promise.resolve();
      return new Promise<void>((resolve) => {
        // A polite DISCONNECT, but never longer than a second (the shutdown has 5 s for everything).
        const guard = setTimeout(() => {
          c.end(true);
          resolve();
        }, 1000);
        guard.unref?.();
        c.end(false, {}, () => {
          clearTimeout(guard);
          resolve();
        });
      });
    },
  };
}
