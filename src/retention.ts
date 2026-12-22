import { statSync } from "node:fs";
import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { readMeta, writeMeta, type Db } from "./db.ts";

export interface PruneOptions {
  cacheDir: string;
  /** Days to keep content, events and cache files; `0` keeps everything. */
  retentionDays: number;
  now?: number;
  minIntervalMs?: number;
}

export interface PruneResult {
  /** True when retention is off or the previous prune is too recent. */
  skipped: boolean;
  contentDeleted: number;
  eventsDeleted: number;
  cacheDeleted: number;
}

/** Housekeeping key holding the epoch of the last prune (throttle). */
export const LAST_PRUNE_KEY = "last_prune_at";
/** Prunes run at most this often, however many sessions start in between. */
export const PRUNE_INTERVAL_MS = 6 * 3_600_000;

const DAY_MS = 86_400_000;

/**
 * Bound the store's growth: delete indexed content and session events older
 * than `retentionDays`, and page-cache files not touched since then. Errors
 * are thrown to the caller, which wraps the call in a fail-safe: a failed
 * prune must never stop a session from starting.
 */
export async function pruneStore(db: Db, opts: PruneOptions): Promise<PruneResult> {
  const result: PruneResult = { skipped: false, contentDeleted: 0, eventsDeleted: 0, cacheDeleted: 0 };
  if (!(opts.retentionDays > 0)) {
    return { ...result, skipped: true };
  }
  const now = opts.now ?? Date.now();
  const interval = opts.minIntervalMs ?? PRUNE_INTERVAL_MS;
  const last = Number(readMeta(db, LAST_PRUNE_KEY));
  if (last > 0 && now - last < interval) {
    return { ...result, skipped: true };
  }
  const cutoff = now - opts.retentionDays * DAY_MS;

  db.exec("BEGIN IMMEDIATE");
  try {
    result.contentDeleted = deleted(db.prepare("DELETE FROM content WHERE created_at < ?").run(cutoff));
    result.eventsDeleted = deleted(db.prepare("DELETE FROM events WHERE ts < ?").run(cutoff));
    writeMeta(db, LAST_PRUNE_KEY, String(now));
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // the original error is more useful than a rollback failure
    }
    throw error;
  }

  result.cacheDeleted = await pruneCache(opts.cacheDir, cutoff, now);
  return result;
}

async function pruneCache(cacheDir: string, cutoff: number, now: number): Promise<number> {
  let names: string[];
  try {
    names = await readdir(cacheDir);
  } catch {
    // No cache directory yet: nothing to prune.
    return 0;
  }
  // A cache write renames a .tmp file into place last; one older than a day
  // belongs to an interrupted write and is garbage regardless of retention.
  const tempCutoff = now - DAY_MS;
  let deletedCount = 0;
  for (const name of names) {
    const limit = name.endsWith(".json") ? cutoff : name.endsWith(".tmp") ? tempCutoff : null;
    if (limit === null) {
      continue;
    }
    const path = join(cacheDir, name);
    try {
      const info = await stat(path);
      if (info.isFile() && info.mtimeMs < limit) {
        await unlink(path);
        deletedCount += 1;
      }
    } catch {
      // A file that vanished or is locked is not worth failing the prune.
    }
  }
  return deletedCount;
}

/** Bytes the store occupies on disk: `store.db` plus its write-ahead log. */
export function storeBytes(dataDir: string): number {
  let total = 0;
  for (const name of ["store.db", "store.db-wal"]) {
    try {
      total += statSync(join(dataDir, name)).size;
    } catch {
      // Not created yet.
    }
  }
  return total;
}

function deleted(result: { changes: number }): number {
  return Number(result.changes ?? 0);
}
