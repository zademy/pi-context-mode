# Security Policy

## Supported Versions

Security updates are applied to the latest release on `main`.

| Version | Supported          |
| ------- | ------------------ |
| 0.6.x   | :white_check_mark: |
| < 0.6.0 | :x:                |

## Reporting a Vulnerability

**Do not file a public issue for security vulnerabilities.**

Use [GitHub's private vulnerability reporting][gh-advisory] for this repository (**Security** tab, **Report a vulnerability**). You can also contact the maintainers at **security@zademy.com**.

Please include:

- A clear description of the vulnerability and its impact.
- Steps to reproduce or a proof of concept.
- The affected version or commit hash.
- Any known workarounds.

We aim to acknowledge reports within **48 hours** and provide an initial assessment within **5 business days**.

## Known Security Considerations

`pi-context-mode` runs inside the Pi process and interacts with local files, subprocesses, SQLite, and optionally the network. Keep these boundaries in mind when using or reviewing the extension.

### Local data at rest

The extension stores indexed content, cached pages, session events, and optional configuration under `<agent dir>/pi-context-mode/` (default `~/.pi/agent/pi-context-mode/`, or the path set by `PI_CONTEXT_MODE_DIR`). This can include prompts, shell commands, file paths, tool errors, and fetched page content. When Pi truncates a command output, the complete output Pi saved is stored there too. The extension opens only the file Pi's own shell tools report in `details.fullOutputPath`; a path that merely appears in a tool's text is ignored. Protect the directory with operating system permissions and delete it with `pi_ctx_purge` or by removing the directory when it is no longer needed. Indexed content, session events and cached pages older than `retentionDays` (default 30 days; `0` disables the cleanup) are deleted automatically when a session starts. The day logs under `logs/` hold error messages and stacks, one-line reasons for failed tools (which may name a project path or a source name; URLs are reduced to scheme and host), and lifecycle events (extension version, data directory, row counts). They never contain prompts, tool inputs, script output, file contents or command text, and are deleted after `logRetentionDays` (default 7 days).

### Sandbox execution

`pi_ctx_execute`, `pi_ctx_execute_file`, and `pi_ctx_batch_execute` run caller-provided code or shell commands in a subprocess with the current user's operating system permissions. The process is not a container or a security boundary: it can access files and network resources available to that user. The extension scrubs environment variables matching `KEY`, `TOKEN`, `SECRET`, or `PASSWORD` (case-insensitive) and `FORCE_COLOR` / `CLICOLOR_FORCE`, and applies a timeout and process-group cleanup, but it does not isolate the filesystem or network. Do not execute untrusted code you would not run yourself.

### Network requests

The extension makes no network requests on its own. `pi_ctx_fetch_and_index` fetches HTTP(S) URLs supplied by the caller, with a 20-second timeout, converts the response to markdown, and caches it under the data directory. URLs are not validated against private, loopback, or metadata addresses, and the fetch path is not hardened against SSRF. Do not pass arbitrary URLs from untrusted content, and review URLs before calling the tool from a shared or automated session.

### Host configuration

The extension reads Pi configuration where needed, but it never writes `~/.pi/agent/settings.json` or `~/.pi/agent/mcp.json`. `pi_ctx_doctor` and `/pi-ctx-doctor` are read-only. A leftover `mcpServers["open-context-mode"]` entry in `mcp.json` is reported as a warning and must be removed by the user.

### Fail-safe behavior

Every hook and tool execution is wrapped in a fail-safe. An internal error degrades to no action or a readable tool error instead of breaking a Pi turn. This protects availability, not confidentiality or integrity; do not treat the fail-safe as a security control.

## Scope

**In scope:**

- Vulnerabilities in the extension's source, hooks, tool runners, storage layer, or sandbox invocation that affect confidentiality, integrity, or availability beyond the documented behavior.
- Path traversal, command injection, or environment leakage caused by extension code.
- Credential or local data exposure through extension output or files.
- Privilege escalation caused by the extension's process handling or file permissions.

**Out of scope:**

- Vulnerabilities in Pi itself or in the user's installed sandbox runtimes.
- Code or commands that a user or model intentionally runs through the sandbox, unless the extension's handling makes the impact worse than documented.
- Social engineering, denial of service against third-party services, or issues in websites fetched by `pi_ctx_fetch_and_index`.
- Missing SSRF filtering in `pi_ctx_fetch_and_index`, which is documented as not hardened above.

## Disclosure Policy

- We follow a responsible disclosure process.
- Once a fix is released, we credit the reporter in the release notes or commit message unless they prefer to remain anonymous.
- We ask for a **90-day window** to address a vulnerability before public disclosure.

[gh-advisory]: https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability
