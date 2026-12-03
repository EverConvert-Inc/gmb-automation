// Morning brief (/ads/brief): per Google Ads account, what was spent, what
// came of it, and — one line each — what to pause, what's getting more
// expensive, and what to scale. Pure rules; the data is gathered in
// queries-ads-morning-brief.ts. Read-only like everything here: the brief
// suggests, it never changes anything in Google Ads.
//
// Why these rules and not "an ad that spent $500 yesterday with no leads":
//   - Fixed dollars don't fit a portfolio where a whole account spends
//     $290/day. "Wasted" is relative to each account's own cost per lead.
//   - In Search, ads in one ad group share the same traffic — pausing one
//     moves its clicks to another. Money is wasted per search term and per
//     campaign, so that's what's flagged.
//   - Law-firm accounts get a lead or two a week, and Google credits
//     conversions back to the click date for days. A one-day window is mostly
//     zeros; seven days is the shortest that means anything.
//   - A cost-per-lead change on a handful of leads is noise (2 leads -> 1
//     doubles it), so it's only judged on enough leads in both weeks.

export const BRIEF = {
  windowDays: 7,
  // Pause: spent at least this many times the account's cost per lead with
  // no conversion in the window.
  pauseMultiple: 2,
  // The account's cost per lead baseline: last 30 days, needs this many
  // conversions to be a baseline at all.
  baselineDays: 30,
  baselineMinConversions: 3,
  // Cost per lead up: at least this much week over week, on at least this
  // many conversions in each week.
  cplRiseShare: 0.3,
  cplMinConversions: 5,
  maxPauseItems: 5,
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
  spend7: number;
  spendPrior7: number;
  conv7: number; // Google Ads conversions
  convPrior7: number;
  cost30: number;
  conv30: number;
  calls7: number | null; // CallRail first-time calls, PPC + PMax; null = no CallRail
  signed7: number | null; // CallRail signed cases, PPC + PMax
  candidates: BriefCandidate[]; // terms and campaigns with spend and no conversion in the window
  searchTermsSynced: boolean; // the window's search terms are fully synced
  scale: string | null; // from the account-health triage's opportunity
};

export type BriefLine = { text: string; dollars: number };

export type AccountBrief = {
  clientId: string;
  name: string;
  spendYesterday: number;
  spend7: number;
  conv7: number;
  calls7: number | null;
  signed7: number | null;
  costPerLead: number | null; // baseline used for "pause"
  pause: BriefLine[];
  costUp: BriefLine | null;
  scale: string | null;
  notes: string[];
  // Dollars the brief puts in front of you — for ordering accounts.
  atStake: number;
};

const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const conv = (n: number) => (Number.isInteger(Math.round(n * 10) / 10) ? String(Math.round(n)) : n.toFixed(1));

export function buildBrief(i: BriefInputs): AccountBrief {
  const notes: string[] = [];
  const baseline = i.conv30 >= BRIEF.baselineMinConversions && i.conv30 > 0 ? i.cost30 / i.conv30 : null;

  const pause: BriefLine[] = [];
  if (baseline !== null) {
    const bar = baseline * BRIEF.pauseMultiple;
    const over = i.candidates
      .filter((c) => c.conversions === 0 && c.cost >= bar)
      .filter((c) => c.kind === "campaign" || i.searchTermsSynced)
      .sort((a, b) => b.cost - a.cost)
      .slice(0, BRIEF.maxPauseItems);
    for (const c of over) {
      const yesterday = c.costYesterday > 0 ? ` (${usd(c.costYesterday)} yesterday)` : "";
      pause.push({
        text: `${c.kind === "search term" ? `“${c.name}”` : c.name} · ${c.context} — ${usd(c.cost)} in ${BRIEF.windowDays} days${yesterday}, ${c.clicks} clicks, 0 conversions; over ${BRIEF.pauseMultiple}× your ${usd(baseline)} cost per lead.`,
        dollars: c.cost,
      });
    }
    if (!i.searchTermsSynced) notes.push("Search terms for the last 7 days aren't fully synced yet, so only campaigns were checked.");
  } else if (i.spend7 > 0 && i.conv30 === 0) {
    pause.push({
      text: `The whole account: ${usd(i.spend7)} in ${BRIEF.windowDays} days and no conversion in ${BRIEF.baselineDays} days — check tracking before anything else.`,
      dollars: i.spend7,
    });
  } else if (i.spend7 > 0) {
    notes.push(`Too few conversions in ${BRIEF.baselineDays} days (${conv(i.conv30)}) for a cost-per-lead baseline, so nothing is flagged to pause.`);
  }

  let costUp: BriefLine | null = null;
  if (i.conv7 >= BRIEF.cplMinConversions && i.convPrior7 >= BRIEF.cplMinConversions) {
    const now = i.spend7 / i.conv7;
    const before = i.spendPrior7 / i.convPrior7;
    const rise = before > 0 ? now / before - 1 : 0;
    if (rise >= BRIEF.cplRiseShare) {
      costUp = {
        text: `Cost per lead up ${Math.round(rise * 100)}% this week: ${usd(now)} vs ${usd(before)} (${conv(i.conv7)} vs ${conv(i.convPrior7)} conversions).`,
        dollars: (now - before) * i.conv7,
      };
    }
  }

  return {
    clientId: i.clientId,
    name: i.name,
    spendYesterday: i.spendYesterday,
    spend7: i.spend7,
    conv7: i.conv7,
    calls7: i.calls7,
    signed7: i.signed7,
    costPerLead: baseline,
    pause,
    costUp,
    scale: i.scale,
    notes,
    atStake: pause.reduce((n, p) => n + p.dollars, 0) + (costUp?.dollars ?? 0),
  };
}

// Accounts with something to act on first (most dollars at stake), then the
// ones with only a scale signal, then the quiet ones by spend.
export function orderBriefs(briefs: AccountBrief[]): AccountBrief[] {
  const rank = (b: AccountBrief) => (b.pause.length > 0 || b.costUp ? 0 : b.scale ? 1 : 2);
  return [...briefs].sort((a, b) => rank(a) - rank(b) || b.atStake - a.atStake || b.spend7 - a.spend7);
}
