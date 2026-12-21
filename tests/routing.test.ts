import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config.ts";
import { evaluateToolCall } from "../src/routing.ts";

const ROUTING: Config["routing"] = { curl: true, wget: true, largeRead: true, shellFetch: true };

function bash(command: string, cfg: Config["routing"] = ROUTING) {
  return evaluateToolCall({ toolName: "bash", input: { command } }, cfg);
}

function makeTempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-ctx-routing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeSizedFile(dir: string, name: string, bytes: number): string {
  const path = join(dir, name);
  writeFileSync(path, Buffer.alloc(bytes, "a"));
  return path;
}

test("bash curl fetching a url is denied with a pi_ctx_fetch_and_index redirect", () => {
  const decision = bash("curl https://x");
  assert.equal(decision.action, "deny");
  assert.match(decision.action === "deny" ? decision.reason : "", /pi_ctx_fetch_and_index/);
});

test("bash curl writing to a file with -o is allowed", () => {
  assert.equal(bash("curl -o out.html https://x").action, "allow");
});

test("bash curl with a shell redirect is allowed", () => {
  assert.equal(bash("curl https://x > f").action, "allow");
});

test("a file-descriptor redirect does not count as writing curl output to a file", () => {
  assert.equal(bash("curl https://x 2>&1").action, "deny");
  assert.equal(bash("curl https://x 2>&1 > out.html").action, "allow");
});

test("bash wget is denied with a pi_ctx_fetch_and_index redirect", () => {
  const decision = bash("wget https://x");
  assert.equal(decision.action, "deny");
  assert.match(decision.action === "deny" ? decision.reason : "", /pi_ctx_fetch_and_index/);
});

test("wget writing with -O is allowed", () => {
  assert.equal(bash("wget -O page.html https://x").action, "allow");
});

test("curl with a clustered short output flag is allowed", () => {
  assert.equal(bash("curl -sLo out.html https://x").action, "allow");
  assert.equal(bash("curl --output=out.html https://x").action, "allow");
  assert.equal(bash("wget --output-document=page.html https://x").action, "allow");
});

test("commands split on &&, ; and | are each checked", () => {
  for (const command of [
    "echo ok && curl https://x",
    "echo ok ; curl https://x",
    "echo ok | curl https://x",
    "echo ok\ncurl https://x",
  ]) {
    assert.equal(bash(command).action, "deny", `${command} should be denied`);
  }
});

test("quoted curl text is allowed", () => {
  assert.equal(bash('echo "curl https://x"').action, "allow");
  assert.equal(bash("echo 'wget https://x'").action, "allow");
});

test("a heredoc body containing curl is allowed", () => {
  assert.equal(bash("cat <<'EOF'\ncurl https://x\nEOF").action, "allow");
  assert.equal(bash("cat <<EOF\nwget https://x\nEOF\necho done").action, "allow");
});

test("a command after a heredoc body is still checked", () => {
  assert.equal(bash("cat <<'EOF'\nhello\nEOF\ncurl https://x").action, "deny");
});

test("inline node fetch is denied with a pi_ctx_execute redirect", () => {
  const decision = bash('node -e "fetch(\'http://x\')"');
  assert.equal(decision.action, "deny");
  assert.match(decision.action === "deny" ? decision.reason : "", /pi_ctx_execute/);
});

test("inline python requests.get is denied with a pi_ctx_execute redirect", () => {
  const decision = bash('python3 -c "import requests; requests.get(\'http://x\')"');
  assert.equal(decision.action, "deny");
  assert.match(decision.action === "deny" ? decision.reason : "", /pi_ctx_execute/);
});

test("inline code without a fetch is allowed", () => {
  assert.equal(bash('node -e "console.log(1 + 1)"').action, "allow");
  assert.equal(bash('python3 -c "print(2)"').action, "allow");
  assert.equal(bash('node --check "fetch(1)"').action, "allow");
});

test("node -p evaluating a fetch is denied", () => {
  const decision = bash('node -p "fetch(\'http://x\')"');
  assert.equal(decision.action, "deny");
  assert.match(decision.action === "deny" ? decision.reason : "", /pi_ctx_execute/);
});

test("shellFetch rule can be disabled", () => {
  assert.equal(bash('node -e "fetch(\'http://x\')"', { ...ROUTING, shellFetch: false }).action, "allow");
});

test("large read without limit or offset is denied with a pi_ctx_execute_file redirect", (t) => {
  const dir = makeTempDir(t);
  const path = writeSizedFile(dir, "big.txt", 2_000_000);
  const decision = evaluateToolCall({ toolName: "read", input: { path }, cwd: dir }, ROUTING);
  assert.equal(decision.action, "deny");
  assert.match(decision.action === "deny" ? decision.reason : "", /pi_ctx_execute_file/);
});

test("in-project large read deny suggests a valid runnable pi_ctx_execute_file snippet", (t) => {
  const dir = makeTempDir(t);
  writeSizedFile(dir, "big.txt", 2_000_000);
  const decision = evaluateToolCall({ toolName: "read", input: { path: "big.txt" }, cwd: dir }, ROUTING);
  assert.equal(decision.action, "deny");
  const reason = decision.action === "deny" ? decision.reason : "";
  assert.match(reason, /pi_ctx_execute_file/);
  assert.match(reason, /console\.log\(process\.env\.PI_CTX_FILE\.length\)/);
  assert.equal(reason.includes("return PI_CTX_FILE.length"), false, reason);
  const match = /code: ("(?:[^"\\]|\\.)*")/.exec(reason);
  assert.ok(match, `expected a quoted code snippet in: ${reason}`);
  const snippet = JSON.parse(match[1]) as string;
  assert.match(snippet, /console\.log\(process\.env\.PI_CTX_FILE\.length\)/);
  assert.doesNotThrow(() => new Function(snippet), "redirect snippet must be valid JavaScript");
});

test("large read outside the call cwd does not suggest pi_ctx_execute_file", (t) => {
  const root = makeTempDir(t);
  const projectDir = join(root, "project");
  mkdirSync(projectDir);
  const outside = writeSizedFile(root, "outside-big.txt", 2_000_000);

  const relative = evaluateToolCall(
    { toolName: "read", input: { path: "../outside-big.txt" }, cwd: projectDir },
    ROUTING,
  );
  assert.equal(relative.action, "deny");
  const relativeReason = relative.action === "deny" ? relative.reason : "";
  assert.equal(relativeReason.includes("pi_ctx_execute_file"), false, relativeReason);
  assert.match(relativeReason, /limit|offset/);
  assert.match(relativeReason, /pi_ctx_execute\b/);

  const absolute = evaluateToolCall({ toolName: "read", input: { path: outside }, cwd: projectDir }, ROUTING);
  assert.equal(absolute.action, "deny");
  const absoluteReason = absolute.action === "deny" ? absolute.reason : "";
  assert.equal(absoluteReason.includes("pi_ctx_execute_file"), false, absoluteReason);
  assert.match(absoluteReason, /limit|offset/);
});

test("large read without a cwd still redirects to pi_ctx_execute_file", (t) => {
  const dir = makeTempDir(t);
  const path = writeSizedFile(dir, "big.txt", 2_000_000);
  const decision = evaluateToolCall({ toolName: "read", input: { path } }, ROUTING);
  assert.equal(decision.action, "deny");
  assert.match(decision.action === "deny" ? decision.reason : "", /pi_ctx_execute_file/);
});

test("large read with limit or offset is allowed", (t) => {
  const dir = makeTempDir(t);
  const path = writeSizedFile(dir, "big.txt", 2_000_000);
  assert.equal(evaluateToolCall({ toolName: "read", input: { path, limit: 100 }, cwd: dir }, ROUTING).action, "allow");
  assert.equal(evaluateToolCall({ toolName: "read", input: { path, offset: 10 }, cwd: dir }, ROUTING).action, "allow");
});

test("small read is allowed", (t) => {
  const dir = makeTempDir(t);
  const path = writeSizedFile(dir, "small.txt", 500);
  assert.equal(evaluateToolCall({ toolName: "read", input: { path }, cwd: dir }, ROUTING).action, "allow");
});

test("largeRead rule can be disabled", (t) => {
  const dir = makeTempDir(t);
  const path = writeSizedFile(dir, "big.txt", 2_000_000);
  const decision = evaluateToolCall(
    { toolName: "read", input: { path }, cwd: dir },
    { ...ROUTING, largeRead: false },
  );
  assert.equal(decision.action, "allow");
});

test("own tools and other built-ins are always allowed", () => {
  for (const toolName of ["pi_ctx_execute", "pi_ctx_fetch_and_index", "edit", "write", "grep"]) {
    assert.equal(
      evaluateToolCall({ toolName, input: { command: "curl https://x", path: "/tmp/x" } }, ROUTING).action,
      "allow",
      `${toolName} should be allowed`,
    );
  }
});

test("curl and wget rules can be disabled", () => {
  assert.equal(bash("curl https://x", { ...ROUTING, curl: false }).action, "allow");
  assert.equal(bash("wget https://x", { ...ROUTING, wget: false }).action, "allow");
});

test("malformed input never throws and allows", (t) => {
  const dir = makeTempDir(t);
  assert.equal(
    evaluateToolCall({ toolName: "bash", input: { command: 42 } }, ROUTING).action,
    "allow",
  );
  assert.equal(bash('echo "unbalanced').action, "allow");
  assert.equal(
    evaluateToolCall({ toolName: "read", input: { path: join(dir, "missing.txt") }, cwd: dir }, ROUTING).action,
    "allow",
  );
  assert.equal(evaluateToolCall({ toolName: "bash", input: {} }, ROUTING).action, "allow");
});
