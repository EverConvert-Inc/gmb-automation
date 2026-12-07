// Cost per case by campaign: each campaign's spend against the signed cases
// (and opportunities) CallRail credited to it. Pure; the data is gathered in
// queries-ads-cost-per-case.ts. Read-only like everything here.
//
// How a case is tied to a campaign: CallRail stores the Google Ads campaign
// name on the call (its Google Ads integration / utm tags). A call is credited
// to the account's campaign with the same name. A call credited to a campaign
// that isn't this account's (another account sharing the CallRail company)
// is left out. A call with no campaign counts toward the account only if it
// came in on one of its PPC trackers (the client's tracker filters, GMB / LSA
// trackers excluded) — the company's LSA, GMB and organic calls are never
// ads cases (the first dry run counted them: Weinstein showed 57 signed when
// 2 came through campaigns).
//
// Judged over 90 days (a campaign signs a case a month at best) and relative
// to the account's own cost per case — never a fixed dollar target:
//   - no case: a campaign spent 1.5x the account's cost per case without one;
//   - expensive: a campaign's cost per case is 2x the account's.
// Small spend is ignored.

export const CPC_RULES = {
  windowDays: 90,
  noCaseMultiple: 1.5,
  expensiveMultiple: 2,
  minSpend: 500,
};

export type CampaignSpend = { name: string; type: string | null; cost: number };
export type CallForCase = { campaign: string | null; source: string; firstCall: boolean; tags: string[] };

export type CampaignCases = {
  name: string;
  type: string | null;
  cost: number;
  firstTimeCalls: number;
  opportunities: number;
  signed: number;
  costPerOpportunity: number | null;
  costPerCase: number | null;
};

export type CaseFinding = {
  kind: "no_case" | "expensive" | "account_no_case";
  campaign: string | null; // null = the whole account
  cost: number;
  signed: number;
  text: string; // one line, no account name
};

export type AccountCases = {
  cost: number;
  signed: number; // every signed call in the company that was credited to this account or to nothing
  signedUnplaced: number; // signed calls not tied to one of its campaigns
  opportunities: number;
  costPerCase: number | null;
  campaigns: CampaignCases[];
  findings: CaseFinding[];
};

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

export function costPerCase(
  campaigns: CampaignSpend[],
  calls: CallForCase[],
  opts: { signedTags: string[]; opportunityTag: string; ppcTrackers: string[]; gmbTrackers: string[] },
): AccountCases {
  const signedTags = opts.signedTags.map(norm);
  const oppTag = norm(opts.opportunityTag);
  const ppc = opts.ppcTrackers.map(norm).filter(Boolean);
  const gmb = opts.gmbTrackers.map(norm).filter(Boolean);
  const onPpcTracker = (source: string) => {
    const s = norm(source);
    return ppc.some((f) => s.includes(f)) && !gmb.some((f) => s.includes(f)) && !/\b(gmb|gbp|lsa)\b/.test(s);
  };
  const byName = new Map<string, CampaignCases>();
  for (const c of campaigns) {
    const key = norm(c.name);
    const cur = byName.get(key);
    if (cur) cur.cost += c.cost; // same name twice (e.g. a recreated campaign)
    else byName.set(key, { name: c.name, type: c.type, cost: c.cost, firstTimeCalls: 0, opportunities: 0, signed: 0, costPerOpportunity: null, costPerCase: null });
  }

  let signedUnplaced = 0;
  let opportunities = 0;
  for (const call of calls) {
    const tags = call.tags.map(norm);
    const signed = tags.some((t) => signedTags.includes(t));
    const opp = call.firstCall && tags.includes(oppTag);
    const camp = call.campaign ? byName.get(norm(call.campaign)) : undefined;
    if (call.campaign && !camp) {
      // Credited to a campaign that isn't this account's — another account on
      // the same CallRail company. Not ours; leave it out entirely.
      continue;
    }
    if (!camp && !onPpcTracker(call.source)) continue; // LSA, GMB, organic: not an ads call
    if (opp) opportunities += 1;
    if (!camp) {
      if (signed) signedUnplaced += 1;
      continue;
    }
    if (call.firstCall) camp.firstTimeCalls += 1;
    if (opp) camp.opportunities += 1;
    if (signed) camp.signed += 1;
  }

  const list = [...byName.values()].filter((c) => c.cost > 0 || c.signed > 0);
  for (const c of list) {
    c.costPerOpportunity = c.opportunities > 0 ? c.cost / c.opportunities : null;
    c.costPerCase = c.signed > 0 ? c.cost / c.signed : null;
  }
  list.sort((a, b) => b.cost - a.cost);

  const cost = list.reduce((s, c) => s + c.cost, 0);
  const signed = list.reduce((s, c) => s + c.signed, 0) + signedUnplaced;
  const accountCpc = signed > 0 ? cost / signed : null;

  const findings: CaseFinding[] = [];
  if (accountCpc === null) {
    if (cost >= CPC_RULES.minSpend) {
      findings.push({
        kind: "account_no_case",
        campaign: null,
        cost,
        signed: 0,
        text: `${usd(cost)} in ${CPC_RULES.windowDays} days and no signed case in CallRail.`,
      });
    }
  } else {
    for (const c of list) {
      if (c.cost < CPC_RULES.minSpend) continue;
      if (c.signed === 0 && c.cost >= accountCpc * CPC_RULES.noCaseMultiple) {
        findings.push({
          kind: "no_case",
          campaign: c.name,
          cost: c.cost,
          signed: 0,
          text: `${usd(c.cost)} in ${CPC_RULES.windowDays} days, no signed case (${c.opportunities} opportunit${c.opportunities === 1 ? "y" : "ies"}) — the account's cost per case is ${usd(accountCpc)}.`,
        });
      } else if (c.costPerCase !== null && c.costPerCase >= accountCpc * CPC_RULES.expensiveMultiple) {
        findings.push({
          kind: "expensive",
          campaign: c.name,
          cost: c.cost,
          signed: c.signed,
          text: `${usd(c.costPerCase)} per case (${c.signed} signed on ${usd(c.cost)}) vs the account's ${usd(accountCpc)}.`,
        });
      }
    }
  }
  findings.sort((a, b) => b.cost - a.cost);

  return { cost, signed, signedUnplaced, opportunities, costPerCase: accountCpc, campaigns: list, findings };
}
