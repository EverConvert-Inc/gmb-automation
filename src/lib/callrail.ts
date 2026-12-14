// Thin wrapper around CallRail's v3 REST API. One agency-wide API key is
// stored as CALLRAIL_API_KEY; per-client mapping lives in ppc_clients
// (`callrailCompanyId` + `signedCaseTag`).

import type { CallViewRow } from "./google-ads";

const BASE_URL = process.env.CALLRAIL_API_BASE ?? "https://api.callrail.com";

function authHeaders(): HeadersInit {
  const key = process.env.CALLRAIL_API_KEY;
  if (!key) throw new Error("CALLRAIL_API_KEY not set");
  return {
    Authorization: `Token token="${key}"`,
    "Content-Type": "application/json",
  };
}

type CallRailAccount = {
  id: string;
  name: string;
};

type CallRailCompany = {
  id: string;
  name: string;
  status: string;
};

type CallRailCall = {
  id: string;
  start_time: string;
  duration: number | null;
  tags: Array<{ id: number; name: string } | string> | null;
  // CallRail v3 doesn't surface a "tracker name" field directly. The closest
  // thing — and what operators actually mean by "the tracking number's
  // name" — is `source_name`, the label set on the tracking source when
  // the number was created. `formatted_tracking_source` carries the same
  // text with formatting; we read both as fallbacks.
  source_name?: string | null;
  formatted_tracking_source?: string | null;
  // Whether this is the caller's first-ever call — surfaced in CallRail's
  // own UI as the "First-Time Conversations" Call Log filter. Unverified
  // against a live response as of writing; if this field name turns out to
  // be wrong, CallRail's `fields` param 400s loudly (same as `tracker` did
  // during LSA development) rather than silently returning wrong data.
  first_call?: boolean | null;
  // The caller's own phone number (e.g. "+16787049350"), used only to
  // derive an area code for GMB ad-vs-organic matching against Google
  // Ads' call_view (see createGmbAdMatcher below). Same
  // fail-loud-if-wrong-field-name property as first_call above.
  customer_phone_number?: string | null;
  // "inbound" | "outbound". Outbound calls are the firm dialling out and can
  // never be an ad response, but they still land on a tracker whose name
  // matches the client's filters, so they were previously counted.
  direction?: string | null;
  // Stable id of the tracking number's configuration. Preferred join key to
  // the tracker's own `source` settings — unlike source_name it survives
  // renames and trailing whitespace. Confirmed live: joins 1:1 with
  // /trackers.json ids.
  tracker_id?: string | null;
  // CallRail's own attribution of the call. medium is "cpc" for a Google
  // Ads click (checked live Nov–Dec 2026: every source "Google Ads" call,
  // and only those, had medium cpc/CPC), "local" for LSA, "search" for
  // GMB, "direct", "organic", or empty ("Unknown Source"). campaign holds
  // the Google Ads campaign's name on some accounts and its id on others.
  medium?: string | null;
  campaign?: string | null;
};

// CallRail says the call came from a paid Google Ads click. Its docs name
// the value "PPC"; live accounts send "cpc" — both accepted, any case.
export function isPaidSearchCall(call: Pick<CallRailCall, "medium">): boolean {
  const m = (call.medium ?? "").trim().toLowerCase();
  return m === "cpc" || m === "ppc";
}

export type AdCampaignRef = { id: string; name: string; type: string | null };

// PMax when the call's campaign (name or id) is one of the account's
// Performance Max campaigns, otherwise PPC.
export function paidSearchChannel(campaign: string | null | undefined, adCampaigns: AdCampaignRef[]): "PPC" | "PMax" {
  const c = (campaign ?? "").trim().toLowerCase();
  if (!c) return "PPC";
  const hit = adCampaigns.find((a) => a.id === c || a.name.trim().toLowerCase() === c);
  return hit?.type === "PERFORMANCE_MAX" ? "PMax" : "PPC";
}

// A tracker's configured traffic source, keyed by tracker_id. Only the
// `source.type` is kept — that's what says what the number is FOR (a Google
// ad extension, a Business Profile listing, a Facebook ad), independent of
// whatever the operator named it.
export type TrackerSourceTypes = Map<string, string>;

// Tracker configs for a CallRail company. Non-fatal: a failure here returns
// an empty map, and every config-based exclusion below is skipped, leaving
// the previous name-only behaviour rather than dropping real calls.
export async function listTrackerSourceTypes(
  companyId: string,
  // strict: throw instead of returning an empty map (for callers that store
  // a verdict once, e.g. the signed-case alert, and must retry instead).
  opts: { strict?: boolean } = {},
): Promise<TrackerSourceTypes> {
  const map: TrackerSourceTypes = new Map();
  try {
    const accountId = await resolveAccountId();
    const url = new URL(`${BASE_URL}/v3/a/${accountId}/trackers.json`);
    url.searchParams.set("company_id", companyId);
    url.searchParams.set("per_page", "250");
    const res = await fetch(url.toString(), { headers: authHeaders() });
    if (!res.ok) throw new Error(`CallRail trackers fetch failed: ${res.status}`);
    const body = (await res.json()) as {
      trackers?: Array<{ id?: string; source?: { type?: string } | null }>;
    };
    for (const t of body.trackers ?? []) {
      if (t.id && t.source?.type) map.set(t.id, t.source.type);
    }
  } catch (e) {
    if (opts.strict) throw e;
    // Same fail-soft rationale as the call_view pull in ppc-sync.ts.
    return new Map();
  }
  return map;
}

// Tracker source types that are never Google Ads traffic, so a call on one
// must not count toward a PPC/LSA report no matter what the number is named.
// Confirmed against live config: "Yelp - Paid Ads" and the "FB Ads"/
// "PPC - Facebook Car Accident" numbers are configured this way, and were
// being counted as paid Google calls purely because of their names.
const NON_GOOGLE_SOURCE_TYPES = new Set([
  "facebook_all",
  "facebook_paid",
  "facebook_organic",
  "yelp_paid",
  "yelp_organic",
]);

export function isNonGoogleTracker(
  trackerId: string | null | undefined,
  types: TrackerSourceTypes | undefined,
): boolean {
  if (!trackerId || !types?.size) return false;
  const t = types.get(trackerId);
  return !!t && NON_GOOGLE_SOURCE_TYPES.has(t);
}

// CallRail's "account" is the agency. Most setups have one. We list and
// pick the first; if you ever have multiple, set CALLRAIL_ACCOUNT_ID to pin.
async function resolveAccountId(): Promise<string> {
  const pinned = process.env.CALLRAIL_ACCOUNT_ID;
  if (pinned) return pinned;
  const res = await fetch(`${BASE_URL}/v3/a.json`, { headers: authHeaders() });
  if (!res.ok) {
    throw new Error(`CallRail accounts fetch failed: ${res.status} ${await res.text()}`);
  }
  const body = (await res.json()) as { accounts?: CallRailAccount[] };
  const first = body.accounts?.[0];
  if (!first) throw new Error("No CallRail accounts visible with this API key");
  return first.id;
}

export async function listCompanies(): Promise<CallRailCompany[]> {
  const accountId = await resolveAccountId();
  const all: CallRailCompany[] = [];
  let page = 1;
  while (true) {
    const url = `${BASE_URL}/v3/a/${accountId}/companies.json?page=${page}&per_page=100`;
    const res = await fetch(url, { headers: authHeaders() });
    if (!res.ok) {
      throw new Error(`CallRail companies fetch failed: ${res.status}`);
    }
    const body = (await res.json()) as {
      companies?: CallRailCompany[];
      total_pages?: number;
    };
    for (const c of body.companies ?? []) all.push(c);
    if (!body.total_pages || page >= body.total_pages) break;
    page += 1;
  }
  return all;
}

// Looks up a single call by id to get its own date (start_time) —
// nothing in this app persists that anywhere locally (call_signed_events
// only stores signed_at, the redirect TARGET date), so a one-off
// reclassification backfill that needs to recompute a call's ORIGIN date
// has no other way to find it. Returns null on a 404 (call
// deleted/purged from CallRail) rather than throwing, since that's a
// legitimate terminal state for a one-off script to skip past, not a
// crash-worthy error.
export async function getCallStartDate(callId: string): Promise<string | null> {
  const accountId = await resolveAccountId();
  const url = new URL(`${BASE_URL}/v3/a/${accountId}/calls/${callId}.json`);
  url.searchParams.set("fields", "start_time");
  const res = await fetch(url.toString(), { headers: authHeaders() });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`CallRail call fetch failed for ${callId}: ${res.status} ${await res.text()}`);
  }
  const call = (await res.json()) as CallRailCall;
  return call.start_time.slice(0, 10);
}

export type CallrailTagCategoryConfig = {
  label: string;
  callrailTagName: string;
  rollup: "real" | "junk";
};

// Per-call, not per-label — at most one of these increments per call,
// unlike tagCategoryBreakdown which increments once per matching label.
// A call with tags mapping to more than one rollup resolves by priority:
// Junk > Real > Unclassified (a junk/spam flag disqualifies a call from
// counting as Real regardless of what else is tagged on it).
//
// `real` and `junk` are scoped to DIFFERENT populations, on purpose: `junk`
// (like tagCategoryBreakdown and firstTimeCalls) only counts first-time
// calls, so it can never exceed firstTimeCalls — same invariant as always.
// `real` is NOT scoped to first-time calls — a Signed tag can land on a
// repeat call (the customer called more than once before converting), and
// missing that lead matters more than keeping `real`'s population aligned
// with firstTimeCalls/junk's. The Junk > Real priority still applies
// regardless of first-time status: a repeat call tagged both Signed and
// Junk counts toward neither (junk wins the priority, but isn't itself
// counted since it's not first-time). See the isFirstTime handling below.
//
// `unclassified` can't actually occur here: the `categories` this
// function matches against always comes from the client's *current*
// tag-category config, and every current row has a real/junk rollup by
// construction — there's no "matched label with unknown rollup" at sync
// time. `unclassified` only exists at report time, as a mismatch between
// a label stored in historical data and a category since renamed/removed
// from current config (see queries-call-quality.ts). Kept here for shape
// consistency; it will always be 0.
export type CallrailRollupCounts = {
  real: number;
  junk: number;
  unclassified: number;
};

// The tag the intake team puts on every real case conversation ("Opportunity,
// MVA, No Case", "Opportunity, MVA, Signed" — seen across clients, Dec 2026).
// First-time calls carrying it are the lead count: raw first-time calls are
// mostly hang-ups, wrong numbers and out-of-practice calls.
export const OPPORTUNITY_TAG = "opportunity";

export type CallrailChannelBucket = {
  totalCalls: number;
  firstTimeCalls: number;
  // First-time calls tagged Opportunity (OPPORTUNITY_TAG). Always set by the
  // current sync (0 included); absent on rows synced before it existed —
  // readers treat a row without it as "not counted", never as zero.
  opportunities?: number;
  tagCategoryBreakdown: Record<string, number>;
  rollupCounts: CallrailRollupCounts;
  // PMax-only reconciliation against Google Ads' call_view — how many
  // call_view rows fall on this date, and how many of those found a real
  // CallRail counterpart (see createGmbAdMatcher's unconsumedRows()).
  // Undefined for GMB/PPC/LSA buckets; a PMax bucket can carry these even
  // with totalCalls: 0 (a call_view row existed that day but no CallRail
  // call matched it at all — worth surfacing, not just silently dropping).
  // Deliberately NOT scoped by first_call, matching how PMax matching
  // itself is unscoped by first_call — see CallrailDailyTotals above.
  callViewRowsTotal?: number;
  callViewRowsMatched?: number;
  callViewRowsUnmatched?: number;
};

export type CallrailDailyTotals = {
  date: string; // YYYY-MM-DD
  totalCalls: number;
  // Derived AFTER the per-call loop below, from rollupCounts/channelBreakdown
  // — sum of real across every channel except "GMB" (organic, no ad spend),
  // or the flat rollupCounts.real when channel splitting isn't active that
  // day. PMax counts toward this: its spend was never isolated from PPC's
  // own cost figure, so excluding it here would understate signed cases
  // against a cost figure that still includes it — see ppc-sync.ts. GMB is
  // excluded because it's genuinely a different (unpaid) channel. No longer
  // based on a separate signedCaseTag match — that field (still stored on
  // ppc_clients/lsa_clients, still editable) no longer feeds this at all.
  signedCases: number;
  firstTimeCalls: number;
  // Flat, blended across all calls that day — keyed by tagCategories[].label.
  // What LSA (no channel split) stores as-is.
  tagCategoryBreakdown: Record<string, number>;
  // Flat counterpart to tagCategoryBreakdown — see CallrailRollupCounts.
  rollupCounts: CallrailRollupCounts;
  // Populated only when gmbNameFilters is passed (PPC callers). Keyed by
  // "PPC" | "GMB" | "PMax". Null when gmbNameFilters is omitted (LSA
  // callers) — there's no channel ambiguity to split there.
  //
  // GMB and PMax share the same tracker names (e.g. "GMB - Raleigh") —
  // Google Ads' Performance Max campaigns can show sponsored pins/
  // placements on Google Maps via location assets tied to the same
  // Business Profile, so tracker-name matching alone can't tell paid PMax
  // traffic apart from organic GMB traffic. Any call already in scope for
  // this client — GMB-tracker OR the caller's own PPC/LSA-tracker — is
  // reclassified when it cross-references to a Google Ads call_view row
  // (see createGmbAdMatcher below), regardless of which bucket its
  // tracker name would otherwise put it in — into "PMax" specifically
  // when the matched row's campaign is PERFORMANCE_MAX, or "PPC" for any
  // other ad-driven campaign type (SEARCH, etc.) that call_view also
  // surfaces. Confirmed real (via pmax-campaign-type-audit) that non-PMax
  // campaigns DO show up in call_view for at least one real account —
  // tracker naming is a human-configured label and can be wrong;
  // call_view cross-reference is the authoritative signal, and campaign
  // type is what actually decides PMax vs PPC once cross-referenced.
  // GMB's totals reflect non-ad-driven traffic only, once a call has been
  // pulled out into PMax or PPC; a call is never counted in more than one
  // channel.
  channelBreakdown: Record<string, CallrailChannelBucket> | null;
  // Additive, LSA-only consumption (see lsa-sync.ts's true-sign-date
  // correction) — PPC's ppc-sync.ts never reads this field, and every
  // other field above is computed identically regardless of whether a
  // caller reads it. One entry per call landing on this date that resolves
  // rollup="real" under this client's own tag-category config (the same
  // resolveCallRollup logic that already produced rollupCounts above) — NOT
  // filtered by whether call_signed_events has a row for it; that lookup
  // happens downstream, in lsa-sync.ts, so a call call_signed_events has
  // never heard of is entirely unaffected there (falls back to counting
  // toward this date, exactly as today). Every entry here IS a real call by
  // construction (only pushed when resolveCallRollup says "real") — there's
  // no separate "signed but not real" case anymore, so there's nothing to
  // store beyond which channel it landed in and which label(s) it matched.
  signedRealCandidates: CallrailSignedCandidate[];
};

export type CallrailSignedCandidate = {
  callId: string;
  // The call's own date (call.start_time.slice(0, 10)) — what it counts
  // toward absent any signed_at-based correction.
  date: string;
  // Which channelBreakdown bucket this call's real contribution (if any)
  // landed in — null when channel splitting isn't active for this
  // client/call. Preserved so a downstream correction redirects the call
  // into the SAME channel on its new date, not a different one. A
  // correction adjusts rollupCounts for every channel including "GMB"
  // (Call Quality's GMB channel needs it), but must skip adjusting
  // signedCases specifically when channel === "GMB" — see the
  // signedCases field comment above.
  channel: "GMB" | "PPC" | "LSA" | "PMax" | null;
  // Which lsa_callrail_tag_categories label(s) this call actually
  // incremented in tagCategoryBreakdown (whichever labels its tags really
  // matched — never hardcoded to "Signed", since any real-rollup category
  // can be redirected the same way). Empty when the call never
  // contributed to tagCategoryBreakdown at all: that field is
  // first-time-calls-only, so a repeat caller's call yields [] here even
  // though it's still a real candidate.
  tagCategoryLabels: string[];
};

// --- GMB ad-vs-organic matching (call_view cross-reference) ---
//
// Tolerances are starting values validated against exactly one confirmed
// real match (exact-second timestamp, exact-second duration, exact area
// code) — a small tolerance rather than 0 accounts for the clock/rounding
// drift risk flagged when this was scoped, but hasn't been stress-tested
// against a larger sample yet. Widen/narrow here if production matching
// turns out too strict or too loose. Exported so a diagnostic route can
// report them alongside real match deltas, rather than the audit
// silently assuming different numbers than production actually uses.
export const AD_MATCH_TIME_TOLERANCE_SECONDS = 5;
export const AD_MATCH_DURATION_TOLERANCE_SECONDS = 3;

// call_view rows can genuinely have a blank caller_area_code (confirmed
// live — Google's own call-conversion UI shows "--" for these rows too).
// Requiring an area-code match as a hard gate makes any such row
// permanently unmatchable regardless of how well timestamp/duration
// align. When call_view's row HAS an area code, it's still required to
// match (unchanged, extra confidence). When it's blank, the area-code
// check is skipped entirely and these tighter tolerances apply instead,
// to compensate for losing that confirming signal.
export const AD_MATCH_TIME_TOLERANCE_SECONDS_NO_AREA_CODE = 2;
export const AD_MATCH_DURATION_TOLERANCE_SECONDS_NO_AREA_CODE = 3;

// CallRail's customer_phone_number is expected as E.164-ish
// ("+16787049350") but we strip all non-digits and accept 10 or
// 11-digit (leading "1") US numbers defensively. Anything else (missing,
// malformed, non-US) yields "" and never matches — falls back to
// organic, the safe direction.
export function parseAreaCode(phone: string | null | undefined): string {
  if (!phone) return "";
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) return digits.slice(1, 4);
  if (digits.length === 10) return digits.slice(0, 3);
  return "";
}

// Extracts the "HH:mm:ss" local-time-of-day component from CallRail's
// start_time. NOTE: this assumes CallRail's start_time represents the
// same local wall-clock time as Google Ads' call_view.start_call_date_time
// (both in the business's account time zone) — confirmed for one real
// call via CallRail's UI call log, but not independently re-verified
// against this exact raw API field's format/offset. Worth a spot-check
// once this is live; a systematic offset here would silently bias every
// match attempt in the same direction rather than fail loudly.
export function extractLocalTimeOfDay(startTime: string): string | null {
  const m = startTime.match(/T(\d{2}:\d{2}:\d{2})/);
  return m ? m[1] : null;
}

export function timeOfDaySeconds(hhmmss: string): number | null {
  const m = hhmmss.match(/^(\d{2}):(\d{2}):(\d{2})$/);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

export type GmbAdMatchResult = {
  matched: boolean;
  // "" when the caller's phone number was missing/unparseable — matching
  // was never attempted in that case.
  areaCode: string;
  // The closest same-date call_view row considered — same area code (when
  // call_view's row has one) or any area code (when call_view's row is
  // blank) — regardless of whether it actually passed tolerance or was
  // already consumed by an earlier call that day. For diagnosing whether
  // near-tolerance-edge matches (or near-misses) are inflating/deflating
  // the PMax count. Previously, a blank-area-code call_view row was
  // excluded before ever being considered a candidate at all — now it
  // shows up here like any other, so an audit can see this failure mode
  // instead of it being silently invisible. undefined only when no
  // call_view row shared the same date (and, when applicable, area code)
  // at all.
  bestCandidate?: {
    timeDeltaSeconds: number;
    durationDeltaSeconds: number;
    withinTolerance: boolean;
    alreadyConsumed: boolean;
    // Whether this candidate's call_view row had a real area code (5s/3s
    // tolerance applied) or was blank (tighter 2s/1s tolerance applied).
    callViewAreaCodeAvailable: boolean;
    campaignId: string;
    campaignName: string;
    // e.g. "PERFORMANCE_MAX", "SEARCH" — decides PMax vs PPC on a match,
    // see the channel-classification block in pullCallsForCompany below.
    campaignAdvertisingChannelType: string;
    matchedStartCallDateTime: string;
    matchedCallDurationSeconds: number;
  };
};

// Each call_view row can be consumed by at most one CallRail call — matters
// for both production (a call_view row backs exactly one PMax
// reclassification) and diagnostics (bestCandidate.alreadyConsumed
// explains why a later, otherwise-similar call fell through to GMB).
export function createGmbAdMatcher(callViewRows: CallViewRow[]) {
  const pool = callViewRows.map((row) => ({ row, consumed: false }));

  function match(
    callDate: string,
    callStartTime: string,
    callDurationSeconds: number | null,
    callerPhone: string | null | undefined,
  ): GmbAdMatchResult {
    const areaCode = parseAreaCode(callerPhone);
    if (!areaCode || callDurationSeconds === null) {
      return { matched: false, areaCode };
    }
    const localTime = extractLocalTimeOfDay(callStartTime);
    const callSeconds = localTime ? timeOfDaySeconds(localTime) : null;
    if (callSeconds === null) {
      return { matched: false, areaCode };
    }

    type Candidate = {
      entry: (typeof pool)[number];
      timeDelta: number;
      durationDelta: number;
      areaCodeAvailable: boolean;
      withinTolerance: boolean;
    };
    // Two separate "best" trackers over the same pass: `validBest` mirrors
    // the original production selection (nearest-by-time among ONLY
    // unconsumed, in-tolerance candidates — this alone decides `matched`),
    // now also accepting a blank-area-code call_view row under the
    // tighter no-area-code tolerances; `closestOverall` tracks the
    // nearest-by-time candidate regardless of consumed/tolerance status,
    // purely so an unmatched call can still report why (a near-miss
    // delta, or "the only candidate was already claimed") instead of just
    // "no match, no explanation".
    let validBest: Candidate | null = null;
    let closestOverall: Candidate | null = null;
    for (const entry of pool) {
      const areaCodeAvailable = entry.row.callerAreaCode !== "";
      // Area code is only a gate when call_view's row actually has one —
      // a blank row is still a candidate, just held to tighter tolerances
      // below instead of being excluded outright.
      if (areaCodeAvailable && entry.row.callerAreaCode !== areaCode) continue;
      const [rowDate, rowTime] = entry.row.startCallDateTime.split(" ");
      if (rowDate !== callDate || !rowTime) continue;
      const rowSeconds = timeOfDaySeconds(rowTime);
      if (rowSeconds === null) continue;
      const timeDelta = Math.abs(rowSeconds - callSeconds);
      const durationDelta = Math.abs(
        entry.row.callDurationSeconds - callDurationSeconds,
      );
      const timeTolerance = areaCodeAvailable
        ? AD_MATCH_TIME_TOLERANCE_SECONDS
        : AD_MATCH_TIME_TOLERANCE_SECONDS_NO_AREA_CODE;
      const durationTolerance = areaCodeAvailable
        ? AD_MATCH_DURATION_TOLERANCE_SECONDS
        : AD_MATCH_DURATION_TOLERANCE_SECONDS_NO_AREA_CODE;
      const withinTolerance =
        timeDelta <= timeTolerance && durationDelta <= durationTolerance;
      const candidate: Candidate = {
        entry,
        timeDelta,
        durationDelta,
        areaCodeAvailable,
        withinTolerance,
      };

      if (!closestOverall || timeDelta < closestOverall.timeDelta) {
        closestOverall = candidate;
      }
      if (entry.consumed || !withinTolerance) continue;
      if (!validBest || timeDelta < validBest.timeDelta) validBest = candidate;
    }

    const best = validBest ?? closestOverall;
    if (!best) return { matched: false, areaCode };
    const bestCandidate = {
      timeDeltaSeconds: best.timeDelta,
      durationDeltaSeconds: best.durationDelta,
      withinTolerance: best.withinTolerance,
      alreadyConsumed: best.entry.consumed,
      callViewAreaCodeAvailable: best.areaCodeAvailable,
      campaignId: best.entry.row.campaignId,
      campaignName: best.entry.row.campaignName,
      campaignAdvertisingChannelType: best.entry.row.campaignAdvertisingChannelType,
      matchedStartCallDateTime: best.entry.row.startCallDateTime,
      matchedCallDurationSeconds: best.entry.row.callDurationSeconds,
    };
    if (validBest) {
      validBest.entry.consumed = true;
      return { matched: true, areaCode, bestCandidate };
    }
    return { matched: false, areaCode, bestCandidate };
  }

  // Every call_view row still unclaimed once all calls have been run
  // through match() — the production counterpart to what
  // pmax-match-audit's unconsumedCallViewRowsInRange computes standalone.
  // Only meaningful to call after the full call set has been processed.
  function unconsumedRows(): CallViewRow[] {
    return pool.filter((entry) => !entry.consumed).map((entry) => entry.row);
  }

  return { match, unconsumedRows };
}

// Exported (in addition to being used internally below) so the Call
// Modified webhook receiver (callrail-webhook.ts) can apply the identical
// tracker-name-filter and Junk>Real priority rules to a webhook payload's
// tags/source_name, rather than duplicating this logic.
// Whole-word/phrase match, not substring: a plain substring match let the
// filter word "ads" match inside "Findlaw Leads"/"Chat Leads", counting
// non-Google trackers as PPC. A filter must sit between non-alphanumeric
// characters (or the string edges); both inputs are expected lowercased.
export function matchesAnyFilter(trackerName: string, filters: string[]): boolean {
  return filters.some((f) => {
    if (!f) return false;
    const escaped = f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(trackerName);
  });
}

// Junk > Real > Unclassified: a junk/spam tag disqualifies a call (or
// message conversation — see pullTextMessagesForCompany) from counting as
// Real regardless of what else is tagged on it. Returns null (contributes
// to no rollup) when nothing matched a configured category at all — same
// as today's behavior for uncategorized tags. Shared (module-scope, not a
// closure) since both pullCallsForCompany and pullTextMessagesForCompany
// need the identical priority resolution.
export function resolveCallRollup(
  matched: Array<{ rollup: "real" | "junk" }>,
): "real" | "junk" | null {
  if (matched.some((c) => c.rollup === "junk")) return "junk";
  if (matched.some((c) => c.rollup === "real")) return "real";
  return null;
}

// Walks every call in the window and groups by (day in UTC).
//
// tagCategories buckets each call's tags[] against the client's configured
// categories (real/junk/unclassified — see resolveCallRollup) — a call can
// land in multiple categories if it carries multiple matching tags, but
// only ever counts toward one rollup bucket.
//
// signedCases is derived AFTER this per-call loop (see the bottom of this
// function) from the same real-rollup classification — sum of `real` across
// every channel except "GMB", or the flat rollupCounts.real when channel
// splitting isn't active. It is NOT a separate tag match anymore (see the
// signedCases field comment on CallrailDailyTotals) — nameFilters below is
// still what gates whether a call counts toward tagCategories/real/junk at
// all (isRelevantForReport), it just no longer ALSO gates a second,
// independent signedCaseTag match the way it used to.
//
// gmbNameFilters, when passed, additionally classifies each call by tracker/
// source name into "GMB" (name contains one of these substrings) or "PPC"
// (everything else) and populates channelBreakdown. Omit it (LSA callers)
// to skip channel classification entirely — lsa_leads_daily has no channel
// ambiguity to represent.
//
// We page through all results — CallRail caps per_page at 250. CallRail v3
// doesn't expose a `/companies/{id}/calls.json` endpoint; we use the
// account-scoped `/calls.json` and filter by company_id.
export async function pullCallsForCompany(
  companyId: string,
  fromDate: string,
  toDate: string,
  nameFilters: string[],
  tagCategories: CallrailTagCategoryConfig[] = [],
  gmbNameFilters?: string[],
  // The non-GMB channel bucket's label. Defaults to "PPC" (the original,
  // only caller); LSA passes "LSA" so its own calls land under that label
  // instead of being mislabeled "PPC" when it also does GMB splitting.
  ownChannel: "PPC" | "LSA" = "PPC",
  // Pre-fetched Google Ads call_view rows (see google-ads.ts's
  // pullCallViewRows) for this client's googleAdsCustomerId, used to
  // reclassify GMB-tracker calls into PMax when ad-driven (see the
  // channelBreakdown comment on CallrailDailyTotals). Omitted entirely for
  // LSA (v1 scope is PPC-only) and for any PPC client without a
  // googleAdsCustomerId configured — every GMB-tracker call then just
  // stays "GMB" (organic), which is the safe direction to fail in (never
  // overclaims ad attribution).
  callViewRows?: CallViewRow[],
  // The account's Google Ads campaigns: tells PMax from PPC for a call
  // CallRail marks cpc (see paidSearchChannel).
  adCampaigns: AdCampaignRef[] = [],
): Promise<CallrailDailyTotals[]> {
  const accountId = await resolveAccountId();
  const calls: CallRailCall[] = [];
  let page = 1;
  while (true) {
    const url = new URL(`${BASE_URL}/v3/a/${accountId}/calls.json`);
    url.searchParams.set("company_id", companyId);
    url.searchParams.set("page", String(page));
    url.searchParams.set("per_page", "250");
    url.searchParams.set("start_date", fromDate);
    url.searchParams.set("end_date", toDate);
    // CallRail v3 accepts only the documented field names — `tracker` and
    // `tracking_phone_number_name` are 400-rejected. `source_name` is the
    // tracking source label (what users typically call "the tracking
    // number's name"); `formatted_tracking_source` is the same data
    // formatted, kept as a fallback.
    url.searchParams.set(
      "fields",
      "tags,duration,source_name,formatted_tracking_source,first_call,customer_phone_number,direction,tracker_id,medium,campaign",
    );
    const res = await fetch(url.toString(), { headers: authHeaders() });
    if (!res.ok) {
      throw new Error(
        `CallRail calls fetch failed: ${res.status} ${await res.text()}`,
      );
    }
    const body = (await res.json()) as {
      calls?: CallRailCall[];
      total_pages?: number;
    };
    for (const c of body.calls ?? []) calls.push(c);
    if (!body.total_pages || page >= body.total_pages) break;
    page += 1;
  }

  const filtersLower = nameFilters
    .map((f) => f.trim().toLowerCase())
    .filter(Boolean);
  const gmbFiltersLower = gmbNameFilters
    ?.map((f) => f.trim().toLowerCase())
    .filter(Boolean);
  const categories = tagCategories.map((c) => ({
    label: c.label,
    tag: c.callrailTagName.trim().toLowerCase(),
    rollup: c.rollup,
  }));

  function newRollupCounts(): CallrailRollupCounts {
    return { real: 0, junk: 0, unclassified: 0 };
  }

  function newChannelBucket(): CallrailChannelBucket {
    return {
      totalCalls: 0,
      firstTimeCalls: 0,
      opportunities: 0,
      tagCategoryBreakdown: {},
      rollupCounts: newRollupCounts(),
    };
  }

  const gmbMatcher = createGmbAdMatcher(callViewRows ?? []);
  const trackerTypes = await listTrackerSourceTypes(companyId);

  const byDate = new Map<string, CallrailDailyTotals>();
  for (const call of calls) {
    // Outbound calls are the firm dialling out — never an ad response, and
    // one was confirmed matching a Google call_view row purely on timing.
    if (call.direction === "outbound") continue;
    // Facebook/Yelp-configured numbers are not Google Ads traffic. Keyed on
    // tracker_id, so renaming the number can't silently re-include it.
    if (isNonGoogleTracker(call.tracker_id, trackerTypes)) continue;
    const date = call.start_time.slice(0, 10);
    const bucket = byDate.get(date) ?? {
      date,
      totalCalls: 0,
      signedCases: 0,
      firstTimeCalls: 0,
      tagCategoryBreakdown: {},
      rollupCounts: newRollupCounts(),
      channelBreakdown: gmbFiltersLower ? {} : null,
      signedRealCandidates: [],
    };
    bucket.totalCalls += 1;

    const trackerName = (
      call.source_name ??
      call.formatted_tracking_source ??
      ""
    ).toLowerCase();
    const tagNames = (call.tags ?? []).map((t) =>
      typeof t === "string" ? t : t.name,
    );
    const tagNamesLower = tagNames.map((t) => t.toLowerCase());

    const matchedCategories = categories.filter((c) =>
      tagNamesLower.includes(c.tag),
    );
    const matchedCategoryLabels = matchedCategories.map((c) => c.label);
    const isFirstTime = call.first_call === true;

    // Ads Conversion Tracker x CallRail metrics (tag category rollup,
    // first-time calls, channel split) — pullCallsForCompany queries by
    // company_id only, so `calls` includes every call under the whole
    // CallRail company, not just calls on this client's tracked numbers.
    // Unlike signedCases above, these metrics are gated on the call
    // actually matching a configured tracker-name filter, and an EMPTY
    // filter list means "exclude everything" here (not "no
    // restriction") — a client with no filters configured yet gets an
    // honestly-empty report instead of silently absorbing every call in
    // the CallRail company.
    const isRelevantForReport = matchesAnyFilter(trackerName, filtersLower);
    // Captured (not just scoped inside the block below) so the candidate
    // record near the end of this loop can read it — gating stays
    // IDENTICAL to before (only computed/applied when isRelevantForReport),
    // this is purely visibility, not a behavior change.
    let flatRollup: "real" | "junk" | null = null;
    if (isRelevantForReport) {
      flatRollup = resolveCallRollup(matchedCategories);
      if (isFirstTime) bucket.firstTimeCalls += 1;
      // tagCategoryBreakdown stays scoped to first-time calls only, same
      // population as firstTimeCalls itself. A repeat caller's tagged call
      // still counts toward totalCalls/signedCases above, just not toward
      // this per-label breakdown.
      if (isFirstTime) {
        for (const label of matchedCategoryLabels) {
          bucket.tagCategoryBreakdown[label] =
            (bucket.tagCategoryBreakdown[label] ?? 0) + 1;
        }
      }
      // Real/Junk are scoped DIFFERENTLY on purpose — see the
      // CallrailRollupCounts comment above. Real counts regardless of
      // first-time status (a Signed tag can land on a repeat call); Junk
      // stays first-time-only, so it can never exceed firstTimeCalls.
      if (flatRollup === "real") {
        bucket.rollupCounts.real += 1;
      } else if (flatRollup === "junk" && isFirstTime) {
        bucket.rollupCounts.junk += 1;
      }
    }

    // Channel classification — only when the caller asked for it (PPC
    // always does; LSA does only when it owns GMB for this company — see
    // lsa-sync.ts). Same "must actually match a filter" gate as above: GMB
    // filters win first, then the caller's own-channel filters checked
    // above; a call matching neither is out of scope entirely, not
    // silently counted under the caller's own channel.
    //
    // Any call already in scope here (GMB-tracker OR the caller's own
    // PPC/LSA-tracker) is checked against Google Ads' call_view before
    // falling back to its tracker-name-based bucket — tracker naming
    // can't reliably distinguish ad-driven traffic from organic/direct
    // traffic on its own (see CallrailDailyTotals' channelBreakdown
    // comment for the confirmed real case: a call on a "PPC"-named
    // tracker that was actually ad-driven PMax traffic). A match's
    // resulting channel depends on the matched call_view row's campaign
    // type (see pmax-campaign-type-audit — confirmed real accounts have
    // non-PMax campaigns producing call_view rows too, not just PMax):
    // PERFORMANCE_MAX becomes "PMax"; any other ad-driven type (SEARCH,
    // etc.) becomes "PPC", regardless of tracker name or original
    // channel. A non-match falls back to today's tracker-name
    // classification unchanged. Unscoped by first_call — ad-attribution
    // is a traffic-source property of the call itself, not a
    // call-quality classification, so a repeat caller's ad-driven call
    // is still reclassified the same way a first-time one would be.
    // Hoisted to function scope (not just the channelBreakdown block below)
    // so the candidate record has access to it regardless of whether
    // channel splitting is active for this call — stays null when it
    // isn't, which is exactly the "no channel nesting" signal the
    // downstream signed-date correction needs.
    let channel: "GMB" | "PPC" | "LSA" | "PMax" | null = null;
    // Same visibility-only capture as flatRollup above — the channel
    // block below computes this UNCONDITIONALLY (independent of
    // isRelevantForReport, deliberately — see the comment inside), which
    // must stay exactly as it was; only exposing it for the candidate
    // record is new.
    let channelRollup: "real" | "junk" | null = null;
    if (bucket.channelBreakdown) {
      const isGmbTracker =
        !!gmbFiltersLower?.length && matchesAnyFilter(trackerName, gmbFiltersLower);
      if (isGmbTracker || isRelevantForReport) {
        const matchResult = gmbMatcher.match(
          date,
          call.start_time,
          call.duration,
          call.customer_phone_number,
        );
        if (matchResult.matched) {
          channel =
            matchResult.bestCandidate?.campaignAdvertisingChannelType ===
            "PERFORMANCE_MAX"
              ? "PMax"
              : "PPC";
        } else if (ownChannel === "PPC" && isPaidSearchCall(call)) {
          // CallRail itself says Google Ads (medium cpc) — an ad call
          // whatever the tracker is named: "PPC - GBP - Raleigh" carries
          // both words and was read as GMB, dropping Schuerger's signed
          // Dec 10, 2026 PMax call from /ppc. LSA is "local", never cpc.
          // PPC sync only: the LSA sync's buckets must never hold ad calls.
          channel = paidSearchChannel(call.campaign, adCampaigns);
        } else if (isGmbTracker) {
          channel = "GMB";
        } else {
          channel = ownChannel;
        }
      } else {
        channel = null;
      }
      if (channel) {
        const channelBucket =
          bucket.channelBreakdown[channel] ?? newChannelBucket();
        channelBucket.totalCalls += 1;
        if (isFirstTime) channelBucket.firstTimeCalls += 1;
        if (isFirstTime && tagNamesLower.includes(OPPORTUNITY_TAG)) {
          channelBucket.opportunities = (channelBucket.opportunities ?? 0) + 1;
        }
        // tagCategoryBreakdown: same first-time-only scoping as the flat
        // block above.
        if (isFirstTime) {
          for (const label of matchedCategoryLabels) {
            channelBucket.tagCategoryBreakdown[label] =
              (channelBucket.tagCategoryBreakdown[label] ?? 0) + 1;
          }
        }
        // Real/Junk: same differently-scoped treatment as the flat block
        // above (see the CallrailRollupCounts comment). Deliberately its
        // OWN resolveCallRollup call, unconditional on isRelevantForReport
        // — a GMB-tracker call that doesn't match this client's own
        // filters (isRelevantForReport false) can still land in the GMB
        // channel bucket via isGmbTracker above, and its rollup here must
        // still be evaluated independently of that flag, exactly as
        // before this comment was added.
        channelRollup = resolveCallRollup(matchedCategories);
        if (channelRollup === "real") {
          channelBucket.rollupCounts.real += 1;
        } else if (channelRollup === "junk" && isFirstTime) {
          channelBucket.rollupCounts.junk += 1;
        }
        bucket.channelBreakdown[channel] = channelBucket;
      }
    }

    // Candidate record for the LSA true-sign-date correction (see
    // lsa-sync.ts) — mirrors whichever computation is actually
    // AUTHORITATIVE for this client's configuration: when channel
    // splitting is active, lsa-sync.ts stores the NESTED (per-channel)
    // rollupBreakdown whenever channelBreakdown has any entries that day,
    // making the flat bucket.rollupCounts effectively unused for such a
    // client — so the channel block's own classification (channel,
    // channelRollup) is what must be recorded here, not the flat one.
    // Without channel splitting, the flat computation is the only one
    // that ran at all. Only recorded when the call resolves real — a call
    // that doesn't is nothing for lsa-sync.ts to correct.
    const isRollupRealForCandidate = bucket.channelBreakdown
      ? channel !== null && channelRollup === "real"
      : flatRollup === "real";
    // Same "which computation is authoritative" gate as isRollupRealForCandidate
    // above, plus the first-time-calls-only scoping tagCategoryBreakdown
    // itself uses (see the flat and channel blocks above) — this must match
    // EXACTLY which label(s) actually got incremented for this call, or the
    // correction below would remove/add labels that were never counted.
    const tagCategoryLabelsCounted =
      isFirstTime && (bucket.channelBreakdown ? channel !== null : isRelevantForReport)
        ? matchedCategoryLabels
        : [];
    if (isRollupRealForCandidate) {
      bucket.signedRealCandidates.push({
        callId: call.id,
        date,
        channel: bucket.channelBreakdown ? channel : null,
        tagCategoryLabels: tagCategoryLabelsCounted,
      });
    }

    byDate.set(date, bucket);
  }

  // PMax call_view reconciliation — how many call_view rows in
  // [fromDate, toDate] found a real CallRail counterpart, computed only
  // now that every call has been run through gmbMatcher.match() (so
  // unconsumedRows() reflects the final state, not a partial one). Same
  // gate as PMax reclassification itself: channel splitting must be
  // active and callViewRows must have been provided. callViewRows itself
  // isn't date-bounded (pullCallViewRows pulls the most recent rows
  // unbounded by date), so it's filtered to the requested window here,
  // mirroring pmax-match-audit's in-range filter.
  if (gmbFiltersLower?.length && callViewRows?.length) {
    const unconsumed = new Set(gmbMatcher.unconsumedRows());
    const inRangeByDate = new Map<string, CallViewRow[]>();
    for (const row of callViewRows) {
      const rowDate = row.startCallDateTime.split(" ")[0];
      if (rowDate < fromDate || rowDate > toDate) continue;
      const rows = inRangeByDate.get(rowDate) ?? [];
      rows.push(row);
      inRangeByDate.set(rowDate, rows);
    }
    for (const [rowDate, rows] of inRangeByDate) {
      // A date with an unmatched call_view row but zero CallRail calls at
      // all that day has no byDate entry yet — worth surfacing rather
      // than silently dropping, so one is created here if needed.
      const bucket = byDate.get(rowDate) ?? {
        date: rowDate,
        totalCalls: 0,
        signedCases: 0,
        firstTimeCalls: 0,
        tagCategoryBreakdown: {},
        rollupCounts: newRollupCounts(),
        channelBreakdown: {},
        signedRealCandidates: [],
      };
      const channelBucket = bucket.channelBreakdown?.PMax ?? newChannelBucket();
      const unmatchedCount = rows.filter((r) => unconsumed.has(r)).length;
      channelBucket.callViewRowsTotal = rows.length;
      channelBucket.callViewRowsUnmatched = unmatchedCount;
      channelBucket.callViewRowsMatched = rows.length - unmatchedCount;
      if (bucket.channelBreakdown) bucket.channelBreakdown.PMax = channelBucket;
      byDate.set(rowDate, bucket);
    }
  }

  // signedCases derivation — see the field's comment on CallrailDailyTotals.
  // Runs once per bucket, after every call (and the PMax call_view
  // reconciliation above, which never touches real/junk) has been folded
  // in, so it reflects the FINAL rollupCounts/channelBreakdown rather than
  // an in-progress one. Sums real across every channel except "GMB" when
  // channel splitting is active (PPC: PPC+PMax combined, matching how
  // PMax's spend was never split out of PPC's own cost either; LSA with
  // its own GMB split: LSA only) — falls back to the flat rollupCounts.real
  // when channel splitting isn't active for this bucket at all (LSA's
  // common case).
  for (const bucket of byDate.values()) {
    if (bucket.channelBreakdown) {
      let total = 0;
      for (const [channel, cb] of Object.entries(bucket.channelBreakdown)) {
        if (channel === "GMB") continue;
        total += cb.rollupCounts.real;
      }
      bucket.signedCases = total;
    } else {
      bucket.signedCases = bucket.rollupCounts.real;
    }
  }

  return Array.from(byDate.values()).sort((a, b) =>
    a.date.localeCompare(b.date),
  );
}

// Count of CallRail form submissions for a company in [fromDate, toDate],
// for the Ads reconciliation report (Ads "Form submission" conversions vs
// CallRail-tracked form fills). CallRail Form Tracking captures the site's
// form submissions (Elementor etc.) — this app has no other form source.
//
// We read `total_records` off a single-record page (per_page=1), so the whole
// count costs ONE request instead of paging — the same trick the leads
// module's countRecords uses. Dates are account-local (Eastern); callers pass
// Eastern dates from date-utils, never toISOString().slice(0, 10) (see
// pullCallsForCompany). Returns the company-wide count: in the normal PPC
// case a CallRail company maps 1:1 to a client, which is what the Ads
// "Form submission" conversion is measured against.
export async function pullFormSubmissionCount(
  companyId: string,
  fromDate: string,
  toDate: string,
): Promise<number> {
  const accountId = await resolveAccountId();
  const url = new URL(`${BASE_URL}/v3/a/${accountId}/form_submissions.json`);
  url.searchParams.set("company_id", companyId);
  url.searchParams.set("page", "1");
  url.searchParams.set("per_page", "1");
  url.searchParams.set("start_date", fromDate);
  url.searchParams.set("end_date", toDate);
  url.searchParams.set("fields", "id");
  const res = await fetch(url.toString(), { headers: authHeaders() });
  if (!res.ok) {
    throw new Error(
      `CallRail form_submissions fetch failed: ${res.status} ${await res.text()}`,
    );
  }
  const body = (await res.json()) as { total_records?: number };
  return typeof body.total_records === "number" ? body.total_records : 0;
}

export type CampaignCall = {
  id: string; // CallRail call / form submission id
  campaign: string | null; // the Google Ads campaign CallRail credited the call to
  source: string; // tracking source name ("PPC - Landing Page", "GMB - Atlanta", "LSA …")
  firstCall: boolean;
  tags: string[];
  startTime: string; // ISO timestamp
  phone: string | null; // the caller's number (the callee's, for outbound)
  duration?: number | null; // seconds; calls only (for call_view matching)
  outbound?: boolean; // the firm dialling out; calls only
  trackerId?: string | null; // calls only
};

// Every call in a company for [fromDate, toDate] with the campaign CallRail
// credited it to — for cost per case by campaign (ads-cost-per-case.ts).
// Read live, not stored: the stored daily rows are per client, never per
// campaign. CallRail fills `campaign` from its Google Ads integration / utm
// tags with the campaign's name (checked against Weinstein, Dec 2026: most
// PPC calls and 3 of 4 signed PPC calls carried it).
export async function pullCallCampaigns(companyId: string, fromDate: string, toDate: string): Promise<CampaignCall[]> {
  const accountId = await resolveAccountId();
  const out: CampaignCall[] = [];
  for (let page = 1; ; page += 1) {
    const url = new URL(`${BASE_URL}/v3/a/${accountId}/calls.json`);
    url.searchParams.set("company_id", companyId);
    url.searchParams.set("page", String(page));
    url.searchParams.set("per_page", "250");
    url.searchParams.set("start_date", fromDate);
    url.searchParams.set("end_date", toDate);
    url.searchParams.set(
      "fields",
      "tags,first_call,campaign,source_name,formatted_tracking_source,customer_phone_number,start_time,duration,direction,tracker_id",
    );
    const res = await fetch(url.toString(), { headers: authHeaders() });
    if (!res.ok) throw new Error(`CallRail calls fetch failed: ${res.status} ${await res.text()}`);
    const body = (await res.json()) as {
      calls?: Array<{
        id?: string;
        tags?: CallRailCall["tags"];
        first_call?: boolean | null;
        campaign?: string | null;
        source_name?: string | null;
        formatted_tracking_source?: string | null;
        start_time?: string | null;
        customer_phone_number?: string | null;
        duration?: number | null;
        direction?: string | null;
        tracker_id?: string | null;
      }>;
      total_pages?: number;
    };
    for (const c of body.calls ?? []) {
      out.push({
        id: c.id ?? "",
        campaign: c.campaign?.trim() || null,
        source: (c.source_name ?? c.formatted_tracking_source ?? "").trim(),
        startTime: c.start_time ?? "",
        phone: c.customer_phone_number?.replace(/\D/g, "").slice(-10) || null,
        firstCall: c.first_call === true,
        tags: (c.tags ?? []).map((t) => (typeof t === "string" ? t : t.name)),
        duration: typeof c.duration === "number" ? c.duration : null,
        outbound: c.direction === "outbound",
        trackerId: c.tracker_id ?? null,
      });
    }
    if (!body.total_pages || page >= body.total_pages) break;
  }
  return out;
}

// Every form submission in a company for [fromDate, toDate], shaped like a
// call for cost per case: a form fill is a first touch too (someone fills a
// form from an ad, intake calls back and signs them). `source` is the form's
// traffic source ("Google Ads", "Google Organic") — there's no tracker.
export async function pullFormCampaigns(companyId: string, fromDate: string, toDate: string): Promise<CampaignCall[]> {
  const accountId = await resolveAccountId();
  const out: CampaignCall[] = [];
  for (let page = 1; ; page += 1) {
    const url = new URL(`${BASE_URL}/v3/a/${accountId}/form_submissions.json`);
    url.searchParams.set("company_id", companyId);
    url.searchParams.set("page", String(page));
    url.searchParams.set("per_page", "250");
    url.searchParams.set("start_date", fromDate);
    url.searchParams.set("end_date", toDate);
    url.searchParams.set("fields", "tags,first_form,campaign,source,customer_phone_number,submitted_at");
    const res = await fetch(url.toString(), { headers: authHeaders() });
    if (!res.ok) throw new Error(`CallRail form_submissions fetch failed: ${res.status} ${await res.text()}`);
    const body = (await res.json()) as {
      form_submissions?: Array<{
        id?: string;
        tags?: CallRailCall["tags"];
        first_form?: boolean | null;
        campaign?: string | null;
        source?: string | null;
        customer_phone_number?: string | null;
        submitted_at?: string | null;
      }>;
      total_pages?: number;
    };
    for (const f of body.form_submissions ?? []) {
      out.push({
        id: f.id ?? "",
        campaign: f.campaign?.trim() || null,
        source: (f.source ?? "").trim(),
        firstCall: f.first_form === true,
        tags: (f.tags ?? []).map((t) => (typeof t === "string" ? t : t.name)),
        startTime: f.submitted_at ?? "",
        phone: f.customer_phone_number?.replace(/\D/g, "").slice(-10) || null,
      });
    }
    if (!body.total_pages || page >= body.total_pages) break;
  }
  return out;
}

type CallRailSmsThread = {
  tags?: Array<{ id: number; name: string } | string> | null;
};

type CallRailTextMessage = {
  created_at: string;
  direction?: string | null;
  content?: string | null;
  sms_thread?: CallRailSmsThread | null;
};

type CallRailConversation = {
  id: string;
  tracker_name?: string | null;
  customer_phone_number?: string | null;
  customer_name?: string | null;
};

type CallRailConversationDetail = {
  id: string;
  // The single-conversation endpoint's field name for the same concept as
  // the list endpoint's `recent_messages` — confirmed live to return full
  // message history, not a capped preview.
  messages?: CallRailTextMessage[] | null;
};

function tagNamesOf(thread: CallRailSmsThread | null | undefined): string[] {
  return (thread?.tags ?? []).map((t) =>
    (typeof t === "string" ? t : t.name).toLowerCase(),
  );
}

export type TextMessageDailyRollup = {
  date: string; // YYYY-MM-DD — the earliest message that itself resolved "real"
  real: number;
  // One entry per matched tag-category label, per qualifying conversation
  // landing on this date — same tally convention tagCategoryBreakdown
  // already uses for calls (a label appearing twice means two
  // conversations, or one conversation matching it twice, each counting
  // as 1). Lets the caller (lsa-sync.ts) fold message-derived Signed
  // conversations into tag_category_breakdown the same way it already
  // folds them into rollup_breakdown — see the labels comment on
  // pullTextMessagesForCompany for why this wasn't tracked before.
  labels: string[];
};

// Conversation-scoped rollup — one entry per tracker-relevant conversation
// that had at least one message this run, for the "true sign date"
// approximation (see lsaTextConversationTagState/textConversationSignedEvents
// in schema.ts and the diff logic in lsa-sync.ts). Deliberately a DIFFERENT
// aggregation than dailyRollups above: dailyRollups counts a conversation
// once, on the date of its earliest real message, for the existing
// rollup_breakdown report metric; conversationRollups instead reports each
// conversation's CURRENT overall state (as of this run) for diffing against
// the previous run's stored state, independent of when any message landed.
// "real" if any message resolves real (same predicate dailyRollups' count
// is built on); else "junk" if any message resolves junk; else
// "unclassified". A conversation skipped by the tracker-name filter, or
// whose detail fetch failed, or with zero messages, has no entry here —
// nothing meaningful to diff for it this run.
export type TextConversationRollup = {
  conversationId: string;
  rollup: "real" | "junk" | "unclassified";
};

export type PullTextMessagesResult = {
  dailyRollups: TextMessageDailyRollup[];
  conversationRollups: TextConversationRollup[];
};

// Every text conversation on the company with a message in the window.
async function listTextConversations(
  accountId: string,
  companyId: string,
  fromDate: string,
  toDate: string,
): Promise<CallRailConversation[]> {
  const conversations: CallRailConversation[] = [];
  let page = 1;
  while (true) {
    const url = new URL(`${BASE_URL}/v3/a/${accountId}/text-messages.json`);
    url.searchParams.set("company_id", companyId);
    url.searchParams.set("page", String(page));
    url.searchParams.set("per_page", "250");
    url.searchParams.set("start_date", fromDate);
    url.searchParams.set("end_date", toDate);
    url.searchParams.set("fields", "tracker_name");
    const res = await fetch(url.toString(), { headers: authHeaders() });
    if (!res.ok) {
      throw new Error(
        `CallRail text-messages fetch failed: ${res.status} ${await res.text()}`,
      );
    }
    const body = (await res.json()) as {
      conversations?: CallRailConversation[];
      total_pages?: number;
    };
    for (const c of body.conversations ?? []) conversations.push(c);
    if (!body.total_pages || page >= body.total_pages) break;
    page += 1;
  }
  return conversations;
}

// A conversation's full message history (see pullTextMessagesForCompany for
// why the list endpoint's preview isn't enough). null = the fetch failed.
async function fetchConversationMessages(
  accountId: string,
  conversationId: string,
): Promise<CallRailTextMessage[] | null> {
  const url = new URL(`${BASE_URL}/v3/a/${accountId}/text-messages/${conversationId}.json`);
  url.searchParams.set("fields", "messages");
  const res = await fetch(url.toString(), { headers: authHeaders() });
  if (!res.ok) return null;
  const detail = (await res.json()) as CallRailConversationDetail;
  return detail.messages ?? [];
}

// Text/message conversations are a separate CallRail resource from calls
// (/text-messages.json, not /calls.json) — pullCallsForCompany never sees
// them, so a Signed tag applied to a message conversation (confirmed real:
// CallRail's UI supports tagging text conversations the same as calls) was
// silently uncounted. Only Real (Signed) is derived from messages — same
// scope decision as calls' first-time-vs-real split: messages have no
// first-time-equivalent concept, and this is specifically fixing Real
// undercounting, not adding a parallel Junk-from-messages metric.
//
// Tags are NOT constant across a conversation — confirmed real: a single
// conversation id can carry multiple distinct sms_threads with different
// tags (e.g. an older thread tagged "Signed", a newer one tagged
// "Duplicate" with no Signed tag at all — CallRail's UI even shows these
// as two separate conversation rows for the same customer/number, while
// the API bundles them under one conversation id). That rules out the
// earlier "cheap list-preview decides Real, only then fetch full history"
// optimization entirely — the Signed thread can be OLDER than what the
// 2-message list preview shows, so the preview can't reliably rule
// anything out. Every tracker-relevant conversation's full history is
// fetched via the single-conversation endpoint's `messages` field
// (confirmed to return full history, unlike the list endpoint's capped
// `recent_messages`) and EACH MESSAGE's own tags are resolved
// independently — the conversation counts as real if ANY message
// resolves real, using the earliest such message's date. Junk > Real
// priority still applies WITHIN a single message's own tags (a message
// tagged both Signed and Junk still resolves to Junk for that message),
// but never ACROSS messages — a later message tagged Junk/Duplicate must
// not retroactively suppress an earlier message that was genuinely Real.
export async function pullTextMessagesForCompany(
  companyId: string,
  fromDate: string,
  toDate: string,
  nameFilters: string[],
  tagCategories: CallrailTagCategoryConfig[] = [],
): Promise<PullTextMessagesResult> {
  const accountId = await resolveAccountId();
  const conversations = await listTextConversations(accountId, companyId, fromDate, toDate);

  const filtersLower = nameFilters
    .map((f) => f.trim().toLowerCase())
    .filter(Boolean);
  const categories = tagCategories.map((c) => ({
    label: c.label,
    tag: c.callrailTagName.trim().toLowerCase(),
    rollup: c.rollup,
  }));

  const byDate = new Map<string, { real: number; labels: string[] }>();
  const conversationRollups: TextConversationRollup[] = [];

  for (const convo of conversations) {
    const trackerName = (convo.tracker_name ?? "").toLowerCase();
    if (!matchesAnyFilter(trackerName, filtersLower)) continue;

    const allMessages = await fetchConversationMessages(accountId, convo.id);
    if (allMessages === null) {
      console.warn(
        `[pullTextMessagesForCompany] detail fetch failed for conversation ${convo.id} — skipped this run`,
      );
      continue;
    }
    if (allMessages.length === 0) continue;

    // Resolve each message's own tags independently (Junk > Real >
    // Unclassified within that message only). A message that doesn't
    // resolve real (Junk, unclassified, or untagged) never suppresses a
    // different message that does. matchedCategories is kept alongside
    // rollup (not discarded) so the earliest real message's own matched
    // labels can be recovered below — tag_category_breakdown needs to
    // know WHICH category matched, not just that something did.
    const resolved = allMessages.map((m) => {
      const tags = tagNamesOf(m.sms_thread);
      const matchedCategories = categories.filter((c) => tags.includes(c.tag));
      return {
        message: m,
        rollup: resolveCallRollup(matchedCategories),
        matchedLabels: matchedCategories.map((c) => c.label),
      };
    });

    const hasReal = resolved.some((r) => r.rollup === "real");
    const hasJunk = resolved.some((r) => r.rollup === "junk");
    conversationRollups.push({
      conversationId: convo.id,
      rollup: hasReal ? "real" : hasJunk ? "junk" : "unclassified",
    });

    const realEntries = resolved.filter((r) => r.rollup === "real");
    if (realEntries.length === 0) continue;

    const earliest = realEntries.reduce((min, r) =>
      r.message.created_at < min.message.created_at ? r : min,
    );
    // Same "already account-local, no UTC conversion needed" convention as
    // pullCallsForCompany's call.start_time.slice(0, 10) — confirmed live
    // that created_at has the same timezone-offset shape as start_time.
    const date = earliest.message.created_at.slice(0, 10);
    const existing = byDate.get(date) ?? { real: 0, labels: [] };
    byDate.set(date, {
      real: existing.real + 1,
      labels: [...existing.labels, ...earliest.matchedLabels],
    });
  }

  return {
    dailyRollups: Array.from(byDate.entries())
      .map(([date, { real, labels }]) => ({ date, real, labels }))
      .sort((a, b) => a.date.localeCompare(b.date)),
    conversationRollups,
  };
}

export type TaggedTextConversation = {
  conversationId: string;
  trackerName: string;
  customerPhone: string | null; // last 10 digits
  // "Google Local Services Ads" when the texts came through Google's relay.
  customerName: string | null;
  // created_at of the earliest message carrying the tag, with its offset.
  taggedAt: string;
  // created_at of every customer (inbound) message in the tagged threads.
  inboundAt: string[];
  // Their text. For an LSA message lead Google relays the customer's own words.
  inboundText: string[];
  tags: string[]; // every tag on the tagged messages, as CallRail spells them
};

// Text conversations on the given trackers with at least one message carrying
// `tag` (case-insensitive). Tags sit on each message's sms_thread, never on
// the conversation, and one conversation can hold differently-tagged threads
// (see pullTextMessagesForCompany) — so every tracker-relevant conversation's
// full history is read. Strict: a failed detail fetch throws, since a skipped
// conversation would silently drop a tagged one from the list.
export async function pullTextConversationsTagged(
  companyId: string,
  fromDate: string,
  toDate: string,
  nameFilters: string[],
  tag: string,
): Promise<TaggedTextConversation[]> {
  const accountId = await resolveAccountId();
  const conversations = await listTextConversations(accountId, companyId, fromDate, toDate);
  const filtersLower = nameFilters.map((f) => f.trim().toLowerCase()).filter(Boolean);
  const wanted = tag.trim().toLowerCase();
  const out: TaggedTextConversation[] = [];
  for (const convo of conversations) {
    const trackerName = convo.tracker_name ?? "";
    if (!matchesAnyFilter(trackerName.toLowerCase(), filtersLower)) continue;
    const messages = await fetchConversationMessages(accountId, convo.id);
    if (messages === null) {
      throw new Error(`CallRail text conversation ${convo.id} could not be read`);
    }
    const tagged = messages.filter((m) => tagNamesOf(m.sms_thread).includes(wanted));
    if (tagged.length === 0) continue;
    const first = tagged.reduce((min, m) => (m.created_at < min.created_at ? m : min));
    const tags = new Set<string>();
    for (const m of tagged) {
      for (const t of m.sms_thread?.tags ?? []) tags.add(typeof t === "string" ? t : t.name);
    }
    out.push({
      conversationId: convo.id,
      trackerName,
      customerPhone: convo.customer_phone_number?.replace(/\D/g, "").slice(-10) || null,
      customerName: convo.customer_name ?? null,
      taggedAt: first.created_at,
      inboundAt: tagged.filter((m) => String(m.direction ?? "").startsWith("in")).map((m) => m.created_at),
      inboundText: tagged.filter((m) => String(m.direction ?? "").startsWith("in")).map((m) => m.content ?? ""),
      tags: [...tags],
    });
  }
  return out;
}
