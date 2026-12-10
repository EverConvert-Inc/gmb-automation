import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "./db/client";
import {
  callSignedEvents,
  lsaCallrailTagCategories,
  lsaClients,
  lsaLeadsDaily,
  lsaServiceSnapshots,
  lsaSyncJobs,
  lsaTextConversationTagState,
  oauthCredentials,
  ppcClients,
  textConversationSignedEvents,
  type LsaClient,
} from "./db/schema";
import { decryptString } from "./crypto";
import {
  pullLocalServiceCriteria,
  pullLocalServicesCost,
  pullLocalServicesLeads,
  type LsaLeadsDailyRow,
} from "./google-ads";
import {
  pullCallsForCompany,
  pullTextMessagesForCompany,
  type CallrailDailyTotals,
} from "./callrail";
import {
  yesterdayIsoEastern,
  daysAgoIsoEastern,
  toIsoDateEastern,
  todayIsoEastern,
} from "./date-utils";

type SyncOpts = {
  fromDate: string; // YYYY-MM-DD
  toDate: string; // YYYY-MM-DD
  triggeredBy?: string; // "scheduled" | "manual" | "manual-backfill" | ...
};

// Re-exported under the original names so every existing caller (cron
// routes, sync-now routes) is unaffected — see date-utils.ts for why this
// is Eastern-based rather than UTC.
export const yesterdayIso = yesterdayIsoEastern;
export const daysAgoIso = daysAgoIsoEastern;

async function startJob(
  lsaClientId: string | null,
  kind: "google_ads" | "callrail",
  triggeredBy: string,
): Promise<string> {
  const [row] = await db
    .insert(lsaSyncJobs)
    .values({
      lsaClientId,
      kind,
      status: "running",
      startedAt: new Date(),
      triggeredBy,
    })
    .returning();
  return row.id;
}

// `(err as Error).message` assumes every caught rejection is a real Error
// instance — not guaranteed (a thrown string, a Google Ads API error
// array, etc. all lack a `.message`, so that cast silently evaluates to
// `undefined`). That's exactly what caused a real production crash: an
// undefined value passed as the ONLY key to a downstream
// `.set({ lastSyncError: ... })` call gets filtered out by drizzle,
// leaving zero fields to update, which throws "No values to set" —
// masking the real error entirely. Route every caught error through this
// instead of casting directly.
function stringifyError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

async function finishJob(
  jobId: string,
  status: "completed" | "failed",
  errorMessage: string | null,
) {
  await db
    .update(lsaSyncJobs)
    .set({
      status,
      completedAt: new Date(),
      errorMessage: errorMessage?.slice(0, 2000) ?? null,
    })
    .where(eq(lsaSyncJobs.id, jobId));
}

type DayBucket = {
  date: string;
  phoneCallCount: number;
  messageCount: number;
  bookingCount: number;
  chargedCount: number;
  statusBreakdown: Record<string, number>;
  costMicros: bigint;
  signedCases: number;
  // Flat, blended tag category counts for the Ads Conversion Tracker x
  // CallRail report — flat when this client's CallRail company has a
  // matching PPC record (GMB stays owned by that side, no split here),
  // channel-nested (keyed "LSA"/"GMB") when it doesn't. See the
  // hasMatchingPpcClient check in the CallRail sync block below.
  tagCategoryBreakdown: Record<string, unknown>;
  // Per-call real/junk/unclassified counts (capped at 1 per call) — see
  // CallrailRollupCounts in callrail.ts. Same flat-vs-nested split as
  // tagCategoryBreakdown above.
  rollupCounts: Record<string, unknown>;
  // CallRail's first_call flag, counted per day. Same flat-vs-nested split
  // as tagCategoryBreakdown/rollupCounts above — a flat number (today's
  // shape) or a per-channel object (keyed "LSA"/"GMB").
  firstTimeCalls: unknown;
  adsFetched: boolean;
  // False when the cost pull can't be trusted this run (see the
  // costLooksMissing check below) — the upsert then leaves stored cost alone.
  costFetched: boolean;
  callrailFetched: boolean;
};

function emptyBucket(date: string): DayBucket {
  return {
    date,
    phoneCallCount: 0,
    messageCount: 0,
    bookingCount: 0,
    chargedCount: 0,
    statusBreakdown: {},
    costMicros: 0n,
    signedCases: 0,
    tagCategoryBreakdown: {},
    rollupCounts: { real: 0, junk: 0, unclassified: 0 },
    firstTimeCalls: 0,
    adsFetched: false,
    costFetched: false,
    callrailFetched: false,
  };
}

// Merges a delta (+1/-1) into a real/junk/unclassified rollup value that
// may be flat or channel-nested — same shape convention as
// normalizeLsaBreakdown (queries-call-quality.ts) and the text-message
// merge below: nested iff some existing value is itself an object. When
// `current` has no keys at all yet (a date with no stored row/bucket to
// detect shape from), there's nothing to infer from, so the shape to
// CREATE follows whether `channel` is non-null (this client owns a GMB
// split — use nested, keyed by that channel) or null (flat).
export function adjustRollupReal(
  current: Record<string, unknown>,
  channel: "GMB" | "PPC" | "LSA" | "PMax" | null,
  delta: number,
): Record<string, unknown> {
  const hasAnyValue = Object.keys(current).length > 0;
  const isNested = hasAnyValue
    ? Object.values(current).some((v) => v !== null && typeof v === "object")
    : channel !== null;
  if (isNested) {
    const nested = current as Record<
      string,
      { real: number; junk: number; unclassified: number }
    >;
    const key = channel ?? "LSA";
    const existing = nested[key] ?? { real: 0, junk: 0, unclassified: 0 };
    return { ...nested, [key]: { ...existing, real: existing.real + delta } };
  }
  const flat = current as { real?: number; junk?: number; unclassified?: number };
  return {
    real: (flat.real ?? 0) + delta,
    junk: flat.junk ?? 0,
    unclassified: flat.unclassified ?? 0,
  };
}

// Same flat-vs-channel-nested shape convention as adjustRollupReal above,
// generalized to an arbitrary set of tag-category labels instead of a
// fixed real/junk/unclassified shape — used to keep tagCategoryBreakdown
// in sync with the same redirect that moves signedCases/rollupBreakdown,
// so a redirected call's row never ends up self-contradictory (a tag count
// present with no matching rollup/signedCases contribution, or vice
// versa). No-ops on an empty label list (nothing to adjust).
export function adjustTagCategoryBreakdown(
  current: Record<string, unknown>,
  channel: "GMB" | "PPC" | "LSA" | "PMax" | null,
  labels: string[],
  delta: number,
): Record<string, unknown> {
  if (labels.length === 0) return current;
  const hasAnyValue = Object.keys(current).length > 0;
  const isNested = hasAnyValue
    ? Object.values(current).some((v) => v !== null && typeof v === "object")
    : channel !== null;
  if (isNested) {
    const nested = current as Record<string, Record<string, number>>;
    const key = channel ?? "LSA";
    const existing = { ...(nested[key] ?? {}) };
    for (const label of labels) {
      existing[label] = (existing[label] ?? 0) + delta;
    }
    return { ...nested, [key]: existing };
  }
  const flat = { ...(current as Record<string, number>) };
  for (const label of labels) {
    flat[label] = (flat[label] ?? 0) + delta;
  }
  return flat;
}

// Shared by syncLsaForClient's regular per-day loop and
// recomputeLsaCallrailDay's targeted single-day recompute (see below) —
// fetches this client's CallRail calls for [fromDate, toDate], writes their
// (uncorrected) contribution into `bucket()`'s day buckets exactly as
// before this feature existed, and returns both the fetched rows (for the
// signed-date redistribution step) and the resolved tag categories (the
// full sync also needs these for its text-message pull).
async function fetchAndBucketLsaCalls(
  client: LsaClient,
  fromDate: string,
  toDate: string,
  bucket: (date: string) => DayBucket,
): Promise<{
  rows: CallrailDailyTotals[];
  tagCategories: Array<{ label: string; callrailTagName: string; rollup: "real" | "junk" }>;
}> {
  // rollup is stored as plain text (no DB-level enum); narrowed here since
  // the tag-category API routes are the only writers and always validate
  // it against z.enum(["real", "junk"]) before insert/update.
  const tagCategories = (
    await db.query.lsaCallrailTagCategories.findMany({
      where: eq(lsaCallrailTagCategories.lsaClientId, client.id),
    })
  ).map((c) => ({ ...c, rollup: c.rollup as "real" | "junk" }));

  // GMB classification is only ever done from one side of a shared
  // CallRail company — see syncLsaForClient's original comment on this
  // exact check.
  const hasMatchingPpcClient = !!(
    await db.query.ppcClients.findFirst({
      where: eq(ppcClients.callrailCompanyId, client.callrailCompanyId!),
      columns: { id: true },
    })
  );
  const gmbNameFilters =
    hasMatchingPpcClient || client.gmbCallrailNameFilters.length === 0
      ? undefined
      : client.gmbCallrailNameFilters;

  const rows = await pullCallsForCompany(
    client.callrailCompanyId!,
    fromDate,
    toDate,
    client.signedCaseNameFilters,
    tagCategories,
    gmbNameFilters,
    "LSA",
  );
  for (const r of rows) {
    const b = bucket(r.date);
    b.signedCases = r.signedCases;
    // A day where this client had calls but none matched either the LSA
    // or GMB filter leaves channelBreakdown genuinely empty ({}) — still
    // truthy, so also checking its key count here to fall through to the
    // flat branch below instead of writing three ambiguous empty objects
    // (which the reader would otherwise have to reconstruct a zero value
    // from, rather than a clean 0/{}).
    if (r.channelBreakdown && Object.keys(r.channelBreakdown).length > 0) {
      // No matching PPC record — this client owns its own GMB split.
      // Store channel-nested, mirroring ppc_callrail_daily's shape.
      b.tagCategoryBreakdown = Object.fromEntries(
        Object.entries(r.channelBreakdown).map(([channel, cb]) => [
          channel,
          cb.tagCategoryBreakdown,
        ]),
      );
      b.rollupCounts = Object.fromEntries(
        Object.entries(r.channelBreakdown).map(([channel, cb]) => [
          channel,
          cb.rollupCounts,
        ]),
      );
      b.firstTimeCalls = Object.fromEntries(
        Object.entries(r.channelBreakdown).map(([channel, cb]) => [
          channel,
          cb.firstTimeCalls,
        ]),
      );
    } else {
      // Shared-company client — unchanged, flat shape.
      b.tagCategoryBreakdown = r.tagCategoryBreakdown;
      b.rollupCounts = r.rollupCounts;
      b.firstTimeCalls = r.firstTimeCalls;
    }
    b.callrailFetched = true;
  }

  return { rows, tagCategories };
}

// The "true sign date" correction — redirects a call's signedCases/
// rollupReal contribution from its own date to the date it was ACTUALLY
// signed (per call_signed_events), for every candidate pullCallsForCompany
// returned (every entry is a real call by construction — see
// CallrailSignedCandidate in callrail.ts). A call with no call_signed_events
// row, or whose signed_at falls on the same date it already counts toward,
// is left completely untouched — today's behavior, unchanged; this is the
// explicit "no matching row — fall back to current behavior" and
// "same-month — no visible change" requirement.
//
// rollupCounts is adjusted for every candidate regardless of channel
// (including "GMB" — Call Quality's GMB channel needs its own real count
// corrected too). signedCases is adjusted separately and skips "GMB"
// specifically — GMB is organic and excluded from signedCases by
// definition (see the field comment on CallrailDailyTotals in callrail.ts).
//
// This only ever handles the ORIGIN side: the candidate's own date is
// always one of `bucket()`'s in-memory buckets (it came from a row just
// fetched in this run), so the decrement happens directly in-memory here.
// The TARGET side (adding the redirected contribution to the signed_at
// date) is deliberately NOT done here — see applyRedirectedInContributions
// below, which re-derives every target date's redirected-in total straight
// from call_signed_events itself. That split is what makes the correction
// durable: this function also persists the call's classification
// (isSignedCase/isRollupReal — both written identically, both true, since
// only real candidates ever reach here — plus channel) onto the
// call_signed_events row it matched, so a LATER sync that only touches the
// target date (without ever re-fetching this call's origin date again) can
// still reconstruct the redirect from that persisted row, instead of the
// one-time in-memory/standalone write silently getting erased by the next
// regular resync of the target date.
async function applySignedDateCorrections(
  lsaClientId: string,
  rows: CallrailDailyTotals[],
  bucket: (date: string) => DayBucket,
): Promise<Set<string>> {
  const candidates = rows.flatMap((r) => r.signedRealCandidates);
  console.log(
    `[lsa-sync][signed-correction] lsa_client ${lsaClientId}: ${candidates.length} signedRealCandidate(s) across ${rows.length} fetched day(s)`,
    candidates.map((c) => ({
      callId: c.callId,
      date: c.date,
      channel: c.channel,
    })),
  );
  const redirectedTargetDates = new Set<string>();
  if (candidates.length === 0) return redirectedTargetDates;

  // Scoped to THIS client's own rows only — two lsa_clients can share a
  // CallRail company (each independently classifying the same call from
  // its own tag-category config), so matching by callId alone would pick
  // up a sibling client's row here.
  const events = await db.query.callSignedEvents.findMany({
    where: and(
      inArray(
        callSignedEvents.callrailCallId,
        candidates.map((c) => c.callId),
      ),
      eq(callSignedEvents.lsaClientId, lsaClientId),
    ),
  });
  console.log(
    `[lsa-sync][signed-correction] lsa_client ${lsaClientId}: ${events.length} matching call_signed_events row(s) found for ${candidates.length} candidate(s)`,
    events.map((e) => ({ callId: e.callrailCallId, signedAt: e.signedAt.toISOString() })),
  );
  const eventByCallId = new Map(events.map((e) => [e.callrailCallId, e]));

  for (const c of candidates) {
    const event = eventByCallId.get(c.callId);
    if (!event) {
      console.log(
        `[lsa-sync][signed-correction] call ${c.callId}: no call_signed_events row — no correction, counts toward its own date ${c.date} as before`,
      );
      continue;
    }
    // Eastern, not UTC: signed_at is a real instant, and every other date
    // in this pipeline (the call's own date, the sync's range bounds) is an
    // Eastern calendar date. Reading it as UTC credited anything tagged
    // after 20:00 ET to the following day.
    const signedDate = toIsoDateEastern(event.signedAt);
    if (signedDate === c.date) {
      // A row flagged moved under the old UTC reading (tagged 20:00-24:00 ET)
      // would otherwise be added back by applyRedirectedInContributions,
      // counting the call twice on its own date.
      if (event.isRollupReal) {
        await db
          .update(callSignedEvents)
          .set({ isRollupReal: null })
          .where(
            and(
              eq(callSignedEvents.callrailCallId, c.callId),
              eq(callSignedEvents.lsaClientId, lsaClientId),
            ),
          );
      }
      console.log(
        `[lsa-sync][signed-correction] call ${c.callId}: signed_at date (${signedDate}) matches its own date — no-op, no visible change`,
      );
      continue;
    }

    const origin = bucket(c.date);
    origin.rollupCounts = adjustRollupReal(origin.rollupCounts, c.channel, -1);
    if (c.channel !== "GMB") origin.signedCases -= 1;
    if (c.tagCategoryLabels.length > 0) {
      origin.tagCategoryBreakdown = adjustTagCategoryBreakdown(
        origin.tagCategoryBreakdown,
        c.channel,
        c.tagCategoryLabels,
        -1,
      );
    }

    await db
      .update(callSignedEvents)
      .set({
        // Both columns kept, written identically — every persisted row
        // here is real by construction (see the push condition in
        // callrail.ts), so there's no longer a case where these two
        // columns would ever need to differ.
        isSignedCase: true,
        isRollupReal: true,
        channel: c.channel,
        tagCategoryLabels: c.tagCategoryLabels,
      })
      .where(
        and(
          eq(callSignedEvents.callrailCallId, c.callId),
          eq(callSignedEvents.lsaClientId, lsaClientId),
        ),
      );

    redirectedTargetDates.add(signedDate);
    console.log(
      `[lsa-sync][signed-correction] call ${c.callId}: redirected ${c.date} -> ${signedDate}; persisted classification onto call_signed_events for durable redirected-in reconstruction`,
      {
        channel: c.channel,
        tagCategoryLabels: c.tagCategoryLabels,
      },
    );
  }
  return redirectedTargetDates;
}

// The TARGET side of the true-sign-date correction — re-derives every
// redirected-in contribution landing within [fromDate, toDate] straight
// from call_signed_events's persisted classification (written by
// applySignedDateCorrections above), and adds it into that date's bucket.
// Because this reads from the durable source of truth rather than an
// in-memory value computed earlier in the SAME run, a later sync that only
// covers the target date (its origin date long out of range, or from a
// prior run entirely) still reconstructs the correction correctly instead
// of losing it to a wholesale bucket replace.
//
// Only rows with a persisted (non-null) classification are considered —
// applySignedDateCorrections only ever persists one when it found a
// genuine redirect (signedDate !== the call's own date), so this can never
// double-count a call under both its own date (via the normal fresh pull)
// and its target date.
//
// Scoped to lsaClientId, not callrailCompanyId — two lsa_clients can share
// one CallRail company, each with its own independently-computed
// classification for the same call (see the lsaClientId comment on
// callSignedEvents in schema.ts). Scoping by company alone would apply
// every redirect to every client sharing that company, double-counting
// the same real-world event across their separate reports.
async function applyRedirectedInContributions(
  lsaClientId: string,
  fromDate: string,
  toDate: string,
  bucket: (date: string) => DayBucket,
): Promise<void> {
  // Gated on isRollupReal specifically, not just non-null — going forward
  // every new row has isSignedCase === isRollupReal always (both written
  // identically, see applySignedDateCorrections), but a row written BEFORE
  // this change can have isSignedCase true and isRollupReal false (or vice
  // versa), from the old dual-criteria system. Trusting isRollupReal keeps
  // those historical rows correct under today's single "is this real"
  // definition instead of quietly reinterpreting old isSignedCase-only
  // rows as real redirects they were never confirmed to be.
  const events = await db.query.callSignedEvents.findMany({
    where: and(
      eq(callSignedEvents.lsaClientId, lsaClientId),
      eq(callSignedEvents.isRollupReal, true),
    ),
  });
  for (const e of events) {
    // Same Eastern conversion as the origin side above — these two must
    // agree, or a correction would subtract from one day and add to another.
    const targetDate = toIsoDateEastern(e.signedAt);
    if (targetDate < fromDate || targetDate > toDate) continue;

    const b = bucket(targetDate);
    const channel = e.channel as "GMB" | "PPC" | "LSA" | "PMax" | null;
    b.rollupCounts = adjustRollupReal(b.rollupCounts, channel, 1);
    if (channel !== "GMB") b.signedCases += 1;
    if (e.tagCategoryLabels && e.tagCategoryLabels.length > 0) {
      b.tagCategoryBreakdown = adjustTagCategoryBreakdown(
        b.tagCategoryBreakdown,
        channel,
        e.tagCategoryLabels,
        1,
      );
    }
    b.callrailFetched = true;
    console.log(
      `[lsa-sync][signed-correction] redirected-in: call ${e.callrailCallId} contributes to ${targetDate}`,
      { channel: e.channel, tagCategoryLabels: e.tagCategoryLabels },
    );
  }
}

// Runs both sides of the true-sign-date correction for a single fetch
// range: decrement+persist on the origin side (applySignedDateCorrections),
// then re-derive every redirected-in contribution landing in this same
// range (applyRedirectedInContributions). A redirect target that falls
// OUTSIDE [fromDate, toDate] has nothing to merge into here — instead it's
// handled by fully recomputing that date on its own via
// recomputeLsaCallrailDay, exactly like a webhook-triggered correction
// would. `visitedDates` guards that recursion against ever revisiting the
// same date twice within one top-level trigger.
async function applyTrueSignDateCorrections(
  lsaClientId: string,
  fromDate: string,
  toDate: string,
  rows: CallrailDailyTotals[],
  bucket: (date: string) => DayBucket,
  visitedDates: Set<string>,
): Promise<void> {
  const redirectedTargetDates = await applySignedDateCorrections(lsaClientId, rows, bucket);
  await applyRedirectedInContributions(lsaClientId, fromDate, toDate, bucket);

  for (const targetDate of redirectedTargetDates) {
    if (targetDate >= fromDate && targetDate <= toDate) continue; // already merged in above
    if (visitedDates.has(targetDate)) continue;
    console.log(
      `[lsa-sync][signed-correction] target date ${targetDate} is outside this run's fetched range [${fromDate}, ${toDate}] — recomputing it directly`,
    );
    await recomputeLsaCallrailDay(lsaClientId, targetDate, visitedDates);
  }
}

// CallRail-only, single-date recompute — called by the Call Modified
// webhook receiver immediately after a NEW call_signed_events row is
// recorded (see callrail-webhook.ts), to correct the call's OWN date right
// away instead of waiting for a full sync that will never revisit it (the
// regular daily cron only ever processes "yesterday" — it has no reason to
// ever look at an old date again on its own). Deliberately does NOT touch
// Google Ads at all, unlike syncLsaForClient — this is triggered by a
// CallRail-only event and re-running an unrelated Ads pull for a single
// historical day would be pure waste inside a webhook's response cycle.
export async function recomputeLsaCallrailDay(
  lsaClientId: string,
  date: string,
  visitedDates: Set<string> = new Set(),
): Promise<void> {
  if (visitedDates.has(date)) {
    console.log(
      `[lsa-sync][signed-correction] recomputeLsaCallrailDay skip: lsa_client=${lsaClientId} date=${date} already visited this run (recursion guard)`,
    );
    return;
  }
  visitedDates.add(date);
  console.log(`[lsa-sync][signed-correction] recomputeLsaCallrailDay start: lsa_client=${lsaClientId} date=${date}`);
  const client = await db.query.lsaClients.findFirst({
    where: eq(lsaClients.id, lsaClientId),
  });
  if (!client?.callrailCompanyId) {
    console.log(
      `[lsa-sync][signed-correction] recomputeLsaCallrailDay abort: lsa_client=${lsaClientId} not found or has no callrail_company_id`,
    );
    return;
  }

  const byDate = new Map<string, DayBucket>();
  function bucket(d: string): DayBucket {
    const existing = byDate.get(d);
    if (existing) return existing;
    const created = emptyBucket(d);
    byDate.set(d, created);
    return created;
  }

  const { rows } = await fetchAndBucketLsaCalls(client, date, date, bucket);
  console.log(
    `[lsa-sync][signed-correction] recomputeLsaCallrailDay: pullCallsForCompany(${date}, ${date}) returned ${rows.length} day-row(s) for company ${client.callrailCompanyId}`,
    rows.map((r) => ({
      date: r.date,
      totalCalls: r.totalCalls,
      signedCases: r.signedCases,
      rollupCounts: r.rollupCounts,
      channelBreakdown: r.channelBreakdown,
      signedRealCandidates: r.signedRealCandidates,
    })),
  );
  await applyTrueSignDateCorrections(lsaClientId, date, date, rows, bucket, visitedDates);

  for (const row of byDate.values()) {
    if (!row.callrailFetched) continue;
    console.log(
      `[lsa-sync][signed-correction] recomputeLsaCallrailDay: upserting lsa_leads_daily for lsa_client=${lsaClientId} date=${row.date}`,
      { signedCases: row.signedCases, rollupBreakdown: row.rollupCounts, tagCategoryBreakdown: row.tagCategoryBreakdown },
    );
    const now = new Date();
    await db
      .insert(lsaLeadsDaily)
      .values({
        lsaClientId,
        date: row.date,
        signedCases: row.signedCases,
        tagCategoryBreakdown: row.tagCategoryBreakdown,
        rollupBreakdown: row.rollupCounts,
        firstTimeCalls: row.firstTimeCalls,
        ingestedAt: now,
      })
      .onConflictDoUpdate({
        target: [lsaLeadsDaily.lsaClientId, lsaLeadsDaily.date],
        set: {
          signedCases: row.signedCases,
          tagCategoryBreakdown: row.tagCategoryBreakdown,
          rollupBreakdown: row.rollupCounts,
          firstTimeCalls: row.firstTimeCalls,
          ingestedAt: now,
        },
      });
  }
  console.log(`[lsa-sync][signed-correction] recomputeLsaCallrailDay done: lsa_client=${lsaClientId} date=${date}`);
}

// Pulls Google Ads (local_services_lead + LOCAL_SERVICES campaign cost) and
// CallRail (signed cases) independently, merges both into one row per day,
// and upserts into lsa_leads_daily. Unlike ppc-sync.ts's two separate
// per-source sync functions, this bundles both sources into a single
// client-level sync because lsa_leads_daily is one merged fact table, not
// a join at report time (see schema.ts comment on lsa_leads_daily).
//
// Each source is tried independently and failures don't block the other:
// if CallRail fails but Ads succeeds, the Ads-derived fields still get
// written. The upsert's `set` clause only includes fields for a source
// that actually succeeded this run, so a transient failure on one side
// never overwrites previously-good data from the other side with zeros.
//
// Every failure is both recorded to lsa_sync_jobs AND logged via
// console.error — ppc-callrail-sync's cron route recorded failures to the
// DB but never logged them anywhere a human would see without querying
// the table directly; this closes that gap from day one.
// How far back a criterion pull is allowed to describe. campaign_criterion
// returns CURRENT state only — there is no change history for LSA criteria
// — so stamping today's enabled list onto a date weeks ago would invent
// history that was never observed. The nightly cron syncs yesterday, so a
// 1-day skew is the normal case and is what this allows; anything older
// records the day's lead flow with criteriaAvailable=false instead.
const SNAPSHOT_MAX_AGE_DAYS = 2;

// Exported for tests — the snapshot writes one row per date in the range.
export function datesInRange(fromDate: string, toDate: string): string[] {
  const out: string[] = [];
  const d = new Date(`${fromDate}T00:00:00Z`);
  const end = new Date(`${toDate}T00:00:00Z`);
  while (d <= end) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

// Exported for tests — gates whether current criteria may describe a date.
export function daysBetween(a: string, b: string): number {
  return Math.round(
    (Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000,
  );
}

// Writes one lsa_service_snapshots row per date in the sync range. Never
// throws: this is observational data for a future rating feature, and the
// LSA sync it rides on is load-bearing for reporting.
async function captureServiceSnapshots(
  lsaClientId: string,
  client: LsaClient,
  refreshToken: string,
  fromDate: string,
  toDate: string,
  leadRows: LsaLeadsDailyRow[],
): Promise<void> {
  try {
    const today = todayIsoEastern();
    const serviceIdsByDate = new Map(leadRows.map((r) => [r.date, r.serviceIdCounts]));

    let criteria: Awaited<ReturnType<typeof pullLocalServiceCriteria>> = [];
    let criteriaOk = false;
    try {
      criteria = await pullLocalServiceCriteria(
        refreshToken,
        client.googleAdsCustomerId!,
        client.loginCustomerId ?? undefined,
      );
      // An empty result is NOT the same as "nothing enabled" — treat it as
      // unknown so no downstream rule can read it as "every lead mismatches".
      criteriaOk = criteria.length > 0;
    } catch (err) {
      console.error(
        `[lsa-sync][service-snapshot] criterion pull failed for ${client.name} (${lsaClientId}):`,
        stringifyError(err),
      );
    }
    const enabled = criteria.filter((c) => c.status === "ENABLED" && !c.negative);

    for (const date of datesInRange(fromDate, toDate)) {
      const fresh = Math.abs(daysBetween(today, date)) <= SNAPSHOT_MAX_AGE_DAYS;
      const useCriteria = criteriaOk && fresh;
      await db
        .insert(lsaServiceSnapshots)
        .values({
          lsaClientId,
          date,
          enabledServiceIds: useCriteria ? enabled.map((c) => c.serviceId) : [],
          criteria: useCriteria ? criteria : [],
          leadServiceIds: serviceIdsByDate.get(date) ?? {},
          criteriaAvailable: useCriteria,
          capturedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [lsaServiceSnapshots.lsaClientId, lsaServiceSnapshots.date],
          set: {
            // Lead flow is always refreshed. Criteria are only overwritten
            // when this run actually observed them for a date it can speak
            // to — a later backfill must never blank out a real snapshot
            // captured on the day itself.
            leadServiceIds: serviceIdsByDate.get(date) ?? {},
            ...(useCriteria
              ? {
                  enabledServiceIds: enabled.map((c) => c.serviceId),
                  criteria,
                  criteriaAvailable: true,
                  capturedAt: new Date(),
                }
              : {}),
          },
        });
    }
  } catch (err) {
    console.error(
      `[lsa-sync][service-snapshot] snapshot write failed for ${lsaClientId}:`,
      stringifyError(err),
    );
  }
}

export async function syncLsaForClient(
  lsaClientId: string,
  opts: SyncOpts,
): Promise<{
  daysWritten: number;
  adsJobId: string | null;
  callrailJobId: string | null;
  adsError: string | null;
  callrailError: string | null;
}> {
  const triggeredBy = opts.triggeredBy ?? "manual";
  const client = await db.query.lsaClients.findFirst({
    where: eq(lsaClients.id, lsaClientId),
  });
  if (!client) throw new Error(`LSA client ${lsaClientId} not found`);
  if (!client.googleAdsCustomerId && !client.callrailCompanyId) {
    throw new Error("LSA client is not linked to Google Ads or CallRail");
  }

  const byDate = new Map<string, DayBucket>();
  function bucket(date: string): DayBucket {
    const existing = byDate.get(date);
    if (existing) return existing;
    const created = emptyBucket(date);
    byDate.set(date, created);
    return created;
  }

  let adsJobId: string | null = null;
  let adsError: string | null = null;
  // Non-fatal Google Ads problem to keep on the client row (see
  // costLooksMissing) — CallRail's success path must not clear it.
  let adsWarning: string | null = null;
  // Triggers on googleAdsCustomerId alone — a customer id set without a
  // linked OAuth credential is a real misconfiguration (e.g. the operator
  // typed a customer id but the OAuth attach step never completed), not a
  // "nothing to do here" case. That combination must still produce a
  // recorded, logged failure below rather than silently skipping the
  // client, which is the exact gap this rebuild exists to close.
  if (client.googleAdsCustomerId) {
    adsJobId = await startJob(lsaClientId, "google_ads", triggeredBy);
    try {
      if (!client.googleAdsOauthTokenId) {
        throw new Error(
          "LSA client has a Google Ads customer id but no linked OAuth credential",
        );
      }
      const cred = await db.query.oauthCredentials.findFirst({
        where: eq(oauthCredentials.id, client.googleAdsOauthTokenId),
      });
      if (!cred) throw new Error("OAuth credential row missing");
      const refreshToken = decryptString(cred.refreshTokenEncrypted);

      const [leadRows, costRows] = await Promise.all([
        pullLocalServicesLeads(
          refreshToken,
          client.googleAdsCustomerId,
          client.loginCustomerId ?? undefined,
          opts.fromDate,
          opts.toDate,
        ),
        pullLocalServicesCost(
          refreshToken,
          client.googleAdsCustomerId,
          client.loginCustomerId ?? undefined,
          opts.fromDate,
          opts.toDate,
        ),
      ]);

      // Best-effort: a criterion-pull failure must never fail the LSA sync,
      // which is load-bearing for reporting. An unreadable day is recorded
      // as criteriaAvailable=false rather than skipped — see the column
      // comment on lsa_service_snapshots.
      await captureServiceSnapshots(
        lsaClientId,
        client,
        refreshToken,
        opts.fromDate,
        opts.toDate,
        leadRows,
      );

      for (const r of leadRows) {
        const b = bucket(r.date);
        b.phoneCallCount = r.phoneCallCount;
        b.messageCount = r.messageCount;
        b.bookingCount = r.bookingCount;
        b.chargedCount = r.chargedCount;
        b.statusBreakdown = r.statusBreakdown;
        b.adsFetched = true;
      }
      // An account Google has migrated from Local Services to Performance
      // Max has no LOCAL_SERVICES campaign left, so the cost pull returns
      // zero rows with no error while leads keep coming. Writing that as $0
      // would wipe real stored cost on every re-pulled day. No cost rows at
      // all against charged leads in the same window is never a real $0 —
      // keep stored cost and surface it on the client instead.
      const chargedInWindow = leadRows.reduce((a, r) => a + r.chargedCount, 0);
      const costLooksMissing = costRows.length === 0 && chargedInWindow > 0;
      if (costLooksMissing) {
        console.error(
          `[lsa-sync] no LOCAL_SERVICES cost rows for ${client.name} (${lsaClientId}) ${opts.fromDate}..${opts.toDate} despite ${chargedInWindow} charged leads — stored cost left unchanged (account may have migrated to Performance Max)`,
        );
      } else {
        for (const b of byDate.values()) b.costFetched = true;
        for (const r of costRows) {
          const b = bucket(r.date);
          b.costMicros = r.costMicros;
          b.adsFetched = true;
          b.costFetched = true;
        }
      }

      if (costLooksMissing) {
        adsWarning = `Google Ads returned no Local Services cost for ${opts.fromDate} to ${opts.toDate} despite ${chargedInWindow} charged leads; cost was not updated. The account may have moved to Performance Max.`;
      }
      await db
        .update(lsaClients)
        .set({ lastAdsSyncAt: new Date(), lastSyncError: adsWarning })
        .where(eq(lsaClients.id, lsaClientId));
      await finishJob(adsJobId, "completed", null);
    } catch (err) {
      const msg = stringifyError(err);
      adsError = msg;
      console.error(`[lsa-sync] google_ads failed for lsa_client ${lsaClientId}:`, msg);
      await finishJob(adsJobId, "failed", msg);
      await db
        .update(lsaClients)
        .set({ lastSyncError: msg })
        .where(eq(lsaClients.id, lsaClientId));
    }
  }

  let callrailJobId: string | null = null;
  let callrailError: string | null = null;
  if (client.callrailCompanyId) {
    callrailJobId = await startJob(lsaClientId, "callrail", triggeredBy);
    try {
      const { rows, tagCategories } = await fetchAndBucketLsaCalls(
        client,
        opts.fromDate,
        opts.toDate,
        bucket,
      );

      // True-sign-date correction (see applyTrueSignDateCorrections) —
      // redirects any call whose call_signed_events entry points at a
      // different date than the one it was just bucketed under above.
      // Wrapped in its own try/catch: a failure here must not block the
      // calls-derived data that's already been correctly bucketed (falls
      // back to counting toward each call's own date, same as before this
      // feature existed).
      try {
        await applyTrueSignDateCorrections(
          lsaClientId,
          opts.fromDate,
          opts.toDate,
          rows,
          bucket,
          new Set<string>(),
        );
      } catch (err) {
        console.error(
          `[lsa-sync] signed-date correction failed for lsa_client ${lsaClientId}:`,
          stringifyError(err),
        );
      }

      // Text/message conversations — a separate CallRail resource
      // (/text-messages.json) pullCallsForCompany never touches, so a
      // Signed tag applied to a message conversation was silently
      // uncounted (confirmed real via manual CallRail UI inspection).
      // Wrapped in its own try/catch — a failure here shouldn't block the
      // calls-derived data above from being written, same per-source
      // resilience already applied to the ads-vs-callrail split.
      try {
        const { dailyRollups: messageRollups, conversationRollups } =
          await pullTextMessagesForCompany(
            client.callrailCompanyId,
            opts.fromDate,
            opts.toDate,
            client.signedCaseNameFilters,
            tagCategories,
          );
        for (const r of messageRollups) {
          const b = bucket(r.date);
          const current = b.rollupCounts as Record<string, unknown>;
          // Detect shape from the bucket's OWN current value, not from
          // gmbNameFilters — even a channel-splitting client can have a
          // genuinely flat rollupCounts for a given date (the calls loop
          // above falls back to flat whenever that day's calls matched no
          // channel at all), and queries-call-quality.ts's
          // normalizeLsaBreakdown already reads a flat day as 100% "LSA"
          // at report time. Same detection rule as that function: nested
          // iff some value is itself an object.
          const isNested = Object.values(current).some(
            (v) => v !== null && typeof v === "object",
          );
          if (isNested) {
            // Fold into the "LSA" channel specifically (never GMB/PPC/
            // PMax — a Signed message conversation is an LSA-tracker
            // concept), preserving every other channel key untouched.
            const nested = current as Record<
              string,
              { real: number; junk: number; unclassified: number }
            >;
            const existingLsa = nested.LSA ?? {
              real: 0,
              junk: 0,
              unclassified: 0,
            };
            b.rollupCounts = {
              ...nested,
              LSA: { ...existingLsa, real: existingLsa.real + r.real },
            };

            // tagCategoryBreakdown is ALWAYS the same shape (nested vs
            // flat) as rollupCounts for a given day — see
            // fetchAndBucketLsaCalls above, which sets both from the
            // same condition in lockstep. Folded here the same way, or a
            // Signed message conversation would keep updating
            // rollup_breakdown.real (and now signedCases below) while
            // leaving tag_category_breakdown silently stale — the exact
            // bug this block fixes.
            const nestedLabels = b.tagCategoryBreakdown as Record<
              string,
              Record<string, number>
            >;
            const existingLsaLabels = nestedLabels.LSA ?? {};
            const updatedLsaLabels = { ...existingLsaLabels };
            for (const label of r.labels) {
              updatedLsaLabels[label] = (updatedLsaLabels[label] ?? 0) + 1;
            }
            b.tagCategoryBreakdown = { ...nestedLabels, LSA: updatedLsaLabels };
          } else {
            const flat = current as {
              real?: number;
              junk?: number;
              unclassified?: number;
            };
            b.rollupCounts = {
              real: (flat.real ?? 0) + r.real,
              junk: flat.junk ?? 0,
              unclassified: flat.unclassified ?? 0,
            };

            const flatLabels = { ...(b.tagCategoryBreakdown as Record<string, number>) };
            for (const label of r.labels) {
              flatLabels[label] = (flatLabels[label] ?? 0) + 1;
            }
            b.tagCategoryBreakdown = flatLabels;
          }
          // Messages have no first-time-equivalent concept (same
          // rationale as rollupCounts.real above being unconditional
          // here) — signedCases counts every qualifying conversation,
          // same as it already counts every qualifying call regardless
          // of repeat-caller status.
          b.signedCases += r.real;
          b.callrailFetched = true;
        }

        // "True sign date" approximation for text conversations — purely
        // additive bookkeeping (see lsaTextConversationTagState /
        // textConversationSignedEvents in schema.ts). Own try/catch so a
        // failure here can never affect the message-count merge above,
        // which has already succeeded by this point, or the calls-derived
        // data written outside this try block. Never reads or writes
        // rollup_breakdown/tag_category_breakdown/signed_cases, never
        // touches lsa_leads_daily, and nothing downstream (report queries,
        // web/PDF/email) reads these two tables yet.
        try {
          if (conversationRollups.length > 0) {
            const conversationIds = conversationRollups.map(
              (c) => c.conversationId,
            );
            const existingStates =
              await db.query.lsaTextConversationTagState.findMany({
                where: and(
                  eq(lsaTextConversationTagState.lsaClientId, lsaClientId),
                  inArray(
                    lsaTextConversationTagState.callrailConversationId,
                    conversationIds,
                  ),
                ),
              });
            const priorRollupByConvoId = new Map(
              existingStates.map((s) => [s.callrailConversationId, s.lastRollup]),
            );
            const now = new Date();
            for (const convo of conversationRollups) {
              const priorRollup = priorRollupByConvoId.get(convo.conversationId);
              // Only fire when a prior observation exists AND it wasn't
              // already "real" AND this run's is "real" — a conversation's
              // FIRST-EVER observation (priorRollup undefined) never fires
              // an event, it only seeds state; otherwise a client's first
              // sync (or a wide backfill) would falsely date every
              // already-Signed historical conversation as "signed today".
              if (
                priorRollup !== undefined &&
                priorRollup !== "real" &&
                convo.rollup === "real"
              ) {
                await db
                  .insert(textConversationSignedEvents)
                  .values({
                    lsaClientId,
                    callrailConversationId: convo.conversationId,
                    signedAt: now,
                  })
                  .onConflictDoNothing();
              }
              await db
                .insert(lsaTextConversationTagState)
                .values({
                  lsaClientId,
                  callrailConversationId: convo.conversationId,
                  lastRollup: convo.rollup,
                  updatedAt: now,
                })
                .onConflictDoUpdate({
                  target: [
                    lsaTextConversationTagState.lsaClientId,
                    lsaTextConversationTagState.callrailConversationId,
                  ],
                  set: { lastRollup: convo.rollup, updatedAt: now },
                });
            }
          }
        } catch (err) {
          console.error(
            `[lsa-sync] text-conversation sign-date tracking failed for lsa_client ${lsaClientId}:`,
            stringifyError(err),
          );
        }
      } catch (err) {
        console.error(
          `[lsa-sync] text-message pull failed for lsa_client ${lsaClientId}:`,
          stringifyError(err),
        );
      }

      await db
        .update(lsaClients)
        .set({ lastCallrailSyncAt: new Date(), lastSyncError: adsError ?? adsWarning })
        .where(eq(lsaClients.id, lsaClientId));
      await finishJob(callrailJobId, "completed", null);
    } catch (err) {
      const msg = stringifyError(err);
      callrailError = msg;
      console.error(`[lsa-sync] callrail failed for lsa_client ${lsaClientId}:`, msg);
      await finishJob(callrailJobId, "failed", msg);
      await db
        .update(lsaClients)
        .set({ lastSyncError: msg })
        .where(eq(lsaClients.id, lsaClientId));
    }
  }

  for (const row of byDate.values()) {
    const updateSet: Record<string, unknown> = { ingestedAt: new Date() };
    if (row.adsFetched) {
      updateSet.phoneCallCount = row.phoneCallCount;
      updateSet.messageCount = row.messageCount;
      updateSet.bookingCount = row.bookingCount;
      updateSet.chargedCount = row.chargedCount;
      updateSet.leadStatusBreakdown = row.statusBreakdown;
      if (row.costFetched) updateSet.costMicros = row.costMicros;
    }
    if (row.callrailFetched) {
      updateSet.signedCases = row.signedCases;
      updateSet.tagCategoryBreakdown = row.tagCategoryBreakdown;
      updateSet.rollupBreakdown = row.rollupCounts;
      updateSet.firstTimeCalls = row.firstTimeCalls;
    }

    await db
      .insert(lsaLeadsDaily)
      .values({
        lsaClientId,
        date: row.date,
        phoneCallCount: row.phoneCallCount,
        messageCount: row.messageCount,
        bookingCount: row.bookingCount,
        chargedCount: row.chargedCount,
        leadStatusBreakdown: row.statusBreakdown,
        costMicros: row.costMicros,
        signedCases: row.signedCases,
        tagCategoryBreakdown: row.tagCategoryBreakdown,
        rollupBreakdown: row.rollupCounts,
        firstTimeCalls: row.firstTimeCalls,
      })
      .onConflictDoUpdate({
        target: [lsaLeadsDaily.lsaClientId, lsaLeadsDaily.date],
        set: updateSet,
      });
  }

  if (adsError && callrailError) {
    throw new Error(`google_ads: ${adsError}; callrail: ${callrailError}`);
  }

  return { daysWritten: byDate.size, adsJobId, callrailJobId, adsError, callrailError };
}

// Best-effort sweep across every active LSA client linked to at least one
// source. Per-client errors are caught; the loop continues. A client with
// only one source failing this run is still counted as synced (the other
// source's data did get written) but surfaced in `partialErrors` so it's
// not silently lost — only a client where both sources fail (or the
// client-level sync throws before either source runs) counts as `errored`.
export async function syncAllLsaClients(opts: SyncOpts): Promise<{
  synced: number;
  errored: number;
  errors: Array<{ lsaClientId: string; message: string }>;
  partialErrors: Array<{ lsaClientId: string; message: string }>;
}> {
  const candidates = await db.query.lsaClients.findMany({
    where: and(
      eq(lsaClients.isActive, true),
      sql`(${lsaClients.googleAdsCustomerId} is not null or ${lsaClients.callrailCompanyId} is not null)`,
    ),
  });
  // Clients sync concurrently (not one-at-a-time) so a wide date range
  // (e.g. a multi-month backfill) fans out instead of summing per-client
  // durations — needed to fit within a single serverless request.
  const settled = await Promise.allSettled(
    candidates.map((c) => syncLsaForClient(c.id, opts)),
  );
  let synced = 0;
  let errored = 0;
  const errors: Array<{ lsaClientId: string; message: string }> = [];
  const partialErrors: Array<{ lsaClientId: string; message: string }> = [];
  settled.forEach((s, i) => {
    const c = candidates[i];
    if (s.status === "fulfilled") {
      synced += 1;
      const result = s.value;
      if (result.adsError) {
        partialErrors.push({ lsaClientId: c.id, message: `google_ads: ${result.adsError}` });
      }
      if (result.callrailError) {
        partialErrors.push({ lsaClientId: c.id, message: `callrail: ${result.callrailError}` });
      }
    } else {
      errored += 1;
      const message = stringifyError(s.reason);
      console.error(`[lsa-sync] client ${c.id} failed entirely:`, message);
      errors.push({ lsaClientId: c.id, message });
    }
  });
  return { synced, errored, errors, partialErrors };
}
