# P1 robustness block — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (inline) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make pi-context-mode safe under real daily use: `pi_ctx_get` pages any source, sandbox output and fetched bodies are memory-bounded, the store stops growing forever, the schema is indexed and migratable, and invalid config values fall back to defaults.

**Architecture:** Each concern stays in the module that owns it: validation table in `src/config.ts`, hard-split in `src/chunk.ts`, a bounded capture buffer in `src/sandbox.ts` surfaced by the tool runners, a streamed bounded reader in `src/fetch.ts`, a versioned migration ladder in `src/db.ts`, and a new `src/retention.ts` called from `PiRuntime.open()`.

**Tech Stack:** Node 22.19+ type stripping, `node:sqlite`/FTS5, `node --test`, Web Streams reader + `TextDecoder`.

**Spec:** docs/superpowers/specs/2026-12-22-p1-robustness-design.md

## Global Constraints

- Zero runtime npm dependencies; no MCP; no new tools.
- Every hook/tool `execute` stays inside `failSafe`; R16 `details: { ok: !isError }`; R4 `config.json` never created; hooks return `undefined` when unchanged.
- Tests use temp dirs only; strict TDD; every watched RED before GREEN; suite green after every task.
- Defaults: `maxCaptureBytes` 8388608, `maxFetchBytes` 5242880, `retentionDays` 30; prune throttle 6 h; chunk limit stays 2000 chars.

## Review Focus

- A chunk cut must never split a UTF-16 surrogate pair or drop bytes: `pieces.join("") === block` for any input.
- A multi-byte UTF-8 character at the capture cap: captured text stays well-formed and `droppedBytes` is exact.
- A streamed body that splits a multi-byte character across chunks decodes correctly; a body just under the limit passes unchanged.
- A database created by 0.2.x (user_version 1, rows present) upgrades in place; reopening never re-applies or fails.
- An invalid config value (0, negative, string, NaN, out of range, non-integer where required) yields that key's default while other keys keep their values; defaults validate.

---

### Task 1: Config validation and new keys

**Files:** Modify `src/config.ts`; Test `tests/config.test.ts`.
**Interfaces:** Produces `Config.maxCaptureBytes`, `Config.maxFetchBytes`, `Config.retentionDays`, exported `NUMERIC_LIMITS: Record<NumericKey, { min: number; max: number; integer: boolean }>`.

- [ ] Step 1: Failing tests in `tests/config.test.ts`:
  - "defaults match the plan" also asserts `maxCaptureBytes === 8388608`, `maxFetchBytes === 5242880`, `retentionDays === 30`.
  - "every default satisfies its own numeric limit": for each key of `NUMERIC_LIMITS`, `accepts(DEFAULT_CONFIG[key])` is true.
  - "out-of-range or non-numeric values fall back to that key's default": file with `{ maxOutputBytes: 0, compressThresholdBytes: -5, fetchTtlHours: "24", sandboxTimeoutMs: Number.NaN (write as JSON `null` → treated invalid), retentionDays: 5000, maxCaptureBytes: 1024, maxFetchBytes: 300.5, indexThresholdBytes: 4096 }` → defaults for all but `indexThresholdBytes === 4096`.
  - "integer keys reject fractions and valid fractional keys keep them": `{ maxOutputBytes: 30000.5, fetchTtlHours: 0.5, retentionDays: 1.5 }` → `maxOutputBytes === 30000`, `fetchTtlHours === 0.5`, `retentionDays === 1.5`.
- [ ] Step 2: Run `npm test` → new assertions FAIL.
- [ ] Step 3: Implement the limits table and `applyFileConfig` using it (per-key fallback; integer keys require `Number.isInteger`).
- [ ] Step 4: `npm test` + `npm run typecheck` → PASS.
- [ ] Step 5: Commit `feat(config): validate numeric keys and add capture, fetch and retention limits`.

### Task 2: Real pagination (hard-split oversized blocks)

**Files:** Modify `src/chunk.ts`; Test `tests/chunk.test.ts`, `tests/tools.test.ts`, `tests/compress.test.ts`.
**Interfaces:** Produces exported `hardSplit(text: string, maxChars: number): string[]`; `chunkText` output changes only for blocks longer than the limit.

- [ ] Step 1: Rewrite the two tests that pin the old behavior ("a 5000-character paragraph … stays one chunk", "a single overlong paragraph … stays whole") to the new one (3 chunks of 2000/2000/1000; pieces ≤ 200 that concatenate back to the paragraph). Add:
  - "hardSplit prefers a separator near the end of the window": `("x".repeat(30) + ",").repeat(20)` with maxChars 100 → every piece ends with `,`, length in 50..100, join equals input.
  - "hardSplit never splits a surrogate pair": `"😀".repeat(300)` with maxChars 201 → every piece `isWellFormed()`, join equals input.
  - In `tests/tools.test.ts`: "pi_ctx_get pages a one-line JSON result chunk by chunk": index a one-line JSON > 100 KB; `store.read(source, 3)` has `text.length <= 2000` and `totalChunks > 50`; `runGet` read-all is truncated with the paging note; `runGet({ chunk_index: 3 })` returns a whole chunk without "truncated".
- [ ] Step 2: Run → FAIL.
- [ ] Step 3: Implement `hardSplit` and use it in `splitOversized` for blocks over the limit.
- [ ] Step 4: Run the suite; update compress assertions that hardcoded `chunks === 1` to assert every chunk ≤ 2000 chars via `store.read`.
- [ ] Step 5: Commit `feat(chunk): hard-split oversized blocks so pi_ctx_get can page any source`.

### Task 3: Bounded capture of sandbox output

**Files:** Modify `src/sandbox.ts`, `src/tools/execute.ts`, `src/tools/batch.ts`; Test `tests/sandbox.test.ts`, `tests/tools.test.ts`.
**Interfaces:** `RunCodeOptions.maxCaptureBytes?: number`; `RunCodeResult.capture: { limitBytes: number; stdoutDroppedBytes: number; stderrDroppedBytes: number }`.

- [ ] Step 1: Failing tests in `tests/sandbox.test.ts`:
  - "runCode caps captured stdout and reports the dropped bytes": script writes 300000 bytes, `maxCaptureBytes: 65536` → `stdout.length === 65536`, `stdoutDroppedBytes === 234468`, `exitCode === 0`, `timedOut === false`.
  - "runCode caps stdout and stderr independently": writes 100000 bytes to each with limit 65536 → both dropped 34464.
  - "runCode cuts the capture cap on a UTF-8 boundary": `"é".repeat(50000)` with limit 65535 → `stdout.isWellFormed()`, byteLength in 65534..65535, dropped = 100000 − byteLength.
  - In `tests/tools.test.ts`: "runExecute notes when output exceeded the capture limit" (`maxCaptureBytes: 65536` config; note regex `…\[output exceeded the capture limit of 65536 bytes: \d+ bytes not captured\]`, `isError` undefined); same for `runBatch`.
- [ ] Step 2: Run → FAIL.
- [ ] Step 3: Implement the bounded buffer; pass `env.config.maxCaptureBytes` from the runners; append the note.
- [ ] Step 4: Suite + typecheck → PASS.
- [ ] Step 5: Commit `feat(sandbox): bound captured stdout and stderr with maxCaptureBytes`.

### Task 4: Bounded fetch body

**Files:** Modify `src/fetch.ts`, `src/tools/index.ts`; Test `tests/fetch.test.ts`, `tests/tools.test.ts`.
**Interfaces:** `FetchAndExtractOptions.maxBytes?: number` (default 5242880).

- [ ] Step 1: Failing tests in `tests/fetch.test.ts`:
  - "a Content-Length above maxBytes rejects before the body is read": stream whose `pull` sets a flag; rejects `/exceeds maxFetchBytes/`; flag false; cache dir empty.
  - "a streamed body above maxBytes rejects and cancels the stream": `ReadableStream` without Content-Length; rejects; `cancel` callback ran.
  - "a body just under maxBytes passes unchanged".
  - "a multi-byte character split across stream chunks decodes correctly".
  - In `tests/tools.test.ts`: "runFetch reports a body over maxFetchBytes as a failed request".
- [ ] Step 2: Run → FAIL.
- [ ] Step 3: Implement `readBody`; pass `env.config.maxFetchBytes`.
- [ ] Step 4: Suite + typecheck → PASS.
- [ ] Step 5: Commit `feat(fetch): stream and bound response bodies with maxFetchBytes`.

### Task 5: Schema v2 and the migration ladder

**Files:** Modify `src/db.ts`; Test `tests/store.test.ts` (schema test) and new `tests/db-migration.test.ts`.
**Interfaces:** Exports `MIGRATIONS: readonly { version: number; sql: string }[]`, `SCHEMA_VERSION = 2`, `readMeta(db, key): string | null`, `writeMeta(db, key, value): void`.

- [ ] Step 1: Failing tests:
  - Schema test asserts indexes `content_project_source_ix`, `content_created_at_ix`, `events_project_session_ix`, `events_ts_ix`, table `meta`, `PRAGMA user_version === 2`.
  - `tests/db-migration.test.ts`: "a 0.2.x database upgrades in place": build a file with `MIGRATIONS[0].sql` + one content row and one event row + `PRAGMA user_version = 1`; `openDb` → rows still there, indexes and `meta` exist, version 2; reopen → same. "the queries use the new indexes": `EXPLAIN QUERY PLAN` of the source lookup and of the retention delete mention the index names.
- [ ] Step 2: Run → FAIL.
- [ ] Step 3: Implement the ladder and meta helpers.
- [ ] Step 4: Suite + typecheck → PASS.
- [ ] Step 5: Commit `feat(db): schema v2 with indexes and meta, applied by a migration ladder`.

### Task 6: Retention and store size

**Files:** Create `src/retention.ts`; Modify `extensions/hooks.ts`, `src/tools/admin.ts`, `src/doctor.ts`; Test new `tests/retention.test.ts`, `tests/tools.test.ts`, `tests/doctor.test.ts`, `tests/extension.test.ts`.
**Interfaces:** `pruneStore(db, { cacheDir, retentionDays, now?, minIntervalMs? }): { skipped: boolean; contentDeleted: number; eventsDeleted: number; cacheDeleted: number }`; `storeBytes(dataDir): number`.

- [ ] Step 1: Failing tests: retention unit tests (prunes old rows only; `retentionDays: 0` skipped; throttle 6 h via `meta.last_prune_at`; old cache files removed, newer kept, missing dir fine); stats shows `storeBytes:` and `retentionDays:`; doctor dataDir message contains the human size; extension test: after a second `session_start`, rows older than the cutoff are gone and newer stay.
- [ ] Step 2: Run → FAIL.
- [ ] Step 3: Implement; call `pruneStore` from `PiRuntime.open()` inside try/catch.
- [ ] Step 4: Suite + typecheck → PASS.
- [ ] Step 5: Commit `feat(retention): prune content, events and cache by retentionDays; report store size`.

### Task 7: Docs and release 0.3.0

**Files:** Modify `README.md`, `SECURITY.md`, `CHANGELOG.md`, `package.json`.
- [ ] README config block and table get the three keys; retention and limits explained; SECURITY data-at-rest sentence mentions retention.
- [ ] CHANGELOG: `[Unreleased]` → `## [0.3.0] - 2026-12-22` with this block's entries; link refs updated.
- [ ] package.json version `0.3.0`; SECURITY supported versions `0.3.x`.
- [ ] Suite + typecheck → PASS. Commit `chore(release): 0.3.0`.

---

## Self-review

- Spec coverage: goals 1→Task 2, 2→Tasks 3–4, 3→Task 6, 4→Task 5, 5→Task 1. ✓
- Interfaces consistent across tasks (Task 1 keys consumed by 3, 4, 6; Task 5 meta used by 6). ✓
- Review Focus lines each pinned to a named test. ✓
