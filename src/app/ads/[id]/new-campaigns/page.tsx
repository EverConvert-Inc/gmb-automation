import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { AdsDashboardHeader } from "@/components/ads-dashboard-ui";
import { CampaignBuilder } from "@/components/ads-campaign-builder";
import { Banner } from "@/components/ui/banner";
import { getAdsDashboardClient } from "@/lib/queries-ads-dashboard";
import { resolveWindow } from "@/lib/ads-dashboard-compare";
import { daysAgoIsoEastern, yesterdayIsoEastern } from "@/lib/date-utils";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Build campaigns" };

const fmtCustomerId = (id: string) => id.replace(/-/g, "").replace(/^(\d{3})(\d{3})(\d{4})$/, "$1-$2-$3");

// Build new Search campaigns in this account from a Google Ads Editor file.
// The date range doesn't apply here; it's only carried in the tab links so
// the other reports keep the window they were on.
export default async function BuildCampaignsPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ from?: string; to?: string; compare?: string }>;
}) {
  const { id } = await params;
  const client = await getAdsDashboardClient(id);
  if (!client) notFound();
  const w = resolveWindow(await searchParams, { from: daysAgoIsoEastern(30), to: yesterdayIsoEastern() });

  return (
    <div className="space-y-6">
      <AdsDashboardHeader client={client} tab="new-campaigns" window={w} showSync={false} showWindow={false} />
      {client.googleAdsCustomerId && client.googleAdsOauthTokenId ? (
        <CampaignBuilder clientId={client.id} customerId={fmtCustomerId(client.googleAdsCustomerId)} />
      ) : (
        <Banner tone="warning" title="This account isn't linked to Google Ads">
          Link a Google Ads account to this client under PPC before building campaigns in it.
        </Banner>
      )}
    </div>
  );
}
