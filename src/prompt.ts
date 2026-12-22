/**
 * Routing block injected into Pi's system prompt. Must stay under 1200 UTF-8
 * bytes so it never grows the prompt cache, and must name every `pi_ctx_*`
 * tool so the model knows the ten entry points without a per-tool listing.
 */
export function routingText(): string {
  return [
    "## pi_ctx_* context discipline",
    "",
    "Selection order: memory → gather → follow-up → processing → web → index.",
    "",
    "Blocked built-ins (denied with a redirect):",
    "| Blocked | Use instead |",
    "|---|---|",
    "| `curl`, `wget` without -o/-O | `pi_ctx_fetch_and_index` |",
    "| `fetch(`, `requests.get(` inside `bash` | `pi_ctx_execute` |",
    "| huge `read` without limit | `pi_ctx_execute_file` |",
    "",
    "Context flooding (allowed but wasteful):",
    "| Pattern | Use instead |",
    "|---|---|",
    "| `bash` dumping long output | `pi_ctx_batch_execute` |",
    "| large `read` / `grep` | `pi_ctx_execute_file`, `pi_ctx_execute` |",
    "",
    "memory: `pi_ctx_search`; gather: `pi_ctx_execute`, `pi_ctx_execute_file`,",
    "`pi_ctx_batch_execute`; follow-up: `pi_ctx_search`, `pi_ctx_get`; processing: `pi_ctx_index`;",
    "web: `pi_ctx_fetch_and_index`; index: `pi_ctx_index`.",
    "`pi_ctx_stats`, `pi_ctx_doctor`, `pi_ctx_purge` report, check and clean the store.",
    "`pi_ctx_get` reads a stored source back in full after a compacted result.",
  ].join("\n");
}
