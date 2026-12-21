import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.ts";
import { ContentStore } from "../src/store.ts";
import { SessionLog } from "../src/session.ts";
import { searchAll } from "../src/search.ts";

async function openTestDb(t: { after: (fn: () => void) => void }): Promise<Db> {
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-session-"));
  const db = await openDb(join(dir, "store.db"));
  assert.ok(db, "openDb returned null (node:sqlite unavailable)");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

function projectIdOf(db: Db, projectDir: string): number {
  const row = db.prepare("SELECT id FROM projects WHERE dir = ?").get(projectDir) as { id: number } | undefined;
  assert.ok(row, `no project row for ${projectDir}`);
  return Number(row.id);
}

function insertRawEvent(
  db: Db,
  projectDir: string,
  event: { sessionId: string; kind: string; text: string; ts: number; source?: string | null },
): void {
  db.prepare(
    "INSERT INTO events (project_id, session_id, kind, text, source, tool, ok, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(projectIdOf(db, projectDir), event.sessionId, event.kind, event.text, event.source ?? null, null, 1, event.ts);
}

test("snapshot lists the latest prompt first, then files and recent errors", async (t) => {
  const db = await openTestDb(t);
  const log = new SessionLog(db, "/tmp/pi-ctx-session-snapshot");
  log.record("s1", "prompt", "first prompt about grep");
  log.record("s1", "file_edit", "src/a.ts");
  log.record("s1", "prompt", "latest prompt fixing the timeout");
  log.record("s1", "file_edit", "src/b.ts");
  log.record("s1", "error", "TypeError: boom");

  const snapshot = log.snapshot("s1");
  const lines = snapshot.split("\n");
  assert.equal(lines[0], "## What was in flight");
  assert.equal(lines[1], "- Last prompt: latest prompt fixing the timeout");
  assert.equal(lines[2], "- Files touched: src/b.ts, src/a.ts");
  assert.equal(lines[3], "- Recent errors: TypeError: boom");
  assert.equal(lines.length, 4);
  assert.ok(!snapshot.includes("first prompt"));
});

test("snapshot is empty for an unknown session and for a session with only commands", async (t) => {
  const db = await openTestDb(t);
  const log = new SessionLog(db, "/tmp/pi-ctx-session-empty");
  assert.equal(log.snapshot("nobody"), "");

  log.record("s1", "command", "npm test");
  assert.equal(log.snapshot("s1"), "");
});

test("snapshot collapses whitespace, truncates prompts and omits empty lines", async (t) => {
  const db = await openTestDb(t);
  const log = new SessionLog(db, "/tmp/pi-ctx-session-truncate");
  const prompt = `line one\n  line two ${"x".repeat(400)}`;
  log.record("s1", "prompt", prompt);

  const snapshot = log.snapshot("s1");
  const lines = snapshot.split("\n");
  assert.equal(lines.length, 2);
  assert.equal(lines[0], "## What was in flight");
  assert.ok(lines[1].startsWith("- Last prompt: line one line two "));
  assert.ok(lines[1].length <= "- Last prompt: ".length + 200);
});

test("snapshot honors the files and errors limits", async (t) => {
  const db = await openTestDb(t);
  const log = new SessionLog(db, "/tmp/pi-ctx-session-limits");
  log.record("s1", "file_edit", "src/a.ts");
  log.record("s1", "file_edit", "src/b.ts");
  log.record("s1", "file_edit", "src/c.ts");
  log.record("s1", "file_edit", "src/b.ts");
  log.record("s1", "error", "first failure");
  log.record("s1", "error", "second failure");

  const snapshot = log.snapshot("s1", { files: 2, errors: 1 });
  const lines = snapshot.split("\n");
  assert.equal(lines[1], "- Files touched: src/b.ts, src/c.ts");
  assert.equal(lines[2], "- Recent errors: second failure");
});

test("snapshot only reads events of the requested session", async (t) => {
  const db = await openTestDb(t);
  const log = new SessionLog(db, "/tmp/pi-ctx-session-sessions");
  log.record("s1", "prompt", "prompt from s1");
  log.record("s1", "file_edit", "src/s1.ts");
  log.record("s2", "prompt", "prompt from s2");

  assert.equal(log.snapshot("s1"), "## What was in flight\n- Last prompt: prompt from s1\n- Files touched: src/s1.ts");
  assert.equal(log.snapshot("s2"), "## What was in flight\n- Last prompt: prompt from s2");
});

test("searchEvents scopes to the session when asked and spans sessions otherwise", async (t) => {
  const db = await openTestDb(t);
  const log = new SessionLog(db, "/tmp/pi-ctx-session-scope");
  log.record("s1", "error", "timeout connecting to the database", { source: "bash", tool: "bash", ok: false });
  log.record("s2", "error", "timeout in the worker pool");
  log.record("s1", "prompt", "unrelated prompt");

  const onlyS1 = log.searchEvents(["timeout"], { session: "s1" });
  assert.equal(onlyS1.length, 1);
  assert.equal(onlyS1[0].kind, "event");
  assert.equal(onlyS1[0].sessionId, "s1");
  assert.equal(onlyS1[0].source, "bash");
  assert.equal(typeof onlyS1[0].ts, "number");
  assert.equal(typeof onlyS1[0].rank, "number");
  assert.ok(onlyS1[0].snippet.includes("timeout"));

  const both = log.searchEvents(["timeout"]);
  assert.deepEqual(both.map((hit) => hit.sessionId).sort(), ["s1", "s2"]);
});

test("searchEvents falls back to LIKE for tokenless queries and ignores empty ones", async (t) => {
  const db = await openTestDb(t);
  const log = new SessionLog(db, "/tmp/pi-ctx-session-like");
  log.record("s1", "error", "the --- separator broke the build");

  const hits = log.searchEvents(["---"]);
  assert.equal(hits.length, 1);
  assert.ok(hits[0].snippet.includes("---"));
  assert.deepEqual(log.searchEvents([]), []);
  assert.deepEqual(log.searchEvents(["   "]), []);
  assert.deepEqual(log.searchEvents(['"']), []);
});

test("timeline returns events newest first, optionally scoped to a session", async (t) => {
  const db = await openTestDb(t);
  const projectDir = "/tmp/pi-ctx-session-timeline";
  const log = new SessionLog(db, projectDir);
  log.record("s1", "prompt", "zzz first");
  log.record("s1", "command", "zzz second");
  log.record("s2", "prompt", "zzz third");

  const all = log.timeline();
  assert.deepEqual(all.map((hit) => hit.snippet), ["zzz third", "zzz second", "zzz first"]);
  assert.ok(all.every((hit) => hit.kind === "event"));
  assert.equal(typeof all[0].ts, "number");

  const s1 = log.timeline({ session: "s1" });
  assert.deepEqual(s1.map((hit) => hit.snippet), ["zzz second", "zzz first"]);
  assert.equal(log.timeline({ limit: 1 }).length, 1);

  // A late-inserted row with an older timestamp must sort behind newer events.
  insertRawEvent(db, projectDir, {
    sessionId: "s1",
    kind: "error",
    text: "zzz older",
    ts: all[0].ts! - 60_000,
  });
  assert.deepEqual(log.timeline({ session: "s1" }).map((hit) => hit.snippet), ["zzz second", "zzz first", "zzz older"]);
});

test("sessionCount counts distinct sessions for the project only", async (t) => {
  const db = await openTestDb(t);
  const logA = new SessionLog(db, "/tmp/pi-ctx-session-count-a");
  const logB = new SessionLog(db, "/tmp/pi-ctx-session-count-b");
  assert.equal(logA.sessionCount(), 0);

  logA.record("s1", "prompt", "one");
  logA.record("s1", "error", "boom");
  logA.record("s2", "prompt", "two");
  logB.record("s9", "prompt", "other project");

  assert.equal(logA.sessionCount(), 2);
  assert.equal(logB.sessionCount(), 1);
  assert.deepEqual(logB.searchEvents(["one"]), []);
  assert.deepEqual(logB.timeline().map((hit) => hit.sessionId), ["s9"]);
});

test("20 concurrent record calls all land", async (t) => {
  const db = await openTestDb(t);
  const log = new SessionLog(db, "/tmp/pi-ctx-session-concurrent");
  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      Promise.resolve().then(() => log.record("s1", "command", `batchtoken mark${i}`, { tool: "bash", ok: true })),
    ),
  );

  assert.equal(log.sessionCount(), 1);
  assert.equal(log.timeline({ limit: 50 }).length, 20);
  assert.equal(log.searchEvents(["batchtoken"], { limit: 50 }).length, 20);
});

test("two connections recording the same database lose zero events", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-session-files-"));
  const path = join(dir, "store.db");
  const dbA = await openDb(path);
  const dbB = await openDb(path);
  assert.ok(dbA && dbB);
  t.after(() => {
    dbA.close();
    dbB.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const projectDir = "/tmp/pi-ctx-session-files";
  const logA = new SessionLog(dbA, projectDir);
  const logB = new SessionLog(dbB, projectDir);

  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      Promise.resolve().then(() => {
        const log = i % 2 === 0 ? logA : logB;
        log.record("s1", "command", `fileevent mark${i}`, { tool: "bash", ok: true });
      }),
    ),
  );

  assert.equal(logA.timeline({ limit: 50 }).length, 20);
  assert.equal(logB.searchEvents(["fileevent"], { limit: 50 }).length, 20);
  assert.equal(logA.sessionCount(), 1);
});

test("searchAll returns content and event hits together sorted by rank", async (t) => {
  const db = await openTestDb(t);
  const projectDir = "/tmp/pi-ctx-session-searchall";
  const store = new ContentStore(db, projectDir);
  const log = new SessionLog(db, projectDir);
  store.index("notes", "## Notes\ntimeout handling lives in this note");
  log.record("s1", "error", "timeout in the worker");

  const hits = searchAll(store, log, ["timeout"]);
  assert.equal(hits.length, 2);
  const content = hits.find((hit) => hit.kind === "content");
  const event = hits.find((hit) => hit.kind === "event");
  assert.ok(content, "missing content hit");
  assert.ok(event, "missing event hit");
  assert.equal(content.source, "notes");
  assert.equal(event.sessionId, "s1");
  assert.equal(typeof event.ts, "number");
  for (let i = 0; i + 1 < hits.length; i += 1) {
    assert.ok(hits[i].rank <= hits[i + 1].rank, "hits are not sorted by rank ascending");
  }
});

test("searchAll timeline sort orders events newest first and leaves content hits last", async (t) => {
  const db = await openTestDb(t);
  const projectDir = "/tmp/pi-ctx-session-searchall-timeline";
  const store = new ContentStore(db, projectDir);
  const log = new SessionLog(db, projectDir);
  store.index("notes", "## Notes\ntimeout handling lives in this note");
  insertRawEvent(db, projectDir, { sessionId: "s1", kind: "error", text: "timeout older", ts: 1_000 });
  log.record("s1", "error", "timeout newer");

  const hits = searchAll(store, log, ["timeout"], { sort: "timeline" });
  assert.deepEqual(hits.map((hit) => hit.kind), ["event", "event", "content"]);
  assert.equal(hits[0].snippet, "timeout newer");
  assert.equal(hits[1].snippet, "timeout older");
  assert.ok(hits[0].ts! >= hits[1].ts!);
});

test("searchAll dedupes identical hits and respects limit and source", async (t) => {
  const db = await openTestDb(t);
  const projectDir = "/tmp/pi-ctx-session-searchall-dedupe";
  const store = new ContentStore(db, projectDir);
  const log = new SessionLog(db, projectDir);
  store.index("notes", "## Notes\ntimeout handling lives in this note");
  store.index("other", "## Other\ntimeout handling lives in this other note");
  insertRawEvent(db, projectDir, { sessionId: "s1", kind: "error", text: "timeout in the worker", ts: 5_000 });
  insertRawEvent(db, projectDir, { sessionId: "s1", kind: "error", text: "timeout in the worker", ts: 5_000 });

  const deduped = searchAll(store, log, ["timeout"], { limit: 20 });
  assert.equal(deduped.filter((hit) => hit.kind === "event").length, 1);
  assert.equal(deduped.length, 3);

  const limited = searchAll(store, log, ["timeout"], { limit: 2 });
  assert.equal(limited.length, 2);

  const filtered = searchAll(store, log, ["timeout"], { source: "notes", limit: 20 });
  const content = filtered.filter((hit) => hit.kind === "content");
  assert.equal(content.length, 1);
  assert.equal(content[0].source, "notes");
});

test("searchAll degrades to empty results on missing or hostile input", async (t) => {
  const db = await openTestDb(t);
  const projectDir = "/tmp/pi-ctx-session-searchall-empty";
  const store = new ContentStore(db, projectDir);
  const log = new SessionLog(db, projectDir);
  store.index("notes", "## Notes\ntimeout handling lives in this note");

  assert.deepEqual(searchAll(store, log, []), []);
  assert.deepEqual(searchAll(store, log, ["   "]), []);
  assert.deepEqual(searchAll(store, log, ['"* OR (']), []);
  assert.deepEqual(searchAll(store, log, undefined as unknown as string[]), []);
});
