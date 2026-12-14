"use server";

import { createHash } from "node:crypto";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { createSession, destroySession } from "@/lib/auth";
import { hashPassword, verifyPassword } from "@/lib/password";
import { prisma } from "@/lib/prisma";
import { rateLimit } from "@/lib/rate-limit";
import { consentDocument, privacySubject, operatorReady } from "@/lib/privacy";
import { CONSENT_VERSION } from "@/lib/privacy-documents";
import { adminEmailProtectionEnabled, beginAdminLogin } from "@/lib/admin-login-challenge";

const credentialsSchema = z.object({ email: z.email().transform((value) => value.toLowerCase().trim()), password: z.string().min(10).max(200) });

function safeReturnTo(value: FormDataEntryValue | null, fallback: string) {
  const path = String(value ?? "");
  return path.startsWith("/") && !path.startsWith("//") && !/[\\\x00-\x20\x7f]/.test(path) && path.length <= 1000 ? path : fallback;
}

export async function loginAction(formData: FormData) {
  const parsed = credentialsSchema.safeParse({ email: formData.get("email"), password: formData.get("password") });
  const returnTo = safeReturnTo(formData.get("returnTo"), "/account/");
  if (!parsed.success) redirect(`/login/?error=invalid&returnTo=${encodeURIComponent(returnTo)}`);
  const ip = (await headers()).get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  const windowMs = 15 * 60_000;
  const account = createHash("sha256").update(parsed.data.email).digest("hex");
  if (!rateLimit(`login:${ip}`, 10, windowMs).allowed ||
      !rateLimit(`login-account:${account}`, 20, windowMs).allowed) redirect("/login/?error=rate-limit");
  const user = await prisma.user.findUnique({ where: { email: parsed.data.email }, include: { roles: { include: { role: { include: { permissions: true } } } } } });
  if (!user || !user.isActive || !verifyPassword(parsed.data.password, user.passwordHash)) redirect(`/login/?error=invalid&returnTo=${encodeURIComponent(returnTo)}`);
  const privileged = user.roles.some(({ role }) => role.code === "superadmin" || role.permissions.length > 0);
  if (privileged && await adminEmailProtectionEnabled()) {
    const sent = await beginAdminLogin(user, returnTo);
    if (!sent) redirect("/login/?error=email-confirmation-unavailable");
    redirect("/admin-login-confirm/?sent=1");
  }
  await createSession(user.id);
  redirect(returnTo);
}

export async function registerAction(formData: FormData) {
  if (!await operatorReady()) redirect("/register/?error=operator");
  if (formData.get("privacyConsent") !== "on") redirect("/register/?error=consent");
  const ip = (await headers()).get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  if (!rateLimit(`register:${ip}`, 5, 15 * 60000).allowed) redirect("/register/?error=rate-limit");
  const parsed = credentialsSchema.extend({ name: z.string().trim().min(2).max(120), phone: z.string().trim().min(7).max(30).optional() }).safeParse({ email: formData.get("email"), password: formData.get("password"), name: formData.get("name"), phone: formData.get("phone") || undefined });
  if (!parsed.success) redirect("/register/?error=invalid");
  const exists = await prisma.user.findUnique({ where: { email: parsed.data.email } });
  if (exists) redirect("/login/?error=exists");
  const customerRole = await prisma.role.findUnique({ where: { code: "customer" } });
  const document = await consentDocument("account");
  const user = await prisma.user.create({ data: { email: parsed.data.email, passwordHash: hashPassword(parsed.data.password), name: parsed.data.name, phone: parsed.data.phone, roles: customerRole ? { create: { roleId: customerRole.id } } : undefined, privacyConsents: { create: { purpose: "account", version: CONSENT_VERSION, document, subjectHash: privacySubject(parsed.data.email) } } } });
  await createSession(user.id);
  redirect("/account/");
}

export async function logoutAction() {
  await destroySession();
  redirect("/");
}

export async function updateProfileAction(formData: FormData) {
  const { requireUser } = await import("@/lib/auth");
  const user = await requireUser();
  if (!await operatorReady()) redirect("/account/profile/?error=operator");
  if (formData.get("privacyConsent") !== "on") redirect("/account/profile/?error=consent");
  const parsed = z.object({ name: z.string().trim().min(2).max(120), phone: z.string().trim().max(30), company: z.string().trim().max(180), taxId: z.string().trim().max(20) }).safeParse({ name: formData.get("name"), phone: formData.get("phone") ?? "", company: formData.get("company") ?? "", taxId: formData.get("taxId") ?? "" });
  if (!parsed.success) redirect("/account/profile/?error=invalid");
  await prisma.user.update({ where: { id: user.id }, data: { ...parsed.data, privacyConsents: { create: { purpose: "account", version: CONSENT_VERSION, document: await consentDocument("account"), subjectHash: privacySubject(user.email) } } } });
  redirect("/account/profile/?saved=1");
}

