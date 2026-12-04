import { and, asc, eq, isNotNull } from "drizzle-orm";
import { pullFormSubmissionCount } from "./callrail";
import { daysAgoIsoEastern, yesterdayIsoEastern } from "./date-utils";
import { db } from "./db/client";
import { ppcCallrailTagCategories, ppcClients } from "./db/schema";
import {
  reconcile,
  type ReconRow,
  type ReconSource,
  type ReconSummary,
} from "./ads-reconciliation";
import { getConversionAudit } from "./queries-ads-dashboard";
import { getCallQualityByClientReport } from "./queries-call-quality";
import { getMappingsForClient } from "./queries-google-ads-reconciliation-mappings";
import { stringifyError } from "./leads/sync";
import { compareAccount, googleBuckets, type Comparison, type GoogleBuckets } from "./ads-reconciliation-auto";

export type ReconciliationResult =
  | {
      ok: true;
      rows: ReconRow[];
      summary: ReconSummary;
      // Non-fatal: the form-submission count couldn't be read (no CallRail
      // company linked, or the API call failed). The other rows still stand.
      formError: string | null;
    }
  | { ok: false; error: string };

const EMPTY_SUMMARY: ReconSummary = { mapped: 0, match: 0, watch: 0, mismatch: 0 };

// Reconcile one PPC client's Google Ads conversion counts against the CallRail
// source metrics each action is mapped to, over [from, to] (Eastern dates).
// Sources are only fetched when a mapping actually needs them, so an account
// with no form mapping never makes the form call, etc.
export async function getReconciliationForClient(
  clientId: string,
  from: string,
  to: string,
): Promise<ReconciliationResult> {
  const mappings = (await getMappingsForClient(clientId)).filter((m) => m.enabled);
  if (mappings.length === 0) {
    return { ok: true, rows: [], summary: EMPTY_SUMMARY, formError: null };
  }

  const needForms = mappings.some((m) => m.source === "callrail_form_submissions");
  const needCalls = mappings.some(
    (m) => m.source === "callrail_first_time_calls" || m.source === "callrail_good_leads",
  );

  // Ads side: per-action conversions in the window (live). Reuses the same
  // conversion-audit pull the Audit tab uses, keyed by action id.
  const audit = await getConversionAudit(clientId, { from, to }, null);
  if (!audit.ok) return { ok: false, error: audit.error };
  const adsByActionId: Record<string, number> = {};
  for (const a of audit.audit.actions) adsByActionId[a.id] = a.conversions;

  const callrail: Record<ReconSource, number> = {
    callrail_first_time_calls: 0,
    callrail_good_leads: 0,
    callrail_form_submissions: 0,
  };
  let formError: string | null = null;

  await Promise.all([
    (async () => {
      if (!needCalls) return;
      // PPC+PMax only (GMB excluded) — the same channels /ppc's "Phone calls"
      // counts, so these line up with what the Ads account can be credited.
      const report = await getCallQualityByClientReport({ from, to });
      const rowFor = (channel: "PPC" | "PMax") =>
        report.clients[channel]?.find((r) => r.clientId === clientId);
      const ppc = rowFor("PPC");
      const pmax = rowFor("PMax");
      callrail.callrail_first_time_calls =
        (ppc?.firstTimeCalls ?? 0) + (pmax?.firstTimeCalls ?? 0);
      callrail.callrail_good_leads = (ppc?.real ?? 0) + (pmax?.real ?? 0);
    })(),
    (async () => {
      if (!needForms) return;
      const [client] = await db
        .select({ companyId: ppcClients.callrailCompanyId })
        .from(ppcClients)
        .where(eq(ppcClients.id, clientId));
      if (!client?.companyId) {
        formError = "No CallRail company linked to this client, so form submissions can't be counted.";
        return;
      }
      try {
        callrail.callrail_form_submissions = await pullFormSubmissionCount(
          client.companyId,
          from,
          to,
        );
      } catch (e) {
        formError = stringifyError(e);
      }
    })(),
  ]);

  const { rows, summary } = reconcile(mappings, { adsByActionId, callrail });
  return { ok: true, rows, summary, formError };
}

export type ConversionActionOption = { id: string; name: string; conversions: number };

export type ConversionActionOptions =
  | { ok: true; actions: ConversionActionOption[] }
  | { ok: false; error: string };

// The account's conversion actions (last 30 days) for the mapping editor's
// dropdown — the same live pull, trimmed to id/name/recent conversions.
export async function getConversionActionOptions(clientId: string): Promise<ConversionActionOptions> {
  const to = yesterdayIsoEastern();
  const from = daysAgoIsoEastern(30);
  const audit = await getConversionAudit(clientId, { from, to }, null);
  if (!audit.ok) return { ok: false, error: audit.error };
  const actions = audit.audit.actions
    .map((a) => ({ id: a.id, name: a.name || a.id, conversions: a.conversions }))
    .sort((a, b) => b.conversions - a.conversions || a.name.localeCompare(b.name));
  return { ok: true, actions };
}

// ---- Automatic reconciliation (no mappings needed) -------------------------

export type AutoGoogleSide =
  | { ok: true; google: GoogleBuckets; forms: number | null; formError: string | null }
  | { ok: false; error: string };

// Google's side for one account — its counted conversions sorted into calls /
// forms / signed / taps (live, via the conversion audit) — plus CallRail's
// form-submission count (live, company-wide). CallRail calls and signed cases
// come from the synced data and are read once for all accounts by the page.
export async function getAutoReconGoogleSide(clientId: string, from: string, to: string): Promise<AutoGoogleSide> {
  const [audit, [client]] = await Promise.all([
    getConversionAudit(clientId, { from, to }, null),
    db.select({ companyId: ppcClients.callrailCompanyId }).from(ppcClients).where(eq(ppcClients.id, clientId)),
  ]);
  if (!audit.ok) return { ok: false, error: audit.error };
  let forms: number | null = null;
  let formError: string | null = null;
  if (client?.companyId) {
    try {
      forms = await pullFormSubmissionCount(client.companyId, from, to);
    } catch (e) {
      formError = stringifyError(e);
    }
  }
  return { ok: true, google: googleBuckets(audit.audit.actions), forms, formError };
}

// CallRail first-time calls, the junk-tagged among them, and signed cases per
// account for the window, PPC + PMax (GMB excluded) — one read for every account.
export async function getCallrailByAccount(
  from: string,
  to: string,
): Promise<Record<string, { calls: number; junk: number; signed: number }>> {
  const report = await getCallQualityByClientReport({ from, to });
  const out: Record<string, { calls: number; junk: number; signed: number }> = {};
  for (const ch of ["PPC", "PMax"] as const) {
    for (const r of report.clients[ch] ?? []) {
      const cur = out[r.clientId] ?? { calls: 0, junk: 0, signed: 0 };
      cur.calls += r.firstTimeCalls ?? 0;
      cur.junk += r.junk ?? 0;
      cur.signed += r.real ?? 0;
      out[r.clientId] = cur;
    }
  }
  return out;
}

export type ReconAccount = {
  id: string;
  name: string;
  hasCallrail: boolean;
  junkTags: string[]; // CallRail tags the client's tag setup marks junk
  trackerFilters: string[]; // tracker-name filters for its PPC calls (GMB ones removed)
  gmbCountedAsPpc: boolean; // GMB trackers in the filters with no GMB filter
  sharesCallrailWith: string[]; // other accounts on the same CallRail company
};

// Every active PPC account with Google Ads, with what decides its CallRail side.
// Accounts sharing one CallRail company are told apart only by tracker names.
export async function getReconAccounts(): Promise<ReconAccount[]> {
  const [accounts, junkRows] = await Promise.all([
    db
      .select({
        id: ppcClients.id,
        name: ppcClients.name,
        companyId: ppcClients.callrailCompanyId,
        trackerFilters: ppcClients.signedCaseNameFilters,
        gmbFilters: ppcClients.gmbCallrailNameFilters,
      })
      .from(ppcClients)
      .where(and(eq(ppcClients.isActive, true), isNotNull(ppcClients.googleAdsCustomerId)))
      .orderBy(asc(ppcClients.name)),
    db
      .select({ clientId: ppcCallrailTagCategories.ppcClientId, tag: ppcCallrailTagCategories.callrailTagName })
      .from(ppcCallrailTagCategories)
      .where(eq(ppcCallrailTagCategories.rollup, "junk")),
  ]);
  const junkTags = new Map<string, string[]>();
  for (const t of junkRows) junkTags.set(t.clientId, [...(junkTags.get(t.clientId) ?? []), t.tag]);
  return accounts.map((a) => ({
    id: a.id,
    name: a.name,
    hasCallrail: Boolean(a.companyId),
    junkTags: junkTags.get(a.id) ?? [],
    trackerFilters: a.trackerFilters.filter((f) => !a.gmbFilters.some((g) => g.toLowerCase() === f.toLowerCase())),
    gmbCountedAsPpc: a.gmbFilters.length === 0 && a.trackerFilters.some((f) => /gmb|gbp/i.test(f)),
    sharesCallrailWith: a.companyId
      ? accounts.filter((o) => o.id !== a.id && o.companyId === a.companyId).map((o) => o.name)
      : [],
  }));
}

export type ReconReportRow =
  | { id: string; name: string; ok: true; rows: Comparison[] }
  | { id: string; name: string; ok: false; error: string };

// The whole reconciliation for [from, to], server-side (the Slack alert) —
// the same comparison the page runs in the browser, a few accounts at a time.
export async function getReconciliationReport(from: string, to: string, concurrency = 4): Promise<ReconReportRow[]> {
  const [accounts, callrail] = await Promise.all([getReconAccounts(), getCallrailByAccount(from, to)]);
  const out: ReconReportRow[] = [];
  const queue = [...accounts];
  const worker = async () => {
    for (let a = queue.shift(); a; a = queue.shift()) {
      try {
        const side = await getAutoReconGoogleSide(a.id, from, to);
        if (!side.ok) {
          out.push({ id: a.id, name: a.name, ok: false, error: side.error });
          continue;
        }
        const cr = callrail[a.id];
        const rows = compareAccount(side.google, {
          calls: a.hasCallrail ? (cr?.calls ?? 0) : null,
          junk: a.hasCallrail ? (cr?.junk ?? 0) : null,
          hasJunkTags: a.junkTags.length > 0,
          signed: a.hasCallrail ? (cr?.signed ?? 0) : null,
          forms: a.hasCallrail ? side.forms : null,
        });
        out.push({ id: a.id, name: a.name, ok: true, rows });
      } catch (e) {
        out.push({ id: a.id, name: a.name, ok: false, error: stringifyError(e) });
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return out.sort((x, y) => x.name.localeCompare(y.name));
}

