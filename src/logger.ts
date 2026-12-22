import { readFileSync } from "node:fs";
import { appendFile, mkdir, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

export type LogLevel = "error" | "warn" | "info";

export const LOG_LEVELS: readonly LogLevel[] = ["error", "warn", "info"];

export type LogFields = Record<string, string | number | boolean>;

export interface LoggerOptions {
  logDir: string;
  /** Lowest level written; default `info`. */
  level?: LogLevel;
  /** Longest message kept on a line; default 1000 characters. */
  maxLineChars?: number;
  /** Most bytes kept in one day's file; default 5 MiB. */
  maxFileBytes?: number;
  now?: () => Date;
}

export const LOG_FILE_PREFIX = "pi-context-mode-";
export const MAX_LOG_LINE_CHARS = 1000;
export const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024;
const MAX_STACK_LINES = 6;
const DAY_MS = 86_400_000;
const LEVEL_RANK: Record<LogLevel, number> = { error: 0, warn: 1, info: 2 };
const DAY_FILE = new RegExp(`^${LOG_FILE_PREFIX}\\d{4}-\\d{2}-\\d{2}\\.log$`);
const ISSUE_LINE = new RegExp(`^\\S+  (ERROR|WARN)  `);

/**
 * Appends diagnostic lines to one file per local day under `logDir`.
 *
 * Every method is safe to call from a hook: nothing here throws, a directory
 * that cannot be written disables the logger silently, and each day's file is
 * capped so a hook that fails on every tool call cannot grow it without bound.
 * Writes are serialized and `flush()` waits for them.
 */
export class Logger {
  readonly logDir: string;
  private readonly minRank: number;
  private readonly maxLineChars: number;
  private readonly maxFileBytes: number;
  private readonly now: () => Date;
  private sessionId: string | null = null;
  private queue: Promise<void> = Promise.resolve();
  private dirReady: Promise<boolean> | null = null;
  private currentFile: string | null = null;
  private fileBytes = 0;
  private capped = false;

  constructor(options: LoggerOptions) {
    this.logDir = options.logDir;
    this.minRank = LEVEL_RANK[LOG_LEVELS.includes(options.level as LogLevel) ? (options.level as LogLevel) : "info"];
    this.maxLineChars = positive(options.maxLineChars, MAX_LOG_LINE_CHARS);
    this.maxFileBytes = positive(options.maxFileBytes, MAX_LOG_FILE_BYTES);
    this.now = options.now ?? (() => new Date());
  }

  /** Shown as `[id]` on every line until the next session. */
  setSession(sessionId: string): void {
    if (typeof sessionId === "string" && sessionId !== "") {
      this.sessionId = sessionId;
    }
  }

  error(label: string, err: unknown, fields?: LogFields): void {
    const { message, stack } = describeError(err);
    this.log("error", label, message, fields, stack);
  }

  warn(label: string, message: string, fields?: LogFields): void {
    this.log("warn", label, message, fields);
  }

  info(label: string, message: string, fields?: LogFields): void {
    this.log("info", label, message, fields);
  }

  log(level: LogLevel, label: string, message: string, fields: LogFields = {}, stack: string[] = []): void {
    try {
      if (LEVEL_RANK[level] > this.minRank) {
        return;
      }
      const now = this.now();
      // Render at call time: a session set later must not leak into earlier entries.
      const text = this.render(now, level, label, message, fields, stack);
      const file = join(this.logDir, logFileName(now));
      this.queue = this.queue
        .then(() => this.write(file, text))
        .catch(() => {});
    } catch {
      // Logging must never throw into a hook or a tool.
    }
  }

  /** Resolves once every entry handed over so far has been written or dropped. */
  flush(): Promise<void> {
    return this.queue;
  }

  todayFile(): string {
    return join(this.logDir, logFileName(this.now()));
  }

  /** ERROR and WARN lines in today's file, or null when the file does not exist. */
  countTodayIssues(): number | null {
    try {
      return countIssuesIn(this.todayFile());
    } catch {
      return null;
    }
  }

  private async write(file: string, text: string): Promise<void> {
    if (!(await this.ensureDir())) {
      return;
    }
    // A new local day means a new file and a fresh cap.
    if (file !== this.currentFile) {
      this.currentFile = file;
      this.fileBytes = await sizeOf(file);
      this.capped = false;
    }
    if (this.capped) {
      return;
    }
    const bytes = Buffer.byteLength(text, "utf8");
    if (this.fileBytes + bytes > this.maxFileBytes) {
      const closing = `${this.head(this.now(), "warn", "log", "")}log file reached its ${this.maxFileBytes} byte cap; further entries are dropped until the next day\n`;
      await appendFile(file, closing, "utf8").catch(() => {});
      this.capped = true;
      return;
    }
    await appendFile(file, text, "utf8");
    this.fileBytes += bytes;
  }

  private render(
    now: Date,
    level: LogLevel,
    label: string,
    message: string,
    fields: LogFields,
    stack: string[],
  ): string {
    const body = this.head(now, level, label, String(message));
    const extras = Object.entries(fields ?? {})
      .map(([key, value]) => ` ${key}=${formatValue(value)}`)
      .join("");
    const lines = [`${body}${extras}`];
    for (const line of stack.slice(0, MAX_STACK_LINES)) {
      lines.push(`    ${truncate(line.trim(), this.maxLineChars)}`);
    }
    return `${lines.join("\n")}\n`;
  }

  private head(now: Date, level: LogLevel, label: string, message: string): string {
    const session = this.sessionId === null ? "" : `[${this.sessionId}]  `;
    return `${localTimestamp(now)}  ${level.toUpperCase().padEnd(5)}  ${session}${label}: ${truncate(message, this.maxLineChars)}`;
  }

  /** Creates the directory once; remembers the answer so later writes do not retry. */
  private ensureDir(): Promise<boolean> {
    if (this.dirReady === null) {
      this.dirReady = mkdir(this.logDir, { recursive: true }).then(
        () => true,
        () => false,
      );
    }
    return this.dirReady;
  }
}

/** `pi-context-mode-YYYY-MM-DD.log` for the local date of `date`. */
export function logFileName(date: Date): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, "0");
  return `${LOG_FILE_PREFIX}${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}.log`;
}

/** ERROR and WARN lines in a log file, or null when it does not exist. */
export function countIssuesIn(file: string): number | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
  let count = 0;
  for (const line of text.split("\n")) {
    if (ISSUE_LINE.test(line)) {
      count += 1;
    }
  }
  return count;
}

/** ERROR and WARN lines in today's file under `logDir`; null when there is none. */
export function issuesTodayIn(logDir: string): number | null {
  return countIssuesIn(join(logDir, logFileName(new Date())));
}

/**
 * Delete day files older than `retentionDays` (by modification time). Returns
 * how many were removed; `0` keeps everything.
 */
export async function pruneLogs(logDir: string, retentionDays: number, now: Date = new Date()): Promise<number> {
  if (!(retentionDays > 0)) {
    return 0;
  }
  const cutoff = now.getTime() - retentionDays * DAY_MS;
  let names: string[];
  try {
    names = await readdir(logDir);
  } catch {
    return 0;
  }
  let deleted = 0;
  for (const name of names) {
    if (!DAY_FILE.test(name)) {
      continue;
    }
    try {
      const info = await stat(join(logDir, name));
      if (info.isFile() && info.mtimeMs < cutoff) {
        await unlink(join(logDir, name));
        deleted += 1;
      }
    } catch {
      // A file that vanished or is locked is not worth failing the prune.
    }
  }
  return deleted;
}

function localTimestamp(date: Date): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

function describeError(err: unknown): { message: string; stack: string[] } {
  if (err instanceof Error) {
    const message = err.name === "Error" ? err.message : `${err.name}: ${err.message}`;
    const lines = typeof err.stack === "string" ? err.stack.split("\n") : [];
    const stack = lines.length > 1 && lines[0].includes(err.message) ? lines.slice(1) : lines;
    return { message, stack };
  }
  if (typeof err === "object" && err !== null) {
    try {
      return { message: JSON.stringify(err), stack: [] };
    } catch {
      return { message: String(err), stack: [] };
    }
  }
  return { message: String(err), stack: [] };
}

function truncate(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function formatValue(value: string | number | boolean): string {
  const text = String(value);
  return typeof value === "string" && /\s/.test(text) ? JSON.stringify(text) : text;
}

function positive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

async function sizeOf(file: string): Promise<number> {
  try {
    return (await stat(file)).size;
  } catch {
    return 0;
  }
}
