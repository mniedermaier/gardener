import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { getDb } from "../db.js";
import type { MqttConfig } from "../iot/config.js";
import { createIotService, type IotService } from "../iot/service.js";
import type { SensorDto, SensorListDto } from "../iot/types.js";
import { startBroker, waitFor, type TestBroker } from "./broker.js";
import { startServer, type TestServer } from "./server.js";


/** The single value of a one-row, one-column query. */
const cell = (sql: string, ...args: unknown[]) => Object.values(getDb().prepare(sql).get(...args) as Record<string, unknown>)[0];
/**
 * POST /api/sensors (manual topics), DELETE /api/sensors/:id and PATCH
 * valuePath (docs/design/iot.md §4.5, §7.2), against an aedes broker.
 */

let broker: TestBroker | null = null;
let server: TestServer | null = null;
let service: IotService | null = null;

afterEach(async () => {
  await service?.stop();
  service = null;
  await server?.close();
  server = null;
  await broker?.close();
  broker = null;
});

function shiftClock() {
  let offset = 0;
  return { now: () => new Date(Date.now() + offset), advance: (s: number) => { offset += s * 1000; } };
}

async function setup(mqtt: Partial<MqttConfig> | null = {}, extra: { token?: string; maxSensors?: number } = {}) {
  broker = await startBroker();
  const clock = shiftClock();
  const iot = createIotService({
    config: {
      ...(mqtt ? { mqtt: { url: `mqtt://127.0.0.1:${broker.port}`, tlsInsecure: false, protocol: 4, discoveryPrefix: "homeassistant", ...mqtt } as MqttConfig } : {}),
      rawDays: 14, hourlyDays: 1095, maxSensors: extra.maxSensors ?? 100,
    },
    getDb,
    now: clock.now,
    timers: false,
    log: () => {},
    mqttOptions: { backoffBaseMs: 20, backoffMaxMs: 50 },
  });
  service = iot;
  // startServer gives a fresh database; the service starts on it.
  server = await startServer({ iot, token: extra.token, now: clock.now });
  iot.start();
  if (mqtt) await waitFor(() => iot.list().sources[0]?.state === "connected", 5000, "connected");
  return { clock, iot };
}

const post = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${server!.url}/api/sensors`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
const list = async () => (await (await fetch(`${server!.url}/api/sensors?status=pending,accepted,ignored`)).json()) as SensorListDto;
const TASMOTA = { topic: "tele/tasmota_1/SENSOR", kind: "temperature", unit: "°C", name: "Greenhouse air", medium: "air", valuePath: "AM2301.Temperature" };

test("POST /api/sensors: a manual topic inside MQTT_TOPICS is created in use and records through its path", async () => {
  const { clock, iot } = await setup({ topics: ["tele/+/SENSOR", "garden/#"] });
  const res = await post(TASMOTA);
  assert.equal(res.status, 201);
  const dto = (await res.json()) as SensorDto;
  assert.match(dto.id, /^tp-[0-9a-f]{16}$/);
  assert.equal(dto.source, "topic");
  assert.equal(dto.status, "accepted");
  assert.equal(dto.kind, "temperature");
  assert.equal(dto.medium, "air");
  assert.equal(dto.origin, "tele/tasmota_1/SENSOR › AM2301.Temperature");
  assert.equal(dto.reportsUnchanged, true);
  assert.equal(cell("SELECT reports_unchanged AS r FROM sensors WHERE id = ?", dto.id), 1);
  // The same topic with another path is another sensor.
  const hum = await post({ ...TASMOTA, kind: "humidity", unit: "%", name: "Greenhouse humidity", valuePath: "AM2301.Humidity", medium: undefined });
  assert.equal(hum.status, 201);
  const humId = ((await hum.json()) as SensorDto).id;

  await waitFor(() => (broker!.subscriptions.get(broker!.connects[0]) ?? []).includes("tele/tasmota_1/SENSOR"), 5000, "subscribed");
  clock.advance(5);
  await broker!.publish("tele/tasmota_1/SENSOR", JSON.stringify({ Time: "2027-03-01T08:00:00", AM2301: { Temperature: 19.3, Humidity: 61 }, TempUnit: "C" }));
  await waitFor(() => iot.list().sensors.find((s) => s.id === humId)?.latest?.value === 61, 5000, "humidity");
  assert.equal(iot.list().sensors.find((s) => s.id === dto.id)?.latest?.value, 19.3);
  const sources = (await list()).sources;
  assert.deepEqual(sources.map((s) => [s.kind, s.state, s.topics]), [["mqtt", "connected", ["tele/+/SENSOR", "garden/#"]]]);
});

test("POST /api/sensors errors: 400 invalid, 403 topic_not_allowed, 409 exists, 409 limit, 422 unit", async () => {
  await setup({ topics: ["tele/+/SENSOR"] }, { maxSensors: 2 });
  const code = async (body: unknown) => {
    const r = await post(body);
    return [r.status, ((await r.json()) as { code: string }).code];
  };
  assert.deepEqual(await code({ ...TASMOTA, topic: "garden/x" }), [403, "topic_not_allowed"]);
  assert.deepEqual(await code({ ...TASMOTA, topic: "tele/+/SENSOR" }), [400, "invalid"], "no wildcards");
  assert.deepEqual(await code({ ...TASMOTA, valuePath: "a.__proto__" }), [400, "invalid"]);
  assert.deepEqual(await code({ ...TASMOTA, valuePath: "a | float" }), [400, "invalid"]);
  assert.deepEqual(await code({ ...TASMOTA, unit: "lux" }), [422, "unit"]);
  assert.deepEqual(await code({ ...TASMOTA, kind: "rain", unit: "mm", valueMode: "gauge" }), [400, "invalid"]);
  assert.deepEqual(await code({ ...TASMOTA, extra: 1 }), [400, "invalid"], "strict body");
  assert.deepEqual(await code({ ...TASMOTA, name: "" }), [400, "invalid"]);
  assert.deepEqual(await code({ ...TASMOTA, topic: `tele/${"x".repeat(300)}/SENSOR` }), [400, "invalid"]);
  assert.deepEqual(await code(TASMOTA), [201, undefined]);
  assert.deepEqual(await code(TASMOTA), [409, "exists"]);
  assert.deepEqual(await code({ topic: "tele/valve/SENSOR", kind: "valve", unit: "", name: "Valve" }), [201, undefined]);
  assert.deepEqual(await code({ ...TASMOTA, valuePath: "AM2301.Humidity", kind: "humidity", unit: "%" }), [409, "limit"]);
});

test("POST /api/sensors: 403 without MQTT_TOPICS, 503 without MQTT", async () => {
  await setup({});
  let r = await post(TASMOTA);
  assert.deepEqual([r.status, ((await r.json()) as { code: string }).code], [403, "topic_not_allowed"]);
  await service!.stop();
  await server!.close();
  await broker!.close();
  broker = null;
  await setup(null);
  r = await post(TASMOTA);
  assert.deepEqual([r.status, ((await r.json()) as { code: string }).code], [503, "no_mqtt"]);
});

test("DELETE /api/sensors/:id: a manual topic goes with its readings and subscription; a discovered sensor is ignored and purged", async () => {
  const { clock, iot } = await setup({ topics: ["garden/#"] });
  const created = (await (await post({ topic: "garden/bed1/soil", kind: "soil_moisture", unit: "%", name: "Bed 1" })).json()) as SensorDto;
  await waitFor(() => (broker!.subscriptions.get(broker!.connects[0]) ?? []).includes("garden/bed1/soil"), 5000, "subscribed");
  clock.advance(5);
  await broker!.publish("garden/bed1/soil", "33");
  await waitFor(() => iot.list().sensors.find((s) => s.id === created.id)?.latest?.value === 33, 5000, "value");
  iot.flush(true);
  assert.ok((getDb().prepare("SELECT count(*) AS n FROM readings_raw").get() as { n: number }).n > 0);
  const del = await fetch(`${server!.url}/api/sensors/${created.id}`, { method: "DELETE" });
  assert.equal(del.status, 204);
  assert.equal(cell("SELECT count(*) AS n FROM sensors"), 0);
  iot.flush(true);
  assert.equal(cell("SELECT count(*) AS n FROM readings_raw"), 0);
  assert.equal(cell("SELECT count(*) AS n FROM readings_hourly"), 0);
  assert.equal((await fetch(`${server!.url}/api/sensors/${created.id}`, { method: "DELETE" })).status, 404);
  assert.equal((await fetch(`${server!.url}/api/sensors/nope`, { method: "DELETE" })).status, 400);

  await broker!.publish("homeassistant/sensor/n/h/config", JSON.stringify({ name: "Hum", dev_cla: "humidity", unit_of_meas: "%", stat_t: "garden/h", uniq_id: "h1" }), true);
  await waitFor(() => iot.list().sensors.length === 1, 5000, "discovered");
  const disc = iot.list().sensors[0];
  iot.patch(disc.id, { status: "accepted" });
  assert.equal((await fetch(`${server!.url}/api/sensors/${disc.id}`, { method: "DELETE" })).status, 204);
  const after = (await list()).sensors.find((s) => s.id === disc.id)!;
  assert.equal(after.status, "ignored");
});

test("PATCH valuePath: resolves an unsupported template, is MQTT-only, locked while in use, and checked", async () => {
  const { clock, iot } = await setup({});
  await broker!.publish("homeassistant/sensor/n/s/config", JSON.stringify({
    name: "Soil", dev_cla: "moisture", unit_of_meas: "%", stat_t: "garden/soil", uniq_id: "soil1",
    val_tpl: "{{ value_json.m if value_json.m is defined else 0 }}",
  }), true);
  await waitFor(() => iot.list().sensors.length === 1, 5000, "discovered");
  const s = iot.list().sensors[0];
  assert.equal(s.problem, "template");
  const patch = (body: unknown) => fetch(`${server!.url}/api/sensors/${s.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  let r = await patch({ status: "accepted" });
  assert.deepEqual([r.status, ((await r.json()) as { code: string }).code], [422, "unresolved"]);
  r = await patch({ status: "accepted", valuePath: "m.__proto__" });
  assert.equal(r.status, 400);
  r = await patch({ status: "accepted", valuePath: "m" });
  assert.equal(r.status, 200);
  const dto = (await r.json()) as SensorDto;
  assert.equal(dto.problem, undefined);
  r = await patch({ valuePath: "other" });
  assert.deepEqual([r.status, ((await r.json()) as { code: string }).code], [409, "locked"]);
  await waitFor(() => (broker!.subscriptions.get(broker!.connects[0]) ?? []).includes("garden/soil"), 5000, "subscribed");
  clock.advance(5);
  await broker!.publish("garden/soil", JSON.stringify({ m: 27.5 }));
  await waitFor(() => iot.list().sensors[0].latest?.value === 27.5, 5000, "value through the path");

  const topic = (await (await post({ topic: "garden/t", kind: "humidity", unit: "%", name: "T" })).json()) as { code: string };
  assert.equal(topic.code, "topic_not_allowed");
});

test("the sensor routes need GARDENER_TOKEN when it is set", async () => {
  await setup({ topics: ["garden/#"] }, { token: "tok-123" });
  assert.equal((await post({ topic: "garden/a", kind: "humidity", unit: "%", name: "A" })).status, 401);
  assert.equal((await fetch(`${server!.url}/api/sensors/tp-0123456789abcdef`, { method: "DELETE" })).status, 401);
  assert.equal((await post({ topic: "garden/a", kind: "humidity", unit: "%", name: "A" }, { Authorization: "Bearer tok-123" })).status, 201);
});
