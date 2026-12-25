import { test } from "node:test";
import assert from "node:assert/strict";
import { HaEntityCache } from "./ingest.js";

/**
 * Home Assistant `subscribe_entities` events as ingest events (docs/design/iot.md §4.1, §5.1).
 * Fixtures in the compressed format of HA 2027.1 (`homeassistant/core.py` `_as_compressed_state`,
 * `websocket_api/messages.py` `_state_diff`).
 */

const E = "sensor.beet_1_moisture";
const NOW = 1_900_000_000;
const ATTRS = { device_class: "moisture", unit_of_measurement: "%", friendly_name: "Beet 1 Moisture" };

test("a: a snapshot state at lu, which defaults to lc (HA leaves lu out when equal); lc carried separately", () => {
  const cache = new HaEntityCache();
  const out = cache.apply({ a: { [E]: { s: "41", a: ATTRS, c: "01ctx", lc: NOW - 600 }, "sensor.other": { s: "3", a: {}, c: "x", lc: NOW - 900, lu: NOW - 60 } } }, NOW);
  assert.deepEqual(out, [
    { type: "state", key: E, state: "41", lu: NOW - 600, lc: NOW - 600, snapshot: true },
    { type: "state", key: "sensor.other", state: "3", lu: NOW - 60, lc: NOW - 900, snapshot: true },
  ]);
  assert.deepEqual(cache.get(E)?.a, ATTRS);
});

test("c with s and lc: a change at lc; the cached lu is dropped (it equals lc again)", () => {
  const cache = new HaEntityCache();
  cache.apply({ a: { [E]: { s: "41", a: ATTRS, c: "c1", lc: NOW - 600, lu: NOW - 300 } } }, NOW);
  const out = cache.apply({ c: { [E]: { "+": { s: "38", c: "c2", lc: NOW - 10 } } } }, NOW);
  assert.deepEqual(out, [{ type: "state", key: E, state: "38", lu: NOW - 10, lc: NOW - 10, snapshot: false }]);
  assert.equal(cache.get(E)?.s, "38");
  assert.equal(cache.get(E)?.lc, NOW - 10);
  assert.equal(cache.get(E)?.lu, undefined);
});

test("c with attributes only: seen at the new lu, the state and lc stay", () => {
  const cache = new HaEntityCache();
  cache.apply({ a: { [E]: { s: "41", a: ATTRS, c: "c1", lc: NOW - 600 } } }, NOW);
  const out = cache.apply({ c: { [E]: { "+": { a: { linkquality: 120 }, c: "c2", lu: NOW - 5 } } } }, NOW);
  assert.deepEqual(out, [{ type: "seen", key: E, lu: NOW - 5 }]);
  const st = cache.get(E)!;
  assert.equal(st.s, "41");
  assert.equal(st.lc, NOW - 600);
  assert.equal(st.lu, NOW - 5);
  assert.deepEqual(st.a, { ...ATTRS, linkquality: 120 });
  // A later snapshot of the cache would carry that lu (the service compares it with what it heard, service.test.ts).
});

test("c with -: removed attributes go, the rest stays; + and - together", () => {
  const cache = new HaEntityCache();
  cache.apply({ a: { [E]: { s: "41", a: { ...ATTRS, battery: 80, linkquality: 9 }, c: "c1", lc: NOW - 600 } } }, NOW);
  const out = cache.apply({ c: { [E]: { "+": { a: { rssi: -70 }, lu: NOW - 2 }, "-": { a: ["battery", "linkquality"] } } } }, NOW);
  assert.deepEqual(out, [{ type: "seen", key: E, lu: NOW - 2 }]);
  assert.deepEqual(cache.get(E)?.a, { ...ATTRS, rssi: -70 });
  cache.apply({ c: { [E]: { "-": { a: ["rssi"] } } } }, NOW);
  assert.deepEqual(cache.get(E)?.a, ATTRS);
});

test("c without a time (context only): seen at now; a diff for an unknown entity starts its cache entry", () => {
  const cache = new HaEntityCache();
  assert.deepEqual(cache.apply({ c: { [E]: { "+": { c: "c9" } } } }, NOW), [{ type: "seen", key: E, lu: NOW }]);
  assert.deepEqual(cache.apply({ c: { "sensor.new": { "+": { s: "unavailable", lc: NOW - 1 } } } }, NOW), [
    { type: "state", key: "sensor.new", state: "unavailable", lu: NOW - 1, lc: NOW - 1, snapshot: false },
  ]);
});

test("r: removed entities leave the cache; malformed parts are skipped", () => {
  const cache = new HaEntityCache();
  cache.apply({ a: { [E]: { s: "41", a: ATTRS, c: "c1", lc: NOW - 600 } } }, NOW);
  const out = cache.apply({ r: [E, 42 as unknown as string], c: { "sensor.x": null as never }, a: { "sensor.y": "bad" as never } }, NOW);
  assert.deepEqual(out, [{ type: "removed", key: E }]);
  assert.equal(cache.get(E), undefined);
  assert.equal(cache.get("sensor.y"), undefined);
});

test("non-finite or non-numeric times fall back (lu → lc → now)", () => {
  const cache = new HaEntityCache();
  const out = cache.apply({ a: { [E]: { s: "1", a: {}, c: "c", lc: Number.NaN, lu: "x" as never } } }, NOW);
  assert.deepEqual(out, [{ type: "state", key: E, state: "1", lu: NOW, snapshot: true }]);
});
