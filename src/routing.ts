import { statSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { Config } from "./config.ts";

export type RoutingDecision = { action: "allow" } | { action: "deny"; reason: string };

export interface ToolCallInput {
  toolName: string;
  input: Record<string, unknown>;
  cwd?: string;
}

const ALLOW: RoutingDecision = { action: "allow" };

/** Files at or below this many bytes are cheap to read into the transcript. */
const LARGE_READ_BYTES = 1_000_000;
const EXECUTE_FILE_SNIPPET = "console.log(process.env.PI_CTX_FILE.length)";

const OUTPUT_FLAGS = new Set(["-o", "-O", "--output", "--output-document"]);
/** Short-flag clusters that end in an output flag, e.g. `curl -sLo file`. */
const OUTPUT_FLAG_CLUSTER = /^-[A-Za-z]*[oO]$/;
const INLINE_RUNTIMES = new Set(["node", "python", "python3"]);
const INLINE_FLAGS: Record<string, readonly string[]> = {
  node: ["-e", "--eval", "-p", "--print"],
  python: ["-c"],
  python3: ["-c"],
};

/**
 * Decide whether a Pi built-in tool call should be blocked in favour of one of
 * our tools. Only `bash` and `read` are ever denied; every other tool (our own
 * `pi_ctx_*` tools, `edit`, `write`, …) always passes. String-based and cheap:
 * when in doubt it allows, and an internal error always allows.
 */
export function evaluateToolCall(call: ToolCallInput, cfg: Config["routing"]): RoutingDecision {
  try {
    if (call.toolName === "bash") {
      const command = call.input.command;
      if (typeof command !== "string") return ALLOW;
      return evaluateBash(command, cfg);
    }
    if (call.toolName === "read") {
      return evaluateRead(call, cfg);
    }
    return ALLOW;
  } catch {
    return ALLOW;
  }
}

function evaluateBash(command: string, cfg: Config["routing"]): RoutingDecision {
  const body = stripHeredocBodies(command);
  for (const segment of tokenize(body)) {
    const decision = evaluateSegment(segment, cfg);
    if (decision.action === "deny") return decision;
  }
  return ALLOW;
}

function evaluateSegment(segment: Segment, cfg: Config["routing"]): RoutingDecision {
  const [first] = segment.words;
  if (first === undefined) return ALLOW;

  if (first === "curl" || first === "wget") {
    const enabled = first === "curl" ? cfg.curl : cfg.wget;
    if (!enabled) return ALLOW;
    if (segment.redirect || writesToFile(segment.words)) return ALLOW;
    return { action: "deny", reason: fetchRedirectReason(first, segment.words) };
  }

  if (cfg.shellFetch && INLINE_RUNTIMES.has(first)) {
    const code = inlineCode(first, segment.words);
    if (code !== undefined && (code.includes("fetch(") || code.includes("requests."))) {
      return { action: "deny", reason: inlineRedirectReason(first, code) };
    }
  }

  return ALLOW;
}

function evaluateRead(call: ToolCallInput, cfg: Config["routing"]): RoutingDecision {
  if (!cfg.largeRead) return ALLOW;
  const path = call.input.path;
  if (typeof path !== "string" || path === "") return ALLOW;
  if (call.input.limit !== undefined || call.input.offset !== undefined) return ALLOW;

  const base = typeof call.cwd === "string" && call.cwd !== "" ? resolve(call.cwd) : null;
  const absolute = resolve(base ?? process.cwd(), path);
  const stats = statSync(absolute);
  if (!stats.isFile() || stats.size <= LARGE_READ_BYTES) return ALLOW;

  const megabytes = (stats.size / 1_000_000).toFixed(1);
  if (base === null || isInside(base, absolute)) {
    return {
      action: "deny",
      reason:
        `read of ${path} (${megabytes} MB, no limit/offset) floods the context with the whole file: ` +
        `use pi_ctx_execute_file({ path: ${JSON.stringify(path)}, language: "javascript", ` +
        `code: ${JSON.stringify(EXECUTE_FILE_SNIPPET)} }) or read it with a limit`,
    };
  }
  return {
    action: "deny",
    reason:
      `read of ${path} (${megabytes} MB, no limit/offset) floods the context with the whole file: ` +
      `it is outside the project directory, so read it with limit/offset ` +
      `(e.g. read({ path: ${JSON.stringify(path)}, limit: 2000, offset: 0 })) or use pi_ctx_execute instead`,
  };
}

function isInside(root: string, target: string): boolean {
  if (target === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return target.startsWith(prefix);
}

function fetchRedirectReason(tool: string, words: string[]): string {
  const url = words.find((word) => /^https?:\/\//i.test(word)) ?? "https://example.com";
  return (
    `bash ${tool} without -o/-O floods the context with raw page bytes: ` +
    `use pi_ctx_fetch_and_index({ requests: [{ url: ${JSON.stringify(url)}, source: "page" }] }) instead`
  );
}

function inlineRedirectReason(runtime: string, code: string): string {
  const snippet = code.length > 60 ? `${code.slice(0, 57)}...` : code;
  const language = runtime === "node" ? "javascript" : "python";
  return (
    `bash ${runtime} inline \`${snippet}\` floods the context with raw web output: ` +
    `use pi_ctx_execute({ language: "${language}", code: "..." }) instead`
  );
}

function writesToFile(words: string[]): boolean {
  return words.some(
    (word) =>
      OUTPUT_FLAGS.has(word) ||
      OUTPUT_FLAG_CLUSTER.test(word) ||
      word.startsWith("--output=") ||
      word.startsWith("--output-document="),
  );
}

function inlineCode(runtime: string, words: string[]): string | undefined {
  const flags = INLINE_FLAGS[runtime];
  const flagIndex = words.findIndex((word, index) => index > 0 && flags.includes(word));
  if (flagIndex === -1) return undefined;
  const code = words.slice(flagIndex + 1).join(" ");
  return code === "" ? undefined : code;
}

interface Segment {
  words: string[];
  redirect: boolean;
}

/**
 * Split a shell command into simple commands on unquoted `&&`, `||`, `;`, `|`
 * and newlines, and split each into words honouring single quotes, double
 * quotes and backslash escapes. An unquoted `>` marks an output redirect.
 */
function tokenize(command: string): Segment[] {
  const segments: Segment[] = [];
  let words: string[] = [];
  let current = "";
  let hasWord = false;
  let redirect = false;

  const pushWord = (): void => {
    if (!hasWord) return;
    words.push(current);
    current = "";
    hasWord = false;
  };
  const endSegment = (): void => {
    pushWord();
    if (words.length > 0 || redirect) segments.push({ words, redirect });
    words = [];
    redirect = false;
  };

  let i = 0;
  while (i < command.length) {
    const ch = command[i];

    if (ch === "'") {
      hasWord = true;
      i++;
      while (i < command.length && command[i] !== "'") {
        current += command[i];
        i++;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      hasWord = true;
      i++;
      while (i < command.length && command[i] !== '"') {
        if (command[i] === "\\" && i + 1 < command.length) {
          current += command[i + 1];
          i += 2;
          continue;
        }
        current += command[i];
        i++;
      }
      i++;
      continue;
    }
    if (ch === "\\") {
      if (command[i + 1] === "\n") {
        i += 2;
        continue;
      }
      if (i + 1 < command.length) {
        hasWord = true;
        current += command[i + 1];
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
      endSegment();
      i += 2;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n") {
      endSegment();
      i++;
      continue;
    }
    if (ch === ">") {
      if (command[i + 1] === "&") {
        // File-descriptor duplication (`2>&1`, `>&2`), not an output file.
        pushWord();
        i += 2;
        continue;
      }
      redirect = true;
      pushWord();
      i++;
      continue;
    }
    if (ch === "<") {
      pushWord();
      i++;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      pushWord();
      i++;
      continue;
    }
    hasWord = true;
    current += ch;
    i++;
  }
  endSegment();
  return segments;
}

/** Drop heredoc bodies so `cat <<'EOF' … EOF` bodies are never scanned for routing. */
function stripHeredocBodies(command: string): string {
  const lines = command.split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    kept.push(lines[i]);
    const delimiter = heredocDelimiter(lines[i]);
    if (delimiter === null) continue;
    let j = i + 1;
    while (j < lines.length && lines[j].trim() !== delimiter) j++;
    i = j;
  }
  return kept.join("\n");
}

function heredocDelimiter(line: string): string | null {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote !== null) {
      if (ch === "\\" && quote === '"') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "<" && line[i + 1] === "<") {
      let j = i + 2;
      if (line[j] === "<") {
        i = j;
        continue;
      }
      if (line[j] === "-") j++;
      while (j < line.length && (line[j] === " " || line[j] === "\t")) j++;
      if (j >= line.length) return null;
      const start = line[j];
      if (start === "'" || start === '"') {
        const end = line.indexOf(start, j + 1);
        const delimiter = end === -1 ? line.slice(j + 1) : line.slice(j + 1, end);
        return delimiter === "" ? null : delimiter;
      }
      const match = /^[A-Za-z0-9_]+/.exec(line.slice(j));
      return match ? match[0] : null;
    }
  }
  return null;
}
