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

/** A device discovery config with `n` sensor components (keys `<dev>_<j>`). */
const device = (dev: string, n: number, extra: (j: number) => Record<string, unknown> = () => ({})) => {
  const cmps: Record<string, unknown> = {};
  for (let j = 0; j < n; j++) cmps[`c${j}`] = { p: "sensor", uniq_id: `${dev}_${j}`, stat_t: `g/${dev}/${j}`, ...extra(j) };
  return enc({ dev_cla: "moisture", unit_of_meas: "%", dev: { ids: dev, name: dev }, cmps });
};

test("skipped is a running count with bounded memory: components past 200 per device count, topics past the cap stop counting", () => {
  const { src } = source();
  src.handle("homeassistant/device/big/config", device("big", 260), true);
  assert.equal([...src.candidates()].length, 200, "at most 200 components read from one config");
  assert.equal(src.skipped, 60);
  // Fill the list, then many more devices: counted, not stored per key.
  for (let d = 0; d < 9; d++) src.handle(`homeassistant/device/f${d}/config`, device(`f${d}`, 200), true);
  assert.equal([...src.candidates()].length, IOT_LIMITS.candidates);
  for (let d = 0; d < IOT_LIMITS.skippedTopics + 2000; d++) src.handle(`homeassistant/device/x${d}/config`, device(`x${d}`, 2), true);
  // 60 + 200 (f9 never fit: f0..f8 plus big filled 2000) … the count stops at the topic cap.
  assert.equal(src.skipped, 60 + 2 * (IOT_LIMITS.skippedTopics - 1));
  const t = performance.now();
  for (let i = 0; i < 1000; i++) void src.skipped;
  assert.ok(performance.now() - t < 20, "the getter is O(1)");
  // Removing a device drops its count.
  src.handle("homeassistant/device/big/config", new Uint8Array(), true);
  assert.equal(src.skipped, 2 * (IOT_LIMITS.skippedTopics - 1));
});

test("a config that changes nothing does not refresh (no subscriptions, links or hooks recomputed)", () => {
  let refreshes = 0;
  const accepted: AcceptedMqtt[] = [];
  const src = createMqttSource({
    config: { url: "mqtt://x", tlsInsecure: false, protocol: 4, discoveryPrefix: "homeassistant" },
    transport,
    now: () => 1,
    hooks: { accepted: () => { refreshes++; return accepted; }, value() {}, availability() {}, discovered() {}, log() {} },
  });
  const payload = device("d", 50);
  src.handle("homeassistant/device/d/config", payload, true);
  const after = refreshes;
  assert.ok(after >= 1);
  for (let i = 0; i < 100; i++) src.handle("homeassistant/device/d/config", payload, true);
  // The same content in other bytes (key order) reaches the per-entity check, which also finds nothing new.
  const text = new TextDecoder().decode(payload);
  src.handle("homeassistant/device/d/config", enc(JSON.stringify(JSON.parse(text), null, 1)), true);
  assert.equal(refreshes, after, "no refresh for configs without changes");
  src.handle("homeassistant/device/d/config", device("d", 50, (j) => (j === 3 ? { name: "Renamed" } : {})), true);
  assert.equal(refreshes, after + 1, "a real change refreshes once");
});

test("a burst of large configs stays cheap: 16 KB device configs over a full list, and changing ones", () => {
  const { src } = source();
  for (let d = 0; d < 10; d++) src.handle(`homeassistant/device/f${d}/config`, device(`f${d}`, 200), true);
  const big = (n: number) => device(`n${n}`, 200, () => ({ name: "x".repeat(6) }));
  assert.ok(big(0).length > 14_000 && big(0).length <= IOT_LIMITS.mqttConfigBytes);
  let t = performance.now();
  for (let n = 0; n < 1000; n++) src.handle(`homeassistant/device/n${n}/config`, big(n), true);
  const full = performance.now() - t;
  // Changing configs: every component of an existing device gets a new name each time.
  t = performance.now();
  for (let r = 0; r < 300; r++) src.handle(`homeassistant/device/f${r % 10}/config`, device(`f${r % 10}`, 110, (j) => ({ name: `S${j} r${r}` })), true);
  const changing = performance.now() - t;
  // Retained configs replayed unchanged on every reconnect: dropped before parsing.
  const same = device("f0", 200);
  src.handle("homeassistant/device/f0/config", same, true);
  t = performance.now();
  for (let i = 0; i < 1000; i++) src.handle("homeassistant/device/f0/config", same, true);
  const replay = performance.now() - t;
  // Measured here: ~560 ms (generating the payloads included), ~530 ms and ~10 ms; before: ~2,500 ms for the first, and every replay was parsed again.
  assert.ok(full < 1200, `1000 configs over a full list took ${Math.round(full)} ms`);
  assert.ok(changing < 2000, `300 changing configs took ${Math.round(changing)} ms`);
  assert.ok(replay < 200, `1000 unchanged replays took ${Math.round(replay)} ms`);
});

test("one unique id under ever-new config topics keeps one entry in every per-topic and per-key map", () => {
  const { src } = source();
  for (let n = 0; n < 5000; n++) src.handle(`homeassistant/sensor/t${n}/soil/config`, enc(soil(0)), true);
  assert.equal([...src.candidates()].length, 1);
  assert.deepEqual(src.bookkeeping, { owners: 1, ownerOf: 1, lastConfig: 1, fingerprints: 1, skippedTopics: 0 });
  // Removed under its last topic: nothing is left.
  src.handle("homeassistant/sensor/t4999/soil/config", new Uint8Array(), true);
  assert.deepEqual(src.bookkeeping, { owners: 0, ownerOf: 0, lastConfig: 0, fingerprints: 0, skippedTopics: 0 });
});
