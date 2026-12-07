import { and, asc, eq, gte, isNotNull, lte, sql } from "drizzle-orm";
import { db } from "./db/client";
import { ppcAdsDaily, ppcCampaigns, ppcClients, ppcSearchCampaignsDaily, ppcSearchTermsDaily } from "./db/schema";
import { addDays } from "./ads-account-health";
import { BRIEF, buildBrief, orderBriefs, type AccountBrief, type BriefCandidate } from "./ads-morning-brief";
import { getAccountHealthOverview } from "./queries-ads-health";
import { getCallQualityByClientReport } from "./queries-call-quality";
import { getOpportunitiesByClient } from "./queries-callrail-opportunities";
import { SYNC_COVERAGE_CAMPAIGN_ID } from "./ppc-search-terms-sync";
import { enumLabel } from "./google-ads-format";

// Gathers the morning brief's inputs from stored data only (no live Google
// Ads calls): ppc_ads_daily for spend and conversions, the stored search
// terms for what to pause, CallRail's per-client report for calls and signed
// cases, and the account-health triage for the scale signal.

export type MorningBrief = {
  through: string; // last complete day (yesterday, Eastern)
  windowFrom: string;
  // opps7 is null until every CallRail-linked account's week is counted.
  totals: { spendYesterday: number; spend7: number; conv7: number; calls7: number; opps7: number | null; signed7: number };
  accounts: AccountBrief[];
};

const n = (v: string | number | bigint | null | undefined) => Number(v ?? 0);
const dollars = (v: string | number | bigint | null | undefined) => n(v) / 1_000_000;
// Smallest spend a search term needs to be worth a database row here; the
// real bar (2x the account's cost per lead) is applied in buildBrief.
const TERM_FLOOR_MICROS = 50_000_000;

export async function getMorningBrief(through: string): Promise<MorningBrief> {
  const from7 = addDays(through, -(BRIEF.windowDays - 1));
  const fromPrior = addDays(through, -(BRIEF.windowDays * 2 - 1));
  const from30 = addDays(through, -(BRIEF.baselineDays - 1));

  const [clients, daily, campaigns, terms, coverage, callQuality, callQualityPrior, health, opps, oppsPrior] = await Promise.all([
    db
      .select({ id: ppcClients.id, name: ppcClients.name, callrailCompanyId: ppcClients.callrailCompanyId })
      .from(ppcClients)
      .where(
        and(
          eq(ppcClients.isActive, true),
          isNotNull(ppcClients.googleAdsOauthTokenId),
          isNotNull(ppcClients.googleAdsCustomerId),
        ),
      )
      .orderBy(asc(ppcClients.name)),
    db
      .select({
        clientId: ppcAdsDaily.ppcClientId,
        date: ppcAdsDaily.date,
        cost: sql<string>`sum(${ppcAdsDaily.costMicros})`,
        conversions: sql<string>`sum(${ppcAdsDaily.conversions})`,
      })
      .from(ppcAdsDaily)
      .where(and(gte(ppcAdsDaily.date, from30), lte(ppcAdsDaily.date, through)))
      .groupBy(ppcAdsDaily.ppcClientId, ppcAdsDaily.date),
    db
      .select({
        clientId: ppcAdsDaily.ppcClientId,
        name: ppcCampaigns.name,
        type: ppcCampaigns.advertisingChannelType,
        cost: sql<string>`sum(${ppcAdsDaily.costMicros})`,
        costYesterday: sql<string>`sum(case when ${ppcAdsDaily.date} = ${through} then ${ppcAdsDaily.costMicros} else 0 end)`,
        clicks: sql<string>`sum(${ppcAdsDaily.clicks})`,
        conversions: sql<string>`sum(${ppcAdsDaily.conversions})`,
      })
      .from(ppcAdsDaily)
      .innerJoin(ppcCampaigns, eq(ppcAdsDaily.campaignId, ppcCampaigns.id))
      .where(and(gte(ppcAdsDaily.date, from7), lte(ppcAdsDaily.date, through)))
      .groupBy(ppcAdsDaily.ppcClientId, ppcCampaigns.id, ppcCampaigns.name, ppcCampaigns.advertisingChannelType),
    db
      .select({
        clientId: ppcSearchTermsDaily.ppcClientId,
        term: ppcSearchTermsDaily.searchTerm,
        campaignName: ppcSearchTermsDaily.campaignName,
        cost: sql<string>`sum(${ppcSearchTermsDaily.costMicros})`,
        costYesterday: sql<string>`sum(case when ${ppcSearchTermsDaily.date} = ${through} then ${ppcSearchTermsDaily.costMicros} else 0 end)`,
        clicks: sql<string>`sum(${ppcSearchTermsDaily.clicks})`,
        conversions: sql<string>`sum(${ppcSearchTermsDaily.conversions})`,
      })
      .from(ppcSearchTermsDaily)
      .where(and(gte(ppcSearchTermsDaily.date, from7), lte(ppcSearchTermsDaily.date, through)))
      .groupBy(ppcSearchTermsDaily.ppcClientId, ppcSearchTermsDaily.searchTerm, ppcSearchTermsDaily.campaignName)
      .having(
        and(
          sql`sum(${ppcSearchTermsDaily.conversions}) = 0`,
          sql`sum(${ppcSearchTermsDaily.costMicros}) >= ${TERM_FLOOR_MICROS}`,
        ),
      ),
    // Coverage markers: one per synced date per client.
    db
      .select({ clientId: ppcSearchCampaignsDaily.ppcClientId, days: sql<string>`count(distinct ${ppcSearchCampaignsDaily.date})` })
      .from(ppcSearchCampaignsDaily)
      .where(
        and(
          eq(ppcSearchCampaignsDaily.googleAdsCampaignId, SYNC_COVERAGE_CAMPAIGN_ID),
          gte(ppcSearchCampaignsDaily.date, from7),
          lte(ppcSearchCampaignsDaily.date, through),
        ),
      )
      .groupBy(ppcSearchCampaignsDaily.ppcClientId),
    getCallQualityByClientReport({ from: from7, to: through }),
    getCallQualityByClientReport({ from: fromPrior, to: addDays(from7, -1) }),
    getAccountHealthOverview(through),
    getOpportunitiesByClient(from7, through),
    getOpportunitiesByClient(fromPrior, addDays(from7, -1)),
  ]);

  const dailyBy = new Map<string, typeof daily>();
  for (const r of daily) dailyBy.set(r.clientId, [...(dailyBy.get(r.clientId) ?? []), r]);
  const candidatesBy = new Map<string, BriefCandidate[]>();
  const push = (id: string, c: BriefCandidate) => candidatesBy.set(id, [...(candidatesBy.get(id) ?? []), c]);
  for (const c of campaigns) {
    if (n(c.conversions) > 0 || n(c.cost) <= 0) continue;
    push(c.clientId, {
      kind: "campaign",
      name: c.name,
      context: c.type ? enumLabel(c.type) : "campaign",
      cost: dollars(c.cost),
      costYesterday: dollars(c.costYesterday),
      clicks: n(c.clicks),
      conversions: 0,
    });
  }
  for (const t of terms) {
    push(t.clientId, {
      kind: "search term",
      name: t.term,
      context: t.campaignName,
      cost: dollars(t.cost),
      costYesterday: dollars(t.costYesterday),
      clicks: n(t.clicks),
      conversions: 0,
    });
  }
  const coverageBy = new Map(coverage.map((c) => [c.clientId, n(c.days)]));
  const opportunityBy = new Map(health.rows.map((r) => [r.id, r.triage.opportunity]));
  const callsFor = (id: string, field: "firstTimeCalls" | "real", report = callQuality) =>
    (["PPC", "PMax"] as const).reduce(
      (sum, ch) => sum + (report.clients[ch]?.find((r) => r.clientId === id)?.[field] ?? 0),
      0,
    );

  const accounts = clients.map((c) => {
    const days = dailyBy.get(c.id) ?? [];
    const sum = (fromDate: string, toDate: string, field: "cost" | "conversions") =>
      days.filter((d) => d.date >= fromDate && d.date <= toDate).reduce((s, d) => s + (field === "cost" ? dollars(d.cost) : n(d.conversions)), 0);
    return buildBrief({
      clientId: c.id,
      name: c.name,
      spendYesterday: sum(through, through, "cost"),
      spendUsual: sum(addDays(through, -BRIEF.windowDays), addDays(through, -1), "cost") / BRIEF.windowDays,
      spend7: sum(from7, through, "cost"),
      spendPrior7: sum(fromPrior, addDays(from7, -1), "cost"),
      conv7: sum(from7, through, "conversions"),
      convPrior7: sum(fromPrior, addDays(from7, -1), "conversions"),
      cost30: sum(from30, through, "cost"),
      conv30: sum(from30, through, "conversions"),
      calls7: c.callrailCompanyId ? callsFor(c.id, "firstTimeCalls") : null,
      callsPrior7: c.callrailCompanyId ? callsFor(c.id, "firstTimeCalls", callQualityPrior) : null,
      // No stored CallRail day in the window = no calls = 0 opportunities.
      opps7: c.callrailCompanyId ? (opps.has(c.id) ? (opps.get(c.id) ?? null) : 0) : null,
      oppsPrior7: c.callrailCompanyId ? (oppsPrior.has(c.id) ? (oppsPrior.get(c.id) ?? null) : 0) : null,
      signed7: c.callrailCompanyId ? callsFor(c.id, "real") : null,
      candidates: candidatesBy.get(c.id) ?? [],
      searchTermsSynced: (coverageBy.get(c.id) ?? 0) >= BRIEF.windowDays,
      scale: opportunityBy.get(c.id) ?? null,
    });
  });

  const linked = accounts.filter((a) => a.calls7 !== null);
  const totals = {
    spendYesterday: accounts.reduce((t, a) => t + a.spendYesterday, 0),
    spend7: accounts.reduce((t, a) => t + a.spend7, 0),
    conv7: accounts.reduce((t, a) => t + a.conv7, 0),
    calls7: linked.reduce((t, a) => t + (a.calls7 ?? 0), 0),
    opps7: linked.some((a) => a.opps7 === null) ? null : linked.reduce((t, a) => t + (a.opps7 ?? 0), 0),
    signed7: linked.reduce((t, a) => t + (a.signed7 ?? 0), 0),
  };

  return { through, windowFrom: from7, totals, accounts: orderBriefs(accounts) };
}
