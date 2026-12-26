import { redactToken } from './errors.js';

/**
 * Debug diagnostics sink enabled by the global `--verbose` flag.
 *
 * Messages describe what the CLI is doing (resolved network, RPC method names,
 * attempt numbers, durations). Callers must never pass secrets: secret seeds
 * are never logged, and session tokens are redacted defensively here too.
 */
export interface Logger {
  debug(message: string): void;
}

/** The default logger: discards everything, so stdout/stderr stay unchanged. */
export const noopLogger: Logger = {
  debug(): void {},
};

/** Logger that writes `debug: <message>` lines through `write` (stderr in the CLI). */
export function createDebugLogger(write: (line: string) => void): Logger {
  return {
    debug(message: string): void {
      write(`debug: ${redactToken(message)}`);
    },
  };
}

/**
 * Reduces an RPC URL to its origin for logging. Credentials, paths and query
 * strings are dropped because hosted RPC providers often embed API keys there.
 */
export function redactUrl(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '<invalid url>';
  }
}

/** Milliseconds elapsed since `start` (from `performance.now()`), rounded. */
export function elapsedMs(start: number): number {
  return Math.round(performance.now() - start);
}
