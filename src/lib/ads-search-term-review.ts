// Turns stored search-term rows into a review list: what each term cost,
// whether it brought a lead, whether it is already blocked, and whether
// there is enough evidence to act on it. Pure — no DB or API — so every
// judgement here is unit-tested, and the browser reuses the same types.
//
// Three ideas the page is built on:
//   1. A "conversion" is not a lead. Google's count includes phone taps
//      when the account is set up that way, so conversions are split by
//      conversion action (ppc_search_term_conversions_daily) and only the
//      call / form / signed / qualified buckets count as a lead.
//   2. A term that is already a negative is not a candidate. "Blocked" is
//      Google's own EXCLUDED status or a negative we matched ourselves
//      (campaign, ad group or shared list — see ads-negative-match.ts).
//   3. One click proves little, and conversions arrive late. Terms without
//      enough clicks or cost, or whose clicks are all recent, are held back
//      — unless the words themselves say it's not a client (job seekers,
//      free legal aid, another kind of law…).

import { termWords } from "./ads-negative-match";
import { bucketFor, type Bucket } from "./ads-reconciliation-auto";

export const REVIEW_RULES = {
  // Clicks at or above this are enough evidence on their own.
  minClicks: 3,
  // …or cost at or above this share of the account's cost per lead in the
  // window (Search spend / leads).
  costShareOfCostPerLead: 0.5,
  // …or this many dollars when the account has no lead to price against.
  minCostNoLeads: 100,
  // A term whose latest click is younger than this is held: Google credits
  // a conversion back to the click date, days or weeks later.
  recentDays: 7,
  // Word rollup: a word or pair must appear in at least this many terms.
  minTermsPerWord: 2,
  maxWords: 60,
  // Conversions are stored rounded to a cent per row, so sums of fractional
  // (data-driven) conversions drift by a few hundredths. A difference under
  // this is rounding, not a lead. The SQL readers use the same number.
  leadEpsilon: 0.05,
  // An account needs at least this many leads in the window before "cost
  // per lead" means anything; under it the fixed dollar bar is used.
  minLeadsForCostPerLead: 1,
};

export const LEAD_BUCKETS = ["calls", "forms", "signed", "qualified"] as const;

// The bucket stored with a search term's conversions. bucketFor was written
// for the CallRail comparison, where "other" also holds real leads CallRail
// simply can't see — a message, a Google-hosted lead form, an imported
// lead. For a search term those are leads: the person got in touch. They
// are stored as "forms" (a written enquiry), so no reader calls them waste.
const WRITTEN_LEAD_CATEGORIES = new Set(["MESSAGE_LEAD", "SUBMIT_LEAD_FORM", "BOOK_APPOINTMENT", "REQUEST_QUOTE", "IMPORTED_LEAD"]);
export function termLeadBucket(a: { type: string; category: string; name?: string; origin?: string }): Bucket {
  const b = bucketFor(a);
  if (b === "other" && !/\brepeat\b/i.test(a.name ?? "") && (WRITTEN_LEAD_CATEGORIES.has(a.category) || a.type === "LEAD_FORM_SUBMIT")) return "forms";
  return b;
}

// ---------------------------------------------------------------------------
// Intent — only what the words reliably say
// ---------------------------------------------------------------------------

export type IntentKey = "free" | "jobs" | "insurance" | "records" | "directory" | "other_law" | "diy";

export const INTENTS: Record<IntentKey, { label: string; why: string }> = {
  free: { label: "Free / legal aid", why: "Looking for free or legal-aid help" },
  jobs: { label: "Jobs & careers", why: "Looking for work, pay or schooling, not a lawyer" },
  insurance: { label: "Insurance & claims", why: "Looking for an insurer or its claims line" },
  records: { label: "Reports & records", why: "Looking for a report, record or court office" },
  directory: { label: "Bar & directories", why: "Looking for a bar association, referral service or directory" },
  other_law: { label: "Other kinds of law", why: "A kind of law these accounts don't take" },
  diy: { label: "How-to & information", why: "Researching, not hiring" },
};

// A search that names a lawyer is never filed under insurance or records:
// "lawyer for accident with geico driver" is a client, "geico claims phone
// number" is not.
const LEGAL = /\b(lawyers?|attorneys?|abogad[oa]s?|law (firm|office|group)|legal|sue|lawsuit|demanda)\b/;
// A search about being hurt is a possible client whatever else it says:
// "on the job injury lawyer", "dui accident lawyer" (the victim),
// "landlord negligence injury lawyer".
const INJURY = /\b(accidents?|accidente|injur\w+|crash|wreck|collision|victims?|hurt|wrongful death|hit by|negligen\w+|malpractice|workers'? comp\w*)\b/;
// "free consultation" is how law firms advertise; it is not legal aid.
const CONSULT = /\b(consult\w*|case (review|evaluation)|evaluation)\b/;

// Order matters: the first rule that matches names the term. Each pattern is
// kept to words that mean one thing — "will", "trust", "bar" and question
// words are left out on purpose, because people who become clients use them.
const INTENT_RULES: Array<{ key: IntentKey; pattern: RegExp; unless?: RegExp }> = [
  {
    key: "free",
    pattern: /\b(pro ?bono|legal aid|free (lawyers?|attorneys?|legal|advice)|(abogad[oa]s?|asesoria|ayuda) (legal )?(gratis|gratuit[ao]s?)|low income|legal help line)\b/,
    unless: CONSULT,
  },
  {
    // "job" and "hiring" alone are left out: "on the job injury" and
    // "hiring a lawyer" are clients.
    key: "jobs",
    pattern:
      /\b(careers?|salary|salaries|internships?|law school|lsat|bar exam|how to become|resume|indeed|glassdoor)\b|\b(lawyer|attorney|paralegal|legal|legal assistant|law firm) (jobs?|hiring|school|course|certificate|degree)\b|\bjobs? (hiring|openings?|near me)\b|\b(now|is|are) hiring\b/,
    unless: /\b(career|job)[ -]ending\b|\bon the job\b/,
  },
  {
    key: "insurance",
    pattern: /\b(geico|state ?farm|allstate|usaa|liberty mutual|aflac|sedgwick)\b|\b(claims?|policy) (phone )?(number|department|status|login|portal)\b/,
    unless: LEGAL,
  },
  {
    key: "records",
    pattern: /\b((accident|crash|police|incident) reports?|reporte de accidente|dmv|court (records?|clerk|docket|date)|clerk of court|case (search|lookup|status)|background check|mugshots?)\b/,
    unless: LEGAL,
  },
  { key: "directory", pattern: /\b(bar association|state bar|(georgia|carolina|tennessee|florida|ohio|ga|sc|nc|tn|fl) bar|lawyer referral|referral service|avvo|martindale|super ?lawyers?|justia|findlaw|nolo|legalzoom|legal ?shield)\b/ },
  { key: "other_law", pattern: /\b(divorce|custody|child support|family law|criminal|dui|dwi|felony|misdemeanor|expunge\w*|immigration|green card|asylum|bankruptcy|chapter (7|13)|eviction|landlord|tenant|probate|estate planning|patent|trademark|copyright|tax (attorney|lawyer)|(traffic|speeding) ticket|real estate (attorney|lawyer)|defense (attorney|lawyer)|small claims)\b/, unless: INJURY },
  { key: "diy", pattern: /\b(statute of limitations|settlement calculator|average settlement|template|sample letter|definition|meaning|wikipedia|reddit)\b/ },
];

// ownWords: every word in the account's own keywords. When the words that
// triggered a rule are all words the account bids on ("dui" for a firm
// that takes DUI cases), the rule says nothing about this account.
export function intentOf(term: string, ownWords?: Set<string>): IntentKey | null {
  const t = termWords(term).join(" ");
  for (const r of INTENT_RULES) {
    const m = r.pattern.exec(t);
    if (!m || (r.unless && r.unless.test(t))) continue;
    if (ownWords && ownWords.size > 0 && termWords(m[0]).every((w) => ownWords.has(w))) continue;
    return r.key;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Input rows (what the query hands over) and the review list
// ---------------------------------------------------------------------------

// One stored term in one place it was shown, summed over the window.
export type TermPlaceRow = {
  searchTerm: string;
  campaignId: string;
  campaignName: string;
  adGroupId: string; // "" for Performance Max
  adGroupName: string;
  keywordText: string; // "" when no keyword triggered it
  keywordMatchType: string;
  searchTermMatchType: string;
  status: string; // Google's: NONE | ADDED | EXCLUDED | ADDED_EXCLUDED | ""
  blockedBy: string;
  clicks: number;
  impressions: number;
  cost: number;
  conversions: number;
  lastDate: string; // YYYY-MM-DD of the latest click in the window
};

// A term's conversions in one bucket, summed over the window.
export type TermConversionRow = {
  searchTerm: string;
  bucket: string;
  conversions: number;
  allConversions: number;
};

export type TermPlace = {
  campaignId: string;
  campaignName: string;
  adGroupId: string;
  adGroupName: string;
  clicks: number;
  cost: number;
  blockedBy: string; // readable; "" when open here
};

export type TermState = "open" | "partly_blocked" | "blocked";
export type TermVerdict = "review" | "hold" | "lead" | "blocked";

export type ReviewTerm = {
  searchTerm: string;
  clicks: number;
  impressions: number;
  cost: number;
  // Google's counted conversions, whatever the account counts.
  conversions: number;
  // Counted conversions from call / form / signed / qualified actions.
  leads: number;
  // Counted conversions that were only a tap on a phone number.
  taps: number;
  // Counted conversions from anything else (page views, repeat calls…).
  otherConversions: number;
  // Counted conversions with no per-action split stored (synced before the
  // split existed). Treated as a possible lead, never as proof of waste.
  unsplit: number;
  // Signed / qualified from every action, counted or not (CallRail uploads).
  signed: number;
  qualified: number;
  keywords: Array<{ text: string; matchType: string }>;
  hasKeywordless: boolean;
  matchTypes: string[]; // how the term matched: EXACT | NEAR_EXACT | …
  isKeyword: boolean; // Google status ADDED somewhere
  places: TermPlace[];
  state: TermState;
  openCost: number; // cost in places where it is not blocked
  openClicks: number; // clicks in those places — what the verdict is judged on
  lastDate: string;
  intent: IntentKey | null;
  verdict: TermVerdict;
  reason: string;
  prior: { cost: number; clicks: number } | null;
};

const EXCLUDED = new Set(["EXCLUDED", "ADDED_EXCLUDED"]);
const ADDED = new Set(["ADDED", "ADDED_EXCLUDED"]);

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T12:00:00Z`) - Date.parse(`${fromIso}T12:00:00Z`)) / 86_400_000);
}

export type ReviewContext = {
  // The last day the data runs through (yesterday, Eastern) — "recent" is
  // measured back from it, not from the window's end.
  through: string;
  // Search spend / leads for the window, or null when there were no leads.
  costPerLead: number | null;
};

export function hasLead(t: Pick<ReviewTerm, "leads" | "signed" | "qualified" | "unsplit">): boolean {
  return t.leads > 0 || t.signed > 0 || t.qualified > 0 || t.unsplit > 0;
}

function judge(t: Omit<ReviewTerm, "verdict" | "reason">, ctx: ReviewContext): { verdict: TermVerdict; reason: string } {
  if (t.state === "blocked") return { verdict: "blocked", reason: "Already a negative everywhere it ran" };
  if (hasLead(t)) {
    const parts = [
      t.signed > 0 ? `${fmt(t.signed)} signed` : null,
      t.qualified > 0 ? `${fmt(t.qualified)} qualified` : null,
      t.leads > 0 ? `${fmt(t.leads)} lead${t.leads === 1 ? "" : "s"}` : null,
      t.unsplit > 0 ? `${fmt(t.unsplit)} conversion${t.unsplit === 1 ? "" : "s"} (action not recorded)` : null,
    ].filter(Boolean);
    return { verdict: "lead", reason: parts.join(", ") };
  }
  const tapNote = t.taps > 0 ? ` Its ${fmt(t.taps)} counted conversion${t.taps === 1 ? " was a phone tap" : "s were phone taps"}, not a call.` : "";
  if (t.intent) return { verdict: "review", reason: `${INTENTS[t.intent].why}.${tapNote}` };
  const age = daysBetween(t.lastDate, ctx.through);
  if (age < REVIEW_RULES.recentDays) {
    return { verdict: "hold", reason: `Last click ${age <= 0 ? "yesterday" : `${age + 1} days ago`} — a lead can still be credited to it.${tapNote}` };
  }
  const costBar = ctx.costPerLead !== null ? ctx.costPerLead * REVIEW_RULES.costShareOfCostPerLead : REVIEW_RULES.minCostNoLeads;
  if (t.openClicks >= REVIEW_RULES.minClicks) return { verdict: "review", reason: `${t.openClicks} clicks and no lead.${tapNote}` };
  if (t.openCost >= costBar) {
    return {
      verdict: "review",
      reason: ctx.costPerLead !== null
        ? `Cost over half of what a lead costs this account, and no lead.${tapNote}`
        : `Cost $${Math.round(t.openCost)} and no lead.${tapNote}`,
    };
  }
  return { verdict: "hold", reason: `${t.openClicks} click${t.openClicks === 1 ? "" : "s"} — not enough to judge.${tapNote}` };
}

const fmt = (n: number) => (Number.isInteger(Math.round(n * 100) / 100) ? String(Math.round(n)) : n.toFixed(2));

export function buildReviewTerms(
  rows: TermPlaceRow[],
  conversions: TermConversionRow[],
  prior: Map<string, { cost: number; clicks: number }>,
  ctx: ReviewContext,
): ReviewTerm[] {
  const convByTerm = new Map<string, TermConversionRow[]>();
  for (const c of conversions) {
    const list = convByTerm.get(c.searchTerm);
    if (list) list.push(c);
    else convByTerm.set(c.searchTerm, [c]);
  }
  const ownWords = ownKeywordWords(rows);
  const byTerm = new Map<string, TermPlaceRow[]>();
  for (const r of rows) {
    const list = byTerm.get(r.searchTerm);
    if (list) list.push(r);
    else byTerm.set(r.searchTerm, [r]);
  }

  const out: ReviewTerm[] = [];
  for (const [searchTerm, list] of byTerm) {
    const places = new Map<string, TermPlace & { blocked: boolean }>();
    const keywords = new Map<string, { text: string; matchType: string }>();
    const matchTypes = new Set<string>();
    let clicks = 0;
    let impressions = 0;
    let cost = 0;
    let conv = 0;
    let lastDate = "";
    let hasKeywordless = false;
    let isKeyword = false;
    for (const r of list) {
      clicks += r.clicks;
      impressions += r.impressions;
      cost += r.cost;
      conv += r.conversions;
      if (r.lastDate > lastDate) lastDate = r.lastDate;
      if (r.keywordText) keywords.set(`${r.keywordText}\u0000${r.keywordMatchType}`, { text: r.keywordText, matchType: r.keywordMatchType });
      else hasKeywordless = true;
      if (r.searchTermMatchType) matchTypes.add(r.searchTermMatchType);
      if (ADDED.has(r.status)) isKeyword = true;
      const key = `${r.campaignId}\u0000${r.adGroupId}`;
      const blockedBy = r.blockedBy || (EXCLUDED.has(r.status) ? "Excluded in Google Ads" : "");
      const p = places.get(key);
      if (p) {
        p.clicks += r.clicks;
        p.cost += r.cost;
        if (!p.blockedBy && blockedBy) p.blockedBy = blockedBy;
        p.blocked = p.blocked || !!blockedBy;
      } else {
        places.set(key, {
          campaignId: r.campaignId,
          campaignName: r.campaignName,
          adGroupId: r.adGroupId,
          adGroupName: r.adGroupName,
          clicks: r.clicks,
          cost: r.cost,
          blockedBy,
          blocked: !!blockedBy,
        });
      }
    }
    let leads = 0;
    let taps = 0;
    let other = 0;
    let split = 0;
    let signed = 0;
    let qualified = 0;
    for (const c of convByTerm.get(searchTerm) ?? []) {
      split += c.conversions;
      if ((LEAD_BUCKETS as readonly string[]).includes(c.bucket)) leads += c.conversions;
      else if (c.bucket === "taps") taps += c.conversions;
      else other += c.conversions;
      if (c.bucket === "signed") signed += c.allConversions;
      if (c.bucket === "qualified") qualified += c.allConversions;
    }
    const placeList = [...places.values()].sort((a, b) => b.cost - a.cost);
    const blockedCount = placeList.filter((p) => p.blocked).length;
    const state: TermState = blockedCount === 0 ? "open" : blockedCount === placeList.length ? "blocked" : "partly_blocked";
    const unsplit = Math.max(0, Math.round((conv - split) * 100) / 100);
    const base = {
      searchTerm,
      clicks,
      impressions,
      cost,
      conversions: conv,
      leads,
      taps,
      otherConversions: other,
      // Rounding drift, not a conversion (see leadEpsilon).
      unsplit: unsplit < REVIEW_RULES.leadEpsilon ? 0 : unsplit,
      signed,
      qualified,
      keywords: [...keywords.values()],
      hasKeywordless,
      matchTypes: [...matchTypes],
      isKeyword,
      places: placeList.map((p) => ({
        campaignId: p.campaignId,
        campaignName: p.campaignName,
        adGroupId: p.adGroupId,
        adGroupName: p.adGroupName,
        clicks: p.clicks,
        cost: p.cost,
        blockedBy: p.blockedBy,
      })),
      state,
      openCost: placeList.filter((p) => !p.blocked).reduce((n, p) => n + p.cost, 0),
      openClicks: placeList.filter((p) => !p.blocked).reduce((n, p) => n + p.clicks, 0),
      lastDate,
      intent: intentOf(searchTerm, ownWords),
      prior: prior.get(searchTerm) ?? null,
    };
    out.push({ ...base, ...judge(base, ctx) });
  }
  return out.sort((a, b) => b.cost - a.cost || b.clicks - a.clicks || a.searchTerm.localeCompare(b.searchTerm));
}

// ---------------------------------------------------------------------------
// Rollups
// ---------------------------------------------------------------------------

export type WordRow = {
  words: string; // one word or two in a row
  terms: number;
  clicks: number;
  cost: number;
  leadTerms: number; // how many of those terms brought a lead
  leadCost: number; // cost of the terms that did
  campaignIds: string[];
};

// Words that say nothing on their own.
const STOP = new Set(
  "a an and are as at be by cerca como de el en for from i in is it la las los me mi my near of on or para por que the to un una with y you your".split(" "),
);

// Every word in the keywords these terms came in through. A word the
// account bids on ("attorney", "atlanta") can't be a negative, so the word
// rollup leaves those out and shows only words the account never asked for.
export function ownKeywordWords(rows: TermPlaceRow[]): Set<string> {
  const out = new Set<string>();
  for (const r of rows) for (const w of termWords(r.keywordText)) out.add(w);
  return out;
}

// Which words keep turning up in terms that are still open (not blocked).
// A term counts once per word or pair, however often it repeats it. A word
// or pair made up only of the account's own keyword words is skipped.
export function wordRollup(terms: ReviewTerm[], ownWords: Set<string> = new Set()): WordRow[] {
  const map = new Map<string, WordRow & { campaigns: Set<string> }>();
  for (const t of terms) {
    if (t.state === "blocked") continue;
    const w = termWords(t.searchTerm);
    const grams = new Set<string>();
    for (let i = 0; i < w.length; i++) {
      const plain = (x: string) => STOP.has(x) || ownWords.has(x);
      if (!plain(w[i]) && w[i].length > 1) grams.add(w[i]);
      if (i + 1 < w.length && !(plain(w[i]) && plain(w[i + 1])) && !STOP.has(w[i]) && !STOP.has(w[i + 1])) grams.add(`${w[i]} ${w[i + 1]}`);
    }
    const lead = hasLead(t);
    for (const g of grams) {
      const row = map.get(g) ?? { words: g, terms: 0, clicks: 0, cost: 0, leadTerms: 0, leadCost: 0, campaignIds: [], campaigns: new Set<string>() };
      row.terms += 1;
      row.clicks += t.openClicks;
      row.cost += t.openCost;
      if (lead) {
        row.leadTerms += 1;
        row.leadCost += t.openCost;
      }
      for (const p of t.places) if (!p.blockedBy) row.campaigns.add(p.campaignId);
      map.set(g, row);
    }
  }
  const rows = [...map.values()].filter((r) => r.terms >= REVIEW_RULES.minTermsPerWord);
  // A pair that covers exactly the same terms as one of its words adds
  // nothing; keep the longer, more specific one.
  const byKey = new Map(rows.map((r) => [r.words, r]));
  const redundant = new Set<string>();
  for (const r of rows) {
    const parts = r.words.split(" ");
    if (parts.length !== 2) continue;
    for (const part of parts) {
      const single = byKey.get(part);
      if (single && single.terms === r.terms) redundant.add(part);
    }
  }
  return rows
    .filter((r) => !redundant.has(r.words))
    .map(({ campaigns, ...r }) => ({ ...r, campaignIds: [...campaigns] }))
    .sort((a, b) => b.cost - b.leadCost - (a.cost - a.leadCost) || b.terms - a.terms)
    .slice(0, REVIEW_RULES.maxWords);
}

export type KeywordRollupRow = {
  keyword: string; // "" = no keyword
  matchType: string;
  terms: number;
  clicks: number;
  cost: number;
  noLeadTerms: number;
  noLeadCost: number;
  closeVariantCost: number; // cost that matched as NEAR_EXACT / NEAR_PHRASE / BROAD / AI_MAX
};

const LOOSE = new Set(["NEAR_EXACT", "NEAR_PHRASE", "BROAD", "AI_MAX"]);

// Which of your keywords the terms came in through — where the loose
// matching is. From the raw rows (a term can come through several keywords).
export function keywordRollup(rows: TermPlaceRow[], terms: ReviewTerm[]): KeywordRollupRow[] {
  const lead = new Map(terms.map((t) => [t.searchTerm, hasLead(t)]));
  const map = new Map<string, KeywordRollupRow & { termSet: Set<string>; noLeadSet: Set<string> }>();
  for (const r of rows) {
    const key = `${r.keywordText}\u0000${r.keywordMatchType}`;
    const row =
      map.get(key) ??
      { keyword: r.keywordText, matchType: r.keywordMatchType, terms: 0, clicks: 0, cost: 0, noLeadTerms: 0, noLeadCost: 0, closeVariantCost: 0, termSet: new Set<string>(), noLeadSet: new Set<string>() };
    row.termSet.add(r.searchTerm);
    row.clicks += r.clicks;
    row.cost += r.cost;
    if (!lead.get(r.searchTerm)) {
      row.noLeadSet.add(r.searchTerm);
      row.noLeadCost += r.cost;
    }
    if (LOOSE.has(r.searchTermMatchType)) row.closeVariantCost += r.cost;
    map.set(key, row);
  }
  return [...map.values()]
    .map(({ termSet, noLeadSet, ...r }) => ({ ...r, terms: termSet.size, noLeadTerms: noLeadSet.size }))
    .sort((a, b) => b.noLeadCost - a.noLeadCost || b.cost - a.cost);
}

export type ReviewSummary = {
  review: { terms: number; cost: number };
  hold: { terms: number; cost: number };
  lead: { terms: number; cost: number };
  blocked: { terms: number; cost: number };
  // Blocked terms that brought a lead in the window — a negative may be
  // stopping searches that turn into cases.
  blockedWithLeads: { terms: number; cost: number };
};

// The same term in another client's account, same date range.
export type OtherAccount = {
  clientId: string;
  name: string;
  clicks: number;
  cost: number;
  // Cost where no negative blocks it there; 0 = already blocked there.
  openCost: number;
  // The campaigns it ran in there and isn't blocked in.
  campaignIds: string[];
  // It brought a lead in that account.
  lead: boolean;
  // It is one of that account's own keywords — never offered as a negative.
  isKeyword: boolean;
};

export function summarize(terms: ReviewTerm[]): ReviewSummary {
  const s: ReviewSummary = {
    review: { terms: 0, cost: 0 },
    hold: { terms: 0, cost: 0 },
    lead: { terms: 0, cost: 0 },
    blocked: { terms: 0, cost: 0 },
    blockedWithLeads: { terms: 0, cost: 0 },
  };
  for (const t of terms) {
    s[t.verdict].terms += 1;
    s[t.verdict].cost += t.verdict === "blocked" ? t.cost : t.openCost;
    // The blocked part of a partly blocked term's spend is dealt with too.
    if (t.verdict !== "blocked") s.blocked.cost += t.cost - t.openCost;
    if (t.verdict === "blocked" && hasLead(t)) {
      s.blockedWithLeads.terms += 1;
      s.blockedWithLeads.cost += t.cost;
    }
  }
  return s;
}

export const MATCH_TYPE_LABEL: Record<string, string> = {
  EXACT: "exact",
  NEAR_EXACT: "close to exact",
  PHRASE: "phrase",
  NEAR_PHRASE: "close to phrase",
  BROAD: "broad",
  AI_MAX: "AI Max",
};
