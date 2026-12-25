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
 * JSON body caps per route group (express.json in app.ts); over them the API
 * answers 413 { error: "Request body too large" }. Measured with
 * test/heavySnapshot.ts, a heavy user at the app's localStorage budget.
 */
export const BODY_LIMITS = {
  /**
   * POST /api/sync, the whole store. The app keeps it in one localStorage
   * entry (~5 Mi characters per origin, the native WebView too), so that is
   * the ceiling; the heavy snapshot at that budget is 5.14 MB (4.9 MiB). UTF-8
   * spends two or three bytes on a non-ASCII character, hence the headroom.
   */
  sync: 6 * 1024 * 1024,
  /** POST /api/gardens (legacy, one garden): 60 beds with ten seasons each are ~1.7 MB. */
  gardens: 2 * 1024 * 1024,
  /** POST/PATCH /api/tasks: one task, at most ~6,000 characters of text (schemas.ts) in UTF-8. */
  tasks: 32 * 1024,
  /** POST /api/media/missing: 100 ids of at most 40 characters (~4.4 KB). Uploads use express.raw (MEDIA_LIMITS). */
  media: 16 * 1024,
  /** Sensor changes: the largest is a purge of 200 ids (~4.4 KB). */
  sensors: 16 * 1024,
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
  /**
   * MQTT discovery configs have their own bucket, charged by payload bytes
   * (at least 256 a message): a broker replays every retained config at once
   * on connect, and those must not be dropped nor eat the states' tokens.
   * Measured worst case (device configs whose 110 components all change):
   * ~0.12 ms CPU per KB, so a full 8 MiB burst is ~1 s and the refill
   * ~30 ms/s. Unchanged replays are dropped before parsing (~0.01 ms).
   */
  discoveryBytesPerSecond: 256 * 1024,
  discoveryBurstBytes: 8 * 1024 * 1024,
  /** MQTT topics (state, availability, manual; longer: skipped or refused). */
  topicBytes: 256,
  /** An MQTT state or availability payload larger than this is dropped before decoding. */
  mqttStateBytes: 4 * 1024,
  /** An MQTT discovery config larger than this is dropped before decoding. */
  mqttConfigBytes: 16 * 1024,
  /** State topics of pending MQTT sensors subscribed while Settings › Sensors is open. */
  pendingTopics: 500,
  /** Components read from one device discovery config (the rest count as skipped). */
  componentsPerDevice: 200,
  /** Config topics whose skipped entities are counted; past it the count is a lower bound. */
  skippedTopics: 10_000,
  /** JSON paths of manual topics and PATCH valuePath. */
  pathChars: 128,
  /** A value_template longer than this is not parsed (problem "template"). */
  templateChars: 512,
  /** Filters in MQTT_TOPICS. */
  topicFilters: 50,
  /** Longest range of one GET /api/sensors/runs request, in days. */
  runsRangeDays: 92,
  /** Runs in one GET /api/sensors/runs answer (newest first). */
  runsPerAnswer: 2000,
  /** Runs one valve may start in 24 hours; past it a flapping valve records none until the count drops. */
  runsPerDay: 200,
} as const;
