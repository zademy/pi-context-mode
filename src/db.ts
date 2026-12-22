export interface DbStatement {
  run(...params: unknown[]): { changes: number };
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
}

export interface Db {
  exec(sql: string): void;
  prepare(sql: string): DbStatement;
  ping(): boolean;
  close(): void;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): DbStatement;
  close(): void;
}

interface SqliteModule {
  DatabaseSync: new (path: string) => SqliteDatabase;
}

export interface Migration {
  version: number;
  sql: string;
}

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY,
  dir TEXT UNIQUE
);

CREATE TABLE IF NOT EXISTS content (
  id INTEGER PRIMARY KEY,
  project_id INTEGER,
  source TEXT,
  chunk_index INTEGER,
  text TEXT,
  bytes INTEGER,
  created_at INTEGER
);

CREATE VIRTUAL TABLE IF NOT EXISTS content_fts USING fts5(
  text,
  content='content',
  content_rowid='id',
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS content_ai AFTER INSERT ON content BEGIN
  INSERT INTO content_fts(rowid, text) VALUES (new.id, new.text);
END;

CREATE TRIGGER IF NOT EXISTS content_ad AFTER DELETE ON content BEGIN
  INSERT INTO content_fts(content_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  project_id INTEGER,
  session_id TEXT,
  kind TEXT,
  text TEXT,
  source TEXT,
  tool TEXT,
  ok INTEGER,
  ts INTEGER
);

CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  text,
  content='events',
  content_rowid='id',
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
  INSERT INTO events_fts(rowid, text) VALUES (new.id, new.text);
END;

CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
`;

// v2: the indexes behind the source, session and retention queries, and a
// key/value table for housekeeping state (the prune throttle).
const MIGRATION_V2 = `
CREATE INDEX IF NOT EXISTS content_project_source_ix ON content(project_id, source, chunk_index);
CREATE INDEX IF NOT EXISTS content_created_at_ix ON content(created_at);
CREATE INDEX IF NOT EXISTS events_project_session_ix ON events(project_id, session_id, kind, ts);
CREATE INDEX IF NOT EXISTS events_ts_ix ON events(ts);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
`;

/**
 * Applied in order. A step runs once per database and then bumps
 * `PRAGMA user_version`, so a file created by any older release upgrades in
 * place. Every step must be safe to run twice (IF NOT EXISTS): a second
 * process may read the version just before another one commits its migration.
 * Append new steps; never edit a released one.
 */
export const MIGRATIONS: readonly Migration[] = [
  { version: 1, sql: SCHEMA_V1 },
  { version: 2, sql: MIGRATION_V2 },
];

export const SCHEMA_VERSION: number = MIGRATIONS[MIGRATIONS.length - 1].version;

export function readMeta(db: Db, key: string): string | null {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string | null } | undefined;
  return row ? row.value : null;
}

export function writeMeta(db: Db, key: string, value: string): void {
  db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

export interface OpenDbHooks {
  /** Called once when this open applied migration steps, as `from → to`. */
  onMigrate?: (from: number, to: number) => void;
}

export async function openDb(path: string, hooks: OpenDbHooks = {}): Promise<Db | null> {
  let sqlite: SqliteModule;
  try {
    sqlite = (await import("node:sqlite")) as SqliteModule;
  } catch {
    return null;
  }
  if (typeof sqlite.DatabaseSync !== "function") {
    return null;
  }

  const raw = new sqlite.DatabaseSync(path);
  const db: Db = {
    exec: (sql) => raw.exec(sql),
    prepare: (sql) => raw.prepare(sql),
    ping: () => {
      try {
        raw.prepare("SELECT 1").get();
        return true;
      } catch {
        return false;
      }
    },
    close: () => raw.close(),
  };
  try {
    configure(db);
    migrate(db, hooks);
  } catch (error) {
    try {
      raw.close();
    } catch {
      // keep the original migration error
    }
    throw error;
  }
  return db;
}

function configure(db: Db): void {
  db.exec("PRAGMA busy_timeout=3000");
  db.exec("PRAGMA journal_mode=WAL");
}

function migrate(db: Db, hooks: OpenDbHooks): void {
  const start = readSchemaVersion(db);
  if (start >= SCHEMA_VERSION) {
    return;
  }
  db.exec("BEGIN IMMEDIATE");
  let current = start;
  try {
    // Read again under the write lock: another process may have migrated in between.
    current = readSchemaVersion(db);
    for (const step of MIGRATIONS) {
      if (step.version <= current) {
        continue;
      }
      db.exec(step.sql);
      db.exec(`PRAGMA user_version = ${step.version}`);
    }
    db.exec("COMMIT");
  } catch (error) {
    rollbackQuietly(db);
    throw error;
  }
  if (current < SCHEMA_VERSION && hooks.onMigrate) {
    try {
      hooks.onMigrate(current, SCHEMA_VERSION);
    } catch {
      // Observing a migration must never fail it.
    }
  }
}

function rollbackQuietly(db: Db): void {
  try {
    db.exec("ROLLBACK");
  } catch {
    // the original error is more useful than a rollback failure
  }
}

function readSchemaVersion(db: Db): number {
  try {
    const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
    return Number(row?.user_version ?? 0);
  } catch {
    return 0;
  }
}
