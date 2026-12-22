# P1 robustness block — Design

**Status:** approved in scope by the user ("me agrada todo lo nuevo que encontraste y los errores, hay que mejorarlo. Arráncate") after the review that listed items 1–5; the calls below are the implementer's, stated so they can be corrected.
**Initiative:** Hindsight page for "P1 robustness block".

## Intent and why

The extension is used every day on a real machine. Five things break or degrade
under real load:

1. `pi_ctx_get` cannot page a result stored as one piece (a one-line JSON): a
   107 KB array becomes a single chunk, so the tool truncates at 30 KB and the
   model never sees the rest.
2. Nothing bounds memory: `pi_ctx_execute` accumulates stdout/stderr without a
   limit until the process exits, and `pi_ctx_fetch_and_index` reads the whole
   response body. A runaway command or a huge download can take Pi down.
3. The store only grows: indexed results, session events and the page cache are
   kept forever, and no tool reports how big `store.db` is.
4. The schema has no index on `content` or `events` and no way to evolve
   (`SCHEMA_VERSION = 1`, create-only).
5. Config accepts any finite number; `maxOutputBytes: 0` silently disables
   truncation.

## Goals

- `chunk_index` pages any source, whatever its size or shape.
- Memory used for a sandboxed process's output and for a fetched body is bounded
  by config, with an explicit note in the tool result when something was dropped.
- Store growth is bounded by `retentionDays`; `pi_ctx_stats` and `pi_ctx_doctor`
  report the store size on disk.
- Schema v2 adds the indexes the queries need, applied by a versioned migration
  ladder that upgrades existing v1 databases in place without losing rows.
- Invalid numeric config values fall back to their defaults, per key.

## Non-goals

- No new tools, no MCP, no runtime dependencies, no change to routing or to the
  compaction preview format.
- No `VACUUM`: pruned pages are reused by SQLite; the file plateaus instead of
  shrinking.
- The sandbox is still not a security boundary.

## Constraints (settled rulings, honored)

Same as the P0 spec: `pi_ctx_*` names, fail-safe around every hook and tool
execute, R16 (`details: { ok: !isError }`), R4 (`config.json` never created),
hooks return `undefined` when unchanged, tests in temp dirs only, strict TDD.

## Decisions (implementer's calls)

### Chunking (`src/chunk.ts`)

- A block longer than `maxChars` is hard-split. A cut prefers the last
  separator (`,` `}` `]` `)` `;` space tab newline) in the second half of the
  window and never lower than `maxChars / 2`, so every piece makes progress.
- A cut is moved back by one when it would split a UTF-16 surrogate pair.
- Pieces are exact slices: `pieces.join("") === block`. No trimming.
- Heading and blank-line splitting, and the greedy packing of small blocks,
  are unchanged.

### Capture limit (`src/sandbox.ts`)

- New `maxCaptureBytes` (default 8 MiB) caps stdout and stderr separately, per
  run (compile and run steps of one call share the cap).
- The process keeps running: exit code and timeout stay real. Bytes past the
  cap are counted in `stdoutDroppedBytes` / `stderrDroppedBytes` and never
  stored. The cap is cut on a UTF-8 code-point boundary.
- The tool result gains one line when anything was dropped:
  `…[output exceeded the capture limit of N bytes: M bytes not captured]`.
  Reason for keep-running over kill: a legitimate long job that logs a lot
  should still report its real exit status.

### Fetch limit (`src/fetch.ts`)

- New `maxFetchBytes` (default 5 MiB). `Content-Length` above the limit fails
  before reading; otherwise the body is streamed through a `TextDecoder` and
  the reader is cancelled as soon as the limit is crossed.
- Error: `response from <url> exceeds maxFetchBytes (<n> bytes)`. It surfaces
  through the existing per-request failure line of `pi_ctx_fetch_and_index`.

### Schema v2 and migrations (`src/db.ts`)

- `MIGRATIONS = [{ version: 1, sql: SCHEMA_V1 }, { version: 2, sql: MIGRATION_V2 }]`;
  `migrate()` applies every step newer than `PRAGMA user_version` inside one
  `BEGIN IMMEDIATE` transaction, setting the version after each step.
- v2 adds `content(project_id, source, chunk_index)`, `content(created_at)`,
  `events(project_id, session_id, kind, ts)`, `events(ts)` and a `meta(key,
  value)` table.

### Retention (`src/retention.ts`)

- New `retentionDays` (default 30; `0` keeps everything).
- Runs once per session start after the store opens, throttled by
  `meta.last_prune_at` to at most once every 6 hours, inside the existing
  fail-safe: a failed prune never blocks the session.
- Deletes `content.created_at` and `events.ts` older than the cutoff and cache
  files whose mtime is older. Project rows are kept.
- `pi_ctx_stats` reports `storeBytes` (`store.db` plus its WAL) and
  `retentionDays`; the `dataDir` check of `pi_ctx_doctor` appends the size.

### Config validation (`src/config.ts`)

| Key | Min | Max | Integer |
|---|---|---|---|
| `compressThresholdBytes` | 256 | 10485760 | yes |
| `indexThresholdBytes` | 0 | 10485760 | yes |
| `maxOutputBytes` | 1024 | 104857600 | yes |
| `fetchTtlHours` | 0 | 8760 | no |
| `sandboxTimeoutMs` | 100 | 3600000 | yes |
| `maxCaptureBytes` | 65536 | 536870912 | yes |
| `maxFetchBytes` | 65536 | 268435456 | yes |
| `retentionDays` | 0 | 3650 | no |

A value that is not a finite number in range (or not an integer where
required) falls back to the default of that key, matching the documented rule
that a malformed `config.json` yields defaults. Defaults satisfy their own
rules.

## Approaches considered

- **Kill the sandboxed process when the capture cap is hit** — rejected: loses
  the real exit status of legitimate jobs that log a lot.
- **Spill oversized output to a temp file and index it** — deferred: it needs
  back-pressure on the pipe to be truly bounded, and the capture cap already
  removes the unbounded-memory failure.
- **`VACUUM` after pruning** — rejected: blocking and proportional to the whole
  database on the session-start path.
- **Retention as a separate tool** — rejected: users should not have to
  remember to run it; automatic with a kill switch (`retentionDays: 0`).
