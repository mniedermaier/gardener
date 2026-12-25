import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { closeDb, getDb } from "../db.js";
import { createIotService } from "./service.js";
import { freshService, haState, idOf, MOISTURE, restart, settableClock } from "../test/iotUtil.js";

/** The service's ingest rules and sensor changes, fed by hand (docs/design/iot.md §4.1, §5.3, §7.2). */

const E = "sensor.beet_1_moisture";
const RAIN = "sensor.rain_today";
const RAIN_ATTRS = { device_class: "precipitation", unit_of_measurement: "mm", friendly_name: "Rain today" };
const raw = () => getDb().prepare("SELECT ts, value FROM readings_raw ORDER BY ts").all() as Array<{ ts: number; value: number }>;

function accepted(clock = settableClock()) {
  const service = freshService(clock);
  service.ingestStates([haState(E, "41", MOISTURE, clock.s() - 3 * 86_400), haState(RAIN, "1.2", RAIN_ATTRS, clock.s())]);
  const id = idOf(service, E);
  service.patch(id, { status: "accepted" });
  return { service, clock, id };
}

test("first reading after accept: a value last changed 3 days before accept is written at accepted_at, nothing earlier", () => {
  const { service, clock } = accepted();
  const acceptedAt = clock.s();
  service.ingestEntities({ a: { [E]: { s: "41", a: MOISTURE, lc: acceptedAt - 3 * 86_400 } } });
  clock.advance(3600);
  service.tick();
  service.flush(true);
  assert.deepEqual(raw(), [{ ts: acceptedAt, value: 41 }]);
  const hours = getDb().prepare("SELECT hour FROM readings_hourly ORDER BY hour").all() as Array<{ hour: number }>;
  assert.ok(hours.every((h) => h.hour * 3600 >= acceptedAt - 3599), "no hour before the accept");
});

test("change times are clamped to [now − 1 h, now + 1 min]", () => {
  const { service, clock } = accepted();
  clock.advance(3 * 3600);
  service.ingestEntities({ c: { [E]: { "+": { s: "35", lc: clock.s() - 5 * 3600 } } } });
  service.ingestEntities({ c: { [E]: { "+": { s: "33", lc: clock.s() + 3600 } } } });
  service.flush(true);
  assert.deepEqual(raw().map((r) => r.ts - clock.s()), [-3600, 60]);
});

test("the initial snapshot after a restart is latest-only unless newer than the last stored reading", async () => {
  const { clock } = accepted();
  let { service } = { service: freshService(clock) };
  service.ingestStates([haState(E, "41", MOISTURE, clock.s())]);
  const id = idOf(service, E);
  service.patch(id, { status: "accepted" });
  const t1 = clock.s();
  service.ingestEntities({ a: { [E]: { s: "41", lc: t1 } } });
  service.flush(true);
  clock.advance(600);
  service = await restart(service, clock);
  service.ingestEntities({ a: { [E]: { s: "41", lc: t1 } } });
  service.flush(true);
  assert.equal(raw().length, 1, "same lu: no duplicate at the reconnect time");
  // Changed while the backend was down: a reading, at the restart time at the earliest.
  service.ingestEntities({ a: { [E]: { s: "30", lc: t1 + 300 } } });
  service.flush(true);
  assert.deepEqual(raw().map((r) => [r.ts - t1, r.value]), [[0, 41], [600, 30]]);
  await service.stop();
});

test("an attribute-only update moves lu: the next snapshot (reconnect, restart) with that lu is no new reading", async () => {
  let { service, clock } = accepted();
  const t0 = clock.s();
  service.ingestEntities({ a: { [E]: { s: "41", a: MOISTURE, lc: t0 } } });
  clock.advance(5 * 60); // within the 15-min heartbeat: the update itself writes nothing
  const lu = clock.s();
  service.ingestEntities({ c: { [E]: { "+": { a: { linkquality: 120 }, lu } } } });
  clock.advance(10 * 60);
  // Reconnect: HA's snapshot carries the unchanged value with the attribute update's lu.
  service.ingestEntities({ a: { [E]: { s: "41", a: MOISTURE, lc: t0, lu } } });
  service.flush(true);
  assert.deepEqual(raw().map((r) => r.ts - t0), [0], "same value, lu of an update already heard");
  // The same after a restart (last_seen is persisted).
  clock.advance(10 * 60);
  service = await restart(service, clock);
  service.ingestEntities({ a: { [E]: { s: "41", a: MOISTURE, lc: t0, lu } } });
  service.flush(true);
  assert.deepEqual(raw().map((r) => r.ts - t0), [0]);
  await service.stop();
  const values = getDb().prepare("SELECT sum(n) AS n FROM readings_hourly").get() as { n: number };
  assert.equal(values.n, 1, "one value in the hourly rows: the snapshots added none");
});

test("unavailable is a gap and sets available: false; a removed entity too", () => {
  const { service, clock, id } = accepted();
  service.ingestEntities({ a: { [E]: { s: "41", lc: clock.s() } } });
  clock.advance(120);
  service.ingestEntities({ c: { [E]: { "+": { s: "unavailable", lc: clock.s() } } } });
  let dto = service.list().sensors.find((s) => s.id === id)!;
  assert.equal(dto.available, false);
  assert.equal(dto.latest?.value, 41, "a gap is never zero");
  assert.equal(dto.staleAfter, new Date(clock.s() * 1000).toISOString());
  clock.advance(3601);
  dto = service.list().sensors.find((s) => s.id === id)!;
  assert.equal(dto.silent, true);
  service.ingestEntities({ c: { [E]: { "+": { s: "39", lc: clock.s() } } } });
  service.ingestEntities({ r: [E] });
  assert.equal(service.list().sensors.find((s) => s.id === id)!.available, false);
});

test("10 out-of-range values in a row set problem range; a valid value clears it", () => {
  const { service, clock, id } = accepted();
  for (let i = 0; i < 10; i++) {
    clock.advance(60);
    service.ingestEntities({ c: { [E]: { "+": { s: "250", lc: clock.s() } } } });
  }
  assert.equal(service.list().sensors.find((s) => s.id === id)!.problem, "range");
  service.ingestEntities({ c: { [E]: { "+": { s: "40", lc: clock.s() } } } });
  assert.equal(service.list().sensors.find((s) => s.id === id)!.problem, undefined);
});

test("accept needs a resolved kind, unit and value mode; changes of a sensor in use are locked", () => {
  const clock = settableClock();
  const service = freshService(clock, 1);
  service.ingestStates([
    haState(E, "41", MOISTURE, clock.s()),
    haState(RAIN, "1.2", RAIN_ATTRS, clock.s()),
    haState("sensor.soil_feuchte", "33", { unit_of_measurement: "%", friendly_name: "Soil Feuchte" }, clock.s()),
    haState("sensor.odd_temp", "20", { device_class: "temperature", unit_of_measurement: "°R" }, clock.s()),
  ]);
  const rain = idOf(service, RAIN);
  const guess = idOf(service, "sensor.soil_feuchte");
  const odd = idOf(service, "sensor.odd_temp");
  const code = (fn: () => unknown) => {
    try {
      fn();
      return "ok";
    } catch (e) {
      return `${(e as { status: number }).status} ${(e as { code: string }).code}`;
    }
  };
  assert.equal(code(() => service.patch(rain, { status: "accepted" })), "422 unresolved");
  assert.equal(code(() => service.patch(guess, { status: "accepted" })), "422 unresolved", "no kind yet, only a suggestion");
  assert.equal(code(() => service.patch(odd, { status: "accepted" })), "422 unresolved");
  assert.equal(code(() => service.patch(odd, { unit: "°X" })), "422 unit");
  assert.equal(code(() => service.patch(rain, { valueMode: "gauge" })), "400 invalid");
  assert.equal(code(() => service.patch("ha-0000000000000000", { status: "accepted" })), "404 not_found");

  const dto = service.patch(rain, { status: "accepted", valueMode: "amount" });
  assert.equal(dto.valueMode, "amount");
  assert.equal(dto.problem, undefined);
  assert.equal(code(() => service.patch(guess, { status: "accepted", kind: "soil_moisture" })), "409 limit");
  assert.equal(code(() => service.patch(rain, { valueMode: "counter" })), "409 locked");
  // Name and medium may change while in use; an empty name returns to Home Assistant's.
  assert.equal(service.patch(rain, { name: "Regen Garten" }).name, "Regen Garten");
  assert.equal(service.patch(rain, { name: "" }).name, "Rain today");
  service.patch(rain, { status: "ignored" });
  assert.equal(service.patch(guess, { status: "accepted", kind: "soil_moisture", medium: "soil" }).medium, "soil");
  assert.equal(service.patch(odd, { kind: "temperature", unit: "°F" }).problem, undefined);
});

test("a renamed pending sensor keeps its name when Home Assistant renames the entity; others follow", () => {
  const clock = settableClock();
  const service = freshService(clock);
  service.ingestStates([haState(E, "41", MOISTURE, clock.s()), haState(RAIN, "1", { ...RAIN_ATTRS, state_class: "total_increasing" }, clock.s())]);
  service.patch(idOf(service, E), { name: "Tomaten" });
  service.patch(idOf(service, RAIN), { status: "accepted" });
  service.ingestStates([haState(E, "41", { ...MOISTURE, friendly_name: "Other" }, clock.s()), haState(RAIN, "1", { ...RAIN_ATTRS, state_class: "total_increasing", friendly_name: "Regen" }, clock.s())]);
  const names = Object.fromEntries(service.list().sensors.map((s) => [s.origin, s.name]));
  assert.equal(names[E], "Tomaten");
  assert.equal(names[RAIN], "Regen");
  // An accepted entity gone from Home Assistant is marked removed, and unmarked when it returns.
  service.ingestStates([]);
  assert.equal(service.list().sensors.find((s) => s.origin === RAIN)!.removed, true);
});

test("purge deletes readings at once and resets the recorder; sensors and their status stay", () => {
  const { service, clock, id } = accepted();
  service.ingestEntities({ a: { [E]: { s: "41", lc: clock.s() } } });
  service.flush(true);
  clock.advance(60);
  service.ingestEntities({ c: { [E]: { "+": { s: "30", lc: clock.s() } } } }); // buffered, not flushed
  const res = service.purge({ ids: [id] });
  assert.ok(res.deletedReadings >= 1);
  service.flush(true);
  assert.deepEqual(raw(), []);
  assert.equal(service.list().sensors.find((s) => s.id === id)!.status, "accepted");
  clock.advance(60);
  service.ingestEntities({ c: { [E]: { "+": { s: "31", lc: clock.s() } } } });
  service.flush(true);
  assert.deepEqual(raw(), [{ ts: clock.s(), value: 31 }]);
  assert.deepEqual(service.purge({ all: true }), { deletedReadings: 2 });
});

test("list filters by status; ignored sensors only on request", () => {
  const { service } = accepted();
  const rain = idOf(service, RAIN);
  service.patch(rain, { status: "ignored" });
  assert.deepEqual(service.list().sensors.map((s) => s.status).sort(), ["accepted"]);
  assert.deepEqual(service.list({ statuses: ["ignored"] }).sensors.map((s) => s.id), [rain]);
  assert.equal(service.list().limits.accepted, 1);
});

test("a database error in a timer is logged once and shown as storage_error, not thrown; the next flush recovers", () => {
  mock.timers.enable({ apis: ["setInterval"] });
  const uncaught: unknown[] = [];
  const onUncaught = (e: unknown) => uncaught.push(e);
  process.on("uncaughtException", onUncaught);
  try {
    closeDb();
    getDb();
    const clock = settableClock();
    let broken = false;
    const logs: string[] = [];
    const service = createIotService({
      // A source that never connects, so the status shows the storage detail.
      config: { ha: { wsUrl: "ws://127.0.0.1:1/api/websocket", token: "t" }, rawDays: 14, hourlyDays: 1095, maxSensors: 100 },
      haOptions: { backoffBaseMs: 60_000 },
      getDb: () => {
        if (broken) throw new Error("disk I/O error");
        return getDb();
      },
      now: clock.now,
      log: (m) => logs.push(m),
    });
    service.start();
    service.ingestStates([haState(E, "41", MOISTURE, clock.s())]);
    service.patch(idOf(service, E), { status: "accepted" });
    service.ingestEntities({ c: { [E]: { "+": { s: "42", lc: clock.s() } } } });
    broken = true;
    for (let i = 0; i < 3; i++) {
      clock.advance(3600);
      mock.timers.tick(60_000);
    }
    broken = false;
    assert.equal(uncaught.length, 0);
    assert.equal(logs.filter((l) => /sensor (flush|maintenance) failed: disk I\/O error/.test(l)).length, 1, logs.join("\n"));
    assert.equal(service.list().sources[0].detail, "storage_error");
    mock.timers.tick(10_000);
    assert.notEqual(service.list().sources[0].detail, "storage_error");
    assert.ok(raw().length >= 1, "the buffered reading was kept and written");
    void service.stop();
  } finally {
    process.off("uncaughtException", onUncaught);
    mock.timers.reset();
  }
});

test("a failed hourly run is retried by the next tick in the same hour", () => {
  closeDb();
  getDb();
  const clock = settableClock();
  let broken = false;
  const service = createIotService({
    config: { rawDays: 14, hourlyDays: 1095, maxSensors: 100 },
    getDb: () => {
      if (broken) throw new Error("disk I/O error");
      return getDb();
    },
    now: clock.now,
    timers: false,
    log: () => {},
  });
  service.start();
  service.ingestStates([haState(E, "41", MOISTURE, clock.s())]);
  service.patch(idOf(service, E), { status: "accepted" });
  service.ingestEntities({ c: { [E]: { "+": { s: "42", lc: clock.s() } } } });
  clock.advance(3600);
  broken = true;
  assert.throws(() => service.tick(), /disk I\/O error/);
  broken = false;
  clock.advance(60);
  service.tick(); // same hour: runs the hourly work again (its flush writes the reading)
  assert.equal(raw().length, 1);
  assert.ok((getDb().prepare("SELECT count(*) AS n FROM readings_hourly").get() as { n: number }).n >= 1);
  void service.stop();
});
