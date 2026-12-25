/**
 * Media caps (docs/design/property-map.md §15.3), mirrored from the app's
 * IMAGE_LIMITS. No imports, so the app's `src/test/imageParity.test.ts` can
 * load this file and check that both sides agree.
 */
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
