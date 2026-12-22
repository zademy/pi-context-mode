<div align="center">

# pi-context-mode

**A native [Pi](https://github.com/earendil-works/pi) extension that keeps large outputs out of the context window: no MCP server, no runtime npm dependencies, and no build step.**

[![npm version](https://img.shields.io/npm/v/@zademy/pi-context-mode?style=flat-square)](https://www.npmjs.com/package/@zademy/pi-context-mode)
[![npm downloads](https://img.shields.io/npm/dm/@zademy/pi-context-mode?style=flat-square)](https://www.npmjs.com/package/@zademy/pi-context-mode)
[![Pi](https://img.shields.io/badge/Pi-1.10%2B-6B46C1?style=flat-square)](https://github.com/earendil-works/pi)
[![Node.js](https://img.shields.io/badge/Node.js-22.19%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Runtime dependencies](https://img.shields.io/badge/runtime%20dependencies-0-success?style=flat-square)](https://github.com/zademy/pi-context-mode/blob/main/package.json)
[![License](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](https://github.com/zademy/pi-context-mode/blob/main/LICENSE)

<p align="center">
  <img src="docs/images/pi-context-mode-hero.png" alt="pi-context-mode for Pi: ten native pi_ctx_* tools, zero MCP, SQLite + FTS5" width="100%" />
</p>

[What it does](#what-it-does) · [Install](#install) · [Tools](#tools) · [How it works](#how-it-works) · [Configuration](#configuration) · [Compatibility](#compatibility-and-non-interference) · [Development](#development)

</div>

---

`pi-context-mode` registers ten `pi_ctx_*` tools, the `/pi-ctx-doctor` and `/pi-ctx-stats` commands, and native Pi hooks that block oversized reads and downloads, compact large JSON results into SQLite, and keep a small session summary across compaction.

It is written from scratch for Pi: **it does not use MCP**, **it has zero runtime npm dependencies**, and **it needs no build step**. It runs inside the Pi process and uses `node:sqlite` with FTS5 when available. The tests run directly on Node.js 22.19+ (TypeScript type stripping).

## What it does

- **Ten native tools** (`pi_ctx_*`) for running code, reading project files without printing them, running commands in batches, indexing text, searching indexed content and session events, reading stored content back in full, fetching pages as markdown, viewing statistics, checking health, and purging data.
- **Tool call routing** (the `tool_call` hook): blocks `bash` commands that run `curl` or `wget` and would dump raw page bytes (unless they write to a file with `-o` or `-O`), inline scripts containing `fetch()` or `requests.`, and an unbounded `read` on files larger than 1 MB. The block message names the recommended `pi_ctx_*` alternative. Only `bash` and `read` are blocked; `pi_ctx_*` and all other tools always pass.
- **Result compaction** (the `tool_result` hook): a JSON array or object larger than `compressThresholdBytes` is replaced, before the model sees it, with a count/key summary, a short preview, and a retrieval line pointing to `pi_ctx_get`, which reads the stored original back in full. The raw output is indexed under `res:<tool>:<epoch>`. Non-JSON text, images, invalid JSON, binaries, and small results pass through unchanged.
- **Output Pi truncates** (also the `tool_result` hook): Pi 1.11 and newer itself cuts a `bash` output to its last 50 KB (or 2000 lines) and saves the complete output to a file. When that happens the extension stores that complete file under `res:bash:<epoch>` and replaces the 50 KB tail with a summary of about 2.5 KB: what happened, the start and the end of the output, and the same `pi_ctx_get` retrieval line. This is normal operation and is logged as information.
- **Prompt section** (the `before_agent_start` hook): adds the routing rules at `systemPromptOptions.sections["pi-context-mode"]`. Pi compares sections against the previous prompt, so the cache prefix stays intact and other extensions' sections are untouched.
- **Session memory** (the `message_end`, `tool_result`, `session_before_compact`, and `session_compact` hooks): stores prompts, bash commands, edited files, tool errors, and compaction markers in SQLite, all searchable with `pi_ctx_search`, including across sessions in the same project. Compaction is observed, never replaced: in `session_compact` the extension injects a short "what was in progress" summary with `pi.sendMessage` (`deliverAs: "nextTurn"`, `display: false`) alongside Pi's own summary.
- **Fail-safe behavior**: every hook and every tool `execute` is wrapped. An internal error degrades to doing nothing (or to a readable tool error) and never breaks a turn. With `PI_CONTEXT_MODE_DEBUG=1`, fail-safe errors are written to stderr.
- **Bounded by default.** A sandboxed process keeps at most `maxCaptureBytes` (8 MiB) of each of stdout and stderr in memory, a fetched page contributes at most `maxFetchBytes` (5 MiB), and the store deletes content, session events and cached pages older than `retentionDays` (30) when a session starts. Every limit is configurable.

## Requirements

- **Pi 1.10+**: the extension targets the Pi 1.10 extension API and imports `typebox` and `@earendil-works/pi-coding-agent` from the host. Neither is an npm dependency of this package.
- **Node.js 22.19+** with `node:sqlite` and FTS5 for the tools that use the store (the same Node floor as Pi 1.10). Without `node:sqlite` the extension still loads and every store-backed tool returns a clear error; `pi_ctx_doctor` and `/pi-ctx-doctor` report it.
- **Sandbox runtimes** detected on demand (`javascript` and `typescript` via `node`; `shell`, `python`, `ruby`, `php`, `perl`, `r`, `go`, `rust`, and `csharp` when their toolchain is installed). If a runtime is missing, the tool returns an error listing the ones that are installed.

## Install

### From npm (recommended)

```bash
pi install npm:@zademy/pi-context-mode
```

The package uses the `@zademy` scope because the unscoped name `pi-context-mode` already exists on npm (another project).

### From GitHub

```bash
pi install git:github.com/zademy/pi-context-mode
```

Pi reads the `pi.extensions` manifest in `package.json` and records the package in `~/.pi/agent/settings.json`. Verify the installation with:

```bash
pi list
```

### Manual installation

Add the absolute path of the entry file to `extensions` in `~/.pi/agent/settings.json` (or in the project's `.pi/settings.json`):

```json
{
  "extensions": ["/absolute/path/to/pi-context-mode/extensions/index.ts"]
}
```

Restart Pi or run `/reload` after changing the configuration. This extension never writes to `settings.json` or `mcp.json`; installing and uninstalling are always explicit actions you take. The step-by-step guide (verification, uninstall, and cleaning up an old MCP entry) is in [docs/install.md](https://github.com/zademy/pi-context-mode/blob/main/docs/install.md).

## Tools

The ten tools are registered as native Pi tools (`pi.registerTool`). None of them shadows a built-in name.

| Tool | Parameters | What it does |
|---|---|---|
| `pi_ctx_execute` | `language`, `code`, optional `timeout_ms` | Runs code in an isolated subprocess and returns only stdout (truncated to `maxOutputBytes`). If stdout exceeds `indexThresholdBytes`, it is indexed automatically as `out:<language>:<epoch>`. |
| `pi_ctx_execute_file` | `path`, `language`, `code` | Passes the contents of a project file to the script through the `PI_CTX_FILE` environment variable without putting the file in the prompt. Same stdout handling as `pi_ctx_execute`. |
| `pi_ctx_batch_execute` | `commands` (strings or `{ label?, command }`), optional `queries`, `concurrency` | Runs labeled shell commands in parallel (each subject to the same routing rules), indexes every non-empty output, truncates the visible output, and answers `queries` in the same call. |
| `pi_ctx_index` | `content`, optional `source` | Splits markdown or plain text into chunks and indexes them in the FTS5 store under `source` (default `index:<epoch>`). Reusing a `source` appends chunks and can duplicate content; use a new source to separate or replace content. |
| `pi_ctx_search` | `queries` (string or array), optional `source`, `sort` (`relevance`\|`timeline`), `session` (`current` or an id), `mode` (`and`\|`or`) | Unified search over indexed content and captured session events. One hit per line, with events labeled by session and date. |
| `pi_ctx_get` | `source`, optional `chunk_index` | Reads back the full stored text of a source: all chunks in order, or only `chunk_index` (0-based). Output is truncated to `maxOutputBytes`; when that happens the result says how to page through the chunks. This is the retrieval path for compacted results. |
| `pi_ctx_fetch_and_index` | `url` or `requests` (`{ url, source? }[]`), optional `source`, `ttl`, `concurrency` | Fetches pages, converts HTML to markdown (hand-written, zero dependencies), caches by URL for `ttl` hours (default `fetchTtlHours`), indexes the full text, and returns a short preview per `source`. |
| `pi_ctx_stats` | none | Reports chunks, bytes, sources, events, sessions, the store size on disk, the retention window, and the data directory. |
| `pi_ctx_doctor` | none | Read-only checks: a `node:sqlite` ping, data directory writability (with the store size on disk), detected runtimes, and a warning if a leftover `mcpServers["open-context-mode"]` entry exists in `mcp.json`. Never modifies `mcp.json`. It also names the logs folder with today's problem count, and reports the real error when the store could not be opened. |
| `pi_ctx_purge` | `scope` (`source`\|`project`\|`all`), optional `target`, `confirm: true` | Destructive cleanup of content and events. Requires `confirm: true`; `target` is required for `scope: "source"`. |

`pi_ctx_index` and `pi_ctx_purge` use `executionMode: "sequential"` so their writes to the store do not race with other tool calls in the same turn.

URLs passed to `pi_ctx_fetch_and_index` are supplied by the caller; the expected scheme is HTTP(S) and the fetch path is not hardened against SSRF.

## Commands

| Command | Description |
|---|---|
| `/pi-ctx-doctor` | Runs the same read-only checks as `pi_ctx_doctor`: `node:sqlite` store ping, data directory writability and store size, sandbox runtimes, and a leftover `mcpServers["open-context-mode"]` entry in `mcp.json` (warning only), plus the logs folder with today's problem count. |
| `/pi-ctx-stats` | Shows chunks, bytes, sources, events, sessions, the store size on disk, the retention window, and the data directory. |

There is no slash command to purge; `pi_ctx_purge` remains model-only with its `confirm: true` guard.

## How it works

One tool call, seen from both ends. The animation walks through a turn, and the list below repeats each step.

![Architecture of pi-context-mode inside Pi: a tool call flows from the model through the tool_call hook, the tools and the tool_result hook into the store, and back to the model as a short summary](docs/images/pi-context-mode-flow.gif)

1. **Tool call.** The model asks for a tool; the `tool_call` hook sees every call first.
2. **Routing.** Allowed calls run; risky ones get a redirect, never an error.
3. **`pi_ctx_*` tools.** Code runs in a sandbox; pages become markdown.
4. **Tool result.** Every result passes the `tool_result` hook before the model sees it.
5. **Stored, not sent.** Large output goes to SQLite; the model gets a summary and a pointer.
6. **Read back on demand.** The model pages through it with `pi_ctx_get`, or searches it.
7. **Kept healthy.** Failures never break a turn; they go to the day log. Old rows are pruned.

[Still image](docs/images/pi-context-mode-flow.png) · [D2 source](docs/images/pi-context-mode-flow.d2) · regenerate with `bash scripts/render-flow.sh`

## Configuration

Data lives under `<agent dir>/pi-context-mode/`, by default `~/.pi/agent/pi-context-mode/` (Pi sets `PI_CODING_AGENT_DIR` when you use `--agent-dir`). You can change the location with `PI_CONTEXT_MODE_DIR`. The directory contains `store.db` (SQLite with WAL and FTS5), `cache/` for fetched pages, `logs/` with one diagnostic log per day, and an optional `config.json`. `config.json` is **never created automatically**; if it is missing or malformed, the defaults are used. The store maintains itself: indexed content, session events and cache files older than `retentionDays` are deleted when a session starts (at most once every six hours), and the SQLite schema is versioned, so a store created by an older release is upgraded in place on first start.

```json
{
  "enabled": true,
  "dataDir": "/optional/absolute/path",
  "routing": { "curl": true, "wget": true, "largeRead": true, "shellFetch": true },
  "compressThresholdBytes": 8192,
  "indexThresholdBytes": 5120,
  "maxOutputBytes": 30000,
  "fetchTtlHours": 24,
  "sandboxTimeoutMs": 30000,
  "maxCaptureBytes": 8388608,
  "maxFetchBytes": 5242880,
  "retentionDays": 30,
  "logLevel": "info",
  "logRetentionDays": 7
}
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | `false` registers no tools, commands, or hooks (same as `PI_CONTEXT_MODE_DISABLED=1`) |
| `dataDir` | `<agent dir>/pi-context-mode` | Absolute data directory; `PI_CONTEXT_MODE_DIR` takes precedence |
| `routing.curl`, `routing.wget` | `true` | Blocks `bash curl` and `wget` without `-o` or `-O` |
| `routing.largeRead` | `true` | Blocks an unbounded `read` on files larger than 1 MB |
| `routing.shellFetch` | `true` | Blocks inline `fetch(` and `requests.` in node/python `bash` one-liners |
| `compressThresholdBytes` | `8192` | Minimum JSON result size to compact |
| `indexThresholdBytes` | `5120` | If `pi_ctx_execute` stdout exceeds this, it is indexed automatically |
| `maxOutputBytes` | `30000` | Visible truncation limit for stdout and errors from `pi_ctx_execute`, `pi_ctx_execute_file`, and `pi_ctx_batch_execute` |
| `fetchTtlHours` | `24` | Time-to-live of the on-disk cache used by `pi_ctx_fetch_and_index` |
| `sandboxTimeoutMs` | `30000` | Default timeout for the sandbox subprocess |
| `maxCaptureBytes` | `8388608` | Most stdout (and, separately, stderr) bytes kept from one sandboxed run; also the most read from an output file Pi truncated. The process keeps running; the result notes how many bytes were not captured |
| `maxFetchBytes` | `5242880` | Largest response body `pi_ctx_fetch_and_index` reads into memory; larger pages fail with a clear error |
| `retentionDays` | `30` | Days to keep indexed content, session events and cached pages; `0` keeps everything |
| `logLevel` | `info` | Lowest level written to the day log: `error`, `warn` or `info` |
| `logRetentionDays` | `7` | Days to keep day logs; `0` keeps them all |

A numeric value outside its allowed range (or not an integer where one is required) falls back to that key's default, so for example `maxOutputBytes` can never disable truncation.

| Key | Min | Max | Integer |
|---|---|---|---|
| `compressThresholdBytes` | `256` | `10485760` | yes |
| `indexThresholdBytes` | `0` | `10485760` | yes |
| `maxOutputBytes` | `1024` | `104857600` | yes |
| `fetchTtlHours` | `0` | `8760` | no |
| `sandboxTimeoutMs` | `100` | `3600000` | yes |
| `maxCaptureBytes` | `65536` | `536870912` | yes |
| `maxFetchBytes` | `65536` | `268435456` | yes |
| `retentionDays` | `0` | `3650` | no |
| `logRetentionDays` | `0` | `365` | yes |

### Environment variables

- `PI_CONTEXT_MODE_DIR`: moves the data directory (and its `config.json`).
- `PI_CONTEXT_MODE_DISABLED=1`: kill switch; the entry registers nothing and does not open the store.
- `PI_CONTEXT_MODE_DEBUG=1`: writes fail-safe errors to stderr.
- `PI_CODING_AGENT_DIR`: overrides Pi's configuration directory and determines the default `<agent dir>` (Pi sets it with `--agent-dir`).

## Logs

The extension keeps a small diagnostic log in `<data dir>/logs/`, by default `~/.pi/agent/pi-context-mode/logs/`, with one file per day: `pi-context-mode-YYYY-MM-DD.log`. Every line carries a local timestamp, a level, the session id and a label, so a day can be read top to bottom or grouped by session:

```text
2026-12-21T20:00:00.123-06:00  INFO   load: pi-context-mode 0.6.0 loaded dataDir=/Users/me/.pi/agent/pi-context-mode node=v22.19.0
2026-12-21T20:14:02.510-06:00  WARN   [a1b2c3]  tool pi_ctx_execute: pi_ctx_execute: runtime for ruby not installed; available: javascript, typescript, shell, python
2026-12-21T20:15:41.002-06:00  ERROR  [a1b2c3]  tool_result: unable to open database file
    at …
```

| Level | What you will find there |
|---|---|
| `ERROR` | a hook or tool body failed inside the fail-safe (label and stack), or the store could not be opened, with the real SQLite error |
| `WARN` | a tool returned an error of its own, or `node:sqlite` is unavailable in this Node build. For a failed tool only its reason is kept: the first line of the error, cut at 200 characters, with URLs reduced to scheme and host. Script output and denied command text never reach the log (a denied `pi_ctx_batch_execute` call is logged as a fixed sentence); a reason may name a project path or a source name |
| `INFO` | the extension loaded (version, data directory, Node version), a schema migration was applied, a prune deleted rows |

Prompts, tool inputs, file contents and command text are never logged. Lines are cut at 1000 characters, a stack at six lines, and each day's file stops at 5 MiB after one closing line (the size is re-read before every write, so several Pi processes share one cap), so a hook that fails on every call cannot grow it without bound. Day files older than `logRetentionDays` (default 7) are deleted when a session starts. Logging can itself fail, for example on a read-only home: the extension then keeps working and simply stops writing.

`pi_ctx_doctor` and `/pi-ctx-doctor` end with a `logs` check that names the folder and how many problems today's file holds. To follow a session live:

```bash
tail -f ~/.pi/agent/pi-context-mode/logs/pi-context-mode-"$(date +%F)".log
```

## Compatibility and non-interference

- **No MCP.** Every tool is native to Pi; there is no MCP server, no `mcp.json` entry, and no extra protocol hop.
- **A legacy MCP entry is never removed automatically.** If `~/.pi/agent/mcp.json` still contains `mcpServers["open-context-mode"]` from an older setup, `pi_ctx_doctor` and `/pi-ctx-doctor` report it as a warning. The extension only reads `mcp.json` and never writes it. Remove the entry by hand (see [docs/install.md](https://github.com/zademy/pi-context-mode/blob/main/docs/install.md)).
- **Works alongside other extensions.** `tool_result` handlers chain as middleware in load order. This extension returns a partial `{ content }` patch only when it compacted or stored something and `undefined` otherwise, so other extensions' changes survive. If another extension's patch already turned a huge JSON result into non-JSON text, the extension does not parse it again. `before_agent_start` only sets its own key, `sections["pi-context-mode"]`, preserving other sections.
- **Never replaces Pi's compaction.** `session_before_compact` is observation only; the extension never returns `compaction` or `{ cancel: true }`. The continuity summary is an additional hidden custom message delivered on the next turn.
- **Scoped, read-only diagnostics.** `pi_ctx_doctor` and `/pi-ctx-doctor` never create or modify files. Data stays in the configured directory; per-project rows are identified by the project directory in SQLite.
- **Upgrades in place.** The store's schema carries a version and a list of migration steps; an older `store.db` is migrated inside one transaction on first start, without losing rows.

## Development

The tests run directly on Node.js 22.19+ (TypeScript type stripping, no build):

```bash
npm ci              # dev-only toolchain: typescript, @types/node, typebox
npm run typecheck   # tsc --noEmit
npm test            # node --import ./tests/support/host-stub.mjs --test
node --test         # also works: extension.test.ts imports the host stub
```

The `host-stub.mjs` preload resolves `typebox` and `@earendil-works/pi-coding-agent` for tests only; production code gets both from the Pi host. The three dev dependencies exist only for the typecheck: `types/pi-coding-agent.d.ts` mirrors the host API members the extension uses, so the heavy host package stays out of the dependency tree. There is still no build step and no runtime dependency.

The live check runs a real `pi` binary in a temporary `--agent-dir` and copies `auth.json` and `models.json` read-only. It never modifies `~/.pi/agent`:

```bash
bash scripts/live-check.sh
```

It verifies (a) the blocked `bash curl` redirect, (b) `pi_ctx_execute` returning `42`, (c) a large JSON result from `bash` arriving compacted with a `pi_ctx_get` reference, (d) a two-turn session recording a `compaction` event row in `store.db`, and (e) coexistence with `tests/live/coexist-extension.ts` (the `[coexist]` suffix on results and the `other-ext` prompt section survive). It prints PASS/FAIL per check and exits with an error if any check fails. Model calls need provider auth; use `--provider`/`--model` to override the defaults from the copied settings or `--reuse-auth[=DIR]` to choose the source agent directory.

## Uninstall

```bash
pi remove npm:@zademy/pi-context-mode   # if installed from npm
pi remove git:github.com/zademy/pi-context-mode  # if installed from GitHub
```

If you installed manually, remove the `extensions/index.ts` path from the `extensions` array in your `settings.json`. Optionally delete the data with:

```bash
rm -rf "$HOME/.pi/agent/pi-context-mode"
```

No `mcp.json` cleanup is needed: this extension never added an entry. To disable it temporarily without uninstalling, export `PI_CONTEXT_MODE_DISABLED=1` before starting Pi or set `"enabled": false` in `~/.pi/agent/pi-context-mode/config.json`. More steps are in [docs/install.md](https://github.com/zademy/pi-context-mode/blob/main/docs/install.md).

## Contributing

Read [CONTRIBUTING.adoc](https://github.com/zademy/pi-context-mode/blob/main/CONTRIBUTING.adoc) for development setup, architecture rules, and the pull request process. By participating, you agree to follow the [Code of Conduct](https://github.com/zademy/pi-context-mode/blob/main/CODE_OF_CONDUCT.md). Report security issues privately as described in [SECURITY.md](https://github.com/zademy/pi-context-mode/blob/main/SECURITY.md), and see [CHANGELOG.md](https://github.com/zademy/pi-context-mode/blob/main/CHANGELOG.md) for release history.

## License

[MIT](https://github.com/zademy/pi-context-mode/blob/main/LICENSE)
