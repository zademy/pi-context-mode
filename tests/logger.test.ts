import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { appendFile, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LOG_FILE_PREFIX,
  Logger,
  MAX_PENDING_ENTRIES,
  countIssuesIn,
  issuesTodayIn,
  logFileName,
  pruneLogs,
} from "../src/logger.ts";

const DAY_MS = 86_400_000;

// Local-time constructor: the file name depends on the local date, so the test
// is independent of the machine's time zone.
const EVENING = () => new Date(2026, 11, 21, 20, 0, 0, 123);
const NEXT_DAY = () => new Date(2026, 11, 22, 8, 30, 0, 5);
const TODAY_FILE = `${LOG_FILE_PREFIX}2026-12-21.log`;

function makeDir(t: TestContext, prefix = "pi-ctx-logger-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

async function linesOf(file: string): Promise<string[]> {
  return (await readFile(file, "utf8")).split("\n").filter((line) => line !== "");
}

test("each entry is one line: local timestamp, padded level, label and message", async (t) => {
  const logDir = makeDir(t);
  const logger = new Logger({ logDir, now: EVENING });
  logger.info("load", "hello");
  logger.warn("store", "careful");
  logger.error("tool_result hook", new Error("boom"));
  await logger.flush();

  assert.equal(logger.todayFile(), join(logDir, TODAY_FILE));
  const lines = await linesOf(logger.todayFile());
  assert.ok(lines.length >= 4 && lines.length <= 3 + 6, `three entries plus the error's stack (${lines.length} lines)`);
  assert.match(lines[0], /^2026-12-21T20:00:00\.123[+-]\d{2}:\d{2}  INFO   load: hello$/);
  assert.match(lines[1], /^2026-12-21T20:00:00\.123[+-]\d{2}:\d{2}  WARN   store: careful$/);
  assert.match(lines[2], /^2026-12-21T20:00:00\.123[+-]\d{2}:\d{2}  ERROR  tool_result hook: boom$/);
  assert.ok(lines.slice(3).every((line) => line.startsWith("    at ")), `stack lines are indented: ${JSON.stringify(lines.slice(3))}`);
  assert.ok(lines.length <= 3 + 6, "at most six stack lines");
});

test("fields are appended as key=value and the session id prefixes the label", async (t) => {
  const logDir = makeDir(t);
  const logger = new Logger({ logDir, now: EVENING });
  logger.info("load", "loaded", { version: "0.4.0", depth: 2, ok: true, note: "two words" });
  logger.setSession("s-42");
  logger.info("session", "opened", { schema: 2 });
  await logger.flush();

  const lines = await linesOf(logger.todayFile());
  assert.match(
    lines[0],
    /^2026-12-21T20:00:00\.123[+-]\d{2}:\d{2}  INFO   load: loaded version=0\.4\.0 depth=2 ok=true note="two words"$/,
  );
  assert.match(lines[1], /^2026-12-21T20:00:00\.123[+-]\d{2}:\d{2}  INFO   \[s-42\]  session: opened schema=2$/);
});

test("entries below the configured level are dropped", async (t) => {
  const logDir = makeDir(t);
  const logger = new Logger({ logDir, level: "warn", now: EVENING });
  logger.info("load", "not written");
  logger.warn("store", "written");
  logger.error("hook", new Error("written"));
  await logger.flush();
  const lines = await linesOf(logger.todayFile());
  assert.match(lines[0], /  WARN   store: written$/);
  assert.match(lines[1], /  ERROR  hook: written$/);
  assert.equal(lines.some((line) => /  INFO   /.test(line)), false, "info is below the level");
  assert.ok(lines.length <= 2 + 6, `only the warn line and the error with its stack (${lines.length} lines)`);
});

test("an error records its message and at most six indented stack lines", async (t) => {
  const logDir = makeDir(t);
  const logger = new Logger({ logDir, now: EVENING });
  const deep = new Error("deep failure");
  deep.stack = ["Error: deep failure", ...Array.from({ length: 12 }, (_, i) => `    at frame${i} (file.ts:${i}:1)`)].join(
    "\n",
  );
  logger.error("tool_call hook", deep);
  await logger.flush();
  const lines = await linesOf(logger.todayFile());
  assert.equal(lines.length, 1 + 6, `stack capped at six lines, got ${lines.length - 1}`);
  assert.match(lines[1], /^ {4}at frame0 /);
  assert.match(lines[6], /^ {4}at frame5 /);
});

test("a non-Error thrown value is recorded as its text without a stack", async (t) => {
  const logDir = makeDir(t);
  const logger = new Logger({ logDir, now: EVENING });
  logger.error("hook", "just a string");
  logger.error("hook", { code: "X" });
  await logger.flush();
  const lines = await linesOf(logger.todayFile());
  assert.equal(lines.length, 2, "no stack for values that are not errors");
  assert.match(lines[0], /  ERROR  hook: just a string$/);
  assert.match(lines[1], /  ERROR  hook: \{"code":"X"\}$/);
});

test("long messages are truncated to maxLineChars", async (t) => {
  const logDir = makeDir(t);
  const logger = new Logger({ logDir, now: EVENING, maxLineChars: 50 });
  logger.warn("tool pi_ctx_execute", "x".repeat(5000));
  await logger.flush();
  const [line] = await linesOf(logger.todayFile());
  const message = line.slice(line.indexOf("tool pi_ctx_execute: ") + "tool pi_ctx_execute: ".length);
  assert.ok(message.length <= 50, `message is ${message.length} chars`);
  assert.ok(message.endsWith("…"), message);
});

test("once the day's file reaches maxFileBytes one closing line is written and the rest is dropped", async (t) => {
  const logDir = makeDir(t);
  const logger = new Logger({ logDir, now: EVENING, maxFileBytes: 400 });
  for (let i = 0; i < 50; i += 1) {
    logger.warn("tool_call hook", `failure number ${i} ${"y".repeat(40)}`);
  }
  await logger.flush();
  const text = await readFile(logger.todayFile(), "utf8");
  const lines = text.split("\n").filter((line) => line !== "");
  assert.ok(lines.length < 10, `file should stop early, got ${lines.length} lines`);
  assert.ok(Buffer.byteLength(text, "utf8") <= 400 + 200, `file is ${Buffer.byteLength(text, "utf8")} bytes`);
  assert.match(lines[lines.length - 1], /log file reached its \d+ byte cap; further entries are dropped until the next day/);
  assert.equal(lines.some((line) => line.includes("failure number 49")), false);
});

test("a new local day starts a new file and lifts the cap", async (t) => {
  const logDir = makeDir(t);
  let current = EVENING;
  const logger = new Logger({ logDir, now: () => current(), maxFileBytes: 300 });
  for (let i = 0; i < 20; i += 1) {
    logger.warn("hook", `day one failure ${i} ${"z".repeat(40)}`);
  }
  current = NEXT_DAY;
  logger.info("session", "a new day");
  await logger.flush();

  const files = (await readdir(logDir)).sort();
  assert.deepEqual(files, [TODAY_FILE, `${LOG_FILE_PREFIX}2026-12-22.log`]);
  assert.equal(logger.todayFile(), join(logDir, `${LOG_FILE_PREFIX}2026-12-22.log`));
  assert.match((await linesOf(logger.todayFile()))[0], /^2026-12-22T08:30:00\.005[+-]\d{2}:\d{2}  INFO   session: a new day$/);
});

test("a message with newlines, tabs or control characters is flattened to one line", async (t) => {
  const logDir = makeDir(t);
  const logger = new Logger({ logDir, now: EVENING });
  logger.warn("tool pi_ctx_execute", "exit code 3\nfirst output line\r\nsecond\ttabbed\u0000nul");
  logger.error("hook", new Error("multi\nline message"));
  await logger.flush();
  const text = await readFile(logger.todayFile(), "utf8");
  const lines = text.split("\n").filter((line) => line !== "");
  const entries = lines.filter((line) => !line.startsWith("    "));
  assert.equal(entries.length, 2, `one entry line each; stack lines are indented (${lines.length} lines total)`);
  assert.match(entries[0], /^2026-12-21T20:00:00\.123[+-]\d{2}:\d{2}  WARN   tool pi_ctx_execute: exit code 3 first output line second tabbed nul$/);
  assert.match(entries[1], /  ERROR  hook: multi line message$/);
  assert.equal(/[\r\n\t\u0000]/.test(lines.join("")), false);
  assert.equal(logger.countTodayIssues(), 2);
});

test("two loggers on the same day file keep lines whole, in order per writer, and share the cap", async (t) => {
  const logDir = makeDir(t);
  const first = new Logger({ logDir, now: EVENING, maxFileBytes: 900 });
  const second = new Logger({ logDir, now: EVENING, maxFileBytes: 900 });
  first.setSession("p1");
  second.setSession("p2");
  for (let i = 0; i < 6; i += 1) {
    first.warn("p1", `entry ${i} ${"a".repeat(30)}`);
    second.warn("p2", `entry ${i} ${"b".repeat(30)}`);
  }
  await Promise.all([first.flush(), second.flush()]);

  const text = await readFile(join(logDir, TODAY_FILE), "utf8");
  const lines = text.split("\n").filter((line) => line !== "");
  for (const line of lines) {
    assert.match(line, /^\S+  (WARN|INFO)   (\[p[12]\]  )?[\w ]+: /, `whole line: ${JSON.stringify(line)}`);
  }
  const perWriter = (id: string) =>
    lines
      .filter((line) => line.includes(`[${id}]`))
      .map((line) => Number(/entry (\d)/.exec(line)?.[1]))
      .filter((n) => !Number.isNaN(n));
  assert.deepEqual(perWriter("p1"), perWriter("p1").slice().sort((a, b) => a - b), "p1 entries stay in order");
  assert.deepEqual(perWriter("p2"), perWriter("p2").slice().sort((a, b) => a - b), "p2 entries stay in order");
  // Both writers count each other's bytes: the file stops near the cap instead
  // of growing to two caps.
  assert.ok(Buffer.byteLength(text, "utf8") <= 900 + 400, `file is ${Buffer.byteLength(text, "utf8")} bytes`);
  assert.match(lines[lines.length - 1], /log file reached its \d+ byte cap/);
});

test("a removed log directory is recreated on the next write", async (t) => {
  const root = makeDir(t);
  const logDir = join(root, "logs");
  const logger = new Logger({ logDir, now: EVENING });
  logger.info("session", "before");
  await logger.flush();
  rmSync(logDir, { recursive: true, force: true });

  logger.info("session", "after");
  await logger.flush();

  const lines = await linesOf(join(logDir, TODAY_FILE));
  assert.equal(lines.length, 1, `only the entry written after the folder came back: ${JSON.stringify(lines)}`);
  assert.ok(lines[0].endsWith("INFO   session: after"), lines[0]);
});

test("entries past the pending limit are dropped while a write stalls, and flush gives up after two seconds", async (t) => {
  const logDir = makeDir(t);
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let stalling = true;
  const logger = new Logger({
    logDir,
    now: EVENING,
    // The first write hangs until released; a disk that stalls.
    sink: async (file, text) => {
      if (stalling) {
        stalling = false;
        await gate;
      }
      await appendFile(file, text, "utf8");
    },
  });
  logger.info("tool", "the entry that stalls");
  for (let i = 0; i < 3000; i += 1) {
    logger.info("tool", `queued ${i}`);
  }

  const started = Date.now();
  await logger.flush();
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 1900 && elapsed < 2600, `flush gives up after about two seconds (${elapsed} ms)`);
  assert.equal(logger.droppedPending, 3001 - MAX_PENDING_ENTRIES, "only a bounded number of entries is held in memory");

  release();
  await logger.flush();
  assert.equal((await linesOf(logger.todayFile())).length, MAX_PENDING_ENTRIES);
});

test("many entries are written in order and flush waits for all of them", async (t) => {
  const logDir = makeDir(t);
  const logger = new Logger({ logDir, now: EVENING });
  for (let i = 0; i < 50; i += 1) {
    logger.info("tool", `entry ${i}`);
  }
  await logger.flush();
  const lines = await linesOf(logger.todayFile());
  assert.equal(lines.length, 50);
  assert.deepEqual(
    lines.map((line) => line.slice(line.lastIndexOf("entry ") + 6)),
    Array.from({ length: 50 }, (_, i) => String(i)),
  );
});

test("an unusable log directory never throws and flush resolves", async (t) => {
  const root = makeDir(t);
  const blocked = join(root, "not-a-directory");
  writeFileSync(blocked, "file", "utf8");
  const logger = new Logger({ logDir: join(blocked, "logs"), now: EVENING });
  assert.doesNotThrow(() => {
    logger.info("load", "nothing will be written");
    logger.error("hook", new Error("still silent"));
  });
  await logger.flush();
  assert.equal(await readFile(blocked, "utf8"), "file");
});

test("logFileName uses the local date", () => {
  assert.equal(logFileName(new Date(2026, 0, 5, 23, 59)), `${LOG_FILE_PREFIX}2026-01-05.log`);
});

test("countTodayIssues counts ERROR and WARN lines of today's file and is null without a file", async (t) => {
  const logDir = makeDir(t);
  const logger = new Logger({ logDir, now: EVENING });
  assert.equal(logger.countTodayIssues(), null);
  logger.error("a", new Error("one"));
  logger.warn("b", "a warning counts as a problem too");
  logger.info("c", "not a problem");
  logger.error("d", new Error("two"));
  await logger.flush();
  assert.equal(logger.countTodayIssues(), 3);
  assert.equal(countIssuesIn(join(logDir, "missing.log")), null);
});

test("issuesTodayIn is null when today's file cannot be read at all", async (t) => {
  const logDir = makeDir(t);
  const logger = new Logger({ logDir, now: EVENING });
  assert.equal(issuesTodayIn(logDir), null, "no file yet");
  // A directory where the file should be: reading it fails with EISDIR, not ENOENT.
  mkdirSync(logger.todayFile(), { recursive: true });
  assert.equal(issuesTodayIn(logDir), null, "any read error means \"unknown\", never a thrown error");
  assert.equal(countIssuesIn(logger.todayFile()), null);
});

test("pruneLogs deletes day files older than retentionDays and keeps the rest", async (t) => {
  const logDir = makeDir(t);
  const old = join(logDir, `${LOG_FILE_PREFIX}2026-12-01.log`);
  const recent = join(logDir, `${LOG_FILE_PREFIX}2026-12-19.log`);
  const other = join(logDir, "notes.txt");
  for (const file of [old, recent, other]) {
    await writeFile(file, "line\n", "utf8");
  }
  const now = EVENING();
  const past = new Date(now.getTime() - 15 * DAY_MS);
  utimesSync(old, past, past);
  utimesSync(other, past, past);

  assert.equal(await pruneLogs(logDir, 7, now), 1);
  assert.deepEqual((await readdir(logDir)).sort(), ["notes.txt", `${LOG_FILE_PREFIX}2026-12-19.log`]);
  assert.equal(await pruneLogs(logDir, 0, now), 0, "0 keeps everything");
  assert.equal(await pruneLogs(join(logDir, "missing"), 7, now), 0, "a missing folder is fine");
});
