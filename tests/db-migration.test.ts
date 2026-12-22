import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIGRATIONS, SCHEMA_VERSION, openDb, readMeta, writeMeta, type Db } from "../src/db.ts";

interface TempStore {
  dir: string;
  path: string;
}

function tempPath(): TempStore {
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-migrate-"));
  return { dir, path: join(dir, "store.db") };
}

// One hook per test, closing every handle before removing the directory:
// SQLite on Windows opens files without FILE_SHARE_DELETE, so removing first
// fails with EBUSY (see CHANGELOG 0.1.2).
function cleanupAfter(t: TestContext, store: TempStore, ...handles: Db[]): void {
  t.after(() => {
    for (const handle of handles) {
      try {
        handle.close();
      } catch {
        // already closed by the test itself
      }
    }
    rmSync(store.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
}

function namesOfType(db: Db, type: string): string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = ?").all(type) as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

function scalar(db: Db, sql: string, ...params: unknown[]): number {
  const row = db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
  return Number(Object.values(row ?? { v: 0 })[0]);
}

const V2_INDEXES = [
  "content_project_source_ix",
  "content_created_at_ix",
  "events_project_session_ix",
  "events_ts_ix",
];

test("a 0.2.x database (schema v1 with rows) upgrades in place to the current version", async (t) => {
  const store = tempPath();

  // Build the legacy file exactly as 0.2.x left it: the v1 SQL and user_version 1.
  const sqlite = await import("node:sqlite");
  const legacy = new sqlite.DatabaseSync(store.path);
  legacy.exec(MIGRATIONS[0].sql);
  legacy.exec("PRAGMA user_version = 1");
  legacy.prepare("INSERT INTO projects (dir) VALUES (?)").run("/legacy/project");
  legacy
    .prepare("INSERT INTO content (project_id, source, chunk_index, text, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(1, "notes", 0, "legacyword lives here", 21, Date.now());
  legacy
    .prepare("INSERT INTO events (project_id, session_id, kind, text, source, tool, ok, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(1, "s1", "prompt", "legacy prompt", "user", null, null, Date.now());
  const legacyIndexes = (
    legacy.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>
  ).map((row) => row.name);
  for (const name of V2_INDEXES) {
    assert.equal(legacyIndexes.includes(name), false, `the legacy schema must not have ${name}`);
  }
  legacy.close();

  assert.equal(SCHEMA_VERSION, 2);
  const db = await openDb(store.path);
  assert.ok(db, "openDb returned null (node:sqlite unavailable)");

  assert.equal(scalar(db, "PRAGMA user_version"), SCHEMA_VERSION);
  assert.equal(scalar(db, "SELECT count(*) FROM content"), 1, "content rows must survive the migration");
  assert.equal(scalar(db, "SELECT count(*) FROM events"), 1, "event rows must survive the migration");
  assert.equal(
    scalar(db, "SELECT count(*) FROM content_fts WHERE content_fts MATCH 'legacyword'"),
    1,
    "the FTS index must still find the surviving row",
  );
  for (const name of V2_INDEXES) {
    assert.ok(namesOfType(db, "index").includes(name), `missing index ${name} after migration`);
  }
  assert.ok(namesOfType(db, "table").includes("meta"), "missing meta table after migration");
  db.close();

  // Reopening an up-to-date database neither re-applies nor fails.
  const again = await openDb(store.path);
  assert.ok(again);
  cleanupAfter(t, store, db, again);
  assert.equal(scalar(again, "PRAGMA user_version"), SCHEMA_VERSION);
  assert.equal(scalar(again, "SELECT count(*) FROM content"), 1);
  for (const name of V2_INDEXES) {
    assert.ok(namesOfType(again, "index").includes(name), `${name} must survive a reopen`);
  }
});

test("openDb reports a migration once as from → to, and never for an up-to-date store", async (t) => {
  const store = tempPath();
  const sqlite = await import("node:sqlite");
  const legacy = new sqlite.DatabaseSync(store.path);
  legacy.exec(MIGRATIONS[0].sql);
  legacy.exec("PRAGMA user_version = 1");
  legacy.close();

  const migrations: Array<[number, number]> = [];
  const db = await openDb(store.path, { onMigrate: (from, to) => migrations.push([from, to]) });
  assert.ok(db);
  assert.deepEqual(migrations, [[1, 2]]);

  const again: Array<[number, number]> = [];
  const reopened = await openDb(store.path, { onMigrate: (from, to) => again.push([from, to]) });
  assert.ok(reopened);
  cleanupAfter(t, store, db, reopened);
  assert.deepEqual(again, []);
});

test("a throwing onMigrate callback never fails the migration", async (t) => {
  const store = tempPath();
  const sqlite = await import("node:sqlite");
  const legacy = new sqlite.DatabaseSync(store.path);
  legacy.exec(MIGRATIONS[0].sql);
  legacy.exec("PRAGMA user_version = 1");
  legacy.close();

  const db = await openDb(store.path, {
    onMigrate: () => {
      throw new Error("logger exploded");
    },
  });
  assert.ok(db);
  cleanupAfter(t, store, db);
  assert.equal(scalar(db, "PRAGMA user_version"), SCHEMA_VERSION);
});

test("the hot queries use the new indexes", async (t) => {
  const store = tempPath();
  const db = await openDb(store.path);
  assert.ok(db);
  cleanupAfter(t, store, db);
  const now = Date.now();
  db.prepare("INSERT INTO projects (dir) VALUES (?)").run("/plan/project");
  const content = db.prepare(
    "INSERT INTO content (project_id, source, chunk_index, text, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  for (let i = 0; i < 50; i += 1) {
    content.run(1, `src-${i % 5}`, i, `plan word ${i}`, 12, now - i);
  }
  const event = db.prepare(
    "INSERT INTO events (project_id, session_id, kind, text, source, tool, ok, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (let i = 0; i < 50; i += 1) {
    event.run(1, `s-${i % 5}`, "command", `plan event ${i}`, "bash", "bash", 1, now - i);
  }

  const plan = (sql: string, ...params: unknown[]): string =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
      .map((row) => row.detail)
      .join(" | ");

  assert.match(plan("SELECT id FROM content WHERE project_id = ? AND source = ?", 1, "src-1"), /content_project_source_ix/);
  assert.match(
    plan("SELECT max(chunk_index) AS last FROM content WHERE project_id = ? AND source = ?", 1, "src-1"),
    /content_project_source_ix/,
  );
  assert.match(
    plan(
      "SELECT text FROM events WHERE project_id = ? AND session_id = ? AND kind = ? ORDER BY ts DESC, id DESC LIMIT 1",
      1,
      "s-1",
      "command",
    ),
    /events_project_session_ix/,
  );
  assert.match(plan("DELETE FROM events WHERE ts < ?", now - 1000), /events_ts_ix/);
  assert.match(plan("DELETE FROM content WHERE created_at < ?", now - 1000), /content_created_at_ix/);
});

test("meta helpers store, overwrite and report missing keys", async (t) => {
  const store = tempPath();
  const db = await openDb(store.path);
  assert.ok(db);
  cleanupAfter(t, store, db);
  assert.equal(readMeta(db, "last_prune_at"), null);
  writeMeta(db, "last_prune_at", "1000");
  assert.equal(readMeta(db, "last_prune_at"), "1000");
  writeMeta(db, "last_prune_at", "2000");
  assert.equal(readMeta(db, "last_prune_at"), "2000");
  assert.equal(scalar(db, "SELECT count(*) FROM meta"), 1);
});
