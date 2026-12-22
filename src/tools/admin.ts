import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { detectRuntimes } from "../sandbox.ts";
import { formatChecks, runDoctor as runDoctorChecks } from "../doctor.ts";
import { storeBytes } from "../retention.ts";
import { issuesTodayIn } from "../logger.ts";
import type { ToolEnv, ToolResult } from "../types.ts";
import { errorMessage, MISSING_STORE_MESSAGE, toolError } from "./execute.ts";

export interface PurgeArgs {
  scope: "source" | "project" | "all";
  target?: string;
  confirm?: boolean;
}

const PURGE_SCOPES = ["source", "project", "all"] as const;

export async function runStats(env: ToolEnv): Promise<ToolResult> {
  try {
    const store = env.store;
    if (!store) {
      return toolError("pi_ctx_stats", MISSING_STORE_MESSAGE);
    }
    const stats = store.stats();
    const sessions = env.sessions ? env.sessions.sessionCount() : stats.sessions;
    return {
      text: [
        `chunks: ${stats.chunks}`,
        `bytes: ${stats.bytes}`,
        `sources: ${stats.sources}`,
        `events: ${stats.events}`,
        `sessions: ${sessions}`,
        `storeBytes: ${storeBytes(env.config.dataDir)}`,
        `retentionDays: ${env.config.retentionDays}`,
        `dataDir: ${env.config.dataDir}`,
      ].join("\n"),
    };
  } catch (err) {
    return toolError("pi_ctx_stats", errorMessage(err));
  }
}

export async function runDoctor(env: ToolEnv): Promise<ToolResult> {
  try {
    const logDir = join(env.config.dataDir, "logs");
    const checks = runDoctorChecks({
      config: env.config,
      db: env.db ?? null,
      runtimes: env.runtimes ?? detectRuntimes(),
      mcpConfigPath: env.mcpConfigPath ?? defaultMcpConfigPath(),
      dataDirWritable: isDirWritable(env.config.dataDir),
      storeBytes: storeBytes(env.config.dataDir),
      storeError: env.storeError ?? null,
      logs: { dir: logDir, issuesToday: issuesTodayIn(logDir) },
    });
    return { text: formatChecks(checks) };
  } catch (err) {
    return toolError("pi_ctx_doctor", errorMessage(err));
  }
}

export async function runPurge(args: PurgeArgs, env: ToolEnv): Promise<ToolResult> {
  try {
    const input = args ?? ({} as PurgeArgs);
    const store = env.store;
    if (!store) {
      return toolError("pi_ctx_purge", MISSING_STORE_MESSAGE);
    }
    if (input.confirm !== true) {
      return toolError("pi_ctx_purge", "purge is destructive: pass confirm: true to delete stored content");
    }
    if (!PURGE_SCOPES.includes(input.scope)) {
      return toolError("pi_ctx_purge", `scope must be one of ${PURGE_SCOPES.join(", ")}; got ${JSON.stringify(input.scope)}`);
    }
    if (input.scope === "source" && (typeof input.target !== "string" || input.target.trim() === "")) {
      return toolError("pi_ctx_purge", 'target is required when scope is "source"');
    }
    const { deleted } = store.purge(input.scope, input.target);
    const target = input.scope === "source" ? ` of source "${input.target}"` : ` for scope "${input.scope}"`;
    return { text: `purged ${deleted} ${deleted === 1 ? "row" : "rows"}${target}` };
  } catch (err) {
    return toolError("pi_ctx_purge", errorMessage(err));
  }
}

function defaultMcpConfigPath(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(agentDir, "mcp.json");
}

// Read-only probe: the data dir may not exist yet on first run, so the nearest
// existing ancestor decides writability without creating anything.
function isDirWritable(dir: string): boolean {
  let current = dir;
  for (let depth = 0; depth < 32; depth += 1) {
    try {
      const stats = statSync(current);
      if (!stats.isDirectory()) {
        return false;
      }
      accessSync(current, fsConstants.W_OK);
      return true;
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return false;
      }
      current = parent;
    }
  }
  return false;
}
