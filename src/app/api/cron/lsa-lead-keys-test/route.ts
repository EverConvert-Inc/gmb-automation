import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { enums } from "google-ads-api";
import { db } from "@/lib/db/client";
import { lsaClients, oauthCredentials, type LsaClient } from "@/lib/db/schema";
import { decryptString } from "@/lib/crypto";
import { getCustomer } from "@/lib/google-ads";
import { badLeadsCsv, getBadLeadsReport, textFound } from "@/lib/lsa-bad-leads";
import { addDays } from "@/lib/ads-account-health";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";
export const maxDuration = 300;

// TEMPORARY, READ-ONLY diagnostic — not in vercel.json, delete once checked.
// Builds the exact default CSV the /lsa button downloads and re-checks every
// row independently of the matcher:
//   number match → lead re-read BY ID has the same number as CallRail BY ID;
//   text match   → lead's own customer text, re-read, is inside CallRail's;
//   no lead ID   → the number is on no Google lead within a day of it.
const BASE = process.env.CALLRAIL_API_BASE ?? "https://api.callrail.com";
const d10 = (v: unknown) => {
  const d = String(v ?? "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : null;
};
const name = (m: unknown, raw: unknown) =>
  typeof raw === "number" ? ((m as Record<number, string>)[raw] ?? String(raw)) : String(raw ?? "");
async function cr(path: string) {
  const res = await fetch(`${BASE}${path}`, { headers: { Authorization: `Token token="${process.env.CALLRAIL_API_KEY}"` } });
  if (!res.ok) throw new Error(`CallRail ${path} ${res.status}`);
  return res.json();
}

export async function GET(req: Request) {
  if (!process.env.CRON_SECRET || req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const url = new URL(req.url);
  const report = await getBadLeadsReport(url.searchParams.get("from") ?? "", url.searchParams.get("to") ?? "");
  const csv = badLeadsCsv(report);
  let account = process.env.CALLRAIL_ACCOUNT_ID;
  if (!account) account = ((await cr("/v3/a.json")) as { accounts?: Array<{ id: string }> }).accounts?.[0]?.id;
  const clients = await db.query.lsaClients.findMany({ where: eq(lsaClients.isActive, true) });
  const customerFor = async (c: LsaClient) => {
    const cred = await db.query.oauthCredentials.findFirst({ where: eq(oauthCredentials.id, c.googleAdsOauthTokenId!) });
    return getCustomer(decryptString(cred!.refreshTokenEncrypted), c.googleAdsCustomerId!, c.loginCustomerId ?? undefined);
  };

  const results = await Promise.all(
    report.rows.map(async (r) => {
      const base = { client: r.client, kind: r.kind, at: r.at, callrailId: r.callrailId };
      try {
        const c = clients.find((x) => x.name === r.client && x.googleAdsCustomerId === r.customerId);
        if (!c?.googleAdsCustomerId || !c.googleAdsOauthTokenId) return { ...base, result: "skip: not linked" };
        const customer = await customerFor(c);
        const callrail = (await cr(
          r.kind === "Call" ? `/v3/a/${account}/calls/${r.callrailId}.json` : `/v3/a/${account}/text-messages/${r.callrailId}.json`,
        )) as { customer_phone_number?: unknown; messages?: Array<{ content?: string; direction?: string }> };
        const crPhone = d10(callrail.customer_phone_number);

        if (r.match.kind === "matched") {
          const leadId = r.match.lead.id;
          const lead = (
            (await customer.query(`SELECT local_services_lead.contact_details FROM local_services_lead WHERE local_services_lead.id = ${leadId}`)) as Array<{
              local_services_lead?: { contact_details?: { phone_number?: unknown } };
            }>
          )[0]?.local_services_lead;
          if (!lead) return { ...base, leadId, result: "FAIL: lead not found by id" };
          if (r.match.via === "number") {
            const gPhone = d10(lead.contact_details?.phone_number);
            return { ...base, leadId, via: "number", result: gPhone && crPhone && gPhone === crPhone ? "OK" : "FAIL: numbers differ" };
          }
          const texts = (
            (await customer.query(`
              SELECT local_services_lead_conversation.participant_type, local_services_lead_conversation.message_details.text
              FROM local_services_lead_conversation
              WHERE local_services_lead_conversation.lead = 'customers/${c.googleAdsCustomerId}/localServicesLeads/${leadId}'
            `)) as Array<{ local_services_lead_conversation?: Record<string, unknown> }>
          )
            .map((x) => x.local_services_lead_conversation ?? {})
            .filter((x) => name(enums.LocalServicesParticipantType, x.participant_type) === "CONSUMER")
            .map((x) => String((x.message_details as { text?: string } | undefined)?.text ?? ""))
            .filter(Boolean);
          const crText = (callrail.messages ?? []).filter((m) => String(m.direction ?? "").startsWith("in")).map((m) => String(m.content ?? "")).join(" ");
          return { ...base, leadId, via: "text", result: texts.some((t) => textFound(t, crText)) ? "OK" : "FAIL: text not found" };
        }

        // No lead ID: the number must be on no Google lead within a day.
        if (!crPhone) return { ...base, result: "OK: no number in CallRail" };
        const day = r.at.slice(0, 10);
        const leads = (await customer.query(`
          SELECT local_services_lead.contact_details FROM local_services_lead
          WHERE local_services_lead.creation_date_time BETWEEN '${addDays(day, -1)} 00:00:00' AND '${addDays(day, 1)} 23:59:59'
        `)) as Array<{ local_services_lead?: { contact_details?: { phone_number?: unknown } } }>;
        const convLeads = (await customer.query(`
          SELECT local_services_lead_conversation.lead FROM local_services_lead_conversation
          WHERE local_services_lead_conversation.event_date_time BETWEEN '${addDays(day, -1)} 00:00:00' AND '${addDays(day, 1)} 23:59:59'
        `)) as Array<{ local_services_lead_conversation?: { lead?: string } }>;
        const names = [...new Set(convLeads.map((x) => String(x.local_services_lead_conversation?.lead ?? "")).filter(Boolean))];
        const older = names.length
          ? ((await customer.query(`
              SELECT local_services_lead.contact_details FROM local_services_lead
              WHERE local_services_lead.resource_name IN (${names.map((n) => `'${n}'`).join(",")})
            `)) as Array<{ local_services_lead?: { contact_details?: { phone_number?: unknown } } }>)
          : [];
        const hit = [...leads, ...older].some((l) => d10(l.local_services_lead?.contact_details?.phone_number) === crPhone);
        return { ...base, result: hit ? "FAIL: number IS on a Google lead" : "OK: number on no Google lead" };
      } catch (e) {
        return { ...base, result: `ERROR: ${stringifyError(e).slice(0, 200)}` };
      }
    }),
  );

  const tally: Record<string, number> = {};
  for (const x of results) tally[x.result.split(":")[0] + ("via" in x ? ` (${x.via})` : x.result.startsWith("OK:") ? " (no ID)" : "")] = (tally[x.result.split(":")[0] + ("via" in x ? ` (${x.via})` : x.result.startsWith("OK:") ? " (no ID)" : "")] ?? 0) + 1;
  return NextResponse.json({
    errors: report.errors,
    rowsInCsv: csv.trim().split("\r\n").length - 1,
    tally,
    problems: results.filter((x) => !x.result.startsWith("OK")),
    csv,
  });
}
