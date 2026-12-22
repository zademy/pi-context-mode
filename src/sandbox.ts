import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Language =
  | "javascript"
  | "typescript"
  | "shell"
  | "python"
  | "ruby"
  | "php"
  | "perl"
  | "r"
  | "go"
  | "rust"
  | "csharp";

export const SUPPORTED_LANGUAGES: readonly Language[] = [
  "javascript",
  "typescript",
  "shell",
  "python",
  "ruby",
  "php",
  "perl",
  "r",
  "go",
  "rust",
  "csharp",
];

export interface RunCodeOptions {
  language: Language;
  code: string;
  fileContent?: string;
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** Most stdout (and, separately, stderr) bytes kept in memory; default 8 MiB. */
  maxCaptureBytes?: number;
}

export interface RunCodeCapture {
  limitBytes: number;
  stdoutDroppedBytes: number;
  stderrDroppedBytes: number;
}

export interface RunCodeResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  capture: RunCodeCapture;
}

const RUNTIME_COMMAND: Record<Language, string> = {
  javascript: "node",
  typescript: "node",
  shell: "bash",
  python: "python3",
  ruby: "ruby",
  php: "php",
  perl: "perl",
  r: "Rscript",
  go: "go",
  rust: "rustc",
  csharp: "dotnet",
};

const SCRIPT_FILENAME: Record<Language, string> = {
  javascript: "script.js",
  typescript: "script.ts",
  shell: "script.sh",
  python: "script.py",
  ruby: "script.rb",
  php: "script.php",
  perl: "script.pl",
  r: "script.R",
  go: "script.go",
  rust: "script.rs",
  csharp: "script.cs",
};

const DEFAULT_MAX_CAPTURE_BYTES = 8_388_608;

/**
 * Keeps at most `limitBytes` of a stream in memory. The process keeps
 * running: whatever arrives past the limit is counted, not stored, so a
 * runaway command cannot grow the Pi process without bound.
 */
class BoundedCapture {
  private readonly limitBytes: number;
  private text = "";
  private bytes = 0;
  droppedBytes = 0;

  // A plain field, not a TypeScript parameter property: Node's type stripping
  // does not support them.
  constructor(limitBytes: number) {
    this.limitBytes = limitBytes;
  }

  push(chunk: string): void {
    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    if (this.bytes >= this.limitBytes) {
      this.droppedBytes += chunkBytes;
      return;
    }
    const room = this.limitBytes - this.bytes;
    if (chunkBytes <= room) {
      this.text += chunk;
      this.bytes += chunkBytes;
      return;
    }
    // Keep the longest prefix that fits, never splitting a code point.
    let keptChars = 0;
    let keptBytes = 0;
    for (const char of chunk) {
      const size = Buffer.byteLength(char, "utf8");
      if (keptBytes + size > room) {
        break;
      }
      keptBytes += size;
      keptChars += char.length;
    }
    this.text += chunk.slice(0, keptChars);
    this.bytes += keptBytes;
    this.droppedBytes += chunkBytes - keptBytes;
  }

  toString(): string {
    return this.text;
  }
}

function captureLimit(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_MAX_CAPTURE_BYTES;
}
const SECRET_ENV_KEY = /(KEY|TOKEN|SECRET|PASSWORD)/i;
// Node can colorize console.log when FORCE_COLOR is set (npm sets it for
// lifecycle scripts in a TTY); sandbox output must stay plain text.
const COLOR_ENV_KEY = /^(FORCE_COLOR|CLICOLOR_FORCE)$/i;

export function detectRuntimes(env: NodeJS.ProcessEnv = process.env): Record<Language, string | null> {
  const probed = new Map<string, boolean>();
  const result = {} as Record<Language, string | null>;
  for (const language of SUPPORTED_LANGUAGES) {
    const command = RUNTIME_COMMAND[language];
    let available = probed.get(command);
    if (available === undefined) {
      available = probeRuntime(command, env);
      probed.set(command, available);
    }
    result[language] = available ? command : null;
  }
  return result;
}

export async function runCode(opts: RunCodeOptions): Promise<RunCodeResult> {
  const { language, code, fileContent, cwd, timeoutMs, signal, env = process.env } = opts;
  if (!isSupportedLanguage(language)) {
    throw new Error(
      `unsupported language: ${String(language)}; SUPPORTED_LANGUAGES: ${SUPPORTED_LANGUAGES.join(", ")}`,
    );
  }
  if (!probeRuntime(RUNTIME_COMMAND[language], env)) {
    const available = SUPPORTED_LANGUAGES.filter((lang) => probeRuntime(RUNTIME_COMMAND[lang], env));
    throw new Error(
      `runtime for ${language} not installed; available: ${available.length > 0 ? available.join(", ") : "none"}`,
    );
  }

  const scriptDir = await mkdtemp(join(tmpdir(), "pi-ctx-"));
  try {
    const scriptPath = join(scriptDir, SCRIPT_FILENAME[language]);
    await writeFile(scriptPath, code, "utf8");
    const childEnv = scrubEnv(env);
    if (fileContent !== undefined) {
      childEnv.PI_CTX_FILE = fileContent;
    }

    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0;
    const steps = commandSteps(language, scriptPath, scriptDir);
    // One cap per stream for the whole run: the compile and run steps of one
    // call (Rust) share it.
    const limitBytes = captureLimit(opts.maxCaptureBytes);
    const stdout = new BoundedCapture(limitBytes);
    const stderr = new BoundedCapture(limitBytes);
    const capture: RunCodeCapture = { limitBytes, stdoutDroppedBytes: 0, stderrDroppedBytes: 0 };
    for (const step of steps) {
      const remaining = deadline === 0 ? 0 : Math.max(1, deadline - Date.now());
      const result = await runProcess(step.command, step.args, {
        cwd,
        env: childEnv,
        timeoutMs: remaining,
        signal,
        stdout,
        stderr,
      });
      const timedOut = result.timedOut || result.aborted;
      const exitCode = result.aborted ? -1 : result.exitCode;
      capture.stdoutDroppedBytes = stdout.droppedBytes;
      capture.stderrDroppedBytes = stderr.droppedBytes;
      if (timedOut || exitCode !== 0 || step === steps[steps.length - 1]) {
        return {
          stdout: stdout.toString(),
          stderr: stderr.toString(),
          exitCode,
          timedOut: result.timedOut,
          capture,
        };
      }
    }
    capture.stdoutDroppedBytes = stdout.droppedBytes;
    capture.stderrDroppedBytes = stderr.droppedBytes;
    return { stdout: stdout.toString(), stderr: stderr.toString(), exitCode: 0, timedOut: false, capture };
  } finally {
    await rm(scriptDir, { recursive: true, force: true });
  }
}

interface CommandStep {
  command: string;
  args: string[];
}

function commandSteps(language: Language, scriptPath: string, scriptDir: string): CommandStep[] {
  switch (language) {
    case "go":
      return [{ command: RUNTIME_COMMAND.go, args: ["run", scriptPath] }];
    case "rust": {
      const binary = join(scriptDir, "script-bin");
      return [
        { command: RUNTIME_COMMAND.rust, args: [scriptPath, "-o", binary] },
        { command: binary, args: [] },
      ];
    }
    case "csharp":
      return [{ command: RUNTIME_COMMAND.csharp, args: ["run", scriptPath] }];
    default: {
      // Git Bash on Windows accepts forward-slash drive paths more reliably
      // than backslash paths passed through CreateProcess.
      const scriptArg =
        process.platform === "win32" && language === "shell" ? scriptPath.replace(/\\/g, "/") : scriptPath;
      return [{ command: RUNTIME_COMMAND[language], args: [scriptArg] }];
    }
  }
}

interface ProcessResult {
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
}

function runProcess(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    signal?: AbortSignal;
    stdout: BoundedCapture;
    stderr: BoundedCapture;
  },
): Promise<ProcessResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({ exitCode: -1, timedOut: false, aborted: true });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timer: NodeJS.Timeout | undefined;

    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const killGroup = (): void => {
      const pid = child.pid;
      if (pid === undefined) return;
      if (process.platform === "win32") {
        // Windows has no POSIX process groups; taskkill /T terminates the
        // child and every descendant.
        spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already gone.
        }
        return;
      }
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already gone.
        }
      }
    };

    const onAbort = (): void => {
      aborted = true;
      killGroup();
    };

    const finish = (result: ProcessResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    if (options.signal?.aborted) {
      aborted = true;
      killGroup();
    } else {
      options.signal?.addEventListener("abort", onAbort, { once: true });
    }

    if (options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killGroup();
      }, options.timeoutMs);
    }

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      options.stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: string) => {
      options.stderr.push(chunk);
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", (code, exitSignal) => {
      finish({
        exitCode: code ?? (exitSignal ? -1 : 0),
        timedOut,
        aborted,
      });
    });
  });
}

function probeRuntime(command: string, env: NodeJS.ProcessEnv): boolean {
  const probe = spawnSync(command, ["--version"], {
    env,
    encoding: "utf8",
    timeout: 5000,
    stdio: "ignore",
  });
  return !probe.error && probe.status === 0;
}

function isSupportedLanguage(language: string): language is Language {
  return (SUPPORTED_LANGUAGES as readonly string[]).includes(language);
}

function scrubEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || SECRET_ENV_KEY.test(key) || COLOR_ENV_KEY.test(key)) continue;
    cleaned[key] = value;
  }
  return cleaned;
}
