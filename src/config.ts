import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { LOG_LEVELS, type LogLevel } from "./logger.ts";

export interface Config {
  enabled: boolean;
  dataDir: string;
  routing: { curl: boolean; wget: boolean; largeRead: boolean; shellFetch: boolean };
  compressThresholdBytes: number;
  indexThresholdBytes: number;
  maxOutputBytes: number;
  fetchTtlHours: number;
  sandboxTimeoutMs: number;
  maxCaptureBytes: number;
  maxFetchBytes: number;
  retentionDays: number;
  logLevel: LogLevel;
  logRetentionDays: number;
}

export interface NumericLimit {
  min: number;
  max: number;
  integer: boolean;
}

/**
 * Range each numeric key accepts. A file value outside its range (or not an
 * integer where required) falls back to that key's default, one key at a time.
 */
export const NUMERIC_LIMITS = {
  compressThresholdBytes: { min: 256, max: 10_485_760, integer: true },
  indexThresholdBytes: { min: 0, max: 10_485_760, integer: true },
  maxOutputBytes: { min: 1024, max: 104_857_600, integer: true },
  fetchTtlHours: { min: 0, max: 8760, integer: false },
  sandboxTimeoutMs: { min: 100, max: 3_600_000, integer: true },
  maxCaptureBytes: { min: 65_536, max: 536_870_912, integer: true },
  maxFetchBytes: { min: 65_536, max: 268_435_456, integer: true },
  retentionDays: { min: 0, max: 3650, integer: false },
  logRetentionDays: { min: 0, max: 365, integer: true },
} as const satisfies Record<string, NumericLimit>;

export type NumericConfigKey = keyof typeof NUMERIC_LIMITS;

export const DEFAULT_CONFIG: Omit<Config, "dataDir"> = {
  enabled: true,
  routing: { curl: true, wget: true, largeRead: true, shellFetch: true },
  compressThresholdBytes: 8192,
  indexThresholdBytes: 5120,
  maxOutputBytes: 30000,
  fetchTtlHours: 24,
  sandboxTimeoutMs: 30000,
  maxCaptureBytes: 8_388_608,
  maxFetchBytes: 5_242_880,
  retentionDays: 30,
  logLevel: "info",
  logRetentionDays: 7,
};

const ROUTING_KEYS = ["curl", "wget", "largeRead", "shellFetch"] as const;
const NUMERIC_KEYS = Object.keys(NUMERIC_LIMITS) as NumericConfigKey[];

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = env.PI_CONTEXT_MODE_DIR || defaultDataDir(env);
  const config: Config = {
    enabled: DEFAULT_CONFIG.enabled,
    dataDir,
    routing: { ...DEFAULT_CONFIG.routing },
    compressThresholdBytes: DEFAULT_CONFIG.compressThresholdBytes,
    indexThresholdBytes: DEFAULT_CONFIG.indexThresholdBytes,
    maxOutputBytes: DEFAULT_CONFIG.maxOutputBytes,
    fetchTtlHours: DEFAULT_CONFIG.fetchTtlHours,
    sandboxTimeoutMs: DEFAULT_CONFIG.sandboxTimeoutMs,
    maxCaptureBytes: DEFAULT_CONFIG.maxCaptureBytes,
    maxFetchBytes: DEFAULT_CONFIG.maxFetchBytes,
    retentionDays: DEFAULT_CONFIG.retentionDays,
    logLevel: DEFAULT_CONFIG.logLevel,
    logRetentionDays: DEFAULT_CONFIG.logRetentionDays,
  };

  const fileConfig = readConfigFile(join(dataDir, "config.json"));
  if (fileConfig) {
    applyFileConfig(config, fileConfig, env);
  }
  if (env.PI_CONTEXT_MODE_DISABLED === "1") {
    config.enabled = false;
  }
  return config;
}

function defaultDataDir(env: NodeJS.ProcessEnv): string {
  const agentDir = env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(agentDir, "pi-context-mode");
}

function readConfigFile(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function applyFileConfig(config: Config, raw: Record<string, unknown>, env: NodeJS.ProcessEnv): void {
  if (typeof raw.enabled === "boolean") {
    config.enabled = raw.enabled;
  }
  // Exact match on purpose: a typo must fall back, not pick a neighbouring level.
  if (typeof raw.logLevel === "string" && (LOG_LEVELS as readonly string[]).includes(raw.logLevel)) {
    config.logLevel = raw.logLevel as LogLevel;
  }
  if (typeof raw.dataDir === "string" && raw.dataDir !== "") {
    config.dataDir = env.PI_CONTEXT_MODE_DIR || raw.dataDir;
  }
  if (isRecord(raw.routing)) {
    for (const key of ROUTING_KEYS) {
      const value = raw.routing[key];
      if (typeof value === "boolean") {
        config.routing[key] = value;
      }
    }
  }
  for (const key of NUMERIC_KEYS) {
    const value = raw[key];
    if (isValidNumber(value, NUMERIC_LIMITS[key])) {
      config[key] = value;
    }
  }
}

function isValidNumber(value: unknown, limit: NumericLimit): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= limit.min &&
    value <= limit.max &&
    (!limit.integer || Number.isInteger(value))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
