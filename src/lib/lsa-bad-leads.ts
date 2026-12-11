// "Bad leads for Google": every LSA call and text conversation the intake
// team tagged "Bad Lead" in CallRail, each with the Google LSA lead it was —
// the lead ID is what Google needs to review a lead. LSA calls arrive on
// Google's own forwarding number, so they carry no GCLID.
//
// How a CallRail item is tied to Google (checked live, Dec 1–11 2026, all LSA
// clients): Google keeps every call and message on a lead as its own
// CONVERSATION, and the lead carries the caller's real number. So each item is
// matched to the conversation with:
//   - the SAME caller number as the lead (exact; 146/146 agreed with timing),
//   - close in time, both read as real instants — Google's clock in the
//     account's own time zone (some accounts are Central), CallRail's with its
//     offset (calls 9–22s after Google, texts 5–76s),
//   - for calls, the same length (CallRail 5–9s longer; 181/182).
// LSA messages reach CallRail from a Google relay number, which Google stores
// on the lead — unless the customer chose "message replies only"; then the
// lead has no number. For those, the key is the customer's own message: Google
// relays it into CallRail inside its own wording, and Google's full text was
// found character for character in CallRail's for all 31 Bad Lead messages
// checked live (only spaces/line breaks differ).
// Anything that doesn't pass gets NO lead ID and says why. A wrong ID handed
// to Google is worse than none. Only the client's own LSA trackers are read.
// A repeat caller's later call sits on their existing lead, so that lead's ID
// is the right one even when it was created before the date range.
//
// Read-only: nothing is written to Google, CallRail or the database.

import { eq } from "drizzle-orm";
import { enums } from "google-ads-api";
import { db } from "./db/client";
import { lsaClients, oauthCredentials, type LsaClient } from "./db/schema";
import { decryptString } from "./crypto";
import { getCustomer } from "./google-ads";
import { matchesAnyFilter, pullTextConversationsTagged } from "./callrail";
import { fetchCallrailCalls } from "./lsa-lead-rating";
import { addDays } from "./ads-account-health";
import { wallClockToDate } from "./date-utils";
import { stringifyError } from "./leads/sync";
import { toCsv, type CsvCell } from "./csv";
import { BAD_LEAD_COLUMNS, DEFAULT_BAD_LEAD_COLUMNS, type BadLeadColumnKey } from "./lsa-bad-leads-columns";

export { BAD_LEAD_COLUMNS, DEFAULT_BAD_LEAD_COLUMNS, type BadLeadColumnKey };

export const BAD_LEAD_TAG = "Bad Lead";
// Written in the Lead ID column when the number is on no Google lead within a
// day of the call or message (checked through the Google Ads API).
export const NOT_IN_GOOGLE_NOTE = "Not in Google LSA — checked by API";
// CallRail minus Google, seconds. Wider than what was seen, never wide enough
// to reach a different call from the same number (the length check separates
// a quick redial).
export const CALL_GAP_SECONDS = { min: -15, max: 60 };
export const TEXT_GAP_SECONDS = { min: -15, max: 120 };
// CallRail's length minus Google's.
export const CALL_LENGTH_DIFF_SECONDS = { min: 0, max: 15 };
// Message text match: Google's whole text must be at least this long (the
// shortest Bad Lead message seen was 29) and appear exactly in CallRail's.
export const TEXT_MIN_CHARS = 20;
export const GOOGLE_RELAY_SENDER = "Google Local Services Ads";

export type GoogleLead = {
  id: string;
  type: string; // PHONE_CALL | MESSAGE | BOOKING
  createdAt: string; // the account's local "YYYY-MM-DD HH:MM:SS"
  status: string;
  charged: boolean;
  feedbackSubmitted: boolean;
};

export type Conversation = {
  lead: GoogleLead;
  phone: string | null; // the lead's caller number, last 10 digits
  channel: string; // PHONE_CALL | MESSAGE | SMS | ...
  consumer: boolean; // sent by the customer, not the firm
  at: number; // real instant, ms
  lengthSec: number | null;
  text: string | null; // a message's text
};

export type Match =
  | { kind: "matched"; lead: GoogleLead; gapSec: number; lengthDiffSec: number | null; via: "number" | "text" }
  | { kind: "no_number" }
  | { kind: "not_in_google" }
  | { kind: "check"; reason: string }
  | { kind: "no_google_account" };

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
const enumName = (map: unknown, raw: unknown) =>
  typeof raw === "number" ? ((map as Record<number, string>)[raw] ?? String(raw)) : String(raw ?? "");
const within = (x: number, r: { min: number; max: number }) => x >= r.min && x <= r.max;

const DAY_MS = 86_400_000;
// Nothing at this moment: "not in Google" only if the number is on no Google
// lead within a day either (what the note in the file claims); otherwise the
// number is in Google nearby and a person should look.
function nothingAtThisMoment(phone: string, at: number, convs: Conversation[]): Match {
  return convs.some((c) => c.phone === phone && Math.abs(at - c.at) <= DAY_MS)
    ? { kind: "check", reason: "this number is on a Google lead within a day, but not at this moment" }
    : { kind: "not_in_google" };
}

// A CallRail call → the Google phone conversation it was.
export function matchCall(call: { at: number; phone: string | null; lengthSec: number | null }, convs: Conversation[]): Match {
  if (!call.phone) return { kind: "no_number" };
  const near = (phone: string | null) =>
    convs
      .filter((c) => c.channel === "PHONE_CALL" && c.phone === phone)
      .map((c) => ({ c, gap: Math.round((call.at - c.at) / 1000) }))
      .filter((x) => within(x.gap, CALL_GAP_SECONDS));
  const cands = near(call.phone);
  if (!cands.length) {
    return near(null).length
      ? { kind: "check", reason: "Google has a call at this moment but no caller number on its lead to confirm" }
      : nothingAtThisMoment(call.phone, call.at, convs);
  }
  const lengthDiff = (c: Conversation) => (c.lengthSec == null || call.lengthSec == null ? null : call.lengthSec - c.lengthSec);
  const good = cands.filter((x) => {
    const d = lengthDiff(x.c);
    return d === null || within(d, CALL_LENGTH_DIFF_SECONDS);
  });
  if (!good.length) return { kind: "check", reason: "same number and time in Google, but the call length doesn't agree" };
  // Several of the number's calls fit (a quick redial): certain only if they
  // are all on one lead.
  if (new Set(good.map((x) => x.c.lead.id)).size > 1) return { kind: "check", reason: `this number's calls sit on ${new Set(good.map((x) => x.c.lead.id)).size} Google leads` };
  const best = good.reduce((m, x) => (Math.abs(x.gap) < Math.abs(m.gap) ? x : m));
  return { kind: "matched", lead: best.c.lead, gapSec: best.gap, lengthDiffSec: lengthDiff(best.c), via: "number" };
}

const spaces = (t: string) => t.replace(/\s+/g, " ").trim();

// Google's whole message, character for character (spaces and line breaks
// collapsed), inside the text CallRail received.
export function textFound(google: string, callrail: string): boolean {
  const g = spaces(google);
  return g.length >= TEXT_MIN_CHARS && spaces(callrail).includes(g);
}

// A CallRail text conversation → the Google lead the customer messaged on:
// by the relay number Google stored on the lead, else by the customer's words.
export function matchText(
  text: { phone: string | null; sender: string | null; inboundAt: number[]; inboundText: string[] },
  convs: Conversation[],
): Match {
  const msgs = convs.filter((c) => c.channel !== "PHONE_CALL" && c.consumer);
  const inWindow = (c: Conversation) =>
    text.inboundAt.map((at) => Math.round((at - c.at) / 1000)).filter((gap) => within(gap, TEXT_GAP_SECONDS));

  if (text.phone) {
    const hits = msgs.filter((c) => c.phone === text.phone).flatMap((c) => inWindow(c).map((gap) => ({ c, gap })));
    if (hits.length) {
      const leadIds = new Set(hits.map((h) => h.c.lead.id));
      if (leadIds.size > 1) return { kind: "check", reason: `messages from this number sit on ${leadIds.size} Google leads` };
      const best = hits.reduce((m, h) => (Math.abs(h.gap) < Math.abs(m.gap) ? h : m));
      return { kind: "matched", lead: best.c.lead, gapSec: best.gap, lengthDiffSec: null, via: "number" };
    }
  }

  // No number match: only for texts relayed by Google, Google's whole message
  // found exactly in CallRail's, within the same window.
  if (text.sender === GOOGLE_RELAY_SENDER) {
    const callrailText = text.inboundText.join(" ");
    const byText = msgs
      .filter((c) => c.text && textFound(c.text, callrailText))
      .map((c) => ({ c, gaps: inWindow(c) }))
      .filter((x) => x.gaps.length);
    if (byText.length) {
      const leadIds = new Set(byText.map((x) => x.c.lead.id));
      if (leadIds.size > 1) return { kind: "check", reason: `the message text fits ${leadIds.size} Google leads` };
      const gap = byText.flatMap((x) => x.gaps).reduce((m, g) => (Math.abs(g) < Math.abs(m) ? g : m));
      return { kind: "matched", lead: byText[0].c.lead, gapSec: gap, lengthDiffSec: null, via: "text" };
    }
  }
  if (!text.phone) return { kind: "no_number" };
  if (msgs.some((c) => c.phone === null && inWindow(c).length)) {
    return { kind: "check", reason: "Google has a message at this moment but neither the number nor the text confirms it" };
  }
  return nothingAtThisMoment(text.phone, Math.min(...text.inboundAt), convs);
}

async function googleConversations(client: LsaClient, fromDate: string, toDate: string): Promise<Conversation[]> {
  const cred = await db.query.oauthCredentials.findFirst({ where: eq(oauthCredentials.id, client.googleAdsOauthTokenId!) });
  if (!cred) throw new Error("Google Ads OAuth credential row missing");
  const customer = getCustomer(decryptString(cred.refreshTokenEncrypted), client.googleAdsCustomerId!, client.loginCustomerId ?? undefined);
  const tzRows = (await customer.query(`SELECT customer.time_zone FROM customer`)) as Array<{ customer?: { time_zone?: string } }>;
  const tz = tzRows[0]?.customer?.time_zone;
  if (!tz) throw new Error("Google Ads account time zone unreadable");

  // A day either side: Google's dates are in the account's zone.
  const convRows = (await customer.query(`
    SELECT
      local_services_lead_conversation.lead,
      local_services_lead_conversation.conversation_channel,
      local_services_lead_conversation.participant_type,
      local_services_lead_conversation.event_date_time,
      local_services_lead_conversation.phone_call_details.call_duration_millis,
      local_services_lead_conversation.message_details.text
    FROM local_services_lead_conversation
    WHERE local_services_lead_conversation.event_date_time BETWEEN '${addDays(fromDate, -1)} 00:00:00' AND '${addDays(toDate, 1)} 23:59:59'
  `)) as Array<{ local_services_lead_conversation?: Record<string, unknown> }>;

  const leadNames = [...new Set(convRows.map((r) => String(r.local_services_lead_conversation?.lead ?? "")).filter(Boolean))];
  const leads = new Map<string, { lead: GoogleLead; phone: string | null }>();
  for (let i = 0; i < leadNames.length; i += 100) {
    const rows = (await customer.query(`
      SELECT
        local_services_lead.resource_name,
        local_services_lead.id,
        local_services_lead.lead_type,
        local_services_lead.lead_status,
        local_services_lead.lead_charged,
        local_services_lead.lead_feedback_submitted,
        local_services_lead.creation_date_time,
        local_services_lead.contact_details
      FROM local_services_lead
      WHERE local_services_lead.resource_name IN (${leadNames.slice(i, i + 100).map((n) => `'${n}'`).join(",")})
    `)) as Array<{ local_services_lead?: Record<string, unknown> }>;
    for (const r of rows) {
      const l = r.local_services_lead ?? {};
      leads.set(String(l.resource_name ?? ""), {
        lead: {
          id: String(l.id ?? ""),
          type: enumName(enums.LocalServicesLeadType, l.lead_type),
          createdAt: localTime(String(l.creation_date_time ?? "")),
          status: enumName(enums.LocalServicesLeadStatus, l.lead_status),
          charged: l.lead_charged === true,
          feedbackSubmitted: l.lead_feedback_submitted === true,
        },
        phone: digits10((l.contact_details as { phone_number?: unknown } | undefined)?.phone_number),
      });
    }
  }

  const out: Conversation[] = [];
  for (const r of convRows) {
    const c = r.local_services_lead_conversation ?? {};
    const lead = leads.get(String(c.lead ?? ""));
    const at = wallClockToDate(String(c.event_date_time ?? ""), tz)?.getTime();
    if (!lead || at == null) continue;
    const ms = (c.phone_call_details as { call_duration_millis?: unknown } | undefined)?.call_duration_millis;
    out.push({
      lead: lead.lead,
      phone: lead.phone,
      channel: enumName(enums.LocalServicesLeadConversationType, c.conversation_channel),
      consumer: enumName(enums.LocalServicesParticipantType, c.participant_type) === "CONSUMER",
      at,
      lengthSec: ms == null ? null : Math.round(Number(ms) / 1000),
      text: ((c.message_details as { text?: unknown } | undefined)?.text as string | undefined) ?? null,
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
  const badCalls = rawCalls.filter(
    (c) =>
      c.direction === "inbound" &&
      matchesAnyFilter(String(c.source_name ?? "").toLowerCase(), filters) &&
      hasTag(tagNames(c.tags), BAD_LEAD_TAG),
  );
  if (!badCalls.length && !texts.length) return [];

  const linked = !!(client.googleAdsCustomerId && client.googleAdsOauthTokenId);
  const convs = linked ? await googleConversations(client, fromDate, toDate) : [];
  const base = { client: client.name, customerId: client.googleAdsCustomerId };
  const noAccount: Match = { kind: "no_google_account" };

  const rows: BadLeadRow[] = badCalls.map((c) => {
    const at = Date.parse(String(c.start_time ?? ""));
    const phone = digits10(c.customer_phone_number);
    const lengthSec = c.duration == null ? null : Number(c.duration);
    return {
      ...base,
      kind: "Call",
      at: localTime(String(c.start_time ?? "")),
      tracker: String(c.source_name ?? ""),
      customerPhone: phone,
      durationSec: lengthSec,
      tags: tagNames(c.tags),
      callrailId: String(c.id ?? ""),
      match: !linked
        ? noAccount
        : Number.isFinite(at)
          ? matchCall({ at, phone, lengthSec }, convs)
          : { kind: "check", reason: "CallRail time unreadable" },
    };
  });
  for (const t of texts) {
    const inboundAt = t.inboundAt.map((s) => Date.parse(s)).filter((n) => Number.isFinite(n));
    rows.push({
      ...base,
      kind: "Message",
      at: localTime(t.taggedAt),
      tracker: t.trackerName,
      customerPhone: t.customerPhone,
      durationSec: null,
      tags: t.tags,
      callrailId: t.conversationId,
      match: !linked
        ? noAccount
        : inboundAt.length
          ? matchText({ phone: t.customerPhone, sender: t.customerName, inboundAt, inboundText: t.inboundText }, convs)
          : { kind: "check", reason: "no customer message in the tagged thread" },
    });
  }
  return rows;
}

// Every active LSA client at once, as the nightly LSA sync reads them. One
// client's failure is reported, never dropped silently.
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

export function describeMatch(m: Match): string {
  switch (m.kind) {
    case "matched":
      return m.via === "text"
        ? `Matched: Google's exact message text, ${m.gapSec}s apart (Google has no number for this customer)`
        : `Matched: same caller number, ${m.gapSec}s apart${m.lengthDiffSec == null ? "" : `, length agrees (CallRail ${m.lengthDiffSec}s longer)`}`;
    case "no_number":
      return "No caller number in CallRail — no ID given";
    case "not_in_google":
      return NOT_IN_GOOGLE_NOTE;
    case "check":
      return `Check by hand — ${m.reason}; no ID given`;
    case "no_google_account":
      return "No Google Ads account linked to this LSA client";
  }
}

const phone = (d: string | null) => (d ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : null);
const leadOf = (r: BadLeadRow) => (r.match.kind === "matched" ? r.match.lead : null);
const LEAD_TYPE_LABEL: Record<string, string> = { PHONE_CALL: "Call", MESSAGE: "Message", BOOKING: "Booking" };
const yesNo = (b: boolean | undefined) => (b === undefined ? null : b ? "Yes" : "No");

const COLUMN_VALUE: Record<BadLeadColumnKey, (r: BadLeadRow) => CsvCell> = {
  client: (r) => r.client,
  account: (r) => r.customerId,
  lead_id: (r) => leadOf(r)?.id ?? (r.match.kind === "not_in_google" ? NOT_IN_GOOGLE_NOTE : null),
  // When the call or message happened (CallRail's clock, the firm's local
  // time) — also what lets Google look up a row it has no lead ID for.
  when: (r) => r.at,
  type: (r) => {
    const t = leadOf(r)?.type;
    return t ? (LEAD_TYPE_LABEL[t] ?? t) : r.kind;
  },
  caller: (r) => phone(r.customerPhone),
  charged: (r) => yesNo(leadOf(r)?.charged),
  lead_time: (r) => leadOf(r)?.createdAt ?? null,
  status: (r) => leadOf(r)?.status ?? null,
  feedback: (r) => yesNo(leadOf(r)?.feedbackSubmitted),
  tags: (r) => r.tags.join(", "),
  tracker: (r) => r.tracker,
  duration: (r) => r.durationSec,
  callrail_id: (r) => r.callrailId,
  match: (r) => describeMatch(r.match),
};

// Every Bad Lead row by default — the ones Google has no lead for too (they
// carry the caller number and time instead of a lead ID); onlyWithLeadId
// leaves those out. Columns come out in the fixed order above.
export function badLeadsCsv(
  report: BadLeadsReport,
  opts: { columns?: readonly string[]; onlyWithLeadId?: boolean } = {},
): string {
  const wanted = new Set(opts.columns?.length ? opts.columns : DEFAULT_BAD_LEAD_COLUMNS);
  const cols = BAD_LEAD_COLUMNS.filter((c) => wanted.has(c.key));
  const rows = report.rows.filter((r) => !opts.onlyWithLeadId || r.match.kind === "matched");
  return toCsv(
    cols.map((c) => c.label),
    rows.map((r) => cols.map((c) => COLUMN_VALUE[c.key](r))),
  );
}
