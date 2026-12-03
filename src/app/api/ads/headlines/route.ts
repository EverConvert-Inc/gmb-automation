import { NextResponse } from "next/server";
import { and, desc, eq, gt, gte, lte, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { ppcClients, ppcSearchTermsDaily } from "@/lib/db/schema";
import { getBestSearchAd } from "@/lib/queries-ads-dashboard";
import { checkHeadlines, HEADLINE_SYSTEM, headlinePrompt } from "@/lib/ads-headlines";
import { generateJson, GEMINI_MODEL } from "@/lib/gemini";
import { previousSuggestions, saveRound } from "@/lib/queries-ads-headline-suggestions";
import { currentUserId } from "@/lib/ads-assistant-user";
import { addDays } from "@/lib/ads-account-health";
import { yesterdayIsoEastern } from "@/lib/date-utils";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";
export const maxDuration = 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Drafts headline suggestions for one account's best live responsive search
// ad. Read-only toward Google Ads: reads the ad and the stored search terms,
// asks Gemini for drafts (avoiding earlier rounds), re-checks every draft
// (ads-headlines.ts), saves the round for the account and returns it. Behind
// the Supabase gate.
export async function POST(req: Request) {
  let clientId = "";
  try {
    clientId = String(((await req.json()) as { clientId?: unknown }).clientId ?? "");
  } catch {
    // fall through to the validation below
  }
  if (!UUID.test(clientId)) return NextResponse.json({ error: "clientId must be a uuid" }, { status: 400 });

  try {
    const client = await db.query.ppcClients.findFirst({ where: eq(ppcClients.id, clientId), columns: { name: true } });
    if (!client) return NextResponse.json({ error: "client not found" }, { status: 404 });
    const ad = await getBestSearchAd(clientId);
    if (!ad) {
      return NextResponse.json(
        { error: "No live responsive search ad with impressions in the last 30 days." },
        { status: 404 },
      );
    }
    const through = yesterdayIsoEastern();
    const terms = await db
      .select({ term: ppcSearchTermsDaily.searchTerm, conversions: sql<string>`sum(${ppcSearchTermsDaily.conversions})` })
      .from(ppcSearchTermsDaily)
      .where(
        and(
          eq(ppcSearchTermsDaily.ppcClientId, clientId),
          eq(ppcSearchTermsDaily.googleAdsCampaignId, ad.campaignId),
          gte(ppcSearchTermsDaily.date, addDays(through, -29)),
          lte(ppcSearchTermsDaily.date, through),
          gt(ppcSearchTermsDaily.conversions, "0"),
        ),
      )
      .groupBy(ppcSearchTermsDaily.searchTerm)
      .orderBy(desc(sql`sum(${ppcSearchTermsDaily.conversions})`))
      .limit(12);

    const previouslySuggested = await previousSuggestions(clientId);
    const result = await generateJson(
      HEADLINE_SYSTEM,
      headlinePrompt({
        firmName: client.name,
        campaignName: ad.campaignName,
        adGroupName: ad.adGroupName,
        existingHeadlines: ad.headlines,
        convertingTerms: terms.map((t) => ({ term: t.term, conversions: Number(t.conversions) })),
        conversions30: Math.round(ad.conversions * 10) / 10,
        previouslySuggested,
      }),
      // Some variety, so "Regenerate" brings new angles, not the same three.
      { temperature: 0.8 },
    );
    if (!result.ok) return NextResponse.json({ error: `Gemini: ${result.error}` }, { status: 502 });
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.text);
    } catch {
      return NextResponse.json({ error: "Gemini returned something that isn't JSON." }, { status: 502 });
    }
    const { kept, rejected } = checkHeadlines(parsed, ad.headlines, previouslySuggested);
    // Saved per account so the round survives a refresh and the team sees it.
    const round = await saveRound({
      ppcClientId: clientId,
      createdBy: await currentUserId(),
      ad: { campaignName: ad.campaignName, adGroupName: ad.adGroupName, conversions: ad.conversions, headlines: ad.headlines },
      suggestions: kept,
      rejected,
      model: GEMINI_MODEL,
    });
    return NextResponse.json({ round });
  } catch (err) {
    return NextResponse.json({ error: stringifyError(err) }, { status: 500 });
  }
}
