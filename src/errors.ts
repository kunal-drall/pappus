/** An error the API reports to callers with a stable code and HTTP status. */
export class PappusError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: unknown;

  constructor(code: string, message: string, status = 400, details?: unknown) {
    super(message);
    this.name = 'PappusError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/**
 * A failure of a service Pappus relies on (Horizon, Soroban RPC, an anchor): fetch could
 * not connect or timed out, the Stellar SDK's HTTP client failed, or Soroban RPC answered
 * with a JSON-RPC error (which the SDK throws as the bare `{ code, message }` object).
 * Nothing in Pappus broke, and the same request can be tried again.
 */
export function isUpstreamFailure(error: unknown): boolean {
  const e = error as { name?: unknown; message?: unknown; code?: unknown } | null;
  if (!e || typeof e !== 'object') return false;
  if (e.name === 'TimeoutError' || e.name === 'AbortError' || e.name === 'AxiosError') return true;
  if (!(error instanceof Error) && typeof e.code === 'number' && typeof e.message === 'string') return true;
  return e.name === 'TypeError' && e.message === 'fetch failed';
}

/** An error for a log line: the stack of an Error, the JSON of any other object. */
export function describeError(error: unknown): string {
  if (error instanceof Error) return String(error.stack ?? error.message);
  if (error && typeof error === 'object') {
    try {
      return JSON.stringify(error).slice(0, 2000);
    } catch {
      return String(error);
    }
  }
  return String(error);
}
