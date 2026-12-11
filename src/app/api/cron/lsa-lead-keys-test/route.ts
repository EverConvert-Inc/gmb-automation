import { NextResponse } from "next/server";
import { describeMatch, getBadLeadsReport } from "@/lib/lsa-bad-leads";

export const runtime = "nodejs";
export const maxDuration = 300;

// TEMPORARY, READ-ONLY diagnostic — not in vercel.json, delete once checked.
// The bad-leads report's outcome per row, without caller numbers. ?from=&to=
export async function GET(req: Request) {
  if (!process.env.CRON_SECRET || req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const url = new URL(req.url);
  const report = await getBadLeadsReport(url.searchParams.get("from") ?? "", url.searchParams.get("to") ?? "");
  return NextResponse.json({
    errors: report.errors,
    rows: report.rows.map((r) => ({
      client: r.client,
      kind: r.kind,
      at: r.at,
      callrailId: r.callrailId,
      leadId: r.match.kind === "matched" ? r.match.lead.id : null,
      via: r.match.kind === "matched" ? r.match.via : r.match.kind,
      note: describeMatch(r.match),
    })),
  });
}
