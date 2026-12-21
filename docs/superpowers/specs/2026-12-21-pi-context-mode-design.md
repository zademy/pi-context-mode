# Pi Context Mode — design

Date: 2026-12-21
Status: draft for approval

## Intent and why

Every tool result dumped into a model's context window costs reasoning
capacity for the rest of the session. `opencode-context-mode` solves this
for OpenCode as an in-process plugin. On Pi the same job is currently done
by an MCP server: tools travel over a separate protocol, the host cannot
see session events, and the plugin cannot intercept Pi's own built-in tools.

`pi-context-mode` is a **native Pi extension**. It gives the model the same
"think in code" tools, intercepts Pi's built-in tools before they flood the
context, compresses oversized tool results before they reach the model, and
keeps session continuity across compaction — all in-process, no MCP server.

It is written **from scratch for Pi** (approach B chosen by the user): it
does **not** import, copy or depend on `opencode-context-mode`. The original
is a reference for behaviour, not a source tree.

## Goals

- The nine sandboxing / knowledge-base tools work as native Pi tools
  (`pi.registerTool`), with no MCP server anywhere.
- Pi's built-in tools that would dump raw or unbounded data into context are
  blocked with a short redirect message pointing at the ctx equivalent.
- Oversized JSON / list tool results are compacted before the model sees
  them, reversibly, by reference into the store.
- Session events (prompts, errors, files edited, commands, decisions) are
  captured into SQLite and retrievable with BM25 search, including after a
  compaction.
- Zero interference with other Pi extensions and with Pi itself. Any failure
  in the extension degrades to "do nothing" and never breaks a turn.
- Runs on the Node that Pi itself runs on. No native compilation step.
- Tested against a real `pi` binary in an isolated config dir.

## Non-goals

- Reproducing OpenCode's 26 session-memory categories (no LLM extraction of
  decisions/tasks; kinds are only the facts hooks can observe), the dashboard /
  insight web server, or the 18-platform adapters.
- Rewriting or patching Pi's built-in tools. Built-ins are only blocked or
  observed, never overridden with an extension tool of the same name.
- Automatic editing of the user's `~/.pi/agent/mcp.json`. The doctor reports
  a leftover MCP entry; it does not delete it.
- Enforcing prose style / brevity on answers.
- Replacing Pi's own compaction summary. The extension adds to it.

## Constraints

- Pi 1.10 extension API (`@earendil-works/pi-coding-agent`), typebox is
  host-provided and must not be listed as an npm dependency.
- Node where `node:sqlite` loads unflagged (Pi 1.10 runs on system Node 26
  here): use `node:sqlite` for the store; FTS5 with `bm25()` ranking. No
  `better-sqlite3`. `node:sqlite` is imported lazily inside a guarded
  `try/catch`: on a Node without it the store-backed tools and capture
  degrade cleanly (doctor explains), the extension still loads.
- No other runtime npm dependencies. HTML→markdown is hand-written in
  `src/fetch.ts` (zero-dep policy keeps `pi -e <dir>` working without
  `node_modules`). typebox comes from the Pi host.
- Data lives under `~/.pi/agent/context-mode/` (override with
  `PI_CONTEXT_MODE_DIR`), never in `~/.pi/agent/settings.json` or
  `mcp.json`. Data is scoped by project directory.
- The extension must be loadable both via `pi -e <dir>` and as an installed
  package (`package.json` with a `pi` manifest).
- Other extensions may also listen on `tool_call`, `tool_result`,
  `before_agent_start`, `context`, `session_before_compact`. Handlers chain
  in load order; ours must preserve fields it does not own.

## Approaches considered

- **A — port `opencode-context-mode`** (strip MCP, keep its ~20k lines).
  Parity on day one, but drags in OpenCode-shaped abstractions, session
  transcript parsers and dead platform code. Rejected: the user asked for a
  clean Pi-native project.
- **B — write it from scratch for Pi.** ~3–4k lines. Chosen. Fewer moving
  parts, idiomatic Pi extension, no dependency on the fork's internals.
- **C — hybrid: copy the host-agnostic core, write the Pi adapter.**
  Fastest path to parity, but keeps the fork as a source of truth. Rejected.

## Design

### Package layout

```
pi-context-mode/
  package.json            pi manifest -> ./extensions/index.ts
  extensions/index.ts     entry: wires tools + hooks; default export (pi) => void
  src/config.ts           config file, env overrides, paths
  src/db.ts               node:sqlite open/migrate, FTS5 schema
  src/store.ts            index(content, source), search(queries), stats, purge
  src/chunk.ts            markdown-heading / code-block chunker
  src/sandbox.ts          language -> interpreter/compiler command, temp dir, env scrub
  src/fetch.ts            fetch + html->markdown + 24h disk cache
  src/compress.ts         lossless-ish JSON/list compaction with store reference
  src/routing.ts          deny rules for Pi built-ins -> redirect text
  src/session.ts          event capture + snapshot for compaction + timeline search
  src/prompt.ts           routing rules text injected into the system prompt
  src/tools/*.ts          one module per tool (schema + execute)
  src/doctor.ts           health checks
  tests/                  node --test, plus live tests against `pi` in a temp agent dir
```

TypeScript runs directly on Node 26 (type stripping); tests use `node --test`.
No bundler, no build step.

### The tools (nine, native)

Prefixed `pi_ctx_` for both the tools and the slash commands
(`/pi-ctx-doctor`, `/pi-ctx-stats`); `open_ctx_*` names are never used. `pi_ctx_execute`, `pi_ctx_execute_file`, `pi_ctx_batch_execute`,
`pi_ctx_index`, `pi_ctx_search`, `pi_ctx_fetch_and_index`,
`pi_ctx_stats`, `pi_ctx_doctor`, `pi_ctx_purge`.

- Every tool returns `{ content: [{type:"text", text}], details }`; large
  `details` stay out of the model text.
- Short `promptSnippet` + `promptGuidelines` per tool so Pi's prompt states
  when to use it (no need for a giant static prompt block).
- Each tool's `execute` wraps its body in a fail-safe that returns a readable
  error result instead of throwing, except argument errors.
- `pi_ctx_insight` (dashboard) is deferred; `pi_ctx_stats` prints text.

Tool semantics to reproduce (the builder reads the original only for exact
output shapes / edge cases, and decides details):

1. **`pi_ctx_execute(language, code, ...)`** — writes code to a temp dir,
   runs it in a subprocess (javascript/typescript via node, shell, python,
   ruby, php, perl, r, and compiled go/rust/csharp if toolchain present;
   unsupported runtime → clear error listing what is installed). Only stdout
   (truncated with an explicit marker) enters context. Output over a
   threshold is auto-indexed into the store and the text says so.
2. **`pi_ctx_execute_file(path, language, code)`** — same, with the file
   content passed to the script (via env/argv/stdin so big files never pass
   through the model).
3. **`pi_ctx_batch_execute(commands[], queries?, concurrency?)`** — runs
   labelled commands concurrently, indexes every output, runs `queries` and
   returns matching sections in the same call. Commands still pass routing
   checks.
4. **`pi_ctx_index(content, source)`** — chunk + store in FTS5.
5. **`pi_ctx_search(queries[], source?, sort?, mode?)`** — unified search:
   indexed content + captured session events. Batched queries in one call.
   `sort: "timeline"` for chronological recall.
6. **`pi_ctx_fetch_and_index(requests[] | url, source?, ttl?, concurrency?)`**
   — fetch, HTML→markdown, chunk, index, return small preview per source.
   Disk cache keyed by URL, 24h default TTL. Shared `fetch` helper.
7. **`pi_ctx_stats()`** — store size, chunks, sources, sessions.
8. **`pi_ctx_doctor()`** — checks: node:sqlite + FTS5 available, runtimes
   found, data dir writable, MCP `open-context-mode` still present in
   `~/.pi/agent/mcp.json` (warn), store integrity.
9. **`pi_ctx_purge(scope, ...)`** — destructive; requires `confirm: true`
   and exactly one scope (source / project / all).

### Pi hooks (the native part)

| Pi event | What we do |
|---|---|
| `tool_call` | Routing: match built-in `bash` commands (curl/wget without `-o`/`-O`, raw web fetch via shell, recursive `cat`/dump-style reads of huge trees) and `read` of oversized files → `{ block: true, reason: "<redirect>" }`. Pure, fast, string-based; never blocks when unsure or when the tool is our own `pi_ctx_*`. |
| `tool_result` | (a) JSON / list results over threshold → compacted, raw stored, reference id in result. (b) capture the event for session memory. Returns a **partial patch** (`{ content }`) only when it changed something; returns nothing otherwise so other extensions' changes survive. |
| `tool_execution_end` | Record command/error facts for session memory (not for all tools — only failures and file-mutating tools). |
| `before_agent_start` | Append our routing block via `systemPromptOptions.sections` (Pi diffs sections, so no prompt-cache busting and no clobbering of other extensions). Once per session per run. |
| `context` | Before each model call, if a stored result was elided by `compress`, keep references consistent; used only if needed. |
| `session_before_compact` | Observe only (record a marker). It does **not** return a `compaction`: doing so would replace Pi's own summarizer. |
| `session_compact` | Build the short "what was in flight" snapshot from session memory and deliver it to the model as its own small injected custom message (via `pi.sendMessage`, non-display, next request), beside Pi's summary. Record a compaction marker. |
| `message_end` / `turn_end` | Capture prompts and assistant/tool error facts (cheap, batched, async). |
| `session_shutdown` | Flush and close the DB. |

All handlers are wrapped in a fail-safe: on any internal error, log to a
debug file (only with `PI_CONTEXT_MODE_DEBUG=1`) and return `undefined`.

### Session continuity (native, much smaller than the original)

Pi already gives us structured events, so we do **not** parse transcripts.
We keep one SQLite DB per project (WAL, multi-writer safe) with an `events`
table: `session_id, kind, text, source, tool, ok, ts` and an FTS5 index over
`text`. Kinds are the facts hooks can observe: `prompt`, `error`,
`file_edit`, `command`, `compaction`. There is no model call and no
extraction of "decisions" or "tasks"; user-indexed content covers that.
Search via `pi_ctx_search` includes events from every session of the same
project, each labelled with its session and date (`session:"current"`
restricts to the running one; `sort:"timeline"` orders chronologically).
On compaction the snapshot is a handful of lines from the current session:
last user prompt, files touched, recent errors. Purge is explicit.

### Non-interference guarantees

1. No built-in tool override (we never register `bash`, `read`, …).
2. Hooks return `undefined` when they have nothing to say; partial patches
   only.
3. Prompt changes go through `sections` (diffed by Pi), never a forced
   system prompt.
4. Never write outside `~/.pi/agent/context-mode/`.
5. SQLite uses WAL and a busy timeout; a locked DB degrades to "tools still
   work, indexing skipped" rather than an error.
6. A kill switch: `PI_CONTEXT_MODE_DISABLED=1` or `{ "enabled": false }` in
   the extension's config makes the entry register nothing.
7. `failSafe` wrapper around every handler and every `execute`, with tests
   proving a thrown internal error leaves the original tool result intact.
8. The extension never edits `~/.pi/agent/settings.json` or `mcp.json`.
   Installation into the user's real Pi is a separate, explicit step done
   only with their go-ahead; all testing runs against temp `--agent-dir`s.

### Slash commands for humans

`pi.registerCommand` adds `/pi-ctx-doctor` (prints the same checks as the
`pi_ctx_doctor` tool) and `/pi-ctx-stats`. Purge stays model-facing with its
`confirm: true` guard; no slash command for it in v1.

### Configuration

`~/.pi/agent/context-mode/config.json` (created with defaults on first run):
`enabled`, `dataDir`, `routing` (on/off per rule), `compressThresholdBytes`,
`indexThresholdBytes`, `maxOutputBytes`, `fetchTtlHours`, `sandboxTimeoutMs`.
Env override `PI_CONTEXT_MODE_DIR` relocates everything (used by tests).

### Verification

- **Unit (`node --test`)**: chunker, FTS5 search ranking, JSON compaction
  round-trip (compacted text + store reference retrieves original), routing
  rules table, sandbox stdout capture/timeout, fetch cache TTL, fail-safe on
  injected errors, config defaults.
- **Live Pi**: a temp `--agent-dir` with the extension installed; `pi -p`
  runs that (a) call `pi_ctx_execute` and see only stdout, (b) attempt a
  denied `bash curl …` and get the redirect text, (c) produce a large JSON
  tool result and check the model received the compacted form, (d) compact
  a session and confirm the snapshot is present, (e) load alongside a dummy
  second extension that also patches `tool_result` and `before_agent_start`
  and confirm both changes survive.
- **Context measurement**: compare total model-visible tokens for a fixed
  task with and without the extension (same prompt, same tool outputs).
- **Regression guard**: after installation in the user's real Pi, `pi
  --version`, `/pi-ctx-doctor` and a normal session still work with the other
  extensions untouched.

## What the builder decides

- Exact file split within `src/` and internal interfaces.
- Chunker heuristics and search ranking weights (bm25 column weights,
  trigram fallback for typos).
- Which extra languages `pi_ctx_execute` supports beyond node/shell/python.
- Exact JSON compaction shapes (truncated arrays with counts, key-path
  summary) and the threshold defaults.
- Test fixture style and how the live tests stub the model/provider.
- Git init, license file, README structure.

## Open items for the user (resolved before approval)

- None blocking. The user chose approach B, removed TokenEconomizer and the
  MCP `open-context-mode` entry, and asked for live testing in this machine.

## Calls made during the builder check

- Compaction snapshot is a sidecar message after Pi's own summary; the
  extension never supplies a `compaction` return value.
- Session events are project-wide and searchable across sessions; the
  compaction snapshot uses only the current session.
- No LLM extraction of decisions/tasks; only what hooks observe.
- `/pi-ctx-doctor` and `/pi-ctx-stats` slash commands are included.
- Zero runtime npm dependencies; fetch HTML→markdown is hand-written.
- `node:sqlite` loaded lazily with graceful degradation.
- Nothing is written to the user's real Pi config by tests or install code.
- Tools are named `pi_ctx_*` (underscores); slash commands are named `/pi-ctx-*` (hyphens) (no `open_ctx_*` anywhere).
