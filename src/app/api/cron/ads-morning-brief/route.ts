import { NextResponse } from "next/server";
import { yesterdayIsoEastern } from "@/lib/date-utils";
import { getMorningBrief } from "@/lib/queries-ads-morning-brief";
import { briefToSlack } from "@/lib/ads-morning-brief-slack";
import { stringifyError } from "@/lib/leads/sync";

export const runtime = "nodejs";
export const maxDuration = 120;

const DEFAULT_APP_URL = "https://gmb-automation.vercel.app";

function checkCronAuth(req: Request): boolean {
  const expected = process.env.CRON_SECRET;
  if (!expected) return false;
  return req.headers.get("authorization") === `Bearer ${expected}`;
}

// Posts the Google Ads morning brief (/ads/brief) to Slack. Read-only toward
// Google Ads: it reads stored data and sends a message.
//
// Scheduled at 13:00 UTC in vercel.json: 8:00am Eastern under EST, 9:00am
// under EDT (Vercel cron has no time zone support — rebalance at the DST
// change, see CLAUDE.md). It runs after every morning sync it reads (PPC
// Google Ads, CallRail, search terms, account health; the last at 11:55 UTC).
//
// Goes to ADS_BRIEF_SLACK_WEBHOOK_URL — its own channel, not the review
// alerts' SLACK_WEBHOOK_URL. Unset = nothing is sent (the page still works).
export async function GET(req: Request) {
  if (!checkCronAuth(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const webhook = process.env.ADS_BRIEF_SLACK_WEBHOOK_URL;
  if (!webhook) return NextResponse.json({ sent: false, reason: "ADS_BRIEF_SLACK_WEBHOOK_URL not set" });
  try {
    const brief = await getMorningBrief(yesterdayIsoEastern());
    const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim() || DEFAULT_APP_URL;
    const res = await fetch(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(briefToSlack(brief, appUrl)),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return NextResponse.json({ sent: false, error: `Slack ${res.status}: ${body.slice(0, 300)}` }, { status: 502 });
    }
    return NextResponse.json({ sent: true, through: brief.through, accounts: brief.accounts.length });
  } catch (err) {
    return NextResponse.json({ sent: false, error: stringifyError(err) }, { status: 500 });
  }
}
