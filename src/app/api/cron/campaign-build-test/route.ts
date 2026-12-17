import { NextResponse } from "next/server";
import { and, eq, ilike, isNotNull } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { ppcClients } from "@/lib/db/schema";
import { checkBuild } from "@/lib/google-ads-build";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";
export const maxDuration = 300;

// TEMPORARY DIAGNOSTIC — delete once the campaign builder's Google dry run
// has been seen passing on a live account. CRON_SECRET-gated, not in
// vercel.json. READ-ONLY toward Google Ads: it runs the builder's "check"
// (GAQL reads + a validateOnly mutate, which Google validates and never
// applies). It cannot create anything — there is no create path here.
//
// POST /api/cron/campaign-build-test?client=<name contains> with the Editor
// file as the raw request body.
function authorized(req: Request): boolean {
  const expected = process.env.CRON_SECRET;
  return !!expected && req.headers.get("authorization") === `Bearer ${expected}`;
}

export async function GET(req: Request) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  return NextResponse.json({ error: "POST the Editor file as the request body, with ?client=" }, { status: 405 });
}

export async function POST(req: Request) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const name = new URL(req.url).searchParams.get("client")?.trim();
  if (!name) return NextResponse.json({ error: "?client= required" }, { status: 400 });
  const matches = await db
    .select({ id: ppcClients.id, name: ppcClients.name, customerId: ppcClients.googleAdsCustomerId })
    .from(ppcClients)
    .where(and(ilike(ppcClients.name, `%${name}%`), isNotNull(ppcClients.googleAdsCustomerId), eq(ppcClients.isActive, true)));
  if (matches.length !== 1) return NextResponse.json({ error: "client must match exactly one linked, active PPC client", matches });
  try {
    const mode = new URL(req.url).searchParams.get("mode") === "clean" ? "clean" : "all";
    const check = await checkBuild(matches[0].id, await req.text(), mode);
    return NextResponse.json({
      client: matches[0],
      account: check.account,
      counts: check.counts,
      operationCount: check.operationCount,
      issues: check.plan.issues,
      locations: check.locations,
      languages: check.languages,
      google: check.google,
      goals: check.goals,
      policy: check.policy.map((g) => ({ policy: g.policy, count: g.items.length, items: g.items })),
      notes: check.notes,
      exemptions: check.exemptions.length,
      ready: check.ready,
      mode: check.mode,
    });
  } catch (err) {
    return NextResponse.json({ error: stringifyError(err) }, { status: 502 });
  }
}
