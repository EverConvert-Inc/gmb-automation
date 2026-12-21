import { NextResponse } from "next/server";
import { and, eq, ilike, isNotNull, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { oauthCredentials, ppcClients } from "@/lib/db/schema";
import { decryptString } from "@/lib/crypto";
import { restAccessToken, restMutate, restSearch } from "@/lib/google-ads-rest";
import { daysAgoIsoEastern, yesterdayIsoEastern } from "@/lib/date-utils";
import { pullAccountNegatives, pullPmaxSearchTerms, pullSearchTermConversions } from "@/lib/google-ads-search-terms";
import { getCustomer } from "@/lib/google-ads";
import { enums } from "google-ads-api";

export const runtime = "nodejs";
export const maxDuration = 300;

// TEMPORARY DIAGNOSTIC — delete once the search-terms upgrade is built on its
// answers. CRON_SECRET-gated, not in vercel.json. READ-ONLY: stored-data
// SELECTs, GAQL reads, and one validateOnly mutate (Google validates it and
// never applies it). Nothing is written anywhere.
//
// GET /api/cron/search-terms-audit-test            -> stored-data health, all clients
// GET /api/cron/search-terms-audit-test?client=<name contains> -> + live field probes
function authorized(req: Request): boolean {
  const expected = process.env.CRON_SECRET;
  return !!expected && req.headers.get("authorization") === `Bearer ${expected}`;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e));
const num = (v: unknown) => Number(v ?? 0);

export async function GET(req: Request) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const from = daysAgoIsoEastern(30);
  const to = yesterdayIsoEastern();
  const out: Record<string, unknown> = { from, to };

  out.jobs = await db.execute(sql`
    select c.name, j.status, count(*)::int n, max(j.created_at) last,
           max(j.error_message) filter (where j.status = 'failed') err
    from ppc_sync_jobs j join ppc_clients c on c.id = j.ppc_client_id
    where j.kind = 'google_ads_search_terms' and j.created_at > now() - interval '14 days'
    group by c.name, j.status order by c.name, j.status`);
  out.recon = await db.execute(sql`
    with camp as (select ppc_client_id id, sum(clicks) cl, sum(cost_micros)/1e6 cost, sum(conversions) cv,
               count(distinct date) filter (where google_ads_campaign_id = '__synced__') synced
             from ppc_search_campaigns_daily where date between ${from} and ${to} group by 1),
    kw as (select ppc_client_id id, sum(clicks) cl, sum(cost_micros)/1e6 cost from ppc_keywords_daily
             where date between ${from} and ${to} group by 1),
    st as (select ppc_client_id id, sum(clicks) cl, sum(cost_micros)/1e6 cost,
             coalesce(sum(cost_micros) filter (where keyword_text = ''), 0)/1e6 kl_cost,
             coalesce(sum(clicks) filter (where keyword_text = ''), 0) kl_cl,
             count(distinct search_term)::int terms, count(*)::int rows
             from ppc_search_terms_daily where date between ${from} and ${to} group by 1),
    zc as (select id, sum(c)/1e6 zc_cost, count(*)::int zc_terms from (
             select ppc_client_id id, search_term, sum(cost_micros) c from ppc_search_terms_daily
             where date between ${from} and ${to} group by 1, 2
             having sum(conversions) = 0 and sum(cost_micros) > 0) x group by id)
    select c.name, camp.synced::int, round(camp.cost::numeric, 0) camp_cost, round(kw.cost::numeric, 0) kw_cost,
      round(st.cost::numeric, 0) listed_cost, round(st.kl_cost::numeric, 0) listed_kwless_cost,
      round((kw.cost - (st.cost - st.kl_cost))::numeric, 0) gap1_privacy_cost,
      round((camp.cost - kw.cost - st.kl_cost)::numeric, 0) gap2_kwless_unlisted_cost,
      (kw.cl - (st.cl - st.kl_cl))::int gap1_clicks, (camp.cl - kw.cl - st.kl_cl)::int gap2_clicks,
      st.terms, st.rows, round(camp.cv::numeric, 1) conv, round(zc.zc_cost::numeric, 0) zero_conv_cost, zc.zc_terms
    from ppc_clients c join camp on camp.id = c.id left join kw on kw.id = c.id
      left join st on st.id = c.id left join zc on zc.id = c.id
    where c.is_active order by camp.cost desc`);
  out.matchTypes = await db.execute(sql`
    select search_term_match_type mt, round(sum(cost_micros)/1e6) cost, sum(clicks)::int clicks
    from ppc_search_terms_daily where date between ${from} and ${to} group by 1 order by 2 desc`);
  out.table = await db.execute(sql`
    select count(*)::int rows, min(date) min_date, max(date) max_date,
           pg_size_pretty(pg_total_relation_size('ppc_search_terms_daily')) size
    from ppc_search_terms_daily`);

  const name = new URL(req.url).searchParams.get("client")?.trim();
  if (!name) return NextResponse.json(out);

  const matches = await db
    .select()
    .from(ppcClients)
    .where(and(ilike(ppcClients.name, `%${name}%`), isNotNull(ppcClients.googleAdsCustomerId), eq(ppcClients.isActive, true)));
  if (matches.length !== 1) {
    return NextResponse.json({ ...out, error: "client must match exactly one linked, active PPC client", matches: matches.map((m) => m.name) });
  }
  const client = matches[0];
  const cred = client.googleAdsOauthTokenId
    ? await db.query.oauthCredentials.findFirst({ where: eq(oauthCredentials.id, client.googleAdsOauthTokenId) })
    : null;
  if (!cred || !client.googleAdsCustomerId) return NextResponse.json({ ...out, error: "client not linked" });
  const token = await restAccessToken(decryptString(cred.refreshTokenEncrypted));
  const customerId = client.googleAdsCustomerId;
  const login = client.googleAdsLoginCustomerId;
  const search = (q: string) => restSearch(token, customerId, q, login);
  const probe = async (key: string, fn: () => Promise<unknown>) => {
    try {
      live[key] = await fn();
    } catch (e) {
      live[key] = { error: msg(e) };
    }
  };
  const live: Record<string, unknown> = { client: client.name, customerId };
  const range = `segments.date BETWEEN '${from}' AND '${to}'`;
  type R = Record<string, Record<string, unknown> | undefined>;
  const totals = (rows: R[]) => ({
    rows: rows.length,
    clicks: rows.reduce((n, r) => n + num(r.metrics?.clicks), 0),
    cost: Math.round(rows.reduce((n, r) => n + num(r.metrics?.costMicros), 0) / 1e4) / 100,
    conversions: Math.round(rows.reduce((n, r) => n + num(r.metrics?.conversions), 0) * 100) / 100,
  });

  // 1. Does selecting search_term_view.status change the rows? And what are the statuses?
  await probe("status", async () => {
    const [plain, withStatus, withStatusAndKeyword] = (await Promise.all([
      search(`SELECT campaign.id, ad_group.id, search_term_view.search_term, segments.date, metrics.clicks, metrics.cost_micros, metrics.conversions FROM search_term_view WHERE ${range} AND metrics.clicks > 0`),
      search(`SELECT campaign.id, ad_group.id, search_term_view.search_term, search_term_view.status, segments.date, metrics.clicks, metrics.cost_micros, metrics.conversions FROM search_term_view WHERE ${range} AND metrics.clicks > 0`),
      search(`SELECT campaign.id, ad_group.id, search_term_view.search_term, search_term_view.status, segments.keyword.info.text, segments.keyword.info.match_type, segments.search_term_match_type, segments.date, metrics.clicks, metrics.cost_micros, metrics.conversions FROM search_term_view WHERE ${range} AND metrics.clicks > 0`),
    ])) as R[][];
    const byStatus: Record<string, { terms: Set<string>; cost: number; zeroConvCost: number }> = {};
    const perTerm = new Map<string, { status: string; cost: number; conv: number }>();
    for (const r of withStatus) {
      const term = String(r.searchTermView?.searchTerm ?? "");
      const status = String(r.searchTermView?.status ?? "");
      const key = `${status}\u0000${term}`;
      const p = perTerm.get(key) ?? { status, cost: 0, conv: 0 };
      p.cost += num(r.metrics?.costMicros) / 1e6;
      p.conv += num(r.metrics?.conversions);
      perTerm.set(key, p);
    }
    for (const [key, p] of perTerm) {
      const b = (byStatus[p.status] ??= { terms: new Set(), cost: 0, zeroConvCost: 0 });
      b.terms.add(key);
      b.cost += p.cost;
      if (p.conv === 0) b.zeroConvCost += p.cost;
    }
    // Same term with more than one status (differs per ad group)?
    const statusesPerTerm = new Map<string, Set<string>>();
    for (const r of withStatus) {
      const term = String(r.searchTermView?.searchTerm ?? "");
      (statusesPerTerm.get(term) ?? statusesPerTerm.set(term, new Set()).get(term)!).add(String(r.searchTermView?.status ?? ""));
    }
    return {
      plain: totals(plain),
      withStatus: totals(withStatus),
      withStatusAndKeyword: totals(withStatusAndKeyword),
      byStatus: Object.fromEntries(
        Object.entries(byStatus).map(([s, b]) => [s, { terms: b.terms.size, cost: Math.round(b.cost), zeroConvCost: Math.round(b.zeroConvCost) }]),
      ),
      termsWithMixedStatus: [...statusesPerTerm.values()].filter((s) => s.size > 1).length,
      sampleExcluded: withStatus.filter((r) => /EXCLUDED/.test(String(r.searchTermView?.status))).slice(0, 5).map((r) => ({ term: r.searchTermView?.searchTerm, status: r.searchTermView?.status, adGroup: r.adGroup?.id })),
    };
  });

  // 2. Conversions per conversion action, per term.
  await probe("conversionAction", async () => {
    const rows = (await search(
      `SELECT campaign.id, ad_group.id, search_term_view.search_term, segments.date, segments.conversion_action, segments.conversion_action_name, segments.conversion_action_category, metrics.conversions, metrics.all_conversions FROM search_term_view WHERE ${range}`,
    )) as R[];
    const byAction: Record<string, { category: string; conversions: number; allConversions: number; rows: number }> = {};
    for (const r of rows) {
      const k = String(r.segments?.conversionActionName ?? "");
      const b = (byAction[k] ??= { category: String(r.segments?.conversionActionCategory ?? ""), conversions: 0, allConversions: 0, rows: 0 });
      b.conversions += num(r.metrics?.conversions);
      b.allConversions += num(r.metrics?.allConversions);
      b.rows += 1;
    }
    return { rows: rows.length, conversions: totals(rows).conversions, byAction, sample: rows.slice(0, 2) };
  });
  await probe("conversionActionWithClicksFilter", async () => {
    const rows = await search(
      `SELECT search_term_view.search_term, segments.conversion_action, metrics.conversions FROM search_term_view WHERE ${range} AND metrics.clicks > 0`,
    );
    return { rows: rows.length };
  });
  await probe("conversionActionWithKeyword", async () => {
    const rows = (await search(
      `SELECT campaign.id, ad_group.id, search_term_view.search_term, segments.keyword.info.text, segments.keyword.info.match_type, segments.search_term_match_type, segments.date, segments.conversion_action, metrics.conversions FROM search_term_view WHERE ${range}`,
    )) as R[];
    return { rows: rows.length, conversions: totals(rows).conversions };
  });
  await probe("campaignConversionsByAction", async () => {
    const rows = (await search(
      `SELECT campaign.id, segments.conversion_action_name, metrics.conversions FROM campaign WHERE campaign.advertising_channel_type = 'SEARCH' AND ${range}`,
    )) as R[];
    return { rows: rows.length, conversions: totals(rows).conversions };
  });
  await probe("keywordConversionsByAction", async () => {
    const rows = (await search(
      `SELECT campaign.id, ad_group.id, ad_group_criterion.criterion_id, segments.date, segments.conversion_action, metrics.conversions FROM keyword_view WHERE ${range}`,
    )) as R[];
    return { rows: rows.length, conversions: totals(rows).conversions };
  });

  // 3. Existing negatives: where they live.
  await probe("negatives", async () => {
    const [adGroup, campaign, sharedSets, campaignSharedSets, sharedCriteria, customerNegative] = await Promise.all([
      search(`SELECT campaign.id, ad_group.id, ad_group_criterion.criterion_id, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type FROM ad_group_criterion WHERE ad_group_criterion.negative = TRUE AND ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.status != 'REMOVED' AND campaign.advertising_channel_type = 'SEARCH'`),
      search(`SELECT campaign.id, campaign.name, campaign_criterion.criterion_id, campaign_criterion.keyword.text, campaign_criterion.keyword.match_type FROM campaign_criterion WHERE campaign_criterion.negative = TRUE AND campaign_criterion.type = 'KEYWORD' AND campaign.advertising_channel_type = 'SEARCH'`),
      search(`SELECT shared_set.id, shared_set.name, shared_set.type, shared_set.status, shared_set.member_count, shared_set.reference_count FROM shared_set WHERE shared_set.type = 'NEGATIVE_KEYWORDS' AND shared_set.status = 'ENABLED'`),
      search(`SELECT campaign.id, campaign.name, shared_set.id, shared_set.name, campaign_shared_set.status FROM campaign_shared_set WHERE shared_set.type = 'NEGATIVE_KEYWORDS' AND campaign_shared_set.status = 'ENABLED'`),
      search(`SELECT shared_set.id, shared_criterion.criterion_id, shared_criterion.keyword.text, shared_criterion.keyword.match_type FROM shared_criterion WHERE shared_set.type = 'NEGATIVE_KEYWORDS' AND shared_criterion.type = 'KEYWORD'`),
      search(`SELECT customer_negative_criterion.id, customer_negative_criterion.type FROM customer_negative_criterion`),
    ]);
    return {
      adGroupNegatives: adGroup.length,
      campaignNegatives: campaign.length,
      sharedSets: sharedSets.map((r) => (r as R).sharedSet),
      campaignSharedSetLinks: campaignSharedSets.length,
      sharedCriteria: sharedCriteria.length,
      customerNegativeTypes: customerNegative.map((r) => (r as R).customerNegativeCriterion?.type),
      sample: { adGroup: adGroup[0], campaign: campaign[0], shared: sharedCriteria[0] },
    };
  });

  // 4. Search campaigns (for the campaign filter and the validateOnly probe).
  let firstCampaignId: string | null = null;
  await probe("searchCampaigns", async () => {
    const rows = (await search(
      `SELECT campaign.id, campaign.name, campaign.status FROM campaign WHERE campaign.advertising_channel_type = 'SEARCH' AND campaign.status != 'REMOVED'`,
    )) as R[];
    firstCampaignId = rows[0] ? String(rows[0].campaign?.id) : null;
    return rows.map((r) => r.campaign);
  });

  // 5. Performance Max search terms.
  await probe("pmaxCampaignSearchTermView", async () => {
    const rows = (await search(
      `SELECT campaign.id, campaign.name, campaign_search_term_view.search_term, segments.date, metrics.clicks, metrics.cost_micros, metrics.conversions FROM campaign_search_term_view WHERE ${range} AND campaign.advertising_channel_type = 'PERFORMANCE_MAX' AND metrics.clicks > 0`,
    )) as R[];
    return { ...totals(rows), sample: rows.slice(0, 3) };
  });

  // 6. Would Google accept a negative keyword from us? validateOnly: never applied.
  await probe("validateOnlyNegative", async () => {
    if (!firstCampaignId) return { skipped: "no search campaign" };
    const cid = customerId.replace(/-/g, "");
    await restMutate(
      token,
      customerId,
      [
        {
          campaignCriterionOperation: {
            create: {
              campaign: `customers/${cid}/campaigns/${firstCampaignId}`,
              negative: true,
              keyword: { text: "zz audit probe never applied", matchType: "EXACT" },
            },
          },
        },
      ],
      { validateOnly: true, loginCustomerId: login },
    );
    return { accepted: true, campaignId: firstCampaignId };
  });

  // Round 2: the real pull functions the upgrade will use.
  const creds = { token, customerId, loginCustomerId: login };
  await probe("pullConversions", async () => {
    const rows = await pullSearchTermConversions(creds, from, to);
    const byBucket: Record<string, { conversions: number; allConversions: number }> = {};
    for (const r of rows) {
      const b = (byBucket[r.bucket] ??= { conversions: 0, allConversions: 0 });
      b.conversions += r.conversions;
      b.allConversions += r.allConversions;
    }
    return { rows: rows.length, byBucket, actions: [...new Set(rows.map((r) => `${r.actionName} | ${r.actionType} | ${r.actionCategory} | ${r.actionOrigin} -> ${r.bucket}`))] };
  });
  await probe("pullNegatives", async () => {
    const n = await pullAccountNegatives(creds);
    const by: Record<string, number> = {};
    for (const x of n.negatives) by[`${x.level}:${x.matchType}`] = (by[`${x.level}:${x.matchType}`] ?? 0) + 1;
    return { total: n.negatives.length, by, lists: n.lists.map((l) => ({ id: l.sharedSetId, name: l.name, campaigns: l.campaignIds.length, accountLevel: l.accountLevel })) };
  });
  await probe("pullPmax", async () => {
    const rows = await pullPmaxSearchTerms(creds, from, to);
    return { rows: rows.length, clicks: rows.reduce((n, r) => n + r.clicks, 0), cost: Number(rows.reduce((n, r) => n + r.costMicros, 0n)) / 1e6, campaigns: [...new Set(rows.map((r) => r.campaignName))] };
  });
  await probe("pmaxConversionAction", async () => {
    const rows = (await search(
      `SELECT campaign.id, campaign_search_term_view.search_term, segments.date, segments.conversion_action, segments.conversion_action_name, metrics.conversions, metrics.all_conversions FROM campaign_search_term_view WHERE ${range} AND campaign.advertising_channel_type = 'PERFORMANCE_MAX'`,
    )) as R[];
    return { rows: rows.length, conversions: totals(rows).conversions, sample: rows.slice(0, 2) };
  });
  await probe("libraryStatus", async () => {
    const cred2 = decryptString(cred.refreshTokenEncrypted);
    const rows = (await getCustomer(cred2, customerId, login).query(
      `SELECT ad_group.id, search_term_view.search_term, search_term_view.status, segments.keyword.info.text, segments.date, metrics.clicks FROM search_term_view WHERE ${range} AND metrics.clicks > 0`,
    )) as Array<{ search_term_view?: { status?: unknown } }>;
    const counts: Record<string, number> = {};
    const map = (enums as unknown as Record<string, Record<number, string> | undefined>).SearchTermTargetingStatus;
    for (const r of rows) {
      const raw = r.search_term_view?.status;
      const k = `${String(raw)} -> ${typeof raw === "number" ? map?.[raw] : raw}`;
      counts[k] = (counts[k] ?? 0) + 1;
    }
    return counts;
  });
  await probe("validateOnlyTargets", async () => {
    const cid = customerId.replace(/-/g, "");
    const [ag] = (await search(`SELECT ad_group.id FROM ad_group WHERE ad_group.status != 'REMOVED' AND campaign.advertising_channel_type = 'SEARCH' AND campaign.status != 'REMOVED' LIMIT 1`)) as R[];
    const [ss] = (await search(`SELECT shared_set.id FROM shared_set WHERE shared_set.type = 'NEGATIVE_KEYWORDS' AND shared_set.status = 'ENABLED' LIMIT 1`)) as R[];
    const [pm] = (await search(`SELECT campaign.id FROM campaign WHERE campaign.advertising_channel_type = 'PERFORMANCE_MAX' AND campaign.status != 'REMOVED' LIMIT 1`)) as R[];
    const kw = (matchType: string) => ({ text: "zz audit probe never applied", matchType });
    const ops: unknown[] = [];
    if (ag) ops.push({ adGroupCriterionOperation: { create: { adGroup: `customers/${cid}/adGroups/${ag.adGroup?.id}`, negative: true, keyword: kw("PHRASE") } } });
    if (ss) ops.push({ sharedCriterionOperation: { create: { sharedSet: `customers/${cid}/sharedSets/${ss.sharedSet?.id}`, keyword: kw("BROAD") } } });
    if (pm) ops.push({ campaignCriterionOperation: { create: { campaign: `customers/${cid}/campaigns/${pm.campaign?.id}`, negative: true, keyword: kw("EXACT") } } });
    // A duplicate of an existing campaign negative, to see what Google says.
    const [dup] = (await search(`SELECT campaign.id, campaign_criterion.keyword.text, campaign_criterion.keyword.match_type FROM campaign_criterion WHERE campaign_criterion.negative = TRUE AND campaign_criterion.type = 'KEYWORD' AND campaign.status != 'REMOVED' LIMIT 1`)) as R[];
    if (dup) ops.push({ campaignCriterionOperation: { create: { campaign: `customers/${cid}/campaigns/${dup.campaign?.id}`, negative: true, keyword: dup.campaignCriterion?.keyword } } });
    const res = await restMutate(token, customerId, ops, { validateOnly: true, loginCustomerId: login, partialFailure: true });
    return { ops: ops.length, kinds: ops.map((o) => Object.keys(o as object)[0]), partialFailureError: res.partialFailureError ?? null };
  });

  // Round 3: which negative lists can this account add to?
  await probe("listOwnership", async () => {
    const cid = customerId.replace(/-/g, "");
    const manager = (login ?? process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID ?? "").replace(/-/g, "");
    const sets = (await search(`SELECT shared_set.id, shared_set.name, shared_set.type FROM shared_set WHERE shared_set.type IN ('NEGATIVE_KEYWORDS', 'ACCOUNT_LEVEL_NEGATIVE_KEYWORDS') AND shared_set.status = 'ENABLED'`)) as R[];
    let managerSets: string[] | { error: string } = [];
    try {
      managerSets = manager
        ? ((await restSearch(token, manager, `SELECT shared_set.id FROM shared_set WHERE shared_set.type = 'NEGATIVE_KEYWORDS' AND shared_set.status = 'ENABLED'`, manager)) as R[]).map((r) => String(r.sharedSet?.id))
        : [];
    } catch (e) {
      managerSets = { error: msg(e) };
    }
    const results = [];
    for (const r of sets) {
      const id = String(r.sharedSet?.id);
      let accepted: boolean | string = true;
      try {
        const res = await restMutate(token, customerId, [{ sharedCriterionOperation: { create: { sharedSet: `customers/${cid}/sharedSets/${id}`, keyword: { text: "zz audit probe never applied", matchType: "EXACT" } } } }], { validateOnly: true, loginCustomerId: login, partialFailure: true });
        if (res.partialFailureError) accepted = res.partialFailureError.message ?? "refused";
      } catch (e) {
        accepted = msg(e);
      }
      results.push({ id, name: r.sharedSet?.name, type: r.sharedSet?.type, accepted, inManager: Array.isArray(managerSets) ? managerSets.includes(id) : null });
    }
    return { manager, managerSets: Array.isArray(managerSets) ? managerSets.length : managerSets, results };
  });

  return NextResponse.json({ ...out, live });
}
