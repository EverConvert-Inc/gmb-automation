import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { enums } from "google-ads-api";
import { db } from "@/lib/db/client";
import { lsaClients, oauthCredentials } from "@/lib/db/schema";
import { decryptString } from "@/lib/crypto";
import { getCustomer } from "@/lib/google-ads";
import { matchesAnyFilter } from "@/lib/callrail";
import { epochLocal, fetchCallrailCalls } from "@/lib/lsa-lead-rating";
import { addDays } from "@/lib/ads-account-health";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";
export const maxDuration = 300;

// TEMPORARY, READ-ONLY diagnostic — not in vercel.json, delete once answered.
// Question: which identifiers tie a Google LSA lead to its CallRail call or
// text, beyond time? Measured over every LSA call/text in ?from=&to=:
//   - phone: PHONE_CALL lead contact_details.phone_number vs CallRail caller
//     (an older diagnostic read lead_type 2 as PHONE_CALL; in v25 2 is MESSAGE,
//     so it never actually tested phone leads);
//   - duration: the lead conversation's call_duration_millis vs CallRail's;
//   - text: the consumer's message text on a MESSAGE lead vs the SMS content.
// Output is counts and second gaps only — no numbers, names or message text.

const CALLRAIL_BASE = process.env.CALLRAIL_API_BASE ?? "https://api.callrail.com";
const name = (m: unknown, raw: unknown) =>
  typeof raw === "number" ? ((m as Record<number, string>)[raw] ?? String(raw)) : String(raw ?? "");
const d10 = (v: unknown) => {
  const d = String(v ?? "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : null;
};
const norm = (t: unknown) => String(t ?? "").toLowerCase().replace(/\s+/g, " ").trim();
const tally = (xs: number[]) => {
  const c: Record<string, number> = {};
  for (const x of xs) c[String(x)] = (c[String(x)] ?? 0) + 1;
  return c;
};

async function callrail(path: string, params: Record<string, string>) {
  const key = process.env.CALLRAIL_API_KEY!;
  const u = new URL(`${CALLRAIL_BASE}${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const res = await fetch(u.toString(), { headers: { Authorization: `Token token="${key}"` } });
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
  let accountId = process.env.CALLRAIL_ACCOUNT_ID;
  if (!accountId) {
    const body = (await callrail("/v3/a.json", {})) as { accounts?: Array<{ id: string }> };
    accountId = body.accounts?.[0]?.id;
    if (!accountId) return NextResponse.json({ error: "no CallRail account" }, { status: 502 });
  }
  const clients = await db.query.lsaClients.findMany({ where: eq(lsaClients.isActive, true) });

  const T = {
    phoneLeads: 0,
    phoneLeadsWithNumber: 0,
    contactShapes: {} as Record<string, number>,
    // PHONE_CALL leads whose number is on an LSA-tracker call within a day
    phoneLeadsNumberOnLsaCall: 0,
    phoneLeadsNumberNowhere: 0,
    // seconds CallRail call start minus lead creation, same number, nearest
    phoneMatchGapSec: [] as number[],
    // seconds CallRail duration minus Google duration, on same-number matches
    durationDiffSec: [] as number[],
    phoneLeadsWithDuration: 0,
    // LSA calls whose number matches 0, 1, or 2+ phone leads within 5 min
    lsaCalls: 0,
    lsaCallsByNumberMatches: { zero: 0, one: 0, many: 0 },
    // time-only (0–30s) matches that disagree with the number
    timeMatchNumberDisagrees: 0,
    timeMatchNumberAgrees: 0,
    messageLeads: 0,
    messageLeadsWithConsumerText: 0,
    messageLeadsTextFoundInCallRail: 0,
    messageTextGapSec: [] as number[],
    messageLeadsWithNumber: 0,
    messageLeadsNumberOnLsaText: 0,
  };
  const perClient: Array<Record<string, unknown>> = [];

  await Promise.all(
    clients.map(async (client) => {
      const filters = client.signedCaseNameFilters.map((f) => f.trim().toLowerCase()).filter(Boolean);
      if (!client.callrailCompanyId || !filters.length || !client.googleAdsCustomerId || !client.googleAdsOauthTokenId) return;
      try {
        const cred = await db.query.oauthCredentials.findFirst({ where: eq(oauthCredentials.id, client.googleAdsOauthTokenId) });
        if (!cred) throw new Error("no credential");
        const customer = getCustomer(decryptString(cred.refreshTokenEncrypted), client.googleAdsCustomerId, client.loginCustomerId ?? undefined);
        const leadRows = (await customer.query(`
          SELECT local_services_lead.id, local_services_lead.resource_name, local_services_lead.lead_type,
                 local_services_lead.creation_date_time, local_services_lead.contact_details
          FROM local_services_lead
          WHERE local_services_lead.creation_date_time BETWEEN '${addDays(from, -1)} 00:00:00' AND '${addDays(to, 1)} 23:59:59'
        `)) as Array<{ local_services_lead?: Record<string, unknown> }>;
        const leads = leadRows.map((r) => {
          const l = r.local_services_lead ?? {};
          const cd = (l.contact_details ?? {}) as Record<string, unknown>;
          return {
            rn: String(l.resource_name ?? ""),
            type: name(enums.LocalServicesLeadType, l.lead_type),
            epoch: epochLocal(String(l.creation_date_time ?? "")),
            phone: d10(cd.phone_number),
            shape: Object.keys(cd).sort().join(","),
          };
        });
        const durByLead = new Map<string, number>();
        const textsByLead = new Map<string, string[]>();
        for (let i = 0; i < leads.length; i += 40) {
          const inList = leads.slice(i, i + 40).map((l) => `'${l.rn}'`).join(",");
          if (!inList) continue;
          const rows = (await customer.query(`
            SELECT local_services_lead_conversation.lead, local_services_lead_conversation.participant_type,
                   local_services_lead_conversation.phone_call_details.call_duration_millis,
                   local_services_lead_conversation.message_details.text
            FROM local_services_lead_conversation
            WHERE local_services_lead_conversation.lead IN (${inList})
          `)) as Array<{ local_services_lead_conversation?: Record<string, unknown> }>;
          for (const r of rows) {
            const c = r.local_services_lead_conversation ?? {};
            const lead = String(c.lead ?? "");
            const ms = (c.phone_call_details as { call_duration_millis?: unknown } | undefined)?.call_duration_millis;
            if (ms != null) durByLead.set(lead, Math.round(Number(ms) / 1000));
            const text = (c.message_details as { text?: unknown } | undefined)?.text;
            if (text && name(enums.LocalServicesParticipantType, c.participant_type) === "CONSUMER") {
              textsByLead.set(lead, [...(textsByLead.get(lead) ?? []), norm(text)]);
            }
          }
        }

        const calls = (await fetchCallrailCalls(client.callrailCompanyId, from, to))
          .filter((c) => c.direction === "inbound" && matchesAnyFilter(String(c.source_name ?? "").toLowerCase(), filters))
          .map((c) => ({ epoch: epochLocal(String(c.start_time ?? "")), phone: d10(c.customer_phone_number), dur: Number(c.duration ?? NaN) }));

        // CallRail texts on LSA trackers, every message's content.
        const sms: Array<{ epoch: number | null; phone: string | null; text: string; inbound: boolean }> = [];
        for (let page = 1; page <= 20; page += 1) {
          const body = (await callrail(`/v3/a/${accountId}/text-messages.json`, {
            company_id: client.callrailCompanyId, start_date: from, end_date: to, per_page: "250", page: String(page), fields: "tracker_name",
          })) as { conversations?: Array<Record<string, unknown>>; total_pages?: number };
          for (const convo of body.conversations ?? []) {
            if (!matchesAnyFilter(String(convo.tracker_name ?? "").toLowerCase(), filters)) continue;
            const detail = (await callrail(`/v3/a/${accountId}/text-messages/${convo.id}.json`, { fields: "messages" })) as {
              messages?: Array<Record<string, unknown>>;
            };
            for (const m of detail.messages ?? []) {
              sms.push({
                epoch: epochLocal(String(m.created_at ?? "")),
                phone: d10(convo.customer_phone_number),
                text: norm(m.content),
                inbound: String(m.direction ?? "").startsWith("in"),
              });
            }
          }
          if (!body.total_pages || page >= body.total_pages) break;
        }

        const local = { phoneLeads: 0, numberOnCall: 0, messageLeads: 0, textFound: 0, lsaCalls: calls.length };
        for (const l of leads) {
          if (l.type === "PHONE_CALL") {
            T.phoneLeads += 1;
            local.phoneLeads += 1;
            T.contactShapes[l.shape] = (T.contactShapes[l.shape] ?? 0) + 1;
            const dur = durByLead.get(l.rn);
            if (dur != null) T.phoneLeadsWithDuration += 1;
            if (!l.phone || l.epoch === null) continue;
            T.phoneLeadsWithNumber += 1;
            const same = calls
              .filter((c) => c.phone === l.phone && c.epoch !== null && Math.abs(c.epoch - l.epoch!) <= 86_400)
              .sort((a, b) => Math.abs(a.epoch! - l.epoch!) - Math.abs(b.epoch! - l.epoch!));
            if (!same.length) {
              T.phoneLeadsNumberNowhere += 1;
              continue;
            }
            T.phoneLeadsNumberOnLsaCall += 1;
            local.numberOnCall += 1;
            T.phoneMatchGapSec.push(same[0].epoch! - l.epoch);
            if (dur != null && Number.isFinite(same[0].dur)) T.durationDiffSec.push(same[0].dur - dur);
          } else if (l.type === "MESSAGE") {
            T.messageLeads += 1;
            local.messageLeads += 1;
            if (l.phone) {
              T.messageLeadsWithNumber += 1;
              if (sms.some((s) => s.phone === l.phone)) T.messageLeadsNumberOnLsaText += 1;
            }
            const texts = textsByLead.get(l.rn) ?? [];
            if (!texts.length || l.epoch === null) continue;
            T.messageLeadsWithConsumerText += 1;
            const hit = sms.find((s) => s.inbound && s.text && texts.includes(s.text));
            if (hit) {
              T.messageLeadsTextFoundInCallRail += 1;
              local.textFound += 1;
              if (hit.epoch !== null) T.messageTextGapSec.push(hit.epoch - l.epoch);
            }
          }
        }
        const phoneLeads = leads.filter((l) => l.type === "PHONE_CALL" && l.epoch !== null);
        for (const c of calls) {
          if (c.epoch === null) continue;
          T.lsaCalls += 1;
          const byNumber = phoneLeads.filter((l) => c.phone && l.phone === c.phone && Math.abs(c.epoch! - l.epoch!) <= 300);
          if (byNumber.length === 0) T.lsaCallsByNumberMatches.zero += 1;
          else if (byNumber.length === 1) T.lsaCallsByNumberMatches.one += 1;
          else T.lsaCallsByNumberMatches.many += 1;
          const byTime = phoneLeads.filter((l) => c.epoch! - l.epoch! >= 0 && c.epoch! - l.epoch! <= 30);
          if (byTime.length === 1 && byTime[0].phone && c.phone) {
            if (byTime[0].phone === c.phone) T.timeMatchNumberAgrees += 1;
            else T.timeMatchNumberDisagrees += 1;
          }
        }
        perClient.push({ client: client.name, ...local });
      } catch (e) {
        perClient.push({ client: client.name, error: stringifyError(e) });
      }
    }),
  );

  return NextResponse.json({
    from,
    to,
    totals: {
      ...T,
      phoneMatchGapSec: tally(T.phoneMatchGapSec),
      durationDiffSec: tally(T.durationDiffSec),
      messageTextGapSec: tally(T.messageTextGapSec),
    },
    perClient: perClient.sort((a, b) => String(a.client).localeCompare(String(b.client))),
  });
}
