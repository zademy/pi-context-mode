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

export const SCHEMA_VERSION = 1;

const SCHEMA_SQL = `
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

export async function openDb(path: string): Promise<Db | null> {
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
    migrate(db);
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

function migrate(db: Db): void {
  if (readSchemaVersion(db) >= SCHEMA_VERSION) {
    return;
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(SCHEMA_SQL);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec("COMMIT");
  } catch (error) {
    rollbackQuietly(db);
    throw error;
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
