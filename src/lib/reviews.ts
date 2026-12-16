import { and, eq, gte, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import { db } from "./db/client";
import {
  clients,
  gbpFetchDiagnostics,
  locationDailyMetrics,
  locations,
  oauthCredentials,
  reviewTakedownAlerts,
  reviews,
} from "./db/schema";
import { buildGbpPlaceIndex, fetchReviews, getAccessToken, GbpHttpError, type GbpPlaceIndex } from "./gbp";

// How long a review has to be continuously absent from a full GBP sweep
// before we treat it as a confirmed takedown (vs. a transient API blip or
// pagination hiccup) and fire an alert. This is elapsed time, not a poll
// count: the poll cron runs every 15 min but only actually checks a location
// when its own pollFrequency interval is due (locations default to "daily"),
// so "4 consecutive 15-min polls" doesn't hold for most locations as
// configured today. Using elapsed time means detection latency is simply
// bounded by whatever cadence a location is polled at — for an hourly
// location that's ~1-2 poll cycles; for a daily one, effectively the next
// poll after this window has passed.
export const TAKEDOWN_CONFIRM_MINUTES = 60;

// Review-velocity guard: a location that hasn't picked up a new, still-live
// review in at least this many days is flagged as "not getting reviews." The
// client expectation for these (mostly law-firm) profiles is a steady review
// drip; a full week of silence is the point where someone should nudge the
// client's review-request flow. Measured from the newest *live* review's
// post date (a review that was itself taken down doesn't count as recent
// activity), not from when we started tracking. A location with no reviews at
// all is deliberately NOT flagged by this rule — there's no last-review date
// to measure a gap from, and brand-new/never-reviewed listings would only
// create onboarding noise; they already read as "0 reviews" everywhere else.
export const REVIEW_STALE_DAYS = 7;

// Mapping from a location's pollFrequency to how long to wait before the
// next successful poll. "manual" is used by listLocationsDueForPolling to
// exclude a location from automatic polling entirely.
export const POLL_INTERVAL_MINUTES: Record<string, number> = {
  hourly: 60,
  daily: 60 * 24,
  weekly: 60 * 24 * 7,
};

export function nextSuccessPollDate(
  frequency: string,
  from: Date = new Date(),
): Date {
  const minutes = POLL_INTERVAL_MINUTES[frequency] ?? POLL_INTERVAL_MINUTES.daily;
  return new Date(from.getTime() + minutes * 60_000);
}

// Capped exponential backoff for consecutive failures. Tuned to the 15-min
// cron cadence: first retry happens in the next slot, then we back off so we
// don't hammer GBP for a persistent failure (e.g. wrong Google account
// connected, expired refresh token).
const BACKOFF_MINUTES = [15, 30, 60, 120, 240, 480, 1440];
export function nextFailurePollDate(
  consecutiveFailures: number,
  from: Date = new Date(),
): Date {
  const idx = Math.min(Math.max(consecutiveFailures, 1), BACKOFF_MINUTES.length) - 1;
  return new Date(from.getTime() + BACKOFF_MINUTES[idx] * 60_000);
}

// Alert once a location's poll has failed this many times in a row — not on
// every failure, since backoff already retries on its own and most failures
// self-heal within a cycle or two. Callers check justCrossedAlertThreshold
// (true only the poll where the count first reaches this) so a location
// stuck failing for days doesn't re-alert on every subsequent attempt.
export const POLL_FAILURE_ALERT_THRESHOLD = 3;

export class LocationPollError extends Error {
  constructor(
    message: string,
    public readonly locationId: string,
    public readonly locationName: string,
    public readonly clientName: string,
    public readonly consecutiveFailures: number,
    public readonly justCrossedAlertThreshold: boolean,
  ) {
    super(message);
    this.name = "LocationPollError";
  }
}

export type ConfirmedTakedown = {
  reviewId: string;
  rating: number;
  reviewerName: string | null;
  text: string | null;
  reviewCreatedAt: Date;
  lastSeenAt: Date;
  detectedMissingAt: Date;
  clientName: string;
  // The business's public Google Maps listing — not a link to the review
  // itself (GBP's v4 reviews API exposes no per-review URL). Null for
  // locations onboarded before this field existed; there's no backfill job.
  mapsUrl: string | null;
};

// Emitted the single poll a location first crosses REVIEW_STALE_DAYS of review
// silence (not on subsequent polls while it stays stale — reviewStaleAlertedAt
// gates that). The cron turns this into one Slack alert.
export type StaleReviewFlag = {
  locationId: string;
  locationName: string;
  clientName: string;
  lastReviewAt: Date;
  daysSinceLastReview: number;
  reviewCount: number;
  mapsUrl: string | null;
};

// One scan of every listing the login can see is enough for a whole cron run:
// the cron polls locations one after another inside a 60s limit, and the stale
// ones tend to fail together. Keyed by credential, short-lived.
const PLACE_INDEX_TTL_MS = 10 * 60_000;
const placeIndexCache = new Map<string, { at: number; index: Promise<GbpPlaceIndex> }>();

function placeIndexFor(credentialId: string, refreshTokenEncrypted: string): Promise<GbpPlaceIndex> {
  const hit = placeIndexCache.get(credentialId);
  if (hit && Date.now() - hit.at < PLACE_INDEX_TTL_MS) return hit.index;
  const index = getAccessToken(refreshTokenEncrypted).then(buildGbpPlaceIndex);
  placeIndexCache.set(credentialId, { at: Date.now(), index });
  index.catch(() => placeIndexCache.delete(credentialId));
  return index;
}

// The reviews endpoint answered 404 for the account/location pair we saved at
// connect time. Google moves listings between accounts and location groups,
// so look the place up again under the same login. Returns the new pair, or
// throws an error that says what's actually wrong (it becomes lastPollError).
async function relinkGbpLocation(
  location: { id: string; name: string; placeId: string; gbpAccountId: string; gbpLocationId: string },
  credential: { id: string; refreshTokenEncrypted: string },
): Promise<{ accountId: string; locationId: string }> {
  const index = await placeIndexFor(credential.id, credential.refreshTokenEncrypted);
  const match = index.byPlaceId.get(location.placeId);
  if (!match) {
    if (index.failedAccounts.length > 0) {
      throw new Error(
        `GBP listing not found (404), and ${index.failedAccounts.length} of the connected login's accounts couldn't be listed to look for it. Try again later.`,
      );
    }
    throw new Error(
      "GBP listing not found (404): the connected Google login no longer manages this place. Reconnect Google Business Profile with a login that manages it.",
    );
  }
  if (match.accountId === location.gbpAccountId && match.locationId === location.gbpLocationId) {
    throw new Error(
      `GBP reviews returned 404 although the connected login still lists this place at accounts/${match.accountId}/locations/${match.locationId}.`,
    );
  }
  const other = await db.query.locations.findFirst({
    where: and(
      eq(locations.gbpLocationId, match.locationId),
      ne(locations.id, location.id),
      eq(locations.status, "active"),
    ),
    columns: { name: true },
  });
  if (other) {
    throw new Error(
      `GBP listing moved to locations/${match.locationId}, which is already tracked as "${other.name}". This location looks like a duplicate.`,
    );
  }
  await db
    .update(locations)
    .set({ gbpAccountId: match.accountId, gbpLocationId: match.locationId })
    .where(eq(locations.id, location.id));
  console.info("[reviews] relinked GBP location after 404", {
    locationId: location.id,
    from: `${location.gbpAccountId}/${location.gbpLocationId}`,
    to: `${match.accountId}/${match.locationId}`,
  });
  return match;
}

export async function pollReviewsForLocation(locationId: string): Promise<{
  ingested: number;
  newLowRated: Array<{
    rating: number;
    reviewerName: string | null;
    text: string | null;
    reviewCreatedAt: string;
  }>;
  confirmedTakedowns: ConfirmedTakedown[];
  staleReviewFlag: StaleReviewFlag | null;
}> {
  const location = await db.query.locations.findFirst({
    where: eq(locations.id, locationId),
  });
  if (!location) throw new Error(`Location ${locationId} not found`);

  try {
    if (!location.gbpOauthTokenId || !location.gbpAccountId || !location.gbpLocationId) {
      throw new Error(`Location not fully connected to Google Business Profile`);
    }
    const cred = await db.query.oauthCredentials.findFirst({
      where: eq(oauthCredentials.id, location.gbpOauthTokenId),
    });
    if (!cred) throw new Error(`Missing OAuth credential for this location`);

    // fullSweep: true is what makes takedown detection possible at all — it
    // fetches every review GBP currently returns instead of only what
    // changed since the last poll (see fetchReviews' fullSweep doc). At this
    // scale (~30 locations, typically <50 reviews each) that's still
    // usually a single API page per location. Always a full sweep: an
    // incremental updatedSince fetch would never resurface a review that's
    // still there but unchanged, so we'd never notice it was seen.
    //
    // A 404 means the account/location pair saved at connect time is stale
    // (Google moved the listing); relinkGbpLocation finds it again by placeId.
    let gbpAccountId = location.gbpAccountId;
    let gbpLocationId = location.gbpLocationId;
    const sweep = () =>
      fetchReviews({
        accountId: gbpAccountId,
        locationId: gbpLocationId,
        refreshTokenEncrypted: cred.refreshTokenEncrypted,
        fullSweep: true,
      });

    let first: Awaited<ReturnType<typeof fetchReviews>>;
    try {
      first = await sweep();
    } catch (err) {
      if (!(err instanceof GbpHttpError && err.status === 404)) throw err;
      ({ accountId: gbpAccountId, locationId: gbpLocationId } = await relinkGbpLocation(
        { ...location, gbpAccountId, gbpLocationId },
        cred,
      ));
      first = await sweep();
    }
    const { reviews: fresh, pageDiagnostics } = first;

    // Retry-and-merge: Google's legacy v4 API has shown genuine read
    // inconsistency across separate calls for the same location — two
    // complete, successfully-paginated sweeps seconds apart can return
    // meaningfully different totals, each internally consistent with its
    // own pagination signals (confirmed via gbp_fetch_diagnostics, Sept
    // 2026 — e.g. WorkInjuryRights.com: 50+50+15 vs 50+18 minutes apart,
    // both correctly reporting no further pages). Google drops real
    // reviews rather than fabricating fake ones, so a union of two
    // independent reads is provably more complete than either alone. Only
    // retries when the first sweep looks short relative to what we already
    // trust as active, so the extra API cost is paid only when there's a
    // concrete reason to suspect one — not on every poll.
    const [{ count: activeCountBefore }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(reviews)
      .where(and(eq(reviews.locationId, locationId), isNull(reviews.missingSinceAt)));

    if (fresh.length < activeCountBefore) {
      const retry = await fetchReviews({
        accountId: gbpAccountId,
        locationId: gbpLocationId,
        refreshTokenEncrypted: cred.refreshTokenEncrypted,
        fullSweep: true,
      });
      const seenIds = new Set(fresh.map((r) => r.reviewId));
      for (const r of retry.reviews) {
        if (!seenIds.has(r.reviewId)) {
          fresh.push(r);
          seenIds.add(r.reviewId);
        }
      }
      pageDiagnostics.push(...retry.pageDiagnostics);
    }

    const now = new Date();

    // TEMPORARY — see gbpFetchDiagnostics in schema.ts. Persisted for every
    // sweep, not just suspicious ones, so we can see what a normal sweep
    // looks like too (page counts, headers) for comparison once an
    // incomplete one shows up.
    if (pageDiagnostics.length > 0) {
      await db.insert(gbpFetchDiagnostics).values(
        pageDiagnostics.map((d) => ({
          locationId,
          gbpAccountId: gbpAccountId,
          fetchedAt: now,
          pageNumber: d.pageNumber,
          pageReviewCount: d.pageReviewCount,
          hasNextPageToken: d.hasNextPageToken,
          responseStatus: d.responseStatus,
          responseHeaders: d.responseHeaders,
        })),
      );
    }

    const newLowRated: Array<{
      rating: number;
      reviewerName: string | null;
      text: string | null;
      reviewCreatedAt: string;
    }> = [];

    const freshIds = fresh.map((r) => r.reviewId);

    for (const r of fresh) {
      const existing = await db.query.reviews.findFirst({
        where: eq(reviews.gbpReviewId, r.reviewId),
      });
      if (existing) {
        await db
          .update(reviews)
          .set({
            rating: r.rating,
            text: r.text,
            updatedAt: new Date(r.updatedAt),
            replyText: r.reply?.text ?? null,
            repliedAt: r.reply ? new Date(r.reply.updatedAt) : null,
            lastSeenAt: now,
            missingSinceAt: null,
          })
          .where(eq(reviews.id, existing.id));
      } else {
        await db.insert(reviews).values({
          locationId,
          gbpReviewId: r.reviewId,
          rating: r.rating,
          text: r.text,
          reviewerName: r.reviewerName,
          reviewerPhotoUrl: r.reviewerPhotoUrl,
          createdAt: new Date(r.createdAt),
          updatedAt: new Date(r.updatedAt),
          replyText: r.reply?.text ?? null,
          repliedAt: r.reply ? new Date(r.reply.updatedAt) : null,
          lastSeenAt: now,
        });
        if (r.rating <= 3) {
          newLowRated.push({
            rating: r.rating,
            reviewerName: r.reviewerName,
            text: r.text,
            reviewCreatedAt: r.createdAt,
          });
        }
      }
    }

    const { confirmed: rawTakedowns, partialSweepDetected, partialSweepDetail } =
      await detectAndConfirmTakedowns({
        locationId,
        clientId: location.clientId,
        freshIds,
        now,
      });
    // Resolved at most once, shared by the takedown and stale-review payloads
    // below so a poll that produces both doesn't look the client up twice.
    let clientName: string | null = null;
    const resolveClientName = async (): Promise<string> => {
      if (clientName === null) {
        const clientRow = await db.query.clients.findFirst({
          where: eq(clients.id, location.clientId),
          columns: { name: true },
        });
        clientName = clientRow?.name ?? "Unknown client";
      }
      return clientName;
    };

    let confirmedTakedowns: ConfirmedTakedown[] = [];
    if (rawTakedowns.length > 0) {
      const name = await resolveClientName();
      confirmedTakedowns = rawTakedowns.map((t) => ({
        ...t,
        clientName: name,
        mapsUrl: location.placeGoogleMapsUri,
      }));
    }

    // Recompute today's aggregates first — this is where the newest live
    // review's date comes from — then decide the stale-review flag from it.
    const metrics = await upsertDailyMetricsForToday(locationId);

    // isStale: a location that has at least one live review, whose newest one
    // is REVIEW_STALE_DAYS or more old. Measured straight off lastReviewAt
    // rather than the floored daysSinceLastReview so the week boundary is
    // exact. reviewStaleAlertedAt gates the Slack alert to once per episode:
    // set it the first stale poll (and hand the cron a flag to post), clear it
    // the poll a fresh review brings the location back under the threshold.
    const staleCutoff = new Date(now.getTime() - REVIEW_STALE_DAYS * 86_400_000);
    const isStale =
      metrics.reviewCount > 0 &&
      metrics.lastReviewAt !== null &&
      metrics.lastReviewAt <= staleCutoff;
    const wasFlagged = location.reviewStaleAlertedAt !== null;
    let staleReviewFlag: StaleReviewFlag | null = null;
    // undefined = leave reviewStaleAlertedAt untouched; a value writes it.
    let reviewStaleAlertedAtUpdate: Date | null | undefined = undefined;
    if (isStale && !wasFlagged) {
      reviewStaleAlertedAtUpdate = now;
      staleReviewFlag = {
        locationId,
        locationName: location.name,
        clientName: await resolveClientName(),
        lastReviewAt: metrics.lastReviewAt!,
        daysSinceLastReview: metrics.daysSinceLastReview ?? REVIEW_STALE_DAYS,
        reviewCount: metrics.reviewCount,
        mapsUrl: location.placeGoogleMapsUri,
      };
    } else if (!isStale && wasFlagged) {
      reviewStaleAlertedAtUpdate = null;
    }

    await db
      .update(locations)
      .set({
        lastPolledAt: now,
        lastPollError: null,
        lastPollErrorAt: null,
        consecutivePollFailures: 0,
        nextPollAfter: nextSuccessPollDate(location.pollFrequency, now),
        ...(reviewStaleAlertedAtUpdate !== undefined
          ? { reviewStaleAlertedAt: reviewStaleAlertedAtUpdate }
          : {}),
        // partialSweepCount is cumulative — never reset here, only bumped
        // when this specific poll actually tripped the guard, so it answers
        // "how often has this ever fired" without needing Cloud Console.
        ...(partialSweepDetected
          ? {
              partialSweepCount: location.partialSweepCount + 1,
              lastPartialSweepAt: now,
              lastPartialSweepDetail: partialSweepDetail,
            }
          : {}),
      })
      .where(eq(locations.id, locationId));

    return { ingested: fresh.length, newLowRated, confirmedTakedowns, staleReviewFlag };
  } catch (err) {
    const now = new Date();
    const nextFailures = location.consecutivePollFailures + 1;
    await db
      .update(locations)
      .set({
        lastPollError: (err as Error).message,
        lastPollErrorAt: now,
        consecutivePollFailures: nextFailures,
        nextPollAfter: nextFailurePollDate(nextFailures, now),
      })
      .where(eq(locations.id, locationId));

    const justCrossedAlertThreshold =
      location.consecutivePollFailures < POLL_FAILURE_ALERT_THRESHOLD &&
      nextFailures >= POLL_FAILURE_ALERT_THRESHOLD;

    // Client name is only needed for the alert payload, so only look it up
    // on the (rare) poll that actually crosses the threshold.
    let clientName = "";
    if (justCrossedAlertThreshold) {
      const clientRow = await db.query.clients.findFirst({
        where: eq(clients.id, location.clientId),
        columns: { name: true },
      });
      clientName = clientRow?.name ?? "Unknown client";
    }

    throw new LocationPollError(
      (err as Error).message,
      locationId,
      location.name,
      clientName,
      nextFailures,
      justCrossedAlertThreshold,
    );
  }
}

// Diffs this poll's full sweep against what we have stored for the location,
// marks reviews that dropped out as missing (or clears that flag if they
// reappeared), and returns any review that just crossed the confirmation
// threshold for the first time — i.e. newly confirmed takedowns this poll,
// not ones already confirmed on a prior poll.
async function detectAndConfirmTakedowns({
  locationId,
  clientId,
  freshIds,
  now,
}: {
  locationId: string;
  clientId: string;
  freshIds: string[];
  now: Date;
}): Promise<{
  confirmed: Omit<ConfirmedTakedown, "clientName" | "mapsUrl">[];
  partialSweepDetected: boolean;
  partialSweepDetail: string | null;
}> {
  const activeBefore = await db.query.reviews.findMany({
    where: and(eq(reviews.locationId, locationId), isNull(reviews.missingSinceAt)),
    columns: { id: true, gbpReviewId: true },
  });

  // Defensive: a sweep can come back from Google with res.ok === true (no
  // thrown error, so this never shows up as a poll failure) while still
  // silently returning fewer reviews than actually exist — confirmed in
  // production Sept 2026: dozens of reviews across unrelated locations got
  // marked missing (and some confirmed as false-positive "takedowns") from
  // sweeps that quietly came back short, including on locations small enough
  // that pagination wasn't even involved. A drop has to clear BOTH a
  // percentage and an absolute-count bar to count as suspicious — percentage
  // alone over-triggers on small locations (losing 1 of 4 reviews is 25%),
  // absolute count alone over-triggers on large ones (losing 5 of 500 is
  // noise). The old "completely empty" check is kept as an unconditional
  // special case since it protects locations with too few reviews (<=3) for
  // the percentage+count combination to ever trip on a total wipeout.
  const PARTIAL_SWEEP_DROP_PCT = 0.15;
  const PARTIAL_SWEEP_MIN_ABSOLUTE = 3;
  const droppedCount = activeBefore.length - freshIds.length;
  const suspiciousEmptySweep = freshIds.length === 0 && activeBefore.length > 0;
  const suspiciousPartialSweep =
    suspiciousEmptySweep ||
    (activeBefore.length > 0 &&
      freshIds.length < activeBefore.length * (1 - PARTIAL_SWEEP_DROP_PCT) &&
      droppedCount > PARTIAL_SWEEP_MIN_ABSOLUTE);

  let partialSweepDetail: string | null = null;
  if (suspiciousPartialSweep) {
    const dropPct = Math.round((droppedCount / activeBefore.length) * 100);
    partialSweepDetail = `Sweep returned ${freshIds.length} of ${activeBefore.length} previously-active reviews (${dropPct}% drop) — missing-detection skipped this poll`;
  } else {
    const freshIdSet = new Set(freshIds);
    const stillMissingIds = activeBefore
      .filter((r) => !freshIdSet.has(r.gbpReviewId))
      .map((r) => r.id);
    if (stillMissingIds.length > 0) {
      await db
        .update(reviews)
        .set({ missingSinceAt: now })
        .where(inArray(reviews.id, stillMissingIds));
    }
  }

  const confirmThreshold = new Date(now.getTime() - TAKEDOWN_CONFIRM_MINUTES * 60_000);
  const candidates = await db.query.reviews.findMany({
    where: and(
      eq(reviews.locationId, locationId),
      isNotNull(reviews.missingSinceAt),
      lte(reviews.missingSinceAt, confirmThreshold),
    ),
  });

  const confirmed: Omit<ConfirmedTakedown, "clientName" | "mapsUrl">[] = [];
  for (const r of candidates) {
    const [inserted] = await db
      .insert(reviewTakedownAlerts)
      .values({
        reviewId: r.id,
        locationId,
        clientId,
        rating: r.rating,
        text: r.text,
        reviewerName: r.reviewerName,
        reviewCreatedAt: r.createdAt,
        lastSeenAt: r.lastSeenAt,
        detectedMissingAt: r.missingSinceAt!,
      })
      // where must exactly match the partial index's predicate
      // (review_takedown_alerts_active_review_idx in schema.ts) for
      // Postgres to associate this ON CONFLICT with that specific index —
      // otherwise a plain `target` alone won't match a partial unique index.
      .onConflictDoNothing({
        target: reviewTakedownAlerts.reviewId,
        where: sql`${reviewTakedownAlerts.status} <> 'resolved'`,
      })
      .returning();
    if (inserted) {
      confirmed.push({
        reviewId: r.id,
        rating: r.rating,
        reviewerName: r.reviewerName,
        text: r.text,
        reviewCreatedAt: r.createdAt,
        lastSeenAt: r.lastSeenAt,
        detectedMissingAt: r.missingSinceAt!,
      });
    }
  }
  return { confirmed, partialSweepDetected: suspiciousPartialSweep, partialSweepDetail };
}

export async function upsertDailyMetricsForToday(locationId: string): Promise<{
  lastReviewAt: Date | null;
  daysSinceLastReview: number | null;
  reviewCount: number;
}> {
  const today = new Date().toISOString().slice(0, 10);
  const cutoff30 = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const cutoff90 = new Date(Date.now() - 90 * 86_400_000).toISOString();

  const agg = await db
    .select({
      avg: sql<number | null>`avg(${reviews.rating})`,
      count: sql<number>`count(${reviews.id})::int`,
      last: sql<Date | null>`max(${reviews.createdAt})`,
    })
    .from(reviews)
    .where(and(eq(reviews.locationId, locationId), isNull(reviews.missingSinceAt)));

  const last30 = await db
    .select({ count: sql<number>`count(${reviews.id})::int` })
    .from(reviews)
    .where(
      and(
        eq(reviews.locationId, locationId),
        gte(reviews.createdAt, new Date(cutoff30)),
        isNull(reviews.missingSinceAt),
      ),
    );

  const last90 = await db
    .select({ count: sql<number>`count(${reviews.id})::int` })
    .from(reviews)
    .where(
      and(
        eq(reviews.locationId, locationId),
        gte(reviews.createdAt, new Date(cutoff90)),
        isNull(reviews.missingSinceAt),
      ),
    );

  const lastReviewAt = agg[0]?.last ?? null;
  const daysSinceLastReview = lastReviewAt
    ? Math.floor((Date.now() - new Date(lastReviewAt).getTime()) / 86_400_000)
    : null;

  await db
    .insert(locationDailyMetrics)
    .values({
      locationId,
      metricDate: today,
      rating: agg[0]?.avg !== null && agg[0]?.avg !== undefined ? Number(agg[0].avg).toFixed(1) : null,
      reviewCount: agg[0]?.count ?? 0,
      reviewsLast30d: last30[0]?.count ?? 0,
      reviewsLast90d: last90[0]?.count ?? 0,
      daysSinceLastReview,
    })
    .onConflictDoUpdate({
      target: [locationDailyMetrics.locationId, locationDailyMetrics.metricDate],
      set: {
        rating:
          agg[0]?.avg !== null && agg[0]?.avg !== undefined ? Number(agg[0].avg).toFixed(1) : null,
        reviewCount: agg[0]?.count ?? 0,
        reviewsLast30d: last30[0]?.count ?? 0,
        reviewsLast90d: last90[0]?.count ?? 0,
        daysSinceLastReview,
      },
    });

  return {
    lastReviewAt: lastReviewAt ? new Date(lastReviewAt) : null,
    daysSinceLastReview,
    reviewCount: agg[0]?.count ?? 0,
  };
}
