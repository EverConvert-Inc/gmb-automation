import { NextResponse } from "next/server";
import { badLeadsCsv, getBadLeadsReport } from "@/lib/lsa-bad-leads";

export const runtime = "nodejs";
export const maxDuration = 300;

// TEMPORARY, READ-ONLY diagnostic — not in vercel.json, delete once checked.
// The exact default CSV the /lsa button downloads. ?from=&to=
export async function GET(req: Request) {
  if (!process.env.CRON_SECRET || req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const url = new URL(req.url);
  const report = await getBadLeadsReport(url.searchParams.get("from") ?? "", url.searchParams.get("to") ?? "");
  return NextResponse.json({ errors: report.errors, csv: badLeadsCsv(report) });
}
