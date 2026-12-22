import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { ContentStore } from "../src/store.ts";
import { compactText, compactToolResultContent } from "../src/compress.ts";

const THRESHOLD = 8192;
const SOURCE = "big-result";
const RETRIEVE_FOR_SOURCE = `Retrieve all: pi_ctx_get({ source: "${SOURCE}" })`;

type TestBlock = { type: string; text?: string; [key: string]: unknown };

async function openTestStore(t: TestContext, projectDir = "/tmp/pi-ctx-compress-project"): Promise<ContentStore> {
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-compress-"));
  const db = await openDb(join(dir, "store.db"));
  assert.ok(db, "openDb returned null (node:sqlite unavailable)");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return new ContentStore(db, projectDir);
}

function smallItems(count: number): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, i) => ({
    index: i,
    name: `item-${i}`,
    token: `zq${i}needle`,
    note: `payload record number ${i} carrying some padding text for size`,
  }));
}

function largeItems(count: number): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, i) => ({
    index: i,
    name: `item-${i}`,
    token: `zq${i}needle`,
    note: `payload record number ${i} ${"padding ".repeat(130)}`,
  }));
}

function utf8Length(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

test("a 50 KB JSON array is compacted to a short reference and the raw array stays searchable", async (t) => {
  const store = await openTestStore(t);
  const raw = JSON.stringify(largeItems(50));
  const originalBytes = utf8Length(raw);
  assert.ok(originalBytes > 45_000, `raw array too small: ${originalBytes} bytes`);

  const result = compactText(raw, { thresholdBytes: THRESHOLD, store, source: SOURCE });

  assert.equal(result.compacted, true);
  assert.equal(result.originalBytes, originalBytes);
  assert.equal(result.compactedBytes, utf8Length(result.text));
  assert.ok(result.compactedBytes < 3000, `compacted to ${result.compactedBytes} bytes`);
  assert.ok(result.compactedBytes <= 2048, `compacted to ${result.compactedBytes} bytes`);
  assert.ok(result.compactedBytes <= Math.floor(originalBytes / 4));
  assert.ok(result.text.includes("JSON array (50 items) — stored as big-result"));
  assert.ok(result.text.includes("pi_ctx_get"));
  assert.ok(result.text.endsWith(RETRIEVE_FOR_SOURCE));
  assert.ok(result.text.includes('"name": "item-0"'));
  assert.ok(!result.text.includes("zq42needle"));

  const hits = store.searchContent(["zq42needle"], { source: SOURCE });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].kind, "content");
  assert.equal(hits[0].source, SOURCE);
  assert.ok(hits[0].snippet.includes("zq42needle"));
  assert.equal(store.searchContent(["zq42needle"], { source: "elsewhere" }).length, 0);
});

test("an array preview lists only the first three items pretty-printed", async (t) => {
  const store = await openTestStore(t);
  const raw = JSON.stringify(smallItems(50));

  const result = compactText(raw, { thresholdBytes: 1000, store, source: SOURCE });

  assert.equal(result.compacted, true);
  assert.ok(result.text.startsWith("JSON array (50 items) — stored as big-result\n"));
  assert.ok(result.text.includes('{\n  "index": 0,'));
  assert.ok(result.text.includes('"name": "item-0"'));
  assert.ok(result.text.includes('"name": "item-1"'));
  assert.ok(result.text.includes('"name": "item-2"'));
  assert.ok(!result.text.includes('"name": "item-3"'));
  assert.ok(result.text.endsWith(`\n${RETRIEVE_FOR_SOURCE}`));
  assert.ok(result.compactedBytes <= Math.floor(result.originalBytes / 4));
  assert.ok(result.compactedBytes <= 2048);
});

test("JSON at or below the threshold is left untouched and never indexed", async (t) => {
  const store = await openTestStore(t);
  const oneKb = JSON.stringify(smallItems(10));
  assert.ok(utf8Length(oneKb) > 1000 && utf8Length(oneKb) < 2048);

  const below = compactText(oneKb, { thresholdBytes: THRESHOLD, store, source: SOURCE });
  assert.equal(below.compacted, false);
  assert.equal(below.text, oneKb);
  assert.equal(below.originalBytes, utf8Length(oneKb));
  assert.equal(below.compactedBytes, below.originalBytes);

  const raw = JSON.stringify(smallItems(50));
  const exact = utf8Length(raw);
  const atThreshold = compactText(raw, { thresholdBytes: exact, store, source: SOURCE });
  assert.equal(atThreshold.compacted, false);
  assert.equal(atThreshold.text, raw);
  assert.equal(store.stats().chunks, 0);

  const above = compactText(raw, { thresholdBytes: exact - 1, store, source: SOURCE });
  assert.equal(above.compacted, true);
  // A JSON one-liner is hard-split so every stored chunk can be paged through.
  const stored = store.read(SOURCE);
  assert.ok(stored.totalChunks >= 1);
  assert.ok(
    stored.chunks.every((chunk) => chunk.text.length <= 2000),
    `oversized chunk: ${Math.max(...stored.chunks.map((chunk) => chunk.text.length))} chars`,
  );
  assert.equal(stored.chunks.map((chunk) => chunk.text).join(""), raw);
});

test("invalid JSON, plain text and primitive JSON pass through untouched", async (t) => {
  const store = await openTestStore(t);
  const cases: Array<[string, string]> = [
    ["plain text", "plain text"],
    ["small invalid object", "{ not json"],
    ["large invalid object", `{"broken": ${"x".repeat(9000)}`],
    ["large invalid array", `[1, 2, ${"9,".repeat(5000)}`],
    ["large bracket log", "[" + "log line\n".repeat(1500) + "]"],
    ["large plain log", "log line\n".repeat(1500)],
    ["JSON string primitive", JSON.stringify("a".repeat(9000))],
    ["JSON number primitive", "1" + "0".repeat(9000)],
    ["JSON null primitive", "null"],
    ["JSON boolean primitive", "true"],
  ];
  for (const [label, raw] of cases) {
    const result = compactText(raw, { thresholdBytes: THRESHOLD, store, source: SOURCE });
    assert.equal(result.compacted, false, `${label} was compacted`);
    assert.equal(result.text, raw, `${label} was modified`);
    assert.equal(result.originalBytes, utf8Length(raw), `${label} originalBytes wrong`);
    assert.equal(result.compactedBytes, result.originalBytes, `${label} compactedBytes wrong`);
  }
  assert.equal(store.stats().chunks, 0);
});

test("a 5 MB single-line string returns untouched in under 100 ms", async (t) => {
  const store = await openTestStore(t);
  const huge = "x".repeat(5 * 1024 * 1024);

  const start = performance.now();
  const result = compactText(huge, { thresholdBytes: THRESHOLD, store, source: SOURCE });
  const elapsed = performance.now() - start;

  assert.equal(result.compacted, false);
  assert.equal(result.text, huge);
  assert.equal(result.originalBytes, 5 * 1024 * 1024);
  assert.ok(elapsed < 100, `took ${elapsed.toFixed(1)} ms`);

  const hugeJsonString = JSON.stringify("y".repeat(5 * 1024 * 1024));
  const startJson = performance.now();
  const jsonResult = compactText(hugeJsonString, { thresholdBytes: THRESHOLD, store, source: SOURCE });
  const jsonElapsed = performance.now() - startJson;

  assert.equal(jsonResult.compacted, false);
  assert.equal(jsonResult.text, hugeJsonString);
  assert.ok(jsonElapsed < 100, `JSON string took ${jsonElapsed.toFixed(1)} ms`);
  assert.equal(store.stats().chunks, 0);
});

test("a plain object is compacted to a key summary with truncated inline values", async (t) => {
  const store = await openTestStore(t, "/tmp/pi-ctx-compress-object");
  const raw = JSON.stringify({
    status: "ok",
    count: 7,
    nested: { alpha: 1, beta: [1, 2, 3] },
    flag: true,
    missing: null,
    token: "objzq77needle",
    long: "L".repeat(1800),
  });
  const originalBytes = utf8Length(raw);

  const result = compactText(raw, { thresholdBytes: 200, store, source: "obj-result" });

  assert.equal(result.compacted, true);
  assert.ok(result.text.includes("JSON object (7 keys)"));
  assert.ok(result.text.includes('- status: "ok"'));
  assert.ok(result.text.includes("- count: 7"));
  assert.ok(result.text.includes('- nested: {"alpha":1,"beta":[1,2,3]}'));
  assert.ok(result.text.includes("- flag: true"));
  assert.ok(result.text.includes("- missing: null"));

  const longLine = result.text.split("\n").find((line) => line.startsWith("- long: "));
  assert.ok(longLine, "missing long key line");
  const longValue = longLine.slice("- long: ".length);
  assert.ok(longValue.length <= 120, `long value preview has ${longValue.length} chars`);
  assert.ok(longValue.endsWith("…"));

  assert.ok(result.text.endsWith('Retrieve all: pi_ctx_get({ source: "obj-result" })'));
  assert.equal(result.compactedBytes, utf8Length(result.text));
  assert.ok(result.compactedBytes <= Math.floor(originalBytes / 4));
  assert.ok(result.compactedBytes <= 2048);
  assert.equal(store.searchContent(["objzq77needle"], { source: "obj-result" }).length, 1);
});

test("object previews stay within the byte budget when there are many keys", async (t) => {
  const store = await openTestStore(t, "/tmp/pi-ctx-compress-manykeys");
  const obj: Record<string, string> = {};
  for (let i = 0; i < 200; i += 1) {
    obj[`key${i}`] = `value ${i} ${"v".repeat(40)}`;
  }
  const raw = JSON.stringify(obj);
  const originalBytes = utf8Length(raw);

  const result = compactText(raw, { thresholdBytes: THRESHOLD, store, source: SOURCE });

  assert.equal(result.compacted, true);
  assert.ok(result.text.startsWith("JSON object (200 keys)\n"));
  assert.ok(result.text.includes("- key0: "));
  assert.ok(!result.text.includes("- key199: "));
  assert.ok(result.text.endsWith(`\n${RETRIEVE_FOR_SOURCE}`));
  assert.equal(result.compactedBytes, utf8Length(result.text));
  assert.ok(result.compactedBytes <= 2048);
  assert.ok(result.compactedBytes <= Math.floor(originalBytes / 4));
  assert.ok(result.text.isWellFormed());
});

test("an object with a 5 MB string value stays within budget", async (t) => {
  const store = await openTestStore(t, "/tmp/pi-ctx-compress-hugevalue");
  const raw = JSON.stringify({ status: "ok", blob: "b".repeat(5 * 1024 * 1024), tail: "z" });
  const originalBytes = utf8Length(raw);

  const result = compactText(raw, { thresholdBytes: THRESHOLD, store, source: SOURCE });

  assert.equal(result.compacted, true);
  assert.ok(result.text.startsWith("JSON object (3 keys)\n"));
  assert.ok(result.text.includes("- tail: \"z\""));
  assert.ok(result.text.endsWith(`\n${RETRIEVE_FOR_SOURCE}`));
  assert.equal(result.compactedBytes, utf8Length(result.text));
  assert.ok(result.compactedBytes <= 2048);
  assert.ok(result.compactedBytes <= Math.floor(originalBytes / 4));
  const blobLine = result.text.split("\n").find((line) => line.startsWith("- blob: "));
  assert.ok(blobLine, "missing blob key line");
  const blobPreview = blobLine.slice("- blob: ".length);
  assert.ok(blobPreview.length <= 120, `blob preview has ${blobPreview.length} chars`);
  assert.ok(blobPreview.endsWith("…"));
});

test("object keys with lone surrogates or newlines are returned well formed and on one line", async (t) => {
  const store = await openTestStore(t, "/tmp/pi-ctx-compress-surrogate");
  const raw = `{"\\ud800": "${"p".repeat(1200)}", "multi\\nline": "v"}`;

  const result = compactText(raw, { thresholdBytes: 200, store, source: SOURCE });

  assert.equal(result.compacted, true);
  assert.ok(result.text.isWellFormed());
  assert.ok(!result.text.includes("\uD800"));
  assert.ok(result.text.includes("- multi\\nline: \"v\""));
  assert.equal(result.compactedBytes, utf8Length(result.text));
});

test("array truncation never splits multibyte UTF-8", async (t) => {
  const store = await openTestStore(t);
  const raw = JSON.stringify(Array.from({ length: 3 }, (_, i) => ({ i, face: "😀".repeat(4000) })));
  const originalBytes = utf8Length(raw);

  const result = compactText(raw, { thresholdBytes: 1000, store, source: SOURCE });

  assert.equal(result.compacted, true);
  assert.ok(result.text.isWellFormed());
  assert.ok(!result.text.includes("\uFFFD"));
  assert.equal(result.compactedBytes, utf8Length(result.text));
  assert.ok(result.compactedBytes <= 2048);
  assert.ok(result.compactedBytes <= Math.floor(originalBytes / 4));
  assert.ok(result.text.endsWith(`\n${RETRIEVE_FOR_SOURCE}`));
  assert.ok(result.text.includes("…"));
});

test("compactText returns the input unchanged when the store is null or indexing throws", async (t) => {
  const store = await openTestStore(t);
  const raw = JSON.stringify(largeItems(50));

  const nullStore = compactText(raw, { thresholdBytes: THRESHOLD, store: null, source: SOURCE });
  assert.equal(nullStore.compacted, false);
  assert.equal(nullStore.text, raw);
  assert.equal(nullStore.compactedBytes, nullStore.originalBytes);

  const failing = {
    index(): never {
      throw new Error("disk full");
    },
  } as unknown as ContentStore;
  const failed = compactText(raw, { thresholdBytes: THRESHOLD, store: failing, source: SOURCE });
  assert.equal(failed.compacted, false);
  assert.equal(failed.text, raw);
  assert.equal(failed.compactedBytes, failed.originalBytes);

  const content: TestBlock[] = [{ type: "text", text: raw }];
  const nullStoreContent = compactToolResultContent(content, { thresholdBytes: THRESHOLD, store: null, source: SOURCE });
  assert.equal(nullStoreContent.compacted, false);
  assert.equal(nullStoreContent.content, content);

  assert.equal(store.stats().chunks, 0);
});

test("compactToolResultContent compacts an oversized JSON text block and keeps image blocks identical", async (t) => {
  const store = await openTestStore(t);
  const raw = JSON.stringify(largeItems(50));
  const image: TestBlock = { type: "image", data: "aGVsbG8=" };
  const textBlock: TestBlock = { type: "text", text: raw, cacheControl: { type: "ephemeral" } };
  const content: TestBlock[] = [image, textBlock];

  const result = compactToolResultContent(content, { thresholdBytes: THRESHOLD, store, source: SOURCE });

  assert.equal(result.compacted, true);
  assert.equal(result.content.length, 2);
  assert.equal(result.content[0], image);
  assert.deepEqual(result.content[0], { type: "image", data: "aGVsbG8=" });

  const compactedBlock = result.content[1] as TestBlock;
  assert.notEqual(compactedBlock, textBlock);
  assert.equal(compactedBlock.type, "text");
  assert.deepEqual(compactedBlock.cacheControl, { type: "ephemeral" });
  const text = compactedBlock.text ?? "";
  assert.ok(text.includes("JSON array (50 items)"));
  assert.ok(text.includes("pi_ctx_get"));
  assert.ok(!text.includes("zq42needle"));
  assert.ok(utf8Length(text) < 3000);
  assert.ok(text.endsWith(RETRIEVE_FOR_SOURCE));
  assert.equal(store.searchContent(["zq42needle"], { source: SOURCE }).length, 1);
});

test("compactToolResultContent leaves non-JSON, small and non-text blocks untouched", async (t) => {
  const store = await openTestStore(t);
  const content: TestBlock[] = [
    { type: "image", data: "aGVsbG8=" },
    { type: "thinking", text: JSON.stringify(smallItems(50)) },
    { type: "text", text: '{"ok":true}' },
    { type: "text" },
    { type: "text", text: "[INFO] " + "log line\n".repeat(2000) },
  ];

  const result = compactToolResultContent(content, { thresholdBytes: 500, store, source: SOURCE });

  assert.equal(result.compacted, false);
  assert.equal(result.content, content);
  assert.equal(store.stats().chunks, 0);
});

test("compactToolResultContent compacts every oversized JSON text block and preserves untouched block identity", async (t) => {
  const store = await openTestStore(t);
  const rawA = JSON.stringify(smallItems(50));
  const rawB = JSON.stringify(
    Array.from({ length: 50 }, (_, i) => ({ id: i, token: `blk${i}needle`, pad: "b".repeat(200) })),
  );
  const small: TestBlock = { type: "text", text: '{"small":true}' };
  const blockA: TestBlock = { type: "text", text: rawA };
  const blockB: TestBlock = { type: "text", text: rawB };

  const result = compactToolResultContent([blockA, small, blockB], {
    thresholdBytes: 1000,
    store,
    source: SOURCE,
  });

  assert.equal(result.compacted, true);
  assert.equal(result.content.length, 3);
  assert.notEqual(result.content[0], blockA);
  assert.equal(result.content[1], small);
  assert.notEqual(result.content[2], blockB);
  const first = result.content[0].text ?? "";
  const third = result.content[2].text ?? "";
  assert.ok(first.includes("JSON array (50 items)"));
  assert.ok(third.includes("JSON array (50 items)"));
  assert.ok(!first.includes("blk7needle"));
  assert.ok(!third.includes("zq42needle"));
  assert.equal(store.searchContent(["zq42needle"], { source: SOURCE }).length, 1);
  assert.equal(store.searchContent(["blk7needle"], { source: SOURCE }).length, 1);
});
