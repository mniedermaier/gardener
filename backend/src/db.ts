import Database from "better-sqlite3";

let db: Database.Database;

export function getDb(): Database.Database {
  // Reopened after closeDb() (tests use a fresh ":memory:" database per case).
  if (!db?.open) db = openDb(process.env.DB_PATH || "./data/gardener.db");
  return db;
}

/** Opens a database at `path` with the pragmas and the schema (tests open temp files with it). */
export function openDb(path: string): Database.Database {
  const conn = new Database(path);
  conn.pragma("journal_mode = WAL");
  // Safe with WAL: a power cut can lose the last commit, never corrupt the
  // file. FULL would fsync twice per sensor flush (every 10 s) on an SD card.
  conn.pragma("synchronous = NORMAL");
  migrate(conn);
  return conn;
}

/** Closes the database if it was opened (checkpoints the WAL). */
export function closeDb(): void {
  if (db?.open) db.close();
}

/**
 * Numbered schema steps keyed by `PRAGMA user_version` (docs/design/iot.md
 * §5.2). Each step only adds tables, so an older image ignores them. Step n
 * runs when user_version < n, in one transaction with the version bump.
 */
const STEPS: ReadonlyArray<string> = [
  // Step 1 (IoT PR 1): key/value store, sensors, raw and hourly readings.
  `
  CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE IF NOT EXISTS sensors (
    sid INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    source TEXT NOT NULL,
    source_key TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending',
    kind TEXT, medium TEXT, value_mode TEXT NOT NULL DEFAULT 'gauge',
    name TEXT NOT NULL, device_name TEXT, device_key TEXT,
    config TEXT NOT NULL,
    overrides TEXT,
    battery_sid INTEGER,
    reports_unchanged INTEGER NOT NULL,
    expected_interval_s INTEGER,
    last_value REAL, last_ts INTEGER, last_seen INTEGER, available INTEGER,
    counter_base REAL,
    problem TEXT,
    discovered_at INTEGER NOT NULL, accepted_at INTEGER, removed_at INTEGER, ignored_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS readings_raw (
    sid INTEGER NOT NULL, ts INTEGER NOT NULL, value REAL NOT NULL,
    PRIMARY KEY (sid, ts)
  ) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS readings_hourly (
    sid INTEGER NOT NULL, hour INTEGER NOT NULL,
    wsum REAL NOT NULL,
    secs INTEGER NOT NULL,
    min REAL, max REAL, last REAL,
    n INTEGER NOT NULL,
    PRIMARY KEY (sid, hour)
  ) WITHOUT ROWID;
  `,
  // Step 2 (IoT PR 2): one current assignment per sensor (§6.2). orphaned_at: the
  // target was not in the latest snapshot (set and cleared by POST /api/sync).
  `
  CREATE TABLE IF NOT EXISTS sensor_assignments (
    sid INTEGER PRIMARY KEY,
    garden_id TEXT NOT NULL, bed_id TEXT, site_object_id TEXT,
    assigned_at INTEGER NOT NULL,
    dry_below_pct REAL,
    orphaned_at INTEGER
  );
  `,
  // Step 3 (IoT PR 5): irrigation runs of accepted valves (§8). outcome: "running" | "ok" | "no_flow" |
  // "too_long" | "offline"; ended NULL while the valve is open; liters from a volume or flow companion.
  `
  CREATE TABLE IF NOT EXISTS irrigation_runs (
    sid INTEGER NOT NULL, started INTEGER NOT NULL, ended INTEGER,
    liters REAL, outcome TEXT NOT NULL,
    PRIMARY KEY (sid, started)
  ) WITHOUT ROWID;
  `,
];

/** The schema version this build writes. */
export const SCHEMA_VERSION = STEPS.length;

function migrateSteps(db: Database.Database) {
  const current = db.pragma("user_version", { simple: true }) as number;
  for (let n = current; n < STEPS.length; n++) {
    db.transaction(() => {
      db.exec(STEPS[n]);
      db.pragma(`user_version = ${n + 1}`);
    })();
  }
}

function migrate(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gardens (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      data TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      garden_id TEXT NOT NULL,
      data TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (garden_id) REFERENCES gardens(id) ON DELETE CASCADE
    );

    -- Site images and thumbnails (docs/design/property-map.md §15.3). Rows are
    -- never overwritten; last_referenced_at drives the 30-day GC.
    CREATE TABLE IF NOT EXISTS media (
      id TEXT PRIMARY KEY,
      mime TEXT NOT NULL,
      bytes BLOB NOT NULL,
      size INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      last_referenced_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS state_snapshot (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      data TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  migrateSteps(db);
}
