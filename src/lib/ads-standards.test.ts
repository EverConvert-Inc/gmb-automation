import { describe, expect, it } from "vitest";
import type { CampaignSettings } from "./queries-ads-dashboard";
import {
  describeMatch,
  effectiveBidding,
  CAMPAIGN_FIELDS,
  evaluateCampaign,
  evaluateCompliance,
  matchesStandard,
  needsAdGroups,
  type AdGroupHealth,
  type Standard,
} from "./ads-standards";

function campaign(over: Partial<CampaignSettings> = {}): CampaignSettings {
  return {
    campaignId: "1",
    name: "Brand - Search",
    status: "ENABLED",
    type: "SEARCH",
    biddingStrategy: "MAXIMIZE_CONVERSIONS",
    biddingRaw: "MAXIMIZE_CONVERSIONS",
    adServing: "OPTIMIZE",
    dailyBudget: 50,
    budgetShared: false,
    trackingTemplate: "",
    trackingSource: null,
    finalUrlSuffix: "",
    finalUrlSuffixSource: null,
    locationTargeting: "PRESENCE",
    networks: { searchPartners: false, display: false },
    aiMax: false,
    textCustomization: false,
    finalUrlExpansion: false,
    channels: null,
    ...over,
  };
}

function standard(over: Partial<Standard> = {}): Standard {
  return {
    id: "s1",
    name: "Search baseline",
    enabled: true,
    match: { channelType: "SEARCH" },
    campaignExpected: { locationTargeting: "PRESENCE", networkDisplay: false },
    adGroupExpected: {},
    ...over,
  };
}

describe("matchesStandard", () => {
  it("matches on channel type and name substring (case-insensitive)", () => {
    expect(matchesStandard(campaign(), { channelType: "SEARCH" })).toBe(true);
    expect(matchesStandard(campaign(), { channelType: "PERFORMANCE_MAX" })).toBe(false);
    expect(matchesStandard(campaign({ name: "Brand - Search" }), { nameContains: "brand" })).toBe(true);
    expect(matchesStandard(campaign(), { nameContains: "pmax" })).toBe(false);
    expect(matchesStandard(campaign(), {})).toBe(true); // no conditions = any
  });
});

describe("evaluateCampaign", () => {
  it("passes when every enforced field matches", () => {
    const v = evaluateCampaign(campaign(), [standard()]);
    expect(v.verdict).toBe("passed");
    expect(v.failures).toEqual([]);
    expect(v.standardName).toBe("Search baseline");
  });

  it("errors and lists the mismatching fields", () => {
    const v = evaluateCampaign(campaign({ networks: { searchPartners: false, display: true } }), [standard()]);
    expect(v.verdict).toBe("error");
    expect(v.failures).toEqual([{ key: "networkDisplay", label: "Display Network", expected: false, actual: true }]);
  });

  it("is unmatched when no enabled standard applies", () => {
    expect(evaluateCampaign(campaign({ type: "PERFORMANCE_MAX" }), [standard()]).verdict).toBe("unmatched");
    expect(evaluateCampaign(campaign(), [standard({ enabled: false })]).verdict).toBe("unmatched");
  });

  it("uses the first matching enabled standard", () => {
    const first = standard({ id: "a", name: "A", campaignExpected: { locationTargeting: "PRESENCE_OR_INTEREST" } });
    const second = standard({ id: "b", name: "B", campaignExpected: { locationTargeting: "PRESENCE" } });
    const v = evaluateCampaign(campaign(), [first, second]);
    expect(v.standardId).toBe("a");
    expect(v.verdict).toBe("error"); // governed by A, which wants ACCELERATED
  });
});

describe("needs review", () => {
  const anyType = standard({ match: {}, campaignExpected: { networkDisplay: false } });

  it("does not score network toggles on Performance Max", () => {
    const pmax = campaign({
      type: "PERFORMANCE_MAX",
      networks: { searchPartners: false, display: true },
    });
    const v = evaluateCampaign(pmax, [anyType]);
    expect(v.verdict).toBe("review");
    expect(v.failures).toEqual([]);
    expect(v.unverified).toEqual([
      { key: "networkDisplay", label: "Display Network", expected: false, reason: "not_applicable" },
    ]);
  });

  it("does not pass or fail an enum Google returned no real value for", () => {
    for (const unknown of ["", "UNKNOWN", "UNSPECIFIED", "UNAVAILABLE"]) {
      const v = evaluateCampaign(campaign({ adServing: unknown, biddingRaw: "MANUAL_CPC", biddingStrategy: "MANUAL_CPC" }), [
        standard({ campaignExpected: { adServing: "OPTIMIZE" } }),
      ]);
      expect(v.verdict).toBe("review");
      expect(v.unverified[0].reason).toBe("unknown");
    }
  });

  it("a definite failure still wins over an unverifiable field", () => {
    const v = evaluateCampaign(campaign({ adServing: "UNKNOWN", biddingRaw: "MANUAL_CPC", biddingStrategy: "MANUAL_CPC", locationTargeting: "PRESENCE_OR_INTEREST" }), [
      standard({ campaignExpected: { adServing: "OPTIMIZE", locationTargeting: "PRESENCE" } }),
    ]);
    expect(v.verdict).toBe("error");
    expect(v.failures.map((f) => f.key)).toEqual(["locationTargeting"]);
    expect(v.unverified.map((f) => f.key)).toEqual(["adServing"]);
  });

  it("is counted separately and left out of compliance %", () => {
    const { summary } = evaluateCompliance(
      [campaign({ campaignId: "ok" }), campaign({ campaignId: "pm", type: "PERFORMANCE_MAX" })],
      [anyType],
    );
    expect(summary).toEqual({ evaluated: 1, passed: 1, errors: 0, review: 1, unmatched: 0, notLive: 0, compliancePct: 1 });
  });
});

describe("evaluateCompliance", () => {
  it("summarises passed/errors/unmatched and compliance over evaluated only", () => {
    const campaigns = [
      campaign({ campaignId: "ok" }),
      campaign({ campaignId: "bad", networks: { searchPartners: false, display: true } }),
      campaign({ campaignId: "other", type: "PERFORMANCE_MAX" }),
    ];
    const { summary } = evaluateCompliance(campaigns, [standard()]);
    expect(summary).toEqual({ evaluated: 2, passed: 1, errors: 1, review: 0, unmatched: 1, notLive: 0, compliancePct: 0.5 });
  });

  it("compliancePct is null when nothing is evaluated", () => {
    expect(evaluateCompliance([campaign({ type: "PERFORMANCE_MAX" })], [standard()]).summary.compliancePct).toBeNull();
  });
});

describe("which standard governs", () => {
  it("a name exception beats the plain rules for its type, whatever the order", () => {
    const plain = standard({ id: "plain", match: { channelType: "SEARCH" } });
    const brand = standard({ id: "brand", match: { channelType: "SEARCH", nameContains: "brand" } });
    expect(evaluateCampaign(campaign({ name: "Brand - Search" }), [plain, brand]).standardId).toBe("brand");
    expect(evaluateCampaign(campaign({ name: "Brand - Search" }), [brand, plain]).standardId).toBe("brand");
    expect(evaluateCampaign(campaign({ name: "Generic" }), [brand, plain]).standardId).toBe("plain");
  });

  it("type-specific rules beat an any-type standard", () => {
    const any = standard({ id: "any", match: {} });
    const search = standard({ id: "search", match: { channelType: "SEARCH" } });
    expect(evaluateCampaign(campaign(), [any, search]).standardId).toBe("search");
  });

  it("describes a match in words", () => {
    const label = (t: string) => (t === "SEARCH" ? "Search" : t);
    expect(describeMatch({ channelType: "SEARCH" }, label)).toBe("Search campaigns");
    expect(describeMatch({ channelType: "SEARCH", nameContains: "Brand" }, label)).toBe("Search campaigns named “Brand”");
    expect(describeMatch({}, label)).toBe("All campaigns");
  });
});

describe("ad-group checks", () => {
  const group = (over: Partial<AdGroupHealth> = {}): AdGroupHealth => ({
    campaignId: "1",
    adGroupId: "g1",
    name: "Car accident",
    enabledAds: 2,
    rsaStrengths: ["GOOD", "EXCELLENT"],
    ...over,
  });
  const withAdGroups = (adGroupExpected: Standard["adGroupExpected"]) =>
    standard({ campaignExpected: {}, adGroupExpected });

  it("passes when every ad group meets them", () => {
    const v = evaluateCampaign(campaign(), [withAdGroups({ hasActiveAd: true, minAdStrength: "GOOD" })], [group()]);
    expect(v.verdict).toBe("passed");
  });

  it("lists ad groups with no active ad", () => {
    const v = evaluateCampaign(
      campaign(),
      [withAdGroups({ hasActiveAd: true })],
      [group(), group({ adGroupId: "g2", name: "Empty", enabledAds: 0, rsaStrengths: [] })],
    );
    expect(v.verdict).toBe("error");
    expect(v.adGroupFailures).toEqual([
      {
        key: "hasActiveAd",
        label: "Every ad group has an active ad",
        expected: true,
        total: 2,
        offenders: [{ adGroupId: "g2", name: "Empty", reason: "no active ads" }],
      },
    ]);
  });

  it("flags ads below the minimum strength and skips unrated ones", () => {
    const v = evaluateCampaign(
      campaign(),
      [withAdGroups({ minAdStrength: "GOOD" })],
      [
        group({ adGroupId: "a", rsaStrengths: ["POOR", "AVERAGE", "GOOD"] }),
        group({ adGroupId: "b", rsaStrengths: ["PENDING", "UNSPECIFIED"] }),
        group({ adGroupId: "c", rsaStrengths: ["AVERAGE"] }),
      ],
    );
    expect(v.adGroupFailures[0].offenders).toEqual([
      { adGroupId: "a", name: "Car accident", reason: "2 ads below, worst poor" },
      { adGroupId: "c", name: "Car accident", reason: "1 ad average" },
    ]);
  });

  it("only looks at the campaign's own ad groups", () => {
    const v = evaluateCampaign(
      campaign(),
      [withAdGroups({ hasActiveAd: true })],
      [group({ campaignId: "other", enabledAds: 0 })],
    );
    expect(v.verdict).toBe("passed");
  });

  it("needs review when ad groups weren't loaded, or the campaign isn't Search", () => {
    const std = withAdGroups({ hasActiveAd: true });
    const notLoaded = evaluateCampaign(campaign(), [std], null);
    expect(notLoaded.verdict).toBe("review");
    expect(notLoaded.unverified[0].reason).toBe("unavailable");

    const pmax = evaluateCampaign(campaign({ type: "PERFORMANCE_MAX" }), [standard({ match: {}, campaignExpected: {}, adGroupExpected: { hasActiveAd: true } })], []);
    expect(pmax.unverified[0].reason).toBe("not_applicable");
  });

  it("needsAdGroups is true only when an enabled standard checks them", () => {
    expect(needsAdGroups([standard()])).toBe(false);
    expect(needsAdGroups([withAdGroups({ hasActiveAd: true })])).toBe(true);
    expect(needsAdGroups([{ ...withAdGroups({ hasActiveAd: true }), enabled: false }])).toBe(false);
  });
});

describe("checked against how Google Ads actually works", () => {
  it("names bidding the way the UI does: a target inside Maximize conversions is Target CPA", () => {
    const b = (type: string, extra: Partial<{ portfolio: boolean; targetCpaMicros: number; targetRoas: number }> = {}) =>
      effectiveBidding({ type, portfolio: false, targetCpaMicros: 0, targetRoas: 0, ...extra });
    expect(b("MAXIMIZE_CONVERSIONS")).toBe("MAXIMIZE_CONVERSIONS");
    expect(b("MAXIMIZE_CONVERSIONS", { targetCpaMicros: 150_000_000 })).toBe("TARGET_CPA");
    expect(b("MAXIMIZE_CONVERSION_VALUE", { targetRoas: 4 })).toBe("TARGET_ROAS");
    expect(b("TARGET_CPA")).toBe("TARGET_CPA"); // portfolio / legacy standalone
    expect(b("ENHANCED_CPC")).toBe("MANUAL_CPC"); // retired 2025, behaves as Manual CPC
    expect(b("MAXIMIZE_CONVERSIONS", { portfolio: true })).toBe(""); // target lives on the portfolio
  });

  it("a portfolio Maximize strategy can't be judged, so it needs review", () => {
    const v = evaluateCampaign(campaign({ biddingStrategy: "" }), [
      standard({ campaignExpected: { biddingStrategy: "TARGET_CPA" } }),
    ]);
    expect(v.verdict).toBe("review");
  });

  it("ad rotation reads as Optimize under Smart Bidding, as Google applies it", () => {
    const std = standard({ campaignExpected: { adServing: "ROTATE_INDEFINITELY" } });
    const smart = campaign({ biddingRaw: "MAXIMIZE_CONVERSIONS", adServing: "ROTATE_INDEFINITELY" });
    expect(evaluateCampaign(smart, [std]).verdict).toBe("error");
    const manual = campaign({ biddingRaw: "MANUAL_CPC", biddingStrategy: "MANUAL_CPC", adServing: "ROTATE_INDEFINITELY" });
    expect(evaluateCampaign(manual, [std]).verdict).toBe("passed");
  });

  it("tracking counts when inherited from the account", () => {
    const std = standard({ campaignExpected: { trackingTemplateSet: true } });
    expect(evaluateCampaign(campaign({ trackingTemplate: "{lpurl}?x=1", trackingSource: "account" }), [std]).verdict).toBe("passed");
    expect(evaluateCampaign(campaign(), [std]).verdict).toBe("error");
  });

  it("AI Max checks fail when on, and need review when they couldn't be read", () => {
    const std = standard({ campaignExpected: { aiMax: false, finalUrlExpansion: false } });
    expect(evaluateCampaign(campaign(), [std]).verdict).toBe("passed");
    const on = evaluateCampaign(campaign({ aiMax: true, finalUrlExpansion: true }), [std]);
    expect(on.failures.map((f) => f.key)).toEqual(["aiMax", "finalUrlExpansion"]);
    const unread = evaluateCampaign(campaign({ aiMax: null, finalUrlExpansion: null }), [std]);
    expect(unread.verdict).toBe("review");
    expect(unread.unverified.map((u) => u.reason)).toEqual(["unknown", "unknown"]);
  });

  it("Search-only settings don't apply to PMax", () => {
    const anyType = standard({ match: {}, campaignExpected: { aiMax: false, locationTargeting: "PRESENCE" } });
    const v = evaluateCampaign(campaign({ type: "PERFORMANCE_MAX", aiMax: null }), [anyType]);
    expect(v.verdict).toBe("review");
    expect(v.unverified).toEqual([{ key: "aiMax", label: "AI Max", expected: false, reason: "not_applicable" }]);
  });

  it("retired settings are no longer offered or enforced", () => {
    const keys = CAMPAIGN_FIELDS.map((f) => f.key);
    for (const gone of ["budgetDelivery", "networkGoogleSearch", "networkYouTube"]) expect(keys).not.toContain(gone);
    const bids = CAMPAIGN_FIELDS.find((f) => f.key === "biddingStrategy")!.options!.map((o) => o.value);
    expect(bids).not.toContain("ENHANCED_CPC");
    // An old standard that still carries one is ignored, not failed.
    const old = standard({ campaignExpected: { budgetDelivery: "STANDARD", networkYouTube: false } });
    expect(evaluateCampaign(campaign(), [old]).verdict).toBe("passed");
  });
});

describe("only live campaigns are judged", () => {
  it("a paused campaign is not live, whatever its settings", () => {
    const v = evaluateCampaign(campaign({ status: "PAUSED", networks: { searchPartners: true, display: true } }), [standard()]);
    expect(v.verdict).toBe("not_live");
    expect(v.failures).toEqual([]);
  });
  it("paused campaigns stay out of compliance %", () => {
    const { summary } = evaluateCompliance(
      [campaign({ campaignId: "a" }), campaign({ campaignId: "b", status: "PAUSED", locationTargeting: "PRESENCE_OR_INTEREST" })],
      [standard()],
    );
    expect(summary).toMatchObject({ evaluated: 1, passed: 1, errors: 0, notLive: 1, compliancePct: 1 });
  });
});
