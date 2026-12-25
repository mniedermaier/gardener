import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { fakeClock, startServer, type TestServer } from "./server.js";
import { heic, html, jpeg, png, svg, webp } from "./images.js";
import { getDb } from "../db.js";
import { MEDIA_LIMITS } from "../media.js";
import { parseTrustProxy } from "../app.js";

/** Media sync routes (docs/design/property-map.md §15.3, §18 "PR 6"). */

const ID = "site-abcdefgh12";
const THUMB = `${ID}-t`;

let server: TestServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

async function start(opts: Parameters<typeof startServer>[0] = {}) {
  server = await startServer(opts);
  return server.url;
}

const put = (url: string, id: string, body: Buffer, type = "image/jpeg", headers: Record<string, string> = {}) =>
  fetch(`${url}/api/media/${id}`, { method: "PUT", headers: { "Content-Type": type, ...headers }, body: new Uint8Array(body) });

const bytesOf = async (res: Response) => Buffer.from(await res.arrayBuffer());

const sync = (url: string, gardens: unknown[]) =>
  fetch(`${url}/api/sync`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ gardens, tasks: [] }) });

const gardenWithImage = (ref: string) => ({ id: "g1", name: "Garten", beds: [], site: { version: 1, objects: [], image: { ref } } });

const rowIds = () => (getDb().prepare("SELECT id FROM media ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id);

test("PUT then GET returns the same bytes with the stored type and immutable caching; HEAD answers 200", async () => {
  const url = await start();
  const image = jpeg(1200, 800, 4096, 7);
  const res = await put(url, ID, image);
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { id: ID, stored: true });

  const got = await fetch(`${url}/api/media/${ID}`);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get("content-type"), "image/jpeg");
  assert.equal(got.headers.get("cache-control"), "private, max-age=31536000, immutable");
  assert.equal(got.headers.get("x-content-type-options"), "nosniff");
  assert.match(got.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.deepEqual(await bytesOf(got), image);

  assert.equal((await fetch(`${url}/api/media/${ID}`, { method: "HEAD" })).status, 200);
  assert.equal((await fetch(`${url}/api/media/site-zzzzzzzz99`, { method: "HEAD" })).status, 404);
  assert.equal((await fetch(`${url}/api/media/site-zzzzzzzz99`)).status, 404);
});

test("PNG and WebP are stored with their own type, and a thumbnail is a separate id", async () => {
  const url = await start();
  assert.equal((await put(url, ID, png(3072, 2000, 512), "image/png")).status, 201);
  assert.equal((await put(url, THUMB, webp(768, 500, 256), "image/webp")).status, 201);
  assert.equal((await fetch(`${url}/api/media/${ID}`)).headers.get("content-type"), "image/png");
  assert.equal((await fetch(`${url}/api/media/${THUMB}`)).headers.get("content-type"), "image/webp");
});

test("first write wins: a second PUT with different bytes returns 200 and GET still returns the first bytes", async () => {
  const url = await start();
  const first = jpeg(1000, 1000, 2048, 1);
  const second = jpeg(1000, 1000, 2048, 2);
  assert.equal((await put(url, ID, first)).status, 201);
  const again = await put(url, ID, second);
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { id: ID, stored: false });
  // Even a different type cannot replace it.
  assert.equal((await put(url, ID, png(10, 10), "image/png")).status, 200);
  const got = await fetch(`${url}/api/media/${ID}`);
  assert.equal(got.headers.get("content-type"), "image/jpeg");
  assert.deepEqual(await bytesOf(got), first);
});

test("415 for SVG, HTML, HEIC, a type outside the list and a Content-Type that does not match the bytes", async () => {
  const url = await start();
  for (const [body, type] of [
    [svg, "image/svg+xml"],
    [svg, "image/jpeg"], // SVG claiming to be a JPEG: the bytes decide
    [html, "text/html"],
    [html, "image/png"],
    [heic, "image/heic"],
    [heic, "image/jpeg"],
    [jpeg(10, 10), "application/octet-stream"],
    [jpeg(10, 10), "image/png"], // a JPEG declared as PNG
    [png(10, 10), "image/webp"],
    [Buffer.from(JSON.stringify({ a: 1 })), "application/json"],
  ] as const) {
    const res = await put(url, ID, body, type);
    assert.equal(res.status, 415, `${type} ${body.subarray(0, 8).toString("hex")}`);
  }
  assert.deepEqual(rowIds(), []);
});

test("a Content-Type with parameters or another case is accepted when the media type matches", async () => {
  const url = await start();
  assert.equal((await put(url, ID, jpeg(10, 10), "Image/JPEG; charset=binary")).status, 201);
});

test("422 when the header is over the pixel cap (3072 px, 768 for a thumbnail) or cannot be read", async () => {
  const url = await start();
  assert.equal((await put(url, ID, jpeg(3073, 100))).status, 422);
  assert.equal((await put(url, ID, png(100, 3073), "image/png")).status, 422);
  assert.equal((await put(url, ID, webp(20_001, 10), "image/webp")).status, 422);
  assert.equal((await put(url, THUMB, jpeg(769, 500))).status, 422);
  // A JPEG without a frame header, a PNG without IHDR, a 0 px side.
  assert.equal((await put(url, ID, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).status, 422);
  assert.equal((await put(url, ID, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), "image/png")).status, 422);
  assert.equal((await put(url, ID, jpeg(0, 10))).status, 422);
  assert.deepEqual(rowIds(), []);
  // At the cap it is fine.
  assert.equal((await put(url, ID, jpeg(3072, 3072))).status, 201);
  assert.equal((await put(url, THUMB, jpeg(768, 768))).status, 201);
});

test("413 over 6 MiB (512 KiB for a thumbnail)", async () => {
  const url = await start();
  const res = await put(url, ID, jpeg(100, 100, MEDIA_LIMITS.bytes + 1));
  assert.equal(res.status, 413);
  assert.equal((await res.json()).error, "Request body too large");
  assert.equal((await put(url, THUMB, jpeg(100, 100, MEDIA_LIMITS.thumbBytes + 1))).status, 413);
  assert.deepEqual(rowIds(), []);
  assert.equal((await put(url, ID, jpeg(100, 100, MEDIA_LIMITS.bytes))).status, 201);
});

test("507 once the total cap is reached; an existing id still answers 200", async () => {
  const url = await start({ mediaTotalBytes: 5000 });
  assert.equal((await put(url, ID, jpeg(10, 10, 3000))).status, 201);
  assert.equal((await put(url, "site-bbbbbbbb22", jpeg(10, 10, 3000))).status, 507);
  assert.equal((await put(url, ID, jpeg(10, 10, 3000))).status, 200);
  assert.deepEqual(rowIds(), [ID]);
});

test("ids must match the site-image pattern: 400, nothing read, no path traversal", async () => {
  const url = await start();
  for (const bad of [
    "site-short",
    "site-ABCDEFGH12",
    "photo:site-abcdefgh12",
    "abcdefgh12",
    "site-abcdefgh12-x",
    `site-${"a".repeat(33)}`,
    "..%2F..%2Fetc%2Fpasswd",
    "site-abcdefgh12%2F..",
    "site-abcdefgh12%00",
    "lzx3k-1", // a journal photo key
  ]) {
    assert.equal((await put(url, bad, jpeg(10, 10))).status, 400, bad);
    assert.equal((await fetch(`${url}/api/media/${bad}`)).status, 400, bad);
    assert.equal((await fetch(`${url}/api/media/${bad}`, { method: "HEAD" })).status, 400, bad);
  }
  assert.deepEqual(rowIds(), []);
});

test("POST /api/media/missing returns the ids the server lacks, in one request", async () => {
  const url = await start();
  await put(url, ID, jpeg(10, 10));
  const res = await fetch(`${url}/api/media/missing`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids: [ID, THUMB, "site-cccccccc33", ID] }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { missing: [THUMB, "site-cccccccc33"] });
});

test("POST /api/media/missing rejects more than 100 ids, malformed ids and unknown fields", async () => {
  const url = await start();
  const post = (body: unknown) =>
    fetch(`${url}/api/media/missing`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const ids = Array.from({ length: 101 }, (_, i) => `site-${String(i).padStart(8, "0")}`);
  assert.equal((await post({ ids })).status, 400);
  assert.equal((await post({ ids: ids.slice(0, 100) })).status, 200);
  assert.equal((await post({ ids: ["../etc"] })).status, 400);
  assert.equal((await post({ ids: "site-abcdefgh12" })).status, 400);
  assert.equal((await post({ ids: [], extra: 1 })).status, 400);
  assert.equal((await post([])).status, 400);
  // Malformed JSON is the client's error (400), not an internal one.
  const broken = await fetch(`${url}/api/media/missing`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
  assert.equal(broken.status, 400);
  assert.deepEqual(await broken.json(), { error: "Malformed request" });
});

test("with GARDENER_TOKEN every media route needs the token", async () => {
  const url = await start({ token: "secret" });
  const auth = { Authorization: "Bearer secret" };
  assert.equal((await put(url, ID, jpeg(10, 10))).status, 401);
  assert.equal((await fetch(`${url}/api/media/${ID}`)).status, 401);
  assert.equal((await fetch(`${url}/api/media/${ID}`, { method: "HEAD" })).status, 401);
  assert.equal(
    (await fetch(`${url}/api/media/missing`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"ids":[]}' })).status,
    401,
  );
  assert.deepEqual(rowIds(), []);
  assert.equal((await put(url, ID, jpeg(10, 10), "image/jpeg", auth)).status, 201);
  assert.equal((await fetch(`${url}/api/media/${ID}`, { headers: auth })).status, 200);
});

test("uploads have their own rate limit and answer 429 past it", async () => {
  const url = await start();
  let limited = 0;
  for (let i = 0; i < 31; i++) {
    const res = await put(url, `site-${String(i).padStart(8, "0")}`, jpeg(10, 10));
    if (res.status === 429) limited++;
  }
  assert.equal(limited, 1);
});

test("GC: a snapshot without the ref marks nothing; the row survives 30 days, then is deleted", async () => {
  const clock = fakeClock();
  const url = await start({ now: clock.now });
  await put(url, ID, jpeg(10, 10));
  // A snapshot that does not name the image (another garden, an older build without site).
  assert.equal((await sync(url, [{ id: "g2", name: "Other", beds: [] }])).status, 200);
  const stamp = () => (getDb().prepare("SELECT last_referenced_at AS t FROM media WHERE id = ?").get(ID) as { t: string } | undefined)?.t;
  assert.equal(stamp(), "2027-03-01T08:00:00.000Z");

  clock.advanceDays(29);
  await sync(url, []);
  assert.deepEqual(rowIds(), [ID], "kept within 30 days (created_at counts as a reference)");

  clock.advanceDays(1.5); // 30.5 days unreferenced, and the GC ran more than a day ago
  await sync(url, []);
  assert.deepEqual(rowIds(), []);
});

test("GC: a referenced row is stamped on every sync and outlives 30 days; the thumbnail lives with its image", async () => {
  const clock = fakeClock();
  const url = await start({ now: clock.now });
  await put(url, ID, jpeg(10, 10));
  await put(url, THUMB, jpeg(10, 10));
  await put(url, "site-dddddddd44", jpeg(10, 10)); // never referenced
  for (let day = 0; day < 40; day += 5) {
    clock.advanceDays(5);
    await sync(url, [gardenWithImage(`photo:${ID}`)]);
  }
  assert.deepEqual(rowIds(), [ID, THUMB]);
  const t = getDb().prepare("SELECT last_referenced_at AS t FROM media WHERE id = ?").get(THUMB) as { t: string };
  assert.equal(t.t, clock.now().toISOString());
});

test("GC runs at most once per day", async () => {
  const clock = fakeClock();
  const url = await start({ now: clock.now });
  await sync(url, []); // GC ran now (nothing to delete)
  await put(url, ID, jpeg(10, 10));
  // Backdate the row as if it had been unreferenced for 31 days.
  getDb().prepare("UPDATE media SET created_at = ?, last_referenced_at = ?").run("2027-01-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z");
  clock.advanceDays(0.5);
  await sync(url, []);
  assert.deepEqual(rowIds(), [ID], "no second GC within a day");
  clock.advanceDays(0.6);
  await sync(url, []);
  assert.deepEqual(rowIds(), []);
});

test("a ref in an unknown layout keeps its image alive; malformed sites do not fail the sync", async () => {
  const clock = fakeClock();
  const url = await start({ now: clock.now });
  await put(url, ID, jpeg(10, 10));
  await put(url, "site-eeeeeeee55", jpeg(10, 10));
  clock.advanceDays(31);
  const res = await sync(url, [
    { id: "g1", name: "A", site: { version: 2, layers: [{ media: { aerial: `photo:${ID}` } }] } },
    { id: "g2", name: "B", site: "broken" },
    { id: "g3", name: "C", site: { image: { ref: 42 } } },
    { id: "g4", name: "D", site: { image: null } },
    { id: "g5", name: "E", site: { image: { ref: "photo:../../etc" } } },
  ]);
  assert.equal(res.status, 200);
  assert.deepEqual(rowIds(), [ID]);
});

test("a thumbnail declaring more than 512 KiB is refused from its headers, before the body is read", async () => {
  const url = await start();
  const { hostname, port } = new URL(url);
  // Declare 600 KiB but send only a few bytes: answered at once, without waiting for the rest.
  const status = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(
      { hostname, port, method: "PUT", path: `/api/media/${THUMB}`, headers: { "Content-Type": "image/jpeg", "Content-Length": 600 * 1024 } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", () => {}); // the server may close the half-sent request
    req.setTimeout(2000, () => reject(new Error("no answer before the body was complete")));
    req.write(jpeg(10, 10));
  });
  assert.equal(status, 413);
  assert.deepEqual(rowIds(), []);
});

test("no X-Powered-By header", async () => {
  const url = await start();
  const res = await fetch(`${url}/api/health`);
  assert.equal(res.headers.get("x-powered-by"), null);
});

/** Spends the shared limiter's 100 requests per minute as one forwarded client; returns the status of the 101st. */
async function exhaust(url: string, forwardedFor: string) {
  for (let i = 0; i < 100; i++) {
    const res = await fetch(`${url}/api/health`, { headers: { "X-Forwarded-For": forwardedFor } });
    assert.equal(res.status, 200);
  }
  return (await fetch(`${url}/api/health`, { headers: { "X-Forwarded-For": forwardedFor } })).status;
}

test("behind a trusted proxy (loopback, the default) each forwarded client has its own rate-limit budget", async () => {
  const url = await start();
  assert.equal(await exhaust(url, "203.0.113.1"), 429);
  assert.equal((await fetch(`${url}/api/health`, { headers: { "X-Forwarded-For": "203.0.113.2" } })).status, 200);
  // A client cannot pick a fresh key by prepending addresses: the proxy-appended (rightmost) one counts.
  assert.equal((await fetch(`${url}/api/health`, { headers: { "X-Forwarded-For": "198.51.100.7, 203.0.113.1" } })).status, 429);
});

test("an untrusted peer cannot spoof X-Forwarded-For: its forwarded addresses are ignored", async () => {
  // Only 10.9.9.9 is trusted, so this loopback peer counts as an ordinary client.
  const url = await start({ trustProxy: "10.9.9.9" });
  assert.equal(await exhaust(url, "203.0.113.1"), 429);
  assert.equal((await fetch(`${url}/api/health`, { headers: { "X-Forwarded-For": "203.0.113.2" } })).status, 429);
});

test("TRUST_PROXY parsing", () => {
  assert.equal(parseTrustProxy(undefined), "loopback");
  assert.equal(parseTrustProxy("  "), "loopback");
  assert.throws(() => parseTrustProxy("true"), /TRUST_PROXY=true is not allowed/);
  assert.throws(() => parseTrustProxy("TRUE"), /TRUST_PROXY=true is not allowed/);
  assert.equal(parseTrustProxy("False"), false);
  assert.throws(() => parseTrustProxy("loopbak"), /^Error: TRUST_PROXY: "loopbak" is not valid/);
  assert.throws(() => parseTrustProxy("10.0.0.0/33"), /TRUST_PROXY: "10.0.0.0\/33" is not valid/);
  assert.equal(parseTrustProxy("false"), false);
  assert.equal(parseTrustProxy("2"), 2);
  assert.equal(parseTrustProxy("10.0.0.0/8, loopback"), "10.0.0.0/8, loopback");
});
