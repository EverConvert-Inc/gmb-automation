import type { Metadata } from "next";
import { GoogleAdsMorningBriefView } from "@/components/google-ads-morning-brief-view";
import { getMorningBrief } from "@/lib/queries-ads-morning-brief";
import { yesterdayIsoEastern } from "@/lib/date-utils";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Google Ads — Morning brief" };

// Morning brief for every Google Ads account: what needs doing and why, one
// line each. Stored data only (synced overnight); read-only.
export default async function MorningBriefPage() {
  const b = await getMorningBrief(yesterdayIsoEastern());
  return <GoogleAdsMorningBriefView b={b} />;
}
