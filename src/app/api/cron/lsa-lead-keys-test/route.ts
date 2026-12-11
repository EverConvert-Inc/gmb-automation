import { NextResponse } from "next/server";
import { getBadLeadsReport } from "@/lib/lsa-bad-leads";

export const runtime = "nodejs";
export const maxDuration = 300;

// TEMPORARY, READ-ONLY diagnostic — not in vercel.json, delete once the
// rebuilt bad-leads export is checked live. Same report as /api/lsa/bad-leads,
// as JSON, without caller numbers. ?from=YYYY-MM-DD&to=YYYY-MM-DD
export async function GET(req: Request) {
  if (!process.env.CRON_SECRET || req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const url = new URL(req.url);
  const started = Date.now();
  const report = await getBadLeadsReport(url.searchParams.get("from") ?? "", url.searchParams.get("to") ?? "");
  return NextResponse.json({
    ms: Date.now() - started,
    errors: report.errors,
    rows: report.rows.map((r) => ({ ...r, customerPhone: undefined })),
  });
}
