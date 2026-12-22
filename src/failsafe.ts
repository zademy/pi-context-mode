let reporter: ((label: string, err: unknown) => void) | null = null;

/**
 * Install a process-wide sink for every fail-safe failure (the extension's
 * day log). Pass null to remove it.
 */
export function setFailSafeReporter(next: ((label: string, err: unknown) => void) | null): void {
  reporter = next;
}

/** Mirror one line to stderr when `PI_CONTEXT_MODE_DEBUG=1`; never throws. */
export function debugStderr(message: string): void {
  try {
    if (process.env.PI_CONTEXT_MODE_DEBUG === "1") {
      process.stderr.write(`[pi-context-mode] ${message}\n`);
    }
  } catch {
    // Error reporting must never break a turn.
  }
}

export async function failSafe<T>(
  label: string,
  fn: () => Promise<T> | T,
  onError?: (label: string, err: unknown) => void,
): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    reportError(label, err, onError);
    return undefined;
  }
}

function reportError(label: string, err: unknown, onError?: (label: string, err: unknown) => void): void {
  // Each sink is isolated: one that fails must not stop the others.
  if (reporter !== null) {
    try {
      reporter(label, err);
    } catch {
      // A broken reporter must never break a turn.
    }
  }
  try {
    if (onError) {
      onError(label, err);
      return;
    }
    debugStderr(`${label} failed: ${formatError(err)}`);
  } catch {
    // Error reporting must never break a turn.
  }
}

function formatError(err: unknown): string {
  if (err instanceof Error) {
    return err.stack ?? `${err.name}: ${err.message}`;
  }
  return String(err);
}
