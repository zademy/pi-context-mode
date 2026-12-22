/**
 * Type-only stand-in for the subset of `@earendil-works/pi-coding-agent` this
 * extension uses.
 *
 * The real package is provided by the Pi host at runtime and is deliberately
 * not a devDependency: it would pull its whole dependency tree into every CI
 * job only to read types. These declarations mirror the host's public types
 * (Pi 1.11) for the members the hooks, the tool registrations and the commands
 * touch, so `npm run typecheck` can check them. `scripts/live-check.sh` runs
 * the same surface against a real `pi` binary.
 *
 * When a member is used here in a way the host does not declare, extend this
 * file from the host's `dist/core/extensions/types.d.ts`, never by loosening
 * the call site.
 */
declare module "@earendil-works/pi-coding-agent" {
  import type { Static, TSchema } from "typebox";

  export interface TextContent {
    type: "text";
    text: string;
  }

  export interface ImageContent {
    type: "image";
    data: string;
    mimeType: string;
  }

  export interface ExtensionUIContext {
    notify(message: string, type?: "info" | "warning" | "error"): void;
  }

  export interface ReadonlySessionManager {
    getSessionId(): string;
  }

  export interface ExtensionContext {
    ui: ExtensionUIContext;
    cwd: string;
    sessionManager: ReadonlySessionManager;
    compact(options?: { onComplete?: () => void; onError?: (error: Error) => void }): void;
  }

  export interface ExtensionCommandContext extends ExtensionContext {}

  export interface SessionStartEvent {
    type: "session_start";
    reason: "startup" | "reload" | "new" | "resume" | "fork";
  }

  export interface SessionShutdownEvent {
    type: "session_shutdown";
  }

  export type CompactionReason = "manual" | "threshold" | "overflow";

  export interface SessionBeforeCompactEvent {
    type: "session_before_compact";
    reason: CompactionReason;
  }

  export interface SessionCompactEvent {
    type: "session_compact";
    reason: CompactionReason;
  }

  export interface ToolCallEvent {
    type: "tool_call";
    toolCallId: string;
    toolName: string;
    input: Record<string, unknown>;
  }

  export interface ToolCallEventResult {
    block?: boolean;
    reason?: string;
  }

  export interface ToolResultEvent {
    type: "tool_result";
    toolCallId: string;
    toolName: string;
    input: Record<string, unknown>;
    content: (TextContent | ImageContent)[];
    /** Per-tool details from the host, e.g. `{ truncation, fullOutputPath }` for a truncated `bash` result. */
    details?: unknown;
    isError: boolean;
  }

  export interface ToolResultEventResult {
    content?: (TextContent | ImageContent)[];
    details?: unknown;
    isError?: boolean;
  }

  /** Structural stand-in for the host's `AgentMessage` union. */
  export interface AgentMessageLike {
    role: string;
    content: string | Array<{ type?: string; text?: string }>;
  }

  export interface MessageEndEvent {
    type: "message_end";
    message: AgentMessageLike;
  }

  export interface BeforeAgentStartEvent {
    type: "before_agent_start";
    readonly systemPrompt: string;
    systemPromptOptions: { sections?: Record<string, string> };
  }

  export type ExtensionHandler<E, R = undefined> = (
    event: E,
    ctx: ExtensionContext,
  ) => Promise<R | void> | R | void;

  export interface AgentToolResult<TDetails = unknown> {
    content: (TextContent | ImageContent)[];
    details?: TDetails;
    isError?: boolean;
  }

  export type ToolExecutionMode = "parallel" | "sequential";

  export interface ToolDefinition<TParams extends TSchema = TSchema> {
    name: string;
    label: string;
    description: string;
    promptSnippet?: string;
    promptGuidelines?: string[];
    parameters: TParams;
    executionMode?: ToolExecutionMode;
    execute(toolCallId: string, params: Static<TParams>, signal: AbortSignal | undefined): Promise<AgentToolResult>;
  }

  export interface RegisteredCommand {
    description?: string;
    handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  }

  export interface ExtensionAPI {
    on(event: "session_start", handler: ExtensionHandler<SessionStartEvent>): () => void;
    on(event: "session_shutdown", handler: ExtensionHandler<SessionShutdownEvent>): () => void;
    on(event: "session_before_compact", handler: ExtensionHandler<SessionBeforeCompactEvent>): () => void;
    on(event: "session_compact", handler: ExtensionHandler<SessionCompactEvent>): () => void;
    on(event: "before_agent_start", handler: ExtensionHandler<BeforeAgentStartEvent>): () => void;
    on(event: "message_end", handler: ExtensionHandler<MessageEndEvent>): () => void;
    on(event: "tool_call", handler: ExtensionHandler<ToolCallEvent, ToolCallEventResult>): () => void;
    on(event: "tool_result", handler: ExtensionHandler<ToolResultEvent, ToolResultEventResult>): () => void;
    registerTool<TParams extends TSchema = TSchema>(tool: ToolDefinition<TParams>): void;
    registerCommand(name: string, options: RegisteredCommand): void;
    sendMessage<T = unknown>(
      message: { customType: string; content: string; display: boolean; details?: T },
      options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
    ): void;
  }

  export type ExtensionFactory = (pi: ExtensionAPI) => void | Promise<void>;
}
