import { open, type FileHandle } from "node:fs/promises";
import { formatBytes } from "./doctor.ts";
import type { ContentStore } from "./store.ts";

/**
 * Pi's built-in `bash` tool keeps only the last 50 KB (or 2000 lines) of an
 * output and saves the whole of it to a file, pointing at it through
 * `details.fullOutputPath` and a note in the text it shows. What reaches the
 * `tool_result` hook is that tail, no longer valid JSON, so the plain
 * compaction cannot apply. This module stores the complete output and writes
 * the short summary the model sees instead. It is normal operation, not a
 * failure: nothing here is an error unless the file cannot be read.
 */

const HEAD_BYTES = 800;
const TAIL_BYTES = 1500;
const BINARY_PROBE_BYTES = 8192;

export type OversizedOutcome =
  | { status: "stored"; text: string; bytes: number; chunks: number; cappedBytes: number }
  | { status: "skipped"; reason: "missing" | "binary" | "empty"; error?: string };

export interface OversizedOptions {
  path: string;
  store: ContentStore;
  source: string;
  toolName: string;
  /** Most bytes read from the file; a longer output is stored as a prefix. */
  maxCaptureBytes: number;
  /** Bytes Pi itself showed, from `details.truncation.outputBytes`. */
  shownBytes?: number;
}

/**
 * Where Pi saved the complete output of a truncated result, or null.
 *
 * Only `details` is trusted: Pi's own tool code writes it. The text a tool
 * shows is tool output, and a command could print Pi's "Full output: <path>"
 * note itself to make the extension read and index an arbitrary file. So a
 * path counts only together with a truncation the host reported.
 */
export function fullOutputPathOf(details: unknown): string | null {
  if (typeof details !== "object" || details === null) {
    return null;
  }
  const record = details as { truncation?: { truncated?: unknown }; fullOutputPath?: unknown };
  const path = record.fullOutputPath;
  if (typeof path !== "string" || path.trim() === "") {
    return null;
  }
  return record.truncation?.truncated === true ? path : null;
}

export async function storeOversizedOutput(opts: OversizedOptions): Promise<OversizedOutcome> {
  let handle: FileHandle;
  try {
    handle = await open(opts.path, "r");
  } catch (err) {
    return { status: "skipped", reason: "missing", error: err instanceof Error ? err.message : String(err) };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0) {
      return { status: "skipped", reason: "empty" };
    }
    const probe = Buffer.alloc(Math.min(BINARY_PROBE_BYTES, info.size));
    await handle.read(probe, 0, probe.length, 0);
    if (probe.includes(0)) {
      return { status: "skipped", reason: "binary" };
    }

    const wanted = Math.min(info.size, Math.max(1, Math.floor(opts.maxCaptureBytes)));
    const buffer = Buffer.alloc(wanted);
    let filled = 0;
    while (filled < wanted) {
      const { bytesRead } = await handle.read(buffer, filled, wanted - filled, filled);
      if (bytesRead === 0) {
        break;
      }
      filled += bytesRead;
    }
    const capped = filled < info.size;
    const text = decodePrefix(buffer.subarray(0, filled), capped);
    const indexed = opts.store.index(opts.source, text);
    return {
      status: "stored",
      text: summarize({
        toolName: opts.toolName,
        source: opts.source,
        text,
        totalBytes: info.size,
        capturedBytes: Buffer.byteLength(text, "utf8"),
        cappedBytes: capped ? filled : 0,
        shownBytes: opts.shownBytes,
      }),
      bytes: info.size,
      chunks: indexed.chunks,
      cappedBytes: capped ? filled : 0,
    };
  } finally {
    await handle.close().catch(() => {});
  }
}

interface SummaryInput {
  toolName: string;
  source: string;
  text: string;
  totalBytes: number;
  capturedBytes: number;
  cappedBytes: number;
  shownBytes: number | undefined;
}

function summarize(input: SummaryInput): string {
  const kept =
    typeof input.shownBytes === "number" && input.shownBytes > 0
      ? `its last ${formatBytes(input.shownBytes)}`
      : "part of it";
  const scope =
    input.cappedBytes > 0
      ? `The first ${formatBytes(input.capturedBytes)} of it is stored`
      : "The complete output is stored";
  const quoted = input.source.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return [
    `${input.toolName} output was ${formatBytes(input.totalBytes)}, more than Pi shows at once, so Pi kept only ${kept}. ${scope} as source "${input.source}".`,
    "",
    "Start of the output:",
    cutFromStart(input.text, HEAD_BYTES).trimEnd(),
    "",
    "End of the output:",
    cutFromEnd(input.text, TAIL_BYTES).trimStart(),
    "",
    `Retrieve all: pi_ctx_get({ source: "${quoted}" })`,
  ].join("\n");
}

/** Decodes a UTF-8 prefix; a character cut at the cap is dropped, not replaced. */
function decodePrefix(buffer: Buffer, cut: boolean): string {
  const text = new TextDecoder("utf-8").decode(buffer);
  return cut && text.endsWith("\uFFFD") ? text.slice(0, -1) : text;
}

function cutFromStart(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  return decodePrefix(bytes.subarray(0, maxBytes), bytes.length > maxBytes);
}

function cutFromEnd(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  const start = Math.max(0, bytes.length - maxBytes);
  const cut = bytes.subarray(start).toString("utf8");
  // Leading bytes of a split character decode to replacement characters.
  return bytes.length > maxBytes ? cut.replace(/^\uFFFD+/, "") : cut;
}
