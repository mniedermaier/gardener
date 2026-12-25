import Database from "better-sqlite3";

let db: Database.Database;

export function getDb(): Database.Database {
  // Reopened after closeDb() (tests use a fresh ":memory:" database per case).
  if (!db?.open) {
    db = new Database(process.env.DB_PATH || "./data/gardener.db");
    db.pragma("journal_mode = WAL");
    migrate(db);
  }
  return db;
}

/** Closes the database if it was opened (checkpoints the WAL). */
export function closeDb(): void {
  if (db?.open) db.close();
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
}
