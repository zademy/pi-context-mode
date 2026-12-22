# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `pi_ctx_get`, a tenth tool that reads back the full stored text of a source (all chunks in order, or one `chunk_index` at a time) within `maxOutputBytes`. It closes the loop that compaction left open: a compacted result could previously only point at `pi_ctx_search` snippets.
- `npm run typecheck` (`tsc --noEmit`) over `src/`, `extensions/`, `tests/`, and `types/`, run in CI on every platform. TypeScript, `@types/node`, and `typebox` are dev dependencies only; the package still has zero runtime dependencies and no build step.

### Removed

- Automatic npm publishing from the release workflow. It depended on an `NPM_TOKEN` secret and skipped silently without it; publishing is now an explicit manual step (`npm publish --access public`), and the workflow only creates the GitHub release.

### Changed

- Compacted JSON results now end with `Retrieve all: pi_ctx_get({ source: "..." })` instead of a `pi_ctx_search` lookup.
- The system-prompt routing block names `pi_ctx_get`.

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

[Unreleased]: https://github.com/zademy/pi-context-mode/compare/v0.2.1...HEAD
[0.2.1]: https://github.com/zademy/pi-context-mode/releases/tag/v0.2.1
[0.2.0]: https://github.com/zademy/pi-context-mode/releases/tag/v0.2.0
[0.1.2]: https://github.com/zademy/pi-context-mode/releases/tag/v0.1.2
[0.1.1]: https://github.com/zademy/pi-context-mode/releases/tag/v0.1.1
[0.1.0]: https://github.com/zademy/pi-context-mode/releases/tag/v0.1.0
