import type { ToolEnv, ToolResult } from "../types.ts";
import { errorMessage, MISSING_STORE_MESSAGE, toolError, truncateOutput } from "./execute.ts";

export interface GetArgs {
  source: string;
  chunk_index?: number;
}

const TOOL = "pi_ctx_get";

/**
 * Read back the full stored text of a source. This is the retrieval half of
 * compaction: a compacted result only carries a preview and this tool's name.
 */
export async function runGet(args: GetArgs, env: ToolEnv): Promise<ToolResult> {
  try {
    const input = args ?? ({} as GetArgs);
    const store = env.store;
    if (!store) {
      return toolError(TOOL, MISSING_STORE_MESSAGE);
    }
    const source = typeof input.source === "string" ? input.source.trim() : "";
    if (source === "") {
      return toolError(TOOL, "source is required and must be a non-empty string");
    }
    const chunkIndex = parseChunkIndex(input.chunk_index);
    if (chunkIndex.error !== undefined) {
      return chunkIndex.error;
    }

    const result = store.read(source, chunkIndex.value);
    if (result.totalChunks === 0) {
      return toolError(
        TOOL,
        `no content is indexed under source ${JSON.stringify(source)} in this project; ` +
          "use pi_ctx_search to find the source name",
      );
    }
    if (result.chunks.length === 0) {
      return toolError(
        TOOL,
        `chunk_index ${chunkIndex.value} is out of range for source ${JSON.stringify(source)}: ` +
          `use 0..${result.totalChunks - 1}`,
      );
    }

    const full =
      result.chunks.length === 1
        ? `source ${JSON.stringify(source)} — chunk ${result.chunks[0].chunkIndex} of ${result.totalChunks} (${result.bytes} bytes)\n${result.chunks[0].text}`
        : `source ${JSON.stringify(source)} — ${result.totalChunks} chunks (${result.bytes} bytes)` +
          result.chunks.map((chunk) => `\n\n[chunk ${chunk.chunkIndex} of ${result.totalChunks}]\n${chunk.text}`).join("");

    const maxBytes = env.config.maxOutputBytes;
    const visible = truncateOutput(full, maxBytes);
    if (visible === full) {
      return { text: visible };
    }
    const limitLine = `Truncated at maxOutputBytes (${maxBytes});`;
    // Paging cannot help when the piece read is itself a whole chunk: point at
    // the limit instead of at a dead end.
    const guidance =
      chunkIndex.value !== undefined || result.totalChunks === 1
        ? `${limitLine} this chunk is larger than the limit, so raise maxOutputBytes in config.json`
        : `${limitLine} read it in parts with pi_ctx_get({ source: ${JSON.stringify(source)}, chunk_index: N }), N = 0..${result.totalChunks - 1}`;
    return { text: `${visible}\n${guidance}` };
  } catch (err) {
    return toolError(TOOL, errorMessage(err));
  }
}

type Parsed = { value: number | undefined; error?: undefined } | { value?: undefined; error: ToolResult };

function parseChunkIndex(value: unknown): Parsed {
  if (value === undefined || value === null) {
    return { value: undefined };
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return { error: toolError(TOOL, "chunk_index must be a non-negative integer") };
  }
  return { value };
}
