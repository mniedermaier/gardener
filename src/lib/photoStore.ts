/**
 * Photos live in IndexedDB, not in the persisted store.
 *
 * localStorage holds roughly 5 MB for the whole origin, and a single 800x600
 * JPEG costs ~114 KB once base64-encoded. Keeping photos in the same blob as
 * every other record filled the quota after a couple of dozen journal entries,
 * and the write then failed silently. IndexedDB stores the blobs natively and
 * the journal entry only keeps a reference.
 */

import { SITE_IMAGE_HASH } from "./site";

const DB_NAME = "gardener-photos";
const STORE = "photos";
const DB_VERSION = 1;
export const PHOTO_REF_PREFIX = "photo:";

export function isPhotoRef(value: string): boolean {
  return value.startsWith(PHOTO_REF_PREFIX);
}

/** The IndexedDB key of a photo ref (the ref without "photo:"). */
export function photoKeyOf(ref: string): string {
  return ref.slice(PHOTO_REF_PREFIX.length);
}
const photoId = photoKeyOf;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE)) {
          request.result.createObjectStore(STORE);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  return dbPromise;
}

function tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const request = run(db.transaction(STORE, mode).objectStore(STORE));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }),
  );
}

let counter = 0;
function nextId(): string {
  counter += 1;
  return `${Date.now().toString(36)}-${counter.toString(36)}`;
}

/** Stores a blob and returns the reference to keep on the record. */
export async function putPhoto(blob: Blob): Promise<string> {
  const id = nextId();
  await tx("readwrite", (store) => store.put(blob, id));
  return `${PHOTO_REF_PREFIX}${id}`;
}

/**
 * Stores a blob under a given ref (site images, docs/design/property-map.md
 * §5.1), first write wins: an existing key is never overwritten (IndexedDB
 * `add`, so a colliding or forged ref can never replace a blob). Resolves
 * true when the blob was written, false when the key already existed.
 */
export async function putPhotoWithId(ref: string, blob: Blob): Promise<boolean> {
  if (!isPhotoRef(ref) || ref.length <= PHOTO_REF_PREFIX.length) throw new Error(`Not a photo ref: ${ref}`);
  const db = await openDb();
  return new Promise<boolean>((resolve, reject) => {
    const transaction = db.transaction(STORE, "readwrite");
    const request = transaction.objectStore(STORE).add(blob, photoId(ref));
    request.onerror = (event) => {
      if (request.error?.name === "ConstraintError") {
        // The key exists: keep the first blob. preventDefault keeps the abort from surfacing as an error.
        event.preventDefault();
        resolve(false);
      }
    };
    transaction.oncomplete = () => resolve(true);
    transaction.onabort = () => (request.error?.name === "ConstraintError" ? resolve(false) : reject(transaction.error ?? request.error));
    transaction.onerror = () => {
      if (request.error?.name !== "ConstraintError") reject(transaction.error ?? request.error);
    };
  });
}

export async function getPhoto(ref: string): Promise<Blob | null> {
  if (!isPhotoRef(ref)) return null;
  const blob = await tx<Blob | undefined>("readonly", (store) => store.get(photoId(ref)));
  return blob ?? null;
}

/** Every IndexedDB key (without the "photo:" prefix). */
export async function listPhotoKeys(): Promise<string[]> {
  const keys = await tx<IDBValidKey[]>("readonly", (store) => store.getAllKeys());
  return keys.filter((k): k is string => typeof k === "string");
}

/**
 * The one site-image key pattern (IndexedDB key, native mirror file name):
 * a site image or its thumbnail. Journal keys (`<time36>-<n>`) never match.
 */
export const SITE_PHOTO_KEY_RE = new RegExp(`^site-${SITE_IMAGE_HASH}(-t)?$`);
/** The same as a ref: "photo:" + a site-image key. */
export const SITE_PHOTO_REF_RE = new RegExp(`^${PHOTO_REF_PREFIX}${SITE_PHOTO_KEY_RE.source.slice(1)}`);

/**
 * Start-up GC of site images (docs/design/property-map.md §5.5): deletes
 * the site-image keys whose `"photo:" + key` is not in `liveRefs` (every live
 * ref and its "-t" thumbnail, from siteImageRefs). Only keys matching
 * SITE_PHOTO_KEY_RE are ever looked at, so journal photos are never touched.
 * Returns the deleted keys.
 */
export async function gcSiteImages(liveRefs: ReadonlySet<string>): Promise<string[]> {
  const stale = (await listPhotoKeys()).filter((key) => SITE_PHOTO_KEY_RE.test(key) && !liveRefs.has(`${PHOTO_REF_PREFIX}${key}`));
  return deleteSiteImageKeys(stale);
}

/** Deletes site-image keys (anything else in the list is ignored). Returns the keys deleted. */
export async function deleteSiteImageKeys(keys: readonly string[]): Promise<string[]> {
  const site = keys.filter((key) => SITE_PHOTO_KEY_RE.test(key));
  await Promise.all(site.map((key) => tx("readwrite", (store) => store.delete(key))));
  return site;
}

/**
 * Deletes journal photos. Site-image keys are skipped: they are shared by
 * gardens (duplicates, undo) and only start-up GC may remove them, so a
 * journal entry carrying a forged "photo:site-…" ref cannot delete a map's image.
 */
export async function deletePhotos(refs: readonly string[]): Promise<void> {
  await Promise.all(
    refs.filter((ref) => isPhotoRef(ref) && !SITE_PHOTO_KEY_RE.test(photoId(ref))).map((ref) => tx("readwrite", (store) => store.delete(photoId(ref)))),
  );
}

/** Turns a data URL (the legacy in-store format) into a blob. */
export function dataUrlToBlob(dataUrl: string): Blob {
  const [header, encoded] = dataUrl.split(",");
  const mime = /:(.*?);/.exec(header)?.[1] ?? "image/jpeg";
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/**
 * Resolves either format to something an <img src> accepts. Legacy data URLs
 * pass through untouched so entries written before the move keep rendering.
 */
export async function resolvePhotoSrc(value: string): Promise<string | null> {
  if (!isPhotoRef(value)) return value;
  const blob = await getPhoto(value);
  return blob ? URL.createObjectURL(blob) : null;
}
