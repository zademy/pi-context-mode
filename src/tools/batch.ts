import { evaluateToolCall } from "../routing.ts";
import { runCode } from "../sandbox.ts";
import type { ToolEnv, ToolResult } from "../types.ts";
import {
  captureNote,
  clampConcurrency,
  errorMessage,
  indexOutput,
  MISSING_SESSIONS_MESSAGE,
  MISSING_STORE_MESSAGE,
  normalizeQueries,
  runPool,
  toolError,
  truncateOutput,
} from "./execute.ts";
import { runSearch } from "./index.ts";

export interface BatchCommand {
  label?: string;
  command: string;
}

export interface BatchArgs {
  commands: Array<string | BatchCommand>;
  queries?: string[];
  concurrency?: number;
}

interface NormalizedCommand {
  label: string;
  command: string;
}

interface CommandOutcome {
  label: string;
  command: string;
  output: string;
  source: string | null;
}

const DEFAULT_CONCURRENCY = 4;

export async function runBatch(args: BatchArgs, env: ToolEnv, signal?: AbortSignal): Promise<ToolResult> {
  try {
    const input = args ?? ({} as BatchArgs);
    if (!env.store) {
      return toolError("pi_ctx_batch_execute", MISSING_STORE_MESSAGE);
    }
    const commands = normalizeCommands(input.commands);
    if (typeof commands === "string") {
      return toolError("pi_ctx_batch_execute", commands);
    }
    const queries = normalizeQueries(input.queries);
    if (queries.length > 0 && !env.sessions) {
      return toolError("pi_ctx_batch_execute", MISSING_SESSIONS_MESSAGE);
    }
    // Routing runs over every command before any process starts, so a denied
    // command aborts the call instead of half-running the batch.
    for (const cmd of commands) {
      const decision = evaluateToolCall(
        { toolName: "bash", input: { command: cmd.command }, cwd: env.projectDir },
        env.config.routing,
      );
      if (decision.action === "deny") {
        // The reason quotes the denied command for the model; the log gets a
        // fixed sentence instead.
        return { ...toolError("pi_ctx_batch_execute", decision.reason), summary: "a command was denied by routing" };
      }
    }

    const outcomes = await runPool(commands, clampConcurrency(input.concurrency, DEFAULT_CONCURRENCY), (cmd) =>
      runCommand(cmd, env, signal),
    );
    const body = outcomes
      .map((outcome) => {
        const note = outcome.source === null ? "" : `\n(indexed as source "${outcome.source}")`;
        return `## ${outcome.label}: ${outcome.command}\n${outcome.output}${note}`;
      })
      .join("\n\n");

    if (queries.length === 0) {
      return { text: body };
    }
    const search = await runSearch({ queries, sort: "relevance" }, env);
    return { text: `${body}\n\n## matches: ${queries.join(", ")}\n${search.text}` };
  } catch (err) {
    return toolError("pi_ctx_batch_execute", errorMessage(err));
  }
}

async function runCommand(cmd: NormalizedCommand, env: ToolEnv, signal?: AbortSignal): Promise<CommandOutcome> {
  try {
    const result = await runCode({
      language: "shell",
      code: cmd.command,
      cwd: env.projectDir,
      timeoutMs: env.config.sandboxTimeoutMs,
      signal,
      maxCaptureBytes: env.config.maxCaptureBytes,
    });
    const stdout = result.stdout.trimEnd();
    const lines = [stdout === "" ? "(no output)" : stdout];
    if (result.stderr.trim() !== "") {
      lines.push(`stderr: ${result.stderr.trimEnd()}`);
    }
    if (result.timedOut) {
      lines.push(`timed out after ${env.config.sandboxTimeoutMs}ms`);
    } else if (result.exitCode !== 0) {
      lines.push(`exit code ${result.exitCode}`);
    }
    const note = captureNote(result.capture);
    // The note goes after truncation so it survives a long body.
    const body = truncateOutput(lines.join("\n"), env.config.maxOutputBytes);
    const source = indexOutput(env, cmd.label, stdout, 0);
    return {
      label: cmd.label,
      command: cmd.command,
      output: note === "" ? body : `${body}\n${note.trimStart()}`,
      source,
    };
  } catch (err) {
    return { label: cmd.label, command: cmd.command, output: errorMessage(err), source: null };
  }
}

function normalizeCommands(commands: unknown): NormalizedCommand[] | string {
  if (!Array.isArray(commands) || commands.length === 0) {
    return "commands is required and must be a non-empty array";
  }
  const result: NormalizedCommand[] = [];
  for (const [index, entry] of commands.entries()) {
    if (typeof entry === "string") {
      if (entry.trim() === "") {
        return `command at index ${index} is empty`;
      }
      result.push({ label: uniqueLabel(result, index), command: entry });
      continue;
    }
    if (entry !== null && typeof entry === "object" && typeof (entry as BatchCommand).command === "string") {
      const command = (entry as BatchCommand).command;
      if (command.trim() === "") {
        return `command at index ${index} is empty`;
      }
      const rawLabel = (entry as BatchCommand).label;
      const label = typeof rawLabel === "string" && rawLabel.trim() !== "" ? rawLabel.trim() : uniqueLabel(result, index);
      result.push({ label, command });
      continue;
    }
    return `commands[${index}] must be a string or { label?, command }`;
  }
  return result;
}

function uniqueLabel(existing: NormalizedCommand[], index: number): string {
  const base = `cmd${index + 1}`;
  let label = base;
  let suffix = 1;
  while (existing.some((entry) => entry.label === label)) {
    suffix += 1;
    label = `${base}_${suffix}`;
  }
  return label;
}
