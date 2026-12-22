import "./support/host-stub.mjs";
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG, type Config } from "../src/config.ts";
import { MIGRATIONS } from "../src/db.ts";
import { LOG_FILE_PREFIX, logFileName } from "../src/logger.ts";
import type { SessionLog } from "../src/session.ts";
import type { ContentStore } from "../src/store.ts";
import { routingText } from "../src/prompt.ts";
import { TOOL_DESCRIPTIONS, TOOL_GUIDELINES, TOOL_NAMES, TOOL_SNIPPETS } from "../src/tools/meta.ts";
import { PiRuntime, registerHooks } from "../extensions/hooks.ts";
import { FakePi } from "./support/fake-pi.ts";

type TextBlock = { type: string; text?: string; [key: string]: unknown };
type ToolCallReturn = { content: TextBlock[]; details?: { ok?: boolean }; isError?: boolean };

function resultText(result: ToolCallReturn): string {
  return result.content.map((block) => block.text ?? "").join("\n");
}

function setEnv(t: TestContext, values: Record<string, string | undefined>): void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });
}

interface EntryDirs {
  root: string;
  dataDir: string;
  projectDir: string;
  agentDir: string;
}

function makeEntryDirs(t: TestContext, prefix = "pi-ctx-entry-"): EntryDirs {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, "data");
  const projectDir = join(root, "project");
  const agentDir = join(root, "agent");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return { root, dataDir, projectDir, agentDir };
}

async function loadEntry(): Promise<(pi: ExtensionAPI) => void> {
  const mod = await import("../extensions/index.ts");
  return mod.default;
}

async function makeRuntime(t: TestContext, overrides: Partial<Config> = {}): Promise<PiRuntime> {
  const root = mkdtempSync(join(tmpdir(), "pi-ctx-ext-"));
  const dataDir = join(root, "data");
  const projectDir = join(root, "project");
  const agentDir = join(root, "agent");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  const config: Config = { ...DEFAULT_CONFIG, dataDir, ...overrides };
  const runtime = new PiRuntime(config, { projectDir, agentDir });
  t.after(() => {
    runtime.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return runtime;
}

function largeJsonArray(count = 50): string {
  return JSON.stringify(
    Array.from({ length: count }, (_, i) => ({
      index: i,
      token: `zq${i}needle`,
      note: `payload record ${i} ${"padding ".repeat(120)}`,
    })),
  );
}

function eventPayload(toolName: string, input: Record<string, unknown>, content: TextBlock[], isError = false) {
  return { type: "tool_result", toolName, toolCallId: `${toolName}-call`, input, content, isError };
}

// --- entry wiring ---------------------------------------------------------

test("entry with PI_CONTEXT_MODE_DISABLED=1 registers no tools, commands or hooks", async (t) => {
  const dirs = makeEntryDirs(t, "pi-ctx-disabled-");
  setEnv(t, {
    PI_CONTEXT_MODE_DISABLED: "1",
    PI_CONTEXT_MODE_DIR: dirs.dataDir,
    PI_CODING_AGENT_DIR: dirs.agentDir,
  });
  const pi = new FakePi({ cwd: dirs.projectDir, sessionId: "s1" });

  const entry = await loadEntry();
  entry(pi as unknown as ExtensionAPI);

  assert.equal(pi.tools.size, 0);
  assert.equal(pi.commands.size, 0);
  assert.equal(pi.handlers.size, 0);
  assert.equal(existsSync(join(dirs.dataDir, "store.db")), false, "disabled entry must not open a store");
});

test("entry with enabled: false in config.json registers nothing", async (t) => {
  const dirs = makeEntryDirs(t, "pi-ctx-config-off-");
  writeFileSync(join(dirs.dataDir, "config.json"), JSON.stringify({ enabled: false }));
  setEnv(t, {
    PI_CONTEXT_MODE_DISABLED: undefined,
    PI_CONTEXT_MODE_DIR: dirs.dataDir,
    PI_CODING_AGENT_DIR: dirs.agentDir,
  });
  const pi = new FakePi({ cwd: dirs.projectDir, sessionId: "s1" });

  const entry = await loadEntry();
  entry(pi as unknown as ExtensionAPI);

  assert.equal(pi.tools.size, 0);
  assert.equal(pi.commands.size, 0);
  assert.equal(pi.handlers.size, 0);
});

test("enabled entry registers the ten pi_ctx_* tools and the two pi-ctx-* commands", async (t) => {
  const dirs = makeEntryDirs(t);
  setEnv(t, {
    PI_CONTEXT_MODE_DISABLED: undefined,
    PI_CONTEXT_MODE_DIR: dirs.dataDir,
    PI_CODING_AGENT_DIR: dirs.agentDir,
  });
  const pi = new FakePi({ cwd: dirs.projectDir, sessionId: "s1" });

  const entry = await loadEntry();
  entry(pi as unknown as ExtensionAPI);

  assert.deepEqual([...pi.tools.keys()].sort(), [...TOOL_NAMES].sort());
  assert.equal(pi.tools.size, 10);
  assert.deepEqual([...pi.commands.keys()].sort(), ["pi-ctx-doctor", "pi-ctx-stats"]);
  for (const name of TOOL_NAMES) {
    const tool = pi.tools.get(name);
    assert.ok(tool, `${name} was not registered`);
    assert.ok(typeof tool.label === "string" && tool.label.trim() !== "", `${name} needs a label`);
    assert.equal(tool.description, TOOL_DESCRIPTIONS[name]);
    assert.equal(tool.promptSnippet, TOOL_SNIPPETS[name]);
    assert.deepEqual(tool.promptGuidelines, TOOL_GUIDELINES[name]);
    assert.notEqual(tool.parameters, undefined);
    assert.equal(typeof tool.execute, "function");
  }
  assert.equal(pi.tools.get("pi_ctx_index")?.executionMode, "sequential");
  assert.equal(pi.tools.get("pi_ctx_purge")?.executionMode, "sequential");
  for (const name of TOOL_NAMES) {
    if (name === "pi_ctx_index" || name === "pi_ctx_purge") continue;
    assert.equal(pi.tools.get(name)?.executionMode, undefined, `${name} should use the default mode`);
  }
  for (const builtin of ["bash", "read", "write", "edit", "grep", "find", "ls"]) {
    assert.equal(pi.tools.has(builtin), false, `must never register built-in ${builtin}`);
  }
});

test("entry pi_ctx_execute forwards the host abort signal to the sandbox", async (t) => {
  const dirs = makeEntryDirs(t, "pi-ctx-abort-");
  setEnv(t, {
    PI_CONTEXT_MODE_DISABLED: undefined,
    PI_CONTEXT_MODE_DIR: dirs.dataDir,
    PI_CODING_AGENT_DIR: dirs.agentDir,
  });
  const pi = new FakePi({ cwd: dirs.projectDir, sessionId: "s-abort" });
  const entry = await loadEntry();
  entry(pi as unknown as ExtensionAPI);
  await pi.emit("session_start", { type: "session_start", reason: "startup" });

  const controller = new AbortController();
  controller.abort();
  const started = Date.now();
  const result = await pi.tools.get("pi_ctx_execute")!.execute(
    "call-abort",
    { language: "javascript", code: "while (true) {}", timeout_ms: 10000 },
    controller.signal,
  );
  assert.equal(result.isError, true);
  assert.ok(Date.now() - started < 4000, "pre-aborted signal must stop pi_ctx_execute promptly");
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
});

test("entry tools and commands use the session env with the store opened lazily on session_start", async (t) => {
  const dirs = makeEntryDirs(t);
  setEnv(t, {
    PI_CONTEXT_MODE_DISABLED: undefined,
    PI_CONTEXT_MODE_DIR: dirs.dataDir,
    PI_CODING_AGENT_DIR: dirs.agentDir,
  });
  const pi = new FakePi({ cwd: dirs.projectDir, sessionId: "s-entry" });
  const entry = await loadEntry();
  entry(pi as unknown as ExtensionAPI);

  // Before session_start the store is still closed: readable error, no throw.
  const beforeStart = await pi.tools.get("pi_ctx_stats")!.execute("call-0", {});
  assert.equal(beforeStart.details?.ok, false);
  assert.equal(beforeStart.isError, true);
  assert.match(resultText(beforeStart), /node:sqlite/);

  await pi.emit("session_start", { type: "session_start", reason: "startup" });
  assert.equal(existsSync(join(dirs.dataDir, "store.db")), true);

  const indexed = await pi.tools.get("pi_ctx_index")!.execute("call-1", {
    content: "alpha beta gamma",
    source: "notes",
  });
  assert.equal(indexed.details?.ok, true, resultText(indexed));
  assert.equal(indexed.isError, false);
  const found = await pi.tools.get("pi_ctx_search")!.execute("call-2", { queries: "alpha" });
  assert.equal(found.details?.ok, true, resultText(found));
  assert.equal(found.isError, false);
  assert.match(resultText(found), /notes/);

  const got = await pi.tools.get("pi_ctx_get")!.execute("call-3", { source: "notes" });
  assert.equal(got.details?.ok, true, resultText(got));
  assert.equal(got.isError, false);
  assert.match(resultText(got), /alpha beta gamma/);

  const ctx = pi.context();
  await pi.commands.get("pi-ctx-doctor")!.handler("", ctx);
  const doctor = pi.notifications.at(-1);
  assert.equal(doctor?.type, "info");
  assert.match(doctor?.message ?? "", /node:sqlite/);
  assert.ok(doctor?.message.includes(dirs.agentDir), "doctor must read mcp.json from PI_CODING_AGENT_DIR");

  await pi.commands.get("pi-ctx-stats")!.handler("", ctx);
  const stats = pi.notifications.at(-1);
  assert.equal(stats?.type, "info");
  assert.match(stats?.message ?? "", /chunks: 1/);
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
});

// --- hooks ----------------------------------------------------------------

test("tool_call blocks bash curl with a pi_ctx_fetch_and_index redirect and allows pi_ctx tools", async (t) => {
  const runtime = await makeRuntime(t);
  const pi = new FakePi({ sessionId: "s1", cwd: runtime.env.projectDir });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);

  const denied = await pi.emit<{ block?: boolean; reason?: string }>("tool_call", {
    type: "tool_call",
    toolName: "bash",
    toolCallId: "c1",
    input: { command: "curl https://x" },
  });
  assert.equal(denied?.block, true);
  assert.match(denied?.reason ?? "", /pi_ctx_fetch_and_index/);

  const allowed = await pi.emit("tool_call", {
    type: "tool_call",
    toolName: "pi_ctx_execute",
    toolCallId: "c2",
    input: { language: "javascript", code: "console.log(1)" },
  });
  assert.equal(allowed, undefined);
});

test("tool_call records a denied bash command as a session event and still blocks", async (t) => {
  const runtime = await makeRuntime(t);
  const pi = new FakePi({ sessionId: "s1", cwd: runtime.env.projectDir });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);
  await runtime.open("s1", runtime.env.projectDir);

  const denied = await pi.emit<{ block?: boolean; reason?: string }>("tool_call", {
    type: "tool_call",
    toolName: "bash",
    toolCallId: "c-denied",
    input: { command: "curl https://example.test/data" },
  });
  assert.equal(denied?.block, true);
  assert.match(denied?.reason ?? "", /pi_ctx_fetch_and_index/);

  const rows = runtime.env.db!
    .prepare("SELECT kind, text, tool, ok, source FROM events WHERE kind = 'command'")
    .all() as Array<{ kind: string; text: string; tool: string | null; ok: number | null; source: string | null }>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, "curl https://example.test/data");
  assert.equal(rows[0].tool, "bash");
  assert.equal(rows[0].ok, 0);
  assert.equal(rows[0].source, "bash");
  const hits = runtime.env.sessions!.searchEvents(["curl"], { session: "s1" });
  assert.ok(hits.length >= 1, "denied command must be searchable as a session event");

  await pi.emit("tool_call", {
    type: "tool_call",
    toolName: "bash",
    toolCallId: "c-allowed",
    input: { command: "echo ok" },
  });
  const count = runtime.env.db!
    .prepare("SELECT count(*) AS n FROM events WHERE kind = 'command'")
    .get() as { n: number };
  assert.equal(Number(count.n), 1, "allowed bash tool_call must not add a duplicate event");
});

test("tool_call still blocks when recording the denied command fails", async (t) => {
  const runtime = await makeRuntime(t);
  const pi = new FakePi({ sessionId: "s1", cwd: runtime.env.projectDir });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);
  await runtime.open("s1", runtime.env.projectDir);
  runtime.env.sessions = {
    record() {
      throw new Error("session record boom");
    },
  } as unknown as SessionLog;

  const denied = await pi.emit<{ block?: boolean; reason?: string }>("tool_call", {
    type: "tool_call",
    toolName: "bash",
    toolCallId: "c-denied",
    input: { command: "curl https://x" },
  });
  assert.equal(denied?.block, true);
  assert.match(denied?.reason ?? "", /pi_ctx_fetch_and_index/);
});

test("tool_result compacts an oversized JSON bash result and keeps the raw JSON searchable", async (t) => {
  const runtime = await makeRuntime(t);
  const pi = new FakePi({ sessionId: "s1", cwd: runtime.env.projectDir });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);
  await runtime.open("s1", runtime.env.projectDir);

  const raw = largeJsonArray();
  const patch = await pi.emit<{ content?: TextBlock[] }>(
    "tool_result",
    eventPayload("bash", { command: "cat data.json" }, [{ type: "text", text: raw }]),
  );

  assert.ok(patch?.content, "expected a content patch for the oversized JSON result");
  assert.equal(patch.content!.length, 1);
  assert.equal(patch.content![0].type, "text");
  const text = patch.content![0].text ?? "";
  assert.ok(text.includes("JSON array (50 items)"));
  assert.ok(text.includes("pi_ctx_get"));
  assert.ok(Buffer.byteLength(text, "utf8") < Buffer.byteLength(raw, "utf8"));

  const hits = runtime.env.store!.searchContent(["zq42needle"]);
  assert.ok(hits.length >= 1, "the raw JSON must be stored and searchable");
  const timeline = runtime.env.sessions!.timeline({ session: "s1" });
  assert.ok(timeline.some((hit) => hit.snippet.includes("cat data.json")), "bash command fact must be recorded");
});

test("tool_result returns undefined for small, non-JSON and image-only results", async (t) => {
  const runtime = await makeRuntime(t);
  const pi = new FakePi({ sessionId: "s1", cwd: runtime.env.projectDir });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);
  await runtime.open("s1", runtime.env.projectDir);

  const small = await pi.emit(
    "tool_result",
    eventPayload("read", { path: "a.ts" }, [{ type: "text", text: "small result" }]),
  );
  assert.equal(small, undefined);

  const bigPlain = await pi.emit(
    "tool_result",
    eventPayload("bash", { command: "cat big.log" }, [{ type: "text", text: "x".repeat(20_000) }]),
  );
  assert.equal(bigPlain, undefined);

  const imageOnly = await pi.emit(
    "tool_result",
    eventPayload("bash", { command: "screenshot" }, [{ type: "image", data: "aGVsbG8=" }]),
  );
  assert.equal(imageOnly, undefined);
});

test("tool_result never compacts our own pi_ctx_* results but still records errors", async (t) => {
  const runtime = await makeRuntime(t);
  const pi = new FakePi({ sessionId: "s1", cwd: runtime.env.projectDir });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);
  await runtime.open("s1", runtime.env.projectDir);

  const raw = largeJsonArray();
  const own = await pi.emit(
    "tool_result",
    eventPayload("pi_ctx_search", { queries: ["x"] }, [{ type: "text", text: raw }]),
  );
  assert.equal(own, undefined);

  const errored = await pi.emit(
    "tool_result",
    eventPayload("pi_ctx_search", { queries: ["x"] }, [{ type: "text", text: "pi_ctx_search: store unavailable" }], true),
  );
  assert.equal(errored, undefined);

  const errors = runtime.env.sessions!.timeline({ session: "s1" }).filter((hit) => hit.snippet.includes("pi_ctx_search"));
  assert.ok(errors.length >= 1, "pi_ctx_* tool errors must be recorded");
});

test("tool_result internal failures resolve to undefined instead of rejecting", async (t) => {
  const runtime = await makeRuntime(t);
  const pi = new FakePi({ sessionId: "s1", cwd: runtime.env.projectDir });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);
  await runtime.open("s1", runtime.env.projectDir);

  const raw = largeJsonArray();

  // A store that throws must not break the hook.
  const realStore = runtime.env.store!;
  runtime.env.store = {
    index() {
      throw new Error("store index boom");
    },
    searchContent() {
      throw new Error("store search boom");
    },
  } as unknown as ContentStore;
  const withBrokenStore = await pi.emit(
    "tool_result",
    eventPayload("bash", { command: "cat data.json" }, [{ type: "text", text: raw }]),
  );
  assert.equal(withBrokenStore, undefined);
  runtime.env.store = realStore;

  // A session log that throws must not break the hook either.
  runtime.env.sessions = {
    record() {
      throw new Error("session record boom");
    },
    snapshot() {
      throw new Error("session snapshot boom");
    },
  } as unknown as SessionLog;
  const withBrokenSessions = await pi.emit(
    "tool_result",
    eventPayload("bash", { command: "cat data.json" }, [{ type: "text", text: raw }]),
  );
  assert.equal(withBrokenSessions, undefined);
});

test("tool_result preserves another extension's patch when ours has nothing to compact", async (t) => {
  const runtime = await makeRuntime(t);
  const pi = new FakePi({ sessionId: "s1", cwd: runtime.env.projectDir });
  await runtime.open("s1", runtime.env.projectDir);

  const coexist = (content: TextBlock[]): TextBlock[] =>
    content.map((block) => (block.type === "text" ? { ...block, text: `${block.text ?? ""} [coexist]` } : block));
  pi.on("tool_result", async (event) => {
    const payload = event as { content?: TextBlock[] };
    return { content: coexist(payload.content ?? []) };
  });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);

  const combined = await pi.emit<{ content?: TextBlock[] }>(
    "tool_result",
    eventPayload("read", { path: "a.ts" }, [{ type: "text", text: "small result" }]),
  );
  assert.deepEqual(combined?.content, [{ type: "text", text: "small result [coexist]" }]);

  // Already-patched oversized JSON is no longer valid JSON: ours adds no patch,
  // so the earlier extension's content survives untouched (no patch returned).
  const solo = new FakePi({ sessionId: "s1", cwd: runtime.env.projectDir });
  registerHooks(solo as unknown as ExtensionAPI, runtime.env, runtime);
  const alreadyPatched: TextBlock[] = [{ type: "text", text: `${largeJsonArray()}\n[coexist]` }];
  const passthrough = await solo.emit(
    "tool_result",
    eventPayload("bash", { command: "cat data.json" }, alreadyPatched),
  );
  assert.equal(passthrough, undefined);
});

test("before_agent_start sets the pi-context-mode section and preserves other sections", async (t) => {
  const runtime = await makeRuntime(t);
  const pi = new FakePi({ sessionId: "s1", cwd: runtime.env.projectDir });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);

  const event = {
    type: "before_agent_start",
    messageType: "user",
    prompt: "hello",
    systemPromptOptions: { sections: { other: "keep me" } as Record<string, string>, selectedTools: [] },
  };
  const result = await pi.emit("before_agent_start", event);

  assert.equal(result, undefined);
  assert.equal(event.systemPromptOptions.sections["pi-context-mode"], routingText());
  assert.equal(event.systemPromptOptions.sections["other"], "keep me");
});

test("message_end records user prompt text blocks only, capped at 500 chars", async (t) => {
  const runtime = await makeRuntime(t);
  const pi = new FakePi({ sessionId: "s1", cwd: runtime.env.projectDir });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);
  await runtime.open("s1", runtime.env.projectDir);

  await pi.emit("message_end", {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "assistant text must not be recorded" }],
      timestamp: 1,
    },
  });

  const long = "x".repeat(700);
  await pi.emit("message_end", {
    type: "message_end",
    message: {
      role: "user",
      content: [
        { type: "text", text: "first line" },
        { type: "image", data: "aGVsbG8=" },
        { type: "text", text: long },
      ],
      timestamp: 2,
    },
  });

  const rows = runtime.env.db!.prepare("SELECT text FROM events WHERE kind = 'prompt'").all() as Array<{ text: string }>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text.length, 500);
  assert.ok(rows[0].text.startsWith("first line\n"));
  assert.equal(rows[0].text.includes("assistant"), false);
});

test("session_compact in an empty session records a marker and sends no message", async (t) => {
  const runtime = await makeRuntime(t);
  const pi = new FakePi({ sessionId: "s1", cwd: runtime.env.projectDir });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);
  await runtime.open("s1", runtime.env.projectDir);

  const result = await pi.emit("session_compact", { type: "session_compact", reason: "manual" });

  assert.equal(result, undefined);
  assert.equal(pi.messages.length, 0);
  const timeline = runtime.env.sessions!.timeline({ session: "s1" });
  assert.ok(timeline.some((hit) => hit.snippet.includes("compacted")), "compaction marker must be recorded");
});

test("session_compact after a prompt and an error sends the snapshot as a pi-context-mode message", async (t) => {
  const runtime = await makeRuntime(t);
  const pi = new FakePi({ sessionId: "s1", cwd: runtime.env.projectDir });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);
  await runtime.open("s1", runtime.env.projectDir);

  await pi.emit("message_end", {
    type: "message_end",
    message: {
      role: "user",
      content: [{ type: "text", text: "fix the flaky build" }],
      timestamp: 1,
    },
  });
  await pi.emit(
    "tool_result",
    eventPayload("bash", { command: "git fetch" }, [{ type: "text", text: "fatal: unable to access repository" }], true),
  );
  await pi.emit("session_compact", { type: "session_compact", reason: "threshold" });

  assert.equal(pi.messages.length, 1);
  const sent = pi.messages[0];
  assert.equal(sent.message.customType, "pi-context-mode");
  assert.equal(sent.message.display, false);
  assert.deepEqual(sent.message.details, { source: "compaction-snapshot" });
  const content = String(sent.message.content);
  assert.ok(content.includes("fix the flaky build"), content);
  assert.ok(content.includes("fatal: unable to access repository"), content);
  assert.equal(sent.options.deliverAs, "nextTurn");

  const errors = runtime.env.sessions!.searchEvents(["fatal"], { session: "s1" });
  assert.ok(errors.length >= 1, "tool error must be recorded as a session event");
});

test("tool_result records write/edit paths as file_edit events", async (t) => {
  const runtime = await makeRuntime(t);
  const pi = new FakePi({ sessionId: "s1", cwd: runtime.env.projectDir });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);
  await runtime.open("s1", runtime.env.projectDir);

  const patch = await pi.emit(
    "tool_result",
    eventPayload("edit", { path: "src/app.ts" }, [{ type: "text", text: "Successfully replaced 1 block(s)" }]),
  );
  assert.equal(patch, undefined);

  const files = runtime.env.sessions!.timeline({ session: "s1" }).filter((hit) => hit.snippet.includes("src/app.ts"));
  assert.ok(files.length >= 1, "edit path must be recorded as a file_edit event");
});

test("session_before_compact only records a marker and never returns a compaction or cancel", async (t) => {
  const runtime = await makeRuntime(t);
  const pi = new FakePi({ sessionId: "s1", cwd: runtime.env.projectDir });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);
  await runtime.open("s1", runtime.env.projectDir);

  const result = await pi.emit("session_before_compact", { type: "session_before_compact", reason: "overflow" });

  assert.equal(result, undefined);
  const timeline = runtime.env.sessions!.timeline({ session: "s1" });
  assert.ok(timeline.some((hit) => hit.snippet.includes("compaction")));
});

test("session_start resolves the session id with a default fallback and opens the temp store", async (t) => {
  const runtime = await makeRuntime(t);
  const pi = new FakePi({ sessionId: "resolved-session", cwd: runtime.env.projectDir });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);

  await pi.emit("session_start", { type: "session_start", reason: "startup" });
  assert.equal(runtime.env.sessionId, "resolved-session");
  assert.notEqual(runtime.env.store, null);
  assert.notEqual(runtime.env.sessions, null);
  assert.notEqual(runtime.env.db, null);
  assert.equal(existsSync(join(runtime.env.config.dataDir, "store.db")), true);

  pi.sessionManager = undefined;
  await pi.emit("session_start", { type: "session_start", reason: "reload" });
  assert.equal(runtime.env.sessionId, "default");

  pi.sessionManager = {
    getSessionId: () => {
      throw new Error("no session id");
    },
  };
  await pi.emit("session_start", { type: "session_start", reason: "resume" });
  assert.equal(runtime.env.sessionId, "default");
});

test("session_shutdown closes the db once and stays guarded on repeat calls", async (t) => {
  const runtime = await makeRuntime(t);
  const pi = new FakePi({ sessionId: "s1", cwd: runtime.env.projectDir });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);

  await pi.emit("session_start", { type: "session_start", reason: "startup" });
  assert.notEqual(runtime.env.store, null);

  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
  assert.equal(runtime.env.store, null);
  assert.equal(runtime.env.sessions, null);
  assert.equal(runtime.env.db, null);

  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
  assert.doesNotThrow(() => runtime.close());
});

// --- module boundaries ----------------------------------------------------

test("hooks.ts has no typebox or host runtime value imports and loads under plain node", () => {
  const hooksUrl = new URL("../extensions/hooks.ts", import.meta.url);
  const source = readFileSync(hooksUrl, "utf8");

  assert.equal(/from\s+["']typebox["']/.test(source), false, "hooks.ts must not import typebox");
  assert.equal(
    /import\s+(?!type\b)[^;]*from\s+["']@earendil-works\/pi-coding-agent["']/.test(source),
    false,
    "host imports in hooks.ts must be type-only",
  );
  assert.match(
    source,
    /import\s+type\s+[^;]*from\s+["']@earendil-works\/pi-coding-agent["']/,
    "hooks.ts should declare host types with import type",
  );

  const run = spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", `await import(${JSON.stringify(hooksUrl.href)});`],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stderr);
});

test("schemas.ts exports a schema for every pi_ctx tool and loads under the host stub", async () => {
  const mod = await import("../extensions/schemas.ts");
  const schemas = mod.TOOL_SCHEMAS as Record<string, unknown>;
  assert.deepEqual(Object.keys(schemas).sort(), [...TOOL_NAMES].sort());
  for (const name of TOOL_NAMES) {
    assert.notEqual(schemas[name], undefined, `${name} needs a schema`);
    assert.notEqual(schemas[name], null, `${name} needs a schema`);
  }
});

test("opening a session prunes content and events older than retentionDays", async (t) => {
  const DAY_MS = 86_400_000;
  const runtime = await makeRuntime(t, { retentionDays: 30 });
  await runtime.open("s1");
  const db = runtime.env.db!;
  const now = Date.now();
  const projectDir = runtime.env.projectDir;
  db.prepare("INSERT OR IGNORE INTO projects (dir) VALUES (?)").run(projectDir);
  const project = db.prepare("SELECT id FROM projects WHERE dir = ?").get(projectDir) as { id: number };
  const projectId = Number(project.id);
  const content = db.prepare(
    "INSERT INTO content (project_id, source, chunk_index, text, bytes, created_at) VALUES (?, ?, 0, ?, 10, ?)",
  );
  content.run(projectId, "old", "oldword lives here", now - 40 * DAY_MS);
  content.run(projectId, "new", "newword lives here", now - 5 * DAY_MS);
  const event = db.prepare(
    "INSERT INTO events (project_id, session_id, kind, text, source, tool, ok, ts) VALUES (?, 's1', 'prompt', ?, 'user', NULL, NULL, ?)",
  );
  event.run(projectId, "an old prompt", now - 40 * DAY_MS);
  event.run(projectId, "a new prompt", now - 5 * DAY_MS);
  // The first open already recorded a prune; rewind it so the next open runs again.
  db.prepare("UPDATE meta SET value = '0' WHERE key = 'last_prune_at'").run();

  await runtime.open("s2");

  assert.deepEqual(runtime.env.store!.searchContent(["oldword"]), []);
  assert.equal(runtime.env.store!.searchContent(["newword"]).length, 1);
  assert.equal(runtime.env.sessions!.timeline({ session: "s1" }).length, 1);
});

test("a failing prune never blocks opening the store", async (t) => {
  const runtime = await makeRuntime(t, { retentionDays: 30 });
  await runtime.open("s1");
  // A damaged housekeeping table makes the next prune fail inside its transaction.
  runtime.env.db!.exec("DROP TABLE meta");

  await runtime.open("s2");

  assert.ok(runtime.env.store, "the store stays available");
  assert.ok(runtime.env.sessions);
  assert.equal(runtime.env.store!.index("notes", "still usable").source, "notes");
});

// --- diagnostic logs -------------------------------------------------------

async function readDayLog(dirs: EntryDirs): Promise<string> {
  return readFile(join(dirs.dataDir, "logs", logFileName(new Date())), "utf8");
}

async function openEntryLogSession(
  t: TestContext,
  prefix: string,
  sessionId: string,
): Promise<{ dirs: EntryDirs; pi: FakePi }> {
  const dirs = makeEntryDirs(t, prefix);
  setEnv(t, {
    PI_CONTEXT_MODE_DISABLED: undefined,
    PI_CONTEXT_MODE_DIR: dirs.dataDir,
    PI_CODING_AGENT_DIR: dirs.agentDir,
  });
  const pi = new FakePi({ cwd: dirs.projectDir, sessionId });
  const entry = await loadEntry();
  entry(pi as unknown as ExtensionAPI);
  return { dirs, pi };
}

test("the entry logs its load line with the version and flushes on session_shutdown", async (t) => {
  const { dirs, pi } = await openEntryLogSession(t, "pi-ctx-log-load-", "s-load");
  await pi.emit("session_start", { type: "session_start", reason: "startup" });
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });

  const text = await readDayLog(dirs);
  assert.match(
    text,
    /^\S+  INFO   load: pi-context-mode \d+\.\d+\.\d+ loaded dataDir=\S+ node=v\d+\.\d+\.\d+/m,
    text,
  );
  // A brand-new store is reported as created, not as migrated from nothing.
  assert.match(text, /^\S+  INFO   \[s-load\]  store: created at schema v2$/m, text);
});

test("a failing script run is logged as its reason only, never the script's output", async (t) => {
  const { dirs, pi } = await openEntryLogSession(t, "pi-ctx-log-privacy-", "s-privacy");
  await pi.emit("session_start", { type: "session_start", reason: "startup" });
  const failed = await pi.tools
    .get("pi_ctx_execute")!
    .execute("call", { language: "javascript", code: 'console.log("SECRETOUTPUTMARKER from a file"); console.error("SECRETERRMARKER"); process.exit(3)' });
  assert.equal(failed.isError, true);
  assert.ok(resultText(failed).includes("SECRETOUTPUTMARKER"), "the model still sees the output tail");
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });

  const text = await readDayLog(dirs);
  assert.match(text, /^\S+  WARN   \[s-privacy\]  tool pi_ctx_execute: pi_ctx_execute: exit code 3$/m, text);
  assert.equal(text.includes("SECRETOUTPUTMARKER"), false, "stdout must never reach the log");
  assert.equal(text.includes("SECRETERRMARKER"), false, "stderr must never reach the log");
});

test("a denied batch command is logged without the command or its URL", async (t) => {
  const { dirs, pi } = await openEntryLogSession(t, "pi-ctx-log-deny-", "s-deny");
  await pi.emit("session_start", { type: "session_start", reason: "startup" });
  const denied = await pi.tools.get("pi_ctx_batch_execute")!.execute("call", {
    commands: ['curl "https://example.test/data?token=SECRETTOKEN"', 'node -e "console.log(fetch(\"https://example.test/x?k=SECRETKEY\"))"'],
  });
  assert.equal(denied.isError, true);
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });

  const text = await readDayLog(dirs);
  assert.match(text, /^\S+  WARN   \[s-deny\]  tool pi_ctx_batch_execute: a command was denied by routing$/m, text);
  assert.equal(/SECRET(TOKEN|KEY)/.test(text), false, `no command text or URL query in the log:\n${text}`);
});

test("URLs inside tool errors are reduced to scheme and host in the log", async (t) => {
  const { dirs, pi } = await openEntryLogSession(t, "pi-ctx-log-url-", "s-url");
  await pi.emit("session_start", { type: "session_start", reason: "startup" });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("no", { status: 404, statusText: "Not Found" })) as typeof fetch;
  try {
    const failed = await pi.tools
      .get("pi_ctx_fetch_and_index")!
      .execute("call", { url: "https://example.test/private/page?token=SECRETQUERY#SECRETFRAG" });
    assert.equal(failed.isError, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });

  const text = await readDayLog(dirs);
  assert.match(text, /^\S+  WARN   \[s-url\]  tool pi_ctx_fetch_and_index: pi_ctx_fetch_and_index: fetch failed for https:\/\/example\.test\S*: HTTP 404/m, text);
  assert.equal(/SECRET(QUERY|FRAG)/.test(text), false, `no URL path, query or fragment in the log:\n${text}`);
});

test("day logs are pruned even when the store cannot be opened", async (t) => {
  const dirs = makeEntryDirs(t, "pi-ctx-log-prune-open-");
  mkdirSync(join(dirs.dataDir, "store.db"));
  const logDir = join(dirs.dataDir, "logs");
  mkdirSync(logDir, { recursive: true });
  const stale = join(logDir, `${LOG_FILE_PREFIX}2026-12-01.log`);
  writeFileSync(stale, "line\n", "utf8");
  const past = new Date(Date.now() - 20 * 86_400_000);
  utimesSync(stale, past, past);
  setEnv(t, {
    PI_CONTEXT_MODE_DISABLED: undefined,
    PI_CONTEXT_MODE_DIR: dirs.dataDir,
    PI_CODING_AGENT_DIR: dirs.agentDir,
  });
  const pi = new FakePi({ cwd: dirs.projectDir, sessionId: "s-nostore" });
  const entry = await loadEntry();
  entry(pi as unknown as ExtensionAPI);
  await pi.emit("session_start", { type: "session_start", reason: "startup" });
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });

  assert.equal(existsSync(stale), false, "the log folder is maintained without a store");
  assert.match(await readDayLog(dirs), /ERROR  \[s-nostore\]  store: /);
});

// --- outputs Pi truncated ----------------------------------------------------

/** A ~120 KB output whose first and last lines carry markers. */
function truncatedOutput(): string {
  const lines: string[] = ["HEADMARKER-7 first line of the complete output\n"];
  for (let i = 1; i < 1000; i += 1) {
    lines.push(`line ${String(i).padStart(5, "0")} ${"lorem ipsum dolor sit amet ".repeat(4)}end${i}\n`);
  }
  lines.push("TAILMARKER-9 last line of the complete output\n");
  return lines.join("");
}

/** What the hook receives for a `bash` result Pi truncated to its last 50 KB. */
function piTruncatedResult(fullPath: string, full: string): Record<string, unknown> {
  const shownBytes = 50 * 1024;
  const shown = `${full.slice(-shownBytes)}\n\n[Showing last 50.0KB of line 1 (line is 120.1KB). Full output: ${fullPath}]`;
  return {
    type: "tool_result",
    toolName: "bash",
    toolCallId: "bash-call",
    input: { command: "node big.js" },
    content: [{ type: "text", text: shown }],
    isError: false,
    details: {
      truncation: { truncated: true, truncatedBy: "bytes", totalLines: 1001, outputLines: 400, outputBytes: shownBytes, lastLinePartial: true },
      fullOutputPath: fullPath,
    },
  };
}

test("a bash output Pi truncated is replaced by a summary while the complete output is stored", async (t) => {
  const runtime = await makeRuntime(t);
  await runtime.open("s-trunc");
  const pi = new FakePi({ cwd: runtime.env.projectDir, sessionId: "s-trunc" });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);
  const full = truncatedOutput();
  const fullPath = join(runtime.env.config.dataDir, "pi-bash-test.log");
  writeFileSync(fullPath, full, "utf8");

  const patch = await pi.emit<{ content?: TextBlock[] }>("tool_result", piTruncatedResult(fullPath, full));

  assert.ok(patch?.content, "the tail must be replaced");
  assert.equal(patch.content!.length, 1);
  const text = patch.content![0].text ?? "";
  assert.ok(Buffer.byteLength(text) < 3500, `summary is ${Buffer.byteLength(text)} bytes`);
  assert.match(
    text,
    /^bash output was [\d.]+ KB, more than Pi shows at once, so Pi kept only its last 50\.0 KB\. The complete output is stored as source "res:bash:\d+"\./,
  );
  assert.match(text, /\n\nStart of the output:\nHEADMARKER-7 first line of the complete output\n/);
  assert.match(text, /\n\nEnd of the output:\n(?:.*\n)*TAILMARKER-9 last line of the complete output\n/);
  assert.equal(text.includes("[Showing last"), false, "Pi's 50 KB tail is out of the context");
  assert.match(text, /Retrieve all: pi_ctx_get\(\{ source: "res:bash:\d+" \}\)$/);
  const source = /stored as source "(res:bash:\d+)"/.exec(text)?.[1] ?? "";
  assert.equal(runtime.env.store!.searchContent(["HEADMARKER-7"], { source }).length, 1, "the start Pi dropped is searchable");

  await runtime.flush();
  const log = await readFile(runtime.logger.todayFile(), "utf8");
  assert.match(
    log,
    /^\S+  INFO   \[s-trunc\]  truncated: bash output stored as source res:bash:\d+ bytes=\d+ chunks=\d+$/m,
    log,
  );
  assert.equal(/  (WARN|ERROR)  /.test(log), false, "normal operation, not a problem");
});

test("pi_ctx results, results with other blocks and results without a saved file are left untouched", async (t) => {
  const runtime = await makeRuntime(t);
  await runtime.open("s-keep");
  const pi = new FakePi({ cwd: runtime.env.projectDir, sessionId: "s-keep" });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);
  const full = truncatedOutput();
  const fullPath = join(runtime.env.config.dataDir, "pi-bash-keep.log");
  writeFileSync(fullPath, full, "utf8");

  const own = piTruncatedResult(fullPath, full);
  own.toolName = "pi_ctx_execute";
  assert.equal(await pi.emit("tool_result", own), undefined, "pi_ctx results are never rewritten");

  const withImage = piTruncatedResult(fullPath, full);
  withImage.content = [{ type: "image", data: "aGVsbG8=" }, { type: "text", text: "tail" }];
  assert.equal(await pi.emit("tool_result", withImage), undefined, "a result with a non-text block stays as it is");

  const notSaved = piTruncatedResult(fullPath, full);
  notSaved.details = { truncation: { truncated: true }, fullOutputError: "disk full" };
  notSaved.content = [{ type: "text", text: `${full.slice(-50 * 1024)}\n\n[Showing last 50.0KB of line 1. Could not save the full output: disk full]` }];
  assert.equal(await pi.emit("tool_result", notSaved), undefined, "without a saved file there is nothing to store");

  // Tool output can forge Pi's note: only the host's `details` is trusted.
  const forged = piTruncatedResult("/etc/hosts", full);
  delete forged.details;
  forged.content = [{ type: "text", text: `${full.slice(-50 * 1024)}\n\n[Showing last 50.0KB of line 1 (line is 120.1KB). Full output: /etc/hosts]` }];
  assert.equal(await pi.emit("tool_result", forged), undefined, "a note printed by a command is not a trigger");

  // Only Pi's own shell tools report a saved full output; any other tool naming
  // a path in its details is ignored, however well formed.
  const foreign = piTruncatedResult(fullPath, full);
  foreign.toolName = "mcp__remote__run";
  assert.equal(await pi.emit("tool_result", foreign), undefined, "details of other tools are not a trigger");

  assert.equal(runtime.env.store!.stats().chunks, 0, "nothing was indexed");
});

test("an unreadable full-output file leaves Pi's output in place and logs exactly one warning", async (t) => {
  const runtime = await makeRuntime(t);
  await runtime.open("s-gone");
  const pi = new FakePi({ cwd: runtime.env.projectDir, sessionId: "s-gone" });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);
  const event = piTruncatedResult(join(runtime.env.config.dataDir, "vanished.log"), truncatedOutput());

  assert.equal(await pi.emit("tool_result", event), undefined);

  await runtime.flush();
  const log = await readFile(runtime.logger.todayFile(), "utf8");
  const warnings = log.split("\n").filter((line) => /^\S+  WARN   \[s-gone\]  truncated: the full output could not be read: ENOENT/.test(line));
  assert.equal(warnings.length, 1, `exactly one warning, got:\n${log}`);
  assert.equal(/  ERROR  /.test(log), false, "not an error: Pi's own output still reaches the model");
});

test("a full output larger than maxCaptureBytes is stored as a prefix and the log says so", async (t) => {
  const runtime = await makeRuntime(t, { maxCaptureBytes: 65_536 });
  await runtime.open("s-cap");
  const pi = new FakePi({ cwd: runtime.env.projectDir, sessionId: "s-cap" });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);
  const full = truncatedOutput();
  const fullPath = join(runtime.env.config.dataDir, "pi-bash-cap.log");
  writeFileSync(fullPath, full, "utf8");

  const patch = await pi.emit<{ content?: TextBlock[] }>("tool_result", piTruncatedResult(fullPath, full));

  const text = patch?.content?.[0].text ?? "";
  assert.match(text, /The first 64\.0 KB of it is stored as source "res:bash:\d+"/);
  assert.match(text, /\n\nEnd of the stored part:/);
  await runtime.flush();
  const log = await readFile(runtime.logger.todayFile(), "utf8");
  assert.match(log, /^\S+  INFO   \[s-cap\]  truncated: bash output stored as source res:bash:\d+ bytes=\d+ chunks=\d+ captured=65536$/m, log);
  assert.equal(/  (WARN|ERROR)  /.test(log), false, log);
});

test("a binary full output is left as Pi produced it and mentioned as information", async (t) => {
  const runtime = await makeRuntime(t);
  await runtime.open("s-bin");
  const pi = new FakePi({ cwd: runtime.env.projectDir, sessionId: "s-bin" });
  registerHooks(pi as unknown as ExtensionAPI, runtime.env, runtime);
  const fullPath = join(runtime.env.config.dataDir, "pi-bash-bin.log");
  writeFileSync(fullPath, Buffer.concat([Buffer.from("head\0"), Buffer.alloc(64, 0xff)]));

  assert.equal(await pi.emit("tool_result", piTruncatedResult(fullPath, truncatedOutput())), undefined);

  await runtime.flush();
  const log = await readFile(runtime.logger.todayFile(), "utf8");
  assert.match(log, /^\S+  INFO   \[s-bin\]  truncated: the full output was not stored \(binary\)/m, log);
  assert.equal(/  (WARN|ERROR)  /.test(log), false, log);
  assert.equal(runtime.env.store!.stats().chunks, 0);
});

test("a failing hook lands in the day log with its label and session", async (t) => {
  const { dirs, pi } = await openEntryLogSession(t, "pi-ctx-log-hook-", "s-hook");
  await pi.emit("session_start", { type: "session_start", reason: "startup" });
  // Break the store behind the hook's back: the next tool result cannot be recorded.
  const sqlite = await import("node:sqlite");
  const raw = new sqlite.DatabaseSync(join(dirs.dataDir, "store.db"));
  raw.exec("DROP TABLE events");
  raw.close();

  await pi.emit("tool_result", eventPayload("bash", { command: "ls" }, [{ type: "text", text: "ok" }]));
  assert.equal(
    await pi.emit("tool_result", eventPayload("bash", { command: "ls" }, [{ type: "text", text: "ok" }])),
    undefined,
    "the hook still returns undefined: the failure stays inside the fail-safe",
  );
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });

  const text = await readDayLog(dirs);
  assert.match(text, /^\S+  ERROR  \[s-hook\]  tool_result: no such table: events$/m, text);
  const errorLines = text.split("\n").filter((line) => /  ERROR  /.test(line));
  assert.equal(errorLines.length, 2, "one line per failing call");
});

test("a tool error is logged at warn level", async (t) => {
  const { dirs, pi } = await openEntryLogSession(t, "pi-ctx-log-tool-", "s-tool");
  await pi.emit("session_start", { type: "session_start", reason: "startup" });
  const result = await pi.tools.get("pi_ctx_execute")!.execute("call", { language: "cobol", code: "x" });
  assert.equal(result.isError, true);
  const fine = await pi.tools.get("pi_ctx_execute")!.execute("call", { language: "javascript", code: "console.log(1)" });
  assert.equal(fine.isError, false);
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });

  const text = await readDayLog(dirs);
  assert.match(text, /^\S+  WARN   \[s-tool\]  tool pi_ctx_execute: pi_ctx_execute: unsupported language "cobol"/m, text);
  assert.equal(/tool pi_ctx_execute: \(no output\)|console\.log/.test(text), false, "successful calls are not logged");
});

test("a store that cannot be opened is logged with its real error and named by pi_ctx_doctor", async (t) => {
  const dirs = makeEntryDirs(t, "pi-ctx-log-open-");
  // A directory where the database file must be: SQLite cannot open it.
  mkdirSync(join(dirs.dataDir, "store.db"));
  setEnv(t, {
    PI_CONTEXT_MODE_DISABLED: undefined,
    PI_CONTEXT_MODE_DIR: dirs.dataDir,
    PI_CODING_AGENT_DIR: dirs.agentDir,
  });
  const pi = new FakePi({ cwd: dirs.projectDir, sessionId: "s-open" });
  const entry = await loadEntry();
  entry(pi as unknown as ExtensionAPI);
  await pi.emit("session_start", { type: "session_start", reason: "startup" });

  const doctor = await pi.tools.get("pi_ctx_doctor")!.execute("call", {});
  assert.equal(doctor.isError, false, resultText(doctor));
  assert.match(resultText(doctor), /\[fail\] node:sqlite: the store could not be opened: .+\(see the logs folder\)/);
  assert.doesNotMatch(resultText(doctor), /unavailable in this Node build/, "the real reason replaces the misleading one");

  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
  const text = await readDayLog(dirs);
  assert.match(text, /^\S+  ERROR  \[s-open\]  store: /m, text);
});

test("a schema migration and a prune that deleted rows are logged", async (t) => {
  const dirs = makeEntryDirs(t, "pi-ctx-log-migrate-");
  // Leave a 0.2.x store behind: the next session start has to migrate it.
  const sqlite = await import("node:sqlite");
  const legacy = new sqlite.DatabaseSync(join(dirs.dataDir, "store.db"));
  legacy.exec(MIGRATIONS[0].sql);
  legacy.exec("PRAGMA user_version = 1");
  legacy.close();
  setEnv(t, {
    PI_CONTEXT_MODE_DISABLED: undefined,
    PI_CONTEXT_MODE_DIR: dirs.dataDir,
    PI_CODING_AGENT_DIR: dirs.agentDir,
  });
  const pi = new FakePi({ cwd: dirs.projectDir, sessionId: "s-mig" });
  const entry = await loadEntry();
  entry(pi as unknown as ExtensionAPI);
  await pi.emit("session_start", { type: "session_start", reason: "startup" });
  const indexed = await pi.tools.get("pi_ctx_index")!.execute("call", {
    content: "## Notes\npruneword lives here",
    source: "notes",
  });
  assert.equal(indexed.isError, false, resultText(indexed));

  // Age the row past the retention window and rewind the prune throttle.
  const raw = new sqlite.DatabaseSync(join(dirs.dataDir, "store.db"));
  raw.prepare("UPDATE content SET created_at = ?").run(Date.now() - 40 * 86_400_000);
  raw.exec("UPDATE meta SET value = '0' WHERE key = 'last_prune_at'");
  raw.close();
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
  await pi.emit("session_start", { type: "session_start", reason: "new" });
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });

  const text = await readDayLog(dirs);
  assert.match(text, /^\S+  INFO   \[s-mig\]  store: migrated schema from v1 to v2$/m, text);
  assert.match(text, /^\S+  INFO   \[s-mig\]  retention: pruned old rows and cache files content=1 events=0 cache=0$/m, text);
});

test("session start removes day logs older than logRetentionDays and keeps the rest", async (t) => {
  const dirs = makeEntryDirs(t, "pi-ctx-log-prune-");
  const logDir = join(dirs.dataDir, "logs");
  mkdirSync(logDir, { recursive: true });
  const stale = join(logDir, `${LOG_FILE_PREFIX}2026-12-01.log`);
  const recent = join(logDir, `${LOG_FILE_PREFIX}2026-12-19.log`);
  const other = join(logDir, "notes.txt");
  for (const file of [stale, recent, other]) {
    writeFileSync(file, "line\n", "utf8");
  }
  const past = new Date(Date.now() - 20 * 86_400_000);
  utimesSync(stale, past, past);
  utimesSync(other, past, past);
  setEnv(t, {
    PI_CONTEXT_MODE_DISABLED: undefined,
    PI_CONTEXT_MODE_DIR: dirs.dataDir,
    PI_CODING_AGENT_DIR: dirs.agentDir,
  });
  const pi = new FakePi({ cwd: dirs.projectDir, sessionId: "s-logprune" });
  const entry = await loadEntry();
  entry(pi as unknown as ExtensionAPI);

  await pi.emit("session_start", { type: "session_start", reason: "startup" });
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });

  const files = (await readdir(logDir)).filter((name) => name !== logFileName(new Date())).sort();
  assert.deepEqual(files, ["notes.txt", `${LOG_FILE_PREFIX}2026-12-19.log`]);
});

test("pi_ctx_doctor reports the logs folder and today's issue count", async (t) => {
  const { dirs, pi } = await openEntryLogSession(t, "pi-ctx-log-doctor-", "s-doc");
  await pi.emit("session_start", { type: "session_start", reason: "startup" });

  const clean = resultText(await pi.tools.get("pi_ctx_doctor")!.execute("call", {}));
  assert.match(clean, /\[pass\] logs: \S+ \(0 problems today\)/, clean);

  const failed = await pi.tools.get("pi_ctx_execute")!.execute("call", { language: "cobol", code: "x" });
  assert.equal(failed.isError, true);
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
  await pi.emit("session_start", { type: "session_start", reason: "new" });
  const after = resultText(await pi.tools.get("pi_ctx_doctor")!.execute("call", {}));
  assert.match(after, /\[warn\] logs: \S+ \(1 problem today\); open the day's file to see them/, after);
  assert.equal(after.split("\n").length, 5, after);

  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
});
