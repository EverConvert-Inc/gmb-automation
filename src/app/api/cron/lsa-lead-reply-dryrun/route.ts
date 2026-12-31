import { NextResponse } from "next/server";
import { and, eq, isNotNull } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { lsaClients, oauthCredentials } from "@/lib/db/schema";
import {
  runReplyDryRun,
  emptyReplyCounts,
  type ReplyDryRunCounts,
} from "@/lib/lsa-lead-reply";
import { decryptString } from "@/lib/crypto";
import { getCustomer, pullLocalServiceCriteria } from "@/lib/google-ads";
import { daysAgoIsoEastern, todayIsoEastern } from "@/lib/date-utils";

export const runtime = "nodejs";
export const maxDuration = 300;

function checkCronAuth(req: Request): boolean {
  const expected = process.env.CRON_SECRET;
  if (!expected) return false;
  return req.headers.get("authorization") === `Bearer ${expected}`;
}

// DRY RUN ONLY. For every LSA MESSAGE lead in the window, produces the
// take / decline / skip the auto-reply would make from the customer's own
// message, plus the exact reply it would send, and stores each to
// lsa_lead_replies (status "proposed") for review on /lsa/replies. NOTHING is
// sent to Google — neither AppendLeadConversation nor any other Google write
// is called from here or from anything it imports.
//
// Not registered in vercel.json (per the temporary-diagnostic pattern): it
// costs Gemini tokens and reads legal intake messages, so it runs only when
// someone triggers it. Read-only; delete once the take/decline calls are
// confirmed and the feature graduates to a stored, gated sender.
//
// Usage: ?customerId=<google ads customer id>[&days=30][&limit=50]
//        ?all=true  to sweep every active, linked LSA client
export async function GET(req: Request) {
  if (!checkCronAuth(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // ?list=true — just name the active, linked LSA clients and their customer
  // ids so a caller can pick one. No Google / Gemini calls: the all-clients
  // sweep is too heavy to finish inside the function limit, so runs are meant
  // to be scoped to one customerId.
  if (new URL(req.url).searchParams.get("list") === "true") {
    const rows = await db.query.lsaClients.findMany({
      where: and(
        eq(lsaClients.isActive, true),
        isNotNull(lsaClients.googleAdsCustomerId),
        isNotNull(lsaClients.googleAdsOauthTokenId),
      ),
      columns: { name: true, slug: true, googleAdsCustomerId: true },
    });
    return NextResponse.json({ count: rows.length, clients: rows });
  }

  // ?criteria=<customer id> — the LSA services switched ON for that account
  // RIGHT NOW (live from Google), so "enabled on the lead's date" can be
  // checked against the current state. Read-only; no Gemini.
  const criteriaFor = new URL(req.url).searchParams.get("criteria");
  if (criteriaFor) {
    const client = await db.query.lsaClients.findFirst({
      where: eq(lsaClients.googleAdsCustomerId, criteriaFor),
    });
    if (!client?.googleAdsCustomerId || !client.googleAdsOauthTokenId) {
      return NextResponse.json({ error: "no such linked LSA client" }, { status: 404 });
    }
    const cred = await db.query.oauthCredentials.findFirst({
      where: eq(oauthCredentials.id, client.googleAdsOauthTokenId),
    });
    if (!cred) return NextResponse.json({ error: "oauth credential missing" }, { status: 404 });
    const criteria = await pullLocalServiceCriteria(
      decryptString(cred.refreshTokenEncrypted),
      client.googleAdsCustomerId,
      client.loginCustomerId ?? undefined,
    );
    return NextResponse.json({
      client: client.name,
      customerId: client.googleAdsCustomerId,
      asOf: todayIsoEastern(),
      enabled: criteria.filter((c) => c.status === "ENABLED" && !c.negative).map((c) => c.serviceId),
      // Full detail, to see which campaign/status each service comes from —
      // the "enabled" list above diverges from the Business-Profile service
      // types actually selected, and this shows where the phantom services
      // originate (e.g. a stale pre-migration LOCAL_SERVICES campaign).
      rows: criteria,
    });
  }

  // ?probe=<customer id> — raw campaign + local-service-criteria structure,
  // to locate where the firm's SELECTED service types actually live (the
  // system-generated LSA campaign carries the whole catalog; the migrated
  // Pay-per-lead-PMax campaign may carry the real selection). Read-only.
  const probeFor = new URL(req.url).searchParams.get("probe");
  if (probeFor) {
    const client = await db.query.lsaClients.findFirst({
      where: eq(lsaClients.googleAdsCustomerId, probeFor),
    });
    if (!client?.googleAdsCustomerId || !client.googleAdsOauthTokenId) {
      return NextResponse.json({ error: "no such linked LSA client" }, { status: 404 });
    }
    const cred = await db.query.oauthCredentials.findFirst({
      where: eq(oauthCredentials.id, client.googleAdsOauthTokenId),
    });
    if (!cred) return NextResponse.json({ error: "oauth credential missing" }, { status: 404 });
    const customer = getCustomer(
      decryptString(cred.refreshTokenEncrypted),
      client.googleAdsCustomerId,
      client.loginCustomerId ?? undefined,
    );
    const out: Record<string, unknown> = { client: client.name, customerId: client.googleAdsCustomerId };
    try {
      out.campaigns = await customer.query(`
        SELECT campaign.id, campaign.name, campaign.advertising_channel_type, campaign.status
        FROM campaign
        WHERE campaign.advertising_channel_type IN ('LOCAL_SERVICES', 'PERFORMANCE_MAX')
      `);
    } catch (err) {
      out.campaignsError = err instanceof Error ? err.message : String(err);
    }
    try {
      out.criteria = await customer.query(`
        SELECT
          campaign.id, campaign.name, campaign.advertising_channel_type,
          campaign_criterion.criterion_id, campaign_criterion.type,
          campaign_criterion.status, campaign_criterion.negative,
          campaign_criterion.local_service_id.service_id
        FROM campaign_criterion
        WHERE campaign.advertising_channel_type IN ('LOCAL_SERVICES', 'PERFORMANCE_MAX')
      `);
    } catch (err) {
      out.criteriaError = err instanceof Error ? err.message : String(err);
    }
    return NextResponse.json(out);
  }

  if (!process.env.GEMINI_API_KEY) {
    return NextResponse.json(
      { error: "GEMINI_API_KEY not set — nothing can be classified" },
      { status: 400 },
    );
  }

  const url = new URL(req.url);
  const customerId = url.searchParams.get("customerId");
  const all = url.searchParams.get("all") === "true";
  const days = Number(url.searchParams.get("days") ?? "30");
  const limit = Number(url.searchParams.get("limit") ?? "50");

  if (!customerId && !all) {
    return NextResponse.json(
      { error: "?customerId= or ?all=true is required" },
      { status: 400 },
    );
  }

  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const fromParam = url.searchParams.get("from");
  const toParam = url.searchParams.get("to");
  for (const [k, v] of [["from", fromParam], ["to", toParam]] as const) {
    if (v !== null && !DATE_RE.test(v)) {
      return NextResponse.json({ error: `${k} must be YYYY-MM-DD` }, { status: 400 });
    }
  }
  if ((fromParam === null) !== (toParam === null)) {
    return NextResponse.json(
      { error: "from and to must be given together, or neither (use days)" },
      { status: 400 },
    );
  }
  if (fromParam && toParam && fromParam > toParam) {
    return NextResponse.json({ error: "from must not be after to" }, { status: 400 });
  }
  // Eastern, not UTC — Google applies these bounds in the account's own
  // timezone. Explicit from/to are passed through untouched.
  const toDate = toParam ?? todayIsoEastern();
  const fromDate = fromParam ?? daysAgoIsoEastern(days);

  const clients = await db.query.lsaClients.findMany({
    where: and(
      eq(lsaClients.isActive, true),
      isNotNull(lsaClients.googleAdsCustomerId),
      isNotNull(lsaClients.googleAdsOauthTokenId),
      customerId ? eq(lsaClients.googleAdsCustomerId, customerId) : undefined,
    ),
  });
  if (clients.length === 0) {
    return NextResponse.json({ error: "no matching LSA clients" }, { status: 404 });
  }

  const perClient: Array<Record<string, unknown>> = [];
  const totals: ReplyDryRunCounts = emptyReplyCounts();

  for (const c of clients) {
    try {
      const { counts, errors, results } = await runReplyDryRun(c.id, {
        fromDate,
        toDate,
        limit,
      });
      perClient.push({
        client: c.name,
        customerId: c.googleAdsCustomerId,
        counts,
        errors,
        results,
      });
      totals.messageLeads += counts.messageLeads;
      totals.take += counts.take;
      totals.decline += counts.decline;
      totals.skip += counts.skip;
      for (const [k, v] of Object.entries(counts.notJudged)) {
        totals.notJudged[k] = (totals.notJudged[k] ?? 0) + v;
      }
    } catch (err) {
      perClient.push({
        client: c.name,
        customerId: c.googleAdsCustomerId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return NextResponse.json({
    dryRun: true,
    sentToGoogle: false,
    window: { fromDate, toDate },
    totals,
    // Every message lead is accounted for: take + decline + skip + every
    // not-judged reason must equal messageLeads, or a lead was silently
    // dropped.
    accountingBalances:
      totals.take +
        totals.decline +
        totals.skip +
        Object.values(totals.notJudged).reduce((a, b) => a + b, 0) ===
      totals.messageLeads,
    perClient,
  });
}
