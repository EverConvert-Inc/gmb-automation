import { NextResponse } from "next/server";
import { getBadLeadsReport } from "@/lib/lsa-bad-leads";

export const runtime = "nodejs";
export const maxDuration = 300;

// TEMPORARY, READ-ONLY diagnostic — not in vercel.json, delete once the
// /lsa "Bad leads for Google" export is checked against live data. Same
// report as /api/lsa/bad-leads, as JSON, without caller numbers.
// ?from=YYYY-MM-DD&to=YYYY-MM-DD
export async function GET(req: Request) {
  if (!process.env.CRON_SECRET || req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const url = new URL(req.url);
  const from = url.searchParams.get("from") ?? "";
  const to = url.searchParams.get("to") ?? "";
  const started = Date.now();
  const report = await getBadLeadsReport(from, to);
  return NextResponse.json({
    from,
    to,
    ms: Date.now() - started,
    errors: report.errors,
    rows: report.rows.map(({ customerPhone: _omit, ...r }) => r),
  });
}
