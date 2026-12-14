"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { rateLimit } from "@/lib/rate-limit";
import { changeWafPolicy, readWafForm, requireWafAdmin, WAF_PATH } from "@/lib/waf-policy";

export async function saveWafPolicy(form: FormData) {
  const user = await requireWafAdmin();
  if (!rateLimit(`waf-change:${user.id}`, 10, 60_000).allowed) redirect(WAF_PATH + "?result=rate");
  const input = readWafForm(form);
  if (!input) redirect(WAF_PATH + "?result=invalid");
  const result = await changeWafPolicy(user.id, input.previous, input.policy).catch(() => "failed");
  revalidatePath(WAF_PATH);
  redirect(WAF_PATH + "?result=" + result);
}
