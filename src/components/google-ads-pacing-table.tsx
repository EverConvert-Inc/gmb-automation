"use client";

import { Fragment, useMemo, useState } from "react";
import { ChevronRight, Download, Search } from "lucide-react";
import { AdminSelect } from "@/components/leads/admin-select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/form";
import { downloadCsv, toCsv } from "@/lib/csv";
import { fetchJson } from "@/lib/fetch-json";
import { cn } from "@/lib/utils";
import type { PacingRow, PacingStatus } from "@/lib/queries-google-ads-pacing";
import type { BudgetPacingGroup, CampaignPacingLine } from "@/lib/queries-ads-dashboard";
import { enumLabel, money0, pacePct, signedMoney } from "@/lib/google-ads-format";

const TH = "px-3 py-2 text-left text-xs font-medium uppercase tracking-wide text-muted-foreground";
const THR = "px-3 py-2 text-right text-xs font-medium uppercase tracking-wide text-muted-foreground";
const TD = "px-3 py-2";
const TDR = "px-3 py-2 text-right tabular-nums";
const SPAN = 7; // columns after the Account cell

type Status = PacingStatus | "inactive";

const STATUS_LABEL: Record<Status, string> = {
  hot: "Hot",
  cold: "Under",
  on_track: "On track",
  settling: "Not judged yet",
  no_budget: "No budget set",
  non_daily: "Total budget",
  stale: "No current data",
  inactive: "Not running",
};

const STATUS_FILTERS: Array<{ value: "all" | PacingStatus; label: string }> = [
  { value: "all", label: "All statuses" },
  { value: "hot", label: "Hot" },
  { value: "cold", label: "Under" },
  { value: "on_track", label: "On track" },
  { value: "settling", label: "Not judged yet" },
  { value: "no_budget", label: "No budget set" },
  { value: "non_daily", label: "Total budget" },
  { value: "stale", label: "No current data" },
];

type PacingNumbers = Pick<
  PacingRow,
  "monthlyBudget" | "spend" | "pace" | "avgDailySpend" | "dailyBudget" | "runFrom" | "runDays" | "projected" | "vsBudget" | "neededPerDay"
>;

function statusTitle(status: Status, p: PacingNumbers, asOf?: string | null): string | undefined {
  if (status === "settling") return `Budget changed recently: ${p.runDays} day(s) recorded at the current budget, needs 3 before pace is judged.`;
  if (status === "non_daily") return "A running campaign uses a campaign-total budget, so daily pace can't be judged.";
  if (status === "stale") return asOf ? `Last snapshot ${asOf} — the account-health sync hasn't run for it since.` : "No snapshot yet.";
  if (status === "inactive") return "No campaign on this budget can serve (paused, removed or ended).";
  return undefined;
}

function StatusCell({ status, p, asOf }: { status: Status; p: PacingNumbers; asOf?: string | null }) {
  const label = STATUS_LABEL[status];
  if (status === "hot") {
    return (
      <span className="rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-amber-700 dark:text-amber-400">
        {label}
      </span>
    );
  }
  return (
    <span className="text-xs text-muted-foreground" title={statusTitle(status, p, asOf)}>
      {label}
    </span>
  );
}

function PacingCells({ p, status, asOf }: { p: PacingNumbers; status: Status; asOf?: string | null }) {
  const paceTitle =
    p.pace !== null && p.avgDailySpend !== null && p.dailyBudget !== null
      ? `${money0(p.avgDailySpend)}/day against ${money0(p.dailyBudget)}/day over the last ${p.runDays} day(s), since ${p.runFrom}`
      : undefined;
  const dash = status === "stale";
  return (
    <>
      <td className={TDR}>{dash || p.monthlyBudget === null ? "—" : money0(p.monthlyBudget)}</td>
      <td className={TDR}>{dash ? "—" : money0(p.spend)}</td>
      <td className={cn(TDR, status === "hot" && "font-semibold text-amber-700 dark:text-amber-400")} title={paceTitle}>
        {pacePct(p.pace)}
      </td>
      <td className={TDR}>{p.projected === null ? "—" : money0(p.projected)}</td>
      <td className={cn(TDR, "text-muted-foreground")}>{p.vsBudget === null ? "—" : signedMoney(p.vsBudget)}</td>
      <td className={TDR}>{p.neededPerDay === null ? "—" : money0(p.neededPerDay)}</td>
      <td className={cn(TD, "pr-4")}>
        <StatusCell status={status} p={p} asOf={asOf} />
      </td>
    </>
  );
}

// Raw numbers (2 dp), not display strings, so the sheet can sum them.
const r2 = (v: number | null) => (v === null ? null : Math.round(v * 100) / 100);

function exportCsv(rows: PacingRow[], monthStart: string) {
  const csv = toCsv(
    [
      "Account",
      "Monthly budget",
      "Spent MTD",
      "Pace %",
      "Avg daily spend (pace window)",
      "Pace window from",
      "Projected",
      "Projected vs budget",
      "Needed per day",
      "Status",
      "As of",
    ],
    rows.map((r) => [
      r.name,
      r2(r.monthlyBudget),
      r.status === "stale" ? null : r2(r.spend),
      r.pace === null ? null : Math.round(r.pace * 1000) / 10,
      r2(r.avgDailySpend),
      r.runFrom,
      r2(r.projected),
      r2(r.vsBudget),
      r2(r.neededPerDay),
      STATUS_LABEL[r.status],
      r.asOf,
    ]),
  );
  downloadCsv(`google-ads-pacing-${monthStart.slice(0, 7)}.csv`, csv);
}

function CampaignName({ c }: { c: CampaignPacingLine }) {
  const notRunning =
    c.status !== "ENABLED" ? enumLabel(c.status) : c.servingStatus === "ENDED" || c.servingStatus === "PENDING" ? enumLabel(c.servingStatus) : null;
  return (
    <>
      <span>{c.name}</span>
      <span className="ml-2 text-[10px] uppercase tracking-wide text-muted-foreground">
        {enumLabel(c.type)}
        {notRunning && ` · ${notRunning}`}
      </span>
    </>
  );
}

type Breakdown =
  | { state: "loading" }
  | { state: "error"; error: string }
  | { state: "done"; budgets: BudgetPacingGroup[] };

export function GoogleAdsPacingTable({
  rows,
  monthStart,
  through,
}: {
  rows: PacingRow[];
  monthStart: string;
  through: string;
}) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [breakdowns, setBreakdowns] = useState<Record<string, Breakdown>>({});
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | PacingStatus>("all");

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter(
      (r) => (statusFilter === "all" || r.status === statusFilter) && (!q || r.name.toLowerCase().includes(q)),
    );
  }, [rows, query, statusFilter]);

  async function toggle(r: PacingRow) {
    if (r.status === "stale") return;
    const willOpen = !open.has(r.clientId);
    setOpen((prev) => {
      const next = new Set(prev);
      if (willOpen) next.add(r.clientId);
      else next.delete(r.clientId);
      return next;
    });
    const existing = breakdowns[r.clientId];
    if (!willOpen || (existing && existing.state !== "error")) return;

    setBreakdowns((p) => ({ ...p, [r.clientId]: { state: "loading" } }));
    try {
      const q = new URLSearchParams({ clientId: r.clientId, monthStart, through });
      if (r.runFrom) q.set("runFrom", r.runFrom);
      const json = await fetchJson<{ budgets?: BudgetPacingGroup[] }>(`/api/ads/pacing-breakdown?${q.toString()}`);
      setBreakdowns((p) => ({ ...p, [r.clientId]: { state: "done", budgets: json.budgets ?? [] } }));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setBreakdowns((p) => ({ ...p, [r.clientId]: { state: "error", error: msg } }));
    }
  }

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
            placeholder="Search accounts"
            aria-label="Search accounts"
            className="pl-8"
          />
        </div>
        <div className="w-full sm:w-44">
          <AdminSelect
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as "all" | PacingStatus)}
            aria-label="Filter by status"
          >
            {STATUS_FILTERS.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label}
              </option>
            ))}
          </AdminSelect>
        </div>
        <span className="text-xs text-muted-foreground">
          {visible.length === rows.length ? `${rows.length} accounts` : `${visible.length} of ${rows.length} accounts`}
        </span>
        <Button
          variant="outline"
          size="sm"
          className="ml-auto gap-1.5"
          onClick={() => exportCsv(visible, monthStart)}
          disabled={visible.length === 0}
        >
          <Download className="h-3.5 w-3.5" />
          Export CSV
        </Button>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-b">
            <tr>
              <th className={cn(TH, "pl-4")}>Account</th>
              <th className={THR}>Monthly budget</th>
              <th className={THR}>Spent</th>
              <th className={THR}>Pace</th>
              <th className={THR}>Projected</th>
              <th className={THR}>vs budget</th>
              <th className={THR}>Needed / day</th>
              <th className={cn(TH, "pr-4")}>Status</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {visible.length === 0 && (
              <tr>
                <td colSpan={SPAN + 1} className="px-4 py-6 text-center text-sm text-muted-foreground">
                  No accounts match.
                </td>
              </tr>
            )}
            {visible.map((r) => {
              const isOpen = open.has(r.clientId);
              const d = breakdowns[r.clientId];
              const expandable = r.status !== "stale";
              return (
                <Fragment key={r.clientId}>
                  <tr
                    className={cn(expandable && "cursor-pointer hover:bg-muted/40")}
                    onClick={expandable ? () => void toggle(r) : undefined}
                  >
                    <td className={cn(TD, "min-w-[12rem] pl-4 font-medium")}>
                      <span className="inline-flex items-center gap-1.5">
                        <ChevronRight
                          className={cn(
                            "h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform",
                            isOpen && "rotate-90",
                            !expandable && "invisible",
                          )}
                        />
                        {r.name}
                      </span>
                    </td>
                    <PacingCells p={r} status={r.status} asOf={r.asOf} />
                  </tr>

                  {isOpen && d?.state === "loading" && (
                    <tr className="bg-muted/20">
                      <td className={TD} />
                      <td colSpan={SPAN} className="px-3 py-2 pl-10 text-xs text-muted-foreground">
                        Loading campaigns…
                      </td>
                    </tr>
                  )}
                  {isOpen && d?.state === "error" && (
                    <tr className="bg-muted/20">
                      <td className={TD} />
                      <td colSpan={SPAN} className="px-3 py-2 pl-10 text-xs text-red-700 dark:text-red-400">
                        {d.error} (collapse and expand to retry)
                      </td>
                    </tr>
                  )}
                  {isOpen && d?.state === "done" && d.budgets.length === 0 && (
                    <tr className="bg-muted/20">
                      <td className={TD} />
                      <td colSpan={SPAN} className="px-3 py-2 pl-10 text-xs text-muted-foreground">
                        No campaigns with spend or able to serve this month.
                      </td>
                    </tr>
                  )}
                  {isOpen &&
                    d?.state === "done" &&
                    d.budgets.map((g) =>
                      g.shared ? (
                        <Fragment key={g.budgetId}>
                          <tr className="bg-muted/10">
                            <td className={cn(TD, "min-w-[15rem] pl-10")}>
                              <span className="font-medium">Shared budget{g.budgetName ? `: ${g.budgetName}` : ""}</span>
                              <span className="ml-2 text-[10px] uppercase tracking-wide text-muted-foreground">
                                {g.campaigns.length} campaigns
                              </span>
                            </td>
                            <PacingCells p={g} status={g.status} />
                          </tr>
                          {g.campaigns.map((c) => (
                            <tr key={c.campaignId} className="bg-muted/10">
                              <td className={cn(TD, "pl-16 text-muted-foreground")}>
                                <CampaignName c={c} />
                              </td>
                              <td className={TDR} />
                              <td className={cn(TDR, "text-muted-foreground")}>{money0(c.spend)}</td>
                              <td colSpan={SPAN - 2} className="px-3 py-2 text-xs text-muted-foreground">
                                paced with its shared budget
                              </td>
                            </tr>
                          ))}
                        </Fragment>
                      ) : (
                        <tr key={g.budgetId} className="bg-muted/10">
                          <td className={cn(TD, "min-w-[15rem] pl-10")}>
                            <CampaignName c={g.campaigns[0]} />
                          </td>
                          <PacingCells p={g} status={g.status} />
                        </tr>
                      ),
                    )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="px-4 py-2 text-xs text-muted-foreground">
        Pace is average daily spend over the recent days at the current budget, against that budget — a budget change
        restarts it, and it isn&apos;t judged until 3 days at the new budget. Monthly budget is today&apos;s daily budget ×
        days in the month. Click an account for its budgets (pulled live; a shared budget is shown once with its campaigns
        under it). Export covers the accounts shown.
      </p>
    </div>
  );
}
