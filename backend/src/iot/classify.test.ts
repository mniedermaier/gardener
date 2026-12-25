import { test } from "node:test";
import assert from "node:assert/strict";
import { capDeviceKey, classifyEntity, classifyStates, cleanText, sensorId, suggestMedium } from "./classify.js";

/** Relevance and kinds of Home Assistant entities (docs/design/iot.md §4.1, §3.3, §11.3). */

const st = (entity_id: string, attributes: Record<string, unknown> = {}, state = "1") => ({ entity_id, state, attributes });

test("device classes map to kinds; other sensors are not candidates", () => {
  const cases: Array<[string, string, string | null]> = [
    ["moisture", "%", "soil_moisture"], ["temperature", "°C", "temperature"], ["humidity", "%", "humidity"],
    ["precipitation", "mm", "rain"], ["precipitation_intensity", "mm/h", "rain_rate"], ["battery", "%", "battery"],
    ["water", "L", "water_volume"], ["volume", "m³", "water_volume"], ["volume_flow_rate", "L/min", "water_flow"],
    ["power", "W", null], ["illuminance", "lx", null], ["conductivity", "µS/cm", null],
  ];
  for (const [dc, unit, kind] of cases) {
    const c = classifyEntity(st(`sensor.x_${dc}`, { device_class: dc, unit_of_measurement: unit }));
    assert.equal(c?.kind ?? null, kind, dc);
  }
});

test("without a device class: % and a moisture-like name is a candidate with a suggested kind", () => {
  for (const name of ["Soil sensor", "Bodenfeuchte Beet", "Humedad suelo", "Jordfukt"]) {
    const c = classifyEntity(st("sensor.thing", { unit_of_measurement: "%", friendly_name: name }));
    assert.equal(c?.kind, null, name);
    assert.equal(c?.suggestedKind, "soil_moisture", name);
  }
  assert.equal(classifyEntity(st("sensor.cpu", { unit_of_measurement: "%", friendly_name: "CPU load" })), null);
});

test("valves always, switches only by name", () => {
  assert.equal(classifyEntity(st("valve.garden"))?.kind, "valve");
  assert.equal(classifyEntity(st("switch.irrigation_zone_1"))?.kind, "valve");
  assert.equal(classifyEntity(st("switch.x", { friendly_name: "Bewässerung Hochbeet" }))?.kind, "valve");
  assert.equal(classifyEntity(st("switch.coffee_machine")), null);
  assert.equal(classifyEntity(st("light.kitchen")), null);
  assert.equal(classifyEntity(st("binary_sensor.rain_detector", { device_class: "moisture" })), null);
});

test("value modes: rain with a total state class is a counter, without one a value_mode problem; water meters are counters", () => {
  assert.deepEqual(
    (({ valueMode, problem }) => ({ valueMode, problem }))(classifyEntity(st("sensor.r", { device_class: "precipitation", unit_of_measurement: "mm", state_class: "total_increasing" }))!),
    { valueMode: "counter", problem: undefined },
  );
  assert.equal(classifyEntity(st("sensor.r", { device_class: "precipitation", unit_of_measurement: "mm", state_class: "measurement" }))!.problem, "value_mode");
  assert.equal(classifyEntity(st("sensor.w", { device_class: "water", unit_of_measurement: "L" }))!.valueMode, "counter");
});

test("unknown or overlong units are a unit problem", () => {
  assert.equal(classifyEntity(st("sensor.t", { device_class: "temperature", unit_of_measurement: "°R" }))!.problem, "unit");
  assert.equal(classifyEntity(st("sensor.t", { device_class: "temperature", unit_of_measurement: "°C".repeat(20) }))!.problem, "unit");
  assert.equal(classifyEntity(st("sensor.t", { device_class: "temperature", unit_of_measurement: "°F" }))!.problem, undefined);
});

test("string caps: names truncated to 100 and stripped of control characters; long entity ids skipped; long device keys hashed", () => {
  const c = classifyEntity(st("sensor.a_moisture", { device_class: "moisture", unit_of_measurement: "%", friendly_name: `Bee\u0000t\n${"x".repeat(300)}` }))!;
  assert.equal(c.name.length, 100);
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[\u0000-\u001f]/.test(c.name));
  assert.equal(classifyEntity(st(`sensor.${"a".repeat(260)}`, { device_class: "moisture", unit_of_measurement: "%" })), null);
  assert.equal(capDeviceKey("k".repeat(128)), "k".repeat(128));
  assert.match(capDeviceKey("k".repeat(129)), /^h-[0-9a-f]{32}$/);
  assert.equal(cleanText("  a \t b  ", 10), "a b");
});

test("batteries of the same device are linked; at most 2,000 candidates, the rest counted", () => {
  const { candidates } = classifyStates([
    st("sensor.plant_1_moisture", { device_class: "moisture", unit_of_measurement: "%", friendly_name: "Plant 1 Moisture" }),
    st("sensor.plant_1_temperature", { device_class: "temperature", unit_of_measurement: "°C" }),
    st("sensor.plant_1_battery", { device_class: "battery", unit_of_measurement: "%" }),
    st("sensor.plant_2_moisture", { device_class: "moisture", unit_of_measurement: "%" }),
  ]);
  const by = Object.fromEntries(candidates.map((c) => [c.sourceKey, c]));
  assert.equal(by["sensor.plant_1_moisture"].batteryKey, "sensor.plant_1_battery");
  assert.equal(by["sensor.plant_1_temperature"].batteryKey, "sensor.plant_1_battery");
  assert.equal(by["sensor.plant_2_moisture"].batteryKey, undefined);
  assert.equal(by["sensor.plant_1_moisture"].deviceKey, "plant_1");
  assert.equal(by["sensor.plant_1_moisture"].deviceName, "Plant 1");

  const many = Array.from({ length: 2005 }, (_, i) => st(`sensor.s${i}`, { device_class: "temperature", unit_of_measurement: "°C" }));
  const r = classifyStates([...many, "junk", null]);
  assert.equal(r.candidates.length, 2000);
  assert.equal(r.skipped, 5);
});

test("ids are stable and prefixed; the medium is suggested from the name", () => {
  assert.match(sensorId("ha", "sensor.a"), /^ha-[0-9a-f]{16}$/);
  assert.equal(sensorId("ha", "sensor.a"), sensorId("ha", "sensor.a"));
  assert.notEqual(sensorId("ha", "sensor.a"), sensorId("ha", "sensor.b"));
  assert.equal(suggestMedium("Bodentemperatur"), "soil");
  assert.equal(suggestMedium("Greenhouse"), undefined);
});
