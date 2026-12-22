import { join } from "node:path";
import { fetchAndExtract } from "../fetch.ts";
import { searchAll } from "../search.ts";
import type { SearchHit, ToolEnv, ToolResult } from "../types.ts";
import {
  clampConcurrency,
  errorMessage,
  MISSING_SESSIONS_MESSAGE,
  MISSING_STORE_MESSAGE,
  normalizeQueries,
  runPool,
  toolError,
} from "./execute.ts";

export interface IndexArgs {
  content: string;
  source?: string;
}

export interface SearchArgs {
  queries: string | string[];
  source?: string;
  sort?: "relevance" | "timeline";
  session?: "current" | string;
  mode?: "and" | "or";
}

export interface FetchRequest {
  url: string;
  source?: string;
}

export interface FetchArgs {
  url?: string;
  requests?: FetchRequest[];
  source?: string;
  ttl?: number;
  concurrency?: number;
}

interface FetchOutcome {
  source: string;
  url: string;
  preview: string;
  bytes: number;
  cached: boolean;
  error: string | null;
}

const PREVIEW_CHARS = 1200;
const DEFAULT_CONCURRENCY = 4;

export async function runIndex(args: IndexArgs, env: ToolEnv): Promise<ToolResult> {
  try {
    const input = args ?? ({} as IndexArgs);
    const store = env.store;
    if (!store) {
      return toolError("pi_ctx_index", MISSING_STORE_MESSAGE);
    }
    if (typeof input.content !== "string" || input.content.trim() === "") {
      return toolError("pi_ctx_index", "content is required and must be a non-empty string");
    }
    const source =
      typeof input.source === "string" && input.source.trim() !== "" ? input.source.trim() : `index:${Date.now()}`;
    const result = store.index(source, input.content);
    const chunks = `${result.chunks} chunk${result.chunks === 1 ? "" : "s"}`;
    return { text: `indexed ${chunks} (${result.bytes} bytes) as source "${source}"` };
  } catch (err) {
    return toolError("pi_ctx_index", errorMessage(err));
  }
}

export async function runSearch(args: SearchArgs, env: ToolEnv): Promise<ToolResult> {
  try {
    const input = args ?? ({} as SearchArgs);
    const store = env.store;
    const sessions = env.sessions;
    if (!store) {
      return toolError("pi_ctx_search", MISSING_STORE_MESSAGE);
    }
    if (!sessions) {
      return toolError("pi_ctx_search", MISSING_SESSIONS_MESSAGE);
    }
    const queries = normalizeQueries(input.queries);
    if (queries.length === 0) {
      return toolError("pi_ctx_search", "queries is required: pass a query string or a non-empty array of queries");
    }
    const rawSession =
      input.session === "current" ? env.sessionId : typeof input.session === "string" ? input.session : undefined;
    const hits = searchAll(store, sessions, queries, {
      source: typeof input.source === "string" && input.source !== "" ? input.source : undefined,
      sort: input.sort === "timeline" ? "timeline" : "relevance",
      session: rawSession === "" ? undefined : rawSession,
      mode: input.mode === "or" ? "or" : "and",
    });
    return { text: formatHits(hits) };
  } catch (err) {
    return toolError("pi_ctx_search", errorMessage(err));
  }
}

export async function runFetch(args: FetchArgs, env: ToolEnv, signal?: AbortSignal): Promise<ToolResult> {
  try {
    const input = args ?? ({} as FetchArgs);
    const store = env.store;
    if (!store) {
      return toolError("pi_ctx_fetch_and_index", MISSING_STORE_MESSAGE);
    }
    const requests = normalizeRequests(input);
    if (typeof requests === "string") {
      return toolError("pi_ctx_fetch_and_index", requests);
    }
    const ttlHours =
      typeof input.ttl === "number" && Number.isFinite(input.ttl) && input.ttl >= 0
        ? input.ttl
        : env.config.fetchTtlHours;
    const cacheDir = join(env.config.dataDir, "cache");
    const outcomes = await runPool(
      requests,
      clampConcurrency(input.concurrency, DEFAULT_CONCURRENCY),
      async (request): Promise<FetchOutcome> => {
        const source = request.source ?? `fetch:${request.url}`;
        try {
          const fetched = await fetchAndExtract(request.url, {
            cacheDir,
            ttlHours,
            signal,
            maxBytes: env.config.maxFetchBytes,
          });
          store.index(source, fetched.markdown);
          return {
            source,
            url: request.url,
            preview: preview(fetched.markdown),
            bytes: fetched.bytes,
            cached: fetched.cached,
            error: null,
          };
        } catch (err) {
          return { source, url: request.url, preview: "", bytes: 0, cached: false, error: errorMessage(err) };
        }
      },
    );

    const failures = outcomes.filter((outcome) => outcome.error !== null);
    const successes = outcomes.filter((outcome) => outcome.error === null);
    if (successes.length === 0) {
      return toolError(
        "pi_ctx_fetch_and_index",
        failures.map((outcome) => outcome.error).join("; ") || "no urls were fetched",
      );
    }
    const sections = successes.map(
      (outcome) =>
        `## ${outcome.source} (${outcome.url}, ${outcome.bytes} bytes, ${outcome.cached ? "cached" : "fetched"})\n${outcome.preview}`,
    );
    const failureLines = failures.map((outcome) => `## ${outcome.source} failed: ${outcome.error}`);
    const text = [...sections, ...failureLines].join("\n\n");
    if (failures.length === 0) {
      return { text };
    }
    return { text: `pi_ctx_fetch_and_index: ${failures.length} of ${outcomes.length} requests failed\n${text}`, isError: true };
  } catch (err) {
    return toolError("pi_ctx_fetch_and_index", errorMessage(err));
  }
}

/** One search hit per line: `[content] source — snippet` or `[event] source (session, date) — snippet`. */
function formatHits(hits: SearchHit[]): string {
  if (hits.length === 0) {
    return "(no matches)";
  }
  return hits
    .map((hit) => {
      if (hit.kind === "event") {
        const session = hit.sessionId ?? "unknown";
        const date = typeof hit.ts === "number" ? new Date(hit.ts).toISOString() : "unknown date";
        return `[event] ${hit.source} (${session}, ${date}) — ${hit.snippet}`;
      }
      return `[content] ${hit.source} — ${hit.snippet}`;
    })
    .join("\n");
}

function normalizeRequests(input: FetchArgs): FetchRequest[] | string {
  const requests: FetchRequest[] = [];
  if (typeof input.url === "string" && input.url.trim() !== "") {
    requests.push({ url: input.url.trim(), source: cleanSource(input.source) });
  }
  if (Array.isArray(input.requests)) {
    for (const [index, entry] of input.requests.entries()) {
      if (entry === null || typeof entry !== "object" || typeof entry.url !== "string" || entry.url.trim() === "") {
        return `requests[${index}] must be { url, source? } with a non-empty url`;
      }
      requests.push({ url: entry.url.trim(), source: cleanSource(entry.source) });
    }
  }
  if (requests.length === 0) {
    return "url or requests is required";
  }
  return requests;
}

function cleanSource(source: unknown): string | undefined {
  return typeof source === "string" && source.trim() !== "" ? source.trim() : undefined;
}

function preview(markdown: string): string {
  const trimmed = markdown.trim();
  return trimmed.length > PREVIEW_CHARS ? `${trimmed.slice(0, PREVIEW_CHARS)}…` : trimmed;
}
