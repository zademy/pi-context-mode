import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, DEFAULT_CONFIG, NUMERIC_LIMITS } from "../src/config.ts";

function makeTempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeConfigFile(dataDir: string, content: string): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "config.json"), content, "utf8");
}

test("default dataDir is join(agentDir, 'pi-context-mode') using PI_CODING_AGENT_DIR", (t) => {
  const agentDir = makeTempDir(t);
  const config = loadConfig({ PI_CODING_AGENT_DIR: agentDir });
  assert.equal(config.dataDir, join(agentDir, "pi-context-mode"));
});

test("default dataDir falls back to ~/.pi/agent when PI_CODING_AGENT_DIR is unset", (t) => {
  const tempHome = makeTempDir(t);
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = tempHome;
  process.env.USERPROFILE = tempHome;
  try {
    assert.equal(homedir(), tempHome);
    const config = loadConfig({});
    assert.equal(config.dataDir, join(tempHome, ".pi", "agent", "pi-context-mode"));
    assert.equal(existsSync(join(tempHome, ".pi", "agent", "pi-context-mode")), false);
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    if (previousUserProfile === undefined) {
      delete process.env.USERPROFILE;
    } else {
      process.env.USERPROFILE = previousUserProfile;
    }
  }
});

test("PI_CONTEXT_MODE_DIR overrides dataDir", (t) => {
  const agentDir = makeTempDir(t);
  const customDir = join(agentDir, "custom-store");
  const config = loadConfig({ PI_CODING_AGENT_DIR: agentDir, PI_CONTEXT_MODE_DIR: customDir });
  assert.equal(config.dataDir, customDir);
});

test("PI_CONTEXT_MODE_DISABLED=1 sets enabled: false", (t) => {
  const agentDir = makeTempDir(t);
  const config = loadConfig({ PI_CODING_AGENT_DIR: agentDir, PI_CONTEXT_MODE_DISABLED: "1" });
  assert.equal(config.enabled, false);
});

test("defaults match the plan", (t) => {
  const agentDir = makeTempDir(t);
  const config = loadConfig({ PI_CODING_AGENT_DIR: agentDir });
  assert.equal(config.enabled, true);
  assert.equal(config.compressThresholdBytes, 8192);
  assert.equal(config.indexThresholdBytes, 5120);
  assert.equal(config.maxOutputBytes, 30000);
  assert.equal(config.fetchTtlHours, 24);
  assert.equal(config.sandboxTimeoutMs, 30000);
  assert.equal(config.maxCaptureBytes, 8388608);
  assert.equal(config.maxFetchBytes, 5242880);
  assert.equal(config.retentionDays, 30);
  assert.equal(config.logLevel, "info");
  assert.equal(config.logRetentionDays, 7);
  assert.deepEqual(config.routing, { curl: true, wget: true, largeRead: true, shellFetch: true });
});

test("every default satisfies its own numeric limit", () => {
  for (const [key, limit] of Object.entries(NUMERIC_LIMITS)) {
    const value = (DEFAULT_CONFIG as Record<string, unknown>)[key];
    assert.equal(typeof value, "number", `${key} has no numeric default`);
    const number = value as number;
    assert.ok(Number.isFinite(number) && number >= limit.min && number <= limit.max, `${key} default ${number} is outside ${limit.min}..${limit.max}`);
    assert.ok(!limit.integer || Number.isInteger(number), `${key} default ${number} must be an integer`);
  }
});

test("numeric keys fall back to their default when out of range or not a number", (t) => {
  const agentDir = makeTempDir(t);
  const dataDir = join(agentDir, "pi-context-mode");
  writeConfigFile(
    dataDir,
    JSON.stringify({
      maxOutputBytes: 0,
      compressThresholdBytes: -5,
      fetchTtlHours: "24",
      sandboxTimeoutMs: null,
      retentionDays: 5000,
      maxCaptureBytes: 1024,
      maxFetchBytes: 300.5,
      indexThresholdBytes: 4096,
    }),
  );
  const config = loadConfig({ PI_CODING_AGENT_DIR: agentDir });

  assert.equal(config.maxOutputBytes, DEFAULT_CONFIG.maxOutputBytes, "maxOutputBytes: 0 must not disable truncation");
  assert.equal(config.compressThresholdBytes, DEFAULT_CONFIG.compressThresholdBytes);
  assert.equal(config.fetchTtlHours, DEFAULT_CONFIG.fetchTtlHours);
  assert.equal(config.sandboxTimeoutMs, DEFAULT_CONFIG.sandboxTimeoutMs);
  assert.equal(config.retentionDays, DEFAULT_CONFIG.retentionDays);
  assert.equal(config.maxCaptureBytes, DEFAULT_CONFIG.maxCaptureBytes);
  assert.equal(config.maxFetchBytes, DEFAULT_CONFIG.maxFetchBytes);
  // A valid value next to invalid ones is kept: the fallback is per key.
  assert.equal(config.indexThresholdBytes, 4096);
});

test("integer keys reject fractions while fractional keys keep them", (t) => {
  const agentDir = makeTempDir(t);
  const dataDir = join(agentDir, "pi-context-mode");
  writeConfigFile(
    dataDir,
    JSON.stringify({ maxOutputBytes: 30000.5, fetchTtlHours: 0.5, retentionDays: 1.5, maxCaptureBytes: 1048576 }),
  );
  const config = loadConfig({ PI_CODING_AGENT_DIR: agentDir });
  assert.equal(config.maxOutputBytes, DEFAULT_CONFIG.maxOutputBytes);
  assert.equal(config.fetchTtlHours, 0.5);
  assert.equal(config.retentionDays, 1.5);
  assert.equal(config.maxCaptureBytes, 1048576);
});

test("logLevel must be exactly one of error, warn or info; anything else falls back to info", (t) => {
  const agentDir = makeTempDir(t);
  const dataDir = join(agentDir, "pi-context-mode");
  for (const invalid of ["debug", "ERROR", "verbose", 3, null, true, ["warn"]]) {
    writeConfigFile(dataDir, JSON.stringify({ logLevel: invalid }));
    assert.equal(loadConfig({ PI_CODING_AGENT_DIR: agentDir }).logLevel, "info", `logLevel: ${JSON.stringify(invalid)}`);
  }
  for (const valid of ["error", "warn", "info"]) {
    writeConfigFile(dataDir, JSON.stringify({ logLevel: valid }));
    assert.equal(loadConfig({ PI_CODING_AGENT_DIR: agentDir }).logLevel, valid);
  }
});

test("logRetentionDays is validated like the other numeric keys", (t) => {
  const agentDir = makeTempDir(t);
  const dataDir = join(agentDir, "pi-context-mode");
  for (const invalid of [-1, 400, 2.5, "7", null]) {
    writeConfigFile(dataDir, JSON.stringify({ logRetentionDays: invalid }));
    assert.equal(loadConfig({ PI_CODING_AGENT_DIR: agentDir }).logRetentionDays, 7, `logRetentionDays: ${JSON.stringify(invalid)}`);
  }
  writeConfigFile(dataDir, JSON.stringify({ logRetentionDays: 0 }));
  assert.equal(loadConfig({ PI_CODING_AGENT_DIR: agentDir }).logRetentionDays, 0, "0 keeps every day file");
  writeConfigFile(dataDir, JSON.stringify({ logRetentionDays: 14 }));
  assert.equal(loadConfig({ PI_CODING_AGENT_DIR: agentDir }).logRetentionDays, 14);
});

test("missing config file returns defaults without creating anything", (t) => {
  const agentDir = makeTempDir(t);
  const dataDir = join(agentDir, "pi-context-mode");
  const config = loadConfig({ PI_CODING_AGENT_DIR: agentDir });
  assert.equal(config.compressThresholdBytes, 8192);
  assert.equal(existsSync(dataDir), false);
  assert.equal(existsSync(join(dataDir, "config.json")), false);
});

test("malformed JSON config file returns defaults", (t) => {
  const agentDir = makeTempDir(t);
  const dataDir = join(agentDir, "pi-context-mode");
  writeConfigFile(dataDir, "{ not valid json");
  const config = loadConfig({ PI_CODING_AGENT_DIR: agentDir });
  assert.equal(config.compressThresholdBytes, 8192);
  assert.deepEqual(config.routing, { curl: true, wget: true, largeRead: true, shellFetch: true });
});

test("config file overrides top-level keys and merges routing key-by-key", (t) => {
  const agentDir = makeTempDir(t);
  const dataDir = join(agentDir, "pi-context-mode");
  writeConfigFile(
    dataDir,
    JSON.stringify({ compressThresholdBytes: 1024, fetchTtlHours: 6, routing: { curl: false, shellFetch: false } }),
  );
  const config = loadConfig({ PI_CODING_AGENT_DIR: agentDir });
  assert.equal(config.compressThresholdBytes, 1024);
  assert.equal(config.fetchTtlHours, 6);
  assert.equal(config.indexThresholdBytes, 5120);
  assert.deepEqual(config.routing, { curl: false, wget: true, largeRead: true, shellFetch: false });
});

test("config file enabled: false disables the extension", (t) => {
  const agentDir = makeTempDir(t);
  const dataDir = join(agentDir, "pi-context-mode");
  writeConfigFile(dataDir, JSON.stringify({ enabled: false }));
  const config = loadConfig({ PI_CODING_AGENT_DIR: agentDir });
  assert.equal(config.enabled, false);
});

test("PI_CONTEXT_MODE_DISABLED=1 wins over enabled: true in config file", (t) => {
  const agentDir = makeTempDir(t);
  const dataDir = join(agentDir, "pi-context-mode");
  writeConfigFile(dataDir, JSON.stringify({ enabled: true }));
  const config = loadConfig({ PI_CODING_AGENT_DIR: agentDir, PI_CONTEXT_MODE_DISABLED: "1" });
  assert.equal(config.enabled, false);
});
