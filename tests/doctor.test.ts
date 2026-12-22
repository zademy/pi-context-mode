import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, type Config } from "../src/config.ts";
import { formatBytes, formatChecks, runDoctor, type Check } from "../src/doctor.ts";

function makeTempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-doctor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeConfig(dataDir: string): Config {
  return { ...DEFAULT_CONFIG, dataDir };
}

const HEALTHY_DB = { ping: () => true };
const RUNNABLE_RUNTIMES: Record<string, string | null> = { javascript: "node", shell: "bash", python: "python3" };

test("a writable data dir check reports the store size on disk when known", (t) => {
  const dir = makeTempDir(t);
  const withSize = runDoctor({
    config: makeConfig(dir),
    db: HEALTHY_DB,
    runtimes: RUNNABLE_RUNTIMES,
    mcpConfigPath: join(dir, "mcp.json"),
    dataDirWritable: true,
    storeBytes: 1234567,
  }).find((c) => /data/i.test(c.name));
  assert.ok(withSize);
  assert.equal(withSize.status, "pass");
  assert.ok(withSize.message.includes(dir));
  assert.ok(withSize.message.includes("1.2 MB"), withSize.message);

  const withoutSize = runDoctor({
    config: makeConfig(dir),
    db: HEALTHY_DB,
    runtimes: RUNNABLE_RUNTIMES,
    mcpConfigPath: join(dir, "mcp.json"),
    dataDirWritable: true,
  }).find((c) => /data/i.test(c.name));
  assert.ok(withoutSize);
  assert.ok(withoutSize.message.endsWith("is writable"), `no size is invented when unknown: ${withoutSize.message}`);
});

test("formatBytes uses binary units with one decimal", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1023), "1023 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(1234567), "1.2 MB");
  assert.equal(formatBytes(5 * 1024 * 1024 * 1024), "5.0 GB");
});

test("the logs check names the folder and warns when today's log holds errors", (t) => {
  const dir = makeTempDir(t);
  const logDir = join(dir, "logs");
  const base = {
    config: makeConfig(dir),
    db: HEALTHY_DB,
    runtimes: RUNNABLE_RUNTIMES,
    mcpConfigPath: join(dir, "mcp.json"),
    dataDirWritable: true,
  };
  const checkOf = (logs: { dir: string; issuesToday: number | null } | undefined) =>
    runDoctor({ ...base, logs }).find((c) => c.name === "logs");

  const none = checkOf({ dir: logDir, issuesToday: null });
  assert.ok(none);
  assert.equal(none.status, "pass");
  assert.equal(none.message, `${logDir} (no log file for today)`);

  const clean = checkOf({ dir: logDir, issuesToday: 0 });
  assert.ok(clean);
  assert.equal(clean.status, "pass");
  assert.equal(clean.message, `${logDir} (0 problems today)`);

  const errors = checkOf({ dir: logDir, issuesToday: 3 });
  assert.ok(errors);
  assert.equal(errors.status, "warn");
  assert.equal(errors.message, `${logDir} (3 problems today); open the day's file to see them`);

  assert.equal(checkOf(undefined), undefined, "no logs context, no check");
});

test("missing db yields a fail check about node:sqlite", (t) => {
  const dir = makeTempDir(t);
  const checks = runDoctor({
    config: makeConfig(dir),
    db: null,
    runtimes: RUNNABLE_RUNTIMES,
    mcpConfigPath: join(dir, "mcp.json"),
    dataDirWritable: true,
  });
  const check = checks.find((c) => /node|sqlite/i.test(c.name));
  assert.ok(check, "expected a node:sqlite check");
  assert.equal(check.status, "fail");
  assert.match(check.message, /node:sqlite/);
});

test("healthy db yields a pass check", (t) => {
  const dir = makeTempDir(t);
  const checks = runDoctor({
    config: makeConfig(dir),
    db: HEALTHY_DB,
    runtimes: RUNNABLE_RUNTIMES,
    mcpConfigPath: join(dir, "mcp.json"),
    dataDirWritable: true,
  });
  const check = checks.find((c) => /node|sqlite/i.test(c.name));
  assert.ok(check);
  assert.equal(check.status, "pass");
  assert.equal(checks.every((c) => c.status === "pass"), true);
});

test("db that fails its ping yields a fail check", (t) => {
  const dir = makeTempDir(t);
  const checks = runDoctor({
    config: makeConfig(dir),
    db: { ping: () => false },
    runtimes: RUNNABLE_RUNTIMES,
    mcpConfigPath: join(dir, "mcp.json"),
    dataDirWritable: true,
  });
  const check = checks.find((c) => /node|sqlite/i.test(c.name));
  assert.ok(check);
  assert.equal(check.status, "fail");
});

test("writable data dir and fully detected runtimes yield pass checks", (t) => {
  const dir = makeTempDir(t);
  const checks = runDoctor({
    config: makeConfig(dir),
    db: HEALTHY_DB,
    runtimes: RUNNABLE_RUNTIMES,
    mcpConfigPath: join(dir, "mcp.json"),
    dataDirWritable: true,
  });
  const writable = checks.find((c) => /data/i.test(c.name));
  assert.ok(writable);
  assert.equal(writable.status, "pass");
  assert.ok(writable.message.includes(dir));
  const runtimes = checks.find((c) => /runtime/i.test(c.name));
  assert.ok(runtimes);
  assert.equal(runtimes.status, "pass");
  assert.match(runtimes.message, /node/);
  assert.match(runtimes.message, /python3/);
});

test("unwritable data dir yields a fail check", (t) => {
  const dir = makeTempDir(t);
  const checks = runDoctor({
    config: makeConfig(dir),
    db: HEALTHY_DB,
    runtimes: RUNNABLE_RUNTIMES,
    mcpConfigPath: join(dir, "mcp.json"),
    dataDirWritable: false,
  });
  const writable = checks.find((c) => /data/i.test(c.name));
  assert.ok(writable);
  assert.equal(writable.status, "fail");
});

test("partially missing runtimes yield a warn check naming the missing ones", (t) => {
  const dir = makeTempDir(t);
  const checks = runDoctor({
    config: makeConfig(dir),
    db: HEALTHY_DB,
    runtimes: { javascript: "node", shell: null },
    mcpConfigPath: join(dir, "mcp.json"),
    dataDirWritable: true,
  });
  const check = checks.find((c) => /runtime/i.test(c.name));
  assert.ok(check);
  assert.equal(check.status, "warn");
  assert.match(check.message, /javascript|node/);
  assert.match(check.message, /shell/);
});

test("no runtimes at all yields a warn check", (t) => {
  const dir = makeTempDir(t);
  const checks = runDoctor({
    config: makeConfig(dir),
    db: HEALTHY_DB,
    runtimes: {},
    mcpConfigPath: join(dir, "mcp.json"),
    dataDirWritable: true,
  });
  const check = checks.find((c) => /runtime/i.test(c.name));
  assert.ok(check);
  assert.equal(check.status, "warn");
});

test("leftover open-context-mode MCP entry warns and leaves the file byte-identical", (t) => {
  const dir = makeTempDir(t);
  const mcpConfigPath = join(dir, "mcp.json");
  const original = '{"mcpServers":{"open-context-mode":{"command":"npx","args":["-y","open-context-mode"]}}}';
  writeFileSync(mcpConfigPath, original, "utf8");
  const checks = runDoctor({
    config: makeConfig(dir),
    db: HEALTHY_DB,
    runtimes: RUNNABLE_RUNTIMES,
    mcpConfigPath,
    dataDirWritable: true,
  });
  const warn = checks.find((c) => c.status === "warn");
  assert.ok(warn, "expected a warn check");
  assert.match(warn.message, /mcp\.json/);
  assert.match(warn.message, /open-context-mode/);
  assert.equal(readFileSync(mcpConfigPath, "utf8"), original);
});

test("mcp.json without the open-context-mode entry produces no warn", (t) => {
  const dir = makeTempDir(t);
  const mcpConfigPath = join(dir, "mcp.json");
  writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: { other: {} } }), "utf8");
  const checks = runDoctor({
    config: makeConfig(dir),
    db: HEALTHY_DB,
    runtimes: RUNNABLE_RUNTIMES,
    mcpConfigPath,
    dataDirWritable: true,
  });
  assert.equal(checks.some((c) => c.status === "warn"), false);
  assert.equal(readFileSync(mcpConfigPath, "utf8"), JSON.stringify({ mcpServers: { other: {} } }));
});

test("missing mcp.json is not an error", (t) => {
  const dir = makeTempDir(t);
  const checks = runDoctor({
    config: makeConfig(dir),
    db: HEALTHY_DB,
    runtimes: RUNNABLE_RUNTIMES,
    mcpConfigPath: join(dir, "nope", "mcp.json"),
    dataDirWritable: true,
  });
  assert.equal(checks.every((c) => c.status === "pass"), true);
});

test("malformed mcp.json yields a non-pass check without throwing", (t) => {
  const dir = makeTempDir(t);
  const mcpConfigPath = join(dir, "mcp.json");
  writeFileSync(mcpConfigPath, "{ not json", "utf8");
  const checks = runDoctor({
    config: makeConfig(dir),
    db: HEALTHY_DB,
    runtimes: RUNNABLE_RUNTIMES,
    mcpConfigPath,
    dataDirWritable: true,
  });
  const check = checks.find((c) => /mcp/i.test(c.name));
  assert.ok(check);
  assert.notEqual(check.status, "pass");
  assert.match(check.message, /mcp\.json/);
  assert.equal(readFileSync(mcpConfigPath, "utf8"), "{ not json");
});

test("formatChecks prints one line per check with marker, name and message", () => {
  const checks: Check[] = [
    { name: "node:sqlite", status: "pass", message: "store ok" },
    { name: "runtimes", status: "warn", message: "shell missing" },
    { name: "dataDir", status: "fail", message: "not writable" },
  ];
  const lines = formatChecks(checks).split("\n");
  assert.equal(lines.length, checks.length);
  for (const [index, check] of checks.entries()) {
    const line = lines[index];
    assert.ok(line.includes(check.status), `line ${index} should show status: ${line}`);
    assert.ok(line.includes(check.name), `line ${index} should show name: ${line}`);
    assert.ok(line.includes(check.message), `line ${index} should show message: ${line}`);
  }
});

test("formatChecks of no checks is the empty string", () => {
  assert.equal(formatChecks([]), "");
});
