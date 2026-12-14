import { describe, expect, it } from "vitest";
import { parseRetryAfterMs, retryDelayMs } from "./retry-policy";

describe("bounded retry delays", () => {
  const options = { attempt: 1, maxAttempts: 5, baseMs: 500, maxDelayMs: 3000, remainingMs: 9000 };

  it("accepts delay-seconds and HTTP dates without mistaking invalid numbers for dates", () => {
    const now = Date.UTC(2024, 0, 1);
    expect(parseRetryAfterMs(" 42 ")).toBe(42_000);
    expect(parseRetryAfterMs("0")).toBe(0);
    expect(parseRetryAfterMs("Mon, 01 Jan 2024 00:01:00 GMT", now)).toBe(60_000);
    expect(parseRetryAfterMs("Mon, 01 Jan 2024 00:01:00 GMT", now + 80_000)).toBe(0);
    for (const raw of ["", null, undefined, "-1", "3.5", "invalid"]) expect(parseRetryAfterMs(raw)).toBeUndefined();
    expect(retryDelayMs({ ...options, retryAfterMs: parseRetryAfterMs("9".repeat(400)) })).toBeNull();
  });

  it("doubles the delay, spreads it and stops at the cap and final attempt", () => {
    const delays = (r: number) => [1, 2, 3, 4, 5].map(attempt => retryDelayMs({ ...options, attempt }, () => r));
    expect(delays(0)).toEqual([500, 1000, 2000, 3000, null]);
    expect(delays(0.5)).toEqual([625, 1250, 2500, 3000, null]);
    expect(delays(1)).toEqual([750, 1500, 3000, 3000, null]);
  });

  it("never truncates the provider's minimum or schedules past the budget", () => {
    expect(retryDelayMs({ ...options, retryAfterMs: 2300 }, () => 0)).toBe(2300);
    expect(retryDelayMs({ ...options, retryAfterMs: 2300, remainingMs: 2400 }, () => 1)).toBe(2399);
    for (const invalid of [{ retryAfterMs: 3001 }, { remainingMs: 500 }, { retryAfterMs: 1200, remainingMs: 1200 },
      { attempt: 0 }, { attempt: 6 }, { remainingMs: NaN }, { retryAfterMs: Infinity }]) {
      expect(retryDelayMs({ ...options, ...invalid })).toBeNull();
    }
  });
});
