import type Database from "better-sqlite3";

/**
 * Media rows (site images and their thumbnails, docs/design/property-map.md
 * §15.3): which ids a snapshot refers to, the reference stamps and the GC.
 */

/** A media id: the IndexedDB key of a site image or its thumbnail (the app's SITE_PHOTO_KEY_RE). */
export const MEDIA_ID_RE = /^site-[0-9a-z]{8,32}(-t)?$/;
/** The same as a ref inside a garden ("photo:" + id). */
const MEDIA_REF_RE = /^photo:(site-[0-9a-z]{8,32}(?:-t)?)$/;

export const MEDIA_LIMITS = {
  /** Largest stored image (the app's IMAGE_LIMITS.storedBytes). */
  bytes: 6 * 1024 * 1024,
  /** Largest thumbnail (IMAGE_LIMITS.thumbBytes). */
  thumbBytes: 512 * 1024,
  /** Long edge of an image / a thumbnail (IMAGE_LIMITS.edge / .thumbEdge). */
  edge: 3072,
  thumbEdge: 768,
  /** All media together. */
  totalBytes: 500 * 1024 * 1024,
  /** Ids per POST /api/media/missing. */
  batch: 100,
} as const;

const DAY_MS = 86_400_000;
/** A row nothing has referred to for this long is deleted. */
export const MEDIA_GRACE_MS = 30 * DAY_MS;
/** The GC runs at most this often. */
export const MEDIA_GC_INTERVAL_MS = DAY_MS;

/** Deepest nesting the ref scan follows (a snapshot is plain JSON; this only bounds hostile input). */
const MAX_DEPTH = 64;

export const isThumbId = (id: string) => id.endsWith("-t");

/**
 * Every media id a snapshot's gardens refer to (docs/design/property-map.md
 * §15.3). Tolerant by design: it collects every string anywhere in the
 * gardens that is a site-image ref, `gardens[*].site.image.ref` as well as a
 * ref a newer app may keep elsewhere (so a layout change cannot make the
 * server think an image is unreferenced), and keeps the thumbnail
 * `ref + "-t"` with each image. Anything else (missing, malformed,
 * non-string values) is skipped, never thrown.
 */
export function extractMediaIds(gardens: unknown): Set<string> {
  const ids = new Set<string>();
  const add = (value: string) => {
    const m = MEDIA_REF_RE.exec(value);
    if (!m) return;
    ids.add(m[1]);
    if (!isThumbId(m[1])) ids.add(`${m[1]}-t`);
  };

  // Every string, anywhere (site.image.ref included): iterative and depth-bounded,
  // so hostile nesting can neither overflow the stack nor run unbounded.
  const stack: Array<{ value: unknown; depth: number }> = [{ value: gardens, depth: 0 }];
  while (stack.length) {
    const { value, depth } = stack.pop()!;
    if (typeof value === "string") {
      add(value);
    } else if (value && typeof value === "object" && depth < MAX_DEPTH) {
      const children = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
      for (const child of children) stack.push({ value: child, depth: depth + 1 });
    }
  }
  return ids;
}

/** Sets `last_referenced_at = now` on every row the ids name (call inside the snapshot's transaction). */
export function touchMedia(db: Database.Database, ids: Iterable<string>, now: Date): number {
  const list = [...ids].filter((id) => MEDIA_ID_RE.test(id));
  if (list.length === 0) return 0;
  return db
    .prepare("UPDATE media SET last_referenced_at = ? WHERE id IN (SELECT value FROM json_each(?))")
    .run(now.toISOString(), JSON.stringify(list)).changes;
}

/**
 * Deletes rows unreferenced for more than 30 days. A row's `created_at`
 * counts as a reference (an upload may arrive before the snapshot that names
 * it), which `last_referenced_at` already holds from the insert on.
 */
export function deleteStaleMedia(db: Database.Database, now: Date): number {
  const cutoff = new Date(now.getTime() - MEDIA_GRACE_MS).toISOString();
  return db
    .prepare("DELETE FROM media WHERE last_referenced_at < ? AND created_at < ?")
    .run(cutoff, cutoff).changes;
}

/** Runs `deleteStaleMedia` at most once per MEDIA_GC_INTERVAL_MS (per process). */
export function createMediaGc(): (db: Database.Database, now: Date) => number {
  let lastRun: number | null = null;
  return (db, now) => {
    const t = now.getTime();
    if (lastRun !== null && t - lastRun < MEDIA_GC_INTERVAL_MS && t >= lastRun) return 0;
    lastRun = t;
    return deleteStaleMedia(db, now);
  };
}
