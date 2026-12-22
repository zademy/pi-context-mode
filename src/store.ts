import { chunkText } from "./chunk.ts";
import type { Db } from "./db.ts";
import type { SearchHit } from "./types.ts";

export interface StoreStats {
  chunks: number;
  bytes: number;
  sources: number;
  events: number;
  sessions: number;
}

export interface IndexResult {
  source: string;
  chunks: number;
  bytes: number;
}

export interface ReadChunk {
  chunkIndex: number;
  text: string;
}

export interface ReadResult {
  source: string;
  chunks: ReadChunk[];
  totalChunks: number;
  bytes: number;
}

export interface SearchOptions {
  source?: string;
  mode?: "and" | "or";
  limit?: number;
}

export interface PurgeResult {
  deleted: number;
}

const DEFAULT_LIMIT = 10;
const SNIPPET_BEFORE = 80;
const SNIPPET_AFTER = 120;
const TOKEN_PATTERN = /[\p{L}\p{N}_]+/gu;

interface ContentRow {
  source: string;
  chunk_index: number;
  text: string;
  rank: number;
}

interface ContentReadRow {
  chunk_index: number;
  text: string;
}

export class ContentStore {
  private readonly db: Db;
  private readonly projectDir: string;

  constructor(db: Db, projectDir: string) {
    this.db = db;
    this.projectDir = projectDir;
  }

  index(source: string, content: string): IndexResult {
    const chunks = chunkText(content);
    if (chunks.length === 0) {
      return { source, chunks: 0, bytes: 0 };
    }
    const bytes = chunks.reduce((sum, chunk) => sum + Buffer.byteLength(chunk.text, "utf8"), 0);
    this.write((projectId) => {
      const offset = this.nextChunkIndex(projectId, source);
      const insert = this.db.prepare(
        "INSERT INTO content (project_id, source, chunk_index, text, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      );
      const now = Date.now();
      for (const chunk of chunks) {
        insert.run(
          projectId,
          source,
          offset + chunk.index,
          chunk.text,
          Buffer.byteLength(chunk.text, "utf8"),
          now,
        );
      }
    });
    return { source, chunks: chunks.length, bytes };
  }

  /**
   * Read the full stored text of a source. With `chunkIndex` only that chunk
   * is returned, but `totalChunks` always reports the source's full count so
   * the caller can page through it. Read-only; no transaction needed.
   */
  read(source: string, chunkIndex?: number): ReadResult {
    const projectId = this.findProjectId();
    if (projectId === null) {
      return { source, chunks: [], totalChunks: 0, bytes: 0 };
    }
    const totalRow = this.db
      .prepare("SELECT count(*) AS n FROM content WHERE project_id = ? AND source = ?")
      .get(projectId, source) as { n: number } | undefined;
    const totalChunks = Number(totalRow?.n ?? 0);
    let rows: ContentReadRow[];
    if (chunkIndex !== undefined) {
      rows = this.db
        .prepare(
          "SELECT chunk_index AS chunk_index, text AS text FROM content WHERE project_id = ? AND source = ? AND chunk_index = ?",
        )
        .all(projectId, source, chunkIndex) as ContentReadRow[];
    } else {
      rows = this.db
        .prepare(
          "SELECT chunk_index AS chunk_index, text AS text FROM content WHERE project_id = ? AND source = ? ORDER BY chunk_index ASC",
        )
        .all(projectId, source) as ContentReadRow[];
    }
    const chunks = rows.map((row) => ({
      chunkIndex: Number(row.chunk_index),
      text: String(row.text),
    }));
    const bytes = chunks.reduce((sum, chunk) => sum + Buffer.byteLength(chunk.text, "utf8"), 0);
    return { source, chunks, totalChunks, bytes };
  }

  searchContent(queries: string[], opts: SearchOptions = {}): SearchHit[] {
    const projectId = this.findProjectId();
    if (projectId === null) {
      return [];
    }
    const cleanQueries = (Array.isArray(queries) ? queries : [])
      .filter((query): query is string => typeof query === "string")
      .map((query) => query.trim())
      .filter((query) => query !== "");
    if (cleanQueries.length === 0) {
      return [];
    }
    const mode = opts.mode === "or" ? "or" : "and";
    const limit = normalizeLimit(opts.limit);
    const source = opts.source;

    const groups = cleanQueries.map(tokenizeQuery);
    if (groups.some((tokens) => tokens.length === 0)) {
      return this.searchLike(projectId, cleanQueries, { mode, limit, source });
    }
    const needles = groups.flat();
    const matcher = buildMatcher(groups, mode);
    try {
      return this.searchFts(projectId, matcher, needles, { limit, source });
    } catch {
      return this.searchLike(projectId, cleanQueries, { mode, limit, source });
    }
  }

  stats(): StoreStats {
    const empty: StoreStats = { chunks: 0, bytes: 0, sources: 0, events: 0, sessions: 0 };
    const projectId = this.findProjectId();
    if (projectId === null) {
      return empty;
    }
    const content = this.db
      .prepare("SELECT count(*) AS chunks, coalesce(sum(bytes), 0) AS bytes, count(DISTINCT source) AS sources FROM content WHERE project_id = ?")
      .get(projectId) as { chunks: number; bytes: number; sources: number };
    const events = this.db
      .prepare("SELECT count(*) AS events, count(DISTINCT session_id) AS sessions FROM events WHERE project_id = ?")
      .get(projectId) as { events: number; sessions: number };
    return {
      chunks: Number(content.chunks ?? 0),
      bytes: Number(content.bytes ?? 0),
      sources: Number(content.sources ?? 0),
      events: Number(events.events ?? 0),
      sessions: Number(events.sessions ?? 0),
    };
  }

  purge(scope: "source" | "project" | "all", target?: string): PurgeResult {
    if (scope === "source" && (typeof target !== "string" || target === "")) {
      throw new Error('purge: target is required for scope "source"');
    }
    const deleted = this.transaction(() => {
      let total = 0;
      if (scope === "all") {
        total += this.deleted(this.db.prepare("DELETE FROM content").run());
        total += this.deleted(this.db.prepare("DELETE FROM events").run());
        return total;
      }
      const projectId = this.findProjectId();
      if (projectId === null) {
        return total;
      }
      if (scope === "source") {
        total += this.deleted(
          this.db.prepare("DELETE FROM content WHERE project_id = ? AND source = ?").run(projectId, target),
        );
        total += this.deleted(
          this.db.prepare("DELETE FROM events WHERE project_id = ? AND source = ?").run(projectId, target),
        );
      } else if (scope === "project") {
        total += this.deleted(this.db.prepare("DELETE FROM content WHERE project_id = ?").run(projectId));
        total += this.deleted(this.db.prepare("DELETE FROM events WHERE project_id = ?").run(projectId));
      } else {
        throw new Error(`purge: unknown scope ${String(scope)}`);
      }
      return total;
    });
    return { deleted };
  }

  private searchFts(
    projectId: number,
    matcher: string,
    needles: string[],
    opts: { limit: number; source?: string },
  ): SearchHit[] {
    const params: unknown[] = [matcher, projectId];
    let sql =
      "SELECT c.source AS source, c.chunk_index AS chunk_index, c.text AS text, bm25(content_fts) AS rank " +
      "FROM content_fts JOIN content AS c ON c.id = content_fts.rowid " +
      "WHERE content_fts MATCH ? AND c.project_id = ?";
    if (opts.source !== undefined) {
      sql += " AND c.source = ?";
      params.push(opts.source);
    }
    sql += " ORDER BY rank ASC LIMIT ?";
    params.push(opts.limit);
    const rows = this.db.prepare(sql).all(...params) as ContentRow[];
    // Snippets are built after the statement returns so no cursor or pager
    // lock is held while text is scanned.
    return rows.map((row) => ({
      kind: "content",
      source: String(row.source),
      snippet: buildSnippet(String(row.text), needles),
      rank: Number(row.rank),
      chunkIndex: Number(row.chunk_index),
    }));
  }

  private searchLike(
    projectId: number,
    queries: string[],
    opts: { mode: "and" | "or"; limit: number; source?: string },
  ): SearchHit[] {
    const params: unknown[] = [projectId];
    let sql = "SELECT source AS source, chunk_index AS chunk_index, text AS text FROM content WHERE project_id = ?";
    if (opts.source !== undefined) {
      sql += " AND source = ?";
      params.push(opts.source);
    }
    const clauses = queries.map((query) => {
      const terms = query.split(/\s+/).filter((term) => term !== "");
      const parts = terms.map((term) => {
        params.push(`%${escapeLike(term)}%`);
        return "text LIKE ? ESCAPE '\\'";
      });
      return `(${parts.join(" AND ")})`;
    });
    sql += ` AND (${clauses.join(opts.mode === "or" ? " OR " : " AND ")})`;
    sql += " ORDER BY id DESC LIMIT ?";
    params.push(opts.limit);
    const rows = this.db.prepare(sql).all(...params) as ContentRow[];
    return rows.map((row) => ({
      kind: "content",
      source: String(row.source),
      snippet: buildSnippet(String(row.text), queries),
      rank: 0,
      chunkIndex: Number(row.chunk_index),
    }));
  }

  private findProjectId(): number | null {
    const row = this.db.prepare("SELECT id FROM projects WHERE dir = ?").get(this.projectDir) as { id: number } | undefined;
    return row ? Number(row.id) : null;
  }

  private nextChunkIndex(projectId: number, source: string): number {
    const row = this.db
      .prepare("SELECT max(chunk_index) AS last FROM content WHERE project_id = ? AND source = ?")
      .get(projectId, source) as { last: number | null } | undefined;
    return row && row.last !== null ? Number(row.last) + 1 : 0;
  }

  private write<T>(fn: (projectId: number) => T): T {
    return this.transaction(() => {
      this.db.prepare("INSERT OR IGNORE INTO projects (dir) VALUES (?)").run(this.projectDir);
      const projectId = this.findProjectId();
      if (projectId === null) {
        throw new Error(`store: could not resolve project for ${this.projectDir}`);
      }
      return fn(projectId);
    });
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // the original error is more useful than a rollback failure
      }
      throw error;
    }
  }

  private deleted(result: { changes: number }): number {
    return Number(result.changes ?? 0);
  }
}

export function normalizeLimit(limit: number | undefined): number {
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
    return DEFAULT_LIMIT;
  }
  return Math.floor(limit);
}

export function tokenizeQuery(query: string): string[] {
  return query.match(TOKEN_PATTERN) ?? [];
}

export function buildMatcher(groups: string[][], mode: "and" | "or"): string {
  const join = mode === "or" ? " OR " : " AND ";
  const terms = groups.map((tokens) => {
    const quoted = tokens.map((token) => `"${token.replace(/"/g, '""')}"*`);
    return quoted.length === 1 ? quoted[0] : `(${quoted.join(" AND ")})`;
  });
  return terms.join(join);
}

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

export function buildSnippet(text: string, needles: string[]): string {
  const lower = text.toLowerCase();
  let position = -1;
  let matchLength = 0;
  for (const needle of needles) {
    const candidate = needle.toLowerCase();
    if (candidate === "") {
      continue;
    }
    const minPrefix = Math.min(3, candidate.length);
    for (let length = candidate.length; length >= minPrefix; length -= 1) {
      const found = lower.indexOf(candidate.slice(0, length));
      if (found !== -1) {
        if (position === -1 || found < position) {
          position = found;
          matchLength = length;
        }
        break;
      }
    }
  }
  if (position === -1) {
    position = 0;
    matchLength = 0;
  }
  const start = Math.max(0, position - SNIPPET_BEFORE);
  const end = Math.min(text.length, position + matchLength + SNIPPET_AFTER);
  const body = text.slice(start, end).replace(/\s+/g, " ").trim();
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${body}${suffix}`;
}
