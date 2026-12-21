# Pi Context Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `pi-context-mode` from scratch at `/Volumes/HIKSEMI/GitHub/pi-context-mode`, a native Pi extension providing nine `pi_ctx_*` tools, `/pi-ctx-doctor` and `/pi-ctx-stats`, plus native hooks that block context-flooding built-ins, compact oversized tool results and keep session continuity across compaction — with no MCP server.

**Architecture:** Pure TypeScript logic lives in `src/` with no runtime dependencies beyond Node 26 built-ins (`node:sqlite`, `node:test`). A thin Pi-facing layer in `extensions/` imports typebox and `@earendil-works/pi-coding-agent` from the host and wires the logic to `pi.registerTool`, `pi.registerCommand` and the Pi event hooks via a fail-safe wrapper. Tests run directly on Node (`node --test`) against the pure modules and against a fake Pi API; live verification runs real `pi` in a temp `--agent-dir`.

**Tech Stack:** TypeScript (Node 26 type stripping, no build), Node `node:sqlite` + FTS5/`bm25()` (lazy import with degradation), `node:test`, Pi 1.10 extension API (`@earendil-works/pi-coding-agent`, `typebox` host-provided).

**Spec:** `/Volumes/HIKSEMI/GitHub/pi-context-mode/docs/superpowers/specs/2026-12-21-pi-context-mode-design.md`

## Global Constraints

- Tools are named `pi_ctx_*`; slash commands are `/pi-ctx-doctor` and `/pi-ctx-stats`. No `open_ctx_*` or `pi-ctx-*` tool names anywhere.
- Never import, copy or depend on `opencode-context-mode`.
- Zero runtime npm dependencies. Do not list `typebox` or `@earendil-works/*` in `dependencies`. No build step, no bundler.
- `node:sqlite` is imported lazily inside a guarded `try/catch`; without it the extension still loads and the store-backed tools return a clear error.
- Data lives under `~/.pi/agent/context-mode/` (override with `PI_CONTEXT_MODE_DIR`), scoped per project directory. `PI_CONTEXT_MODE_DISABLED=1` or config `enabled: false` makes the entry register nothing.
- Never write to `~/.pi/agent/settings.json` or `~/.pi/agent/mcp.json`. `pi_ctx_doctor` only reports a leftover `mcpServers["open-context-mode"]`.
- Never register a built-in tool name (`bash`, `read`, …). Hooks return `undefined` when they change nothing; prompt changes go through `systemPromptOptions.sections`; compaction hook returns no `compaction`.
- Every hook handler and every tool `execute` is wrapped in `failSafe`; an internal error degrades to "do nothing".
- The tests must only use temp dirs; no real Pi config is touched.

## Review Focus

1. Resumed/old sessions calling tools with missing optional args → runners apply defaults and never throw `TypeError` (test in Task 8).
2. Parallel tool calls indexing/writing at the same time → SQLite writes serialized / busy-timeout tolerant, no lost rows (test in Task 2 and Task 3).
3. `tool_result` with non-text blocks (images) or a result another extension already changed → compression touches only oversized JSON text blocks and returns `undefined` otherwise (test in Task 6, Task 9).
4. Malformed/hostile tool output (invalid JSON, binary, 5 MB single line) → passes through untouched, bounded work, never treated as JSON (test in Task 6; routing with quoted/heredoc bash never false-denies, Task 7).
5. Compaction in a brand-new session with no captured events, or with `ctx.sessionManager.getSessionId()` unavailable → snapshot builder returns `""` and nothing is injected (test in Task 3, Task 9).

---

### Task 1: Bootstrap + config + fail-safe

**Files:**
- Create: `package.json`, `.gitignore`, `tsconfig.json`, `LICENSE`, `README.md` (stub), `src/config.ts`, `src/failsafe.ts`, `tests/config.test.ts`, `tests/failsafe.test.ts`

**Interfaces:**
- Produces: `Config`, `DEFAULT_CONFIG`, `loadConfig(env?: NodeJS.ProcessEnv): Config`, `failSafe<T>(label: string, fn: () => Promise<T> | T, onError?: (label: string, err: unknown) => void): Promise<T | undefined>`

- [ ] Step 1: `git init` in `/Volumes/HIKSEMI/GitHub/pi-context-mode`; write `package.json` `{ "name": "pi-context-mode", "version": "0.1.0", "type": "module", "license": "MIT", "keywords": ["pi-package"], "pi": { "extensions": ["./extensions/index.ts"] }, "scripts": { "test": "node --test tests/" } }`. `.gitignore`: `node_modules`, `.DS_Store`, `*.db*`. `tsconfig.json` with `strict: true`, `module: nodenext`, `allowImportingTsExtensions: true`, `noEmit: true`, `types: ["node"]`.

- [ ] Step 2: Write `tests/config.test.ts` (failing): default `dataDir` is `join(agentDir, "context-mode")` with `agentDir = env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent")`; `PI_CONTEXT_MODE_DIR` overrides `dataDir`; `PI_CONTEXT_MODE_DISABLED=1` sets `enabled: false`; defaults `compressThresholdBytes: 8192`, `indexThresholdBytes: 5120`, `maxOutputBytes: 30000`, `fetchTtlHours: 24`, `sandboxTimeoutMs: 30000`; `routing` defaults all true; `loadConfig` on a missing config file returns defaults without creating anything; a malformed JSON config file returns defaults. Write `tests/failsafe.test.ts`: `failSafe("x", () => 1)` returns `1`; `failSafe("x", () => { throw new Error("boom") })` returns `undefined` and calls `onError("x", err)`; an async rejection likewise resolves to `undefined` and never rejects.

- [ ] Step 3: Run `node --test tests/config.test.ts tests/failsafe.test.ts` → fails (modules missing).

- [ ] Step 4: Implement `src/config.ts`:
```ts
export interface Config {
  enabled: boolean;
  dataDir: string;
  routing: { curl: boolean; wget: boolean; largeRead: boolean; shellFetch: boolean };
  compressThresholdBytes: number;
  indexThresholdBytes: number;
  maxOutputBytes: number;
  fetchTtlHours: number;
  sandboxTimeoutMs: number;
}
export const DEFAULT_CONFIG: Omit<Config, "dataDir">;
export function loadConfig(env?: NodeJS.ProcessEnv): Config;
```
Reads `join(dataDir, "config.json")` if it exists (shallow merge over defaults per top-level key, `routing` merged key-by-key), never writes. Implement `src/failsafe.ts` per the interface; `onError` default writes to stderr only when `env.PI_CONTEXT_MODE_DEBUG === "1"`.

- [ ] Step 5: Run tests → PASS. Commit `chore: bootstrap pi-context-mode with config and fail-safe`.

---

### Task 2: SQLite layer, chunker, content store

**Files:**
- Create: `src/db.ts`, `src/chunk.ts`, `src/store.ts`, `tests/chunk.test.ts`, `tests/store.test.ts`

**Interfaces:**
- `openDb(path: string): Promise<Db | null>` — lazy dynamic import of `node:sqlite`; `DatabaseSync(path)`, `PRAGMA journal_mode=WAL`, `PRAGMA busy_timeout=3000`; runs the schema migration; returns `null` if `node:sqlite` is unavailable. `Db` exposes `exec`, `prepare` (returns `{ run(...p): { changes: number }; all(...p): unknown[]; get(...p): unknown }`), `ping(): boolean` (`SELECT 1` inside try/catch), `close()`.
- `chunkText(text: string, maxChars?: number): { index: number; text: string }[]` — default `maxChars = 2000`. Splits on markdown heading lines (`/^#{1,6} /m`), never splits inside fenced code blocks (```` ``` ```` or `~~~`), further splits a section over `maxChars` on blank lines, a single overlong paragraph stays whole. Empty/whitespace input → `[]`.
- `class ContentStore { constructor(db: Db, projectDir: string); index(source: string, content: string): { source: string; chunks: number; bytes: number }; searchContent(queries: string[], opts?: { source?: string; mode?: "and" | "or"; limit?: number }): SearchHit[]; stats(): StoreStats; purge(scope: "source" | "project" | "all", target?: string): { deleted: number } }`
- `SearchHit = { kind: "content" | "event"; source: string; snippet: string; rank: number; chunkIndex?: number; sessionId?: string; ts?: number }` (declared in `src/types.ts`, created here).

- [ ] Step 1: Write `tests/chunk.test.ts`: markdown with two `##` sections → two chunks; a fenced code block containing `# comment` headings and a `##`-looking line stays in one chunk; a 5000-char paragraph without blank lines yields one chunk; empty string yields `[]`.
- [ ] Step 2: Write `tests/store.test.ts` using a temp DB (`mkdtemp`): `openDb` returns non-null and the `chunks`/`content_fts` tables exist; `index("notes", md)` then `searchContent(["needle"])` returns a hit with `source: "notes"` and snippet containing `needle`; `source` filter restricts; `mode: "or"` matches either query; `purge("source", "notes")` reports deleted > 0 and a following search returns `[]`; `purge("project")` removes this project's rows only, leaving rows of another project; 20 concurrent `index` calls (`Promise.all`) lose zero chunks; `stats().chunks` equals indexed chunk count.
- [ ] Step 3: Run tests → fail.
- [ ] Step 4: Implement `src/db.ts`, `src/chunk.ts`, `src/store.ts`. Schema: `projects(id INTEGER PRIMARY KEY, dir TEXT UNIQUE)`; `content(id INTEGER PRIMARY KEY, project_id INTEGER, source TEXT, chunk_index INTEGER, text TEXT, bytes INTEGER, created_at INTEGER)`; `content_fts` external-content FTS5 (`text`, `tokenize='porter unicode61'`) with insert/delete triggers; `events` table created here too so Task 3 only adds code: `events(id INTEGER PRIMARY KEY, project_id INTEGER, session_id TEXT, kind TEXT, text TEXT, source TEXT, tool TEXT, ok INTEGER, ts INTEGER)` plus `events_fts` (external content, same tokenizer) and triggers. Search uses `bm25(content_fts)` ascending as `rank`; snippet built by slicing around the first matched term (no `snippet()` reliance for CJK); `LIKE` fallback when the FTS query has no alphanumeric token. Every DB write runs inside `db.exec("BEGIN IMMEDIATE")`/`COMMIT` with rollback on error. `source` label is stored as `projectDirRelativeSource` (`source` string as given, scoped by `project_id`).
- [ ] Step 5: Run tests → PASS. Commit `feat: chunker, sqlite schema and content store`.

---

### Task 3: Session log, unified search, compaction snapshot

**Files:**
- Create: `src/session.ts`, `src/search.ts`, `tests/session.test.ts`

**Interfaces:**
- `type SessionEventKind = "prompt" | "error" | "file_edit" | "command" | "compaction"`
- `class SessionLog { constructor(db: Db, projectDir: string); record(sessionId: string, kind: SessionEventKind, text: string, meta?: { source?: string; tool?: string; ok?: boolean }): void; snapshot(sessionId: string, limit?: { files?: number; errors?: number }): string; searchEvents(queries: string[], opts?: { session?: string; limit?: number }): SearchHit[]; timeline(opts?: { session?: string; limit?: number }): SearchHit[]; sessionCount(): number }`
- `searchAll(content: ContentStore, sessions: SessionLog, queries: string[], opts?: { source?: string; sort?: "relevance" | "timeline"; session?: string; limit?: number }): SearchHit[]` — merges both sources, sorts by `rank` ascending or `ts` descending, dedupes, labels event hits with `sessionId` and `ts`.
- `snapshot(sessionId)` returns `""` when no events exist for the session; otherwise `"## What was in flight\n- Last prompt: <first 200 chars>\n- Files touched: a, b\n- Recent errors: x, y"` (omit empty lines). Defaults `limit.files = 10`, `limit.errors = 5`.

- [ ] Step 1: Write `tests/session.test.ts`: record `file_edit`/`error`/`prompt` → snapshot contains the latest prompt first and lists both files; unknown session → `snapshot` is `""`; `searchEvents(["timeout"], { session: "s1" })` returns only `s1` events; with no `session` option returns events from `s1` and `s2`; `timeline` is newest-first; `searchAll` returns content hops and event hits together; 20 concurrent `record` calls all land.
- [ ] Step 2: Run → fail.
- [ ] Step 3: Implement. Events FTS insert/delete via triggers (already in Task 2 schema). Snapshot picks the last `prompt`, distinct `file_edit` texts (last 10), `error` texts (last 5).
- [ ] Step 4: Run → PASS. Commit `feat: session event log, unified search and compaction snapshot`.

---

### Task 4: Sandboxed code execution

**Files:**
- Create: `src/sandbox.ts`, `tests/sandbox.test.ts`

**Interfaces:**
- `type Language = "javascript" | "typescript" | "shell" | "python" | "ruby" | "php" | "perl" | "r" | "go" | "rust" | "csharp"`; `SUPPORTED_LANGUAGES: readonly Language[]`
- `detectRuntimes(env?: NodeJS.ProcessEnv): Record<Language, string | null>` — probe with `spawnSync(cmd, ["--version"])` in a fixed order (no shell).
- `runCode(opts: { language: Language; code: string; fileContent?: string; cwd: string; timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv }): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }>`

- [ ] Step 1: Write `tests/sandbox.test.ts`: javascript `console.log("hola")` → stdout `"hola\n"`, exit 0; shell `echo hi` → `"hi\n"`; python if `python3` detected else skipped; `process.env.SECRET_TOKEN` inside JS is `undefined` (env scrubbed of keys matching `/(KEY|TOKEN|SECRET|PASSWORD)/i`); script writing to a file passed in `fileContent` sees its contents; a `while(true){}` script with `timeoutMs: 500` resolves `timedOut: true` within 3 s and the process is dead; temp script dir is removed after success and after timeout; unknown language throws `Error` mentioning `SUPPORTED_LANGUAGES`; nothing is written inside `cwd` (temp dir is under `os.tmpdir()`).
- [ ] Step 2: Run → fail.
- [ ] Step 3: Implement: `mkdtemp(join(tmpdir(), "pi-ctx-"))`, write `script.<ext>`, for `javascript` run `node`, `typescript` run `node` (Node strips types), `shell` run `bash`, others mapped to `python3|ruby|php|perl|Rscript`, compiled (`go run`, `rustc` then run binary, `dotnet` not required — if missing report not installed). `fileContent` passed in `PI_CTX_FILE` env var; spawn with `{ detached: true }`, kill process group on timeout/abort, `rm -rf` temp dir in `finally`. Runtimes absent → throw `Error("runtime for <lang> not installed; available: ...")`.
- [ ] Step 4: Run → PASS. Commit `feat: sandboxed code execution with runtime detection`.

---

### Task 5: Web fetch + HTML→markdown + disk cache

**Files:**
- Create: `src/fetch.ts`, `tests/fetch.test.ts`

**Interfaces:**
- `htmlToMarkdown(html: string): string` — strips `script/style/noscript/svg/nav/header/footer/aside`, converts `h1`–`h6` → `#` lines, `p` → blank line separated, `li` → `- `, `a` → `[text](href)`, `strong/em` → `**`/`*`, `pre/code` → fenced/backticked, `img` → `![alt](src)`, `br/hr`, decodes common entities (`&amp; &lt; &gt; &quot; &#39; &nbsp;` + numeric), collapses 3+ blank lines. No regex-only DOM dependency: tokenize tags with a small state machine.
- `fetchAndExtract(url: string, opts: { cacheDir: string; ttlHours: number; fetchImpl?: typeof fetch }): Promise<{ url: string; title: string | null; markdown: string; cached: boolean; bytes: number }>`
- Cache file: `join(cacheDir, sha256(url) + ".json")` storing `{ url, fetchedAt, markdown, title }`; reused when `Date.now() - fetchedAt < ttlHours*3600_000`.

- [ ] Step 1: Write `tests/fetch.test.ts` with a fake `fetchImpl` returning fixed HTML: `"<html><head><title>Doc</title><script>x</script></head><body><h1>Title</h1><p>Hello <a href=\"/x\">link</a></p><pre><code>const a = 1;</code></pre></body></html>"` → markdown contains `# Title`, `[link](/x)`, fenced code, no `x` script body, title `"Doc"`; second call with same URL and `cached` fetchImpl throwing → returns cached markdown with `cached: true`; `ttlHours: 0` forces a refetch; JSON response (`application/json`) is pretty-printed and passes through; HTTP 404 rejects with message containing the status; `htmlToMarkdown` on `"plain text"` returns the text.
- [ ] Step 2: Run → fail.
- [ ] Step 3: Implement. `fetchImpl ?? fetch` with `AbortSignal.timeout(20000)`, `User-Agent: pi-context-mode`. Write cache atomically (tmp + rename), swallow cache write errors.
- [ ] Step 4: Run → PASS. Commit `feat: fetch with html-to-markdown and ttl cache`.

---

### Task 6: Tool-result compression

**Files:**
- Create: `src/compress.ts`, `tests/compress.test.ts`

**Interfaces:**
- `compactText(raw: string, opts: { thresholdBytes: number; store: ContentStore | null; source: string }): { text: string; compacted: boolean; originalBytes: number; compactedBytes: number }`
- `compactToolResultContent(content: Array<{ type: string; text?: string }>, opts: { thresholdBytes: number; store: ContentStore | null; source: string }): { content: Array<{ type: string; text?: string }>; compacted: boolean }` — only inspects blocks with `type === "text"`; non-text blocks are returned untouched in place; a block is compacted only when it parses as JSON (`JSON.parse` succeeds) and its byte length exceeds the threshold.
- Compacted form: if the value is an array — a header `JSON array (N items) — stored as <source>` plus the first 3 items pretty-printed, truncated so the output is ≤ `min(2048, 25% of original)` bytes, and a final line `Retrieve all: pi_ctx_search(queries: [...], source: "<source>")`; if a plain object — header `JSON object (K keys)` plus each key with a truncated inline value (≤ 120 chars) and the same retrieve line. Raw text is indexed into the store under `source` before returning; if the store is `null` or indexing throws, return the original `raw` unchanged (`compacted: false`).

- [ ] Step 1: Write `tests/compress.test.ts` with a temp store: 50 KB array of objects → `compacted: true`, output < 3000 bytes, contains `"50 items"` and `pi_ctx_search`; `searchContent([a unique string from item 42], { source })` finds the raw item (round-trip); 1 KB JSON below threshold untouched; invalid JSON untouched; `"plain text"` untouched; a 5 MB single-line string returns untouched and completes < 100 ms; content array `[{type:"image",data:"..."},{type:"text",text:bigJson}]` keeps the image block identical; store `null` → unchanged.
- [ ] Step 2: Run → fail.
- [ ] Step 3: Implement per interface.
- [ ] Step 4: Run → PASS. Commit `feat: lossless-by-reference tool result compression`.

---

### Task 7: Routing rules, prompt block, doctor

**Files:**
- Create: `src/routing.ts`, `src/prompt.ts`, `src/doctor.ts`, `tests/routing.test.ts`, `tests/prompt.test.ts`, `tests/doctor.test.ts`

**Interfaces:**
- `evaluateToolCall(input: { toolName: string; input: Record<string, unknown>; cwd?: string }, cfg: Config["routing"]): { action: "allow" } | { action: "deny"; reason: string }`
- `routingText(): string` — under 1200 bytes; tables for: route-denied (`curl`/`wget` → `pi_ctx_fetch_and_index`; `fetch(`/`requests.get(` in shell → `pi_ctx_execute`), flooding (`bash` dumps → `pi_ctx_batch_execute`; large `read`/`grep` → `pi_ctx_execute_file` / `pi_ctx_execute`), tool selection order (memory → gather → follow-up → processing → web → index).
- `runDoctor(ctx: { config: Config; db: { ping(): boolean } | null; runtimes: Record<string, string | null>; mcpConfigPath: string; dataDirWritable: boolean }): Check[]`; `formatChecks(checks: Check[]): string`; `Check = { name: string; status: "pass" | "warn" | "fail"; message: string }`.

- [ ] Step 1: Write `tests/routing.test.ts`: `bash` `curl https://x` → deny, reason contains `pi_ctx_fetch_and_index`; `curl -o out.html https://x` → allow; `curl https://x > f` → allow; `wget https://x` → deny; commands are split on `&&`, `;`, `|` and each segment checked (e.g. `echo ok && curl https://x` → deny); quoted text `echo "curl https://x"` → allow; a heredoc containing `curl` (`cat <<'EOF'\ncurl x\nEOF`) → allow; `bash` `node -e "fetch('http://x')"` and `python3 -c "requests.get('http://x')"` → deny, reason contains `pi_ctx_execute`; `read` with a path of a 2 MB temp file and no `limit` → deny, reason contains `pi_ctx_execute_file`; same file with `limit: 100` → allow; small file → allow; `pi_ctx_*` and `edit`/`write` tools → always allow; `curl` rule disabled in cfg → allow.
- [ ] Step 2: `tests/prompt.test.ts`: text includes all nine tool names, is ≤ 1200 UTF-8 bytes, and mentions both denied-tool alternatives. `tests/doctor.test.ts`: missing DB → a `fail` check evaluating Node/sqlite with message mentioning `node:sqlite`; writable dir + runtimes → `pass` checks; `mcpConfigPath` temp file containing `{"mcpServers":{"open-context-mode":{}}}` → `warn` mentioning `mcp.json`, and the file is byte-identical afterwards; no such key → no warn.
- [ ] Step 3: Run → fail.
- [ ] Step 4: Implement. Routing tokenizer: split on unquoted `&&`, `||`, `;`, `|`, `\n`; parse words respecting single/double quotes and backslash escapes; detect heredoc `<<` and skip its body; check first word in `{curl,wget}` (flags `-o`, `-O`, `--output`, `--output-document` or any unquoted `>` redirect → allow); inline code rule checks the last word is `node`/`python`/`python3` with `-e`/`-c` and the code contains `fetch(` or `requests.`; `largeRead` applies only to tool `read`, checks `statSync` size > 1_000_000 and `limit`/`offset` absent. Deny reason: `<what> floods the context: <redirect tool call example>`. Never throw: wrap in try/catch returning allow.
- [ ] Step 5: Run → PASS. Commit `feat: routing rules, prompt block and doctor checks`.

---

### Task 8: Tool runners

**Files:**
- Create: `src/types.ts`, `src/tools/execute.ts`, `src/tools/batch.ts`, `src/tools/index.ts` (the `pi_ctx_index` + `pi_ctx_search` + `pi_ctx_fetch_and_index` runners), `src/tools/admin.ts` (`stats`, `doctor`, `purge`), `tests/tools.test.ts`

**Interfaces:**
- `ToolEnv = { config: Config; projectDir: string; sessionId: string; store: ContentStore | null; sessions: SessionLog | null; runtimes?: Record<string, string | null> }`; every runner returns `Promise<{ text: string; isError?: boolean }>` and never throws (internal errors become `{ text: "pi_ctx_*: <message>", isError: true }`).
- `runExecute(args: { language?: string; code?: string; timeout_ms?: number }, env: ToolEnv)`, `runExecuteFile(args: { path: string; language?: string; code?: string }, env)`, `runBatch(args: { commands: Array<string | { label?: string; command: string }>; queries?: string[]; concurrency?: number }, env)`, `runIndex(args: { content: string; source?: string }, env)`, `runSearch(args: { queries: string | string[]; source?: string; sort?: "relevance" | "timeline"; session?: "current" | string; mode?: "and" | "or" }, env)`, `runFetch(args: { url?: string; requests?: Array<{ url: string; source?: string }>; source?: string; ttl?: number; concurrency?: number }, env)`, `runStats(env)`, `runDoctor(env)`, `runPurge(args: { scope: "source" | "project" | "all"; target?: string; confirm?: boolean }, env)`.
- Constants: `TOOL_NAMES = ["pi_ctx_execute","pi_ctx_execute_file","pi_ctx_batch_execute","pi_ctx_index","pi_ctx_search","pi_ctx_fetch_and_index","pi_ctx_stats","pi_ctx_doctor","pi_ctx_purge"] as const`; `TOOL_DESCRIPTIONS: Record<ToolName, string>`; `TOOL_SNIPPETS`/`TOOL_GUIDELINES` in `src/tools/meta.ts`.

- [ ] Step 1: Write `tests/tools.test.ts` (temp DB/dir): `runExecute({language:"javascript", code:"console.log(1+1)"}, env)` → text contains `2`; missing `code` → `isError: true` and mentions `code`; `runExecute` output > `indexThresholdBytes` (set 50 in test) is auto-indexed (subsequent `runSearch` finds a unique token) and text notes the source; `runExecuteFile` passes the file content to the script via env `PI_CTX_FILE` without printing the file to the result; `runBatch` with 2 commands and a query returns the matching output in the same call, and a denied command inside batch returns `isError: true` mentioning the redirect; `runIndex` then `runSearch` with `queries` as a single string and as an array both work; `runSearch` missing args → error result not throw; `runFetch` with injected `globalThis.fetch` stub (restore in `finally`) previews and indexes; `runStats` reports chunks and sessions; `runPurge` without `confirm: true` → error, with `confirm: true, scope: "source", target` → deletes; `runPurge` with `scope: "all"` and no confirm → error; store `null` → `runSearch` returns `isError: true` mentioning `node:sqlite`; `runDoctor` returns text with one check per line; calling any runner with `{}` (all optional args missing) returns an error result or default behavior, never throws.
- [ ] Step 2: Run → fail.
- [ ] Step 3: Implement runners. `runExecute`: validate language against `SUPPORTED_LANGUAGES`; truncate stdout to `maxOutputBytes` with explicit `\n…[truncated N bytes]` marker; `runExecuteFile`: read `args.path` resolved against `env.projectDir` (error if outside project or missing); auto-index outputs > `indexThresholdBytes` with source `out:<label>:<epoch>` and append `Full output indexed as source "<src>"`; `runBatch` uses a small worker pool (`concurrency` clamped 1–8) calling the same routing check (`evaluateToolCall` on `bash` with the command) before running via `runCode({language:"shell"})`, index each output, then run `runSearch` for queries; `runFetch` uses `fetchAndExtract` with cache dir `join(config.dataDir, "cache")`, limit preview 1200 chars per source, index full markdown; `runSearch` uses `searchAll` merging content and events (`session: "current"` → `env.sessionId`), default limit 10, output labelled `[content|event] source (session, date) — snippet`; `runPurge` delegates to `store.purge`.
- [ ] Step 4: Run → PASS. Commit `feat: pi_ctx tool runners`.

---

### Task 9: Pi extension wiring

**Files:**
- Create: `extensions/index.ts`, `extensions/schemas.ts`, `extensions/hooks.ts`, `tests/extension.test.ts`, `tests/support/fake-pi.ts`

**Interfaces:**
- `extensions/schemas.ts` uses host `typebox` `Type` only (enum fields as `Type.Union([Type.Literal(...)])`) to build `TOOL_SCHEMAS: Record<ToolName, TSchema>` matching the runner args (all fields optional except where the reference requires; `queries` accepts string or string[] via `Type.Union`).
- `extensions/hooks.ts`: `registerHooks(pi: ExtensionAPI, env: ToolEnv, piConfig: PiRuntime): void` — registers the table below, each handler inside `failSafe`.
- `extensions/index.ts` default export `export default function piContextMode(pi: ExtensionAPI): void` — loads config; if `!config.enabled` returns immediately without registering anything; opens DB lazily on `session_start` (via `openDb(join(dataDir, "store.db"))`), builds `ContentStore`/`SessionLog`; registers 9 tools + 2 commands + hooks.

Pi wiring contract:
| Event | Behavior |
|---|---|
| `tool_call` | `evaluateToolCall` → deny → `{ block: true, reason }`; otherwise `undefined`. |
| `tool_result` | If `event.toolName` starts with `pi_ctx_`, record the event facts only and return `undefined`. Otherwise record facts (for `bash`/`read`/`write`/`edit`: `command`/`file_edit`/`error` kind when `isError`), then run `compactToolResultContent(event.content, ...)`; return `{ content }` only when compacted, else `undefined`. |
| `message_end` | On user message record `prompt` (text blocks only, first 500 chars). |
| `session_start` | Resolve sessionId from `ctx.sessionManager?.getSessionId?.()` fallback `"default"`; ensure DB open. |
| `before_agent_start` | Set `event.systemPromptOptions.sections["pi-context-mode"] = routingText()` once per run (track last run id / a boolean per session that resets on `session_start`? per run is fine: always set; Pi diffs sections). Return `undefined`. |
| `session_compact` | `const s = sessions.snapshot(sessionId); if (s) pi.sendMessage({ customType: "pi-context-mode", content: s, display: false, details: { source: "compaction-snapshot" } }, { deliverAs: "nextTurn" });` record `compaction` event. |
| `session_shutdown` | Close DB (guarded), flush nothing else. |

- [ ] Step 1: Write `tests/support/fake-pi.ts` — a `FakePi` implementing `on(event, handler)`, `registerTool(def)`, `registerCommand(name, opts)`, `sendMessage(msg, opts)` recording registrations; exposes `emit(event, payload, ctx)` awaiting the registered handlers.
- [ ] Step 2: Write `tests/extension.test.ts` (import only from `extensions/*` with a temp `PI_CONTEXT_MODE_DIR`, and **only** via a loader that stubs `typebox`? No: the fake tests import `extensions/hooks.ts` which must not import typebox; keep typebox imports in `extensions/schemas.ts` and `extensions/index.ts` only. For the entry test, run it through the real `pi` in Task 10 or add a tiny `tests/support/host-stub.mjs` using Node's `module.register` to map `typebox` → stub `{ Type: proxy }` and `@earendil-works/pi-coding-agent` → `{}` (the entry imports host types with `import type` only)). Assert: with `PI_CONTEXT_MODE_DISABLED=1` nothing is registered; enabled → 9 tools with the exact `pi_ctx_*` names and 2 commands `pi-ctx-doctor`, `pi-ctx-stats`; `tool_call` with `bash curl https://x` returns `{ block: true }` and reason includes `pi_ctx_fetch_and_index`; `tool_call` with `pi_ctx_execute` returns `undefined`; a `tool_result` handler that throws internally (inject a store whose `searchContent` throws) returns `undefined`, not a rejection; a big JSON `bash` result returns `{ content }` compacted; `before_agent_start` sets `systemPromptOptions.sections["pi-context-mode"]` and leaves other sections intact; `session_compact` in an empty session calls no `sendMessage`; after recording a prompt and an error, `session_compact` calls `sendMessage` with content containing both; the message's `customType` is `"pi-context-mode"`; a second extension's `tool_result` patch applied before ours survives when ours returns `undefined` (simulate by passing already-patched content).
- [ ] Step 3: Run → fail.
- [ ] Step 4: Implement `extensions/schemas.ts`, `extensions/hooks.ts`, `extensions/index.ts`. `pi.registerTool` definitions include `name`, `label`, `description`, `promptSnippet`, `promptGuidelines`, `parameters`, `execute` calling the runner (`failSafe` + map to `{ content: [{type:"text", text}], details: { ok: !isError } }`). Commands handler calls `runDoctor`/`runStats` and `ctx.ui.notify(text, "info")`. Commands registered as `"pi-ctx-doctor"` and `"pi-ctx-stats"`. Tools and commands must never appear if disabled. `executionMode: "sequential"` on `pi_ctx_index`/`pi_ctx_purge` (mutating store).
- [ ] Step 5: Run → PASS. Commit `feat: Pi extension wiring — tools, commands and native hooks`.

---

### Task 10: Live Pi verification, README, cleanup

**Files:**
- Create: `scripts/live-check.sh`, `tests/live/coexist-extension.ts`, `README.md` (replace stub), `docs/install.md`

- [ ] Step 1: Write `scripts/live-check.sh`: creates `TMP=$(mktemp -d)`, writes a minimal `settings.json` (`{"extensions":["/Volumes/HIKSEMI/GitHub/pi-context-mode/extensions/index.ts"]}`) and copies the user's `auth.json`/`models.json` if present (or takes `--reuse-auth`), exports `PI_CONTEXT_MODE_DIR="$TMP/data"`, then runs `pi --agent-dir "$TMP" -p "<prompt>"` for each check. Fixtures are checked by output text assertions (grep), not exact model wording: (a) prompt asking to run `bash curl https://example.com` must produce a tool result containing `pi_ctx_fetch_and_index`; (b) prompt "run the code `console.log(6*7)` using the pi_ctx tool" produces `42`; (c) prompt that makes a large `bash` JSON output shows compacted text with `pi_ctx_search`; (d) after a two-turn session (`-p "first"` then `--continue -p "/compact"`), a `compaction` event row exists in the data dir (checked with a `node` sqlite query). Print PASS/FAIL per check.
- [ ] Step 2: Write `tests/live/coexist-extension.ts`: a dummy Pi extension that patches every `tool_result` text with a suffix `[coexist]` and adds section `other-ext`. Live check loads both extensions and confirms both changes appear in the transcript / model-visible result.
- [ ] Step 3: Run `bash scripts/live-check.sh` → all PASS. Fix wiring issues found (expected: session id plumbing, `sendMessage` timing). Re-run.
- [ ] Step 4: Write `README.md` (what it is, install via `pi install git:github.com/<owner>/pi-context-mode` or adding `extensions/index.ts` to `settings.json` `extensions`, data location, env vars, commands, tools table, compatibility notes — no MCP needed, MCP entry never auto-removed) and `docs/install.md` (verify `~/.pi/agent/mcp.json` has no `open-context-mode`; install; run `/pi-ctx_doctor`; uninstall steps). Do **not** run `pi install` against the real `~/.pi/agent` — leave the command to the user.
- [ ] Step 5: Final verification: `node --test tests/` all pass; `git status` clean except intended files; commit `docs: live verification, README and install guide`.

---

## Execution notes

- Run commands from `/Volumes/HIKSEMI/GitHub/pi-context-mode`. Node is Homebrew `node` (v26); `node --test` handles `.ts` via type stripping — use explicit `.ts` extensions in relative imports and `import type` for type-only imports.
- Test-only host stubbing lives in `tests/support/host-stub.mjs`, passed with `node --import ./tests/support/host-stub.mjs --test tests/extension.test.ts`; the `npm test` script sets it for the whole `tests/` run.
- If `node:sqlite` behaves differently than expected on this Node, follow Task 2's guarded-import contract: unit tests that need a DB skip (not fail) with a printed reason, and the live check in Task 10 exercises the real path.
