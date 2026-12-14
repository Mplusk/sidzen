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
}).strict();
export type SecurityStats = z.infer<typeof statsSchema>;
export type SecurityStatsResult = { status: "ok" | "offline" | "stale" | "unavailable"; data: SecurityStats | null };

// Host writes a bounded, atomic aggregate snapshot; never expose arbitrary file content.
export async function getSecurityStats(now = Date.now()): Promise<SecurityStatsResult> {
  let file;
  try {
    file = await open("/run/sidzen-security/stats.json", "r");
    const info = await file.stat();
    if (!info.isFile() || info.size > 16384 || info.size < 2) throw new Error("invalid");
    const buffer = Buffer.alloc(16385);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > 16384) throw new Error("invalid");
    const data = statsSchema.parse(JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")));
    if (Object.keys(data.rateByGroup).length > 32) throw new Error("invalid");
    const time = Date.parse(data.updatedAt);
    if (!Number.isFinite(time) || time > now + 60000) throw new Error("invalid");
    return { status: now - time > 180000 ? "stale" : data.mode === "offline" ? "offline" : "ok", data };
  } catch { return { status: "unavailable", data: null }; }
  finally { await file?.close().catch(() => {}); }
}
