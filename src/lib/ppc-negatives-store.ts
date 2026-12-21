import { and, eq, sql } from "drizzle-orm";
import { db } from "./db/client";
import { ppcNegativeKeywords, ppcNegativeLists, ppcPmaxSearchTermsDaily, ppcSearchTermsDaily } from "./db/schema";
import {
  blockingNegative,
  buildNegativeIndex,
  describeNegative,
  type Negative,
  type NegativeLevel,
  type NegativeList,
  type NegativeMatchType,
} from "./ads-negative-match";
import type { AccountNegatives } from "./google-ads-search-terms";

// The stored copy of an account's negative keywords, and the one place that
// stamps stored search terms with the negative blocking them (blocked_by).
// Called by the search-terms sync after it replaces the negatives, and by
// the send-to-negatives route after it adds some, so every reader — the
// review page, the /ads overview's wasted spend, the morning brief — sees
// the same answer by filtering on one column.

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Exec = typeof db | Tx;

const BATCH = 1000;

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function loadNegatives(exec: Exec, clientId: string): Promise<{ negatives: Negative[]; lists: Map<string, NegativeList> }> {
  const [rows, listRows] = await Promise.all([
    exec.select().from(ppcNegativeKeywords).where(eq(ppcNegativeKeywords.ppcClientId, clientId)),
    exec.select().from(ppcNegativeLists).where(eq(ppcNegativeLists.ppcClientId, clientId)),
  ]);
  return {
    negatives: rows.map((r) => ({
      level: r.level as NegativeLevel,
      campaignId: r.googleAdsCampaignId,
      adGroupId: r.adGroupId,
      sharedSetId: r.sharedSetId,
      text: r.keywordText,
      matchType: r.matchType as NegativeMatchType,
    })),
    lists: new Map(
      listRows.map((l) => [l.sharedSetId, { name: l.name, campaignIds: new Set(l.campaignIds), accountLevel: l.accountLevel }]),
    ),
  };
}

// Replaces everything stored for the client with what Google has now.
export async function replaceNegatives(tx: Tx, clientId: string, account: AccountNegatives): Promise<void> {
  await tx.delete(ppcNegativeKeywords).where(eq(ppcNegativeKeywords.ppcClientId, clientId));
  await tx.delete(ppcNegativeLists).where(eq(ppcNegativeLists.ppcClientId, clientId));
  for (const batch of chunk(account.negatives, BATCH)) await insertNegatives(tx, clientId, batch);
  for (const batch of chunk(account.lists, BATCH)) {
    await tx.insert(ppcNegativeLists).values(
      batch.map((l) => ({ ppcClientId: clientId, sharedSetId: l.sharedSetId, name: l.name, campaignIds: l.campaignIds, accountLevel: l.accountLevel })),
    );
  }
}

export async function insertNegatives(exec: Exec, clientId: string, negatives: Negative[]): Promise<void> {
  if (negatives.length === 0) return;
  await exec.insert(ppcNegativeKeywords).values(
    negatives.map((n) => ({
      ppcClientId: clientId,
      level: n.level,
      googleAdsCampaignId: n.campaignId,
      adGroupId: n.adGroupId,
      sharedSetId: n.sharedSetId,
      keywordText: n.text,
      matchType: n.matchType,
    })),
  );
}

// Re-stamps blocked_by on every stored term of the client, Search and
// Performance Max, from the stored negatives. Only rows whose answer
// changed are written. Returns how many distinct term/place pairs changed.
export async function recomputeBlocked(exec: Exec, clientId: string): Promise<number> {
  const { negatives, lists } = await loadNegatives(exec, clientId);
  const index = buildNegativeIndex(negatives);
  let changed = 0;

  const search = await exec
    .selectDistinct({
      campaignId: ppcSearchTermsDaily.googleAdsCampaignId,
      adGroupId: ppcSearchTermsDaily.adGroupId,
      hash: ppcSearchTermsDaily.searchTermHash,
      term: ppcSearchTermsDaily.searchTerm,
      blockedBy: ppcSearchTermsDaily.blockedBy,
    })
    .from(ppcSearchTermsDaily)
    .where(eq(ppcSearchTermsDaily.ppcClientId, clientId));
  const searchUpdates: Array<{ place: string; hash: string; blockedBy: string }> = [];
  for (const r of search) {
    const n = blockingNegative(index, lists, r.term, { campaignId: r.campaignId, adGroupId: r.adGroupId });
    const blockedBy = n ? describeNegative(n, lists) : "";
    if (blockedBy !== r.blockedBy) searchUpdates.push({ place: r.adGroupId, hash: r.hash, blockedBy });
  }
  for (const batch of chunk(searchUpdates, 500)) {
    const values = sql.join(batch.map((u) => sql`(${u.place}::text, ${u.hash}::text, ${u.blockedBy}::text)`), sql`, `);
    await exec.execute(sql`
      update ppc_search_terms_daily t set blocked_by = v.b
      from (values ${values}) as v(place, h, b)
      where t.ppc_client_id = ${clientId} and t.ad_group_id = v.place and t.search_term_hash = v.h`);
  }
  changed += searchUpdates.length;

  const pmax = await exec
    .selectDistinct({
      campaignId: ppcPmaxSearchTermsDaily.googleAdsCampaignId,
      hash: ppcPmaxSearchTermsDaily.searchTermHash,
      term: ppcPmaxSearchTermsDaily.searchTerm,
      blockedBy: ppcPmaxSearchTermsDaily.blockedBy,
    })
    .from(ppcPmaxSearchTermsDaily)
    .where(and(eq(ppcPmaxSearchTermsDaily.ppcClientId, clientId)));
  const pmaxUpdates: Array<{ place: string; hash: string; blockedBy: string }> = [];
  for (const r of pmax) {
    const n = blockingNegative(index, lists, r.term, { campaignId: r.campaignId, adGroupId: "" });
    const blockedBy = n ? describeNegative(n, lists) : "";
    if (blockedBy !== r.blockedBy) pmaxUpdates.push({ place: r.campaignId, hash: r.hash, blockedBy });
  }
  for (const batch of chunk(pmaxUpdates, 500)) {
    const values = sql.join(batch.map((u) => sql`(${u.place}::text, ${u.hash}::text, ${u.blockedBy}::text)`), sql`, `);
    await exec.execute(sql`
      update ppc_pmax_search_terms_daily t set blocked_by = v.b
      from (values ${values}) as v(place, h, b)
      where t.ppc_client_id = ${clientId} and t.google_ads_campaign_id = v.place and t.search_term_hash = v.h`);
  }
  return changed + pmaxUpdates.length;
}
