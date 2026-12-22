import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION, openDb, type Db } from "../src/db.ts";
import { ContentStore } from "../src/store.ts";

async function openTestDb(t: { after: (fn: () => void) => void }): Promise<Db> {
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-store-"));
  const db = await openDb(join(dir, "store.db"));
  assert.ok(db, "openDb returned null (node:sqlite unavailable)");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

function projectIdOf(db: Db, dir: string): number {
  const row = db.prepare("SELECT id FROM projects WHERE dir = ?").get(dir) as { id: number } | undefined;
  assert.ok(row, `no project row for ${dir}`);
  return Number(row.id);
}

function namesOfType(db: Db, type: string): string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = ?").all(type) as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

function insertEvent(db: Db, projectId: number, source: string, text: string): void {
  db.prepare(
    "INSERT INTO events (project_id, session_id, kind, text, source, tool, ok, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(projectId, "s1", "command", text, source, "bash", 1, Date.now());
}

test("openDb opens a WAL database with the content, events and FTS schema", async (t) => {
  const db = await openTestDb(t);
  assert.equal(db.ping(), true);

  const tables = namesOfType(db, "table");
  for (const name of ["projects", "content", "content_fts", "events", "events_fts"]) {
    assert.ok(tables.includes(name), `missing table ${name}`);
  }
  const triggers = namesOfType(db, "trigger");
  for (const name of ["content_ai", "content_ad", "events_ai", "events_ad"]) {
    assert.ok(triggers.includes(name), `missing trigger ${name}`);
  }
  const journal = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
  assert.equal(journal.journal_mode, "wal");
  const timeout = db.prepare("PRAGMA busy_timeout").get() as { timeout: number };
  assert.equal(Number(timeout.timeout), 3000);
  for (const name of [
    "content_project_source_ix",
    "content_created_at_ix",
    "events_project_session_ix",
    "events_ts_ix",
  ]) {
    assert.ok(namesOfType(db, "index").includes(name), `missing index ${name}`);
  }
  assert.ok(tables.includes("meta"), "missing table meta");
  const version = db.prepare("PRAGMA user_version").get() as { user_version: number };
  assert.equal(Number(version.user_version), SCHEMA_VERSION);
});

test("ping returns false after close instead of throwing", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-store-close-"));
  const db = await openDb(join(dir, "store.db"));
  assert.ok(db);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  db.close();
  assert.equal(db.ping(), false);
});

test("index chunks content and searchContent finds it", async (t) => {
  const db = await openTestDb(t);
  const store = new ContentStore(db, "/tmp/pi-ctx-project-index");
  const md = "## Alpha\nThis note contains a needle for search.\n\n## Beta\nNothing relevant here.";
  const result = store.index("notes", md);
  assert.equal(result.source, "notes");
  assert.equal(result.chunks, 2);
  assert.ok(result.bytes > 0);

  const hits = store.searchContent(["needle"]);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].kind, "content");
  assert.equal(hits[0].source, "notes");
  assert.equal(hits[0].chunkIndex, 0);
  assert.ok(hits[0].snippet.includes("needle"));
  assert.equal(typeof hits[0].rank, "number");
});

test("source filter restricts hits to that source", async (t) => {
  const db = await openTestDb(t);
  const store = new ContentStore(db, "/tmp/pi-ctx-project-filter");
  store.index("notes", "## Notes\nthe needle lives here");
  store.index("other", "## Other\nthe needle also lives here");

  const all = store.searchContent(["needle"]);
  assert.equal(all.length, 2);
  const filtered = store.searchContent(["needle"], { source: "notes" });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].source, "notes");
});

test("searchContent mode and/or combines queries", async (t) => {
  const db = await openTestDb(t);
  const store = new ContentStore(db, "/tmp/pi-ctx-project-mode");
  store.index("both", "## Both\nalpha beta together");
  store.index("alpha", "## Alpha\nalpha only");
  store.index("beta", "## Beta\nbeta only");

  const andHits = store.searchContent(["alpha", "beta"], { mode: "and" });
  assert.equal(andHits.length, 1);
  assert.equal(andHits[0].source, "both");

  const defaultHits = store.searchContent(["alpha", "beta"]);
  assert.equal(defaultHits.length, 1);
  assert.equal(defaultHits[0].source, "both");

  const orHits = store.searchContent(["alpha", "beta"], { mode: "or", limit: 10 });
  assert.equal(orHits.length, 3);
  assert.deepEqual(orHits.map((hit) => hit.source).sort(), ["alpha", "beta", "both"]);
});

test("searchContent does not drop CJK terms from mixed queries", async (t) => {
  const db = await openTestDb(t);
  const store = new ContentStore(db, "/tmp/pi-ctx-project-mixed");
  store.index("notes", "## 标题\n数据库 connection 说明");
  store.index("other", "## Other\nconnection only here");

  const hits = store.searchContent(["数据库 connection"]);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].source, "notes");

  const mixedAscii = store.searchContent(["数据库alpha"]);
  assert.deepEqual(mixedAscii, []);
});

test("searchContent falls back to LIKE for tokenless queries", async (t) => {
  const db = await openTestDb(t);
  const store = new ContentStore(db, "/tmp/pi-ctx-project-like");
  store.index("notes", "## Notes\nthe --- separator is used");
  store.index("other", "## Other\nno separator here");

  const hits = store.searchContent(["---"]);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].source, "notes");
  assert.ok(hits[0].snippet.includes("---"));

  const andHits = store.searchContent(["separator", "---"], { mode: "and" });
  assert.equal(andHits.length, 1);
  assert.equal(andHits[0].source, "notes");

  const likeSourceFiltered = store.searchContent(["---"], { source: "other" });
  assert.deepEqual(likeSourceFiltered, []);
});

test("searchContent returns [] for empty queries and never throws on hostile input", async (t) => {
  const db = await openTestDb(t);
  const store = new ContentStore(db, "/tmp/pi-ctx-project-hostile");
  store.index("notes", "## Notes\nplain content");

  assert.deepEqual(store.searchContent([]), []);
  assert.deepEqual(store.searchContent(["   "]), []);
  assert.deepEqual(store.searchContent(['"']), []);
  assert.deepEqual(store.searchContent(["* OR ("]), []);
});

test("searchContent finds CJK terms and slices a snippet around them", async (t) => {
  const db = await openTestDb(t);
  const store = new ContentStore(db, "/tmp/pi-ctx-project-cjk");
  store.index("notes", "## 标题\n数据库连接的方法说明");

  const hits = store.searchContent(["数据库"]);
  assert.equal(hits.length, 1);
  assert.ok(hits[0].snippet.includes("数据库"));
});

test("index ignores whitespace-only content", async (t) => {
  const db = await openTestDb(t);
  const store = new ContentStore(db, "/tmp/pi-ctx-project-empty");
  assert.deepEqual(store.index("empty", "   \n "), { source: "empty", chunks: 0, bytes: 0 });
  assert.equal(store.stats().chunks, 0);
});

test("purge('source') deletes that source's content and events, leaving others", async (t) => {
  const db = await openTestDb(t);
  const projectDir = "/tmp/pi-ctx-project-purge-source";
  const store = new ContentStore(db, projectDir);
  const indexed = store.index("notes", "## Notes\nzebraword lives here");
  store.index("keep", "## Keep\nkangarooword lives here");
  const projectId = projectIdOf(db, projectDir);
  insertEvent(db, projectId, "notes", "zebraword event");

  const result = store.purge("source", "notes");
  assert.equal(result.deleted, indexed.chunks + 1);
  assert.deepEqual(store.searchContent(["zebraword"]), []);
  assert.equal(store.searchContent(["kangarooword"]).length, 1);
  const events = db.prepare("SELECT count(*) AS n FROM events WHERE project_id = ?").get(projectId) as { n: number };
  assert.equal(Number(events.n), 0);
});

test("purge('source') without a target throws instead of deleting everything", async (t) => {
  const db = await openTestDb(t);
  const store = new ContentStore(db, "/tmp/pi-ctx-project-purge-target");
  store.index("notes", "## Notes\npayload");
  assert.throws(() => store.purge("source"), /target/);
  assert.equal(store.searchContent(["payload"]).length, 1);
});

test("purge('project') removes only this project's rows", async (t) => {
  const db = await openTestDb(t);
  const dirA = "/tmp/pi-ctx-project-a";
  const dirB = "/tmp/pi-ctx-project-b";
  const storeA = new ContentStore(db, dirA);
  const storeB = new ContentStore(db, dirB);
  const indexedA = storeA.index("notes", "## A\nprojectoneword");
  const indexedB = storeB.index("notes", "## B\nprojecttwoword");
  insertEvent(db, projectIdOf(db, dirA), "notes", "projectoneword event");
  insertEvent(db, projectIdOf(db, dirB), "notes", "projecttwoword event");

  const result = storeA.purge("project");
  assert.equal(result.deleted, indexedA.chunks + 1);
  assert.deepEqual(storeA.searchContent(["projectoneword"]), []);
  assert.equal(storeA.stats().chunks, 0);

  const hitsB = storeB.searchContent(["projecttwoword"]);
  assert.equal(hitsB.length, 1);
  assert.equal(hitsB[0].source, "notes");
  assert.equal(storeB.stats().chunks, indexedB.chunks);
  const eventsB = db
    .prepare("SELECT count(*) AS n FROM events WHERE project_id = ?")
    .get(projectIdOf(db, dirB)) as { n: number };
  assert.equal(Number(eventsB.n), 1);
});

test("purge('all') clears every project's rows", async (t) => {
  const db = await openTestDb(t);
  const storeA = new ContentStore(db, "/tmp/pi-ctx-project-all-a");
  const storeB = new ContentStore(db, "/tmp/pi-ctx-project-all-b");
  const indexedA = storeA.index("notes", "## A\nalloneword");
  const indexedB = storeB.index("notes", "## B\nalltwoword");

  const result = storeA.purge("all");
  assert.equal(result.deleted, indexedA.chunks + indexedB.chunks);
  assert.deepEqual(storeA.searchContent(["alloneword"]), []);
  assert.deepEqual(storeB.searchContent(["alltwoword"]), []);
});

test("index appends chunks to an existing source without losing prior rows", async (t) => {
  const db = await openTestDb(t);
  const store = new ContentStore(db, "/tmp/pi-ctx-project-append");
  const first = store.index("notes", "## One\nfirstpartword");
  const second = store.index("notes", "## Two\nsecondpartword");
  assert.equal(first.chunks, 1);
  assert.equal(second.chunks, 1);

  const firstHits = store.searchContent(["firstpartword"]);
  const secondHits = store.searchContent(["secondpartword"]);
  assert.equal(firstHits.length, 1);
  assert.equal(secondHits.length, 1);
  assert.equal(firstHits[0].chunkIndex, 0);
  assert.equal(secondHits[0].chunkIndex, 1);
  assert.equal(store.stats().chunks, 2);
  assert.equal(store.stats().sources, 1);
});

test("reopening an existing database keeps the schema and the stored rows", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-store-reopen-"));
  const path = join(dir, "store.db");
  const first = await openDb(path);
  assert.ok(first);
  const store = new ContentStore(first, "/tmp/pi-ctx-project-reopen");
  store.index("notes", "## Notes\nreopenword lives here");
  first.close();

  const second = await openDb(path);
  assert.ok(second);
  t.after(() => {
    second.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const reopened = new ContentStore(second, "/tmp/pi-ctx-project-reopen");
  const hits = reopened.searchContent(["reopenword"]);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].source, "notes");
  assert.equal(reopened.stats().chunks, 1);
});

test("20 concurrent index calls lose zero chunks", async (t) => {
  const db = await openTestDb(t);
  const store = new ContentStore(db, "/tmp/pi-ctx-project-concurrent");
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      Promise.resolve().then(() => store.index(`src-${i}`, `## S${i}\nbatchtoken mark${i}`)),
    ),
  );
  const total = results.reduce((sum, result) => sum + result.chunks, 0);
  assert.equal(total, 20);

  const stats = store.stats();
  assert.equal(stats.chunks, total);
  assert.equal(stats.sources, 20);
  const hits = store.searchContent(["batchtoken"], { limit: 50 });
  assert.equal(hits.length, 20);
});

test("two connections writing the same database lose zero chunks", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-store-files-"));
  const path = join(dir, "store.db");
  const dbA = await openDb(path);
  const dbB = await openDb(path);
  assert.ok(dbA && dbB);
  t.after(() => {
    dbA.close();
    dbB.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const projectDir = "/tmp/pi-ctx-project-files";
  const storeA = new ContentStore(dbA, projectDir);
  const storeB = new ContentStore(dbB, projectDir);

  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      Promise.resolve().then(() => {
        const store = i % 2 === 0 ? storeA : storeB;
        return store.index(`src-${i}`, `## S${i}\nfiletoken mark${i}`);
      }),
    ),
  );

  assert.equal(storeA.stats().chunks, 20);
  assert.equal(storeA.searchContent(["filetoken"], { limit: 50 }).length, 20);
  assert.equal(storeB.searchContent(["filetoken"], { limit: 50 }).length, 20);
});

test("index waits on a busy-timeout lock held by another connection and completes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-store-busy-"));
  const path = join(dir, "store.db");
  const dbA = await openDb(path);
  assert.ok(dbA);
  t.after(() => {
    dbA.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const storeA = new ContentStore(dbA, "/tmp/pi-ctx-project-busy");

  const holder = holdWriteLockInChild(path, 300);
  await holder.ready;
  const startedAt = Date.now();
  const result = storeA.index("notes", "## Notes\nbusywaitword lives here");
  const elapsedMs = Date.now() - startedAt;
  await holder.done;

  assert.equal(result.chunks, 1);
  assert.ok(elapsedMs >= 200, `index did not wait on the lock (elapsed ${elapsedMs}ms)`);
  assert.ok(elapsedMs < 2500, `index waited far past the lock release (elapsed ${elapsedMs}ms)`);
  assert.equal(storeA.stats().chunks, 1);
  assert.equal(storeA.searchContent(["busywaitword"]).length, 1);
});

function holdWriteLockInChild(path: string, holdMs: number): { ready: Promise<void>; done: Promise<void> } {
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA busy_timeout=3000");
    db.exec("BEGIN IMMEDIATE");
    process.stdout.write("locked\\n");
    setTimeout(() => {
      db.exec("COMMIT");
      db.close();
      process.exit(0);
    }, Number(process.argv[2]));
  `;
  const child = spawn(process.execPath, ["-e", script, path, String(holdMs)], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const ready = new Promise<void>((resolve, reject) => {
    let buffered = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffered += chunk.toString();
      if (buffered.includes("locked")) {
        resolve();
      }
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (!buffered.includes("locked")) {
        reject(new Error(`lock holder exited with code ${code} before locking`));
      }
    });
  });
  const done = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`lock holder exited with code ${code}`));
      }
    });
  });
  return { ready, done };
}

test("stats reports chunks, bytes, sources and event counts for this project", async (t) => {
  const db = await openTestDb(t);
  const projectDir = "/tmp/pi-ctx-project-stats";
  const store = new ContentStore(db, projectDir);
  const other = new ContentStore(db, "/tmp/pi-ctx-project-stats-other");
  const first = store.index("one", "## One\nfirst word");
  const second = store.index("two", "## Two\nsecond word\n\n## Three\nthird word");
  other.index("other", "## Other\nnot counted here");
  insertEvent(db, projectIdOf(db, projectDir), "notes", "stats event");

  const stats = store.stats();
  assert.equal(stats.chunks, first.chunks + second.chunks);
  assert.equal(stats.bytes, first.bytes + second.bytes);
  assert.equal(stats.sources, 2);
  assert.equal(stats.events, 1);
  assert.equal(stats.sessions, 1);
});

test("read returns all chunks of a source in order with totalChunks and bytes", async (t) => {
  const db = await openTestDb(t);
  const store = new ContentStore(db, "/tmp/pi-ctx-project-read");
  store.index("notes", "## Alpha\nThis note contains a needle for search.\n\n## Beta\nNothing relevant here.");

  const result = store.read("notes");
  assert.equal(result.source, "notes");
  assert.equal(result.totalChunks, 2);
  assert.equal(result.chunks.length, 2);
  assert.equal(result.chunks[0].chunkIndex, 0);
  assert.equal(result.chunks[1].chunkIndex, 1);
  assert.ok(result.chunks[0].text.includes("Alpha"));
  assert.ok(result.chunks[1].text.includes("Beta"));
  const expectedBytes = result.chunks.reduce((sum, c) => sum + Buffer.byteLength(c.text, "utf8"), 0);
  assert.equal(result.bytes, expectedBytes);
});

test("read with chunkIndex returns only that chunk but keeps the full totalChunks", async (t) => {
  const db = await openTestDb(t);
  const store = new ContentStore(db, "/tmp/pi-ctx-project-read-chunk");
  store.index("notes", "## Alpha\nfirst section text.\n\n## Beta\nsecond section text.");

  const result = store.read("notes", 1);
  assert.equal(result.totalChunks, 2);
  assert.equal(result.chunks.length, 1);
  assert.equal(result.chunks[0].chunkIndex, 1);
  assert.ok(result.chunks[0].text.includes("Beta"));
  assert.equal(result.bytes, Buffer.byteLength(result.chunks[0].text, "utf8"));
});

test("read of an unknown source returns an empty result", async (t) => {
  const db = await openTestDb(t);
  const store = new ContentStore(db, "/tmp/pi-ctx-project-read-unknown");
  store.index("notes", "## Notes\nsome content");

  const result = store.read("does-not-exist");
  assert.equal(result.source, "does-not-exist");
  assert.deepEqual(result.chunks, []);
  assert.equal(result.totalChunks, 0);
  assert.equal(result.bytes, 0);
});

test("read with an out-of-range chunkIndex returns no chunks but the real totalChunks", async (t) => {
  const db = await openTestDb(t);
  const store = new ContentStore(db, "/tmp/pi-ctx-project-read-range");
  store.index("notes", "## Alpha\nfirst.\n\n## Beta\nsecond.");

  const result = store.read("notes", 99);
  assert.deepEqual(result.chunks, []);
  assert.equal(result.totalChunks, 2);
  assert.equal(result.bytes, 0);
});

test("read reflects chunks appended to an existing source", async (t) => {
  const db = await openTestDb(t);
  const store = new ContentStore(db, "/tmp/pi-ctx-project-read-append");
  store.index("notes", "## One\nfirstpartword");
  store.index("notes", "## Two\nsecondpartword");

  const result = store.read("notes");
  assert.equal(result.totalChunks, 2);
  assert.equal(result.chunks.length, 2);
  assert.equal(result.chunks[0].chunkIndex, 0);
  assert.equal(result.chunks[1].chunkIndex, 1);
  assert.ok(result.chunks[1].text.includes("secondpartword"));
});

test("read is scoped to the project and does not leak another project's source", async (t) => {
  const db = await openTestDb(t);
  const storeA = new ContentStore(db, "/tmp/pi-ctx-project-read-a");
  const storeB = new ContentStore(db, "/tmp/pi-ctx-project-read-b");
  storeA.index("notes", "## A\nprojectoneword");

  const resultB = storeB.read("notes");
  assert.deepEqual(resultB.chunks, []);
  assert.equal(resultB.totalChunks, 0);
  assert.equal(storeA.read("notes").totalChunks, 1);
});
