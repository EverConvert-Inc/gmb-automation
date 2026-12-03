import { desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "./db/client";
import { adsHeadlineSuggestions } from "./db/schema";
import type { HeadlineSuggestion, RejectedHeadline } from "./ads-headlines";

// Saved headline-suggestion rounds (morning brief), per Google Ads account.

export type HeadlineRound = {
  id: string;
  createdAt: string;
  ad: { campaignName: string; adGroupName: string; conversions: number; headlines: string[] };
  suggestions: HeadlineSuggestion[];
  rejected: RejectedHeadline[];
};

type Row = typeof adsHeadlineSuggestions.$inferSelect;
const toRound = (r: Row): HeadlineRound => ({
  id: r.id,
  createdAt: r.createdAt.toISOString(),
  ad: {
    campaignName: r.campaignName,
    adGroupName: r.adGroupName,
    conversions: Number(r.adConversions),
    headlines: r.existingHeadlines,
  },
  suggestions: r.suggestions,
  rejected: r.rejected,
});

export async function saveRound(input: {
  ppcClientId: string;
  createdBy: string | null;
  ad: { campaignName: string; adGroupName: string; conversions: number; headlines: string[] };
  suggestions: HeadlineSuggestion[];
  rejected: RejectedHeadline[];
  model: string;
}): Promise<HeadlineRound> {
  const [row] = await db
    .insert(adsHeadlineSuggestions)
    .values({
      ppcClientId: input.ppcClientId,
      createdBy: input.createdBy,
      campaignName: input.ad.campaignName,
      adGroupName: input.ad.adGroupName,
      adConversions: input.ad.conversions.toFixed(2),
      existingHeadlines: input.ad.headlines,
      suggestions: input.suggestions,
      rejected: input.rejected,
      model: input.model,
    })
    .returning();
  return toRound(row);
}

// The latest round for each of these accounts (for the brief page).
export async function latestRounds(ppcClientIds: string[]): Promise<Map<string, HeadlineRound & { rounds: number }>> {
  if (ppcClientIds.length === 0) return new Map();
  const rows = await db
    .select({
      row: adsHeadlineSuggestions,
      rounds: sql<number>`count(*) over (partition by ${adsHeadlineSuggestions.ppcClientId})`,
      rank: sql<number>`row_number() over (partition by ${adsHeadlineSuggestions.ppcClientId} order by ${adsHeadlineSuggestions.createdAt} desc)`,
    })
    .from(adsHeadlineSuggestions)
    .where(inArray(adsHeadlineSuggestions.ppcClientId, ppcClientIds));
  const out = new Map<string, HeadlineRound & { rounds: number }>();
  for (const r of rows) {
    if (Number(r.rank) === 1) out.set(r.row.ppcClientId, { ...toRound(r.row), rounds: Number(r.rounds) });
  }
  return out;
}

// Headlines already suggested for this account (recent rounds), so a
// regenerate can ask for — and the checks can enforce — new ones.
export async function previousSuggestions(ppcClientId: string, rounds = 8): Promise<string[]> {
  const rows = await db
    .select({ suggestions: adsHeadlineSuggestions.suggestions })
    .from(adsHeadlineSuggestions)
    .where(eq(adsHeadlineSuggestions.ppcClientId, ppcClientId))
    .orderBy(desc(adsHeadlineSuggestions.createdAt))
    .limit(rounds);
  return rows.flatMap((r) => r.suggestions.map((s) => s.text));
}
