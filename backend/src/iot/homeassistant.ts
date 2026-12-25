import { lookup } from "node:dns/promises";
import { isIP, connect as tcpConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { IOT_LIMITS } from "../limits.js";
import type { SourceDetail, SourceState } from "./types.js";

/**
 * Home Assistant WebSocket client (docs/design/iot.md §4.1), on Node's global
 * WebSocket (no dependency). Read-only by construction: `send` refuses every
 * message type outside HA_ALLOWED_TYPES, and a test asserts that nothing else
 * reaches the server.
 *
 * Protocol as of Home Assistant 2027.1 (homeassistant/components/websocket_api):
 * `subscribe_entities` answers with a result, then one event `{ a: {...} }`
 * holding every subscribed entity's compressed state (`s`, `a`, `c`, `lc`,
 * and `lu` only when it differs from `lc`; times are unix seconds), then
 * events `{ c: { id: { "+": {...}, "-": {...} } } }` with `lc` when the state
 * changed or else `lu`, `{ a: ... }` for an added and `{ r: [...] }` for a
 * removed entity. It listens to `state_changed` only: unchanged reports
 * (`state_reported`) are not streamed and there is no `lr` field, so Home
 * Assistant sensors are on-change (decided while implementing PR 1). An empty
 * `entity_ids` list subscribes to every entity, so the client never sends one.
 */

export const HA_ALLOWED_TYPES = ["auth", "get_states", "subscribe_entities", "unsubscribe_events", "ping"] as const;
type AllowedType = (typeof HA_ALLOWED_TYPES)[number];

/** Throws for any outgoing message type outside the allowlist (every send goes through it). */
export function assertAllowedType(type: string): void {
  if (!(HA_ALLOWED_TYPES as readonly string[]).includes(type)) throw new Error(`Refusing to send Home Assistant message type "${type}"`);
}

/** A compressed state as sent by subscribe_entities. */
export interface CompressedState {
  s?: unknown;
  a?: Record<string, unknown>;
  /** Context id (or object); not used. */
  c?: unknown;
  lc?: number;
  lu?: number;
}

export interface EntitiesEvent {
  a?: Record<string, CompressedState>;
  c?: Record<string, { "+"?: CompressedState; "-"?: { a?: string[] } }>;
  r?: string[];
}

export interface HaClientEvents {
  status(state: SourceState, detail?: SourceDetail): void;
  /** The answer to get_states (full state objects). */
  states(states: unknown[]): void;
  /** An entities event (the snapshot is its `a` part, see ingest.ts). */
  entities(event: EntitiesEvent): void;
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface HaClientOptions {
  wsUrl: string;
  token: string;
  events: HaClientEvents;
  WebSocketImpl?: typeof WebSocket;
  timers?: Timers;
  random?: () => number;
  log?: (msg: string) => void;
  /** First reconnect delay (1 s); doubles up to `backoffMaxMs` (60 s). */
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** After auth_invalid (5 min). */
  authRetryMs?: number;
  /** A connection that lasted this long resets the backoff (5 min). */
  stableMs?: number;
  /** Ping interval; a ping unanswered by the next one closes the socket (30 s). */
  pingMs?: number;
  /** Until auth_ok (15 s). */
  connectTimeoutMs?: number;
  /** Largest message parsed (16 MB); larger ones are dropped before JSON.parse. */
  maxMessageChars?: number;
  /**
   * Finds why a connection failed when the WebSocket does not say (Node's
   * WebSocket reports no cause). Default: a DNS lookup and a TCP (TLS) connect
   * to the host, closed at once; nothing is sent.
   */
  diagnose?: (wsUrl: string) => Promise<SourceDetail | undefined>;
}

export interface HaClient {
  start(): void;
  stop(): void;
  /** The accepted entity ids to stream; re-subscribes when the set changes. */
  setEntities(ids: Iterable<string>): void;
  /** Sends get_states unless one is in flight or the client is not connected; true when sent. */
  requestStates(): boolean;
  readonly connected: boolean;
}

const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** A fixed detail key for a connection error; never the error's text. */
export function detailOf(err: unknown): SourceDetail | undefined {
  const seen = new Set<unknown>();
  let e: unknown = err;
  while (e && typeof e === "object" && !seen.has(e)) {
    seen.add(e);
    const code = String((e as { code?: unknown }).code ?? "");
    const msg = String((e as { message?: unknown }).message ?? "");
    if (code === "ENOTFOUND" || code === "EAI_AGAIN" || /getaddrinfo/i.test(msg)) return "dns";
    if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EHOSTUNREACH" || code === "ENETUNREACH") return "refused";
    if (/CERT|SSL|TLS|SELF_SIGNED/i.test(code) || /certificate|tls|ssl/i.test(msg)) return "tls";
    e = (e as { cause?: unknown; error?: unknown }).cause ?? (e as { error?: unknown }).error;
  }
  return undefined;
}

/** The default `diagnose`: which step of reaching the host fails (dns, refused, tls), or undefined. */
export async function probeHost(
  wsUrl: string,
  { timeoutMs = 5000, lookup: resolve = lookup }: { timeoutMs?: number; lookup?: (host: string) => Promise<unknown> } = {},
): Promise<SourceDetail | undefined> {
  const u = new URL(wsUrl);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const secure = u.protocol === "wss:";
  const port = Number(u.port) || (secure ? 443 : 80);
  // One deadline for the whole probe: a resolver that hangs counts as a DNS failure.
  const deadline = Date.now() + timeoutMs;
  if (!isIP(host)) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((r) => {
      timer = setTimeout(() => r("timeout"), timeoutMs);
    });
    try {
      if ((await Promise.race([resolve(host), timedOut])) === "timeout") return "dns";
    } catch {
      return "dns";
    } finally {
      clearTimeout(timer);
    }
  }
  return new Promise((done) => {
    const socket = secure ? tlsConnect({ host, port, servername: isIP(host) ? undefined : host }) : tcpConnect({ host, port });
    const finish = (detail: SourceDetail | undefined) => {
      socket.destroy();
      done(detail);
    };
    socket.setTimeout(Math.max(1, deadline - Date.now()), () => finish(undefined));
    socket.once(secure ? "secureConnect" : "connect", () => finish(undefined));
    socket.once("error", (err) => finish(detailOf(err) ?? (secure ? "tls" : undefined)));
  });
}

export function createHaClient(opts: HaClientOptions): HaClient {
  const WS = opts.WebSocketImpl ?? globalThis.WebSocket;
  const timers = opts.timers ?? realTimers;
  const random = opts.random ?? Math.random;
  const log = opts.log ?? ((m: string) => console.warn(m));
  const base = opts.backoffBaseMs ?? 1000;
  const maxDelay = opts.backoffMaxMs ?? 60_000;
  const authRetry = opts.authRetryMs ?? 5 * 60_000;
  const diagnose = opts.diagnose ?? ((url: string) => probeHost(url));
  const stableMs = opts.stableMs ?? 5 * 60_000;
  const pingMs = opts.pingMs ?? 30_000;
  const connectTimeoutMs = opts.connectTimeoutMs ?? 15_000;
  const maxChars = opts.maxMessageChars ?? IOT_LIMITS.haMessageChars;

  let ws: WebSocket | null = null;
  let stopped = true;
  let attempt = 0;
  let connectedAt: number | null = null;
  let authFailed = false;
  let lastDetail: SourceDetail | undefined;
  let nextId = 1;
  let reconnectTimer: unknown = null;
  let pingTimer: unknown = null;
  let lastHandlerLog = -Infinity;
  /** A diagnose probe is running. */
  let probing = false;
  let connectTimer: unknown = null;
  let pingOutstanding = false;
  let statesInFlight: number | null = null;
  let subscriptionId: number | null = null;
  let wanted: string[] = [];
  let subscribed: string[] = [];

  const clear = (h: unknown) => {
    if (h !== null) timers.clearTimeout(h);
  };

  function send(msg: { type: AllowedType; [k: string]: unknown }): number | null {
    // Read-only by construction: nothing outside the allowlist ever leaves.
    assertAllowedType(msg.type);
    if (!ws || ws.readyState !== 1) return null;
    const out = msg.type === "auth" ? msg : { id: nextId++, ...msg };
    ws.send(JSON.stringify(out));
    return (out as { id?: number }).id ?? null;
  }

  function subscribe() {
    if (subscriptionId !== null) {
      send({ type: "unsubscribe_events", subscription: subscriptionId });
      subscriptionId = null;
    }
    subscribed = wanted;
    // Never an empty list: Home Assistant would stream every entity.
    if (!wanted.length) return;
    subscriptionId = send({ type: "subscribe_entities", entity_ids: wanted });
  }

  function schedulePing() {
    clear(pingTimer);
    pingTimer = timers.setTimeout(() => {
      if (!ws || connectedAt === null) return;
      if (pingOutstanding) {
        log("[gardener] Home Assistant did not answer a ping; reconnecting.");
        ws.close();
        return;
      }
      pingOutstanding = true;
      send({ type: "ping" });
      schedulePing();
    }, pingMs);
  }

  function onMessage(data: unknown) {
    let text: string;
    if (typeof data === "string") text = data;
    else if (data instanceof ArrayBuffer) {
      if (data.byteLength > maxChars) {
        log(`[gardener] dropped a Home Assistant message of ${data.byteLength} bytes (over the cap).`);
        return;
      }
      text = new TextDecoder().decode(data);
    } else return;
    if (text.length > maxChars) {
      log(`[gardener] dropped a Home Assistant message of ${text.length} characters (over the cap).`);
      return;
    }
    let msg: { type?: unknown; id?: unknown; success?: unknown; result?: unknown; event?: unknown };
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "auth_required":
        send({ type: "auth", access_token: opts.token });
        return;
      case "auth_ok":
        clear(connectTimer);
        connectedAt = Date.now();
        authFailed = false;
        lastDetail = undefined;
        opts.events.status("connected");
        statesInFlight = send({ type: "get_states" });
        subscribe();
        schedulePing();
        return;
      case "auth_invalid":
        authFailed = true;
        log("[gardener] Home Assistant rejected the access token (HA_TOKEN). Retrying in 5 minutes.");
        ws?.close();
        return;
      case "pong":
        pingOutstanding = false;
        return;
      case "result":
        if (msg.id === statesInFlight) {
          statesInFlight = null;
          if (msg.success === true && Array.isArray(msg.result)) opts.events.states(msg.result);
        } else if (msg.id === subscriptionId && msg.success !== true) {
          log("[gardener] Home Assistant refused the entity subscription.");
          subscriptionId = null;
        }
        return;
      case "event":
        if (msg.id === subscriptionId && subscriptionId !== null && msg.event && typeof msg.event === "object") {
          opts.events.entities(msg.event as EntitiesEvent);
        }
        return;
    }
  }

  function onClose(opened: boolean) {
    clear(pingTimer);
    clear(connectTimer);
    const wasStable = connectedAt !== null && Date.now() - connectedAt >= stableMs;
    ws = null;
    connectedAt = null;
    subscriptionId = null;
    subscribed = [];
    statesInFlight = null;
    pingOutstanding = false;
    if (stopped) return;
    if (wasStable) attempt = 0;
    let delay: number;
    if (authFailed) {
      opts.events.status("auth_failed");
      delay = authRetry;
    } else {
      opts.events.status("backoff", lastDetail);
      if (!opened && lastDetail === undefined && !probing) {
        // The WebSocket gave no reason: find it, and report it while this backoff lasts (one probe at a time).
        const pending = attempt;
        probing = true;
        void diagnose(opts.wsUrl)
          .then((detail) => {
            if (detail && !stopped && ws === null && attempt === pending + 1) {
              lastDetail = detail;
              opts.events.status("backoff", detail);
            }
          })
          .catch(() => {})
          .finally(() => {
            probing = false;
          });
      }
      const exp = Math.min(maxDelay, base * 2 ** attempt);
      delay = exp * (0.8 + 0.4 * random());
      attempt++;
    }
    reconnectTimer = timers.setTimeout(connect, delay);
  }

  function connect() {
    reconnectTimer = null;
    if (stopped) return;
    opts.events.status("connecting");
    lastDetail = undefined;
    let socket: WebSocket;
    try {
      socket = new WS(opts.wsUrl);
    } catch (err) {
      lastDetail = detailOf(err);
      log("[gardener] cannot open the Home Assistant WebSocket.");
      ws = null;
      onClose(false);
      return;
    }
    ws = socket;
    socket.binaryType = "arraybuffer";
    let opened = false;
    socket.addEventListener("open", () => {
      opened = true;
    });
    connectTimer = timers.setTimeout(() => {
      log("[gardener] Home Assistant did not complete the handshake in time.");
      socket.close();
    }, connectTimeoutMs);
    socket.addEventListener("message", (e) => {
      if (ws !== socket) return;
      try {
        onMessage((e as MessageEvent).data);
      } catch (err) {
        // A failing handler (the service guards its own) must not end the process.
        const now = Date.now();
        if (now - lastHandlerLog >= 60_000) {
          lastHandlerLog = now;
          log(`[gardener] a Home Assistant message could not be handled: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    });
    socket.addEventListener("error", (e) => {
      if (ws !== socket) return;
      lastDetail = detailOf(e) ?? lastDetail;
    });
    socket.addEventListener("close", () => {
      if (ws === socket) onClose(opened);
    });
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      attempt = 0;
      connect();
    },
    stop() {
      stopped = true;
      clear(reconnectTimer);
      clear(pingTimer);
      clear(connectTimer);
      reconnectTimer = pingTimer = connectTimer = null;
      const socket = ws;
      ws = null;
      connectedAt = null;
      try {
        socket?.close();
      } catch {
        // already closing
      }
    },
    setEntities(ids) {
      const next = [...new Set(ids)].sort();
      wanted = next;
      if (connectedAt === null) return;
      if (next.length === subscribed.length && next.every((id, i) => id === subscribed[i])) return;
      subscribe();
    },
    requestStates() {
      if (connectedAt === null || statesInFlight !== null) return false;
      statesInFlight = send({ type: "get_states" });
      return statesInFlight !== null;
    },
    get connected() {
      return connectedAt !== null;
    },
  };
}
