// Morning brief (/ads/brief): per Google Ads account, what needs doing this
// morning and why, one line each. Pure rules; the data is gathered in
// queries-ads-morning-brief.ts. Read-only like everything here: the brief
// suggests, it never changes anything in Google Ads.
//
// Built on what live accounts actually look like (first version, 2026-12-03):
//   - Calls are the leads. Several accounts record a fraction of their
//     CallRail calls as Google conversions (0.5 conversions vs 10 calls), so
//     judging campaigns on Google conversions told people to pause campaigns
//     that were producing calls. When Google's count is far below the calls,
//     that tracking gap IS the finding, and nothing is judged on Google
//     conversions for that account.
//   - Never "pause a campaign": the actionable unit is a search term to add
//     as a negative. Campaigns without conversions are shown for review.
//   - The best daily signal at law-firm volume is spend against the
//     account's own usual day — a spend stop (billing, disapprovals, a cut
//     budget) or a spike — not yesterday's leads, which are mostly zero.
//   - Thresholds are relative to each account (its cost per lead, its usual
//     day), never fixed dollars.

export const BRIEF = {
  windowDays: 7,
  // Tracking gap: Google conversions below this share of CallRail calls,
  // on at least this many calls.
  trackingShare: 0.5,
  trackingMinCalls: 3,
  // Spend vs the account's usual day (average of the 7 days before).
  spikeMultiple: 1.6,
  spikeMinDollars: 50,
  dropShare: 0.3,
  dropMinUsual: 30,
  // Negatives / campaigns: spent at least this many times the account's cost
  // per lead (last 30 days, needs enough conversions) with none in 7 days.
  pauseMultiple: 2,
  baselineDays: 30,
  baselineMinConversions: 3,
  // Getting more expensive: cost per lead up this much week over week, on at
  // least this many leads in each week (opportunities when CallRail is linked,
  // Google conversions otherwise).
  costRiseShare: 0.3,
  costMinLeads: 5,
  costMinOpportunities: 4,
  maxItems: 5,
};

export type BriefCandidate = {
  kind: "search term" | "campaign";
  name: string;
  context: string; // campaign (for a term) or campaign type (for a campaign)
  cost: number; // in the window
  costYesterday: number;
  clicks: number;
  conversions: number;
};

export type BriefInputs = {
  clientId: string;
  name: string;
  spendYesterday: number;
  spendUsual: number; // average daily spend over the 7 days before yesterday
  spend7: number;
  spendPrior7: number;
  conv7: number; // Google Ads conversions
  convPrior7: number;
  cost30: number;
  conv30: number;
  calls7: number | null; // CallRail first-time calls, PPC + PMax; null = no CallRail
  callsPrior7: number | null;
  // First-time calls tagged Opportunity (real case conversations), PPC + PMax;
  // null = no CallRail, or not counted yet for part of the window.
  opps7: number | null;
  oppsPrior7: number | null;
  signed7: number | null; // CallRail signed cases, PPC + PMax
  candidates: BriefCandidate[]; // terms and campaigns with spend and no conversion in the window
  searchTermsSynced: boolean; // the window's search terms are fully synced
  scale: string | null; // from the account-health triage's opportunity
};

export type BriefItemKind = "tracking" | "spend_drop" | "spend_up" | "negative" | "campaign" | "cost" | "scale";
// text: the full sentence (page). short: the same finding without the account
// name, compact enough for one Slack line.
export type BriefItem = { kind: BriefItemKind; text: string; short: string; dollars: number };

export type AccountBrief = {
  clientId: string;
  name: string;
  spendYesterday: number;
  spendUsual: number;
  spend7: number;
  conv7: number;
  calls7: number | null;
  opps7: number | null;
  signed7: number | null;
  costPerLead: number | null; // Google-conversion baseline, when it can be trusted
  items: BriefItem[];
  notes: string[];
  // How urgent: tracking problems and spend stops first, then dollars at stake.
  urgency: number;
  atStake: number;
};

// Section headings, in display order. hint: what the section means and what
// to check, said once under the heading so each line can be just the numbers.
export const BRIEF_SECTIONS: Array<{ kind: BriefItemKind; title: string; hint: string; tone: "red" | "amber" | "green" | "muted" }> = [
  { kind: "tracking", title: "Check conversion tracking", hint: "Spending, with no Google conversion in 30 days and no CallRail linked.", tone: "red" },
  { kind: "spend_drop", title: "Spent far less than usual yesterday", hint: "Check billing, disapprovals and paused campaigns.", tone: "red" },
  { kind: "spend_up", title: "Spent far more than usual yesterday", hint: "Check for a budget change or a new broad-match keyword.", tone: "red" },
  { kind: "negative", title: "Search terms to add as negatives", hint: `Each spent ${BRIEF.pauseMultiple}× the account's cost per lead this week with no lead, and no negative blocks it yet.`, tone: "amber" },
  { kind: "campaign", title: "Campaigns with no conversions this week", hint: `Each spent ${BRIEF.pauseMultiple}× the account's cost per lead with no Google conversion. Worth a look.`, tone: "muted" },
  { kind: "cost", title: "Cost per lead going up", hint: `Up ${Math.round(BRIEF.costRiseShare * 100)}% or more on last week.`, tone: "amber" },
  { kind: "scale", title: "Room to scale", hint: "Budget is holding these back, and they sign cases at or below the other accounts' cost.", tone: "green" },
];

const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const conv = (n: number) => (Number.isInteger(Math.round(n * 10) / 10) ? String(Math.round(n)) : n.toFixed(1));
const plural = (n: number, one: string, many = `${one}s`) => `${conv(n)} ${n === 1 ? one : many}`;

export function buildBrief(i: BriefInputs): AccountBrief {
  const items: BriefItem[] = [];
  const notes: string[] = [];

  // 1. Tracking gap: Google records far fewer conversions than CallRail calls.
  // Not an action line: raw first-time calls are mostly junk at law firms
  // (checked live Dec 2026 — McDougall's 54 were ~7 real), so this said "fix
  // first" on nearly every account every day. Whether REAL calls reach Google
  // is judged weekly (ads-reconciliation-auto, tracking check). Here it only
  // stops search terms and campaigns being judged on Google conversions.
  const trackingGap =
    i.calls7 !== null && i.calls7 >= BRIEF.trackingMinCalls && i.conv7 < i.calls7 * BRIEF.trackingShare;
  if (trackingGap) {
    notes.push(
      `Google recorded ${plural(i.conv7, "conversion")} against ${plural(i.calls7 ?? 0, "CallRail call")} this week, so search terms and campaigns aren't judged on Google conversions. Whether real calls reach Google: Reconciliation.`,
    );
  } else if (i.calls7 === null && i.spend7 > 0 && i.conv30 === 0) {
    items.push({
      kind: "tracking",
      text: `${usd(i.spend7)} this week and no Google conversion in ${BRIEF.baselineDays} days, with no CallRail linked — check conversion tracking.`,
      short: `${usd(i.spend7)} this week, no conversions in ${BRIEF.baselineDays} days and no CallRail linked`,
      dollars: i.spend7,
    });
  }

  // 2. Spend against the account's usual day.
  if (i.spendUsual >= BRIEF.dropMinUsual && i.spendYesterday <= i.spendUsual * BRIEF.dropShare) {
    items.push({
      kind: "spend_drop",
      text: `Spent ${usd(i.spendYesterday)} yesterday against a usual ${usd(i.spendUsual)}/day — check billing, disapprovals or a paused campaign.`,
      short: `${usd(i.spendYesterday)}, usually ${usd(i.spendUsual)}/day`,
      dollars: i.spendUsual - i.spendYesterday,
    });
  } else if (
    i.spendUsual > 0 &&
    i.spendYesterday >= i.spendUsual * BRIEF.spikeMultiple &&
    i.spendYesterday - i.spendUsual >= BRIEF.spikeMinDollars
  ) {
    items.push({
      kind: "spend_up",
      text: `Spent ${usd(i.spendYesterday)} yesterday against a usual ${usd(i.spendUsual)}/day — a budget change or a new broad-match keyword?`,
      short: `${usd(i.spendYesterday)}, usually ${usd(i.spendUsual)}/day`,
      dollars: i.spendYesterday - i.spendUsual,
    });
  }

  // 3 & 4. Negatives and zero-conversion campaigns — only when Google's
  // conversions can be trusted for this account.
  const baseline =
    !trackingGap && i.conv30 >= BRIEF.baselineMinConversions ? i.cost30 / i.conv30 : null;
  if (baseline !== null) {
    const bar = baseline * BRIEF.pauseMultiple;
    const over = i.candidates.filter((c) => c.conversions === 0 && c.cost >= bar).sort((a, b) => b.cost - a.cost);
    const terms = i.searchTermsSynced ? over.filter((c) => c.kind === "search term").slice(0, BRIEF.maxItems) : [];
    for (const t of terms) {
      items.push({
        kind: "negative",
        text: `“${t.name}” (${t.context}) — ${usd(t.cost)} this week, ${plural(t.clicks, "click")}, no lead; your cost per lead is ${usd(baseline)}.`,
        short: `“${t.name}” — ${usd(t.cost)} on ${plural(t.clicks, "click")}; cost per lead is ${usd(baseline)}`,
        dollars: t.cost,
      });
    }
    for (const c of over.filter((x) => x.kind === "campaign").slice(0, BRIEF.maxItems)) {
      items.push({
        kind: "campaign",
        text: `${c.name} (${c.context}) — ${usd(c.cost)} this week, ${plural(c.clicks, "click")}, no Google conversions.`,
        short: `${c.name} — ${usd(c.cost)} on ${plural(c.clicks, "click")}`,
        dollars: c.cost,
      });
    }
    if (!i.searchTermsSynced) notes.push("This week's search terms aren't fully synced yet, so no negatives were suggested.");
  } else if (!trackingGap && i.spend7 > 0 && i.conv30 > 0) {
    notes.push(`Only ${plural(i.conv30, "Google conversion")} in ${BRIEF.baselineDays} days — too few to judge search terms or campaigns.`);
  }

  // 5. Cost per lead, week over week. With CallRail the lead is an
  // opportunity (a real case conversation) — never raw first-time calls,
  // which are mostly hang-ups and wrong numbers. Not judged until both weeks
  // are counted. Without CallRail, Google conversions.
  const useOpps = i.calls7 !== null;
  const leadsNow = useOpps ? i.opps7 : i.conv7;
  const leadsBefore = useOpps ? i.oppsPrior7 : i.convPrior7;
  const minLeads = useOpps ? BRIEF.costMinOpportunities : BRIEF.costMinLeads;
  if (leadsNow !== null && leadsBefore !== null && leadsNow >= minLeads && leadsBefore >= minLeads) {
    const now = i.spend7 / leadsNow;
    const before = i.spendPrior7 / leadsBefore;
    const rise = before > 0 ? now / before - 1 : 0;
    if (rise >= BRIEF.costRiseShare) {
      const unit = useOpps ? "opportunity" : "conversion";
      const units = useOpps ? "opportunities" : "conversions";
      items.push({
        kind: "cost",
        text: `Cost per ${unit} up ${Math.round(rise * 100)}% this week: ${usd(now)} vs ${usd(before)} (${plural(leadsNow, unit, units)} vs ${conv(leadsBefore)}).`,
        short: `${usd(now)} per ${unit}, was ${usd(before)} (+${Math.round(rise * 100)}%, ${plural(leadsNow, unit, units)} vs ${conv(leadsBefore)})`,
        dollars: (now - before) * leadsNow,
      });
    }
  }

  // 6. Scale — never alongside a tracking gap: it can't be read straight.
  if (i.scale && !trackingGap) items.push({ kind: "scale", text: i.scale, short: i.scale, dollars: 0 });

  const urgency = items.some((x) => x.kind === "tracking" || x.kind === "spend_drop" || x.kind === "spend_up") ? 0 : items.some((x) => x.kind !== "scale") ? 1 : items.length ? 2 : 3;
  return {
    clientId: i.clientId,
    name: i.name,
    spendYesterday: i.spendYesterday,
    spendUsual: i.spendUsual,
    spend7: i.spend7,
    conv7: i.conv7,
    calls7: i.calls7,
    opps7: i.opps7,
    signed7: i.signed7,
    costPerLead: baseline,
    items,
    notes,
    urgency,
    atStake: items.reduce((n, x) => n + x.dollars, 0),
  };
}

export function orderBriefs(briefs: AccountBrief[]): AccountBrief[] {
  return [...briefs].sort((a, b) => a.urgency - b.urgency || b.atStake - a.atStake || b.spend7 - a.spend7);
}

// "35 first-time calls · 3 opportunities · 1 signed · $70 per opportunity ·
// $2,461 per signed" — the account's week in CallRail terms. First-time calls
// are labelled as such: most are hang-ups, wrong numbers and out-of-practice
// calls, so they are never called leads.
export function callLine(a: Pick<AccountBrief, "spend7" | "calls7" | "opps7" | "signed7">, countedFrom: string): string | null {
  if (a.calls7 === null) return null;
  const parts = [`${plural(a.calls7, "first-time call")}`];
  if (a.opps7 === null) parts.push(`opportunities counted from ${countedFrom}`);
  else parts.push(plural(a.opps7, "opportunity", "opportunities"));
  parts.push(`${conv(a.signed7 ?? 0)} signed`);
  if (a.opps7) parts.push(`${usd(a.spend7 / a.opps7)} per opportunity`);
  if (a.signed7) parts.push(`${usd(a.spend7 / a.signed7)} per signed`);
  return parts.join(" · ");
}

// When the sync started counting opportunities (first day it wrote them).
export const OPPORTUNITIES_COUNTED_FROM = "Dec 7";
