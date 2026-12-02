import { NextResponse } from "next/server";
import { getReconciliationForClient } from "@/lib/queries-google-ads-reconciliation";
import { stringifyError } from "@/lib/leads/sync";
import { isIsoDate } from "@/lib/ads-dashboard-compare";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const runtime = "nodejs";
export const maxDuration = 60;

// Reconciliation rows for one account over [from, to], fetched when an account
// row on /ads/reconciliation is expanded. Behind the normal Supabase gate.
export async function GET(req: Request) {
  const url = new URL(req.url);
  const clientId = url.searchParams.get("clientId") ?? "";
  const from = url.searchParams.get("from") ?? "";
  const to = url.searchParams.get("to") ?? "";
  // Dates reach GAQL, CallRail and SQL, so only real YYYY-MM-DD dates pass.
  if (!UUID.test(clientId) || !isIsoDate(from) || !isIsoDate(to) || from > to) {
    return NextResponse.json(
      { error: "clientId (uuid), from and to (YYYY-MM-DD, from <= to) are required" },
      { status: 400 },
    );
  }
  try {
    const result = await getReconciliationForClient(clientId, from, to);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: 502 });
    return NextResponse.json({
      rows: result.rows,
      summary: result.summary,
      formError: result.formError,
    });
  } catch (err) {
    return NextResponse.json({ error: stringifyError(err) }, { status: 500 });
  }
}
