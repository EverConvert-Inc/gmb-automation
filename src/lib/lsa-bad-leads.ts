// "Bad leads for Google": every LSA call and text conversation the intake
// team tagged "Bad Lead" in CallRail, each with the Google LSA lead it was —
// the lead ID is what Google needs to review a lead. LSA calls arrive on
// Google's own forwarding number, so they carry no GCLID; the lead ID is the
// only Google identifier there is.
//
// A call or message is tied to a Google lead only when CallRail logged it 0–30
// seconds AFTER Google created the lead (checked live, Dec 2026: Google is
// always first, calls 9–22s, messages 7–12s), and only when that is unique
// both ways — one lead in the item's window, one caller in the lead's. Anything
// else gets no lead ID and says "check by hand": a wrong ID handed to Google is
// worse than none. A caller who redials inside the window is the same lead, so
// both rows carry it. Matching runs over ALL of the client's LSA calls, not only
// the bad ones, so another caller's call in the window is always seen. Only the
// client's own LSA trackers are read, never another channel's calls. Google
// masks the caller's number on the lead, so time is the join.
//
// Read-only: nothing is written to Google, CallRail or the database.

import { eq } from "drizzle-orm";
import { enums } from "google-ads-api";
import { db } from "./db/client";
import { lsaClients, oauthCredentials, type LsaClient } from "./db/schema";
import { decryptString } from "./crypto";
import { getCustomer } from "./google-ads";
import { matchesAnyFilter, pullTextConversationsTagged } from "./callrail";
import { epochLocal, fetchCallrailCalls } from "./lsa-lead-rating";
import { addDays } from "./ads-account-health";
import { stringifyError } from "./leads/sync";
import { toCsv, type CsvCell } from "./csv";

export const BAD_LEAD_TAG = "Bad Lead";
// How long after Google creates a lead CallRail may log it (see above).
export const MATCH_MAX_SECONDS = 30;

export type GoogleLead = {
  id: string;
  type: string; // PHONE_CALL | MESSAGE | BOOKING
  createdAt: string; // account-local "YYYY-MM-DD HH:MM:SS"
  status: string;
  charged: boolean;
  feedbackSubmitted: boolean;
};

export type Match = "matched" | "same_caller" | "ambiguous" | "no_lead" | "no_google_account";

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

export type MatchItem = {
  key: string; // what the result is looked up by
  group: string; // the CallRail call or conversation it belongs to
  epoch: number; // CallRail local time
  phone: string | null; // last 10 digits; the same number twice is one person
};

type LeadWithEpoch = GoogleLead & { epoch: number };

export type LeadMatch = { lead: GoogleLead; match: "matched" | "same_caller" } | { lead: null; match: "ambiguous" | "no_lead" };

const inWindow = (item: MatchItem, lead: LeadWithEpoch) => {
  const d = item.epoch - lead.epoch;
  return d >= 0 && d <= MATCH_MAX_SECONDS;
};

// Strict, order-free matching of CallRail items to Google leads of one type.
// `items` must hold every candidate on the client's LSA trackers (for calls:
// all of them, tagged or not), so a lead's other caller is never missed.
export function matchToLeads(items: MatchItem[], leads: LeadWithEpoch[], leadType: string): Map<string, LeadMatch> {
  const typed = leads.filter((l) => l.type === leadType);
  const person = (i: MatchItem) => i.phone ?? `item:${i.key}`;
  const out = new Map<string, LeadMatch>();
  for (const item of items) {
    const near = typed.filter((l) => inWindow(item, l));
    if (near.length === 0) {
      out.set(item.key, { lead: null, match: "no_lead" });
      continue;
    }
    if (near.length > 1) {
      out.set(item.key, { lead: null, match: "ambiguous" });
      continue;
    }
    const lead = near[0];
    const sharers = items.filter((i) => inWindow(i, lead));
    if (new Set(sharers.map(person)).size > 1) {
      out.set(item.key, { lead: null, match: "ambiguous" });
      continue;
    }
    const earliest = sharers.reduce((m, i) => (i.epoch < m.epoch ? i : m));
    out.set(item.key, { lead, match: earliest.group === item.group ? "matched" : "same_caller" });
  }
  return out;
}

async function googleLeads(client: LsaClient, fromDate: string, toDate: string): Promise<LeadWithEpoch[]> {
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
  const out: LeadWithEpoch[] = [];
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

  const [rawCalls, { tagged: texts, messages: allMessages }] = await Promise.all([
    fetchCallrailCalls(client.callrailCompanyId, fromDate, toDate),
    pullTextConversationsTagged(client.callrailCompanyId, fromDate, toDate, filters, BAD_LEAD_TAG),
  ]);
  const calls = rawCalls
    .filter((c) => c.direction === "inbound" && matchesAnyFilter(String(c.source_name ?? "").toLowerCase(), filters))
    .map((c) => ({
      id: String(c.id ?? ""),
      at: localTime(String(c.start_time ?? "")),
      trackerName: String(c.source_name ?? ""),
      tags: tagNames(c.tags),
      phone: digits10(c.customer_phone_number),
      durationSec: c.duration == null ? null : Number(c.duration),
    }));
  const badCalls = calls.filter((c) => hasTag(c.tags, BAD_LEAD_TAG));
  if (!badCalls.length && !texts.length) return [];

  const linked = !!(client.googleAdsCustomerId && client.googleAdsOauthTokenId);
  const leads = linked ? await googleLeads(client, fromDate, toDate) : [];
  const asItem = (key: string, group: string, at: string, phone: string | null): MatchItem[] => {
    const epoch = epochLocal(at);
    return epoch === null ? [] : [{ key, group, epoch, phone }];
  };
  const callMatches = matchToLeads(calls.flatMap((c) => asItem(c.id, c.id, c.at, c.phone)), leads, "PHONE_CALL");
  // Every message on the LSA trackers is a candidate, so someone else texting
  // at the same moment makes the match ambiguous instead of being missed. A
  // conversation without a number counts as its own person.
  const textMatches = matchToLeads(
    [
      ...texts.flatMap((t) =>
        asItem(t.conversationId, t.conversationId, localTime(t.taggedAt), t.customerPhone ?? `convo:${t.conversationId}`),
      ),
      ...allMessages.flatMap((m, i) =>
        asItem(`msg:${m.conversationId}:${i}`, m.conversationId, localTime(m.at), m.customerPhone ?? `convo:${m.conversationId}`),
      ),
    ],
    leads,
    "MESSAGE",
  );
  const resolve = (m: LeadMatch | undefined): { lead: GoogleLead | null; match: Match } =>
    !linked ? { lead: null, match: "no_google_account" } : (m ?? { lead: null, match: "no_lead" });
  const base = { client: client.name, customerId: client.googleAdsCustomerId };

  const rows: BadLeadRow[] = badCalls.map((c) => ({
    ...base,
    kind: "Call",
    at: c.at,
    tracker: c.trackerName,
    customerPhone: c.phone,
    durationSec: c.durationSec,
    tags: c.tags,
    callrailId: c.id,
    ...resolve(callMatches.get(c.id)),
  }));
  for (const t of texts) {
    rows.push({
      ...base,
      kind: "Message",
      at: localTime(t.taggedAt),
      tracker: t.trackerName,
      customerPhone: t.customerPhone,
      durationSec: null,
      tags: t.tags,
      callrailId: t.conversationId,
      ...resolve(textMatches.get(t.conversationId)),
    });
  }
  return rows;
}

// Every active LSA client at once, as the nightly LSA sync reads them (a run
// four at a time took 148s for 11 days against a 300s limit). One client's
// failure is reported, never dropped silently.
export async function getBadLeadsReport(fromDate: string, toDate: string): Promise<BadLeadsReport> {
  const clients = await db.query.lsaClients.findMany({ where: eq(lsaClients.isActive, true) });
  const settled = await Promise.allSettled(clients.map((c) => badLeadsForClient(c, fromDate, toDate)));
  const rows: BadLeadRow[] = [];
  const errors: BadLeadsReport["errors"] = [];
  settled.forEach((s, i) => {
    if (s.status === "fulfilled") rows.push(...s.value);
    else errors.push({ client: clients[i].name, error: stringifyError(s.reason) });
  });
  rows.sort((a, b) => a.client.localeCompare(b.client) || a.at.localeCompare(b.at));
  errors.sort((a, b) => a.client.localeCompare(b.client));
  return { rows, errors };
}

const MATCH_TEXT: Record<Match, string> = {
  matched: "Matched",
  same_caller: "Same caller redialed — same Google lead as the row above",
  ambiguous: `More than one possible Google lead or caller within ${MATCH_MAX_SECONDS}s — no ID given, check by hand`,
  no_lead: `No Google lead created up to ${MATCH_MAX_SECONDS}s before it`,
  no_google_account: "No Google Ads account linked to this LSA client",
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
    MATCH_TEXT[r.match],
  ]);
  for (const e of report.errors) {
    rows.push([e.client, null, null, null, null, null, null, null, null, null, null, null, null, null, null, `Could not be read — this client's bad leads are missing: ${e.error}`]);
  }
  return toCsv(BAD_LEADS_CSV_HEADERS, rows);
}
