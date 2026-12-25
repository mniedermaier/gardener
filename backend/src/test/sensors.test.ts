import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { getDb } from "../db.js";
import { createIotService, type IotService } from "../iot/service.js";
import { startServer, type TestServer } from "./server.js";
import { haState, MOISTURE, settableClock } from "./iotUtil.js";

/** Sensor routes (docs/design/iot.md §7). */

const E = "sensor.beet_1_moisture";
const RAIN = "sensor.rain_today";

let server: TestServer | null = null;
let service: IotService | null = null;
afterEach(async () => {
  await service?.stop();
  service = null;
  await server?.close();
  server = null;
});

async function start(o: { token?: string; maxSensors?: number; iot?: boolean } = {}) {
  const clock = settableClock();
  if (o.iot !== false) {
    service = createIotService({ config: { rawDays: 14, hourlyDays: 1095, maxSensors: o.maxSensors ?? 100 }, getDb, now: clock.now, timers: false, log: () => {} });
  }
  server = await startServer({ iot: service ?? undefined, token: o.token, now: clock.now });
  service?.start();
  service?.ingestStates([
    haState(E, "41", MOISTURE, clock.s() - 600),
    haState(RAIN, "1.2", { device_class: "precipitation", unit_of_measurement: "mm", friendly_name: "Rain today" }, clock.s()),
  ]);
  return { url: server.url, clock };
}

const json = (url: string, method: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method, headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });

async function ids(url: string) {
  const list = (await (await fetch(`${url}/api/sensors`)).json()) as { sensors: Array<{ id: string; origin: string }> };
  return Object.fromEntries(list.sensors.map((s) => [s.origin, s.id]));
}

async function expectError(res: Response, status: number, code: string) {
  assert.equal(res.status, status);
  const body = (await res.json()) as { error: unknown; code: unknown };
  assert.equal(body.code, code);
  assert.equal(typeof body.error, "string");
}

test("without a configured source: GET /api/sensors is an empty 200, the other routes do not exist", async () => {
  const { url } = await start({ iot: false });
  const res = await fetch(`${url}/api/sensors`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { sources: [], sensors: [], limits: { maxSensors: 0, accepted: 0 } });
  assert.equal((await json(`${url}/api/sensors/ha-0123456789abcdef`, "PATCH", { status: "accepted" })).status, 404);
  assert.equal((await fetch(`${url}/api/sensors/readings?ids=ha-0123456789abcdef`)).status, 404);
});

test("behind GARDENER_TOKEN like every route", async () => {
  const { url } = await start({ token: "s3cret" });
  assert.equal((await fetch(`${url}/api/sensors`)).status, 401);
  assert.equal((await fetch(`${url}/api/sensors/readings?ids=ha-0123456789abcdef`)).status, 401);
  assert.equal((await json(`${url}/api/sensors/purge`, "POST", { all: true })).status, 401);
  assert.equal((await fetch(`${url}/api/sensors`, { headers: { Authorization: "Bearer s3cret" } })).status, 200);
});

test("GET lists pending candidates with limits; ?status filters; a bad status is 400", async () => {
  const { url } = await start();
  const body = (await (await fetch(`${url}/api/sensors?discover=1`)).json()) as { sensors: Array<{ status: string; origin: string; latest?: { value: number } }>; limits: unknown };
  assert.deepEqual(body.sensors.map((s) => s.origin).sort(), [E, RAIN]);
  assert.ok(body.sensors.every((s) => s.status === "pending"));
  assert.equal(body.sensors.find((s) => s.origin === E)!.latest!.value, 41);
  assert.deepEqual(body.limits, { maxSensors: 100, accepted: 0 });
  assert.deepEqual(((await (await fetch(`${url}/api/sensors?status=accepted`)).json()) as { sensors: unknown[] }).sensors, []);
  await expectError(await fetch(`${url}/api/sensors?status=gone`), 400, "invalid");
});

test("PATCH: accept, ignore, rename, and every error code", async () => {
  const { url } = await start({ maxSensors: 1 });
  const id = await ids(url);
  await expectError(await json(`${url}/api/sensors/nope`, "PATCH", { status: "accepted" }), 400, "invalid");
  await expectError(await json(`${url}/api/sensors/${id[E]}`, "PATCH", { status: "accepted", extra: 1 }), 400, "invalid");
  await expectError(await json(`${url}/api/sensors/${id[E]}`, "PATCH", { name: "x".repeat(101) }), 400, "invalid");
  await expectError(await json(`${url}/api/sensors/ha-0123456789abcdef`, "PATCH", { status: "accepted" }), 404, "not_found");
  await expectError(await json(`${url}/api/sensors/${id[RAIN]}`, "PATCH", { status: "accepted" }), 422, "unresolved");
  await expectError(await json(`${url}/api/sensors/${id[RAIN]}`, "PATCH", { unit: "furlong" }), 422, "unit");

  const ok = await json(`${url}/api/sensors/${id[E]}`, "PATCH", { status: "accepted", medium: "soil" });
  assert.equal(ok.status, 200);
  const dto = (await ok.json()) as { status: string; medium: string; reportsUnchanged: boolean; silent: boolean };
  assert.deepEqual([dto.status, dto.medium, dto.reportsUnchanged, dto.silent], ["accepted", "soil", false, false]);
  await expectError(await json(`${url}/api/sensors/${id[RAIN]}`, "PATCH", { status: "accepted", valueMode: "amount" }), 409, "limit");
  await expectError(await json(`${url}/api/sensors/${id[E]}`, "PATCH", { kind: "humidity" }), 409, "locked");
  assert.equal(((await (await json(`${url}/api/sensors/${id[E]}`, "PATCH", { name: "Hochbeet" })).json()) as { name: string }).name, "Hochbeet");
  assert.equal(((await (await json(`${url}/api/sensors/${id[RAIN]}`, "PATCH", { status: "ignored" })).json()) as { status: string }).status, "ignored");
  const list = (await (await fetch(`${url}/api/sensors?status=pending,accepted,ignored`)).json()) as { sensors: Array<{ status: string }>; limits: { accepted: number } };
  assert.deepEqual(list.sensors.map((s) => s.status).sort(), ["accepted", "ignored"]);
  assert.equal(list.limits.accepted, 1);
});

async function acceptedWithReadings(url: string, rows: number, step: number, clockS: number) {
  const id = (await ids(url))[E];
  await json(`${url}/api/sensors/${id}`, "PATCH", { status: "accepted" });
  const sid = (getDb().prepare("SELECT sid FROM sensors WHERE id = ?").get(id) as { sid: number }).sid;
  const ins = getDb().prepare("INSERT INTO readings_raw (sid, ts, value) VALUES (?, ?, ?)");
  const insH = getDb().prepare("INSERT OR IGNORE INTO readings_hourly (sid, hour, wsum, secs, min, max, last, n) VALUES (?, ?, ?, 3600, 30, 50, 40, 6)");
  getDb().transaction(() => {
    for (let i = 0; i < rows; i++) {
      const ts = clockS - i * step;
      ins.run(sid, ts, 40);
      insH.run(sid, Math.floor(ts / 3600), 40 * 3600);
    }
  })();
  return id;
}

test("readings: validation codes, unknown ids, and the three resolutions", async () => {
  const { url, clock } = await start();
  const id = await acceptedWithReadings(url, 48, 3600, clock.s() - 1);
  const r = (q: string) => fetch(`${url}/api/sensors/readings?${q}`);
  await expectError(await r(""), 400, "invalid");
  await expectError(await r(`ids=${Array.from({ length: 21 }, (_, i) => `ha-${String(i).padStart(16, "0")}`).join(",")}`), 400, "invalid");
  await expectError(await r(`ids=${id}&from=2027-03-02T00:00:00Z&to=2027-03-01T00:00:00Z`), 400, "bad_range");
  await expectError(await r(`ids=${id}&from=2023-01-01T00:00:00Z&to=2027-03-01T00:00:00Z`), 400, "bad_range");
  await expectError(await r(`ids=${id}&from=yesterday`), 400, "bad_range");
  await expectError(await r(`ids=${id}&tz=Mars/Olympus`), 400, "bad_tz");
  await expectError(await r(`ids=${id}&resolution=minute`), 400, "invalid");
  await expectError(await r(`ids=ha-0123456789abcdef`), 404, "unknown_sensor");

  const from = new Date((clock.s() - 86_400) * 1000).toISOString();
  const to = clock.now().toISOString();
  const rawBody = (await (await r(`ids=${id}&from=${from}&to=${to}&resolution=raw`)).json()) as { series: Array<{ resolution: string; points: unknown[][] }> };
  assert.equal(rawBody.series[0].resolution, "raw");
  assert.equal(rawBody.series[0].points.length, 25, "24 in range + the last value before from");
  const hour = (await (await r(`ids=${id}&from=${from}&to=${to}&resolution=hour`)).json()) as { series: Array<{ points: unknown[][] }> };
  assert.deepEqual(hour.series[0].points[0].slice(1), [40, 30, 50, 1]);
  const day = (await (await r(`ids=${id}&from=${from}&to=${to}&resolution=day&tz=Europe/Berlin`)).json()) as { series: Array<{ resolution: string; points: unknown[][] }> };
  assert.equal(day.series[0].resolution, "day");
  const auto = (await (await r(`ids=${id}`)).json()) as { series: Array<{ resolution: string }> };
  assert.equal(auto.series[0].resolution, "raw", "≤ 2 days within retention: raw");
  const pending = (await ids(url))[RAIN];
  const both = (await (await r(`ids=${id},${pending}`)).json()) as { series: Array<{ id: string; points: unknown[] }> };
  assert.deepEqual(both.series.map((s) => [s.id, s.points.length > 0]), [[id, true], [pending, false]]);
});

test("readings: auto falls back to a coarser level; an explicit resolution answers too_many_points", async () => {
  const { url, clock } = await start();
  const id = await acceptedWithReadings(url, 20_100, 5, clock.s() - 1);
  const from = new Date((clock.s() - 2 * 86_400) * 1000).toISOString();
  const to = clock.now().toISOString();
  await expectError(await fetch(`${url}/api/sensors/readings?ids=${id}&from=${from}&to=${to}&resolution=raw`), 400, "too_many_points");
  const res = await fetch(`${url}/api/sensors/readings?ids=${id}&from=${from}&to=${to}&resolution=auto`);
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { series: Array<{ resolution: string }> }).series[0].resolution, "hour");
});

test("purge deletes readings immediately; bad bodies and unknown ids are refused", async () => {
  const { url, clock } = await start();
  const id = await acceptedWithReadings(url, 10, 60, clock.s() - 1);
  await expectError(await json(`${url}/api/sensors/purge`, "POST", {}), 400, "invalid");
  await expectError(await json(`${url}/api/sensors/purge`, "POST", { all: false }), 400, "invalid");
  await expectError(await json(`${url}/api/sensors/purge`, "POST", { ids: Array.from({ length: 201 }, () => id) }), 400, "invalid");
  await expectError(await json(`${url}/api/sensors/purge`, "POST", { ids: ["ha-0123456789abcdef"] }), 404, "not_found");
  const res = await json(`${url}/api/sensors/purge`, "POST", { ids: [id] });
  assert.equal(res.status, 200);
  const { deletedReadings } = (await res.json()) as { deletedReadings: number };
  assert.ok(deletedReadings >= 10);
  assert.equal((getDb().prepare("SELECT count(*) AS n FROM readings_raw").get() as { n: number }).n, 0);
  assert.equal(((await (await json(`${url}/api/sensors/purge`, "POST", { all: true })).json()) as { deletedReadings: number }).deletedReadings, 0);
  assert.equal(((await (await fetch(`${url}/api/sensors?status=accepted`)).json()) as { sensors: unknown[] }).sensors.length, 1, "the sensor stays");
});

test("the readings and purge routes have their own limiter (30/min)", async () => {
  const { url } = await start();
  const id = (await ids(url))[E];
  let limited = 0;
  for (let i = 0; i < 32; i++) if ((await fetch(`${url}/api/sensors/readings?ids=${id}`)).status === 429) limited++;
  assert.equal(limited, 2);
});
