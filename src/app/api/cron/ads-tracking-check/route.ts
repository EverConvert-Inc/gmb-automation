import { NextResponse } from "next/server";
import { daysAgoIsoEastern, yesterdayIsoEastern } from "@/lib/date-utils";
import { getReconciliationReport } from "@/lib/queries-google-ads-reconciliation";
import { reconToSlack } from "@/lib/ads-reconciliation-slack";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";
export const maxDuration = 300;

const DEFAULT_APP_URL = "https://gmb-automation.vercel.app";

function checkCronAuth(req: Request): boolean {
  const expected = process.env.CRON_SECRET;
  if (!expected) return false;
  return req.headers.get("authorization") === `Bearer ${expected}`;
}

// Weekly tracking check: the /ads/reconciliation findings (signed cases and
// real calls not reaching Google, bidding on taps, double counting) posted to
// Slack. Read-only toward Google Ads: live reads and one message.
//
// Weekly, not daily: it judges the last 30 days, which barely moves day to
// day — a daily post would repeat itself. Scheduled Mondays at 13:05 UTC in
// vercel.json, just after the morning brief (8:05am Eastern under EST, 9:05am
// under EDT — rebalance at the DST change, see CLAUDE.md).
//
// Same channel as the morning brief (ADS_BRIEF_SLACK_WEBHOOK_URL). Unset =
// nothing is sent. ?dry=1 returns the message without sending it.
export async function GET(req: Request) {
  if (!checkCronAuth(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const dry = new URL(req.url).searchParams.get("dry") === "1";
  const webhook = process.env.ADS_BRIEF_SLACK_WEBHOOK_URL;
  if (!webhook && !dry) return NextResponse.json({ sent: false, reason: "ADS_BRIEF_SLACK_WEBHOOK_URL not set" });
  try {
    const to = yesterdayIsoEastern();
    const from = daysAgoIsoEastern(30);
    const report = await getReconciliationReport(from, to);
    const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim() || DEFAULT_APP_URL;
    const message = reconToSlack(report, from, to, appUrl);
    if (dry || !webhook) return NextResponse.json({ sent: false, dry: true, flagged: message.flagged, message });
    const res = await fetch(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: message.text, blocks: message.blocks }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return NextResponse.json({ sent: false, error: `Slack ${res.status}: ${body.slice(0, 300)}` }, { status: 502 });
    }
    return NextResponse.json({ sent: true, from, to, accounts: report.length, flagged: message.flagged });
  } catch (err) {
    return NextResponse.json({ sent: false, error: stringifyError(err) }, { status: 500 });
  }
}
