import { NextResponse } from "next/server";
import { badLeadsCsv, getBadLeadsReport } from "@/lib/lsa-bad-leads";

export const runtime = "nodejs";
export const maxDuration = 300;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// CSV of every LSA call and text conversation tagged "Bad Lead" in CallRail
// for the range, each with its Google LSA lead ID — the list Google asks for
// to review bad leads. Read-only. Button on /lsa (staff only, like every
// internal API — see middleware).
export async function GET(req: Request) {
  const url = new URL(req.url);
  const from = url.searchParams.get("from") ?? "";
  const to = url.searchParams.get("to") ?? "";
  if (!DATE_RE.test(from) || !DATE_RE.test(to) || from > to) {
    return NextResponse.json({ error: "from and to must be YYYY-MM-DD, from on or before to" }, { status: 400 });
  }
  const report = await getBadLeadsReport(from, to);
  return new Response(badLeadsCsv(report), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="lsa-bad-leads-${from}-to-${to}.csv"`,
      "x-bad-leads": String(report.rows.length),
      "x-bad-leads-matched": String(report.rows.filter((r) => r.match.kind === "matched").length),
      "x-bad-leads-failed-clients": String(report.errors.length),
      "cache-control": "no-store",
    },
  });
}
