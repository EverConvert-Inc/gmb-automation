import type { Metadata } from "next";
import { GoogleAdsMorningBriefView } from "@/components/google-ads-morning-brief-view";
import { getMorningBrief } from "@/lib/queries-ads-morning-brief";
import { yesterdayIsoEastern } from "@/lib/date-utils";
import { latestRounds } from "@/lib/queries-ads-headline-suggestions";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Google Ads — Morning brief" };

// Morning brief for every Google Ads account: what needs doing and why, one
// line each. Stored data only (synced overnight); read-only.
export default async function MorningBriefPage() {
  const b = await getMorningBrief(yesterdayIsoEastern());
  // The latest saved headline round per account, so ideas survive a refresh.
  const latest = await latestRounds(b.accounts.map((a) => a.clientId));
  return <GoogleAdsMorningBriefView b={b} headlineRounds={Object.fromEntries(latest)} />;
}
