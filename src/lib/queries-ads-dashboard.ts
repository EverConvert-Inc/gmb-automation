import { and, eq, gte, lte, sql } from "drizzle-orm";
import { enums } from "google-ads-api";
import { db } from "./db/client";
import {
  oauthCredentials,
  ppcClients,
  ppcKeywordsDaily,
  ppcSearchCampaignsDaily,
  ppcSearchTermsDaily,
  ppcNegativeKeywords,
  ppcNegativeLists,
  ppcPmaxSearchTermsDaily,
  ppcSearchTermConversionsDaily,
} from "./db/schema";
import { decryptString } from "./crypto";
import { campaignChannel, getCustomer, localServicesPmaxCampaignIdsOrEmpty } from "./google-ads";
import { auditConversionActions, type AuditActionInput } from "./ads-conversion-audit";
import { eachIsoDate, type WindowCoverage } from "./ads-dashboard-compare";
import { SYNC_COVERAGE_CAMPAIGN_ID } from "./ppc-search-terms-sync";
import { daysInMonthOf, pacingRow, type PacingRow, type PacingStatus } from "./queries-google-ads-pacing";
import type { PacingRead } from "./ads-account-health";
import { effectiveBidding, type AdGroupHealth } from "./ads-standards";
import { statusRank } from "./google-ads-format";
import {
  buildReviewTerms,
  keywordRollup,
  ownKeywordWords,
  REVIEW_RULES,
  summarize,
  wordRollup,
  type KeywordRollupRow,
  type OtherAccount,
  type ReviewSummary,
  type ReviewTerm,
  type TermConversionRow,
  type TermPlaceRow,
  type WordRow,
} from "./ads-search-term-review";
import { resolveChannels, type CampaignChannels } from "./ads-channel-priority";
import { readAccountChannelSettings } from "./google-ads-channel-priority";

// Read side of the Ads Dashboard (/ads). Search terms, keywords and Search
// campaign totals come from the three ppc_*_daily tables written by
// ppc-search-terms-sync.ts. Impression share and the conversion-action
// audit are queried live from Google Ads for the exact window on screen:
// impression share is a ratio that can't be summed from daily rows, and
// the audit is about the account's CURRENT configuration.

export type Range = { from: string; to: string };

export type Totals = {
  clicks: number;
  impressions: number;
  cost: number; // dollars
  conversions: number;
};

const ZERO: Totals = { clicks: 0, impressions: 0, cost: 0, conversions: 0 };

function toTotals(r: {
  clicks: string | number | null;
  impressions: string | number | null;
  costMicros: string | number | null;
  conversions: string | number | null;
}): Totals {
  return {
    clicks: Number(r.clicks ?? 0),
    impressions: Number(r.impressions ?? 0),
    cost: Number(r.costMicros ?? 0) / 1_000_000,
    conversions: Number(r.conversions ?? 0),
  };
}

function plus(a: Totals, b: Totals): Totals {
  return {
    clicks: a.clicks + b.clicks,
    impressions: a.impressions + b.impressions,
    cost: a.cost + b.cost,
    conversions: a.conversions + b.conversions,
  };
}

function minus(a: Totals, b: Totals): Totals {
  return {
    clicks: a.clicks - b.clicks,
    impressions: a.impressions - b.impressions,
    cost: a.cost - b.cost,
    conversions: a.conversions - b.conversions,
  };
}

function stringifyError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  // google-ads-api rejects with { errors: [{ message }] } objects.
  const messages = (err as { errors?: Array<{ message?: string }> } | null)?.errors
    ?.map((e) => e.message)
    .filter(Boolean);
  if (messages && messages.length > 0) return messages.join(" · ");
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

// ---------------------------------------------------------------------------
// Client lookup (the all-clients overview lives in queries-ads-health.ts)
// ---------------------------------------------------------------------------

export async function getAdsDashboardClient(id: string) {
  // A malformed id would make Postgres throw on the uuid cast.
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  return (
    (await db.query.ppcClients.findFirst({
      where: eq(ppcClients.id, id),
      columns: {
        id: true,
        name: true,
        googleAdsCustomerId: true,
        googleAdsOauthTokenId: true,
      },
    })) ?? null
  );
}

// ---------------------------------------------------------------------------
// Stored totals
// ---------------------------------------------------------------------------

async function campaignTotals(clientId: string, r: Range): Promise<Totals> {
  const [row] = await db
    .select({
      clicks: sql<string>`sum(${ppcSearchCampaignsDaily.clicks})`,
      impressions: sql<string>`sum(${ppcSearchCampaignsDaily.impressions})`,
      costMicros: sql<string>`sum(${ppcSearchCampaignsDaily.costMicros})`,
      conversions: sql<string>`sum(${ppcSearchCampaignsDaily.conversions})`,
    })
    .from(ppcSearchCampaignsDaily)
    .where(
      and(
        eq(ppcSearchCampaignsDaily.ppcClientId, clientId),
        gte(ppcSearchCampaignsDaily.date, r.from),
        lte(ppcSearchCampaignsDaily.date, r.to),
      ),
    );
  return row ? toTotals(row) : ZERO;
}

async function keywordTotals(clientId: string, r: Range): Promise<Totals> {
  const [row] = await db
    .select({
      clicks: sql<string>`sum(${ppcKeywordsDaily.clicks})`,
      impressions: sql<string>`sum(${ppcKeywordsDaily.impressions})`,
      costMicros: sql<string>`sum(${ppcKeywordsDaily.costMicros})`,
      conversions: sql<string>`sum(${ppcKeywordsDaily.conversions})`,
    })
    .from(ppcKeywordsDaily)
    .where(
      and(
        eq(ppcKeywordsDaily.ppcClientId, clientId),
        gte(ppcKeywordsDaily.date, r.from),
        lte(ppcKeywordsDaily.date, r.to),
      ),
    );
  return row ? toTotals(row) : ZERO;
}

// How many days of a window a completed sync has pulled, counted from the
// coverage markers the sync writes (see SYNC_COVERAGE_CAMPAIGN_ID). A window
// synced before the markers existed counts as not synced until its next run.
async function storedCoverage(clientId: string, r: Range): Promise<WindowCoverage> {
  const [row] = await db
    .select({ days: sql<string>`count(distinct ${ppcSearchCampaignsDaily.date})` })
    .from(ppcSearchCampaignsDaily)
    .where(
      and(
        eq(ppcSearchCampaignsDaily.ppcClientId, clientId),
        eq(ppcSearchCampaignsDaily.googleAdsCampaignId, SYNC_COVERAGE_CAMPAIGN_ID),
        gte(ppcSearchCampaignsDaily.date, r.from),
        lte(ppcSearchCampaignsDaily.date, r.to),
      ),
    );
  return { syncedDays: Number(row?.days ?? 0), totalDays: eachIsoDate(r.from, r.to).length };
}

// ---------------------------------------------------------------------------
// Search terms
// ---------------------------------------------------------------------------

export type SearchTermRow = Totals & {
  searchTerm: string;
  keywords: string[];
  // True when part or all of this term's clicks had no triggering keyword.
  hasKeywordless: boolean;
  campaigns: string[];
  prior: Totals | null; // null = term absent from the comparison window
};

async function searchTermRows(clientId: string, r: Range) {
  const rows = await db
    .select({
      searchTerm: ppcSearchTermsDaily.searchTerm,
      clicks: sql<string>`sum(${ppcSearchTermsDaily.clicks})`,
      impressions: sql<string>`sum(${ppcSearchTermsDaily.impressions})`,
      costMicros: sql<string>`sum(${ppcSearchTermsDaily.costMicros})`,
      conversions: sql<string>`sum(${ppcSearchTermsDaily.conversions})`,
      keywords: sql<string[] | null>`array_agg(distinct ${ppcSearchTermsDaily.keywordText}) filter (where ${ppcSearchTermsDaily.keywordText} <> '')`,
      hasKeywordless: sql<boolean>`bool_or(${ppcSearchTermsDaily.keywordText} = '')`,
      campaigns: sql<string[]>`array_agg(distinct ${ppcSearchTermsDaily.campaignName})`,
      keywordlessClicks: sql<string>`coalesce(sum(${ppcSearchTermsDaily.clicks}) filter (where ${ppcSearchTermsDaily.keywordText} = ''), 0)`,
      keywordlessImpressions: sql<string>`coalesce(sum(${ppcSearchTermsDaily.impressions}) filter (where ${ppcSearchTermsDaily.keywordText} = ''), 0)`,
      keywordlessCostMicros: sql<string>`coalesce(sum(${ppcSearchTermsDaily.costMicros}) filter (where ${ppcSearchTermsDaily.keywordText} = ''), 0)`,
      keywordlessConversions: sql<string>`coalesce(sum(${ppcSearchTermsDaily.conversions}) filter (where ${ppcSearchTermsDaily.keywordText} = ''), 0)`,
    })
    .from(ppcSearchTermsDaily)
    .where(
      and(
        eq(ppcSearchTermsDaily.ppcClientId, clientId),
        gte(ppcSearchTermsDaily.date, r.from),
        lte(ppcSearchTermsDaily.date, r.to),
      ),
    )
    .groupBy(ppcSearchTermsDaily.searchTerm);
  return rows;
}

export type SearchTermsReconciliation = {
  // Search campaign totals — the figure everything below adds up to.
  campaign: Totals;
  // Listed search terms a keyword triggered.
  listedKeyworded: Totals;
  // Listed search terms no keyword triggered.
  listedKeywordless: Totals;
  // Gap 1: keyword traffic whose search term Google withholds (privacy
  // threshold) = keyword totals - listed keyword-triggered terms.
  privacyHidden: Totals;
  // Gap 2: Search-campaign traffic no keyword triggered and no term was
  // reported for = (campaign - keyword totals) - listed no-keyword terms.
  keywordlessUnlisted: Totals;
  // All traffic no keyword triggered = campaign - keyword totals.
  keywordlessAll: Totals;
};

export type SearchTermsReport = {
  rows: SearchTermRow[]; // every listed term, cost-descending
  reconciliation: SearchTermsReconciliation;
  priorReconciliation: SearchTermsReconciliation;
  coverage: WindowCoverage;
  priorCoverage: WindowCoverage;
};

function reconcile(
  rows: Awaited<ReturnType<typeof searchTermRows>>,
  campaign: Totals,
  keyword: Totals,
): SearchTermsReconciliation {
  let listedAll = ZERO;
  let listedKeywordless = ZERO;
  for (const r of rows) {
    const all = toTotals(r);
    const kl = toTotals({
      clicks: r.keywordlessClicks,
      impressions: r.keywordlessImpressions,
      costMicros: r.keywordlessCostMicros,
      conversions: r.keywordlessConversions,
    });
    listedAll = plus(listedAll, all);
    listedKeywordless = plus(listedKeywordless, kl);
  }
  const listedKeyworded = minus(listedAll, listedKeywordless);
  const keywordlessAll = minus(campaign, keyword);
  return {
    campaign,
    listedKeyworded,
    listedKeywordless,
    privacyHidden: minus(keyword, listedKeyworded),
    keywordlessUnlisted: minus(keywordlessAll, listedKeywordless),
    keywordlessAll,
  };
}

export async function getSearchTermsReport(
  clientId: string,
  range: Range,
  prior: Range,
): Promise<SearchTermsReport> {
  const [rows, priorRows, campaign, priorCampaign, keyword, priorKeyword, coverage, priorCoverage] =
    await Promise.all([
      searchTermRows(clientId, range),
      searchTermRows(clientId, prior),
      campaignTotals(clientId, range),
      campaignTotals(clientId, prior),
      keywordTotals(clientId, range),
      keywordTotals(clientId, prior),
      storedCoverage(clientId, range),
      storedCoverage(clientId, prior),
    ]);
  const priorByTerm = new Map(priorRows.map((r) => [r.searchTerm, toTotals(r)]));
  return {
    rows: rows
      .map((r) => ({
        ...toTotals(r),
        searchTerm: r.searchTerm,
        keywords: r.keywords ?? [],
        hasKeywordless: r.hasKeywordless,
        campaigns: r.campaigns,
        prior: priorByTerm.get(r.searchTerm) ?? null,
      }))
      .sort((a, b) => b.cost - a.cost || b.clicks - a.clicks),
    reconciliation: reconcile(rows, campaign, keyword),
    priorReconciliation: reconcile(priorRows, priorCampaign, priorKeyword),
    coverage,
    priorCoverage,
  };
}

// ---------------------------------------------------------------------------
// Search-term review (the list people act on)
// ---------------------------------------------------------------------------

export type SearchTermsReview = {
  terms: ReviewTerm[];
  summary: ReviewSummary;
  words: WordRow[];
  keywords: KeywordRollupRow[];
  // Search spend / leads in the window; null when no lead was recorded.
  costPerLead: number | null;
  leads: number;
  campaigns: Array<{ id: string; name: string; cost: number }>;
  // True when the account's negatives have been stored at least once, so
  // "blocked" covers shared lists too and not just Google's own status.
  negativesKnown: boolean;
  // Other clients' accounts each term also ran in (Search only), by term.
  others: Record<string, OtherAccount[]>;
};

export type SearchTermChannel = "search" | "pmax";

// The same search terms in OTHER active clients' Search campaigns over the
// same dates: what they cost there, whether a negative already blocks them
// there, and whether they brought a lead there (same lead rule as
// queries-search-term-waste.ts). Only terms this client has are looked up.
async function otherAccountsForTerms(clientId: string, r: Range): Promise<Record<string, OtherAccount[]>> {
  const rows = await db.execute<{
    client_id: string;
    name: string;
    search_term: string;
    clicks: string;
    cost_micros: string;
    open_cost_micros: string;
    campaign_ids: string[] | null;
    lead: boolean;
    is_keyword: boolean;
  }>(sql`
    with mine as (
      select distinct search_term from ppc_search_terms_daily
      where ppc_client_id = ${clientId} and date between ${r.from} and ${r.to}
    ),
    t as (
      select d.ppc_client_id, d.search_term, sum(d.clicks) as clicks, sum(d.cost_micros) as cost_micros,
             sum(d.conversions) as conversions,
             coalesce(sum(d.cost_micros) filter (where d.is_open), 0) as open_cost_micros,
             array_agg(distinct d.google_ads_campaign_id) filter (where d.is_open) as campaign_ids,
             bool_or(d.status in ('ADDED', 'ADDED_EXCLUDED')) as is_keyword
      from (
        select *, (blocked_by = '' and status not in ('EXCLUDED', 'ADDED_EXCLUDED')) as is_open
        from ppc_search_terms_daily
        where ppc_client_id <> ${clientId} and date between ${r.from} and ${r.to}
      ) d
      join mine on mine.search_term = d.search_term
      group by d.ppc_client_id, d.search_term
    ),
    c as (
      select ppc_client_id, search_term,
             sum(conversions) filter (where bucket not in ('calls', 'forms', 'signed', 'qualified')) as non_lead,
             sum(all_conversions) filter (where bucket in ('signed', 'qualified')) as signed_or_qualified
      from ppc_search_term_conversions_daily
      where ppc_client_id <> ${clientId} and date between ${r.from} and ${r.to} and ad_group_id <> ''
      group by ppc_client_id, search_term
    )
    select t.ppc_client_id as client_id, cl.name, t.search_term, t.clicks, t.cost_micros, t.open_cost_micros, t.campaign_ids,
           (t.conversions - coalesce(c.non_lead, 0) >= ${REVIEW_RULES.leadEpsilon} or coalesce(c.signed_or_qualified, 0) > 0) as lead,
           t.is_keyword
    from t
    join ppc_clients cl on cl.id = t.ppc_client_id and cl.is_active
      and cl.google_ads_customer_id is not null and cl.google_ads_oauth_token_id is not null
    left join c on c.ppc_client_id = t.ppc_client_id and c.search_term = t.search_term
    order by t.cost_micros desc`);
  const out: Record<string, OtherAccount[]> = {};
  for (const x of Array.from(rows)) {
    (out[x.search_term] ??= []).push({
      clientId: x.client_id,
      name: x.name,
      clicks: Number(x.clicks ?? 0),
      cost: Number(x.cost_micros ?? 0) / 1_000_000,
      openCost: Number(x.open_cost_micros ?? 0) / 1_000_000,
      campaignIds: x.campaign_ids ?? [],
      lead: x.lead === true,
      isKeyword: x.is_keyword === true,
    });
  }
  return out;
}

async function reviewRows(clientId: string, r: Range, channel: SearchTermChannel): Promise<TermPlaceRow[]> {
  if (channel === "pmax") {
    const t = ppcPmaxSearchTermsDaily;
    const rows = await db
      .select({
        searchTerm: t.searchTerm,
        campaignId: t.googleAdsCampaignId,
        campaignName: sql<string>`max(${t.campaignName})`,
        blockedBy: sql<string>`max(${t.blockedBy})`,
        clicks: sql<string>`sum(${t.clicks})`,
        impressions: sql<string>`sum(${t.impressions})`,
        costMicros: sql<string>`sum(${t.costMicros})`,
        conversions: sql<string>`sum(${t.conversions})`,
        lastDate: sql<string>`max(${t.date})::text`,
      })
      .from(t)
      .where(and(eq(t.ppcClientId, clientId), gte(t.date, r.from), lte(t.date, r.to)))
      .groupBy(t.searchTerm, t.googleAdsCampaignId);
    return rows.map((x) => ({
      searchTerm: x.searchTerm,
      campaignId: x.campaignId,
      campaignName: x.campaignName,
      adGroupId: "",
      adGroupName: "",
      keywordText: "",
      keywordMatchType: "",
      searchTermMatchType: "",
      status: "",
      blockedBy: x.blockedBy,
      clicks: Number(x.clicks ?? 0),
      impressions: Number(x.impressions ?? 0),
      cost: Number(x.costMicros ?? 0) / 1_000_000,
      conversions: Number(x.conversions ?? 0),
      lastDate: x.lastDate,
    }));
  }
  const t = ppcSearchTermsDaily;
  const rows = await db
    .select({
      searchTerm: t.searchTerm,
      campaignId: t.googleAdsCampaignId,
      campaignName: sql<string>`max(${t.campaignName})`,
      adGroupId: t.adGroupId,
      adGroupName: sql<string>`max(${t.adGroupName})`,
      keywordText: t.keywordText,
      keywordMatchType: t.keywordMatchType,
      searchTermMatchType: t.searchTermMatchType,
      // Status is the term's state in the ad group as of each row's sync;
      // the newest row carries the current one.
      status: sql<string>`(array_agg(${t.status} order by ${t.date} desc))[1]`,
      blockedBy: sql<string>`max(${t.blockedBy})`,
      clicks: sql<string>`sum(${t.clicks})`,
      impressions: sql<string>`sum(${t.impressions})`,
      costMicros: sql<string>`sum(${t.costMicros})`,
      conversions: sql<string>`sum(${t.conversions})`,
      lastDate: sql<string>`max(${t.date})::text`,
    })
    .from(t)
    .where(and(eq(t.ppcClientId, clientId), gte(t.date, r.from), lte(t.date, r.to)))
    .groupBy(t.searchTerm, t.googleAdsCampaignId, t.adGroupId, t.keywordText, t.keywordMatchType, t.searchTermMatchType);
  return rows.map((x) => ({
    ...x,
    clicks: Number(x.clicks ?? 0),
    impressions: Number(x.impressions ?? 0),
    cost: Number(x.costMicros ?? 0) / 1_000_000,
    conversions: Number(x.conversions ?? 0),
  }));
}

async function reviewConversions(clientId: string, r: Range, channel: SearchTermChannel): Promise<TermConversionRow[]> {
  const t = ppcSearchTermConversionsDaily;
  const rows = await db
    .select({
      searchTerm: t.searchTerm,
      bucket: t.bucket,
      conversions: sql<string>`sum(${t.conversions})`,
      allConversions: sql<string>`sum(${t.allConversions})`,
    })
    .from(t)
    .where(
      and(
        eq(t.ppcClientId, clientId),
        gte(t.date, r.from),
        lte(t.date, r.to),
        // Performance Max rows are the ones with no ad group.
        channel === "pmax" ? eq(t.adGroupId, "") : sql`${t.adGroupId} <> ''`,
      ),
    )
    .groupBy(t.searchTerm, t.bucket);
  return rows.map((x) => ({ ...x, conversions: Number(x.conversions ?? 0), allConversions: Number(x.allConversions ?? 0) }));
}

async function priorTermTotals(clientId: string, r: Range, channel: SearchTermChannel) {
  const t = channel === "pmax" ? ppcPmaxSearchTermsDaily : ppcSearchTermsDaily;
  const rows = await db
    .select({ searchTerm: t.searchTerm, clicks: sql<string>`sum(${t.clicks})`, costMicros: sql<string>`sum(${t.costMicros})` })
    .from(t)
    .where(and(eq(t.ppcClientId, clientId), gte(t.date, r.from), lte(t.date, r.to)))
    .groupBy(t.searchTerm);
  return new Map(rows.map((x) => [x.searchTerm, { clicks: Number(x.clicks ?? 0), cost: Number(x.costMicros ?? 0) / 1_000_000 }]));
}

// `through` is the last day data runs to (yesterday, Eastern): "too recent
// to judge" is measured back from it.
export async function getSearchTermsReview(
  clientId: string,
  range: Range,
  prior: Range,
  through: string,
  channel: SearchTermChannel = "search",
): Promise<SearchTermsReview> {
  const [rows, conversions, priorTotals, [negCount], [listCount], others] = await Promise.all([
    reviewRows(clientId, range, channel),
    reviewConversions(clientId, range, channel),
    priorTermTotals(clientId, prior, channel),
    db.select({ n: sql<string>`count(*)` }).from(ppcNegativeKeywords).where(eq(ppcNegativeKeywords.ppcClientId, clientId)),
    db.select({ n: sql<string>`count(*)` }).from(ppcNegativeLists).where(eq(ppcNegativeLists.ppcClientId, clientId)),
    channel === "search" ? otherAccountsForTerms(clientId, range) : Promise.resolve({} as Record<string, OtherAccount[]>),
  ]);
  // Cost per lead is priced on the terms themselves (the visible part of
  // the spend): what was spent here over the leads it brought.
  const first = buildReviewTerms(rows, conversions, priorTotals, { through, costPerLead: null });
  const leads = first.reduce((n, t) => n + t.leads + t.unsplit, 0);
  const spend = first.reduce((n, t) => n + t.cost, 0);
  const costPerLead = leads >= REVIEW_RULES.minLeadsForCostPerLead ? spend / leads : null;
  const terms = costPerLead === null ? first : buildReviewTerms(rows, conversions, priorTotals, { through, costPerLead });
  const campaigns = new Map<string, { id: string; name: string; cost: number }>();
  for (const r of rows) {
    const c = campaigns.get(r.campaignId) ?? { id: r.campaignId, name: r.campaignName, cost: 0 };
    c.cost += r.cost;
    campaigns.set(r.campaignId, c);
  }
  return {
    terms,
    summary: summarize(terms),
    words: wordRollup(terms, ownKeywordWords(rows)),
    keywords: channel === "pmax" ? [] : keywordRollup(rows, terms),
    costPerLead,
    leads,
    campaigns: [...campaigns.values()].sort((a, b) => b.cost - a.cost),
    negativesKnown: Number(negCount?.n ?? 0) + Number(listCount?.n ?? 0) > 0,
    others,
  };
}

// ---------------------------------------------------------------------------
// Keywords
// ---------------------------------------------------------------------------

export type KeywordRow = Totals & {
  key: string; // adGroupId/criterionId
  keywordText: string;
  matchType: string;
  campaignName: string;
  adGroupName: string;
  prior: Totals | null;
};

async function keywordRows(clientId: string, r: Range) {
  return db
    .select({
      adGroupId: ppcKeywordsDaily.adGroupId,
      criterionId: ppcKeywordsDaily.criterionId,
      keywordText: sql<string>`max(${ppcKeywordsDaily.keywordText})`,
      matchType: sql<string>`max(${ppcKeywordsDaily.matchType})`,
      campaignName: sql<string>`max(${ppcKeywordsDaily.campaignName})`,
      adGroupName: sql<string>`max(${ppcKeywordsDaily.adGroupName})`,
      clicks: sql<string>`sum(${ppcKeywordsDaily.clicks})`,
      impressions: sql<string>`sum(${ppcKeywordsDaily.impressions})`,
      costMicros: sql<string>`sum(${ppcKeywordsDaily.costMicros})`,
      conversions: sql<string>`sum(${ppcKeywordsDaily.conversions})`,
    })
    .from(ppcKeywordsDaily)
    .where(
      and(
        eq(ppcKeywordsDaily.ppcClientId, clientId),
        gte(ppcKeywordsDaily.date, r.from),
        lte(ppcKeywordsDaily.date, r.to),
      ),
    )
    .groupBy(ppcKeywordsDaily.adGroupId, ppcKeywordsDaily.criterionId);
}

export type KeywordReport = {
  rows: KeywordRow[]; // cost-descending
  totals: Totals;
  priorTotals: Totals;
  campaign: Totals; // Search campaign totals, for the no-keyword note
  coverage: WindowCoverage;
  priorCoverage: WindowCoverage;
};

export async function getKeywordReport(
  clientId: string,
  range: Range,
  prior: Range,
): Promise<KeywordReport> {
  const [rows, priorRows, totals, priorTotals, campaign, coverage, priorCoverage] = await Promise.all([
    keywordRows(clientId, range),
    keywordRows(clientId, prior),
    keywordTotals(clientId, range),
    keywordTotals(clientId, prior),
    campaignTotals(clientId, range),
    storedCoverage(clientId, range),
    storedCoverage(clientId, prior),
  ]);
  const priorByKey = new Map(priorRows.map((r) => [`${r.adGroupId}/${r.criterionId}`, toTotals(r)]));
  return {
    rows: rows
      .map((r) => {
        const key = `${r.adGroupId}/${r.criterionId}`;
        return {
          ...toTotals(r),
          key,
          keywordText: r.keywordText,
          matchType: r.matchType,
          campaignName: r.campaignName,
          adGroupName: r.adGroupName,
          prior: priorByKey.get(key) ?? null,
        };
      })
      .sort((a, b) => b.cost - a.cost || b.clicks - a.clicks),
    totals,
    priorTotals,
    campaign,
    coverage,
    priorCoverage,
  };
}

// ---------------------------------------------------------------------------
// Live Google Ads: impression share + conversion-action audit
// ---------------------------------------------------------------------------

type GaqlRow = Record<string, Record<string, unknown> | undefined>;

async function liveCredentials(
  clientId: string,
): Promise<{ refreshToken: string; customerId: string; loginCustomerId: string | null }> {
  const client = await db.query.ppcClients.findFirst({ where: eq(ppcClients.id, clientId) });
  if (!client?.googleAdsOauthTokenId || !client.googleAdsCustomerId) {
    throw new Error("PPC client is not linked to Google Ads");
  }
  const cred = await db.query.oauthCredentials.findFirst({
    where: eq(oauthCredentials.id, client.googleAdsOauthTokenId),
  });
  if (!cred) throw new Error("OAuth credential row missing");
  return {
    refreshToken: decryptString(cred.refreshTokenEncrypted),
    customerId: client.googleAdsCustomerId,
    loginCustomerId: client.googleAdsLoginCustomerId,
  };
}

async function liveCustomer(clientId: string) {
  const { refreshToken, customerId, loginCustomerId } = await liveCredentials(clientId);
  return getCustomer(refreshToken, customerId, loginCustomerId);
}

function enumName(name: string, raw: unknown): string {
  if (typeof raw !== "number") return String(raw ?? "");
  const map = (enums as unknown as Record<string, Record<number, string> | undefined>)[name];
  return map?.[raw] ?? String(raw);
}

// Which impression-share metrics each resource accepts. Google rejects the
// whole query if any one selected metric is incompatible with the FROM
// resource, so each report selects only its own list.
//
// Confirmed live (per-field matrix, one query per field x resource): the
// first four work on keyword_view, campaign and ad_group;
// search_budget_lost_impression_share works on campaign only (budget is a
// campaign-level concept) and is rejected elsewhere with
// PROHIBITED_METRIC_IN_SELECT_OR_WHERE_CLAUSE.
export const IMPRESSION_SHARE_FIELDS = {
  keyword_view: [
    "search_impression_share",
    "search_rank_lost_impression_share",
    "search_top_impression_share",
    "search_absolute_top_impression_share",
  ],
  campaign: [
    "search_impression_share",
    "search_rank_lost_impression_share",
    "search_top_impression_share",
    "search_absolute_top_impression_share",
    "search_budget_lost_impression_share",
  ],
} as const;

export type ImpressionShare = {
  impressionShare: number | null;
  rankLost: number | null;
  topShare: number | null;
  absoluteTopShare: number | null;
  budgetLost: number | null;
};

function readShare(metrics: Record<string, unknown> | undefined): ImpressionShare {
  const n = (k: string) => (typeof metrics?.[k] === "number" ? (metrics[k] as number) : null);
  return {
    impressionShare: n("search_impression_share"),
    rankLost: n("search_rank_lost_impression_share"),
    topShare: n("search_top_impression_share"),
    absoluteTopShare: n("search_absolute_top_impression_share"),
    budgetLost: n("search_budget_lost_impression_share"),
  };
}

export type LiveImpressionShare = {
  // Keyed adGroupId/criterionId, matching KeywordRow.key.
  byKeyword: Map<string, ImpressionShare>;
  keywordError: string | null;
  campaigns: Array<ImpressionShare & { campaignId: string; campaignName: string; impressions: number }>;
  campaignError: string | null;
};

// Impression share for the exact window, straight from Google. No
// segments.date: the API returns the range-level ratio, which daily rows
// can't be summed into. Each level fails on its own — a rejected keyword
// query still leaves the campaign rows, and the page shows the error.
export async function getLiveImpressionShare(
  clientId: string,
  range: Range,
): Promise<LiveImpressionShare> {
  const out: LiveImpressionShare = {
    byKeyword: new Map(),
    keywordError: null,
    campaigns: [],
    campaignError: null,
  };
  let customer;
  try {
    customer = await liveCustomer(clientId);
  } catch (err) {
    out.keywordError = out.campaignError = stringifyError(err);
    return out;
  }
  const dateWhere = `segments.date BETWEEN '${range.from}' AND '${range.to}'`;
  await Promise.all([
    (async () => {
      try {
        const rows = (await customer.query(`
          SELECT ad_group.id, ad_group_criterion.criterion_id,
                 ${IMPRESSION_SHARE_FIELDS.keyword_view.map((f) => `metrics.${f}`).join(", ")}
          FROM keyword_view WHERE ${dateWhere}`)) as GaqlRow[];
        for (const r of rows) {
          out.byKeyword.set(
            `${r.ad_group?.id}/${r.ad_group_criterion?.criterion_id}`,
            readShare(r.metrics),
          );
        }
      } catch (err) {
        out.keywordError = stringifyError(err);
      }
    })(),
    (async () => {
      try {
        const rows = (await customer.query(`
          SELECT campaign.id, campaign.name, metrics.impressions,
                 ${IMPRESSION_SHARE_FIELDS.campaign.map((f) => `metrics.${f}`).join(", ")}
          FROM campaign
          WHERE campaign.advertising_channel_type = 'SEARCH' AND ${dateWhere}`)) as GaqlRow[];
        out.campaigns = rows
          .map((r) => ({
            ...readShare(r.metrics),
            campaignId: String(r.campaign?.id ?? ""),
            campaignName: String(r.campaign?.name ?? ""),
            impressions: Number(r.metrics?.impressions ?? 0),
          }))
          .sort((a, b) => b.impressions - a.impressions);
      } catch (err) {
        out.campaignError = stringifyError(err);
      }
    })(),
  ]);
  return out;
}

export type ConversionAudit =
  | { ok: true; audit: ReturnType<typeof auditConversionActions>; priorTotal: number }
  | { ok: false; error: string };

// Every conversion action on the account, with what each contributed to
// metrics.conversions in the window (and the comparison window), split by
// campaign channel. Live, never stored: it reports the account's current
// setup. metrics.all_conversions is read here ONLY to show what an action
// records without counting — it is never used as a conversion figure.
export async function getConversionAudit(
  clientId: string,
  range: Range,
  // Null skips the comparison query (the account-health sync has no use
  // for it).
  prior: Range | null,
): Promise<ConversionAudit> {
  try {
    const customer = await liveCustomer(clientId);
    const byAction = (r: Range) =>
      customer.query(`
        SELECT campaign.id, campaign.advertising_channel_type, segments.conversion_action,
               segments.conversion_action_name, metrics.conversions, metrics.all_conversions
        FROM campaign
        WHERE segments.date BETWEEN '${r.from}' AND '${r.to}'`) as Promise<GaqlRow[]>;
    const [lsaPmaxIds, actionRows, current, previous] = await Promise.all([
      localServicesPmaxCampaignIdsOrEmpty(customer, `conversion audit ${clientId}`),
      customer.query(`
        SELECT conversion_action.id, conversion_action.name, conversion_action.status,
               conversion_action.type, conversion_action.category, conversion_action.origin,
               conversion_action.primary_for_goal,
               conversion_action.include_in_conversions_metric
        FROM conversion_action`) as Promise<GaqlRow[]>,
      byAction(range),
      prior ? byAction(prior) : Promise.resolve([] as GaqlRow[]),
    ]);

    const inputs = new Map<string, AuditActionInput>();
    for (const r of actionRows) {
      const a = r.conversion_action ?? {};
      const id = String(a.id ?? "");
      inputs.set(id, {
        id,
        name: String(a.name ?? ""),
        listed: true,
        status: enumName("ConversionActionStatus", a.status),
        type: enumName("ConversionActionType", a.type),
        category: enumName("ConversionActionCategory", a.category),
        origin: enumName("ConversionOrigin", a.origin),
        primaryForGoal: typeof a.primary_for_goal === "boolean" ? a.primary_for_goal : null,
        includeInConversionsMetric:
          typeof a.include_in_conversions_metric === "boolean"
            ? a.include_in_conversions_metric
            : null,
        conversions: 0,
        allConversions: 0,
        priorConversions: 0,
        byChannel: {},
      });
    }
    const entry = (r: GaqlRow): AuditActionInput => {
      const id = String(r.segments?.conversion_action ?? "").split("/").pop() ?? "";
      let a = inputs.get(id);
      if (!a) {
        a = {
          id,
          name: String(r.segments?.conversion_action_name ?? id),
          listed: false,
          status: "",
          type: "",
          category: "",
          origin: "",
          primaryForGoal: null,
          includeInConversionsMetric: null,
          conversions: 0,
          allConversions: 0,
          priorConversions: 0,
          byChannel: {},
        };
        inputs.set(id, a);
      }
      return a;
    };
    for (const r of current) {
      const a = entry(r);
      const conv = Number(r.metrics?.conversions ?? 0);
      a.conversions += conv;
      a.allConversions += Number(r.metrics?.all_conversions ?? 0);
      if (conv > 0) {
        const channel = campaignChannel(r.campaign?.advertising_channel_type, r.campaign?.id, lsaPmaxIds);
        a.byChannel[channel] = (a.byChannel[channel] ?? 0) + conv;
      }
    }
    let priorTotal = 0;
    for (const r of previous) {
      const conv = Number(r.metrics?.conversions ?? 0);
      if (conv === 0) continue;
      entry(r).priorConversions += conv;
      priorTotal += conv;
    }
    // Removed actions that did nothing in either window are noise.
    const relevant = Array.from(inputs.values()).filter(
      (a) => a.status === "ENABLED" || a.conversions > 0 || a.allConversions > 0 || a.priorConversions > 0,
    );
    return { ok: true, audit: auditConversionActions(relevant), priorTotal };
  } catch (err) {
    return { ok: false, error: stringifyError(err) };
  }
}

// ---- Overview: live campaign → ad group → ad breakdown -------------------
// Fetched on demand when a campaign row on /ads/overview is expanded. Ad
// groups and ads are aggregated over the selected range (segments.date is in
// the WHERE, not the SELECT, so Google sums each resource over the window).
// Status is NOT filtered — same current-vs-historical-status trap as the
// daily pulls. Performance Max campaigns use asset groups, not ad groups, so
// they return nothing here.

export type AdBreakdownRow = {
  id: string;
  name: string;
  type: string;
  status: string;
  strength: string;
  impressions: number;
  clicks: number;
  cost: number;
  conversions: number;
  ctr: number | null;
  cpc: number | null;
  costPerConv: number | null;
};

export type AdGroupBreakdownRow = {
  id: string;
  name: string;
  type: string;
  status: string;
  impressions: number;
  clicks: number;
  cost: number;
  conversions: number;
  ctr: number | null;
  cpc: number | null;
  costPerConv: number | null;
  ads: AdBreakdownRow[];
};

export async function getCampaignBreakdown(
  clientId: string,
  googleAdsCampaignId: string,
  range: Range,
): Promise<AdGroupBreakdownRow[]> {
  const customer = await liveCustomer(clientId);
  const campaignIdNum = Number(googleAdsCampaignId);
  if (!Number.isInteger(campaignIdNum)) throw new Error("invalid campaign id");
  const where = `campaign.id = ${campaignIdNum} AND segments.date BETWEEN '${range.from}' AND '${range.to}'`;

  const [agRows, adRows] = await Promise.all([
    customer.query(`
      SELECT ad_group.id, ad_group.name, ad_group.status, ad_group.type,
             metrics.impressions, metrics.clicks, metrics.conversions, metrics.cost_micros
      FROM ad_group
      WHERE ${where}`) as Promise<GaqlRow[]>,
    customer.query(`
      SELECT ad_group.id, ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group_ad.ad.type,
             ad_group_ad.status, ad_group_ad.ad_strength,
             metrics.impressions, metrics.clicks, metrics.conversions, metrics.cost_micros
      FROM ad_group_ad
      WHERE ${where}`) as Promise<GaqlRow[]>,
  ]);

  const num = (v: unknown) => Number(v ?? 0);
  const micros = (v: unknown) => num(v) / 1_000_000;
  const ratio = (a: number, b: number) => (b > 0 ? a / b : null);

  const adsByGroup = new Map<string, AdBreakdownRow[]>();
  for (const r of adRows) {
    const ag = r.ad_group ?? {};
    const aga = r.ad_group_ad ?? {};
    const ad = (aga.ad ?? {}) as Record<string, unknown>;
    const m = r.metrics ?? {};
    const groupId = String(ag.id ?? "");
    const cost = micros(m.cost_micros);
    const clicks = num(m.clicks);
    const impressions = num(m.impressions);
    const conversions = num(m.conversions);
    const type = enumName("AdType", ad.type);
    const row: AdBreakdownRow = {
      id: String(ad.id ?? ""),
      name: String(ad.name ?? "") || type || String(ad.id ?? ""),
      type,
      status: enumName("AdGroupAdStatus", aga.status),
      strength: enumName("AdStrength", aga.ad_strength),
      impressions,
      clicks,
      cost,
      conversions,
      ctr: ratio(clicks, impressions),
      cpc: ratio(cost, clicks),
      costPerConv: ratio(cost, conversions),
    };
    const list = adsByGroup.get(groupId) ?? [];
    list.push(row);
    adsByGroup.set(groupId, list);
  }

  const groups: AdGroupBreakdownRow[] = agRows.map((r) => {
    const ag = r.ad_group ?? {};
    const m = r.metrics ?? {};
    const id = String(ag.id ?? "");
    const cost = micros(m.cost_micros);
    const clicks = num(m.clicks);
    const impressions = num(m.impressions);
    const conversions = num(m.conversions);
    const ads = (adsByGroup.get(id) ?? []).sort((a, b) => statusRank(a.status) - statusRank(b.status) || b.cost - a.cost);
    return {
      id,
      name: String(ag.name ?? ""),
      type: enumName("AdGroupType", ag.type),
      status: enumName("AdGroupStatus", ag.status),
      impressions,
      clicks,
      cost,
      conversions,
      ctr: ratio(clicks, impressions),
      cpc: ratio(cost, clicks),
      costPerConv: ratio(cost, conversions),
      ads,
    };
  });

  return groups.sort((a, b) => statusRank(a.status) - statusRank(b.status) || b.cost - a.cost);
}

// ---- Overview: live Performance Max asset-group + asset breakdown ---------
// PMax has no ad groups/ads — it has asset groups (which carry metrics) and
// assets inside them (headlines, descriptions, images, videos). Asset groups
// are aggregated over the range; the assets are the current inventory with
// their performance label (not date-segmented — the label is a standing
// attribute). asset_group_asset.asset is a resource name, so asset content is
// fetched from the asset resource and joined by id.

export type PmaxAssetRow = {
  fieldType: string; // HEADLINE, DESCRIPTION, MARKETING_IMAGE, YOUTUBE_VIDEO, …
  assetType: string; // TEXT, IMAGE, YOUTUBE_VIDEO, …
  // asset_group_asset.primary_status: ELIGIBLE, LIMITED, NOT_ELIGIBLE, …
  // (v25 has no per-asset PMax performance_label — that's Search-only, on
  // ad_group_ad_asset_view — so eligibility is the signal we can show.)
  primaryStatus: string;
  content: string; // text for text assets; empty for image/video
  imageUrl: string | null; // full-size image URL for image assets
  videoId: string | null; // YouTube id for video assets
  videoTitle: string | null;
};

export type AssetGroupRow = {
  id: string;
  name: string;
  status: string;
  impressions: number;
  clicks: number;
  cost: number;
  conversions: number;
  ctr: number | null;
  cpc: number | null;
  costPerConv: number | null;
  assets: PmaxAssetRow[];
};

// Headlines first, then the rest in a sensible reading order.
const FIELD_TYPE_ORDER: Record<string, number> = {
  HEADLINE: 0,
  LONG_HEADLINE: 1,
  DESCRIPTION: 2,
  MARKETING_IMAGE: 3,
  SQUARE_MARKETING_IMAGE: 4,
  PORTRAIT_MARKETING_IMAGE: 5,
  LOGO: 6,
  YOUTUBE_VIDEO: 7,
};

export async function getPmaxCampaignBreakdown(
  clientId: string,
  googleAdsCampaignId: string,
  range: Range,
): Promise<{ groups: AssetGroupRow[]; assetsError: string | null }> {
  const customer = await liveCustomer(clientId);
  const campaignIdNum = Number(googleAdsCampaignId);
  if (!Number.isInteger(campaignIdNum)) throw new Error("invalid campaign id");
  const where = `campaign.id = ${campaignIdNum} AND segments.date BETWEEN '${range.from}' AND '${range.to}'`;

  // Asset groups (with metrics) are the core result; the asset-level detail is
  // best-effort. The two queries are independent, so fire them together; the
  // asset join stays non-fatal, so a rejected asset field still returns groups
  // (with the reason surfaced) instead of failing the whole row.
  const idOf = (resourceName: string) => resourceName.split("/").pop() ?? "";
  const [agResult, linkResult] = await Promise.allSettled([
    customer.query(`
      SELECT asset_group.id, asset_group.name, asset_group.status,
             metrics.impressions, metrics.clicks, metrics.conversions, metrics.cost_micros
      FROM asset_group
      WHERE ${where}`) as Promise<GaqlRow[]>,
    customer.query(`
      SELECT asset_group.id, asset_group_asset.field_type, asset_group_asset.primary_status,
             asset_group_asset.asset
      FROM asset_group_asset
      WHERE campaign.id = ${campaignIdNum} AND asset_group_asset.status = 'ENABLED'`) as Promise<GaqlRow[]>,
  ]);
  if (agResult.status === "rejected") throw agResult.reason;
  const agRows = agResult.value;

  const assetsByGroup = new Map<string, PmaxAssetRow[]>();
  let assetsError: string | null = null;
  if (linkResult.status === "rejected") {
    assetsError = stringifyError(linkResult.reason);
  } else {
    try {
      const linkRows = linkResult.value;

      const assetIds = [
      ...new Set(
        linkRows.map((r) => idOf(String((r.asset_group_asset ?? {}).asset ?? ""))).filter(Boolean),
      ),
    ];

    const content = new Map<
      string,
      { type: string; text: string; name: string; imageUrl: string; videoId: string; videoTitle: string }
    >();
    if (assetIds.length > 0) {
      const assetRows = (await customer.query(`
        SELECT asset.id, asset.type, asset.name, asset.text_asset.text,
               asset.image_asset.full_size.url,
               asset.youtube_video_asset.youtube_video_id, asset.youtube_video_asset.youtube_video_title
        FROM asset
        WHERE asset.id IN (${assetIds.join(", ")})`)) as GaqlRow[];
      for (const r of assetRows) {
        const a = r.asset ?? {};
        const textAsset = (a.text_asset ?? {}) as Record<string, unknown>;
        const imageAsset = (a.image_asset ?? {}) as Record<string, unknown>;
        const fullSize = (imageAsset.full_size ?? {}) as Record<string, unknown>;
        const video = (a.youtube_video_asset ?? {}) as Record<string, unknown>;
        content.set(String(a.id ?? ""), {
          type: enumName("AssetType", a.type),
          text: String(textAsset.text ?? ""),
          name: String(a.name ?? ""),
          imageUrl: String(fullSize.url ?? ""),
          videoId: String(video.youtube_video_id ?? ""),
          videoTitle: String(video.youtube_video_title ?? ""),
        });
      }
    }

    for (const r of linkRows) {
      const ag = r.asset_group ?? {};
      const aga = r.asset_group_asset ?? {};
      const groupId = String(ag.id ?? "");
      const c =
        content.get(idOf(String(aga.asset ?? ""))) ??
        { type: "", text: "", name: "", imageUrl: "", videoId: "", videoTitle: "" };
      const row: PmaxAssetRow = {
        fieldType: enumName("AssetFieldType", aga.field_type),
        assetType: c.type,
        primaryStatus: enumName("AssetLinkPrimaryStatus", aga.primary_status),
        content: c.text || (c.imageUrl || c.videoId ? "" : c.name),
        imageUrl: c.imageUrl || null,
        videoId: c.videoId || null,
        videoTitle: c.videoTitle || null,
      };
      const list = assetsByGroup.get(groupId) ?? [];
      list.push(row);
      assetsByGroup.set(groupId, list);
    }
    } catch (err) {
      // Asset detail unavailable — groups still render, and the reason is
      // surfaced to the UI instead of a bare "No assets".
      assetsError = stringifyError(err);
    }
  }

  const num = (v: unknown) => Number(v ?? 0);
  const micros = (v: unknown) => num(v) / 1_000_000;
  const ratio = (a: number, b: number) => (b > 0 ? a / b : null);

  const groups: AssetGroupRow[] = agRows.map((r) => {
    const ag = r.asset_group ?? {};
    const m = r.metrics ?? {};
    const id = String(ag.id ?? "");
    const cost = micros(m.cost_micros);
    const clicks = num(m.clicks);
    const impressions = num(m.impressions);
    const conversions = num(m.conversions);
    const assets = (assetsByGroup.get(id) ?? []).sort(
      (a, b) =>
        (FIELD_TYPE_ORDER[a.fieldType] ?? 99) - (FIELD_TYPE_ORDER[b.fieldType] ?? 99) ||
        a.content.localeCompare(b.content),
    );
    return {
      id,
      name: String(ag.name ?? ""),
      status: enumName("AssetGroupStatus", ag.status),
      impressions,
      clicks,
      cost,
      conversions,
      ctr: ratio(clicks, impressions),
      cpc: ratio(cost, clicks),
      costPerConv: ratio(cost, conversions),
      assets,
    };
  });

  return {
    groups: groups.sort((a, b) => statusRank(a.status) - statusRank(b.status) || b.cost - a.cost),
    assetsError,
  };
}

// ---- Pacing: live per-campaign budget vs spend for one account -----------
// The /ads/pacing account rows expand to this. Campaign budgets aren't stored,
// so they're pulled live (current budgets). Campaigns are grouped by budget,
// so a shared budget is counted once, with its campaigns listed under it.
// Pace is read over the same run of days the account itself was judged on
// (`runFrom`..`through`, all at the account's current budget) — never
// month-to-date spend against today's budget. With no run (account not
// judged), groups show spend only. Status is not filtered on the spend query
// (historical-status trap).

export type CampaignPacingLine = {
  campaignId: string; // Google campaign id
  name: string;
  type: string;
  status: string; // ENABLED / PAUSED / REMOVED
  servingStatus: string; // SERVING / ENDED / PENDING / ...
  spend: number; // month to date
};

export type BudgetPacingGroup = Omit<PacingRow, "clientId" | "name" | "status" | "asOf"> & {
  budgetId: string;
  budgetName: string;
  shared: boolean; // more than one campaign draws on it
  period: string;
  status: PacingStatus | "inactive"; // inactive: no campaign on it can serve
  campaigns: CampaignPacingLine[];
};

export async function getCampaignPacing(
  clientId: string,
  opts: { monthStart: string; through: string; runFrom: string | null },
): Promise<BudgetPacingGroup[]> {
  const customer = await liveCustomer(clientId);
  const { monthStart, through, runFrom } = opts;
  const daysInMonth = daysInMonthOf(monthStart);
  const daysElapsed = Number(through.slice(8, 10));
  const runDays = runFrom ? Math.round((Date.parse(through) - Date.parse(runFrom)) / 86_400_000) + 1 : 0;

  const [lsaPmaxIds, budgetRows, spendRows] = await Promise.all([
    localServicesPmaxCampaignIdsOrEmpty(customer, `pacing ${clientId}`),
    customer.query(`
      SELECT campaign.id, campaign.name, campaign.status, campaign.serving_status,
             campaign.advertising_channel_type,
             campaign_budget.id, campaign_budget.name, campaign_budget.amount_micros,
             campaign_budget.period
      FROM campaign`) as Promise<GaqlRow[]>,
    customer.query(`
      SELECT campaign.id, segments.date, metrics.cost_micros
      FROM campaign
      WHERE segments.date BETWEEN '${monthStart}' AND '${through}'`) as Promise<GaqlRow[]>,
  ]);

  const mtd = new Map<string, number>();
  const inRun = new Map<string, number>();
  for (const r of spendRows) {
    const id = String((r.campaign ?? {}).id ?? "");
    const date = String((r.segments ?? {}).date ?? "");
    const cost = Number((r.metrics ?? {}).cost_micros ?? 0) / 1_000_000;
    mtd.set(id, (mtd.get(id) ?? 0) + cost);
    if (runFrom && date >= runFrom) inRun.set(id, (inRun.get(id) ?? 0) + cost);
  }

  type Acc = {
    budgetId: string;
    budgetName: string;
    period: string;
    daily: number;
    campaigns: CampaignPacingLine[];
    runSpend: number;
    active: boolean;
  };
  const groups = new Map<string, Acc>();
  for (const r of budgetRows) {
    const c = r.campaign ?? {};
    const b = (r.campaign_budget ?? {}) as Record<string, unknown>;
    const id = String(c.id ?? "");
    const status = enumName("CampaignStatus", c.status);
    const servingStatus = enumName("CampaignServingStatus", c.serving_status);
    const spend = mtd.get(id) ?? 0;
    const canServe = status === "ENABLED" && servingStatus !== "ENDED" && servingStatus !== "PENDING";
    // Only campaigns that matter this month: spending, or able to serve.
    if (spend <= 0 && !canServe) continue;
    const budgetId = String(b.id ?? "") || `campaign:${id}`;
    const period = enumName("BudgetPeriod", b.period);
    const g = groups.get(budgetId) ?? {
      budgetId,
      budgetName: String(b.name ?? ""),
      period,
      daily: period === "DAILY" ? Number(b.amount_micros ?? 0) / 1_000_000 : 0,
      campaigns: [],
      runSpend: 0,
      active: false,
    };
    g.campaigns.push({
      campaignId: id,
      name: String(c.name ?? ""),
      type: campaignChannel(c.advertising_channel_type, id, lsaPmaxIds),
      status,
      servingStatus,
      spend,
    });
    g.runSpend += inRun.get(id) ?? 0;
    if (canServe) g.active = true;
    groups.set(budgetId, g);
  }

  const out: BudgetPacingGroup[] = [...groups.values()].map((g) => {
    const spend = g.campaigns.reduce((n, c) => n + c.spend, 0);
    const read: PacingRead = !g.active
      ? { judged: false, reason: "no_budget", days: 0 }
      : g.period !== "DAILY"
        ? { judged: false, reason: "non_daily_budget", days: 0 }
        : !(g.daily > 0)
          ? { judged: false, reason: "no_budget", days: 0 }
          : runDays > 0
            ? {
                judged: true,
                days: runDays,
                from: runFrom!,
                avgDailySpend: g.runSpend / runDays,
                dailyBudget: g.daily,
                ratio: g.runSpend / runDays / g.daily,
              }
            : { judged: false, reason: "too_few_days", days: 0 };
    const row = pacingRow({
      clientId: "",
      name: "",
      asOf: through,
      dailyBudget: g.active ? g.daily : 0,
      spend,
      read,
      daysInMonth,
      daysElapsed,
    });
    return {
      dailyBudget: row.dailyBudget,
      monthlyBudget: row.monthlyBudget,
      spend: row.spend,
      pace: row.pace,
      avgDailySpend: row.avgDailySpend,
      runFrom: row.runFrom,
      runDays: row.runDays,
      projected: row.projected,
      vsBudget: row.vsBudget,
      neededPerDay: row.neededPerDay,
      budgetId: g.budgetId,
      budgetName: g.budgetName,
      shared: g.campaigns.length > 1,
      period: g.period,
      status: g.active ? row.status : "inactive",
      campaigns: g.campaigns.sort((a, b) => statusRank(a.status) - statusRank(b.status) || b.spend - a.spend),
    };
  });
  // Budgets with a campaign that can serve first, then by spend.
  return out.sort((a, b) => Number(a.status === "inactive") - Number(b.status === "inactive") || b.spend - a.spend);
}

// ---- Audit: live campaign settings for one account -----------------------
// The /ads/audit account rows expand to this. Settings are current config (not
// historical), so REMOVED campaigns are excluded here — unlike the metrics
// pulls, there is no historical-date concern.

export type CampaignSettings = {
  campaignId: string;
  name: string;
  status: string;
  type: string;
  // The strategy as the Google Ads UI names it (see effectiveBidding):
  // Maximize conversions with a target CPA reads as TARGET_CPA. "" when it
  // can't be told (a portfolio Maximize strategy — its target lives on the
  // portfolio, not the campaign).
  biddingStrategy: string;
  biddingRaw: string; // bidding_strategy_type exactly as the API reports it
  adServing: string; // ad_serving_optimization_status (campaign-level ad rotation)
  dailyBudget: number | null; // null when the budget isn't a daily one
  budgetShared: boolean;
  // Tracking resolves to the most specific level that sets it, so an empty
  // campaign field inherits the account's. These are the effective values at
  // campaign level ("" = set at neither level); ad group / ad / keyword
  // overrides below that aren't read here.
  trackingTemplate: string;
  trackingSource: "campaign" | "account" | null;
  finalUrlSuffix: string;
  finalUrlSuffixSource: "campaign" | "account" | null;
  locationTargeting: string; // positive_geo_target_type: PRESENCE / PRESENCE_OR_INTEREST
  networks: { searchPartners: boolean; display: boolean }; // the Networks checkboxes
  // Channel prioritization (v26 read): priority and budget cap per channel,
  // from the campaign's budget, the account default, or Google's default.
  // Null when it couldn't be read (see channelsError).
  channels: CampaignChannels | null;
  // AI Max for Search and its two campaign-level features. null = couldn't
  // be read (the extra query failed), so those checks go to "needs review".
  aiMax: boolean | null;
  textCustomization: boolean | null;
  finalUrlExpansion: boolean | null;
};

export type AccountCampaignSettings = {
  campaigns: CampaignSettings[];
  aiMaxError: string | null; // why the AI Max fields couldn't be read, if they couldn't
  channelsError: string | null; // why Channel prioritization couldn't be read, if it couldn't
};

function effectiveTracking(own: unknown, account: string): { value: string; source: "campaign" | "account" | null } {
  const mine = String(own ?? "");
  if (mine) return { value: mine, source: "campaign" };
  if (account) return { value: account, source: "account" };
  return { value: "", source: null };
}

export async function getAccountCampaignSettings(clientId: string): Promise<AccountCampaignSettings> {
  const creds = await liveCredentials(clientId);
  const customer = getCustomer(creds.refreshToken, creds.customerId, creds.loginCustomerId);

  // Channel prioritization is v26-only and may not be enabled for every
  // account (Google can return CUSTOMER_NOT_ALLOWLISTED). Separate and
  // non-fatal, like the AI Max read.
  const channelsQuery = readAccountChannelSettings(creds.refreshToken, creds.customerId, creds.loginCustomerId).then(
    (data) => ({ data, error: null as string | null }),
    (err: unknown) => ({ data: null, error: stringifyError(err) }),
  );

  // The AI Max fields are recent (AI Max went GA in the API in late 2025), so
  // they're pulled separately: if Google rejects them the rest of the audit
  // still runs and only those checks go to "needs review".
  const aiMaxQuery = (customer.query(`
    SELECT campaign.id, campaign.ai_max_setting.enable_ai_max, campaign.asset_automation_settings
    FROM campaign
    WHERE campaign.status != 'REMOVED' AND campaign.advertising_channel_type = 'SEARCH'`) as Promise<GaqlRow[]>).then(
    (rows) => ({ rows, error: null as string | null }),
    (err: unknown) => ({ rows: [] as GaqlRow[], error: stringifyError(err) }),
  );

  const [lsaPmaxIds, rows, accountRows, aiMax, channelRead] = await Promise.all([
    localServicesPmaxCampaignIdsOrEmpty(customer, `campaign settings ${clientId}`),
    customer.query(`
      SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type,
             campaign.bidding_strategy_type, campaign.bidding_strategy,
             campaign.maximize_conversions.target_cpa_micros, campaign.maximize_conversion_value.target_roas,
             campaign.ad_serving_optimization_status,
             campaign.tracking_url_template, campaign.final_url_suffix,
             campaign.geo_target_type_setting.positive_geo_target_type,
             campaign.network_settings.target_search_network, campaign.network_settings.target_content_network,
             campaign_budget.id, campaign_budget.amount_micros, campaign_budget.period,
             campaign_budget.explicitly_shared
      FROM campaign
      WHERE campaign.status != 'REMOVED'
      ORDER BY campaign.name`) as Promise<GaqlRow[]>,
    customer.query(`SELECT customer.tracking_url_template, customer.final_url_suffix FROM customer`) as Promise<GaqlRow[]>,
    aiMaxQuery,
    channelsQuery,
  ]);

  const acct = accountRows[0]?.customer ?? {};
  const accountTemplate = String(acct.tracking_url_template ?? "");
  const accountSuffix = String(acct.final_url_suffix ?? "");

  const aiMaxById = new Map<string, { aiMax: boolean; text: boolean; urlExpansion: boolean }>();
  for (const r of aiMax.rows) {
    const c = r.campaign ?? {};
    const setting = (c.ai_max_setting ?? {}) as Record<string, unknown>;
    const automations = (Array.isArray(c.asset_automation_settings) ? c.asset_automation_settings : []) as Array<
      Record<string, unknown>
    >;
    // An automation with no entry is opted out (the API's documented default).
    const optedIn = (type: string) =>
      automations.some(
        (a) =>
          enumName("AssetAutomationType", a.asset_automation_type) === type &&
          enumName("AssetAutomationStatus", a.asset_automation_status) === "OPTED_IN",
      );
    aiMaxById.set(String(c.id ?? ""), {
      aiMax: Boolean(setting.enable_ai_max ?? false),
      text: optedIn("TEXT_ASSET_AUTOMATION"),
      urlExpansion: optedIn("FINAL_URL_EXPANSION_TEXT_ASSET_AUTOMATION"),
    });
  }

  const campaigns = rows.map((r): CampaignSettings => {
    const c = r.campaign ?? {};
    const ns = (c.network_settings ?? {}) as Record<string, unknown>;
    const geo = (c.geo_target_type_setting ?? {}) as Record<string, unknown>;
    const mc = (c.maximize_conversions ?? {}) as Record<string, unknown>;
    const mcv = (c.maximize_conversion_value ?? {}) as Record<string, unknown>;
    const b = (r.campaign_budget ?? {}) as Record<string, unknown>;
    const period = enumName("BudgetPeriod", b.period);
    const id = String(c.id ?? "");
    // A migrated LSA campaign is judged as LSA, never against PMax standards.
    const type = campaignChannel(c.advertising_channel_type, id, lsaPmaxIds);
    const biddingRaw = enumName("BiddingStrategyType", c.bidding_strategy_type);
    const tracking = effectiveTracking(c.tracking_url_template, accountTemplate);
    const suffix = effectiveTracking(c.final_url_suffix, accountSuffix);
    const ai = type === "SEARCH" ? (aiMaxById.get(id) ?? null) : null;
    return {
      campaignId: id,
      name: String(c.name ?? ""),
      status: enumName("CampaignStatus", c.status),
      type,
      biddingStrategy: effectiveBidding({
        type: biddingRaw,
        portfolio: String(c.bidding_strategy ?? "") !== "",
        targetCpaMicros: Number(mc.target_cpa_micros ?? 0),
        targetRoas: Number(mcv.target_roas ?? 0),
      }),
      biddingRaw,
      adServing: enumName("AdServingOptimizationStatus", c.ad_serving_optimization_status),
      dailyBudget: period === "DAILY" ? Number(b.amount_micros ?? 0) / 1_000_000 : null,
      budgetShared: Boolean(b.explicitly_shared ?? false),
      trackingTemplate: tracking.value,
      trackingSource: tracking.source,
      finalUrlSuffix: suffix.value,
      finalUrlSuffixSource: suffix.source,
      locationTargeting: enumName("PositiveGeoTargetType", geo.positive_geo_target_type),
      networks: {
        searchPartners: Boolean(ns.target_search_network ?? false),
        display: Boolean(ns.target_content_network ?? false),
      },
      // A Search campaign missing from a successful AI Max pull reads as off.
      channels: channelRead.data
        ? resolveChannels(channelRead.data.byBudgetId.get(String(b.id ?? "")), channelRead.data.account, type)
        : null,
      aiMax: ai ? ai.aiMax : aiMax.error || type !== "SEARCH" ? null : false,
      textCustomization: ai ? ai.text : aiMax.error || type !== "SEARCH" ? null : false,
      finalUrlExpansion: ai ? ai.urlExpansion : aiMax.error || type !== "SEARCH" ? null : false,
    };
  });

  return { campaigns, aiMaxError: aiMax.error, channelsError: channelRead.error };
}

// Every enabled ad group in the account's non-removed Search campaigns, with
// a count of its enabled ads and the ad strength of each enabled responsive
// search ad — what the Audit's ad-group checks need. Current state only (no
// date range), so the current-status filters are correct here.
export async function getAccountAdGroupHealth(clientId: string): Promise<AdGroupHealth[]> {
  const customer = await liveCustomer(clientId);
  const scope = `campaign.status != 'REMOVED' AND campaign.advertising_channel_type = 'SEARCH' AND ad_group.status = 'ENABLED'`;
  const [groupRows, adRows] = await Promise.all([
    customer.query(`
      SELECT campaign.id, ad_group.id, ad_group.name
      FROM ad_group
      WHERE ${scope}`) as Promise<GaqlRow[]>,
    customer.query(`
      SELECT ad_group.id, ad_group_ad.ad.type, ad_group_ad.ad_strength
      FROM ad_group_ad
      WHERE ${scope} AND ad_group_ad.status = 'ENABLED'`) as Promise<GaqlRow[]>,
  ]);

  const ads = new Map<string, { count: number; rsaStrengths: string[] }>();
  for (const r of adRows) {
    const groupId = String(r.ad_group?.id ?? "");
    const aga = r.ad_group_ad ?? {};
    const ad = (aga.ad ?? {}) as Record<string, unknown>;
    const entry = ads.get(groupId) ?? { count: 0, rsaStrengths: [] };
    entry.count += 1;
    if (enumName("AdType", ad.type) === "RESPONSIVE_SEARCH_AD") {
      entry.rsaStrengths.push(enumName("AdStrength", aga.ad_strength));
    }
    ads.set(groupId, entry);
  }

  return groupRows.map((r): AdGroupHealth => {
    const adGroupId = String(r.ad_group?.id ?? "");
    const a = ads.get(adGroupId);
    return {
      campaignId: String(r.campaign?.id ?? ""),
      adGroupId,
      name: String(r.ad_group?.name ?? ""),
      enabledAds: a?.count ?? 0,
      rsaStrengths: a?.rsaStrengths ?? [],
    };
  });
}

// ---- Headline suggestions: the account's best live responsive search ad ---
// "Best" = most conversions in the last 30 days (then clicks), among RSAs
// that are enabled right now in an enabled campaign and ad group. Filtering
// on current status is intended here: the point is to improve an ad that is
// running today, not to total historical spend.

export type BestSearchAd = {
  campaignId: string;
  campaignName: string;
  adGroupName: string;
  headlines: string[];
  conversions: number;
};

export async function getBestSearchAd(clientId: string): Promise<BestSearchAd | null> {
  const customer = await liveCustomer(clientId);
  const rows = (await customer.query(`
    SELECT campaign.id, campaign.name, ad_group.name,
           ad_group_ad.ad.responsive_search_ad.headlines,
           metrics.conversions, metrics.clicks
    FROM ad_group_ad
    WHERE segments.date DURING LAST_30_DAYS
      AND ad_group_ad.ad.type = 'RESPONSIVE_SEARCH_AD'
      AND ad_group_ad.status = 'ENABLED'
      AND ad_group.status = 'ENABLED'
      AND campaign.status = 'ENABLED'
      AND metrics.impressions > 0
    ORDER BY metrics.conversions DESC, metrics.clicks DESC
    LIMIT 1`)) as GaqlRow[];
  const r = rows[0];
  if (!r) return null;
  const ad = ((r.ad_group_ad ?? {}).ad ?? {}) as Record<string, unknown>;
  const rsa = (ad.responsive_search_ad ?? {}) as { headlines?: Array<{ text?: string }> };
  return {
    campaignId: String(r.campaign?.id ?? ""),
    campaignName: String(r.campaign?.name ?? ""),
    adGroupName: String(r.ad_group?.name ?? ""),
    headlines: (rsa.headlines ?? []).map((h) => String(h.text ?? "")).filter(Boolean),
    conversions: Number(r.metrics?.conversions ?? 0),
  };
}
