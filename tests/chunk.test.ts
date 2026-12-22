import { test } from "node:test";
import assert from "node:assert/strict";
import { chunkText, hardSplit } from "../src/chunk.ts";

test("markdown with two level-2 sections yields two chunks", () => {
  const md = "## First\nFirst body.\n\n## Second\nSecond body.";
  const chunks = chunkText(md);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].index, 0);
  assert.ok(chunks[0].text.startsWith("## First"));
  assert.ok(!chunks[0].text.includes("Second body"));
  assert.equal(chunks[1].index, 1);
  assert.ok(chunks[1].text.startsWith("## Second"));
  assert.ok(!chunks[1].text.includes("First body"));
});

test("heading-like lines inside a backtick fence stay in one chunk", () => {
  const md = [
    "## Code sample",
    "",
    "```bash",
    "# comment heading",
    "## looks like a heading",
    "echo hi",
    "```",
    "",
    "After the fence.",
    "",
    "## Real section",
    "Real body.",
  ].join("\n");
  const chunks = chunkText(md);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].index, 0);
  assert.ok(chunks[0].text.includes("# comment heading"));
  assert.ok(chunks[0].text.includes("## looks like a heading"));
  assert.ok(chunks[0].text.includes("echo hi"));
  assert.ok(chunks[0].text.includes("After the fence."));
  assert.ok(!chunks[0].text.includes("Real section"));
  assert.equal(chunks[1].index, 1);
  assert.ok(chunks[1].text.includes("## Real section"));
});

test("heading-like lines inside a tilde fence stay in one chunk", () => {
  const md = "~~~\n# not a heading\n## neither is this\n~~~\n\n## Next\nbody";
  const chunks = chunkText(md);
  assert.equal(chunks.length, 2);
  assert.ok(chunks[0].text.includes("# not a heading"));
  assert.ok(chunks[0].text.includes("## neither is this"));
  assert.ok(!chunks[0].text.includes("## Next"));
  assert.ok(chunks[1].text.startsWith("## Next"));
});

test("a 5000-character paragraph without blank lines is split into 2000-character chunks", () => {
  const paragraph = "a".repeat(5000);
  const chunks = chunkText(paragraph);
  assert.equal(chunks.length, 3);
  assert.deepEqual(chunks.map((chunk) => chunk.text.length), [2000, 2000, 1000]);
  assert.deepEqual(chunks.map((chunk) => chunk.index), [0, 1, 2]);
  assert.equal(
    chunks.map((chunk) => chunk.text).join(""),
    paragraph,
    "hard-split pieces must reassemble the original text exactly",
  );
});

test("an unterminated fence does not swallow later markdown sections", () => {
  const md = ["## First", "body", "```", "## Second", "second body", "## Third", "third body"].join("\n");
  const chunks = chunkText(md);
  assert.equal(chunks.length, 3);
  assert.ok(chunks[0].text.includes("First"));
  assert.ok(!chunks[0].text.includes("second body"));
  assert.equal(chunks[1].text, "## Second\nsecond body");
  assert.equal(chunks[2].text, "## Third\nthird body");
});

test("a closing fence must be only marker characters, not any marker-prefixed line", () => {
  const md = ["```", "# comment", "```", "## Next", "body"].join("\n");
  const chunks = chunkText(md);
  assert.equal(chunks.length, 2);
  assert.ok(chunks[0].text.includes("# comment"));
  assert.ok(!chunks[0].text.includes("## Next"));
  assert.equal(chunks[1].text, "## Next\nbody");
});

test("empty and whitespace-only input yields no chunks", () => {
  assert.deepEqual(chunkText(""), []);
  assert.deepEqual(chunkText("   \n\t\n "), []);
});

test("default maxChars is 2000", () => {
  const first = "x".repeat(1500);
  const second = "y".repeat(1500);
  const chunks = chunkText(`${first}\n\n${second}`);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].text, first);
  assert.equal(chunks[1].text, second);
});

test("oversized sections split on blank lines without cutting paragraphs", () => {
  const paragraphs = ["a".repeat(120), "b".repeat(120), "c".repeat(120)];
  const md = `## Long\n\n${paragraphs.join("\n\n")}`;
  const chunks = chunkText(md, 200);
  assert.equal(chunks.length, 3);
  assert.ok(chunks[0].text.includes(paragraphs[0]));
  assert.equal(chunks[1].text, paragraphs[1]);
  assert.equal(chunks[2].text, paragraphs[2]);
  assert.deepEqual(chunks.map((chunk) => chunk.index), [0, 1, 2]);
});

test("an overlong paragraph inside a section is hard-split and reassembles exactly", () => {
  const paragraph = "z".repeat(900);
  const chunks = chunkText(`## Long\n\n${paragraph}`, 200);
  assert.equal(chunks[0].text, "## Long");
  const pieces = chunks.slice(1).map((chunk) => chunk.text);
  assert.deepEqual(pieces.map((piece) => piece.length), [200, 200, 200, 200, 100]);
  assert.equal(pieces.join(""), paragraph);
  assert.deepEqual(chunks.map((chunk) => chunk.index), [0, 1, 2, 3, 4, 5]);
});

test("hardSplit prefers a separator near the end of the window", () => {
  const text = `${"x".repeat(30)},`.repeat(20);
  const pieces = hardSplit(text, 100);
  assert.ok(pieces.length >= 7, `expected at least 7 pieces, got ${pieces.length}`);
  for (const piece of pieces) {
    assert.ok(piece.length >= 50 && piece.length <= 100, `piece length ${piece.length}`);
    assert.ok(piece.endsWith(","), "every cut lands after a comma");
  }
  assert.equal(pieces.join(""), text);
});

test("hardSplit prefers a line end over a space when the text has lines", () => {
  const lines = Array.from({ length: 40 }, (_, i) => `line ${String(i).padStart(2, "0")} ${"word ".repeat(6)}`.trim());
  const text = lines.join("\n");
  const pieces = hardSplit(text, 100);
  assert.ok(pieces.length >= 3, `expected several pieces, got ${pieces.length}`);
  for (const piece of pieces.slice(0, -1)) {
    assert.ok(piece.endsWith("\n"), `a page should end at a line end, got: ${JSON.stringify(piece.slice(-20))}`);
    assert.ok(piece.length >= 50 && piece.length <= 100, `piece length ${piece.length}`);
  }
  assert.equal(pieces.join(""), text);
  // Whole lines survive: joining the pages gives back the original lines.
  assert.deepEqual(
    pieces.map((piece) => piece.split("\n").filter((l) => l !== "")).flat(),
    lines,
  );
});

test("hardSplit never splits a surrogate pair", () => {
  const text = "😀".repeat(300);
  const pieces = hardSplit(text, 201);
  assert.ok(pieces.length >= 3, `expected at least 3 pieces, got ${pieces.length}`);
  for (const piece of pieces) {
    assert.ok(piece.isWellFormed(), `lone surrogate in a piece of length ${piece.length}`);
    assert.ok(piece.length <= 201);
    assert.equal(piece.length % 2, 0, "every piece holds whole emoji");
  }
  assert.equal(pieces.join(""), text);
});

test("hardSplit returns short text as a single piece and empty text as nothing", () => {
  assert.deepEqual(hardSplit("short", 2000), ["short"]);
  assert.deepEqual(hardSplit("", 2000), []);
});

test("hardSplit stays linear on separator-free text", () => {
  // The backward separator search must be bounded to the window: scanning the
  // whole prefix per piece makes a 5 MB tool result take half a minute to index.
  // A quadratic split needs ~16 s for 4 MB here; the linear one ~20 ms.
  const text = "x".repeat(4_000_000);
  const started = performance.now();
  const pieces = hardSplit(text, 2000);
  const elapsed = performance.now() - started;
  assert.equal(pieces.length, 2000);
  assert.equal(pieces.join(""), text);
  assert.ok(elapsed < 1500, `hardSplit took ${elapsed.toFixed(0)} ms for 4 MB`);
});
