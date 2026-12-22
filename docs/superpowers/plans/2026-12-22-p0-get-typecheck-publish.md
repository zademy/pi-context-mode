# P0: pi_ctx_get + typecheck + npm publish guard — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (inline) to implement task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Close the compact→retrieve loop with a `pi_ctx_get` tool, add `tsc --noEmit` typecheck to CI, and make the release workflow fail loudly instead of silently skipping npm publish.

**Architecture:** New read path `ContentStore.read` + `runGet` runner registered as the tenth `pi_ctx_*` tool; compaction `retrieveLine` points at it. Tooling: typescript devDep + typecheck script + CI step; release guard + provenance.

**Tech Stack:** Node 22.19+ (type stripping), node:sqlite/FTS5, node --test, typebox (host), TypeScript (dev only), GitHub Actions.

**Spec:** docs/superpowers/specs/2026-12-22-p0-get-typecheck-publish-design.md

> **Amendment (2026-12-22):** Task 5 was reduced to removing npm publishing from `release.yml` (the maintainer publishes by hand): no token, no provenance, no registry check.

## Global Constraints

- Zero runtime npm deps; typescript is devDependency only. No MCP.
- Tools `pi_ctx_*`, never shadow built-ins; `pi_ctx_get` read-only → parallel executionMode.
- Every tool execute wrapped in failSafe; result `isError: value.isError===true`, `details:{ok:!isError}` (R16).
- config.json never auto-created (R4); hooks return undefined when unchanged.
- Tests: temp dirs only, strict TDD `node --test`, Node floor 22.19.0.
- Error strings prefixed `<tool>:`; missing store uses MISSING_STORE_MESSAGE.

## Review Focus

- `chunk_index` non-integer / negative / out-of-range → readable error, never a crash or wrong chunk.
- `source` absent/empty or unknown → readable error, never silent empty success.
- Full text larger than maxOutputBytes → truncated success with pagination guidance, never unbounded output.
- Missing node:sqlite (store null) → same clear error as siblings.
- retrieveLine change must not break compaction byte budgets or leave stale pi_ctx_search assertions in tests/live-check/README.

---

### Task 1: ContentStore.read

**Files:** Modify `src/store.ts`; Test `tests/store.test.ts`.
**Interfaces:** Produces `read(source: string, chunkIndex?: number): ReadResult`, `ReadChunk{chunkIndex,text}`, `ReadResult{source,chunks,totalChunks,bytes}`.

- [ ] Write failing tests: read returns all chunks ordered with totalChunks/bytes; read(chunkIndex) returns one chunk; unknown source → empty; out-of-range chunkIndex → empty chunks but correct totalChunks; read after append reflects new chunks.
- [ ] Run `npm test` → new tests FAIL (read not a function).
- [ ] Implement `read` + interfaces in src/store.ts (SELECT chunk_index,text WHERE project_id AND source [AND chunk_index=?] ORDER BY chunk_index; totalChunks via COUNT; bytes via Buffer.byteLength sum).
- [ ] Run `npm test` → PASS (full suite).
- [ ] Commit `feat(store): add ContentStore.read for full-content retrieval`.

### Task 2: retrieveLine → pi_ctx_get

**Files:** Modify `src/compress.ts`; Test `tests/compress.test.ts`; Modify `tests/extension.test.ts`, `scripts/live-check.sh`, `README.md`.
**Interfaces:** Consumes nothing new; changes retrieveLine output to `Retrieve all: pi_ctx_get({ source: "<quoted>" })`.

- [ ] Update compress tests: RETRIEVE_FOR_SOURCE + endsWith/includes assertions to expect `pi_ctx_get({ source: ... })`; run → FAIL (still pi_ctx_search).
- [ ] Change retrieveLine in src/compress.ts; run → PASS.
- [ ] Update extension.test.ts compacted-result assertion, live-check.sh compacted-json assert + comment, README compaction/live-check lines to pi_ctx_get.
- [ ] Run `npm test` → PASS.
- [ ] Commit `feat(compress): point retrieval line at pi_ctx_get`.

### Task 3: runGet runner + registration + docs

**Files:** Create `src/tools/get.ts`; Modify `src/tools/meta.ts`, `extensions/schemas.ts`, `extensions/index.ts`; Test `tests/tools.test.ts`, `tests/extension.test.ts`; Modify `README.md`, `docs/install.md`.
**Interfaces:** Consumes `ContentStore.read` (Task 1), `truncateOutput`/`toolError`/`MISSING_STORE_MESSAGE`/`errorMessage` from execute.ts. Produces `runGet(args: GetArgs, env): Promise<ToolResult>`, `GetArgs{source,chunk_index?}`; tool name `pi_ctx_get`.

- [ ] Write failing runner tests: full text returned; chunk_index selects one; missing source error; unknown source error; out-of-range chunk_index error names range; truncation adds pagination note; store-null error; empty-args never throws. Update TOOL_NAMES test to ten tools incl pi_ctx_get.
- [ ] Run → FAIL.
- [ ] Implement src/tools/get.ts; add meta entries, schema, RUNNERS entry (not sequential).
- [ ] Add extension registration test (tool present, execute returns content + details.ok). Run → PASS.
- [ ] Update README tools table/count + install docs; add `pi_ctx_get` row.
- [ ] Run `npm test` → PASS.
- [ ] Commit `feat(tools): add pi_ctx_get full-content retrieval tool`.

### Task 4: typecheck (devDep + script + CI)

**Files:** Modify `package.json`, `.github/workflows/tests.yml`, `CONTRIBUTING.adoc`; fix any type errors in src/extensions/tests.
**Interfaces:** script `typecheck: "tsc --noEmit"`; devDependencies.typescript.

- [ ] Add typescript devDependency + typecheck script; install devDeps.
- [ ] Run `npm run typecheck`; fix surfaced strict errors (minimal, no behavior change).
- [ ] Add CI step: install devDeps + `npm run typecheck` before tests.
- [ ] Run `npm test` + `npm run typecheck` → PASS.
- [ ] Commit `build: add tsc --noEmit typecheck and run it in CI`.

### Task 5: npm publish guard + provenance + docs

**Files:** Modify `.github/workflows/release.yml`, `docs/install.md`, `CONTRIBUTING.adoc`, `CHANGELOG.md`.

- [ ] release.yml npm step: empty NPM_TOKEN → fail with clear message; already-published → skip; else `npm publish --access public --provenance`; add `id-token: write`.
- [ ] Document `gh secret set NPM_TOKEN` (granular token, publish permission) in install/CONTRIBUTING.
- [ ] CHANGELOG [Unreleased]: pi_ctx_get, typecheck, publish guard.
- [ ] Run `npm test` → PASS.
- [ ] Commit `ci(release): fail on missing npm token, add provenance; docs`.

---

## Self-review

- Spec coverage: goals 1→Tasks 1-3, 2→Task 2, 3→Task 4, 4→Task 5. ✓
- Types consistent: ReadResult/ReadChunk/GetArgs/runGet names match across tasks. ✓
- Review Focus each pinned to a task's tests (Task 1 range/empty, Task 3 errors/truncation/store-null, Task 2 stale assertions). ✓
- Proportion: plan shorter than code; bodies only where tests don't determine them. ✓
