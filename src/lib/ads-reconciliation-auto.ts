// Automatic reconciliation (/ads/reconciliation): for every account, with no
// setup, Google Ads' counted conversions — sorted into calls, forms and
// signed/qualified leads by each conversion action's own type and category —
// against what CallRail saw in the same window. Pure.
//
// Why automatic: the first version needed a hand-made mapping per account
// before it showed anything, and no account ever got one. The conversion
// action's type and category already say what it counts; manual mappings
// stay available as custom comparisons for the odd account.
//
// What each comparison means:
//   - Calls: Google's call conversions (calls from ads, website calls on a
//     Google forwarding number, calls imported e.g. from CallRail) vs
//     CallRail's REAL calls: first-time PPC + PMax calls minus the ones the
//     client's tag setup marks junk (wrong number, spam, out of practice…).
//     Google is expected to be a bit lower (it only counts calls past its
//     length threshold); far lower means real calls aren't reaching Google;
//     higher means something double-counts. No junk tags = can't judge.
//   - Taps: Google counting many more phone taps than calls = bidding on taps.
//   - Signed: Google's qualified / converted / imported leads vs CallRail's
//     Signed-tagged calls. CallRail has signed cases and Google none = they
//     aren't being imported, so Smart Bidding can't learn from them.
//   - Forms: Google's form conversions vs CallRail's form submissions. CallRail
//     counts the whole company (organic included), so only Google counting
//     MORE than CallRail saw at all is flagged.
//   Taps on a phone number (click-to-call) are counted separately and never as
//   calls — a tap isn't a call.

import type { AuditActionInput } from "./ads-conversion-audit";

export type Bucket = "calls" | "forms" | "signed" | "qualified" | "taps" | "other";
export const BUCKETS: Bucket[] = ["calls", "signed", "forms", "qualified", "taps", "other"];

export const RECON_RULES = {
  missingShare: 0.5, // Google calls below half of CallRail's = missing
  missingMinCalls: 3, // real calls, after junk
  overShare: 1.25, // Google above CallRail by 25%+ …
  overMinGap: 3, // … and by at least this many = over-counting
  tapsMin: 5, // counted taps worth flagging …
  tapsOverCalls: 2, // … when over twice the counted calls
};

// Checked live against CallRail and Google Ads (Dec 2026, Weinstein / McDougall /
// Atlanta): CallRail's uploads arrive as UPLOAD_* actions whose category is
// whatever was picked at setup — "First Time Phone Call" came in as CONTACT,
// "Repeat Phone Call" as DEFAULT. So for uploads the name decides and they are
// never taps; Google-hosted lead forms never reach CallRail, so they aren't
// compared; repeat calls aren't first-time calls; and "qualified" isn't signed.
const SIGNED_NAME = /\b(signed|retain(ed|er)?|hired|new case)\b/i;
const QUALIFIED_NAME = /\bqualified\b/i;
const REPEAT_NAME = /\brepeat\b/i;
const TAP_NAME = /\b(tap|click|tel)\b/i;
// "click_to_call", "Click To Call" — a GA4 or page event on the phone link.
const CLICK_TO_CALL_NAME = /click[\s_-]*to[\s_-]*call/i;
const CALL_NAME = /\bcalls?\b/i;
const FORM_NAME = /\b(form|submi\w*)\b/i;

export function bucketFor(a: Pick<AuditActionInput, "type" | "category"> & { name?: string; origin?: string }): Bucket {
  const t = a.type;
  const c = a.category;
  const name = a.name ?? "";
  const upload = t.startsWith("UPLOAD");
  if (REPEAT_NAME.test(name)) return "other";
  if (c === "CONVERTED_LEAD" || /CLOSE_CONVERT_LEAD/.test(t) || SIGNED_NAME.test(name)) return "signed";
  if (c === "QUALIFIED_LEAD" || /QUALIFY_LEAD/.test(t) || (upload && QUALIFIED_NAME.test(name))) return "qualified";
  if (upload) {
    if (t === "UPLOAD_CALLS" || CALL_NAME.test(name) || c === "PHONE_CALL_LEAD") return "calls";
    if (FORM_NAME.test(name) || c === "SUBMIT_LEAD_FORM") return "forms";
    return "other";
  }
  // A call Google itself placed and timed is a call whatever category the
  // account filed it under (live: an AD_CALL "Calls from ads" action set to
  // category CONTACT was being read as taps).
  if (t === "AD_CALL" || t === "WEBSITE_CALL" || t === "SMART_CAMPAIGN_TRACKED_CALLS") return "calls";
  // …and a click on a phone link is a tap whatever category it was given
  // (live: GA4 "click_to_call" events filed as PHONE_CALL_LEAD).
  if (t === "CLICK_TO_CALL" || /CLICKS_TO_CALL/.test(t) || c === "CONTACT" || CLICK_TO_CALL_NAME.test(name)) return "taps";
  if (c === "PHONE_CALL_LEAD") return "calls";
  const formish =
    c === "SUBMIT_LEAD_FORM" || c === "BOOK_APPOINTMENT" || c === "REQUEST_QUOTE" || c === "SIGNUP" || t === "LEAD_FORM_SUBMIT" || /GENERATE_LEAD/.test(t);
  if (formish) return a.origin === "GOOGLE_HOSTED" || t === "LEAD_FORM_SUBMIT" ? "other" : "forms";
  // Type and category say nothing specific — fall back to the name.
  if (TAP_NAME.test(name)) return "taps";
  if (CALL_NAME.test(name)) return "calls";
  if (FORM_NAME.test(name)) return "forms";
  return "other";
}

export type BucketAction = { name: string; count: number; counted: boolean };
// count = what Google counts for bidding (metrics.conversions); recorded =
// conversions on actions Google received but doesn't count (secondary).
export type GoogleBuckets = Record<Bucket, { count: number; recorded: number; actions: BucketAction[] }>;

export function googleBuckets(actions: AuditActionInput[]): GoogleBuckets {
  const out = Object.fromEntries(
    BUCKETS.map((b) => [b, { count: 0, recorded: 0, actions: [] }]),
  ) as unknown as GoogleBuckets;
  for (const a of actions) {
    const b = out[bucketFor(a)];
    if (a.conversions > 0) {
      b.count += a.conversions;
      b.actions.push({ name: a.name || a.id, count: a.conversions, counted: true });
    } else if (a.allConversions > 0) {
      // Reached Google, but the action is secondary — bidding ignores it.
      b.recorded += a.allConversions;
      b.actions.push({ name: a.name || a.id, count: a.allConversions, counted: false });
    }
  }
  for (const b of Object.values(out)) b.actions.sort((x, y) => Number(y.counted) - Number(x.counted) || y.count - x.count);
  return out;
}

export type CompareStatus =
  | "ok"
  | "missing" // real (non-junk) calls not reaching Google
  | "over"
  | "not_imported"
  | "taps" // Google counts taps on the number as conversions, more than calls
  | "no_tags" // can't judge calls: no junk tags set up for the client
  | "no_data"
  | "info";

export type Comparison = {
  metric: "calls" | "signed" | "forms" | "taps";
  google: number;
  callrail: number | null; // null = no CallRail / couldn't read
  status: CompareStatus;
  text: string; // one line, plain words
};

const n1 = (n: number) => (Number.isInteger(Math.round(n * 10) / 10) ? String(Math.round(n)) : n.toFixed(1));

// Checked live (Dec 2026): of McDougall's ~54 first-time PPC calls, 18 were
// wrong numbers, 18 unanswered/no response and only ~7 real conversations —
// while Google counted 8. Comparing Google to every first-time call reads as
// "95% missing" when nothing is wrong, so calls are compared after the
// client's junk-tagged calls (its CallRail tag setup) come out.
export type CallrailCounts = {
  calls: number | null; // first-time PPC + PMax calls
  junk: number | null; // of those, tagged junk by the client's tag setup
  hasJunkTags: boolean; // the client has junk tags set up at all
  signed: number | null;
  forms: number | null;
};

export function compareAccount(g: GoogleBuckets, cr: CallrailCounts): Comparison[] {
  const out: Comparison[] = [];

  // Calls — Google's call conversions vs CallRail's real (non-junk) calls.
  if (cr.calls === null) {
    out.push({ metric: "calls", google: g.calls.count, callrail: null, status: "no_data", text: "No CallRail linked." });
  } else if (!cr.hasJunkTags) {
    out.push({
      metric: "calls",
      google: g.calls.count,
      callrail: null,
      status: "no_tags",
      text: `Can't judge: this client has no junk tags set up, so CallRail's ${cr.calls} first-time calls include wrong numbers, spam and hang-ups. Set them up on the PPC client page.`,
    });
  } else {
    const junk = Math.min(cr.junk ?? 0, cr.calls);
    const real = cr.calls - junk;
    const base = `${cr.calls} first-time calls, ${junk} tagged junk → ${real} real`;
    if (real >= RECON_RULES.missingMinCalls && g.calls.count < real * RECON_RULES.missingShare) {
      out.push({
        metric: "calls",
        google: g.calls.count,
        callrail: real,
        status: "missing",
        text:
          g.calls.recorded >= 1
            ? `${base}; Google counts ${n1(g.calls.count)}. Another ${n1(g.calls.recorded)} reached Google on a secondary action, which bidding ignores.`
            : `${base}; Google counts ${n1(g.calls.count)}. Real calls aren't all reaching Google, so bidding doesn't see them.`,
      });
    } else if (g.calls.count >= real * RECON_RULES.overShare && g.calls.count - real >= RECON_RULES.overMinGap) {
      out.push({
        metric: "calls",
        google: g.calls.count,
        callrail: real,
        status: "over",
        text: `${base}; Google counts ${n1(g.calls.count)} — more than CallRail's real calls, so something is counted twice or junk calls are counted.`,
      });
    } else {
      out.push({
        metric: "calls",
        google: g.calls.count,
        callrail: real,
        status: "ok",
        text: `${base}; Google counts ${n1(g.calls.count)} — in line (Google only counts calls past its minimum length, so a little lower is normal).`,
      });
    }
  }

  // Taps counted as conversions — bidding chases taps, not callers.
  if (g.taps.count >= RECON_RULES.tapsMin && g.taps.count > g.calls.count * RECON_RULES.tapsOverCalls) {
    out.push({
      metric: "taps",
      google: g.taps.count,
      callrail: null,
      status: "taps",
      text: `Google counts ${n1(g.taps.count)} taps on the phone number as conversions, against ${n1(g.calls.count)} actual calls — bidding optimises for taps, not callers.`,
    });
  }

  // Signed
  if (cr.signed === null) {
    out.push({ metric: "signed", google: g.signed.count, callrail: null, status: "no_data", text: "No CallRail linked." });
  } else if (cr.signed > 0 && g.signed.count === 0) {
    const plural = cr.signed === 1 ? "" : "s";
    out.push({
      metric: "signed",
      google: 0,
      callrail: cr.signed,
      status: "not_imported",
      text:
        g.signed.recorded >= 1
          ? `${cr.signed} signed case${plural} in CallRail; ${n1(g.signed.recorded)} reached Google on a secondary action, so bidding doesn't use them.`
          : `${cr.signed} signed case${plural} in CallRail, none in Google — they aren't imported, so bidding can't learn from them.`,
    });
  } else {
    out.push({
      metric: "signed",
      google: g.signed.count,
      callrail: cr.signed,
      status: "ok",
      text: cr.signed === 0 && g.signed.count === 0 ? "None on either side." : `${n1(g.signed.count)} vs ${cr.signed}.`,
    });
  }

  // Forms (CallRail is company-wide, so only over-counting is judged)
  if (cr.forms === null) {
    out.push({ metric: "forms", google: g.forms.count, callrail: null, status: "no_data", text: "CallRail forms couldn't be read." });
  } else if (g.forms.count - cr.forms >= RECON_RULES.overMinGap && g.forms.count >= cr.forms * RECON_RULES.overShare) {
    out.push({
      metric: "forms",
      google: g.forms.count,
      callrail: cr.forms,
      status: "over",
      text: `Google counted ${n1(g.forms.count)} form leads but CallRail only saw ${cr.forms} forms at all — check the form conversion.`,
    });
  } else {
    out.push({
      metric: "forms",
      google: g.forms.count,
      callrail: cr.forms,
      status: "info",
      text: `${n1(g.forms.count)} in Google; CallRail saw ${cr.forms} across the whole company (organic too).`,
    });
  }
  return out;
}

// Signed cases are what the firm is paid on, so they lead.
const SEVERITY: Record<CompareStatus, number> = {
  not_imported: 0,
  missing: 1,
  taps: 2,
  over: 3,
  no_tags: 4,
  info: 5,
  ok: 6,
  no_data: 7,
};

// The account's worst finding, for sorting and the row badge.
export function worstStatus(rows: Comparison[]): CompareStatus {
  return rows.reduce<CompareStatus>((w, r) => (SEVERITY[r.status] < SEVERITY[w] ? r.status : w), "no_data");
}

export function severity(s: CompareStatus): number {
  return SEVERITY[s];
}
