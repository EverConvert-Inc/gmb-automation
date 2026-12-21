// Sending reviewed search terms to Google Ads as negative keywords — the
// second (and only other) place the app writes to Google Ads, after the
// campaign builder, and under the same rules:
//
//   - Create only. Every operation adds a negative keyword; nothing is ever
//     changed or removed (assertCreateOnly + assertNegativesOnly).
//   - Check first. "check" reads the account live, drops anything that is
//     already a negative where it's headed, and has Google dry-run the
//     exact request (validateOnly — nothing is applied).
//   - Create sends only what was checked. It re-derives the request from
//     the same input and refuses unless it is byte-identical to the one
//     Google dry-ran (fingerprint).
//   - Google's refusals are left out, never retried differently: the
//     request runs with partialFailure, and each refusal is reported with
//     its reason.
//   - A shared list is only offered if this account can add to it. Lists
//     owned by a manager account and shared across clients are refused by
//     Google from here (checked live), and the app never writes to them.
//
// Every batch is recorded in ppc_negative_keyword_sends.

import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "./db/client";
import { oauthCredentials, ppcClients, ppcNegativeKeywordSends } from "./db/schema";
import { decryptString } from "./crypto";
import {
  buildNegativeOps,
  NEGATIVE_LIMITS,
  planNegatives,
  plannedToNegative,
  type KnownPlaces,
  type NegativeDestination,
  type NegativeRequestItem,
  type PlannedNegative,
  type SkippedNegative,
} from "./ads-negative-ops";
import { GoogleAdsRestError, errorCodeName, restAccessToken, restMutate, restSearch, type RestErrorDetail } from "./google-ads-rest";
import { pullAccountNegatives, type RestCreds } from "./google-ads-search-terms";
import { insertNegatives, recomputeBlocked } from "./ppc-negatives-store";

type Row = Record<string, Record<string, unknown> | undefined>;
const str = (v: unknown) => (v == null ? "" : String(v));

function stringifyError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

async function credentials(clientId: string): Promise<RestCreds> {
  const client = await db.query.ppcClients.findFirst({ where: eq(ppcClients.id, clientId) });
  if (!client?.googleAdsOauthTokenId || !client.googleAdsCustomerId) throw new Error("This account isn't linked to Google Ads.");
  const cred = await db.query.oauthCredentials.findFirst({ where: eq(oauthCredentials.id, client.googleAdsOauthTokenId) });
  if (!cred) throw new Error("The Google Ads login for this account is missing — reconnect it.");
  return {
    token: await restAccessToken(decryptString(cred.refreshTokenEncrypted)),
    customerId: client.googleAdsCustomerId.replace(/-/g, ""),
    loginCustomerId: client.googleAdsLoginCustomerId,
  };
}

const search = async (creds: RestCreds, q: string) => (await restSearch(creds.token, creds.customerId, q, creds.loginCustomerId)) as Row[];

// Google's errors for a partial-failure request, by operation index.
function errorsByOp(errors: RestErrorDetail[]): Map<number, string> {
  const out = new Map<number, string>();
  for (const e of errors) {
    const idx = e.location?.fieldPathElements?.[0]?.index;
    if (idx === undefined) continue;
    const code = errorCodeName(e);
    const policy = e.details?.policyViolationDetails?.externalPolicyName;
    const message = policy ? `Google policy: ${policy}` : (e.message ?? code ?? "Refused by Google");
    if (!out.has(idx)) out.set(idx, message);
  }
  return out;
}

const partialErrors = (res: { partialFailureError?: { details?: Array<{ errors?: RestErrorDetail[] }> } }) =>
  res.partialFailureError?.details?.flatMap((d) => d.errors ?? []) ?? [];

// ---------------------------------------------------------------------------
// Where negatives can go
// ---------------------------------------------------------------------------

export type NegativeListOption = {
  sharedSetId: string;
  name: string;
  campaigns: number;
  accountLevel: boolean;
  // False when Google refuses additions from this account (a list owned by
  // a manager account) — shown, but not selectable.
  canAdd: boolean;
};

export async function negativeDestinations(clientId: string): Promise<{ lists: NegativeListOption[] }> {
  const creds = await credentials(clientId);
  const [sets, links, accountLists] = await Promise.all([
    search(
      creds,
      `SELECT shared_set.id, shared_set.name, shared_set.type FROM shared_set
       WHERE shared_set.type IN ('NEGATIVE_KEYWORDS', 'ACCOUNT_LEVEL_NEGATIVE_KEYWORDS') AND shared_set.status = 'ENABLED'`,
    ),
    search(
      creds,
      `SELECT campaign.id, shared_set.id FROM campaign_shared_set
       WHERE shared_set.type = 'NEGATIVE_KEYWORDS' AND campaign_shared_set.status = 'ENABLED' AND campaign.status != 'REMOVED'`,
    ),
    search(
      creds,
      `SELECT customer_negative_criterion.negative_keyword_list.shared_set FROM customer_negative_criterion
       WHERE customer_negative_criterion.type = 'NEGATIVE_KEYWORD_LIST'`,
    ),
  ]);
  if (sets.length === 0) return { lists: [] };
  const linkCount = new Map<string, number>();
  for (const l of links) linkCount.set(str(l.sharedSet?.id), (linkCount.get(str(l.sharedSet?.id)) ?? 0) + 1);
  const accountLevel = new Set(
    accountLists.map((r) => str((r.customerNegativeCriterion?.negativeKeywordList as { sharedSet?: unknown } | undefined)?.sharedSet).split("/").pop() ?? ""),
  );
  // One dry-run add per list tells which lists this account may add to.
  // validateOnly: Google checks it and applies nothing.
  const probe = sets.map((s) => ({
    sharedCriterionOperation: {
      create: {
        sharedSet: `customers/${creds.customerId}/sharedSets/${str(s.sharedSet?.id)}`,
        keyword: { text: "everconvert list access check", matchType: "EXACT" },
      },
    },
  }));
  const res = await restMutate(creds.token, creds.customerId, probe, { validateOnly: true, loginCustomerId: creds.loginCustomerId, partialFailure: true });
  const refused = errorsByOp(partialErrors(res));
  return {
    lists: sets
      .map((s, i) => {
        const sharedSetId = str(s.sharedSet?.id);
        const isAccount = accountLevel.has(sharedSetId) || str(s.sharedSet?.type) === "ACCOUNT_LEVEL_NEGATIVE_KEYWORDS";
        return {
          sharedSetId,
          name: str(s.sharedSet?.name),
          campaigns: linkCount.get(sharedSetId) ?? 0,
          accountLevel: isAccount,
          canAdd: !refused.has(i),
        };
      })
      .sort((a, b) => Number(b.canAdd) - Number(a.canAdd) || a.name.localeCompare(b.name)),
  };
}

// ---------------------------------------------------------------------------
// Check and create
// ---------------------------------------------------------------------------

export type NegativeLine = { text: string; matchType: PlannedNegative["matchType"]; where: string };

export type NegativesCheck = {
  // What will be created if Create is pressed.
  willCreate: NegativeLine[];
  // Left out before asking Google: already a negative there, bad text…
  skipped: SkippedNegative[];
  // Left out because Google's dry run refused them.
  refused: Array<NegativeLine & { message: string }>;
  fingerprint: string | null;
  ready: boolean;
  error: string | null;
};

const lineOf = (p: PlannedNegative): NegativeLine => ({ text: p.text, matchType: p.matchType, where: p.where });

const gaqlIds = (ids: string[]) => ids.filter((id) => /^\d+$/.test(id)).join(", ");

type Derived = { creds: RestCreds; planned: PlannedNegative[]; skipped: SkippedNegative[]; operations: Array<Record<string, unknown>>; fingerprint: string };

// Everything "check" and "create" share: read the account live, plan, build.
async function derive(clientId: string, items: NegativeRequestItem[], destination: NegativeDestination): Promise<Derived> {
  const creds = await credentials(clientId);
  const adGroupIds = gaqlIds([...new Set(items.flatMap((i) => i.adGroupIds))]);
  const [campaignRows, adGroupRows, account] = await Promise.all([
    search(creds, `SELECT campaign.id, campaign.name FROM campaign WHERE campaign.status != 'REMOVED'`),
    destination.kind === "ad_group" && adGroupIds
      ? search(
          creds,
          `SELECT ad_group.id, ad_group.name, campaign.id FROM ad_group
           WHERE ad_group.id IN (${adGroupIds}) AND ad_group.status != 'REMOVED' AND campaign.status != 'REMOVED'`,
        )
      : Promise.resolve([] as Row[]),
    // The account's negatives as they are right now, not the stored copy:
    // the duplicate check must not miss one added in Google Ads today.
    pullAccountNegatives(creds),
  ]);
  const known: KnownPlaces = {
    campaigns: new Map(campaignRows.map((r) => [str(r.campaign?.id), { name: str(r.campaign?.name) }])),
    adGroups: new Map(adGroupRows.map((r) => [str(r.adGroup?.id), { name: str(r.adGroup?.name), campaignId: str(r.campaign?.id) }])),
    lists: new Map(account.lists.map((l) => [l.sharedSetId, { name: l.name }])),
  };
  const { planned, skipped } = planNegatives(items, destination, known, account.negatives);
  if (planned.length > NEGATIVE_LIMITS.operations) {
    throw new Error(`That is ${planned.length} negatives in one go — the limit is ${NEGATIVE_LIMITS.operations}. Send fewer at a time.`);
  }
  const operations = buildNegativeOps(creds.customerId, planned);
  const fingerprint = createHash("sha256").update(`${creds.customerId}\n${JSON.stringify(operations)}`).digest("hex");
  return { creds, planned, skipped, operations, fingerprint };
}

export async function checkNegatives(clientId: string, items: NegativeRequestItem[], destination: NegativeDestination): Promise<NegativesCheck> {
  const d = await derive(clientId, items, destination);
  if (d.planned.length === 0) {
    return { willCreate: [], skipped: d.skipped, refused: [], fingerprint: null, ready: false, error: null };
  }
  const res = await restMutate(d.creds.token, d.creds.customerId, d.operations, {
    validateOnly: true,
    loginCustomerId: d.creds.loginCustomerId,
    partialFailure: true,
  });
  const refusedAt = errorsByOp(partialErrors(res));
  const willCreate = d.planned.filter((_, i) => !refusedAt.has(i)).map(lineOf);
  return {
    willCreate,
    skipped: d.skipped,
    refused: d.planned.flatMap((p, i) => (refusedAt.has(i) ? [{ ...lineOf(p), message: refusedAt.get(i)! }] : [])),
    fingerprint: d.fingerprint,
    ready: willCreate.length > 0,
    error: null,
  };
}

export type NegativesResult =
  | { ok: true; created: NegativeLine[]; refused: Array<NegativeLine & { message: string }>; skipped: SkippedNegative[] }
  // changed: the account or the selection differs from what was checked.
  // unknown: Google gave no answer, so it isn't known whether they exist.
  | { ok: false; error: string; changed?: boolean; unknown?: boolean };

export async function createNegatives(
  clientId: string,
  items: NegativeRequestItem[],
  destination: NegativeDestination,
  fingerprint: string,
  createdBy: string,
): Promise<NegativesResult> {
  const d = await derive(clientId, items, destination);
  if (d.fingerprint !== fingerprint) {
    return { ok: false, changed: true, error: "The account changed since this was checked (or the selection did). Check again before creating." };
  }
  if (d.operations.length === 0) return { ok: false, error: "Nothing to create." };
  let res;
  try {
    res = await restMutate(d.creds.token, d.creds.customerId, d.operations, {
      validateOnly: false,
      loginCustomerId: d.creds.loginCustomerId,
      partialFailure: true,
    });
  } catch (err) {
    // A refusal from Google means nothing was applied; anything else (a
    // timeout, a dropped connection) means it isn't known.
    if (err instanceof GoogleAdsRestError) return { ok: false, error: `Google refused the request, so nothing was added: ${err.message}` };
    return { ok: false, unknown: true, error: `No answer from Google (${stringifyError(err)}). The negatives may or may not have been added — check Google Ads before trying again.` };
  }
  const refusedAt = errorsByOp(partialErrors(res));
  const created = d.planned.filter((_, i) => !refusedAt.has(i));
  const refused = d.planned.flatMap((p, i) => (refusedAt.has(i) ? [{ ...lineOf(p), message: refusedAt.get(i)! }] : []));

  // They exist in Google Ads now. Recording that must not turn a success
  // into an error on screen, so failures here are logged, not thrown — the
  // next sync reads the negatives from Google anyway.
  try {
    await db.insert(ppcNegativeKeywordSends).values({
      ppcClientId: clientId,
      createdBy,
      requested: { destination, items },
      result: { created: created.map(lineOf), refused, skipped: d.skipped },
    });
    await db.transaction(async (tx) => {
      await insertNegatives(tx, clientId, created.map(plannedToNegative));
      await recomputeBlocked(tx, clientId);
    });
  } catch (err) {
    console.error(`[negatives] created ${created.length} for ${clientId} but could not record them: ${stringifyError(err)}`);
  }
  return { ok: true, created: created.map(lineOf), refused, skipped: d.skipped };
}
