import { NextResponse } from "next/server";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { ppcClients } from "@/lib/db/schema";
import { getAccountCampaignSettings } from "@/lib/queries-ads-dashboard";
import { getStandards } from "@/lib/queries-google-ads-standards";
import { suggestStandards, type SuggestedCampaign } from "@/lib/ads-standards-suggest";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";
export const maxDuration = 300;

const CONCURRENCY = 4;

// Suggested standards from every active, Ads-linked PPC account's live
// campaign settings. Read-only (nothing is saved; the editor does that).
// Behind the normal Supabase middleware gate. An account that fails to load
// is reported, not fatal — the suggestion is built from the rest.
export async function GET() {
  try {
    const [accounts, standards] = await Promise.all([
      db
        .select({ id: ppcClients.id, name: ppcClients.name })
        .from(ppcClients)
        .where(
          and(
            eq(ppcClients.isActive, true),
            isNotNull(ppcClients.googleAdsOauthTokenId),
            isNotNull(ppcClients.googleAdsCustomerId),
          ),
        )
        .orderBy(asc(ppcClients.name)),
      getStandards(),
    ]);

    const campaigns: SuggestedCampaign[] = [];
    const failed: Array<{ accountName: string; error: string }> = [];
    const queue = [...accounts];
    const worker = async () => {
      for (let a = queue.shift(); a; a = queue.shift()) {
        try {
          const { campaigns: list } = await getAccountCampaignSettings(a.id);
          for (const c of list) campaigns.push({ ...c, accountName: a.name });
        } catch (err) {
          failed.push({ accountName: a.name, error: stringifyError(err) });
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));

    return NextResponse.json({
      suggestions: suggestStandards(campaigns, standards),
      accountsRead: accounts.length - failed.length,
      failed,
    });
  } catch (err) {
    return NextResponse.json({ error: stringifyError(err) }, { status: 500 });
  }
}
