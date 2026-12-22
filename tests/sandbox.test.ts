import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { detectRuntimes, runCode, SUPPORTED_LANGUAGES, type Language } from "../src/sandbox.ts";

async function tempDir(t: TestContext, prefix = "pi-ctx-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

async function waitForFile(path: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (existsSync(path)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${path}`);
}

async function isAlive(pid: number): Promise<boolean> {
  for (let i = 0; i < 50; i += 1) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return false;
      if (code === "EPERM") return true;
      throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
}

const runtimes = detectRuntimes();

test("detectRuntimes returns the command for each language in fixed order", () => {
  assert.deepEqual(Object.keys(runtimes), [...SUPPORTED_LANGUAGES]);
  assert.equal(runtimes.javascript, "node");
  for (const language of SUPPORTED_LANGUAGES) {
    const command = runtimes[language];
    assert.ok(command === null || typeof command === "string");
  }
});

test("detectRuntimes reports null when the probe fails", () => {
  const absent = detectRuntimes({ PATH: "" });
  for (const language of SUPPORTED_LANGUAGES) {
    assert.equal(absent[language], null);
  }
});

test("runCode runs javascript and captures stdout", async (t) => {
  const cwd = await tempDir(t);
  const result = await runCode({
    language: "javascript",
    code: 'console.log("hola")',
    cwd,
    timeoutMs: 5000,
  });
  assert.equal(result.stdout, "hola\n");
  assert.equal(result.stderr, "");
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
});

test("runCode runs typescript with node type stripping", async (t) => {
  const cwd = await tempDir(t);
  const result = await runCode({
    language: "typescript",
    code: 'const greet: (name: string) => string = (name) => `hi ${name}`;\nconsole.log(greet("ts"));',
    cwd,
    timeoutMs: 5000,
  });
  assert.equal(result.stdout, "hi ts\n");
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
});

test("runCode runs shell and captures stdout", async (t) => {
  const cwd = await tempDir(t);
  const result = await runCode({
    language: "shell",
    code: "echo hi",
    cwd,
    timeoutMs: 5000,
  });
  assert.equal(result.stdout, "hi\n");
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
});

test(
  "runCode runs python3 when detected",
  { skip: runtimes.python === null ? "python3 not detected" : false },
  async (t) => {
    const cwd = await tempDir(t);
    const result = await runCode({
      language: "python",
      code: 'print("hola")',
      cwd,
      timeoutMs: 5000,
    });
    assert.equal(result.stdout.replace(/\r\n/g, "\n"), "hola\n");
    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
  },
);

test("runCode scrubs secret-looking keys from the provided env", async (t) => {
  const cwd = await tempDir(t);
  const env = {
    ...process.env,
    SECRET_TOKEN: "leak",
    API_KEY: "leak",
    DB_PASSWORD: "leak",
    KEEP_ME: "ok",
  };
  const code = `console.log(JSON.stringify({
    secret: process.env.SECRET_TOKEN,
    key: process.env.API_KEY,
    password: process.env.DB_PASSWORD,
    keep: process.env.KEEP_ME,
  }))`;
  const result = await runCode({ language: "javascript", code, cwd, timeoutMs: 5000, env });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), { keep: "ok" });
});

test("runCode scrubs secret-looking keys from process.env by default", async (t) => {
  const cwd = await tempDir(t);
  const previous = process.env.PI_CTX_TEST_SECRET;
  process.env.PI_CTX_TEST_SECRET = "leak";
  try {
    const result = await runCode({
      language: "javascript",
      code: "console.log(typeof process.env.PI_CTX_TEST_SECRET)",
      cwd,
      timeoutMs: 5000,
    });
    assert.equal(result.stdout, "undefined\n");
    assert.equal(result.exitCode, 0);
  } finally {
    if (previous === undefined) {
      delete process.env.PI_CTX_TEST_SECRET;
    } else {
      process.env.PI_CTX_TEST_SECRET = previous;
    }
  }
});

test("runCode strips color-forcing env so stdout has no ANSI codes", async (t) => {
  const cwd = await tempDir(t);
  const env = { ...process.env, FORCE_COLOR: "1", CLICOLOR_FORCE: "1" };
  const result = await runCode({ language: "javascript", code: "console.log(1+1)", cwd, timeoutMs: 5000, env });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "2\n");
});

test("runCode exposes fileContent to the script via PI_CTX_FILE", async (t) => {
  const cwd = await tempDir(t);
  const env = { ...process.env, SECRET_TOKEN: "leak" };
  const result = await runCode({
    language: "javascript",
    code: "console.log(process.env.PI_CTX_FILE); console.log(typeof process.env.SECRET_TOKEN)",
    fileContent: "hola desde archivo\nline 2",
    cwd,
    timeoutMs: 5000,
    env,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "hola desde archivo\nline 2\nundefined\n");
});

test("runCode kills a timed-out script process-group-wide and cleans its temp dir", async (t) => {
  const cwd = await tempDir(t);
  const markerDir = await tempDir(t);
  const markerFile = join(markerDir, "marker.json");
  const code = `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ script: process.argv[1], pid: process.pid })); while (true) {}`;
  const started = Date.now();
  const result = await runCode({ language: "javascript", code, cwd, timeoutMs: 500 });
  const elapsed = Date.now() - started;

  assert.equal(result.timedOut, true);
  assert.equal(typeof result.exitCode, "number");
  assert.ok(elapsed < 3000, `runCode took ${elapsed}ms to resolve after timeout`);

  const marker = JSON.parse(await readFile(markerFile, "utf8")) as { script: string; pid: number };
  assert.equal(await isAlive(marker.pid), false);
  assert.equal(existsSync(dirname(marker.script)), false);
  assert.equal(await realpath(dirname(dirname(marker.script))), await realpath(tmpdir()));
});

test("runCode kills the process group when the signal aborts", async (t) => {
  const cwd = await tempDir(t);
  const markerDir = await tempDir(t);
  const markerFile = join(markerDir, "marker.json");
  const code = `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ script: process.argv[1], pid: process.pid })); while (true) {}`;
  const controller = new AbortController();
  const pending = runCode({
    language: "javascript",
    code,
    cwd,
    timeoutMs: 10000,
    signal: controller.signal,
  });
  await waitForFile(markerFile);
  const started = Date.now();
  controller.abort();
  const result = await pending;

  assert.equal(result.timedOut, false);
  assert.ok(Date.now() - started < 3000, "runCode did not resolve promptly after abort");
  const marker = JSON.parse(await readFile(markerFile, "utf8")) as { script: string; pid: number };
  assert.equal(await isAlive(marker.pid), false);
  assert.equal(existsSync(dirname(marker.script)), false);
});

test("runCode writes its script under tmpdir, cleans it up and leaves cwd untouched", async (t) => {
  const cwd = await tempDir(t);
  const result = await runCode({
    language: "javascript",
    code: "console.log(process.cwd()); console.log(process.argv[1])",
    cwd,
    timeoutMs: 5000,
  });
  assert.equal(result.exitCode, 0);

  const [reportedCwd, scriptPath] = result.stdout.trim().split("\n");
  assert.equal(await realpath(reportedCwd), await realpath(cwd));

  const scriptDir = dirname(scriptPath);
  assert.equal(existsSync(scriptDir), false);
  assert.notEqual(scriptDir, cwd);
  assert.equal(await realpath(dirname(scriptDir)), await realpath(tmpdir()));
  assert.deepEqual(await readdir(cwd), []);
});

test("runCode timeout kills the whole process tree", async (t) => {
  const cwd = await tempDir(t);
  const markerDir = await tempDir(t);
  const markerFile = join(markerDir, "tree.json");
  const childCode = `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ parent: process.ppid, child: process.pid })); while (true) {}`;
  const parentCode = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(childCode)}], { stdio: "ignore" }); while (true) {}`;

  const started = Date.now();
  const pending = runCode({ language: "javascript", code: parentCode, cwd, timeoutMs: 1500 });
  await waitForFile(markerFile);
  const result = await pending;

  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - started < 3000, "timed-out process tree did not resolve within 3 s");
  const marker = JSON.parse(await readFile(markerFile, "utf8")) as { parent: number; child: number };
  assert.equal(await isAlive(marker.parent), false, "parent process must be killed");
  assert.equal(await isAlive(marker.child), false, "child process must be killed");
});

test(
  "runCode timeout kills the whole process group",
  { skip: process.platform === "win32" ? "POSIX process groups are not available on Windows" : false },
  async (t) => {
    const cwd = await tempDir(t);
    const started = Date.now();
    const result = await runCode({
      language: "shell",
      code: "sleep 30 & echo $!; wait",
      cwd,
      timeoutMs: 1000,
    });

    assert.equal(result.timedOut, true);
    assert.ok(Date.now() - started < 3000, "timed-out shell did not resolve within 3 s");
    const childPid = Number(result.stdout.trim());
    assert.ok(Number.isInteger(childPid) && childPid > 0, `unexpected stdout: ${JSON.stringify(result.stdout)}`);
    assert.equal(await isAlive(childPid), false);
  },
);

test("runCode caps captured stdout and reports the dropped bytes", async (t) => {
  const cwd = await tempDir(t);
  const result = await runCode({
    language: "javascript",
    code: 'process.stdout.write("x".repeat(300000))',
    cwd,
    timeoutMs: 5000,
    maxCaptureBytes: 65536,
  });
  assert.equal(result.exitCode, 0, "the process keeps running past the cap and reports its real exit code");
  assert.equal(result.timedOut, false);
  assert.equal(result.stdout, "x".repeat(65536));
  assert.deepEqual(result.capture, { limitBytes: 65536, stdoutDroppedBytes: 300000 - 65536, stderrDroppedBytes: 0 });
});

test("runCode caps stdout and stderr independently", async (t) => {
  const cwd = await tempDir(t);
  const code = 'process.stdout.write("o".repeat(100000)); process.stderr.write("e".repeat(100000));';
  const result = await runCode({ language: "javascript", code, cwd, timeoutMs: 5000, maxCaptureBytes: 65536 });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "o".repeat(65536));
  assert.equal(result.stderr, "e".repeat(65536));
  assert.equal(result.capture.stdoutDroppedBytes, 34464);
  assert.equal(result.capture.stderrDroppedBytes, 34464);
});

test("runCode cuts the capture cap on a UTF-8 boundary", async (t) => {
  const cwd = await tempDir(t);
  // "é" is two bytes in UTF-8: an odd cap cannot be filled exactly.
  const result = await runCode({
    language: "javascript",
    code: 'process.stdout.write("é".repeat(50000))',
    cwd,
    timeoutMs: 5000,
    maxCaptureBytes: 65535,
  });
  assert.equal(result.exitCode, 0);
  assert.ok(result.stdout.isWellFormed(), "captured text must not end in a broken character");
  const captured = Buffer.byteLength(result.stdout, "utf8");
  assert.ok(captured === 65534, `captured ${captured} bytes`);
  assert.equal(result.capture.stdoutDroppedBytes, 100000 - captured);
});

test("runCode captures output under the cap whole and reports the 8 MiB default limit", async (t) => {
  const cwd = await tempDir(t);
  const result = await runCode({
    language: "javascript",
    code: 'process.stdout.write("y".repeat(60000))',
    cwd,
    timeoutMs: 5000,
  });
  assert.equal(result.stdout, "y".repeat(60000));
  assert.deepEqual(result.capture, { limitBytes: 8388608, stdoutDroppedBytes: 0, stderrDroppedBytes: 0 });
});

test("runCode rejects an unknown language mentioning SUPPORTED_LANGUAGES", async (t) => {
  const cwd = await tempDir(t);
  await assert.rejects(
    runCode({
      language: "brainfuck" as unknown as Language,
      code: "",
      cwd,
      timeoutMs: 5000,
    }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /SUPPORTED_LANGUAGES/);
      return true;
    },
  );
  assert.deepEqual(await readdir(cwd), []);
});

test("runCode reports a missing runtime with the available languages", async (t) => {
  const cwd = await tempDir(t);
  const missing = "ruby";
  await assert.rejects(
    runCode({ language: missing, code: "print(1)", cwd, timeoutMs: 5000, env: { PATH: "" } }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, new RegExp(`runtime for ${missing} not installed; available: none`));
      return true;
    },
  );
});
