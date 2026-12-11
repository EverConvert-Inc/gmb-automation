import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { enums } from "google-ads-api";
import { db } from "@/lib/db/client";
import { lsaClients, oauthCredentials } from "@/lib/db/schema";
import { decryptString } from "@/lib/crypto";
import { getCustomer } from "@/lib/google-ads";
import { getBadLeadsReport } from "@/lib/lsa-bad-leads";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";
export const maxDuration = 300;

// TEMPORARY, READ-ONLY diagnostic — not in vercel.json, delete once answered.
// For every Bad Lead message that has a lead ID: does Google's customer text
// appear EXACTLY in CallRail's inbound texts? If not, what differs.
const BASE = process.env.CALLRAIL_API_BASE ?? "https://api.callrail.com";
const name = (m: unknown, raw: unknown) =>
  typeof raw === "number" ? ((m as Record<number, string>)[raw] ?? String(raw)) : String(raw ?? "");
async function cr(path: string) {
  const res = await fetch(`${BASE}${path}`, { headers: { Authorization: `Token token="${process.env.CALLRAIL_API_KEY}"` } });
  if (!res.ok) throw new Error(`CallRail ${path} ${res.status}`);
  return res.json();
}
const ws = (t: string) => t.replace(/\s+/g, " ").trim();

export async function GET(req: Request) {
  if (!process.env.CRON_SECRET || req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const url = new URL(req.url);
  const report = await getBadLeadsReport(url.searchParams.get("from") ?? "", url.searchParams.get("to") ?? "");
  let account = process.env.CALLRAIL_ACCOUNT_ID;
  if (!account) account = ((await cr("/v3/a.json")) as { accounts?: Array<{ id: string }> }).accounts?.[0]?.id;
  const clients = await db.query.lsaClients.findMany({ where: eq(lsaClients.isActive, true) });

  const rows = report.rows.filter((r) => r.kind === "Message" && r.match.kind === "matched");
  const out = await Promise.all(
    rows.map(async (r) => {
      try {
        if (r.match.kind !== "matched") throw new Error("unreachable");
        const c = clients.find((x) => x.name === r.client && x.googleAdsCustomerId === r.customerId)!;
        const cred = await db.query.oauthCredentials.findFirst({ where: eq(oauthCredentials.id, c.googleAdsOauthTokenId!) });
        const customer = getCustomer(decryptString(cred!.refreshTokenEncrypted), c.googleAdsCustomerId!, c.loginCustomerId ?? undefined);
        const g = (await customer.query(`
          SELECT local_services_lead_conversation.participant_type, local_services_lead_conversation.conversation_channel,
                 local_services_lead_conversation.event_date_time, local_services_lead_conversation.message_details.text
          FROM local_services_lead_conversation
          WHERE local_services_lead_conversation.lead = 'customers/${c.googleAdsCustomerId}/localServicesLeads/${r.match.lead.id}'
        `)) as Array<{ local_services_lead_conversation?: Record<string, unknown> }>;
        const gTexts = g
          .map((x) => x.local_services_lead_conversation ?? {})
          .filter((x) => name(enums.LocalServicesParticipantType, x.participant_type) === "CONSUMER")
          .map((x) => String((x.message_details as { text?: string } | undefined)?.text ?? ""))
          .filter(Boolean);
        const convo = (await cr(`/v3/a/${account}/text-messages/${r.callrailId}.json`)) as {
          customer_name?: string;
          messages?: Array<{ content?: string; direction?: string; created_at?: string }>;
        };
        const inbound = (convo.messages ?? [])
          .filter((m) => String(m.direction ?? "").startsWith("in"))
          .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
        const crTexts = inbound.map((m) => String(m.content ?? ""));
        const joined = ws(crTexts.join(" "));
        return {
          client: r.client,
          via: r.match.via,
          leadId: r.match.lead.id,
          sender: convo.customer_name ?? null,
          google: gTexts.map((t) => {
            const exactEqualOne = crTexts.some((x) => x === t);
            const exactWs = crTexts.some((x) => ws(x) === ws(t));
            const containedWs = joined.includes(ws(t));
            // the first spot where Google's text stops appearing in CallRail's
            let i = 0;
            const gt = ws(t);
            const best = crTexts.map(ws).reduce((m, x) => {
              let k = 0;
              while (k < gt.length && k < x.length && gt[k] === x[k]) k++;
              return Math.max(m, k);
            }, 0);
            i = best;
            return {
              len: t.length,
              exactEqualOne,
              exactWs,
              containedWs,
              firstDiffAt: containedWs ? null : i,
              googleAround: containedWs ? null : JSON.stringify(gt.slice(Math.max(0, i - 15), i + 25)),
              callrailAround: containedWs
                ? null
                : JSON.stringify(
                    (crTexts.map(ws).find((x) => x.startsWith(gt.slice(0, Math.min(10, gt.length)))) ?? joined).slice(Math.max(0, i - 15), i + 25),
                  ),
            };
          }),
          callrailInboundCount: crTexts.length,
          callrailLens: crTexts.map((x) => x.length),
        };
      } catch (e) {
        return { client: r.client, callrailId: r.callrailId, error: stringifyError(e).slice(0, 200) };
      }
    }),
  );
  return NextResponse.json({ out });
}
