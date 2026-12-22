# P0: full-content retrieval + typecheck + npm publish guard — Design

**Status:** approved (user said "Me parece bien" to the P0 design).
**Initiative:** Hindsight page `kp-168bcb448b9b4eadaa59f21d9fcbfb74`.

**Amendment (2026-12-22):** goal 4 (npm publish guard) was dropped. The
maintainer publishes to npm by hand, so the release workflow only creates the
GitHub release and references no npm token or provenance. Goal 3 (typecheck)
ships as described; the host API types come from `types/pi-coding-agent.d.ts`
instead of the host package as a devDependency.

## Intent and why

`pi-context-mode` compacts large JSON results into a short preview and promises
"Retrieve all", but the only retrieval tool is `pi_ctx_search`, which returns
~200-char snippets. The compact→retrieve loop is therefore broken: the model can
locate stored content but cannot read it back in full. This increment closes that
loop and adds two first-class quality signals (static typecheck in CI, and a
guard against silently-skipped npm publishes — the exact failure that left
`0.1.1` as `latest`).

## Goals

1. A tenth tool `pi_ctx_get({ source, chunk_index? })` returns the full stored
   text of a source, bounded by `maxOutputBytes`, with chunk-level pagination.
2. `retrieveLine` in compaction points at `pi_ctx_get` (an honest "retrieve all").
3. `tsc --noEmit` typecheck runs in CI (and locally via `npm run typecheck`).
4. Release workflow fails loudly if the released version is not on npm, instead
   of silently skipping; `--provenance` added. The `NPM_TOKEN` secret itself is
   added by the user.

## Non-goals / anti-goals

- No MCP, no runtime npm dependencies (typescript is a devDependency only).
- No change to routing, session memory, or the compaction preview shape.
- No auto-publish without the user's token; no weakening of the fail-safe.
- Not a security boundary change; SSRF stays documented out-of-scope.

## Constraints (settled rulings, honored)

- Tools named `pi_ctx_*`; never shadow a built-in; commands `/pi-ctx-doctor`,
  `/pi-ctx-stats` unchanged.
- Every hook/tool `execute` wrapped in `failSafe`; tool result is
  `isError: value.isError === true`, `details: { ok: !isError }` (R16).
- `config.json` never auto-created (R4); hooks return `undefined` when unchanged.
- Tests use temp dirs only; strict TDD with `node --test`; Node floor 22.19.0.
- `pi_ctx_get` is read-only → default parallel executionMode (not sequential).

## Approaches considered

- **New `pi_ctx_get` tool + `ContentStore.read`** (chosen): a dedicated read tool
  keeps search snippet-based and fast, and gives a clean pagination surface.
  Matches the existing one-runner-per-tool pattern.
- `full:true` flag on `pi_ctx_search`: overloads search semantics and mixes
  snippet/full modes; rejected for clarity.
- Reuse `pi_ctx_execute_file` to read the store: wrong abstraction (reads project
  files, not the store); rejected.

## Design

### `ContentStore.read` (src/store.ts)

```ts
export interface ReadChunk { chunkIndex: number; text: string }
export interface ReadResult { source: string; chunks: ReadChunk[]; totalChunks: number; bytes: number }
read(source: string, chunkIndex?: number): ReadResult
```

- Resolve project id; if absent or source has no rows → empty result
  (`chunks: []`, `totalChunks: 0`, `bytes: 0`).
- With `chunkIndex`: return only that chunk (or empty if out of range);
  `totalChunks` still reports the full count for pagination.
- Without: all chunks ordered by `chunk_index` ASC.
- `bytes` = sum of returned chunk text bytes. Read-only, no transaction needed.

### `runGet` (src/tools/get.ts)

```ts
export interface GetArgs { source: string; chunk_index?: number }
export async function runGet(args: GetArgs, env: ToolEnv): Promise<ToolResult>
```

- Missing store → `toolError("pi_ctx_get", MISSING_STORE_MESSAGE)`.
- `source` must be a non-empty string → else error.
- `chunk_index`, if present, must be an integer ≥ 0 → else error.
- No rows → readable error naming the source and suggesting `pi_ctx_search`.
- Out-of-range `chunk_index` → error naming valid range `0..totalChunks-1`.
- Build text: header `source "<s>" — chunk i of N` per returned chunk, joined;
  truncate via `truncateOutput(text, maxOutputBytes)`; when truncated append
  pagination guidance (`chunk_index` to page through). Success (not error) when
  truncated, mirroring `pi_ctx_execute`.

### Registration

`meta.ts` (TOOL_NAMES + description/snippet/guidelines), `schemas.ts`
(`source` required string, `chunk_index` optional number), `extensions/index.ts`
(RUNNERS entry; NOT in SEQUENTIAL_TOOLS). `compress.ts` `retrieveLine` →
`Retrieve all: pi_ctx_get({ source: "<quoted>" })`.

### Typecheck

`package.json`: add `devDependencies.typescript`, script `typecheck: "tsc --noEmit"`.
`.github/workflows/tests.yml`: `npm ci` (or install devDeps) + `npm run typecheck`
step before `npm test`. Fix any type errors surfaced (strict, noEmit).

### Publish guard

`.github/workflows/release.yml` npm step: if `NPM_TOKEN` empty → fail with a clear
message (was: silent skip). If version already on npm → skip (idempotent). Else
`npm publish --access public --provenance`. Add `id-token: write` permission for
provenance. Document `gh secret set NPM_TOKEN` in docs/install.md / CONTRIBUTING.

## What's left to the builder

Exact wording of headers/errors/guidance, and fixing whatever strict type errors
`tsc` surfaces. Everything else is pinned above.
