import { NextResponse } from "next/server";
import { getAccountAdGroupHealth, getAccountCampaignSettings } from "@/lib/queries-ads-dashboard";
import { getStandards } from "@/lib/queries-google-ads-standards";
import { describeMatch, evaluateCompliance, needsAdGroups, type AdGroupHealth } from "@/lib/ads-standards";
import { enumLabel } from "@/lib/google-ads-format";
import { stringifyError } from "@/lib/leads/sync";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const runtime = "nodejs";
export const maxDuration = 60;

// Live campaign settings for one account, scored against the saved standards,
// fetched when an account row on /ads/audit is expanded. Behind the normal
// Supabase middleware gate.
//
// Ad groups are only pulled when an enabled standard checks them. If that
// pull fails, the campaign checks still run and the ad-group checks come back
// as "needs review" with the error alongside, rather than failing the account.
export async function GET(req: Request) {
  const clientId = new URL(req.url).searchParams.get("clientId") ?? "";
  if (!UUID.test(clientId)) return NextResponse.json({ error: "clientId must be a uuid" }, { status: 400 });
  if (!clientId) {
    return NextResponse.json({ error: "clientId is required" }, { status: 400 });
  }
  try {
    const [{ campaigns, aiMaxError, channelsError }, saved] = await Promise.all([getAccountCampaignSettings(clientId), getStandards()]);
    // Named the way the Standards page shows them ("Search campaigns"), not by
    // whatever name an older standard was saved with.
    const standards = saved.map((s) => ({ ...s, name: describeMatch(s.match, enumLabel) }));
    let adGroups: AdGroupHealth[] | null = null;
    let adGroupError: string | null = null;
    if (needsAdGroups(standards)) {
      try {
        adGroups = await getAccountAdGroupHealth(clientId);
      } catch (err) {
        adGroupError = stringifyError(err);
      }
    }
    const { verdicts, summary } = evaluateCompliance(campaigns, standards, adGroups);
    return NextResponse.json({ campaigns, verdicts, summary, adGroupError, aiMaxError, channelsError, adGroups });
  } catch (err) {
    return NextResponse.json({ error: stringifyError(err) }, { status: 500 });
  }
}
