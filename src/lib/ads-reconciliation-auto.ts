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
//     CallRail's first-time calls from PPC + PMax. Google is expected to be
//     a bit lower (it only counts calls past its length threshold); far lower
//     means calls aren't reaching Google; higher means something double-counts.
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
  missingMinCalls: 3,
  overShare: 1.25, // Google above CallRail by 25%+ …
  overMinGap: 3, // … and by at least this many = over-counting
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
  if (t === "CLICK_TO_CALL" || /CLICKS_TO_CALL/.test(t) || c === "CONTACT") return "taps";
  if (t === "AD_CALL" || t === "WEBSITE_CALL" || t === "SMART_CAMPAIGN_TRACKED_CALLS" || c === "PHONE_CALL_LEAD") {
    return "calls";
  }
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

export type CompareStatus = "ok" | "missing" | "over" | "not_imported" | "no_data" | "info";

export type Comparison = {
  metric: "calls" | "signed" | "forms";
  google: number;
  callrail: number | null; // null = no CallRail / couldn't read
  status: CompareStatus;
  text: string; // one line, plain words
};

const n1 = (n: number) => (Number.isInteger(Math.round(n * 10) / 10) ? String(Math.round(n)) : n.toFixed(1));

export function compareAccount(
  g: GoogleBuckets,
  cr: { calls: number | null; signed: number | null; forms: number | null },
): Comparison[] {
  const out: Comparison[] = [];

  // Calls
  if (cr.calls === null) {
    out.push({ metric: "calls", google: g.calls.count, callrail: null, status: "no_data", text: "No CallRail linked." });
  } else if (cr.calls >= RECON_RULES.missingMinCalls && g.calls.count < cr.calls * RECON_RULES.missingShare) {
    const missing = Math.round((1 - g.calls.count / cr.calls) * 100);
    const secondary = g.calls.recorded >= 1;
    out.push({
      metric: "calls",
      google: g.calls.count,
      callrail: cr.calls,
      status: "missing",
      text: secondary
        ? `Google counted ${n1(g.calls.count)} of ${cr.calls} calls (${missing}% missing). Another ${n1(g.calls.recorded)} reached Google on a secondary action, which bidding ignores — make it primary.`
        : `Google counted ${n1(g.calls.count)} of ${cr.calls} calls (${missing}% missing) — calls aren't reaching Google.`,
    });
  } else if (g.calls.count >= cr.calls * RECON_RULES.overShare && g.calls.count - cr.calls >= RECON_RULES.overMinGap) {
    out.push({
      metric: "calls",
      google: g.calls.count,
      callrail: cr.calls,
      status: "over",
      text: `Google counted ${n1(g.calls.count)} calls but CallRail had ${cr.calls} — something is counted twice.`,
    });
  } else {
    out.push({
      metric: "calls",
      google: g.calls.count,
      callrail: cr.calls,
      status: "ok",
      text: cr.calls === 0 && g.calls.count === 0 ? "No calls on either side." : `${n1(g.calls.count)} vs ${cr.calls} — in line.`,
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

const SEVERITY: Record<CompareStatus, number> = { missing: 0, over: 1, not_imported: 2, info: 4, ok: 5, no_data: 6 };

// The account's worst finding, for sorting and the row badge.
export function worstStatus(rows: Comparison[]): CompareStatus {
  return rows.reduce<CompareStatus>((w, r) => (SEVERITY[r.status] < SEVERITY[w] ? r.status : w), "no_data");
}

export function severity(s: CompareStatus): number {
  return SEVERITY[s];
}
