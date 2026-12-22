import { test } from "node:test";
import assert from "node:assert/strict";
import { failSafe, setFailSafeReporter } from "../src/failsafe.ts";

test("an installed reporter receives every failure, runs beside a per-call onError, and can never escape", async () => {
  const seen: Array<[string, unknown]> = [];
  setFailSafeReporter((label, err) => seen.push([label, err]));
  try {
    await failSafe("tool_call", () => {
      throw new Error("one");
    });
    await failSafe("message_end", async () => {
      throw new Error("two");
    });
    const perCall: string[] = [];
    await failSafe(
      "tool_result",
      () => {
        throw new Error("three");
      },
      (label) => perCall.push(label),
    );
    assert.deepEqual(
      seen.map(([label, err]) => [label, (err as Error).message]),
      [
        ["tool_call", "one"],
        ["message_end", "two"],
        ["tool_result", "three"],
      ],
    );
    assert.deepEqual(perCall, ["tool_result"], "a per-call onError still runs");

    setFailSafeReporter(() => {
      throw new Error("the reporter itself failed");
    });
    assert.equal(
      await failSafe("x", () => {
        throw new Error("four");
      }),
      undefined,
      "a broken reporter must not break the fail-safe",
    );
  } finally {
    setFailSafeReporter(null);
  }
});

test("failSafe returns the value of a sync function", async () => {
  assert.equal(await failSafe("x", () => 1), 1);
});

test("failSafe returns the value of an async function", async () => {
  assert.equal(await failSafe("x", async () => "ok"), "ok");
});

test("failSafe catches a sync throw, returns undefined and calls onError", async () => {
  const boom = new Error("boom");
  const calls: Array<[string, unknown]> = [];
  const result = await failSafe(
    "x",
    () => {
      throw boom;
    },
    (label, err) => calls.push([label, err]),
  );
  assert.equal(result, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "x");
  assert.equal(calls[0][1], boom);
});

test("failSafe resolves to undefined on async rejection and never rejects", async () => {
  const boom = new Error("async-boom");
  const calls: Array<[string, unknown]> = [];
  const result = await failSafe(
    "async-op",
    async () => {
      throw boom;
    },
    (label, err) => calls.push([label, err]),
  );
  assert.equal(result, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "async-op");
  assert.equal(calls[0][1], boom);
});

test("failure in onError does not escape failSafe", async () => {
  const result = await failSafe(
    "x",
    () => {
      throw new Error("boom");
    },
    () => {
      throw new Error("onError-boom");
    },
  );
  assert.equal(result, undefined);
});

test("default onError writes to stderr only when PI_CONTEXT_MODE_DEBUG=1", async () => {
  const writes: string[] = [];
  const originalWrite = process.stderr.write;
  const previousDebug = process.env.PI_CONTEXT_MODE_DEBUG;
  process.stderr.write = ((chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    delete process.env.PI_CONTEXT_MODE_DEBUG;
    await failSafe("quiet-op", () => {
      throw new Error("boom");
    });
    process.env.PI_CONTEXT_MODE_DEBUG = "1";
    await failSafe("loud-op", () => {
      throw new Error("boom");
    });
  } finally {
    process.stderr.write = originalWrite;
    if (previousDebug === undefined) {
      delete process.env.PI_CONTEXT_MODE_DEBUG;
    } else {
      process.env.PI_CONTEXT_MODE_DEBUG = previousDebug;
    }
  }
  assert.equal(
    writes.some((entry) => entry.includes("quiet-op")),
    false,
  );
  assert.equal(
    writes.some((entry) => entry.includes("loud-op")),
    true,
  );
});
