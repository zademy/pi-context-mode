# pi-context-mode

A native [Pi](https://github.com/earendil-works/pi-coding-agent) extension that keeps
large tool output out of the model's context window. It provides nine `pi_ctx_*`
tools, the `/pi-ctx-doctor` and `/pi-ctx-stats` slash commands, and native hooks that
block context-flooding built-ins, compact oversized JSON tool results into a store
reference, and preserve a small session snapshot across compaction.

It is written from scratch for Pi: **no MCP server**, **no runtime npm dependencies**,
no build step. The extension runs in-process in Pi and uses `node:sqlite` with FTS5
when available; tests run directly on Node 26 (TypeScript type stripping).

## What it does

- **Nine native tools** (`pi_ctx_*`) for running code, reading project files without
  printing them, batching shell commands, indexing text, searching indexed content and
  remembered session events, fetching pages as markdown, reporting stats, checking
  health, and purging stored data.
- **Tool-call routing** (`tool_call` hook): denies `bash curl`/`wget` calls that would
  dump raw page bytes (unless they write to a file with `-o`/`-O`), inline
  `fetch()`/`requests.` scripts, and unlimited `read` calls on files over 1 MB, with a
  short redirect naming the `pi_ctx_*` alternative. Only `bash` and `read` are ever
  denied; `pi_ctx_*` and every other tool always pass.
- **Tool-result compaction** (`tool_result` hook): a JSON array or object larger than
  `compressThresholdBytes` is replaced before the model sees it by a count/key summary,
  a short preview, and a `pi_ctx_search` retrieve line; the raw output is indexed under
  `res:<tool>:<epoch>`. Non-JSON text, images, invalid JSON, binary and small results
  pass through untouched.
- **Prompt section** (`before_agent_start`): adds the routing rules as a
  `systemPromptOptions.sections["pi-context-mode"]` section. Pi diffs sections against
  the previous prompt, so the prompt-cache prefix is preserved and other extensions'
  sections are left intact.
- **Session memory** (`message_end`, `tool_result`, `session_before_compact`,
  `session_compact`): records prompts, bash commands, edited files, tool errors and
  compaction markers in SQLite, all searchable with `pi_ctx_search` (including across
  sessions of the same project). Compaction is observed, never replaced: on
  `session_compact` a short "what was in flight" snapshot is injected with
  `pi.sendMessage` (`deliverAs: "nextTurn"`, `display: false`) beside Pi's own summary.
- **Fail-safe**: every hook handler and every tool `execute` is wrapped; an internal
  error degrades to "do nothing" (or a readable tool error) and never breaks a turn.
  Set `PI_CONTEXT_MODE_DEBUG=1` to log fail-safe errors to stderr.

## Requirements

- Pi 1.10 (the extension targets the Pi 1.10 extension API and imports `typebox` and
  `@earendil-works/pi-coding-agent` from the host; neither is an npm dependency of this
  package).
- Node 26 with `node:sqlite` and FTS5 for the store-backed tools. Without
  `node:sqlite` the extension still loads and every store-backed tool returns a clear
  error; `pi_ctx_doctor` / `/pi-ctx-doctor` report it.
- Sandbox runtimes are detected on demand (`javascript` and `typescript` via `node`;
  `shell`, `python`, `ruby`, `php`, `perl`, `r`, `go`, `rust`, `csharp` when their
  toolchain is installed). A missing runtime yields an error listing what is installed.

## Install

### As a Pi package

```sh
pi install git:github.com/<owner>/pi-context-mode
```

Replace `<owner>` with the GitHub account hosting the repository. Pi reads the
`pi.extensions` manifest in `package.json` and adds the package to
`~/.pi/agent/settings.json`.

### Manually

Add the entry file to the `extensions` array in `~/.pi/agent/settings.json` (or a
project's `.pi/settings.json`):

```json
{
  "extensions": ["/absolute/path/to/pi-context-mode/extensions/index.ts"]
}
```

This extension never writes to `settings.json` or `mcp.json`; installation and
uninstallation are always explicit user actions. See [docs/install.md](docs/install.md)
for step-by-step install, verification and uninstall instructions.

## Configuration

Data lives under `<agent dir>/context-mode/` — by default
`~/.pi/agent/context-mode/` (Pi sets `PI_CODING_AGENT_DIR` from `--agent-dir`).
Override the location with `PI_CONTEXT_MODE_DIR`. The directory holds `store.db`
(SQLite with WAL and FTS5), `cache/` for fetched pages, and an optional `config.json`.
`config.json` is **never created automatically**; a missing or malformed file means
defaults.

```json
{
  "enabled": true,
  "dataDir": "/absolute/path/optional",
  "routing": { "curl": true, "wget": true, "largeRead": true, "shellFetch": true },
  "compressThresholdBytes": 8192,
  "indexThresholdBytes": 5120,
  "maxOutputBytes": 30000,
  "fetchTtlHours": 24,
  "sandboxTimeoutMs": 30000
}
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | `false` registers no tools, commands or hooks (same as `PI_CONTEXT_MODE_DISABLED=1`) |
| `dataDir` | `<agent dir>/context-mode` | Absolute data directory; `PI_CONTEXT_MODE_DIR` takes precedence |
| `routing.curl`, `routing.wget` | `true` | Deny `bash curl`/`wget` without `-o`/`-O` |
| `routing.largeRead` | `true` | Deny unlimited `read` of files over 1 MB |
| `routing.shellFetch` | `true` | Deny inline `fetch(`/`requests.` in `bash` node/python one-liners |
| `compressThresholdBytes` | `8192` | Minimum text size before a JSON tool result is compacted |
| `indexThresholdBytes` | `5120` | `pi_ctx_execute` stdout above this size is auto-indexed into the store |
| `maxOutputBytes` | `30000` | Visible stdout/error truncation limit for `pi_ctx_execute`, `pi_ctx_execute_file`, `pi_ctx_batch_execute` |
| `fetchTtlHours` | `24` | Disk cache TTL for `pi_ctx_fetch_and_index` |
| `sandboxTimeoutMs` | `30000` | Default sandbox subprocess timeout |

### Environment variables

- `PI_CONTEXT_MODE_DIR` — relocate the data directory (and `config.json`).
- `PI_CONTEXT_MODE_DISABLED=1` — kill switch; the entry registers nothing and opens no
  store.
- `PI_CONTEXT_MODE_DEBUG=1` — log fail-safe errors to stderr.
- `PI_CODING_AGENT_DIR` — Pi's own config-directory override; determines the default
  `<agent dir>` (Pi sets it from `--agent-dir`).

## Commands

| Command | Description |
|---|---|
| `/pi-ctx-doctor` | Runs the same read-only health checks as `pi_ctx_doctor`: `node:sqlite` store ping, data directory writability, sandbox runtimes, and a leftover `mcpServers["open-context-mode"]` in `mcp.json` (warn only). |
| `/pi-ctx-stats` | Shows chunks, bytes, sources, events, sessions and the data directory. |

There is no slash command for purge; `pi_ctx_purge` stays model-facing with its
`confirm: true` guard.

## Tools

All nine tools are registered as native Pi tools (`pi.registerTool`); none overrides a
built-in name.

| Tool | Parameters | What it does |
|---|---|---|
| `pi_ctx_execute` | `language`, `code`, optional `timeout_ms` | Runs code in a sandboxed subprocess and returns only stdout (truncated at `maxOutputBytes`). Stdout over `indexThresholdBytes` is auto-indexed as `out:<language>:<epoch>`. |
| `pi_ctx_execute_file` | `path`, `language`, `code` | Passes a project file's contents to the script via the `PI_CTX_FILE` environment variable, so the file never enters the prompt. Same stdout handling as `pi_ctx_execute`. |
| `pi_ctx_batch_execute` | `commands` (strings or `{ label?, command }`), optional `queries`, `concurrency` | Runs labelled shell commands concurrently (each subject to the same routing rules), indexes every non-empty output, truncates visible output, and answers `queries` in the same call. |
| `pi_ctx_index` | `content`, optional `source` | Chunks markdown or plain text and indexes it into the FTS5 store under `source` (default `index:<epoch>`). |
| `pi_ctx_search` | `queries` (string or array), optional `source`, `sort` (`relevance`\|`timeline`), `session` (`current` or an id), `mode` (`and`\|`or`) | Unified search over indexed content and captured session events; hits are one per line, events labelled with session and date. |
| `pi_ctx_fetch_and_index` | `url` or `requests` (`{ url, source? }[]`), optional `source`, `ttl`, `concurrency` | Fetches pages, converts HTML to markdown (hand-written, zero deps), caches by URL for `ttl` hours (default `fetchTtlHours`), indexes the full text and returns a short preview per source. |
| `pi_ctx_stats` | none | Reports chunks, bytes, sources, events, sessions and the data directory. |
| `pi_ctx_doctor` | none | Read-only checks: `node:sqlite` store ping, data directory writable, detected runtimes, and a leftover `mcpServers["open-context-mode"]` warning in `mcp.json`. Never modifies `mcp.json`. |
| `pi_ctx_purge` | `scope` (`source`\|`project`\|`all`), optional `target`, `confirm: true` | Destructive cleanup of stored content and events. `confirm: true` is required; `target` is required for `scope: "source"`. |

`pi_ctx_index` and `pi_ctx_purge` use `executionMode: "sequential"` so their store
mutations do not race sibling tool calls in the same turn.

`pi_ctx_fetch_and_index` URLs are caller-supplied; HTTP(S) is the intended scheme set,
and fetching is not SSRF-hardened.

## Compatibility and non-interference

- **No MCP needed.** Every tool is native to Pi; there is no MCP server, no `mcp.json`
  entry, and no extra protocol hop.
- **Leftover MCP entry is never removed.** If `~/.pi/agent/mcp.json` still has
  `mcpServers["open-context-mode"]` from an earlier setup, `pi_ctx_doctor` and
  `/pi-ctx-doctor` report it as a warning; the extension only reads `mcp.json` and
  never writes it. Remove the entry by hand (see [docs/install.md](docs/install.md)).
- **Coalesces with other extensions.** `tool_result` handlers chain as middleware in
  load order; this extension returns only a partial `{ content }` patch when it
  compacted something and returns `undefined` otherwise, so changes made by another
  extension survive. If another extension's patch already changed an oversized JSON
  result into non-JSON text, compaction leaves it untouched rather than re-parsing it.
  `before_agent_start` only sets its own `sections["pi-context-mode"]` key, preserving
  other extensions' sections.
- **Never replaces Pi's compaction.** `session_before_compact` is observe-only; the
  extension never returns a `compaction` or `{ cancel: true }`. The continuity snapshot
  is an additional non-display custom message delivered on the next turn.
- **Bounded, read-only diagnostics.** `pi_ctx_doctor` / `/pi-ctx-doctor` never create or
  modify files. Data stays in the configured data directory; per-project rows are keyed
  by the project directory in SQLite.

## Development

Tests run directly on Node 26 (TypeScript type stripping, no build step):

```sh
npm test            # node --import ./tests/support/host-stub.mjs --test tests/
node --test tests/  # also works: extension.test.ts imports the host stub itself
```

The `host-stub.mjs` preload resolves `typebox` and `@earendil-works/pi-coding-agent`
for tests only; production code takes both from the Pi host.

Live verification runs a real `pi` binary in a throwaway `--agent-dir` and copies the
user's `auth.json`/`models.json` read-only; it never modifies `~/.pi/agent`:

```sh
bash scripts/live-check.sh
```

It checks (a) denied `bash curl` redirect, (b) `pi_ctx_execute` returning `42`, (c) a
large `bash` JSON result reaching the model compacted with a `pi_ctx_search` reference,
(d) a two-turn session recording a `compaction` event row in `store.db`, and (e)
coexistence with `tests/live/coexist-extension.ts` (its `[coexist]` tool-result suffix
and `other-ext` prompt section both survive). It prints PASS/FAIL per check and exits
non-zero on any failure. Model calls require provider auth; use `--provider`/`--model`
to override the copied settings defaults or `--reuse-auth[=DIR]` to select the source
agent dir.

## License

MIT
