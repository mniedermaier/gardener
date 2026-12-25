import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { closeDb, getDb } from "../db.js";
import type { MqttConfig } from "../iot/config.js";
import type { MqttTransport } from "../iot/mqtt.js";
import { createIotService, type IotService } from "../iot/service.js";
import { applyRetention } from "../iot/store.js";
import type { IrrigationRunDto } from "../iot/types.js";
import { freshService, haState, idOf, restart, settableClock } from "./iotUtil.js";
import { startServer, type TestServer } from "./server.js";

/**
 * Irrigation runs through the service and the API (docs/design/iot.md §8,
 * §7.2): Home Assistant events, companions by device and by place, restarts
 * mid-run, retained MQTT states, purge, retention, GET /api/sensors/runs.
 */

const VALVE = "valve.beet_1_valve";
const METER = "sensor.beet_1_water";
const FLOW = "sensor.beet_1_flow";
const VALVE_ATTRS = { friendly_name: "Beet 1 Valve" };
const METER_ATTRS = { device_class: "water", unit_of_measurement: "L", state_class: "total_increasing", friendly_name: "Beet 1 Water" };
const FLOW_ATTRS = { device_class: "volume_flow_rate", unit_of_measurement: "L/min", friendly_name: "Beet 1 Flow" };

let service: IotService | null = null;
let server: TestServer | null = null;
afterEach(async () => {
  await service?.stop();
  service = null;
  await server?.close();
  server = null;
});

/** A valve with a meter and a flow sensor of the same device (stem `beet_1`), all accepted, their first values heard. */
function valveWithMeter(clock = settableClock(), o: { meter?: boolean; flow?: boolean } = {}) {
  const s = freshService(clock);
  service = s;
  const t = clock.s();
  const states = [haState(VALVE, "closed", VALVE_ATTRS, t - 60)];
  if (o.meter !== false) states.push(haState(METER, "1000", METER_ATTRS, t - 60));
  if (o.flow) states.push(haState(FLOW, "0", FLOW_ATTRS, t - 60));
  s.ingestStates(states);
  for (const st of states) s.patch(idOf(s, st.entity_id), { status: "accepted" });
  const a: Record<string, { s: string; lc: number }> = {};
  for (const st of states) a[st.entity_id] = { s: st.state, lc: t - 60 };
  s.ingestEntities({ a });
  return { s, clock, valveId: idOf(s, VALVE) };
}

/** A Home Assistant change at the clock's time. */
const change = (s: IotService, entity: string, state: string, lc: number) => s.ingestEntities({ c: { [entity]: { "+": { s: state, lc } } } });
const runsOf = (s: IotService, clock: ReturnType<typeof settableClock>) => s.runs({ from: clock.s() - 86_400, to: clock.s() + 60 }).runs;
const stored = () => getDb().prepare("SELECT started, ended, liters, outcome FROM irrigation_runs ORDER BY started").all() as Array<{ started: number; ended: number | null; liters: number | null; outcome: string }>;

test("a valve opened and closed in Home Assistant is one run, its liters from the meter of the same device", () => {
  const { s, clock, valveId } = valveWithMeter();
  clock.advance(60);
  const opened = clock.s();
  change(s, VALVE, "open", opened);
  assert.deepEqual(runsOf(s, clock), [{ sensorId: valveId, started: new Date(opened * 1000).toISOString(), outcome: "running", liters: 0 }], "visible before the flush");
  clock.advance(300);
  change(s, METER, "1040.5", clock.s());
  clock.advance(300);
  change(s, METER, "1080", clock.s());
  change(s, VALVE, "closed", clock.s());
  const closed = clock.s();
  clock.advance(30);
  change(s, METER, "1084", clock.s()); // the meter's last report
  s.flush(true);
  assert.deepEqual(stored(), [{ started: opened, ended: closed, liters: 84, outcome: "ok" }]);
  assert.deepEqual(runsOf(s, clock), [{ sensorId: valveId, started: new Date(opened * 1000).toISOString(), ended: new Date(closed * 1000).toISOString(), liters: 84, outcome: "ok" }]);
});

test("the initial snapshot never starts a run, even when it says open and is newer", () => {
  const { s, clock } = valveWithMeter();
  clock.advance(120);
  s.ingestEntities({ a: { [VALVE]: { s: "open", lc: clock.s() - 30 } } });
  clock.advance(120);
  change(s, VALVE, "closed", clock.s());
  s.flush(true);
  assert.deepEqual(stored(), []);
});

test("unavailable during a run: the run ends offline; a no-flow valve and a too-long run are failures", () => {
  const { s, clock } = valveWithMeter(settableClock(), { flow: true });
  clock.advance(60);
  const t1 = clock.s();
  change(s, VALVE, "open", t1);
  clock.advance(240);
  s.tick();
  assert.equal(runsOf(s, clock)[0].outcome, "no_flow", "the flow companion stayed at 0 l/min");
  clock.advance(60);
  change(s, VALVE, "unavailable", clock.s());
  s.flush(true);
  assert.deepEqual(stored().map((r) => [r.started - t1, r.ended! - t1, r.outcome]), [[0, 300, "no_flow"]], "the first problem stays");

  change(s, VALVE, "closed", clock.s());
  clock.advance(60);
  const t2 = clock.s();
  change(s, VALVE, "open", t2);
  change(s, FLOW, "8", t2 + 5);
  for (let i = 0; i < 4 * 60 + 1; i++) {
    clock.advance(60);
    s.tick();
  }
  assert.deepEqual(runsOf(s, clock).map((r) => [r.outcome, r.ended === undefined]), [["too_long", true], ["no_flow", false]]);
});

test("a restart mid-run restores the open run; it ends at Home Assistant's time and keeps the meter's downtime water", async () => {
  let { s, clock } = valveWithMeter();
  clock.advance(60);
  const opened = clock.s();
  change(s, VALVE, "open", opened);
  clock.advance(120);
  change(s, METER, "1020", clock.s());
  clock.advance(60);
  s = await restart(s, clock);
  service = s;
  assert.deepEqual(stored().map((r) => [r.started, r.ended, r.liters, r.outcome]), [[opened, null, 20, "running"]], "left open with the liters so far");
  clock.advance(6 * 3600); // down for hours: the valve closed 10 minutes after it opened
  s.ingestEntities({ a: { [VALVE]: { s: "closed", lc: opened + 600 }, [METER]: { s: "1100", lc: opened + 600 } } });
  s.flush(true);
  assert.deepEqual(stored().map((r) => [r.started, r.ended, r.liters, r.outcome]), [[opened, opened + 600, 100, "ok"]], "not too long, the downtime water counted");
});

test("after a restart the run ends at the valve's last change (lc), not at a later attribute update (lu)", async () => {
  let { s, clock } = valveWithMeter();
  clock.advance(60);
  const opened = clock.s();
  change(s, VALVE, "open", opened);
  clock.advance(60);
  s = await restart(s, clock);
  service = s;
  clock.advance(3600);
  // Closed 10 minutes after it opened; an attribute update 40 minutes later moved last_updated.
  s.ingestEntities({ a: { [VALVE]: { s: "closed", lc: opened + 600, lu: opened + 3000 } } });
  s.flush(true);
  assert.deepEqual(stored().map((r) => [r.started, r.ended, r.outcome]), [[opened, opened + 600, "ok"]]);
});

test("a restart after a run closed without its end written: closed at the first closed row, or offline when none", async () => {
  let { s, clock } = valveWithMeter();
  const sid = (getDb().prepare("SELECT sid FROM sensors WHERE source_key = ?").get(VALVE) as { sid: number }).sid;
  const t = clock.s();
  await s.stop();
  // As a crash between two flushes could leave it: two open rows, one closed valve row after the first.
  getDb().prepare("INSERT INTO irrigation_runs (sid, started, ended, liters, outcome) VALUES (?, ?, NULL, NULL, 'running'), (?, ?, NULL, NULL, 'running')").run(sid, t + 10, sid, t + 200);
  getDb().prepare("INSERT OR REPLACE INTO readings_raw (sid, ts, value) VALUES (?, ?, 1), (?, ?, 0), (?, ?, 1)").run(sid, t + 10, sid, t + 70, sid, t + 200);
  getDb().prepare("UPDATE sensors SET available = 0, last_seen = ? WHERE sid = ?").run(t + 260, sid);
  clock.advance(600);
  s = createIotService({ config: { rawDays: 14, hourlyDays: 1095, maxSensors: 100 }, getDb, now: clock.now, timers: false, log: () => {} });
  service = s;
  s.start();
  assert.deepEqual(stored().map((r) => [r.started - t, r.ended! - t, r.outcome]), [[10, 70, "ok"], [200, 260, "offline"]]);
});

test("companions by place: a valve without a device shares the bed with a flow sensor; another bed's meter is not its", () => {
  const clock = settableClock();
  const s = freshService(clock);
  service = s;
  const t = clock.s();
  const states = [
    haState("valve.zone_a", "closed", { friendly_name: "Zone A" }, t),
    haState("sensor.tap_flow_rate", "6", { device_class: "volume_flow_rate", unit_of_measurement: "L/min", friendly_name: "Tap flow" }, t),
    haState("sensor.garage_water", "500", { device_class: "water", unit_of_measurement: "L", friendly_name: "Garage meter" }, t),
  ];
  s.ingestStates(states);
  const ids = Object.fromEntries(states.map((st) => [st.entity_id, idOf(s, st.entity_id)]));
  for (const id of Object.values(ids)) s.patch(id, { status: "accepted" });
  s.assign(ids["valve.zone_a"], { gardenId: "g1", bedId: "b1" });
  s.assign(ids["sensor.tap_flow_rate"], { gardenId: "g1", bedId: "b1" });
  s.assign(ids["sensor.garage_water"], { gardenId: "g1", bedId: "b2" });
  s.ingestEntities({ a: Object.fromEntries(states.map((st) => [st.entity_id, { s: st.state, lc: t }])) });
  clock.advance(60);
  change(s, "valve.zone_a", "open", clock.s());
  clock.advance(600);
  change(s, "sensor.garage_water", "560", clock.s());
  change(s, "valve.zone_a", "closed", clock.s());
  assert.equal(runsOf(s, clock)[0].liters, 60, "6 l/min for 10 minutes from the flow on the same bed, not the other bed's meter");
});

test("one meter for two valves (a 2-zone controller): a run alone keeps its liters; overlapping runs get none, never the water twice", () => {
  const clock = settableClock();
  const s = freshService(clock);
  service = s;
  const t = clock.s();
  const states = [
    haState("valve.zone_a", "closed", { friendly_name: "Zone A" }, t),
    haState("valve.zone_b", "closed", { friendly_name: "Zone B" }, t),
    haState("sensor.bed_water", "500", { device_class: "water", unit_of_measurement: "L", state_class: "total_increasing", friendly_name: "Bed meter" }, t),
  ];
  s.ingestStates(states);
  const ids = Object.fromEntries(states.map((st) => [st.entity_id, idOf(s, st.entity_id)]));
  for (const id of Object.values(ids)) s.patch(id, { status: "accepted" });
  for (const id of Object.values(ids)) s.assign(id, { gardenId: "g1", bedId: "b1" });
  s.ingestEntities({ a: Object.fromEntries(states.map((st) => [st.entity_id, { s: st.state, lc: t }])) });
  // Zone A alone: the meter is its.
  clock.advance(60);
  change(s, "valve.zone_a", "open", clock.s());
  clock.advance(600);
  change(s, "sensor.bed_water", "540", clock.s());
  change(s, "valve.zone_a", "closed", clock.s());
  clock.advance(300);
  s.tick();
  assert.deepEqual(runsOf(s, clock).map((r) => r.liters), [40], "zone B exists but does not run");
  // Zone B opens within zone A's settle window: both share the meter's next report.
  change(s, "valve.zone_a", "open", clock.s());
  clock.advance(30);
  change(s, "valve.zone_a", "closed", clock.s());
  clock.advance(30);
  change(s, "valve.zone_b", "open", clock.s());
  clock.advance(600);
  change(s, "sensor.bed_water", "600", clock.s());
  change(s, "valve.zone_b", "closed", clock.s());
  clock.advance(300);
  s.tick();
  assert.deepEqual(runsOf(s, clock).map((r) => r.liters), [undefined, undefined, 40], "B and the settling A share the 60 l: neither gets them");
  // Both open at once.
  clock.advance(60);
  change(s, "valve.zone_a", "open", clock.s());
  change(s, "valve.zone_b", "open", clock.s());
  clock.advance(600);
  change(s, "sensor.bed_water", "540", clock.s());
  change(s, "valve.zone_a", "closed", clock.s());
  change(s, "valve.zone_b", "closed", clock.s());
  clock.advance(300);
  s.tick();
  const runs = runsOf(s, clock).slice(0, 2);
  assert.deepEqual(runs.map((r) => r.liters), [undefined, undefined], "40 l went through for both: not 40 l each");
});

test("two runs open on one meter at a restart share it: neither gets the meter's water", async () => {
  const clock = settableClock();
  let s = freshService(clock);
  service = s;
  const t = clock.s();
  const states = [
    haState("valve.zone_a", "closed", { friendly_name: "Zone A" }, t),
    haState("valve.zone_b", "closed", { friendly_name: "Zone B" }, t),
    haState("sensor.bed_water", "500", { device_class: "water", unit_of_measurement: "L", state_class: "total_increasing", friendly_name: "Bed meter" }, t),
  ];
  s.ingestStates(states);
  const ids = Object.fromEntries(states.map((st) => [st.entity_id, idOf(s, st.entity_id)]));
  for (const id of Object.values(ids)) s.patch(id, { status: "accepted" });
  for (const id of Object.values(ids)) s.assign(id, { gardenId: "g1", bedId: "b1" });
  s.ingestEntities({ a: Object.fromEntries(states.map((st) => [st.entity_id, { s: st.state, lc: t }])) });
  clock.advance(60);
  change(s, "valve.zone_a", "open", clock.s());
  change(s, "valve.zone_b", "open", clock.s());
  clock.advance(60);
  s = await restart(s, clock);
  service = s;
  clock.advance(600);
  change(s, "sensor.bed_water", "540", clock.s());
  change(s, "valve.zone_a", "closed", clock.s());
  change(s, "valve.zone_b", "closed", clock.s());
  clock.advance(300);
  s.tick();
  assert.deepEqual(runsOf(s, clock).map((r) => r.liters), [undefined, undefined]);
});

test("purge deletes a valve's runs and drops its open run; retention removes runs older than the hourly days", () => {
  const { s, clock, valveId } = valveWithMeter();
  clock.advance(60);
  change(s, VALVE, "open", clock.s());
  clock.advance(60);
  change(s, VALVE, "closed", clock.s());
  clock.advance(120);
  change(s, VALVE, "open", clock.s());
  s.flush(true);
  assert.equal(stored().length, 2);
  s.purge({ ids: [valveId] });
  assert.deepEqual(stored(), []);
  clock.advance(60);
  change(s, VALVE, "closed", clock.s());
  s.flush(true);
  assert.deepEqual(stored(), [], "the dropped run is not written back");
  assert.deepEqual(runsOf(s, clock), []);

  const sid = (getDb().prepare("SELECT sid FROM sensors WHERE id = ?").get(valveId) as { sid: number }).sid;
  const now = clock.s();
  getDb().prepare("INSERT INTO irrigation_runs (sid, started, ended, liters, outcome) VALUES (?, ?, ?, NULL, 'ok'), (?, ?, ?, NULL, 'ok')").run(sid, now - 1096 * 86_400, now - 1096 * 86_400 + 60, sid, now - 1094 * 86_400, now - 1094 * 86_400 + 60);
  applyRetention(getDb(), now, 14, 1095);
  assert.deepEqual(stored().map((r) => Math.round((now - r.started) / 86_400)), [1094]);
});

test("a retained MQTT valve state never starts a run; live states do", async () => {
  closeDb();
  getDb();
  const clock = settableClock();
  let handler: ((topic: string, payload: Uint8Array, retained: boolean) => void) | null = null;
  const fake: MqttTransport = { subscribe() {}, unsubscribe() {}, onMessage(h) { handler = h; }, onStatus(h) { h("connected"); }, close: async () => {} };
  const mqtt = { url: "mqtt://broker.test:1883", tlsInsecure: false, protocol: 4, discoveryPrefix: "homeassistant", discovery: false, topics: ["garden/#"] } as unknown as MqttConfig;
  const s = createIotService({ config: { mqtt, rawDays: 14, hourlyDays: 1095, maxSensors: 100 }, getDb, now: clock.now, timers: false, log: () => {}, mqttTransport: () => fake });
  service = s;
  s.start();
  const subscribed = () => handler !== null;
  for (let i = 0; i < 50 && !subscribed(); i++) await new Promise((r) => setTimeout(r, 10));
  const deliver = (payload: string, retained: boolean) => handler!("garden/valve", new TextEncoder().encode(payload), retained);
  s.createTopic({ topic: "garden/valve", kind: "valve", unit: "", name: "Valve" });
  deliver("OFF", false);
  clock.advance(60);
  deliver("ON", true); // replayed on (re)subscribe: its moment is unknown
  clock.advance(60);
  deliver("OFF", false);
  clock.advance(60);
  assert.deepEqual(runsOf(s, clock), []);
  deliver("ON", false);
  clock.advance(300);
  deliver("OFF", false);
  assert.deepEqual(runsOf(s, clock).map((r) => r.outcome), ["ok"]);
});

/** An MQTT service on a fake transport; `deliver` sends a valve state on garden/valve. */
async function mqttService(clock: ReturnType<typeof settableClock>) {
  let handler: ((topic: string, payload: Uint8Array, retained: boolean) => void) | null = null;
  let status: ((state: "connecting" | "connected") => void) | null = null;
  const fake: MqttTransport = { subscribe() {}, unsubscribe() {}, onMessage(h) { handler = h; }, onStatus(h) { status = h as never; h("connected"); }, close: async () => {} };
  const mqtt = { url: "mqtt://broker.test:1883", tlsInsecure: false, protocol: 4, discoveryPrefix: "homeassistant", discovery: false, topics: ["garden/#"] } as unknown as MqttConfig;
  const s = createIotService({ config: { mqtt, rawDays: 14, hourlyDays: 1095, maxSensors: 100 }, getDb, now: clock.now, timers: false, log: () => {}, mqttTransport: () => fake });
  s.start();
  const subscribed = () => handler !== null;
  for (let i = 0; i < 50 && !subscribed(); i++) await new Promise((r) => setTimeout(r, 10));
  const deliver = (payload: string, retained: boolean, topic = "garden/valve") => handler!(topic, new TextEncoder().encode(payload), retained);
  /** The broker connection drops and comes back (no restart of Gardener). */
  const reconnect = () => {
    status!("connecting");
    status!("connected");
  };
  return { s, deliver, reconnect };
}

for (const live of [false, true]) {
  test(`MQTT reconnect mid-run ${live ? "with a live message: the run continues" : "without any replay: the run ends offline after the confirmation window"}`, async () => {
    closeDb();
    getDb();
    const clock = settableClock();
    const { s, deliver, reconnect } = await mqttService(clock);
    service = s;
    s.createTopic({ topic: "garden/valve", kind: "valve", unit: "", name: "Valve" });
    deliver("OFF", false);
    clock.advance(60);
    const opened = clock.s();
    deliver("ON", false);
    clock.advance(120);
    reconnect();
    if (live) {
      clock.advance(60);
      deliver("ON", false);
    }
    clock.advance(601);
    s.tick();
    const [run] = runsOf(s, clock);
    if (live) assert.equal(run.outcome, "running");
    else assert.deepEqual([run.outcome, run.ended, run.endUnknown], ["offline", new Date(opened * 1000).toISOString(), true], "nothing heard after the opening: end unknown");
  });
}

test("a retained 0 after a reconnect ends the run at the meter's last report during it; with nothing heard the end is unknown, the liters stay", async () => {
  closeDb();
  getDb();
  const clock = settableClock();
  const { s, deliver, reconnect } = await mqttService(clock);
  service = s;
  const valve = s.createTopic({ topic: "garden/valve", kind: "valve", unit: "", name: "Valve" });
  const meter = s.createTopic({ topic: "garden/meter", kind: "water_volume", unit: "L", name: "Meter", valueMode: "counter" });
  s.assign(valve.id, { gardenId: "g1", bedId: "b1" });
  s.assign(meter.id, { gardenId: "g1", bedId: "b1" });
  deliver("OFF", false);
  deliver("100", false, "garden/meter");
  clock.advance(60);
  const opened = clock.s();
  deliver("ON", false);
  clock.advance(300);
  const report = clock.s();
  deliver("130", false, "garden/meter");
  clock.advance(600);
  reconnect();
  deliver("OFF", true);
  let [run] = runsOf(s, clock);
  assert.deepEqual([run.ended, run.liters, run.outcome, run.endUnknown], [new Date(report * 1000).toISOString(), 30, "offline", undefined]);

  // The same without a meter report during the run: ended equals started, flagged.
  clock.advance(120);
  deliver("ON", false);
  const second = clock.s();
  clock.advance(600);
  reconnect();
  deliver("OFF", true);
  [run] = runsOf(s, clock);
  assert.deepEqual([run.started, run.ended, run.outcome, run.endUnknown], [new Date(second * 1000).toISOString(), new Date(second * 1000).toISOString(), "offline", true]);
  assert.equal(run.liters, undefined, "no meter report since the start: no water known, not 0 l");
  void opened;
});

for (const replay of ["OFF", "ON", null] as const) {
  test(`MQTT restart during a run, the broker replays ${replay ?? "nothing"}: the restored run ${replay === "ON" ? "continues" : "ends offline at the last live message"}`, async () => {
    closeDb();
    getDb();
    const clock = settableClock();
    let { s, deliver } = await mqttService(clock);
    service = s;
    s.createTopic({ topic: "garden/valve", kind: "valve", unit: "", name: "Valve" });
    deliver("OFF", false);
    clock.advance(60);
    const opened = clock.s();
    deliver("ON", false);
    clock.advance(120);
    const lastLive = clock.s();
    deliver("ON", false); // a live repeat: last heard here
    clock.advance(60);
    await s.stop();
    clock.advance(1800); // the valve closed while Gardener was down
    ({ s, deliver } = await mqttService(clock));
    service = s;
    if (replay) deliver(replay, true);
    if (replay === null) {
      clock.advance(300);
      s.tick();
      assert.equal(runsOf(s, clock)[0].outcome, "running", "still within the confirmation window");
      clock.advance(301);
      s.tick();
    }
    const [run] = runsOf(s, clock);
    if (replay === "ON") {
      assert.equal(run.outcome, "running");
      clock.advance(60);
      deliver("OFF", false);
      assert.deepEqual([runsOf(s, clock)[0].outcome, runsOf(s, clock)[0].ended], ["ok", new Date(clock.s() * 1000).toISOString()]);
      clock.advance(5 * 3600);
      s.tick();
      assert.equal(runsOf(s, clock).length, 1);
      return;
    }
    assert.deepEqual([run.started, run.ended, run.outcome], [new Date(opened * 1000).toISOString(), new Date(lastLive * 1000).toISOString(), "offline"]);
    // The next live opening is a new run, not swallowed by the stale one.
    clock.advance(120);
    if (replay === null) deliver("OFF", false);
    clock.advance(60);
    deliver("ON", false);
    clock.advance(300);
    deliver("OFF", false);
    assert.deepEqual(runsOf(s, clock).map((r) => r.outcome), ["ok", "offline"]);
  });
}

// ---- GET /api/sensors/runs -------------------------------------------------------------------

async function startApi(token?: string) {
  const clock = settableClock();
  const iot = createIotService({ config: { rawDays: 14, hourlyDays: 1095, maxSensors: 100 }, getDb, now: clock.now, timers: false, log: () => {} });
  server = await startServer({ iot, token, now: clock.now });
  service = iot;
  iot.start();
  const t = clock.s();
  iot.ingestStates([haState(VALVE, "closed", VALVE_ATTRS, t), haState("valve.beet_2_valve", "closed", { friendly_name: "Beet 2 Valve" }, t)]);
  const v1 = idOf(iot, VALVE);
  const v2 = idOf(iot, "valve.beet_2_valve");
  iot.patch(v1, { status: "accepted" });
  iot.patch(v2, { status: "accepted" });
  iot.assign(v1, { gardenId: "g1", bedId: "b1" });
  iot.assign(v2, { gardenId: "g2" });
  iot.ingestEntities({ a: { [VALVE]: { s: "closed", lc: t }, "valve.beet_2_valve": { s: "closed", lc: t } } });
  // Three runs: v1 ten days ago and an hour ago, v2 now (still open).
  const run = (entity: string, from: number, to?: number) => {
    clock.advance(from - clock.s());
    change(iot, entity, "open", clock.s());
    if (to !== undefined) {
      clock.advance(to - from);
      change(iot, entity, "closed", clock.s());
    }
  };
  run(VALVE, t + 60, t + 660);
  run(VALVE, t + 10 * 86_400, t + 10 * 86_400 + 600);
  run("valve.beet_2_valve", t + 10 * 86_400 + 3600);
  clock.advance(60);
  iot.flush(true);
  return { clock, v1, v2, t };
}

test("GET /api/sensors/runs: newest first, the last 14 days by default, a range, a garden", async () => {
  const { v1, v2, t } = await startApi();
  const get = async (q = "") => {
    const res = await fetch(`${server!.url}/api/sensors/runs${q}`);
    assert.equal(res.status, 200);
    return ((await res.json()) as { runs: IrrigationRunDto[] }).runs;
  };
  const all = await get();
  assert.deepEqual(all.map((r) => [r.sensorId, r.outcome, r.ended === undefined]), [[v2, "running", true], [v1, "ok", false], [v1, "ok", false]]);
  const iso = (s: number) => new Date(s * 1000).toISOString();
  assert.deepEqual((await get(`?from=${iso(t + 5 * 86_400)}`)).map((r) => r.sensorId), [v2, v1]);
  assert.deepEqual((await get(`?from=${iso(t)}&to=${iso(t + 86_400)}`)).map((r) => r.started), [iso(t + 60)]);
  assert.deepEqual((await get("?gardenId=g2")).map((r) => r.sensorId), [v2]);
  assert.deepEqual(await get("?gardenId=nope"), []);
});

test("GET /api/sensors/runs: bad ranges and ids are 400, the token applies, and without a source it does not exist", async () => {
  const { t } = await startApi("s3cret");
  const auth = { Authorization: "Bearer s3cret" };
  const iso = (s: number) => new Date(s * 1000).toISOString();
  const expect = async (q: string, status: number, code?: string) => {
    const res = await fetch(`${server!.url}/api/sensors/runs${q}`, { headers: auth });
    assert.equal(res.status, status, q);
    if (code) assert.equal(((await res.json()) as { code: string }).code, code);
  };
  assert.equal((await fetch(`${server!.url}/api/sensors/runs`)).status, 401);
  await expect("", 200);
  await expect(`?from=${iso(t + 100)}&to=${iso(t)}`, 400, "bad_range");
  await expect(`?from=${iso(t)}&to=${iso(t + 93 * 86_400)}`, 400, "bad_range");
  await expect(`?from=${iso(t)}&to=${iso(t + 92 * 86_400)}`, 200);
  await expect("?from=yesterday", 400, "bad_range");
  await expect("?gardenId=a%20b", 400, "invalid");
  await service!.stop();
  service = null;
  await server!.close();
  server = await startServer({});
  assert.equal((await fetch(`${server.url}/api/sensors/runs`)).status, 404);
});
