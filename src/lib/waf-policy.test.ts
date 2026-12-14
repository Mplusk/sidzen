import { beforeEach, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  requirePermission: vi.fn(), findUnique: vi.fn(), upsert: vi.fn(), audit: vi.fn(), lock: vi.fn(),
  rateLimit: vi.fn(), refresh: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ requirePermission: fake.requirePermission }));
vi.mock("@/lib/prisma", () => {
  const tx = {
    siteSetting: { findUnique: fake.findUnique, upsert: fake.upsert },
    auditLog: { create: fake.audit }, $executeRaw: fake.lock,
  };
  return { prisma: { ...tx, $transaction: (fn: (tx: unknown) => unknown) => fn(tx) } };
});
vi.mock("@/lib/rate-limit", () => ({ rateLimit: fake.rateLimit }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw Error(url); } }));
vi.mock("next/cache", () => ({ revalidatePath: fake.refresh }));
import { getWafPolicy, readWafForm, requireWafAdmin } from "./waf-policy";
import { saveWafPolicy } from "@/app/account/waf/actions";

function form() {
  const input = new FormData();
  input.set("previous", "11");
  input.set("denyCN", "on");
  return input;
}

beforeEach(() => {
  vi.resetAllMocks();
  fake.requirePermission.mockResolvedValue({ roles: ["superadmin"], id: "operator" });
  fake.rateLimit.mockReturnValue({ allowed: true });
  fake.findUnique.mockResolvedValue(null);
  fake.upsert.mockResolvedValue({ id: "geo" });
});

it("requires a confirmed superadmin even with settings.write on read and write", async () => {
  fake.requirePermission.mockResolvedValue({ roles: ["admin"] });
  await expect(requireWafAdmin()).rejects.toThrow("forbidden");
  await expect(saveWafPolicy(form())).rejects.toThrow("forbidden");
  expect(fake.requirePermission).toHaveBeenCalledWith("settings.write", "/account/waf/");
  expect(fake.findUnique).not.toHaveBeenCalled();
  expect(fake.upsert).not.toHaveBeenCalled();
});

it("blocks CN and UA on first install, and audits each actual change in the same transaction", async () => {
  const before = { denyCN: true, denyUA: true };
  const after = { denyCN: true, denyUA: false };
  expect(await getWafPolicy()).toEqual(before);
  await expect(saveWafPolicy(form())).rejects.toThrow("result=saved");
  expect(fake.lock).toHaveBeenCalledOnce();
  expect(fake.upsert).toHaveBeenCalledWith(expect.objectContaining({
    create: { key: "security.waf_geo", value: after, group: "security" },
  }));
  expect(fake.audit).toHaveBeenCalledWith({ data: {
    actorId: "operator", entityType: "SiteSetting", entityId: "geo", action: "waf.geo.update", before, after,
  } });
  fake.findUnique.mockResolvedValue({ value: after });
  await expect(saveWafPolicy(form())).rejects.toThrow("result=conflict");
  expect(fake.upsert).toHaveBeenCalledOnce();
});

it("allows only independent checkbox flags, rejects malformed or duplicated fields", async () => {
  const data = form();
  data.delete("denyCN");
  expect(readWafForm(data)?.policy).toEqual({ denyCN: false, denyUA: false });
  data.set("denyUA", "on");
  expect(readWafForm(data)?.policy).toEqual({ denyCN: false, denyUA: true });
  for (const [k,v] of [["denyCN","yes"], ["denyUA","on"], ["previous","11"], ["denyRU","on"]]) {
    const invalid = form();
    invalid.append(k, v);
    if (k === "denyUA") invalid.append(k, v);
    await expect(saveWafPolicy(invalid)).rejects.toThrow("result=invalid");
  }
  fake.rateLimit.mockReturnValue({ allowed: false });
  await expect(saveWafPolicy(data)).rejects.toThrow("result=rate");
  expect(fake.upsert).not.toHaveBeenCalled();
});
