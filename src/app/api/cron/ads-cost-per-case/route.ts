import { NextResponse } from "next/server";
import { daysAgoIsoEastern, yesterdayIsoEastern } from "@/lib/date-utils";
import { CPC_RULES } from "@/lib/ads-cost-per-case";
import { getCostPerCaseReport } from "@/lib/queries-ads-cost-per-case";
import { costPerCaseToSlack } from "@/lib/ads-cost-per-case-slack";
import { adsSlackConfigured, postAdsSlack } from "@/lib/ads-slack";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";
export const maxDuration = 300;

const DEFAULT_APP_URL = "https://gmb-automation.vercel.app";

function checkCronAuth(req: Request): boolean {
  const expected = process.env.CRON_SECRET;
  if (!expected) return false;
  return req.headers.get("authorization") === `Bearer ${expected}`;
}

// Weekly cost-per-case alert: campaigns spending well past their account's
// cost per case (last 90 days), posted to the ads Slack channel as its own
// message. Read-only: stored spend, live CallRail reads, one message.
//
// Weekly: 90 days of cases barely move day to day. Mondays 13:10 UTC in
// vercel.json, after the brief and the tracking check (8:10am Eastern under
// EST, 9:10am under EDT — rebalance at the DST change, see CLAUDE.md).
// ?dry=1 returns the message without sending it.
export async function GET(req: Request) {
  if (!checkCronAuth(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const dry = new URL(req.url).searchParams.get("dry") === "1";
  if (!adsSlackConfigured() && !dry) return NextResponse.json({ sent: false, reason: "Slack not set up for ads" });
  try {
    const to = yesterdayIsoEastern();
    const from = daysAgoIsoEastern(CPC_RULES.windowDays);
    const report = await getCostPerCaseReport(from, to);
    const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim() || DEFAULT_APP_URL;
    const message = costPerCaseToSlack(report, from, to, appUrl);
    if (dry) return NextResponse.json({ sent: false, dry: true, flagged: message.flagged, message, report });
    const r = await postAdsSlack({ text: message.text, blocks: message.blocks });
    if (!r.sent) return NextResponse.json({ sent: false, error: r.reason }, { status: r.status });
    return NextResponse.json({ sent: true, via: r.via, from, to, accounts: report.length, flagged: message.flagged });
  } catch (err) {
    return NextResponse.json({ sent: false, error: stringifyError(err) }, { status: 500 });
  }
}
