import { OzonDeliveryClient, OzonDeliveryError } from "./ozon-client";
import { retryDelayMs } from "@/lib/retry-policy";

// One budget for OAuth, PVZ info, recipient check, quote, redirects and retries.
// Only quote reads are allowed by this client; mutations keep their existing queue.
export const OZON_QUOTE_BUDGET_MS = 45_000;
export async function retryOzonQuote<T>(credentials: { clientId: string; clientSecret: string }, work: (api: OzonDeliveryClient) => Promise<T>) {
  const deadline = Date.now() + OZON_QUOTE_BUDGET_MS;
  const api = new OzonDeliveryClient(credentials, fetch, deadline);
  for (let attempts = 1; ; attempts++) {
    try { return { value: await work(api), attempts }; }
    catch (error) {
      if (!(error instanceof OzonDeliveryError)) throw error;
      error.attempts = attempts;
      // Give an unexplained provider rejection a little time to recover, while
      // retaining the same total budget and the three-attempt limit.
      if (error.code !== "transport" && !error.retryable) throw error;
      const delay = retryDelayMs({
        attempt: attempts, maxAttempts: 3, baseMs: error.checkoutFailure === "provider-rejection" ? 2000 : 500,
        maxDelayMs: OZON_QUOTE_BUDGET_MS, remainingMs: deadline - Date.now(), retryAfterMs: error.retryAfterMs,
      });
      if (delay === null) throw error;
      await new Promise<void>(resolve => setTimeout(resolve, delay));
      if (Date.now() >= deadline) throw error;
    }
  }
}
