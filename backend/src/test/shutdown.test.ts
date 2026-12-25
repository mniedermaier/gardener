import { test } from "node:test";
import assert from "node:assert/strict";
import { closeDb, getDb } from "../db.js";
import { createShutdown } from "../shutdown.js";
import { haState, idOf, MOISTURE, freshService, settableClock } from "./iotUtil.js";

/** index.ts shutdown: the sensor service stops (and flushes) before the database closes, once, from either path. */

test("the guard path and the server path run stop, then closeDb, once; the readings are flushed", async () => {
  const clock = settableClock();
  const service = freshService(clock);
  service.ingestStates([haState("sensor.beet_1_moisture", "41", MOISTURE, clock.s())]);
  service.patch(idOf(service, "sensor.beet_1_moisture"), { status: "accepted" });
  service.ingestEntities({ c: { "sensor.beet_1_moisture": { "+": { s: "38", lc: clock.s() } } } });
  const order: string[] = [];
  let rows = -1;
  const shutdown = createShutdown({
    stopIot: async () => {
      order.push("stop");
      await service.stop();
    },
    closeDb: () => {
      rows = (getDb().prepare("SELECT count(*) AS n FROM readings_raw").get() as { n: number }).n;
      order.push("closeDb");
      closeDb();
    },
  });
  // The 5 s guard and server.close's callback both fire.
  await Promise.all([shutdown(), shutdown()]);
  await shutdown();
  assert.deepEqual(order, ["stop", "closeDb"]);
  assert.equal(rows, 1, "the buffered reading was written before the database closed");
});

test("a failing stop still closes the database", async () => {
  const order: string[] = [];
  const logs: string[] = [];
  const shutdown = createShutdown({
    stopIot: async () => {
      throw new Error("boom");
    },
    closeDb: () => order.push("closeDb"),
    log: (m) => logs.push(m),
  });
  await shutdown();
  assert.deepEqual(order, ["closeDb"]);
  assert.match(logs[0], /boom/);
});

test("the service's stop is idempotent: a second call waits for the first and flushes nothing again", async () => {
  const clock = settableClock();
  const service = freshService(clock);
  const a = service.stop();
  const b = service.stop();
  assert.equal(a, b);
  await a;
});
