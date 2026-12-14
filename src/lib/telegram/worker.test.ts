import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processTelegramOrder, processTelegramStatus } from "./worker";

const db = vi.hoisted(() => ({
  findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn(), order: vi.fn(), transaction: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { $transaction: db.transaction, telegramOrderJob: db, telegramOrderStatusJob: db, order: { findUnique: db.order } },
}));
vi.mock("@/lib/diagnostics", () => ({ writeDiagnostic: vi.fn() }));
vi.mock("./config", () => ({ getTelegramConfig: async () => ({ enabled: true, revision: "qa", token: "fixture", chatId: "7" }) }));

const row = { id: "status", orderId: "order", revision: "qa", kind: "CANCELED", attempts: 0 };
const chat = () => Response.json({ ok: true, result: { id: 7, type: "group" } });
const failed = (seconds: number) => Response.json({ ok: false, parameters: { retry_after: seconds } }, { status: 429, headers: { "Retry-After": "90" } });
const last = () => db.updateMany.mock.calls.at(-1)?.[0].data;

describe.each([["order", processTelegramOrder], ["cancellation", processTelegramStatus]] as const)("Telegram %s retries", (kind, processJob) => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://sidzen.shop");
    vi.spyOn(Math, "random").mockReturnValue(0);
    db.transaction.mockImplementation(work => work({ $executeRaw: vi.fn(), telegramOrderJob: db, telegramOrderStatusJob: db }));
    db.order.mockResolvedValue({ id: "order", status: kind === "order" ? "NEW" : "CANCELED" });
    db.findFirst.mockResolvedValue({ ...row, createdAt: new Date() });
    db.update.mockResolvedValue({ ...row, attempts: 1, createdAt: new Date(), leaseToken: "qa" });
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.useRealTimers(); });

  it.each([60, 120])("defers an explicitly rejected send for the larger of Retry-After and %i seconds", async seconds => {
    const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(chat()).mockResolvedValueOnce(failed(seconds));
    await processJob(transport);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(last()).toMatchObject({ status: "PENDING", errorCode: "rate", availableAt: new Date(Date.now() + Math.max(90, seconds) * 1000) });
  });
  it("only retries a failed preflight and applies exponential backoff", async () => {
    db.update.mockResolvedValue({ ...row, attempts: 3, createdAt: new Date() });
    const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("", { status: 503 }));
    await processJob(transport);
    expect(transport).toHaveBeenCalledOnce();
    expect(last()).toMatchObject({ status: "PENDING", availableAt: new Date(Date.now() + 120_000) });
  });
  it.each([429, 502, 503])("does not automatically repeat an ambiguous HTTP %i send", async status => {
    const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(chat()).mockResolvedValueOnce(Response.json({}, { status }));
    await processJob(transport);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(last()).toMatchObject({ status: "UNCERTAIN", errorCode: "uncertain" });
  });
  it.each([[5, 60], [1, 3601]])("stops after %i attempts or an excessive provider wait (%i s)", async (attempts, seconds) => {
    db.update.mockResolvedValue({ ...row, attempts, createdAt: new Date() });
    await processJob(vi.fn<typeof fetch>().mockResolvedValueOnce(chat()).mockResolvedValueOnce(failed(seconds)));
    expect(last()).toMatchObject({ status: "FAILED", errorCode: "rate" });
  });
  it("does not dispatch an expired retry after worker downtime", async () => {
    db.findFirst.mockResolvedValue({ ...row, attempts: 2, createdAt: new Date(Date.now() - 4 * 3600_000) });
    const transport = vi.fn<typeof fetch>();
    await processJob(transport);
    expect(transport).not.toHaveBeenCalled();
    expect(db.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "FAILED" } }));
  });
});
