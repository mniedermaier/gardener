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

/**
 * Sensor API and ingest caps (docs/design/iot.md §4.1, §7, §11.3). Also read by
 * the app (`src/test/sensorTypesParity.test.ts` checks the ones the UI uses).
 */
export const IOT_LIMITS = {
  /** Ids per GET /api/sensors/readings. */
  readingIds: 20,
  /** Points over all ids of one readings answer (explicit resolution: 400 too_many_points). */
  maxPoints: 20_000,
  /** Ids per POST /api/sensors/purge. */
  purgeIds: 200,
  /** Longest range of one readings request, in days (3 years). */
  maxRangeDays: 3 * 366,
  /** Sensor names and device names (longer ones are truncated at ingest). */
  nameChars: 100,
  /** Entity ids / unique ids (longer: the entity is skipped). */
  sourceKeyChars: 255,
  /** Units (longer: problem "unit"). */
  unitChars: 16,
  /** Device keys (longer: hashed). */
  deviceKeyChars: 128,
  /** Candidates kept from one source. */
  candidates: 2000,
  /** A Home Assistant message larger than this is dropped before JSON.parse. */
  haMessageChars: 16 * 1024 * 1024,
  /** Global ingest limit: messages per second and burst (token bucket). */
  ingestPerSecond: 200,
  ingestBurst: 1000,
} as const;
