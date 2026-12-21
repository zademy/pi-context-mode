/**
 * Minimal stand-in for Pi's `ExtensionAPI` and event runner used by the
 * extension tests. It records every registration and chains `tool_result`
 * patches the same way Pi's `ExtensionRunner.emitToolResult` does.
 */

export interface FakeToolResult {
  content: Array<{ type: string; text?: string }>;
  details?: { ok?: boolean; [key: string]: unknown };
  isError?: boolean;
}

export interface FakeToolDefinition {
  name: string;
  label?: string;
  description?: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters?: unknown;
  executionMode?: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: unknown,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<FakeToolResult>;
}

export interface FakeCommandDefinition {
  description?: string;
  handler: (args: string, ctx: FakeContext) => unknown;
}

export interface FakeContext {
  cwd: string;
  ui: { notify: (message: string, type?: string) => void };
  sessionManager: { getSessionId?: () => string } | undefined;
}

export interface FakePiOptions {
  sessionId?: string;
  cwd?: string;
}

type FakeHandler = (event: unknown, ctx: FakeContext) => unknown;

export class FakePi {
  readonly handlers = new Map<string, FakeHandler[]>();
  readonly tools = new Map<string, FakeToolDefinition>();
  readonly commands = new Map<string, FakeCommandDefinition>();
  readonly messages: Array<{ message: Record<string, unknown>; options: Record<string, unknown> }> = [];
  readonly notifications: Array<{ message: string; type: string | undefined }> = [];
  sessionManager: { getSessionId?: () => string } | undefined;
  cwd: string;

  private readonly sessionId: string;

  constructor(options: FakePiOptions = {}) {
    this.sessionId = options.sessionId ?? "test-session";
    this.cwd = options.cwd ?? process.cwd();
    this.sessionManager = { getSessionId: () => this.sessionId };
  }

  on(event: string, handler: FakeHandler): () => void {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
    return () => {
      const current = this.handlers.get(event);
      if (!current) return;
      const index = current.indexOf(handler);
      if (index !== -1) current.splice(index, 1);
    };
  }

  registerTool(definition: FakeToolDefinition): void {
    this.tools.set(definition.name, definition);
  }

  registerCommand(name: string, options: FakeCommandDefinition): void {
    this.commands.set(name, options);
  }

  sendMessage(message: Record<string, unknown>, options: Record<string, unknown> = {}): void {
    this.messages.push({ message, options });
  }

  context(): FakeContext {
    return {
      cwd: this.cwd,
      ui: { notify: (message: string, type?: string) => this.notifications.push({ message, type }) },
      sessionManager: this.sessionManager,
    };
  }

  /**
   * Run the handlers registered for `event` in registration order. `tool_call`
   * stops at the first `{ block: true }` result (like Pi); `tool_result`
   * chains content/details/isError patches across handlers and returns the
   * combined patch only when some handler changed something; every other
   * event returns the first defined handler result.
   */
  async emit<T = unknown>(event: string, payload: unknown, ctx: FakeContext = this.context()): Promise<T> {
    const handlers = this.handlers.get(event) ?? [];
    if (event === "tool_result") {
      return (await this.emitToolResult(handlers, payload, ctx)) as T;
    }
    let result: unknown;
    for (const handler of handlers) {
      const value = await handler(payload, ctx);
      if (event === "tool_call" && isRecord(value) && value.block === true) {
        return value as T;
      }
      if (result === undefined && value !== undefined) {
        result = value;
      }
    }
    return result as T;
  }

  private async emitToolResult(handlers: FakeHandler[], payload: unknown, ctx: FakeContext): Promise<unknown> {
    const current: Record<string, unknown> = isRecord(payload) ? { ...payload } : {};
    let modified = false;
    for (const handler of handlers) {
      const patch = await handler(current, ctx);
      if (!isRecord(patch)) continue;
      if (patch.content !== undefined) {
        current.content = patch.content;
        modified = true;
      }
      if (patch.details !== undefined) {
        current.details = patch.details;
        modified = true;
      }
      if (patch.isError !== undefined) {
        current.isError = patch.isError;
        modified = true;
      }
    }
    if (!modified) return undefined;
    return { content: current.content, details: current.details, isError: current.isError };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
