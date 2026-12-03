// Pure logic for Audit standards (/ads/standards, /ads/audit): the enforceable
// fields, how a campaign is matched to a standard, and how its live settings
// are scored against the enforced ones. No I/O.

import type { CampaignSettings } from "./queries-ads-dashboard";
import { channelReachable } from "./ads-channel-priority";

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
  hint?: string;
  group: "settings" | "networks" | "ai_max";
  type: "enum" | "bool";
  options?: { value: string; label: string }[];
  boolLabels?: [yes: string, no: string];
  // null = Google didn't give us a value we can judge.
  actual: (c: CampaignSettings) => string | boolean | null;
  // Campaign types the setting exists for (absent = every type). The editor
  // hides it elsewhere, and an existing standard that enforces it anyway
  // sends the campaign to "needs review" rather than a false error.
  appliesTo?: string[];
};

const ON_OFF: [string, string] = ["On", "Off"];

// Smart Bidding strategies. With any of them Google always uses the
// "Optimize" ad rotation, whatever the setting says (Google Ads Help 112876).
const SMART_BIDDING = new Set(["MAXIMIZE_CONVERSIONS", "TARGET_CPA", "MAXIMIZE_CONVERSION_VALUE", "TARGET_ROAS"]);

// The strategy as the Google Ads UI names it. For a standard Search campaign
// a CPA / ROAS target is an option inside Maximize conversions / conversion
// value (MaximizeConversions.target_cpa_micros), so the API reports
// MAXIMIZE_CONVERSIONS even when the UI says "Target CPA". Enhanced CPC was
// retired for Search/Display in 2025 and now behaves as Manual CPC. A
// portfolio Maximize strategy keeps its target on the portfolio, which isn't
// read here, so it can't be told apart: "".
export function effectiveBidding(b: {
  type: string;
  portfolio: boolean;
  targetCpaMicros: number;
  targetRoas: number;
}): string {
  if (b.type === "ENHANCED_CPC") return "MANUAL_CPC";
  if (b.type === "MAXIMIZE_CONVERSIONS") {
    if (b.targetCpaMicros > 0) return "TARGET_CPA";
    return b.portfolio ? "" : "MAXIMIZE_CONVERSIONS";
  }
  if (b.type === "MAXIMIZE_CONVERSION_VALUE") {
    if (b.targetRoas > 0) return "TARGET_ROAS";
    return b.portfolio ? "" : "MAXIMIZE_CONVERSION_VALUE";
  }
  return b.type;
}

// Campaign-level settings, each checked against the Google Ads API v25
// reference and the Google Ads Help Center (2026-12). Left out on purpose:
// budget delivery (Accelerated was removed in 2019 — everything is Standard),
// the Google Search network toggle (always on for Search), the YouTube
// network toggle (not a Search setting) and campaign-level broad match
// (retired into AI Max in 2026).
export const CAMPAIGN_FIELDS: EnforceableField[] = [
  {
    key: "biddingStrategy",
    label: "Bidding strategy",
    group: "settings",
    type: "enum",
    options: [
      { value: "MAXIMIZE_CONVERSIONS", label: "Maximize conversions (no target)" },
      { value: "TARGET_CPA", label: "Target CPA" },
      { value: "MAXIMIZE_CONVERSION_VALUE", label: "Maximize conversion value (no target)" },
      { value: "TARGET_ROAS", label: "Target ROAS" },
      { value: "TARGET_SPEND", label: "Maximize clicks" },
      { value: "TARGET_IMPRESSION_SHARE", label: "Target impression share" },
      { value: "MANUAL_CPC", label: "Manual CPC" },
    ],
    actual: (c) => c.biddingStrategy,
  },
  {
    key: "locationTargeting",
    label: "Location targeting",
    hint: "Who sees ads: people in the area, or also people only searching about it.",
    group: "settings",
    type: "enum",
    options: [
      { value: "PRESENCE", label: "Presence" },
      { value: "PRESENCE_OR_INTEREST", label: "Presence or interest" },
    ],
    actual: (c) => c.locationTargeting,
  },
  {
    key: "adServing",
    label: "Ad rotation",
    hint: "With Smart Bidding Google always optimizes, whatever this is set to.",
    group: "settings",
    type: "enum",
    options: [
      { value: "OPTIMIZE", label: "Optimize" },
      { value: "ROTATE_INDEFINITELY", label: "Rotate indefinitely" },
    ],
    actual: (c) => (SMART_BIDDING.has(c.biddingRaw) ? "OPTIMIZE" : c.adServing),
    appliesTo: ["SEARCH", "DISPLAY"],
  },
  {
    key: "budgetShared",
    label: "Shared budget",
    group: "settings",
    type: "bool",
    boolLabels: ["Uses one", "Own budget"],
    actual: (c) => c.budgetShared,
  },
  {
    key: "trackingTemplateSet",
    label: "Tracking template",
    hint: "Campaign's own, or inherited from the account.",
    group: "settings",
    type: "bool",
    boolLabels: ["Set", "Not set"],
    actual: (c) => c.trackingTemplate !== "",
  },
  {
    key: "finalUrlSuffixSet",
    label: "Final URL suffix",
    hint: "Campaign's own, or inherited from the account.",
    group: "settings",
    type: "bool",
    boolLabels: ["Set", "Not set"],
    actual: (c) => c.finalUrlSuffix !== "",
  },
  {
    key: "networkSearchPartners",
    label: "Search partners",
    hint: "Off if unchecked or capped at 0% in Channel prioritization. Includes YouTube search results.",
    group: "networks",
    type: "bool",
    boolLabels: ON_OFF,
    actual: (c) => (c.channels ? channelReachable(c.networks.searchPartners, c.channels.channels.partners) : c.networks.searchPartners),
    appliesTo: ["SEARCH"],
  },
  {
    key: "networkDisplay",
    label: "Display Network",
    hint: "Off if unchecked or capped at 0% in Channel prioritization.",
    group: "networks",
    type: "bool",
    boolLabels: ON_OFF,
    actual: (c) => (c.channels ? channelReachable(c.networks.display, c.channels.channels.display) : c.networks.display),
    appliesTo: ["SEARCH"],
  },
  {
    key: "aiMax",
    label: "AI Max",
    hint: "Keywords match like broad match while it's on.",
    group: "ai_max",
    type: "bool",
    boolLabels: ON_OFF,
    actual: (c) => c.aiMax,
    appliesTo: ["SEARCH"],
  },
  {
    key: "textCustomization",
    label: "Text customization",
    hint: "Google writes ad text; pinned headlines can be ignored.",
    group: "ai_max",
    type: "bool",
    boolLabels: ON_OFF,
    actual: (c) => c.textCustomization,
    appliesTo: ["SEARCH"],
  },
  {
    key: "finalUrlExpansion",
    label: "Final URL expansion",
    hint: "Google may send clicks to other pages on the site.",
    group: "ai_max",
    type: "bool",
    boolLabels: ON_OFF,
    actual: (c) => c.finalUrlExpansion,
    appliesTo: ["SEARCH"],
  },
];

export function fieldAppliesTo(f: { appliesTo?: string[] }, type: string): boolean {
  return !type || !f.appliesTo || f.appliesTo.includes(type);
}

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
  hint?: string;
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
    hint: "Google's guidance score; it doesn't decide whether an ad serves.",
    type: "enum",
    options: [
      { value: "AVERAGE", label: "Average+" },
      { value: "GOOD", label: "Good+" },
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

// not_live: paused or removed — only campaigns that can run are judged.
export type Verdict = "passed" | "error" | "review" | "unmatched" | "not_live";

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
  // Only what's live matters: a paused campaign's settings aren't judged.
  if (c.status !== "ENABLED") {
    return {
      campaignId: c.campaignId,
      verdict: "not_live",
      standardId: null,
      standardName: null,
      failures: [],
      adGroupFailures: [],
      unverified: [],
    };
  }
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
    if (!fieldAppliesTo(field, c.type)) {
      unverified.push({ key, label: field.label, expected, reason: "not_applicable" });
      continue;
    }
    const actual = field.actual(c);
    if (actual === null || (field.type === "enum" && typeof actual === "string" && UNKNOWN_ENUM.has(actual))) {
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
  notLive: number; // paused / removed — not judged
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
  const notLive = verdicts.filter((v) => v.verdict === "not_live").length;
  const evaluated = passed + errors;
  return {
    verdicts,
    summary: {
      evaluated,
      passed,
      errors,
      review,
      unmatched,
      notLive,
      compliancePct: evaluated > 0 ? passed / evaluated : null,
    },
  };
}
