// Suggested standards (/ads/standards): what most of the agency's live
// campaigns of each type already have in common, offered as a starting
// rule set. Pure — the live pull is in the API route. Nothing is saved from
// here: "Use these rules" opens the editor pre-filled, and the operator
// saves (or not).
//
// A setting is suggested only when a clear majority of the campaigns where
// it can be read agree on one value; the campaigns that differ are listed,
// since those are exactly what the Audit would flag.

import type { CampaignSettings } from "./queries-ads-dashboard";
import { CAMPAIGN_FIELDS, CAMPAIGN_TYPES, fieldAppliesTo, type Expected, type Standard } from "./ads-standards";

// At least this share of readable campaigns must agree for a setting to be
// suggested, and at least this many campaigns of a type for any suggestion.
export const SUGGEST_MIN_AGREEMENT = 0.75;
export const SUGGEST_MIN_CAMPAIGNS = 3;

// Structure, not policy: whether a campaign shares a budget says how an
// account is organised, not a setting every campaign should match.
const NOT_SUGGESTED = new Set(["budgetShared"]);

export type SuggestedCampaign = CampaignSettings & { accountName: string };

export type SuggestedRule = {
  key: string;
  label: string;
  value: string | boolean;
  valueLabel: string;
  agree: number; // campaigns with the suggested value
  readable: number; // campaigns where the setting could be read
  outliers: Array<{ accountName: string; campaignName: string; valueLabel: string }>;
};

export type SuggestedStandard = {
  channelType: string;
  campaigns: number;
  accounts: number;
  rules: SuggestedRule[];
  // A plain (no name filter) standard for this type already exists.
  existingStandardId: string | null;
};

function valueLabel(key: string, v: string | boolean): string {
  const f = CAMPAIGN_FIELDS.find((x) => x.key === key);
  if (typeof v === "boolean") return v ? (f?.boolLabels?.[0] ?? "Yes") : (f?.boolLabels?.[1] ?? "No");
  return f?.options?.find((o) => o.value === v)?.label ?? v;
}

// Only values a rule can actually require: an enum value the editor offers,
// or a boolean. Anything else ("", UNKNOWN, a legacy strategy) can't be read.
function readable(key: string, v: string | boolean | null): v is string | boolean {
  if (v === null) return false;
  if (typeof v === "boolean") return true;
  const f = CAMPAIGN_FIELDS.find((x) => x.key === key);
  return Boolean(f?.options?.some((o) => o.value === v));
}

export function suggestStandards(campaigns: SuggestedCampaign[], existing: Standard[]): SuggestedStandard[] {
  // Running campaigns only: paused ones may be paused precisely because
  // they were set up differently.
  const live = campaigns.filter((c) => c.status === "ENABLED");
  const out: SuggestedStandard[] = [];
  for (const type of CAMPAIGN_TYPES) {
    const ofType = live.filter((c) => c.type === type);
    if (ofType.length < SUGGEST_MIN_CAMPAIGNS) continue;
    const rules: SuggestedRule[] = [];
    for (const f of CAMPAIGN_FIELDS) {
      if (NOT_SUGGESTED.has(f.key) || !fieldAppliesTo(f, type)) continue;
      const values = ofType
        .map((c) => ({ c, v: f.actual(c) }))
        .filter((x): x is { c: SuggestedCampaign; v: string | boolean } => readable(f.key, x.v));
      if (values.length < SUGGEST_MIN_CAMPAIGNS) continue;
      const counts = new Map<string, { v: string | boolean; n: number }>();
      for (const { v } of values) {
        const k = String(v);
        counts.set(k, { v, n: (counts.get(k)?.n ?? 0) + 1 });
      }
      const top = [...counts.values()].sort((a, b) => b.n - a.n)[0];
      if (top.n / values.length < SUGGEST_MIN_AGREEMENT) continue;
      rules.push({
        key: f.key,
        label: f.label,
        value: top.v,
        valueLabel: valueLabel(f.key, top.v),
        agree: top.n,
        readable: values.length,
        outliers: values
          .filter((x) => x.v !== top.v)
          .map((x) => ({ accountName: x.c.accountName, campaignName: x.c.name, valueLabel: valueLabel(f.key, x.v) })),
      });
    }
    if (rules.length === 0) continue;
    const plain = existing.find((s) => s.match.channelType === type && !s.match.nameContains);
    out.push({
      channelType: type,
      campaigns: ofType.length,
      accounts: new Set(ofType.map((c) => c.accountName)).size,
      rules,
      existingStandardId: plain?.id ?? null,
    });
  }
  return out;
}

// The editor's starting values for a suggestion.
export function suggestionToExpected(s: SuggestedStandard): Expected {
  return Object.fromEntries(s.rules.map((r) => [r.key, r.value]));
}
