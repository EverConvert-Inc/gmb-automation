// Turning reviewed search terms into negative-keyword operations. Pure.
//
// One exception to "create only", kept as narrow as it can be: undo. The
// app may remove a negative keyword it added itself — named by the exact
// resource name Google returned when it was created and recorded in
// ppc_negative_keyword_sends — and nothing else (buildRemoveOps).
//
// The same safety rule as the campaign builder: every operation is a
// create (assertCreateOnly) — the app can add a negative keyword and can
// never change or remove one, or anything else in the account. A negative
// that already exists in the place it's headed is skipped, because Google
// accepts duplicates silently (checked live) and they'd pile up.

import { assertCreateOnly } from "./ads-build-ops";
import { cleanKeyword, LIMITS } from "./ads-build-csv";
import { termWords, type Negative, type NegativeMatchType } from "./ads-negative-match";

export const NEGATIVE_LIMITS = { items: 500, operations: 5000 };

// Where the negatives go: on each term's own campaign(s), on its own ad
// group(s), or into one shared negative list.
export type NegativeDestination = { kind: "campaign" } | { kind: "ad_group" } | { kind: "list"; sharedSetId: string };

export type NegativeRequestItem = {
  text: string;
  matchType: NegativeMatchType;
  // The places the term ran — used by the campaign / ad group destinations.
  campaignIds: string[];
  adGroupIds: string[];
};

export type NegativeTarget =
  | { kind: "campaign"; campaignId: string }
  | { kind: "ad_group"; adGroupId: string; campaignId: string }
  | { kind: "list"; sharedSetId: string };

export type PlannedNegative = { text: string; matchType: NegativeMatchType; target: NegativeTarget; where: string };
export type SkippedNegative = { text: string; matchType: NegativeMatchType; where: string; reason: string };

// What the account has, read live at check time.
export type KnownPlaces = {
  campaigns: Map<string, { name: string }>;
  adGroups: Map<string, { name: string; campaignId: string }>;
  lists: Map<string, { name: string }>;
};

// Same characters Google rejects in any keyword; * is allowed in negatives.
const BAD_CHARS = /[@\\^,=!`<>[\]()%|?;~]/;

export function cleanNegativeText(raw: string): { text: string } | { error: string } {
  const text = cleanKeyword(raw);
  if (!text) return { error: "It's blank." };
  if (text.length > LIMITS.keywordChars) return { error: `It's over ${LIMITS.keywordChars} characters.` };
  if (text.split(" ").length > LIMITS.keywordWords) return { error: `It has more than ${LIMITS.keywordWords} words — use a shorter phrase.` };
  if (BAD_CHARS.test(text)) return { error: "It contains a character Google doesn't allow in keywords." };
  return { text };
}

const MATCH_LABEL: Record<NegativeMatchType, string> = { EXACT: "exact", PHRASE: "phrase", BROAD: "broad" };
export const matchLabel = (m: NegativeMatchType) => MATCH_LABEL[m];

const sameWords = (a: string, b: string) => termWords(a).join(" ") === termWords(b).join(" ");

function existsAt(existing: Negative[], text: string, matchType: NegativeMatchType, target: NegativeTarget): boolean {
  return existing.some((n) => {
    if (n.matchType !== matchType || !sameWords(n.text, text)) return false;
    if (target.kind === "campaign") return n.level === "campaign" && n.campaignId === target.campaignId;
    if (target.kind === "ad_group") return n.level === "ad_group" && n.adGroupId === target.adGroupId;
    return n.level === "list" && n.sharedSetId === target.sharedSetId;
  });
}

export function planNegatives(
  items: NegativeRequestItem[],
  destination: NegativeDestination,
  known: KnownPlaces,
  existing: Negative[],
): { planned: PlannedNegative[]; skipped: SkippedNegative[] } {
  const planned: PlannedNegative[] = [];
  const skipped: SkippedNegative[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const cleaned = cleanNegativeText(item.text);
    if ("error" in cleaned) {
      skipped.push({ text: item.text, matchType: item.matchType, where: "", reason: cleaned.error });
      continue;
    }
    const targets: Array<{ target: NegativeTarget; where: string } | { missing: string }> = [];
    if (destination.kind === "list") {
      const list = known.lists.get(destination.sharedSetId);
      targets.push(list ? { target: { kind: "list", sharedSetId: destination.sharedSetId }, where: `list ${list.name}` } : { missing: "That negative list isn't in this account any more." });
    } else if (destination.kind === "campaign") {
      if (item.campaignIds.length === 0) targets.push({ missing: "No campaign to add it to." });
      for (const id of new Set(item.campaignIds)) {
        const c = known.campaigns.get(id);
        targets.push(c ? { target: { kind: "campaign", campaignId: id }, where: `campaign ${c.name}` } : { missing: "Its campaign has been removed." });
      }
    } else {
      if (item.adGroupIds.length === 0) targets.push({ missing: "No ad group to add it to (Performance Max has none) — use the campaign or a list." });
      for (const id of new Set(item.adGroupIds)) {
        const g = known.adGroups.get(id);
        targets.push(g ? { target: { kind: "ad_group", adGroupId: id, campaignId: g.campaignId }, where: `ad group ${g.name}` } : { missing: "Its ad group has been removed." });
      }
    }
    for (const t of targets) {
      if ("missing" in t) {
        skipped.push({ text: cleaned.text, matchType: item.matchType, where: "", reason: t.missing });
        continue;
      }
      const key = JSON.stringify([termWords(cleaned.text).join(" "), item.matchType, t.target]);
      if (seen.has(key)) continue;
      seen.add(key);
      if (existsAt(existing, cleaned.text, item.matchType, t.target)) {
        skipped.push({ text: cleaned.text, matchType: item.matchType, where: t.where, reason: "Already a negative there." });
        continue;
      }
      planned.push({ text: cleaned.text, matchType: item.matchType, target: t.target, where: t.where });
    }
  }
  return { planned, skipped };
}

type Op = Record<string, unknown>;

export function buildNegativeOps(customerId: string, planned: PlannedNegative[]): Op[] {
  const cid = customerId.replace(/-/g, "");
  const ops: Op[] = planned.map((p) => {
    const keyword = { text: p.text, matchType: p.matchType };
    if (p.target.kind === "campaign") {
      return { campaignCriterionOperation: { create: { campaign: `customers/${cid}/campaigns/${p.target.campaignId}`, negative: true, keyword } } };
    }
    if (p.target.kind === "ad_group") {
      return { adGroupCriterionOperation: { create: { adGroup: `customers/${cid}/adGroups/${p.target.adGroupId}`, negative: true, keyword } } };
    }
    return { sharedCriterionOperation: { create: { sharedSet: `customers/${cid}/sharedSets/${p.target.sharedSetId}`, keyword } } };
  });
  assertCreateOnly(ops);
  assertNegativesOnly(ops);
  return ops;
}

// Belt and braces on top of create-only: the only things this module may
// create are negative keywords. A positive keyword, or any other resource,
// is a bug and must never reach Google.
export function assertNegativesOnly(ops: Op[]): void {
  for (const [i, op] of ops.entries()) {
    const kind = Object.keys(op)[0];
    const create = (op[kind] as { create?: Record<string, unknown> }).create ?? {};
    const kw = create.keyword as { text?: unknown; matchType?: unknown } | undefined;
    if (!kw || typeof kw.text !== "string" || !["EXACT", "PHRASE", "BROAD"].includes(String(kw.matchType))) {
      throw new Error(`Operation ${i} is not a keyword`);
    }
    if (kind === "sharedCriterionOperation") {
      if (typeof create.sharedSet !== "string") throw new Error(`Operation ${i} names no list`);
    } else if (kind === "campaignCriterionOperation" || kind === "adGroupCriterionOperation") {
      if (create.negative !== true) throw new Error(`Operation ${i} is not a negative`);
    } else {
      throw new Error(`Operation ${i} (${kind}) is not a negative keyword`);
    }
  }
}

export function plannedToNegative(p: PlannedNegative): Negative {
  return {
    level: p.target.kind,
    campaignId: p.target.kind === "list" ? "" : p.target.campaignId,
    adGroupId: p.target.kind === "ad_group" ? p.target.adGroupId : "",
    sharedSetId: p.target.kind === "list" ? p.target.sharedSetId : "",
    text: p.text,
    matchType: p.matchType,
  };
}

// ---------------------------------------------------------------------------
// Undo — removing negatives the app itself added
// ---------------------------------------------------------------------------

const RESOURCE_KINDS = {
  campaignCriteria: "campaignCriterionOperation",
  adGroupCriteria: "adGroupCriterionOperation",
  sharedCriteria: "sharedCriterionOperation",
} as const;
export type NegativeResourceKind = keyof typeof RESOURCE_KINDS;

// "customers/123/campaignCriteria/456~789" -> "campaignCriteria", only when
// it is a criterion of THIS account. Anything else is null.
export function negativeResourceKind(resourceName: string, customerId: string): NegativeResourceKind | null {
  const cid = customerId.replace(/-/g, "");
  const m = /^customers\/(\d+)\/(campaignCriteria|adGroupCriteria|sharedCriteria)\/\d+~\d+$/.exec(resourceName);
  return m && m[1] === cid ? (m[2] as NegativeResourceKind) : null;
}

// Remove operations for negatives the app created. `ownCreated` is the set
// of resource names recorded for the batch being undone; a name outside it,
// in another account, or that isn't a criterion, throws — nothing the app
// didn't add can ever be removed from here.
export function buildRemoveOps(customerId: string, resourceNames: string[], ownCreated: Set<string>): Op[] {
  const ops: Op[] = [];
  for (const rn of new Set(resourceNames)) {
    if (!ownCreated.has(rn)) throw new Error(`${rn} was not added by this batch`);
    const kind = negativeResourceKind(rn, customerId);
    if (!kind) throw new Error(`${rn} is not a negative keyword of this account`);
    ops.push({ [RESOURCE_KINDS[kind]]: { remove: rn } });
  }
  for (const [i, op] of ops.entries()) {
    const kinds = Object.keys(op);
    const body = op[kinds[0]] as Record<string, unknown>;
    if (kinds.length !== 1 || Object.keys(body).length !== 1 || typeof body.remove !== "string") {
      throw new Error(`Operation ${i} is not a single remove`);
    }
  }
  return ops;
}
