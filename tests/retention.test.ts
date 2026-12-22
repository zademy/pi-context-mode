import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, readMeta, type Db } from "../src/db.ts";
import { LAST_PRUNE_KEY, PRUNE_INTERVAL_MS, pruneStore, storeBytes } from "../src/retention.ts";

const DAY_MS = 86_400_000;
const NOW = 1_800_000_000_000;

interface Fixture {
  db: Db;
  root: string;
  cacheDir: string;
  projectId: number;
}

async function fixture(t: TestContext): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), "pi-ctx-retention-"));
  const cacheDir = join(root, "cache");
  mkdirSync(cacheDir, { recursive: true });
  const db = await openDb(join(root, "store.db"));
  assert.ok(db, "openDb returned null (node:sqlite unavailable)");
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  db.exec("INSERT INTO projects (dir) VALUES ('/retention/project')");
  const row = db.prepare("SELECT id FROM projects WHERE dir = ?").get("/retention/project") as { id: number };
  return { db, root, cacheDir, projectId: Number(row.id) };
}

function addContent(f: Fixture, source: string, createdAt: number): void {
  f.db
    .prepare("INSERT INTO content (project_id, source, chunk_index, text, bytes, created_at) VALUES (?, ?, 0, ?, 10, ?)")
    .run(f.projectId, source, `text of ${source}`, createdAt);
}

function addEvent(f: Fixture, sessionId: string, ts: number): void {
  f.db
    .prepare(
      "INSERT INTO events (project_id, session_id, kind, text, source, tool, ok, ts) VALUES (?, ?, 'prompt', 'a prompt', 'user', NULL, NULL, ?)",
    )
    .run(f.projectId, sessionId, ts);
}

function count(f: Fixture, table: "content" | "events"): number {
  return Number((f.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
}

function sizeIfExists(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

test("pruneStore deletes content and events older than retentionDays and keeps the rest", async (t) => {
  const f = await fixture(t);
  addContent(f, "old", NOW - 40 * DAY_MS);
  addContent(f, "edge", NOW - 30 * DAY_MS - 1);
  addContent(f, "new", NOW - 5 * DAY_MS);
  addEvent(f, "s1", NOW - 40 * DAY_MS);
  addEvent(f, "s1", NOW - 5 * DAY_MS);

  const result = await pruneStore(f.db, { cacheDir: f.cacheDir, retentionDays: 30, now: NOW });

  assert.deepEqual(result, { skipped: false, contentDeleted: 2, eventsDeleted: 1, cacheDeleted: 0 });
  assert.equal(count(f, "content"), 1);
  assert.equal(count(f, "events"), 1);
  const fts = f.db.prepare("SELECT count(*) AS n FROM content_fts WHERE content_fts MATCH 'old'").get() as { n: number };
  assert.equal(Number(fts.n), 0, "the FTS rows of pruned content must go with them");
  assert.equal(readMeta(f.db, LAST_PRUNE_KEY), String(NOW));
});

test("retentionDays 0 keeps everything and records nothing", async (t) => {
  const f = await fixture(t);
  addContent(f, "old", NOW - 400 * DAY_MS);

  const result = await pruneStore(f.db, { cacheDir: f.cacheDir, retentionDays: 0, now: NOW });

  assert.equal(result.skipped, true);
  assert.equal(count(f, "content"), 1);
  assert.equal(readMeta(f.db, LAST_PRUNE_KEY), null);
});

test("a prune within the interval is skipped; afterwards it runs again", async (t) => {
  const f = await fixture(t);
  assert.equal(PRUNE_INTERVAL_MS, 6 * 3_600_000);

  const first = await pruneStore(f.db, { cacheDir: f.cacheDir, retentionDays: 30, now: NOW });
  assert.equal(first.skipped, false);

  const soon = await pruneStore(f.db, { cacheDir: f.cacheDir, retentionDays: 30, now: NOW + 3_600_000 });
  assert.equal(soon.skipped, true);

  addContent(f, "old", NOW - 40 * DAY_MS);
  const later = await pruneStore(f.db, { cacheDir: f.cacheDir, retentionDays: 30, now: NOW + PRUNE_INTERVAL_MS });
  assert.equal(later.skipped, false);
  assert.equal(later.contentDeleted, 1);
  assert.equal(count(f, "content"), 0);
  assert.equal(readMeta(f.db, LAST_PRUNE_KEY), String(NOW + PRUNE_INTERVAL_MS));
});

test("cache files older than the cutoff are removed; newer ones and other files stay", async (t) => {
  const f = await fixture(t);
  const oldFile = join(f.cacheDir, "old.json");
  const newFile = join(f.cacheDir, "new.json");
  const otherFile = join(f.cacheDir, "notes.txt");
  writeFileSync(oldFile, "{}", "utf8");
  writeFileSync(newFile, "{}", "utf8");
  writeFileSync(otherFile, "keep", "utf8");
  const past = new Date(NOW - 40 * DAY_MS);
  utimesSync(oldFile, past, past);
  utimesSync(otherFile, past, past);

  const result = await pruneStore(f.db, { cacheDir: f.cacheDir, retentionDays: 30, now: NOW });

  assert.equal(result.cacheDeleted, 1);
  await assert.rejects(readFile(oldFile, "utf8"), { code: "ENOENT" });
  assert.equal(await readFile(newFile, "utf8"), "{}");
  assert.equal(await readFile(otherFile, "utf8"), "keep");
});

test("leftover cache temp files are removed once they are older than a day", async (t) => {
  const f = await fixture(t);
  // writeCache renames <hash>.json.<pid>.<uuid>.tmp into place last; a crash
  // before the rename strands the temp file forever.
  const stale = join(f.cacheDir, "abc.json.4242.1111.tmp");
  const fresh = join(f.cacheDir, "abc.json.4242.2222.tmp");
  writeFileSync(stale, "{", "utf8");
  writeFileSync(fresh, "{", "utf8");
  const twoDaysAgo = new Date(NOW - 2 * DAY_MS);
  const oneHourAgo = new Date(NOW - 3_600_000);
  utimesSync(stale, twoDaysAgo, twoDaysAgo);
  utimesSync(fresh, oneHourAgo, oneHourAgo);

  const result = await pruneStore(f.db, { cacheDir: f.cacheDir, retentionDays: 30, now: NOW });

  assert.equal(result.cacheDeleted, 1);
  await assert.rejects(readFile(stale, "utf8"), { code: "ENOENT" });
  assert.equal(await readFile(fresh, "utf8"), "{", "a temp file younger than a day may belong to a fetch in flight");
});

test("a missing cache directory is fine; a broken meta table surfaces the error and rolls back", async (t) => {
  const f = await fixture(t);
  const missing = await pruneStore(f.db, { cacheDir: join(f.root, "nope", "cache"), retentionDays: 30, now: NOW });
  assert.equal(missing.cacheDeleted, 0);

  f.db.exec("DROP TABLE meta");
  await assert.rejects(pruneStore(f.db, { cacheDir: f.cacheDir, retentionDays: 30, now: NOW }), /no such table: meta/);
  // The store is usable right after the failure: no transaction was left open.
  addContent(f, "after", NOW);
  assert.equal(count(f, "content"), 1);
});

test("storeBytes counts store.db and its WAL only", async (t) => {
  // Synthetic files in their own directory: never touch the -shm index of a
  // live WAL database (SQLite memory-maps it and the process takes a SIGBUS).
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-storebytes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(storeBytes(join(dir, "never-created")), 0);
  assert.equal(storeBytes(dir), 0, "an empty directory has no store");

  writeFileSync(join(dir, "store.db"), "x".repeat(100), "utf8");
  writeFileSync(join(dir, "store.db-wal"), "x".repeat(10), "utf8");
  writeFileSync(join(dir, "store.db-shm"), "x".repeat(500), "utf8");
  writeFileSync(join(dir, "other.db"), "x".repeat(700), "utf8");
  assert.equal(storeBytes(dir), 110, "store.db + WAL; the -shm index and other files do not count");

  const f = await fixture(t);
  assert.equal(storeBytes(f.root), sizeIfExists(join(f.root, "store.db")) + sizeIfExists(join(f.root, "store.db-wal")));
  assert.ok(storeBytes(f.root) > 0, "an opened store must report a non-zero size");
});
