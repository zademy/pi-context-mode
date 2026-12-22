import { existsSync, readFileSync } from "node:fs";
import type { Config } from "./config.ts";

export interface Check {
  name: string;
  status: "pass" | "warn" | "fail";
  message: string;
}

export interface DoctorContext {
  config: Config;
  db: { ping(): boolean } | null;
  runtimes: Record<string, string | null>;
  mcpConfigPath: string;
  dataDirWritable: boolean;
  /** Bytes the store occupies on disk, when the caller measured it. */
  storeBytes?: number;
  /** Why the store could not be opened, when `db` is null for that reason. */
  storeError?: string | null;
}

const MCP_SERVER_KEY = "open-context-mode";

/**
 * Read-only health checks. Never writes, creates or edits anything — in
 * particular `mcpConfigPath` is only read, so a leftover MCP entry is reported
 * for the user to remove by hand.
 */
export function runDoctor(ctx: DoctorContext): Check[] {
  return [sqliteCheck(ctx.db, ctx.storeError), dataDirCheck(ctx), runtimesCheck(ctx.runtimes), mcpConfigCheck(ctx.mcpConfigPath)];
}

/** Binary units with one decimal: `1536` → `1.5 KB`, `1234567` → `1.2 MB`. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit]}`;
}

export function formatChecks(checks: Check[]): string {
  return checks.map((check) => `[${check.status}] ${check.name}: ${check.message}`).join("\n");
}

function sqliteCheck(db: DoctorContext["db"], storeError: string | null | undefined): Check {
  if (db === null) {
    if (typeof storeError === "string" && storeError !== "") {
      return {
        name: "node:sqlite",
        status: "fail",
        message: `the store could not be opened: ${storeError} (see the logs folder)`,
      };
    }
    return {
      name: "node:sqlite",
      status: "fail",
      message: "node:sqlite is unavailable in this Node build; store-backed pi_ctx_* tools are disabled",
    };
  }
  let ok = false;
  try {
    ok = db.ping();
  } catch (err) {
    return { name: "node:sqlite", status: "fail", message: `store ping failed: ${errorText(err)}` };
  }
  return ok
    ? { name: "node:sqlite", status: "pass", message: "node:sqlite store opens and answers a query" }
    : { name: "node:sqlite", status: "fail", message: "node:sqlite store ping returned false" };
}

function dataDirCheck(ctx: DoctorContext): Check {
  if (!ctx.dataDirWritable) {
    return {
      name: "dataDir",
      status: "fail",
      message: `${ctx.config.dataDir} is not writable; check PI_CONTEXT_MODE_DIR and permissions`,
    };
  }
  const size =
    typeof ctx.storeBytes === "number" && ctx.storeBytes > 0 ? ` (store: ${formatBytes(ctx.storeBytes)} on disk)` : "";
  return { name: "dataDir", status: "pass", message: `${ctx.config.dataDir} is writable${size}` };
}

function runtimesCheck(runtimes: Record<string, string | null>): Check {
  const found = Object.entries(runtimes).filter((entry): entry is [string, string] => entry[1] !== null);
  if (found.length === 0) {
    return {
      name: "runtimes",
      status: "warn",
      message: "no sandbox runtimes detected; pi_ctx_execute and pi_ctx_batch_execute need one",
    };
  }
  const list = found.map(([language, command]) => `${language}=${command}`).join(", ");
  const missing = Object.entries(runtimes)
    .filter(([, command]) => command === null)
    .map(([language]) => language);
  if (missing.length === 0) {
    return { name: "runtimes", status: "pass", message: `found: ${list}` };
  }
  return {
    name: "runtimes",
    status: "warn",
    message: `found: ${list}; missing: ${missing.join(", ")}`,
  };
}

function mcpConfigCheck(mcpConfigPath: string): Check {
  if (!existsSync(mcpConfigPath)) {
    return { name: "mcp.json", status: "pass", message: `${mcpConfigPath} not present; nothing to clean up` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(mcpConfigPath, "utf8"));
  } catch (err) {
    return {
      name: "mcp.json",
      status: "warn",
      message: `${mcpConfigPath} could not be parsed as mcp.json JSON: ${errorText(err)}`,
    };
  }
  const servers = isRecord(parsed) ? parsed.mcpServers : undefined;
  if (isRecord(servers) && MCP_SERVER_KEY in servers) {
    return {
      name: "mcp.json",
      status: "warn",
      message: `leftover mcpServers["${MCP_SERVER_KEY}"] in ${mcpConfigPath}; remove it by hand, this extension never edits mcp.json`,
    };
  }
  return { name: "mcp.json", status: "pass", message: `no ${MCP_SERVER_KEY} entry in ${mcpConfigPath}` };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
