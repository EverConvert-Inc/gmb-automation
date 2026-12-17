// The campaign builder's Google Ads side (server-only): read what the plan
// needs from the live account, dry-run the whole build with Google
// (validateOnly — nothing is created), and create it in one all-or-nothing
// request. See ads-build-csv.ts (the file) and ads-build-ops.ts (the request).
//
// Safety, in order:
//   1. The file is checked in full; any error blocks.
//   2. The account must be a live, non-manager account, and no campaign in
//      the file may share a name with one already in it.
//   3. Google validates the exact request (validateOnly) — policy and every
//      field rule. Any error blocks.
//   4. Create re-runs 1–2 from the file itself and only proceeds if the
//      request is byte-identical to the one Google dry-ran and that was
//      shown (fingerprint), so what gets created is exactly what was
//      previewed. A campaign created in between fails the name check.
//   5. One mutate, partialFailure off: all of it is created or none of it.
//      Every operation is a create; campaigns are created PAUSED.

import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "./db/client";
import { oauthCredentials, ppcClients } from "./db/schema";
import { decryptString } from "./crypto";
import { hasErrors, parseBuildFile, planCounts, type BuildIssue, type BuildPlan } from "./ads-build-csv";
import {
  buildOperations,
  canonicalLocationName,
  mapGoogleErrors,
  type GoogleIssue,
  type OpLabel,
  type Resolved,
  type ResolvedLocation,
} from "./ads-build-ops";
import { bucketFor } from "./ads-reconciliation-auto";
import { GoogleAdsRestError, restAccessToken, restMutate, restSearch } from "./google-ads-rest";

export type BuildAccount = {
  customerId: string;
  name: string;
  currency: string;
  timeZone: string;
};

export type { GoogleIssue };

export type BiddingGoal = { name: string; category: string; taps: boolean };


export type BuildCheck = {
  plan: BuildPlan;
  counts: ReturnType<typeof planCounts>;
  operationCount: number;
  account: BuildAccount | null;
  // campaign name -> per plan location: Google's place, null for a radius
  locations: Record<string, Array<ResolvedLocation | null>>;
  languages: Record<string, string>; // language as written -> Google's name
  // Google's dry run: null = not run (the file has errors).
  google: { ok: boolean; issues: GoogleIssue[] } | null;
  // What Maximize conversions would bid on (the account's default goals).
  goals: BiddingGoal[] | null;
  fingerprint: string | null;
  ready: boolean; // nothing blocks a create
};

export type BuildResult =
  | { ok: true; campaigns: Array<{ name: string; id: string }>; operationCount: number }
  // unknown: Google never answered, so whether it was created is unknown.
  | { ok: false; error: string; check?: BuildCheck; unknown?: boolean };

// Google allows up to 10,000 operations in one mutate request; above that a
// build can't be all-or-nothing, so it is refused rather than split.
export const MAX_OPERATIONS = 10_000;

type Creds = { token: string; customerId: string; loginCustomerId: string | null };

async function credentials(clientId: string): Promise<Creds> {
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

const gaqlString = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

type Lookup = { account: BuildAccount; resolved: Resolved; issues: BuildIssue[]; goals: BiddingGoal[] | null };

async function lookup(creds: Creds, plan: BuildPlan): Promise<Lookup> {
  const { token, customerId, loginCustomerId } = creds;
  const search = (q: string) => restSearch(token, customerId, q, loginCustomerId);
  const issues: BuildIssue[] = [];

  const [customerRows, campaignRows, budgetRows, languageRows] = await Promise.all([
    search("SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.time_zone, customer.manager, customer.status FROM customer"),
    search("SELECT campaign.name FROM campaign WHERE campaign.status != 'REMOVED'"),
    search("SELECT campaign_budget.name FROM campaign_budget WHERE campaign_budget.status != 'REMOVED'"),
    search("SELECT language_constant.id, language_constant.code, language_constant.name, language_constant.targetable FROM language_constant"),
  ]);

  const cust = (customerRows[0]?.customer ?? {}) as { descriptiveName?: string; currencyCode?: string; timeZone?: string; manager?: boolean; status?: string };
  const account: BuildAccount = {
    customerId,
    name: cust.descriptiveName ?? customerId,
    currency: cust.currencyCode ?? "",
    timeZone: cust.timeZone ?? "",
  };
  if (cust.manager) issues.push({ row: null, level: "error", message: "This is a manager account — campaigns can only be created in a client account." });
  if (cust.status && cust.status !== "ENABLED") issues.push({ row: null, level: "error", message: `The Google Ads account is ${cust.status.toLowerCase()}, not enabled.` });

  // Names already in the account (case-insensitive — never create a
  // look-alike of an existing campaign).
  const existing = new Set(campaignRows.map((r) => String((r.campaign as { name?: string })?.name ?? "").toLowerCase()));
  for (const c of plan.campaigns) {
    if (existing.has(c.name.toLowerCase())) {
      issues.push({ row: c.row, level: "error", message: `A campaign named "${c.name}" already exists in this account. The builder only creates new campaigns.` });
    }
  }
  // Budgets get the campaign's name, made unique against the account's.
  const budgetTaken = new Set(budgetRows.map((r) => String((r.campaignBudget as { name?: string })?.name ?? "").toLowerCase()));
  const budgetNames = new Map<string, string>();
  for (const c of plan.campaigns) {
    let name = c.name;
    for (let n = 2; budgetTaken.has(name.toLowerCase()); n++) name = `${c.name} (${n})`;
    budgetTaken.add(name.toLowerCase());
    budgetNames.set(c.name, name);
  }

  // Languages: by code ("en") or name ("English").
  const languages = new Map<string, { id: string; name: string }>();
  const langs = languageRows.map((r) => r.languageConstant as { id?: string; code?: string; name?: string; targetable?: boolean });
  for (const c of plan.campaigns) {
    for (const l of c.languages) {
      const key = l.toLowerCase();
      if (languages.has(key)) continue;
      const hit = langs.find((x) => x.targetable !== false && (x.code?.toLowerCase() === key || x.name?.toLowerCase() === key));
      if (hit?.id) languages.set(key, { id: String(hit.id), name: hit.name ?? l });
      else issues.push({ row: c.row, level: "error", message: `Language "${l}" isn't one Google Ads can target.` });
    }
  }

  // Locations: a Google location id, or a name matched exactly against
  // Google's canonical names ("Kennesaw,Georgia,United States").
  const locations = new Map<string, Array<ResolvedLocation | null>>();
  const cache = new Map<string, ResolvedLocation[] | null>();
  for (const c of plan.campaigns) {
    const out: Array<ResolvedLocation | null> = [];
    for (const loc of c.locations) {
      if (loc.kind === "radius") {
        out.push(null);
        continue;
      }
      const raw = loc.name.trim();
      const key = /^\d+$/.test(raw) ? `id:${raw}` : `name:${canonicalLocationName(raw).toLowerCase()}`;
      if (!cache.has(key)) {
        const where = /^\d+$/.test(raw)
          ? `geo_target_constant.id = ${raw}`
          : `geo_target_constant.canonical_name = ${gaqlString(canonicalLocationName(raw))}`;
        const rows = await search(
          `SELECT geo_target_constant.id, geo_target_constant.canonical_name, geo_target_constant.target_type, geo_target_constant.status FROM geo_target_constant WHERE ${where}`,
        );
        const found = rows
          .map((r) => r.geoTargetConstant as { id?: string; canonicalName?: string; targetType?: string; status?: string })
          .filter((g) => g?.id && g.status === "ENABLED")
          .map((g) => ({ id: String(g.id), canonicalName: g.canonicalName ?? raw, targetType: g.targetType ?? "" }));
        cache.set(key, found.length ? found : null);
      }
      const found = cache.get(key);
      if (!found) {
        issues.push({ row: loc.row, level: "error", message: `Location "${raw}" wasn't found in Google's location list. Use Google's full name (e.g. "Kennesaw, Georgia, United States") or its location ID.` });
      } else if (found.length > 1) {
        issues.push({ row: loc.row, level: "error", message: `Location "${raw}" matches ${found.length} places (${found.map((f) => `${f.canonicalName} [${f.id}]`).join(", ")}). Use the location ID.` });
      } else out.push(found[0]);
    }
    locations.set(c.name, out);
  }

  // What Maximize conversions will bid on: primary, enabled actions whose
  // goal (category + origin) is biddable at account level — new campaigns
  // use the account-default goals. Best-effort: a failed read shows "unknown".
  let goals: BiddingGoal[] | null = null;
  try {
    const [goalRows, actionRows] = await Promise.all([
      search("SELECT customer_conversion_goal.category, customer_conversion_goal.origin, customer_conversion_goal.biddable FROM customer_conversion_goal"),
      search("SELECT conversion_action.name, conversion_action.type, conversion_action.category, conversion_action.origin, conversion_action.primary_for_goal FROM conversion_action WHERE conversion_action.status = 'ENABLED'"),
    ]);
    const biddable = new Set(
      goalRows
        .map((r) => r.customerConversionGoal as { category?: string; origin?: string; biddable?: boolean })
        .filter((g) => g?.biddable)
        .map((g) => `${g.category}|${g.origin}`),
    );
    goals = actionRows
      .map((r) => r.conversionAction as { name?: string; type?: string; category?: string; origin?: string; primaryForGoal?: boolean })
      .filter((a) => a?.primaryForGoal && biddable.has(`${a.category}|${a.origin}`))
      .map((a) => ({
        name: a.name ?? "",
        category: a.category ?? "",
        taps: bucketFor({ type: a.type ?? "", category: a.category ?? "", name: a.name, origin: a.origin }) === "taps",
      }))
      .sort((x, y) => x.name.localeCompare(y.name));
  } catch (e) {
    console.error("[campaign-build] conversion goal read failed:", e);
  }

  return { account, resolved: { locations, languages, budgetNames }, issues, goals };
}

const fingerprintOf = (customerId: string, operations: unknown[]) =>
  createHash("sha256").update(`${customerId}\n${JSON.stringify(operations)}`).digest("hex");

const record = <V>(m: Map<string, V>) => Object.fromEntries(m);

type Checked = { check: BuildCheck; creds: Creds | null; operations: Array<Record<string, unknown>> | null; labels: OpLabel[] };

// dryRun: have Google validate the request (Check). Create skips it: the
// real request is validated by Google the same way and is all-or-nothing,
// and every operation — dry runs included — counts against the daily API
// quota, so a build is dry-run once, not twice.
async function check(clientId: string, fileText: string, dryRun: boolean): Promise<Checked> {
  const plan = parseBuildFile(fileText);
  const counts = planCounts(plan);
  const base: BuildCheck = {
    plan,
    counts,
    operationCount: 0,
    account: null,
    locations: {},
    languages: {},
    google: null,
    goals: null,
    fingerprint: null,
    ready: false,
  };
  if (plan.campaigns.length === 0) return { check: base, creds: null, operations: null, labels: [] };

  const creds = await credentials(clientId);
  const l = await lookup(creds, plan);
  plan.issues.push(...l.issues);
  plan.issues.sort((a, b) => (a.level === b.level ? (a.row ?? 0) - (b.row ?? 0) : a.level === "error" ? -1 : 1));
  const result: BuildCheck = {
    ...base,
    account: l.account,
    locations: record(l.resolved.locations),
    languages: Object.fromEntries([...l.resolved.languages].map(([k, v]) => [k, v.name])),
    goals: l.goals,
  };
  if (hasErrors(plan)) return { check: result, creds, operations: null, labels: [] };

  const { operations, labels } = buildOperations(creds.customerId, plan, l.resolved);
  result.operationCount = operations.length;
  if (operations.length > MAX_OPERATIONS) {
    plan.issues.unshift({ row: null, level: "error", message: `This build is ${operations.length.toLocaleString("en-US")} operations — Google takes at most ${MAX_OPERATIONS.toLocaleString("en-US")} in one all-or-nothing request. Split the file.` });
    return { check: result, creds, operations: null, labels };
  }
  result.fingerprint = fingerprintOf(creds.customerId, operations);
  if (!dryRun) {
    result.ready = true;
    return { check: result, creds, operations, labels };
  }
  try {
    await restMutate(creds.token, creds.customerId, operations, { validateOnly: true, loginCustomerId: creds.loginCustomerId });
    result.google = { ok: true, issues: [] };
    result.ready = true;
  } catch (e) {
    if (!(e instanceof GoogleAdsRestError)) throw e;
    result.google = {
      ok: false,
      issues: e.errors.length ? mapGoogleErrors(e.errors, labels) : [{ row: null, campaign: null, what: null, message: e.message }],
    };
  }
  return { check: result, creds, operations, labels };
}

export async function checkBuild(clientId: string, fileText: string): Promise<BuildCheck> {
  return (await check(clientId, fileText, true)).check;
}

export async function createBuild(clientId: string, fileText: string, fingerprint: string): Promise<BuildResult> {
  // The same file, re-read and re-resolved against the account as it is now.
  // It must produce exactly the request that passed Google's dry run.
  const { check: c, creds, operations, labels } = await check(clientId, fileText, false);
  // A refused create hands back what it found, but never as ready: the
  // page has to run a fresh check (with Google's dry run) before creating.
  const notReady = { ...c, ready: false, fingerprint: null, google: null };
  if (!c.ready || !creds || !operations) return { ok: false, error: "The build no longer passes its checks — nothing was created.", check: notReady };
  if (c.fingerprint !== fingerprint) {
    return { ok: false, error: "The build changed since it was checked (the file or the account). Nothing was created — check it again.", check: notReady };
  }
  try {
    const res = await restMutate(creds.token, creds.customerId, operations, { validateOnly: false, loginCustomerId: creds.loginCustomerId });
    const campaigns: Array<{ name: string; id: string }> = [];
    let i = 0;
    for (const r of res.mutateOperationResponses ?? []) {
      const rn = r.campaignResult?.resourceName;
      if (rn) campaigns.push({ name: c.plan.campaigns[i++]?.name ?? "", id: rn.split("/").pop() ?? "" });
    }
    return { ok: true, campaigns, operationCount: operations.length };
  } catch (e) {
    // Google answered with an error: the request is all-or-nothing, so
    // nothing was created.
    if (e instanceof GoogleAdsRestError) {
      const msg = e.errors.length
        ? mapGoogleErrors(e.errors, labels).map((x) => (x.row ? `Row ${x.row}: ${x.message}` : x.message)).join(" · ")
        : e.message;
      return { ok: false, error: `Google rejected the build, so nothing was created: ${msg}` };
    }
    // No answer (network, timeout): Google may or may not have applied it.
    // A retry is safe either way — campaigns that now exist fail the
    // name check — but say so rather than claim either outcome.
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, unknown: true, error: `No answer from Google (${msg}), so it's unknown whether the build was created. Check the account in Google Ads before trying again — if the campaigns are there, a second try is refused.` };
  }
}
