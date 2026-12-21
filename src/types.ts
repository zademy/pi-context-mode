export type SearchHit = {
  kind: "content" | "event";
  source: string;
  snippet: string;
  rank: number;
  chunkIndex?: number;
  sessionId?: string;
  ts?: number;
};
