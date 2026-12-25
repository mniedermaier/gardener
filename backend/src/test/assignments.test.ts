import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { getDb, openDb, SCHEMA_VERSION } from "../db.js";
import { createIotService, type IotService } from "../iot/service.js";
import { ORPHAN_DAYS } from "../iot/assignments.js";
import { startServer, type TestServer } from "./server.js";
import { haState, MOISTURE, settableClock } from "./iotUtil.js";

/** Sensor assignments: PUT/DELETE /api/sensors/:id/assignment and the orphan rule in POST /api/sync (docs/design/iot.md §6, §7.2). */

const E = "sensor.beet_1_moisture";
const T = "sensor.greenhouse_temperature";
const P = "sensor.pending_humidity";

let server: TestServer | null = null;
let service: IotService | null = null;
afterEach(async () => {
  await service?.stop();
  service = null;
  await server?.close();
  server = null;
});

const json = (url: string, method: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method, headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });

async function expectError(res: Response, status: number, code: string) {
  assert.equal(res.status, status);
  const body = (await res.json()) as { error: unknown; code: unknown };
  assert.equal(body.code, code);
  assert.equal(typeof body.error, "string");
}

const garden = (beds: string[], objects: string[] = []) => ({
  id: "g1", name: "Home", beds: beds.map((id) => ({ id, name: id })), site: { objects: objects.map((id) => ({ id, kind: "greenhouse" })) },
});
const sync = (url: string, gardens: unknown[]) => json(`${url}/api/sync`, "POST", { gardens, tasks: [] });

interface Dto { id: string; origin: string; status: string; assignment?: { gardenId: string; bedId?: string; siteObjectId?: string; assignedAt: string; dryBelowPct?: number; orphaned?: boolean } }

async function list(url: string): Promise<Dto[]> {
  return ((await (await fetch(`${url}/api/sensors?status=pending,accepted,ignored`)).json()) as { sensors: Dto[] }).sensors;
}

/** A server with a moisture and a temperature sensor in use and a pending humidity candidate. */
async function start(o: { token?: string } = {}) {
  const clock = settableClock();
  service = createIotService({ config: { rawDays: 14, hourlyDays: 1095, maxSensors: 100 }, getDb, now: clock.now, timers: false, log: () => {} });
  server = await startServer({ iot: service, token: o.token, now: clock.now });
  service.start();
  service.ingestStates([
    haState(E, "41", MOISTURE, clock.s()),
    haState(T, "12.5", { device_class: "temperature", unit_of_measurement: "°C", friendly_name: "Greenhouse" }, clock.s()),
    haState(P, "60", { device_class: "humidity", unit_of_measurement: "%", friendly_name: "Air" }, clock.s()),
  ]);
  const id = Object.fromEntries(service.list().sensors.map((s) => [s.origin, s.id]));
  service.patch(id[E], { status: "accepted" });
  service.patch(id[T], { status: "accepted", medium: "air" });
  return { url: server.url, clock, id };
}

const assignmentOf = async (url: string, id: string) => (await list(url)).find((s) => s.id === id)!.assignment;
const rows = () => getDb().prepare("SELECT * FROM sensor_assignments ORDER BY sid").all() as Array<{ sid: number; orphaned_at: number | null; assigned_at: number }>;

test("assign to a synced bed, a site object and a whole garden; the list and PATCH answers carry it", async () => {
  const { url, clock, id } = await start();
  assert.equal((await sync(url, [garden(["b1"], ["so-gh"])])).status, 200);

  const res = await json(`${url}/api/sensors/${id[E]}/assignment`, "PUT", { gardenId: "g1", bedId: "b1", dryBelowPct: 35 });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { gardenId: "g1", bedId: "b1", assignedAt: clock.now().toISOString(), dryBelowPct: 35 });
  assert.deepEqual(await assignmentOf(url, id[E]), { gardenId: "g1", bedId: "b1", assignedAt: clock.now().toISOString(), dryBelowPct: 35 });

  assert.deepEqual(await (await json(`${url}/api/sensors/${id[T]}/assignment`, "PUT", { gardenId: "g1", siteObjectId: "so-gh" })).json(),
    { gardenId: "g1", siteObjectId: "so-gh", assignedAt: clock.now().toISOString() });
  const renamed = (await (await json(`${url}/api/sensors/${id[T]}`, "PATCH", { name: "Glashaus" })).json()) as Dto;
  assert.equal(renamed.assignment?.siteObjectId, "so-gh", "PATCH answers with the assignment");

  // Re-assigning replaces the one row and restarts assigned_at; no history.
  clock.advance(3600);
  const whole = (await (await json(`${url}/api/sensors/${id[T]}/assignment`, "PUT", { gardenId: "g1" })).json()) as Dto["assignment"];
  assert.deepEqual(whole, { gardenId: "g1", assignedAt: clock.now().toISOString() });
  assert.equal(rows().length, 2);
});

test("the same place again keeps assigned_at and only changes the dry threshold (PR 3 threshold field)", async () => {
  const { url, clock, id } = await start();
  await sync(url, [garden(["b1"])]);
  const first = (await (await json(`${url}/api/sensors/${id[E]}/assignment`, "PUT", { gardenId: "g1", bedId: "b1" })).json()) as Dto["assignment"];
  clock.advance(7200);
  const set = (await (await json(`${url}/api/sensors/${id[E]}/assignment`, "PUT", { gardenId: "g1", bedId: "b1", dryBelowPct: 42 })).json()) as Dto["assignment"];
  assert.deepEqual(set, { gardenId: "g1", bedId: "b1", assignedAt: first!.assignedAt, dryBelowPct: 42 });
  // Without dryBelowPct the override is cleared (the crops decide again), still the same start.
  const cleared = (await (await json(`${url}/api/sensors/${id[E]}/assignment`, "PUT", { gardenId: "g1", bedId: "b1" })).json()) as Dto["assignment"];
  assert.deepEqual(cleared, { gardenId: "g1", bedId: "b1", assignedAt: first!.assignedAt });
  // An orphan mark stays until a sync decides (the same place, not a new one).
  const orphan = (await (await json(`${url}/api/sensors/${id[E]}/assignment`, "PUT", { gardenId: "g1", bedId: "fresh" })).json()) as Dto["assignment"];
  assert.equal(orphan?.orphaned, true);
  clock.advance(60);
  const again = (await (await json(`${url}/api/sensors/${id[E]}/assignment`, "PUT", { gardenId: "g1", bedId: "fresh", dryBelowPct: 30 })).json()) as Dto["assignment"];
  assert.deepEqual(again, { gardenId: "g1", bedId: "fresh", assignedAt: orphan!.assignedAt, dryBelowPct: 30, orphaned: true });
});

test("a fresh bed: stored as an orphan, cleared by the next sync with the bed, kept by syncs without it, gone 30 days later", async () => {
  const { url, clock, id } = await start();
  await sync(url, [garden(["b1"])]);
  const res = await json(`${url}/api/sensors/${id[E]}/assignment`, "PUT", { gardenId: "g1", bedId: "fresh" });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { orphaned?: boolean }).orphaned, true);
  const orphanedAt = rows()[0].orphaned_at;
  assert.equal(orphanedAt, clock.s());

  // A sync without the bed keeps the assignment and its first orphan time.
  clock.advance(60);
  await sync(url, [garden(["b1"])]);
  assert.equal(rows()[0].orphaned_at, orphanedAt);
  assert.equal((await assignmentOf(url, id[E]))?.orphaned, true);

  // The debounced push brings the bed: cleared.
  clock.advance(2);
  await sync(url, [garden(["b1", "fresh"])]);
  assert.equal(rows()[0].orphaned_at, null);
  assert.equal((await assignmentOf(url, id[E]))?.orphaned, undefined);

  // The bed is deleted: an orphan again from now; kept through day 30, gone after it.
  await sync(url, [garden(["b1"])]);
  const again = rows()[0].orphaned_at!;
  assert.equal(again, clock.s());
  clock.advance(ORPHAN_DAYS * 86_400);
  await sync(url, [garden(["b1"])]);
  assert.equal(rows().length, 1, "exactly 30 days: kept");
  clock.advance(1);
  await sync(url, [garden(["b1"])]);
  assert.equal(rows().length, 0, "older than 30 days: deleted");
  assert.equal(await assignmentOf(url, id[E]), undefined);
});

test("unknown garden and site object are orphans too; an undone deletion clears the mark", async () => {
  const { url, id } = await start();
  const a = (await (await json(`${url}/api/sensors/${id[E]}/assignment`, "PUT", { gardenId: "g-new" })).json()) as { orphaned?: boolean };
  assert.equal(a.orphaned, true, "no snapshot at all yet");
  const b = (await (await json(`${url}/api/sensors/${id[T]}/assignment`, "PUT", { gardenId: "g1", siteObjectId: "so-new" })).json()) as { orphaned?: boolean };
  assert.equal(b.orphaned, true);
  await sync(url, [{ ...garden([], ["so-new"]) }, { id: "g-new", name: "New", beds: [] }]);
  assert.deepEqual(rows().map((r) => r.orphaned_at), [null, null]);
  // A bed id that only exists as a site object id is not a bed (and vice versa).
  await json(`${url}/api/sensors/${id[E]}/assignment`, "PUT", { gardenId: "g1", bedId: "so-new" });
  assert.equal((await assignmentOf(url, id[E]))?.orphaned, true);
});

test("two gardens, one deleted: only the assignments in that garden become orphans", async () => {
  const { url, clock, id } = await start();
  const g2 = { ...garden(["b1"], ["so-gh"]), id: "g2", name: "Allotment" };
  assert.equal((await sync(url, [garden(["b1"]), g2])).status, 200);
  // Same bed id in both gardens: the garden decides.
  assert.equal((await json(`${url}/api/sensors/${id[E]}/assignment`, "PUT", { gardenId: "g1", bedId: "b1" })).status, 200);
  assert.equal((await json(`${url}/api/sensors/${id[T]}/assignment`, "PUT", { gardenId: "g2", bedId: "b1" })).status, 200);
  assert.ok(rows().every((r) => r.orphaned_at === null));

  clock.advance(60);
  assert.equal((await sync(url, [garden(["b1"])])).status, 200);
  assert.equal((await assignmentOf(url, id[E]))?.orphaned, undefined, "the kept garden's assignment stays");
  assert.equal((await assignmentOf(url, id[T]))?.orphaned, true, "the deleted garden's assignment is an orphan");
  assert.deepEqual(rows().map((r) => r.orphaned_at), [null, clock.s()]);
});

test("PUT validation: one target, id form, dry threshold range and kind, accepted sensors only", async () => {
  const { url, id } = await start();
  const put = (sid: string, body: unknown) => json(`${url}/api/sensors/${sid}/assignment`, "PUT", body);
  await expectError(await put("nope", { gardenId: "g1" }), 400, "invalid");
  await expectError(await put(id[E], {}), 400, "invalid");
  await expectError(await put(id[E], { bedId: "b1" }), 400, "invalid");
  await expectError(await put(id[E], { gardenId: "g1", bedId: "b1", siteObjectId: "so-1" }), 400, "invalid");
  await expectError(await put(id[E], { gardenId: "g 1" }), 400, "invalid");
  await expectError(await put(id[E], { gardenId: "g1", bedId: "x".repeat(65) }), 400, "invalid");
  await expectError(await put(id[E], { gardenId: "g1", bedId: "" }), 400, "invalid");
  await expectError(await put(id[E], { gardenId: "g1", extra: true }), 400, "invalid");
  await expectError(await put(id[E], { gardenId: "g1", dryBelowPct: 0 }), 400, "invalid");
  await expectError(await put(id[E], { gardenId: "g1", dryBelowPct: 100 }), 400, "invalid");
  await expectError(await put(id[E], { gardenId: "g1", dryBelowPct: "35" }), 400, "invalid");
  await expectError(await put(id[T], { gardenId: "g1", dryBelowPct: 35 }), 400, "invalid");
  await expectError(await put("ha-0123456789abcdef", { gardenId: "g1" }), 404, "not_found");
  await expectError(await put(id[P], { gardenId: "g1" }), 409, "not_accepted");
  await json(`${url}/api/sensors/${id[T]}`, "PATCH", { status: "ignored" });
  await expectError(await put(id[T], { gardenId: "g1" }), 409, "not_accepted");
  assert.equal((await put(id[E], { gardenId: "g1", bedId: "x".repeat(64), dryBelowPct: 1 })).status, 200);
  assert.equal(rows().length, 1);
});

test("an ignored sensor keeps its assignment (ignore is reversible); DELETE removes it, twice is fine", async () => {
  const { url, id } = await start();
  await json(`${url}/api/sensors/${id[E]}/assignment`, "PUT", { gardenId: "g1", bedId: "b1" });
  await json(`${url}/api/sensors/${id[E]}`, "PATCH", { status: "ignored" });
  assert.equal((await assignmentOf(url, id[E]))?.bedId, "b1");

  const del = await fetch(`${url}/api/sensors/${id[E]}/assignment`, { method: "DELETE" });
  assert.equal(del.status, 204);
  assert.equal(await assignmentOf(url, id[E]), undefined);
  assert.equal((await fetch(`${url}/api/sensors/${id[E]}/assignment`, { method: "DELETE" })).status, 204);
  await expectError(await fetch(`${url}/api/sensors/ha-0123456789abcdef/assignment`, { method: "DELETE" }), 404, "not_found");
  await expectError(await fetch(`${url}/api/sensors/nope/assignment`, { method: "DELETE" }), 400, "invalid");
});

test("assignment routes are behind GARDENER_TOKEN and absent without a sensor source; sync runs the orphan rule either way", async () => {
  const { url, id } = await start({ token: "s3cret" });
  assert.equal((await json(`${url}/api/sensors/${id[E]}/assignment`, "PUT", { gardenId: "g1" })).status, 401);
  assert.equal((await fetch(`${url}/api/sensors/${id[E]}/assignment`, { method: "DELETE" })).status, 401);
  assert.equal((await json(`${url}/api/sensors/${id[E]}/assignment`, "PUT", { gardenId: "g1" }, { Authorization: "Bearer s3cret" })).status, 200);
  await service!.stop();
  service = null;
  await server!.close();

  server = await startServer({});
  assert.equal((await json(`${server.url}/api/sensors/${id[E]}/assignment`, "PUT", { gardenId: "g1" })).status, 404);
  assert.equal((await sync(server.url, [garden(["b1"])])).status, 200);
});

test("schema steps 2 and 3: a step-1 database gets sensor_assignments and irrigation_runs, keeps its sensors, and a second open changes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "gardener-schema-"));
  try {
    const path = join(dir, "step1.db");
    // A database as PR 1 left it: step 1 tables, user_version 1, one sensor.
    const old = new Database(path);
    old.exec(`
      CREATE TABLE sensors (sid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, source TEXT NOT NULL, source_key TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'pending', kind TEXT, medium TEXT, value_mode TEXT NOT NULL DEFAULT 'gauge', name TEXT NOT NULL,
        device_name TEXT, device_key TEXT, config TEXT NOT NULL, overrides TEXT, battery_sid INTEGER, reports_unchanged INTEGER NOT NULL,
        expected_interval_s INTEGER, last_value REAL, last_ts INTEGER, last_seen INTEGER, available INTEGER, counter_base REAL, problem TEXT,
        discovered_at INTEGER NOT NULL, accepted_at INTEGER, removed_at INTEGER, ignored_at INTEGER);
      INSERT INTO sensors (id, source, source_key, status, kind, name, config, reports_unchanged, discovered_at)
        VALUES ('ha-0123456789abcdef', 'ha', 'sensor.x', 'accepted', 'soil_moisture', 'X', '{"unit":"%"}', 0, 1);
      PRAGMA user_version = 1;
    `);
    old.close();

    const db = openDb(path);
    assert.equal(SCHEMA_VERSION, 3);
    assert.equal(db.pragma("user_version", { simple: true }), 3);
    const cols = (db.prepare("PRAGMA table_info(sensor_assignments)").all() as Array<{ name: string }>).map((c) => c.name);
    assert.deepEqual(cols, ["sid", "garden_id", "bed_id", "site_object_id", "assigned_at", "dry_below_pct", "orphaned_at"]);
    const runCols = (db.prepare("PRAGMA table_info(irrigation_runs)").all() as Array<{ name: string }>).map((c) => c.name);
    assert.deepEqual(runCols, ["sid", "started", "ended", "liters", "outcome"]);
    assert.equal((db.prepare("SELECT count(*) AS n FROM sensors").get() as { n: number }).n, 1);
    db.prepare("INSERT INTO sensor_assignments (sid, garden_id, assigned_at) VALUES (1, 'g1', 5)").run();
    db.close();

    const again = openDb(path);
    assert.equal(again.pragma("user_version", { simple: true }), 3);
    assert.equal((again.prepare("SELECT count(*) AS n FROM sensor_assignments").get() as { n: number }).n, 1);
    again.close();

    // A database from before PR 1 (no user_version) gets both steps.
    const legacy = openDb(join(dir, "legacy.db"));
    assert.equal(legacy.pragma("user_version", { simple: true }), 3);
    legacy.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
