import { open } from "node:fs/promises";
import { z } from "zod";

const count = z.number().int().nonnegative().safe();
const statsSchema = z.object({
  version: z.literal(1), updatedAt: z.string().datetime({ offset: true }),
  mode: z.enum(["monitor", "enforce", "offline"]), crs: z.enum(["monitor", "canary", "enforce"]),
  uptimeSeconds: count, requests: count, blocked: count, crsBlocked: count, crsObserved: count,
  scannerSignals: count, scannerBans: count, scannerDenied: count, rateLimited: count,
  rateByGroup: z.record(z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/), count),
  engineErrors: count, timeouts: count, saturated: count,
  geo: z.object({
    database: z.string().regex(/^(?:20\d\d-(?:0[1-9]|1[0-2]))?$/),
    policyReady: z.boolean(), denyCN: z.boolean(), denyUA: z.boolean(), blocked: count,
    requestsByCountry: z.record(z.string().regex(/^[A-Z]{2}$/), count),
    blockedByCountry: z.record(z.string().regex(/^(CN|UA)$/), count),
  }).strict().optional(),
  history: z.array(z.object({
    at: z.string().datetime({ offset: true }), requests: count, denied: count,
  }).strict()).max(60).optional(),
}).strict();
export type SecurityStats = z.infer<typeof statsSchema>;
export type SecurityStatsResult = { status: "ok" | "offline" | "stale" | "unavailable"; data: SecurityStats | null };

// Host writes a bounded, atomic aggregate snapshot; never expose arbitrary file content.
export function getSecurityStats(now = Date.now()) {
  return readStats("stats.json", 16384, now);
}

export function getWafSnapshot(now = Date.now()) {
  return readStats("waf.json", 32768, now);
}

async function readStats(name: "stats.json" | "waf.json", limit: number, now: number): Promise<SecurityStatsResult> {
  let file;
  try {
    file = await open("/run/sidzen-security/" + name, "r");
    const info = await file.stat();
    if (!info.isFile() || info.size > limit || info.size < 2) throw new Error("invalid");
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > limit) throw new Error("invalid");
    const data = statsSchema.parse(JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")));
    if (Object.keys(data.rateByGroup).length > 32) throw new Error("invalid");
    if (data.geo && Object.keys(data.geo.requestsByCountry).length > 260) throw new Error("invalid");
    const time = Date.parse(data.updatedAt);
    if (!Number.isFinite(time) || time > now + 60000) throw new Error("invalid");
    return { status: now - time > 180000 ? "stale" : data.mode === "offline" ? "offline" : "ok", data };
  } catch { return { status: "unavailable", data: null }; }
  finally { await file?.close().catch(() => {}); }
}
