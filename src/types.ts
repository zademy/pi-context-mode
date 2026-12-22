import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import type { SessionLog } from "./session.ts";
import type { ContentStore } from "./store.ts";

export type SearchHit = {
  kind: "content" | "event";
  source: string;
  snippet: string;
  rank: number;
  chunkIndex?: number;
  sessionId?: string;
  ts?: number;
};

export interface ToolResult {
  text: string;
  isError?: boolean;
  /** One safe line for the day log when `text` may quote commands, URLs or output. */
  summary?: string;
}

export interface ToolEnv {
  config: Config;
  projectDir: string;
  sessionId: string;
  store: ContentStore | null;
  sessions: SessionLog | null;
  /** Used by `runDoctor` for the node:sqlite ping; Task 9 passes the opened Db. */
  db?: Db | null;
  /** Probed lazily by `runDoctor` when absent. */
  runtimes?: Record<string, string | null>;
  /** Defaults to `<agent dir>/mcp.json` when absent; `runDoctor` only reads it. */
  mcpConfigPath?: string;
  /** Why the store could not be opened, when `db` is null for that reason. */
  storeError?: string | null;
}
