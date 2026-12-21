import type { Db } from "./db.ts";
import { buildMatcher, buildSnippet, escapeLike, normalizeLimit, tokenizeQuery } from "./store.ts";
import type { SearchHit } from "./types.ts";

export type SessionEventKind = "prompt" | "error" | "file_edit" | "command" | "compaction";

export interface SessionEventMeta {
  source?: string;
  tool?: string;
  ok?: boolean;
}

export interface SnapshotLimits {
  files?: number;
  errors?: number;
}

export interface EventSearchOptions {
  session?: string;
  mode?: "and" | "or";
  limit?: number;
}

const DEFAULT_FILES = 10;
const DEFAULT_ERRORS = 5;
const DEFAULT_EVENTS = 10;
const PROMPT_PREVIEW = 200;
const DEFAULT_SOURCE = "session";

interface EventRow {
  session_id: string;
  text: string;
  source: string | null;
  ts: number;
  rank: number;
}

interface TimelineRow {
  session_id: string;
  text: string;
  source: string | null;
  ts: number;
}

interface TextRow {
  text: string;
}

export class SessionLog {
  private readonly db: Db;
  private readonly projectDir: string;

  constructor(db: Db, projectDir: string) {
    this.db = db;
    this.projectDir = projectDir;
  }

  record(sessionId: string, kind: SessionEventKind, text: string, meta: SessionEventMeta = {}): void {
    if (typeof sessionId !== "string" || sessionId === "" || typeof text !== "string" || text.trim() === "") {
      return;
    }
    this.transaction(() => {
      this.db.prepare("INSERT OR IGNORE INTO projects (dir) VALUES (?)").run(this.projectDir);
      const projectId = this.findProjectId();
      if (projectId === null) {
        throw new Error(`session: could not resolve project for ${this.projectDir}`);
      }
      this.db
        .prepare(
          "INSERT INTO events (project_id, session_id, kind, text, source, tool, ok, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          projectId,
          sessionId,
          kind,
          text,
          meta.source ?? null,
          meta.tool ?? null,
          meta.ok === undefined ? null : meta.ok ? 1 : 0,
          Date.now(),
        );
    });
  }

  snapshot(sessionId: string, limit: SnapshotLimits = {}): string {
    const projectId = this.findProjectId();
    if (projectId === null || typeof sessionId !== "string" || sessionId === "") {
      return "";
    }
    const prompt = this.latestPrompt(projectId, sessionId);
    const files = this.texts(projectId, sessionId, "file_edit", normalizeCount(limit.files, DEFAULT_FILES));
    const errors = this.texts(projectId, sessionId, "error", normalizeCount(limit.errors, DEFAULT_ERRORS));
    if (prompt === null && files.length === 0 && errors.length === 0) {
      return "";
    }
    const lines = ["## What was in flight"];
    if (prompt !== null) {
      lines.push(`- Last prompt: ${truncate(prompt, PROMPT_PREVIEW)}`);
    }
    if (files.length > 0) {
      lines.push(`- Files touched: ${files.join(", ")}`);
    }
    if (errors.length > 0) {
      lines.push(`- Recent errors: ${errors.join(", ")}`);
    }
    return lines.join("\n");
  }

  searchEvents(queries: string[], opts: EventSearchOptions = {}): SearchHit[] {
    const projectId = this.findProjectId();
    if (projectId === null) {
      return [];
    }
    const cleanQueries = normalizeQueries(queries);
    if (cleanQueries.length === 0) {
      return [];
    }
    const limit = normalizeLimit(opts.limit);
    const session = normalizeSession(opts.session);
    const mode = opts.mode === "or" ? "or" : "and";
    const groups = cleanQueries.map(tokenizeQuery);
    const needles = groups.flat();
    if (groups.some((tokens) => tokens.length === 0)) {
      return this.searchEventsLike(projectId, cleanQueries, { limit, session, mode });
    }
    try {
      return this.searchEventsFts(projectId, buildMatcher(groups, mode), needles, { limit, session });
    } catch {
      return this.searchEventsLike(projectId, cleanQueries, { limit, session, mode });
    }
  }

  timeline(opts: EventSearchOptions = {}): SearchHit[] {
    const projectId = this.findProjectId();
    if (projectId === null) {
      return [];
    }
    const limit = normalizeLimit(opts.limit);
    const session = normalizeSession(opts.session);
    const params: unknown[] = [projectId];
    let sql =
      "SELECT session_id AS session_id, text AS text, source AS source, ts AS ts " +
      "FROM events WHERE project_id = ?";
    if (session !== undefined) {
      sql += " AND session_id = ?";
      params.push(session);
    }
    sql += " ORDER BY ts DESC, id DESC LIMIT ?";
    params.push(limit);
    const rows = this.db.prepare(sql).all(...params) as TimelineRow[];
    // Snippets are built after the statement returns so no cursor or pager
    // lock is held while text is scanned.
    return rows.map((row, index) => ({
      kind: "event",
      source: normalizeSource(row.source),
      snippet: flatten(String(row.text)),
      rank: index,
      sessionId: String(row.session_id),
      ts: Number(row.ts),
    }));
  }

  sessionCount(): number {
    const projectId = this.findProjectId();
    if (projectId === null) {
      return 0;
    }
    const row = this.db
      .prepare("SELECT count(DISTINCT session_id) AS sessions FROM events WHERE project_id = ?")
      .get(projectId) as { sessions: number } | undefined;
    return Number(row?.sessions ?? 0);
  }

  private searchEventsFts(
    projectId: number,
    matcher: string,
    needles: string[],
    opts: { limit: number; session?: string },
  ): SearchHit[] {
    const params: unknown[] = [matcher, projectId];
    let sql =
      "SELECT e.session_id AS session_id, e.text AS text, e.source AS source, e.ts AS ts, bm25(events_fts) AS rank " +
      "FROM events_fts JOIN events AS e ON e.id = events_fts.rowid " +
      "WHERE events_fts MATCH ? AND e.project_id = ?";
    if (opts.session !== undefined) {
      sql += " AND e.session_id = ?";
      params.push(opts.session);
    }
    sql += " ORDER BY rank ASC LIMIT ?";
    params.push(opts.limit);
    const rows = this.db.prepare(sql).all(...params) as EventRow[];
    return rows.map((row) => ({
      kind: "event",
      source: normalizeSource(row.source),
      snippet: buildSnippet(String(row.text), needles),
      rank: Number(row.rank),
      sessionId: String(row.session_id),
      ts: Number(row.ts),
    }));
  }

  private searchEventsLike(
    projectId: number,
    queries: string[],
    opts: { limit: number; session?: string; mode: "and" | "or" },
  ): SearchHit[] {
    const params: unknown[] = [projectId];
    let sql = "SELECT session_id AS session_id, text AS text, source AS source, ts AS ts FROM events WHERE project_id = ?";
    if (opts.session !== undefined) {
      sql += " AND session_id = ?";
      params.push(opts.session);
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
    sql += " ORDER BY ts DESC, id DESC LIMIT ?";
    params.push(opts.limit);
    const rows = this.db.prepare(sql).all(...params) as EventRow[];
    return rows.map((row) => ({
      kind: "event",
      source: normalizeSource(row.source),
      snippet: buildSnippet(String(row.text), queries),
      rank: 0,
      sessionId: String(row.session_id),
      ts: Number(row.ts),
    }));
  }

  private latestPrompt(projectId: number, sessionId: string): string | null {
    const row = this.db
      .prepare(
        "SELECT text AS text FROM events WHERE project_id = ? AND session_id = ? AND kind = 'prompt' " +
          "ORDER BY ts DESC, id DESC LIMIT 1",
      )
      .get(projectId, sessionId) as TextRow | undefined;
    return row ? String(row.text) : null;
  }

  private texts(projectId: number, sessionId: string, kind: SessionEventKind, limit: number): string[] {
    // Distinct per raw text in SQL so a repeated edit does not eat a slot, then
    // collapse whitespace variants while preserving newest-first order.
    const rows = this.db
      .prepare(
        "SELECT text AS text FROM events WHERE project_id = ? AND session_id = ? AND kind = ? " +
          "GROUP BY text ORDER BY max(ts) DESC, max(id) DESC LIMIT ?",
      )
      .all(projectId, sessionId, kind, limit) as TextRow[];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const row of rows) {
      const text = flatten(String(row.text));
      if (text === "" || seen.has(text)) {
        continue;
      }
      seen.add(text);
      result.push(text);
    }
    return result;
  }

  private findProjectId(): number | null {
    const row = this.db.prepare("SELECT id FROM projects WHERE dir = ?").get(this.projectDir) as { id: number } | undefined;
    return row ? Number(row.id) : null;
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

function normalizeSession(session: string | undefined): string | undefined {
  return typeof session === "string" && session !== "" ? session : undefined;
}

function normalizeCount(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.floor(value);
}

function normalizeSource(source: string | null): string {
  return typeof source === "string" && source !== "" ? source : DEFAULT_SOURCE;
}

function truncate(text: string, max: number): string {
  const flat = flatten(text);
  return flat.length > max ? flat.slice(0, max) : flat;
}

function flatten(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
