import type { Garden } from "@/types/garden";
import { deleteSiteImageKeys, getPhoto, listPhotoKeys, PHOTO_REF_PREFIX, photoKeyOf, putPhotoWithId, SITE_PHOTO_KEY_RE } from "./photoStore";
import { siteImageRefs, thumbRefOf } from "./site";
import type { EncodedImage } from "./image";
import { deleteMirroredSiteImages, listMirroredSiteImages, mirrorSiteImage, readMirroredSiteImage } from "./nativeMedia";
import { isNativeApp } from "./nativeStorage";

/**
 * Site-image blobs around IndexedDB (docs/design/property-map.md §5): writing
 * them first-write-wins with the native mirror, asking for persistent
 * storage once, telling `useSiteImage` that a ref has a blob now, and the
 * start-up GC.
 */

const keyOf = photoKeyOf;

// --- written this session -----------------------------------------------------------------

/**
 * Refs whose blob this session wrote (an import, a re-pick, a backup's media,
 * a thumbnail, a blob restored from the mirror). A blob is written before the
 * store refers to it, so the GC never deletes one of these: it would race the
 * store write that follows.
 */
const written = new Set<string>();

export function markSiteImageWritten(ref: string): void {
  written.add(ref);
}

// --- change notification ------------------------------------------------------------------

type Listener = (ref: string) => void;
const listeners = new Set<Listener>();

/** `useSiteImage` re-resolves when a blob for `ref` (or its thumbnail) was written. */
export function onSiteImageStored(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function notifySiteImageStored(ref: string): void {
  for (const fn of listeners) fn(ref);
}

// --- durability ---------------------------------------------------------------------------

let persistAsked = false;

/** After the first site image: ask the browser not to evict the origin's storage (§5.1 item 6). Once per session; the answer is ignored. */
export function requestPersistentStorage(): void {
  if (persistAsked) return;
  persistAsked = true;
  try {
    void navigator.storage?.persist?.().catch(() => {});
  } catch {
    // Not offered (older WebViews, private mode).
  }
}

/** Tests only. */
export function resetSiteMedia(): void {
  persistAsked = false;
  listeners.clear();
  written.clear();
}

// --- writing ------------------------------------------------------------------------------

/**
 * Stores a site image and its thumbnail under `ref` and `ref + "-t"`, first
 * write wins (an existing key keeps its blob). Mirrors both on native, asks
 * for persistent storage, and tells the resolvers. Rejects when IndexedDB
 * cannot take the image (the caller shows the toast).
 */
export async function storeSiteImage(ref: string, main: EncodedImage, thumb: EncodedImage | null): Promise<void> {
  markSiteImageWritten(ref);
  await putPhotoWithId(ref, main.blob);
  // The thumbnail is a convenience: without it the resolvers fall back to the image.
  if (thumb) {
    markSiteImageWritten(thumbRefOf(ref));
    await putPhotoWithId(thumbRefOf(ref), thumb.blob).catch(() => false);
  }
  if (isNativeApp()) {
    await mirrorSiteImage(keyOf(ref), main.blob);
    if (thumb) await mirrorSiteImage(keyOf(thumbRefOf(ref)), thumb.blob);
  }
  requestPersistentStorage();
  notifySiteImageStored(ref);
}

/**
 * The blob behind a site-image ref: IndexedDB, else (native) the mirrored
 * file, which is put back into IndexedDB on the way.
 */
export async function loadSiteImageBlob(ref: string): Promise<Blob | null> {
  const blob = await getPhoto(ref).catch(() => null);
  if (blob) return blob;
  const key = keyOf(ref);
  if (!SITE_PHOTO_KEY_RE.test(key)) return null;
  const mirrored = await readMirroredSiteImage(key);
  if (!mirrored) return null;
  markSiteImageWritten(ref);
  await putPhotoWithId(ref, mirrored).catch(() => false);
  return mirrored;
}

// --- GC -----------------------------------------------------------------------------------

/**
 * Start-up GC (§5.5): deletes site images (and thumbnails) no garden refers
 * to, in IndexedDB and in the native mirror. Journal photos never match the
 * key pattern. The gardens are read (`getGardens`) after the keys were
 * listed, and refs written this session are kept, so a blob written just
 * before the store refers to it survives. Skipped entirely when the store
 * holds no garden (a wiped or not yet restored store must not take the
 * images a restore still needs) or a map from a newer build.
 */
export async function gcUnusedSiteImages(getGardens: () => readonly Garden[]): Promise<string[]> {
  const keys = (await listPhotoKeys()).filter((key) => SITE_PHOTO_KEY_RE.test(key));
  const mirrored = isNativeApp() ? await listMirroredSiteImages() : [];
  const gardens = getGardens();
  if (gardens.length === 0) return [];
  if (gardens.some((g) => g.site !== undefined && (g.site as { version?: unknown }).version !== 1)) return [];
  const live = siteImageRefs([...gardens]);
  const keep = (key: string) => live.has(`${PHOTO_REF_PREFIX}${key}`) || written.has(`${PHOTO_REF_PREFIX}${key}`);
  const deleted = await deleteSiteImageKeys(keys.filter((key) => !keep(key)));
  const stale = mirrored.filter((key) => !keep(key));
  if (stale.length) await deleteMirroredSiteImages(stale);
  return [...new Set([...deleted, ...stale])];
}
