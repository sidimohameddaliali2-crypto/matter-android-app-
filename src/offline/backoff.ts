export const BACKOFF_BASE_MS = 5000;
export const BACKOFF_CAP_MS = 15 * 60 * 1000;

/**
 * Exponential delay with equal jitter. Attempt 1 is 2.5s–5s, then doubles,
 * and never exceeds 15 minutes. `randomUnit` is 0..1.
 */
export function backoffDelayMs(attempts: number, randomUnit: number): number {
  const step = Math.max(1, Math.floor(attempts));
  const exponential = BACKOFF_BASE_MS * 2 ** (step - 1);
  const capped = Math.min(BACKOFF_CAP_MS, exponential);
  const unit = Math.min(1, Math.max(0, randomUnit));
  const factor = 0.5 + 0.5 * unit;
  return Math.round(capped * factor);
}

export function isRetryableSyncError(error: { retryable?: boolean; response?: { status?: number }; status?: number } | null | undefined): boolean {
  if (error?.retryable === false) return false;
  const status = error?.response?.status || error?.status;
  return !status || status === 408 || status === 429 || status >= 500;
}
