import { NextResponse } from "next/server";
import { BAD_LEAD_COLUMNS, badLeadsCsv, getBadLeadsReport } from "@/lib/lsa-bad-leads";

export const runtime = "nodejs";
export const maxDuration = 300;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const KEYS = new Set<string>(BAD_LEAD_COLUMNS.map((c) => c.key));

// CSV for Google of every LSA call and message tagged "Bad Lead" in CallRail
// for the range, each with its confirmed Google lead ID. ?columns=a,b (keys of
// BAD_LEAD_COLUMNS; default the Google set). Every Bad Lead row is in the file;
// ?only_with_lead_id=1 leaves out the ones Google has no lead for. Read-only. Button on /lsa (staff only, like every
// internal API — see middleware). A client that couldn't be read is reported
// in headers for the button, never written into the file Google gets.
export async function GET(req: Request) {
  const url = new URL(req.url);
  const from = url.searchParams.get("from") ?? "";
  const to = url.searchParams.get("to") ?? "";
  if (!DATE_RE.test(from) || !DATE_RE.test(to) || from > to) {
    return NextResponse.json({ error: "from and to must be YYYY-MM-DD, from on or before to" }, { status: 400 });
  }
  const columns = (url.searchParams.get("columns") ?? "").split(",").filter((k) => KEYS.has(k));
  const onlyWithLeadId = url.searchParams.get("only_with_lead_id") === "1";
  const report = await getBadLeadsReport(from, to);
  const matched = report.rows.filter((r) => r.match.kind === "matched").length;
  return new Response(badLeadsCsv(report, { columns, onlyWithLeadId }), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="lsa-bad-leads-${from}-to-${to}.csv"`,
      "x-bad-leads": String(report.rows.length),
      "x-bad-leads-matched": String(matched),
      "x-bad-leads-in-file": String(onlyWithLeadId ? matched : report.rows.length),
      "x-bad-leads-failed-clients": encodeURIComponent(report.errors.map((e) => e.client).join(", ")),
      "cache-control": "no-store",
    },
  });
}
