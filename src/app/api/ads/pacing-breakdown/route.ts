import { NextResponse } from "next/server";
import { getCampaignPacing } from "@/lib/queries-ads-dashboard";
import { stringifyError } from "@/lib/leads/sync";
import { isIsoDate } from "@/lib/ads-dashboard-compare";

export const runtime = "nodejs";
export const maxDuration = 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Live per-campaign pacing for one account, fetched when an account row on
// /ads/pacing is expanded. Behind the normal Supabase middleware gate.
export async function GET(req: Request) {
  const url = new URL(req.url);
  const clientId = url.searchParams.get("clientId") ?? "";
  const monthStart = url.searchParams.get("monthStart") ?? "";
  const through = url.searchParams.get("through") ?? "";
  const runFrom = url.searchParams.get("runFrom") || null;

  if (!UUID.test(clientId) || !isIsoDate(monthStart) || !isIsoDate(through) || (runFrom !== null && !isIsoDate(runFrom))) {
    return NextResponse.json(
      { error: "clientId (uuid), monthStart and through (YYYY-MM-DD) are required; runFrom is optional" },
      { status: 400 },
    );
  }
  if (through < monthStart || (runFrom !== null && runFrom > through)) {
    return NextResponse.json({ error: "dates out of order" }, { status: 400 });
  }

  try {
    const budgets = await getCampaignPacing(clientId, { monthStart, through, runFrom });
    return NextResponse.json({ budgets });
  } catch (err) {
    return NextResponse.json({ error: stringifyError(err) }, { status: 500 });
  }
}
