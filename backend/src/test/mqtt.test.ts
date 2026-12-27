import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { closeDb, getDb } from "../db.js";
import type { MqttConfig } from "../iot/config.js";
import { createMqttTransport, type MqttTransport } from "../iot/mqtt.js";
import { createIotService, type IotService } from "../iot/service.js";
import type { SensorDto } from "../iot/types.js";
import { startBroker, waitFor, type TestBroker } from "./broker.js";
import "./server.js"; // DB_PATH=:memory:


/** The single value of a one-row, one-column query. */
const cell = (sql: string, ...args: unknown[]) => Object.values(getDb().prepare(sql).get(...args) as Record<string, unknown>)[0];
/**
 * The MQTT source against an in-process broker (aedes) with the real mqtt.js
 * client (docs/design/iot.md §4.3–§4.6, §15): discovery, retained messages,
 * the pipeline shared with Home Assistant, resubscribe after a broker
 * restart, refused logins, the flood limit, caps, and no publish ever.
 */

let broker: TestBroker | null = null;
let service: IotService | null = null;
const logs: string[] = [];

afterEach(async () => {
  await service?.stop();
  service = null;
  await broker?.close();
  broker = null;
  closeDb();
  logs.length = 0;
});

/** Base time plus an offset the test moves (raw rows are spaced 10 s). */
function shiftClock(baseNow = Date.now) {
  let offset = 0;
  return { now: () => new Date(baseNow() + offset), advance: (s: number) => { offset += s * 1000; } };
}

const FAST = { backoffBaseMs: 20, backoffMaxMs: 50, authRetryMs: 80 };

function mqttConfig(port: number, extra: Partial<MqttConfig> = {}): MqttConfig {
  return { url: `mqtt://127.0.0.1:${port}`, tlsInsecure: false, protocol: 4, discoveryPrefix: "homeassistant", ...extra };
}

function startService(port: number, extra: Partial<MqttConfig> = {}, clock = shiftClock(), fresh = true) {
  if (fresh) {
    closeDb();
    getDb();
  }
  service = createIotService({
    config: { mqtt: mqttConfig(port, extra), rawDays: 14, hourlyDays: 1095, maxSensors: 100 },
    getDb,
    now: clock.now,
    timers: false,
    log: (m) => logs.push(m),
    mqttOptions: FAST,
  });
  service.start();
  return { service, clock };
}

const mqttSource = (s: IotService) => s.list().sources.find((x) => x.kind === "mqtt");
const connected = (s: IotService) => mqttSource(s)?.state === "connected";
const byOrigin = (s: IotService, origin: string, discover = false): SensorDto | undefined => s.list({ discover, statuses: ["pending", "accepted", "ignored"] }).sensors.find((x) => x.origin === origin);
const rawRows = () => getDb().prepare("SELECT ts, value FROM readings_raw ORDER BY ts").all() as Array<{ ts: number; value: number }>;

const ESPHOME_CONFIG = {
  dev_cla: "moisture", unit_of_meas: "%", stat_cla: "measurement", name: "Soil Moisture",
  stat_t: "garden-node/sensor/soil_moisture/state", avty_t: "garden-node/status", uniq_id: "garden-node-soil",
  dev: { ids: "a4cf12aabbcc", name: "garden-node" },
};
const ESP_STATE = "garden-node/sensor/soil_moisture/state";

async function discoverEsphome(b: TestBroker) {
  await b.publish("homeassistant/sensor/garden-node/soil_moisture/config", JSON.stringify(ESPHOME_CONFIG), true);
  await b.publish(ESP_STATE, "41.3", true);
  await b.publish("garden-node/status", "online", true);
}

test("discovery: a retained config becomes a pending sensor; its retained state shows while Settings is open; nothing is stored", async () => {
  broker = await startBroker();
  await discoverEsphome(broker);
  const { service: s } = startService(broker.port);
  await waitFor(() => connected(s) && !!byOrigin(s, ESP_STATE), 5000, "discovered");
  const pending = byOrigin(s, ESP_STATE)!;
  assert.equal(pending.source, "mqtt");
  assert.equal(pending.status, "pending");
  assert.equal(pending.kind, "soil_moisture");
  assert.match(pending.id, /^mq-[0-9a-f]{16}$/);
  assert.equal(pending.reportsUnchanged, true);
  assert.equal(pending.latest, undefined, "the state topic of a pending sensor is not subscribed until Settings asks");
  // Settings › Sensors open (discover=1): pending state topics are subscribed, the retained value arrives.
  s.list({ discover: true });
  await waitFor(() => byOrigin(s, ESP_STATE)?.latest?.value === 41.3, 5000, "pending latest");
  assert.equal(byOrigin(s, ESP_STATE)?.latest?.retained, true, "a replayed value is marked: its time is unknown");
  assert.equal(cell("SELECT count(*) AS n FROM sensors"), 0, "pending sensors live in memory");
  const subs = broker.subscriptions.get(broker.connects[0])!;
  assert.ok(subs.includes("homeassistant/+/+/config") && subs.includes("homeassistant/+/+/+/config"));
  assert.ok(!subs.includes("#"), "never #");
});

test("accept: reports_unchanged = 1, retained states are latest-only, live states are readings through the shared pipeline", async () => {
  broker = await startBroker();
  await discoverEsphome(broker);
  let { service: s, clock } = startService(broker.port);
  await waitFor(() => !!byOrigin(s, ESP_STATE, true)?.latest, 5000, "pending latest");
  const id = byOrigin(s, ESP_STATE)!.id;
  const dto = s.patch(id, { status: "accepted" });
  assert.equal(dto.status, "accepted");
  assert.equal(cell("SELECT reports_unchanged AS r, source FROM sensors WHERE id = ?", id), 1);
  assert.equal(cell("SELECT source FROM sensors WHERE id = ?", id), "mqtt");

  // A restart subscribes again and the broker replays the retained state: latest-only, never a reading.
  await broker.publish(ESP_STATE, "42", true);
  await waitFor(() => s.list().sensors.find((x) => x.id === id)?.latest?.value === 42, 5000, "live value");
  getDb().prepare("DELETE FROM readings_raw").run();
  getDb().prepare("DELETE FROM readings_hourly").run();
  await s.stop();
  getDb().prepare("DELETE FROM readings_raw").run();
  getDb().prepare("UPDATE sensors SET last_value = NULL, last_ts = NULL").run();
  ({ service: s } = startService(broker.port, {}, clock, false));
  await waitFor(() => connected(s) && s.list().sensors.find((x) => x.id === id)?.latest?.value === 42, 5000, "retained latest after the restart");
  assert.equal(s.list().sensors.find((x) => x.id === id)?.latest?.retained, true);
  s.flush(true);
  assert.equal(rawRows().length, 0, "a retained state is never a reading");

  clock.advance(5);
  await broker.publish(ESP_STATE, "43.5");
  await waitFor(() => s.list().sensors.find((x) => x.id === id)?.latest?.value === 43.5, 5000, "live value");
  assert.equal(s.list().sensors.find((x) => x.id === id)?.latest?.retained, undefined, "a live value has its time");
  clock.advance(20);
  await broker.publish(ESP_STATE, "40");
  await waitFor(() => s.list().sensors.find((x) => x.id === id)?.latest?.value === 40, 5000, "second live value");
  s.flush(true);
  assert.deepEqual(rawRows().map((r) => r.value), [43.5, 40]);
  const after = s.list().sensors.find((x) => x.id === id)!;
  assert.equal(after.silent, false);
  assert.ok(after.lastSeenAt && after.staleAfter, "staleness from the shared rules");
  assert.equal(after.available, true);

  // Availability: offline is a gap with available = false; the next value brings it back.
  await broker.publish("garden-node/status", "offline", true);
  await waitFor(() => s.list().sensors.find((x) => x.id === id)?.available === false, 5000, "offline");
  clock.advance(20);
  await broker.publish(ESP_STATE, "39");
  await waitFor(() => s.list().sensors.find((x) => x.id === id)?.available === true, 5000, "back");
});

test("template precedence and a missing key through the broker (Zigbee2MQTT-style shared topic)", async () => {
  broker = await startBroker();
  const device = { identifiers: ["z2m_0x1"], name: "plant_1" };
  await broker.publish("homeassistant/sensor/0x1/soil/config", JSON.stringify({ name: "Soil", device_class: "moisture", unit_of_measurement: "%", state_topic: "zigbee2mqtt/plant_1", unique_id: "0x1_soil", value_template: "{{ (value_json.raw | float * 0.1) | round(1) }}", device }), true);
  await broker.publish("homeassistant/sensor/0x1/temp/config", JSON.stringify({ name: "Temperature", device_class: "temperature", unit_of_measurement: "°C", state_topic: "zigbee2mqtt/plant_1", unique_id: "0x1_temp", value_template: "{{ value_json.t | float(default=0) * 1 }}", device }), true);
  const { service: s, clock } = startService(broker.port);
  await waitFor(() => s.list({ discover: true }).sensors.length === 2, 5000, "two sensors");
  const soil = s.list().sensors.find((x) => x.kind === "soil_moisture")!;
  const temp = s.list().sensors.find((x) => x.kind === "temperature")!;
  assert.equal(soil.device?.name, "plant_1");
  s.patch(soil.id, { status: "accepted" });
  s.patch(temp.id, { status: "accepted", medium: "air" });
  await waitFor(() => (broker!.subscriptions.get(broker!.connects[0]) ?? []).includes("zigbee2mqtt/plant_1"), 5000, "shared state subscribed");
  clock.advance(5);
  await broker.publish("zigbee2mqtt/plant_1", JSON.stringify({ raw: 347, t: 18.25 }));
  await waitFor(() => s.list().sensors.find((x) => x.id === soil.id)?.latest?.value === 34.7, 5000, "precedence: round of the product");
  assert.equal(s.list().sensors.find((x) => x.id === temp.id)?.latest?.value, 18.25);
  clock.advance(20);
  // No "raw": the soil value is a gap (the latest stays, the segment ends); no "t": float(default=0) gives 0.
  await broker.publish("zigbee2mqtt/plant_1", JSON.stringify({ other: 1 }));
  await waitFor(() => s.list().sensors.find((x) => x.id === temp.id)?.latest?.value === 0, 5000, "default");
  assert.equal(s.list().sensors.find((x) => x.id === soil.id)?.latest?.value, 34.7);
});

test("device discovery: components appear, an empty retained config removes them (data kept)", async () => {
  broker = await startBroker();
  const cfg = {
    dev: { ids: "kg1", name: "Kitchen garden" }, o: { name: "test" }, "~": "garden/kg1", stat_t: "~/state",
    cmps: {
      m: { p: "sensor", dev_cla: "moisture", unit_of_meas: "%", val_tpl: "{{ value_json.m }}", uniq_id: "kg1_m" },
      h: { p: "sensor", dev_cla: "humidity", unit_of_meas: "%", val_tpl: "{{ value_json.h }}", uniq_id: "kg1_h" },
    },
  };
  await broker.publish("homeassistant/device/kg1/config", JSON.stringify(cfg), true);
  const { service: s } = startService(broker.port);
  await waitFor(() => s.list().sensors.length === 2, 5000, "components");
  const m = s.list().sensors.find((x) => x.kind === "soil_moisture")!;
  assert.equal(m.origin, "garden/kg1/state");
  s.patch(m.id, { status: "accepted" });
  await broker.publish("homeassistant/device/kg1/config", "", true);
  await waitFor(() => s.list().sensors.length === 1, 5000, "pending component gone");
  const left = s.list().sensors[0];
  assert.equal(left.id, m.id);
  assert.equal(left.removed, true, "the accepted one is marked removed, its row and data stay");
});

test("MQTT_TOPICS: discovered state topics outside it are not offered; nothing outside it (or #) is subscribed", async () => {
  broker = await startBroker();
  await discoverEsphome(broker);
  await broker.publish("homeassistant/sensor/x/soil/config", JSON.stringify({ name: "Bed soil", dev_cla: "moisture", unit_of_meas: "%", stat_t: "garden/bed1/soil", uniq_id: "bed1soil" }), true);
  const { service: s } = startService(broker.port, { topics: ["garden/#"] });
  await waitFor(() => s.list({ discover: true }).sensors.length === 1, 5000, "allowed sensor");
  assert.equal(s.list().sensors[0].origin, "garden/bed1/soil");
  assert.deepEqual(mqttSource(s)?.topics, ["garden/#"]);
  await new Promise((r) => setTimeout(r, 100));
  const subs = broker.subscriptions.get(broker.connects[0]) ?? [];
  for (const t of subs) assert.ok(t.startsWith("homeassistant/") || t.startsWith("garden/"), t);
  assert.ok(subs.includes("garden/bed1/soil"));
});

test("resubscribe on every connect: after a broker restart the subscriptions are renewed and readings continue", async () => {
  broker = await startBroker();
  await discoverEsphome(broker);
  const { service: s, clock } = startService(broker.port);
  await waitFor(() => !!byOrigin(s, ESP_STATE), 5000, "discovered");
  const id = byOrigin(s, ESP_STATE)!.id;
  s.patch(id, { status: "accepted" });
  await waitFor(() => (broker!.subscriptions.get(broker!.connects[0]) ?? []).includes(ESP_STATE), 5000, "state subscribed");
  const port = broker.port;
  const clientId = broker.connects[0];
  await broker.close();
  await waitFor(() => mqttSource(s)?.state === "backoff", 5000, "backoff");
  broker = await startBroker({ port });
  await waitFor(() => connected(s), 5000, "reconnected");
  // A new broker knows nothing: no retained config, no session (clean: true). The subscriptions come from Gardener.
  await waitFor(() => (broker!.subscriptions.get(clientId) ?? []).includes(ESP_STATE), 5000, "resubscribed");
  assert.ok(broker.subscriptions.get(clientId)!.includes("homeassistant/+/+/config"));
  clock.advance(30);
  await broker.publish(ESP_STATE, "37");
  await waitFor(() => s.list().sensors.find((x) => x.id === id)?.latest?.value === 37, 5000, "reading after the restart");
  assert.equal(broker.connects[0], clientId, "the same client id");
});

test("a refused login is auth_failed and retried after the auth backoff; a good login then connects", async () => {
  let accept = false;
  const PASSWORD = "Zq8-unmistakable-Wy3!pass";
  broker = await startBroker({ authenticate: (u, p) => accept && u === "gardener" && p === PASSWORD });
  const { service: s } = startService(broker.port, { username: "gardener", password: PASSWORD });
  await waitFor(() => mqttSource(s)?.state === "auth_failed", 5000, "auth_failed");
  assert.ok(logs.some((l) => /refused the login/.test(l)));
  const leaks = () => {
    assert.ok(!JSON.stringify(s.list({ discover: true, statuses: ["pending", "accepted", "ignored"] })).includes(PASSWORD), "no password in the API answer");
    assert.ok(!logs.some((l) => l.includes(PASSWORD) || l.includes("Wy3")), "no password in a log line");
  };
  leaks();
  accept = true;
  await waitFor(() => connected(s), 5000, "connected after the retry");
  leaks();
});

test("a broker that is not there: backoff with detail refused", async () => {
  broker = await startBroker();
  const port = broker.port;
  await broker.close();
  broker = null;
  const { service: s } = startService(port);
  await waitFor(() => mqttSource(s)?.state === "backoff" && mqttSource(s)?.detail === "refused", 5000, "refused");
});

test("the client id is generated once, stored in kv and reused after a restart", async () => {
  broker = await startBroker();
  const clock = shiftClock();
  const { service: s } = startService(broker.port, {}, clock);
  await waitFor(() => connected(s), 5000, "connected");
  const stored = cell("SELECT value FROM kv WHERE key = 'mqtt_client_id'") as string;
  assert.match(stored, /^gardener-[0-9a-f]{12}$/);
  assert.equal(broker.connects[0], stored);
  await s.stop();
  startService(broker.port, {}, clock, false);
  await waitFor(() => broker!.connects.length === 2, 5000, "second connect");
  assert.equal(broker.connects[1], stored);
});

test("flood: 10,000 messages are bounded by the global ingest limit and counted as dropped", async () => {
  broker = await startBroker();
  await broker.publish("homeassistant/sensor/f/flow/config", JSON.stringify({ name: "Flow", dev_cla: "volume_flow_rate", unit_of_meas: "L/min", stat_t: "garden/flow", uniq_id: "flow" }), true);
  // Freeze the clock so the limiter cannot refill while the broker delivers the flood.
  const now = Date.now();
  const { service: s } = startService(broker.port, {}, shiftClock(() => now));
  await waitFor(() => s.list().sensors.length === 1, 5000, "discovered");
  s.patch(s.list().sensors[0].id, { status: "accepted" });
  await waitFor(() => (broker!.subscriptions.get(broker!.connects[0]) ?? []).includes("garden/flow"), 5000, "flow state subscribed");
  const activeBroker = broker;
  await Promise.all(Array.from({ length: 10_000 }, (_, i) => activeBroker.publish("garden/flow", String(i % 50))));
  // With no refill, the 1,000-message burst passes and the remaining 9,000 are dropped.
  await waitFor(() => mqttSource(s)?.dropped === 9000, 10_000, "all 9,000 excess messages dropped");
  assert.ok(s.list().sensors[0].latest);
  assert.ok(logs.some((l) => /ingest over its limit \(mqtt, 200\/s\)/.test(l)));
});

test("retained discovery on connect: 1,800 configs at once are all read (own bucket), none counted as dropped", async () => {
  broker = await startBroker();
  const N = 1800;
  for (let i = 0; i < N; i++) {
    await broker.publish(`homeassistant/sensor/n${i}/soil/config`, JSON.stringify({ name: `Soil ${i}`, dev_cla: "moisture", unit_of_meas: "%", stat_t: `garden/n${i}/soil`, uniq_id: `n${i}soil` }), true);
  }
  const { service: s } = startService(broker.port);
  await waitFor(() => s.list().sensors.length === N, 20_000, "every retained config");
  assert.equal(mqttSource(s)?.dropped ?? 0, 0);
});

/** The service with a stand-in transport: `deliver` plays broker messages synchronously. */
async function fakeService(maxSensors = 100) {
  closeDb();
  getDb();
  let handler: ((topic: string, payload: Uint8Array, retained: boolean) => void) | null = null;
  const fake: MqttTransport = {
    subscribe() {},
    unsubscribe() {},
    onMessage(h) { handler = h; },
    onStatus(h) { h("connected"); },
    close: async () => {},
  };
  service = createIotService({
    config: { mqtt: mqttConfig(1), rawDays: 14, hourlyDays: 1095, maxSensors },
    getDb,
    timers: false,
    log: (m) => logs.push(m),
    mqttTransport: () => fake,
  });
  service.start();
  await waitFor(() => handler !== null, 2000, "transport wired");
  const deliver = (topic: string, payload: string | Uint8Array, retained = false) => handler!(topic, typeof payload === "string" ? new TextEncoder().encode(payload) : payload, retained);
  return { s: service, deliver };
}

test("discovery messages do not re-read the accepted sensors from their stored JSON", async () => {
  const { s, deliver } = await fakeService(200);
  const cfg = (i: number) => JSON.stringify({ name: `Soil ${i}`, dev_cla: "moisture", unit_of_meas: "%", stat_t: `garden/a${i}`, uniq_id: `a${i}` });
  for (let i = 0; i < 100; i++) deliver(`homeassistant/sensor/a${i}/soil/config`, cfg(i), true);
  for (const x of s.list().sensors) s.patch(x.id, { status: "accepted" });
  assert.equal(s.list().sensors.filter((x) => x.status === "accepted").length, 100);
  const parse = JSON.parse;
  let rowParses = 0;
  JSON.parse = ((text: string, ...rest: unknown[]) => {
    if (typeof text === "string" && text.startsWith('{"unit"')) rowParses++;
    return (parse as (t: string, ...r: unknown[]) => unknown)(text, ...rest);
  }) as typeof JSON.parse;
  try {
    for (let i = 0; i < 500; i++) deliver(`homeassistant/sensor/b${i}/x/config`, JSON.stringify({ name: `Light ${i}`, dev_cla: "illuminance", unit_of_meas: "lx", stat_t: `garden/b${i}`, uniq_id: `b${i}` }), true);
  } finally {
    JSON.parse = parse;
  }
  assert.ok(rowParses < 100, `${rowParses} row configs parsed for 500 discovery messages`);
});

test("topics Gardener does not read take no ingest token", async () => {
  const { deliver: play } = await fakeService();
  const deliver = (topic: string, payload: Uint8Array, retained: boolean) => play(topic, payload, retained);
  const noise = new TextEncoder().encode("1");
  for (let i = 0; i < 5000; i++) deliver(`noise/${i % 7}`, noise, false);
  deliver("homeassistant/sensor/x/soil/config", new TextEncoder().encode(JSON.stringify({ name: "Soil", dev_cla: "moisture", unit_of_meas: "%", stat_t: "garden/x", uniq_id: "x" })), true);
  assert.equal(service!.list().sensors.length, 1, "the config after the noise was read");
  assert.equal(mqttSource(service!)?.dropped ?? 0, 0, "the noise took no tokens");
});

test("packet size: MQTT 5 asks the broker for at most 64 KB, and the bundled Mosquitto enforces it for 3.1.1 too", async () => {
  for (const protocol of [4, 5] as const) {
    let options: Record<string, unknown> | undefined;
    const fakeClient = Object.assign(new EventEmitter(), { end: (...args: unknown[]) => { const cb = args.find((a) => typeof a === "function") as (() => void) | undefined; cb?.(); }, subscribe() {}, unsubscribe() {} });
    const load = async () => ({ connect: ((_url: string, o: Record<string, unknown>) => { options = o; return fakeClient; }) as never });
    const t = createMqttTransport({ config: mqttConfig(1, { protocol }), clientId: "gardener-test", load, ...FAST });
    await waitFor(() => options !== undefined, 2000, "connect called");
    await t.close();
    assert.deepEqual(options!.properties, protocol === 5 ? { maximumPacketSize: 65_536 } : undefined);
  }
  const conf = readFileSync(new URL("../../../docker/mosquitto/mosquitto.conf", import.meta.url), "utf8");
  assert.match(conf, /^max_packet_size 65536$/m);
  assert.match(conf, /^allow_anonymous false$/m);
});

test("the bundled broker and the CI smoke test use a pinned Mosquitto patch release", () => {
  for (const file of ["../../../docker-compose.broker.yml", "../../../.github/workflows/ci.yml"]) {
    const text = readFileSync(new URL(file, import.meta.url), "utf8");
    const images = [...text.matchAll(/eclipse-mosquitto:([\w.-]+)/g)].map((m) => m[1]);
    assert.ok(images.length > 0, file);
    for (const tag of images) assert.match(tag, /^\d+\.\d+\.\d+(-[a-z]+)?$/, `${file}: eclipse-mosquitto:${tag}`);
    assert.equal(new Set(images).size, 1, `${file}: one Mosquitto version`);
  }
});

test("caps: a state over 4 KB and a config over 16 KB are dropped before decoding", async () => {
  broker = await startBroker();
  await discoverEsphome(broker);
  const { service: s, clock } = startService(broker.port);
  await waitFor(() => !!byOrigin(s, ESP_STATE), 5000, "discovered");
  const id = byOrigin(s, ESP_STATE)!.id;
  s.patch(id, { status: "accepted" });
  await waitFor(() => (broker!.subscriptions.get(broker!.connects[0]) ?? []).includes(ESP_STATE), 5000, "subscribed");
  clock.advance(5);
  await broker.publish(ESP_STATE, `5${" ".repeat(5000)}`);
  await broker.publish("homeassistant/sensor/big/config", JSON.stringify({ name: "x".repeat(17_000), dev_cla: "moisture", unit_of_meas: "%", stat_t: "garden/big", uniq_id: "big" }), true);
  clock.advance(20);
  await broker.publish(ESP_STATE, "44");
  await waitFor(() => s.list().sensors.find((x) => x.id === id)?.latest?.value === 44, 5000, "next value");
  s.flush(true);
  assert.deepEqual(rawRows().map((r) => r.value), [44], "the oversized state was not read");
  assert.ok(logs.some((l) => /over 4 KB/.test(l)));
  assert.equal(s.list().sensors.length, 1, "the oversized config was ignored");
});

test("MQTT 5: retain-as-published off, so a live message is a reading and a replay is not", async () => {
  broker = await startBroker();
  await discoverEsphome(broker);
  const { service: s, clock } = startService(broker.port, { protocol: 5 });
  await waitFor(() => connected(s) && !!byOrigin(s, ESP_STATE), 5000, "discovered over MQTT 5");
  const id = byOrigin(s, ESP_STATE)!.id;
  s.patch(id, { status: "accepted" });
  await waitFor(() => s.list().sensors.find((x) => x.id === id)?.latest?.value === 41.3, 5000, "retained replay");
  clock.advance(5);
  // Published with the retain flag while Gardener is subscribed: forwarded live (rap: false clears the flag).
  await broker.publish(ESP_STATE, "45", true);
  await waitFor(() => s.list().sensors.find((x) => x.id === id)?.latest?.value === 45, 5000, "live");
  s.flush(true);
  assert.deepEqual(rawRows().map((r) => r.value), [45]);
});

test("Gardener never publishes: no publish in the transport (type and runtime), none reaches the broker, none in the source code", async () => {
  broker = await startBroker();
  await discoverEsphome(broker);
  const { service: s, clock } = startService(broker.port);
  await waitFor(() => !!byOrigin(s, ESP_STATE, true)?.latest, 5000, "discovered");
  s.patch(byOrigin(s, ESP_STATE)!.id, { status: "accepted" });
  clock.advance(5);
  await broker.publish(ESP_STATE, "40");
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(broker.clientPublishes, [], "the broker's publish hook saw nothing from Gardener");

  const transport: MqttTransport = createMqttTransport({ config: mqttConfig(broker.port), clientId: "gardener-test", ...FAST });
  try {
    // @ts-expect-error MqttTransport has no publish method.
    void transport.publish;
    assert.equal("publish" in transport, false);
    assert.deepEqual(Object.keys(transport).sort(), ["close", "onMessage", "onStatus", "subscribe", "unsubscribe"]);
  } finally {
    await transport.close();
  }

  const dir = new URL("../iot/", import.meta.url).pathname;
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts") && !n.endsWith(".test.ts"))) {
    const src = readFileSync(join(dir, f), "utf8");
    assert.ok(!/\.publish\s*\(/.test(src), `${f} calls .publish(`);
  }
});
