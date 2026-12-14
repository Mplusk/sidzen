import { beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ transaction: vi.fn(), find: vi.fn(), pending: vi.fn(), limit: vi.fn(), update: vi.fn(), orderUpdate: vi.fn(), orderUpdateOne: vi.fn(), audit: vi.fn(), settleUpdate: vi.fn(), cancelOzon: vi.fn(), cancelCdek: vi.fn(), release: vi.fn(), restore: vi.fn(), lockCartProducts: vi.fn(), restoreCart: vi.fn(), removeReturned: vi.fn(), cancelNotice: vi.fn(), lateNotice: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { $transaction: m.transaction, payment: { findFirst: m.pending } } }));
vi.mock("@/lib/privacy", () => ({ operatorReady: async () => true }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: m.limit }));
vi.mock("@/lib/stock-reservations", () => ({ releaseUnsentStock: m.release }));
vi.mock("@/lib/late-order-stock", () => ({ restoreExpiredOrderStock: m.restore }));
vi.mock("@/lib/order-cart-restore", () => ({ lockOrderProductsForCartReturn: m.lockCartProducts, returnOrderToCart: m.restoreCart, removeUnchangedReturnedItems: m.removeReturned }));
vi.mock("@/lib/telegram/status", () => ({ queueTelegramCancellation: m.cancelNotice, queueTelegramLatePayment: m.lateNotice }));
import { applyYooKassaPayment, createYooKassaPayment, recoverUnboundYooKassaPayment } from "./payments";
import { encryptSecret } from "@/lib/integration-secrets";

const payment = { id: "payment", provider: "yookassa-online", orderId: "order", externalId: null, amount: 240, status: "PENDING", paidAt: null, payload: { version: 1, shopId: "123", firstAttemptAt: "2026-11-03T12:00:00.000Z", request: "encrypted" }, order: { id: "order", kind: "ORDER", status: "AWAITING_PAYMENT", total: 240, currency: "RUB", deletedAt: null, reservationExpiredAt: null } };
const remote = { id: "28646d50-000f-5000-a000-1fe4f81e5e88", status: "succeeded" as const, paid: true, test: false, amount: { value: "240.00", currency: "RUB" as const }, metadata: { orderId: "order", paymentId: "payment" }, recipient: { account_id: "123" }, receipt_registration: "succeeded" as const };
describe("verified YooKassa payment", () => {
  beforeEach(() => {
    vi.resetAllMocks(); m.find.mockResolvedValue(payment); m.limit.mockReturnValue({ allowed: true }); m.release.mockResolvedValue(true); m.orderUpdate.mockResolvedValue({ count: 1 });
    m.transaction.mockImplementation(callback => callback({ $executeRaw: vi.fn(), payment: { findUnique: m.find, update: m.update }, order: { updateMany: m.orderUpdate, update: m.orderUpdateOne }, auditLog: { create: m.audit }, yooKassaSettlement: { updateMany: m.settleUpdate }, ozonDeliveryJob: { updateMany: m.cancelOzon }, cdekDeliveryJob: { updateMany: m.cancelCdek } }));
  });
  it("never retries a payment POST inline and preserves the exact stored request and key on reconciliation", async () => {
    vi.stubEnv("INTEGRATION_ENCRYPTION_KEY", "synthetic-unit-test");
    const transport = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected payment retry"))
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce(new Response("", { status: 503, headers: { "Retry-After": "1" } }));
    try {
      const body = JSON.stringify({ amount: remote.amount, metadata: remote.metadata });
      const payload = { ...payment.payload, firstAttemptAt: new Date().toISOString(), request: encryptSecret(body, "yookassa.payment:payment") };
      const config = { enabled: true, checkedAt: new Date().toISOString(), receiptsConfirmed: true, shopId: "123", secret: encryptSecret("fixture", "integrations.yookassa-online") };
      m.transaction.mockImplementation(work => work({
        $executeRaw: vi.fn(), siteSetting: { findUnique: async () => ({ value: config }) },
        order: { findUniqueOrThrow: async () => ({ ...payment.order, payment: { ...payment, payload } }) },
      }));
      await expect(createYooKassaPayment(payment.orderId)).rejects.toThrow("timeout");
      expect(transport).toHaveBeenCalledOnce();
      await expect(createYooKassaPayment(payment.orderId)).rejects.toThrow("payment-provider-503");
      expect(transport).toHaveBeenCalledTimes(2);
      for (const [, init] of transport.mock.calls) expect(init).toMatchObject({ method: "POST", body, headers: { "Idempotence-Key": payment.id } });
    } finally { transport.mockRestore(); vi.unstubAllEnvs(); }
  });
  it("does not apply a second late-payment recovery or notification on repeated delivery", async () => {
    m.find.mockResolvedValue({ ...payment, status: "PAID", externalId: remote.id, paidAt: new Date(), order: { ...payment.order, status: "PAID", reservationExpiredAt: new Date() } });
    await applyYooKassaPayment(remote);
    expect(m.restore).not.toHaveBeenCalled();
    expect(m.lateNotice).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });
  it("does not contact the provider for unknown webhooks without an unbound payment or beyond the recovery limit", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    try {
      m.pending.mockResolvedValueOnce(null);
      await expect(recoverUnboundYooKassaPayment(remote.id)).rejects.toThrow("payment-state");
      m.pending.mockResolvedValueOnce({ id: "payment" }); m.limit.mockReturnValueOnce({ allowed: false });
      await expect(recoverUnboundYooKassaPayment(remote.id)).rejects.toThrow("payment-state");
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  });
  it("only marks an order paid from the verified provider response", async () => {
    await applyYooKassaPayment(remote);
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "PAID", externalId: remote.id, payload: expect.objectContaining({ receiptStatus: "succeeded" }) }) }));
    expect(m.orderUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "PAID", reservationExpiresAt: null, checkoutCartId: null } }));
  });
  it.each([true, false])("records a verified late payment and requires stock review only if recovery fails (%s)", async recovered => {
    m.find.mockResolvedValue({ ...payment, order: { ...payment.order, status: "CANCELED", reservationExpiredAt: new Date() } });
    m.restore.mockResolvedValue(recovered);
    await applyYooKassaPayment(remote);
    expect(m.restore).toHaveBeenCalledWith(expect.anything(), "order");
    expect(m.lateNotice).toHaveBeenCalledWith(expect.anything(), "order");
    expect(m.removeReturned).toHaveBeenCalledTimes(recovered ? 1 : 0);
    expect(m.orderUpdateOne).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "PAID", stockReviewRequired: !recovered }) }));
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "PAID" }) }));
  });
  it.each([{ recipient: { account_id: "other" } }, { amount: { value: "241.00", currency: "RUB" as const } }, { metadata: { orderId: "other", paymentId: "payment" } }])("rejects mismatched payment information", async change => {
    await expect(applyYooKassaPayment({ ...remote, ...change })).rejects.toThrow("payment-mismatch");
    expect(m.update).not.toHaveBeenCalled();
  });
  it("does not downgrade a paid order on a late pending response", async () => {
    m.find.mockResolvedValue({ ...payment, status: "PAID", externalId: remote.id, paidAt: new Date() });
    await applyYooKassaPayment({ ...remote, status: "pending", paid: false });
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "PAID" }) }));
  });
  it("does not revive a canceled order after its stock was released", async () => {
    m.find.mockResolvedValue({ ...payment, status: "CANCELED", externalId: remote.id });
    await applyYooKassaPayment(remote);
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "CANCELED" }) }));
    expect(m.orderUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ data: { status: "PAID" } }));
  });
  it("blocks settlement after a partial refund", async () => {
    m.find.mockResolvedValue({ ...payment, status: "PAID", externalId: remote.id });
    await applyYooKassaPayment({ ...remote, refunded_amount: { value: "10.00", currency: "RUB" } });
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ refundReviewRequired: true }) }));
    expect(m.settleUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "MANUAL_REVIEW" }) }));
  });
  it("cancels unsent carrier jobs when the verified payment is canceled", async () => {
    await applyYooKassaPayment({ ...remote, status: "canceled", paid: false });
    expect(m.release).toHaveBeenCalledWith(expect.anything(), "order");
    expect(m.restoreCart).toHaveBeenCalledWith(expect.anything(), payment.order);
    expect(m.cancelNotice).toHaveBeenCalledWith(expect.anything(), "order");
    expect(m.cancelOzon).toHaveBeenCalledOnce(); expect(m.cancelCdek).toHaveBeenCalledOnce();
  });
  it("never returns the same order to the cart on a repeated cancellation", async () => {
    m.find.mockResolvedValue({ ...payment, status: "CANCELED", order: { ...payment.order, status: "CANCELED" } });
    await applyYooKassaPayment({ ...remote, status: "canceled", paid: false });
    expect(m.restoreCart).not.toHaveBeenCalled();
  });
});
