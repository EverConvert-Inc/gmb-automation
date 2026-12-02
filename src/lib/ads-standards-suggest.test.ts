import { describe, expect, it } from "vitest";
import { suggestStandards, suggestionToExpected, type SuggestedCampaign } from "./ads-standards-suggest";
import type { Standard } from "./ads-standards";

function c(over: Partial<SuggestedCampaign> = {}): SuggestedCampaign {
  return {
    campaignId: "1",
    name: "Map",
    accountName: "Acme",
    status: "ENABLED",
    type: "SEARCH",
    biddingStrategy: "MAXIMIZE_CONVERSIONS",
    biddingRaw: "MAXIMIZE_CONVERSIONS",
    adServing: "OPTIMIZE",
    dailyBudget: 50,
    budgetShared: false,
    trackingTemplate: "{lpurl}",
    trackingSource: "account",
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

describe("suggestStandards", () => {
  const four = [
    c({ campaignId: "1", accountName: "A" }),
    c({ campaignId: "2", accountName: "A" }),
    c({ campaignId: "3", accountName: "B" }),
    c({ campaignId: "4", accountName: "B", name: "Odd one", locationTargeting: "PRESENCE_OR_INTEREST", networks: { searchPartners: true, display: false } }),
  ];

  it("suggests what at least 75% of running campaigns share, and lists the ones that differ", () => {
    const [s] = suggestStandards(four, []);
    expect(s).toMatchObject({ channelType: "SEARCH", campaigns: 4, accounts: 2, existingStandardId: null });
    const loc = s.rules.find((r) => r.key === "locationTargeting")!;
    expect(loc).toMatchObject({ value: "PRESENCE", valueLabel: "Presence", agree: 3, readable: 4 });
    expect(loc.outliers).toEqual([{ accountName: "B", campaignName: "Odd one", valueLabel: "Presence or interest" }]);
    expect(s.rules.find((r) => r.key === "networkDisplay")).toMatchObject({ value: false, agree: 4 });
  });

  it("skips a setting with no clear majority", () => {
    const split = [c(), c({ aiMax: true }), c(), c({ aiMax: true })];
    expect(suggestStandards(split, [])[0].rules.find((r) => r.key === "aiMax")).toBeUndefined();
  });

  it("ignores paused campaigns, types with too few campaigns, unreadable values and budget structure", () => {
    const mixed = [...four, c({ status: "PAUSED", aiMax: true }), c({ type: "PERFORMANCE_MAX" }), c({ type: "PERFORMANCE_MAX" })];
    const out = suggestStandards(mixed, []);
    expect(out.map((s) => s.channelType)).toEqual(["SEARCH"]);
    expect(out[0].campaigns).toBe(4);
    expect(out[0].rules.find((r) => r.key === "budgetShared")).toBeUndefined();
    const unread = suggestStandards([c({ aiMax: null }), c({ aiMax: null }), c({ aiMax: null })], []);
    expect(unread[0].rules.find((r) => r.key === "aiMax")).toBeUndefined();
  });

  it("doesn't suggest Search-only settings for PMax", () => {
    const pmax = [1, 2, 3].map((i) => c({ campaignId: String(i), type: "PERFORMANCE_MAX" }));
    const keys = suggestStandards(pmax, [])[0].rules.map((r) => r.key);
    for (const k of ["networkDisplay", "networkSearchPartners", "aiMax", "adServing"]) expect(keys).not.toContain(k);
  });

  it("notes an existing plain standard for the type, and pre-fills the editor values", () => {
    const existing: Standard[] = [
      { id: "s1", name: "x", enabled: true, match: { channelType: "SEARCH" }, campaignExpected: {}, adGroupExpected: {} },
    ];
    const [s] = suggestStandards(four, existing);
    expect(s.existingStandardId).toBe("s1");
    expect(suggestionToExpected(s)).toMatchObject({ locationTargeting: "PRESENCE", networkDisplay: false, aiMax: false });
  });
});
