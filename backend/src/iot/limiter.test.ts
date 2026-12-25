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
