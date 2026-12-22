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
}

export interface RunCodeResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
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
    let stdout = "";
    let stderr = "";
    for (const step of steps) {
      const remaining = deadline === 0 ? 0 : Math.max(1, deadline - Date.now());
      const result = await runProcess(step.command, step.args, {
        cwd,
        env: childEnv,
        timeoutMs: remaining,
        signal,
      });
      stdout += result.stdout;
      stderr += result.stderr;
      const timedOut = result.timedOut || result.aborted;
      const exitCode = result.aborted ? -1 : result.exitCode;
      if (timedOut || exitCode !== 0 || step === steps[steps.length - 1]) {
        return {
          stdout,
          stderr,
          exitCode,
          timedOut: result.timedOut,
        };
      }
    }
    return { stdout, stderr, exitCode: 0, timedOut: false };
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
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
}

function runProcess(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
): Promise<ProcessResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({ stdout: "", stderr: "", exitCode: -1, timedOut: false, aborted: true });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stdout = "";
    let stderr = "";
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
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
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
        stdout,
        stderr,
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
