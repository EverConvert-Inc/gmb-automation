import { NextResponse } from "next/server";
import { daysAgoIso, syncAllLsaClients, yesterdayIso } from "@/lib/lsa-sync";
import { firstOfMonthIsoEastern } from "@/lib/date-utils";

export const runtime = "nodejs";
export const maxDuration = 300;

function checkCronAuth(req: Request): boolean {
  const expected = process.env.CRON_SECRET;
  if (!expected) return false;
  const header = req.headers.get("authorization");
  return header === `Bearer ${expected}`;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MIN_REPULL_DAYS = 7;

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

  // Month to date (and at least the last 7 days, so the first days of a
  // month still catch late changes to the previous month's end), not only
  // yesterday: Google revises LSA cost after the day (seen live 10 and 17
  // days later — one client's day went $426.50 → $1,347.96 with the same
  // single charged lead), and intake tags Signed days after the call. This
  // keeps what /lsa and the LSA email show by default fresh from Google.
  // Every write here is an upsert, so re-pulling is safe.
  const monthStart = firstOfMonthIsoEastern();
  const lastWeek = daysAgoIso(MIN_REPULL_DAYS);
  const from = monthStart < lastWeek ? monthStart : lastWeek;
  const to = yesterdayIso();
  const result = await syncAllLsaClients({
    fromDate: from,
    toDate: to,
    triggeredBy: "scheduled",
  });
  return NextResponse.json({ from, to, ...result });
}
