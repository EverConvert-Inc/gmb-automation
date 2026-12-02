// Pure logic for Audit standards (/ads/standards, /ads/audit): the enforceable
// fields, how a campaign is matched to a standard, and how its live settings
// are scored against the enforced ones. No I/O.

import type { CampaignSettings } from "./queries-ads-dashboard";

export type MatchRule = {
  channelType?: string; // e.g. "SEARCH", "PERFORMANCE_MAX" — empty = any
  nameContains?: string; // case-insensitive substring — empty = any
};

// Only the keys present are enforced; value is the required value.
export type Expected = Record<string, string | boolean>;

export type Standard = {
  id: string;
  name: string;
  enabled: boolean;
  match: MatchRule;
  campaignExpected: Expected;
  adGroupExpected: Expected;
};

// Campaign types a standard can be written for, in the order the editor
// offers them.
export const CAMPAIGN_TYPES = ["SEARCH", "PERFORMANCE_MAX", "DISPLAY", "VIDEO", "SHOPPING", "DEMAND_GEN"];

export type EnforceableField = {
  key: string;
  label: string;
  group: "settings" | "networks";
  type: "enum" | "bool";
  options?: { value: string; label: string }[];
  boolLabels?: [yes: string, no: string];
  actual: (c: CampaignSettings) => string | boolean;
  // Campaign types the setting means nothing for. The editor hides it there,
  // and an existing standard that enforces it anyway sends the campaign to
  // "needs review" rather than reporting a false error.
  notApplicableTo?: string[];
};

// Performance Max picks its own inventory: it has no network toggles, so
// whatever the API echoes back for them isn't a setting anyone chose.
const NETWORK_NA = ["PERFORMANCE_MAX"];
const ON_OFF: [string, string] = ["On", "Off"];

// Campaign-level enforceable settings, read straight off the live settings.
export const CAMPAIGN_FIELDS: EnforceableField[] = [
  {
    key: "biddingStrategy",
    label: "Bidding strategy",
    group: "settings",
    type: "enum",
    options: [
      { value: "MAXIMIZE_CONVERSIONS", label: "Maximize conversions" },
      { value: "TARGET_CPA", label: "Target CPA" },
      { value: "MAXIMIZE_CONVERSION_VALUE", label: "Maximize conversion value" },
      { value: "TARGET_ROAS", label: "Target ROAS" },
      { value: "TARGET_SPEND", label: "Maximize clicks" },
      { value: "MANUAL_CPC", label: "Manual CPC" },
      { value: "ENHANCED_CPC", label: "Enhanced CPC" },
    ],
    actual: (c) => c.biddingStrategy,
  },
  {
    key: "adServing",
    label: "Ad rotation",
    group: "settings",
    type: "enum",
    options: [
      { value: "OPTIMIZE", label: "Optimize (best performing ads)" },
      { value: "ROTATE_INDEFINITELY", label: "Rotate indefinitely" },
    ],
    actual: (c) => c.adServing,
    notApplicableTo: ["PERFORMANCE_MAX"],
  },
  {
    key: "budgetDelivery",
    label: "Budget delivery",
    group: "settings",
    type: "enum",
    options: [
      { value: "STANDARD", label: "Standard" },
      { value: "ACCELERATED", label: "Accelerated" },
    ],
    actual: (c) => c.budgetDelivery,
  },
  {
    key: "budgetShared",
    label: "Shared budget",
    group: "settings",
    type: "bool",
    boolLabels: ["Uses one", "Has its own budget"],
    actual: (c) => c.budgetShared,
  },
  {
    key: "trackingTemplateSet",
    label: "Tracking template",
    group: "settings",
    type: "bool",
    boolLabels: ["Set", "Not set"],
    actual: (c) => c.trackingTemplate !== "",
  },
  { key: "networkGoogleSearch", label: "Google Search", group: "networks", type: "bool", boolLabels: ON_OFF, actual: (c) => c.networks.googleSearch, notApplicableTo: NETWORK_NA },
  { key: "networkSearchPartners", label: "Search partners", group: "networks", type: "bool", boolLabels: ON_OFF, actual: (c) => c.networks.searchPartners, notApplicableTo: NETWORK_NA },
  { key: "networkDisplay", label: "Display Network", group: "networks", type: "bool", boolLabels: ON_OFF, actual: (c) => c.networks.display, notApplicableTo: NETWORK_NA },
  { key: "networkYouTube", label: "YouTube", group: "networks", type: "bool", boolLabels: ON_OFF, actual: (c) => c.networks.youtube, notApplicableTo: NETWORK_NA },
];

const FIELD_BY_KEY = new Map(CAMPAIGN_FIELDS.map((f) => [f.key, f]));

// ---------------------------------------------------------------------------
// Ad-group checks (Search only). Each looks at every enabled ad group in the
// campaign and lists the ones that break the rule.

// One enabled ad group, with what its enabled ads look like.
export type AdGroupHealth = {
  campaignId: string;
  adGroupId: string;
  name: string;
  enabledAds: number;
  // ad_strength of each enabled responsive search ad (enum names)
  rsaStrengths: string[];
};

const STRENGTH_RANK: Record<string, number> = { POOR: 1, AVERAGE: 2, GOOD: 3, EXCELLENT: 4 };

export type AdGroupField = {
  key: string;
  label: string;
  type: "enum" | "check"; // "check": on or off, nothing to choose
  options?: { value: string; label: string }[];
  // Does this ad group break the rule? Returns a short reason, or null.
  offends: (g: AdGroupHealth, expected: string | boolean) => string | null;
};

export const AD_GROUP_FIELD_TYPES = ["SEARCH"];

export const AD_GROUP_FIELDS: AdGroupField[] = [
  {
    key: "hasActiveAd",
    label: "Every ad group has an active ad",
    type: "check",
    offends: (g) => (g.enabledAds === 0 ? "no active ads" : null),
  },
  {
    key: "minAdStrength",
    label: "Minimum ad strength (responsive search ads)",
    type: "enum",
    options: [
      { value: "AVERAGE", label: "Average or better" },
      { value: "GOOD", label: "Good or better" },
      { value: "EXCELLENT", label: "Excellent" },
    ],
    // Pending / unrated ads (no rank) are skipped, not counted against it.
    offends: (g, expected) => {
      const min = STRENGTH_RANK[String(expected)] ?? 0;
      const weak = g.rsaStrengths.filter((s) => (STRENGTH_RANK[s] ?? Infinity) < min);
      if (weak.length === 0) return null;
      const worst = weak.reduce((a, b) => (STRENGTH_RANK[a] <= STRENGTH_RANK[b] ? a : b));
      return weak.length === 1 ? `1 ad ${worst.toLowerCase()}` : `${weak.length} ads below, worst ${worst.toLowerCase()}`;
    },
  },
];

const AD_GROUP_FIELD_BY_KEY = new Map(AD_GROUP_FIELDS.map((f) => [f.key, f]));

// ---------------------------------------------------------------------------

export function matchesStandard(c: { type: string; name: string }, m: MatchRule): boolean {
  if (m.channelType && m.channelType !== c.type) return false;
  if (m.nameContains && !c.name.toLowerCase().includes(m.nameContains.toLowerCase())) return false;
  return true;
}

// The more a standard narrows, the more it wins: a name exception beats the
// plain rules for its type, which beat an any-type standard. Ties keep list
// order.
function specificity(m: MatchRule): number {
  return (m.nameContains ? 2 : 0) + (m.channelType ? 1 : 0);
}

export function governingStandard(c: { type: string; name: string }, standards: Standard[]): Standard | null {
  let best: Standard | null = null;
  for (const s of standards) {
    if (!s.enabled || !matchesStandard(c, s.match)) continue;
    if (!best || specificity(s.match) > specificity(best.match)) best = s;
  }
  return best;
}

// The name the editor gives a standard: what it applies to, in words.
export function describeMatch(m: MatchRule, typeLabel: (t: string) => string): string {
  const base = m.channelType ? `${typeLabel(m.channelType)} campaigns` : "All campaigns";
  return m.nameContains ? `${base} named “${m.nameContains}”` : base;
}

export type FieldFailure = { key: string; label: string; expected: string | boolean; actual: string | boolean };

export type AdGroupFailure = {
  key: string;
  label: string;
  expected: string | boolean;
  total: number; // enabled ad groups checked
  offenders: Array<{ adGroupId: string; name: string; reason: string }>;
};

// An enforced setting that couldn't be judged, and why.
export type FieldUnverified = {
  key: string;
  label: string;
  expected: string | boolean;
  reason: "not_applicable" | "unknown" | "unavailable";
};

export type Verdict = "passed" | "error" | "review" | "unmatched";

export type CampaignVerdict = {
  campaignId: string;
  verdict: Verdict;
  standardId: string | null;
  standardName: string | null;
  failures: FieldFailure[];
  adGroupFailures: AdGroupFailure[];
  unverified: FieldUnverified[];
};

// Enum values that say "Google didn't tell us", not a real setting.
const UNKNOWN_ENUM = new Set(["", "UNKNOWN", "UNSPECIFIED", "UNAVAILABLE"]);

// The most specific enabled standard that matches governs the campaign. A
// definite mismatch is an error. Otherwise, if any enforced check couldn't be
// judged (not applicable to this campaign type, Google returned no real
// value, or the ad groups couldn't be loaded) the campaign needs review
// rather than passing on checks nobody ran.
//
// `adGroups` is every enabled ad group of the account, or null when they
// weren't loaded.
export function evaluateCampaign(
  c: CampaignSettings,
  standards: Standard[],
  adGroups: AdGroupHealth[] | null = null,
): CampaignVerdict {
  const std = governingStandard(c, standards);
  if (!std) {
    return {
      campaignId: c.campaignId,
      verdict: "unmatched",
      standardId: null,
      standardName: null,
      failures: [],
      adGroupFailures: [],
      unverified: [],
    };
  }
  const failures: FieldFailure[] = [];
  const unverified: FieldUnverified[] = [];
  for (const [key, expected] of Object.entries(std.campaignExpected)) {
    const field = FIELD_BY_KEY.get(key);
    if (!field) continue;
    if (field.notApplicableTo?.includes(c.type)) {
      unverified.push({ key, label: field.label, expected, reason: "not_applicable" });
      continue;
    }
    const actual = field.actual(c);
    if (field.type === "enum" && typeof actual === "string" && UNKNOWN_ENUM.has(actual)) {
      unverified.push({ key, label: field.label, expected, reason: "unknown" });
      continue;
    }
    if (actual !== expected) failures.push({ key, label: field.label, expected, actual });
  }

  const adGroupFailures: AdGroupFailure[] = [];
  const mine = adGroups?.filter((g) => g.campaignId === c.campaignId) ?? null;
  for (const [key, expected] of Object.entries(std.adGroupExpected)) {
    const field = AD_GROUP_FIELD_BY_KEY.get(key);
    if (!field) continue;
    if (!AD_GROUP_FIELD_TYPES.includes(c.type)) {
      unverified.push({ key, label: field.label, expected, reason: "not_applicable" });
      continue;
    }
    if (mine === null) {
      unverified.push({ key, label: field.label, expected, reason: "unavailable" });
      continue;
    }
    const offenders = mine.flatMap((g) => {
      const reason = field.offends(g, expected);
      return reason ? [{ adGroupId: g.adGroupId, name: g.name, reason }] : [];
    });
    if (offenders.length > 0) {
      adGroupFailures.push({ key, label: field.label, expected, total: mine.length, offenders });
    }
  }

  const failed = failures.length > 0 || adGroupFailures.length > 0;
  return {
    campaignId: c.campaignId,
    verdict: failed ? "error" : unverified.length > 0 ? "review" : "passed",
    standardId: std.id,
    standardName: std.name,
    failures,
    adGroupFailures,
    unverified,
  };
}

export type ComplianceSummary = {
  evaluated: number; // matched to a standard and judged: passed + errors
  passed: number;
  errors: number;
  review: number; // matched, but an enforced check couldn't be judged
  unmatched: number;
  compliancePct: number | null; // passed / evaluated (review is left out)
};

// Does any enabled standard check ad groups? If not, the audit skips loading
// them.
export function needsAdGroups(standards: Standard[]): boolean {
  return standards.some((s) => s.enabled && Object.keys(s.adGroupExpected).some((k) => AD_GROUP_FIELD_BY_KEY.has(k)));
}

export function evaluateCompliance(
  campaigns: CampaignSettings[],
  standards: Standard[],
  adGroups: AdGroupHealth[] | null = null,
): { verdicts: CampaignVerdict[]; summary: ComplianceSummary } {
  const verdicts = campaigns.map((c) => evaluateCampaign(c, standards, adGroups));
  const passed = verdicts.filter((v) => v.verdict === "passed").length;
  const errors = verdicts.filter((v) => v.verdict === "error").length;
  const review = verdicts.filter((v) => v.verdict === "review").length;
  const unmatched = verdicts.filter((v) => v.verdict === "unmatched").length;
  const evaluated = passed + errors;
  return {
    verdicts,
    summary: {
      evaluated,
      passed,
      errors,
      review,
      unmatched,
      compliancePct: evaluated > 0 ? passed / evaluated : null,
    },
  };
}
