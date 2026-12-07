import type { Metadata } from "next";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { Card, CardContent } from "@/components/ui/card";
import { GoogleAdsCostPerCase } from "@/components/google-ads-cost-per-case";
import { CPC_RULES } from "@/lib/ads-cost-per-case";
import { daysAgoIsoEastern, yesterdayIsoEastern } from "@/lib/date-utils";
import { db } from "@/lib/db/client";
import { ppcClients } from "@/lib/db/schema";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Google Ads — Cost per case" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Cost per case by campaign: spend against the signed cases (and
// opportunities) CallRail credited to each campaign, last 90 days.
export default async function CostPerCasePage({ searchParams }: { searchParams: Promise<{ account?: string }> }) {
  const sp = await searchParams;
  const focus = sp.account && UUID.test(sp.account) ? sp.account : null;
  const to = yesterdayIsoEastern();
  const from = daysAgoIsoEastern(CPC_RULES.windowDays);
  const accounts = await db
    .select({ id: ppcClients.id, name: ppcClients.name })
    .from(ppcClients)
    .where(and(eq(ppcClients.isActive, true), isNotNull(ppcClients.googleAdsCustomerId), isNotNull(ppcClients.callrailCompanyId)))
    .orderBy(asc(ppcClients.name));

  return (
    <div className="space-y-6">
      <header>
        <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">Google Ads</div>
        <h1 className="font-display text-3xl font-bold tracking-tight">Cost per case</h1>
        <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
          What each campaign spent per signed case and per opportunity over the last {CPC_RULES.windowDays} days. A case
          belongs to the campaign CallRail recorded on the call. Campaigns that spent {CPC_RULES.noCaseMultiple}× the
          account&apos;s cost per case without one, or run at {CPC_RULES.expensiveMultiple}× it, are flagged — and posted
          to Slack on Mondays.
        </p>
      </header>
      <Card>
        <CardContent className="p-0">
          <GoogleAdsCostPerCase accounts={accounts} from={from} to={to} focus={focus} />
        </CardContent>
      </Card>
      <p className="text-xs text-muted-foreground">
        Opportunities are first-time calls tagged Opportunity; signed are calls tagged with the client&apos;s Signed tag (any
        call, tagging lags). Calls credited to another account&apos;s campaign (a shared CallRail company) are left out.
        Under ${CPC_RULES.minSpend} of spend isn&apos;t judged.
      </p>
    </div>
  );
}
