import type { Metadata } from "next";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { Card, CardContent } from "@/components/ui/card";
import { GoogleAdsReconciliationFilters } from "@/components/google-ads-reconciliation-filters";
import { GoogleAdsReconciliationAuto } from "@/components/google-ads-reconciliation-auto";
import { GoogleAdsReconciliationTable } from "@/components/google-ads-reconciliation-table";
import { getCallrailByAccount } from "@/lib/queries-google-ads-reconciliation";
import { daysAgoIsoEastern, yesterdayIsoEastern } from "@/lib/date-utils";
import { db } from "@/lib/db/client";
import { ppcCallrailTagCategories, ppcClients } from "@/lib/db/schema";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Google Ads — Reconciliation" };

// Does Google Ads count the leads CallRail actually got? For every account,
// automatically: Google's calls, signed leads and forms (sorted by each
// conversion action's own type and category) against CallRail's, worst first.
// Hand-made mappings remain as custom comparisons below.
export default async function GoogleAdsReconciliationPage({
  searchParams,
}: {
  searchParams: Promise<{ days?: string }>;
}) {
  const sp = await searchParams;
  // 30 by default: law-firm call volume is too low for a week to say much,
  // and imports land days late.
  const days = sp.days === "7" ? 7 : sp.days === "14" ? 14 : 30;
  const to = yesterdayIsoEastern();
  const from = daysAgoIsoEastern(days);

  const [accounts, callrail, junkRows] = await Promise.all([
    db
      .select({
        id: ppcClients.id,
        name: ppcClients.name,
        companyId: ppcClients.callrailCompanyId,
        trackerFilters: ppcClients.signedCaseNameFilters,
        gmbFilters: ppcClients.gmbCallrailNameFilters,
      })
      .from(ppcClients)
      .where(and(eq(ppcClients.isActive, true), isNotNull(ppcClients.googleAdsCustomerId)))
      .orderBy(asc(ppcClients.name)),
    getCallrailByAccount(from, to),
    db
      .select({ clientId: ppcCallrailTagCategories.ppcClientId, tag: ppcCallrailTagCategories.callrailTagName })
      .from(ppcCallrailTagCategories)
      .where(eq(ppcCallrailTagCategories.rollup, "junk")),
  ]);
  const junkTags = new Map<string, string[]>();
  for (const t of junkRows) junkTags.set(t.clientId, [...(junkTags.get(t.clientId) ?? []), t.tag]);
  // Accounts sharing one CallRail company are told apart only by tracker
  // names — show each its filters and who it shares with.
  const autoAccounts = accounts.map((a) => ({
    id: a.id,
    name: a.name,
    hasCallrail: Boolean(a.companyId),
    junkTags: junkTags.get(a.id) ?? [],
    trackerFilters: a.trackerFilters.filter((f) => !a.gmbFilters.some((g) => g.toLowerCase() === f.toLowerCase())),
    // GMB trackers inside the counted names with no GMB filter = organic GMB
    // calls are classified as PPC by the sync.
    gmbCountedAsPpc: a.gmbFilters.length === 0 && a.trackerFilters.some((f) => /gmb|gbp/i.test(f)),
    sharesCallrailWith: a.companyId
      ? accounts.filter((o) => o.id !== a.id && o.companyId === a.companyId).map((o) => o.name)
      : [],
  }));

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">Google Ads</div>
          <h1 className="font-display text-3xl font-bold tracking-tight">Reconciliation</h1>
          <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
            Does Google Ads count the leads CallRail actually got? For every account, automatically: the calls, signed
            leads and form fills Google counted against what CallRail saw — worst first. When calls are missing from
            Google, Smart Bidding is optimising without most of your leads.
          </p>
        </div>
        <GoogleAdsReconciliationFilters days={days} />
      </header>

      <Card>
        <CardContent className="p-0">
          <GoogleAdsReconciliationAuto key={`${from}|${to}`} accounts={autoAccounts} callrail={callrail} from={from} to={to} />
        </CardContent>
      </Card>

      <div className="space-y-1 text-xs text-muted-foreground">
        <p>
          Calls: Google&apos;s call conversions (calls from ads, website calls, imported calls — taps on a number don&apos;t
          count) vs CallRail&apos;s real calls: first-time PPC + PMax calls minus those tagged junk in the client&apos;s
          CallRail tag setup (wrong number, spam, outside practice area…). Google only counts calls past its minimum
          length, so a little lower is normal; under half is flagged.
        </p>
        <p>
          Signed: Google&apos;s signed / converted leads vs CallRail&apos;s Signed calls. *Forms: CallRail counts the whole
          company, organic included, so only Google counting more than CallRail saw is flagged. Click an account for exactly
          which Google actions were counted, and which reached Google on a secondary action (recorded, but bidding ignores
          it).
        </p>
      </div>

      <details className="group rounded-lg border">
        <summary className="cursor-pointer select-none px-4 py-3 text-sm font-medium">
          Custom comparisons
          <span className="ml-2 font-normal text-muted-foreground">
            map one specific Google action to a CallRail source, for accounts the automatic match doesn&apos;t fit
          </span>
        </summary>
        <div className="border-t">
          <GoogleAdsReconciliationTable key={`${from}|${to}`} accounts={accounts.map((a) => ({ id: a.id, name: a.name }))} from={from} to={to} />
        </div>
      </details>
    </div>
  );
}
