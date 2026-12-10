import { beforeEach, describe, expect, it, vi } from "vitest";

// One account as Google leaves it mid-migration (checked live 2026-12-09):
// the old LOCAL_SERVICES campaign (Paused, still carrying cost), the new
// "Pay-per-lead-PMax" campaign (PERFORMANCE_MAX + local_services_enabled),
// and a regular PMax and Search campaign that are never LSA.
const campaigns = [
  { id: "1", channel: "LOCAL_SERVICES", lsEnabled: null },
  { id: "2", channel: "PERFORMANCE_MAX", lsEnabled: true },
  { id: "3", channel: "PERFORMANCE_MAX", lsEnabled: false },
  { id: "4", channel: "SEARCH", lsEnabled: null },
];
const cost: Array<[string, string, number]> = [
  ["1", "2026-12-01", 400_000_000],
  ["2", "2026-12-01", 150_000_000],
  ["3", "2026-12-01", 999_000_000],
  ["4", "2026-12-01", 888_000_000],
  ["2", "2026-12-02", 75_000_000],
];
let flagQueryFails = false;

vi.mock("google-ads-api", () => {
  class GoogleAdsApi {
    Customer() {
      return {
        query: async (gaql: string) => {
          const channelIn = (c: string) =>
            gaql.includes("IN ('LOCAL_SERVICES', 'PERFORMANCE_MAX')")
              ? c === "LOCAL_SERVICES" || c === "PERFORMANCE_MAX"
              : !gaql.includes("= 'PERFORMANCE_MAX'") || c === "PERFORMANCE_MAX";
          if (gaql.includes("local_services_enabled")) {
            if (flagQueryFails) throw new Error("boom");
            return campaigns
              .filter((c) => c.channel === "PERFORMANCE_MAX")
              .map((c) => ({ campaign: { id: c.id, pmax_campaign_settings: { local_services_enabled: c.lsEnabled } } }));
          }
          if (gaql.includes("metrics.cost_micros")) {
            return cost
              .map(([id, date, micros]) => ({ c: campaigns.find((x) => x.id === id)!, date, micros }))
              .filter(({ c }) => channelIn(c.channel))
              .map(({ c, date, micros }) => ({
                campaign: { id: c.id, advertising_channel_type: c.channel },
                segments: { date },
                metrics: { cost_micros: micros },
              }));
          }
          throw new Error(`unexpected query: ${gaql}`);
        },
      };
    }
  }
  return { GoogleAdsApi, enums: {} };
});

beforeEach(() => {
  flagQueryFails = false;
  process.env.GOOGLE_ADS_DEVELOPER_TOKEN = "t";
  process.env.GOOGLE_ADS_OAUTH_CLIENT_ID = "c";
  process.env.GOOGLE_ADS_OAUTH_CLIENT_SECRET = "s";
});

describe("campaignChannel", () => {
  it("reads a migrated LSA campaign as LOCAL_SERVICES and leaves every other channel alone", async () => {
    const { campaignChannel } = await import("./google-ads");
    const migrated = new Set(["2"]);
    expect(campaignChannel("PERFORMANCE_MAX", "2", migrated)).toBe("LOCAL_SERVICES");
    expect(campaignChannel("PERFORMANCE_MAX", 2, migrated)).toBe("LOCAL_SERVICES");
    expect(campaignChannel("PERFORMANCE_MAX", "3", migrated)).toBe("PERFORMANCE_MAX");
    expect(campaignChannel("LOCAL_SERVICES", "1", migrated)).toBe("LOCAL_SERVICES");
    // A Search campaign is never relabelled, even if its id were in the set.
    expect(campaignChannel("SEARCH", "2", migrated)).toBe("SEARCH");
  });
});

describe("pullLocalServicesCost", () => {
  it("sums the old LOCAL_SERVICES and the migrated PMax-LSA campaign, never regular PMax or Search", async () => {
    const { pullLocalServicesCost } = await import("./google-ads");
    const rows = await pullLocalServicesCost("rt", "1234567890", undefined, "2026-12-01", "2026-12-02");
    expect(rows).toEqual([
      { date: "2026-12-01", costMicros: 550_000_000n },
      { date: "2026-12-02", costMicros: 75_000_000n },
    ]);
  });

  it("fails loudly when the migrated-campaign lookup fails, instead of guessing cost", async () => {
    flagQueryFails = true;
    const { pullLocalServicesCost } = await import("./google-ads");
    await expect(
      pullLocalServicesCost("rt", "1234567890", undefined, "2026-12-01", "2026-12-02"),
    ).rejects.toThrow("boom");
  });
});
