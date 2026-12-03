import { and, desc, eq, gte, isNotNull, lte, sql } from "drizzle-orm";
import { db } from "./db/client";
import { ppcAdsDaily, ppcCampaigns, ppcClients, ppcSearchTermsDaily } from "./db/schema";
import { addDays } from "./ads-account-health";
import { getMorningBrief } from "./queries-ads-morning-brief";
import { getAccountHealthOverview } from "./queries-ads-health";
import { getCallQualityByClientReport } from "./queries-call-quality";
import { enumLabel } from "./google-ads-format";

// The data the Google Ads assistant (the chat on /ads/*) answers from: a
// compact, plain-text snapshot of every PPC account built from stored data
// only — the same numbers the dashboard shows. Nothing live, nothing written.
// Kept to aggregates (campaigns, top search terms, CallRail counts), never
// call recordings, transcripts or caller details.

const usd = (micros: string | number | bigint | null) => Math.round(Number(micros ?? 0) / 1_000_000);
const num = (v: string | number | null) => Math.round(Number(v ?? 0) * 10) / 10;
const TOP_TERMS = 12;

export async function buildAssistantContext(through: string): Promise<string> {
  const from30 = addDays(through, -29);
  const fromPrev = addDays(through, -59);
  const from14 = addDays(through, -13);

  const [clients, campaigns, daily, terms, calls30, brief, health] = await Promise.all([
    db
      .select({ id: ppcClients.id, name: ppcClients.name })
      .from(ppcClients)
      .where(
        and(eq(ppcClients.isActive, true), isNotNull(ppcClients.googleAdsOauthTokenId), isNotNull(ppcClients.googleAdsCustomerId)),
      ),
    db
      .select({
        clientId: ppcAdsDaily.ppcClientId,
        name: ppcCampaigns.name,
        type: ppcCampaigns.advertisingChannelType,
        status: ppcCampaigns.status,
        cost: sql<string>`sum(case when ${ppcAdsDaily.date} >= ${from30} then ${ppcAdsDaily.costMicros} else 0 end)`,
        clicks: sql<string>`sum(case when ${ppcAdsDaily.date} >= ${from30} then ${ppcAdsDaily.clicks} else 0 end)`,
        conv: sql<string>`sum(case when ${ppcAdsDaily.date} >= ${from30} then ${ppcAdsDaily.conversions} else 0 end)`,
        costPrev: sql<string>`sum(case when ${ppcAdsDaily.date} < ${from30} then ${ppcAdsDaily.costMicros} else 0 end)`,
        convPrev: sql<string>`sum(case when ${ppcAdsDaily.date} < ${from30} then ${ppcAdsDaily.conversions} else 0 end)`,
      })
      .from(ppcAdsDaily)
      .innerJoin(ppcCampaigns, eq(ppcAdsDaily.campaignId, ppcCampaigns.id))
      .where(and(gte(ppcAdsDaily.date, fromPrev), lte(ppcAdsDaily.date, through)))
      .groupBy(ppcAdsDaily.ppcClientId, ppcCampaigns.id, ppcCampaigns.name, ppcCampaigns.advertisingChannelType, ppcCampaigns.status),
    db
      .select({
        clientId: ppcAdsDaily.ppcClientId,
        date: ppcAdsDaily.date,
        cost: sql<string>`sum(${ppcAdsDaily.costMicros})`,
        conv: sql<string>`sum(${ppcAdsDaily.conversions})`,
      })
      .from(ppcAdsDaily)
      .where(and(gte(ppcAdsDaily.date, from14), lte(ppcAdsDaily.date, through)))
      .groupBy(ppcAdsDaily.ppcClientId, ppcAdsDaily.date),
    db
      .select({
        clientId: ppcSearchTermsDaily.ppcClientId,
        term: ppcSearchTermsDaily.searchTerm,
        cost: sql<string>`sum(${ppcSearchTermsDaily.costMicros})`,
        clicks: sql<string>`sum(${ppcSearchTermsDaily.clicks})`,
        conv: sql<string>`sum(${ppcSearchTermsDaily.conversions})`,
        rank: sql<number>`row_number() over (partition by ${ppcSearchTermsDaily.ppcClientId} order by sum(${ppcSearchTermsDaily.costMicros}) desc)`,
      })
      .from(ppcSearchTermsDaily)
      .where(and(gte(ppcSearchTermsDaily.date, from30), lte(ppcSearchTermsDaily.date, through)))
      .groupBy(ppcSearchTermsDaily.ppcClientId, ppcSearchTermsDaily.searchTerm)
      .orderBy(ppcSearchTermsDaily.ppcClientId, desc(sql`sum(${ppcSearchTermsDaily.costMicros})`)),
    getCallQualityByClientReport({ from: from30, to: through }),
    getMorningBrief(through),
    getAccountHealthOverview(through),
  ]);

  const byClient = <T extends { clientId: string }>(rows: T[]) => {
    const m = new Map<string, T[]>();
    for (const r of rows) m.set(r.clientId, [...(m.get(r.clientId) ?? []), r]);
    return m;
  };
  const campaignsBy = byClient(campaigns);
  const dailyBy = byClient(daily);
  const termsBy = byClient(terms.filter((t) => Number(t.rank) <= TOP_TERMS));
  const briefBy = new Map(brief.accounts.map((a) => [a.clientId, a]));
  const healthBy = new Map(health.rows.map((r) => [r.id, r]));
  const callrail = (id: string, field: "firstTimeCalls" | "real") =>
    (["PPC", "PMax"] as const).reduce((s, ch) => s + (calls30.clients[ch]?.find((r) => r.clientId === id)?.[field] ?? 0), 0);

  const out: string[] = [
    `DATA through ${through} (Eastern). "Last 30 days" = ${from30}..${through}; "previous 30 days" = ${fromPrev}..${addDays(from30, -1)}.`,
    "Money in USD. conv = Google Ads conversions. calls = CallRail first-time calls from PPC + PMax (GMB excluded). signed = CallRail Signed-tagged calls (tagging can lag).",
    "",
  ];
  for (const c of clients.sort((a, b) => a.name.localeCompare(b.name))) {
    const h = healthBy.get(c.id);
    const b = briefBy.get(c.id);
    out.push(`## ${c.name}`);
    if (h) {
      out.push(
        `Month to date: spend $${Math.round(h.mtdSpend)}, daily budget $${Math.round(h.dailyBudget)}` +
          (h.budgetLost !== null ? `, Search IS lost to budget ${Math.round(h.budgetLost * 100)}%` : "") +
          (h.rankLost !== null ? `, lost to rank ${Math.round(h.rankLost * 100)}%` : "") +
          (h.optimizationScore !== null ? `, optimization score ${Math.round(h.optimizationScore * 100)}%` : "") +
          (h.junkShare !== null ? `, non-lead conversions ${Math.round(h.junkShare * 100)}% of conversions` : "") +
          (h.triage.primary ? `. Account health issue: ${h.triage.primary.text}` : ""),
      );
    }
    out.push(`Last 30 days CallRail: ${callrail(c.id, "firstTimeCalls")} calls, ${callrail(c.id, "real")} signed.`);
    const days = (dailyBy.get(c.id) ?? []).sort((a, b) => a.date.localeCompare(b.date));
    if (days.length) out.push(`Daily spend/conv last 14 days: ${days.map((d) => `${d.date.slice(5)} $${usd(d.cost)}/${num(d.conv)}`).join(", ")}`);
    const camps = (campaignsBy.get(c.id) ?? []).filter((x) => Number(x.cost) > 0 || Number(x.costPrev) > 0).sort((a, b) => Number(b.cost) - Number(a.cost));
    if (camps.length) {
      out.push("Campaigns (last 30 days | previous 30 days):");
      for (const x of camps) {
        out.push(
          `- ${x.name} [${x.type ? enumLabel(x.type) : "?"}, ${x.status ? enumLabel(x.status) : "?"}]: $${usd(x.cost)}, ${num(x.clicks)} clicks, ${num(x.conv)} conv | $${usd(x.costPrev)}, ${num(x.convPrev)} conv`,
        );
      }
    }
    const t = termsBy.get(c.id) ?? [];
    if (t.length) out.push(`Top search terms by cost, last 30 days: ${t.map((x) => `"${x.term}" $${usd(x.cost)}/${num(x.clicks)}cl/${num(x.conv)}conv`).join("; ")}`);
    if (b && b.items.length) out.push(`Morning brief: ${b.items.map((i) => i.text).join(" | ")}`);
    out.push("");
  }
  return out.join("\n");
}
