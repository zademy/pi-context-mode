import { homedir } from "node:os";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../src/config.ts";
import { failSafe, setFailSafeReporter } from "../src/failsafe.ts";
import { logSummary } from "../src/logger.ts";
import { runDoctor, runPurge, runStats } from "../src/tools/admin.ts";
import { runBatch } from "../src/tools/batch.ts";
import { runExecute, runExecuteFile } from "../src/tools/execute.ts";
import { runFetch, runIndex, runSearch } from "../src/tools/index.ts";
import { runGet } from "../src/tools/get.ts";
import {
  TOOL_DESCRIPTIONS,
  TOOL_GUIDELINES,
  TOOL_NAMES,
  TOOL_SNIPPETS,
  type ToolName,
} from "../src/tools/meta.ts";
import type { ToolResult } from "../src/types.ts";
import { PiRuntime, registerHooks } from "./hooks.ts";
import { TOOL_SCHEMAS } from "./schemas.ts";

type Runner = (params: Record<string, unknown>, runtime: PiRuntime, signal?: AbortSignal) => Promise<ToolResult>;

const RUNNERS: Record<ToolName, Runner> = {
  pi_ctx_execute: (params, runtime, signal) =>
    runExecute(params as Parameters<typeof runExecute>[0], runtime.env, signal),
  pi_ctx_execute_file: (params, runtime, signal) =>
    runExecuteFile(params as unknown as Parameters<typeof runExecuteFile>[0], runtime.env, signal),
  pi_ctx_batch_execute: (params, runtime, signal) =>
    runBatch(params as unknown as Parameters<typeof runBatch>[0], runtime.env, signal),
  pi_ctx_index: (params, runtime) => runIndex(params as unknown as Parameters<typeof runIndex>[0], runtime.env),
  pi_ctx_search: (params, runtime) => runSearch(params as unknown as Parameters<typeof runSearch>[0], runtime.env),
  pi_ctx_get: (params, runtime) => runGet(params as unknown as Parameters<typeof runGet>[0], runtime.env),
  pi_ctx_fetch_and_index: (params, runtime, signal) =>
    runFetch(params as Parameters<typeof runFetch>[0], runtime.env, signal),
  pi_ctx_stats: (_params, runtime) => runStats(runtime.env),
  pi_ctx_doctor: (_params, runtime) => runDoctor(runtime.env),
  pi_ctx_purge: (params, runtime) => runPurge(params as unknown as Parameters<typeof runPurge>[0], runtime.env),
};

/** Tool calls that mutate the store run one at a time with sibling calls. */
const SEQUENTIAL_TOOLS = new Set<ToolName>(["pi_ctx_index", "pi_ctx_purge"]);

export default function piContextMode(pi: ExtensionAPI): void {
  const config = loadConfig();
  if (!config.enabled) {
    return;
  }

  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const runtime = new PiRuntime(config, { projectDir: process.cwd(), agentDir });

  // Every fail-safe failure goes to the day log; PI_CONTEXT_MODE_DEBUG=1 keeps
  // mirroring it to stderr.
  setFailSafeReporter((label, err) => runtime.logger.error(label, err));
  runtime.logger.info("load", `pi-context-mode ${readVersion()} loaded`, {
    dataDir: abbreviateHome(config.dataDir),
    node: process.version,
  });

  for (const name of TOOL_NAMES) {
    pi.registerTool({
      name,
      label: toolLabel(name),
      description: TOOL_DESCRIPTIONS[name],
      promptSnippet: TOOL_SNIPPETS[name],
      promptGuidelines: TOOL_GUIDELINES[name],
      parameters: TOOL_SCHEMAS[name],
      ...(SEQUENTIAL_TOOLS.has(name) ? { executionMode: "sequential" as const } : {}),
      execute: async (_toolCallId, params, signal) => {
        return executeTool(name, params as Record<string, unknown>, runtime, signal);
      },
    });
  }

  pi.registerCommand("pi-ctx-doctor", {
    description: "Run the pi-context-mode health checks",
    handler: async (_args, ctx) => {
      await notifyCommandResult("pi_ctx_doctor", ctx, runtime, (r) => runDoctor(r.env));
    },
  });

  pi.registerCommand("pi-ctx-stats", {
    description: "Show pi-context-mode store statistics",
    handler: async (_args, ctx) => {
      await notifyCommandResult("pi_ctx_stats", ctx, runtime, (r) => runStats(r.env));
    },
  });

  registerHooks(pi, runtime.env, runtime);
}

async function executeTool(
  name: ToolName,
  params: Record<string, unknown>,
  runtime: PiRuntime,
  signal?: AbortSignal,
): Promise<{ content: Array<{ type: "text"; text: string }>; details: { ok: boolean }; isError: boolean }> {
  const result = await failSafe(`tool ${name}`, () => RUNNERS[name](params ?? {}, runtime, signal));
  const value: ToolResult = result ?? { text: `${name}: internal error`, isError: true };
  const isError = value.isError === true;
  // A catch inside failSafe is already logged as an error by the reporter; a
  // tool that reports a failure of its own is worth one line. Only its reason:
  // the full text can quote commands, URLs or the script's output.
  if (result !== undefined && isError) {
    runtime.logger.warn(`tool ${name}`, value.summary ?? logSummary(value.text));
  }
  return {
    content: [{ type: "text", text: value.text }],
    details: { ok: !isError },
    isError,
  };
}

async function notifyCommandResult(
  label: string,
  ctx: ExtensionContext,
  runtime: PiRuntime,
  run: (runtime: PiRuntime) => Promise<ToolResult>,
): Promise<void> {
  const result = await failSafe(`command ${label}`, () => run(runtime));
  const text = result?.text ?? `${label}: internal error`;
  try {
    ctx.ui.notify(text, "info");
  } catch {
    // A broken UI context must never break a slash command.
  }
}

function toolLabel(name: ToolName): string {
  const short = name.slice("pi_ctx_".length).replace(/_/g, " ");
  return `${short.charAt(0).toUpperCase()}${short.slice(1)}`;
}

/** Version of the running package, read next to the entry file; `unknown` when unreadable. */
function readVersion(): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const version = (parsed as { version?: unknown }).version;
    return typeof version === "string" && version !== "" ? version : "unknown";
  } catch {
    return "unknown";
  }
}

/** `~/rest/of/path` for anything under the home directory: these lines get shared. */
function abbreviateHome(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(`${home}/`) || path.startsWith(`${home}\\`)
    ? `~${path.slice(home.length)}`
    : path;
}
