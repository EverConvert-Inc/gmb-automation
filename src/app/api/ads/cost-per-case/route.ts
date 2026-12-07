import { NextResponse } from "next/server";
import { getCostPerCase } from "@/lib/queries-ads-cost-per-case";
import { isIsoDate } from "@/lib/ads-dashboard-compare";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";
export const maxDuration = 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Cost per case by campaign for one account (stored spend + live CallRail
// calls). Read-only. Behind the Supabase gate.
export async function GET(req: Request) {
  const url = new URL(req.url);
  const clientId = url.searchParams.get("clientId") ?? "";
  const from = url.searchParams.get("from") ?? "";
  const to = url.searchParams.get("to") ?? "";
  if (!UUID.test(clientId) || !isIsoDate(from) || !isIsoDate(to) || from > to) {
    return NextResponse.json({ error: "clientId (uuid), from and to (YYYY-MM-DD) are required" }, { status: 400 });
  }
  try {
    const r = await getCostPerCase(clientId, from, to);
    if (!r) return NextResponse.json({ error: "Unknown account" }, { status: 404 });
    return r.ok ? NextResponse.json(r.result) : NextResponse.json({ error: r.error }, { status: 502 });
  } catch (err) {
    return NextResponse.json({ error: stringifyError(err) }, { status: 500 });
  }
}
