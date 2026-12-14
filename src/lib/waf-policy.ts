import { z } from "zod";
import { redirect } from "next/navigation";
import { requirePermission } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export const WAF_PATH = "/account/waf/";
const key = "security.waf_geo";
const schema = z.object({ denyCN: z.boolean(), denyUA: z.boolean() }).strict();
type Policy = z.infer<typeof schema>;

export async function requireWafAdmin() {
  const user = await requirePermission("settings.write", WAF_PATH);
  if (!user.roles.includes("superadmin")) redirect("/account/?error=forbidden");
  return user;
}

// Keep initial state in sync with the exporter. Only an absent row uses the default.
export async function getWafPolicy(db: Pick<typeof prisma, "siteSetting"> = prisma): Promise<Policy> {
  const row = await db.siteSetting.findUnique({ where: { key }, select: { value: true } });
  return row ? schema.parse(row.value) : { denyCN: true, denyUA: true };
}

export function readWafForm(form: FormData) {
  const previous = form.get("previous");
  if (typeof previous !== "string" || !/^[01]{2}$/.test(previous) || form.getAll("previous").length !== 1) return null;
  for (const [field, value] of form) {
    if (field.startsWith("$ACTION_") || field === "previous") continue;
    if (!["denyCN", "denyUA"].includes(field) || value !== "on" || form.getAll(field).length !== 1) return null;
  }
  return { previous, policy: { denyCN: form.has("denyCN"), denyUA: form.has("denyUA") } };
}

export async function changeWafPolicy(actorId: string, previous: string, policy: Policy) {
  const value = schema.parse(policy);
  return prisma.$transaction(async tx => {
    // Serialize the first insert as well as updates. A stale browser must not
    // silently revert an independent change by a second administrator.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(73412071)`;
    const before = await getWafPolicy(tx);
    if (`${Number(before.denyCN)}${Number(before.denyUA)}` !== previous) return "conflict";
    if (before.denyCN === value.denyCN && before.denyUA === value.denyUA) return "saved";
    const group = "security";
    const row = await tx.siteSetting.upsert({
      where: { key }, create: { key, group, value }, update: { group, value }, select: { id: true },
    });
    await tx.auditLog.create({ data: {
      actorId, action: "waf.geo.update", entityType: "SiteSetting", entityId: row.id, before, after: value,
    } });
    return "saved";
  });
}
