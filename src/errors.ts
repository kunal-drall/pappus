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
 * A network failure reaching a service Pappus relies on (Horizon, Soroban RPC, an anchor):
 * fetch could not connect or timed out, or the Stellar SDK's HTTP client failed. Nothing in
 * Pappus broke, and the same request can be tried again.
 */
export function isUpstreamFailure(error: unknown): boolean {
  const e = error as { name?: unknown; message?: unknown } | null;
  if (!e || typeof e !== 'object') return false;
  if (e.name === 'TimeoutError' || e.name === 'AbortError' || e.name === 'AxiosError') return true;
  return e.name === 'TypeError' && e.message === 'fetch failed';
}
