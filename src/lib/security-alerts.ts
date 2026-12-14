import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { getSecurityStats, type SecurityStatsResult } from "@/lib/security-stats";
import { getTelegramConfig } from "@/lib/telegram/config";
import { sendTelegram } from "@/lib/telegram/client";

const KEY = "system.security_alert_state";
const cooldown = 30 * 60_000;
const metric = z.object({ updatedAt: z.string(), uptimeSeconds: z.number(), requests: z.number(), blocked: z.number(), crsBlocked: z.number(), crsObserved: z.number(), scannerSignals: z.number(), scannerBans: z.number(), scannerDenied: z.number(), rateLimited: z.number(), engineErrors: z.number(), timeouts: z.number(), saturated: z.number() });
const schema = z.object({ baseline: metric.nullable(), missingSince: z.number().nullable(), sent: z.record(z.string(), z.number()) });
type State = z.infer<typeof schema>;
const empty = (): State => ({ baseline: null, missingSince: null, sent: {} });

// Transaction commits the cooldown before sending. A crash or uncertain
// Telegram outcome is never retried, including after a worker restart.
export async function processSecurityAlerts(deps: { read?: () => Promise<SecurityStatsResult>; send?: typeof sendTelegram; now?: number } = {}) {
  const config = await getTelegramConfig();
  if (!config.enabled || !config.token || !config.chatId || !config.checkedAt) return;
  const observation = await (deps.read ?? getSecurityStats)();
  const now = deps.now ?? Date.now();
  const message = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(73412070)`;
    const stored = await tx.siteSetting.findUnique({ where: { key: KEY } });
    const parsed = schema.safeParse(stored?.value);
    const state = parsed.success ? parsed.data : empty();
    const before = JSON.stringify(state);
    const issues: Array<[string, string]> = [];
    if (observation.status === "unavailable") {
      state.missingSince ??= now;
      if (now - state.missingSince >= 180000) issues.push(["offline", "Нет актуальных данных защиты более 3 минут."]);
    } else {
      state.missingSince = null;
      if (observation.status !== "ok") issues.push(["offline", observation.status === "offline" ? "Защита сообщает о недоступности." : "Данные защиты устарели."]);
      const current = observation.data;
      if (current && observation.status === "ok") {
        const prev = state.baseline;
        const seconds = prev ? (Date.parse(current.updatedAt) - Date.parse(prev.updatedAt)) / 1000 : 0;
        const metrics = ["requests", "blocked", "crsBlocked", "crsObserved", "scannerSignals", "scannerBans", "scannerDenied", "rateLimited", "engineErrors", "timeouts", "saturated"] as const;
        const comparable = prev && current.uptimeSeconds >= prev.uptimeSeconds && seconds >= 45 && seconds <= 300 && metrics.every(key => current[key] >= prev[key]);
        if (comparable && prev) {
          const perMinute = (key: typeof metrics[number]) => (current[key] - prev[key]) * 60 / seconds;
          const rate = (key: typeof metrics[number]) => new Intl.NumberFormat("ru-RU").format(Math.round(perMinute(key)));
          if (perMinute("requests") >= 500) issues.push(["traffic", `Запросы: ≈${rate("requests")}/мин.`]);
          if (perMinute("blocked") >= 100 || perMinute("crsBlocked") >= 100 || perMinute("rateLimited") >= 50) issues.push(["denials", `Отказы WAF: ≈${rate("blocked")}/мин, из них CRS: ≈${rate("crsBlocked")}/мин; ограничения: ≈${rate("rateLimited")}/мин.`]);
          if (perMinute("crsObserved") >= 100) issues.push(["crs", `Наблюдения CRS: ≈${rate("crsObserved")}/мин.`]);
          if (perMinute("scannerSignals") >= 30 || perMinute("scannerBans") >= 10 || perMinute("scannerDenied") >= 100) issues.push(["scanners", `Сканеры: сигналы ≈${rate("scannerSignals")}/мин, блокировки ≈${rate("scannerBans")}/мин, отказы ≈${rate("scannerDenied")}/мин.`]);
          if (perMinute("engineErrors") >= 10 || perMinute("timeouts") >= 10 || perMinute("saturated") >= 10) issues.push(["errors", `Ошибки: ≈${rate("engineErrors")}/мин, тайм-ауты: ≈${rate("timeouts")}/мин, перегрузки: ≈${rate("saturated")}/мин.`]);
        }
        if (!prev || seconds >= 45 || seconds < 0 || current.uptimeSeconds < prev.uptimeSeconds) state.baseline = metric.parse(current);
      }
    }
    const selected = issues.filter(([key]) => !state.sent[key] || now - state.sent[key] >= cooldown);
    for (const [key] of selected) state.sent[key] = now;
    if (!parsed.success || before !== JSON.stringify(state)) await tx.siteSetting.upsert({ where: { key: KEY }, create: { key: KEY, group: "system", value: state }, update: { value: state } });
    return selected.length ? ["SIDZEN · безопасность сайта", ...selected.map(([, text]) => `• ${text}`), "Подробности: https://sidzen.shop/account/monitoring/"].join("\n") : null;
  });
  // The worker records communications.failed without logging Telegram data.
  if (message) await (deps.send ?? sendTelegram)(config, message);
}
