import { closeDb, getDb } from "../db.js";
import { createIotService, type IotService } from "../iot/service.js";

/** Test helpers for the IoT service without a source (states and events are fed by hand). */

process.env.DB_PATH = ":memory:";

export function settableClock(startIso = "2027-03-01T08:00:00.000Z") {
  let t = Date.parse(startIso);
  return {
    now: () => new Date(t),
    s: () => Math.floor(t / 1000),
    advance: (seconds: number) => {
      t += seconds * 1000;
    },
  };
}

export function haState(entityId: string, state: string, attributes: Record<string, unknown>, updatedS: number) {
  const iso = new Date(updatedS * 1000).toISOString();
  return { entity_id: entityId, state, attributes, last_changed: iso, last_updated: iso };
}

export const MOISTURE = { device_class: "moisture", unit_of_measurement: "%", friendly_name: "Beet 1 Moisture" };

/** A fresh in-memory database and a service on it (timers off, no source). */
export function freshService(clock: ReturnType<typeof settableClock>, maxSensors = 100): IotService {
  closeDb();
  getDb();
  const service = createIotService({ config: { rawDays: 14, hourlyDays: 1095, maxSensors }, getDb, now: clock.now, timers: false, log: () => {} });
  service.start();
  return service;
}

/** The same database, a new service (a restart). */
export async function restart(service: IotService, clock: ReturnType<typeof settableClock>): Promise<IotService> {
  await service.stop();
  const next = createIotService({ config: { rawDays: 14, hourlyDays: 1095, maxSensors: 100 }, getDb, now: clock.now, timers: false, log: () => {} });
  next.start();
  return next;
}

export const idOf = (s: IotService, origin: string) => s.list().sensors.find((x) => x.origin === origin)!.id;
