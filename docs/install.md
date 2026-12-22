# Installing pi-context-mode

These steps install the extension into your real Pi configuration
(`~/.pi/agent`). Everything the extension's tests and live checks do runs in
temporary `--agent-dir` directories instead, so nothing here happens
automatically.

`pi-context-mode` is a native Pi extension (no MCP server, no runtime npm
dependencies). The extension itself never writes to `~/.pi/agent/settings.json`
or `~/.pi/agent/mcp.json`; the changes below are yours to make.

## Prerequisites

- Pi 1.10 (the extension targets the Pi 1.10 extension API). Check with
  `pi --version`.
- Node.js 22.19 or newer (matching Pi 1.10's engine floor) with `node:sqlite` and FTS5. Check with:

  ```sh
  node -e 'import("node:sqlite").then(m => { const db = new m.DatabaseSync(":memory:"); db.exec("CREATE VIRTUAL TABLE t USING fts5(x)"); console.log("node:sqlite + FTS5 ok"); })'
  ```

  Without `node:sqlite` the extension still loads, but every store-backed
  tool returns a clear error and `/pi-ctx-doctor` reports the failure.

## 1. Check for a leftover MCP entry

The old MCP-based setup added `open-context-mode` to `mcp.json`. This
extension does not need MCP and never edits `mcp.json`; verify the entry is
gone before installing:

```sh
if [ -f "$HOME/.pi/agent/mcp.json" ]; then
  grep -n '"open-context-mode"' "$HOME/.pi/agent/mcp.json" && echo "LEFTOVER: remove it by hand" || echo "no open-context-mode entry in mcp.json"
else
  echo "no ~/.pi/agent/mcp.json; nothing to clean up"
fi
```

If the grep finds a `mcpServers["open-context-mode"]` entry, remove it by
hand from `~/.pi/agent/mcp.json` (or run `pi mcp remove open-context-mode`).
Nothing else in the file needs to change: `pi-context-mode` does not use MCP
and does not register an MCP server.

## 2. Install the extension

### Option A: install as a Pi package

From npm (scoped package, recommended):

```sh
pi install npm:@zademy/pi-context-mode
```

The unscoped name `pi-context-mode` already exists on npm (another project),
so the package is published as `@zademy/pi-context-mode`.

From GitHub:

```sh
pi install git:github.com/zademy/pi-context-mode
```

For a fork, replace `zademy` with its owner. Pi reads the `pi.extensions`
manifest in `package.json` (`./extensions/index.ts`) and records the package
in `~/.pi/agent/settings.json`. Verify it is listed with `pi list`.

### Option B: add the entry file to settings manually

Add the absolute path of the extension entry to the `extensions` array in
`~/.pi/agent/settings.json` (add to the existing array; do not replace other
entries):

```json
{
  "extensions": ["/absolute/path/to/pi-context-mode/extensions/index.ts"]
}
```

Restart Pi or run `/reload` in an open session after changing settings.

## 3. Run `/pi-ctx-doctor`

Start Pi (or open a session) and run:

```
/pi-ctx-doctor
```

The command prints the same checks as the `pi_ctx_doctor` tool. A healthy
installation looks like:

```
[pass] node:sqlite: node:sqlite store opens and answers a query
[pass] dataDir: /Users/<you>/.pi/agent/pi-context-mode is writable
[pass] runtimes: found: javascript=node, shell=bash, ...
[pass] mcp.json: no open-context-mode entry in /Users/<you>/.pi/agent/mcp.json
```

`runtimes` is a `[warn]` when some sandbox runtimes are missing (only the
installed ones can be used by `pi_ctx_execute` / `pi_ctx_batch_execute`).
`mcp.json` is a `[warn]` if the leftover `open-context-mode` entry still
exists; the doctor only reports it, it never deletes it.

You can also run `/pi-ctx-stats` to confirm the store location and counts, or
ask the model to call `pi_ctx_doctor`.

## 4. Verify a normal session still works

- The extension adds ten `pi_ctx_*` tools and the `/pi-ctx-doctor` and
  `/pi-ctx-stats` commands; it never registers built-in names such as `bash`
  or `read`.
- Your other extensions in `settings.json` are untouched. `tool_result` and
  `before_agent_start` patches chain with other extensions, and `mcp.json` is
  not modified.

To verify the extension in isolation first (a temp `--agent-dir` that copies
`auth.json`/`models.json` read-only and never touches `~/.pi/agent`):

```sh
bash scripts/live-check.sh
```

## Uninstall

1. Remove the package or the manual settings entry:

   ```sh
   pi remove npm:@zademy/pi-context-mode
   pi remove git:github.com/zademy/pi-context-mode
   ```

   With the manual install, delete the `extensions/index.ts` path from your
   `settings.json` array instead.

2. Optionally delete the extension's data directory. This removes the SQLite
   store, fetched-page cache and any `config.json` you created under it:

   ```sh
   rm -rf "$HOME/.pi/agent/pi-context-mode"
   ```

   Make sure no Pi session is running first, and note this deletes all indexed
   content and captured session events for every project. To clear data
   without deleting the directory, use `pi_ctx_purge` with `scope: "all"` and
   `confirm: true` from a session first.

3. No `mcp.json` cleanup is needed for this extension: it never added an
   entry. If an old `open-context-mode` entry exists, remove it by hand as in
   step 1.

## For maintainers

The `Release` workflow creates the GitHub release once `Tests` passes on
`main`. Publishing to npm is manual: run `npm publish --access public` from
the released commit (see the *Releases* section of
[CONTRIBUTING.adoc](https://github.com/zademy/pi-context-mode/blob/main/CONTRIBUTING.adoc)).
If `pi install` keeps serving an old version, the latest version has not
been published yet; check with `npm view @zademy/pi-context-mode version`.

To disable the extension temporarily without uninstalling, set
`PI_CONTEXT_MODE_DISABLED=1` in the environment that starts Pi, or set
`"enabled": false` in `<data dir>/config.json` (`~/.pi/agent/pi-context-mode/config.json`).
