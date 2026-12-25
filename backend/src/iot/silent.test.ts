import { test } from "node:test";
import assert from "node:assert/strict";
import { getDb } from "../db.js";
import { freshService, haState, idOf, MOISTURE, restart, settableClock } from "../test/iotUtil.js";
import { isSilent, stalenessLimit, type SilenceInput } from "./silent.js";

/** The server-side silent rule (docs/design/iot.md §10.2) and the staleness limit (§5.3). */

const H = 3600;
const A = 1_800_000_000; // accept time

const base = (o: Partial<SilenceInput>): SilenceInput => ({
  kind: "soil_moisture", reportsUnchanged: false, expectedIntervalS: null, lastSeen: A, available: true, acceptedAt: A, ...o,
});

test("periodic sensor: silent after max(3 × interval, 2 h) and not before", () => {
  const p = base({ reportsUnchanged: true, expectedIntervalS: 300, lastSeen: A + 2 * 86_400, acceptedAt: A });
  const seen = A + 2 * 86_400;
  assert.equal(isSilent(p, seen + 2 * H), false, "3 × 5 min < 2 h floor");
  assert.equal(isSilent(p, seen + 2 * H + 1), true);
  const slow = { ...p, expectedIntervalS: 3600 };
  assert.equal(isSilent(slow, seen + 3 * H), false);
  assert.equal(isSilent(slow, seen + 3 * H + 1), true);
});

test("a periodic sensor gets no interval-based verdict while its interval is unknown (first 24 h)", () => {
  const p = base({ reportsUnchanged: true, expectedIntervalS: null, lastSeen: A + 60 });
  assert.equal(isSilent(p, A + 20 * H), false);
  // The unavailable rule applies at once.
  assert.equal(isSilent({ ...p, available: false }, A + 60 + H + 1), true);
});

test("on-change moisture sensor: not silent at 30 h, silent at 36 h", () => {
  const s = base({ lastSeen: A + 100 });
  assert.equal(isSilent(s, A + 100 + 30 * H), false);
  assert.equal(isSilent(s, A + 100 + 36 * H), false, "exactly 36 h is not over");
  assert.equal(isSilent(s, A + 100 + 36 * H + 1), true);
});

test("on-change valve: not silent after 5 quiet days, silent when unavailable for over 1 h, and after 7 days", () => {
  const v = base({ kind: "valve", lastSeen: A + 100 });
  assert.equal(isSilent(v, A + 100 + 5 * 86_400), false);
  assert.equal(isSilent(v, A + 100 + 7 * 86_400 + 1), true);
  const off = base({ kind: "valve", lastSeen: A + 100, available: false });
  assert.equal(isSilent(off, A + 100 + H), false);
  assert.equal(isSilent(off, A + 100 + H + 1), true);
});

test("an on-change sensor unavailable for over 1 h on its first day after accept is silent (no 24 h grace)", () => {
  const s = base({ lastSeen: A + 600, available: false });
  assert.equal(isSilent(s, A + 600 + H + 1), true);
});

test("time counts from accept for a sensor that last changed long before it", () => {
  const s = base({ lastSeen: A - 3 * 86_400 });
  assert.equal(isSilent(s, A + 10 * H), false);
  assert.equal(isSilent(s, A + 36 * H + 1), true);
});

test("staleness limit: on-change 24 h; periodic max(3 × interval, 1 h), 1 h while unknown", () => {
  assert.equal(stalenessLimit(false, null), 24 * H);
  assert.equal(stalenessLimit(true, null), H);
  assert.equal(stalenessLimit(true, 300), H);
  assert.equal(stalenessLimit(true, 2 * H), 6 * H);
});

test("the verdict and the interval survive a restart (persisted expected_interval_s, last seen, availability)", async () => {
  const clock = settableClock();
  let service = freshService(clock);
  service.ingestStates([haState("sensor.beet_1_moisture", "40", MOISTURE, clock.s())]);
  const id = idOf(service, "sensor.beet_1_moisture");
  service.patch(id, { status: "accepted" });
  // A periodic publisher (as MQTT will be): every 5 minutes for 25 hours.
  getDb().prepare("UPDATE sensors SET reports_unchanged = 1 WHERE id = ?").run(id);
  service = await restart(service, clock);
  for (let i = 0; i < 25 * 12; i++) {
    clock.advance(300);
    service.ingestEntities({ c: { "sensor.beet_1_moisture": { "+": { lu: clock.s() } } } }, false);
    service.tick();
  }
  const before = service.list().sensors.find((s) => s.id === id)!;
  assert.equal(before.expectedIntervalS, 300);
  assert.equal(before.silent, false);
  clock.advance(2 * H + 60);
  assert.equal(service.list().sensors.find((s) => s.id === id)!.silent, true);

  service = await restart(service, clock);
  const after = service.list().sensors.find((s) => s.id === id)!;
  assert.equal(after.expectedIntervalS, 300);
  assert.equal(after.silent, true, "same verdict after the restart");
  assert.equal(after.lastSeenAt, before.lastSeenAt);
  await service.stop();
});
