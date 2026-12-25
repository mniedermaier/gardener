import { Directory, Filesystem } from "@capacitor/filesystem";
import { isNativeApp } from "./nativeStorage";
import { bytesToBase64, base64ToBytes, HEAD_BYTES, readBlobBytes, sniffBytes } from "./image";
import { SITE_PHOTO_KEY_RE } from "./photoStore";

/**
 * Native (Capacitor) mirror of the site images (docs/design/property-map.md
 * §5.1 item 6). WebView IndexedDB can be cleared by the OS; a file in the
 * app's data directory cannot. Every site image and thumbnail written to
 * IndexedDB is also written to `site-images/<key>`; `useSiteImage` falls back
 * to it and puts the blob back into IndexedDB. No-ops in the browser.
 *
 * `<key>` is the IndexedDB key (`site-<h>` or `site-<h>-t`), checked against
 * the site-image pattern on every call, so no ref can name another path.
 */

const DIR = "site-images";
const SITE_IMAGE_KEY_RE = SITE_PHOTO_KEY_RE;

const pathOf = (key: string) => `${DIR}/${key}`;

export async function mirrorSiteImage(key: string, blob: Blob, native = isNativeApp()): Promise<void> {
  if (!native || !SITE_IMAGE_KEY_RE.test(key)) return;
  try {
    const data = bytesToBase64(await readBlobBytes(blob));
    await Filesystem.writeFile({ path: pathOf(key), directory: Directory.Data, data, recursive: true });
  } catch (error) {
    console.warn("[nativeMedia] mirror write failed", error);
  }
}

/** The mirrored blob, typed by its magic bytes; null when there is none (or it is not an image). */
export async function readMirroredSiteImage(key: string, native = isNativeApp()): Promise<Blob | null> {
  if (!native || !SITE_IMAGE_KEY_RE.test(key)) return null;
  try {
    const { data } = await Filesystem.readFile({ path: pathOf(key), directory: Directory.Data });
    const bytes = typeof data === "string" ? base64ToBytes(data) : null;
    if (!bytes) return null;
    const header = sniffBytes(bytes.subarray(0, HEAD_BYTES));
    if (typeof header === "string") return null;
    return new Blob([bytes as BlobPart], { type: header.mime });
  } catch {
    return null;
  }
}

/** Keys of the mirrored files (site-image names only). */
export async function listMirroredSiteImages(native = isNativeApp()): Promise<string[]> {
  if (!native) return [];
  try {
    const { files } = await Filesystem.readdir({ path: DIR, directory: Directory.Data });
    return files.map((f) => f.name).filter((name) => SITE_IMAGE_KEY_RE.test(name));
  } catch {
    return [];
  }
}

export async function deleteMirroredSiteImages(keys: readonly string[], native = isNativeApp()): Promise<void> {
  if (!native) return;
  for (const key of keys) {
    if (!SITE_IMAGE_KEY_RE.test(key)) continue;
    try {
      await Filesystem.deleteFile({ path: pathOf(key), directory: Directory.Data });
    } catch {
      // Already gone.
    }
  }
}
