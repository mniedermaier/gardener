import type { Garden } from "@/types/garden";
import { backendFetch, isBackendAuthBlocked } from "./backendFetch";
import { HEAD_BYTES, IMAGE_LIMITS, readBlobBytes, sniffBytes, type EncodedImage, type ImageHeader } from "./image";
import { listPhotoKeys, PHOTO_REF_PREFIX, photoKeyOf, SITE_PHOTO_KEY_RE } from "./photoStore";
import { siteImageRefs, thumbRefOf } from "./site";
import { loadSiteImageBlob, storeSiteImage } from "./siteMedia";

/**
 * Media sync with the Docker backend (docs/design/property-map.md §15.3).
 * Site images and thumbnails are immutable blobs keyed by their ref, so the
 * sync is two one-way copies, both first-write-wins:
 *
 *  - after a push, `uploadMissingMedia` asks the server in one batched
 *    `POST /api/media/missing` which of the referenced images it lacks and
 *    PUTs those, one at a time;
 *  - after a pull, `fetchMissingMedia` GETs the referenced images this device
 *    does not have and stores them (useSiteImage re-resolves).
 *
 * Which ids the server has confirmed is remembered per device (`uploadedMedia`,
 * an IndexedDB record, not the store). It is a hint, never the truth: entries
 * expire after 7 days, a 404 drops one, and a backend URL change or a server
 * that went back in time (an empty or restored database) clears all of them.
 *
 * Everything runs in the background, one request at a time, backs off on
 * 429 and gives up quietly when offline: the map works without the server's
 * copy (the §5.6 banner offers to pick the file). Requests carry the sync
 * token (lib/backendFetch.ts); a 401 stops the run, and no run starts while
 * the server refuses the current token, until the token changes.
 */

const DAY_MS = 86_400_000;
/** A confirmation older than this is asked again. */
export const UPLOAD_CACHE_TTL_MS = 7 * DAY_MS;
/** Ids per POST /api/media/missing (the server's cap). */
export const MISSING_BATCH = 100;
/** 429 retries per request before the run gives up. */
const MAX_RETRIES = 4;
const MAX_BACKOFF_MS = 60_000;

export interface MediaSyncOptions {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const resolveOpts = (opts: MediaSyncOptions) => ({
  fetch: opts.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args)),
  now: opts.now ?? Date.now,
  sleep: opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
});

// --- the upload cache ---------------------------------------------------------------------

export interface UploadCache {
  serverUrl: string;
  /** The server's `savedAt` last seen with this cache (a pull or a push). */
  serverSavedAt: string | null;
  /** Media id → when the server last confirmed having it (ms). */
  entries: Record<string, number>;
}

const CACHE_DB = "gardener-media-sync";
const CACHE_STORE = "state";
const CACHE_KEY = "uploadedMedia";

let cacheDb: Promise<IDBDatabase | null> | null = null;
let cache: UploadCache | null = null;
/** Ids the current server refused this session (415, 413, 422): not offered again until reload or a server change. */
const refused = new Set<string>();

function openCacheDb(): Promise<IDBDatabase | null> {
  cacheDb ??= new Promise((resolve) => {
    try {
      const request = indexedDB.open(CACHE_DB, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(CACHE_STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null); // No IndexedDB (private mode, old WebView): the cache lives in memory only.
    }
  });
  return cacheDb;
}

async function cacheRequest<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  const db = await openCacheDb();
  if (!db) return undefined;
  return new Promise((resolve) => {
    try {
      const request = run(db.transaction(CACHE_STORE, mode).objectStore(CACHE_STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

const emptyCache = (serverUrl: string): UploadCache => ({ serverUrl, serverSavedAt: null, entries: {} });

function validCache(value: unknown): UploadCache | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Partial<UploadCache>;
  if (typeof v.serverUrl !== "string" || !(v.serverSavedAt === null || typeof v.serverSavedAt === "string")) return null;
  if (!v.entries || typeof v.entries !== "object") return null;
  const entries: Record<string, number> = {};
  for (const [id, at] of Object.entries(v.entries)) {
    if (SITE_PHOTO_KEY_RE.test(id) && Number.isFinite(at)) entries[id] = at as number;
  }
  return { serverUrl: v.serverUrl, serverSavedAt: v.serverSavedAt, entries };
}

/** The cache for `serverUrl`; a cache kept for another backend URL is dropped. */
async function loadCache(serverUrl: string): Promise<UploadCache> {
  cache ??= validCache(await cacheRequest("readonly", (s) => s.get(CACHE_KEY))) ?? emptyCache(serverUrl);
  if (cache.serverUrl !== serverUrl) {
    // Another backend: its confirmations and refusals say nothing about this one.
    cache = emptyCache(serverUrl);
    refused.clear();
  }
  return cache;
}

async function saveCache(): Promise<void> {
  if (!cache) return;
  const snapshot = { ...cache, entries: { ...cache.entries } };
  await cacheRequest("readwrite", (s) => s.put(snapshot, CACHE_KEY));
}

/** Tests and debugging: a copy of the cache as it is for `serverUrl`. */
export async function readUploadCache(serverUrl: string): Promise<UploadCache> {
  const c = await loadCache(serverUrl);
  return { ...c, entries: { ...c.entries } };
}

/**
 * Records the server's `savedAt` from a pull or a push. `null` (an empty
 * server: reset or a new database) or a value older than the one kept with
 * the cache (a server restored from a backup; on a healthy server `savedAt`
 * only moves forward) clears every confirmation.
 */
export async function noteServerSavedAt(serverUrl: string, savedAt: string | null): Promise<void> {
  const c = await loadCache(serverUrl);
  const older = savedAt !== null && c.serverSavedAt !== null && Date.parse(savedAt) < Date.parse(c.serverSavedAt);
  if (savedAt === null || older) c.entries = {};
  c.serverSavedAt = savedAt;
  await saveCache();
}

// --- requests -----------------------------------------------------------------------------

/** The run stops (rate limited past the retries, offline, server error, storage full). */
class StopRun extends Error {}

/** Retry-After in seconds (the only form express-rate-limit sends), else exponential from 1 s; never under 1 s. */
function backoffMs(res: Response, attempt: number): number {
  const raw = res.headers.get("retry-after")?.trim();
  const seconds = raw ? Number(raw) : NaN;
  const ms = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 1000 * 2 ** attempt;
  return Math.min(MAX_BACKOFF_MS, Math.max(1000, ms));
}

async function request(o: ReturnType<typeof resolveOpts>, serverUrl: string, path: string, init: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await backendFetch(serverUrl, path, init, o.fetch);
    } catch {
      throw new StopRun("network");
    }
    // No token or a rejected one: nothing else in this run can succeed (useBackendSync shows why).
    if (res.status === 401) throw new StopRun("unauthorized");
    if (res.status !== 429) return res;
    if (attempt >= MAX_RETRIES) throw new StopRun("rate limited");
    await o.sleep(backoffMs(res, attempt));
  }
}

const mediaPath = (id: string) => `/api/media/${encodeURIComponent(id)}`;
const offline = () => typeof navigator !== "undefined" && navigator.onLine === false;

/** The referenced media ids (site images and their thumbnails), images first. */
function referencedIds(gardens: readonly Garden[]): string[] {
  return [...siteImageRefs([...gardens])].map(photoKeyOf).filter((id) => SITE_PHOTO_KEY_RE.test(id));
}

const isThumb = (id: string) => id.endsWith("-t");

/**
 * Checks bytes the way the server and the backup import do: a known type by
 * magic bytes, within the stored-size and edge caps (3072 px / 6 MiB, a
 * thumbnail 768 px / 512 KiB).
 */
function checkedHeader(bytes: Uint8Array, thumb: boolean): ImageHeader | null {
  if (bytes.length > (thumb ? IMAGE_LIMITS.thumbBytes : IMAGE_LIMITS.storedBytes)) return null;
  let header = sniffBytes(bytes.subarray(0, HEAD_BYTES));
  if (header === "more") header = sniffBytes(bytes);
  if (typeof header === "string") return null;
  const edge = thumb ? IMAGE_LIMITS.thumbEdge : IMAGE_LIMITS.edge;
  return header.width <= edge && header.height <= edge ? header : null;
}

// --- upload -------------------------------------------------------------------------------


export interface UploadSummary {
  asked: number;
  uploaded: string[];
  stopped: boolean;
}

/**
 * After a push: uploads the referenced images the server lacks. Only ids this
 * device holds can be uploaded, so only those are asked about, and only when
 * not confirmed within 7 days: in batches of 100 (one request for a typical
 * household, none when the cache is warm). Each missing one is then PUT.
 */
export async function uploadMissingMedia(serverUrl: string, gardens: readonly Garden[], opts: MediaSyncOptions = {}): Promise<UploadSummary> {
  const o = resolveOpts(opts);
  const summary: UploadSummary = { asked: 0, uploaded: [], stopped: false };
  const c = await loadCache(serverUrl);
  const now = o.now();
  const stale = referencedIds(gardens).filter((id) => !refused.has(id) && !(now - (c.entries[id] ?? -Infinity) < UPLOAD_CACHE_TTL_MS));
  if (stale.length === 0 || offline()) return summary;
  if (isBackendAuthBlocked(serverUrl)) return { ...summary, stopped: true };
  const local = new Set(await listPhotoKeys().catch(() => [] as string[]));
  const ask = stale.filter((id) => local.has(id));
  if (ask.length === 0) return summary;

  try {
    const missing: string[] = [];
    for (let i = 0; i < ask.length; i += MISSING_BATCH) {
      const batch = ask.slice(i, i + MISSING_BATCH);
      summary.asked += batch.length;
      const res = await request(o, serverUrl, "/api/media/missing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: batch }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new StopRun(`missing ${res.status}`);
      const body = (await res.json().catch(() => null)) as { missing?: unknown } | null;
      if (!Array.isArray(body?.missing)) throw new StopRun("missing: bad answer");
      const lacking = new Set(body.missing.filter((id): id is string => typeof id === "string"));
      for (const id of batch) {
        if (lacking.has(id)) {
          delete c.entries[id]; // a cached id the server lacks: the cache was wrong
          missing.push(id);
        } else {
          c.entries[id] = now;
        }
      }
    }

    for (const id of missing) {
      const blob = await loadSiteImageBlob(`${PHOTO_REF_PREFIX}${id}`);
      if (!blob) continue; // deleted since the keys were listed
      const bytes = await readBlobBytes(blob);
      const header = checkedHeader(bytes, isThumb(id));
      if (!header) {
        refused.add(id);
        continue;
      }
      const res = await request(o, serverUrl, mediaPath(id), {
        method: "PUT",
        headers: { "Content-Type": header.mime },
        body: bytes as BodyInit,
        signal: AbortSignal.timeout(120_000),
      });
      if (res.status === 200 || res.status === 201) {
        c.entries[id] = o.now();
        summary.uploaded.push(id);
      } else if (res.status === 413 || res.status === 415 || res.status === 422 || res.status === 400) {
        refused.add(id);
      } else {
        throw new StopRun(`put ${res.status}`); // 507 full, 5xx: try again after the next push
      }
    }
  } catch (error) {
    if (!(error instanceof StopRun)) throw error;
    summary.stopped = true;
  } finally {
    await saveCache();
  }
  return summary;
}

// --- fetch --------------------------------------------------------------------------------

export interface FetchSummary {
  fetched: string[];
  stopped: boolean;
}

async function getMedia(o: ReturnType<typeof resolveOpts>, serverUrl: string, id: string, c: UploadCache): Promise<EncodedImage | null> {
  const res = await request(o, serverUrl, mediaPath(id), { signal: AbortSignal.timeout(120_000) });
  if (res.status === 404) {
    delete c.entries[id];
    return null;
  }
  if (!res.ok) throw new StopRun(`get ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  // The bytes decide the type, never the response header.
  const header = checkedHeader(bytes, isThumb(id));
  if (!header) return null;
  c.entries[id] = o.now();
  return { blob: new Blob([bytes as BlobPart], { type: header.mime }), mime: header.mime, width: header.width, height: header.height };
}

/**
 * After a pull: fetches the referenced images that are not on this device
 * (IndexedDB or the native mirror), each with its thumbnail, and stores them
 * first-write-wins; `useSiteImage` re-resolves. A thumbnail is fetched only
 * with its image: one missing next to a stored image is made locally.
 */
export async function fetchMissingMedia(serverUrl: string, gardens: readonly Garden[], opts: MediaSyncOptions = {}): Promise<FetchSummary> {
  const o = resolveOpts(opts);
  const summary: FetchSummary = { fetched: [], stopped: false };
  const refs = [...siteImageRefs([...gardens])].filter((ref) => !isThumb(ref) && SITE_PHOTO_KEY_RE.test(photoKeyOf(ref)));
  if (refs.length === 0 || offline()) return summary;
  if (isBackendAuthBlocked(serverUrl)) return { ...summary, stopped: true };
  const c = await loadCache(serverUrl);
  try {
    for (const ref of refs) {
      if (await loadSiteImageBlob(ref)) continue;
      const main = await getMedia(o, serverUrl, photoKeyOf(ref), c);
      if (!main) continue;
      // A thumbnail that cannot be had (an error, rate limited) never costs the image: it is made locally.
      const thumb = await getMedia(o, serverUrl, photoKeyOf(thumbRefOf(ref)), c).catch((error: unknown) => {
        if (error instanceof StopRun) return null;
        throw error;
      });
      try {
        await storeSiteImage(ref, main, thumb);
      } catch {
        continue; // IndexedDB refused (quota, private mode): the banner stays
      }
      summary.fetched.push(photoKeyOf(ref));
      if (thumb) summary.fetched.push(photoKeyOf(thumbRefOf(ref)));
    }
  } catch (error) {
    if (!(error instanceof StopRun)) throw error;
    summary.stopped = true;
  } finally {
    await saveCache();
  }
  return summary;
}

// --- scheduling ---------------------------------------------------------------------------

let chain: Promise<unknown> = Promise.resolve();
const queued = new Map<string, Promise<unknown>>();

/**
 * Runs media work one job at a time, in the background. A job of the same
 * kind and server already waiting is not queued twice; it reads the gardens
 * when it starts, so it sees the latest state.
 */
function schedule<T>(key: string, job: () => Promise<T>): Promise<T | undefined> {
  const waiting = queued.get(key);
  if (waiting) return waiting as Promise<T | undefined>;
  const run = chain.then(async () => {
    queued.delete(key);
    try {
      return await job();
    } catch (error) {
      console.warn("[mediaSync]", error);
      return undefined;
    }
  });
  queued.set(key, run);
  chain = run;
  return run;
}

let pullJobs = 0;
const pushSavedAt = new Map<string, string | null>();

/**
 * After a successful pull (useBackendSync): records the server's `savedAt`
 * (which may clear the cache), fetches what this device lacks when the server
 * has a snapshot, then uploads what the server lacks (one batched request
 * when the cache is cold, none when it is warm).
 */
export function scheduleMediaAfterPull(serverUrl: string, savedAt: string | null, getGardens: () => readonly Garden[], opts?: MediaSyncOptions) {
  // Not coalesced: each pull carries its own savedAt, and pulls are rare (once per connection).
  return schedule(`pull|${serverUrl}|${pullJobs++}`, async () => {
    await noteServerSavedAt(serverUrl, savedAt);
    if (savedAt !== null) await fetchMissingMedia(serverUrl, getGardens(), opts);
    return uploadMissingMedia(serverUrl, getGardens(), opts);
  });
}

/** After a successful push (useBackendSync): records its `savedAt`, then uploads what the server lacks. */
export function scheduleMediaAfterPush(serverUrl: string, savedAt: string | null, getGardens: () => readonly Garden[], opts?: MediaSyncOptions) {
  // Pushes come every few seconds while editing: one waiting job per server, with the latest savedAt.
  pushSavedAt.set(serverUrl, savedAt);
  return schedule(`push|${serverUrl}`, async () => {
    const latest = pushSavedAt.get(serverUrl) ?? null;
    if (latest !== null) await noteServerSavedAt(serverUrl, latest);
    return uploadMissingMedia(serverUrl, getGardens(), opts);
  });
}

/** Tests only: forget the cache (memory, and IndexedDB unless `keepPersisted`), the refusals and the queue. */
export async function resetMediaSync(opts: { keepPersisted?: boolean } = {}): Promise<void> {
  cache = null;
  refused.clear();
  queued.clear();
  pushSavedAt.clear();
  chain = Promise.resolve();
  if (!opts.keepPersisted) await cacheRequest("readwrite", (s) => s.delete(CACHE_KEY));
}
