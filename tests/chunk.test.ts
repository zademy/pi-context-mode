import { test } from "node:test";
import assert from "node:assert/strict";
import { chunkText } from "../src/chunk.ts";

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

test("a 5000-character paragraph without blank lines stays one chunk", () => {
  const paragraph = "a".repeat(5000);
  const chunks = chunkText(paragraph);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].index, 0);
  assert.equal(chunks[0].text, paragraph);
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

test("a single overlong paragraph inside a section stays whole", () => {
  const paragraph = "z".repeat(900);
  const chunks = chunkText(`## Long\n\n${paragraph}`, 200);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].text, "## Long");
  assert.equal(chunks[1].text, paragraph);
});
