import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Config {
  enabled: boolean;
  dataDir: string;
  routing: { curl: boolean; wget: boolean; largeRead: boolean; shellFetch: boolean };
  compressThresholdBytes: number;
  indexThresholdBytes: number;
  maxOutputBytes: number;
  fetchTtlHours: number;
  sandboxTimeoutMs: number;
}

export const DEFAULT_CONFIG: Omit<Config, "dataDir"> = {
  enabled: true,
  routing: { curl: true, wget: true, largeRead: true, shellFetch: true },
  compressThresholdBytes: 8192,
  indexThresholdBytes: 5120,
  maxOutputBytes: 30000,
  fetchTtlHours: 24,
  sandboxTimeoutMs: 30000,
};

const ROUTING_KEYS = ["curl", "wget", "largeRead", "shellFetch"] as const;
const NUMERIC_KEYS = [
  "compressThresholdBytes",
  "indexThresholdBytes",
  "maxOutputBytes",
  "fetchTtlHours",
  "sandboxTimeoutMs",
] as const;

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
    if (typeof value === "number" && Number.isFinite(value)) {
      config[key] = value;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
