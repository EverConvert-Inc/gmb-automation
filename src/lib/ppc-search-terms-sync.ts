import { createHash } from "node:crypto";
import { and, asc, eq, gte, lte, sql } from "drizzle-orm";
import { db } from "./db/client";
import {
  oauthCredentials,
  ppcClients,
  ppcKeywordsDaily,
  ppcPmaxSearchTermsDaily,
  ppcSearchCampaignsDaily,
  ppcSearchTermConversionsDaily,
  ppcSearchTermsDaily,
  ppcSyncJobs,
} from "./db/schema";
import { decryptString } from "./crypto";
import { eachIsoDate } from "./ads-dashboard-compare";
import {
  pullKeywordDaily,
  pullSearchCampaignDaily,
  pullSearchTermDaily,
  type KeywordDailyRow,
  type SearchCampaignDailyRow,
  type SearchTermDailyRow,
} from "./google-ads";
import { restAccessToken } from "./google-ads-rest";
import {
  pullAccountNegatives,
  pullPmaxSearchTerms,
  pullSearchTermConversions,
  type AccountNegatives,
} from "./google-ads-search-terms";
import { recomputeBlocked, replaceNegatives } from "./ppc-negatives-store";

// Keyword + search-term + Search-campaign-total sync for the Ads Dashboard. Separate from
// ppc-sync.ts's campaign-level sync on purpose: its own job kind, its own
// tables, and a failure here never touches ppc_ads_daily.
//
// Every run REPLACES the whole window per client (delete + insert in one
// transaction) rather than upserting row by row. Google credits a
// conversion to the click date, so a day's numbers keep moving for weeks —
// the cron therefore re-pulls a trailing 30 days — and replacing the window
// also clears any row Google no longer reports, which an upsert would leave
// behind as stale spend.
//
// The same run also pulls each term's conversions split by conversion
// action (so a phone tap can be told from a lead), the account's negative
// keywords (so a term that is already blocked is known as blocked) and
// Performance Max search terms. The conversion split belongs to the same
// window and is required like the three pulls above. Negatives and
// Performance Max terms are a different kind of data — current state, and a
// separate campaign type — so if one of those reads fails, the rest of the
// sync still lands, what was stored for it is left as it was, and the job
// records a warning instead of failing.

export const SEARCH_TERMS_TRAILING_DAYS = 30;
const JOB_KIND = "google_ads_search_terms";
const INSERT_BATCH = 1000;
// Clients synced at once. Each holds a 30-day result set in memory and a
// transaction open, and the pool is 5 connections — keep this below it.
const CLIENT_CONCURRENCY = 3;

type SyncOpts = {
  fromDate: string; // YYYY-MM-DD
  toDate: string; // YYYY-MM-DD
  triggeredBy?: string;
};

// See ppc-sync.ts's stringifyError for why caught errors are never cast to
// Error directly.
function stringifyError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

export function hashSearchTerm(term: string): string {
  return createHash("md5").update(term).digest("hex");
}

// Collapses API rows that share a table's unique key into one row by
// summing metrics, so a duplicate from Google can never abort the insert on
// the unique constraint. Names take the last value seen.
export function mergeKeywordRows(rows: KeywordDailyRow[]): KeywordDailyRow[] {
  const byKey = new Map<string, KeywordDailyRow>();
  for (const r of rows) {
    if (!r.date || !r.adGroupId || !r.criterionId) continue;
    const key = [r.adGroupId, r.criterionId, r.date].join("\u0000");
    const prev = byKey.get(key);
    byKey.set(key, prev ? { ...r, ...sumMetrics(prev, r) } : r);
  }
  return Array.from(byKey.values());
}

export function mergeSearchTermRows(rows: SearchTermDailyRow[]): SearchTermDailyRow[] {
  const byKey = new Map<string, SearchTermDailyRow>();
  for (const r of rows) {
    if (!r.date || !r.adGroupId || !r.searchTerm) continue;
    const key = [
      r.date,
      r.adGroupId,
      r.searchTerm,
      r.keywordText,
      r.keywordMatchType,
      r.searchTermMatchType,
    ].join("\u0000");
    const prev = byKey.get(key);
    byKey.set(key, prev ? { ...r, ...sumMetrics(prev, r) } : r);
  }
  return Array.from(byKey.values());
}

export function mergeCampaignRows(rows: SearchCampaignDailyRow[]): SearchCampaignDailyRow[] {
  const byKey = new Map<string, SearchCampaignDailyRow>();
  for (const r of rows) {
    if (!r.date || !r.campaignId) continue;
    const key = [r.campaignId, r.date].join("\u0000");
    const prev = byKey.get(key);
    byKey.set(key, prev ? { ...r, ...sumMetrics(prev, r) } : r);
  }
  return Array.from(byKey.values());
}

type Metrics = {
  clicks: number;
  impressions: number;
  costMicros: bigint;
  conversions: number;
  conversionsValue: number;
};

function sumMetrics(a: Metrics, b: Metrics): Metrics {
  return {
    clicks: a.clicks + b.clicks,
    impressions: a.impressions + b.impressions,
    costMicros: a.costMicros + b.costMicros,
    conversions: a.conversions + b.conversions,
    conversionsValue: a.conversionsValue + b.conversionsValue,
  };
}

// Coverage marker. Google returns no row for a day with no impressions, so
// stored rows alone cannot tell "synced, nothing happened" from "never
// synced". Each run therefore also writes one all-zero row per date of its
// window into ppc_search_campaigns_daily under this campaign id. The markers
// live in the same table and are replaced by the same delete as the data, so
// a date carries a marker exactly when its data came from a completed run.
// Being all zeros they change no sum; the reports count them to decide
// whether a comparison window is complete enough to show a Change.
export const SYNC_COVERAGE_CAMPAIGN_ID = "__synced__";

export function coverageMarkerRows(fromDate: string, toDate: string): SearchCampaignDailyRow[] {
  return eachIsoDate(fromDate, toDate).map((date) => ({
    date,
    campaignId: SYNC_COVERAGE_CAMPAIGN_ID,
    campaignName: "",
    clicks: 0,
    impressions: 0,
    costMicros: BigInt(0),
    conversions: 0,
    conversionsValue: 0,
  }));
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function syncSearchTermsForClient(
  ppcClientId: string,
  opts: SyncOpts,
): Promise<{ jobId: string; keywordRows: number; searchTermRows: number; campaignRows: number; warnings: string[] }> {
  const [job] = await db
    .insert(ppcSyncJobs)
    .values({
      ppcClientId,
      kind: JOB_KIND,
      status: "running",
      startedAt: new Date(),
      triggeredBy: opts.triggeredBy ?? "manual",
    })
    .returning();
  const jobId = job.id;

  try {
    const client = await db.query.ppcClients.findFirst({
      where: eq(ppcClients.id, ppcClientId),
    });
    if (!client) throw new Error(`PPC client ${ppcClientId} not found`);
    if (!client.googleAdsOauthTokenId || !client.googleAdsCustomerId) {
      throw new Error("PPC client is not linked to Google Ads");
    }
    const cred = await db.query.oauthCredentials.findFirst({
      where: eq(oauthCredentials.id, client.googleAdsOauthTokenId),
    });
    if (!cred) throw new Error("OAuth credential row missing");
    const refreshToken = decryptString(cred.refreshTokenEncrypted);

    // Every pull must succeed before anything is deleted: the three tables
    // are subtracted from each other (the two gap rows), so they always
    // have to describe the same window as of the same run.
    const rest = {
      token: await restAccessToken(refreshToken),
      customerId: client.googleAdsCustomerId,
      loginCustomerId: client.googleAdsLoginCustomerId,
    };
    const optional = async <T>(what: string, pull: Promise<T>): Promise<{ value: T | null; warning: string | null }> => {
      try {
        return { value: await pull, warning: null };
      } catch (err) {
        const warning = `${what} not refreshed: ${stringifyError(err)}`;
        console.warn(`[ppc-search-terms-sync] ${client.name}: ${warning}`);
        return { value: null, warning };
      }
    };
    const pullStartedAt = new Date();
    const [keywordRaw, searchTermRaw, campaignRaw, conversionRaw, negativesPull, pmaxPull] = await Promise.all([
      pullKeywordDaily(refreshToken, client.googleAdsCustomerId, opts.fromDate, opts.toDate, client.googleAdsLoginCustomerId),
      pullSearchTermDaily(refreshToken, client.googleAdsCustomerId, opts.fromDate, opts.toDate, client.googleAdsLoginCustomerId),
      pullSearchCampaignDaily(refreshToken, client.googleAdsCustomerId, opts.fromDate, opts.toDate, client.googleAdsLoginCustomerId),
      pullSearchTermConversions(rest, opts.fromDate, opts.toDate),
      optional<AccountNegatives>("Negative keywords", pullAccountNegatives(rest)),
      optional<Awaited<ReturnType<typeof pullPmaxSearchTerms>>>("Performance Max search terms", pullPmaxSearchTerms(rest, opts.fromDate, opts.toDate)),
    ]);
    const warnings = [negativesPull.warning, pmaxPull.warning].filter((w): w is string => w !== null);
    // Search campaigns only, all three: the campaign pull is filtered to
    // SEARCH, but keyword_view also carries Display keywords and
    // search_term_view can carry Shopping terms. Left in, they'd make the
    // keyword / listed-term totals exceed the campaign total and the gap rows
    // go negative. A Search campaign with terms or keywords always has
    // campaign rows in the same window, so its id is in this set.
    const searchCampaignIds = new Set(campaignRaw.map((r) => r.campaignId));
    const keywordRows = mergeKeywordRows(keywordRaw.filter((r) => searchCampaignIds.has(r.campaignId)));
    const searchTermRows = mergeSearchTermRows(searchTermRaw.filter((r) => searchCampaignIds.has(r.campaignId)));
    const campaignRows = mergeCampaignRows(campaignRaw);
    const conversionRows = conversionRaw.filter((r) => searchCampaignIds.has(r.campaignId));
    const pmax = pmaxPull.value;

    await db.transaction(async (tx) => {
      // One run per client at a time (cron vs a "Sync" click, or two people
      // syncing the same client): without it the second run's delete can't
      // see the first's uncommitted rows and its insert fails on the unique
      // keys. Held until this transaction ends.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ppc-search-terms:${ppcClientId}`}))`);
      await tx
        .delete(ppcKeywordsDaily)
        .where(
          and(
            eq(ppcKeywordsDaily.ppcClientId, ppcClientId),
            gte(ppcKeywordsDaily.date, opts.fromDate),
            lte(ppcKeywordsDaily.date, opts.toDate),
          ),
        );
      for (const batch of chunk(keywordRows, INSERT_BATCH)) {
        await tx.insert(ppcKeywordsDaily).values(
          batch.map((r) => ({
            ppcClientId,
            date: r.date,
            googleAdsCampaignId: r.campaignId,
            campaignName: r.campaignName,
            adGroupId: r.adGroupId,
            adGroupName: r.adGroupName,
            criterionId: r.criterionId,
            keywordText: r.keywordText,
            matchType: r.matchType,
            clicks: r.clicks,
            impressions: r.impressions,
            costMicros: r.costMicros,
            conversions: r.conversions.toFixed(2),
            conversionsValue: r.conversionsValue.toFixed(2),
          })),
        );
      }

      await tx
        .delete(ppcSearchTermsDaily)
        .where(
          and(
            eq(ppcSearchTermsDaily.ppcClientId, ppcClientId),
            gte(ppcSearchTermsDaily.date, opts.fromDate),
            lte(ppcSearchTermsDaily.date, opts.toDate),
          ),
        );
      for (const batch of chunk(searchTermRows, INSERT_BATCH)) {
        await tx.insert(ppcSearchTermsDaily).values(
          batch.map((r) => ({
            ppcClientId,
            date: r.date,
            googleAdsCampaignId: r.campaignId,
            campaignName: r.campaignName,
            adGroupId: r.adGroupId,
            adGroupName: r.adGroupName,
            searchTerm: r.searchTerm,
            searchTermHash: hashSearchTerm(r.searchTerm),
            keywordText: r.keywordText,
            keywordMatchType: r.keywordMatchType,
            searchTermMatchType: r.searchTermMatchType,
            status: r.status,
            clicks: r.clicks,
            impressions: r.impressions,
            costMicros: r.costMicros,
            conversions: r.conversions.toFixed(2),
            conversionsValue: r.conversionsValue.toFixed(2),
          })),
        );
      }

      await tx
        .delete(ppcSearchTermConversionsDaily)
        .where(
          and(
            eq(ppcSearchTermConversionsDaily.ppcClientId, ppcClientId),
            gte(ppcSearchTermConversionsDaily.date, opts.fromDate),
            lte(ppcSearchTermConversionsDaily.date, opts.toDate),
            // Performance Max rows (empty ad group) are only replaced when
            // that pull succeeded.
            pmax ? undefined : sql`${ppcSearchTermConversionsDaily.adGroupId} <> ''`,
          ),
        );
      for (const batch of chunk([...conversionRows, ...(pmax?.conversions ?? [])], INSERT_BATCH)) {
        await tx.insert(ppcSearchTermConversionsDaily).values(
          batch.map((r) => ({
            ppcClientId,
            date: r.date,
            googleAdsCampaignId: r.campaignId,
            adGroupId: r.adGroupId,
            searchTerm: r.searchTerm,
            searchTermHash: hashSearchTerm(r.searchTerm),
            conversionActionId: r.conversionActionId,
            actionName: r.actionName,
            actionType: r.actionType,
            actionCategory: r.actionCategory,
            actionOrigin: r.actionOrigin,
            bucket: r.bucket,
            conversions: r.conversions.toFixed(2),
            allConversions: r.allConversions.toFixed(2),
          })),
        );
      }

      if (pmax) {
        await tx
          .delete(ppcPmaxSearchTermsDaily)
          .where(
            and(
              eq(ppcPmaxSearchTermsDaily.ppcClientId, ppcClientId),
              gte(ppcPmaxSearchTermsDaily.date, opts.fromDate),
              lte(ppcPmaxSearchTermsDaily.date, opts.toDate),
            ),
          );
        for (const batch of chunk(pmax.terms, INSERT_BATCH)) {
          await tx.insert(ppcPmaxSearchTermsDaily).values(
            batch.map((r) => ({
              ppcClientId,
              date: r.date,
              googleAdsCampaignId: r.campaignId,
              campaignName: r.campaignName,
              searchTerm: r.searchTerm,
              searchTermHash: hashSearchTerm(r.searchTerm),
              clicks: r.clicks,
              impressions: r.impressions,
              costMicros: r.costMicros,
              conversions: r.conversions.toFixed(2),
            })),
          );
        }
      }

      await tx
        .delete(ppcSearchCampaignsDaily)
        .where(
          and(
            eq(ppcSearchCampaignsDaily.ppcClientId, ppcClientId),
            gte(ppcSearchCampaignsDaily.date, opts.fromDate),
            lte(ppcSearchCampaignsDaily.date, opts.toDate),
          ),
        );
      const campaignAndMarkers = [
        ...campaignRows.filter((r) => r.campaignId !== SYNC_COVERAGE_CAMPAIGN_ID),
        ...coverageMarkerRows(opts.fromDate, opts.toDate),
      ];
      for (const batch of chunk(campaignAndMarkers, INSERT_BATCH)) {
        await tx.insert(ppcSearchCampaignsDaily).values(
          batch.map((r) => ({
            ppcClientId,
            date: r.date,
            googleAdsCampaignId: r.campaignId,
            campaignName: r.campaignName,
            clicks: r.clicks,
            impressions: r.impressions,
            costMicros: r.costMicros,
            conversions: r.conversions.toFixed(2),
            conversionsValue: r.conversionsValue.toFixed(2),
          })),
        );
      }

      // Last: the account's negatives as they are now, then every stored
      // term (these new rows and the older ones) re-stamped against them.
      // Negatives added or undone from the app since the pull began are not
      // in what was pulled; replacing the stored copy with it would show
      // those terms as open (or still blocked) until the next run. Keep the
      // stored copy this time — the app's own writes keep it current.
      if (negativesPull.value) {
        const since = new Date(pullStartedAt.getTime() - 60_000).toISOString();
        const changed = await tx.execute(sql`
          select 1 from ppc_negative_keyword_sends s
          where s.ppc_client_id = ${ppcClientId}
            and (s.created_at >= ${since}::timestamptz
              or exists (select 1 from jsonb_array_elements(s.result -> 'created') e where (e ->> 'undoneAt') >= ${since}))
          limit 1`);
        const negativesStale = (Array.isArray(changed) ? changed : ((changed as { rows?: unknown[] }).rows ?? [])).length > 0;
        if (!negativesStale) await replaceNegatives(tx, ppcClientId, negativesPull.value);
      }
      await recomputeBlocked(tx, ppcClientId);
    });

    await db
      .update(ppcSyncJobs)
      .set({ status: "completed", completedAt: new Date(), errorMessage: warnings.length > 0 ? warnings.join(" | ").slice(0, 2000) : null })
      .where(eq(ppcSyncJobs.id, jobId));
    return {
      jobId,
      keywordRows: keywordRows.length,
      searchTermRows: searchTermRows.length,
      campaignRows: campaignRows.length,
      warnings,
    };
  } catch (err) {
    const msg = stringifyError(err);
    // Deliberately does not write ppc_clients.lastSyncError — that field
    // belongs to the campaign/CallRail syncs and drives their status UI.
    await db
      .update(ppcSyncJobs)
      .set({ status: "failed", completedAt: new Date(), errorMessage: msg.slice(0, 2000) })
      .where(eq(ppcSyncJobs.id, jobId));
    throw err;
  }
}

// One batch of clients for a batched backfill. The cron route has a
// 300-second limit, so a long window (days=400) across every client cannot
// be relied on to finish in one request; the caller walks the client list
// in groups instead. Pure, so the paging arithmetic is testable.
export type ClientBatch = { offset: number; limit: number };

export function sliceClientBatch<T>(
  clients: T[],
  batch: ClientBatch | undefined,
): { selected: T[]; nextOffset: number | null } {
  if (!batch) return { selected: clients, nextOffset: null };
  const end = batch.offset + batch.limit;
  return {
    selected: clients.slice(batch.offset, end),
    nextOffset: end < clients.length ? end : null,
  };
}

// Reads ?offset= / ?limit= for the cron route. Either one switches batching
// on; a missing offset is 0. Anything that is not a whole number in range is
// an error rather than a silent default, so a typo can never quietly sync
// the wrong group (or everyone).
export const MAX_BATCH_LIMIT = 50;
export const DEFAULT_BATCH_LIMIT = 8;

export function parseClientBatch(
  offsetRaw: string | null,
  limitRaw: string | null,
): { batch: ClientBatch | undefined } | { error: string } {
  if (offsetRaw === null && limitRaw === null) return { batch: undefined };
  const whole = (raw: string) => (/^\d+$/.test(raw) ? Number(raw) : Number.NaN);
  const offset = offsetRaw === null ? 0 : whole(offsetRaw);
  const limit = limitRaw === null ? DEFAULT_BATCH_LIMIT : whole(limitRaw);
  if (!Number.isSafeInteger(offset)) return { error: "offset must be a whole number, 0 or more" };
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BATCH_LIMIT) {
    return { error: `limit must be a whole number from 1 to ${MAX_BATCH_LIMIT}` };
  }
  return { batch: { offset, limit } };
}

// Best-effort sweep across active, Ads-linked PPC clients: all of them, or
// one batch. Per-client errors are collected, never thrown. Clients are
// ordered oldest first (then by id), so offsets stay put between requests
// and a client added mid-backfill lands at the end instead of shifting a
// group. Each client is still replaced per window in its own transaction,
// so re-running a batch is safe.
export async function syncAllSearchTerms(opts: SyncOpts & { batch?: ClientBatch }): Promise<{
  totalClients: number;
  offset: number;
  nextOffset: number | null;
  synced: number;
  errored: number;
  keywordRows: number;
  searchTermRows: number;
  clients: Array<{ ppcClientId: string; name: string; seconds: number; ok: boolean }>;
  errors: Array<{ ppcClientId: string; message: string }>;
}> {
  const candidates = await db.query.ppcClients.findMany({
    where: and(
      eq(ppcClients.isActive, true),
      sql`${ppcClients.googleAdsOauthTokenId} is not null`,
      sql`${ppcClients.googleAdsCustomerId} is not null`,
    ),
    orderBy: [asc(ppcClients.createdAt), asc(ppcClients.id)],
  });
  const { selected, nextOffset } = sliceClientBatch(candidates, opts.batch);

  const result = {
    totalClients: candidates.length,
    offset: opts.batch?.offset ?? 0,
    nextOffset,
    synced: 0,
    errored: 0,
    keywordRows: 0,
    searchTermRows: 0,
    clients: [] as Array<{ ppcClientId: string; name: string; seconds: number; ok: boolean }>,
    errors: [] as Array<{ ppcClientId: string; message: string }>,
  };
  const queue = [...selected];
  await Promise.all(
    Array.from({ length: Math.min(CLIENT_CONCURRENCY, queue.length) }, async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        const started = Date.now();
        const done = (ok: boolean) =>
          result.clients.push({
            ppcClientId: c!.id,
            name: c!.name,
            seconds: Math.round((Date.now() - started) / 100) / 10,
            ok,
          });
        try {
          const r = await syncSearchTermsForClient(c.id, {
            fromDate: opts.fromDate,
            toDate: opts.toDate,
            triggeredBy: opts.triggeredBy,
          });
          result.synced += 1;
          result.keywordRows += r.keywordRows;
          result.searchTermRows += r.searchTermRows;
          done(true);
        } catch (err) {
          result.errored += 1;
          result.errors.push({ ppcClientId: c.id, message: stringifyError(err) });
          done(false);
        }
      }
    }),
  );
  return result;
}
