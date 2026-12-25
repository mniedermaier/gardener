import { test } from "node:test";
import assert from "node:assert/strict";
import { acceptsUnit, parseState, roundValue } from "./normalize.js";
import { UNIT_CHOICES, SENSOR_KINDS } from "./types.js";

/** Units, ranges, gaps and rounding (docs/design/iot.md §3.2). */

const v = (...args: Parameters<typeof parseState>) => {
  const p = parseState(...args);
  return p.type === "value" ? p.value : p.type;
};

test("every unit of §3.2 converts to the canonical unit", () => {
  assert.equal(v("temperature", "gauge", "°C", "21.5"), 21.5);
  assert.equal(v("temperature", "gauge", "°F", "194"), 90);
  assert.equal(v("temperature", "gauge", "F", "32"), 0);
  assert.equal(v("temperature", "gauge", "K", "273.15"), 0);
  assert.equal(v("temperature", "gauge", "C", "5"), 5);
  assert.equal(v("temperature", "gauge", "ºC", "5"), 5);
  assert.equal(v("rain", "counter", "mm", "12.34"), 12.3);
  assert.equal(v("rain", "counter", "cm", "1.5"), 15);
  assert.equal(v("rain", "counter", "in", "1"), 25.4);
  assert.equal(v("rain_rate", "gauge", "in/h", "0.5"), 12.7);
  assert.equal(v("water_volume", "counter", "L", "10"), 10);
  assert.equal(v("water_volume", "counter", "l", "10"), 10);
  assert.equal(v("water_volume", "counter", "mL", "1500"), 1.5);
  assert.equal(v("water_volume", "counter", "m³", "1.234"), 1234);
  assert.equal(v("water_volume", "counter", "gal", "1"), 3.79);
  assert.equal(v("water_volume", "counter", "ft³", "1"), 28.32);
  assert.equal(v("water_flow", "gauge", "L/min", "4"), 4);
  assert.equal(v("water_flow", "gauge", "L/h", "120"), 2);
  assert.equal(v("water_flow", "gauge", "m³/h", "0.6"), 10);
  assert.equal(v("water_flow", "gauge", "gal/min", "1"), 3.79);
  assert.equal(v("soil_moisture", "gauge", "%", "33.333"), 33.3);
  for (const kind of SENSOR_KINDS) for (const unit of UNIT_CHOICES[kind]) assert.ok(acceptsUnit(kind, unit), `${kind} ${unit}`);
  assert.equal(acceptsUnit("temperature", "°R"), false);
  assert.equal(v("temperature", "gauge", "°R", "20"), "invalid");
});

test("values outside the physical range are dropped", () => {
  assert.equal(v("soil_moisture", "gauge", "%", "101"), "invalid");
  assert.equal(v("soil_moisture", "gauge", "%", "-1"), "invalid");
  assert.equal(v("temperature", "gauge", "°C", "-61"), "invalid");
  assert.equal(v("temperature", "gauge", "°C", "91"), "invalid");
  assert.equal(v("rain", "amount", "mm", "600"), "invalid");
  assert.equal(v("rain", "counter", "mm", "600"), 600);
  assert.equal(v("water_flow", "gauge", "L/min", "1001"), "invalid");
  assert.equal(v("temperature", "gauge", "°C", "Infinity"), "invalid");
  assert.equal(v("temperature", "gauge", "°C", "1e400"), "invalid");
  assert.equal(v("temperature", "gauge", "°C", "0x10"), "invalid");
  assert.equal(v("temperature", "gauge", "°C", "12 °C"), "invalid");
});

test("unavailable, unknown, nan, None and empty are gaps, never zero; only unavailable marks the sensor unavailable", () => {
  for (const s of ["unknown", "nan", "None", "", null, undefined]) assert.deepEqual(parseState("temperature", "gauge", "°C", s), { type: "gap", unavailable: false }, String(s));
  assert.deepEqual(parseState("temperature", "gauge", "°C", "unavailable"), { type: "gap", unavailable: true });
});

test("valve states", () => {
  for (const [s, x] of [["open", 1], ["opening", 1], ["closing", 1], ["on", 1], ["closed", 0], ["off", 0]] as const) assert.equal(v("valve", "gauge", "", s), x, s);
  assert.equal(v("valve", "gauge", "", "stuck"), "invalid");
});

test("rounding on ingest: 0.1 %, 0.01 °C, 0.1 mm, 0.01 l; no negative zero", () => {
  assert.equal(roundValue("humidity", 55.55), 55.6);
  assert.equal(roundValue("temperature", 20.006), 20.01);
  assert.equal(roundValue("rain", 0.04), 0);
  assert.equal(roundValue("water_volume", 1.006), 1.01);
  assert.ok(Object.is(v("temperature", "gauge", "°C", "-0.001"), 0));
});
