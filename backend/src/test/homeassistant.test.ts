import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { closeDb, getDb } from "../db.js";
import { assertAllowedType, createHaClient, HA_ALLOWED_TYPES, probeHost } from "../iot/homeassistant.js";
import { createIotService, type IotService } from "../iot/service.js";
import { fakeState, MOISTURE_ATTRS, startFakeHa, type FakeHa } from "./fakeHa.js";
import "./server.js"; // DB_PATH=:memory:

/** The Home Assistant source against a fake HA WebSocket server (docs/design/iot.md §4.1, §15). */

const TOKEN = "ha-secret-token-123";
const MOISTURE = "sensor.beet_1_moisture";
const BATTERY = "sensor.beet_1_battery";

let fake: FakeHa | null = null;
let service: IotService | null = null;
const logs: string[] = [];

afterEach(async () => {
  await service?.stop();
  service = null;
  await fake?.close();
  fake = null;
  closeDb();
  logs.length = 0;
});

/** Real time plus an offset the test can move (HA's timestamps come from the real clock). */
function shiftClock() {
  let offset = 0;
  return { now: () => new Date(Date.now() + offset), advance: (s: number) => { offset += s * 1000; } };
}

async function setup(states = defaultStates(), haOptions = {}) {
  closeDb();
  getDb();
  fake = await startFakeHa({ token: TOKEN, states });
  const clock = shiftClock();
  service = createIotService({
    config: { ha: { wsUrl: `ws://127.0.0.1:${fake.port}/api/websocket`, token: TOKEN }, rawDays: 14, hourlyDays: 1095, maxSensors: 100 },
    getDb,
    now: clock.now,
    timers: false,
    log: (m) => logs.push(m),
    haOptions: { backoffBaseMs: 20, backoffMaxMs: 50, authRetryMs: 50, ...haOptions },
  });
  service.start();
  await fake.waitFor(() => service!.list().sensors.length > 0);
  return { fake, service, clock };
}

function defaultStates() {
  const now = Date.now() / 1000;
  return [
    fakeState(MOISTURE, "41", MOISTURE_ATTRS, now - 3 * 86_400),
    fakeState(BATTERY, "87", { device_class: "battery", unit_of_measurement: "%", friendly_name: "Beet 1 Battery" }, now - 60),
    fakeState("sensor.kitchen_power", "120", { device_class: "power", unit_of_measurement: "W" }, now),
    fakeState("sensor.rain_today", "1.2", { device_class: "precipitation", unit_of_measurement: "mm", friendly_name: "Rain today" }, now),
  ];
}

const types = (f: FakeHa) => f.received.map((m) => String(m.type));
const rawRows = () => getDb().prepare("SELECT ts, value FROM readings_raw ORDER BY ts").all() as Array<{ ts: number; value: number }>;
const idOf = (s: IotService, origin: string) => s.list().sensors.find((x) => x.origin === origin)!.id;

test("handshake, get_states at connect: relevant entities become pending candidates, nothing is subscribed or stored", async () => {
  const { fake, service } = await setup();
  const list = service.list();
  assert.deepEqual(list.sources.map((s) => [s.kind, s.state]), [["ha", "connected"]]);
  const origins = list.sensors.map((s) => s.origin).sort();
  assert.deepEqual(origins, [BATTERY, MOISTURE, "sensor.rain_today"]);
  const moisture = list.sensors.find((s) => s.origin === MOISTURE)!;
  assert.equal(moisture.status, "pending");
  assert.equal(moisture.kind, "soil_moisture");
  assert.equal(moisture.latest?.value, 41);
  assert.equal(moisture.battery?.value, 87, "the battery of the same device is linked");
  assert.equal(list.sensors.find((s) => s.origin === "sensor.rain_today")!.problem, "value_mode");
  assert.deepEqual(types(fake).slice(0, 2), ["auth", "get_states"]);
  assert.ok(!types(fake).includes("subscribe_entities"), "no accepted entity: no subscription (an empty list would stream everything)");
  assert.equal((getDb().prepare("SELECT count(*) AS n FROM sensors").get() as { n: number }).n, 0, "pending candidates store nothing");
});

test("accept subscribes to the accepted entity (and its battery); the snapshot value is written at accept time, never backdated", async () => {
  const { fake, service, clock } = await setup();
  const id = idOf(service, MOISTURE);
  const dto = service.patch(id, { status: "accepted" });
  assert.equal(dto.status, "accepted");
  assert.equal(dto.reportsUnchanged, false);
  const row = getDb().prepare("SELECT reports_unchanged, accepted_at FROM sensors WHERE id = ?").get(id) as { reports_unchanged: number; accepted_at: number };
  assert.equal(row.reports_unchanged, 0, "Home Assistant sensors are on-change");
  await fake.waitFor(() => types(fake).includes("subscribe_entities"));
  const sub = fake.received.find((m) => m.type === "subscribe_entities")!;
  assert.deepEqual(sub.entity_ids, [BATTERY, MOISTURE]);
  await fake.waitFor(() => service.list().sensors.find((s) => s.id === id)?.latest !== undefined);
  service.flush(true);
  assert.deepEqual(rawRows(), [{ ts: row.accepted_at, value: 41 }], "last changed 3 days ago, written at accepted_at");

  // A change is a reading at its last-changed time.
  clock.advance(120);
  const at = clock.now().getTime() / 1000;
  fake.setState(MOISTURE, "38", { at });
  await fake.waitFor(() => service.list().sensors.find((s) => s.id === id)?.latest?.value === 38);
  service.flush(true);
  assert.deepEqual(rawRows()[1], { ts: Math.floor(at), value: 38 });

  // A change within 10 s of the last row waits for the spacing and is written then (not lost).
  fake.setState(MOISTURE, "30", { at: at + 2 });
  await fake.waitFor(() => service.list().sensors.find((s) => s.id === id)?.latest?.value === 30);
  service.flush();
  assert.equal(rawRows().length, 2, "deferred");
  clock.advance(10);
  service.flush();
  assert.deepEqual(rawRows()[2], { ts: Math.floor(at) + 10, value: 30 });
});

test("reconnect re-subscribes; the repeated snapshot adds no duplicate point", async () => {
  const { fake, service } = await setup();
  const id = idOf(service, MOISTURE);
  service.patch(id, { status: "accepted" });
  await fake.waitFor(() => service.list().sensors.find((s) => s.id === id)?.latest !== undefined);
  fake.setState(MOISTURE, "36");
  await fake.waitFor(() => service.list().sensors.find((s) => s.id === id)?.latest?.value === 36);
  service.flush(true);
  const before = rawRows();
  const subs = () => fake.received.filter((m) => m.type === "subscribe_entities").length;
  assert.equal(subs(), 1);

  fake.dropAll();
  await fake.waitFor(() => fake.connections === 2 && subs() === 2, 3000);
  // Give the snapshot time to arrive and be handled.
  await new Promise((r) => setTimeout(r, 100));
  service.flush(true);
  assert.deepEqual(rawRows(), before, "snapshot with lu <= last stored ts: latest only");
  assert.equal(service.list().sources[0].state, "connected");
});

test("ignoring the last accepted sensor unsubscribes and never subscribes with an empty list", async () => {
  const { fake, service } = await setup();
  const id = idOf(service, MOISTURE);
  service.patch(id, { status: "accepted" });
  await fake.waitFor(() => types(fake).includes("subscribe_entities"));
  service.patch(id, { status: "ignored" });
  await fake.waitFor(() => types(fake).includes("unsubscribe_events"));
  for (const m of fake.received.filter((m) => m.type === "subscribe_entities")) assert.ok(Array.isArray(m.entity_ids) && (m.entity_ids as string[]).length > 0);
});

test("?discover=1 runs get_states at most once per 30 s", async () => {
  const { fake, service, clock } = await setup();
  const count = () => types(fake).filter((t) => t === "get_states").length;
  assert.equal(count(), 1, "once at connect");
  clock.advance(31);
  service.list({ discover: true });
  service.list({ discover: true });
  await fake.waitFor(() => count() === 2);
  clock.advance(10);
  service.list({ discover: true });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(count(), 2, "throttled");
  clock.advance(25);
  service.list({ discover: true });
  await fake.waitFor(() => count() === 3);
  service.list(); // without discover: no get_states
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(count(), 3);
});

test("only allowlisted message types are ever sent, and the client refuses others", async () => {
  const { fake, service, clock } = await setup();
  const id = idOf(service, MOISTURE);
  service.patch(id, { status: "accepted" });
  clock.advance(60);
  service.list({ discover: true });
  service.patch(id, { status: "ignored" });
  service.patch(id, { status: "accepted" });
  fake.dropAll();
  await fake.waitFor(() => fake.connections === 2);
  await new Promise((r) => setTimeout(r, 100));
  const allowed = new Set<string>(HA_ALLOWED_TYPES);
  for (const t of types(fake)) assert.ok(allowed.has(t), `sent ${t}`);
  assert.deepEqual([...allowed].sort(), ["auth", "get_states", "ping", "subscribe_entities", "unsubscribe_events"]);
});

test("pings keep the connection checked; a pong-less server is reconnected", async () => {
  const { fake } = await setup(defaultStates(), { pingMs: 30 });
  await fake.waitFor(() => types(fake).filter((t) => t === "ping").length >= 3);
  assert.equal(fake.connections, 1, "answered pings keep the connection");
  fake.ignorePings = true;
  await fake.waitFor(() => fake.connections >= 2, 3000);
  assert.ok(logs.some((l) => /did not answer a ping; reconnecting/.test(l)));
});

test("a message over 16 MB is dropped before parsing", async () => {
  const { fake, service } = await setup();
  const id = idOf(service, MOISTURE);
  service.patch(id, { status: "accepted" });
  await fake.waitFor(() => types(fake).includes("subscribe_entities"));
  const subId = fake.received.find((m) => m.type === "subscribe_entities")!.id;
  const pad = "x".repeat(17 * 1024 * 1024);
  const parse = JSON.parse;
  let parsedBig = false;
  JSON.parse = ((text: string, ...rest: unknown[]) => {
    if (typeof text === "string" && text.length > 16 * 1024 * 1024) parsedBig = true;
    return (parse as (t: string, ...r: unknown[]) => unknown)(text, ...rest);
  }) as typeof JSON.parse;
  try {
    fake.sendRaw(JSON.stringify({ id: subId, type: "event", event: { c: { [MOISTURE]: { "+": { s: "12", lc: Date.now() / 1000, a: { pad } } } } } }));
    await fake.waitFor(() => logs.some((l) => /dropped a Home Assistant message/.test(l)), 5000);
  } finally {
    JSON.parse = parse;
  }
  assert.equal(parsedBig, false);
  assert.notEqual(service.list().sensors.find((s) => s.id === id)?.latest?.value, 12);
});

test("a rejected token: auth_failed, retried later; the token appears in no log line or response", async () => {
  closeDb();
  getDb();
  fake = await startFakeHa({ token: "the-right-one", states: defaultStates() });
  service = createIotService({
    config: { ha: { wsUrl: `ws://127.0.0.1:${fake.port}/api/websocket`, token: TOKEN }, rawDays: 14, hourlyDays: 1095, maxSensors: 100 },
    getDb,
    timers: false,
    log: (m) => logs.push(m),
    haOptions: { authRetryMs: 30 },
  });
  service.start();
  await fake.waitFor(() => service!.list().sources[0].state === "auth_failed");
  await fake.waitFor(() => fake!.connections >= 2, 2000);
  assert.ok(!JSON.stringify(service.list()).includes(TOKEN));
  assert.ok(!logs.join("\n").includes(TOKEN));
});

test("HA down at start: status backoff with a fixed detail key, stored data served", async () => {
  closeDb();
  getDb();
  service = createIotService({
    config: { ha: { wsUrl: "ws://127.0.0.1:1/api/websocket", token: TOKEN }, rawDays: 14, hourlyDays: 1095, maxSensors: 100 },
    getDb,
    timers: false,
    log: (m) => logs.push(m),
    haOptions: { backoffBaseMs: 1000 },
  });
  service.start();
  const start = Date.now();
  // Node's WebSocket gives no cause: the client probes the host and reports the detail during the backoff.
  while (!service.list().sources[0].detail && Date.now() - start < 3000) await new Promise((r) => setTimeout(r, 10));
  const src = service.list().sources[0];
  assert.equal(src.state, "backoff");
  assert.equal(src.detail, "refused", "nothing listens on port 1");
});

test("client: every outgoing type is checked; call_service and friends are refused", () => {
  for (const t of HA_ALLOWED_TYPES) assert.doesNotThrow(() => assertAllowedType(t));
  for (const t of ["call_service", "fire_event", "execute_script", "subscribe_events", "config/entity_registry/list", "render_template"]) {
    assert.throws(() => assertAllowedType(t), /Refusing/);
  }
  // The guard sits on the only path to the socket: one `ws.send(`, inside `send()`, after the check.
  const src = readFileSync(new URL("../iot/homeassistant.ts", import.meta.url), "utf8");
  assert.equal(src.match(/\.send\(/g)?.length, 1, "exactly one socket send");
  const body = src.slice(src.indexOf("function send("), src.indexOf("ws.send("));
  assert.match(body, /^\s*assertAllowedType\(msg\.type\);$/m);
});

test("a database error while handling a message is logged once and shown as storage_error, never an uncaughtException", async () => {
  const uncaught: unknown[] = [];
  const onUncaught = (e: unknown) => uncaught.push(e);
  process.on("uncaughtException", onUncaught);
  const { fake, service } = await setup();
  const db = getDb();
  const prepare = db.prepare;
  try {
    service.patch(idOf(service, MOISTURE), { status: "accepted" });
    await fake.waitFor(() => types(fake).includes("subscribe_entities"));
    db.prepare = (() => {
      throw new Error("disk I/O error");
    }) as typeof db.prepare;
    // A reconnect brings get_states again, whose rows update fails, twice.
    fake.dropAll();
    await fake.waitFor(() => fake.connections === 2 && types(fake).filter((t) => t === "get_states").length >= 2);
    fake.dropAll();
    await fake.waitFor(() => fake.connections === 3 && types(fake).filter((t) => t === "get_states").length >= 3);
    await new Promise((r) => setTimeout(r, 50));
    db.prepare = prepare;
    assert.equal(uncaught.length, 0);
    assert.equal(logs.filter((l) => /sensor ingest failed: disk I\/O error/.test(l)).length, 1, logs.join("\n"));
    assert.equal(service.list().sources[0].detail, "storage_error");
    service.flush(true);
    assert.equal(service.list().sources[0].detail, undefined, "a successful flush clears it");
  } finally {
    db.prepare = prepare;
    process.off("uncaughtException", onUncaught);
  }
});

test("client: a throwing event handler is caught and logged, the connection stays", async () => {
  fake = await startFakeHa({ token: TOKEN, states: defaultStates() });
  const seen: string[] = [];
  const client = createHaClient({
    wsUrl: `ws://127.0.0.1:${fake.port}/api/websocket`,
    token: TOKEN,
    log: (m) => logs.push(m),
    events: {
      status: (s) => seen.push(s),
      states: () => {
        throw new Error("boom");
      },
      entities: () => {},
    },
  });
  client.start();
  try {
    await fake.waitFor(() => logs.some((l) => /could not be handled: boom/.test(l)));
    assert.ok(client.connected);
    assert.equal(fake.connections, 1);
  } finally {
    client.stop();
  }
});

test("probeHost: a closed port is refused, an unknown name is dns, a listening port has no detail", async () => {
  assert.equal(await probeHost("ws://127.0.0.1:1/api/websocket"), "refused");
  const failing = async () => {
    throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
  };
  assert.equal(await probeHost("ws://garden.example:8123/api/websocket", { lookup: failing }), "dns");
  // A resolver that never answers runs into the probe's deadline: dns.
  const started = Date.now();
  assert.equal(await probeHost("ws://garden.example:8123/api/websocket", { lookup: () => new Promise(() => {}), timeoutMs: 50 }), "dns");
  assert.ok(Date.now() - started < 1000);
  fake = await startFakeHa({ token: TOKEN });
  assert.equal(await probeHost(`ws://127.0.0.1:${fake.port}/api/websocket`), undefined);
});

test("client: one diagnose probe at a time, however fast the reconnects fail", async () => {
  let running = 0;
  let calls = 0;
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  const client = createHaClient({
    wsUrl: "ws://127.0.0.1:1/api/websocket",
    token: TOKEN,
    log: () => {},
    backoffBaseMs: 5,
    backoffMaxMs: 5,
    diagnose: async () => {
      calls++;
      running++;
      assert.equal(running, 1, "a second probe while one is pending");
      await held;
      running--;
      return "refused";
    },
    events: { status: () => {}, states: () => {}, entities: () => {} },
  });
  client.start();
  try {
    await new Promise((r) => setTimeout(r, 150)); // many failed attempts
    assert.equal(calls, 1);
    release();
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(calls >= 2, "probing resumes once the first finished");
  } finally {
    release();
    client.stop();
  }
});
