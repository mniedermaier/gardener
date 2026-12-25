import { pathToFileURL } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";

/**
 * A fake Home Assistant WebSocket API for tests and the CI smoke step
 * (docs/design/iot.md §15). Speaks the protocol as Home Assistant 2027.1
 * does (homeassistant/components/websocket_api): auth handshake, get_states,
 * subscribe_entities with the compressed initial snapshot and diffs,
 * unsubscribe_events, ping. Records every message it receives, so tests can
 * check the outgoing allowlist.
 *
 * Standalone (`tsx src/test/fakeHa.ts`, env FAKE_HA_PORT, FAKE_HA_TOKEN): serves
 * a soil moisture sensor whose value changes every 2 seconds.
 */

export interface FakeState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  /** Unix seconds. */
  lc: number;
  lu: number;
}

interface Client {
  ws: WebSocket;
  authed: boolean;
  /** subscription id → entity ids */
  subs: Map<number, Set<string>>;
}

export interface FakeHa {
  url: string;
  port: number;
  /** Every message received from any client, parsed. */
  received: Array<Record<string, unknown>>;
  connections: number;
  /** Leave pings unanswered (a hung Home Assistant). */
  ignorePings: boolean;
  states: Map<string, FakeState>;
  /** Sets a state and streams the diff to subscribers (as state_changed would). */
  setState(entityId: string, state: string, opts?: { attributes?: Record<string, unknown>; at?: number; attributesOnly?: boolean }): void;
  removeEntity(entityId: string): void;
  /** Sends raw text to every authenticated client. */
  sendRaw(text: string): void;
  /** Drops every connection (a Home Assistant restart). */
  dropAll(): void;
  /** Waits until `pred` holds (polling), or rejects after `ms`. */
  waitFor(pred: () => boolean, ms?: number): Promise<void>;
  close(): Promise<void>;
}

function compressed(s: FakeState) {
  const c: Record<string, unknown> = { s: s.state, a: s.attributes, c: "01ctx", lc: s.lc };
  if (s.lu !== s.lc) c.lu = s.lu;
  return c;
}

export async function startFakeHa({ token = "test-token", port = 0, states = [] as FakeState[] } = {}): Promise<FakeHa> {
  const wss = new WebSocketServer({ port, path: "/api/websocket" });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  const addr = wss.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const clients = new Set<Client>();
  const map = new Map(states.map((s) => [s.entity_id, s]));

  const fake: FakeHa = {
    url: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    received: [],
    connections: 0,
    ignorePings: false,
    states: map,
    setState(entityId, state, opts = {}) {
      const now = opts.at ?? Date.now() / 1000;
      const prev = map.get(entityId);
      const next: FakeState = prev
        ? { ...prev, attributes: { ...prev.attributes, ...opts.attributes } }
        : { entity_id: entityId, state, attributes: opts.attributes ?? {}, lc: now, lu: now };
      const changed = !prev || (!opts.attributesOnly && prev.state !== state);
      if (prev && !opts.attributesOnly) next.state = state;
      if (prev) {
        if (changed) next.lc = next.lu = now;
        else next.lu = now;
      }
      map.set(entityId, next);
      for (const c of clients) {
        for (const [id, ids] of c.subs) {
          if (!ids.has(entityId)) continue;
          let event: Record<string, unknown>;
          if (!prev) event = { a: { [entityId]: compressed(next) } };
          else {
            const plus: Record<string, unknown> = {};
            if (changed) {
              plus.s = next.state;
              plus.lc = next.lc;
            } else plus.lu = next.lu;
            if (opts.attributes) plus.a = opts.attributes;
            plus.c = "01ctx2";
            event = { c: { [entityId]: { "+": plus } } };
          }
          c.ws.send(JSON.stringify({ id, type: "event", event }));
        }
      }
    },
    removeEntity(entityId) {
      map.delete(entityId);
      for (const c of clients) for (const [id, ids] of c.subs) if (ids.has(entityId)) c.ws.send(JSON.stringify({ id, type: "event", event: { r: [entityId] } }));
    },
    sendRaw(text) {
      for (const c of clients) if (c.authed) c.ws.send(text);
    },
    dropAll() {
      for (const c of clients) c.ws.terminate();
    },
    async waitFor(pred, ms = 3000) {
      const start = Date.now();
      while (!pred()) {
        if (Date.now() - start > ms) throw new Error("fake HA: condition not met in time");
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of clients) c.ws.terminate();
        wss.close(() => resolve());
      }),
  };

  wss.on("connection", (ws) => {
    fake.connections++;
    const client: Client = { ws, authed: false, subs: new Map() };
    clients.add(client);
    ws.on("close", () => clients.delete(client));
    ws.send(JSON.stringify({ type: "auth_required", ha_version: "2027.1.0" }));
    ws.on("message", (data) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      fake.received.push(msg);
      const id = msg.id as number;
      if (!client.authed) {
        if (msg.type === "auth" && msg.access_token === token) {
          client.authed = true;
          ws.send(JSON.stringify({ type: "auth_ok", ha_version: "2027.1.0" }));
        } else {
          ws.send(JSON.stringify({ type: "auth_invalid", message: "Invalid access token or password" }));
          ws.close();
        }
        return;
      }
      switch (msg.type) {
        case "get_states":
          ws.send(JSON.stringify({
            id, type: "result", success: true,
            result: [...map.values()].map((s) => ({
              entity_id: s.entity_id, state: s.state, attributes: s.attributes,
              last_changed: new Date(s.lc * 1000).toISOString(), last_updated: new Date(s.lu * 1000).toISOString(),
              last_reported: new Date(s.lu * 1000).toISOString(), context: { id: "01ctx", parent_id: null, user_id: null },
            })),
          }));
          return;
        case "subscribe_entities": {
          const ids = new Set((msg.entity_ids as string[] | undefined) ?? []);
          // Home Assistant streams every entity for an empty list; the client must never send one.
          const all = ids.size === 0;
          client.subs.set(id, all ? new Set(map.keys()) : ids);
          ws.send(JSON.stringify({ id, type: "result", success: true, result: null }));
          const a: Record<string, unknown> = {};
          for (const s of map.values()) if (all || ids.has(s.entity_id)) a[s.entity_id] = compressed(s);
          ws.send(JSON.stringify({ id, type: "event", event: { a } }));
          return;
        }
        case "unsubscribe_events":
          if (client.subs.delete(msg.subscription as number)) ws.send(JSON.stringify({ id, type: "result", success: true, result: null }));
          else ws.send(JSON.stringify({ id, type: "result", success: false, error: { code: "not_found", message: "Subscription not found." } }));
          return;
        case "ping":
          if (!fake.ignorePings) ws.send(JSON.stringify({ id, type: "pong" }));
          return;
        default:
          ws.send(JSON.stringify({ id, type: "result", success: false, error: { code: "unknown_command", message: "Unknown command." } }));
      }
    });
  });

  return fake;
}

/** A Home Assistant state for tests: a soil moisture sensor by default. */
export function fakeState(entityId: string, state: string, attributes: Record<string, unknown> = {}, at = Date.now() / 1000): FakeState {
  return { entity_id: entityId, state, attributes, lc: at, lu: at };
}

export const MOISTURE_ATTRS = { device_class: "moisture", unit_of_measurement: "%", state_class: "measurement", friendly_name: "Beet 1 Moisture" };

// Standalone for the Docker smoke test.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.FAKE_HA_PORT) || 8123;
  const token = process.env.FAKE_HA_TOKEN || "test-token";
  const now = Date.now() / 1000;
  const fake = await startFakeHa({
    port,
    token,
    states: [
      fakeState("sensor.beet_1_moisture", "41", MOISTURE_ATTRS, now - 3 * 86_400),
      fakeState("sensor.beet_1_battery", "87", { device_class: "battery", unit_of_measurement: "%", friendly_name: "Beet 1 Battery" }, now),
      fakeState("sensor.kitchen_power", "120", { device_class: "power", unit_of_measurement: "W" }, now),
    ],
  });
  console.log(`fake Home Assistant on port ${fake.port}`);
  let v = 41;
  setInterval(() => {
    v = v >= 60 ? 30 : v + 2;
    fake.setState("sensor.beet_1_moisture", String(v));
  }, 2000);
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => void fake.close().then(() => process.exit(0)));
}
