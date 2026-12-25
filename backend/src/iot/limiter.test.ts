import { test } from "node:test";
import assert from "node:assert/strict";
import { createIngestLimiter } from "./limiter.js";

/** The global ingest limit (docs/design/iot.md §11.3). */

test("a burst of 1,000 passes, then 200 per second; drops are counted for an hour and warned once a minute", () => {
  let t = Date.parse("2027-03-01T08:00:00Z");
  const warnings: string[] = [];
  const limiter = createIngestLimiter({ now: () => new Date(t), warn: (m) => warnings.push(m) });
  let passed = 0;
  for (let i = 0; i < 10_000; i++) if (limiter.take()) passed++;
  assert.equal(passed, 1000);
  assert.equal(limiter.dropped(), 9000);
  assert.equal(warnings.length, 1);
  t += 1000;
  passed = 0;
  for (let i = 0; i < 1000; i++) if (limiter.take()) passed++;
  assert.equal(passed, 200);
  assert.equal(warnings.length, 1, "one warning per minute");
  t += 61_000;
  for (let i = 0; i < 2000; i++) limiter.take();
  assert.equal(warnings.length, 2);
  t += 3_601_000;
  assert.equal(limiter.dropped(), 0, "older than an hour");
});

test("each source has its own bucket: MQTT cannot starve Home Assistant; drops are counted per source", () => {
  const t = Date.parse("2027-03-01T08:00:00Z");
  const limiter = createIngestLimiter({ now: () => new Date(t), warn: () => {}, buckets: { "mqtt-discovery": { perSecond: 100, burst: 5000 } } });
  let mqttPassed = 0;
  for (let i = 0; i < 3000; i++) if (limiter.take("mqtt")) mqttPassed++;
  assert.equal(mqttPassed, 1000, "MQTT states used their own burst");
  let haPassed = 0;
  for (let i = 0; i < 1000; i++) if (limiter.take("ha")) haPassed++;
  assert.equal(haPassed, 1000, "Home Assistant still has its whole burst");
  let configs = 0;
  for (let i = 0; i < 6000; i++) if (limiter.take("mqtt", "mqtt-discovery")) configs++;
  assert.equal(configs, 5000, "discovery has its own, larger bucket");
  assert.equal(limiter.dropped("mqtt"), 3000);
  assert.equal(limiter.dropped("ha"), 0);
  assert.equal(limiter.dropped(), 3000);
});
