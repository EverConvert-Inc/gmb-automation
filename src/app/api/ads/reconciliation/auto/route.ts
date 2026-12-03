import { NextResponse } from "next/server";
import { getAutoReconGoogleSide } from "@/lib/queries-google-ads-reconciliation";
import { isIsoDate } from "@/lib/ads-dashboard-compare";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";
export const maxDuration = 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Google's side of the automatic reconciliation for one account (live):
// counted conversions sorted into calls / forms / signed / taps, plus
// CallRail's company-wide form count. Read-only. Behind the Supabase gate.
export async function GET(req: Request) {
  const url = new URL(req.url);
  const clientId = url.searchParams.get("clientId") ?? "";
  const from = url.searchParams.get("from") ?? "";
  const to = url.searchParams.get("to") ?? "";
  if (!UUID.test(clientId) || !isIsoDate(from) || !isIsoDate(to) || from > to) {
    return NextResponse.json({ error: "clientId (uuid), from and to (YYYY-MM-DD) are required" }, { status: 400 });
  }
  try {
    const r = await getAutoReconGoogleSide(clientId, from, to);
    return r.ok ? NextResponse.json(r) : NextResponse.json({ error: r.error }, { status: 502 });
  } catch (err) {
    return NextResponse.json({ error: stringifyError(err) }, { status: 500 });
  }
}
