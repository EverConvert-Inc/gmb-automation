import { and, asc, eq, gte, isNotNull, lte, sql } from "drizzle-orm";
import { db } from "./db/client";
import { ppcAdsDaily, ppcCallrailTagCategories, ppcCampaigns, ppcClients } from "./db/schema";
import { OPPORTUNITY_TAG, pullCallCampaigns, pullFormCampaigns } from "./callrail";
import { FIRST_TOUCH_LOOKBACK_DAYS, costPerCase, type AccountCases } from "./ads-cost-per-case";
import { addDays } from "./ads-account-health";
import { stringifyError } from "./leads/sync";

// Cost per case by campaign for one account or all of them. Spend comes from
// stored ppc_ads_daily; the calls and form fills (with the campaign CallRail
// credited each to) are read live from CallRail — never stored per campaign.

export type CostPerCaseRow =
  | { id: string; name: string; ok: true; result: AccountCases }
  | { id: string; name: string; ok: false; error: string };

type Client = { id: string; name: string; companyId: string | null; trackerFilters: string[]; gmbFilters: string[] };

async function forClient(c: Client, from: string, to: string): Promise<CostPerCaseRow> {
  if (!c.companyId) return { id: c.id, name: c.name, ok: false, error: "No CallRail linked." };
  try {
    const [spend, tags, calls] = await Promise.all([
      db
        .select({
          googleId: ppcCampaigns.googleAdsCampaignId,
          name: ppcCampaigns.name,
          type: ppcCampaigns.advertisingChannelType,
          cost: sql<string>`sum(${ppcAdsDaily.costMicros})`,
        })
        .from(ppcAdsDaily)
        .innerJoin(ppcCampaigns, eq(ppcAdsDaily.campaignId, ppcCampaigns.id))
        .where(
          and(
            eq(ppcAdsDaily.ppcClientId, c.id),
            gte(ppcAdsDaily.date, from),
            lte(ppcAdsDaily.date, to),
            // LSA spend is never ads spend here (LSA campaigns can sit in the
            // same Google Ads account as LSA moves into it).
            sql`coalesce(${ppcCampaigns.advertisingChannelType}, '') <> 'LOCAL_SERVICES'`,
          ),
        )
        .groupBy(ppcCampaigns.id, ppcCampaigns.googleAdsCampaignId, ppcCampaigns.name, ppcCampaigns.advertisingChannelType),
      db
        .select({ tag: ppcCallrailTagCategories.callrailTagName })
        .from(ppcCallrailTagCategories)
        .where(and(eq(ppcCallrailTagCategories.ppcClientId, c.id), eq(ppcCallrailTagCategories.rollup, "real"))),
      // Calls and form fills, read further back than the window to find
      // signed people's first touch.
      Promise.all([
        pullCallCampaigns(c.companyId, addDays(from, -FIRST_TOUCH_LOOKBACK_DAYS), to),
        pullFormCampaigns(c.companyId, addDays(from, -FIRST_TOUCH_LOOKBACK_DAYS), to),
      ]),
    ]);
    const [callList, formList] = calls;
    const result = costPerCase(
      spend.map((s) => ({ id: s.googleId, name: s.name, type: s.type, cost: Number(s.cost ?? 0) / 1_000_000 })),
      [...callList, ...formList.map((f) => ({ ...f, form: true }))],
      {
        signedTags: tags.length ? tags.map((t) => t.tag) : ["Signed"],
        opportunityTag: OPPORTUNITY_TAG,
        // The same tracker filters the CallRail sync scopes this client's PPC calls by.
        ppcTrackers: c.trackerFilters,
        gmbTrackers: c.gmbFilters,
        windowFrom: from,
      },
    );
    return { id: c.id, name: c.name, ok: true, result };
  } catch (e) {
    return { id: c.id, name: c.name, ok: false, error: stringifyError(e) };
  }
}

async function clients(id?: string): Promise<Client[]> {
  return db
    .select({
      id: ppcClients.id,
      name: ppcClients.name,
      companyId: ppcClients.callrailCompanyId,
      trackerFilters: ppcClients.signedCaseNameFilters,
      gmbFilters: ppcClients.gmbCallrailNameFilters,
    })
    .from(ppcClients)
    .where(
      and(
        eq(ppcClients.isActive, true),
        isNotNull(ppcClients.googleAdsCustomerId),
        id ? eq(ppcClients.id, id) : undefined,
      ),
    )
    .orderBy(asc(ppcClients.name));
}

export async function getCostPerCase(clientId: string, from: string, to: string): Promise<CostPerCaseRow | null> {
  const [c] = await clients(clientId);
  return c ? forClient(c, from, to) : null;
}

// Every account, a few at a time (each reads CallRail page by page).
export async function getCostPerCaseReport(from: string, to: string, concurrency = 3): Promise<CostPerCaseRow[]> {
  const queue = await clients();
  const out: CostPerCaseRow[] = [];
  const worker = async () => {
    for (let c = queue.shift(); c; c = queue.shift()) out.push(await forClient(c, from, to));
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
