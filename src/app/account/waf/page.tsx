import { getWafSnapshot } from "@/lib/security-stats";
import { getWafPolicy, requireWafAdmin } from "@/lib/waf-policy";
import WafDashboard from "./dashboard";
import { saveWafPolicy } from "./actions";

export const metadata = { title: "Защита сайта · WAF", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

export default async function WafPage({ searchParams }: { searchParams: Promise<{ result?: string | string[] }> }) {
  await requireWafAdmin();
  const [snapshot, policy, { result }] = await Promise.all([getWafSnapshot(), getWafPolicy(), searchParams]);
  return <WafDashboard snapshot={snapshot} policy={policy} save={saveWafPolicy}
    result={typeof result === "string" ? result : undefined} />;
}
