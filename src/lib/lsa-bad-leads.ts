// "Bad leads for Google": every LSA call and text conversation the intake
// team tagged "Bad Lead" in CallRail, each with the Google LSA lead it was —
// the lead ID is what Google needs to review a lead. LSA calls arrive on
// Google's own forwarding number, so they carry no GCLID; the lead ID is the
// only Google identifier there is.
//
// Calls are tied to Google's phone leads by the lead-rating matcher
// (selectCallForLead: same time within 60s, first-time call preferred, each
// call claimed once). It runs over ALL of the client's LSA calls, not only the
// bad ones, so a repeat caller's other call can't take a bad call's lead.
// Google masks the caller's number on the lead, so time is the join.
//
// Read-only: nothing is written to Google, CallRail or the database.

import { eq } from "drizzle-orm";
import { enums } from "google-ads-api";
import { db } from "./db/client";
import { lsaClients, oauthCredentials, type LsaClient } from "./db/schema";
import { decryptString } from "./crypto";
import { getCustomer } from "./google-ads";
import { matchesAnyFilter, pullTextConversationsTagged } from "./callrail";
import { epochLocal, fetchCallrailCalls, selectCallForLead, MATCH_WINDOW_SECONDS } from "./lsa-lead-rating";
import { addDays } from "./ads-account-health";
import { stringifyError } from "./leads/sync";
import { toCsv, type CsvCell } from "./csv";

export const BAD_LEAD_TAG = "Bad Lead";
// A message lead's creation time vs the first message of the tagged CallRail
// thread — wider than calls', since the thread can open with the firm's
// auto-reply rather than the customer's own first message.
export const MESSAGE_MATCH_WINDOW_SECONDS = 10 * 60;

export type GoogleLead = {
  id: string;
  type: string; // PHONE_CALL | MESSAGE | BOOKING
  createdAt: string; // account-local "YYYY-MM-DD HH:MM:SS"
  status: string;
  charged: boolean;
  feedbackSubmitted: boolean;
};

export type Match = "matched" | "ambiguous" | "no_lead" | "no_google_account";

export type BadLeadRow = {
  client: string;
  customerId: string | null;
  kind: "Call" | "Message";
  at: string; // CallRail local time "YYYY-MM-DD HH:MM:SS"
  tracker: string;
  customerPhone: string | null; // last 10 digits
  durationSec: number | null;
  tags: string[];
  callrailId: string;
  lead: GoogleLead | null;
  match: Match;
};

export type BadLeadsReport = {
  rows: BadLeadRow[];
  errors: Array<{ client: string; error: string }>;
};

const hasTag = (tags: string[], tag: string) => tags.some((t) => t.trim().toLowerCase() === tag.toLowerCase());
const tagNames = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.map((t) => (typeof t === "string" ? t : String((t as { name?: unknown })?.name ?? ""))).filter(Boolean) : [];
const localTime = (s: string) => s.replace("T", " ").slice(0, 19);
const digits10 = (v: unknown) => {
  const d = String(v ?? "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : null;
};
const enumName = (map: Record<number, string> | undefined, raw: unknown) =>
  typeof raw === "number" ? (map?.[raw] ?? String(raw)) : String(raw ?? "");

type CallItem = {
  id: string;
  startTime: string;
  transcription: null;
  trackerName: string;
  firstCall: boolean;
  tags: string[];
  phone: string | null;
  durationSec: number | null;
};

// Pairs each item with the lead the matcher picked for it, if any.
export function matchCalls(leads: Array<GoogleLead & { epoch: number }>, calls: CallItem[]) {
  const byCall = new Map<CallItem, { lead: GoogleLead; ambiguous: boolean }>();
  for (const lead of [...leads].sort((a, b) => a.epoch - b.epoch)) {
    if (lead.type !== "PHONE_CALL") continue;
    const { call, ambiguous } = selectCallForLead(lead.epoch, calls);
    if (call) byCall.set(call, { lead, ambiguous });
  }
  return byCall;
}

// Nearest unclaimed message lead within the window. Ambiguous when two are
// equally near.
export function matchMessage(
  taggedEpoch: number,
  leads: Array<GoogleLead & { epoch: number }>,
  claimed: Set<string>,
): { lead: GoogleLead | null; ambiguous: boolean } {
  const near = leads
    .filter((l) => l.type === "MESSAGE" && !claimed.has(l.id) && Math.abs(l.epoch - taggedEpoch) <= MESSAGE_MATCH_WINDOW_SECONDS)
    .map((l) => ({ l, d: Math.abs(l.epoch - taggedEpoch) }))
    .sort((a, b) => a.d - b.d);
  if (!near.length) return { lead: null, ambiguous: false };
  claimed.add(near[0].l.id);
  return { lead: near[0].l, ambiguous: near.length > 1 && near[0].d === near[1].d };
}

async function googleLeads(client: LsaClient, fromDate: string, toDate: string): Promise<Array<GoogleLead & { epoch: number }>> {
  const cred = await db.query.oauthCredentials.findFirst({ where: eq(oauthCredentials.id, client.googleAdsOauthTokenId!) });
  if (!cred) throw new Error("Google Ads OAuth credential row missing");
  const customer = getCustomer(decryptString(cred.refreshTokenEncrypted), client.googleAdsCustomerId!, client.loginCustomerId ?? undefined);
  // A day either side, so a call just before midnight still finds its lead.
  const rows = (await customer.query(`
    SELECT
      local_services_lead.id,
      local_services_lead.lead_type,
      local_services_lead.lead_status,
      local_services_lead.lead_charged,
      local_services_lead.lead_feedback_submitted,
      local_services_lead.creation_date_time
    FROM local_services_lead
    WHERE local_services_lead.creation_date_time BETWEEN '${addDays(fromDate, -1)} 00:00:00' AND '${addDays(toDate, 1)} 23:59:59'
  `)) as Array<{ local_services_lead?: Record<string, unknown> }>;
  const out: Array<GoogleLead & { epoch: number }> = [];
  for (const r of rows) {
    const l = r.local_services_lead ?? {};
    const createdAt = localTime(String(l.creation_date_time ?? ""));
    const epoch = epochLocal(createdAt);
    if (l.id == null || epoch === null) continue;
    out.push({
      id: String(l.id),
      type: enumName(enums.LocalServicesLeadType as unknown as Record<number, string>, l.lead_type),
      createdAt,
      status: enumName(enums.LocalServicesLeadStatus as unknown as Record<number, string>, l.lead_status),
      charged: l.lead_charged === true,
      feedbackSubmitted: l.lead_feedback_submitted === true,
      epoch,
    });
  }
  return out;
}

export async function badLeadsForClient(client: LsaClient, fromDate: string, toDate: string): Promise<BadLeadRow[]> {
  const filters = client.signedCaseNameFilters.map((f) => f.trim().toLowerCase()).filter(Boolean);
  // No LSA trackers configured = no calls belong to this client (an empty
  // filter list means "exclude everything", as in the sync).
  if (!client.callrailCompanyId || !filters.length) return [];

  const [rawCalls, texts] = await Promise.all([
    fetchCallrailCalls(client.callrailCompanyId, fromDate, toDate),
    pullTextConversationsTagged(client.callrailCompanyId, fromDate, toDate, filters, BAD_LEAD_TAG),
  ]);
  const calls: CallItem[] = rawCalls
    .filter((c) => c.direction === "inbound" && matchesAnyFilter(String(c.source_name ?? "").toLowerCase(), filters))
    .map((c) => ({
      id: String(c.id ?? ""),
      startTime: String(c.start_time ?? ""),
      transcription: null,
      trackerName: String(c.source_name ?? ""),
      firstCall: c.first_call === true,
      tags: tagNames(c.tags),
      phone: digits10(c.customer_phone_number),
      durationSec: c.duration == null ? null : Number(c.duration),
    }));
  const badCalls = calls.filter((c) => hasTag(c.tags, BAD_LEAD_TAG));
  if (!badCalls.length && !texts.length) return [];

  const linked = !!(client.googleAdsCustomerId && client.googleAdsOauthTokenId);
  const leads = linked ? await googleLeads(client, fromDate, toDate) : [];
  const callMatches = matchCalls(leads, calls);
  const base = { client: client.name, customerId: client.googleAdsCustomerId };

  const rows: BadLeadRow[] = badCalls.map((c) => {
    const m = callMatches.get(c);
    return {
      ...base,
      kind: "Call",
      at: localTime(c.startTime),
      tracker: c.trackerName,
      customerPhone: c.phone,
      durationSec: c.durationSec,
      tags: c.tags,
      callrailId: c.id,
      lead: m?.lead ?? null,
      match: !linked ? "no_google_account" : !m ? "no_lead" : m.ambiguous ? "ambiguous" : "matched",
    };
  });

  const claimed = new Set<string>();
  for (const t of [...texts].sort((a, b) => a.taggedAt.localeCompare(b.taggedAt))) {
    const epoch = epochLocal(t.taggedAt);
    const m = epoch === null ? { lead: null, ambiguous: false } : matchMessage(epoch, leads, claimed);
    rows.push({
      ...base,
      kind: "Message",
      at: localTime(t.taggedAt),
      tracker: t.trackerName,
      customerPhone: t.customerPhone,
      durationSec: null,
      tags: t.tags,
      callrailId: t.conversationId,
      lead: m.lead,
      match: !linked ? "no_google_account" : !m.lead ? "no_lead" : m.ambiguous ? "ambiguous" : "matched",
    });
  }
  return rows;
}

// Every active LSA client, a few at a time (CallRail is read page by page and
// each text conversation separately). One client's failure is reported, never
// dropped silently.
export async function getBadLeadsReport(fromDate: string, toDate: string, concurrency = 4): Promise<BadLeadsReport> {
  const queue = await db.query.lsaClients.findMany({ where: eq(lsaClients.isActive, true) });
  const rows: BadLeadRow[] = [];
  const errors: BadLeadsReport["errors"] = [];
  const worker = async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      try {
        rows.push(...(await badLeadsForClient(c, fromDate, toDate)));
      } catch (e) {
        errors.push({ client: c.name, error: stringifyError(e) });
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  rows.sort((a, b) => a.client.localeCompare(b.client) || a.at.localeCompare(b.at));
  errors.sort((a, b) => a.client.localeCompare(b.client));
  return { rows, errors };
}

const MATCH_TEXT: Record<Match, (kind: BadLeadRow["kind"]) => string> = {
  matched: () => "Matched",
  ambiguous: () => "Two Google leads equally close — check by hand",
  no_lead: (kind) =>
    `No Google lead within ${kind === "Call" ? `${MATCH_WINDOW_SECONDS} seconds` : `${MESSAGE_MATCH_WINDOW_SECONDS / 60} minutes`}`,
  no_google_account: () => "No Google Ads account linked to this LSA client",
};

const phone = (d: string | null) => (d ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : null);

export const BAD_LEADS_CSV_HEADERS = [
  "Client",
  "Google Ads account",
  "Type",
  "CallRail date & time",
  "CallRail tracker",
  "Caller number",
  "Duration (sec)",
  "CallRail tags",
  "CallRail ID",
  "Google lead ID",
  "Google lead created",
  "Google lead type",
  "Charged",
  "Google lead status",
  "Feedback already sent",
  "Match",
];

export function badLeadsCsv(report: BadLeadsReport): string {
  const rows: CsvCell[][] = report.rows.map((r) => [
    r.client,
    r.customerId,
    r.kind,
    r.at,
    r.tracker,
    phone(r.customerPhone),
    r.durationSec,
    r.tags.join(", "),
    r.callrailId,
    r.lead?.id ?? null,
    r.lead?.createdAt ?? null,
    r.lead?.type ?? null,
    r.lead ? (r.lead.charged ? "Yes" : "No") : null,
    r.lead?.status ?? null,
    r.lead ? (r.lead.feedbackSubmitted ? "Yes" : "No") : null,
    MATCH_TEXT[r.match](r.kind),
  ]);
  for (const e of report.errors) {
    rows.push([e.client, null, null, null, null, null, null, null, null, null, null, null, null, null, null, `Could not be read — this client's bad leads are missing: ${e.error}`]);
  }
  return toCsv(BAD_LEADS_CSV_HEADERS, rows);
}
