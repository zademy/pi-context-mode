# P3 output truncated by Pi — Design

**Status:** requested by the user after the production validation of 0.5.0 ("implementalo como siguiente mejora para que no lo veamos como un warning o un error dado que es algo normal").
**Initiative:** Hindsight page for "P3: capture bash output truncated by Pi through fullOutputPath".

## Intent and why

Pi 1.11's built-in `bash` tool keeps only the last 50 KB (or 2000 lines) of an
output and saves the whole of it to a temp file, adding a note and
`details.fullOutputPath`. The extension receives that tail, which is no longer
valid JSON, so its compaction does not apply and the model reads ~50 KB of raw
text. The complete output is right there on disk; the extension should store it
and show a short summary instead. This is normal operation, not a failure.

## Goals

- For a non-`pi_ctx_*` result that Pi truncated, index the complete output under
  `res:<tool>:<epoch>` and replace the content with a short, informational
  summary: what happened, the start and the end of the output, and the
  `pi_ctx_get` retrieval line.
- Log it at `INFO`. Nothing in this path is a warning or an error, except a
  full-output file that cannot be read (`WARN`).
- Keep the result's other blocks and `details` untouched; never throw.

## Non-goals

- No change to the JSON compaction of results Pi did not truncate.
- No change to routing, retention, schema or config.

## Decisions (implementer's calls)

- **Trigger:** `details.fullOutputPath` (a non-empty string) on a result whose
  content is text blocks only; fallback: the `Full output: <path>` note in the
  last 2 KB of the shown text. `details.fullOutputError` alone is not a trigger.
- **Read:** bounded by `maxCaptureBytes` (8 MiB): a larger file is read as a
  prefix and the summary says so. Decoding never leaves a broken character.
- **Skip:** empty files and binary content (a NUL byte in the first 8 KB). The
  result then stays exactly as Pi produced it.
- **Summary** (well under 3.5 KB):
  ```
  bash output was 147.0 KB, more than Pi shows at once, so Pi kept only its last 50.0 KB. The complete output is stored as source "res:bash:<epoch>".

  Start of the output:
  <first 800 bytes>

  End of the output:
  <last 1500 bytes>

  Retrieve all: pi_ctx_get({ source: "res:bash:<epoch>" })
  ```
  Sizes come from `details.truncation` when present.
- **Log:** `INFO  truncated: <tool> output stored as source … bytes=… chunks=…`
  (plus `captured=…` when capped); `WARN` only when the file cannot be read.
- **Placement:** before the JSON compaction attempt in the `tool_result` hook,
  in a new `src/truncated.ts`; the hook stays fail-safe and returns `undefined`
  whenever the result is left as it was.

## Approaches considered

- **Parse the shown tail instead of the saved file** — rejected: the start of
  the output is already gone.
- **Rely on the note only** — kept as fallback; the typed `details` field is
  the contract Pi maintains for programmatic use.
- **Lower Pi's own limit** — not ours to change.

## Release

Unreleased on `develop`; the version bump is the user's call (a minor: new behavior).
