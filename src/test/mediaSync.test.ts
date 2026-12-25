// @vitest-environment node
// jsdom Blobs do not survive structuredClone (fake-indexeddb stores them as {}); Node Blobs do.
import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  fetchMissingMedia, noteServerSavedAt, readUploadCache, resetMediaSync, scheduleMediaAfterPull, scheduleMediaAfterPush,
  uploadMissingMedia, UPLOAD_CACHE_TTL_MS,
} from "@/lib/mediaSync";
import { deleteSiteImageKeys, getPhoto, putPhotoWithId } from "@/lib/photoStore";
import { onSiteImageStored, resetSiteMedia } from "@/lib/siteMedia";
import { applySnapshot } from "@/hooks/useBackendSync";
import { useStore } from "@/store";
import { clearSyncToken, setSyncToken } from "@/lib/syncToken";
import { getBackendAuthState, resetBackendAuth } from "@/lib/backendFetch";
import type { Garden } from "@/types/garden";

/** Media sync with the backend (docs/design/property-map.md §15.3, §18 "PR 6"). */

const FIX = path.join(__dirname, "fixtures", "images");
const JPEG = new Uint8Array(readFileSync(path.join(FIX, "plain.jpg")));
const PNG = new Uint8Array(readFileSync(path.join(FIX, "tiny.png")));
const SVG = new Uint8Array(readFileSync(path.join(FIX, "image.svg")));

const URL_A = "http://backend-a";
const URL_B = "http://backend-b";
const DAY = 86_400_000;
const T0 = Date.parse("2027-04-01T10:00:00.000Z");

let refCounter = 0;
/** A fresh site-image ref per call, so the shared fake-indexeddb never carries state between tests. */
const newRef = () => `photo:site-${(++refCounter).toString(36).padStart(8, "0")}${Math.random().toString(36).slice(2, 8)}`;
const keyOf = (ref: string) => ref.slice("photo:".length);

/** A garden whose map has an aerial image under `ref` (a full SiteImage, so normalising keeps it). */
const garden = (id: string, ref: string | null): Garden =>
  ({
    id, name: id, beds: [], createdAt: "2027-01-01T00:00:00.000Z", updatedAt: "2027-01-01T00:00:00.000Z",
    site: ref
      ? {
        version: 1, objects: [], updatedAt: "2027-01-01T00:00:00.000Z",
        image: { ref, sourceHash: "abcdefgh12345", processing: 1, mime: "image/jpeg", bytes: JPEG.length, widthPx: 64, heightPx: 48, cmPerPx: 2, x: 0, y: 0, rotationDeg: 0, opacity: 0.85 },
        imageUpdatedAt: "2027-01-01T00:00:00.000Z",
      }
      : undefined,
  }) as unknown as Garden;

interface Call { method: string; path: string; body?: unknown }

/** An in-memory backend: the media routes, first write wins, optional 429s. */
function fakeServer() {
  const media = new Map<string, { bytes: Uint8Array; mime: string }>();
  const calls: Call[] = [];
  /** GETs of these ids answer with this status. */
  const failGet = new Map<string, number>();
  let throttle = 0; // the next n requests answer 429
  let retryAfter: string | null = "1";
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname, body });
    if (throttle > 0) {
      throttle--;
      return new Response("{}", { status: 429, headers: retryAfter ? { "Retry-After": retryAfter } : {} });
    }
    if (url.pathname === "/api/media/missing" && method === "POST") {
      return json(200, { missing: (body.ids as string[]).filter((id) => !media.has(id)) });
    }
    const id = decodeURIComponent(url.pathname.replace("/api/media/", ""));
    if (method === "PUT") {
      if (media.has(id)) return json(200, { id, stored: false });
      media.set(id, { bytes: new Uint8Array(init.body as Uint8Array), mime: new Headers(init.headers).get("content-type")! });
      return json(201, { id, stored: true });
    }
    if (method === "GET" && failGet.has(id)) return json(failGet.get(id)!, { error: "fail" });
    if (method === "GET") {
      const row = media.get(id);
      return row ? new Response(row.bytes as BodyInit, { status: 200, headers: { "Content-Type": row.mime } }) : json(404, { error: "Not found" });
    }
    return json(404, {});
  });
  return {
    media, calls, failGet, fetch: fetchFn as unknown as typeof fetch,
    throttle: (n: number, after: string | null = "1") => { throttle = n; retryAfter = after; },
    count: (method: string, p?: string) => calls.filter((c) => c.method === method && (!p || c.path === p)).length,
    reset: () => { calls.length = 0; },
  };
}

const sleeps: number[] = [];
const opts = (server: ReturnType<typeof fakeServer>, now = () => T0) => ({
  fetch: server.fetch,
  now,
  sleep: async (ms: number) => { sleeps.push(ms); },
});

/** Stores an image (and, optionally, a thumbnail) on this device. */
async function onDevice(ref: string, withThumb = true) {
  await putPhotoWithId(ref, new Blob([JPEG as BlobPart], { type: "image/jpeg" }));
  if (withThumb) await putPhotoWithId(`${ref}-t`, new Blob([PNG as BlobPart], { type: "image/png" }));
}

const bytesOf = async (blob: Blob | null) => (blob ? new Uint8Array(await blob.arrayBuffer()) : null);

beforeEach(async () => {
  await resetMediaSync();
  resetSiteMedia();
  sleeps.length = 0;
});

describe("upload after a push", () => {
  it("N referenced images cost one POST /api/media/missing, not N HEADs, then one PUT per missing id", async () => {
    const server = fakeServer();
    const refs = [newRef(), newRef(), newRef(), newRef(), newRef()];
    for (const ref of refs) await onDevice(ref);
    server.media.set(keyOf(refs[0]), { bytes: JPEG, mime: "image/jpeg" }); // already there
    const gardens = refs.map((ref, i) => garden(`g${i}`, ref));

    const summary = await uploadMissingMedia(URL_A, gardens, opts(server));

    expect(server.count("POST", "/api/media/missing")).toBe(1);
    expect(server.count("HEAD")).toBe(0);
    expect(server.calls[0].body).toEqual({ ids: refs.flatMap((r) => [keyOf(r), `${keyOf(r)}-t`]) });
    // 4 images + 4 thumbnails were missing; the first image's thumbnail too.
    expect(server.count("PUT")).toBe(9);
    expect(summary.uploaded).toHaveLength(9);
    expect(server.media.get(keyOf(refs[1]))).toEqual({ bytes: JPEG, mime: "image/jpeg" });
    // The type comes from the bytes (the thumbnail is a PNG here).
    expect(server.media.get(`${keyOf(refs[1])}-t`)?.mime).toBe("image/png");

    // Everything confirmed: the next push costs no request at all.
    server.reset();
    await uploadMissingMedia(URL_A, gardens, opts(server));
    expect(server.calls).toEqual([]);
  });

  it("asks in batches of 100", async () => {
    const server = fakeServer();
    const refs = Array.from({ length: 60 }, () => newRef()); // 120 ids with the thumbnails
    for (const ref of refs) await onDevice(ref);
    for (const ref of refs) server.media.set(keyOf(ref), { bytes: JPEG, mime: "image/jpeg" });
    for (const ref of refs) server.media.set(`${keyOf(ref)}-t`, { bytes: PNG, mime: "image/png" });
    await uploadMissingMedia(URL_A, refs.map((ref, i) => garden(`g${i}`, ref)), opts(server));
    const batches = server.calls.filter((c) => c.path === "/api/media/missing").map((c) => (c.body as { ids: string[] }).ids.length);
    expect(batches).toEqual([100, 20]);
    expect(server.count("PUT")).toBe(0);
  });

  it("asks only about images this device holds (it could not upload the others)", async () => {
    const server = fakeServer();
    const here = newRef();
    const elsewhere = newRef();
    await onDevice(here, false);
    await uploadMissingMedia(URL_A, [garden("a", here), garden("b", elsewhere)], opts(server));
    expect(server.calls[0].body).toEqual({ ids: [keyOf(here)] });
    // A second push asks nothing: the held image is confirmed, the others are not ours to send.
    server.reset();
    await uploadMissingMedia(URL_A, [garden("a", here), garden("b", elsewhere)], opts(server));
    expect(server.calls).toEqual([]);
  });

  it("never uploads bytes that are not a JPEG, PNG or WebP within the caps", async () => {
    const server = fakeServer();
    const ref = newRef();
    await putPhotoWithId(ref, new Blob([SVG as BlobPart], { type: "image/jpeg" }));
    await uploadMissingMedia(URL_A, [garden("g", ref)], opts(server));
    expect(server.count("PUT")).toBe(0);
    // Refused for this session: not asked again.
    server.reset();
    await uploadMissingMedia(URL_A, [garden("g", ref)], opts(server));
    expect((server.calls[0]?.body as { ids: string[] } | undefined)?.ids ?? []).not.toContain(keyOf(ref));
  });

  it("backs off on 429 (Retry-After, else exponential) and finishes", async () => {
    const server = fakeServer();
    const ref = newRef();
    await onDevice(ref, false);
    server.throttle(2, "3");
    await uploadMissingMedia(URL_A, [garden("g", ref)], opts(server));
    expect(sleeps).toEqual([3000, 3000]);
    expect(server.media.has(keyOf(ref))).toBe(true);

    sleeps.length = 0;
    const other = newRef();
    await onDevice(other, false);
    server.throttle(3, null);
    await uploadMissingMedia(URL_A, [garden("g", other)], opts(server));
    expect(sleeps).toEqual([1000, 2000, 4000]);
    expect(server.media.has(keyOf(other))).toBe(true);
  });

  it("gives up quietly when rate limited past the retries or offline, and tries again later", async () => {
    const server = fakeServer();
    const ref = newRef();
    await onDevice(ref, false);
    server.throttle(100);
    const limited = await uploadMissingMedia(URL_A, [garden("g", ref)], opts(server));
    expect(limited.stopped).toBe(true);
    expect(server.calls).toHaveLength(5); // 1 + 4 retries

    const down = vi.fn(async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch;
    const offline = await uploadMissingMedia(URL_A, [garden("g", ref)], { fetch: down, now: () => T0, sleep: async () => {} });
    expect(offline.stopped).toBe(true);

    server.throttle(0);
    server.reset();
    await uploadMissingMedia(URL_A, [garden("g", ref)], opts(server));
    expect(server.media.has(keyOf(ref))).toBe(true);
  });
});

describe("the upload cache", () => {
  it("a ref confirmed 8 days ago is asked again (TTL 7 days); one confirmed 6 days ago is not", async () => {
    const server = fakeServer();
    const ref = newRef();
    await onDevice(ref);
    await uploadMissingMedia(URL_A, [garden("g", ref)], opts(server));
    expect(server.count("PUT")).toBe(2);

    server.reset();
    await uploadMissingMedia(URL_A, [garden("g", ref)], opts(server, () => T0 + 6 * DAY));
    expect(server.calls).toEqual([]);

    await uploadMissingMedia(URL_A, [garden("g", ref)], opts(server, () => T0 + 8 * DAY));
    expect(server.count("POST", "/api/media/missing")).toBe(1);
    expect(server.count("PUT")).toBe(0); // still there: confirmed again
    expect((await readUploadCache(URL_A)).entries[keyOf(ref)]).toBe(T0 + 8 * DAY);
    expect(UPLOAD_CACHE_TTL_MS).toBe(7 * DAY);
  });

  it("a pull with savedAt null clears the cache, and the next push re-uploads every referenced image", async () => {
    const server = fakeServer();
    const refs = [newRef(), newRef()];
    for (const ref of refs) await onDevice(ref);
    const gardens = refs.map((ref, i) => garden(`g${i}`, ref));
    await noteServerSavedAt(URL_A, "2027-04-01T10:00:00.000Z");
    await uploadMissingMedia(URL_A, gardens, opts(server));
    expect(server.media.size).toBe(4);

    // The server was reset: an empty database.
    server.media.clear();
    server.reset();
    await noteServerSavedAt(URL_A, null);
    expect((await readUploadCache(URL_A)).entries).toEqual({});
    await uploadMissingMedia(URL_A, gardens, opts(server));
    expect(server.count("PUT")).toBe(4);
    expect(server.media.size).toBe(4);
  });

  it("a pull with a savedAt older than the cached one (a restored server) clears the cache; a newer one does not", async () => {
    const server = fakeServer();
    const ref = newRef();
    await onDevice(ref);
    await noteServerSavedAt(URL_A, "2027-04-01T10:00:00.000Z");
    await uploadMissingMedia(URL_A, [garden("g", ref)], opts(server));

    await noteServerSavedAt(URL_A, "2027-04-02T10:00:00.000Z");
    expect(Object.keys((await readUploadCache(URL_A)).entries)).toHaveLength(2);

    server.media.clear(); // restored from a backup without the images
    server.reset();
    await noteServerSavedAt(URL_A, "2027-03-15T10:00:00.000Z");
    expect((await readUploadCache(URL_A)).entries).toEqual({});
    await uploadMissingMedia(URL_A, [garden("g", ref)], opts(server));
    expect(server.count("PUT")).toBe(2);
  });

  it("a 404 on GET for a cached id drops that entry", async () => {
    const server = fakeServer();
    const ref = newRef();
    await onDevice(ref, false);
    await uploadMissingMedia(URL_A, [garden("g", ref)], opts(server));
    expect((await readUploadCache(URL_A)).entries[keyOf(ref)]).toBe(T0);
    // The device lost the blob (evicted storage) and so did the server.
    await deleteSiteImageKeys([keyOf(ref)]);
    server.media.delete(keyOf(ref));

    const summary = await fetchMissingMedia(URL_A, [garden("g", ref)], opts(server));
    expect(summary.fetched).toEqual([]);
    expect(server.count("GET", `/api/media/${keyOf(ref)}`)).toBe(1);
    expect((await readUploadCache(URL_A)).entries[keyOf(ref)]).toBeUndefined();
  });

  it("a missing answer that lists a cached id drops it and re-uploads", async () => {
    const server = fakeServer();
    const ref = newRef();
    await onDevice(ref, false);
    await uploadMissingMedia(URL_A, [garden("g", ref)], opts(server));
    server.media.delete(keyOf(ref));
    server.reset();
    // Past the TTL the id is asked again; the server lists it as missing.
    await uploadMissingMedia(URL_A, [garden("g", ref)], opts(server, () => T0 + 8 * DAY));
    expect(server.count("PUT", `/api/media/${keyOf(ref)}`)).toBe(1);
  });

  it("a changed backend URL forgets the ids the old server refused", async () => {
    const a = fakeServer();
    const b = fakeServer();
    const ref = newRef();
    await onDevice(ref, false);
    a.media.clear();
    // Server A refuses it (as if its checks were stricter).
    const refusing = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) =>
      (init.method === "PUT" ? new Response("{}", { status: 422 }) : a.fetch(input, init))) as unknown as typeof fetch;
    await uploadMissingMedia(URL_A, [garden("g", ref)], { ...opts(a), fetch: refusing });
    a.reset();
    await uploadMissingMedia(URL_A, [garden("g", ref)], opts(a));
    expect(a.calls).toEqual([]); // refused: not offered to A again
    await uploadMissingMedia(URL_B, [garden("g", ref)], opts(b));
    expect(b.media.has(keyOf(ref))).toBe(true);
  });

  it("a changed backend URL clears the cache", async () => {
    const a = fakeServer();
    const b = fakeServer();
    const ref = newRef();
    await onDevice(ref);
    await uploadMissingMedia(URL_A, [garden("g", ref)], opts(a));
    expect(Object.keys((await readUploadCache(URL_A)).entries)).toHaveLength(2);

    await uploadMissingMedia(URL_B, [garden("g", ref)], opts(b));
    expect(b.count("POST", "/api/media/missing")).toBe(1);
    expect(b.count("PUT")).toBe(2);
    // Back to A: its confirmations went with the switch, so A is asked again.
    a.reset();
    await uploadMissingMedia(URL_A, [garden("g", ref)], opts(a));
    expect(a.count("POST", "/api/media/missing")).toBe(1);
    expect(a.count("PUT")).toBe(0);
  });

  it("survives a reload: the cache is kept in IndexedDB, not in the store", async () => {
    const server = fakeServer();
    const ref = newRef();
    await onDevice(ref, false);
    await uploadMissingMedia(URL_A, [garden("g", ref)], opts(server));
    expect(JSON.stringify(useStore.getState())).not.toContain("uploadedMedia");
    await resetMediaSync({ keepPersisted: true }); // a reload: memory gone, IndexedDB kept
    server.reset();
    await uploadMissingMedia(URL_A, [garden("g", ref)], opts(server, () => T0 + DAY));
    expect(server.calls).toEqual([]);
    expect((await readUploadCache(URL_A)).entries[keyOf(ref)]).toBe(T0);
  });
});

describe("fetch after a pull", () => {
  it("after adopt, a missing ref is fetched and stored, with its thumbnail; useSiteImage is told", async () => {
    const server = fakeServer();
    const ref = newRef();
    server.media.set(keyOf(ref), { bytes: JPEG, mime: "image/jpeg" });
    server.media.set(`${keyOf(ref)}-t`, { bytes: PNG, mime: "image/png" });
    const stored: string[] = [];
    const off = onSiteImageStored((r) => stored.push(r));

    applySnapshot({ gardens: [garden("remote", ref)], savedAt: "2027-04-01T10:00:00.000Z" }, "adopt");
    expect(await getPhoto(ref)).toBeNull();
    const summary = await fetchMissingMedia(URL_A, useStore.getState().gardens, opts(server));
    off();

    expect(summary.fetched).toEqual([keyOf(ref), `${keyOf(ref)}-t`]);
    const blob = await getPhoto(ref);
    expect(await bytesOf(blob)).toEqual(JPEG);
    expect(blob?.type).toBe("image/jpeg");
    expect(await bytesOf(await getPhoto(`${ref}-t`))).toEqual(PNG);
    expect(stored).toEqual([ref]);
    // The server has them: confirmed, so no upload asks for them.
    server.reset();
    await uploadMissingMedia(URL_A, useStore.getState().gardens, opts(server));
    expect(server.calls).toEqual([]);
  });

  it("asks nothing for images already on this device, and no thumbnail next to a stored image", async () => {
    const server = fakeServer();
    const ref = newRef();
    await onDevice(ref, false);
    await fetchMissingMedia(URL_A, [garden("g", ref)], opts(server));
    expect(server.calls).toEqual([]);
  });

  it("never overwrites a local blob and never stores bytes that are not an image (the bytes decide, not the header)", async () => {
    const server = fakeServer();
    const ref = newRef();
    server.media.set(keyOf(ref), { bytes: SVG, mime: "image/jpeg" });
    await fetchMissingMedia(URL_A, [garden("g", ref)], opts(server));
    expect(await getPhoto(ref)).toBeNull();
    expect(server.count("GET", `/api/media/${keyOf(ref)}-t`)).toBe(0);
  });

  it("a missing thumbnail on the server still stores the image", async () => {
    const server = fakeServer();
    const ref = newRef();
    server.media.set(keyOf(ref), { bytes: JPEG, mime: "image/jpeg" });
    const summary = await fetchMissingMedia(URL_A, [garden("g", ref)], opts(server));
    expect(summary.fetched).toEqual([keyOf(ref)]);
    expect(await getPhoto(`${ref}-t`)).toBeNull();
    expect(await bytesOf(await getPhoto(ref))).toEqual(JPEG);
  });

  it("a thumbnail GET failing (5xx, 401, rate limited) still stores the image; the next image is still fetched", async () => {
    const server = fakeServer();
    const refs = [newRef(), newRef(), newRef()];
    for (const ref of refs) {
      server.media.set(keyOf(ref), { bytes: JPEG, mime: "image/jpeg" });
      server.media.set(`${keyOf(ref)}-t`, { bytes: PNG, mime: "image/png" });
    }
    server.failGet.set(`${keyOf(refs[0])}-t`, 500);
    server.failGet.set(`${keyOf(refs[1])}-t`, 401);
    server.failGet.set(`${keyOf(refs[2])}-t`, 429);
    const summary = await fetchMissingMedia(URL_A, refs.map((r, i) => garden(`g${i}`, r)), opts(server));
    expect(summary.fetched).toEqual(refs.map(keyOf));
    for (const ref of refs) {
      expect(await bytesOf(await getPhoto(ref))).toEqual(JPEG);
      expect(await getPhoto(`${ref}-t`)).toBeNull();
    }
  });

  it("offline: no throw, nothing stored", async () => {
    const ref = newRef();
    const down = vi.fn(async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch;
    const summary = await fetchMissingMedia(URL_A, [garden("g", ref)], { fetch: down, sleep: async () => {} });
    expect(summary).toEqual({ fetched: [], stopped: true });
  });
});

describe("scheduling", () => {
  it("a pull fetches, then uploads; pushes queued while one runs are coalesced into one upload", async () => {
    const server = fakeServer();
    const remote = newRef();
    const local = newRef();
    server.media.set(keyOf(remote), { bytes: JPEG, mime: "image/jpeg" });
    await onDevice(local, false);
    const gardens = [garden("r", remote), garden("l", local)];

    const pull = scheduleMediaAfterPull(URL_A, "2027-04-01T10:00:00.000Z", () => gardens, opts(server));
    const pushes = [1, 2, 3].map((n) => scheduleMediaAfterPush(URL_A, `2027-04-01T10:00:0${n}.000Z`, () => gardens, opts(server)));
    await Promise.all([pull, ...pushes]);

    expect(await bytesOf(await getPhoto(remote))).toEqual(JPEG);
    expect(server.media.has(keyOf(local))).toBe(true);
    expect(pushes[0]).toBe(pushes[2]); // one waiting push job
    expect((await readUploadCache(URL_A)).serverSavedAt).toBe("2027-04-01T10:00:03.000Z");
    expect(server.count("POST", "/api/media/missing")).toBe(1); // the push found everything confirmed
  });

  it("a failing job does not stop the queue", async () => {
    const boom = vi.fn(async () => { throw new Error("boom"); }) as unknown as typeof fetch;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ref = newRef();
    await onDevice(ref, false);
    const first = await scheduleMediaAfterPush(URL_A, null, () => { throw new Error("state"); }, { fetch: boom });
    expect(first).toBeUndefined();
    const server = fakeServer();
    await scheduleMediaAfterPush(URL_A, null, () => [garden("g", ref)], opts(server));
    expect(server.media.has(keyOf(ref))).toBe(true);
    warn.mockRestore();
  });
});

describe("sync token", () => {
  /** Wraps the fake server: records each request's Authorization header; `deny` answers 401 instead. */
  function guarded(server: ReturnType<typeof fakeServer>) {
    const seen: Array<{ method: string; path: string; auth: string | null }> = [];
    let deny = false;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      seen.push({ method: init.method ?? "GET", path: new URL(String(input)).pathname, auth: new Headers(init.headers).get("authorization") });
      if (deny) return new Response('{"error":"Unauthorized"}', { status: 401 });
      return server.fetch(input, init);
    });
    return { seen, setDeny: (v: boolean) => { deny = v; }, fetch: fetchFn as unknown as typeof fetch };
  }

  beforeEach(() => {
    clearSyncToken();
    resetBackendAuth();
  });

  it("every media request (POST missing, PUT, GET) carries the token", async () => {
    setSyncToken(URL_A, "s3cret");
    const server = fakeServer();
    const g = guarded(server);
    const up = newRef();
    await onDevice(up);
    await uploadMissingMedia(URL_A, [garden("g1", up)], { ...opts(server), fetch: g.fetch });
    const down = newRef();
    server.media.set(keyOf(down), { bytes: JPEG, mime: "image/jpeg" });
    server.media.set(`${keyOf(down)}-t`, { bytes: PNG, mime: "image/png" });
    await fetchMissingMedia(URL_A, [garden("g2", down)], { ...opts(server), fetch: g.fetch });
    expect(new Set(g.seen.map((r) => r.method))).toEqual(new Set(["POST", "PUT", "GET"]));
    expect(g.seen.every((r) => r.auth === "Bearer s3cret")).toBe(true);
    clearSyncToken();
  });

  it("without a token no Authorization header is sent", async () => {
    const server = fakeServer();
    const g = guarded(server);
    const up = newRef();
    await onDevice(up);
    await uploadMissingMedia(URL_A, [garden("g1", up)], { ...opts(server), fetch: g.fetch });
    expect(g.seen.length).toBeGreaterThan(0);
    expect(g.seen.every((r) => r.auth === null)).toBe(true);
  });

  it("a 401 stops the run; later runs send nothing until the token changes, then retry", async () => {
    const server = fakeServer();
    const g = guarded(server);
    g.setDeny(true);
    const ref = newRef();
    await onDevice(ref);
    const gardens = [garden("g1", ref)];

    const first = await uploadMissingMedia(URL_A, gardens, { ...opts(server), fetch: g.fetch });
    expect(first.stopped).toBe(true);
    expect(g.seen).toHaveLength(1); // one POST /api/media/missing, no retries
    expect(getBackendAuthState(URL_A)).toBe("required");

    const paused = await uploadMissingMedia(URL_A, gardens, { ...opts(server), fetch: g.fetch });
    const pausedFetch = await fetchMissingMedia(URL_A, [garden("g2", newRef())], { ...opts(server), fetch: g.fetch });
    expect(paused.stopped && pausedFetch.stopped).toBe(true);
    expect(g.seen).toHaveLength(1);

    g.setDeny(false);
    setSyncToken(URL_A, "s3cret");
    const retried = await uploadMissingMedia(URL_A, gardens, { ...opts(server), fetch: g.fetch });
    expect(retried.uploaded).toEqual([keyOf(ref), `${keyOf(ref)}-t`]);
    expect(g.seen.slice(1).every((r) => r.auth === "Bearer s3cret")).toBe(true);
    clearSyncToken();
  });
});

describe("sync token binding", () => {
  it("a token entered for one backend is not sent with media requests to another", async () => {
    resetBackendAuth();
    setSyncToken(URL_A, "s3cret");
    const server = fakeServer();
    const seen: Array<string | null> = [];
    const spy = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      seen.push(new Headers(init.headers).get("authorization"));
      return server.fetch(input, init);
    }) as typeof fetch;
    const ref = newRef();
    await onDevice(ref);
    await uploadMissingMedia(URL_B, [garden("g1", ref)], { ...opts(server), fetch: spy });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((auth) => auth === null)).toBe(true);
    clearSyncToken();
  });

  it("a backend URL with a trailing slash still requests /api/media/…, not //api", async () => {
    const server = fakeServer();
    const paths: string[] = [];
    const spy = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      paths.push(new URL(String(input)).pathname);
      return server.fetch(input, init);
    }) as typeof fetch;
    const ref = newRef();
    await onDevice(ref);
    await uploadMissingMedia(`${URL_A}/`, [garden("g1", ref)], { ...opts(server), fetch: spy });
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.every((p) => p.startsWith("/api/media/"))).toBe(true);
  });
});
