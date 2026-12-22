import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_CONFIG, type Config } from "../src/config.ts";
import { openDb, type Db } from "../src/db.ts";
import { SessionLog } from "../src/session.ts";
import { ContentStore } from "../src/store.ts";
import type { ToolEnv, ToolResult } from "../src/types.ts";
import { runExecute, runExecuteFile } from "../src/tools/execute.ts";
import { runBatch } from "../src/tools/batch.ts";
import { runFetch, runIndex, runSearch } from "../src/tools/index.ts";
import { runDoctor, runPurge, runStats } from "../src/tools/admin.ts";
import { runGet } from "../src/tools/get.ts";
import { compactText } from "../src/compress.ts";
import { TOOL_DESCRIPTIONS, TOOL_GUIDELINES, TOOL_NAMES, TOOL_SNIPPETS } from "../src/tools/meta.ts";

async function waitForFile(path: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (existsSync(path)) return;
    await new Promise((wake) => setTimeout(wake, 20));
  }
  throw new Error(`timed out waiting for ${path}`);
}

async function isAlive(pid: number): Promise<boolean> {
  for (let i = 0; i < 50; i += 1) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return false;
      if (code === "EPERM") return true;
      throw err;
    }
    await new Promise((wake) => setTimeout(wake, 20));
  }
  return true;
}

async function makeEnv(t: TestContext, overrides: Partial<Config> = {}): Promise<ToolEnv> {
  const root = mkdtempSync(join(tmpdir(), "pi-ctx-tools-"));
  const dataDir = join(root, "data");
  const projectDir = join(root, "project");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  const db = await openDb(join(dataDir, "store.db"));
  assert.ok(db, "openDb returned null (node:sqlite unavailable)");
  const store = new ContentStore(db, projectDir);
  const sessions = new SessionLog(db, projectDir);
  const config: Config = { ...DEFAULT_CONFIG, dataDir, ...overrides };
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    config,
    projectDir,
    sessionId: "session-1",
    store,
    sessions,
    db,
    mcpConfigPath: join(dataDir, "mcp.json"),
    runtimes: { javascript: "node", shell: "bash" },
  };
}

test("TOOL_NAMES lists the ten pi_ctx_* tools and meta covers each", () => {
  assert.deepEqual([...TOOL_NAMES], [
    "pi_ctx_execute",
    "pi_ctx_execute_file",
    "pi_ctx_batch_execute",
    "pi_ctx_index",
    "pi_ctx_search",
    "pi_ctx_get",
    "pi_ctx_fetch_and_index",
    "pi_ctx_stats",
    "pi_ctx_doctor",
    "pi_ctx_purge",
  ]);
  for (const name of TOOL_NAMES) {
    assert.ok(TOOL_DESCRIPTIONS[name].trim().length > 0, `${name} needs a description`);
    assert.ok(TOOL_SNIPPETS[name].trim().length > 0, `${name} needs a snippet`);
    assert.equal(TOOL_SNIPPETS[name].includes("\n"), false, `${name} snippet must be one line`);
    assert.ok(Array.isArray(TOOL_GUIDELINES[name]) && TOOL_GUIDELINES[name].length > 0, `${name} needs guidelines`);
  }
  const meta = JSON.stringify({ TOOL_NAMES, TOOL_DESCRIPTIONS, TOOL_SNIPPETS, TOOL_GUIDELINES });
  assert.equal(/open_ctx_|pi-ctx-/.test(meta), false, "no open_ctx_* or pi-ctx-* tool names");
});

test("runExecute runs javascript and returns its stdout", async (t) => {
  const env = await makeEnv(t);
  const result = await runExecute({ language: "javascript", code: "console.log(1+1)" }, env);
  assert.equal(result.isError, undefined, result.text);
  assert.match(result.text, /\b2\b/);
});

test("runExecute missing code is an error mentioning code", async (t) => {
  const env = await makeEnv(t);
  const result = await runExecute({ language: "javascript" }, env);
  assert.equal(result.isError, true);
  assert.match(result.text, /pi_ctx_execute:/);
  assert.match(result.text, /code/);
});

test("runExecute rejects missing or unsupported languages", async (t) => {
  const env = await makeEnv(t);
  const missing = await runExecute({ code: "console.log(1)" }, env);
  assert.equal(missing.isError, true);
  assert.match(missing.text, /language/);
  const bad = await runExecute({ language: "cobol", code: "display 1" }, env);
  assert.equal(bad.isError, true);
  assert.match(bad.text, /cobol/);
  assert.match(bad.text, /javascript/);
});

test("runExecute truncates stdout with an explicit truncation marker", async (t) => {
  const env = await makeEnv(t, { maxOutputBytes: 100, indexThresholdBytes: 5000 });
  const result = await runExecute({ language: "javascript", code: 'console.log("A".repeat(500))' }, env);
  assert.equal(result.isError, undefined, result.text);
  assert.match(result.text, /…\[truncated \d+ bytes\]/);
  assert.ok(Buffer.byteLength(result.text, "utf8") < 400, `text should be truncated: ${result.text.length}`);
});

test("runExecute auto-indexes output over indexThresholdBytes and notes the source", async (t) => {
  const env = await makeEnv(t, { indexThresholdBytes: 50 });
  const code = 'console.log("zzuniquetoken " + "padding ".repeat(12))';
  const result = await runExecute({ language: "javascript", code }, env);
  assert.equal(result.isError, undefined, result.text);
  const match = /Full output indexed as source "(out:javascript:\d+)"/.exec(result.text);
  assert.ok(match, `expected indexed source note in: ${result.text}`);
  const source = match[1];
  const found = await runSearch({ queries: "zzuniquetoken", source }, env);
  assert.equal(found.isError, undefined, found.text);
  assert.match(found.text, /\[content\] out:javascript:\d+ — /);
  assert.match(found.text, /zzuniquetoken/);
});

test("runExecute reports timeout and non-zero exit as errors", async (t) => {
  const env = await makeEnv(t);
  const timedOut = await runExecute(
    { language: "javascript", code: "setTimeout(() => {}, 5000)", timeout_ms: 200 },
    env,
  );
  assert.equal(timedOut.isError, true);
  assert.match(timedOut.text, /timed out/);

  const failing = await runExecute({ language: "javascript", code: 'console.error("boom"); process.exit(3)' }, env);
  assert.equal(failing.isError, true);
  assert.match(failing.text, /boom/);
  assert.match(failing.text, /exit code 3/);
});

test("runExecute aborts the sandbox when the signal aborts", async (t) => {
  const env = await makeEnv(t);
  const markerFile = join(env.projectDir, "abort-marker.json");
  const code = `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ pid: process.pid })); while (true) {}`;
  const controller = new AbortController();
  const pending = runExecute({ language: "javascript", code, timeout_ms: 10000 }, env, controller.signal);
  await waitForFile(markerFile);
  const started = Date.now();
  controller.abort();
  const result = await pending;
  assert.equal(result.isError, true);
  assert.ok(Date.now() - started < 3000, "runExecute did not resolve promptly after abort");
  const marker = JSON.parse(readFileSync(markerFile, "utf8")) as { pid: number };
  assert.equal(await isAlive(marker.pid), false, "aborted sandbox process must be killed");
});

test("runExecuteFile passes file content via PI_CTX_FILE without printing the file", async (t) => {
  const env = await makeEnv(t);
  const secret = "SECRETFILECONTENT-that-must-not-print";
  writeFileSync(join(env.projectDir, "data.txt"), `${secret} tail`, "utf8");
  const result = await runExecuteFile(
    { path: "data.txt", language: "javascript", code: "console.log(process.env.PI_CTX_FILE.length)" },
    env,
  );
  assert.equal(result.isError, undefined, result.text);
  assert.equal(result.text.trim(), String(secret.length + " tail".length));
  assert.equal(result.text.includes("SECRETFILECONTENT"), false);
});

test("runExecuteFile rejects missing paths, outside paths and missing language", async (t) => {
  const env = await makeEnv(t);
  writeFileSync(join(env.projectDir, "inside.txt"), "inside", "utf8");

  const missing = await runExecuteFile({ path: "nope.txt", language: "javascript", code: "console.log(1)" }, env);
  assert.equal(missing.isError, true);
  assert.match(missing.text, /nope\.txt/);

  const escape = await runExecuteFile(
    { path: "../outside.txt", language: "javascript", code: "console.log(1)" },
    env,
  );
  assert.equal(escape.isError, true);
  assert.match(escape.text, /outside/i);
  assert.ok(escape.text.includes(env.projectDir), `outside error must name the project root: ${escape.text}`);
  assert.ok(
    escape.text.includes(resolve(env.projectDir, "../outside.txt")),
    `outside error must name the resolved target: ${escape.text}`,
  );

  const absolute = await runExecuteFile({ path: "/etc/hosts", language: "javascript", code: "console.log(1)" }, env);
  assert.equal(absolute.isError, true);
  assert.match(absolute.text, /outside/i);
  assert.ok(absolute.text.includes(env.projectDir), `outside error must name the project root: ${absolute.text}`);
  assert.ok(absolute.text.includes("/etc/hosts"), `outside error must name the resolved target: ${absolute.text}`);

  const noLanguage = await runExecuteFile({ path: "inside.txt", code: "console.log(1)" }, env);
  assert.equal(noLanguage.isError, true);
  assert.match(noLanguage.text, /language/);

  const noCode = await runExecuteFile({ path: "inside.txt", language: "javascript" }, env);
  assert.equal(noCode.isError, true);
  assert.match(noCode.text, /code/);
});

test("runBatch runs commands, indexes outputs and answers queries in the same call", async (t) => {
  const env = await makeEnv(t);
  const result = await runBatch(
    {
      commands: ["echo alpha batchtoken", { label: "second", command: "echo beta batchtoken" }],
      queries: ["batchtoken"],
    },
    env,
  );
  assert.equal(result.isError, undefined, result.text);
  assert.match(result.text, /## cmd1: echo alpha batchtoken/);
  assert.match(result.text, /## second: echo beta batchtoken/);
  assert.match(result.text, /## matches: batchtoken/);
  assert.match(result.text, /\[content\] out:cmd1:\d+ — /);
  assert.match(result.text, /\[content\] out:second:\d+ — /);
});

test("runBatch rejects a denied command before running anything and mentions the redirect", async (t) => {
  const env = await makeEnv(t);
  const marker = join(env.projectDir, "should-not-exist.txt");
  const result = await runBatch(
    { commands: [`echo hi > ${marker}`, "curl https://example.com/data"] },
    env,
  );
  assert.equal(result.isError, true);
  assert.match(result.text, /pi_ctx_fetch_and_index/);
  assert.equal(existsSync(marker), false, "denied batch must not run any command");
});

test("runBatch without commands is an error mentioning commands", async (t) => {
  const env = await makeEnv(t);
  const result = await runBatch({} as { commands: never[] }, env);
  assert.equal(result.isError, true);
  assert.match(result.text, /commands/);
});

test("runBatch keeps result order and clamps a huge concurrency", async (t) => {
  const env = await makeEnv(t);
  const result = await runBatch(
    {
      commands: ["echo one", "echo two", { command: "echo three" }, "echo four"],
      concurrency: 99,
    },
    env,
  );
  assert.equal(result.isError, undefined, result.text);
  const one = result.text.indexOf("one");
  const two = result.text.indexOf("two");
  const three = result.text.indexOf("three");
  const four = result.text.indexOf("four");
  assert.ok(one !== -1 && two > one && three > two && four > three, result.text);
  assert.match(result.text, /## cmd3: echo three/);
});

test("runIndex then runSearch accepts queries as a string or an array", async (t) => {
  const env = await makeEnv(t);
  const indexed = await runIndex({ source: "notes", content: "## Notes\nsearchable alphauniqueword here" }, env);
  assert.equal(indexed.isError, undefined, indexed.text);
  assert.match(indexed.text, /notes/);

  const single = await runSearch({ queries: "alphauniqueword" }, env);
  assert.equal(single.isError, undefined, single.text);
  assert.match(single.text, /\[content\] notes — /);

  const array = await runSearch({ queries: ["alphauniqueword", "notes"] }, env);
  assert.equal(array.isError, undefined, array.text);
  assert.match(array.text, /\[content\] notes — /);
});

test("runSearch needs queries and never throws on missing args", async (t) => {
  const env = await makeEnv(t);
  const missing = await runSearch({} as { queries: never[] }, env);
  assert.equal(missing.isError, true);
  assert.match(missing.text, /queries/);

  const empty = await runSearch({ queries: [] }, env);
  assert.equal(empty.isError, true);
  assert.match(empty.text, /queries/);

  const blank = await runSearch({ queries: "   " }, env);
  assert.equal(blank.isError, true);

  const undefinedArgs = await runSearch(undefined as never, env);
  assert.equal(undefinedArgs.isError, true);
});

test("runSearch mode or matches any query and source filters content", async (t) => {
  const env = await makeEnv(t);
  await runIndex({ source: "one", content: "alphaoneword appears here" }, env);
  await runIndex({ source: "two", content: "betatwoword appears here" }, env);
  (env.sessions as SessionLog).record("session-1", "command", "only gammaeventword here");

  const andResult = await runSearch({ queries: ["alphaoneword", "betatwoword"] }, env);
  assert.equal(andResult.text.includes("[content]"), false, andResult.text);

  const orResult = await runSearch({ queries: ["alphaoneword", "betatwoword"], mode: "or" }, env);
  assert.match(orResult.text, /\[content\] one — /);
  assert.match(orResult.text, /\[content\] two — /);

  // R15: mode applies to session events too, not only indexed content.
  const eventTerms = ["alphaoneword", "gammaeventword"];
  const eventsAnd = await runSearch({ queries: eventTerms, mode: "and" }, env);
  assert.equal(eventsAnd.text.includes("[event]"), false, eventsAnd.text);
  const eventsOr = await runSearch({ queries: eventTerms, mode: "or" }, env);
  assert.match(eventsOr.text, /\[event\] session \(session-1, /);

  const filtered = await runSearch({ queries: ["alphaoneword"], source: "two" }, env);
  assert.equal(filtered.text.includes("[content] one"), false, filtered.text);
});

test("runSearch merges content and events, honours session current and timeline sort", async (t) => {
  const env = await makeEnv(t);
  const store = env.store as ContentStore;
  const sessions = env.sessions as SessionLog;
  const db = env.db as Db;
  store.index("notes", "sharedtoken content snippet");
  sessions.record("session-1", "command", "sharedtoken older command");
  sessions.record("session-2", "command", "sharedtoken other session");
  db.prepare("UPDATE events SET ts = ? WHERE session_id = ?").run(1_000, "session-1");
  db.prepare("UPDATE events SET ts = ? WHERE session_id = ?").run(2_000, "session-2");

  const all = await runSearch({ queries: "sharedtoken" }, env);
  assert.equal(all.isError, undefined, all.text);
  assert.match(all.text, /\[content\] notes — /);
  assert.match(all.text, /\[event\] session \(session-1, 1970-01-01T00:00:01\.000Z\) — /);
  assert.match(all.text, /\[event\] session \(session-2, 1970-01-01T00:00:02\.000Z\) — /);

  const current = await runSearch({ queries: "sharedtoken", session: "current" }, env);
  assert.match(current.text, /session-1/);
  assert.equal(current.text.includes("session-2"), false, current.text);

  const explicit = await runSearch({ queries: "sharedtoken", session: "session-2" }, env);
  assert.match(explicit.text, /session-2/);
  assert.equal(explicit.text.includes("session-1"), false, explicit.text);

  const timeline = await runSearch({ queries: "sharedtoken", sort: "timeline" }, env);
  const newer = timeline.text.indexOf("session-2");
  const older = timeline.text.indexOf("session-1");
  const content = timeline.text.indexOf("[content] notes");
  assert.ok(newer !== -1 && older !== -1 && content !== -1, timeline.text);
  assert.ok(newer < older && older < content, `timeline order wrong:\n${timeline.text}`);
});

test("runGet returns the full stored text of a source with a marker per chunk", async (t) => {
  const env = await makeEnv(t);
  await runIndex({ source: "notes", content: "## Alpha\nfulltextword first section.\n\n## Beta\nsecond section." }, env);
  const result = await runGet({ source: "notes" }, env);
  assert.equal(result.isError, undefined, result.text);
  assert.match(result.text, /^source "notes" — 2 chunks \(\d+ bytes\)/);
  assert.match(result.text, /\[chunk 0 of 2\]\n## Alpha\nfulltextword first section\./);
  assert.match(result.text, /\[chunk 1 of 2\]\n## Beta\nsecond section\./);
});

test("runGet with chunk_index returns only that chunk and names its position", async (t) => {
  const env = await makeEnv(t);
  await runIndex(
    { source: "notes", content: "## Alpha\nfirstword.\n\n## Beta\nsecondword.\n\n## Gamma\nthirdword." },
    env,
  );
  const result = await runGet({ source: "notes", chunk_index: 1 }, env);
  assert.equal(result.isError, undefined, result.text);
  assert.match(result.text, /^source "notes" — chunk 1 of 3 \(\d+ bytes\)\n/);
  assert.ok(result.text.includes("secondword"));
  assert.equal(result.text.includes("firstword"), false);
  assert.equal(result.text.includes("thirdword"), false);
});

test("runGet requires a non-empty source and a non-negative integer chunk_index", async (t) => {
  const env = await makeEnv(t);
  const noSource = await runGet({} as { source: string }, env);
  assert.equal(noSource.isError, true);
  assert.match(noSource.text, /^pi_ctx_get: /);
  assert.match(noSource.text, /source/);

  const blank = await runGet({ source: "   " }, env);
  assert.equal(blank.isError, true);
  assert.match(blank.text, /source/);

  const negative = await runGet({ source: "notes", chunk_index: -1 }, env);
  assert.equal(negative.isError, true);
  assert.match(negative.text, /chunk_index/);

  const fractional = await runGet({ source: "notes", chunk_index: 1.5 }, env);
  assert.equal(fractional.isError, true);
  assert.match(fractional.text, /chunk_index/);
});

test("runGet reports an unknown source and an out-of-range chunk_index", async (t) => {
  const env = await makeEnv(t);
  await runIndex({ source: "notes", content: "## Alpha\nfirst.\n\n## Beta\nsecond." }, env);

  const unknown = await runGet({ source: "nope" }, env);
  assert.equal(unknown.isError, true);
  assert.match(unknown.text, /^pi_ctx_get: /);
  assert.match(unknown.text, /nope/);
  assert.match(unknown.text, /pi_ctx_search/);

  const outOfRange = await runGet({ source: "notes", chunk_index: 5 }, env);
  assert.equal(outOfRange.isError, true);
  assert.match(outOfRange.text, /chunk_index 5/);
  assert.match(outOfRange.text, /0\.\.1/);
});

test("runGet truncates oversized output to maxOutputBytes and explains how to page", async (t) => {
  const env = await makeEnv(t, { maxOutputBytes: 300 });
  const section = (i: number) => `## Section ${i}\n${`pad${i} `.repeat(30)}`;
  await runIndex({ source: "big", content: [section(0), section(1), section(2)].join("\n\n") }, env);

  const result = await runGet({ source: "big" }, env);
  assert.equal(result.isError, undefined, result.text);
  assert.match(result.text, /…\[truncated \d+ bytes\]/);
  assert.match(result.text, /read it in parts with pi_ctx_get\(\{ source: "big", chunk_index: N \}\), N = 0\.\.2/);
  assert.ok(Buffer.byteLength(result.text, "utf8") < 1200, result.text);

  const first = await runGet({ source: "big", chunk_index: 0 }, env);
  assert.equal(first.isError, undefined, first.text);
  assert.equal(first.text.includes("truncated"), false, first.text);
});

test("runGet says so when a single chunk is larger than maxOutputBytes", async (t) => {
  const env = await makeEnv(t, { maxOutputBytes: 300 });
  await runIndex({ source: "one", content: `${"x".repeat(50)} `.repeat(20) }, env);
  const result = await runGet({ source: "one" }, env);
  assert.equal(result.isError, undefined, result.text);
  assert.match(result.text, /…\[truncated \d+ bytes\]/);
  assert.match(result.text, /raise maxOutputBytes in config\.json/);
});

test("runGet returns the raw JSON that compaction replaced, closing the compact-then-retrieve loop", async (t) => {
  const env = await makeEnv(t);
  const raw = JSON.stringify(
    Array.from({ length: 80 }, (_, i) => ({ id: i, token: `loop${i}needle`, pad: "p".repeat(120) })),
  );
  const compacted = compactText(raw, {
    thresholdBytes: 8192,
    store: env.store as ContentStore,
    source: "res:bash:1",
  });
  assert.equal(compacted.compacted, true);
  assert.match(compacted.text, /Retrieve all: pi_ctx_get\(\{ source: "res:bash:1" \}\)/);
  assert.equal(compacted.text.includes("loop39needle"), false, "the preview must not carry the whole array");

  const got = await runGet({ source: "res:bash:1" }, env);
  assert.equal(got.isError, undefined, got.text);
  // The raw string is stored verbatim: JSON.stringify output is compact (no space after the colon).
  assert.ok(got.text.includes('"id":0'), got.text.slice(0, 200));
  assert.ok(got.text.includes("loop39needle"));
});

test("pi_ctx_get pages a one-line JSON result chunk by chunk", async (t) => {
  const env = await makeEnv(t);
  const raw = JSON.stringify(
    Array.from({ length: 600 }, (_, i) => ({ id: i, token: `page${i}needle`, pad: "p".repeat(140) })),
  );
  await runIndex({ source: "res:bash:1", content: raw }, env);

  // A one-line JSON has no headings or blank lines: without hard-splitting it
  // would be a single 100 KB chunk that pi_ctx_get could only truncate.
  const stored = (env.store as ContentStore).read("res:bash:1", 3);
  assert.ok(stored.totalChunks > 50, `expected many chunks, got ${stored.totalChunks}`);
  assert.equal(stored.chunks.length, 1);
  assert.ok(stored.chunks[0].text.length <= 2000);

  const all = await runGet({ source: "res:bash:1" }, env);
  assert.equal(all.isError, undefined, all.text);
  assert.match(all.text, /…\[truncated \d+ bytes\]/);
  assert.match(all.text, /read it in parts with pi_ctx_get/);

  const page = await runGet({ source: "res:bash:1", chunk_index: 3 }, env);
  assert.equal(page.isError, undefined, page.text);
  assert.equal(page.text.includes("truncated"), false, page.text);
  assert.match(page.text, /^source "res:bash:1" — chunk 3 of \d+/);
});

test("runExecute notes when the output exceeded the capture limit", async (t) => {
  const env = await makeEnv(t, { maxCaptureBytes: 65536 });
  const result = await runExecute(
    { language: "javascript", code: 'process.stdout.write("c".repeat(300000))' },
    env,
  );
  assert.equal(result.isError, undefined, result.text);
  assert.match(result.text, /…\[truncated \d+ bytes\]/);
  assert.match(
    result.text,
    /\n…\[output exceeded the capture limit of 65536 bytes: 234464 bytes not captured\]$/,
  );
  // The indexed source stops at the cap: the model must not expect the whole output there.
  assert.match(result.text, /Captured output indexed as source "out:javascript:\d+"/);
  assert.equal(result.text.includes("Full output indexed"), false, result.text);
});

test("runGet on a single chunk that still exceeds maxOutputBytes points at maxOutputBytes", async (t) => {
  const env = await makeEnv(t, { maxOutputBytes: 1024 });
  await runIndex(
    {
      source: "big",
      content: ["## A\n" + "a".repeat(1700), "## B\n" + "b".repeat(1700), "## C\n" + "c".repeat(1700)].join("\n\n"),
    },
    env,
  );
  const page = await runGet({ source: "big", chunk_index: 0 }, env);
  assert.equal(page.isError, undefined, page.text);
  assert.match(page.text, /…\[truncated \d+ bytes\]/);
  assert.match(page.text, /raise maxOutputBytes in config\.json/);
  assert.equal(page.text.includes("read it in parts"), false, `paging cannot help here: ${page.text}`);
});

test("runBatch notes when a command's output exceeded the capture limit", async (t) => {
  const env = await makeEnv(t, { maxCaptureBytes: 65536 });
  const result = await runBatch({ commands: [`node -e 'process.stdout.write("b".repeat(300000))'`] }, env);
  assert.equal(result.isError, undefined, result.text);
  assert.match(result.text, /…\[output exceeded the capture limit of 65536 bytes: 234464 bytes not captured\]/);
});

test("runFetch previews and indexes fetched markdown under a URL source", async (t) => {
  const env = await makeEnv(t);
  const originalFetch = globalThis.fetch;
  const filler = "lorem ipsum dolor sit amet ".repeat(120);
  const html =
    `<html><head><title>Stub Page</title></head><body><h1>Stub Page</h1>` +
    `<p>previewheadtoken here</p><p>${filler}</p><p>tailneedletoken</p></body></html>`;
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    calls.push(String(input));
    return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  try {
    const result = await runFetch({ url: "https://example.test/page" }, env);
    assert.equal(result.isError, undefined, result.text);
    assert.deepEqual(calls, ["https://example.test/page"]);
    assert.match(result.text, /fetch:https:\/\/example\.test\/page/);
    assert.match(result.text, /previewheadtoken/);
    assert.equal(result.text.includes("tailneedletoken"), false, "preview must be limited to 1200 chars");
    const found = await runSearch({ queries: "tailneedletoken", source: "fetch:https://example.test/page" }, env);
    assert.match(found.text, /tailneedletoken/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("runFetch accepts requests with sources and reports fetch failures as errors", async (t) => {
  const env = await makeEnv(t);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/missing")) {
      return new Response("not found", { status: 404, statusText: "Not Found" });
    }
    return new Response(`<html><body><h1>${url}</h1><p>bodytoken</p></body></html>`, {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  }) as typeof fetch;
  try {
    const ok = await runFetch(
      {
        requests: [{ url: "https://example.test/a", source: "page-a" }, { url: "https://example.test/b" }],
        concurrency: 2,
      },
      env,
    );
    assert.equal(ok.isError, undefined, ok.text);
    assert.match(ok.text, /page-a/);
    assert.match(ok.text, /fetch:https:\/\/example\.test\/b/);
    const found = await runSearch({ queries: "bodytoken", source: "page-a" }, env);
    assert.match(found.text, /\[content\] page-a — /);

    const failed = await runFetch({ url: "https://example.test/missing" }, env);
    assert.equal(failed.isError, true);
    assert.match(failed.text, /^pi_ctx_fetch_and_index:/);
    assert.match(failed.text, /404/);

    const partial = await runFetch(
      { requests: [{ url: "https://example.test/a" }, { url: "https://example.test/missing" }] },
      env,
    );
    assert.equal(partial.isError, true);
    assert.match(partial.text, /^pi_ctx_fetch_and_index: 1 of 2 requests failed/);
    assert.match(partial.text, /## fetch:https:\/\/example\.test\/a \(/);
    assert.match(partial.text, /404/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("runFetch reports a body over maxFetchBytes as a failed request", async (t) => {
  const env = await makeEnv(t, { maxFetchBytes: 65536 });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(`<p>${"w".repeat(200000)}</p>`, {
      status: 200,
      headers: { "content-type": "text/html" },
    })) as typeof fetch;
  try {
    const result = await runFetch({ url: "https://example.test/huge" }, env);
    assert.equal(result.isError, true);
    assert.match(result.text, /^pi_ctx_fetch_and_index: /);
    assert.match(result.text, /exceeds maxFetchBytes/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("runStats reports chunks, events, sessions and dataDir", async (t) => {
  const env = await makeEnv(t);
  await runIndex({ source: "notes", content: "## A\nalpha stats content" }, env);
  (env.sessions as SessionLog).record("session-1", "prompt", "hello");
  const result = await runStats(env);
  assert.equal(result.isError, undefined, result.text);
  assert.match(result.text, /chunks: 1/);
  assert.match(result.text, /sources: 1/);
  assert.match(result.text, /events: 1/);
  assert.match(result.text, /sessions: 1/);
  assert.match(result.text, /^storeBytes: [1-9]\d*$/m, "stats must report the store size on disk");
  assert.match(result.text, /^retentionDays: 30$/m);
  assert.ok(result.text.includes(env.config.dataDir), result.text);
});

test("runPurge requires confirm, validates scope and deletes the requested source", async (t) => {
  const env = await makeEnv(t);
  await runIndex({ source: "keep", content: "keepword content" }, env);
  await runIndex({ source: "drop", content: "dropword content" }, env);

  const unconfirmed = await runPurge({ scope: "source", target: "drop" }, env);
  assert.equal(unconfirmed.isError, true);
  assert.match(unconfirmed.text, /confirm/);

  const allUnconfirmed = await runPurge({ scope: "all" }, env);
  assert.equal(allUnconfirmed.isError, true);
  assert.match(allUnconfirmed.text, /confirm/);
  assert.match((await runSearch({ queries: "dropword" }, env)).text, /\[content\] drop/);

  const noTarget = await runPurge({ scope: "source", confirm: true }, env);
  assert.equal(noTarget.isError, true);
  assert.match(noTarget.text, /target/);

  const badScope = await runPurge({ scope: "everything" as "all", confirm: true }, env);
  assert.equal(badScope.isError, true);
  assert.match(badScope.text, /scope/);

  const purged = await runPurge({ scope: "source", target: "drop", confirm: true }, env);
  assert.equal(purged.isError, undefined, purged.text);
  assert.match(purged.text, /purged 1 row/i);
  const after = await runSearch({ queries: "dropword" }, env);
  assert.equal(after.text.includes("[content] drop"), false, after.text);
  assert.match((await runSearch({ queries: "keepword" }, env)).text, /\[content\] keep/);
});

test("runDoctor returns one check per line for a healthy store", async (t) => {
  const env = await makeEnv(t);
  const result = await runDoctor(env);
  assert.equal(result.isError, undefined, result.text);
  const lines = result.text.split("\n");
  assert.equal(lines.length, 4);
  for (const line of lines) {
    assert.match(line, /^\[(pass|warn|fail)\] /);
  }
  assert.match(result.text, /\[pass\] node:sqlite:/);
  assert.match(result.text, /\[pass\] dataDir:/);
});

test("runDoctor reports a missing db and a leftover MCP entry without touching mcp.json", async (t) => {
  const env = await makeEnv(t);
  const mcpConfigPath = env.mcpConfigPath as string;
  const original = '{"mcpServers":{"open-context-mode":{"command":"npx"}}}';
  writeFileSync(mcpConfigPath, original, "utf8");
  const result = await runDoctor({ ...env, db: null });
  assert.equal(result.isError, undefined, result.text);
  assert.match(result.text, /\[fail\] node:sqlite:/);
  assert.match(result.text, /\[warn\] mcp\.json:.*open-context-mode/);
  assert.equal(readFileSync(mcpConfigPath, "utf8"), original);
});

test("runDoctor defaults mcpConfigPath from PI_CODING_AGENT_DIR and detects runtimes lazily", async (t) => {
  const env = await makeEnv(t);
  const agentDir = mkdtempSync(join(tmpdir(), "pi-ctx-agent-"));
  const original = process.env.PI_CODING_AGENT_DIR;
  const mcpBody = '{"mcpServers":{"open-context-mode":{}}}';
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    writeFileSync(join(agentDir, "mcp.json"), mcpBody, "utf8");
    const withoutOverrides: ToolEnv = { ...env };
    delete withoutOverrides.mcpConfigPath;
    delete withoutOverrides.runtimes;
    const result = await runDoctor(withoutOverrides);
    assert.equal(result.isError, undefined, result.text);
    assert.equal(result.text.split("\n").length, 4);
    assert.match(result.text, /\[warn\] mcp\.json:.*open-context-mode/);
    assert.match(result.text, /\[(pass|warn)\] runtimes:/);
    assert.equal(readFileSync(join(agentDir, "mcp.json"), "utf8"), mcpBody);
  } finally {
    if (original === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = original;
    }
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("store-backed runners report missing node:sqlite when the store is null", async (t) => {
  const env = await makeEnv(t);
  const nullEnv: ToolEnv = { ...env, store: null, sessions: null };
  const results: Array<[string, ToolResult]> = [
    ["pi_ctx_search", await runSearch({ queries: "anything" }, nullEnv)],
    ["pi_ctx_index", await runIndex({ content: "anything", source: "s" }, nullEnv)],
    ["pi_ctx_stats", await runStats(nullEnv)],
    ["pi_ctx_purge", await runPurge({ scope: "all", confirm: true }, nullEnv)],
    ["pi_ctx_batch_execute", await runBatch({ commands: ["echo hi"] }, nullEnv)],
    ["pi_ctx_fetch_and_index", await runFetch({ url: "https://example.test/x" }, nullEnv)],
    ["pi_ctx_get", await runGet({ source: "s" }, nullEnv)],
  ];
  for (const [name, result] of results) {
    assert.equal(result.isError, true, `${name} should error`);
    assert.ok(result.text.startsWith(`${name}:`), result.text);
    assert.match(result.text, /node:sqlite/);
  }

  const noSessions = await runSearch({ queries: "anything" }, { ...env, sessions: null });
  assert.equal(noSessions.isError, true);
  assert.match(noSessions.text, /node:sqlite/);
});

test("every runner survives an empty argument object and never throws", async (t) => {
  const env = await makeEnv(t);
  const runners: Array<[string, () => Promise<ToolResult>]> = [
    ["pi_ctx_execute", () => runExecute({}, env)],
    ["pi_ctx_execute_file", () => runExecuteFile({} as { path: string }, env)],
    ["pi_ctx_batch_execute", () => runBatch({} as { commands: never[] }, env)],
    ["pi_ctx_index", () => runIndex({} as { content: string }, env)],
    ["pi_ctx_search", () => runSearch({} as { queries: string }, env)],
    ["pi_ctx_fetch_and_index", () => runFetch({}, env)],
    ["pi_ctx_stats", () => runStats(env)],
    ["pi_ctx_doctor", () => runDoctor(env)],
    ["pi_ctx_purge", () => runPurge({} as { scope: "all" }, env)],
    ["pi_ctx_get", () => runGet({} as { source: string }, env)],
  ];
  for (const [name, run] of runners) {
    const result = await run();
    assert.equal(typeof result.text, "string", `${name} must return text`);
    if (result.isError) {
      assert.ok(result.text.startsWith(`${name}:`), `${name} error prefix: ${result.text}`);
    } else {
      assert.ok(name === "pi_ctx_stats" || name === "pi_ctx_doctor", `${name} should error on empty args`);
    }
  }
});
