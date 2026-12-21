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
// Every batch is recorded in ppc_negative_keyword_sends, with the resource
// name Google gave each negative it created. That record is what makes undo
// possible and safe: undoNegatives removes only those exact negatives —
// after reading each one live to confirm it is still the keyword the app
// added — and nothing else in the account.

import { createHash } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "./db/client";
import { oauthCredentials, ppcClients, ppcNegativeKeywordSends } from "./db/schema";
import { decryptString } from "./crypto";
import {
  buildNegativeOps,
  buildRemoveOps,
  negativeResourceKind,
  NEGATIVE_LIMITS,
  planNegatives,
  plannedToNegative,
  type KnownPlaces,
  type NegativeDestination,
  type NegativeTarget,
  type NegativeRequestItem,
  type PlannedNegative,
  type SkippedNegative,
} from "./ads-negative-ops";
import { GoogleAdsRestError, errorCodeName, restAccessToken, restMutate, restSearch, type RestErrorDetail } from "./google-ads-rest";
import { pullAccountNegatives, type RestCreds } from "./google-ads-search-terms";
import { insertNegatives, recomputeBlocked } from "./ppc-negatives-store";
import { termWords } from "./ads-negative-match";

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

// Did Google definitely apply nothing? Only a 4xx refusal says so. A 5xx,
// a timeout (408) or a rate limit (429) can arrive after the change was
// applied, so those — like a dropped connection — are "not known".
const definitelyRefused = (err: unknown): err is GoogleAdsRestError =>
  err instanceof GoogleAdsRestError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429;

// The resource name Google returned for operation i — its confirmation
// that the operation was applied.
const confirmedName = (res: { mutateOperationResponses?: Array<Record<string, { resourceName?: string } | undefined>> }, i: number): string | null =>
  Object.values(res.mutateOperationResponses?.[i] ?? {})[0]?.resourceName || null;

// One writer at a time per client for the stored negatives and the
// blocked stamps — the same lock the search-terms sync holds.
const lockClient = (tx: { execute: (q: ReturnType<typeof sql>) => Promise<unknown> }, clientId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ppc-search-terms:${clientId}`}))`);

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
  | {
      ok: true;
      created: NegativeLine[];
      refused: Array<NegativeLine & { message: string }>;
      skipped: SkippedNegative[];
      // Google neither confirmed nor refused these — check Google Ads.
      unconfirmed: NegativeLine[];
    }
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
    if (definitelyRefused(err)) return { ok: false, error: `Google refused the request, so nothing was added: ${err.message}` };
    return { ok: false, unknown: true, error: `No clear answer from Google (${stringifyError(err)}). The negatives may or may not have been added — check Google Ads before trying again.` };
  }
  const refusedAt = errorsByOp(partialErrors(res));
  const refused = d.planned.flatMap((p, i) => (refusedAt.has(i) ? [{ ...lineOf(p), message: refusedAt.get(i)! }] : []));
  // Created = Google returned its resource name. That name is also what
  // undo needs to remove exactly these and nothing else. An operation with
  // neither a name nor a refusal is not known either way, and is reported
  // as such rather than counted as created.
  const created: PlannedNegative[] = [];
  const unconfirmed: PlannedNegative[] = [];
  const recorded: RecordedNegative[] = [];
  d.planned.forEach((p, i) => {
    if (refusedAt.has(i)) return;
    const resourceName = confirmedName(res, i);
    if (!resourceName) return void unconfirmed.push(p);
    created.push(p);
    recorded.push({ ...lineOf(p), target: p.target, resourceName, undoneAt: null });
  });

  // They exist in Google Ads now. Recording that must not turn a success
  // into an error on screen, so failures here are logged, not thrown — the
  // next sync reads the negatives from Google anyway.
  try {
    await db.insert(ppcNegativeKeywordSends).values({
      ppcClientId: clientId,
      createdBy,
      requested: { destination, items },
      result: { created: recorded, refused, skipped: d.skipped } satisfies SendRecord,
    });
    await db.transaction(async (tx) => {
      await lockClient(tx, clientId);
      await insertNegatives(tx, clientId, created.map(plannedToNegative));
      await recomputeBlocked(tx, clientId);
    });
  } catch (err) {
    // The names are the only way to undo these, so they go in the log.
    console.error(
      `[negatives] created ${created.length} for ${clientId} but could not record them: ${stringifyError(err)} — ${JSON.stringify(recorded.map((r) => r.resourceName))}`,
    );
  }
  return { ok: true, created: created.map(lineOf), refused, skipped: d.skipped, unconfirmed: unconfirmed.map(lineOf) };
}

// ---------------------------------------------------------------------------
// History and undo
// ---------------------------------------------------------------------------

// One negative as recorded when it was created. resourceName is null only
// if Google's answer didn't carry one — that negative can't be undone here.
export type RecordedNegative = NegativeLine & { target?: NegativeTarget; resourceName: string | null; undoneAt: string | null; undoneBy?: string };
type SendRecord = { created: RecordedNegative[]; refused: unknown[]; skipped: unknown[] };

export type NegativeBatch = {
  id: string;
  createdAt: string;
  createdBy: string;
  items: Array<NegativeLine & { resourceName: string | null; undoneAt: string | null }>;
};

const HISTORY_BATCHES = 20;

export async function negativeHistory(clientId: string): Promise<NegativeBatch[]> {
  const rows = await db
    .select()
    .from(ppcNegativeKeywordSends)
    .where(eq(ppcNegativeKeywordSends.ppcClientId, clientId))
    .orderBy(desc(ppcNegativeKeywordSends.createdAt))
    .limit(HISTORY_BATCHES);
  return rows
    .map((r) => ({
      id: r.id,
      createdAt: r.createdAt.toISOString(),
      createdBy: r.createdBy,
      items: (((r.result as SendRecord | null)?.created ?? []) as RecordedNegative[]).map((c) => ({
        text: c.text,
        matchType: c.matchType,
        where: c.where,
        resourceName: c.resourceName ?? null,
        undoneAt: c.undoneAt ?? null,
      })),
    }))
    .filter((b) => b.items.length > 0);
}

export type UndoResult =
  | {
      ok: true;
      removed: NegativeLine[];
      // No longer in Google Ads (someone removed it there already).
      alreadyGone: NegativeLine[];
      // Left alone, with the reason.
      kept: Array<NegativeLine & { message: string }>;
    }
  | { ok: false; error: string; unknown?: boolean };

const LIVE_READ_BATCH = 500;
const quote = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

// Removes negatives this app added in one recorded batch: all of them, or
// the ones named. Each is read live first; one that is gone is marked gone,
// one that no longer matches what was added is left alone.
export async function undoNegatives(clientId: string, sendId: string, only: string[] | null, undoneBy: string): Promise<UndoResult> {
  const row = await db.query.ppcNegativeKeywordSends.findFirst({
    where: and(eq(ppcNegativeKeywordSends.id, sendId), eq(ppcNegativeKeywordSends.ppcClientId, clientId)),
  });
  if (!row) return { ok: false, error: "That batch isn't in this account's history." };
  const record = row.result as SendRecord;
  const wanted = (record.created ?? []).filter((c) => c.resourceName && !c.undoneAt && (!only || only.includes(c.resourceName)));
  if (wanted.length === 0) return { ok: false, error: "Nothing left to undo in that batch." };

  const creds = await credentials(clientId);
  // One entry per resource name, so results line up with operations.
  const seenNames = new Set<string>();
  const unique = wanted.filter((c) => !seenNames.has(c.resourceName!) && seenNames.add(c.resourceName!));
  const names = unique.map((c) => c.resourceName!);
  if (names.some((rn) => !negativeResourceKind(rn, creds.customerId))) {
    return { ok: false, error: "That batch names something that isn't a negative keyword of this account, so nothing was removed." };
  }

  // What each of those is in Google Ads right now. A removed criterion is
  // not returned, so "not found" below means it is already gone.
  type Live = { resourceName?: string; negative?: boolean; keyword?: { text?: string; matchType?: string } };
  const readLive = async (kind: string, resource: string, key: string, hasNegativeField: boolean): Promise<Live[]> => {
    const list = names.filter((rn) => negativeResourceKind(rn, creds.customerId) === kind);
    if (list.length === 0) return [];
    const status = resource === "shared_criterion" ? "" : ` AND ${resource}.status != 'REMOVED'`;
    const rows: Row[] = [];
    for (let i = 0; i < list.length; i += LIVE_READ_BATCH) {
      rows.push(
        ...(await search(
          creds,
          `SELECT ${resource}.resource_name, ${resource}.keyword.text, ${resource}.keyword.match_type${hasNegativeField ? `, ${resource}.negative` : ""}
           FROM ${resource} WHERE ${resource}.resource_name IN (${list.slice(i, i + LIVE_READ_BATCH).map(quote).join(", ")})${status}`,
        )),
      );
    }
    return rows.map((r) => (r[key] ?? {}) as Live);
  };
  const [campaign, adGroup, shared] = await Promise.all([
    readLive("campaignCriteria", "campaign_criterion", "campaignCriterion", true),
    readLive("adGroupCriteria", "ad_group_criterion", "adGroupCriterion", true),
    readLive("sharedCriteria", "shared_criterion", "sharedCriterion", false),
  ]);
  const live = new Map<string, Live>();
  for (const l of [...campaign, ...adGroup, ...shared]) if (l.resourceName) live.set(l.resourceName, l);

  const alreadyGone: RecordedNegative[] = [];
  const kept: Array<NegativeLine & { message: string }> = [];
  const toRemove: RecordedNegative[] = [];
  for (const c of unique) {
    const l = live.get(c.resourceName!);
    if (!l) {
      alreadyGone.push(c);
      continue;
    }
    const isShared = negativeResourceKind(c.resourceName!, creds.customerId) === "sharedCriteria";
    const same =
      termWords(str(l.keyword?.text)).join(" ") === termWords(c.text).join(" ") && str(l.keyword?.matchType) === c.matchType && (isShared || l.negative === true);
    if (same) toRemove.push(c);
    else kept.push({ ...lineOf2(c), message: "It no longer matches what was added here, so it was left alone." });
  }

  const removed: RecordedNegative[] = [];
  if (toRemove.length > 0) {
    const ops = buildRemoveOps(creds.customerId, toRemove.map((c) => c.resourceName!), new Set(names));
    let res;
    try {
      res = await restMutate(creds.token, creds.customerId, ops, { validateOnly: false, loginCustomerId: creds.loginCustomerId, partialFailure: true });
    } catch (err) {
      if (definitelyRefused(err)) return { ok: false, error: `Google refused the request, so nothing was removed: ${err.message}` };
      return { ok: false, unknown: true, error: `No clear answer from Google (${stringifyError(err)}). They may or may not have been removed — check Google Ads before trying again.` };
    }
    // Removed = Google named it in its answer. Anything else stays listed
    // as in place, so it can be tried again.
    const failedAt = errorsByOp(partialErrors(res));
    toRemove.forEach((c, i) => {
      if (failedAt.has(i)) kept.push({ ...lineOf2(c), message: failedAt.get(i)! });
      else if (confirmedName(res, i) === c.resourceName) removed.push(c);
      else kept.push({ ...lineOf2(c), message: "Google didn't confirm it was removed — check Google Ads, then try again." });
    });
  }

  // Record it. As with create, the change in Google Ads has happened; a
  // failure to record it is logged, never turned into an error on screen.
  try {
    const now = new Date().toISOString();
    const done = new Set([...removed, ...alreadyGone].map((c) => c.resourceName));
    if (done.size > 0) await db.transaction(async (tx) => {
      await lockClient(tx, clientId);
      // Mark them on the record as it is now, not as it was read above —
      // someone else may have undone other items of this batch meanwhile.
      const [fresh] = await tx.select().from(ppcNegativeKeywordSends).where(eq(ppcNegativeKeywordSends.id, sendId)).for("update");
      const current = (fresh?.result ?? record) as SendRecord;
      const next: SendRecord = {
        ...current,
        created: current.created.map((c) => (c.resourceName && !c.undoneAt && done.has(c.resourceName) ? { ...c, undoneAt: now, undoneBy } : c)),
      };
      await tx.update(ppcNegativeKeywordSends).set({ result: next }).where(eq(ppcNegativeKeywordSends.id, sendId));
      // Drop the stored copy of each (one row apiece), then re-stamp terms.
      for (const c of [...removed, ...alreadyGone]) {
        const t = c.target;
        if (!t) continue;
        await tx.execute(sql`
          delete from ppc_negative_keywords where id = (
            select id from ppc_negative_keywords
            where ppc_client_id = ${clientId} and level = ${t.kind} and match_type = ${c.matchType}
              and lower(keyword_text) = ${c.text.toLowerCase()}
              and google_ads_campaign_id = ${t.kind === "list" ? "" : t.campaignId}
              and ad_group_id = ${t.kind === "ad_group" ? t.adGroupId : ""}
              and shared_set_id = ${t.kind === "list" ? t.sharedSetId : ""}
            limit 1)`);
      }
      await recomputeBlocked(tx, clientId);
    });
  } catch (err) {
    console.error(`[negatives] removed ${removed.length} for ${clientId} but could not record it: ${stringifyError(err)}`);
  }
  return { ok: true, removed: removed.map(lineOf2), alreadyGone: alreadyGone.map(lineOf2), kept };
}

const lineOf2 = (c: NegativeLine): NegativeLine => ({ text: c.text, matchType: c.matchType, where: c.where });
