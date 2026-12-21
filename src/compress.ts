import type { ContentStore } from "./store.ts";

const MAX_OUTPUT_BYTES = 2048;
const OUTPUT_RATIO = 0.25;
const PREVIEW_ITEMS = 3;
const MAX_INLINE_VALUE = 120;
const ELLIPSIS = "…";

export interface CompactOptions {
  thresholdBytes: number;
  store: ContentStore | null;
  source: string;
}

export interface CompactResult {
  text: string;
  compacted: boolean;
  originalBytes: number;
  compactedBytes: number;
}

export interface ToolResultBlock {
  type: string;
  text?: string;
}

export interface CompactedContent<T extends ToolResultBlock> {
  content: T[];
  compacted: boolean;
}

// Primitive JSON cannot be compacted into a useful preview, so only arrays and
// plain objects are candidates; the first-character check keeps huge strings
// from ever reaching JSON.parse.
export function compactText(raw: string, opts: CompactOptions): CompactResult {
  const originalBytes = byteLength(raw);
  const unchanged: CompactResult = {
    text: raw,
    compacted: false,
    originalBytes,
    compactedBytes: originalBytes,
  };
  if (originalBytes <= opts.thresholdBytes || opts.store === null) {
    return unchanged;
  }
  const container = parseJsonContainer(raw);
  if (container === null) {
    return unchanged;
  }
  const budget = Math.min(MAX_OUTPUT_BYTES, Math.floor(originalBytes * OUTPUT_RATIO));
  const text = Array.isArray(container)
    ? compactArray(container, opts.source, budget)
    : compactObject(container, opts.source, budget);
  if (text === null) {
    return unchanged;
  }
  try {
    opts.store.index(opts.source, raw);
  } catch {
    return unchanged;
  }
  return { text, compacted: true, originalBytes, compactedBytes: byteLength(text) };
}

export function compactToolResultContent<T extends ToolResultBlock>(
  content: T[],
  opts: CompactOptions,
): CompactedContent<T> {
  if (!Array.isArray(content) || opts.store === null) {
    return { content, compacted: false };
  }
  const next = content.slice();
  let compacted = false;
  for (let index = 0; index < next.length; index += 1) {
    const block = next[index];
    if (!block || block.type !== "text" || typeof block.text !== "string") {
      continue;
    }
    const result = compactText(block.text, opts);
    if (!result.compacted) {
      continue;
    }
    next[index] = { ...block, text: result.text };
    compacted = true;
  }
  return compacted ? { content: next, compacted: true } : { content, compacted: false };
}

function parseJsonContainer(raw: string): unknown[] | Record<string, unknown> | null {
  const first = /\S/.exec(raw)?.[0];
  if (first !== "{" && first !== "[") {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (parsed !== null && typeof parsed === "object") {
    return parsed as Record<string, unknown>;
  }
  return null;
}

function compactArray(items: unknown[], source: string, budget: number): string | null {
  const header = `JSON array (${items.length} items) — stored as ${source}`;
  const retrieve = retrieveLine(source);
  const fixedBytes = byteLength(header) + byteLength(retrieve) + 1;
  if (fixedBytes > budget) {
    return null;
  }
  const preview = items.slice(0, PREVIEW_ITEMS);
  if (preview.length === 0) {
    return `${header}\n${retrieve}`;
  }
  const bodyBudget = budget - fixedBytes - 1;
  const body = previewToBytes(preview, bodyBudget);
  return body === "" ? `${header}\n${retrieve}` : `${header}\n${body}\n${retrieve}`;
}

// Items are serialized and truncated one at a time so a huge first item cannot
// force the whole preview through a byte scan.
function previewToBytes(items: unknown[], bodyBudget: number): string {
  let body = "";
  let usedBytes = 0;
  for (const item of items) {
    const serialized = JSON.stringify(item, null, 2);
    if (typeof serialized !== "string" || serialized === "") {
      continue;
    }
    const separatorBytes = body === "" ? 0 : 1;
    const remaining = bodyBudget - usedBytes - separatorBytes;
    if (remaining <= 0) {
      break;
    }
    const piece = truncateToBytes(serialized, remaining);
    if (piece === "") {
      break;
    }
    body += `${separatorBytes === 0 ? "" : "\n"}${piece}`;
    usedBytes += separatorBytes + byteLength(piece);
    if (piece !== serialized) {
      break;
    }
  }
  return body;
}

// The header and retrieve line are mandatory; if the byte budget cannot hold
// both, the raw text is kept rather than returning a form the model cannot use
// to retrieve the original.
function compactObject(value: Record<string, unknown>, source: string, budget: number): string | null {
  const header = `JSON object (${Object.keys(value).length} keys)`;
  const retrieve = retrieveLine(source);
  const fixedBytes = byteLength(header) + byteLength(retrieve) + 1;
  if (fixedBytes > budget) {
    return null;
  }
  const bodyBudget = budget - fixedBytes - 1;
  const lines: string[] = [];
  let usedBytes = 0;
  for (const [key, entry] of Object.entries(value)) {
    const line = `- ${displayKey(key)}: ${inlineValue(entry)}`;
    const cost = byteLength(line) + (lines.length === 0 ? 0 : 1);
    if (usedBytes + cost > bodyBudget) {
      break;
    }
    lines.push(line);
    usedBytes += cost;
  }
  return [header, ...lines, retrieve].join("\n");
}

function displayKey(key: string): string {
  return key.toWellFormed().replace(/\r/g, "\\r").replace(/\n/g, "\\n");
}

function retrieveLine(source: string): string {
  const quoted = source.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `Retrieve all: pi_ctx_search(queries: [...], source: "${quoted}")`;
}

// Walks code points only up to the preview limit so a single 5 MB object value
// never allocates a full character array.
function inlineValue(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  if (text.length <= MAX_INLINE_VALUE) {
    return text;
  }
  let preview = "";
  let chars = 0;
  for (const char of text) {
    if (chars === MAX_INLINE_VALUE - 1) {
      return `${preview}${ELLIPSIS}`;
    }
    preview += char;
    chars += 1;
  }
  return text;
}

function truncateToBytes(text: string, maxBytes: number): string {
  if (byteLength(text) <= maxBytes) {
    return text;
  }
  const ellipsisBytes = byteLength(ELLIPSIS);
  if (maxBytes < ellipsisBytes) {
    return "";
  }
  let result = "";
  let usedBytes = 0;
  for (const char of text) {
    const charBytes = byteLength(char);
    if (usedBytes + charBytes > maxBytes - ellipsisBytes) {
      break;
    }
    result += char;
    usedBytes += charBytes;
  }
  return `${result}${ELLIPSIS}`;
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}
