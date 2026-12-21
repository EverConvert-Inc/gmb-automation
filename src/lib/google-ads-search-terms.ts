// Google Ads reads for the search-terms review that the older library pulls
// in google-ads.ts don't cover: conversions per conversion action, every
// negative keyword the account has, and Performance Max search terms. All
// over the v26 REST client (enum values arrive as names). Read-only.
//
// Every query here was run against a live account before anything was
// built on it (Dec 2026, /api/cron/search-terms-audit-test):
//   - segments.conversion_action on search_term_view is accepted only with
//     conversion metrics — Google rejects clicks/cost beside it, in SELECT
//     or WHERE — and its per-action sum equals the term's
//     metrics.conversions.
//   - campaign_search_term_view carries Performance Max terms.
//   - negatives live in three places: campaign_criterion,
//     ad_group_criterion and shared lists (shared_criterion, attached to
//     campaigns through campaign_shared_set or to the whole account).

import type { Bucket } from "./ads-reconciliation-auto";
import { termLeadBucket } from "./ads-search-term-review";
import type { Negative, NegativeMatchType } from "./ads-negative-match";
import { restSearch } from "./google-ads-rest";

export type RestCreds = { token: string; customerId: string; loginCustomerId: string | null };

type Row = Record<string, Record<string, unknown> | undefined>;
const str = (v: unknown) => (v == null ? "" : String(v));
const num = (v: unknown) => Number(v ?? 0);
const lastSegment = (resourceName: unknown) => str(resourceName).split("/").pop() ?? "";

async function search(creds: RestCreds, query: string): Promise<Row[]> {
  return (await restSearch(creds.token, creds.customerId, query, creds.loginCustomerId)) as Row[];
}

// ---------------------------------------------------------------------------
// Conversions per conversion action, per search term per day
// ---------------------------------------------------------------------------

export type SearchTermConversionRow = {
  date: string;
  campaignId: string;
  adGroupId: string;
  searchTerm: string;
  conversionActionId: string;
  actionName: string;
  actionType: string;
  actionCategory: string;
  actionOrigin: string;
  bucket: Bucket;
  conversions: number;
  allConversions: number;
};

const ACTIONS_QUERY = `SELECT conversion_action.id, conversion_action.name, conversion_action.type,
              conversion_action.category, conversion_action.origin
       FROM conversion_action`;

// Rows segmented by conversion action -> one row per term/place/action/day.
// `view` is the row key holding the term; Performance Max rows have no ad
// group and are stored with an empty ad_group_id.
function toConversionRows(rows: Row[], actions: Row[], view: "searchTermView" | "campaignSearchTermView"): SearchTermConversionRow[] {
  // Type and origin aren't segments, so they come from the action list.
  // An action metrics report but the list doesn't (owned by another
  // account — seen live) keeps the name and category from the segment.
  const byId = new Map(actions.map((a) => [str(a.conversionAction?.id), a.conversionAction ?? {}]));
  const out = new Map<string, SearchTermConversionRow>();
  for (const r of rows) {
    const conversions = num(r.metrics?.conversions);
    const allConversions = num(r.metrics?.allConversions);
    if (conversions === 0 && allConversions === 0) continue;
    const conversionActionId = lastSegment(r.segments?.conversionAction);
    const action = byId.get(conversionActionId);
    const actionName = str(action?.name ?? r.segments?.conversionActionName);
    const actionType = str(action?.type);
    const actionCategory = str(action?.category ?? r.segments?.conversionActionCategory);
    const actionOrigin = str(action?.origin);
    const row: SearchTermConversionRow = {
      date: str(r.segments?.date),
      campaignId: str(r.campaign?.id),
      adGroupId: view === "searchTermView" ? str(r.adGroup?.id) : "",
      searchTerm: str(r[view]?.searchTerm),
      conversionActionId,
      actionName,
      actionType,
      actionCategory,
      actionOrigin,
      bucket: termLeadBucket({ type: actionType, category: actionCategory, name: actionName, origin: actionOrigin }),
      conversions,
      allConversions,
    };
    if (!row.date || !row.campaignId || !row.searchTerm || !row.conversionActionId) continue;
    if (view === "searchTermView" && !row.adGroupId) continue;
    // One row per unique key, summed — a duplicate from Google can never
    // abort the insert.
    const key = [row.date, row.campaignId, row.adGroupId, row.searchTerm, row.conversionActionId].join("\u0000");
    const prev = out.get(key);
    if (prev) {
      prev.conversions += conversions;
      prev.allConversions += allConversions;
    } else out.set(key, row);
  }
  return [...out.values()];
}

export async function pullSearchTermConversions(
  creds: RestCreds,
  fromDate: string,
  toDate: string,
): Promise<SearchTermConversionRow[]> {
  const [rows, actions] = await Promise.all([
    search(
      creds,
      `SELECT campaign.id, ad_group.id, search_term_view.search_term, segments.date,
              segments.conversion_action, segments.conversion_action_name, segments.conversion_action_category,
              metrics.conversions, metrics.all_conversions
       FROM search_term_view
       WHERE segments.date BETWEEN '${fromDate}' AND '${toDate}'`,
    ),
    search(creds, ACTIONS_QUERY),
  ]);
  return toConversionRows(rows, actions, "searchTermView");
}

// ---------------------------------------------------------------------------
// Negative keywords — everything the account has today
// ---------------------------------------------------------------------------

export type NegativeListRow = { sharedSetId: string; name: string; campaignIds: string[]; accountLevel: boolean };
export type AccountNegatives = { negatives: Negative[]; lists: NegativeListRow[] };

const MATCH_TYPES = new Set(["EXACT", "PHRASE", "BROAD"]);

function keywordOf(criterion: Record<string, unknown> | undefined): { text: string; matchType: NegativeMatchType } | null {
  const kw = (criterion?.keyword ?? {}) as { text?: unknown; matchType?: unknown };
  const text = str(kw.text).trim();
  const matchType = str(kw.matchType);
  if (!text || !MATCH_TYPES.has(matchType)) return null;
  return { text, matchType: matchType as NegativeMatchType };
}

export async function pullAccountNegatives(creds: RestCreds): Promise<AccountNegatives> {
  const [campaign, adGroup, sets, links, shared, accountLists] = await Promise.all([
    search(
      creds,
      `SELECT campaign.id, campaign_criterion.keyword.text, campaign_criterion.keyword.match_type
       FROM campaign_criterion
       WHERE campaign_criterion.negative = TRUE AND campaign_criterion.type = 'KEYWORD'
         AND campaign_criterion.status != 'REMOVED' AND campaign.status != 'REMOVED'`,
    ),
    search(
      creds,
      `SELECT campaign.id, ad_group.id, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type
       FROM ad_group_criterion
       WHERE ad_group_criterion.negative = TRUE AND ad_group_criterion.type = 'KEYWORD'
         AND ad_group_criterion.status != 'REMOVED' AND ad_group.status != 'REMOVED'
         AND campaign.status != 'REMOVED'`,
    ),
    search(
      creds,
      `SELECT shared_set.id, shared_set.name, shared_set.type
       FROM shared_set
       WHERE shared_set.type IN ('NEGATIVE_KEYWORDS', 'ACCOUNT_LEVEL_NEGATIVE_KEYWORDS')
         AND shared_set.status = 'ENABLED'`,
    ),
    search(
      creds,
      `SELECT campaign.id, shared_set.id
       FROM campaign_shared_set
       WHERE shared_set.type = 'NEGATIVE_KEYWORDS' AND campaign_shared_set.status = 'ENABLED'
         AND campaign.status != 'REMOVED'`,
    ),
    search(
      creds,
      `SELECT shared_set.id, shared_criterion.keyword.text, shared_criterion.keyword.match_type
       FROM shared_criterion
       WHERE shared_set.type IN ('NEGATIVE_KEYWORDS', 'ACCOUNT_LEVEL_NEGATIVE_KEYWORDS')
         AND shared_set.status = 'ENABLED' AND shared_criterion.type = 'KEYWORD'`,
    ),
    // Lists applied to the whole account.
    search(
      creds,
      `SELECT customer_negative_criterion.negative_keyword_list.shared_set
       FROM customer_negative_criterion
       WHERE customer_negative_criterion.type = 'NEGATIVE_KEYWORD_LIST'`,
    ),
  ]);

  const accountLevel = new Set(
    accountLists.map((r) => lastSegment((r.customerNegativeCriterion?.negativeKeywordList as { sharedSet?: unknown } | undefined)?.sharedSet)),
  );
  const linked = new Map<string, Set<string>>();
  for (const r of links) {
    const id = str(r.sharedSet?.id);
    (linked.get(id) ?? linked.set(id, new Set()).get(id)!).add(str(r.campaign?.id));
  }
  const lists: NegativeListRow[] = sets.map((r) => {
    const sharedSetId = str(r.sharedSet?.id);
    return {
      sharedSetId,
      name: str(r.sharedSet?.name),
      campaignIds: [...(linked.get(sharedSetId) ?? [])],
      accountLevel: accountLevel.has(sharedSetId) || str(r.sharedSet?.type) === "ACCOUNT_LEVEL_NEGATIVE_KEYWORDS",
    };
  });
  const listIds = new Set(lists.map((l) => l.sharedSetId));

  const negatives: Negative[] = [];
  for (const r of campaign) {
    const kw = keywordOf(r.campaignCriterion);
    if (kw) negatives.push({ level: "campaign", campaignId: str(r.campaign?.id), adGroupId: "", sharedSetId: "", ...kw });
  }
  for (const r of adGroup) {
    const kw = keywordOf(r.adGroupCriterion);
    if (kw) negatives.push({ level: "ad_group", campaignId: str(r.campaign?.id), adGroupId: str(r.adGroup?.id), sharedSetId: "", ...kw });
  }
  for (const r of shared) {
    const kw = keywordOf(r.sharedCriterion);
    const sharedSetId = str(r.sharedSet?.id);
    if (kw && listIds.has(sharedSetId)) negatives.push({ level: "list", campaignId: "", adGroupId: "", sharedSetId, ...kw });
  }
  return { negatives, lists };
}

// ---------------------------------------------------------------------------
// Performance Max search terms
// ---------------------------------------------------------------------------

export type PmaxSearchTermRow = {
  date: string;
  campaignId: string;
  campaignName: string;
  searchTerm: string;
  clicks: number;
  impressions: number;
  costMicros: bigint;
  conversions: number;
};

// Terms with a click, per campaign per day. A Local Services campaign
// Google has moved to Performance Max (pmax_campaign_settings
// .local_services_enabled — see campaignChannel in google-ads.ts) is LSA,
// not Performance Max, and is left out.
export async function pullPmaxSearchTerms(
  creds: RestCreds,
  fromDate: string,
  toDate: string,
): Promise<{ terms: PmaxSearchTermRow[]; conversions: SearchTermConversionRow[] }> {
  const [rows, pmax, convRows, actions] = await Promise.all([
    search(
      creds,
      `SELECT campaign.id, campaign.name, campaign_search_term_view.search_term, segments.date,
              metrics.clicks, metrics.impressions, metrics.cost_micros, metrics.conversions
       FROM campaign_search_term_view
       WHERE segments.date BETWEEN '${fromDate}' AND '${toDate}'
         AND campaign.advertising_channel_type = 'PERFORMANCE_MAX' AND metrics.clicks > 0`,
    ),
    search(
      creds,
      `SELECT campaign.id, campaign.pmax_campaign_settings.local_services_enabled
       FROM campaign
       WHERE campaign.advertising_channel_type = 'PERFORMANCE_MAX'`,
    ),
    search(
      creds,
      `SELECT campaign.id, campaign_search_term_view.search_term, segments.date,
              segments.conversion_action, segments.conversion_action_name, segments.conversion_action_category,
              metrics.conversions, metrics.all_conversions
       FROM campaign_search_term_view
       WHERE segments.date BETWEEN '${fromDate}' AND '${toDate}'
         AND campaign.advertising_channel_type = 'PERFORMANCE_MAX'`,
    ),
    search(creds, ACTIONS_QUERY),
  ]);
  const lsa = new Set(
    pmax
      .filter((r) => (r.campaign?.pmaxCampaignSettings as { localServicesEnabled?: boolean } | undefined)?.localServicesEnabled === true)
      .map((r) => str(r.campaign?.id)),
  );
  const out = new Map<string, PmaxSearchTermRow>();
  for (const r of rows) {
    const campaignId = str(r.campaign?.id);
    const searchTerm = str(r.campaignSearchTermView?.searchTerm);
    const date = str(r.segments?.date);
    if (!campaignId || !searchTerm || !date || lsa.has(campaignId)) continue;
    const key = [date, campaignId, searchTerm].join("\u0000");
    const prev = out.get(key);
    const row = {
      date,
      campaignId,
      campaignName: str(r.campaign?.name),
      searchTerm,
      clicks: num(r.metrics?.clicks),
      impressions: num(r.metrics?.impressions),
      costMicros: BigInt(str(r.metrics?.costMicros) || "0"),
      conversions: num(r.metrics?.conversions),
    };
    if (prev) {
      prev.clicks += row.clicks;
      prev.impressions += row.impressions;
      prev.costMicros += row.costMicros;
      prev.conversions += row.conversions;
    } else out.set(key, row);
  }
  const terms = [...out.values()];
  // Conversions only for terms that are stored (a click that day, not LSA).
  const stored = new Set(terms.map((t) => [t.date, t.campaignId, t.searchTerm].join("\u0000")));
  return {
    terms,
    conversions: toConversionRows(convRows, actions, "campaignSearchTermView").filter((c) =>
      stored.has([c.date, c.campaignId, c.searchTerm].join("\u0000")),
    ),
  };
}
