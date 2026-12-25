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

test("one bucket for every source; the drops are counted per source", () => {
  const t = Date.parse("2027-03-01T08:00:00Z");
  const limiter = createIngestLimiter({ now: () => new Date(t), warn: () => {} });
  for (let i = 0; i < 900; i++) limiter.take("ha");
  let mqttPassed = 0;
  for (let i = 0; i < 300; i++) if (limiter.take("mqtt")) mqttPassed++;
  assert.equal(mqttPassed, 100, "Home Assistant used most of the shared burst");
  assert.equal(limiter.take("ha"), false);
  assert.equal(limiter.dropped("mqtt"), 200);
  assert.equal(limiter.dropped("ha"), 1);
  assert.equal(limiter.dropped(), 201);
});
