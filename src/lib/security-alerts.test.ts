import { beforeEach, expect, it, vi } from "vitest";
import type { SecurityStatsResult } from "./security-stats";
const m = vi.hoisted(() => ({ value: undefined as unknown, send: vi.fn(), config: vi.fn(), upsert: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { $transaction: async (fn: (tx: unknown) => unknown) => fn({ $executeRaw: vi.fn(), siteSetting: { findUnique: async () => ({ value: m.value }), upsert: m.upsert } }) } }));
vi.mock("@/lib/telegram/config", () => ({ getTelegramConfig: m.config }));
vi.mock("@/lib/telegram/client", () => ({ sendTelegram: m.send }));
import { processSecurityAlerts } from "./security-alerts";
const start = Date.parse("2026-12-01T10:00:00Z");
function sample(now: number, patch: Record<string, number | string> = {}): SecurityStatsResult {
  return { status: "ok", data: { version: 1, updatedAt: new Date(now).toISOString(), mode: "monitor", crs: "monitor", uptimeSeconds: 100, requests: 100, blocked: 0, crsBlocked: 0, crsObserved: 0, scannerSignals: 0, scannerBans: 0, scannerDenied: 0, rateLimited: 0, rateByGroup: {}, engineErrors: 0, timeouts: 0, saturated: 0, ...patch } } as SecurityStatsResult;
}
beforeEach(() => { m.value = undefined; m.send.mockReset().mockResolvedValue(undefined); m.upsert.mockReset().mockImplementation(async ({ update }: { update: { value: unknown } }) => { m.value = update.value; }); m.config.mockResolvedValue({ enabled: true, checkedAt: "2026-01-01", token: "fixture", chatId: "1" }); });
it("sends on a spike, then suppresses repeats even after an uncertain failure", async () => {
  const run = (now: number, data: SecurityStatsResult) => processSecurityAlerts({ now, read: async () => data });
  await run(start, sample(start));
  m.send.mockRejectedValueOnce(new Error("timeout"));
  await expect(run(start + 60000, sample(start + 60000, { uptimeSeconds: 160, requests: 800, blocked: 150 }))).rejects.toThrow("timeout");
  expect(m.send).toHaveBeenCalledTimes(1);
  expect(m.send.mock.calls[0][1]).toContain("700/мин");
  expect(m.send.mock.calls[0][1]).toContain("150/мин");
  await run(start + 120000, sample(start + 120000, { uptimeSeconds: 220, requests: 1500, blocked: 300 }));
  expect(m.send).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(m.value)).not.toContain("fixture");
});
it("groups scanner, rate and inspection anomalies without sending visitor data", async () => {
  await processSecurityAlerts({ now: start, read: async () => sample(start) });
  const now = start + 120_000;
  await processSecurityAlerts({ now, read: async () => sample(now, {
    uptimeSeconds: 220, scannerSignals: 60, scannerBans: 20, rateLimited: 100, engineErrors: 20, ip: "192.0.2.1",
  }) });
  expect(m.send).toHaveBeenCalledOnce();
  const message = m.send.mock.calls[0][1];
  for (const part of ["Сканеры", "30/мин", "50/мин", "Ошибки", "10/мин"]) expect(message).toContain(part);
  expect(message).not.toContain("192.0.2.1");
  expect(JSON.stringify(m.value)).not.toContain("192.0.2.1");
});
it("does not write unchanged state on repeated reads", async () => {
  const data = sample(start);
  await processSecurityAlerts({ now: start, read: async () => data });
  await processSecurityAlerts({ now: start + 30000, read: async () => data });
  expect(m.upsert).toHaveBeenCalledTimes(1);
});
it("notifies offline after grace, with cooldown, and treats restart as a new baseline", async () => {
  const absent: SecurityStatsResult = { status: "unavailable", data: null };
  await processSecurityAlerts({ now: start, read: async () => absent });
  await processSecurityAlerts({ now: start + 180000, read: async () => absent });
  await processSecurityAlerts({ now: start + 240000, read: async () => absent });
  expect(m.send).toHaveBeenCalledTimes(1);
  await processSecurityAlerts({ now: start + 300000, read: async () => sample(start + 300000, { uptimeSeconds: 5, requests: 5 }) });
  expect(m.send).toHaveBeenCalledTimes(1);
});
it("does not send or create state when Telegram is not enabled", async () => {
  m.config.mockResolvedValue({ enabled: false });
  await processSecurityAlerts({ now: start, read: async () => ({ status: "offline", data: null }) });
  expect(m.value).toBeUndefined(); expect(m.send).not.toHaveBeenCalled();
});
