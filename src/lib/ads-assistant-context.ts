import { and, eq, gte, isNotNull, lte, sql } from "drizzle-orm";
import { db } from "./db/client";
import { ppcAdsDaily, ppcCampaigns, ppcClients, ppcSearchTermsDaily } from "./db/schema";
import { addDays } from "./ads-account-health";
import { getMorningBrief } from "./queries-ads-morning-brief";
import { getAccountHealthOverview } from "./queries-ads-health";
import { getCallQualityByClientReport, type CallQualityByClientReport } from "./queries-call-quality";
import { enumLabel } from "./google-ads-format";

// The data the Google Ads assistant (the chat on /ads/*) answers from: a
// compact, plain-text snapshot of every PPC account built from stored data
// only — the same numbers the dashboard shows. Nothing live, nothing written.
// Aggregates only (campaigns, search terms, CallRail counts), never call
// recordings, transcripts or caller details.
//
// Shaped around the questions people actually ask ("who wasted the most
// this week, on what"): a portfolio table first, already computed per
// account for this week vs last, then each account's campaigns and search
// terms with this week, last week and 30-day figures side by side. A first
// version gave only 30-day figures and the model answered "this week"
// questions with disclaimers.

const d = (micros: string | number | bigint | null) => Math.round(Number(micros ?? 0) / 1_000_000);
const n1 = (v: string | number | null) => Math.round(Number(v ?? 0) * 10) / 10;
const TERMS_WEEK = 15;
const TERMS_MONTH = 10;

function calls(report: CallQualityByClientReport, id: string, field: "firstTimeCalls" | "real" = "firstTimeCalls"): number {
  return (["PPC", "PMax"] as const).reduce((s, ch) => s + (report.clients[ch]?.find((r) => r.clientId === id)?.[field] ?? 0), 0);
}

// One account's week, as the PORTFOLIO table states it — also what the
// assistant evaluation grades answers against.
export type PortfolioRow = {
  name: string;
  spend7: number;
  spendP7: number;
  calls7: number | null; // null = no CallRail
  callsP7: number | null;
  conv7: number;
  convP7: number;
  deadTermSpend7: number;
  deadCampaignSpend7: number;
};

// A page in the dashboard that backs part of the DATA, cited by id in
// answers ("[T3]") and turned into a link under the answer.
export type SourceKind = "portfolio" | "overview" | "search-terms" | "calls" | "health";
export type AssistantSource = { id: string; kind: SourceKind; title: string; url: string };

export type AssistantContext = {
  text: string;
  portfolio: PortfolioRow[];
  through: string;
  sources: Record<string, AssistantSource>;
};

export async function buildAssistantContext(through: string): Promise<AssistantContext> {
  const w0 = addDays(through, -6); // this week: w0..through
  const p0 = addDays(through, -13); // last week: p0..w0-1
  const m0 = addDays(through, -29); // 30 days
  const mp0 = addDays(through, -59); // previous 30 days
  const d14 = addDays(through, -13);
  const inRange = (col: unknown, from: string, to: string) => sql`(${col} >= ${from} and ${col} <= ${to})`;

  const [clients, campaigns, daily, terms, callsWeek, callsPrevWeek, calls30, brief, health] = await Promise.all([
    db
      .select({ id: ppcClients.id, name: ppcClients.name, callrail: ppcClients.callrailCompanyId })
      .from(ppcClients)
      .where(and(eq(ppcClients.isActive, true), isNotNull(ppcClients.googleAdsOauthTokenId), isNotNull(ppcClients.googleAdsCustomerId))),
    db
      .select({
        clientId: ppcAdsDaily.ppcClientId,
        name: ppcCampaigns.name,
        type: ppcCampaigns.advertisingChannelType,
        status: ppcCampaigns.status,
        cost7: sql<string>`sum(case when ${inRange(ppcAdsDaily.date, w0, through)} then ${ppcAdsDaily.costMicros} else 0 end)`,
        clicks7: sql<string>`sum(case when ${inRange(ppcAdsDaily.date, w0, through)} then ${ppcAdsDaily.clicks} else 0 end)`,
        conv7: sql<string>`sum(case when ${inRange(ppcAdsDaily.date, w0, through)} then ${ppcAdsDaily.conversions} else 0 end)`,
        costP7: sql<string>`sum(case when ${inRange(ppcAdsDaily.date, p0, addDays(w0, -1))} then ${ppcAdsDaily.costMicros} else 0 end)`,
        convP7: sql<string>`sum(case when ${inRange(ppcAdsDaily.date, p0, addDays(w0, -1))} then ${ppcAdsDaily.conversions} else 0 end)`,
        cost30: sql<string>`sum(case when ${inRange(ppcAdsDaily.date, m0, through)} then ${ppcAdsDaily.costMicros} else 0 end)`,
        conv30: sql<string>`sum(case when ${inRange(ppcAdsDaily.date, m0, through)} then ${ppcAdsDaily.conversions} else 0 end)`,
        costP30: sql<string>`sum(case when ${inRange(ppcAdsDaily.date, mp0, addDays(m0, -1))} then ${ppcAdsDaily.costMicros} else 0 end)`,
        convP30: sql<string>`sum(case when ${inRange(ppcAdsDaily.date, mp0, addDays(m0, -1))} then ${ppcAdsDaily.conversions} else 0 end)`,
      })
      .from(ppcAdsDaily)
      .innerJoin(ppcCampaigns, eq(ppcAdsDaily.campaignId, ppcCampaigns.id))
      .where(and(gte(ppcAdsDaily.date, mp0), lte(ppcAdsDaily.date, through)))
      .groupBy(ppcAdsDaily.ppcClientId, ppcCampaigns.id, ppcCampaigns.name, ppcCampaigns.advertisingChannelType, ppcCampaigns.status),
    db
      .select({
        clientId: ppcAdsDaily.ppcClientId,
        date: ppcAdsDaily.date,
        cost: sql<string>`sum(${ppcAdsDaily.costMicros})`,
        conv: sql<string>`sum(${ppcAdsDaily.conversions})`,
      })
      .from(ppcAdsDaily)
      .where(and(gte(ppcAdsDaily.date, d14), lte(ppcAdsDaily.date, through)))
      .groupBy(ppcAdsDaily.ppcClientId, ppcAdsDaily.date),
    db
      .select({
        clientId: ppcSearchTermsDaily.ppcClientId,
        term: ppcSearchTermsDaily.searchTerm,
        campaign: sql<string>`min(${ppcSearchTermsDaily.campaignName})`,
        cost7: sql<string>`sum(case when ${inRange(ppcSearchTermsDaily.date, w0, through)} then ${ppcSearchTermsDaily.costMicros} else 0 end)`,
        clicks7: sql<string>`sum(case when ${inRange(ppcSearchTermsDaily.date, w0, through)} then ${ppcSearchTermsDaily.clicks} else 0 end)`,
        conv7: sql<string>`sum(case when ${inRange(ppcSearchTermsDaily.date, w0, through)} then ${ppcSearchTermsDaily.conversions} else 0 end)`,
        cost30: sql<string>`sum(${ppcSearchTermsDaily.costMicros})`,
        clicks30: sql<string>`sum(${ppcSearchTermsDaily.clicks})`,
        conv30: sql<string>`sum(${ppcSearchTermsDaily.conversions})`,
      })
      .from(ppcSearchTermsDaily)
      .where(and(gte(ppcSearchTermsDaily.date, m0), lte(ppcSearchTermsDaily.date, through)))
      .groupBy(ppcSearchTermsDaily.ppcClientId, ppcSearchTermsDaily.searchTerm),
    getCallQualityByClientReport({ from: w0, to: through }),
    getCallQualityByClientReport({ from: p0, to: addDays(w0, -1) }),
    getCallQualityByClientReport({ from: m0, to: through }),
    getMorningBrief(through),
    getAccountHealthOverview(through),
  ]);

  const group = <T extends { clientId: string }>(rows: T[]) => {
    const m = new Map<string, T[]>();
    for (const r of rows) m.set(r.clientId, [...(m.get(r.clientId) ?? []), r]);
    return m;
  };
  const campaignsBy = group(campaigns);
  const dailyBy = group(daily);
  const termsBy = group(terms);
  const briefBy = new Map(brief.accounts.map((a) => [a.clientId, a]));
  const healthBy = new Map(health.rows.map((r) => [r.id, r]));
  const sorted = [...clients].sort((a, b) => a.name.localeCompare(b.name));

  const out: string[] = [
    `DATA through ${through} (yesterday, Eastern). This week = ${w0}..${through}. Last week = ${p0}..${addDays(w0, -1)}. 30 days = ${m0}..${through}. Previous 30 days = ${mp0}..${addDays(m0, -1)}.`,
    "Money in USD. conv = Google Ads conversions. calls = CallRail first-time calls from PPC + PMax (GMB excluded) — NOT leads: most are hang-ups, wrong numbers and out-of-practice callers. opps = opportunities, first-time calls the intake team tagged Opportunity (a real case conversation) — the real leads; '—' = not counted yet for that week. signed = CallRail Signed-tagged calls (tagging lags). Search terms come from Search campaigns only; PMax spend has no terms.",
    "",
    "Every section names its source ids in [brackets]; cite them after claims.",
    "PORTFOLIO [P] — this week (last week in brackets), per account:",
    "account | spend | calls | opps this week | signed this week | Google conv | cost per call | spend on search terms with 0 conv this week | spend on campaigns with 0 conv this week",
  ];
  const accountLines: string[] = [];
  const portfolio: PortfolioRow[] = [];
  const sources: Record<string, AssistantSource> = {
    P: { id: "P", kind: "portfolio", title: "All accounts · Morning brief", url: "/ads/brief" },
  };
  let n = 0;
  for (const c of sorted) {
    n += 1;
    const weekQs = `from=${w0}&to=${through}`;
    const src = { overview: `A${n}`, terms: `T${n}`, calls: `C${n}`, health: `H${n}` };
    sources[src.overview] = {
      id: src.overview,
      kind: "overview",
      title: `${c.name} · Overview, this week`,
      url: `/ads/overview?account=${c.id}&status=all&${weekQs}`,
    };
    sources[src.terms] = {
      id: src.terms,
      kind: "search-terms",
      title: `${c.name} · Search terms, this week`,
      url: `/ads/${c.id}/search-terms?${weekQs}&compare=wow`,
    };
    sources[src.calls] = { id: src.calls, kind: "calls", title: `${c.name} · Calls (CallRail)`, url: `/call-quality?${weekQs}` };
    sources[src.health] = { id: src.health, kind: "health", title: `${c.name} · Account health`, url: "/ads" };
    const camps = campaignsBy.get(c.id) ?? [];
    const sum = (rows: typeof camps, f: keyof (typeof camps)[number]) => rows.reduce((s, r) => s + Number(r[f] ?? 0), 0);
    const spend7 = d(sum(camps, "cost7"));
    const spendP7 = d(sum(camps, "costP7"));
    const conv7 = n1(sum(camps, "conv7"));
    const convP7 = n1(sum(camps, "convP7"));
    const c7 = c.callrail ? calls(callsWeek, c.id) : null;
    const cP7 = c.callrail ? calls(callsPrevWeek, c.id) : null;
    const t = termsBy.get(c.id) ?? [];
    const deadTerms = d(t.filter((x) => Number(x.conv7) === 0).reduce((s, x) => s + Number(x.cost7), 0));
    const deadCamps = d(camps.filter((x) => Number(x.conv7) === 0).reduce((s, x) => s + Number(x.cost7), 0));
    portfolio.push({
      name: c.name,
      spend7,
      spendP7,
      calls7: c7,
      callsP7: cP7,
      conv7,
      convP7,
      deadTermSpend7: deadTerms,
      deadCampaignSpend7: deadCamps,
    });
    out.push(
      `${c.name} [${src.overview}] | $${spend7} [$${spendP7}] | ${c7 ?? "no CallRail"}${cP7 !== null ? ` [${cP7}]` : ""} | ${c.callrail ? (briefBy.get(c.id)?.opps7 ?? "—") : "—"} | ${c.callrail ? (briefBy.get(c.id)?.signed7 ?? 0) : "—"} | ${conv7} [${convP7}] | ${c7 ? `$${Math.round(spend7 / c7)}` : "—"}${cP7 ? ` [$${Math.round(spendP7 / cP7)}]` : ""} | $${deadTerms} | $${deadCamps}`,
    );

    const h = healthBy.get(c.id);
    const b = briefBy.get(c.id);
    accountLines.push(
      `## ${c.name} — sources: [${src.overview}] spend, campaigns & daily figures · [${src.terms}] search terms · [${src.calls}] calls · [${src.health}] budget, impression share & account health`,
    );
    if (h) {
      accountLines.push(
        `Month to date: spend $${Math.round(h.mtdSpend)}, current daily budget $${Math.round(h.dailyBudget)}` +
          (h.budgetLost !== null ? `, Search impression share lost to budget ${Math.round(h.budgetLost * 100)}%` : "") +
          (h.rankLost !== null ? `, lost to rank ${Math.round(h.rankLost * 100)}%` : "") +
          (h.optimizationScore !== null ? `, optimization score ${Math.round(h.optimizationScore * 100)}%` : "") +
          (h.junkShare !== null ? `, ${Math.round(h.junkShare * 100)}% of conversions are non-lead actions` : "") +
          (h.triage.primary ? `. Account-health issue: ${h.triage.primary.text}` : ""),
      );
    }
    if (c.callrail) accountLines.push(`CallRail 30 days: ${calls(calls30, c.id)} calls, ${calls(calls30, c.id, "real")} signed.`);
    const days = (dailyBy.get(c.id) ?? []).sort((a, b) => a.date.localeCompare(b.date));
    if (days.length) accountLines.push(`Daily spend/conv, last 14 days: ${days.map((x) => `${x.date.slice(5)} $${d(x.cost)}/${n1(x.conv)}`).join(", ")}`);
    const live = camps.filter((x) => Number(x.cost30) > 0 || Number(x.costP30) > 0).sort((a, b) => Number(b.cost7) - Number(a.cost7) || Number(b.cost30) - Number(a.cost30));
    if (live.length) {
      accountLines.push("Campaigns — this week (last week) | 30 days (previous 30):");
      for (const x of live) {
        accountLines.push(
          `- ${x.name} [${x.type ? enumLabel(x.type) : "?"}, ${x.status ? enumLabel(x.status) : "?"}]: $${d(x.cost7)}, ${n1(x.clicks7)} clicks, ${n1(x.conv7)} conv ($${d(x.costP7)}, ${n1(x.convP7)} conv) | $${d(x.cost30)}, ${n1(x.conv30)} conv ($${d(x.costP30)}, ${n1(x.convP30)} conv)`,
        );
      }
    }
    const week = [...t].filter((x) => Number(x.cost7) > 0).sort((a, b) => Number(b.cost7) - Number(a.cost7)).slice(0, TERMS_WEEK);
    const inWeek = new Set(week.map((x) => x.term));
    const month = [...t].filter((x) => !inWeek.has(x.term)).sort((a, b) => Number(b.cost30) - Number(a.cost30)).slice(0, TERMS_MONTH);
    if (week.length || month.length) {
      accountLines.push("Search terms — this week | 30 days (campaign):");
      for (const x of [...week, ...month]) {
        accountLines.push(
          `- "${x.term}": $${d(x.cost7)}, ${n1(x.clicks7)} clicks, ${n1(x.conv7)} conv | $${d(x.cost30)}, ${n1(x.clicks30)} clicks, ${n1(x.conv30)} conv (${x.campaign})`,
        );
      }
    }
    if (b && b.items.length) accountLines.push(`Morning brief: ${b.items.map((i) => i.text).join(" | ")}`);
    accountLines.push("");
  }
  out.push("", "ACCOUNTS:", ...accountLines);
  return { text: out.join("\n"), portfolio, through, sources };
}
