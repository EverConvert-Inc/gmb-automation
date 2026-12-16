import { and, desc, eq, gte, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { db } from "./db/client";
import {
  clients,
  gridConfigs,
  locationDailyMetrics,
  locationPerformanceDaily,
  locations,
  oauthCredentials,
  ppcAdsDaily,
  ppcCallrailDaily,
  ppcCampaigns,
  ppcClients,
  reviewTakedownAlerts,
  reviews,
  scanPoints,
  scans,
  serpRankings,
  trackedKeywords,
} from "./db/schema";
import { detectCity, stripTrailingSlash } from "./dataforseo";
import { PERFORMANCE_METRICS, type PerformanceMetric } from "./gbp";
import { costPerSignedCase, groupByState, type StateGroup } from "./report-grouping";

export type Velocity = { this30: number; prior30: number };

function velocityCutoffs() {
  const now = Date.now();
  return {
    cutoff30: new Date(now - 30 * 86_400_000),
    cutoff60: new Date(now - 60 * 86_400_000),
  };
}

export type ClientRow = {
  id: string;
  name: string;
  slug: string;
  status: string;
  locationCount: number;
  weightedRating: number | null;
  totalReviews: number;
  velocity: Velocity;
  lastScanAt: Date | null;
  lastScanLocationName: string | null;
};

export async function listClientsWithRollup(): Promise<ClientRow[]> {
  // Multiple small aggregates instead of one big join: a multi-join with
  // reviews AND scans was producing a Cartesian product that inflated
  // totalReviews, and a single-pass correlated-subquery rewrite tripped
  // Postgres' "column reference id is ambiguous" check inside the nested
  // SELECTs. Splitting these out is safe and cheap.
  const baseClients = await db
    .select({
      id: clients.id,
      name: clients.name,
      slug: clients.slug,
      status: clients.status,
    })
    .from(clients)
    .orderBy(clients.name);
  if (baseClients.length === 0) return [];

  // isNull(missingSinceAt) also keeps the left join's "no matching review"
  // rows (all-null), since that row's missingSinceAt is null too — so
  // locations with zero (or zero currently-active) reviews still show up
  // with a 0 count instead of dropping out of the aggregate entirely.
  const reviewAgg = await db
    .select({
      clientId: locations.clientId,
      locationCount: sql<number>`count(distinct ${locations.id})::int`.as("loc_count"),
      ratingSum: sql<number>`coalesce(sum(${reviews.rating}), 0)::int`.as("rating_sum"),
      totalReviews: sql<number>`count(${reviews.id})::int`.as("total_reviews"),
    })
    .from(locations)
    .leftJoin(reviews, eq(reviews.locationId, locations.id))
    .where(isNull(reviews.missingSinceAt))
    .groupBy(locations.clientId);

  const { cutoff30, cutoff60 } = velocityCutoffs();
  const cutoff30Iso = cutoff30.toISOString();
  const cutoff60Iso = cutoff60.toISOString();
  const velocityAgg = await db
    .select({
      clientId: locations.clientId,
      this30: sql<number>`count(*) filter (where ${reviews.createdAt} >= ${cutoff30Iso})::int`.as("this_30"),
      prior30: sql<number>`count(*) filter (where ${reviews.createdAt} >= ${cutoff60Iso} and ${reviews.createdAt} < ${cutoff30Iso})::int`.as("prior_30"),
    })
    .from(locations)
    .leftJoin(reviews, eq(reviews.locationId, locations.id))
    .where(isNull(reviews.missingSinceAt))
    .groupBy(locations.clientId);

  // Most-recent completed scan per client, with the location's name. Fetch
  // raw + dedupe client-side because Drizzle's typed builder doesn't have
  // first-class DISTINCT ON.
  const scanRows = await db
    .select({
      clientId: locations.clientId,
      locationName: locations.name,
      completedAt: scans.completedAt,
    })
    .from(scans)
    .innerJoin(locations, eq(locations.id, scans.locationId))
    .where(sql`${scans.completedAt} IS NOT NULL`)
    .orderBy(desc(scans.completedAt));

  const reviewMap = new Map(reviewAgg.map((r) => [r.clientId, r]));
  const velocityMap = new Map(velocityAgg.map((v) => [v.clientId, v]));
  const lastScanMap = new Map<string, { completedAt: Date; locationName: string }>();
  for (const s of scanRows) {
    if (!s.completedAt) continue;
    if (!lastScanMap.has(s.clientId)) {
      lastScanMap.set(s.clientId, {
        completedAt: s.completedAt,
        locationName: s.locationName,
      });
    }
  }

  return baseClients.map((c) => {
    const r = reviewMap.get(c.id);
    const v = velocityMap.get(c.id);
    const lastScan = lastScanMap.get(c.id);
    const totalReviews = r?.totalReviews ?? 0;
    return {
      id: c.id,
      name: c.name,
      slug: c.slug,
      status: c.status,
      locationCount: r?.locationCount ?? 0,
      weightedRating: totalReviews > 0 ? (r?.ratingSum ?? 0) / totalReviews : null,
      totalReviews,
      velocity: { this30: v?.this30 ?? 0, prior30: v?.prior30 ?? 0 },
      lastScanAt: lastScan?.completedAt ?? null,
      lastScanLocationName: lastScan?.locationName ?? null,
    };
  });
}

export type LocationCardRow = {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  rating: number | null;
  reviewCount: number;
  daysSinceLastReview: number | null;
  velocity: Velocity;
  gbpConnected: boolean;
  placeWebsiteUri: string | null;
  placeRating: number | null;
  placeReviewCount: number | null;
  placeGoogleMapsUri: string | null;
  latestScan: { id: string; completedAt: Date | null; arp: number | null; solv: number | null } | null;
};

export async function getClientBySlug(slug: string) {
  return db.query.clients.findFirst({ where: eq(clients.slug, slug) });
}

export async function listLocationsForClient(clientId: string): Promise<LocationCardRow[]> {
  const locs = await db.query.locations.findMany({
    where: eq(locations.clientId, clientId),
    orderBy: (cols, ops) => ops.asc(cols.name),
  });

  const { cutoff30, cutoff60 } = velocityCutoffs();
  const cutoff30Iso = cutoff30.toISOString();
  const cutoff60Iso = cutoff60.toISOString();

  return Promise.all(
    locs.map(async (l) => {
      const reviewAgg = await db
        .select({
          rating: sql<number | null>`avg(${reviews.rating})`,
          count: sql<number>`count(${reviews.id})::int`,
          last: sql<Date | null>`max(${reviews.createdAt})`,
          this30: sql<number>`count(*) filter (where ${reviews.createdAt} >= ${cutoff30Iso})::int`,
          prior30: sql<number>`count(*) filter (where ${reviews.createdAt} >= ${cutoff60Iso} and ${reviews.createdAt} < ${cutoff30Iso})::int`,
        })
        .from(reviews)
        .where(and(eq(reviews.locationId, l.id), isNull(reviews.missingSinceAt)));

      const lastReview = reviewAgg[0]?.last ?? null;
      const daysSinceLastReview = lastReview
        ? Math.floor((Date.now() - new Date(lastReview).getTime()) / 86_400_000)
        : null;

      const latestScan = await db.query.scans.findFirst({
        where: and(eq(scans.locationId, l.id), eq(scans.status, "completed")),
        orderBy: (cols, ops) => ops.desc(cols.completedAt),
      });

      let arp: number | null = null;
      let solv: number | null = null;
      if (latestScan) {
        const points = await db
          .select({
            rank: scanPoints.rank,
          })
          .from(scanPoints)
          .where(eq(scanPoints.scanId, latestScan.id));
        const ranked = points.filter((p) => p.rank !== null && (p.rank as number) > 0);
        const top3 = ranked.filter((p) => (p.rank as number) <= 3).length;
        arp = ranked.length
          ? ranked.reduce((a, p) => a + (p.rank as number), 0) / ranked.length
          : null;
        solv = points.length ? (top3 / points.length) * 100 : null;
      }

      return {
        id: l.id,
        name: l.name,
        address: l.address,
        lat: Number(l.lat),
        lng: Number(l.lng),
        rating: reviewAgg[0]?.rating ? Number(reviewAgg[0].rating) : null,
        reviewCount: reviewAgg[0]?.count ?? 0,
        daysSinceLastReview,
        velocity: {
          this30: reviewAgg[0]?.this30 ?? 0,
          prior30: reviewAgg[0]?.prior30 ?? 0,
        },
        gbpConnected: l.gbpOauthTokenId !== null,
        placeWebsiteUri: l.placeWebsiteUri,
        placeRating: l.placeRating != null ? Number(l.placeRating) : null,
        placeReviewCount: l.placeReviewCount,
        placeGoogleMapsUri: l.placeGoogleMapsUri,
        latestScan: latestScan
          ? {
              id: latestScan.id,
              completedAt: latestScan.completedAt,
              arp,
              solv,
            }
          : null,
      };
    }),
  );
}

export async function getLocationReviewStats(locationId: string): Promise<{
  this30: number;
  prior30: number;
  this90: number;
  daysSinceLastReview: number | null;
}> {
  const { cutoff30, cutoff60 } = velocityCutoffs();
  const cutoff90 = new Date(Date.now() - 90 * 86_400_000);
  const cutoff30Iso = cutoff30.toISOString();
  const cutoff60Iso = cutoff60.toISOString();
  const cutoff90Iso = cutoff90.toISOString();
  const [row] = await db
    .select({
      this30: sql<number>`count(*) filter (where ${reviews.createdAt} >= ${cutoff30Iso})::int`,
      prior30: sql<number>`count(*) filter (where ${reviews.createdAt} >= ${cutoff60Iso} and ${reviews.createdAt} < ${cutoff30Iso})::int`,
      this90: sql<number>`count(*) filter (where ${reviews.createdAt} >= ${cutoff90Iso})::int`,
      lastAt: sql<Date | null>`max(${reviews.createdAt})`,
    })
    .from(reviews)
    .where(and(eq(reviews.locationId, locationId), isNull(reviews.missingSinceAt)));
  const lastAt = row?.lastAt ?? null;
  const daysSinceLastReview = lastAt
    ? Math.floor((Date.now() - new Date(lastAt).getTime()) / 86_400_000)
    : null;
  return {
    this30: row?.this30 ?? 0,
    prior30: row?.prior30 ?? 0,
    this90: row?.this90 ?? 0,
    daysSinceLastReview,
  };
}

export async function getLocationWeeklyReviews(
  locationId: string,
  weeks = 12,
): Promise<Array<{ weekStart: string; count: number }>> {
  const cutoff = new Date(Date.now() - weeks * 7 * 86_400_000);
  const rows = await db
    .select({
      weekStart: sql<string>`to_char(date_trunc('week', ${reviews.createdAt}), 'YYYY-MM-DD')`,
      count: sql<number>`count(*)::int`,
    })
    .from(reviews)
    .where(
      and(
        eq(reviews.locationId, locationId),
        gte(reviews.createdAt, cutoff),
        isNull(reviews.missingSinceAt),
      ),
    )
    .groupBy(sql`date_trunc('week', ${reviews.createdAt})`)
    .orderBy(sql`date_trunc('week', ${reviews.createdAt})`);

  const byKey = new Map(rows.map((r) => [r.weekStart, r.count]));
  const today = new Date();
  const todayUtc = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
  const dow = todayUtc.getUTCDay();
  const daysToMonday = (dow + 6) % 7;
  const currentMonday = new Date(todayUtc);
  currentMonday.setUTCDate(todayUtc.getUTCDate() - daysToMonday);

  const out: Array<{ weekStart: string; count: number }> = [];
  for (let i = weeks - 1; i >= 0; i--) {
    const d = new Date(currentMonday);
    d.setUTCDate(currentMonday.getUTCDate() - i * 7);
    const key = d.toISOString().slice(0, 10);
    out.push({ weekStart: key, count: byKey.get(key) ?? 0 });
  }
  return out;
}

export async function getLocationWithLatestScan(locationId: string) {
  const location = await db.query.locations.findFirst({
    where: eq(locations.id, locationId),
  });
  if (!location) return null;

  const latestScan = await db.query.scans.findFirst({
    where: eq(scans.locationId, location.id),
    orderBy: (cols, ops) => ops.desc(cols.startedAt),
  });

  const points = latestScan
    ? await db.query.scanPoints.findMany({
        where: eq(scanPoints.scanId, latestScan.id),
      })
    : [];

  const completedPoints = points.filter(
    (p) => p.status === "completed" || p.status === "errored",
  ).length;

  const recentReviews = await db.query.reviews.findMany({
    where: and(eq(reviews.locationId, location.id), isNull(reviews.missingSinceAt)),
    orderBy: desc(reviews.createdAt),
  });

  const reviewAgg = await db
    .select({
      rating: sql<number | null>`avg(${reviews.rating})`,
      count: sql<number>`count(${reviews.id})::int`,
    })
    .from(reviews)
    .where(and(eq(reviews.locationId, location.id), isNull(reviews.missingSinceAt)));
  const rating =
    reviewAgg[0]?.rating !== null && reviewAgg[0]?.rating !== undefined
      ? Number(reviewAgg[0].rating)
      : null;
  const reviewCount = reviewAgg[0]?.count ?? 0;

  return {
    location,
    latestScan,
    points,
    completedPoints,
    recentReviews,
    rating,
    reviewCount,
  };
}

export async function listRecentScansForLocation(locationId: string, limit = 30) {
  return db.query.scans.findMany({
    where: eq(scans.locationId, locationId),
    orderBy: (cols, ops) => ops.desc(cols.startedAt),
    limit,
  });
}

// For each given scan id, returns the set of keywordIds that scan covered.
// Used by the heat map's scan picker so we only let users flip to scans
// that actually have data for the currently-selected keyword.
export async function listScanKeywordIds(
  scanIds: string[],
): Promise<Map<string, string[]>> {
  if (scanIds.length === 0) return new Map();
  const rows = await db
    .selectDistinct({
      scanId: scanPoints.scanId,
      keywordId: scanPoints.keywordId,
    })
    .from(scanPoints)
    .where(inArray(scanPoints.scanId, scanIds));
  const result = new Map<string, string[]>();
  for (const r of rows) {
    const list = result.get(r.scanId);
    if (list) list.push(r.keywordId);
    else result.set(r.scanId, [r.keywordId]);
  }
  return result;
}

export type ActiveScanInfo = {
  id: string;
  status: string;
  totalPoints: number;
  completedPoints: number;
};

export async function getActiveScanForLocation(
  locationId: string,
): Promise<ActiveScanInfo | null> {
  const scan = await db.query.scans.findFirst({
    where: and(
      eq(scans.locationId, locationId),
      inArray(scans.status, ["queued", "running"]),
    ),
    orderBy: (cols, ops) => ops.desc(cols.startedAt),
  });
  if (!scan) return null;

  const completed = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(scanPoints)
    .where(
      and(
        eq(scanPoints.scanId, scan.id),
        inArray(scanPoints.status, ["completed", "errored"]),
      ),
    );

  return {
    id: scan.id,
    status: scan.status,
    totalPoints: scan.totalPoints,
    completedPoints: completed[0]?.count ?? 0,
  };
}

export type ScanReplayConfig = {
  keywordIds: string[];
  gridConfigId: string | null;
};

export async function getScanReplayConfig(
  scanId: string,
): Promise<ScanReplayConfig | null> {
  const scan = await db.query.scans.findFirst({
    where: eq(scans.id, scanId),
    columns: { id: true, gridConfigId: true, locationId: true },
  });
  if (!scan) return null;

  const distinctKeywords = await db
    .selectDistinct({ keywordId: scanPoints.keywordId })
    .from(scanPoints)
    .where(eq(scanPoints.scanId, scanId));

  let gridConfigId: string | null = null;
  if (scan.gridConfigId) {
    const config = await db.query.gridConfigs.findFirst({
      where: eq(gridConfigs.id, scan.gridConfigId),
      columns: { id: true },
    });
    if (config) gridConfigId = config.id;
  }

  return {
    keywordIds: distinctKeywords.map((row) => row.keywordId),
    gridConfigId,
  };
}

export async function listKeywordsForLocation(locationId: string) {
  return db.query.keywords.findMany({
    where: (cols, ops) => ops.eq(cols.locationId, locationId),
    orderBy: (cols, ops) => [ops.desc(cols.isPrimary), ops.asc(cols.createdAt)],
  });
}

export async function listGridConfigsForLocation(locationId: string) {
  return db.query.gridConfigs.findMany({
    where: (cols, ops) => ops.eq(cols.locationId, locationId),
    orderBy: (cols, ops) => [ops.desc(cols.isDefault), ops.asc(cols.createdAt)],
  });
}

export async function listLocationsDueForPolling(now = new Date()) {
  // A location is due when:
  //   - it's an active row
  //   - its pollFrequency isn't "manual" (those are sync-only)
  //   - its nextPollAfter is either unset (never polled) or has elapsed
  // nextPollAfter is written by pollReviewsForLocation on both success
  // (now + frequency interval) and failure (now + exponential backoff),
  // so this gate handles both "wait until next scheduled sync" and
  // "back off after errors" without separate logic here.
  return db.query.locations.findMany({
    where: and(
      eq(locations.status, "active"),
      sql`${locations.pollFrequency} <> 'manual'`,
      sql`(${locations.nextPollAfter} IS NULL OR ${locations.nextPollAfter} <= ${now.toISOString()})`,
    ),
  });
}

export type LocationSnapshot = {
  id: string;
  clientId: string;
  name: string;
  address: string;
  isGbpConnected: boolean;
  lastPollError: string | null;
  consecutivePollFailures: number;
  rating: number | null;
  reviewCount: number;
  lastReviewAt: Date | null;
  daysSinceLastReview: number | null;
  last7: number;
  prior7: number;
  last30: number;
  prior30: number;
  latestScan: {
    id: string;
    completedAt: Date | null;
    arp: number | null;
    solv: number;
    coverage: number;
    totalPoints: number;
    rankedPoints: number;
    arpDelta: number | null;
    solvDelta: number | null;
    coverageDelta: number | null;
  } | null;
};

// Bulk-fetches the data needed to render a "quick view" of every location
// under the given clients on /clients: review aggregates with windowed
// counts, and the latest two completed scans (for ARP/SoLV/Coverage with a
// delta vs the previous scan). Returns a map keyed by clientId.
//
// At small scale this is fine (4 queries regardless of N). If we ever scale
// to thousands of locations we'll want to push the windowing into SQL.
export async function listLocationSnapshots(
  clientIds: string[],
): Promise<Map<string, LocationSnapshot[]>> {
  if (clientIds.length === 0) return new Map();

  const locs = await db.query.locations.findMany({
    where: inArray(locations.clientId, clientIds),
    orderBy: (cols, ops) => [ops.asc(cols.name)],
  });
  if (locs.length === 0) return new Map();

  const locationIds = locs.map((l) => l.id);
  const now = Date.now();
  const d7 = new Date(now - 7 * 86_400_000);
  const d14 = new Date(now - 14 * 86_400_000);
  const d30 = new Date(now - 30 * 86_400_000);
  const d60 = new Date(now - 60 * 86_400_000);

  const reviewAgg = await db
    .select({
      locationId: reviews.locationId,
      count: sql<number>`count(${reviews.id})::int`.as("rev_count"),
      avgRating: sql<number | null>`avg(${reviews.rating})`,
      lastAt: sql<Date | null>`max(${reviews.createdAt})`,
      last7: sql<number>`count(*) filter (where ${reviews.createdAt} >= ${d7.toISOString()})::int`,
      prior7: sql<number>`count(*) filter (where ${reviews.createdAt} >= ${d14.toISOString()} and ${reviews.createdAt} < ${d7.toISOString()})::int`,
      last30: sql<number>`count(*) filter (where ${reviews.createdAt} >= ${d30.toISOString()})::int`,
      prior30: sql<number>`count(*) filter (where ${reviews.createdAt} >= ${d60.toISOString()} and ${reviews.createdAt} < ${d30.toISOString()})::int`,
    })
    .from(reviews)
    .where(and(inArray(reviews.locationId, locationIds), isNull(reviews.missingSinceAt)))
    .groupBy(reviews.locationId);

  const reviewMap = new Map(reviewAgg.map((r) => [r.locationId, r]));

  const completedScans = await db
    .select({
      id: scans.id,
      locationId: scans.locationId,
      completedAt: scans.completedAt,
      totalPoints: scans.totalPoints,
    })
    .from(scans)
    .where(
      and(
        inArray(scans.locationId, locationIds),
        eq(scans.status, "completed"),
      ),
    )
    .orderBy(desc(scans.completedAt));

  // Take the two most recent completed scans per location.
  const scansByLoc = new Map<
    string,
    Array<{ id: string; completedAt: Date | null; totalPoints: number }>
  >();
  for (const s of completedScans) {
    const list = scansByLoc.get(s.locationId);
    if (list) {
      if (list.length < 2) list.push(s);
    } else {
      scansByLoc.set(s.locationId, [s]);
    }
  }

  const targetScanIds = Array.from(scansByLoc.values()).flatMap((ss) =>
    ss.map((s) => s.id),
  );
  const pointsByScan = new Map<string, Array<{ rank: number | null }>>();
  if (targetScanIds.length > 0) {
    const allPoints = await db
      .select({ scanId: scanPoints.scanId, rank: scanPoints.rank })
      .from(scanPoints)
      .where(inArray(scanPoints.scanId, targetScanIds));
    for (const p of allPoints) {
      const list = pointsByScan.get(p.scanId);
      if (list) list.push({ rank: p.rank });
      else pointsByScan.set(p.scanId, [{ rank: p.rank }]);
    }
  }

  function metricsForScan(scanId: string) {
    const points = pointsByScan.get(scanId) ?? [];
    const total = points.length;
    const ranked = points.filter((p) => p.rank !== null && p.rank > 0);
    const top3 = ranked.filter((p) => (p.rank as number) <= 3).length;
    const arp = ranked.length
      ? ranked.reduce((acc, p) => acc + (p.rank as number), 0) / ranked.length
      : null;
    return {
      arp,
      solv: total > 0 ? (top3 / total) * 100 : 0,
      coverage: total > 0 ? (ranked.length / total) * 100 : 0,
      totalPoints: total,
      rankedPoints: ranked.length,
    };
  }

  const out = new Map<string, LocationSnapshot[]>();
  for (const l of locs) {
    const r = reviewMap.get(l.id);
    const lastAt = r?.lastAt ?? null;
    const daysSinceLast = lastAt
      ? Math.floor((now - new Date(lastAt).getTime()) / 86_400_000)
      : null;

    const myScans = scansByLoc.get(l.id) ?? [];
    let latestScan: LocationSnapshot["latestScan"] = null;
    if (myScans.length > 0) {
      const newest = myScans[0];
      const prior = myScans[1] ?? null;
      const nm = metricsForScan(newest.id);
      const pm = prior ? metricsForScan(prior.id) : null;
      latestScan = {
        id: newest.id,
        completedAt: newest.completedAt,
        arp: nm.arp,
        solv: nm.solv,
        coverage: nm.coverage,
        totalPoints: nm.totalPoints,
        rankedPoints: nm.rankedPoints,
        arpDelta:
          nm.arp !== null && pm && pm.arp !== null ? nm.arp - pm.arp : null,
        solvDelta: pm ? nm.solv - pm.solv : null,
        coverageDelta: pm ? nm.coverage - pm.coverage : null,
      };
    }

    const snap: LocationSnapshot = {
      id: l.id,
      clientId: l.clientId,
      name: l.name,
      address: l.address,
      isGbpConnected: l.gbpOauthTokenId !== null,
      lastPollError: l.lastPollError,
      consecutivePollFailures: l.consecutivePollFailures,
      rating:
        r?.avgRating !== null && r?.avgRating !== undefined
          ? Number(r.avgRating)
          : null,
      reviewCount: r?.count ?? 0,
      lastReviewAt: lastAt,
      daysSinceLastReview: daysSinceLast,
      last7: r?.last7 ?? 0,
      prior7: r?.prior7 ?? 0,
      last30: r?.last30 ?? 0,
      prior30: r?.prior30 ?? 0,
      latestScan,
    };
    const arr = out.get(l.clientId);
    if (arr) arr.push(snap);
    else out.set(l.clientId, [snap]);
  }
  return out;
}

export async function locationDailyMetricsRange(locationId: string, days: number) {
  const cutoff = new Date(Date.now() - days * 86_400_000);
  return db.query.locationDailyMetrics.findMany({
    where: and(
      eq(locationDailyMetrics.locationId, locationId),
      gte(locationDailyMetrics.metricDate, cutoff.toISOString().slice(0, 10)),
    ),
    orderBy: (cols, ops) => ops.asc(cols.metricDate),
  });
}

export type ReviewInsights = {
  totalReviews: number;
  averageRating: number | null;
  lastReviewAt: Date | null;
  daysSinceLastReview: number | null;
  last7: number;
  prior7: number;
  last30: number;
  prior30: number;
  monthlyBuckets: Array<{ monthStart: string; count: number }>;
};

export async function getReviewInsights(locationId: string): Promise<ReviewInsights> {
  const now = Date.now();
  const d7 = new Date(now - 7 * 86_400_000);
  const d14 = new Date(now - 14 * 86_400_000);
  const d30 = new Date(now - 30 * 86_400_000);
  const d60 = new Date(now - 60 * 86_400_000);
  const d365 = new Date(now - 365 * 86_400_000);

  // Single pass: aggregate + windowed counts. Postgres FILTER is the clean
  // way to do conditional counts.
  const aggRows = await db
    .select({
      total: sql<number>`count(${reviews.id})::int`,
      avgRating: sql<number | null>`avg(${reviews.rating})`,
      lastAt: sql<Date | null>`max(${reviews.createdAt})`,
      last7: sql<number>`count(*) filter (where ${reviews.createdAt} >= ${d7.toISOString()})::int`,
      prior7: sql<number>`count(*) filter (where ${reviews.createdAt} >= ${d14.toISOString()} and ${reviews.createdAt} < ${d7.toISOString()})::int`,
      last30: sql<number>`count(*) filter (where ${reviews.createdAt} >= ${d30.toISOString()})::int`,
      prior30: sql<number>`count(*) filter (where ${reviews.createdAt} >= ${d60.toISOString()} and ${reviews.createdAt} < ${d30.toISOString()})::int`,
    })
    .from(reviews)
    .where(and(eq(reviews.locationId, locationId), isNull(reviews.missingSinceAt)));

  const agg = aggRows[0];
  const monthly = await db
    .select({
      monthStart: sql<string>`to_char(date_trunc('month', ${reviews.createdAt}), 'YYYY-MM-DD')`.as("month_start"),
      count: sql<number>`count(*)::int`.as("review_count"),
    })
    .from(reviews)
    .where(
      and(
        eq(reviews.locationId, locationId),
        gte(reviews.createdAt, d365),
        isNull(reviews.missingSinceAt),
      ),
    )
    .groupBy(sql`date_trunc('month', ${reviews.createdAt})`)
    .orderBy(sql`date_trunc('month', ${reviews.createdAt})`);

  // Backfill missing months with zero so the bar chart spans 12 months.
  const monthlyBuckets: Array<{ monthStart: string; count: number }> = [];
  const cursor = new Date(d365);
  cursor.setDate(1);
  cursor.setHours(0, 0, 0, 0);
  const today = new Date();
  const byMonth = new Map(monthly.map((m) => [m.monthStart, m.count]));
  while (cursor <= today) {
    const key = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, "0")}-01`;
    monthlyBuckets.push({ monthStart: key, count: byMonth.get(key) ?? 0 });
    cursor.setMonth(cursor.getMonth() + 1);
  }

  const lastReviewAt = agg?.lastAt ?? null;
  return {
    totalReviews: agg?.total ?? 0,
    averageRating: agg?.avgRating !== null && agg?.avgRating !== undefined ? Number(agg.avgRating) : null,
    lastReviewAt,
    daysSinceLastReview: lastReviewAt
      ? Math.floor((now - new Date(lastReviewAt).getTime()) / 86_400_000)
      : null,
    last7: agg?.last7 ?? 0,
    prior7: agg?.prior7 ?? 0,
    last30: agg?.last30 ?? 0,
    prior30: agg?.prior30 ?? 0,
    monthlyBuckets,
  };
}

export type PerformanceTile = {
  metric: PerformanceMetric;
  last30: number;
  prior30: number;
  daily: Array<{ date: string; value: number }>;
};

export type PerformanceInsights = {
  tiles: PerformanceTile[];
  lastDataDate: string | null;
  earliestDataDate: string | null;
};

// Returns per-metric counts for the rolling last-30-day window vs the prior
// 30 days, plus the raw daily series for the last 60 days (so the card can
// render sparklines without an extra query). Sums in JS so a single SELECT
// returns everything needed.
export async function getPerformanceInsights(
  locationId: string,
): Promise<PerformanceInsights> {
  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);
  const d30Str = new Date(now.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
  const d60Str = new Date(now.getTime() - 60 * 86_400_000).toISOString().slice(0, 10);

  // Defensive: if the location_performance_daily table or its columns don't
  // exist yet (typically because the 0002 migration hasn't been run on this
  // environment) we return an empty result instead of crashing the dashboard
  // render. The PerformanceCard already renders an "awaiting data" empty
  // state for that shape.
  let rows: Array<{ metric: string; date: string; value: number }> = [];
  try {
    rows = await db
      .select({
        metric: locationPerformanceDaily.metric,
        date: locationPerformanceDaily.metricDate,
        value: locationPerformanceDaily.value,
      })
      .from(locationPerformanceDaily)
      .where(
        and(
          eq(locationPerformanceDaily.locationId, locationId),
          gte(locationPerformanceDaily.metricDate, d60Str),
        ),
      );
  } catch (err) {
    console.error(
      "[getPerformanceInsights] failed; treating as no data. Did you run pending DB migrations?",
      err,
    );
    return {
      tiles: PERFORMANCE_METRICS.map((metric) => ({
        metric,
        last30: 0,
        prior30: 0,
        daily: [],
      })),
      lastDataDate: null,
      earliestDataDate: null,
    };
  }

  const byMetric = new Map<string, Array<{ date: string; value: number }>>();
  let lastDataDate: string | null = null;
  for (const r of rows) {
    const list = byMetric.get(r.metric);
    if (list) list.push({ date: r.date, value: r.value });
    else byMetric.set(r.metric, [{ date: r.date, value: r.value }]);
    if (lastDataDate === null || r.date > lastDataDate) lastDataDate = r.date;
  }

  let earliestDataDate: string | null = null;
  try {
    const earliestRow = await db
      .select({
        min: sql<string | null>`min(${locationPerformanceDaily.metricDate})`,
      })
      .from(locationPerformanceDaily)
      .where(eq(locationPerformanceDaily.locationId, locationId));
    earliestDataDate = earliestRow[0]?.min ?? null;
  } catch {
    // already logged above; keep null
  }

  const tiles: PerformanceTile[] = PERFORMANCE_METRICS.map((metric) => {
    const series = (byMetric.get(metric) ?? []).sort((a, b) =>
      a.date.localeCompare(b.date),
    );
    let last30 = 0;
    let prior30 = 0;
    for (const d of series) {
      if (d.date >= d30Str && d.date <= todayStr) last30 += d.value;
      else if (d.date < d30Str) prior30 += d.value;
    }
    return { metric, last30, prior30, daily: series };
  });

  return { tiles, lastDataDate, earliestDataDate };
}

export type RankAnnotation =
  | { kind: "nr" }
  | { kind: "nr_lost"; priorRank: number }
  | { kind: "rank"; rank: number; delta: number | null; isNew: boolean; isWrongPage: boolean; actualUrl: string | null };

export type RankingsOverviewRow = {
  trackedKeywordId: string;
  clientId: string;
  clientName: string;
  clientSlug: string;
  keyword: string;
  bareKeyword: string | null;
  targetUrl: string;
  geoCity: string | null;
  isActive: boolean;
  lastCheckedAt: Date | null;
  geoFull: RankAnnotation | null;
  geoBare: RankAnnotation | null;
};

function buildAnnotation(
  currentRank: number | null,
  currentUrl: string | null,
  priorRank: number | null,
  targetUrl: string,
): RankAnnotation {
  if (currentRank == null) {
    if (priorRank != null) return { kind: "nr_lost", priorRank };
    return { kind: "nr" };
  }
  const isWrongPage =
    currentUrl != null &&
    stripTrailingSlash(currentUrl) !== stripTrailingSlash(targetUrl);
  const isNew = priorRank == null;
  // delta convention matches the spreadsheet: positive = improved (rank
  // moved closer to #1). e.g., went from #18 to #13 → delta=+5.
  const delta = priorRank != null ? priorRank - currentRank : null;
  return { kind: "rank", rank: currentRank, delta, isNew, isWrongPage, actualUrl: currentUrl };
}

// Default when a caller doesn't care about pagination (e.g. the per-client
// keywords list on /clients/[slug], which is naturally small) — effectively
// "no limit" without needing a separate unpaginated code path.
const NO_PAGINATION = { page: 1, pageSize: 100_000 };

export async function getRankingsOverview(
  filterClientId?: string,
  pagination: { page: number; pageSize: number } = NO_PAGINATION,
): Promise<{
  rows: RankingsOverviewRow[];
  totalCount: number;
  latestCheckedAt: Date | null;
}> {
  const where = filterClientId
    ? and(
        eq(trackedKeywords.isActive, true),
        eq(trackedKeywords.clientId, filterClientId),
      )
    : eq(trackedKeywords.isActive, true);

  const [{ count: totalCount }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(trackedKeywords)
    .where(where);

  const keywords = await db
    .select({
      kwId: trackedKeywords.id,
      clientId: trackedKeywords.clientId,
      clientName: clients.name,
      clientSlug: clients.slug,
      keyword: trackedKeywords.keyword,
      targetUrl: trackedKeywords.targetUrl,
      geoCity: trackedKeywords.geoCity,
      isActive: trackedKeywords.isActive,
    })
    .from(trackedKeywords)
    .innerJoin(clients, eq(trackedKeywords.clientId, clients.id))
    .where(where)
    .orderBy(clients.name, desc(trackedKeywords.createdAt))
    .limit(pagination.pageSize)
    .offset((pagination.page - 1) * pagination.pageSize);

  // Global "latest data" freshness, independent of which page is being
  // viewed — a direct column reference (not the `recent` lookup below,
  // which is scoped to only this page's keywords).
  const [latestRow] = await db
    .select({ checkedAt: serpRankings.checkedAt })
    .from(serpRankings)
    .innerJoin(trackedKeywords, eq(serpRankings.trackedKeywordId, trackedKeywords.id))
    .where(where)
    .orderBy(desc(serpRankings.checkedAt))
    .limit(1);
  const latestCheckedAt = latestRow?.checkedAt ?? null;

  if (keywords.length === 0) {
    return { rows: [], totalCount, latestCheckedAt };
  }

  const cutoff = new Date(Date.now() - 90 * 86_400_000);
  const keywordIds = keywords.map((kw) => kw.kwId);
  const recent = await db.query.serpRankings.findMany({
    where: and(
      gte(serpRankings.checkedAt, cutoff),
      inArray(serpRankings.trackedKeywordId, keywordIds),
    ),
    orderBy: [desc(serpRankings.checkedAt)],
  });

  const byKeyword = new Map<string, typeof recent>();
  for (const r of recent) {
    const list = byKeyword.get(r.trackedKeywordId);
    if (list) list.push(r);
    else byKeyword.set(r.trackedKeywordId, [r]);
  }

  const rows = keywords.map((kw) => {
    const rows = byKeyword.get(kw.kwId) ?? [];
    const latest = rows[0] ?? null;
    const prior = rows[1] ?? null;

    const detection = detectCity(kw.keyword);
    const effectiveCity = detection.city ?? kw.geoCity ?? null;
    const bareKeyword =
      detection.city && detection.bareKeyword !== kw.keyword
        ? detection.bareKeyword
        : null;

    const geoFull = effectiveCity
      ? buildAnnotation(
          latest?.geoRank ?? null,
          latest?.geoUrl ?? null,
          prior?.geoRank ?? null,
          kw.targetUrl,
        )
      : null;

    const geoBare = bareKeyword
      ? buildAnnotation(
          latest?.geoBareRank ?? null,
          latest?.geoBareUrl ?? null,
          prior?.geoBareRank ?? null,
          kw.targetUrl,
        )
      : null;

    return {
      trackedKeywordId: kw.kwId,
      clientId: kw.clientId,
      clientName: kw.clientName,
      clientSlug: kw.clientSlug,
      keyword: kw.keyword,
      bareKeyword,
      targetUrl: kw.targetUrl,
      geoCity: effectiveCity,
      isActive: kw.isActive,
      lastCheckedAt: latest?.checkedAt ?? null,
      geoFull,
      geoBare,
    };
  });

  return { rows, totalCount, latestCheckedAt };
}

// ---------------------------------------------------------------------------
// PPC report queries
// ---------------------------------------------------------------------------

export type PpcClientListItem = {
  id: string;
  name: string;
  slug: string;
  isActive: boolean;
  googleAdsLinked: boolean;
  googleAdsCustomerId: string | null;
  callrailLinked: boolean;
  callrailCompanyId: string | null;
  // False when this client IS linked to a CallRail company but that
  // company has no row in callrail_webhook_secrets — the state that
  // silently disables real-time sign tracking. Always true for an unlinked
  // client, which has no webhook to configure in the first place, so the
  // roster badge can key off this alone.
  webhookSecretConfigured: boolean;
  signedCaseTag: string;
  lastAdsSyncAt: Date | null;
  lastCallrailSyncAt: Date | null;
  lastSyncError: string | null;
};

// Lists every saved Google Ads OAuth credential. Used by the PPC-client
// admin page to offer "reuse existing connection" instead of forcing a
// fresh OAuth round-trip every time a new PPC client is added.
export async function listExistingAdsCredentials(): Promise<
  Array<{ id: string; accountEmail: string; updatedAt: Date }>
> {
  const rows = await db.query.oauthCredentials.findMany({
    where: eq(oauthCredentials.provider, "google_ads"),
    orderBy: desc(oauthCredentials.updatedAt),
  });
  return rows.map((r) => ({
    id: r.id,
    accountEmail: r.accountEmail,
    updatedAt: r.updatedAt,
  }));
}

// For the admin pickers: map of customer-id → list of PPC-client names that
// are already linked to it. Lets the combobox flag "Already linked to AG
// Injury Law" so the operator notices when a multi-match would clash.
export async function getLinkedAdsCustomerMap(
  excludeClientId?: string,
): Promise<Record<string, string[]>> {
  const rows = await db
    .select({
      customerId: ppcClients.googleAdsCustomerId,
      name: ppcClients.name,
      id: ppcClients.id,
    })
    .from(ppcClients)
    .where(sql`${ppcClients.googleAdsCustomerId} is not null`);
  const map: Record<string, string[]> = {};
  for (const r of rows) {
    if (!r.customerId) continue;
    if (excludeClientId && r.id === excludeClientId) continue;
    (map[r.customerId] ??= []).push(r.name);
  }
  return map;
}

// Same shape for CallRail companies.
export async function getLinkedCallrailCompanyMap(
  excludeClientId?: string,
): Promise<Record<string, string[]>> {
  const rows = await db
    .select({
      companyId: ppcClients.callrailCompanyId,
      name: ppcClients.name,
      id: ppcClients.id,
    })
    .from(ppcClients)
    .where(sql`${ppcClients.callrailCompanyId} is not null`);
  const map: Record<string, string[]> = {};
  for (const r of rows) {
    if (!r.companyId) continue;
    if (excludeClientId && r.id === excludeClientId) continue;
    (map[r.companyId] ??= []).push(r.name);
  }
  return map;
}

export async function listPpcClients(): Promise<PpcClientListItem[]> {
  const rows = await db.query.ppcClients.findMany({
    orderBy: (cols, ops) => ops.asc(cols.name),
  });
  // One row per CallRail company, not per client — a whole-table read is
  // cheaper and simpler than a join here, and the table only ever holds one
  // row per connected company.
  const configuredCompanyIds = new Set(
    (await db.query.callrailWebhookSecrets.findMany()).map(
      (s) => s.callrailCompanyId,
    ),
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    slug: r.slug,
    isActive: r.isActive,
    googleAdsLinked:
      r.googleAdsOauthTokenId !== null && r.googleAdsCustomerId !== null,
    googleAdsCustomerId: r.googleAdsCustomerId,
    callrailLinked: r.callrailCompanyId !== null,
    callrailCompanyId: r.callrailCompanyId,
    webhookSecretConfigured:
      r.callrailCompanyId === null ||
      configuredCompanyIds.has(r.callrailCompanyId),
    signedCaseTag: r.signedCaseTag,
    lastAdsSyncAt: r.lastAdsSyncAt,
    lastCallrailSyncAt: r.lastCallrailSyncAt,
    lastSyncError: r.lastSyncError,
  }));
}

export type PpcKpis = {
  clicks: number;
  impressions: number;
  conversions: number;
  phoneCalls: number;
  costMicros: bigint;
  signedCases: number;
};

export type PpcReportRow = {
  ppcClientId: string;
  ppcClientName: string;
  campaignId: string;
  campaignName: string;
  clicks: number;
  impressions: number;
  conversions: number;
  phoneCalls: number;
  costMicros: bigint;
  signedCases: number | null; // null = client not linked to CallRail
};

export type PpcClientTotal = {
  ppcClientId: string;
  ppcClientName: string;
  state: string | null;
  googleAdsCustomerId: string | null;
  clicks: number;
  impressions: number;
  conversions: number;
  phoneCalls: number;
  costMicros: bigint;
  signedCases: number | null;
};

export type PpcStateRollup = {
  clicks: number;
  impressions: number;
  conversions: number;
  phoneCalls: number;
  costMicros: bigint;
  signedCases: number;
  costPerSignedCase: number | null;
};

export type PpcReport = {
  kpis: PpcKpis;
  kpisPrior: PpcKpis;
  rows: PpcReportRow[];
  clientTotals: PpcClientTotal[];
  stateGroups: StateGroup<PpcClientTotal, PpcStateRollup>[];
};

// Sums a day's per-channel CallRail call count, excluding GMB — the exact
// same GMB-exclusion rule callrail.ts's signedCases derivation already
// applies (PPC: PPC+PMax combined, matching how PMax's spend was never
// split out of PPC's own cost either). Reads firstTimeCalls, not
// totalCalls: callrail.ts already scopes tagCategoryBreakdown's per-label
// counts to first-time calls only ("a repeat caller's tagged call still
// counts toward totalCalls/signedCases above, just not toward this
// per-label breakdown" — see the bucket accumulation loop), because a
// caller ringing back 5 times isn't 5 new leads. totalCalls would count
// every repeat call too, which is a different and less accurate number
// than the "genuine new call" convention already established here.
// tagCategoryBreakdown is channel-nested as written by ppc-sync.ts:
// { "PPC": { totalCalls, firstTimeCalls, ... }, "GMB": { ... }, "PMax": { ... } }.
function sumNonGmbCalls(tagCategoryBreakdown: unknown): number {
  if (!tagCategoryBreakdown || typeof tagCategoryBreakdown !== "object") return 0;
  let total = 0;
  for (const [channel, cb] of Object.entries(
    tagCategoryBreakdown as Record<string, { firstTimeCalls?: number } | null>,
  )) {
    if (channel === "GMB") continue;
    total += cb?.firstTimeCalls ?? 0;
  }
  return total;
}

async function aggregateKpis(from: string, to: string): Promise<PpcKpis> {
  // Two tables (ppc_ads_daily for spend/clicks/Ads-conversions, separately
  // ppc_callrail_daily for signed cases + real call volume), run
  // concurrently rather than joined — same reason getPpcReport already
  // keeps campaignRows and callrailRows as separate queries below.
  //
  // phoneCalls is sourced from CallRail's real, channel-matched
  // first-time call volume (tagCategoryBreakdown, GMB excluded) — NOT
  // ppc_ads_daily's own metrics.phone_calls, which only counts Google
  // Ads' ad call-extension clicks and was never CallRail-derived.
  // Fetched as raw per-day rows (not grouped) because summing a jsonb
  // column's per-channel firstTimeCalls can't be done inside SQL without
  // a jsonb aggregate — same "fetch raw rows, aggregate in JS" pattern
  // queries-call-quality.ts already uses for this exact column.
  const [[adsRow], callrailRows] = await Promise.all([
    db
      .select({
        clicks: sql<number | null>`sum(${ppcAdsDaily.clicks})::int`,
        impressions: sql<number | null>`sum(${ppcAdsDaily.impressions})::int`,
        conversions: sql<string | null>`sum(${ppcAdsDaily.conversions})`,
        costMicros: sql<string | null>`sum(${ppcAdsDaily.costMicros})`,
      })
      .from(ppcAdsDaily)
      .where(and(gte(ppcAdsDaily.date, from), sql`${ppcAdsDaily.date} <= ${to}`)),
    // Only clients the report's table lists: active ones, plus inactive ones
    // with ad data in the range. A paused client keeps the CallRail rows it
    // synced while active; counting them here put its calls and signed cases
    // in the totals with no row to explain them — double-counted when it
    // shared a CallRail company with the client that replaced it.
    db
      .select({
        signedCases: ppcCallrailDaily.signedCases,
        tagCategoryBreakdown: ppcCallrailDaily.tagCategoryBreakdown,
      })
      .from(ppcCallrailDaily)
      .innerJoin(ppcClients, eq(ppcClients.id, ppcCallrailDaily.ppcClientId))
      .where(
        and(
          gte(ppcCallrailDaily.date, from),
          sql`${ppcCallrailDaily.date} <= ${to}`,
          sql`(${ppcClients.isActive} or exists (select 1 from ${ppcAdsDaily} where ${ppcAdsDaily.ppcClientId} = ${ppcClients.id} and ${ppcAdsDaily.date} >= ${from} and ${ppcAdsDaily.date} <= ${to}))`,
        ),
      ),
  ]);
  let signedCases = 0;
  let phoneCalls = 0;
  for (const r of callrailRows) {
    signedCases += r.signedCases;
    phoneCalls += sumNonGmbCalls(r.tagCategoryBreakdown);
  }
  return {
    clicks: adsRow?.clicks ?? 0,
    impressions: adsRow?.impressions ?? 0,
    conversions: adsRow?.conversions ? Number(adsRow.conversions) : 0,
    phoneCalls,
    costMicros: adsRow?.costMicros ? BigInt(adsRow.costMicros) : 0n,
    signedCases,
  };
}

export async function getPpcReport({
  from,
  to,
}: {
  from: string; // YYYY-MM-DD
  to: string; // YYYY-MM-DD
}): Promise<PpcReport> {
  // Prior period is the immediately-preceding window of the same length so
  // the KPI delta pills have a sensible comparison point.
  const msPerDay = 86_400_000;
  const fromMs = new Date(from + "T00:00:00Z").getTime();
  const toMs = new Date(to + "T00:00:00Z").getTime();
  const lengthDays = Math.max(0, Math.round((toMs - fromMs) / msPerDay)) + 1;
  const priorFrom = new Date(fromMs - lengthDays * msPerDay)
    .toISOString()
    .slice(0, 10);
  const priorTo = new Date(fromMs - msPerDay).toISOString().slice(0, 10);

  const [kpis, kpisPrior] = await Promise.all([
    aggregateKpis(from, to),
    aggregateKpis(priorFrom, priorTo),
  ]);

  // Per (client × campaign) totals for the table.
  const campaignRows = await db
    .select({
      ppcClientId: ppcClients.id,
      ppcClientName: ppcClients.name,
      state: ppcClients.state,
      googleAdsCustomerId: ppcClients.googleAdsCustomerId,
      campaignId: ppcCampaigns.id,
      campaignName: ppcCampaigns.name,
      clicks: sql<number | null>`sum(${ppcAdsDaily.clicks})::int`,
      impressions: sql<number | null>`sum(${ppcAdsDaily.impressions})::int`,
      conversions: sql<string | null>`sum(${ppcAdsDaily.conversions})`,
      costMicros: sql<string | null>`sum(${ppcAdsDaily.costMicros})`,
    })
    .from(ppcAdsDaily)
    .innerJoin(ppcCampaigns, eq(ppcCampaigns.id, ppcAdsDaily.campaignId))
    .innerJoin(ppcClients, eq(ppcClients.id, ppcAdsDaily.ppcClientId))
    .where(
      and(
        gte(ppcAdsDaily.date, from),
        sql`${ppcAdsDaily.date} <= ${to}`,
      ),
    )
    .groupBy(
      ppcClients.id,
      ppcClients.name,
      ppcClients.state,
      ppcClients.googleAdsCustomerId,
      ppcCampaigns.id,
      ppcCampaigns.name,
    );

  // Per-client signed-case AND real-call totals (joined separately so the
  // row table doesn't duplicate these counts across campaigns). Fetched as
  // raw per-day rows (not grouped) — callsByClient needs tagCategoryBreakdown's
  // per-channel firstTimeCalls, which can't be summed inside SQL without a
  // jsonb aggregate, so both are accumulated in JS from the same rows.
  const callrailRows = await db
    .select({
      ppcClientId: ppcCallrailDaily.ppcClientId,
      signedCases: ppcCallrailDaily.signedCases,
      tagCategoryBreakdown: ppcCallrailDaily.tagCategoryBreakdown,
    })
    .from(ppcCallrailDaily)
    .innerJoin(ppcClients, eq(ppcClients.id, ppcCallrailDaily.ppcClientId))
    .where(
      and(
        gte(ppcCallrailDaily.date, from),
        sql`${ppcCallrailDaily.date} <= ${to}`,
      ),
    );
  const signedByClient = new Map<string, number>();
  const callsByClient = new Map<string, number>();
  for (const r of callrailRows) {
    signedByClient.set(
      r.ppcClientId,
      (signedByClient.get(r.ppcClientId) ?? 0) + r.signedCases,
    );
    callsByClient.set(
      r.ppcClientId,
      (callsByClient.get(r.ppcClientId) ?? 0) + sumNonGmbCalls(r.tagCategoryBreakdown),
    );
  }
  // Track which clients have *any* CallRail data so we can render `—` vs `0`.
  const callrailLinkedSet = new Set(
    (
      await db
        .select({ id: ppcClients.id })
        .from(ppcClients)
        .where(sql`${ppcClients.callrailCompanyId} is not null`)
    ).map((r) => r.id),
  );

  // Every active client is seeded into `clientTotals` below with an
  // all-zero row BEFORE campaignRows are folded in — a client with zero
  // synced campaigns in range (never linked, sync not run yet, or
  // genuinely no activity) still shows up instead of silently vanishing,
  // same seed-then-render pattern as getCallQualityByClientReport. Note
  // this only fixes `clientTotals` (consumed by ppc-email.ts/ppc-pdf.tsx)
  // — the interactive web table derives its rows from `rows` (per
  // campaign) via PpcReportTable's own client-side grouping, which is
  // seeded separately in that component.
  const activeClients = await db
    .select({
      id: ppcClients.id,
      name: ppcClients.name,
      state: ppcClients.state,
      googleAdsCustomerId: ppcClients.googleAdsCustomerId,
    })
    .from(ppcClients)
    .where(eq(ppcClients.isActive, true));

  // Covers both active clients (from activeClients) and any inactive client
  // that still has campaign data in range (the clientTotalsMap fallback
  // below) — campaignRows already carries state/googleAdsCustomerId per
  // row, so no extra query.
  const stateByClientId = new Map<string, string | null>();
  const adsCustomerIdByClientId = new Map<string, string | null>();
  for (const c of activeClients) {
    stateByClientId.set(c.id, c.state);
    adsCustomerIdByClientId.set(c.id, c.googleAdsCustomerId);
  }
  for (const r of campaignRows) {
    if (!stateByClientId.has(r.ppcClientId)) stateByClientId.set(r.ppcClientId, r.state);
    if (!adsCustomerIdByClientId.has(r.ppcClientId)) {
      adsCustomerIdByClientId.set(r.ppcClientId, r.googleAdsCustomerId);
    }
  }

  const rows: PpcReportRow[] = campaignRows.map((r) => ({
    ppcClientId: r.ppcClientId,
    ppcClientName: r.ppcClientName,
    campaignId: r.campaignId,
    campaignName: r.campaignName,
    clicks: r.clicks ?? 0,
    impressions: r.impressions ?? 0,
    conversions: r.conversions ? Number(r.conversions) : 0,
    // Real CallRail-matched first-time call volume — client-level, same
    // value repeated across every campaign row for this client, same as
    // signedCases below (there's no real per-campaign breakdown of
    // CallRail calls; ppc_callrail_daily is per-client-per-day, not
    // per-campaign). Replaces Google Ads' own metrics.phone_calls, which
    // only counts ad call-extension clicks and was never CallRail-derived.
    phoneCalls: callrailLinkedSet.has(r.ppcClientId)
      ? callsByClient.get(r.ppcClientId) ?? 0
      : 0,
    costMicros: r.costMicros ? BigInt(r.costMicros) : 0n,
    signedCases: callrailLinkedSet.has(r.ppcClientId)
      ? signedByClient.get(r.ppcClientId) ?? 0
      : null,
  }));

  // Aggregate per-client totals from campaign rows, seeded from every
  // active client first so one with zero campaign rows in range still
  // gets an all-zero entry instead of being absent.
  const clientTotalsMap = new Map<string, PpcClientTotal>();
  for (const c of activeClients) {
    clientTotalsMap.set(c.id, {
      ppcClientId: c.id,
      ppcClientName: c.name,
      state: c.state,
      googleAdsCustomerId: c.googleAdsCustomerId,
      clicks: 0,
      impressions: 0,
      conversions: 0,
      phoneCalls: callrailLinkedSet.has(c.id)
        ? callsByClient.get(c.id) ?? 0
        : 0,
      costMicros: 0n,
      signedCases: callrailLinkedSet.has(c.id)
        ? signedByClient.get(c.id) ?? 0
        : null,
    });
  }
  for (const r of rows) {
    // phoneCalls and signedCases are both client-level (not per-campaign —
    // see the comment on rows' phoneCalls above), so neither gets
    // accumulated here, only seeded once via the fallback below.
    const cur = clientTotalsMap.get(r.ppcClientId) ?? {
      ppcClientId: r.ppcClientId,
      ppcClientName: r.ppcClientName,
      state: stateByClientId.get(r.ppcClientId) ?? null,
      googleAdsCustomerId: adsCustomerIdByClientId.get(r.ppcClientId) ?? null,
      clicks: 0,
      impressions: 0,
      conversions: 0,
      phoneCalls: r.phoneCalls,
      costMicros: 0n,
      signedCases: r.signedCases,
    };
    cur.clicks += r.clicks;
    cur.impressions += r.impressions;
    cur.conversions += r.conversions;
    cur.costMicros += r.costMicros;
    clientTotalsMap.set(r.ppcClientId, cur);
  }

  const clientTotals = Array.from(clientTotalsMap.values()).sort((a, b) =>
    a.ppcClientName.localeCompare(b.ppcClientName),
  );

  const stateGroups = groupByState<PpcClientTotal, PpcStateRollup>(
    clientTotals,
    () => ({
      clicks: 0,
      impressions: 0,
      conversions: 0,
      phoneCalls: 0,
      costMicros: 0n,
      signedCases: 0,
      costPerSignedCase: null,
    }),
    (acc, c) => {
      const next = {
        clicks: acc.clicks + c.clicks,
        impressions: acc.impressions + c.impressions,
        conversions: acc.conversions + c.conversions,
        phoneCalls: acc.phoneCalls + c.phoneCalls,
        costMicros: acc.costMicros + c.costMicros,
        // Rolled up as "known signed cases in this state" — a client not
        // linked to CallRail (signedCases: null) contributes 0 rather than
        // pulling the whole state total to null, same as treating it as
        // unmeasured instead of zero-and-reported.
        signedCases: acc.signedCases + (c.signedCases ?? 0),
        costPerSignedCase: null as number | null,
      };
      next.costPerSignedCase = costPerSignedCase(next.costMicros, next.signedCases);
      return next;
    },
  );

  return {
    kpis,
    kpisPrior,
    rows: rows.sort(
      (a, b) =>
        a.ppcClientName.localeCompare(b.ppcClientName) ||
        a.campaignName.localeCompare(b.campaignName),
    ),
    clientTotals,
    stateGroups,
  };
}

export type TakedownAlertRow = {
  id: string;
  clientId: string;
  clientName: string;
  clientSlug: string;
  locationId: string;
  locationName: string;
  rating: number;
  text: string | null;
  reviewerName: string | null;
  reviewCreatedAt: Date;
  lastSeenAt: Date;
  detectedMissingAt: Date;
  confirmedAt: Date;
  status: string;
  notes: string | null;
};

// Cross-client triage list for confirmed review takedowns. Ordered newest
// first so the most recent (most actionable — reinstatement requests have
// no hard deadline from Google, but the trail goes cold fast) sort to the
// top.
export async function listTakedownAlerts(
  pagination: { page: number; pageSize: number } = { page: 1, pageSize: 100_000 },
): Promise<{ rows: TakedownAlertRow[]; totalCount: number }> {
  // Resolved alerts (real ones already actioned, or false positives from
  // the Sept 11-13 partial-sweep incident) stay in the table for the audit
  // trail but shouldn't clutter the working view — this was always the
  // intent (the page already computed an "open" count) but the query
  // never actually excluded them from what got rendered.
  const where = ne(reviewTakedownAlerts.status, "resolved");

  const [{ count: totalCount }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(reviewTakedownAlerts)
    .where(where);

  const rows = await db
    .select({
      id: reviewTakedownAlerts.id,
      clientId: reviewTakedownAlerts.clientId,
      clientName: clients.name,
      clientSlug: clients.slug,
      locationId: reviewTakedownAlerts.locationId,
      locationName: locations.name,
      rating: reviewTakedownAlerts.rating,
      text: reviewTakedownAlerts.text,
      reviewerName: reviewTakedownAlerts.reviewerName,
      reviewCreatedAt: reviewTakedownAlerts.reviewCreatedAt,
      lastSeenAt: reviewTakedownAlerts.lastSeenAt,
      detectedMissingAt: reviewTakedownAlerts.detectedMissingAt,
      confirmedAt: reviewTakedownAlerts.confirmedAt,
      status: reviewTakedownAlerts.status,
      notes: reviewTakedownAlerts.notes,
    })
    .from(reviewTakedownAlerts)
    .innerJoin(clients, eq(reviewTakedownAlerts.clientId, clients.id))
    .innerJoin(locations, eq(reviewTakedownAlerts.locationId, locations.id))
    .where(where)
    .orderBy(desc(reviewTakedownAlerts.confirmedAt))
    .limit(pagination.pageSize)
    .offset((pagination.page - 1) * pagination.pageSize);

  return { rows, totalCount };
}

export type StaleReviewRow = {
  locationId: string;
  locationName: string;
  clientId: string;
  clientName: string;
  clientSlug: string;
  flaggedAt: Date;
  lastReviewAt: Date | null;
  reviewCount: number;
  mapsUrl: string | null;
};

// Cross-client list of locations currently flagged as not getting reviews —
// i.e. reviewStaleAlertedAt is set, which the poll keeps in step with live
// staleness (set when a location crosses REVIEW_STALE_DAYS of silence, cleared
// the poll a new review arrives). Companion to listTakedownAlerts on the
// /takedowns page. lastReviewAt/reviewCount are read live from the reviews
// table (live reviews only, matching how the flag itself is decided) rather
// than from a daily-metrics snapshot, so the "last review" shown is current.
export async function listStaleReviewLocations(): Promise<StaleReviewRow[]> {
  const flagged = await db
    .select({
      locationId: locations.id,
      locationName: locations.name,
      clientId: clients.id,
      clientName: clients.name,
      clientSlug: clients.slug,
      flaggedAt: locations.reviewStaleAlertedAt,
      mapsUrl: locations.placeGoogleMapsUri,
    })
    .from(locations)
    .innerJoin(clients, eq(locations.clientId, clients.id))
    .where(and(eq(locations.status, "active"), isNotNull(locations.reviewStaleAlertedAt)))
    .orderBy(desc(locations.reviewStaleAlertedAt));

  if (flagged.length === 0) return [];

  const ids = flagged.map((f) => f.locationId);
  const agg = await db
    .select({
      locationId: reviews.locationId,
      lastReviewAt: sql<Date | null>`max(${reviews.createdAt})`,
      reviewCount: sql<number>`count(${reviews.id})::int`,
    })
    .from(reviews)
    .where(and(inArray(reviews.locationId, ids), isNull(reviews.missingSinceAt)))
    .groupBy(reviews.locationId);
  const aggByLocation = new Map(agg.map((a) => [a.locationId, a]));

  return flagged.map((f) => {
    const a = aggByLocation.get(f.locationId);
    return {
      locationId: f.locationId,
      locationName: f.locationName,
      clientId: f.clientId,
      clientName: f.clientName,
      clientSlug: f.clientSlug,
      // Non-null in practice: the flag is only ever set with a timestamp.
      flaggedAt: f.flaggedAt!,
      lastReviewAt: a?.lastReviewAt ? new Date(a.lastReviewAt) : null,
      reviewCount: a?.reviewCount ?? 0,
      mapsUrl: f.mapsUrl,
    };
  });
}
