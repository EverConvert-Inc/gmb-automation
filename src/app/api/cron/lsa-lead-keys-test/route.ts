import { NextResponse } from "next/server";
import { getBadLeadsReport } from "@/lib/lsa-bad-leads";

export const runtime = "nodejs";
export const maxDuration = 300;

// TEMPORARY, READ-ONLY diagnostic — not in vercel.json, delete once checked.
// The export's rows vs every call tagged "Bad Lead" across the CallRail
// account: repeated rows, calls missing, rows CallRail doesn't have. ?from=&to=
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
      start_date: from, end_date: to, per_page: "250", page: String(page), fields: "tags,source_name,company_name",
    })) as { calls?: Array<Record<string, unknown>>; total_pages?: number };
    all.push(...(body.calls ?? []));
    if (!body.total_pages || page >= body.total_pages) break;
  }
  const isBad = (t: unknown) =>
    Array.isArray(t) && t.some((x) => (typeof x === "string" ? x : String((x as { name?: unknown }).name ?? "")).trim().toLowerCase() === "bad lead");
  const badCalls = new Map(all.filter((c) => isBad(c.tags)).map((c) => [String(c.id), c]));

  const report = await getBadLeadsReport(from, to);
  const seen = new Map<string, string[]>();
  for (const r of report.rows) seen.set(r.callrailId, [...(seen.get(r.callrailId) ?? []), r.client]);
  const repeated = [...seen].filter(([, clients]) => clients.length > 1).map(([id, clients]) => {
    const r = report.rows.find((x) => x.callrailId === id)!;
    return { callrailId: id, kind: r.kind, at: r.at, tracker: r.tracker, clients };
  });
  const fileCalls = report.rows.filter((r) => r.kind === "Call");
  return NextResponse.json({
    fileRows: report.rows.length,
    fileCalls: fileCalls.length,
    fileMessages: report.rows.length - fileCalls.length,
    distinctCallRailItems: seen.size,
    callRailBadLeadCallsNow: badCalls.size,
    repeated,
    callsMissingFromFile: [...badCalls.values()].filter((c) => !seen.has(String(c.id))).map((c) => ({ id: c.id, company: c.company_name, tracker: c.source_name, at: c.start_time })),
    fileCallsNotTaggedInCallRail: fileCalls.filter((r) => !badCalls.has(r.callrailId)).map((r) => ({ id: r.callrailId, client: r.client, at: r.at })),
    messages: report.rows.filter((r) => r.kind === "Message").map((r) => ({ id: r.callrailId, client: r.client, at: r.at, tracker: r.tracker, tags: r.tags })),
    errors: report.errors,
  });
}
