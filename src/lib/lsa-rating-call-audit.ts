// READ-ONLY audit: for every LSA rating already sent to Google, find the
// exact CallRail call the rater judged it on, and that caller's number.
//
// The rater never stored which call it used, so this cannot be read from the
// database. It CAN be recovered exactly: the rater stored the first 500
// characters of the transcript it read (evidence_excerpt), and that text
// identifies one call. Matching by time instead is what produced wrong
// callers before (two calls in the same minute on different trackers), so
// time is never used to pick a call here.
//
// Nothing here writes to the database or calls ProvideLeadFeedback.
import { and, eq, inArray } from "drizzle-orm";
import { db } from "./db/client";
import {
  lsaClients,
  lsaLeadRatingDryRuns,
  lsaLeadRatingSubmissions,
  oauthCredentials,
} from "./db/schema";
import { decryptString } from "./crypto";
import { getCustomer } from "./google-ads";
import { fetchCallrailCalls } from "./lsa-lead-rating";

// The rater stored ev.text.slice(0, 500) — keep in step with lsa-lead-rating.ts.
export const EXCERPT_LENGTH = 500;

export type AuditCall = {
  id: string;
  startTime: string;
  trackerName: string;
  customerPhone: string | null;
  customerName: string | null;
  durationSec: number | null;
  transcription: string | null;
};

function norm(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

// The call whose transcript begins with the stored excerpt. Whitespace is
// normalised because a jsonb/text round trip can change it. Returns every
// match so a duplicate transcript (rare, e.g. identical robocalls) is visible
// instead of silently picking one.
export function findCallsByExcerpt(excerpt: string, calls: AuditCall[]): AuditCall[] {
  const want = norm(excerpt);
  if (!want) return [];
  return calls.filter((c) => {
    if (!c.transcription) return false;
    return norm(c.transcription.slice(0, EXCERPT_LENGTH)) === want;
  });
}

export function digits10(v: unknown): string | null {
  const d = String(v ?? "").replace(/\D/g, "");
  if (d.length < 10) return null;
  return d.slice(-10);
}

// Shift a YYYY-MM-DD date by whole days without going through local time.
export function shiftIsoDate(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export type AuditRow = {
  client: string;
  leadId: string;
  // Google's own creation time, account-local (Eastern) wall clock.
  leadCreated: string | null;
  leadType: string | null;
  rating: string;
  reason: string | null;
  submittedAt: string;
  evidence: string | null;
  // What Google's lead record itself lists as the contact.
  googleContactName: string | null;
  googleContactPhone: string | null;
  // The call the rater actually read. Empty for message leads.
  callFound: "exact" | "multiple" | "not_found" | "no_call_used";
  callId: string | null;
  callStart: string | null;
  callTracker: string | null;
  callerPhone: string | null;
  callerIdName: string | null;
  callDurationSec: number | null;
  // Whether the call's number equals the number on Google's lead.
  sameNumberAsGoogle: boolean | null;
};

type LeadInfo = {
  created: string | null;
  type: string | null;
  contactName: string | null;
  contactPhone: string | null;
};

async function pullLeadInfo(
  client: typeof lsaClients.$inferSelect,
  leadIds: string[],
  errors: string[],
): Promise<Map<string, LeadInfo>> {
  const out = new Map<string, LeadInfo>();
  if (!client.googleAdsCustomerId || !client.googleAdsOauthTokenId) {
    errors.push(`${client.name}: not linked to Google Ads`);
    return out;
  }
  const cred = await db.query.oauthCredentials.findFirst({
    where: eq(oauthCredentials.id, client.googleAdsOauthTokenId),
  });
  if (!cred) {
    errors.push(`${client.name}: oauth credential missing`);
    return out;
  }
  const customer = getCustomer(
    decryptString(cred.refreshTokenEncrypted),
    client.googleAdsCustomerId,
    client.loginCustomerId ?? undefined,
  );
  const ids = leadIds.filter((id) => /^\d+$/.test(id));
  for (let i = 0; i < ids.length; i += 100) {
    try {
      const rows = (await customer.query(`
        SELECT
          local_services_lead.id,
          local_services_lead.lead_type,
          local_services_lead.creation_date_time,
          local_services_lead.contact_details
        FROM local_services_lead
        WHERE local_services_lead.id IN (${ids.slice(i, i + 100).join(",")})
      `)) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const l = (r.local_services_lead ?? {}) as Record<string, unknown>;
        const cd = (l.contact_details ?? {}) as Record<string, unknown>;
        out.set(String(l.id), {
          created: l.creation_date_time != null ? String(l.creation_date_time) : null,
          type: l.lead_type != null ? String(l.lead_type) : null,
          contactName: cd.consumer_name != null ? String(cd.consumer_name) : null,
          contactPhone: cd.phone_number != null ? String(cd.phone_number) : null,
        });
      }
    } catch (err) {
      errors.push(`${client.name}: google leads: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}

export async function auditRatedCalls(opts: {
  clientFilter?: string | null;
}): Promise<{ rows: AuditRow[]; errors: string[] }> {
  const errors: string[] = [];
  const rows: AuditRow[] = [];

  const subs = await db
    .select({ s: lsaLeadRatingSubmissions, d: lsaLeadRatingDryRuns })
    .from(lsaLeadRatingSubmissions)
    .leftJoin(
      lsaLeadRatingDryRuns,
      and(
        eq(lsaLeadRatingDryRuns.lsaClientId, lsaLeadRatingSubmissions.lsaClientId),
        eq(lsaLeadRatingDryRuns.leadId, lsaLeadRatingSubmissions.leadId),
      ),
    )
    .where(eq(lsaLeadRatingSubmissions.status, "ok"));

  const clientIds = Array.from(new Set(subs.map((r) => r.s.lsaClientId)));
  if (clientIds.length === 0) return { rows, errors };
  const clients = await db.select().from(lsaClients).where(inArray(lsaClients.id, clientIds));
  const filter = opts.clientFilter?.toLowerCase() ?? null;

  for (const client of clients) {
    if (filter && !client.name.toLowerCase().includes(filter)) continue;
    const mine = subs.filter((r) => r.s.lsaClientId === client.id);
    const leadInfo = await pullLeadInfo(client, mine.map((r) => r.s.leadId), errors);

    // CallRail calls across every day a call-evidence lead was created, plus
    // a day either side for calls that straddle midnight. All trackers: the
    // transcript identifies the call, so no tracker filter is needed.
    const callDates = mine
      .filter((r) => r.d?.evidenceSource === "call_transcript")
      .map((r) => leadInfo.get(r.s.leadId)?.created?.slice(0, 10))
      .filter((d): d is string => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort();
    let calls: AuditCall[] = [];
    if (callDates.length > 0 && client.callrailCompanyId) {
      try {
        const fetched = await fetchCallrailCalls(
          client.callrailCompanyId,
          shiftIsoDate(callDates[0], -1),
          shiftIsoDate(callDates[callDates.length - 1], 1),
        );
        // fetchCallrailCalls stops at 40 pages of 250 without saying so.
        if (fetched.length >= 10_000) {
          errors.push(`${client.name}: callrail page cap reached, some calls may be missing`);
        }
        calls = fetched.map((c) => ({
          id: String(c.id ?? ""),
          startTime: String(c.start_time ?? ""),
          trackerName: String(c.source_name ?? ""),
          customerPhone: c.customer_phone_number != null ? String(c.customer_phone_number) : null,
          customerName: c.customer_name != null ? String(c.customer_name) : null,
          durationSec: typeof c.duration === "number" ? c.duration : null,
          transcription: (c.transcription as string | null) ?? null,
        }));
      } catch (err) {
        errors.push(`${client.name}: callrail: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (callDates.length > 0) {
      errors.push(`${client.name}: no CallRail company linked`);
    }

    for (const { s, d } of mine) {
      const info = leadInfo.get(s.leadId);
      const usedCall = d?.evidenceSource === "call_transcript" && !!d.evidenceExcerpt;
      const matches = usedCall ? findCallsByExcerpt(d!.evidenceExcerpt!, calls) : [];
      const call = matches.length === 1 ? matches[0] : null;
      const googlePhone = digits10(info?.contactPhone);
      const callPhone = digits10(call?.customerPhone);
      rows.push({
        client: client.name,
        leadId: s.leadId,
        leadCreated: info?.created ?? null,
        leadType: info?.type ?? null,
        rating: s.surveyAnswer,
        reason: s.dissatisfiedReason,
        submittedAt: s.submittedAt.toISOString(),
        evidence: d?.evidenceSource ?? null,
        googleContactName: info?.contactName ?? null,
        googleContactPhone: info?.contactPhone ?? null,
        callFound: !usedCall
          ? "no_call_used"
          : matches.length === 1
            ? "exact"
            : matches.length > 1
              ? "multiple"
              : "not_found",
        callId: call?.id ?? null,
        callStart: call?.startTime ?? null,
        callTracker: call?.trackerName ?? null,
        callerPhone: call?.customerPhone ?? null,
        callerIdName: call?.customerName ?? null,
        callDurationSec: call?.durationSec ?? null,
        sameNumberAsGoogle: googlePhone && callPhone ? googlePhone === callPhone : null,
      });
    }
  }

  rows.sort((a, b) => a.client.localeCompare(b.client) || b.submittedAt.localeCompare(a.submittedAt));
  return { rows, errors };
}

const CSV_COLUMNS: Array<keyof AuditRow> = [
  "client",
  "leadId",
  "leadCreated",
  "leadType",
  "rating",
  "reason",
  "submittedAt",
  "evidence",
  "googleContactName",
  "googleContactPhone",
  "callFound",
  "callStart",
  "callTracker",
  "callerPhone",
  "callerIdName",
  "callDurationSec",
  "sameNumberAsGoogle",
  "callId",
];

export function toCsv(rows: AuditRow[]): string {
  const cell = (v: unknown) => {
    if (v === null || v === undefined) return "";
    const s = String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [
    CSV_COLUMNS.join(","),
    ...rows.map((r) => CSV_COLUMNS.map((k) => cell(r[k])).join(",")),
  ].join("\n");
}
