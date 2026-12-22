# P3 output truncated by Pi — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (inline) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When Pi truncates a tool output and saves the complete one, store that complete output and show the model a short informational summary with a `pi_ctx_get` pointer, logged as normal operation.

**Architecture:** `src/truncated.ts` owns the trigger (`fullOutputPathOf`) and the storage/summary (`storeOversizedOutput`); the `tool_result` hook calls it before JSON compaction and logs through `runtime.logger`.

**Tech Stack:** Node 22.19+ type stripping, `node:fs/promises`, node:test.

**Spec:** docs/superpowers/specs/2026-12-22-p3-truncated-output-design.md

## Global Constraints

- Zero runtime npm deps; no MCP; no new tools; hooks return `undefined` when unchanged; every hook stays inside `failSafe`.
- This path is normal operation: `INFO` only, `WARN` solely for an unreadable file; the model-facing text is informational.
- Read at most `maxCaptureBytes`; never split a code point; skip binary and empty files.
- Tests in temp dirs; strict TDD; suite + typecheck green after every task.

## Review Focus

- A multibyte character at the capture cap: stored text and summary are well-formed.
- A result with non-text blocks (an image) or from a `pi_ctx_*` tool is left untouched.
- The shown tail may end mid-line (Pi's `lastLinePartial`): the summary still shows a real start and end.
- An unreadable or vanished temp file: Pi's own output stays, one `WARN`, no throw.
- A note printed by a command (`Full output: /etc/hosts`) is not a trigger: only the host's `details` is trusted.

---

### Task 1: Trigger and storage module

**Files:** Create `src/truncated.ts`; Test `tests/truncated.test.ts`.
**Interfaces:** `fullOutputPathOf(details: unknown): string | null`; `storeOversizedOutput(opts: { path: string; store: ContentStore; source: string; maxCaptureBytes: number; shownBytes?: number }): Promise<OversizedOutcome>` where `OversizedOutcome = { status: "stored"; text: string; bytes: number; chunks: number; cappedBytes: number } | { status: "skipped"; reason: "missing" | "binary" | "empty"; error?: string }`.

- [ ] Tests: trigger only from the host's `details` (`truncation.truncated === true` plus `fullOutputPath`); none; `fullOutputError` only; a note printed by a command is not a trigger; a 120 KB text file stored (summary shape, size line, start/end previews, retrieve line, under 3.5 KB, > 50 chunks, first/last markers searchable); a 147 KB JSON one-liner (every chunk ≤ 2000 chars); a file over `maxCaptureBytes` with multibyte text (captured ≤ cap, well-formed, summary says "first 64.0 KB"); binary → skipped, nothing indexed; missing → skipped with the error message, nothing indexed; empty → skipped.
- [ ] Run → FAIL. Implement. Suite + typecheck → PASS. Commit `feat(truncated): store outputs Pi truncated and summarize them`.

### Task 2: Hook wiring

**Files:** Modify `extensions/hooks.ts`; Test `tests/extension.test.ts`.
**Interfaces:** `ToolResultEventLike.details?: unknown`.

- [ ] Tests: a truncated `bash` result (tail + note, `details.fullOutputPath`) is replaced by the summary, the start marker that was not in the tail is searchable, and one `INFO` line is written (no WARN/ERROR); a `pi_ctx_*` result with the same details and a result with an image block are untouched; an unreadable file leaves the output in place with one `WARN`.
- [ ] Run → FAIL. Implement. Suite + typecheck → PASS. Commit `feat(hooks): replace Pi-truncated results with a stored summary`.

### Task 3: Docs and changelog

**Files:** Modify `README.md`, `SECURITY.md`, `CHANGELOG.md`.
- [ ] README "What it does" bullet and the compatibility note; SECURITY sentence; CHANGELOG `[Unreleased]` Added. Suite + typecheck → PASS. Commit `docs: describe how Pi-truncated output is stored`.

---

## Self-review

- Spec coverage: trigger/read/skip/summary → Task 1; log levels and placement → Task 2; docs → Task 3. ✓
- Review Focus lines each pinned to a named test. ✓
