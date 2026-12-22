import { test } from "node:test";
import assert from "node:assert/strict";
import { routingText } from "../src/prompt.ts";

const TOOL_NAMES = [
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
];

test("routingText includes all ten pi_ctx_* tool names", () => {
  const text = routingText();
  for (const name of TOOL_NAMES) {
    assert.ok(text.includes(name), `missing ${name}`);
  }
});

test("routingText fits in 1200 UTF-8 bytes", () => {
  const text = routingText();
  assert.ok(Buffer.byteLength(text, "utf8") <= 1200, `too long: ${Buffer.byteLength(text, "utf8")} bytes`);
});

test("routingText names both denied-tool alternatives", () => {
  const text = routingText();
  assert.ok(text.includes("pi_ctx_fetch_and_index"));
  assert.ok(text.includes("pi_ctx_execute"));
});

test("routingText documents the route-denied and flooding tables", () => {
  const text = routingText();
  for (const needle of [
    "curl",
    "wget",
    "fetch(",
    "requests.get(",
    "pi_ctx_batch_execute",
    "pi_ctx_execute_file",
    "-o/-O",
  ]) {
    assert.ok(text.includes(needle), `routing text should mention ${needle}`);
  }
});

test("routingText lists the tool selection order", () => {
  const text = routingText();
  const order = ["memory", "gather", "follow-up", "processing", "web", "index"];
  let previous = -1;
  for (const step of order) {
    const at = text.indexOf(step);
    assert.ok(at >= 0, `missing step ${step}`);
    assert.ok(at > previous, `${step} out of order`);
    previous = at;
  }
});

test("routingText never uses open_ctx_* or pi-ctx-* tool names", () => {
  const text = routingText();
  assert.equal(text.includes("open_ctx_"), false);
  assert.equal(text.includes("pi-ctx-"), false);
});
