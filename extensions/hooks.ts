import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import type { Config } from "../src/config.ts";
import { compactToolResultContent, type ToolResultBlock } from "../src/compress.ts";
import { openDb, type Db } from "../src/db.ts";
import { debugStderr, failSafe } from "../src/failsafe.ts";
import { routingText } from "../src/prompt.ts";
import { pruneStore } from "../src/retention.ts";
import { fullOutputPathOf, storeOversizedOutput } from "../src/truncated.ts";
import { evaluateToolCall } from "../src/routing.ts";
import { Logger, pruneLogs } from "../src/logger.ts";
import { SessionLog } from "../src/session.ts";
import { ContentStore } from "../src/store.ts";
import type { ToolEnv } from "../src/types.ts";

const DEFAULT_SESSION_ID = "default";
const MAX_EVENT_TEXT = 500;
const COMPACTION_CUSTOM_TYPE = "pi-context-mode";

interface PiRuntimeOptions {
  projectDir: string;
  agentDir: string;
}

interface ToolCallEventLike {
  toolName: string;
  toolCallId?: string;
  input?: Record<string, unknown>;
}

interface ToolResultEventLike extends ToolCallEventLike {
  content?: ToolResultBlock[];
  isError?: boolean;
  /** Pi's per-tool details, e.g. `{ truncation, fullOutputPath }` for a truncated `bash` result. */
  details?: unknown;
}

interface MessageEndEventLike {
  message?: {
    role?: string;
    content?: string | Array<{ type?: string; text?: string }>;
  };
}

interface MessageContentBlock {
  type?: string;
  text?: string;
}

interface BeforeAgentStartEventLike {
  systemPromptOptions?: {
    sections?: Record<string, string>;
  };
}

interface SessionEventLike {
  reason?: string;
}

/**
 * Mutable session state for one extension instance. `env` is updated in place
 * so tools registered before `session_start` see the lazily opened DB/store
 * once a session begins and a closed store again after `session_shutdown`.
 */
export class PiRuntime {
  readonly env: ToolEnv;
  readonly logger: Logger;
  private db: Db | null = null;

  constructor(config: Config, options: PiRuntimeOptions) {
    this.env = {
      config,
      projectDir: options.projectDir,
      sessionId: DEFAULT_SESSION_ID,
      store: null,
      sessions: null,
      db: null,
      mcpConfigPath: join(options.agentDir, "mcp.json"),
      storeError: null,
    };
    this.logger = new Logger({ logDir: join(config.dataDir, "logs"), level: config.logLevel });
  }

  /** Set the session id (and optionally the project dir) and ensure the DB is open. */
  async open(sessionId: string, projectDir: string = this.env.projectDir): Promise<void> {
    this.env.sessionId = sessionId;
    this.logger.setSession(sessionId);
    if (typeof projectDir === "string" && projectDir !== "") {
      this.env.projectDir = projectDir;
    }
    // Housekeeping that needs no store: old day files go even when the store
    // cannot open, which is exactly when the log matters most.
    await failSafe("logs", () => pruneLogs(this.logger.logDir, this.env.config.logRetentionDays));
    if (this.db === null) {
      const dataDir = this.env.config.dataDir;
      try {
        mkdirSync(dataDir, { recursive: true });
      } catch {
        // openDb reports the failure; doctor explains an unwritable data dir.
      }
      let opened: Db | null = null;
      try {
        opened = await openDb(join(dataDir, "store.db"), {
          onMigrate: (from, to) =>
            this.logger.info("store", from === 0 ? `created at schema v${to}` : `migrated schema from v${from} to v${to}`),
        });
      } catch (err) {
        // Named for doctor and logged with the real reason: until now any open
        // failure looked like "node:sqlite is unavailable".
        this.env.db = null;
        this.env.store = null;
        this.env.sessions = null;
        this.env.storeError = err instanceof Error ? err.message : String(err);
        this.logger.error("store", err, { dataDir });
        debugStderr(`store failed: ${this.env.storeError}`);
        await this.logger.flush();
        return;
      }
      if (opened === null) {
        this.env.db = null;
        this.env.store = null;
        this.env.sessions = null;
        this.env.storeError = null;
        this.logger.warn("store", "node:sqlite is unavailable in this Node build; store-backed tools are disabled");
        await this.logger.flush();
        return;
      }
      this.db = opened;
    }
    this.env.storeError = null;
    this.env.db = this.db;
    this.env.store = new ContentStore(this.db, this.env.projectDir);
    this.env.sessions = new SessionLog(this.db, this.env.projectDir);
    await this.maintain();
    // Startup diagnostics reach the disk before any tool or doctor call can
    // read the folder, so the day log never lags behind what just happened.
    await this.logger.flush();
  }

  /** Wait until every log entry handed over so far is on disk. */
  flush(): Promise<void> {
    return this.logger.flush();
  }

  /** Store retention, once per session start, behind the same fail-safe as the hooks. */
  private async maintain(): Promise<void> {
    const db = this.db;
    const config = this.env.config;
    if (db === null) {
      return;
    }
    const pruned = await failSafe("retention", () =>
      pruneStore(db, {
        cacheDir: join(config.dataDir, "cache"),
        retentionDays: config.retentionDays,
      }),
    );
    if (pruned && !pruned.skipped && pruned.contentDeleted + pruned.eventsDeleted + pruned.cacheDeleted > 0) {
      this.logger.info("retention", "pruned old rows and cache files", {
        content: pruned.contentDeleted,
        events: pruned.eventsDeleted,
        cache: pruned.cacheDeleted,
      });
    }
  }

  close(): void {
    const db = this.db;
    this.db = null;
    this.env.db = null;
    this.env.store = null;
    this.env.sessions = null;
    if (db === null) {
      return;
    }
    try {
      db.close();
    } catch {
      // Closing an already-closed handle must never break shutdown.
    }
  }
}

export function registerHooks(pi: ExtensionAPI, env: ToolEnv, runtime: PiRuntime): void {
  pi.on("tool_call", async (event) => {
    return failSafe("tool_call", () => {
      const call = event as unknown as ToolCallEventLike;
      const input = call.input ?? {};
      const decision = evaluateToolCall(
        { toolName: call.toolName, input, cwd: env.projectDir },
        env.config.routing,
      );
      if (decision.action !== "deny") {
        return undefined;
      }
      recordBlockedCommand(env, call.toolName, input);
      return { block: true, reason: decision.reason };
    });
  });

  pi.on("tool_result", async (event) => {
    return failSafe("tool_result", async () => {
      const result = event as unknown as ToolResultEventLike;
      recordToolResultFacts(env, result);
      if (result.toolName.startsWith("pi_ctx_")) {
        return undefined;
      }
      const source = sourceForTool(result.toolName);
      // An output Pi itself cut to its last 50 KB is not JSON any more: store
      // the complete file Pi saved and show the model a summary instead.
      const stored = await storePiTruncatedOutput(runtime, result, source);
      if (stored !== null) {
        return stored;
      }
      const compacted = compactToolResultContent(result.content ?? [], {
        thresholdBytes: env.config.compressThresholdBytes,
        store: env.store,
        source: sourceForTool(result.toolName),
      });
      // The blocks come from the host event; only text blocks were rewritten.
      return compacted.compacted ? { content: compacted.content as ToolResultEvent["content"] } : undefined;
    });
  });

  pi.on("message_end", async (event) => {
    return failSafe("message_end", () => {
      const message = (event as unknown as MessageEndEventLike).message;
      const sessions = env.sessions;
      if (!message || message.role !== "user" || !sessions) {
        return undefined;
      }
      const text = textOfBlocks(message.content).trim().slice(0, MAX_EVENT_TEXT);
      if (text !== "") {
        sessions.record(env.sessionId, "prompt", text, { source: "user" });
      }
      return undefined;
    });
  });

  pi.on("session_start", async (_event, ctx) => {
    return failSafe("session_start", async () => {
      const projectDir = typeof ctx?.cwd === "string" && ctx.cwd !== "" ? ctx.cwd : env.projectDir;
      await runtime.open(resolveSessionId(ctx), projectDir);
      return undefined;
    });
  });

  pi.on("before_agent_start", async (event) => {
    return failSafe("before_agent_start", () => {
      const options = (event as unknown as BeforeAgentStartEventLike).systemPromptOptions;
      if (!options) {
        return undefined;
      }
      if (!options.sections || typeof options.sections !== "object") {
        options.sections = {};
      }
      options.sections["pi-context-mode"] = routingText();
      return undefined;
    });
  });

  // Observe-only: never returns a `compaction` or `{ cancel: true }`.
  pi.on("session_before_compact", async (event) => {
    return failSafe("session_before_compact", () => {
      recordCompaction(env, "compaction requested", event);
      return undefined;
    });
  });

  pi.on("session_compact", async (event) => {
    return failSafe("session_compact", () => {
      const sessions = env.sessions;
      if (!sessions) {
        return undefined;
      }
      const snapshot = sessions.snapshot(env.sessionId);
      if (snapshot !== "") {
        pi.sendMessage(
          {
            customType: COMPACTION_CUSTOM_TYPE,
            content: snapshot,
            display: false,
            details: { source: "compaction-snapshot" },
          },
          { deliverAs: "nextTurn" },
        );
      }
      sessions.record(env.sessionId, "compaction", compactionMarker("compacted", event), { source: "compaction" });
      return undefined;
    });
  });

  pi.on("session_shutdown", async () => {
    return failSafe("session_shutdown", async () => {
      runtime.close();
      // Entries written just before shutdown must reach the disk.
      await runtime.flush();
      return undefined;
    });
  });
}

/**
 * Replaces a result Pi truncated with a summary of the complete output, which
 * is indexed first. Returns null whenever the result is left as it was.
 */
const SAVED_OUTPUT_TOOLS = new Set(["bash", "powershell"]);

async function storePiTruncatedOutput(
  runtime: PiRuntime,
  result: ToolResultEventLike,
  source: string,
): Promise<{ content: ToolResultEvent["content"] } | null> {
  const store = runtime.env.store;
  const content = result.content ?? [];
  if (!store || content.length === 0) {
    return null;
  }
  // Only Pi's own shell tools report a saved full output. Any other tool
  // naming a path in its details (an MCP server, another extension) is ignored.
  if (!SAVED_OUTPUT_TOOLS.has(result.toolName)) {
    return null;
  }
  // Only a plain text result is rewritten; images and other blocks stay.
  if (!content.every((block) => block && block.type === "text" && typeof block.text === "string")) {
    return null;
  }
  const path = fullOutputPathOf(result.details);
  if (path === null) {
    return null;
  }
  const outcome = await storeOversizedOutput({
    path,
    store,
    source,
    toolName: result.toolName,
    maxCaptureBytes: runtime.env.config.maxCaptureBytes,
    shownBytes: shownBytesOf(result.details),
  });
  if (outcome.status === "skipped") {
    if (outcome.reason === "missing") {
      runtime.logger.warn("truncated", `the full output could not be read: ${outcome.error ?? "unknown error"}`);
    } else {
      runtime.logger.info("truncated", `the full output was not stored (${outcome.reason})`, { path });
    }
    return null;
  }
  const fields: Record<string, string | number> = { bytes: outcome.bytes, chunks: outcome.chunks };
  if (outcome.cappedBytes > 0) {
    fields.captured = outcome.cappedBytes;
  }
  runtime.logger.info("truncated", `${result.toolName} output stored as source ${source}`, fields);
  return { content: [{ type: "text", text: outcome.text }] };
}

function shownBytesOf(details: unknown): number | undefined {
  if (typeof details !== "object" || details === null) {
    return undefined;
  }
  const truncation = (details as { truncation?: { outputBytes?: unknown } }).truncation;
  const bytes = truncation?.outputBytes;
  return typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0 ? bytes : undefined;
}

function recordCompaction(env: ToolEnv, prefix: string, event: unknown): void {
  const sessions = env.sessions;
  if (sessions) {
    sessions.record(env.sessionId, "compaction", compactionMarker(prefix, event), { source: "compaction" });
  }
}

function compactionMarker(prefix: string, event: unknown): string {
  const reason = (event as SessionEventLike | undefined)?.reason;
  return typeof reason === "string" && reason !== "" ? `${prefix} (${reason})` : prefix;
}

function resolveSessionId(ctx: ExtensionContext | undefined): string {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    return typeof id === "string" && id !== "" ? id : DEFAULT_SESSION_ID;
  } catch {
    return DEFAULT_SESSION_ID;
  }
}

function recordBlockedCommand(env: ToolEnv, toolName: string, input: Record<string, unknown>): void {
  if (toolName !== "bash") {
    return;
  }
  const command = typeof input.command === "string" ? input.command.trim().slice(0, MAX_EVENT_TEXT) : "";
  if (command === "") {
    return;
  }
  try {
    env.sessions?.record(env.sessionId, "command", command, { source: "bash", tool: "bash", ok: false });
  } catch {
    // Recording must never weaken the block.
  }
}

function recordToolResultFacts(env: ToolEnv, event: ToolResultEventLike): void {
  const sessions = env.sessions;
  if (!sessions) {
    return;
  }
  const tool = event.toolName;
  const isError = event.isError === true;
  const meta = { source: tool, tool, ok: !isError };
  const input = event.input ?? {};

  if (tool === "bash") {
    const command = typeof input.command === "string" ? input.command.trim().slice(0, MAX_EVENT_TEXT) : "";
    if (command !== "") {
      sessions.record(env.sessionId, "command", command, meta);
    }
  }
  if (tool === "write" || tool === "edit") {
    const path = typeof input.path === "string" ? input.path.trim() : "";
    if (path !== "") {
      sessions.record(env.sessionId, "file_edit", path, meta);
    }
  }
  if (isError) {
    const text = textOfBlocks(event.content).trim().slice(0, MAX_EVENT_TEXT);
    if (text !== "") {
      sessions.record(env.sessionId, "error", text, { source: tool, tool, ok: false });
    }
  }
}

function textOfBlocks(content: string | MessageContentBlock[] | ToolResultBlock[] | undefined): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .filter((block): block is MessageContentBlock => !!block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("\n");
}

function sourceForTool(toolName: string): string {
  const safe = toolName.replace(/[^A-Za-z0-9_-]/g, "_");
  return `res:${safe}:${Date.now()}`;
}
