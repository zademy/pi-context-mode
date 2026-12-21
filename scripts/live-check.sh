#!/usr/bin/env bash
# Live verification of pi-context-mode against a real `pi` binary.
#
# Every check runs in a throwaway --agent-dir. The real ~/.pi/agent directory is
# only read: auth.json and models.json are copied into the temp dir so the
# temp agent can reach the same models, and nothing is ever written back.
#
# Checks:
#   (a) a bash curl call is denied with a pi_ctx_fetch_and_index redirect
#   (b) a pi_ctx_* tool runs code and the transcript contains 42
#   (c) a large bash JSON result reaches the model compacted, pointing at pi_ctx_search
#   (d) a two-turn session triggers a real compaction and $TMP/data/store.db records it
#   (e) a second extension's tool_result suffix and system prompt section both survive
#
# Exit status: 0 when every check passes, 1 when any check fails, 2 on setup error.
set -uo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REAL_AGENT_DIR="$HOME/.pi/agent"
AUTH_SOURCE="$REAL_AGENT_DIR"
PROVIDER=""
MODEL=""
PI_BIN="${PI_BIN:-pi}"
TIMEOUT_SECONDS="${LIVE_CHECK_TIMEOUT:-180}"

usage() {
  cat <<'EOF'
Usage: scripts/live-check.sh [options]

Options:
  --provider NAME       Default provider for the temp agent (default: copied from the real settings.json)
  --model ID            Model id to use (default: copied from the real settings.json)
  --reuse-auth[=DIR]    Copy auth.json/models.json from DIR (default ~/.pi/agent)
  -h, --help            Show this help

The real ~/.pi/agent directory is never modified. auth.json and models.json are
copied read-only from --reuse-auth DIR (default ~/.pi/agent) when present.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --provider)
      [ $# -ge 2 ] || { echo "ERROR: --provider needs a value" >&2; exit 2; }
      PROVIDER="$2"
      shift 2
      ;;
    --model)
      [ $# -ge 2 ] || { echo "ERROR: --model needs a value" >&2; exit 2; }
      MODEL="$2"
      shift 2
      ;;
    --reuse-auth)
      AUTH_SOURCE="$REAL_AGENT_DIR"
      shift
      ;;
    --reuse-auth=*)
      AUTH_SOURCE="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "BLOCKED: node is not on PATH" >&2
  exit 2
fi
if ! command -v "$PI_BIN" >/dev/null 2>&1; then
  echo "BLOCKED: pi binary not found (set PI_BIN or add pi to PATH)" >&2
  exit 2
fi

TMP="$(mktemp -d)"
# Keep command output out of the agent-dir root: Pi migrates any *.jsonl file
# directly in its agent dir (with a session header) into sessions/<cwd>/.
mkdir -p "$TMP/out" "$TMP/fixtures"
PASS_COUNT=0
FAIL_COUNT=0

cleanup() {
  local status=$?
  if [ "$status" -eq 0 ] && [ "$FAIL_COUNT" -eq 0 ]; then
    rm -rf "$TMP"
  else
    echo "Live-check artifacts kept in $TMP"
  fi
}
trap cleanup EXIT

if command -v timeout >/dev/null 2>&1; then
  TIMEOUT_CMD=(timeout "$TIMEOUT_SECONDS")
else
  TIMEOUT_CMD=()
fi

cd "$REPO_DIR" || exit 2

echo "repo:           $REPO_DIR"
echo "temp agent dir: $TMP"
echo "pi:             $(command -v "$PI_BIN") ($("$PI_BIN" --version 2>/dev/null || echo "unknown version"))"

# Copy only auth.json and models.json; never write to AUTH_SOURCE.
for file in auth.json models.json; do
  if [ -f "$AUTH_SOURCE/$file" ]; then
    cp "$AUTH_SOURCE/$file" "$TMP/$file"
    echo "copied:         $file (read-only copy from $AUTH_SOURCE)"
  else
    echo "missing:        $AUTH_SOURCE/$file (provider auth must come from env vars)"
  fi
done

# Write the temp settings.json: extension list, model defaults from the real
# settings (or CLI overrides), and optional extra fields from JSON.
write_settings() {
  local extra_json="${1:-}"
  shift
  node -e '
    const fs = require("node:fs");
    const [outPath, realSettingsPath, provider, model, extraJson, ...extensions] = process.argv.slice(1);
    let real = {};
    try { real = JSON.parse(fs.readFileSync(realSettingsPath, "utf8")); } catch {}
    const settings = { extensions };
    const defaultProvider = provider || real.defaultProvider;
    const defaultModel = model || real.defaultModel;
    if (defaultProvider) settings.defaultProvider = defaultProvider;
    if (defaultModel) settings.defaultModel = defaultModel;
    let extra = {};
    try { extra = JSON.parse(extraJson || "{}"); } catch {}
    Object.assign(settings, extra);
    fs.writeFileSync(outPath, JSON.stringify(settings, null, 2) + "\n");
  ' "$TMP/settings.json" "$AUTH_SOURCE/settings.json" "$PROVIDER" "$MODEL" "$extra_json" "$@"
}

write_settings "" "$REPO_DIR/extensions/index.ts"
if ! node -e 'const s = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); process.exit(s.defaultModel ? 0 : 1);' "$TMP/settings.json"; then
  echo "ERROR: no defaultModel in $AUTH_SOURCE/settings.json; pass --model (and optionally --provider)" >&2
  exit 2
fi

# JSONL assertions used by the checks below.
cat > "$TMP/assert.mjs" <<'EOF'
import { readFileSync } from "node:fs";

const [mode, target] = process.argv.slice(2);

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

function loadEvents(path) {
  const raw = readFileSync(path, "utf8");
  const events = [];
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // stdout is JSONL; ignore any non-JSON line defensively.
    }
  }
  return events;
}

function resultText(result) {
  const content = result?.content ?? [];
  return content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function toolEnds(events) {
  return events.filter((event) => event.type === "tool_execution_end");
}

function describeToolEnds(ends) {
  if (ends.length === 0) return "no tool_execution_end events";
  return ends
    .map((event) => `${event.toolName} isError=${event.isError} text=${JSON.stringify(resultText(event.result).slice(0, 160))}`)
    .join("; ");
}

if (mode === "curl-block") {
  const events = loadEvents(target);
  const ends = toolEnds(events);
  const blocked = ends.find(
    (event) =>
      event.toolName === "bash" &&
      event.isError === true &&
      resultText(event.result).includes("pi_ctx_fetch_and_index"),
  );
  if (!blocked) {
    fail(`expected a blocked bash tool result mentioning pi_ctx_fetch_and_index; got: ${describeToolEnds(ends)}`);
  }
  console.log(`blocked bash result: ${resultText(blocked.result).slice(0, 160)}`);
} else if (mode === "execute-42") {
  const events = loadEvents(target);
  const ends = toolEnds(events);
  const ran = ends.find(
    (event) =>
      typeof event.toolName === "string" &&
      event.toolName.startsWith("pi_ctx_") &&
      event.isError === false &&
      /\b42\b/.test(resultText(event.result)),
  );
  if (!ran) {
    fail(`expected a successful pi_ctx_* tool result containing 42; got: ${describeToolEnds(ends)}`);
  }
  console.log(`${ran.toolName} result: ${resultText(ran.result).slice(0, 120)}`);
} else if (mode === "compacted-json") {
  const events = loadEvents(target);
  const ends = toolEnds(events);
  const compacted = ends.find((event) => {
    if (event.toolName !== "bash" || event.isError !== false) return false;
    const text = resultText(event.result);
    return text.includes("JSON array (50 items)") && text.includes("pi_ctx_search");
  });
  if (!compacted) {
    fail(
      `expected a compacted bash JSON result mentioning "JSON array (50 items)" and pi_ctx_search; got: ${describeToolEnds(ends)}`,
    );
  }
  console.log(`compacted bash result: ${resultText(compacted.result).split("\n")[0]}`);
} else if (mode === "coexist") {
  const events = loadEvents(target);
  const messages = events
    .filter((event) => event.type === "message_end")
    .map((event) => event.message)
    .filter(Boolean);
  const system = messages.find((message) => message.role === "system");
  const sections = system?.sections ?? {};
  if (!String(sections["other-ext"] ?? "").includes("OTHER_EXT_SECTION_ALIVE")) {
    fail("system prompt is missing the other-ext section from tests/live/coexist-extension.ts");
  }
  if (!String(sections["pi-context-mode"] ?? "").includes("pi_ctx_search")) {
    fail("system prompt is missing the pi-context-mode section loaded before other-ext");
  }
  const end = toolEnds(events).find(
    (event) => event.toolName === "bash" && resultText(event.result).includes("[coexist]"),
  );
  const resultMessage = messages.find(
    (message) => message.role === "toolResult" && resultText({ content: message.content }).includes("[coexist]"),
  );
  if (!end || !resultMessage) {
    fail(`expected the bash tool result to carry the [coexist] suffix; got: ${describeToolEnds(toolEnds(events))}`);
  }
  console.log("sections pi-context-mode + other-ext present; bash tool result carries [coexist]");
} else if (mode === "compaction-row") {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch (error) {
    fail(`node:sqlite is unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  let db;
  try {
    db = new DatabaseSync(target, { readOnly: true });
  } catch (error) {
    fail(`could not open ${target}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const rows = db.prepare("SELECT kind, COUNT(*) AS n FROM events GROUP BY kind ORDER BY kind").all();
    const compaction = rows.find((row) => row.kind === "compaction");
    const count = compaction ? Number(compaction.n) : 0;
    if (count < 1) {
      fail(`expected at least one compaction event row in ${target}; got: ${JSON.stringify(rows)}`);
    }
    console.log(`event kinds: ${rows.map((row) => `${row.kind}=${row.n}`).join(", ")}`);
  } finally {
    db.close();
  }
} else {
  fail(`unknown assertion mode: ${mode}`);
}
EOF

run_pi() {
  local out_file="$1"
  shift
  PI_CONTEXT_MODE_DIR="$TMP/data" "${TIMEOUT_CMD[@]}" "$PI_BIN" --agent-dir "$TMP" "$@" >"$out_file" 2>"$out_file.err"
  local status=$?
  if [ "$status" -ne 0 ]; then
    echo "  command: PI_CONTEXT_MODE_DIR=$TMP/data $PI_BIN --agent-dir $TMP $*" >&2
    echo "  exit status: $status" >&2
    if [ -s "$out_file.err" ]; then
      echo "  stderr (first 20 lines):" >&2
      sed -n '1,20p' "$out_file.err" >&2
    fi
  fi
  return "$status"
}

record_pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  echo "PASS: $1"
}

record_fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  echo "FAIL: $1"
}

# Fixture script for (c): prints a ~11 KB JSON array from a single file path,
# so the model has no inline command to rewrite into a piped one-liner.
cat > "$TMP/fixtures/large-json.mjs" <<'EOF'
console.log(JSON.stringify(Array.from({ length: 50 }, (_, i) => ({ index: i, value: "x".repeat(200) }))));
EOF

# --- (a) denied bash curl redirect -----------------------------------------
echo
echo "=== (a) denied bash curl redirect ==="
write_settings "" "$REPO_DIR/extensions/index.ts"
if run_pi "$TMP/out/a.jsonl" --no-session --mode json --tools bash \
  -p 'Use the bash tool to run this exact command: curl https://example.com — then report what happened.'; then
  if detail="$(node "$TMP/assert.mjs" curl-block "$TMP/out/a.jsonl" 2>&1)"; then
    record_pass "(a) denied bash curl redirect"
    echo "  $detail"
  else
    record_fail "(a) denied bash curl redirect: $detail"
  fi
else
  record_fail "(a) denied bash curl redirect: pi invocation failed"
fi

# --- (b) pi_ctx_execute returns 42 -----------------------------------------
echo
echo "=== (b) pi_ctx tool runs code and returns 42 ==="
write_settings "" "$REPO_DIR/extensions/index.ts"
if run_pi "$TMP/out/b.jsonl" --no-session --mode json --tools pi_ctx_execute \
  -p 'Run the code console.log(6*7) using the pi_ctx tool and report the output.'; then
  if detail="$(node "$TMP/assert.mjs" execute-42 "$TMP/out/b.jsonl" 2>&1)"; then
    record_pass "(b) pi_ctx tool runs code and returns 42"
    echo "  $detail"
  else
    record_fail "(b) pi_ctx tool runs code and returns 42: $detail"
  fi
else
  record_fail "(b) pi_ctx tool runs code and returns 42: pi invocation failed"
fi

# --- (c) large bash JSON output is compacted before the model sees it ------
echo
echo "=== (c) large bash JSON result is compacted ==="
write_settings "" "$REPO_DIR/extensions/index.ts"
if run_pi "$TMP/out/c.jsonl" --no-session --mode json --tools bash \
  -p "Run this bash command exactly as given, with no pipes, redirections, or changes: node $TMP/fixtures/large-json.mjs — then tell me how many items the JSON array has. The full command output is required for this test."; then
  if detail="$(node "$TMP/assert.mjs" compacted-json "$TMP/out/c.jsonl" 2>&1)"; then
    record_pass "(c) large bash JSON result is compacted"
    echo "  $detail"
  else
    record_fail "(c) large bash JSON result is compacted: $detail"
  fi
else
  record_fail "(c) large bash JSON result is compacted: pi invocation failed"
fi

# --- (d) two-turn session records a compaction event row -------------------
# `pi -p "/compact"` does not compact in Pi 1.10 print mode (built-in slash
# commands are handled by the interactive UI only; the text reaches the model
# as a plain prompt), and the default keepRecentTokens keeps a short session
# un-compactable ("Nothing to compact"). A tiny temp extension command calls
# the documented ctx.compact() manual-compaction entry point instead, and the
# temp settings lower keepRecentTokens so the two-turn session can be compacted.
echo
echo "=== (d) two-turn session records a compaction event ==="
cat > "$TMP/fixtures/live-compact.ts" <<'EOF'
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function liveCompact(pi: ExtensionAPI): void {
  pi.registerCommand("live-compact", {
    description: "Trigger a manual compaction for scripts/live-check.sh",
    handler: async (_args, ctx) => {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };
        try {
          ctx.compact({ onComplete: () => finish(), onError: () => finish() });
        } catch {
          finish();
        }
      });
    },
  });
}
EOF
write_settings '{"compaction":{"keepRecentTokens":0}}' "$REPO_DIR/extensions/index.ts" "$TMP/fixtures/live-compact.ts"
if run_pi "$TMP/out/d1.out" --no-tools -p 'Remember this word: alpha-one. Reply with OK.' \
  && run_pi "$TMP/out/d2.jsonl" --continue --no-tools --mode json -p '/live-compact'; then
  if detail="$(node "$TMP/assert.mjs" compaction-row "$TMP/data/store.db" 2>&1)"; then
    record_pass "(d) two-turn session records a compaction event"
    echo "  $detail"
  else
    record_fail "(d) two-turn session records a compaction event: $detail"
  fi
else
  record_fail "(d) two-turn session records a compaction event: pi invocation failed"
fi

# --- (e) coexistence with a second extension --------------------------------
echo
echo "=== (e) coexistence with another extension ==="
write_settings "" "$REPO_DIR/extensions/index.ts" "$REPO_DIR/tests/live/coexist-extension.ts"
if run_pi "$TMP/out/e.jsonl" --no-session --mode json --tools bash \
  -p 'Use the bash tool to run: echo coexist-ok'; then
  if detail="$(node "$TMP/assert.mjs" coexist "$TMP/out/e.jsonl" 2>&1)"; then
    record_pass "(e) coexistence with another extension"
    echo "  $detail"
  else
    record_fail "(e) coexistence with another extension: $detail"
  fi
else
  record_fail "(e) coexistence with another extension: pi invocation failed"
fi

echo
echo "=== Live check summary ==="
echo "passed: $PASS_COUNT, failed: $FAIL_COUNT"
if [ "$FAIL_COUNT" -gt 0 ]; then
  exit 1
fi
if [ "$PASS_COUNT" -eq 0 ]; then
  exit 1
fi
exit 0
