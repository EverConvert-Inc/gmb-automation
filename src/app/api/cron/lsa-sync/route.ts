import { NextResponse } from "next/server";
import { daysAgoIso, syncAllLsaClients, yesterdayIso } from "@/lib/lsa-sync";

export const runtime = "nodejs";
export const maxDuration = 300;

function checkCronAuth(req: Request): boolean {
  const expected = process.env.CRON_SECRET;
  if (!expected) return false;
  const header = req.headers.get("authorization");
  return header === `Bearer ${expected}`;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SCHEDULED_REPULL_DAYS = 7;

export async function GET(req: Request) {
  if (!checkCronAuth(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // Backfill mode: explicit ?from=&to= range, built in from day one this
  // time (see ppc-callrail-sync, which needed this bolted on after an
  // outage). Vercel's cron invocation never sets these params, so the
  // scheduled path below is unchanged.
  const url = new URL(req.url);
  const fromParam = url.searchParams.get("from");
  const toParam = url.searchParams.get("to");

  if (fromParam || toParam) {
    if (!fromParam || !toParam || !DATE_RE.test(fromParam) || !DATE_RE.test(toParam)) {
      return NextResponse.json(
        { error: "backfill requires both ?from=YYYY-MM-DD and ?to=YYYY-MM-DD" },
        { status: 400 },
      );
    }
    const result = await syncAllLsaClients({
      fromDate: fromParam,
      toDate: toParam,
      triggeredBy: "manual-backfill",
    });
    return NextResponse.json({ from: fromParam, to: toParam, ...result });
  }

  // The last 7 days, not only yesterday: Google keeps revising LSA cost
  // after the day (checked live: one client's day went $426.50 → $1,347.96
  // later with the same single charged lead), and intake tags Signed days
  // after the call. Every write here is an upsert, so re-pulling is safe.
  const from = daysAgoIso(SCHEDULED_REPULL_DAYS);
  const to = yesterdayIso();
  const result = await syncAllLsaClients({
    fromDate: from,
    toDate: to,
    triggeredBy: "scheduled",
  });
  return NextResponse.json({ from, to, ...result });
}
