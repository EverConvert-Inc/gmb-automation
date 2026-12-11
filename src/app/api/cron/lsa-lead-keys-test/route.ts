import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { enums } from "google-ads-api";
import { db } from "@/lib/db/client";
import { lsaClients, oauthCredentials } from "@/lib/db/schema";
import { decryptString } from "@/lib/crypto";
import { getCustomer } from "@/lib/google-ads";
import { matchesAnyFilter } from "@/lib/callrail";
import { fetchCallrailCalls } from "@/lib/lsa-lead-rating";
import { addDays } from "@/lib/ads-account-health";
import { wallClockToDate } from "@/lib/date-utils";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";
export const maxDuration = 300;

// TEMPORARY, READ-ONLY diagnostic — not in vercel.json, delete once answered.
// Run 1 showed the caller number on PHONE_CALL leads is real (146/146 agree)
// and some accounts' clocks are an hour off CallRail's. This run matches each
// CallRail LSA call / text to Google's own CONVERSATION (each call or message
// on a lead), by caller number, with both sides as real instants (Google's
// wall clock read in the account's own time zone). Counts and gaps only — no
// numbers, names or message text.

const CALLRAIL_BASE = process.env.CALLRAIL_API_BASE ?? "https://api.callrail.com";
const name = (m: unknown, raw: unknown) =>
  typeof raw === "number" ? ((m as Record<number, string>)[raw] ?? String(raw)) : String(raw ?? "");
const d10 = (v: unknown) => {
  const d = String(v ?? "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : null;
};
const tally = (xs: number[]) => {
  const c: Record<string, number> = {};
  for (const x of xs) c[String(x)] = (c[String(x)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(c).sort((a, b) => Number(a[0]) - Number(b[0])));
};

async function callrail(path: string, params: Record<string, string>) {
  const u = new URL(`${CALLRAIL_BASE}${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const res = await fetch(u.toString(), { headers: { Authorization: `Token token="${process.env.CALLRAIL_API_KEY}"` } });
  if (!res.ok) throw new Error(`CallRail ${path} ${res.status}`);
  return res.json();
}

type Conv = { lead: string; channel: string; who: string; at: number | null; durSec: number | null };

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
  }
  const clients = await db.query.lsaClients.findMany({ where: eq(lsaClients.isActive, true) });

  const T = {
    timeZones: {} as Record<string, number>,
    conversationQuery: { byEventDate: 0, fallback: 0, fallbackErrors: [] as string[] },
    channels: {} as Record<string, number>,
    // conversations in window whose lead was created more than a day earlier
    conversationsOnOlderLeads: 0,
    lsaCalls: 0,
    callsNumberHasPhoneConversation: 0, // same number, a PHONE_CALL conversation within ±10 min
    callsUniqueConversation: 0,
    callsSeveralConversations: 0,
    callsNoConversationButNumberHasLead: 0,
    callsNumberNeverInGoogle: 0,
    callGapSec: [] as number[], // CallRail start − Google event, seconds
    callDurDiffSec: [] as number[], // CallRail − Google length
    lsaTextThreads: 0,
    textsNumberHasMessageConversation: 0,
    textsNoConversationButNumberHasLead: 0,
    textsNumberNeverInGoogle: 0,
    textGapSec: [] as number[],
  };
  const perClient: Array<Record<string, unknown>> = [];

  await Promise.all(
    clients.map(async (client) => {
      const filters = client.signedCaseNameFilters.map((f) => f.trim().toLowerCase()).filter(Boolean);
      if (!client.callrailCompanyId || !filters.length || !client.googleAdsCustomerId || !client.googleAdsOauthTokenId) return;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          const cred = await db.query.oauthCredentials.findFirst({ where: eq(oauthCredentials.id, client.googleAdsOauthTokenId) });
          if (!cred) throw new Error("no credential");
          const customer = getCustomer(decryptString(cred.refreshTokenEncrypted), client.googleAdsCustomerId, client.loginCustomerId ?? undefined);
          const tzRow = (await customer.query(`SELECT customer.time_zone FROM customer`)) as Array<{ customer?: { time_zone?: string } }>;
          const tz = tzRow[0]?.customer?.time_zone ?? "America/New_York";
          const instant = (s: unknown) => wallClockToDate(String(s ?? ""), tz)?.getTime() ?? null;

          let convRows: Array<{ local_services_lead_conversation?: Record<string, unknown> }> = [];
          let usedFallback = false;
          try {
            convRows = (await customer.query(`
              SELECT local_services_lead_conversation.lead, local_services_lead_conversation.conversation_channel,
                     local_services_lead_conversation.participant_type, local_services_lead_conversation.event_date_time,
                     local_services_lead_conversation.phone_call_details.call_duration_millis
              FROM local_services_lead_conversation
              WHERE local_services_lead_conversation.event_date_time BETWEEN '${addDays(from, -1)} 00:00:00' AND '${addDays(to, 1)} 23:59:59'
            `)) as typeof convRows;
          } catch (e) {
            usedFallback = true;
            if (T.conversationQuery.fallbackErrors.length < 2) T.conversationQuery.fallbackErrors.push(stringifyError(e).slice(0, 300));
          }

          const leadRowsFor = async (where: string) =>
            (await customer.query(`
              SELECT local_services_lead.resource_name, local_services_lead.lead_type,
                     local_services_lead.creation_date_time, local_services_lead.contact_details
              FROM local_services_lead WHERE ${where}
            `)) as Array<{ local_services_lead?: Record<string, unknown> }>;
          const leads = new Map<string, { type: string; created: number | null; phone: string | null }>();
          const addLeads = (rows: Array<{ local_services_lead?: Record<string, unknown> }>) => {
            for (const r of rows) {
              const l = r.local_services_lead ?? {};
              leads.set(String(l.resource_name ?? ""), {
                type: name(enums.LocalServicesLeadType, l.lead_type),
                created: instant(l.creation_date_time),
                phone: d10((l.contact_details as { phone_number?: unknown } | undefined)?.phone_number),
              });
            }
          };
          if (usedFallback) {
            addLeads(await leadRowsFor(`local_services_lead.creation_date_time BETWEEN '${addDays(from, -30)} 00:00:00' AND '${addDays(to, 1)} 23:59:59'`));
            const rns = [...leads.keys()];
            for (let i = 0; i < rns.length; i += 40) {
              convRows.push(
                ...((await customer.query(`
                  SELECT local_services_lead_conversation.lead, local_services_lead_conversation.conversation_channel,
                         local_services_lead_conversation.participant_type, local_services_lead_conversation.event_date_time,
                         local_services_lead_conversation.phone_call_details.call_duration_millis
                  FROM local_services_lead_conversation
                  WHERE local_services_lead_conversation.lead IN (${rns.slice(i, i + 40).map((r) => `'${r}'`).join(",")})
                `)) as typeof convRows),
              );
            }
          } else {
            const rns = [...new Set(convRows.map((r) => String(r.local_services_lead_conversation?.lead ?? "")))].filter(Boolean);
            for (let i = 0; i < rns.length; i += 100) {
              addLeads(await leadRowsFor(`local_services_lead.resource_name IN (${rns.slice(i, i + 100).map((r) => `'${r}'`).join(",")})`));
            }
          }
          const convs: Conv[] = convRows.map((r) => {
            const c = r.local_services_lead_conversation ?? {};
            const ms = (c.phone_call_details as { call_duration_millis?: unknown } | undefined)?.call_duration_millis;
            return {
              lead: String(c.lead ?? ""),
              channel: name(enums.LocalServicesLeadConversationType, c.conversation_channel),
              who: name(enums.LocalServicesParticipantType, c.participant_type),
              at: instant(c.event_date_time),
              durSec: ms == null ? null : Math.round(Number(ms) / 1000),
            };
          });

          // Tallies only after every read succeeded, so a retry can't double count.
          const local = {
            tz,
            usedFallback,
            calls: 0,
            callsUnique: 0,
            texts: 0,
            textsMatched: 0,
          };
          const calls = (await fetchCallrailCalls(client.callrailCompanyId, from, to)).filter(
            (c) => c.direction === "inbound" && matchesAnyFilter(String(c.source_name ?? "").toLowerCase(), filters),
          );
          const threads: Array<{ at: number; phone: string | null }> = [];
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
                const at = Date.parse(String(m.created_at ?? ""));
                if (String(m.direction ?? "").startsWith("in") && Number.isFinite(at)) threads.push({ at, phone: d10(convo.customer_phone_number) });
              }
            }
            if (!body.total_pages || page >= body.total_pages) break;
          }

          T.timeZones[tz] = (T.timeZones[tz] ?? 0) + 1;
          if (usedFallback) T.conversationQuery.fallback += 1;
          else T.conversationQuery.byEventDate += 1;
          for (const c of convs) {
            T.channels[c.channel] = (T.channels[c.channel] ?? 0) + 1;
            const lead = leads.get(c.lead);
            if (lead?.created != null && c.at != null && c.at - lead.created > 86_400_000) T.conversationsOnOlderLeads += 1;
          }
          const leadPhones = new Set([...leads.values()].map((l) => l.phone).filter(Boolean));
          for (const call of calls) {
            const at = Date.parse(String(call.start_time ?? ""));
            const phone = d10(call.customer_phone_number);
            if (!Number.isFinite(at)) continue;
            T.lsaCalls += 1;
            local.calls += 1;
            const near = convs.filter(
              (c) => c.channel === "PHONE_CALL" && c.at != null && phone && leads.get(c.lead)?.phone === phone && Math.abs(at - c.at) <= 600_000,
            );
            if (!near.length) {
              if (phone && leadPhones.has(phone)) T.callsNoConversationButNumberHasLead += 1;
              else T.callsNumberNeverInGoogle += 1;
              continue;
            }
            T.callsNumberHasPhoneConversation += 1;
            if (near.length === 1) {
              T.callsUniqueConversation += 1;
              local.callsUnique += 1;
            } else T.callsSeveralConversations += 1;
            const best = near.sort((a, b) => Math.abs(at - a.at!) - Math.abs(at - b.at!))[0];
            T.callGapSec.push(Math.round((at - best.at!) / 1000));
            if (best.durSec != null && call.duration != null) T.callDurDiffSec.push(Number(call.duration) - best.durSec);
          }
          for (const t of threads) {
            T.lsaTextThreads += 1;
            local.texts += 1;
            const near = convs.filter(
              (c) => c.channel !== "PHONE_CALL" && c.who === "CONSUMER" && c.at != null && t.phone && leads.get(c.lead)?.phone === t.phone && Math.abs(t.at - c.at) <= 600_000,
            );
            if (!near.length) {
              if (t.phone && leadPhones.has(t.phone)) T.textsNoConversationButNumberHasLead += 1;
              else T.textsNumberNeverInGoogle += 1;
              continue;
            }
            T.textsNumberHasMessageConversation += 1;
            local.textsMatched += 1;
            const best = near.sort((a, b) => Math.abs(t.at - a.at!) - Math.abs(t.at - b.at!))[0];
            T.textGapSec.push(Math.round((t.at - best.at!) / 1000));
          }
          perClient.push({ client: client.name, ...local });
          return;
        } catch (e) {
          if (attempt === 2) perClient.push({ client: client.name, error: stringifyError(e).slice(0, 300) });
        }
      }
    }),
  );

  return NextResponse.json({
    from,
    to,
    totals: { ...T, callGapSec: tally(T.callGapSec), callDurDiffSec: tally(T.callDurDiffSec), textGapSec: tally(T.textGapSec) },
    perClient: perClient.sort((a, b) => String(a.client).localeCompare(String(b.client))),
  });
}
