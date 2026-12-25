import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { startServer, type TestServer } from "./server.js";
import { heavySnapshot } from "./heavySnapshot.js";
import { BODY_LIMITS } from "../limits.js";

/** JSON body caps per route group (limits.ts BODY_LIMITS, app.ts). */

let server: TestServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

async function start() {
  server = await startServer();
  return server.url;
}

const send = (url: string, path: string, body: string, method = "POST") =>
  fetch(`${url}${path}`, { method, headers: { "Content-Type": "application/json" }, body });

/** A JSON object of exactly `bytes` UTF-8 bytes. */
const jsonOfSize = (bytes: number) => {
  const shell = '{"pad":""}';
  return `{"pad":"${"a".repeat(bytes - shell.length)}"}`;
};

async function assertTooLarge(res: Response) {
  assert.equal(res.status, 413);
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  assert.deepEqual(await res.json(), { error: "Request body too large" });
}

const GROUPS = [
  { path: "/api/sync", limit: BODY_LIMITS.sync },
  { path: "/api/gardens", limit: BODY_LIMITS.gardens },
  { path: "/api/tasks", limit: BODY_LIMITS.tasks },
  { path: "/api/media/missing", limit: BODY_LIMITS.media },
  { path: "/api/sensors/purge", limit: BODY_LIMITS.sensors },
] as const;

for (const { path, limit } of GROUPS) {
  test(`${path}: one byte over ${limit} is 413 JSON, at the limit the body reaches the route`, async () => {
    const url = await start();
    await assertTooLarge(await send(url, path, jsonOfSize(limit + 1)));
    // At the limit the parser accepts it: whatever the route answers (400 schema, 404 no sensor source), it is not 413.
    const res = await send(url, path, jsonOfSize(limit));
    assert.notEqual(res.status, 413);
    assert.ok(res.status < 500, `${path} answered ${res.status}`);
  });
}

test("the small groups are far below the snapshot cap", () => {
  for (const key of ["tasks", "media", "sensors"] as const) assert.ok(BODY_LIMITS[key] <= 32 * 1024, key);
  assert.ok(BODY_LIMITS.gardens < BODY_LIMITS.sync);
});

test("a heavy user's snapshot at the localStorage budget syncs and reads back", async () => {
  const url = await start();
  const snapshot = heavySnapshot();
  const body = JSON.stringify(snapshot);
  const bytes = Buffer.byteLength(body);
  // The fixture stays representative: about the ~5 Mi characters of localStorage, under the cap with headroom.
  assert.ok(body.length > 4.5 * 1024 * 1024 && body.length < 5 * 1024 * 1024, `fixture is ${body.length} characters`);
  assert.ok(bytes < BODY_LIMITS.sync * 0.9, `fixture is ${bytes} bytes`);

  const res = await send(url, "/api/sync", body);
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { synced: boolean }).synced, true);

  const back = (await (await fetch(`${url}/api/sync`)).json()) as { gardens: unknown[]; journalEntries: unknown[] };
  assert.equal(back.gardens.length, snapshot.gardens.length);
  assert.equal(back.journalEntries.length, snapshot.journalEntries.length);
});

test("the largest legitimate single bodies pass: a heavy garden, a full task, 100 media ids, 200 sensor ids", async () => {
  const url = await start();
  const garden = heavySnapshot().gardens[0];
  assert.equal((await send(url, "/api/gardens", JSON.stringify(garden))).status, 201);

  const task = {
    id: "t".repeat(200), gardenId: garden.id, type: "water", title: "ü".repeat(500),
    description: "€".repeat(5000), dueDate: "2027-05-01T08:00:00.000Z", generatedKey: "k".repeat(200), plantingId: "p".repeat(128),
  };
  assert.equal((await send(url, "/api/tasks", JSON.stringify(task))).status, 201);

  const mediaIds = Array.from({ length: 100 }, (_, i) => `site-${String(i).padStart(32, "a")}-t`);
  assert.equal((await send(url, "/api/media/missing", JSON.stringify({ ids: mediaIds }))).status, 200);

  // Without a sensor source the purge route does not exist (404), but the parser let the body through.
  const sensorIds = Array.from({ length: 200 }, (_, i) => `ha-${i.toString(16).padStart(16, "0")}`);
  assert.equal((await send(url, "/api/sensors/purge", JSON.stringify({ ids: sensorIds }))).status, 404);
});

test("a JSON body sent to the media upload route is capped like the other media JSON, not buffered to 6 MiB", async () => {
  const url = await start();
  await assertTooLarge(await send(url, "/api/media/site-abcdefgh12", jsonOfSize(BODY_LIMITS.media + 1), "PUT"));
});

test("unauthenticated requests are refused before their body is parsed", async () => {
  server = await startServer({ token: "secret" });
  const res = await send(server.url, "/api/sync", jsonOfSize(BODY_LIMITS.sync + 1));
  assert.equal(res.status, 401);
});
