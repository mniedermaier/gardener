import { test } from "node:test";
import assert from "node:assert/strict";
import { IOT_LIMITS } from "../limits.js";
import type { MqttTransport } from "./mqtt.js";
import { createMqttSource, type AcceptedMqtt } from "./mqttSource.js";

/** The MQTT source without a broker: bounded caches and counters (docs/design/iot.md §4.4, §11.3). */

const enc = (v: unknown) => new TextEncoder().encode(typeof v === "string" ? v : JSON.stringify(v));
const transport: MqttTransport = { subscribe() {}, unsubscribe() {}, onMessage() {}, onStatus() {}, close: async () => {} };

function source(accepted: AcceptedMqtt[] = []) {
  let t = 1_000_000;
  const src = createMqttSource({
    config: { url: "mqtt://x", tlsInsecure: false, protocol: 4, discoveryPrefix: "homeassistant" },
    transport,
    now: () => t,
    hooks: { accepted: () => accepted, value() {}, availability() {}, discovered() {}, log() {} },
  });
  return { src, advance: (s: number) => (t += s) };
}

const soil = (i: number, extra: Record<string, unknown> = {}) => ({ name: `Soil ${i}`, dev_cla: "moisture", unit_of_meas: "%", stat_t: `garden/n${i}/soil`, uniq_id: `n${i}`, ...extra });

test("compiled templates no sensor uses any more are dropped: a device republishing new templates does not grow the cache", () => {
  const { src } = source();
  src.openWindow(1_000_000);
  for (let i = 0; i < 300; i++) {
    src.handle("homeassistant/sensor/n0/soil/config", enc(soil(0, { val_tpl: `{{ value | float * ${i + 1} }}` })), true);
    src.handle("garden/n0/soil", enc("0.1"), false);
  }
  assert.equal(src.candidate("mqtt:n0")?.latest?.value, 30);
  assert.ok(src.compiledPrograms <= 2, `${src.compiledPrograms} programs held`);
  // Removing the sensor drops its template too.
  src.handle("homeassistant/sensor/n0/soil/config", new Uint8Array(), true);
  assert.equal(src.compiledPrograms, 0);
});

test("skipped counts distinct keys over the cap; a repeated config does not count twice, a removed or admitted one leaves", () => {
  const { src } = source();
  const cap = IOT_LIMITS.candidates;
  for (let i = 0; i < cap; i++) src.handle(`homeassistant/sensor/n${i}/soil/config`, enc(soil(i)), true);
  assert.equal(src.skipped, 0);
  for (let r = 0; r < 3; r++) for (let i = cap; i < cap + 5; i++) src.handle(`homeassistant/sensor/n${i}/soil/config`, enc(soil(i)), true);
  assert.equal(src.skipped, 5, "five distinct sensors, each sent three times");
  src.handle(`homeassistant/sensor/n${cap}/soil/config`, new Uint8Array(), true);
  assert.equal(src.skipped, 4, "a removed config is no longer skipped");
  // A slot frees up; the next replay of a skipped config takes it.
  src.handle("homeassistant/sensor/n0/soil/config", new Uint8Array(), true);
  src.handle(`homeassistant/sensor/n${cap + 1}/soil/config`, enc(soil(cap + 1)), true);
  assert.ok(src.candidate(`mqtt:n${cap + 1}`));
  assert.equal(src.skipped, 3);
});
