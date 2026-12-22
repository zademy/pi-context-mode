export const TOOL_NAMES = [
  "pi_ctx_execute",
  "pi_ctx_execute_file",
  "pi_ctx_batch_execute",
  "pi_ctx_index",
  "pi_ctx_search",
  "pi_ctx_get",
  "pi_ctx_fetch_and_index",
  "pi_ctx_stats",
  "pi_ctx_doctor",
  "pi_ctx_purge",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  pi_ctx_execute:
    "Run code in a sandboxed subprocess and return only its stdout. Large output is auto-indexed into the store.",
  pi_ctx_execute_file:
    "Run code with a project file's contents passed via the PI_CTX_FILE env var, so the file never enters the context.",
  pi_ctx_batch_execute:
    "Run several shell commands concurrently, index every output and answer follow-up queries in the same call.",
  pi_ctx_index:
    "Chunk markdown or plain text and index it into the searchable FTS5 store under a source name. " +
    "Reusing a source appends chunks and duplicates content; use a fresh source to replace or separate it.",
  pi_ctx_search:
    "Search indexed content and captured session events together; supports batched queries and timeline sort.",
  pi_ctx_get:
    "Read back the full stored text of an indexed source, whole or one chunk at a time; the retrieval path for compacted results.",
  pi_ctx_fetch_and_index:
    "Fetch pages, convert HTML to markdown, cache by URL with a TTL, index the full text and preview a short excerpt.",
  pi_ctx_stats: "Report store size, chunk/source counts, captured events, sessions and the data directory.",
  pi_ctx_doctor: "Run read-only health checks: node:sqlite, data directory, sandbox runtimes and leftover mcp.json.",
  pi_ctx_purge: "Delete stored content and events for one source, the whole project or everything; needs confirm: true.",
};

export const TOOL_SNIPPETS: Record<ToolName, string> = {
  pi_ctx_execute: "Run code in a sandbox; only stdout reaches the context",
  pi_ctx_execute_file: "Run code against a project file without reading it into context",
  pi_ctx_batch_execute: "Run labelled shell commands concurrently, index outputs, search them",
  pi_ctx_index: "Index markdown/text into the FTS5 store",
  pi_ctx_search: "Search indexed content and session events together",
  pi_ctx_get: "Read the full stored content of a source, one chunk at a time or all at once",
  pi_ctx_fetch_and_index: "Fetch pages as markdown, index full text, preview briefly",
  pi_ctx_stats: "Report store chunks, sources, events and sessions",
  pi_ctx_doctor: "Check node:sqlite, runtimes, data dir and mcp.json",
  pi_ctx_purge: "Delete stored content/events; requires confirm: true",
};

export const TOOL_GUIDELINES: Record<ToolName, string[]> = {
  pi_ctx_execute: [
    "Use pi_ctx_execute instead of bash for code or shell one-liners whose output could be long; only stdout enters context.",
  ],
  pi_ctx_execute_file: [
    "Use pi_ctx_execute_file instead of read for large files: the content is passed as PI_CTX_FILE, not printed.",
  ],
  pi_ctx_batch_execute: [
    "Use pi_ctx_batch_execute instead of several bash calls; outputs are indexed and queries are answered in the same call.",
  ],
  pi_ctx_index: ["Use pi_ctx_index to make long text or markdown searchable with pi_ctx_search later."],
  pi_ctx_search: ["Use pi_ctx_search first for memory recall: indexed content and session events in one call."],
  pi_ctx_get: [
    "Use pi_ctx_get with the source name to read back content that was compacted or indexed, instead of re-running the original tool.",
  ],
  pi_ctx_fetch_and_index: [
    "Use pi_ctx_fetch_and_index instead of curl or wget; it previews and indexes instead of dumping page bytes.",
  ],
  pi_ctx_stats: ["Use pi_ctx_stats to report what the context store holds."],
  pi_ctx_doctor: ["Use pi_ctx_doctor when store-backed tools fail or after installing the extension."],
  pi_ctx_purge: ["Use pi_ctx_purge only on explicit user request; it is destructive and requires confirm: true."],
};
