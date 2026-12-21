# pi-context-mode

A native [Pi](https://github.com/earendil-works/pi-coding-agent) extension that keeps
large tool output out of the model's context window. It provides nine `pi_ctx_*`
tools, the `/pi-ctx-doctor` and `/pi-ctx-stats` slash commands, and hooks that
block context-flooding built-ins, compact oversized tool results and preserve
session continuity across compaction. No MCP server, no runtime npm dependencies.

## Configuration

Optional config file: `~/.pi/agent/context-mode/config.json` (never created
automatically; missing or malformed file means defaults).

```json
{
  "enabled": true,
  "routing": { "curl": true, "wget": true, "largeRead": true, "shellFetch": true },
  "compressThresholdBytes": 8192,
  "indexThresholdBytes": 5120,
  "maxOutputBytes": 30000,
  "fetchTtlHours": 24,
  "sandboxTimeoutMs": 30000
}
```

`dataDir` (absolute path) may also be set in the config file; the
`PI_CONTEXT_MODE_DIR` environment variable overrides it.

Environment overrides:

- `PI_CONTEXT_MODE_DIR` — relocate the data directory (and its `config.json`).
- `PI_CONTEXT_MODE_DISABLED=1` — kill switch; the extension registers nothing.
- `PI_CONTEXT_MODE_DEBUG=1` — log fail-safe errors to stderr.

## Development

Tests run directly on Node 26 (TypeScript type stripping, no build step):

```sh
node --test tests/
```

MIT licensed.
