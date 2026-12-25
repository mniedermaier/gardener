import type { Garden } from "@/types/garden";
import { getPhoto, gcSiteImages, PHOTO_REF_PREFIX, putPhotoWithId } from "./photoStore";
import { siteImageRefs, thumbRefOf } from "./site";
import type { EncodedImage } from "./image";
import { deleteMirroredSiteImages, listMirroredSiteImages, mirrorSiteImage, readMirroredSiteImage, SITE_IMAGE_KEY_RE } from "./nativeMedia";
import { isNativeApp } from "./nativeStorage";

/**
 * Site-image blobs around IndexedDB (docs/design/property-map.md §5): writing
 * them first-write-wins with the native mirror, asking for persistent
 * storage once, telling `useSiteImage` that a ref has a blob now, and the
 * start-up GC.
 */

const keyOf = (ref: string) => ref.slice(PHOTO_REF_PREFIX.length);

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
}

// --- writing ------------------------------------------------------------------------------

/**
 * Stores a site image and its thumbnail under `ref` and `ref + "-t"`, first
 * write wins (an existing key keeps its blob). Mirrors both on native, asks
 * for persistent storage, and tells the resolvers. Rejects when IndexedDB
 * cannot take the image (the caller shows the toast).
 */
export async function storeSiteImage(ref: string, main: EncodedImage, thumb: EncodedImage): Promise<void> {
  await putPhotoWithId(ref, main.blob);
  // The thumbnail is a convenience: without it the resolvers fall back to the image.
  await putPhotoWithId(thumbRefOf(ref), thumb.blob).catch(() => false);
  if (isNativeApp()) {
    await mirrorSiteImage(keyOf(ref), main.blob);
    await mirrorSiteImage(keyOf(thumbRefOf(ref)), thumb.blob);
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
  if (!SITE_IMAGE_KEY_RE.test(key)) return null;
  const mirrored = await readMirroredSiteImage(key);
  if (!mirrored) return null;
  await putPhotoWithId(ref, mirrored).catch(() => false);
  return mirrored;
}

// --- GC -----------------------------------------------------------------------------------

/**
 * Start-up GC (§5.5): deletes site images (and thumbnails) no garden refers
 * to, in IndexedDB and in the native mirror. Journal photos never match the
 * key pattern. Skipped entirely when the store holds no garden (a wiped or
 * not yet restored store must not take the images a restore still needs)
 * or a map from a newer build (it may keep its refs elsewhere).
 */
export async function gcUnusedSiteImages(gardens: readonly Garden[]): Promise<string[]> {
  if (gardens.length === 0) return [];
  if (gardens.some((g) => g.site !== undefined && (g.site as { version?: unknown }).version !== 1)) return [];
  const live = siteImageRefs([...gardens]);
  const deleted = await gcSiteImages(live);
  if (isNativeApp()) {
    const stale = (await listMirroredSiteImages()).filter((key) => !live.has(`${PHOTO_REF_PREFIX}${key}`));
    await deleteMirroredSiteImages(stale);
    return [...new Set([...deleted, ...stale])];
  }
  return deleted;
}
