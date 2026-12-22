# P2 diagnostic logs — Design

**Status:** approved by the user ("Si") after the short design proposed in chat; the calls below are the implementer's.
**Initiative:** Hindsight page for "P2: per-day diagnostic logs for the extension".

## Intent and why

When something goes wrong inside the extension, Pi shows almost nothing:
fail-safe failures go to stderr only with `PI_CONTEXT_MODE_DEBUG=1`, a store
that fails to open is reported as "node:sqlite unavailable", and nothing says
which version produced which behavior. The maintainer wants a per-day log under
the extension's data folder to review errors and fix them.

## Goals

- Every fail-safe failure, every tool error and a few diagnostic events land in
  `<data dir>/logs/pi-context-mode-YYYY-MM-DD.log` (local date), one line each,
  with local-offset timestamp, level, session id and label.
- Logs stay small: truncated lines, a per-file cap, and day files older than
  `logRetentionDays` deleted at session start.
- `pi_ctx_doctor` shows the logs folder and today's error count, and reports the
  real reason when the store could not be opened.
- Logging never throws into a hook or a tool, and is flushed on shutdown.

## Non-goals

- No logging of prompts, tool inputs, file contents or command text.
- No new tool or slash command; the files are plain text.
- No change to routing, compaction, retention or the schema.

## Decisions (implementer's calls)

### File and line format (`src/logger.ts`)

- One file per local day: `pi-context-mode-YYYY-MM-DD.log`, appended to by every
  Pi process of the day.
- Line: `<timestamp>  <LEVEL padded to 5>  [<sessionId>]  <label>: <message>[ key=value…]`,
  timestamp in local time with offset (`2026-12-21T20:00:00.123-06:00`),
  session omitted until a session starts. An error's stack follows as up to six
  indented lines.
- Levels `error` < `warn` < `info`; `logLevel` is the minimum written.

### What is logged

| Level | Source |
|---|---|
| error | every `failSafe` catch (label + error) |
| error | the store could not be opened (the real error) |
| warn | a tool returned `isError` (tool name + result text) |
| warn | `node:sqlite` is unavailable |
| info | extension load (version, data dir, Node version) |
| info | schema migration applied (`v1 → v2`) |
| info | a prune that deleted something (counts) |

### Size control

- Message truncated to 1000 characters; stack to 6 lines.
- Each daily file is capped at 5 MiB (constant): once crossed, one closing line
  says so and further entries are dropped until the next day.
- Day files older than `logRetentionDays` (default 7; `0` keeps all) are deleted
  at session start together with the store prune.

### Wiring

- `setFailSafeReporter()` in `src/failsafe.ts` installs a process-wide reporter
  that the entry points at the runtime's logger; the `PI_CONTEXT_MODE_DEBUG`
  stderr line stays.
- `PiRuntime` owns the `Logger` (`<dataDir>/logs`, `config.logLevel`), sets the
  session id on open, catches a throwing `openDb` into `env.storeError`, logs
  prune results, and flushes on `session_shutdown`.
- `openDb(path, { onMigrate })` reports `from → to` when it applies steps.
- `pi_ctx_execute` & co. log `warn` from `executeTool`, so no runner changes.
- `pi_ctx_doctor` gains a fifth check, `logs`: the folder and today's error
  count (`warn` when above zero); its `node:sqlite` check names `env.storeError`
  when there is one.

### Config

| Key | Type | Default | Rule |
|---|---|---|---|
| `logLevel` | `"error" \| "warn" \| "info"` | `"info"` | any other value → default |
| `logRetentionDays` | number | `7` | integer, 0..365 |

## Approaches considered

- **One file per session** — rejected: sessions are many and short; the session
  id on each line gives the same grouping without multiplying files.
- **JSON-lines** — rejected: harder to read in an editor for the person who
  asked; tab-free text with fixed columns is enough.
- **A `/pi-ctx-logs` command or tool** — deferred: the folder is enough to
  start; a command can be added later without touching the format.

## Release

Ships as `0.4.0`; `0.3.0` stays as committed for the user to review and publish.
