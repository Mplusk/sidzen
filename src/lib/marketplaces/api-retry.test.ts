import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiJson } from "./api";

const connection = { accountId: "1", clientId: "1", name: "Fixture", secret: "fixture", checkedAt: "2030-01-01" };
const catalog = "https://api-seller.ozon.ru/v3/product/list";
const wb = "https://content-api.wildberries.ru/content/v2/get/cards/list";
const temporary = (status: number, wait: string) => new Response("", { status, headers: { "Retry-After": wait } });

describe("marketplace catalog read retries", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2024, 0, 1) });
    vi.spyOn(Math, "random").mockReturnValue(0);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it.each([catalog, wb])("keeps the original read after a long provider delay on %s", async url => {
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(temporary(429, "Mon, 01 Jan 2024 00:00:20 GMT"))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const result = apiJson(url, connection, "POST", { limit: 3 }, transport);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(transport).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ ok: true });
    expect(transport.mock.calls.map(([, options]) => options?.body)).toEqual(['{"limit":3}', '{"limit":3}']);
  });

  it("caps each fetch by the shared deadline, including backoff", async () => {
    const timeouts: number[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
      const controller = new AbortController();
      timeouts.push(ms);
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    const transport = vi.fn<typeof fetch>().mockImplementation(async (_, init) => new Promise<Response>((_, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
    }));
    const result = expect(apiJson(catalog, connection, "POST", {}, transport)).rejects.toThrow("remote");
    await vi.advanceTimersByTimeAsync(45_000);
    await result;
    expect(timeouts).toEqual([20_000, 20_000, 3500]);
  });

  it("stops after three transient failures, even with ample budget", async () => {
    const transport = vi.fn<typeof fetch>().mockImplementation(async () => temporary(503, "0"));
    const result = expect(apiJson("https://common-api.wildberries.ru/api/v1/seller-info", connection, "GET", undefined, transport)).rejects.toThrow("remote");
    await vi.advanceTimersByTimeAsync(1500);
    await result;
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it.each([401, 403, 400, 429, 502])("never resends an unclassified POST after HTTP %i", async status => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(temporary(status, "1"));
    await expect(apiJson("https://api-seller.ozon.ru/not-a-catalog-read", connection, "POST", {}, transport)).rejects.toThrow();
    expect(transport).toHaveBeenCalledOnce();
  });
  it("rejects a wait beyond the deadline without truncating it", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(temporary(429, "120"));
    await expect(apiJson(catalog, connection, "POST", {}, transport)).rejects.toThrow("rate");
    expect(transport).toHaveBeenCalledOnce();
  });
});
