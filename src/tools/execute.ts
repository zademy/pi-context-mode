import { readFile, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { runCode, SUPPORTED_LANGUAGES, type Language, type RunCodeResult } from "../sandbox.ts";
import type { ToolEnv, ToolResult } from "../types.ts";

export interface ExecuteArgs {
  language?: string;
  code?: string;
  timeout_ms?: number;
}

export interface ExecuteFileArgs {
  path: string;
  language?: string;
  code?: string;
}

export const MISSING_STORE_MESSAGE =
  "store unavailable: node:sqlite is not available in this Node build; store-backed pi_ctx_* tools are disabled";
export const MISSING_SESSIONS_MESSAGE =
  "session store unavailable: node:sqlite is not available in this Node build; session events cannot be searched";
const MAX_CONCURRENCY = 8;

// Shared by every runner so error results carry the tool name instead of
// throwing out of a tool call.
export function toolError(toolName: string, message: string): ToolResult {
  return { text: `${toolName}: ${message}`, isError: true };
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runExecute(args: ExecuteArgs, env: ToolEnv, signal?: AbortSignal): Promise<ToolResult> {
  try {
    const input = args ?? {};
    const language = parseLanguage("pi_ctx_execute", input.language);
    if (language.error !== undefined) {
      return language.error;
    }
    const code = parseCode("pi_ctx_execute", input.code);
    if (code.error !== undefined) {
      return code.error;
    }
    const timeoutMs = positiveNumber(input.timeout_ms) ?? env.config.sandboxTimeoutMs;
    const result = await runCode({
      language: language.value,
      code: code.value,
      cwd: env.projectDir,
      timeoutMs,
      signal,
      maxCaptureBytes: env.config.maxCaptureBytes,
    });
    return formatRunResult("pi_ctx_execute", env, language.value, result, timeoutMs);
  } catch (err) {
    return toolError("pi_ctx_execute", errorMessage(err));
  }
}

export async function runExecuteFile(
  args: ExecuteFileArgs,
  env: ToolEnv,
  signal?: AbortSignal,
): Promise<ToolResult> {
  try {
    const input = args ?? ({} as ExecuteFileArgs);
    const language = parseLanguage("pi_ctx_execute_file", input.language);
    if (language.error !== undefined) {
      return language.error;
    }
    const code = parseCode("pi_ctx_execute_file", input.code);
    if (code.error !== undefined) {
      return code.error;
    }
    if (typeof input.path !== "string" || input.path.trim() === "") {
      return toolError("pi_ctx_execute_file", "path is required");
    }
    const file = await readProjectFile("pi_ctx_execute_file", input.path, env.projectDir);
    if (file.error !== undefined) {
      return file.error;
    }
    const result = await runCode({
      language: language.value,
      code: code.value,
      fileContent: file.value,
      cwd: env.projectDir,
      timeoutMs: env.config.sandboxTimeoutMs,
      signal,
      maxCaptureBytes: env.config.maxCaptureBytes,
    });
    return formatRunResult("pi_ctx_execute_file", env, language.value, result, env.config.sandboxTimeoutMs);
  } catch (err) {
    return toolError("pi_ctx_execute_file", errorMessage(err));
  }
}

/** Clamp truncation so only bounded stdout ever reaches the model. */
export function truncateOutput(output: string, maxBytes: number): string {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return output;
  }
  const limit = Math.floor(maxBytes);
  const bytes = Buffer.byteLength(output, "utf8");
  if (bytes <= limit) {
    return output;
  }
  const prefix = sliceUtf8(output, limit);
  const dropped = bytes - Buffer.byteLength(prefix, "utf8");
  return `${prefix}\n…[truncated ${dropped} bytes]`;
}

/**
 * Index `output` when it is larger than `minBytes` and return the generated
 * `out:<label>:<epoch>` source name, or null when nothing was stored.
 */
export function indexOutput(env: ToolEnv, label: string, output: string, minBytes: number): string | null {
  const store = env.store;
  if (!store || output === "") {
    return null;
  }
  if (Buffer.byteLength(output, "utf8") <= minBytes) {
    return null;
  }
  const source = `out:${label}:${Date.now()}`;
  try {
    store.index(source, output);
  } catch {
    return null;
  }
  return source;
}

/** Note appended to a result when the sandbox dropped output past the capture cap. */
export function captureNote(capture: RunCodeResult["capture"]): string {
  const dropped = capture.stdoutDroppedBytes + capture.stderrDroppedBytes;
  return dropped > 0
    ? `\n…[output exceeded the capture limit of ${capture.limitBytes} bytes: ${dropped} bytes not captured]`
    : "";
}

function formatRunResult(
  toolName: string,
  env: ToolEnv,
  language: Language,
  result: RunCodeResult,
  timeoutMs: number,
): ToolResult {
  const note = captureNote(result.capture);
  if (result.timedOut) {
    return toolError(toolName, `timed out after ${timeoutMs}ms${outputTail(result, env.config.maxOutputBytes)}${note}`);
  }
  if (result.exitCode !== 0) {
    return toolError(toolName, `exit code ${result.exitCode}${outputTail(result, env.config.maxOutputBytes)}${note}`);
  }
  const stdout = result.stdout.trimEnd();
  if (stdout === "") {
    return { text: `(no output)${note}` };
  }
  const source = indexOutput(env, language, stdout, env.config.indexThresholdBytes);
  const visible = truncateOutput(stdout, env.config.maxOutputBytes);
  // Past the capture cap the source only holds what was captured; say so, or
  // the model pages it expecting the whole output.
  const indexed = source === null ? "" : `\n${note === "" ? "Full" : "Captured"} output indexed as source "${source}"`;
  return { text: `${visible}${indexed}${note}` };
}

function outputTail(result: RunCodeResult, maxBytes: number): string {
  const parts = [result.stdout.trimEnd(), result.stderr.trimEnd()].filter((part) => part !== "");
  return parts.length === 0 ? "" : `\n${truncateOutput(parts.join("\n"), maxBytes)}`;
}

type Parsed<T> = { value: T; error?: undefined } | { value?: undefined; error: ToolResult };

function parseLanguage(toolName: string, value: unknown): Parsed<Language> {
  if (value === undefined || value === null || value === "") {
    return { error: toolError(toolName, `language is required; supported: ${SUPPORTED_LANGUAGES.join(", ")}`) };
  }
  if (typeof value !== "string" || !(SUPPORTED_LANGUAGES as readonly string[]).includes(value)) {
    return {
      error: toolError(
        toolName,
        `unsupported language ${JSON.stringify(value)}; supported: ${SUPPORTED_LANGUAGES.join(", ")}`,
      ),
    };
  }
  return { value: value as Language };
}

function parseCode(toolName: string, value: unknown): Parsed<string> {
  if (typeof value !== "string" || value.trim() === "") {
    return { error: toolError(toolName, "code is required and must be a non-empty string") };
  }
  return { value };
}

async function readProjectFile(toolName: string, path: string, projectDir: string): Promise<Parsed<string>> {
  const root = resolve(projectDir);
  const target = resolve(root, path);
  if (target !== root && !target.startsWith(root + sep)) {
    return {
      error: toolError(
        toolName,
        `path ${JSON.stringify(path)} resolves to ${target}, outside the project directory ${root}`,
      ),
    };
  }
  try {
    const stats = await stat(target);
    if (!stats.isFile()) {
      return { error: toolError(toolName, `path ${JSON.stringify(path)} is not a file`) };
    }
    return { value: await readFile(target, "utf8") };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { error: toolError(toolName, `file not found in the project directory: ${path}`) };
    }
    return { error: toolError(toolName, `could not read ${path}: ${errorMessage(err)}`) };
  }
}

function positiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

/** Clamp a caller-supplied concurrency to 1..8, falling back to `fallback` when absent. */
export function clampConcurrency(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(value)));
}

/** Accept a single query string or an array, dropping non-strings and blanks. */
export function normalizeQueries(queries: unknown): string[] {
  const list = Array.isArray(queries) ? queries : typeof queries === "string" ? [queries] : [];
  return list
    .filter((query): query is string => typeof query === "string")
    .map((query) => query.trim())
    .filter((query) => query !== "");
}

/**
 * Run `worker` over `items` with at most `concurrency` in flight. Each lane
 * awaits its own worker call, so a rejection is returned to the caller instead
 * of escaping as an unhandled rejection.
 */
export async function runPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(lanes);
  return results;
}

function sliceUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  let end = maxBytes;
  // Back up over UTF-8 continuation bytes so a code point is never split.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return bytes.subarray(0, end).toString("utf8");
}
