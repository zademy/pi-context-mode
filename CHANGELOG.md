# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.6.0] - 2026-12-22

### Added

- When Pi truncates a `bash` output to its last 50 KB (or 2000 lines) and saves the complete output to a file, the `tool_result` hook now stores that complete file under `res:bash:<epoch>` and replaces the tail with a summary of about 2.5 KB: what happened, the start and the end of the output, and the `pi_ctx_get` retrieval line. The complete output can then be paged with `pi_ctx_get`. It is logged at `INFO` as normal operation; only a full-output file that cannot be read is a `WARN`. Files larger than `maxCaptureBytes` are stored as a prefix. Only the file Pi's own shell tools report in `details.fullOutputPath` is opened; a path that merely appears in a tool's output is ignored.

### Changed

- An oversized multi-line block is now split at line ends, so pages read with `pi_ctx_get` end at a line boundary; a one-line JSON is still cut between elements.

## [0.5.0] - 2026-12-22

*0.4.0 was prepared but never released: its CI run on `main` stalled on a macOS runner. Everything below ships in 0.5.0.*

### Added

- A diagnostic log under `<data dir>/logs/`, one file per day (`pi-context-mode-YYYY-MM-DD.log`), with a local timestamp, level, session id and label on every line. It records every fail-safe failure with its stack (`ERROR`), the reason of a failed tool or an unavailable `node:sqlite` (`WARN`; the error's first line cut at 200 characters with URLs reduced to scheme and host, never the script's output or a denied command), and lifecycle events: the loaded version, an applied schema migration, a prune that deleted rows (`INFO`). Prompts, tool inputs, file contents and command text are never logged. Lines are cut at 1000 characters, stacks at six lines, each day's file stops at 5 MiB, and day files older than `logRetentionDays` are removed at session start.
- `logLevel` (`error`, `warn` or `info`; default `info`) and `logRetentionDays` (default 7, `0` keeps every file).
- `pi_ctx_doctor` and `/pi-ctx-doctor` end with a `logs` check naming the folder and today's problem count.

### Changed

- A store that cannot be opened is reported with its real error (`the store could not be opened: …`) instead of the misleading "node:sqlite is unavailable in this Node build", and the error is logged.
- Fail-safe failures are no longer visible only with `PI_CONTEXT_MODE_DEBUG=1`; the variable still mirrors them to stderr.
- CI no longer runs the test matrix on macOS, whose hosted runners repeatedly stalled or were cancelled and blocked releases. Ubuntu and Windows remain, plus Node 26 on Ubuntu.

## [0.3.0] - 2026-12-22

### Added

- `pi_ctx_get`, a tenth tool that reads back the full stored text of a source (all chunks in order, or one `chunk_index` at a time) within `maxOutputBytes`. It closes the loop that compaction left open: a compacted result could previously only point at `pi_ctx_search` snippets.
- `npm run typecheck` (`tsc --noEmit`) over `src/`, `extensions/`, `tests/`, and `types/`, run in CI on every platform. TypeScript, `@types/node`, and `typebox` are dev dependencies only; the package still has zero runtime dependencies and no build step.
- `maxCaptureBytes` (default 8 MiB): a sandboxed run keeps at most that many bytes of stdout and of stderr in memory. The process keeps running and its result notes how many bytes were not captured, so a runaway command can no longer grow the Pi process without bound.
- `maxFetchBytes` (default 5 MiB): `pi_ctx_fetch_and_index` streams response bodies and fails a page that exceeds the limit, by `Content-Length` before reading or the moment the stream crosses it.
- `retentionDays` (default 30, `0` keeps everything): indexed content, session events and cached pages older than that are deleted when a session starts, at most once every six hours. Interrupted cache writes (`*.tmp` files older than a day) are removed as well. `pi_ctx_stats` reports `storeBytes` and `retentionDays`, and the `dataDir` check of `pi_ctx_doctor` shows the store size on disk.
- Schema version 2 with indexes for the source, session and retention queries and a `meta` table, applied by a versioned migration ladder: a store created by 0.2.x upgrades in place without losing rows.

### Removed

- Automatic npm publishing from the release workflow. It depended on an `NPM_TOKEN` secret and skipped silently without it; publishing is now an explicit manual step (`npm publish --access public`), and the workflow only creates the GitHub release.

### Changed

- Compacted JSON results now end with `Retrieve all: pi_ctx_get({ source: "..." })` instead of a `pi_ctx_search` lookup.
- The system-prompt routing block names `pi_ctx_get`.
- A block longer than the chunk limit (a JSON array on one line, a long log) is split into pieces of at most 2000 characters, cut at a separator where possible and never inside a surrogate pair. `pi_ctx_get` can therefore page any source; such results now produce more, smaller chunks.
- Every numeric `config.json` key has an allowed range, and a value outside it (or not an integer where one is required) falls back to that key's default instead of being used as written.

## [0.2.1] - 2026-12-22

### Fixed

- Made the missing-runtime sandbox test deterministic on Windows and Node 22.19 by probing with an empty `PATH` instead of relying on the ambient runtime detected at module load.

## [0.2.0] - 2026-12-22

### Added

- Support for Node.js 22.19 and newer (the same engine floor as Pi 1.10); previous releases declared Node.js 26 or newer.

### Changed

- `npm test` now uses Node's built-in test discovery (`node --import ./tests/support/host-stub.mjs --test`) so it works on Node.js 22 and newer on every platform.
- CI runs the suite on Node 22.19.0 on Ubuntu, macOS, and Windows, plus Node 26 on Ubuntu. The release workflow uses Node 22.19.0.
- Documentation now lists Node.js 22.19+ as the minimum version and the updated test commands.

## [0.1.2] - 2026-12-21

### Added

- English documentation and a generated cover image for the README.
- Community health files: `CHANGELOG.md`, `CONTRIBUTING.adoc`, `SECURITY.md`, and `CODE_OF_CONDUCT.md`.
- Windows (`windows-latest`) to the GitHub Actions test matrix.

### Fixed

- Sandbox timeouts and aborts now terminate the entire process tree on Windows with `taskkill /PID <pid> /T /F`, matching POSIX process-group cleanup.
- Windows test compatibility: file-URL module loading, realpath-based temp-directory checks, SQLite shutdown and retry-safe temp cleanup, CRLF-tolerant Python output assertions, and skipping the POSIX-only process-group shell test on Windows.

## [0.1.1] - 2026-12-21

### Added

- Release workflow notes now list every commit since the previous tag, and the workflow can publish the package to npm when `NPM_TOKEN` is configured.

### Changed

- The default data directory is now `~/.pi/agent/pi-context-mode/` instead of `~/.pi/agent/context-mode/`.
- The package is published as `@zademy/pi-context-mode` with public npm metadata.

### Fixed

- Sandbox processes no longer receive `FORCE_COLOR` or `CLICOLOR_FORCE`, so colored ANSI output cannot leak into tool results or break output parsing.

## [0.1.0] - 2026-12-21

### Added

- Native Pi extension with nine `pi_ctx_*` tools: `pi_ctx_execute`, `pi_ctx_execute_file`, `pi_ctx_batch_execute`, `pi_ctx_index`, `pi_ctx_search`, `pi_ctx_fetch_and_index`, `pi_ctx_stats`, `pi_ctx_doctor`, and `pi_ctx_purge`.
- `/pi-ctx-doctor` and `/pi-ctx-stats` slash commands.
- Native hooks for routing blocked tool calls, compacting large JSON results by reference, injecting the routing block into the system prompt, recording session events, and preserving a short continuity summary across compaction.
- SQLite and FTS5 content store for indexed outputs, pages fetched as markdown, and session events.
- Sandboxed code execution with runtime detection, HTML-to-markdown fetching with a TTL cache, and batch command execution with optional queries.
- Configuration through `<data dir>/config.json` and the `PI_CONTEXT_MODE_DIR`, `PI_CONTEXT_MODE_DISABLED`, `PI_CONTEXT_MODE_DEBUG`, and `PI_CODING_AGENT_DIR` environment variables.
- Test suite, live check script, installation guide, CI test matrix, and release workflow.

[Unreleased]: https://github.com/zademy/pi-context-mode/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/zademy/pi-context-mode/releases/tag/v0.6.0
[0.5.0]: https://github.com/zademy/pi-context-mode/releases/tag/v0.5.0
[0.3.0]: https://github.com/zademy/pi-context-mode/releases/tag/v0.3.0
[0.2.1]: https://github.com/zademy/pi-context-mode/releases/tag/v0.2.1
[0.2.0]: https://github.com/zademy/pi-context-mode/releases/tag/v0.2.0
[0.1.2]: https://github.com/zademy/pi-context-mode/releases/tag/v0.1.2
[0.1.1]: https://github.com/zademy/pi-context-mode/releases/tag/v0.1.1
[0.1.0]: https://github.com/zademy/pi-context-mode/releases/tag/v0.1.0
