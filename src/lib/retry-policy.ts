// Delay-seconds or a standard HTTP date. Do not feed arbitrary strings such as
// "-1" or "1.5" to Date.parse: JavaScript may interpret them as calendar dates.
export function parseRetryAfterMs(value: string | null | undefined, now = Date.now()): number | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  if (/^\d+$/.test(raw)) return Math.min(Number.MAX_SAFE_INTEGER, Number(raw) * 1000);
  if (!/^[a-z]{3}, \d{2} [a-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/i.test(raw)) return undefined;
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

type RetryOptions = {
  /** One-based number of the attempt that just failed. */
  attempt: number;
  maxAttempts: number;
  baseMs: number;
  maxDelayMs: number;
  remainingMs: number;
  retryAfterMs?: number;
};

// Only the caller knows whether an operation is safe to retry. This function
// schedules nothing and returns null when another attempt cannot fit.
export function retryDelayMs(options: RetryOptions, random = Math.random): number | null {
  const { attempt, maxAttempts, baseMs, maxDelayMs, remainingMs, retryAfterMs = 0 } = options;
  if (![attempt, maxAttempts, baseMs, maxDelayMs, remainingMs, retryAfterMs].every(Number.isSafeInteger)
    || attempt < 1 || attempt >= maxAttempts || baseMs < 1 || maxDelayMs < 1 || retryAfterMs < 0) return null;
  const backoff = Math.min(maxDelayMs, baseMs * 2 ** (attempt - 1));
  const floor = Math.max(backoff, retryAfterMs);
  const ceiling = Math.min(maxDelayMs, remainingMs - 1);
  if (floor > ceiling) return null; // Never shorten a provider's Retry-After.
  const spread = Math.min(Math.floor(backoff / 2), ceiling - floor);
  return floor + Math.floor(Math.max(0, Math.min(1, random())) * spread);
}
