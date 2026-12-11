import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { lsaClients, oauthCredentials } from "@/lib/db/schema";
import { decryptString } from "@/lib/crypto";
import { getCustomer } from "@/lib/google-ads";
import { addDays } from "@/lib/ads-account-health";
import { wallClockToDate } from "@/lib/date-utils";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";
export const maxDuration = 300;

// TEMPORARY, READ-ONLY diagnostic — not in vercel.json, delete once checked.
// For given CallRail call ids: which LSA client's Google account has a lead
// call from that number at that moment. ?ids=CAL..,CAL..
const BASE = process.env.CALLRAIL_API_BASE ?? "https://api.callrail.com";
async function cr(path: string) {
  const res = await fetch(`${BASE}${path}`, { headers: { Authorization: `Token token="${process.env.CALLRAIL_API_KEY}"` } });
  if (!res.ok) throw new Error(`CallRail ${path} ${res.status}`);
  return res.json();
}
const d10 = (v: unknown) => {
  const d = String(v ?? "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : null;
};

export async function GET(req: Request) {
  if (!process.env.CRON_SECRET || req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const ids = (new URL(req.url).searchParams.get("ids") ?? "").split(",").filter(Boolean);
  let account = process.env.CALLRAIL_ACCOUNT_ID;
  if (!account) account = ((await cr("/v3/a.json")) as { accounts?: Array<{ id: string }> }).accounts?.[0]?.id;
  const calls = await Promise.all(
    ids.map(async (id) => {
      const c = (await cr(`/v3/a/${account}/calls/${id}.json?fields=source_name,company_name`)) as Record<string, unknown>;
      return { id, tracker: c.source_name, company: c.company_name, at: Date.parse(String(c.start_time)), phone: d10(c.customer_phone_number), dur: c.duration };
    }),
  );
  const clients = (await db.query.lsaClients.findMany({ where: eq(lsaClients.isActive, true) })).filter((c) => c.googleAdsCustomerId && c.googleAdsOauthTokenId);
  const hits: Array<Record<string, unknown>> = [];
  const errors: string[] = [];
  const days = [...new Set(calls.map((c) => new Date(c.at).toISOString().slice(0, 10)))];
  await Promise.all(
    clients.map(async (cl) => {
      try {
        const cred = await db.query.oauthCredentials.findFirst({ where: eq(oauthCredentials.id, cl.googleAdsOauthTokenId!) });
        const customer = getCustomer(decryptString(cred!.refreshTokenEncrypted), cl.googleAdsCustomerId!, cl.loginCustomerId ?? undefined);
        const tz = ((await customer.query(`SELECT customer.time_zone FROM customer`)) as Array<{ customer?: { time_zone?: string } }>)[0]?.customer?.time_zone ?? "America/New_York";
        for (const day of days) {
          const convs = (await customer.query(`
            SELECT local_services_lead_conversation.lead, local_services_lead_conversation.event_date_time,
                   local_services_lead_conversation.phone_call_details.call_duration_millis
            FROM local_services_lead_conversation
            WHERE local_services_lead_conversation.event_date_time BETWEEN '${addDays(day, -1)} 00:00:00' AND '${addDays(day, 1)} 23:59:59'
          `)) as Array<{ local_services_lead_conversation?: Record<string, unknown> }>;
          const names = [...new Set(convs.map((x) => String(x.local_services_lead_conversation?.lead ?? "")).filter(Boolean))];
          if (!names.length) continue;
          const leads = (await customer.query(`
            SELECT local_services_lead.resource_name, local_services_lead.id, local_services_lead.contact_details
            FROM local_services_lead WHERE local_services_lead.resource_name IN (${names.map((n) => `'${n}'`).join(",")})
          `)) as Array<{ local_services_lead?: Record<string, unknown> }>;
          const phoneOf = new Map(leads.map((l) => [String(l.local_services_lead?.resource_name), { id: l.local_services_lead?.id, phone: d10((l.local_services_lead?.contact_details as { phone_number?: unknown } | undefined)?.phone_number) }]));
          for (const call of calls) {
            for (const x of convs) {
              const v = x.local_services_lead_conversation ?? {};
              const lead = phoneOf.get(String(v.lead));
              const at = wallClockToDate(String(v.event_date_time ?? ""), tz)?.getTime();
              if (!lead || at == null || !call.phone || lead.phone !== call.phone) continue;
              const gap = Math.round((call.at - at) / 1000);
              if (gap < -15 || gap > 60) continue;
              const ms = (v.phone_call_details as { call_duration_millis?: unknown } | undefined)?.call_duration_millis;
              hits.push({ callId: call.id, tracker: call.tracker, client: cl.name, googleAccount: cl.googleAdsCustomerId, leadId: lead.id, gapSec: gap, callrailDur: call.dur, googleDur: ms == null ? null : Math.round(Number(ms) / 1000) });
            }
          }
        }
      } catch (e) {
        errors.push(`${cl.name}: ${stringifyError(e).slice(0, 150)}`);
      }
    }),
  );
  return NextResponse.json({ calls: calls.map(({ phone: _p, ...c }) => ({ ...c, hasNumber: !!_p })), hits, errors });
}
