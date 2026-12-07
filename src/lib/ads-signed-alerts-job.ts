import { and, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { db } from "./db/client";
import { adsSignedCases, ppcAdsDaily, ppcCallrailTagCategories, ppcCampaigns } from "./db/schema";
import { pullCallCampaigns, pullFormCampaigns } from "./callrail";
import { isSignedCall, personKey, type SignedCase } from "./ads-cost-per-case";
import { clients, forClient, refreshTokenFor, type Client } from "./queries-ads-cost-per-case";
import { pullDailyMetrics } from "./google-ads";
import { costWindowStart, signedAlertToSlack, type SignedAlert } from "./ads-signed-alerts";
import { addDays } from "./ads-account-health";
import { toIsoDateEastern, todayIsoEastern, yesterdayIsoEastern } from "./date-utils";
import { stringifyError } from "./leads/sync";

// Hourly job behind the signed-case Slack alert (ads-signed-alerts.ts).
//
// Per account: read the last RECENT_DAYS of CallRail calls and forms (cheap)
// and look for signed people not seen before. Only when there is one does it
// run the full cost-per-case read (90 days of calls + first-touch lookback +
// Google's call matching) to find where that person first came from. Each
// person is stored once in ads_signed_cases, so a case is announced once.
//
// Forward only, no backfill: an account's first run stores everyone already
// signed as "seed" without announcing them. A Signed tag added to a call
// older than RECENT_DAYS is not picked up.
export const RECENT_DAYS = 30;
const SEEDED = "__seeded__";

export type SignedAlertsRun = {
  checked: number;
  seeded: Array<{ account: string; existing: number }>;
  announced: Array<{ account: string; text: string; sent: boolean }>;
  notAds: number;
  errors: Array<{ account: string; error: string }>;
};

type Post = (m: { text: string; blocks: unknown[] }) => Promise<{ sent: boolean }>;

async function signedTagsFor(clientId: string): Promise<string[]> {
  const tags = await db
    .select({ tag: ppcCallrailTagCategories.callrailTagName })
    .from(ppcCallrailTagCategories)
    .where(and(eq(ppcCallrailTagCategories.ppcClientId, clientId), eq(ppcCallrailTagCategories.rollup, "real")));
  return tags.length ? tags.map((t) => t.tag) : ["Signed"];
}

// What a case cost: spend from `from` until now, read live from Google Ads
// (stored spend is synced once a day, for yesterday, so it would always miss
// today). The campaign's, by Google ids, or with no campaign the account's;
// LSA never counts. If Google Ads can't be read, stored spend through
// yesterday, and the alert says so (costTo).
async function caseCost(c: Client, from: string, today: string, campaignIds: string[] | null): Promise<{ cost: number; costTo: string | null; costStale?: boolean }> {
  try {
    const token = c.customerId ? await refreshTokenFor(c) : null;
    if (token && c.customerId) {
      const rows = await pullDailyMetrics(token, c.customerId, from, today);
      const micros = rows
        .filter((r) => (campaignIds ? campaignIds.includes(r.campaignId) : r.advertisingChannelType !== "LOCAL_SERVICES"))
        .reduce((sum, r) => sum + r.costMicros, 0n);
      return { cost: Number(micros) / 1_000_000, costTo: null };
    }
  } catch (e) {
    console.error(`[signed-alerts] live spend failed for ${c.name}, using stored spend:`, e);
  }
  const to = yesterdayIsoEastern();
  return { cost: from <= to ? await storedSpend(c.id, from, to, campaignIds) : 0, costTo: to, costStale: true };
}

async function storedSpend(clientId: string, from: string, to: string, campaignIds: string[] | null): Promise<number> {
  const [row] = await db
    .select({ cost: sql<string>`coalesce(sum(${ppcAdsDaily.costMicros}), 0)` })
    .from(ppcAdsDaily)
    .innerJoin(ppcCampaigns, eq(ppcAdsDaily.campaignId, ppcCampaigns.id))
    .where(
      and(
        eq(ppcAdsDaily.ppcClientId, clientId),
        gte(ppcAdsDaily.date, from),
        lte(ppcAdsDaily.date, to),
        sql`coalesce(${ppcCampaigns.advertisingChannelType}, '') <> 'LOCAL_SERVICES'`,
        campaignIds ? inArray(ppcCampaigns.googleAdsCampaignId, campaignIds) : undefined,
      ),
    );
  return Number(row?.cost ?? 0) / 1_000_000;
}

const overlaps = (a: string[] | null, b: string[] | null) => !!a && !!b && a.some((x) => b.includes(x));

async function runClient(c: Client & { companyId: string }, group: Client[], today: string, dry: boolean, post: Post, appUrl: string, out: SignedAlertsRun) {
  const seen = await db.select().from(adsSignedCases).where(eq(adsSignedCases.ppcClientId, c.id));
  const seededRow = seen.find((r) => r.personKey === SEEDED);
  const seenKeys = new Set(seen.map((r) => r.personKey));

  // An earlier announcement whose Slack post failed: try it again.
  if (!dry) {
    for (const r of seen.filter((r) => r.kind === "ads" && !r.slackSentAt)) {
      const res = await post(rowToMessage(r, c, seededRow, seen, appUrl));
      if (res.sent) await db.update(adsSignedCases).set({ slackSentAt: new Date() }).where(eq(adsSignedCases.id, r.id));
    }
  }

  const signedTags = await signedTagsFor(c.id);
  const from = addDays(today, -RECENT_DAYS);
  const [calls, forms] = await Promise.all([pullCallCampaigns(c.companyId, from, today), pullFormCampaigns(c.companyId, from, today)]);
  const signedKeys = [...new Set([...calls, ...forms].filter((x) => isSignedCall(x, signedTags)).map(personKey))];

  if (!seededRow) {
    out.seeded.push({ account: c.name, existing: signedKeys.length });
    if (dry) return;
    await db
      .insert(adsSignedCases)
      .values([SEEDED, ...signedKeys].map((k) => ({ ppcClientId: c.id, personKey: k, kind: "seed" })))
      .onConflictDoNothing();
    return;
  }

  const fresh = signedKeys.filter((k) => !seenKeys.has(k));
  if (!fresh.length) return;

  const full = await forClient(c, addDays(today, -89), today);
  if (!full.ok) throw new Error(full.error);
  const trackingStart = toIsoDateEastern(seededRow.detectedAt);
  const adsRows = seen.filter((r) => r.kind === "ads");

  for (const key of fresh) {
    const k: SignedCase | undefined = full.result.cases.find((x) => x.key === key);
    if (!k || !k.fromAds) {
      out.notAds += 1;
      if (!dry) await db.insert(adsSignedCases).values({ ppcClientId: c.id, personKey: key, kind: "not_ads" }).onConflictDoNothing();
      continue;
    }
    const ids = k.campaign?.ids.length ? k.campaign.ids : null;
    const sameBucket = adsRows.filter((r) => (ids ? overlaps(r.campaignIds, ids) : !r.campaignIds?.length));
    const prev = sameBucket.sort((a, b) => b.detectedAt.getTime() - a.detectedAt.getTime())[0];
    const window = costWindowStart(prev ? toIsoDateEastern(prev.detectedAt) : null, trackingStart, today);
    const { cost, costTo, costStale } = window.since === "same_day" ? { cost: 0, costTo: null, costStale: false } : await caseCost(c, window.from, today, ids);

    // Accounts sharing this CallRail company: a case with no campaign on the
    // call shows up for each of them — announce it once, naming them all.
    const sharing = ids ? [] : group.filter((g) => g.id !== c.id).map((g) => g.name);
    if (!ids && sharing.length) {
      const already = await db
        .select({ id: adsSignedCases.id })
        .from(adsSignedCases)
        .where(and(inArray(adsSignedCases.ppcClientId, group.map((g) => g.id)), eq(adsSignedCases.personKey, key), eq(adsSignedCases.kind, "ads"), isNull(adsSignedCases.campaignIds)));
      if (already.length) {
        if (!dry) await db.insert(adsSignedCases).values({ ppcClientId: c.id, personKey: key, kind: "ads", slackSentAt: new Date() }).onConflictDoNothing();
        continue;
      }
    }

    const alert: SignedAlert = {
      clientId: c.id,
      accounts: [c.name, ...sharing],
      campaign: k.campaign?.name ?? null,
      firstTouch: k.firstTouch,
      cost,
      costFrom: window.from,
      costTo,
      costStale,
      since: window.since,
      nth: sameBucket.length + 1,
      trackingStart,
    };
    const message = signedAlertToSlack(alert, appUrl);
    if (dry) {
      out.announced.push({ account: c.name, text: message.text, sent: false });
      continue;
    }
    const inserted = await db
      .insert(adsSignedCases)
      .values({
        ppcClientId: c.id,
        personKey: key,
        kind: "ads",
        campaignIds: ids,
        campaignName: k.campaign?.name ?? null,
        firstTouchSource: k.firstTouch.source,
        firstTouchForm: k.firstTouch.form,
        firstTouchAt: new Date(k.firstTouch.at),
        signedCallAt: new Date(k.signedAt),
        cost: cost.toFixed(2),
        costFrom: window.from,
        costTo,
      })
      .onConflictDoNothing()
      .returning({ id: adsSignedCases.id });
    if (!inserted.length) continue; // another run got it
    const res = await post(message);
    if (res.sent) await db.update(adsSignedCases).set({ slackSentAt: new Date() }).where(eq(adsSignedCases.id, inserted[0].id));
    out.announced.push({ account: c.name, text: message.text, sent: res.sent });
    // Counts toward the next case's cost window and number in this same run.
    const [row] = await db.select().from(adsSignedCases).where(eq(adsSignedCases.id, inserted[0].id));
    if (row) adsRows.push(row);
  }
}

// Rebuilds a stored announcement whose post failed.
function rowToMessage(
  r: typeof adsSignedCases.$inferSelect,
  c: Client,
  seededRow: typeof adsSignedCases.$inferSelect | undefined,
  seen: Array<typeof adsSignedCases.$inferSelect>,
  appUrl: string,
) {
  const trackingStart = seededRow ? toIsoDateEastern(seededRow.detectedAt) : r.costFrom ?? "";
  const bucket = seen.filter((x) => x.kind === "ads" && x.detectedAt <= r.detectedAt && (r.campaignIds?.length ? overlaps(x.campaignIds, r.campaignIds) : !x.campaignIds?.length));
  return signedAlertToSlack(
    {
      clientId: c.id,
      accounts: [c.name],
      campaign: r.campaignName,
      firstTouch: { at: r.firstTouchAt?.toISOString() ?? "", source: r.firstTouchSource ?? "", form: !!r.firstTouchForm },
      cost: Number(r.cost ?? 0),
      costFrom: r.costFrom ?? trackingStart,
      costTo: r.costTo ?? toIsoDateEastern(r.detectedAt),
      costStale: !!r.costTo,
      since: r.costFrom && r.costFrom > trackingStart ? "previous_case" : "tracking_start",
      nth: bucket.length,
      trackingStart,
    },
    appUrl,
  );
}

export async function runSignedAlerts(opts: { dry: boolean; post: Post; appUrl: string }): Promise<SignedAlertsRun> {
  const today = todayIsoEastern();
  const all = (await clients()).filter((c): c is Client & { companyId: string } => !!c.companyId);
  // Accounts on the same CallRail company run one after another in one worker.
  const byCompany = new Map<string, Array<Client & { companyId: string }>>();
  for (const c of all) byCompany.set(c.companyId, [...(byCompany.get(c.companyId) ?? []), c]);
  const groups = [...byCompany.values()];
  const out: SignedAlertsRun = { checked: all.length, seeded: [], announced: [], notAds: 0, errors: [] };
  const worker = async () => {
    for (let g = groups.shift(); g; g = groups.shift()) {
      for (const c of g) {
        try {
          await runClient(c, g, today, opts.dry, opts.post, opts.appUrl, out);
        } catch (e) {
          out.errors.push({ account: c.name, error: stringifyError(e) });
        }
      }
    }
  };
  await Promise.all(Array.from({ length: 3 }, worker));
  return out;
}


// Preview: what the alert would have said for each account's most recent
// signed case from ads in the last 90 days, as if tracking had started 90
// days ago (its campaign's previous case in that window sets the cost
// window). Reads only — nothing is stored or posted.
export async function previewSignedAlerts(appUrl: string): Promise<Array<{ account: string; signedAt: string; message: { text: string; blocks: unknown[] } }>> {
  const today = todayIsoEastern();
  const start = addDays(today, -89);
  const queue = (await clients()).filter((c): c is Client & { companyId: string } => !!c.companyId);
  const out: Array<{ account: string; signedAt: string; message: { text: string; blocks: unknown[] } }> = [];
  const worker = async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      const full = await forClient(c, start, today);
      if (!full.ok) continue;
      const ads = full.result.cases.filter((k) => k.fromAds).sort((a, b) => a.signedAt.localeCompare(b.signedAt));
      const last = ads.at(-1);
      if (!last) continue;
      const ids = last.campaign?.ids.length ? last.campaign.ids : null;
      const bucket = ads.filter((k) => (ids ? !!k.campaign && k.campaign.ids.some((x) => ids.includes(x)) : !k.campaign));
      const prev = bucket.at(-2);
      const lastDay = last.signedAt.slice(0, 10);
      const window = costWindowStart(prev ? prev.signedAt.slice(0, 10) : null, start, lastDay);
      const spend = window.since === "same_day" ? { cost: 0, costTo: lastDay } : await caseCost(c, window.from, lastDay, ids);
      out.push({
        account: c.name,
        signedAt: last.signedAt,
        message: signedAlertToSlack(
          {
            clientId: c.id,
            accounts: [c.name],
            campaign: last.campaign?.name ?? null,
            firstTouch: last.firstTouch,
            cost: spend.cost,
            costFrom: window.from,
            costTo: lastDay,
            costStale: spend.costStale,
            since: window.since,
            nth: bucket.length,
            trackingStart: start,
          },
          appUrl,
        ),
      });
    }
  };
  await Promise.all(Array.from({ length: 3 }, worker));
  return out.sort((a, b) => b.signedAt.localeCompare(a.signedAt));
}
