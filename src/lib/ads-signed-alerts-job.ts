import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "./db/client";
import { adsSignedCases } from "./db/schema";
import { pullCallCampaigns, pullFormCampaigns } from "./callrail";
import { FIRST_TOUCH_LOOKBACK_DAYS, isSignedCall, personKey, type CallForCase, type SignedCase } from "./ads-cost-per-case";
import { clients, forClient, refreshTokenFor, tagRules, type Client } from "./queries-ads-cost-per-case";
import { pullDailyMetrics } from "./google-ads";
import { campaignCaseCost, pickOwner, signedAlertToSlack, type SignedAlert } from "./ads-signed-alerts";
import { addDays } from "./ads-account-health";
import { toIsoDateEastern, todayIsoEastern } from "./date-utils";
import { stringifyError } from "./leads/sync";

// Job behind the signed-case Slack alert (ads-signed-alerts.ts). Runs for
// one CallRail company the moment CallRail's webhook reports a Signed tag
// (runSignedAlertsForCompany), and hourly for every company as the safety
// net: form fills never fire the webhook, and a webhook can be missed.
//
// Per CallRail company (accounts sharing one are handled together): read the
// last RECENT_DAYS of calls and forms (cheap) and look for signed people not
// seen before. Only when there is one does it run the full cost-per-case
// read (90 days + first-touch lookback + Google's call matching) to find
// where that person first came from. Each person is stored once per account
// in ads_signed_cases, so a case is announced once.
//
// Forward only, no backfill: an account's first run stores everyone already
// signed in the whole horizon it can see (HORIZON_DAYS) as "seed" and
// announces nothing. A Signed tag added to a call older than RECENT_DAYS is
// not picked up. Every read is strict: if CallRail or Google Ads fails, the
// account is skipped and retried next hour — nothing is decided on partial
// data, since a decision is stored for good.
export const RECENT_DAYS = 30;
const WINDOW_DAYS = 90;
const HORIZON_DAYS = WINDOW_DAYS + FIRST_TOUCH_LOOKBACK_DAYS;
const SEEDED = "__seeded__";
const SEEDED_HORIZON = "__seeded_horizon__"; // seeds cover HORIZON_DAYS (the first seeding covered only RECENT_DAYS)

type Row = typeof adsSignedCases.$inferSelect;
type Company = Array<Client & { companyId: string }>;

export type SignedAlertsRun = {
  checked: number;
  seeded: Array<{ account: string; existing: number }>;
  announced: Array<{ account: string; text: string; sent: boolean }>;
  notAds: number;
  errors: Array<{ account: string; error: string }>;
};

type Post = (m: { text: string; blocks: unknown[] }) => Promise<{ sent: boolean }>;

async function pullAll(companyId: string, from: string, to: string): Promise<CallForCase[]> {
  const [calls, forms] = await Promise.all([pullCallCampaigns(companyId, from, to), pullFormCampaigns(companyId, from, to)]);
  return [...calls, ...forms.map((f) => ({ ...f, form: true }))];
}

// Live spend from `from` until now: the campaign's (Google ids) or, with no
// campaign, the account's without LSA. Throws if Google Ads can't be read.
async function liveSpend(c: Client, from: string, to: string, campaignIds: string[] | null): Promise<number> {
  const token = c.customerId ? await refreshTokenFor(c) : null;
  if (!token || !c.customerId) throw new Error("No Google Ads account linked");
  const rows = await pullDailyMetrics(token, c.customerId, from, to, c.loginCustomerId);
  const micros = rows
    .filter((r) => (campaignIds ? campaignIds.includes(r.campaignId) : r.advertisingChannelType !== "LOCAL_SERVICES"))
    .reduce((sum, r) => sum + r.costMicros, 0n);
  return Number(micros) / 1_000_000;
}

const overlaps = (a: string[] | null, b: string[] | null) => !!a && !!b && a.some((x) => b.includes(x));
const campaignBucket = (rows: Row[], ids: string[]) => rows.filter((r) => r.kind === "ads" && overlaps(r.campaignIds, ids));

// Posts a stored announcement once: the row is claimed (slack_sent_at set)
// before posting, so two overlapping runs can't both post it; a failed post
// releases it for the next run.
async function claimAndPost(rowId: string, message: { text: string; blocks: unknown[] }, post: Post): Promise<boolean> {
  const claimed = await db
    .update(adsSignedCases)
    .set({ slackSentAt: new Date() })
    .where(and(eq(adsSignedCases.id, rowId), isNull(adsSignedCases.slackSentAt)))
    .returning({ id: adsSignedCases.id });
  if (!claimed.length) return false;
  const res = await post(message);
  if (!res.sent) await db.update(adsSignedCases).set({ slackSentAt: null }).where(eq(adsSignedCases.id, rowId));
  return res.sent;
}

function messageFor(r: Row, c: Client, rows: Row[], trackingStart: string, appUrl: string) {
  const earlier = rows.filter((x) => x.kind === "ads" && x.id !== r.id && x.detectedAt < r.detectedAt);
  const sameCampaign = r.campaignIds?.length ? earlier.filter((x) => overlaps(x.campaignIds, r.campaignIds)) : [];
  const prev = sameCampaign.at(-1);
  const alert: SignedAlert = {
    clientId: c.id,
    account: c.name,
    sharedWith: [],
    campaign: r.campaignName,
    firstTouch: { at: r.firstTouchAt?.toISOString() ?? "", source: r.firstTouchSource ?? "", form: !!r.firstTouchForm },
    cost: Number(r.cost ?? 0),
    since: prev ? "previous_case" : "tracking_start",
    sinceDate: prev ? toIsoDateEastern(prev.detectedAt) : trackingStart,
    nth: (r.campaignIds?.length ? sameCampaign.length : earlier.length) + 1,
    trackingStart,
  };
  return signedAlertToSlack(alert, appUrl);
}

async function runCompany(company: Company, today: string, dry: boolean, post: Post, appUrl: string, out: SignedAlertsRun, recentFromOverride?: string) {
  const companyId = company[0].companyId;
  type State = { c: Client; rows: Row[]; trackingStart: string; fresh: string[]; cases: Map<string, SignedCase> };
  const states: State[] = [];
  let horizon: CallForCase[] | null = null;
  const horizonCalls = async () => (horizon ??= await pullAll(companyId, addDays(today, -HORIZON_DAYS), today));
  let recent: CallForCase[] | null = null;
  const recentFrom = recentFromOverride && recentFromOverride < addDays(today, -RECENT_DAYS) ? recentFromOverride : addDays(today, -RECENT_DAYS);
  const recentCalls = async () => (recent ??= await pullAll(companyId, recentFrom, today));

  for (const c of company) {
    try {
      let rows = (await db.select().from(adsSignedCases).where(eq(adsSignedCases.ppcClientId, c.id))).sort(
        (a, b) => a.detectedAt.getTime() - b.detectedAt.getTime(),
      );
      const rules = await tagRules(c.id);
      const signedKeys = (calls: CallForCase[], before?: Date) =>
        [...new Set(calls.filter((x) => isSignedCall(x, rules.signed, rules.junk) && (!before || new Date(x.startTime) < before)).map(personKey))];
      const seededRow = rows.find((r) => r.personKey === SEEDED);

      if (!seededRow || !rows.some((r) => r.personKey === SEEDED_HORIZON)) {
        // First run (or the one-time top-up of the first, 30-day seeding):
        // everyone already signed is stored, nothing is announced. For the
        // top-up, only calls from before tracking started.
        const keys = signedKeys(await horizonCalls(), seededRow?.detectedAt);
        const missing = keys.filter((k) => !rows.some((r) => r.personKey === k));
        out.seeded.push({ account: c.name, existing: missing.length });
        if (dry) continue;
        const markers = seededRow ? [SEEDED_HORIZON] : [SEEDED, SEEDED_HORIZON];
        await db
          .insert(adsSignedCases)
          .values([...markers, ...missing].map((k) => ({ ppcClientId: c.id, personKey: k, kind: "seed" })))
          .onConflictDoNothing();
        if (!seededRow) continue;
        rows = (await db.select().from(adsSignedCases).where(eq(adsSignedCases.ppcClientId, c.id))).sort(
          (a, b) => a.detectedAt.getTime() - b.detectedAt.getTime(),
        );
      }
      const trackingStart = toIsoDateEastern((seededRow ?? rows.find((r) => r.personKey === SEEDED))!.detectedAt);

      // Earlier announcements whose Slack post failed.
      if (!dry) {
        for (const r of rows.filter((r) => r.kind === "ads" && !r.slackSentAt)) {
          await claimAndPost(r.id, messageFor(r, c, rows, trackingStart, appUrl), post);
        }
      }

      let fresh = signedKeys(await recentCalls()).filter((k) => !rows.some((r) => r.personKey === k));
      // Already announced under another account on this company (e.g. this
      // account's read failed the hour it was decided): stored, not repeated.
      if (fresh.length && company.length > 1) {
        const taken = await db
          .select({ key: adsSignedCases.personKey })
          .from(adsSignedCases)
          .where(and(inArray(adsSignedCases.ppcClientId, company.map((x) => x.id)), inArray(adsSignedCases.personKey, fresh), eq(adsSignedCases.kind, "ads")));
        const takenKeys = new Set(taken.map((t) => t.key));
        if (takenKeys.size && !dry) {
          await db
            .insert(adsSignedCases)
            .values([...takenKeys].map((k) => ({ ppcClientId: c.id, personKey: k, kind: "other_account" })))
            .onConflictDoNothing();
        }
        fresh = fresh.filter((k) => !takenKeys.has(k));
      }
      if (!fresh.length) continue;
      const full = await forClient(c, addDays(today, -(WINDOW_DAYS - 1)), today, { strict: true });
      if (!full.ok) throw new Error(full.error);
      states.push({ c, rows, trackingStart, fresh, cases: new Map(full.result.cases.map((k) => [k.key, k])) });
    } catch (e) {
      out.errors.push({ account: c.name, error: stringifyError(e) });
    }
  }

  // One decision per person across the accounts on this company.
  const people = [...new Set(states.flatMap((s) => s.fresh))];
  for (const key of people) {
    const candidates = states.filter((s) => s.fresh.includes(key)).map((s) => ({ s, case: s.cases.get(key) }));
    const owner = pickOwner(candidates);
    try {
      if (!owner || !owner.case) {
        out.notAds += 1;
        if (!dry) {
          await db
            .insert(adsSignedCases)
            .values(candidates.map((x) => ({ ppcClientId: x.s.c.id, personKey: key, kind: "not_ads" })))
            .onConflictDoNothing();
        }
        continue;
      }
      const { s, case: k } = { s: owner.s, case: owner.case };
      const ids = k.campaign?.ids.length ? k.campaign.ids : null;
      const adsRows = s.rows.filter((r) => r.kind === "ads");
      let alert: SignedAlert;
      if (ids) {
        const bucket = campaignBucket(s.rows, ids);
        const spend = await liveSpend(s.c, s.trackingStart, today, ids);
        const prev = bucket.at(-1);
        alert = {
          clientId: s.c.id,
          account: s.c.name,
          sharedWith: [],
          campaign: k.campaign!.name,
          firstTouch: k.firstTouch,
          cost: campaignCaseCost(spend, bucket.map((r) => Number(r.cost ?? 0))),
          since: prev ? "previous_case" : "tracking_start",
          sinceDate: prev ? toIsoDateEastern(prev.detectedAt) : s.trackingStart,
          nth: bucket.length + 1,
          trackingStart: s.trackingStart,
        };
      } else {
        alert = {
          clientId: s.c.id,
          account: s.c.name,
          sharedWith: company.filter((x) => x.id !== s.c.id).map((x) => x.name),
          campaign: null,
          firstTouch: k.firstTouch,
          cost: await liveSpend(s.c, s.trackingStart, today, null),
          since: "tracking_start",
          sinceDate: s.trackingStart,
          nth: adsRows.length + 1,
          trackingStart: s.trackingStart,
        };
      }
      const message = signedAlertToSlack(alert, appUrl);
      if (dry) {
        out.announced.push({ account: s.c.name, text: message.text, sent: false });
        continue;
      }
      // The other accounts on the company see this person too: stored as
      // another account's case, never announced twice.
      const others = candidates.filter((x) => x.s !== s);
      if (others.length) {
        await db
          .insert(adsSignedCases)
          .values(others.map((x) => ({ ppcClientId: x.s.c.id, personKey: key, kind: "other_account" })))
          .onConflictDoNothing();
      }
      const inserted = await db
        .insert(adsSignedCases)
        .values({
          ppcClientId: s.c.id,
          personKey: key,
          kind: "ads",
          campaignIds: ids,
          campaignName: k.campaign?.name ?? null,
          firstTouchSource: k.firstTouch.source,
          firstTouchForm: k.firstTouch.form,
          firstTouchAt: new Date(k.firstTouch.at),
          signedCallAt: new Date(k.signedAt),
          cost: alert.cost.toFixed(2),
          costFrom: alert.sinceDate,
        })
        .onConflictDoNothing()
        .returning();
      if (!inserted.length) continue; // another run got it
      s.rows.push(inserted[0]);
      const sent = await claimAndPost(inserted[0].id, message, post);
      out.announced.push({ account: s.c.name, text: message.text, sent });
    } catch (e) {
      out.errors.push({ account: owner?.s.c.name ?? company[0].name, error: stringifyError(e) });
    }
  }
}

// From CallRail's webhook: one company, reaching back to the tagged call's
// own date when it's older than RECENT_DAYS (no older than the case window).
export async function runSignedAlertsForCompany(
  companyId: string,
  opts: { post: Post; appUrl: string; callDate?: string },
): Promise<SignedAlertsRun> {
  const today = todayIsoEastern();
  const company = (await clients()).filter((c): c is Client & { companyId: string } => c.companyId === companyId);
  const out: SignedAlertsRun = { checked: company.length, seeded: [], announced: [], notAds: 0, errors: [] };
  if (!company.length) return out;
  const oldest = addDays(today, -(WINDOW_DAYS - 1));
  const from = opts.callDate ? (opts.callDate < oldest ? oldest : opts.callDate) : undefined;
  await runCompany(company, today, false, opts.post, opts.appUrl, out, from);
  return out;
}

export async function runSignedAlerts(opts: { dry: boolean; post: Post; appUrl: string }): Promise<SignedAlertsRun> {
  const today = todayIsoEastern();
  const all = (await clients()).filter((c): c is Client & { companyId: string } => !!c.companyId);
  const byCompany = new Map<string, Company>();
  for (const c of all) byCompany.set(c.companyId, [...(byCompany.get(c.companyId) ?? []), c]);
  const queue = [...byCompany.values()];
  const out: SignedAlertsRun = { checked: all.length, seeded: [], announced: [], notAds: 0, errors: [] };
  const worker = async () => {
    for (let g = queue.shift(); g; g = queue.shift()) await runCompany(g, today, opts.dry, opts.post, opts.appUrl, out);
  };
  await Promise.all(Array.from({ length: 3 }, worker));
  return out;
}

// Preview: what the alert would have said for each account's most recent
// signed case from ads in the last 90 days, as if tracking had started 90
// days ago. Reads only — nothing is stored or posted.
export async function previewSignedAlerts(appUrl: string): Promise<Array<{ account: string; signedAt: string; message: { text: string; blocks: unknown[] } }>> {
  const today = todayIsoEastern();
  const start = addDays(today, -(WINDOW_DAYS - 1));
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
      const lastDay = last.signedAt.slice(0, 10);
      let alert: SignedAlert;
      try {
        if (ids) {
          const bucket = ads.filter((k) => !!k.campaign && k.campaign.ids.some((x) => ids.includes(x)));
          const prev = bucket.at(-2);
          const from = prev ? addDays(prev.signedAt.slice(0, 10), 1) : start;
          alert = {
            clientId: c.id, account: c.name, sharedWith: [], campaign: last.campaign!.name, firstTouch: last.firstTouch,
            cost: from <= lastDay ? await liveSpend(c, from, lastDay, ids) : 0,
            since: prev ? "previous_case" : "tracking_start", sinceDate: prev ? prev.signedAt.slice(0, 10) : start,
            nth: bucket.length, trackingStart: start,
          };
        } else {
          alert = {
            clientId: c.id, account: c.name, sharedWith: [], campaign: null, firstTouch: last.firstTouch,
            cost: await liveSpend(c, start, lastDay, null), since: "tracking_start", sinceDate: start,
            nth: ads.length, trackingStart: start,
          };
        }
      } catch {
        continue;
      }
      out.push({ account: c.name, signedAt: last.signedAt, message: signedAlertToSlack(alert, appUrl) });
    }
  };
  await Promise.all(Array.from({ length: 3 }, worker));
  return out.sort((a, b) => b.signedAt.localeCompare(a.signedAt));
}
