import type { SessionLog } from "./session.ts";
import { normalizeLimit, type ContentStore } from "./store.ts";
import type { SearchHit } from "./types.ts";

export interface SearchAllOptions {
  source?: string;
  sort?: "relevance" | "timeline";
  session?: string;
  mode?: "and" | "or";
  limit?: number;
}

export function searchAll(
  content: ContentStore,
  sessions: SessionLog,
  queries: string[],
  opts: SearchAllOptions = {},
): SearchHit[] {
  const cleanQueries = normalizeQueries(queries);
  if (cleanQueries.length === 0) {
    return [];
  }
  const limit = normalizeLimit(opts.limit);
  const contentHits = content.searchContent(cleanQueries, { source: opts.source, mode: opts.mode, limit });
  const eventHits = sessions.searchEvents(cleanQueries, { session: opts.session, mode: opts.mode, limit });
  const merged = opts.sort === "timeline" ? byTimeline(contentHits, eventHits) : byRank(contentHits, eventHits);
  return dedupe(merged).slice(0, limit);
}

function byRank(contentHits: SearchHit[], eventHits: SearchHit[]): SearchHit[] {
  return [...contentHits, ...eventHits].sort((a, b) => a.rank - b.rank);
}

// Events carry timestamps, content chunks do not, so timeline recall lists the
// newest events first and keeps the ranked content matches after them.
function byTimeline(contentHits: SearchHit[], eventHits: SearchHit[]): SearchHit[] {
  const events = [...eventHits].sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
  const contentSorted = [...contentHits].sort((a, b) => a.rank - b.rank);
  return [...events, ...contentSorted];
}

function dedupe(hits: SearchHit[]): SearchHit[] {
  const seen = new Set<string>();
  const result: SearchHit[] = [];
  for (const hit of hits) {
    const key = [hit.kind, hit.source, hit.sessionId ?? "", hit.ts ?? "", hit.snippet].join("\u0000");
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(hit);
  }
  return result;
}

function normalizeQueries(queries: string[]): string[] {
  if (!Array.isArray(queries)) {
    return [];
  }
  return queries
    .filter((query): query is string => typeof query === "string")
    .map((query) => query.trim())
    .filter((query) => query !== "");
}
