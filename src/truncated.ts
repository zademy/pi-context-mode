import type { Stats } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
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
  | { status: "skipped"; reason: "missing" | "not-file" | "binary" | "empty"; error?: string };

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
  // The type is checked before opening: opening a special file such as a FIFO
  // would block until a writer appears, and a hook must never hang.
  let info: Stats;
  try {
    info = await stat(opts.path);
  } catch (err) {
    return { status: "skipped", reason: "missing", error: err instanceof Error ? err.message : String(err) };
  }
  if (!info.isFile()) {
    return { status: "skipped", reason: "not-file" };
  }
  if (info.size === 0) {
    return { status: "skipped", reason: "empty" };
  }
  let handle: FileHandle;
  try {
    handle = await open(opts.path, "r");
  } catch (err) {
    return { status: "skipped", reason: "missing", error: err instanceof Error ? err.message : String(err) };
  }
  try {
    const probe = Buffer.alloc(Math.min(BINARY_PROBE_BYTES, info.size));
    const probed = await handle.read(probe, 0, probe.length, 0);
    if (probe.subarray(0, probed.bytesRead).includes(0)) {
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
    // Capped only when the cap, not the end of the file, stopped the read.
    const capped = filled === wanted && filled < info.size;
    const text = decodePrefix(buffer.subarray(0, filled), capped);
    const indexed = opts.store.index(opts.source, text);
    if (indexed.chunks === 0) {
      return { status: "skipped", reason: "empty" };
    }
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
      ? `The first ${formatBytes(input.capturedBytes)} of it is stored as source "${input.source}"; the rest was not stored; Pi's own file still has it.`
      : `The complete output is stored as source "${input.source}".`;
  const quoted = input.source.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return [
    `${input.toolName} output was ${formatBytes(input.totalBytes)}, more than Pi shows at once, so Pi kept only ${kept}. ${scope}`,
    "",
    "Start of the output:",
    cutFromStart(input.text, HEAD_BYTES).trimEnd(),
    "",
    input.cappedBytes > 0 ? "End of the stored part:" : "End of the output:",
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

/** The first `maxBytes` of `text`, never inside a character. */
function cutFromStart(text: string, maxBytes: number): string {
  // Characters are at least as long as their bytes: this slice covers the
  // whole range, and only it is re-encoded.
  const candidate = text.slice(0, maxBytes);
  const bytes = Buffer.from(candidate, "utf8");
  return bytes.length > maxBytes ? decodePrefix(bytes.subarray(0, maxBytes), true) : candidate;
}

function cutFromEnd(text: string, maxBytes: number): string {
  const candidate = text.slice(-maxBytes);
  const bytes = Buffer.from(candidate, "utf8");
  if (bytes.length <= maxBytes) {
    return candidate;
  }
  // Leading bytes of a split character decode to replacement characters.
  return bytes.subarray(bytes.length - maxBytes).toString("utf8").replace(/^\uFFFD+/, "");
}
