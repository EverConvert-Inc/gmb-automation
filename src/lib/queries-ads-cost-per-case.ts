import { and, asc, eq, gte, isNotNull, lte, ne, or, sql } from "drizzle-orm";
import { db } from "./db/client";
import { oauthCredentials, ppcAdsDaily, ppcCallrailTagCategories, ppcCampaigns, ppcClients } from "./db/schema";
import { OPPORTUNITY_TAG, listTrackerSourceTypes, pullCallCampaigns, pullFormCampaigns } from "./callrail";
import { FIRST_TOUCH_LOOKBACK_DAYS, costPerCase, matchAdCalls, type AccountCases } from "./ads-cost-per-case";
import { pullCallViewRows, type CallViewRow } from "./google-ads";
import { decryptString } from "./crypto";
import { addDays } from "./ads-account-health";
import { stringifyError } from "./leads/sync";

// Cost per case by campaign for one account or all of them. Spend comes from
// stored ppc_ads_daily; the calls and form fills (with the campaign CallRail
// credited each to) are read live from CallRail — never stored per campaign.

export type CostPerCaseRow =
  | { id: string; name: string; ok: true; result: AccountCases }
  | { id: string; name: string; ok: false; error: string };

export type Client = {
  id: string;
  name: string;
  companyId: string | null;
  trackerFilters: string[];
  gmbFilters: string[];
  customerId: string | null;
  loginCustomerId: string | null;
  oauthTokenId: string | null;
};

// Google's own call records for the account — best-effort, exactly as the
// CallRail sync treats them: on failure every unmatched call keeps its
// tracker-name reading (the GMB side stays organic, never overclaimed).
export async function refreshTokenFor(c: Client): Promise<string | null> {
  if (!c.oauthTokenId) return null;
  const cred = await db.query.oauthCredentials.findFirst({ where: eq(oauthCredentials.id, c.oauthTokenId) });
  return cred ? decryptString(cred.refreshTokenEncrypted) : null;
}

async function callViewFor(c: Client, strict: boolean): Promise<CallViewRow[]> {
  if (!c.customerId || !c.oauthTokenId) return [];
  try {
    const token = await refreshTokenFor(c);
    return token ? await pullCallViewRows(token, c.customerId, c.loginCustomerId) : [];
  } catch (e) {
    // The signed-case alert stores its verdict once: fail and retry next
    // hour rather than read an ad call as organic for good.
    if (strict) throw e;
    console.error(`[cost-per-case] call_view pull failed for ${c.name} (${c.id}), continuing without it:`, e);
    return [];
  }
}

// The client's real (Signed) and junk tags, as the daily sync reads them.
export async function tagRules(clientId: string): Promise<{ signed: string[]; junk: string[] }> {
  const rows = await db
    .select({ tag: ppcCallrailTagCategories.callrailTagName, rollup: ppcCallrailTagCategories.rollup })
    .from(ppcCallrailTagCategories)
    .where(eq(ppcCallrailTagCategories.ppcClientId, clientId));
  const signed = rows.filter((r) => r.rollup === "real").map((r) => r.tag);
  return { signed: signed.length ? signed : ["Signed"], junk: rows.filter((r) => r.rollup === "junk").map((r) => r.tag) };
}

// Campaigns a call can carry that are never this account's: its LSA
// campaigns, and every campaign of the other accounts on its CallRail company.
async function foreignCampaignsFor(c: Client): Promise<Array<{ id: string; name: string }>> {
  return db
    .select({ id: ppcCampaigns.googleAdsCampaignId, name: ppcCampaigns.name })
    .from(ppcCampaigns)
    .innerJoin(ppcClients, eq(ppcCampaigns.ppcClientId, ppcClients.id))
    .where(
      or(
        and(eq(ppcCampaigns.ppcClientId, c.id), sql`${ppcCampaigns.advertisingChannelType} = 'LOCAL_SERVICES'`),
        and(ne(ppcClients.id, c.id), eq(ppcClients.callrailCompanyId, c.companyId ?? "")),
      ),
    );
}

// strict (the signed-case alert): any failed read throws instead of being
// skipped, so nothing is decided on partial data.
export async function forClient(c: Client, from: string, to: string, opts: { strict?: boolean } = {}): Promise<CostPerCaseRow> {
  if (!c.companyId) return { id: c.id, name: c.name, ok: false, error: "No CallRail linked." };
  try {
    const lookbackFrom = addDays(from, -FIRST_TOUCH_LOOKBACK_DAYS);
    const strict = !!opts.strict;
    const [campaignRows, spend, rules, foreign, calls, callView, trackerTypes] = await Promise.all([
      // Every campaign of the account, not only those that spent in the
      // window: a signed person's first call can be on one paused since.
      // LSA is never ads spend here (LSA campaigns can sit in the same
      // Google Ads account as LSA moves into it).
      db
        .select({ id: ppcCampaigns.id, googleId: ppcCampaigns.googleAdsCampaignId, name: ppcCampaigns.name, type: ppcCampaigns.advertisingChannelType })
        .from(ppcCampaigns)
        .where(and(eq(ppcCampaigns.ppcClientId, c.id), sql`coalesce(${ppcCampaigns.advertisingChannelType}, '') <> 'LOCAL_SERVICES'`)),
      db
        .select({ campaignId: ppcAdsDaily.campaignId, cost: sql<string>`sum(${ppcAdsDaily.costMicros})` })
        .from(ppcAdsDaily)
        .where(and(eq(ppcAdsDaily.ppcClientId, c.id), gte(ppcAdsDaily.date, from), lte(ppcAdsDaily.date, to)))
        .groupBy(ppcAdsDaily.campaignId),
      tagRules(c.id),
      foreignCampaignsFor(c),
      // Calls and form fills, read further back than the window to find
      // signed people's first touch.
      Promise.all([pullCallCampaigns(c.companyId, lookbackFrom, to), pullFormCampaigns(c.companyId, lookbackFrom, to)]),
      callViewFor(c, strict),
      listTrackerSourceTypes(c.companyId, { strict }),
    ]);
    const [callList, formList] = calls;
    const costById = new Map(spend.map((s) => [s.campaignId, Number(s.cost ?? 0) / 1_000_000]));
    const matchedCalls = matchAdCalls(callList, callView, { ppcTrackers: c.trackerFilters, gmbTrackers: c.gmbFilters }, trackerTypes);
    const result = costPerCase(
      campaignRows.map((r) => ({ id: r.googleId, name: r.name, type: r.type, cost: costById.get(r.id) ?? 0 })),
      [...matchedCalls, ...formList.map((f) => ({ ...f, form: true }))],
      {
        signedTags: rules.signed,
        junkTags: rules.junk,
        foreignCampaigns: foreign,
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

export async function clients(id?: string): Promise<Client[]> {
  return db
    .select({
      id: ppcClients.id,
      name: ppcClients.name,
      companyId: ppcClients.callrailCompanyId,
      trackerFilters: ppcClients.signedCaseNameFilters,
      gmbFilters: ppcClients.gmbCallrailNameFilters,
      customerId: ppcClients.googleAdsCustomerId,
      loginCustomerId: ppcClients.googleAdsLoginCustomerId,
      oauthTokenId: ppcClients.googleAdsOauthTokenId,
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
