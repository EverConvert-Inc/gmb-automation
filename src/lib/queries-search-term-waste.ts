import { sql } from "drizzle-orm";
import { db } from "./db/client";
import { REVIEW_RULES } from "./ads-search-term-review";

// Search terms that cost money and brought no lead — the one definition the
// /ads overview's wasted spend and the morning brief's negative suggestions
// share with the search-terms review:
//
//   - Spend only counts where the term is still open. A row a negative
//     keyword already blocks (blocked_by, stamped by the sync from the
//     account's negatives) or that Google marks excluded is left out — it
//     has been dealt with.
//   - "No lead" is not "no conversion". Conversions from phone taps and
//     other non-lead actions (bucket, from ads-reconciliation-auto's
//     bucketFor) don't rescue a term; a Signed or Qualified upload does,
//     even when the account doesn't count it as a conversion.
//   - Days synced before the per-action split existed have no action rows,
//     so their conversions can't be told apart and all count as leads — the
//     old behaviour, never a false "wasted".
//
//   - A term that is one of the account's own keywords (Google status
//     ADDED) is never listed: it is what the account chose to bid on, and
//     the review page doesn't offer it as a negative either.
//   - leadsFrom (optional, earlier than from): a lead anywhere from that
//     date on rescues the term, while spend is still counted from `from`.
//     The morning brief judges a week of spend but must not suggest
//     blocking a term that brought a lead earlier in the month.
//
// Search campaigns only (ppc_search_terms_daily); Performance Max terms are
// stored elsewhere and are not part of either report.

export type NoLeadTerm = {
  clientId: string;
  term: string;
  campaignName: string; // the campaign of its costliest open day
  costMicros: number;
  costYesterdayMicros: number;
  clicks: number;
};

export async function noLeadSearchTerms(from: string, through: string, opts: { leadsFrom?: string } = {}): Promise<NoLeadTerm[]> {
  const leadsFrom = opts.leadsFrom && opts.leadsFrom < from ? opts.leadsFrom : from;
  const rows = await db.execute<{
    client_id: string;
    term: string;
    campaign_name: string;
    cost_micros: string;
    cost_yesterday_micros: string;
    clicks: string;
  }>(sql`
    with t as (
      select ppc_client_id, search_term,
             sum(conversions) as conversions,
             bool_or(status in ('ADDED', 'ADDED_EXCLUDED')) as is_keyword,
             sum(cost_micros) filter (where is_open and date >= ${from}) as cost_micros,
             sum(cost_micros) filter (where is_open and date = ${through}) as cost_yesterday_micros,
             sum(clicks) filter (where is_open and date >= ${from}) as clicks,
             (array_agg(campaign_name order by cost_micros desc) filter (where is_open and date >= ${from}))[1] as campaign_name
      from (
        select *, (blocked_by = '' and status not in ('EXCLUDED', 'ADDED_EXCLUDED')) as is_open
        from ppc_search_terms_daily
        where date between ${leadsFrom} and ${through}
      ) r
      group by ppc_client_id, search_term
    ),
    c as (
      select ppc_client_id, search_term,
             sum(conversions) filter (where bucket not in ('calls', 'forms', 'signed', 'qualified')) as non_lead,
             sum(all_conversions) filter (where bucket in ('signed', 'qualified')) as signed_or_qualified
      from ppc_search_term_conversions_daily
      where date between ${leadsFrom} and ${through} and ad_group_id <> ''
      group by ppc_client_id, search_term
    )
    select t.ppc_client_id as client_id, t.search_term as term, coalesce(t.campaign_name, '') as campaign_name,
           t.cost_micros, coalesce(t.cost_yesterday_micros, 0) as cost_yesterday_micros, coalesce(t.clicks, 0) as clicks
    from t left join c on c.ppc_client_id = t.ppc_client_id and c.search_term = t.search_term
    where coalesce(t.cost_micros, 0) > 0
      and not t.is_keyword
      and t.conversions - coalesce(c.non_lead, 0) < ${REVIEW_RULES.leadEpsilon}
      and coalesce(c.signed_or_qualified, 0) = 0`);
  return Array.from(rows).map((r) => ({
    clientId: r.client_id,
    term: r.term,
    campaignName: r.campaign_name,
    costMicros: Number(r.cost_micros ?? 0),
    costYesterdayMicros: Number(r.cost_yesterday_micros ?? 0),
    clicks: Number(r.clicks ?? 0),
  }));
}
