import { NextResponse } from "next/server";
import { and, eq, ilike, isNotNull, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { ppcClients } from "@/lib/db/schema";
import { getSearchTermsReview } from "@/lib/queries-ads-dashboard";
import { negativeDestinations } from "@/lib/google-ads-negatives";
import { buildRemoveOps, negativeResourceKind } from "@/lib/ads-negative-ops";
import { restAccessToken, restMutate, restSearch } from "@/lib/google-ads-rest";
import { decryptString } from "@/lib/crypto";
import { oauthCredentials } from "@/lib/db/schema";
import { noLeadSearchTerms } from "@/lib/queries-search-term-waste";
import { daysAgoIsoEastern, yesterdayIsoEastern } from "@/lib/date-utils";

export const runtime = "nodejs";
export const maxDuration = 300;

// TEMPORARY DIAGNOSTIC — delete once the search-terms review has been seen
// right on live data. CRON_SECRET-gated, not in vercel.json. READ-ONLY: it
// runs the page's own queries and returns what the page would show, plus
// the list-access dry run the send panel uses (validateOnly — Google applies
// nothing). It cannot add a negative keyword; there is no create path here.
//
// GET /api/cron/search-terms-review-test?client=<name contains>[&channel=pmax]
function authorized(req: Request): boolean {
  const expected = process.env.CRON_SECRET;
  return !!expected && req.headers.get("authorization") === `Bearer ${expected}`;
}

export async function GET(req: Request) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const params = new URL(req.url).searchParams;
  const through = yesterdayIsoEastern();
  const from = daysAgoIsoEastern(30);
  const tables = await db.execute(sql`
    select c.name,
      (select count(*)::int from ppc_negative_keywords n where n.ppc_client_id = c.id) negatives,
      (select count(*)::int from ppc_negative_lists l where l.ppc_client_id = c.id) lists,
      (select count(*)::int from ppc_search_term_conversions_daily x where x.ppc_client_id = c.id and x.ad_group_id <> '') search_conv_rows,
      (select count(*)::int from ppc_search_term_conversions_daily x where x.ppc_client_id = c.id and x.ad_group_id = '') pmax_conv_rows,
      (select count(*)::int from ppc_pmax_search_terms_daily p where p.ppc_client_id = c.id) pmax_rows,
      (select count(*)::int from ppc_search_terms_daily t where t.ppc_client_id = c.id and t.status <> '') rows_with_status,
      (select count(*)::int from ppc_search_terms_daily t where t.ppc_client_id = c.id and t.blocked_by <> '') rows_blocked,
      (select j.status || coalesce(' | ' || j.error_message, '') from ppc_sync_jobs j
        where j.ppc_client_id = c.id and j.kind = 'google_ads_search_terms' order by j.created_at desc limit 1) last_job
    from ppc_clients c where c.is_active and c.google_ads_customer_id is not null order by c.name`);
  // Every conversion action stored, with the bucket it was filed under —
  // to check that real lead actions aren't being read as taps / other.
  if (params.get("actions")) {
    const actions = await db.execute(sql`
      select x.action_name, x.action_type, x.action_category, x.action_origin, x.bucket,
        count(distinct x.ppc_client_id)::int accounts, round(sum(x.conversions), 2) conv, round(sum(x.all_conversions), 2) all_conv
      from ppc_search_term_conversions_daily x group by 1, 2, 3, 4, 5 order by 5, 7 desc`);
    return NextResponse.json({ actions });
  }
  const name = params.get("client")?.trim();
  if (!name) return NextResponse.json({ from, through, tables });

  const matches = await db
    .select({ id: ppcClients.id, name: ppcClients.name })
    .from(ppcClients)
    .where(and(ilike(ppcClients.name, `%${name}%`), isNotNull(ppcClients.googleAdsCustomerId), eq(ppcClients.isActive, true)));
  if (matches.length !== 1) return NextResponse.json({ error: "client must match exactly one linked, active PPC client", matches });
  const client = matches[0];
  const channel = params.get("channel") === "pmax" ? "pmax" : "search";
  const review = await getSearchTermsReview(client.id, { from, to: through }, { from: daysAgoIsoEastern(60), to: daysAgoIsoEastern(31) }, through, channel);
  const brief = (t: (typeof review.terms)[number]) => ({
    term: t.searchTerm,
    clicks: t.clicks,
    cost: Math.round(t.cost * 100) / 100,
    leads: t.leads,
    taps: t.taps,
    signed: t.signed,
    qualified: t.qualified,
    unsplit: t.unsplit,
    state: t.state,
    intent: t.intent,
    reason: t.reason,
    blockedBy: [...new Set(t.places.map((p) => p.blockedBy).filter(Boolean))],
  });
  const pick = (v: string) => review.terms.filter((t) => t.verdict === v).slice(0, 12).map(brief);
  const waste = (await noLeadSearchTerms(from, through)).filter((r) => r.clientId === client.id);
  let destinations: unknown;
  try {
    destinations = await negativeDestinations(client.id);
  } catch (e) {
    destinations = { error: e instanceof Error ? e.message : String(e) };
  }
  // Undo, dry: read one existing negative of each kind by resource name
  // (the read undo does before removing) and have Google validate a remove
  // of it. validateOnly — Google checks the request and removes nothing.
  let undoProbe: unknown;
  try {
    const full = await db.query.ppcClients.findFirst({ where: eq(ppcClients.id, client.id) });
    const cred = full?.googleAdsOauthTokenId
      ? await db.query.oauthCredentials.findFirst({ where: eq(oauthCredentials.id, full.googleAdsOauthTokenId) })
      : null;
    if (!full?.googleAdsCustomerId || !cred) throw new Error("not linked");
    const token = await restAccessToken(decryptString(cred.refreshTokenEncrypted));
    const cid = full.googleAdsCustomerId.replace(/-/g, "");
    const q = (query: string) => restSearch(token, cid, query, full.googleAdsLoginCustomerId) as Promise<Array<Record<string, Record<string, unknown> | undefined>>>;
    const [c1, a1] = await Promise.all([
      q(`SELECT campaign_criterion.resource_name FROM campaign_criterion WHERE campaign_criterion.negative = TRUE AND campaign_criterion.type = 'KEYWORD' AND campaign.status != 'REMOVED' LIMIT 1`),
      q(`SELECT ad_group_criterion.resource_name FROM ad_group_criterion WHERE ad_group_criterion.negative = TRUE AND ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.status != 'REMOVED' AND campaign.status != 'REMOVED' LIMIT 1`),
    ]);
    const names = [c1[0]?.campaignCriterion?.resourceName, a1[0]?.adGroupCriterion?.resourceName].filter((x): x is string => typeof x === "string");
    const reads = await Promise.all([
      names[0] ? q(`SELECT campaign_criterion.resource_name, campaign_criterion.keyword.text, campaign_criterion.keyword.match_type, campaign_criterion.negative FROM campaign_criterion WHERE campaign_criterion.resource_name IN ('${names[0]}') AND campaign_criterion.status != 'REMOVED'`) : [],
      names[1] ? q(`SELECT ad_group_criterion.resource_name, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.negative FROM ad_group_criterion WHERE ad_group_criterion.resource_name IN ('${names[1]}') AND ad_group_criterion.status != 'REMOVED'`) : [],
      q(`SELECT shared_criterion.resource_name, shared_criterion.keyword.text, shared_criterion.keyword.match_type FROM shared_criterion WHERE shared_criterion.type = 'KEYWORD' AND shared_set.status = 'ENABLED' LIMIT 1`),
    ]);
    const ops = buildRemoveOps(cid, names, new Set(names));
    const res = await restMutate(token, cid, ops, { validateOnly: true, loginCustomerId: full.googleAdsLoginCustomerId, partialFailure: true });
    undoProbe = {
      names: names.map((n) => negativeResourceKind(n, cid)),
      liveReads: reads.map((r) => r[0] ?? null),
      removeDryRun: { ops: ops.length, partialFailureError: res.partialFailureError ?? null, responses: res.mutateOperationResponses ?? null },
    };
  } catch (e) {
    undoProbe = { error: e instanceof Error ? e.message : String(e) };
  }

  return NextResponse.json({
    client: client.name,
    undoProbe,
    channel,
    from,
    through,
    summary: review.summary,
    leads: review.leads,
    costPerLead: review.costPerLead,
    negativesKnown: review.negativesKnown,
    campaigns: review.campaigns,
    review: pick("review"),
    hold: pick("hold"),
    lead: pick("lead"),
    blocked: pick("blocked"),
    words: review.words.slice(0, 15),
    keywords: review.keywords.slice(0, 8),
    noLeadQuery: { terms: waste.length, cost: Math.round(waste.reduce((n, r) => n + r.costMicros, 0) / 1e4) / 100 },
    // Cross-check of "blocked": every place Google itself marks EXCLUDED
    // should also be matched by a stored negative. Any that isn't means the
    // negatives read is missing something.
    blockedCheck: (() => {
      const places = review.terms.flatMap((t) => t.places.map((p) => ({ term: t.searchTerm, by: p.blockedBy })));
      const googleOnly = places.filter((p) => p.by === "Excluded in Google Ads");
      return {
        places: places.length,
        blockedByStoredNegative: places.filter((p) => p.by && p.by !== "Excluded in Google Ads").length,
        googleExcludedButNoStoredNegative: googleOnly.length,
        sample: googleOnly.slice(0, 8).map((p) => p.term),
      };
    })(),
    // When blocked terms last got a click, against open ones (days before
    // `through`). Negatives are added after a click is seen, so blocked
    // terms should skew older; clicks still arriving on "blocked" terms
    // would mean the match is wrong.
    lastClickDaysAgo: (() => {
      const bucket = (d: string) => {
        const days = Math.round((Date.parse(`${through}T12:00:00Z`) - Date.parse(`${d}T12:00:00Z`)) / 86_400_000);
        return days <= 2 ? "0-2" : days <= 6 ? "3-6" : days <= 13 ? "7-13" : "14+";
      };
      const count = (list: typeof review.terms) => {
        const out: Record<string, number> = { "0-2": 0, "3-6": 0, "7-13": 0, "14+": 0 };
        for (const t of list) out[bucket(t.lastDate)] += 1;
        return out;
      };
      return { blocked: count(review.terms.filter((t) => t.state === "blocked")), open: count(review.terms.filter((t) => t.state === "open")) };
    })(),
    blockedWithLeads: review.summary.blockedWithLeads,
    ownKeywordTermsOpen: review.terms.filter((t) => t.isKeyword && t.state !== "blocked").map((t) => t.searchTerm).slice(0, 10),
    others: {
      termsAlsoElsewhere: Object.keys(review.others).length,
      sample: Object.entries(review.others).slice(0, 8).map(([term, list]) => ({ term, in: list.map((o) => `${o.name} $${Math.round(o.cost)}${o.lead ? " lead" : o.openCost === 0 ? " blocked" : ""}`) })),
    },
    destinations,
    tables,
  });
}
