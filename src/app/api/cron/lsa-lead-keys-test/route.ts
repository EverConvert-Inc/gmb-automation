import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { enums } from "google-ads-api";
import { db } from "@/lib/db/client";
import { lsaClients, oauthCredentials } from "@/lib/db/schema";
import { decryptString } from "@/lib/crypto";
import { getCustomer } from "@/lib/google-ads";
import { getBadLeadsReport } from "@/lib/lsa-bad-leads";
import { addDays } from "@/lib/ads-account-health";
import { wallClockToDate } from "@/lib/date-utils";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";
export const maxDuration = 300;

// TEMPORARY, READ-ONLY diagnostic — not in vercel.json, delete once answered.
// For "Bad Lead" messages with no confirmed lead ID (and a few that matched,
// to compare): every identifier on both sides — Google lead contact details
// (phone + extension, email, name) and the customer's text; CallRail's
// conversation number, name and texts — for Google message conversations
// within 15 minutes. ?from=&to=
const BASE = process.env.CALLRAIL_API_BASE ?? "https://api.callrail.com";
const name = (m: unknown, raw: unknown) =>
  typeof raw === "number" ? ((m as Record<number, string>)[raw] ?? String(raw)) : String(raw ?? "");
const words = (t: string) => new Set(t.toLowerCase().replace(/[^a-z0-9@. ]/g, " ").split(/\s+/).filter((w) => w.length > 2));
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
  const from = url.searchParams.get("from") ?? "";
  const to = url.searchParams.get("to") ?? "";
  const report = await getBadLeadsReport(from, to);
  let account = process.env.CALLRAIL_ACCOUNT_ID;
  if (!account) account = ((await cr("/v3/a.json")) as { accounts?: Array<{ id: string }> }).accounts?.[0]?.id;
  const clients = await db.query.lsaClients.findMany({ where: eq(lsaClients.isActive, true) });

  const messages = report.rows.filter((r) => r.kind === "Message");
  const unmatched = messages.filter((r) => r.match.kind !== "matched");
  const sample = [...unmatched, ...messages.filter((r) => r.match.kind === "matched").slice(0, 4)];

  const out = await Promise.all(
    sample.map(async (r) => {
      try {
        const c = clients.find((x) => x.name === r.client && x.googleAdsCustomerId === r.customerId);
        if (!c?.googleAdsCustomerId || !c.googleAdsOauthTokenId) throw new Error("client not linked");
        const convo = (await cr(`/v3/a/${account}/text-messages/${r.callrailId}.json`)) as Record<string, unknown> & {
          messages?: Array<{ content?: string; direction?: string; created_at?: string }>;
        };
        const inbound = (convo.messages ?? []).filter((m) => String(m.direction ?? "").startsWith("in"));
        const firstIn = inbound.map((m) => Date.parse(String(m.created_at))).filter(Number.isFinite).sort()[0] ?? Date.parse(r.at);

        const cred = await db.query.oauthCredentials.findFirst({ where: eq(oauthCredentials.id, c.googleAdsOauthTokenId) });
        const customer = getCustomer(decryptString(cred!.refreshTokenEncrypted), c.googleAdsCustomerId, c.loginCustomerId ?? undefined);
        const tz = ((await customer.query(`SELECT customer.time_zone FROM customer`)) as Array<{ customer?: { time_zone?: string } }>)[0]?.customer?.time_zone ?? "America/New_York";
        const day = r.at.slice(0, 10);
        const convs = (await customer.query(`
          SELECT local_services_lead_conversation.lead, local_services_lead_conversation.conversation_channel,
                 local_services_lead_conversation.participant_type, local_services_lead_conversation.event_date_time,
                 local_services_lead_conversation.message_details.text
          FROM local_services_lead_conversation
          WHERE local_services_lead_conversation.event_date_time BETWEEN '${addDays(day, -1)} 00:00:00' AND '${addDays(day, 1)} 23:59:59'
        `)) as Array<{ local_services_lead_conversation?: Record<string, unknown> }>;
        const near = convs
          .map((x): Record<string, unknown> => x.local_services_lead_conversation ?? {})
          .map((x) => ({ ...x, at: wallClockToDate(String(x.event_date_time ?? ""), tz)?.getTime() ?? NaN }) as Record<string, unknown> & { at: number })
          .filter((x) => name(enums.LocalServicesLeadConversationType, x.conversation_channel) !== "PHONE_CALL" && Math.abs(x.at - firstIn) <= 15 * 60_000);
        const leadNames = [...new Set(near.map((x) => String(x.lead)))];
        const leads = leadNames.length
          ? ((await customer.query(`
              SELECT local_services_lead.resource_name, local_services_lead.id, local_services_lead.lead_type, local_services_lead.contact_details
              FROM local_services_lead WHERE local_services_lead.resource_name IN (${leadNames.map((n) => `'${n}'`).join(",")})
            `)) as Array<{ local_services_lead?: Record<string, unknown> }>)
          : [];
        const crText = inbound.map((m) => String(m.content ?? "")).join(" | ");
        const crWords = words(crText);
        return {
          client: r.client,
          match: r.match.kind === "matched" ? `matched ${r.match.lead.id}` : r.match.kind,
          callrail: {
            conversationKeys: Object.keys(convo).filter((k) => k !== "messages").sort(),
            customerPhone: convo.customer_phone_number ?? null,
            customerName: convo.customer_name ?? null,
            inboundCount: inbound.length,
            firstInboundText: String(inbound[0]?.content ?? "").slice(0, 160),
          },
          google: leadNames.map((rn) => {
            const lead = leads.find((l) => String(l.local_services_lead?.resource_name) === rn)?.local_services_lead ?? {};
            const mine = near.filter((x) => String(x.lead) === rn);
            const gText = mine
              .filter((x) => name(enums.LocalServicesParticipantType, x.participant_type) === "CONSUMER")
              .map((x) => String((x.message_details as { text?: string } | undefined)?.text ?? ""))
              .join(" | ");
            const gWords = words(gText);
            const shared = [...gWords].filter((w) => crWords.has(w)).length;
            return {
              leadId: lead.id ?? null,
              leadType: name(enums.LocalServicesLeadType, lead.lead_type),
              contactDetails: lead.contact_details ?? null,
              channels: [...new Set(mine.map((x) => name(enums.LocalServicesLeadConversationType, x.conversation_channel)))],
              gapSecFromFirstCallRailInbound: Math.round((firstIn - Math.min(...mine.map((x) => x.at))) / 1000),
              consumerText: gText.slice(0, 160),
              wordOverlap: gWords.size ? `${shared}/${gWords.size}` : "no text",
            };
          }),
        };
      } catch (e) {
        return { client: r.client, callrailId: r.callrailId, error: stringifyError(e).slice(0, 200) };
      }
    }),
  );
  return NextResponse.json({ unmatchedMessages: unmatched.length, out });
}
