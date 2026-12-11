import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { lsaClients, oauthCredentials } from "@/lib/db/schema";
import { decryptString } from "@/lib/crypto";
import { getCustomer } from "@/lib/google-ads";
import { badLeadsCsv, getBadLeadsReport } from "@/lib/lsa-bad-leads";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";
export const maxDuration = 300;

// TEMPORARY, READ-ONLY diagnostic — not in vercel.json, delete once checked.
// Builds the exact CSV the /lsa button downloads, then checks every lead ID in
// it independently: the lead re-read from Google BY ID and the CallRail call /
// conversation re-read BY ID must carry the same caller number.
// ?from=YYYY-MM-DD&to=YYYY-MM-DD
const BASE = process.env.CALLRAIL_API_BASE ?? "https://api.callrail.com";
const d10 = (v: unknown) => {
  const d = String(v ?? "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : null;
};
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
  // Two active clients can share a name — try each with that name.
  const byName = new Map<string, typeof clients>();
  for (const c of clients) byName.set(c.name, [...(byName.get(c.name) ?? []), c]);
  const matched = report.rows.filter((r) => r.match.kind === "matched");
  const checks: Array<{ client: string; callrailId: string; leadId: string; same: boolean | null; note?: string }> = [];

  const groups = new Map<string, typeof matched>();
  for (const r of matched) groups.set(r.client, [...(groups.get(r.client) ?? []), r]);
  await Promise.all(
    [...groups].map(async ([name, rows]) => {
      try {
        const googlePhone = new Map<string, string | null>();
        const ids = [...new Set(rows.map((r) => (r.match.kind === "matched" ? r.match.lead.id : "")))].filter(Boolean);
        for (const c of byName.get(name) ?? []) {
          if (!c.googleAdsCustomerId || !c.googleAdsOauthTokenId) continue;
          const cred = await db.query.oauthCredentials.findFirst({ where: eq(oauthCredentials.id, c.googleAdsOauthTokenId) });
          const customer = getCustomer(decryptString(cred!.refreshTokenEncrypted), c.googleAdsCustomerId, c.loginCustomerId ?? undefined);
          const leadRows = (await customer.query(`
            SELECT local_services_lead.id, local_services_lead.contact_details
            FROM local_services_lead WHERE local_services_lead.id IN (${ids.join(",")})
          `)) as Array<{ local_services_lead?: { id?: unknown; contact_details?: { phone_number?: unknown } } }>;
          for (const l of leadRows) googlePhone.set(String(l.local_services_lead?.id), d10(l.local_services_lead?.contact_details?.phone_number));
        }
        for (const r of rows) {
          const leadId = r.match.kind === "matched" ? r.match.lead.id : "";
          try {
            const body = (await cr(
              r.kind === "Call" ? `/v3/a/${account}/calls/${r.callrailId}.json` : `/v3/a/${account}/text-messages/${r.callrailId}.json`,
            )) as { customer_phone_number?: unknown };
            const a = googlePhone.get(leadId) ?? null;
            const b = d10(body.customer_phone_number);
            checks.push({
              client: name,
              callrailId: r.callrailId,
              leadId,
              same: a !== null && b !== null ? a === b : null,
              note: a === null ? "lead not returned by id" : b === null ? "no CallRail number" : undefined,
            });
          } catch (e) {
            checks.push({ client: name, callrailId: r.callrailId, leadId, same: null, note: stringifyError(e).slice(0, 200) });
          }
        }
      } catch (e) {
        for (const r of rows) checks.push({ client: name, callrailId: r.callrailId, leadId: "", same: null, note: stringifyError(e).slice(0, 200) });
      }
    }),
  );

  return NextResponse.json({
    rows: report.rows.length,
    withLeadId: matched.length,
    errors: report.errors,
    verify: {
      checked: checks.length,
      sameNumber: checks.filter((c) => c.same === true).length,
      differentNumber: checks.filter((c) => c.same === false),
      couldNotCheck: checks.filter((c) => c.same === null),
    },
    csv,
  });
}
