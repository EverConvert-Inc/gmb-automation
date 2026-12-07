import { and, gte, lte } from "drizzle-orm";
import { db } from "./db/client";
import { ppcCallrailDaily } from "./db/schema";

// Opportunities (first-time calls tagged Opportunity — see OPPORTUNITY_TAG in
// callrail.ts) per PPC client, PPC + PMax, from ppc_callrail_daily.
//
// Rows synced before the count existed don't carry it, and they must read as
// "not counted", never as zero: an account is only given a number when every
// stored day in the window was synced with the count. A day with no in-scope
// calls stores no channel at all, which is a true zero.

type ChannelData = { opportunities?: unknown };

// Pure: one client's rows → its opportunities, or null if any day predates the count.
export function sumOpportunities(rows: Array<{ tagCategoryBreakdown: unknown }>): number | null {
  let total = 0;
  for (const row of rows) {
    const breakdown = (row.tagCategoryBreakdown ?? {}) as Record<string, unknown>;
    const channels = Object.values(breakdown).filter((v): v is ChannelData => typeof v === "object" && v !== null);
    if (channels.length === 0) continue; // no calls that day (or flat legacy shape with nothing nested)
    if (!channels.some((c) => typeof c.opportunities === "number")) return null; // synced before the count
    for (const ch of ["PPC", "PMax"]) {
      const v = (breakdown[ch] as ChannelData | undefined)?.opportunities;
      if (typeof v === "number") total += v;
    }
  }
  return total;
}

export async function getOpportunitiesByClient(from: string, to: string): Promise<Map<string, number | null>> {
  const rows = await db
    .select({ clientId: ppcCallrailDaily.ppcClientId, tagCategoryBreakdown: ppcCallrailDaily.tagCategoryBreakdown })
    .from(ppcCallrailDaily)
    .where(and(gte(ppcCallrailDaily.date, from), lte(ppcCallrailDaily.date, to)));
  const byClient = new Map<string, Array<{ tagCategoryBreakdown: unknown }>>();
  for (const r of rows) byClient.set(r.clientId, [...(byClient.get(r.clientId) ?? []), r]);
  const out = new Map<string, number | null>();
  for (const [id, list] of byClient) out.set(id, sumOpportunities(list));
  return out;
}
