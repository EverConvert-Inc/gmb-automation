import { describe, expect, it } from "vitest";
import { parseBuildFile, type BuildPlan } from "./ads-build-csv";
import {
  applyExemptions,
  assertCreateOnly,
  buildOperations,
  canonicalLocationName,
  mapGoogleErrors,
  mergeExemptions,
  micros,
  reachNotes,
  splitPolicyErrors,
  type Resolved,
} from "./ads-build-ops";

const HEADER = [
  "Campaign", "Campaign Type", "Networks", "Budget", "Budget type", "Bid Strategy Type", "Languages", "Targeting method",
  "Exclusion method", "Final URL suffix", "Ad Schedule", "Location", "Ad Group", "Max CPC", "Ad Group Type", "Keyword",
  "Criterion Type", "Ad type", "Final URL", "Path 1", "Headline 1", "Headline 1 position", "Headline 2", "Headline 3",
  "Description 1", "Description 2", "Campaign Status", "Ad Group Status", "Status",
];
const cell = (v: string) => (/[",]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const line = (r: Record<string, string>) => HEADER.map((h) => cell(r[h] ?? "")).join(",");
const file = (bidding = "Maximize conversions", extra: Array<Record<string, string>> = []) =>
  [
    HEADER.join(","),
    line({ Campaign: "A", "Campaign Type": "Search", Networks: "Google search", Budget: "45.005", "Budget type": "Daily", "Bid Strategy Type": bidding, Languages: "en;es", "Final URL suffix": "utm_source=google", "Ad Schedule": "(Monday[09:00-17:30])", "Campaign Status": "Enabled" }),
    line({ Campaign: "A", Location: "Georgia, United States" }),
    line({ Campaign: "A", Location: "(10mi:34.023456:-84.615432)" }),
    line({ Campaign: "A", Keyword: "jobs", "Criterion Type": "Negative Phrase" }),
    line({ Campaign: "A", "Ad Group": "G", "Ad Group Type": "Standard", "Ad Group Status": "Enabled", ...(bidding === "Manual CPC" ? { "Max CPC": "3.5" } : {}) }),
    line({ Campaign: "A", "Ad Group": "G", Keyword: "car accident lawyer", "Criterion Type": "Phrase", Status: "Enabled" }),
    line({ Campaign: "A", "Ad Group": "G", "Ad type": "Responsive search ad", "Final URL": "https://example.com/", "Path 1": "car", "Headline 1": "One", "Headline 1 position": "1", "Headline 2": "Two", "Headline 3": "Three", "Description 1": "Desc one.", "Description 2": "Desc two.", Status: "Enabled" }),
    ...extra.map(line),
  ].join("\n");

const resolved = (plan: BuildPlan): Resolved => ({
  locations: new Map(plan.campaigns.map((c) => [c.name, c.locations.map((l) => (l.kind === "place" ? { id: "21143", canonicalName: "Georgia,United States", targetType: "State" } : null))])),
  languages: new Map([
    ["en", { id: "1000", name: "English" }],
    ["es", { id: "1003", name: "Spanish" }],
  ]),
  budgetNames: new Map(plan.campaigns.map((c) => [c.name, c.name])),
});

function build(bidding?: string) {
  const plan = parseBuildFile(file(bidding));
  expect(plan.issues.filter((i) => i.level === "error")).toEqual([]);
  return buildOperations("343-993-9125", plan, resolved(plan));
}

const kindOf = (op: Record<string, unknown>) => Object.keys(op)[0];
const createOf = (op: Record<string, unknown>) => (op[kindOf(op)] as { create: Record<string, unknown> }).create;

describe("buildOperations", () => {
  it("creates everything, grouped parents-first, with temp ids unique across the request", () => {
    const { operations, labels } = build();
    expect(operations.map(kindOf)).toEqual([
      "campaignBudgetOperation",
      "campaignOperation",
      "campaignCriterionOperation", // en
      "campaignCriterionOperation", // es
      "campaignCriterionOperation", // Georgia
      "campaignCriterionOperation", // radius
      "campaignCriterionOperation", // schedule
      "campaignCriterionOperation", // negative
      "adGroupOperation",
      "adGroupCriterionOperation",
      "adGroupAdOperation",
    ]);
    expect(labels).toHaveLength(operations.length);
    const names = operations.map((op) => createOf(op).resourceName).filter(Boolean);
    expect(names).toEqual(["customers/3439939125/campaignBudgets/-1", "customers/3439939125/campaigns/-2", "customers/3439939125/adGroups/-3"]);
    expect(() => assertCreateOnly(operations)).not.toThrow();
  });

  it("creates the campaign paused whatever the file says, with automation off and no broad-match setting", () => {
    const camp = createOf(build().operations[1]);
    expect(camp).toMatchObject({
      name: "A",
      status: "PAUSED",
      advertisingChannelType: "SEARCH",
      campaignBudget: "customers/3439939125/campaignBudgets/-1",
      networkSettings: { targetGoogleSearch: true, targetSearchNetwork: false, targetContentNetwork: false, targetPartnerSearchNetwork: false },
      geoTargetTypeSetting: { positiveGeoTargetType: "PRESENCE", negativeGeoTargetType: "PRESENCE" },
      finalUrlSuffix: "utm_source=google",
      aiMaxSetting: { enableAiMax: false },
      containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
      maximizeConversions: {},
    });
    expect(camp.assetAutomationSettings).toEqual([
      { assetAutomationType: "TEXT_ASSET_AUTOMATION", assetAutomationStatus: "OPTED_OUT" },
      { assetAutomationType: "FINAL_URL_EXPANSION_TEXT_ASSET_AUTOMATION", assetAutomationStatus: "OPTED_OUT" },
    ]);
    expect(camp).not.toHaveProperty("keywordMatchType");
  });

  it("gives each campaign its own (unshared) budget, in whole cents", () => {
    expect(createOf(build().operations[0])).toEqual({
      resourceName: "customers/3439939125/campaignBudgets/-1",
      name: "A",
      amountMicros: "45010000",
      deliveryMethod: "STANDARD",
      explicitlyShared: false,
    });
    expect(micros(5)).toBe("5000000");
    expect(micros(0.1 + 0.2)).toBe("300000");
  });

  it("writes locations, a radius, the schedule and negatives as campaign criteria", () => {
    const crit = build().operations.slice(2, 8).map(createOf);
    expect(crit[0]).toEqual({ campaign: "customers/3439939125/campaigns/-2", language: { languageConstant: "languageConstants/1000" } });
    expect(crit[2]).toEqual({ campaign: "customers/3439939125/campaigns/-2", location: { geoTargetConstant: "geoTargetConstants/21143" } });
    expect(crit[3]).toEqual({
      campaign: "customers/3439939125/campaigns/-2",
      proximity: { geoPoint: { latitudeInMicroDegrees: 34023456, longitudeInMicroDegrees: -84615432 }, radius: 10, radiusUnits: "MILES" },
    });
    expect(crit[4]).toEqual({
      campaign: "customers/3439939125/campaigns/-2",
      adSchedule: { dayOfWeek: "MONDAY", startHour: 9, startMinute: "ZERO", endHour: 17, endMinute: "THIRTY" },
    });
    expect(crit[5]).toEqual({ campaign: "customers/3439939125/campaigns/-2", negative: true, keyword: { text: "jobs", matchType: "PHRASE" } });
  });

  it("writes the ad group, keyword and RSA with pins", () => {
    const ops = build().operations;
    expect(createOf(ops[8])).toEqual({ resourceName: "customers/3439939125/adGroups/-3", name: "G", campaign: "customers/3439939125/campaigns/-2", status: "ENABLED", type: "SEARCH_STANDARD" });
    expect(createOf(ops[9])).toEqual({ adGroup: "customers/3439939125/adGroups/-3", status: "ENABLED", keyword: { text: "car accident lawyer", matchType: "PHRASE" } });
    expect(createOf(ops[10])).toEqual({
      adGroup: "customers/3439939125/adGroups/-3",
      status: "ENABLED",
      ad: {
        finalUrls: ["https://example.com/"],
        responsiveSearchAd: {
          headlines: [{ text: "One", pinnedField: "HEADLINE_1" }, { text: "Two" }, { text: "Three" }],
          descriptions: [{ text: "Desc one." }, { text: "Desc two." }],
          path1: "car",
        },
      },
    });
  });

  it("sends an ad group bid only under Manual CPC", () => {
    expect(createOf(build("Manual CPC").operations[8]).cpcBidMicros).toBe("3500000");
    expect(createOf(build("Manual CPC").operations[1])).toMatchObject({ manualCpc: {} });
    expect(createOf(build("Maximize clicks").operations[1])).toMatchObject({ targetSpend: {} });
  });

  it("is deterministic (the create step must reproduce the checked request byte for byte)", () => {
    expect(JSON.stringify(build().operations)).toBe(JSON.stringify(build().operations));
  });
});

describe("assertCreateOnly", () => {
  it("refuses updates, removes and existing resources", () => {
    expect(() => assertCreateOnly([{ campaignOperation: { update: { resourceName: "customers/1/campaigns/5" } } }])).toThrow(/not a create/);
    expect(() => assertCreateOnly([{ campaignOperation: { remove: "customers/1/campaigns/5" } }])).toThrow(/not a create/);
    expect(() => assertCreateOnly([{ campaignOperation: { create: { resourceName: "customers/1/campaigns/5" } } }])).toThrow(/existing resource/);
    expect(() => assertCreateOnly([{ campaignOperation: { create: {}, update: {} } }])).toThrow();
  });
});

describe("mapGoogleErrors", () => {
  it("points each error at the file row of the operation it came from", () => {
    const { labels } = build();
    const issues = mapGoogleErrors(
      [
        {
          errorCode: { policyFindingError: "POLICY_FINDING" },
          message: "The resource has been disapproved since the policy summary includes policy topics of type PROHIBITED.",
          location: { fieldPathElements: [{ fieldName: "mutate_operations", index: 10 }, { fieldName: "ad_group_ad_operation" }] },
          details: { policyFindingDetails: { policyTopicEntries: [{ topic: "TRADEMARKS_IN_AD_TEXT" }] } },
        },
        { errorCode: { campaignError: "DUPLICATE_CAMPAIGN_NAME" }, message: "Campaign name already exists.", location: { fieldPathElements: [{ fieldName: "operations", index: 1 }] } },
        { errorCode: { quotaError: "RESOURCE_EXHAUSTED" }, message: "Too many requests." },
      ],
      labels,
    );
    expect(issues[0]).toMatchObject({ row: 8, campaign: "A", what: 'ad in "G"' });
    expect(issues[0].message).toContain("Policy: TRADEMARKS_IN_AD_TEXT.");
    expect(issues[1]).toMatchObject({ row: 2, what: "campaign" });
    expect(issues[1].message).toContain("[DUPLICATE_CAMPAIGN_NAME]");
    expect(issues[2]).toMatchObject({ row: null });
  });
});

describe("canonicalLocationName", () => {
  it("matches Google's comma-without-space canonical names", () => {
    expect(canonicalLocationName("Kennesaw, Georgia, United States")).toBe("Kennesaw,Georgia,United States");
    expect(canonicalLocationName("Georgia,United States")).toBe("Georgia,United States");
  });
});

describe("policy exemptions", () => {
  const kwError = (index: number, text: string, exemptible = true) => ({
    errorCode: { policyViolationError: "POLICY_ERROR" },
    message: "A policy was violated. See PolicyViolationDetails for more detail.",
    location: { fieldPathElements: [{ fieldName: "mutate_operations", index }] },
    details: {
      policyViolationDetails: {
        externalPolicyName: "Health in personalized advertising",
        isExemptible: exemptible,
        key: { policyName: "HEALTH_IN_PERSONALIZED_ADS", violatingText: text },
      },
    },
  });

  it("exempts only what Google marks exemptible, on the operation it flagged", () => {
    const { operations } = build();
    const split = splitPolicyErrors([kwError(9, "car accident lawyer")], operations);
    expect(split.blocking).toEqual([]);
    expect(split.exemptions).toEqual([
      { index: 9, kind: "keyword", keys: [{ policyName: "HEALTH_IN_PERSONALIZED_ADS", violatingText: "car accident lawyer" }] },
    ]);
    const ops = applyExemptions(operations, split.exemptions);
    expect(ops[9]).toEqual({
      adGroupCriterionOperation: {
        create: createOf(operations[9]),
        exemptPolicyViolationKeys: [{ policyName: "HEALTH_IN_PERSONALIZED_ADS", violatingText: "car accident lawyer" }],
      },
    });
    // The input request is untouched; the result still passes the create-only rule.
    expect(Object.keys(operations[9].adGroupCriterionOperation as object)).toEqual(["create"]);
    expect(() => assertCreateOnly(ops)).not.toThrow();
  });

  it("blocks on a violation Google won't exempt, and on a disapproved ad", () => {
    const { operations } = build();
    expect(splitPolicyErrors([kwError(9, "x", false)], operations).blocking).toHaveLength(1);
    const prohibited = {
      errorCode: { policyFindingError: "POLICY_FINDING" },
      location: { fieldPathElements: [{ fieldName: "mutate_operations", index: 10 }] },
      details: { policyFindingDetails: { policyTopicEntries: [{ topic: "TRADEMARKS", type: "PROHIBITED" }] } },
    };
    expect(splitPolicyErrors([prohibited], operations).blocking).toHaveLength(1);
    const limited = { ...prohibited, details: { policyFindingDetails: { policyTopicEntries: [{ topic: "HEALTH", type: "LIMITED" }] } } };
    const split = splitPolicyErrors([limited], operations);
    expect(split.exemptions).toEqual([{ index: 10, kind: "ad", topics: ["HEALTH"] }]);
    expect((applyExemptions(operations, split.exemptions)[10].adGroupAdOperation as Record<string, unknown>).policyValidationParameter).toEqual({
      ignorablePolicyTopics: ["HEALTH"],
    });
  });

  it("an exemption on the wrong kind of operation sends nothing", () => {
    const { operations } = build();
    expect(() => applyExemptions(operations, [{ index: 1, kind: "keyword", keys: [{ policyName: "X" }] }])).toThrow(/doesn't match/);
    // A keyword exemption may not ride on a campaign negative (campaign criterion).
    expect(() => applyExemptions(operations, [{ index: 7, kind: "keyword", keys: [{ policyName: "X" }] }])).toThrow(/doesn't match/);
  });

  it("merges rounds without duplicates", () => {
    const a = [{ index: 9, kind: "keyword" as const, keys: [{ policyName: "P", violatingText: "a" }] }];
    const b = [
      { index: 9, kind: "keyword" as const, keys: [{ policyName: "P", violatingText: "a" }, { policyName: "Q" }] },
      { index: 10, kind: "ad" as const, topics: ["T"] },
    ];
    expect(mergeExemptions(a, b)).toEqual([
      { index: 9, kind: "keyword", keys: [{ policyName: "P", violatingText: "a" }, { policyName: "Q" }] },
      { index: 10, kind: "ad", topics: ["T"] },
    ]);
  });
});

describe("reachNotes", () => {
  it("flags city landing pages in a campaign that targets a whole state", () => {
    const plan = parseBuildFile(file());
    // file() has a radius too — a radius means the campaign is local; no note.
    expect(reachNotes(plan, resolved(plan).locations)).toEqual([]);
    const statewide = parseBuildFile(file().replace(/\n[^\n]*\(10mi[^\n]*/, "").replace("https://example.com/", "https://example.com/es/kennesaw/car-accident/"));
    const notes = reachNotes(statewide, resolved(statewide).locations);
    expect(notes).toHaveLength(1);
    expect(notes[0].title).toBe('"A" shows city pages to all of Georgia');
    expect(notes[0].detail).toContain("Kennesaw pages");
  });

  it("doesn't flag pages that aren't places", () => {
    const plan = parseBuildFile(file().replace(/\n[^\n]*\(10mi[^\n]*/, "").replace("https://example.com/", "https://example.com/our-team/"));
    expect(reachNotes(plan, resolved(plan).locations)).toEqual([]);
  });
});
