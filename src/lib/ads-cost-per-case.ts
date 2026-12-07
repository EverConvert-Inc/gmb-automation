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
// 2 came through campaigns). A signed case is credited by the caller's FIRST
// call (see costPerCase).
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

export type CampaignSpend = { id?: string; name: string; type: string | null; cost: number }; // id = Google Ads campaign id
export type CallForCase = {
  campaign: string | null;
  source: string; // a call's tracker name; a form's traffic source ("Google Ads")
  firstCall: boolean; // first call / first form from this person
  tags: string[];
  startTime: string; // ISO
  phone: string | null; // last 10 digits
  form?: boolean; // a form fill rather than a call
};

// A form with no campaign on it is an ads form when its traffic source is paid Google.
const PAID_FORM_SOURCE = /\b(google ads|adwords|google paid|paid search|ppc|cpc)\b/;

// Calls before the window are read only to find a signed caller's first call.
export const FIRST_TOUCH_LOOKBACK_DAYS = 90;

export type CampaignCases = {
  ids: string[]; // Google Ads campaign ids under this name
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
  signed: number; // signed callers whose first call came from this account's ads
  signedUnplaced: number; // of those, first called a PPC tracker with no campaign on the call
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
  opts: { signedTags: string[]; opportunityTag: string; ppcTrackers: string[]; gmbTrackers: string[]; windowFrom: string },
): AccountCases {
  const signedTags = opts.signedTags.map(norm);
  const oppTag = norm(opts.opportunityTag);
  const ppc = opts.ppcTrackers.map(norm).filter(Boolean);
  const gmb = opts.gmbTrackers.map(norm).filter(Boolean);
  const onPpcTracker = (source: string) => {
    const s = norm(source);
    return ppc.some((f) => s.includes(f)) && !gmb.some((f) => s.includes(f)) && !/\b(gmb|gbp|lsa)\b/.test(s);
  };
  // CallRail's campaign field holds the campaign NAME on some accounts
  // (Weinstein: "Watkinsville Map 11.23") and its Google Ads ID on others
  // (Humberto: "24264779449") — checked live, Dec 2026. Match either.
  const byName = new Map<string, CampaignCases>();
  const byId = new Map<string, CampaignCases>();
  for (const c of campaigns) {
    const key = norm(c.name);
    let cur = byName.get(key);
    if (cur) cur.cost += c.cost; // same name twice (e.g. a recreated campaign)
    else {
      cur = { ids: [], name: c.name, type: c.type, cost: c.cost, firstTimeCalls: 0, opportunities: 0, signed: 0, costPerOpportunity: null, costPerCase: null };
      byName.set(key, cur);
    }
    if (c.id) {
      byId.set(c.id.trim(), cur);
      cur.ids.push(c.id.trim());
    }
  }

  // Where a call came from: one of this account's campaigns, its PPC trackers
  // with no campaign on the call ("unplaced"), or not an ads call at all.
  type Origin = { kind: "campaign"; camp: CampaignCases } | { kind: "unplaced" } | { kind: "none" };
  const originOf = (call: CallForCase): Origin => {
    const camp = call.campaign ? (byId.get(call.campaign.trim()) ?? byName.get(norm(call.campaign))) : undefined;
    if (camp) return { kind: "campaign", camp };
    // Credited to another account's campaign (shared CallRail company): not ours.
    if (call.campaign) return { kind: "none" };
    const fromAds = call.form ? PAID_FORM_SOURCE.test(norm(call.source)) : onPpcTracker(call.source);
    return fromAds ? { kind: "unplaced" } : { kind: "none" }; // LSA, GMB, organic: not ads
  };

  // First touch: the Signed tag usually lands on a later call (an outbound
  // callback, the main line), not the ad call the person first made — checked
  // live, Dec 2026. A signed case belongs to wherever that caller FIRST called
  // from, matched by phone number (calls before the window are read for this).
  const firstTouch = new Map<string, CallForCase>();
  for (const call of [...calls].sort((a, b) => a.startTime.localeCompare(b.startTime))) {
    if (call.phone && !firstTouch.has(call.phone)) firstTouch.set(call.phone, call);
  }
  const inWindow = (call: CallForCase) => call.startTime.slice(0, 10) >= opts.windowFrom;

  let signedUnplaced = 0;
  let opportunities = 0;
  const signedPhones = new Set<string>();
  for (const call of calls) {
    if (!inWindow(call)) continue;
    const tags = call.tags.map(norm);

    // First-time calls and opportunities: the call's own origin.
    const own = originOf(call);
    if (own.kind !== "none" && call.firstCall && tags.includes(oppTag)) {
      opportunities += 1;
      if (own.kind === "campaign") own.camp.opportunities += 1;
    }
    if (own.kind === "campaign" && call.firstCall) own.camp.firstTimeCalls += 1;

    // Signed cases: the caller's first touch, once per caller.
    if (!tags.some((t) => signedTags.includes(t))) continue;
    if (call.phone) {
      if (signedPhones.has(call.phone)) continue;
      signedPhones.add(call.phone);
    }
    const origin = originOf((call.phone && firstTouch.get(call.phone)) || call);
    if (origin.kind === "campaign") origin.camp.signed += 1;
    else if (origin.kind === "unplaced") signedUnplaced += 1;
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
