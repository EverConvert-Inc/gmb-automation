import { describe, expect, it } from "vitest";
import { channelReachable, channelsFor, DEFAULT_CHANNELS, describeChannel, resolveChannels } from "./ads-channel-priority";
import { evaluateCampaign, type Standard } from "./ads-standards";
import type { CampaignSettings } from "./queries-ads-dashboard";

// As the v26 REST API returns campaign_budget.budget_network_settings.settings
// (camelCase JSON, int64 as a string). Mirrors the Fayetteville campaign seen
// in the UI: Search high; partners and Display low with a 0% cap.
const customized = [
  {
    advertisingChannelType: "SEARCH",
    channelPriorities: [
      { priorityTier: "TIER1", networkChannels: ["OWNED_AND_OPERATED"] },
      { priorityTier: "TIER2", networkChannels: ["SEARCH_PARTNER", "GOOGLE_DISPLAY"] },
    ],
    budgetCaps: [
      { networkChannel: "SEARCH_PARTNER", capPercentMillis: "0" },
      { networkChannel: "GOOGLE_DISPLAY", capPercentMillis: "0" },
    ],
  },
  { advertisingChannelType: "PERFORMANCE_MAX", channelPriorities: [{ priorityTier: "TIER1", networkChannels: ["OWNED_AND_OPERATED"] }] },
];

describe("channelsFor", () => {
  it("reads priorities and caps for the campaign's type", () => {
    expect(channelsFor(customized, "SEARCH")).toEqual({
      search: { priority: "high", capPct: null },
      partners: { priority: "low", capPct: 0 },
      display: { priority: "low", capPct: 0 },
    });
  });
  it("converts cap millis to percent", () => {
    const half = [{ ...customized[0], budgetCaps: [{ networkChannel: "GOOGLE_DISPLAY", capPercentMillis: 50000 }] }];
    expect(channelsFor(half, "SEARCH")?.display).toEqual({ priority: "low", capPct: 50 });
  });
  it("is null when there's nothing for that type", () => {
    expect(channelsFor(customized, "DISPLAY")).toBeNull();
    expect(channelsFor(undefined, "SEARCH")).toBeNull();
  });
});

describe("resolveChannels", () => {
  it("budget, then account default, then Google's all-high default", () => {
    expect(resolveChannels(customized, undefined, "SEARCH").source).toBe("budget");
    expect(resolveChannels(undefined, customized, "SEARCH").source).toBe("account");
    expect(resolveChannels(undefined, undefined, "SEARCH")).toEqual({ source: "default", channels: DEFAULT_CHANNELS });
  });
});

describe("reachability", () => {
  it("needs the checkbox on and no 0% cap", () => {
    expect(channelReachable(true, { priority: "low", capPct: 0 })).toBe(false);
    expect(channelReachable(true, { priority: "low", capPct: 20 })).toBe(true);
    expect(channelReachable(false, { priority: "high", capPct: null })).toBe(false);
    expect(channelReachable(true, undefined)).toBe(true); // not read: the checkbox alone
  });
  it("describes a channel in the UI's words", () => {
    expect(describeChannel({ priority: "low", capPct: 0 })).toBe("Low priority, max 0% of budget");
    expect(describeChannel({ priority: "high", capPct: null })).toBe("High priority");
  });
});

describe("standards use what actually reaches each channel", () => {
  const campaign = (over: Partial<CampaignSettings>): CampaignSettings => ({
    campaignId: "1", name: "Fayetteville", status: "ENABLED", type: "SEARCH",
    biddingStrategy: "MAXIMIZE_CONVERSIONS", biddingRaw: "MAXIMIZE_CONVERSIONS", adServing: "OPTIMIZE",
    dailyBudget: 150, budgetShared: true, trackingTemplate: "", trackingSource: null, finalUrlSuffix: "", finalUrlSuffixSource: null,
    locationTargeting: "PRESENCE", networks: { searchPartners: true, display: true },
    aiMax: false, textCustomization: false, finalUrlExpansion: false, channels: null, ...over,
  });
  const offStandard: Standard = {
    id: "s", name: "Search", enabled: true, match: { channelType: "SEARCH" },
    campaignExpected: { networkSearchPartners: false, networkDisplay: false }, adGroupExpected: {},
  };
  it("a checked box capped at 0% counts as off", () => {
    const c = campaign({ channels: resolveChannels(customized, undefined, "SEARCH") });
    expect(evaluateCampaign(c, [offStandard]).verdict).toBe("passed");
  });
  it("without the channel read, only the checkboxes count", () => {
    expect(evaluateCampaign(campaign({}), [offStandard]).verdict).toBe("error");
  });
});
