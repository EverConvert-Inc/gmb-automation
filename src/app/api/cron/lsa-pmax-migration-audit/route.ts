import { NextResponse } from "next/server";
import { and, eq, gte, lte } from "drizzle-orm";
import { enums } from "google-ads-api";
import { db } from "@/lib/db/client";
import { lsaClients, lsaLeadsDaily, oauthCredentials } from "@/lib/db/schema";
import { decryptString } from "@/lib/crypto";
import { getCustomer, pullLocalServicesLeads } from "@/lib/google-ads";
import { daysAgoIsoEastern, yesterdayIsoEastern } from "@/lib/date-utils";

export const runtime = "nodejs";
export const maxDuration = 300;

// TEMPORARY, READ-ONLY diagnostic — not in vercel.json, delete once the
// LSA → Performance Max cost fix is built and confirmed.
//
// Question it answers: after Google migrates an LSA account, the campaign
// becomes PERFORMANCE_MAX with pmax_campaign_settings.local_services_enabled
// = true, and pullLocalServicesCost (filtered to LOCAL_SERVICES) returns
// nothing — so lsa-sync writes $0 cost. Before switching the cost pull to the
// migrated campaign, confirm against every active LSA client:
//   - which accounts have migrated, and since what date;
//   - whether metrics.cost_micros on the migrated campaign carries the
//     pay-per-lead charges (compare to charged leads per day);
//   - whether the conversion is in place (same campaign id, so history moves
//     too) or a new campaign beside the old one;
//   - whether regular PPC campaigns sit in the same account (must stay out);
//   - what lsa_leads_daily currently holds for the same days.
// No DB or Google Ads writes. ?days=N (default 45, max 120).

function checkCronAuth(req: Request): boolean {
  const expected = process.env.CRON_SECRET;
  if (!expected) return false;
  return req.headers.get("authorization") === `Bearer ${expected}`;
}

function errText(err: unknown): string {
  const errors = (err as { errors?: { message?: unknown }[] })?.errors;
  if (Array.isArray(errors) && errors.length) {
    return errors.map((e) => String(e?.message ?? "")).join(" | ");
  }
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function decode(map: Record<string | number, unknown>, raw: unknown): string {
  return typeof raw === "number" ? String(map[raw] ?? raw) : String(raw ?? "");
}

const usd = (micros: bigint) => Math.round(Number(micros) / 10_000) / 100;

type Kind = "LOCAL_SERVICES" | "PMAX_LSA" | "OTHER";

export async function GET(req: Request) {
  if (!checkCronAuth(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const url = new URL(req.url);
  const days = Math.min(Math.max(Number(url.searchParams.get("days") ?? 45) || 45, 1), 120);
  const from = daysAgoIsoEastern(days);
  const to = yesterdayIsoEastern();

  const clients = await db.query.lsaClients.findMany({
    where: eq(lsaClients.isActive, true),
  });

  const results = [];
  for (const client of clients) {
    const out: Record<string, unknown> = {
      client: client.name,
      customerId: client.googleAdsCustomerId,
    };
    results.push(out);
    if (!client.googleAdsCustomerId || !client.googleAdsOauthTokenId) {
      out.skipped = "no Google Ads customer id or OAuth credential";
      continue;
    }
    try {
      const cred = await db.query.oauthCredentials.findFirst({
        where: eq(oauthCredentials.id, client.googleAdsOauthTokenId),
      });
      if (!cred) throw new Error("OAuth credential row missing");
      const refreshToken = decryptString(cred.refreshTokenEncrypted);
      const loginId = client.loginCustomerId ?? undefined;
      const customer = getCustomer(refreshToken, client.googleAdsCustomerId, loginId);

      // Every campaign, no status/channel filter.
      const campaignRows = await customer.query(`
        SELECT
          campaign.id,
          campaign.name,
          campaign.status,
          campaign.advertising_channel_type,
          campaign.pmax_campaign_settings.local_services_enabled
        FROM campaign
      `);
      const kindById = new Map<string, Kind>();
      const campaigns = campaignRows.map((r) => {
        const c = (r.campaign ?? {}) as Record<string, unknown>;
        const id = String(c.id ?? "");
        const channel = decode(enums.AdvertisingChannelType as never, c.advertising_channel_type);
        const lsEnabled =
          (c.pmax_campaign_settings as { local_services_enabled?: boolean } | undefined)
            ?.local_services_enabled ?? null;
        const kind: Kind =
          channel === "LOCAL_SERVICES"
            ? "LOCAL_SERVICES"
            : channel === "PERFORMANCE_MAX" && lsEnabled === true
              ? "PMAX_LSA"
              : "OTHER";
        kindById.set(id, kind);
        return {
          id,
          name: String(c.name ?? ""),
          status: decode(enums.CampaignStatus as never, c.status),
          channel,
          localServicesEnabled: lsEnabled,
          kind,
        };
      });

      // Daily cost per campaign. Google returns no row for zero-impression days.
      const costRows = await customer.query(`
        SELECT campaign.id, segments.date, metrics.cost_micros, metrics.conversions
        FROM campaign
        WHERE segments.date BETWEEN '${from}' AND '${to}'
      `);
      type Day = {
        lsCost: bigint;
        pmaxLsaCost: bigint;
        otherCost: bigint;
        pmaxLsaConversions: number;
        chargedLive: number;
        dbCost: bigint | null;
        dbCharged: number | null;
      };
      const byDate = new Map<string, Day>();
      const day = (d: string) => {
        let v = byDate.get(d);
        if (!v) {
          v = {
            lsCost: 0n,
            pmaxLsaCost: 0n,
            otherCost: 0n,
            pmaxLsaConversions: 0,
            chargedLive: 0,
            dbCost: null,
            dbCharged: null,
          };
          byDate.set(d, v);
        }
        return v;
      };
      const costByCampaign = new Map<string, { cost: bigint; first: string; last: string }>();
      for (const r of costRows) {
        const id = String(r.campaign?.id ?? "");
        const date = String(r.segments?.date ?? "");
        if (!date) continue;
        const cost = BigInt(r.metrics?.cost_micros ?? 0);
        const v = day(date);
        const kind = kindById.get(id) ?? "OTHER";
        if (kind === "LOCAL_SERVICES") v.lsCost += cost;
        else if (kind === "PMAX_LSA") {
          v.pmaxLsaCost += cost;
          v.pmaxLsaConversions += Number(r.metrics?.conversions ?? 0);
        } else v.otherCost += cost;
        if (cost > 0n) {
          const agg = costByCampaign.get(id) ?? { cost: 0n, first: date, last: date };
          agg.cost += cost;
          if (date < agg.first) agg.first = date;
          if (date > agg.last) agg.last = date;
          costByCampaign.set(id, agg);
        }
      }

      let leadsError: string | null = null;
      try {
        const leads = await pullLocalServicesLeads(
          refreshToken,
          client.googleAdsCustomerId,
          loginId,
          from,
          to,
        );
        for (const l of leads) day(l.date).chargedLive += l.chargedCount;
      } catch (err) {
        leadsError = errText(err);
      }

      const dbRows = await db
        .select({
          date: lsaLeadsDaily.date,
          costMicros: lsaLeadsDaily.costMicros,
          chargedCount: lsaLeadsDaily.chargedCount,
        })
        .from(lsaLeadsDaily)
        .where(
          and(
            eq(lsaLeadsDaily.lsaClientId, client.id),
            gte(lsaLeadsDaily.date, from),
            lte(lsaLeadsDaily.date, to),
          ),
        );
      for (const r of dbRows) {
        const v = day(String(r.date));
        v.dbCost = r.costMicros;
        v.dbCharged = r.chargedCount;
      }

      const dates = [...byDate.keys()].sort();
      const sum = (f: (d: Day) => bigint) =>
        usd(dates.reduce((a, d) => a + f(byDate.get(d)!), 0n));
      const datesWith = (f: (d: Day) => boolean) => dates.filter((d) => f(byDate.get(d)!));
      const lsDates = datesWith((d) => d.lsCost > 0n);
      const pmaxDates = datesWith((d) => d.pmaxLsaCost > 0n);

      out.migrated = campaigns.some((c) => c.kind === "PMAX_LSA");
      out.lastLocalServicesCostDate = lsDates.at(-1) ?? null;
      out.firstPmaxLsaCostDate = pmaxDates[0] ?? null;
      out.totals = {
        dbCost: sum((d) => d.dbCost ?? 0n),
        liveLocalServicesCost: sum((d) => d.lsCost),
        livePmaxLsaCost: sum((d) => d.pmaxLsaCost),
        liveOtherCampaignCost: sum((d) => d.otherCost),
        liveChargedLeads: dates.reduce((a, d) => a + byDate.get(d)!.chargedLive, 0),
        dbChargedLeads: dates.reduce((a, d) => a + (byDate.get(d)!.dbCharged ?? 0), 0),
        pmaxLsaConversions:
          Math.round(dates.reduce((a, d) => a + byDate.get(d)!.pmaxLsaConversions, 0) * 100) /
          100,
      };
      out.daysDbZeroCostWithChargedLeads = datesWith(
        (d) => (d.dbCost ?? 0n) === 0n && d.chargedLive > 0,
      );
      out.campaigns = campaigns
        .filter((c) => c.kind !== "OTHER" || costByCampaign.has(c.id))
        .map((c) => {
          const agg = costByCampaign.get(c.id);
          return {
            ...c,
            costInWindow: agg ? usd(agg.cost) : 0,
            firstCostDate: agg?.first ?? null,
            lastCostDate: agg?.last ?? null,
          };
        });
      // [date, db $, LOCAL_SERVICES $, PMax-LSA $, other campaigns $, charged leads live, charged leads db]
      out.dailyColumns = ["date", "db$", "ls$", "pmaxLsa$", "other$", "chargedLive", "chargedDb"];
      out.daily = dates
        .map((d) => {
          const v = byDate.get(d)!;
          return [
            d,
            v.dbCost === null ? null : usd(v.dbCost),
            usd(v.lsCost),
            usd(v.pmaxLsaCost),
            usd(v.otherCost),
            v.chargedLive,
            v.dbCharged,
          ];
        })
        .filter((row) => row.slice(1).some((x) => x !== 0 && x !== null));
      if (leadsError) out.leadsError = leadsError;
    } catch (err) {
      out.error = errText(err);
    }
  }

  const summary = results.map((r) => ({
    client: r.client,
    migrated: r.migrated ?? null,
    firstPmaxLsaCostDate: r.firstPmaxLsaCostDate ?? null,
    lastLocalServicesCostDate: r.lastLocalServicesCostDate ?? null,
    zeroCostDaysWithChargedLeads: Array.isArray(r.daysDbZeroCostWithChargedLeads)
      ? r.daysDbZeroCostWithChargedLeads.length
      : null,
    error: r.error ?? r.skipped ?? null,
  }));

  return NextResponse.json({ window: { from, to }, summary, clients: results });
}
