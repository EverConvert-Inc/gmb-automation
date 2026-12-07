import { NextResponse } from "next/server";
import { previewSignedAlerts, runSignedAlerts } from "@/lib/ads-signed-alerts-job";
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

// Signed-case alert: every hour, one Slack message per new signed case that
// came from ads — account, campaign, what the case cost (see
// ads-signed-alerts.ts / ads-signed-alerts-job.ts). Hourly at :07 in
// vercel.json. ?dry=1 reads and returns what would be posted, writing and
// sending nothing. ?preview=1 returns the alert each account's most recent
// ads case would have produced (read-only, nothing posted).
export async function GET(req: Request) {
  if (!checkCronAuth(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const params = new URL(req.url).searchParams;
  const dry = params.get("dry") === "1";
  if (params.get("preview") === "1") {
    try {
      const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim() || DEFAULT_APP_URL;
      return NextResponse.json({ ok: true, preview: await previewSignedAlerts(appUrl) });
    } catch (err) {
      return NextResponse.json({ ok: false, error: stringifyError(err) }, { status: 500 });
    }
  }
  if (!adsSlackConfigured() && !dry) return NextResponse.json({ ok: false, reason: "Slack not set up for ads" });
  try {
    const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim() || DEFAULT_APP_URL;
    const run = await runSignedAlerts({
      dry,
      appUrl,
      post: async (m) => ({ sent: (await postAdsSlack({ text: m.text, blocks: m.blocks })).sent }),
    });
    return NextResponse.json({ ok: true, dry, ...run });
  } catch (err) {
    return NextResponse.json({ ok: false, error: stringifyError(err) }, { status: 500 });
  }
}
