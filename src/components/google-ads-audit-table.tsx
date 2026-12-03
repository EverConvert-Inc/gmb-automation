"use client";

import { Fragment, useRef, useState } from "react";
import { fetchJson } from "@/lib/fetch-json";
import { channelReachable, describeChannel } from "@/lib/ads-channel-priority";
import Link from "next/link";
import { ChevronRight, Search } from "lucide-react";
import { AdminSelect } from "@/components/leads/admin-select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/form";
import { cn } from "@/lib/utils";
import type { CampaignSettings } from "@/lib/queries-ads-dashboard";
import { InfoTooltip } from "@/components/ui/info-tooltip";
import { CAMPAIGN_FIELDS, type AdGroupHealth, type CampaignVerdict, type ComplianceSummary, type FieldUnverified, type Verdict } from "@/lib/ads-standards";
import { enumLabel, money0, statusRank } from "@/lib/google-ads-format";

const TH = "whitespace-nowrap px-3 py-2 text-left text-xs font-medium uppercase tracking-wide text-muted-foreground";
const TD = "px-3 py-2";
const COLS = 9;

function fmtValue(v: string | boolean, key?: string): string {
  const f = key ? CAMPAIGN_FIELDS.find((x) => x.key === key) : undefined;
  if (typeof v === "boolean") return v ? (f?.boolLabels?.[0] ?? "Yes") : (f?.boolLabels?.[1] ?? "No");
  return f?.options?.find((o) => o.value === v)?.label ?? enumLabel(v);
}

// What actually reaches each channel: its Networks checkbox AND not capped
// at 0% in Channel prioritization. The tooltip shows both, with where the
// channel settings come from.
function NetworkPills({ c }: { c: CampaignSettings }) {
  const ch = c.channels?.channels;
  const items: [string, boolean][] = [
    ["Partners", channelReachable(c.networks.searchPartners, ch?.partners)],
    ["Display", channelReachable(c.networks.display, ch?.display)],
  ];
  const source = c.channels
    ? { budget: "this campaign's budget", account: "account default", default: "Google default — nothing saved" }[c.channels.source]
    : null;
  const title = [
    `Search partners: checkbox ${c.networks.searchPartners ? "on" : "off"}${ch ? ` · ${describeChannel(ch.partners)}` : ""}`,
    `Display Network: checkbox ${c.networks.display ? "on" : "off"}${ch ? ` · ${describeChannel(ch.display)}` : ""}`,
    ch ? `Google Search: ${describeChannel(ch.search)}` : "Channel prioritization not read",
    source ? `Channel settings from: ${source}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  // Plain words instead of struck-through tags: what the campaign reaches
  // beyond Google Search.
  const extra = items.filter(([, on]) => on).map(([label]) => label);
  return (
    <span className="whitespace-nowrap" title={title}>
      {extra.length === 0 ? "Search only" : `+ ${extra.join(", ")}`}
    </span>
  );
}

function StatusBadge({ status }: { status: string }) {
  const enabled = status === "ENABLED";
  return (
    <span
      className={cn(
        "rounded-full px-1.5 py-px text-[9px] font-medium uppercase tracking-wide",
        enabled ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" : "bg-muted text-muted-foreground",
      )}
    >
      {enumLabel(status)}
    </span>
  );
}

function VerdictBadge({ verdict }: { verdict: CampaignVerdict["verdict"] }) {
  const map = {
    passed: ["bg-emerald-500/10 text-emerald-700 dark:text-emerald-400", "Pass"],
    error: ["bg-red-500/10 text-red-700 dark:text-red-400", "Error"],
    review: ["bg-amber-500/10 text-amber-700 dark:text-amber-400", "Needs review"],
    unmatched: ["bg-muted text-muted-foreground", "Unmatched"],
    not_live: ["bg-muted text-muted-foreground", "Not live"],
  } as const;
  const [cls, label] = map[verdict];
  return <span className={cn("rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide", cls)}>{label}</span>;
}

const VERDICT_FILTERS: Array<{ value: "all" | Verdict; label: string }> = [
  { value: "all", label: "All results" },
  { value: "error", label: "Error" },
  { value: "review", label: "Needs review" },
  { value: "passed", label: "Pass" },
  { value: "unmatched", label: "Unmatched" },
];

// Ordering inside each account. Default: running campaigns first (a paused
// campaign's settings matter less), problems first within them, then name.
const SORTS = [
  { value: "status", label: "Enabled first" },
  { value: "issues", label: "Problems first" },
  { value: "budget", label: "Budget, high to low" },
  { value: "name", label: "Name A–Z" },
] as const;
type SortKey = (typeof SORTS)[number]["value"];

const VERDICT_RANK: Record<string, number> = { error: 0, review: 1, passed: 2, unmatched: 3, not_live: 4 };

function sortCampaigns(
  list: CampaignSettings[],
  verdicts: Map<string, CampaignVerdict> | null,
  sort: SortKey,
): CampaignSettings[] {
  const status = (c: CampaignSettings) => statusRank(c.status);
  const verdict = (c: CampaignSettings) => VERDICT_RANK[verdicts?.get(c.campaignId)?.verdict ?? "unmatched"] ?? 3;
  const byName = (a: CampaignSettings, b: CampaignSettings) => a.name.localeCompare(b.name);
  return [...list].sort((a, b) => {
    if (sort === "name") return byName(a, b);
    if (sort === "budget") return (b.dailyBudget ?? -1) - (a.dailyBudget ?? -1) || byName(a, b);
    if (sort === "issues") return verdict(a) - verdict(b) || status(a) - status(b) || byName(a, b);
    return status(a) - status(b) || verdict(a) - verdict(b) || byName(a, b);
  });
}


function unverifiedReason(u: FieldUnverified, type: string): string {
  if (u.reason === "not_applicable") return `doesn't apply to ${enumLabel(type)}`;
  if (u.reason === "unavailable") return "ad groups couldn't be loaded";
  return "couldn't be read from Google Ads";
}

const MAX_OFFENDERS = 8;

// "Excellent ×2, Poor ×1" from each enabled RSA's ad strength.
function strengthList(strengths: string[]): string {
  const counts = new Map<string, number>();
  for (const s of strengths) counts.set(s, (counts.get(s) ?? 0) + 1);
  return [...counts.entries()].map(([s, n]) => `${enumLabel(s)} ×${n}`).join(", ");
}

const BID_LABEL = new Map(CAMPAIGN_FIELDS.find((f) => f.key === "biddingStrategy")?.options?.map((o) => [o.value, o.label]));
const bidLabel = (v: string) => BID_LABEL.get(v)?.replace(" (no target)", "") ?? enumLabel(v);

function locationLabel(v: string): string {
  if (v === "PRESENCE") return "Presence";
  if (v === "PRESENCE_OR_INTEREST") return "Presence or interest";
  return v ? enumLabel(v) : "—";
}

function trackingTitle(c: CampaignSettings): string {
  const template = c.trackingSource
    ? `Tracking template (${c.trackingSource}): ${c.trackingTemplate}`
    : "No tracking template at campaign or account level";
  const suffix = c.finalUrlSuffixSource
    ? `Final URL suffix (${c.finalUrlSuffixSource}): ${c.finalUrlSuffix}`
    : "No final URL suffix at campaign or account level";
  return `${template}\n${suffix}\nAd group, ad and keyword overrides aren't read.`;
}

function aiMaxLabel(c: CampaignSettings): string {
  if (c.type !== "SEARCH" || c.aiMax === null) return "—";
  if (!c.aiMax) return "Off";
  const extras = [c.textCustomization && "text", c.finalUrlExpansion && "URL exp."].filter(Boolean);
  return extras.length ? `On (${extras.join(", ")})` : "On";
}

const EMPTY_SUMMARY: ComplianceSummary = {
  evaluated: 0,
  passed: 0,
  errors: 0,
  review: 0,
  unmatched: 0,
  notLive: 0,
  compliancePct: null,
};
const LOAD_ALL_CONCURRENCY = 4;

type Breakdown =
  | { state: "loading" }
  | { state: "error"; error: string }
  | {
      state: "done";
      campaigns: CampaignSettings[];
      verdicts: CampaignVerdict[];
      summary: ComplianceSummary;
      adGroupError: string | null;
      adGroups: AdGroupHealth[] | null;
      aiMaxError: string | null;
      channelsError: string | null;
    };

export function GoogleAdsAuditTable({ accounts }: { accounts: Array<{ id: string; name: string }> }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [openDetails, setOpenDetails] = useState<Set<string>>(new Set());
  const [data, setData] = useState<Record<string, Breakdown>>({});
  const [query, setQuery] = useState("");
  const [verdictFilter, setVerdictFilter] = useState<"all" | Verdict>("all");
  // Live campaigns by default — paused ones aren't judged, so they're hidden
  // until asked for.
  const [showPaused, setShowPaused] = useState(false);
  const [sort, setSort] = useState<SortKey>("status");
  const [loadingAll, setLoadingAll] = useState(false);
  // Accounts already requested, so a toggle during "Load all" can't double-fetch.
  const requested = useRef<Set<string>>(new Set());

  async function load(id: string) {
    if (requested.current.has(id)) return;
    requested.current.add(id);
    setData((p) => ({ ...p, [id]: { state: "loading" } }));
    try {
      const json = await fetchJson<{
        campaigns?: CampaignSettings[];
        verdicts?: CampaignVerdict[];
        summary?: ComplianceSummary;
        adGroupError?: string | null;
        adGroups?: AdGroupHealth[] | null;
        aiMaxError?: string | null;
        channelsError?: string | null;
        error?: string;
      }>(`/api/ads/audit?clientId=${encodeURIComponent(id)}`);
      setData((p) => ({
        ...p,
        [id]: {
          state: "done",
          campaigns: json.campaigns ?? [],
          verdicts: json.verdicts ?? [],
          summary: json.summary ?? EMPTY_SUMMARY,
          adGroupError: json.adGroupError ?? null,
          adGroups: json.adGroups ?? null,
          aiMaxError: json.aiMaxError ?? null,
          channelsError: json.channelsError ?? null,
        },
      }));
    } catch (e) {
      // A failed account can be retried by collapsing and expanding it again.
      requested.current.delete(id);
      setData((p) => ({ ...p, [id]: { state: "error", error: e instanceof Error ? e.message : String(e) } }));
    }
  }

  function toggle(id: string) {
    const willOpen = !open.has(id);
    setOpen((prev) => {
      const next = new Set(prev);
      if (willOpen) next.add(id);
      else next.delete(id);
      return next;
    });
    if (willOpen) void load(id);
  }

  // Loads every account (a few at a time — each is a live Google Ads query)
  // and opens them all, so the filters work across the whole portfolio.
  async function loadAll() {
    setLoadingAll(true);
    setOpen(new Set(accounts.map((a) => a.id)));
    const queue = accounts.map((a) => a.id);
    const worker = async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) await load(id);
    };
    await Promise.all(Array.from({ length: LOAD_ALL_CONCURRENCY }, worker));
    setLoadingAll(false);
  }

  function toggleDetails(id: string) {
    setOpenDetails((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const q = query.trim().toLowerCase();
  const filtering = q !== "" || verdictFilter !== "all";
  function campaignVisible(c: CampaignSettings, v: CampaignVerdict | undefined): boolean {
    if (q && !c.name.toLowerCase().includes(q)) return false;
    if (!showPaused && c.status !== "ENABLED") return false;
    if (verdictFilter !== "all" && v?.verdict !== verdictFilter) return false;
    return true;
  }
  const loadedCount = accounts.filter((a) => data[a.id]?.state === "done").length;
  const pausedCount = accounts.reduce((n, a) => {
    const d = data[a.id];
    return n + (d?.state === "done" ? d.summary.notLive : 0);
  }, 0);

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 border-b p-3">
        <div className="relative w-full sm:w-64">
          <Search
            aria-hidden
            className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search campaigns"
            aria-label="Search campaigns"
            className="pl-8"
          />
        </div>
        <div className="w-full sm:w-44">
          <AdminSelect
            value={verdictFilter}
            onChange={(e) => setVerdictFilter(e.target.value as "all" | Verdict)}
            aria-label="Filter by compliance"
          >
            {VERDICT_FILTERS.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label}
              </option>
            ))}
          </AdminSelect>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={showPaused}
          onClick={() => setShowPaused((v) => !v)}
          className="inline-flex h-9 items-center gap-2 rounded-md border bg-background px-3 text-sm hover:bg-muted/50"
        >
          <span
            aria-hidden
            className={cn(
              "relative inline-block h-4 w-7 rounded-full transition-colors",
              showPaused ? "bg-brand" : "bg-muted-foreground/30",
            )}
          >
            <span
              className={cn(
                "absolute top-0.5 h-3 w-3 rounded-full bg-background shadow transition-all",
                showPaused ? "left-3.5" : "left-0.5",
              )}
            />
          </span>
          Show paused{pausedCount > 0 && ` (${pausedCount})`}
        </button>
        <div className="w-full sm:w-44">
          <AdminSelect value={sort} onChange={(e) => setSort(e.target.value as SortKey)} aria-label="Sort campaigns">
            {SORTS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </AdminSelect>
        </div>
        <span className="text-xs text-muted-foreground">
          {loadedCount} of {accounts.length} accounts loaded
          {filtering && loadedCount < accounts.length && " · filters apply to loaded accounts"}
        </span>
        <Button
          variant="outline"
          size="sm"
          className="ml-auto"
          onClick={() => void loadAll()}
          disabled={loadingAll || loadedCount === accounts.length}
        >
          {loadingAll ? "Loading…" : "Load all accounts"}
        </Button>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
        <thead className="border-b">
          <tr>
            <th className={cn(TH, "pl-4")}>Campaign</th>
            <th className={TH}>
              <InfoTooltip label="Compliance" aria-label="What compliance means">
                Whether a live campaign matches the rules set for its type on Standards.
              </InfoTooltip>
            </th>
            <th className={TH}>Bidding</th>
            <th className={TH}>Budget</th>
            <th className={TH}>Location</th>
            <th className={TH}>Networks</th>
            <th className={TH}>AI Max</th>
            <th className={TH}>Rotation</th>
            <th className={cn(TH, "pr-4")}>Tracking</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {accounts.map((a) => {
            const isOpen = open.has(a.id);
            const d = data[a.id];
            const verdictMap = d?.state === "done" ? new Map(d.verdicts.map((v) => [v.campaignId, v])) : null;
            const shown =
              d?.state === "done"
                ? sortCampaigns(
                    d.campaigns.filter((c) => campaignVisible(c, verdictMap?.get(c.campaignId))),
                    verdictMap,
                    sort,
                  )
                : [];
            // While filtering, a loaded account with nothing matching drops out
            // so the table reads as "where are the problems".
            if (filtering && d?.state === "done" && shown.length === 0) return null;
            return (
              <Fragment key={a.id}>
                <tr className="cursor-pointer bg-muted/20 hover:bg-muted/40" onClick={() => toggle(a.id)}>
                  <td colSpan={COLS} className={cn(TD, "pl-4 font-medium")}>
                    <span className="inline-flex items-center gap-2">
                      <ChevronRight className={cn("h-3.5 w-3.5 text-muted-foreground transition-transform", isOpen && "rotate-90")} />
                      {a.name}
                      {d?.state === "done" && (
                        <span className="text-xs font-normal text-muted-foreground">
                          {d.summary.evaluated + d.summary.review === 0
                            ? `· ${d.campaigns.length - d.summary.notLive} live campaigns · no standards matched`
                            : `· ${d.summary.compliancePct === null ? "nothing judged yet" : `${Math.round(d.summary.compliancePct * 100)}% compliant`} · ${d.summary.passed} pass · ${d.summary.errors} error${d.summary.review > 0 ? ` · ${d.summary.review} needs review` : ""} · ${d.summary.unmatched} unmatched`}
                          {d.summary.notLive > 0 && ` · ${d.summary.notLive} paused (not checked${showPaused ? "" : ", hidden"})`}
                        </span>
                      )}
                    </span>
                  </td>
                </tr>
                {isOpen && d?.state === "done" && d.adGroupError && (
                  <tr><td colSpan={COLS} className="px-3 py-2 pl-10 text-xs text-amber-700 dark:text-amber-400">Ad-group checks couldn&apos;t run for this account: {d.adGroupError}</td></tr>
                )}
                {isOpen && d?.state === "done" && d.channelsError && (
                  <tr><td colSpan={COLS} className="px-3 py-2 pl-10 text-xs text-amber-700 dark:text-amber-400">Channel prioritization couldn&apos;t be read for this account (Networks shows the checkboxes only): {d.channelsError}</td></tr>
                )}
                {isOpen && d?.state === "done" && d.aiMaxError && (
                  <tr><td colSpan={COLS} className="px-3 py-2 pl-10 text-xs text-amber-700 dark:text-amber-400">AI Max settings couldn&apos;t be read for this account: {d.aiMaxError}</td></tr>
                )}
                {isOpen && d?.state === "loading" && (
                  <tr><td colSpan={COLS} className="px-3 py-2 pl-10 text-xs text-muted-foreground">Loading settings…</td></tr>
                )}
                {isOpen && d?.state === "error" && (
                  <tr><td colSpan={COLS} className="px-3 py-2 pl-10 text-xs text-red-700 dark:text-red-400">{d.error}</td></tr>
                )}
                {isOpen && d?.state === "done" && d.campaigns.length === 0 && (
                  <tr><td colSpan={COLS} className="px-3 py-2 pl-10 text-xs text-muted-foreground">No active campaigns.</td></tr>
                )}
                {isOpen && d?.state === "done" && d.campaigns.length > 0 && shown.length === 0 && (
                  <tr><td colSpan={COLS} className="px-3 py-2 pl-10 text-xs text-muted-foreground">No campaigns match the filters.</td></tr>
                )}
                {isOpen &&
                  d?.state === "done" &&
                  shown.map((c) => {
                    const v = verdictMap?.get(c.campaignId);
                    // Every judged campaign opens: failures, unchecked rules, and
                    // what the ad-group checks actually read — so a pass can be
                    // verified, not just trusted.
                    const myGroups = d.adGroups?.filter((g) => g.campaignId === c.campaignId) ?? null;
                    const hasDetails = v?.verdict === "passed" || v?.verdict === "error" || v?.verdict === "review";
                    const showDetails = hasDetails && openDetails.has(c.campaignId);
                    return (
                      <Fragment key={c.campaignId}>
                        <tr
                          className={cn("hover:bg-muted/30", hasDetails && "cursor-pointer")}
                          onClick={hasDetails ? () => toggleDetails(c.campaignId) : undefined}
                        >
                          <td className={cn(TD, "min-w-[15rem] pl-10")}>
                            <span className="inline-flex items-start gap-1.5">
                              <ChevronRight
                                className={cn(
                                  "mt-1 h-3 w-3 shrink-0 text-muted-foreground transition-transform",
                                  showDetails && "rotate-90",
                                  !hasDetails && "invisible",
                                )}
                              />
                              <span>
                                {c.name}
                                {/* Type and status sit under the name to keep the table
                                    inside the page width. */}
                                <span className="mt-0.5 flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-muted-foreground">
                                  {enumLabel(c.type)}
                                  <StatusBadge status={c.status} />
                                </span>
                              </span>
                            </span>
                          </td>
                          <td className={TD}>{v ? <VerdictBadge verdict={v.verdict} /> : "—"}</td>
                          <td className={cn(TD, "text-muted-foreground")}><span className="whitespace-nowrap">{bidLabel(c.biddingStrategy || c.biddingRaw)}</span>
                            {!c.biddingStrategy && <div className="text-[10px]">portfolio strategy</div>}</td>
                          <td className={cn(TD, "whitespace-nowrap tabular-nums")}>
                            {c.dailyBudget === null ? "—" : `${money0(c.dailyBudget)}/day`}
                            {c.budgetShared && <span className="ml-1 text-[10px] text-muted-foreground">shared</span>}
                          </td>
                          <td className={cn(TD, "whitespace-nowrap text-muted-foreground")}>{locationLabel(c.locationTargeting)}</td>
                          <td className={cn(TD, "text-muted-foreground")}>{c.type === "SEARCH" ? <NetworkPills c={c} /> : "—"}</td>
                          <td className={cn(TD, "whitespace-nowrap text-muted-foreground")}>{aiMaxLabel(c)}</td>
                          <td className={cn(TD, "text-muted-foreground")}>{c.type === "SEARCH" || c.type === "DISPLAY" ? enumLabel(c.adServing) : "—"}</td>
                          <td
                            className={cn(TD, "whitespace-nowrap pr-4 text-muted-foreground")}
                            title={trackingTitle(c)}
                          >
                            {c.trackingSource ? `Set (${c.trackingSource})` : "Not set"}
                            {/* The suffix value is per campaign (e.g. loc=fayetteville), so it's
                                shown, not judged — a copied-over value from another campaign is
                                only visible by reading it. */}
                            {c.finalUrlSuffix && (
                              <div className="max-w-[14rem] truncate text-[10px]">
                                suffix: {c.finalUrlSuffix}
                                {c.finalUrlSuffixSource === "account" && " (account)"}
                              </div>
                            )}
                          </td>
                        </tr>
                        {showDetails && v && (
                          <tr
                            className={
                              v.verdict === "error"
                                ? "bg-red-500/[0.03]"
                                : v.verdict === "review"
                                  ? "bg-amber-500/[0.03]"
                                  : "bg-muted/20"
                            }
                          >
                            <td className={TD} />
                            <td colSpan={COLS - 1} className="space-y-1 px-3 py-2 pl-10 text-xs">
                              {v.verdict === "passed" && (
                                <div className="text-muted-foreground">
                                  Matches every rule in {v.standardName}.
                                </div>
                              )}
                              {myGroups && myGroups.length > 0 && (
                                <div className="text-muted-foreground">
                                  Ad groups checked (enabled only):{" "}
                                  {myGroups.map((g, i) => (
                                    <span key={g.adGroupId} className="text-foreground">
                                      {i > 0 && " · "}
                                      {g.name} — {g.enabledAds} active ad{g.enabledAds === 1 ? "" : "s"}
                                      {g.rsaStrengths.length > 0 && `, ad strength ${strengthList(g.rsaStrengths)}`}
                                    </span>
                                  ))}
                                </div>
                              )}
                              {v.failures.length > 0 && (
                                <div>
                                  <span className="text-muted-foreground">Against {v.standardName}: </span>
                                  {v.failures.map((f, i) => (
                                    <span key={f.key} className="text-foreground">
                                      {i > 0 && " · "}
                                      {f.label}: expected <span className="font-medium">{fmtValue(f.expected, f.key)}</span>, is{" "}
                                      <span className="font-medium text-red-700 dark:text-red-400">{fmtValue(f.actual, f.key)}</span>
                                    </span>
                                  ))}
                                </div>
                              )}
                              {v.adGroupFailures?.map((f) => (
                                <div key={f.key}>
                                  <span className="text-foreground">{f.label}: </span>
                                  <span className="font-medium text-red-700 dark:text-red-400">
                                    {f.offenders.length} of {f.total} ad group{f.total === 1 ? "" : "s"} fail
                                  </span>
                                  <span className="text-muted-foreground">
                                    {" — "}
                                    {f.offenders
                                      .slice(0, MAX_OFFENDERS)
                                      .map((o) => `${o.name} (${o.reason})`)
                                      .join(" · ")}
                                    {f.offenders.length > MAX_OFFENDERS && ` · +${f.offenders.length - MAX_OFFENDERS} more`}
                                  </span>
                                </div>
                              ))}
                              {(v.unverified?.length ?? 0) > 0 && (
                                <div>
                                  <span className="text-muted-foreground">Not checked against {v.standardName}: </span>
                                  {v.unverified.map((u, i) => (
                                    <span key={u.key} className="text-foreground">
                                      {i > 0 && " · "}
                                      {u.label} <span className="text-amber-700 dark:text-amber-400">({unverifiedReason(u, c.type)})</span>
                                    </span>
                                  ))}
                                </div>
                              )}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
              </Fragment>
            );
          })}
          {accounts.length === 0 && (
            <tr>
              <td colSpan={COLS} className="px-4 py-8 text-center text-sm text-muted-foreground">
                No Google Ads accounts linked.
              </td>
            </tr>
          )}
        </tbody>
        </table>
      </div>
      <p className="px-4 py-2 text-xs text-muted-foreground">
        Click an account to load its campaigns, scored against your{" "}
        <Link href="/ads/standards" className="underline hover:text-foreground">standards</Link>. Click a campaign with errors
        to see which settings are off. Needs review means it matched a standard but an enforced setting couldn&apos;t be
        judged (it doesn&apos;t apply to that campaign type, or Google returned no value), so it neither passes nor fails.
        Compliance % counts pass and error only. Only live (enabled) campaigns are checked — paused ones are hidden
        unless you turn on Show paused. Settings pulled live.
      </p>
    </div>
  );
}
