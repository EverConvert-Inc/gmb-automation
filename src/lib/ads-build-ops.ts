// Turns a checked build plan into one Google Ads API v26 mutate request
// (GoogleAdsService.Mutate, REST JSON). Pure.
//
// Every operation is a create — nothing in an account is ever updated or
// removed (assertCreateOnly checks the finished list). Campaigns are always
// created PAUSED whatever the file says. New entities reference each other
// through temporary resource names (negative ids, unique across the
// request), which Google resolves within the one request. Operations are
// grouped by resource type, parents first (Google's mutate best practice).
//
// Every new campaign is pinned to what the file says and nothing more:
// AI Max off, and Google's automatically created headlines/descriptions
// and final URL expansion opted out (both default off for Search, sent
// anyway so a default change can't slip in).

import type { BuildPlan, PlanCampaign, PlanLocation } from "./ads-build-csv";
import type { RestErrorDetail } from "./google-ads-rest";

export type ResolvedLocation = { id: string; canonicalName: string; targetType: string };
export type Resolved = {
  // campaign name -> per plan location (same order): the Google location
  // for a place, null for a radius (it needs no lookup).
  locations: Map<string, Array<ResolvedLocation | null>>;
  // language as written in the file (lower-cased) -> language constant id
  languages: Map<string, { id: string; name: string }>;
  // campaign name -> budget name to create (unique in the account)
  budgetNames: Map<string, string>;
};

// What each operation creates, for reading Google's errors back to a row.
export type OpLabel = { row: number; campaign: string; what: string };

type Op = Record<string, unknown>;

// Whole cents, in micros (Google rejects amounts that aren't a multiple of
// the currency's smallest unit).
export const micros = (amount: number) => String(Math.round(amount * 100) * 10_000);

const MINUTE: Record<number, string> = { 0: "ZERO", 15: "FIFTEEN", 30: "THIRTY", 45: "FORTY_FIVE" };

export function locationLabel(l: PlanLocation, r: ResolvedLocation | null): string {
  if (l.kind === "radius") return `${l.radius} ${l.units === "MILES" ? "mi" : "km"} around ${l.lat}, ${l.lng}`;
  return r ? r.canonicalName.split(",").join(", ") : l.name;
}

export function buildOperations(
  customerId: string,
  plan: BuildPlan,
  resolved: Resolved,
): { operations: Op[]; labels: OpLabel[] } {
  const cid = customerId.replace(/-/g, "");
  let tempId = 0;
  const temp = (kind: string) => `customers/${cid}/${kind}/${--tempId}`;

  // One bucket per resource type, filled campaign by campaign, then joined
  // in dependency order.
  const buckets = {
    budgets: [] as Array<[Op, OpLabel]>,
    campaigns: [] as Array<[Op, OpLabel]>,
    campaignCriteria: [] as Array<[Op, OpLabel]>,
    adGroups: [] as Array<[Op, OpLabel]>,
    adGroupCriteria: [] as Array<[Op, OpLabel]>,
    ads: [] as Array<[Op, OpLabel]>,
  };

  for (const c of plan.campaigns) {
    const budget = temp("campaignBudgets");
    const campaign = temp("campaigns");
    const at = (row: number, what: string): OpLabel => ({ row, campaign: c.name, what });
    const criterion = (create: Op, label: OpLabel) =>
      buckets.campaignCriteria.push([{ campaignCriterionOperation: { create: { campaign, ...create } } }, label]);

    buckets.budgets.push([
      {
        campaignBudgetOperation: {
          create: {
            resourceName: budget,
            name: resolved.budgetNames.get(c.name) ?? c.name,
            amountMicros: micros(c.budget),
            deliveryMethod: "STANDARD",
            // Google's default is a shared budget; each campaign gets its own.
            explicitlyShared: false,
          },
        },
      },
      at(c.row, "budget"),
    ]);
    buckets.campaigns.push([{ campaignOperation: { create: campaignResource(c, campaign, budget) } }, at(c.row, "campaign")]);

    for (const lang of c.languages) {
      const l = resolved.languages.get(lang.toLowerCase());
      if (!l) throw new Error(`Language "${lang}" was not resolved`);
      criterion({ language: { languageConstant: `languageConstants/${l.id}` } }, at(c.row, `language ${l.name}`));
    }
    const locs = resolved.locations.get(c.name) ?? [];
    if (locs.length !== c.locations.length) throw new Error(`Locations for "${c.name}" were not all resolved`);
    c.locations.forEach((loc, i) => {
      const r = locs[i];
      if (loc.kind === "radius") {
        criterion(
          {
            proximity: {
              geoPoint: {
                latitudeInMicroDegrees: Math.round(loc.lat * 1e6),
                longitudeInMicroDegrees: Math.round(loc.lng * 1e6),
              },
              radius: loc.radius,
              radiusUnits: loc.units,
            },
          },
          at(loc.row, `location ${locationLabel(loc, null)}`),
        );
      } else {
        if (!r) throw new Error(`Location "${loc.name}" was not resolved`);
        criterion({ location: { geoTargetConstant: `geoTargetConstants/${r.id}` } }, at(loc.row, `location ${locationLabel(loc, r)}`));
      }
    });
    for (const s of c.schedule) {
      criterion(
        {
          adSchedule: {
            dayOfWeek: s.day,
            startHour: s.startHour,
            startMinute: MINUTE[s.startMinute],
            endHour: s.endHour,
            endMinute: MINUTE[s.endMinute],
          },
        },
        at(c.row, `ad schedule ${s.day.toLowerCase()}`),
      );
    }
    for (const n of c.negatives) {
      criterion({ negative: true, keyword: { text: n.text, matchType: n.match } }, at(n.row, `negative "${n.text}"`));
    }

    for (const g of c.adGroups) {
      const adGroup = temp("adGroups");
      buckets.adGroups.push([
        {
          adGroupOperation: {
            create: {
              resourceName: adGroup,
              name: g.name,
              campaign,
              status: g.status,
              type: "SEARCH_STANDARD",
              // Only Manual CPC reads an ad group bid; the reader drops it otherwise.
              ...(g.maxCpc !== null ? { cpcBidMicros: micros(g.maxCpc) } : {}),
            },
          },
        },
        at(g.row, `ad group "${g.name}"`),
      ]);
      for (const k of g.keywords) {
        buckets.adGroupCriteria.push([
          { adGroupCriterionOperation: { create: { adGroup, status: k.status, keyword: { text: k.text, matchType: k.match } } } },
          at(k.row, `keyword "${k.text}"`),
        ]);
      }
      for (const n of g.negatives) {
        buckets.adGroupCriteria.push([
          { adGroupCriterionOperation: { create: { adGroup, negative: true, keyword: { text: n.text, matchType: n.match } } } },
          at(n.row, `negative "${n.text}"`),
        ]);
      }
      for (const a of g.ads) {
        buckets.ads.push([
          {
            adGroupAdOperation: {
              create: {
                adGroup,
                status: a.status,
                ad: {
                  finalUrls: [a.finalUrl],
                  responsiveSearchAd: {
                    headlines: a.headlines.map((h) => ({ text: h.text, ...(h.pin ? { pinnedField: `HEADLINE_${h.pin}` } : {}) })),
                    descriptions: a.descriptions.map((d) => ({ text: d.text, ...(d.pin ? { pinnedField: `DESCRIPTION_${d.pin}` } : {}) })),
                    ...(a.path1 ? { path1: a.path1 } : {}),
                    ...(a.path2 ? { path2: a.path2 } : {}),
                  },
                },
              },
            },
          },
          at(a.row, `ad in "${g.name}"`),
        ]);
      }
    }
  }

  const ordered = [
    ...buckets.budgets,
    ...buckets.campaigns,
    ...buckets.campaignCriteria,
    ...buckets.adGroups,
    ...buckets.adGroupCriteria,
    ...buckets.ads,
  ];
  const operations = ordered.map(([op]) => op);
  assertCreateOnly(operations);
  return { operations, labels: ordered.map(([, l]) => l) };
}

function campaignResource(c: PlanCampaign, resourceName: string, campaignBudget: string): Op {
  const bidding =
    c.bidding === "MAXIMIZE_CONVERSIONS"
      ? { maximizeConversions: {} }
      : c.bidding === "MAXIMIZE_CLICKS"
        ? { targetSpend: {} }
        : { manualCpc: {} };
  return {
    resourceName,
    name: c.name,
    // Always paused: nothing a build creates can spend until someone
    // enables it in Google Ads.
    status: "PAUSED",
    advertisingChannelType: "SEARCH",
    campaignBudget,
    networkSettings: {
      targetGoogleSearch: c.networks.googleSearch,
      targetSearchNetwork: c.networks.searchPartners,
      targetContentNetwork: c.networks.display,
      targetPartnerSearchNetwork: false,
    },
    geoTargetTypeSetting: {
      positiveGeoTargetType: c.positiveGeo,
      negativeGeoTargetType: c.negativeGeo,
    },
    ...(c.finalUrlSuffix ? { finalUrlSuffix: c.finalUrlSuffix } : {}),
    aiMaxSetting: { enableAiMax: false },
    assetAutomationSettings: [
      { assetAutomationType: "TEXT_ASSET_AUTOMATION", assetAutomationStatus: "OPTED_OUT" },
      { assetAutomationType: "FINAL_URL_EXPANSION_TEXT_ASSET_AUTOMATION", assetAutomationStatus: "OPTED_OUT" },
    ],
    containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
    ...bidding,
  };
}

// The one rule that keeps the builder from touching anything that exists:
// every operation is `create`, never `update` or `remove`, and every
// resource it names is a new (temporary) one.
export function assertCreateOnly(operations: Op[]): void {
  for (const [i, op] of operations.entries()) {
    const kinds = Object.keys(op);
    if (kinds.length !== 1) throw new Error(`Operation ${i} has ${kinds.length} kinds`);
    const body = op[kinds[0]] as Record<string, unknown>;
    const keys = Object.keys(body);
    if (keys.length !== 1 || keys[0] !== "create") throw new Error(`Operation ${i} (${kinds[0]}) is not a create`);
    const rn = (body.create as { resourceName?: string }).resourceName;
    if (rn !== undefined && !/\/-\d+$/.test(rn)) throw new Error(`Operation ${i} names an existing resource (${rn})`);
  }
}

// "Georgia, United States" -> "Georgia,United States" (Google's canonical form).
export function canonicalLocationName(s: string): string {
  return s.split(",").map((p) => p.trim()).filter(Boolean).join(",");
}

export type GoogleIssue = { row: number | null; campaign: string | null; what: string | null; message: string };

// Google's errors -> the file rows they came from.
export function mapGoogleErrors(errors: RestErrorDetail[], labels: OpLabel[]): GoogleIssue[] {
  return errors.map((e) => {
    // The first path element is the operation ("mutate_operations" /
    // "operations" — Google's docs show both); its index is the op's.
    const idx = e.location?.fieldPathElements?.[0]?.index;
    const label = idx !== undefined ? labels[idx] : undefined;
    const policy = e.details?.policyViolationDetails?.externalPolicyName
      ?? e.details?.policyFindingDetails?.policyTopicEntries?.map((t) => t.topic).filter(Boolean).join(", ");
    const code = e.errorCode ? (Object.values(e.errorCode)[0] ?? null) : null;
    const trigger = e.trigger?.stringValue ? ` ("${e.trigger.stringValue}")` : "";
    const message = [policy ? `Policy: ${policy}.` : null, `${e.message ?? code ?? "Rejected"}${trigger}`, code && !e.message?.includes(code) ? `[${code}]` : null]
      .filter(Boolean)
      .join(" ");
    return { row: label?.row ?? null, campaign: label?.campaign ?? null, what: label?.what ?? null, message };
  });
}
