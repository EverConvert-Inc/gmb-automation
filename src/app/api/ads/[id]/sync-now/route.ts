import { NextResponse } from "next/server";
import { z } from "zod";
import { isIsoDate } from "@/lib/ads-dashboard-compare";
import { getAdsDashboardClient } from "@/lib/queries-ads-dashboard";
import { syncSearchTermsForClient } from "@/lib/ppc-search-terms-sync";
import { yesterdayIsoEastern } from "@/lib/date-utils";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const runtime = "nodejs";
export const maxDuration = 300;

const IsoDate = z.string().refine(isIsoDate, "dates must be real YYYY-MM-DD dates");
const Body = z.object({
  ranges: z.array(z.object({ from: IsoDate, to: IsoDate })).min(1).max(2),
});

// Operator-triggered resync for one client from the Ads Dashboard: re-runs
// the same keyword/search-term sync the cron uses, for the window on
// screen and (second range) its comparison window — the daily cron only
// ever covers the trailing 30 days, so a MoM/YoY comparison window has no
// stored data until it is pulled once. Auth rides on the normal Supabase
// middleware gate.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: "invalid client id" }, { status: 400 });
  let parsed;
  try {
    parsed = Body.parse(await req.json());
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "invalid body" },
      { status: 400 },
    );
  }
  // Never past yesterday (Eastern): the sync stamps every date it covers as
  // fully synced, so syncing today would store a partial day as complete.
  // A range that is all today or later has nothing to sync yet.
  const yesterday = yesterdayIsoEastern();
  const ranges = parsed.ranges
    .map((r) => ({ from: r.from, to: r.to > yesterday ? yesterday : r.to }))
    .filter((r) => r.from <= r.to);
  if (ranges.length === 0) {
    return NextResponse.json({ error: "Nothing to sync yet — today's data is pulled tomorrow morning." }, { status: 400 });
  }
  if (!(await getAdsDashboardClient(id))) {
    return NextResponse.json({ error: "client not found" }, { status: 404 });
  }

  const results: Array<{ from: string; to: string; keywordRows: number; searchTermRows: number; campaignRows: number }> = [];
  try {
    // One range at a time: both write the same tables for the same client.
    for (const r of ranges) {
      const res = await syncSearchTermsForClient(id, {
        fromDate: r.from,
        toDate: r.to,
        triggeredBy: "manual",
      });
      results.push({
        from: r.from,
        to: r.to,
        keywordRows: res.keywordRows,
        searchTermRows: res.searchTermRows,
        campaignRows: res.campaignRows,
      });
    }
  } catch (err) {
    const message =
      err instanceof Error
        ? err.message
        : ((err as { errors?: Array<{ message?: string }> } | null)?.errors?.[0]?.message ??
          "sync failed");
    return NextResponse.json({ error: message, results }, { status: 502 });
  }
  return NextResponse.json({ results });
}
