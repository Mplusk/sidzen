import { beforeEach, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ open: vi.fn(), data: "", close: vi.fn() }));
vi.mock("node:fs/promises", () => ({ open: m.open }));
import { getSecurityStats, getWafSnapshot } from "./security-stats";
const now = Date.parse("2026-12-01T10:00:00Z");
const valid = { version: 1, updatedAt: new Date(now).toISOString(), mode: "monitor", crs: "monitor", uptimeSeconds: 100, requests: 100, blocked: 0, crsBlocked: 0, crsObserved: 0, scannerSignals: 0, scannerBans: 0, scannerDenied: 0, rateLimited: 0, rateByGroup: {}, engineErrors: 0, timeouts: 0, saturated: 0 };
beforeEach(() => {
  m.data = JSON.stringify(valid); m.close.mockReset().mockResolvedValue(undefined);
  m.open.mockReset().mockImplementation(async () => ({ stat: async () => ({ size: Buffer.byteLength(m.data), isFile: () => true }), read: async (target: Buffer) => ({ bytesRead: target.write(m.data) }), close: m.close }));
});
it("accepts bounded aggregates and reports offline or stale snapshots", async () => {
  expect((await getSecurityStats(now)).status).toBe("ok");
  m.data = JSON.stringify({ ...valid, mode: "offline" }); expect((await getSecurityStats(now)).status).toBe("offline");
  expect((await getSecurityStats(now + 180001)).status).toBe("stale");
  expect(m.close).toHaveBeenCalledTimes(3);
});
it("rejects extra personal fields, bad counters and oversized input", async () => {
  for (const candidate of [{ ...valid, ip: "127.0.0.1" }, { ...valid, requests: -1 }, { ...valid, rateByGroup: { "192.168.0.1": 1 } }, { ...valid, updatedAt: new Date(now + 120000).toISOString() }]) {
    m.data = JSON.stringify(candidate); expect((await getSecurityStats(now)).status).toBe("unavailable");
  }
  m.data = "x".repeat(16385); expect((await getSecurityStats(now)).status).toBe("unavailable");
});
it("reads only validated country aggregates and at most 60 points on the WAF dashboard", async () => {
  const geo = { database: "2026-12", policyReady: true, denyCN: true, denyUA: false, blocked: 2,
    blockedByCountry: { CN: 2, UA: 0 }, requestsByCountry: { RU: 50, CN: 2, ZZ: 1 } };
  const point = { at: valid.updatedAt, requests: 53, denied: 2 };
  m.data = JSON.stringify({ ...valid, geo, history: [point] });
  expect((await getWafSnapshot(now)).data?.geo).toEqual(geo);
  expect(m.open).toHaveBeenCalledWith("/run/sidzen-security/waf.json", "r");
  for (const patch of [
    { geo: { ...geo, database: "2026-13" } },
    { geo: { ...geo, requestsByCountry: { "192.0.2.1": 10 } } },
    { geo: { ...geo, denyUA: "false" } }, { history: Array(61).fill(point) },
    { history: [{ ...point, path: "/checkout/" }] },
  ]) {
    m.data = JSON.stringify({ ...valid, ...patch });
    expect((await getWafSnapshot(now)).status).toBe("unavailable");
  }
});
