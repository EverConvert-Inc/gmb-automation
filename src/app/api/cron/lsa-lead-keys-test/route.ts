import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { lsaClients } from "@/lib/db/schema";
import { matchesAnyFilter } from "@/lib/callrail";
import { getBadLeadsReport } from "@/lib/lsa-bad-leads";

export const runtime = "nodejs";
export const maxDuration = 300;

// TEMPORARY, READ-ONLY diagnostic — not in vercel.json, delete once checked.
// Every call tagged "Bad Lead" across the whole CallRail account in the range,
// compared to the export: which are left out, and why. ?from=&to=
const BASE = process.env.CALLRAIL_API_BASE ?? "https://api.callrail.com";
async function cr(path: string, params: Record<string, string> = {}) {
  const u = new URL(`${BASE}${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const res = await fetch(u.toString(), { headers: { Authorization: `Token token="${process.env.CALLRAIL_API_KEY}"` } });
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
  let account = process.env.CALLRAIL_ACCOUNT_ID;
  if (!account) account = ((await cr("/v3/a.json")) as { accounts?: Array<{ id: string }> }).accounts?.[0]?.id;

  const all: Array<Record<string, unknown>> = [];
  for (let page = 1; page <= 200; page += 1) {
    const body = (await cr(`/v3/a/${account}/calls.json`, {
      start_date: from, end_date: to, per_page: "250", page: String(page),
      fields: "tags,source_name,direction,company_id,company_name,start_time",
    })) as { calls?: Array<Record<string, unknown>>; total_pages?: number };
    all.push(...(body.calls ?? []));
    if (!body.total_pages || page >= body.total_pages) break;
  }
  const tagNames = (t: unknown) => (Array.isArray(t) ? t.map((x) => (typeof x === "string" ? x : String((x as { name?: unknown }).name ?? ""))) : []);
  const bad = all.filter((c) => tagNames(c.tags).some((t) => t.trim().toLowerCase() === "bad lead"));

  const report = await getBadLeadsReport(from, to);
  const inFile = new Set(report.rows.filter((r) => r.kind === "Call").map((r) => r.callrailId));
  const lsa = await db.query.lsaClients.findMany();

  const missing = bad
    .filter((c) => !inFile.has(String(c.id)))
    .map((c) => {
      const tracker = String(c.source_name ?? "");
      const clientsOnCompany = lsa.filter((l) => l.callrailCompanyId === c.company_id);
      const why =
        c.direction !== "inbound"
          ? `direction ${String(c.direction)}`
          : !clientsOnCompany.length
            ? "CallRail company not linked to any LSA client"
            : !clientsOnCompany.some((l) => l.isActive)
              ? `LSA client inactive: ${clientsOnCompany.map((l) => l.name).join(", ")}`
              : !clientsOnCompany.some((l) => l.isActive && matchesAnyFilter(tracker.toLowerCase(), l.signedCaseNameFilters.map((f) => f.trim().toLowerCase()).filter(Boolean)))
                ? `tracker not in the client's LSA filter (${clientsOnCompany.filter((l) => l.isActive).map((l) => `${l.name}: ${l.signedCaseNameFilters.join("/")}`).join("; ")})`
                : "unknown";
      return { company: c.company_name, tracker, at: c.start_time, direction: c.direction, tags: tagNames(c.tags), why };
    });
  return NextResponse.json({ accountCalls: all.length, badLeadCalls: bad.length, callsInFile: inFile.size, missing });
}
