import { Type, type TSchema } from "typebox";
import type { ToolName } from "../src/tools/meta.ts";
import { SUPPORTED_LANGUAGES } from "../src/sandbox.ts";

const language = Type.String({
  description: `Sandbox language; one of: ${SUPPORTED_LANGUAGES.join(", ")}`,
});
const queries = Type.Union([Type.String(), Type.Array(Type.String())], {
  description: "One query string or a non-empty array of query strings",
});
const batchCommand = Type.Union([
  Type.String({ minLength: 1 }),
  Type.Object({
    label: Type.Optional(Type.String({ description: "Short label used for the indexed source name" })),
    command: Type.String({ minLength: 1 }),
  }),
]);

/** Parameter schemas for the ten `pi_ctx_*` tools, matching their runner args. */
export const TOOL_SCHEMAS: Record<ToolName, TSchema> = {
  pi_ctx_execute: Type.Object({
    language: language,
    code: Type.String({ description: "Program source to run in the sandbox subprocess" }),
    timeout_ms: Type.Optional(Type.Number({ description: "Timeout in milliseconds; defaults to config" })),
  }),
  pi_ctx_execute_file: Type.Object({
    path: Type.String({ description: "Project-relative file passed to the script as PI_CTX_FILE" }),
    language: language,
    code: Type.String({ description: "Program source; read the file from PI_CTX_FILE" }),
  }),
  pi_ctx_batch_execute: Type.Object({
    commands: Type.Array(batchCommand, { description: "Labelled shell commands to run concurrently" }),
    queries: Type.Optional(Type.Array(Type.String(), { description: "Follow-up queries answered in the same call" })),
    concurrency: Type.Optional(Type.Number({ description: "Parallel commands, clamped to 1-8" })),
  }),
  pi_ctx_index: Type.Object({
    content: Type.String({ description: "Markdown or plain text to chunk and index" }),
    source: Type.Optional(Type.String({ description: "Source name used for retrieval" })),
  }),
  pi_ctx_search: Type.Object({
    queries: queries,
    source: Type.Optional(Type.String({ description: "Restrict results to one source" })),
    sort: Type.Optional(Type.Union([Type.Literal("relevance"), Type.Literal("timeline")])),
    session: Type.Optional(Type.String({ description: '"current" or a session id' })),
    mode: Type.Optional(Type.Union([Type.Literal("and"), Type.Literal("or")])),
  }),
  pi_ctx_get: Type.Object({
    source: Type.String({
      description: "Source name from a compacted result, pi_ctx_execute, pi_ctx_index or pi_ctx_search",
    }),
    chunk_index: Type.Optional(
      Type.Number({ description: "Read only this 0-based chunk; omit to read the whole source" }),
    ),
  }),
  pi_ctx_fetch_and_index: Type.Object({
    url: Type.Optional(Type.String({ description: "Single URL to fetch" })),
    requests: Type.Optional(
      Type.Array(
        Type.Object({
          url: Type.String({ description: "URL to fetch" }),
          source: Type.Optional(Type.String({ description: "Source name used for retrieval" })),
        }),
        { description: "Several URLs to fetch concurrently" },
      ),
    ),
    source: Type.Optional(Type.String({ description: "Source name for the single `url` form" })),
    ttl: Type.Optional(Type.Number({ description: "Cache TTL in hours" })),
    concurrency: Type.Optional(Type.Number({ description: "Parallel fetches, clamped to 1-8" })),
  }),
  pi_ctx_stats: Type.Object({}),
  pi_ctx_doctor: Type.Object({}),
  pi_ctx_purge: Type.Object({
    scope: Type.Union([Type.Literal("source"), Type.Literal("project"), Type.Literal("all")], {
      description: "Exactly one destructive scope",
    }),
    target: Type.Optional(Type.String({ description: "Source name; required when scope is `source`" })),
    confirm: Type.Literal(true, { description: "Must be true: purge is destructive" }),
  }),
};
