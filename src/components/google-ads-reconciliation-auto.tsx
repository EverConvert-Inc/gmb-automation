"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { ThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { fetchJson } from "@/lib/fetch-json";
import {
  BUCKETS,
  compareAccount,
  severity,
  worstStatus,
  type CompareStatus,
  type Comparison,
  type Bucket,
  type GoogleBuckets,
} from "@/lib/ads-reconciliation-auto";
import { cn } from "@/lib/utils";

type Account = {
  id: string;
  name: string;
  hasCallrail: boolean;
  junkTags: string[];
  trackerFilters: string[];
  gmbCountedAsPpc: boolean;
  sharesCallrailWith: string[];
};
type CallrailSide = { calls: number; junk: number; signed: number };
type Loaded =
  | { state: "loading" }
  | { state: "error"; error: string }
  | { state: "done"; google: GoogleBuckets; rows: Comparison[]; formError: string | null };

const CONCURRENCY = 4;
const TH = "whitespace-nowrap px-3 py-2 text-left text-xs font-medium uppercase tracking-wide text-muted-foreground";
const TD = "px-3 py-2";

// Amber, not red: these are tracking set-up issues to fix, not emergencies.
const WARN = "bg-amber-500/10 text-amber-700 dark:text-amber-400";
const STATUS: Record<CompareStatus, { label: string; cls: string }> = {
  not_imported: { label: "Signed not in Google", cls: WARN },
  missing: { label: "Real calls not in Google", cls: WARN },
  taps: { label: "Bidding on taps", cls: WARN },
  over: { label: "Counting too many", cls: WARN },
  no_tags: { label: "Set up junk tags", cls: "bg-muted text-muted-foreground" },
  ok: { label: "In line", cls: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" },
  info: { label: "In line", cls: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" },
  no_data: { label: "No CallRail", cls: "bg-muted text-muted-foreground" },
};

const BUCKET_LABEL: Record<Bucket, string> = {
  calls: "calls",
  signed: "signed",
  forms: "forms",
  qualified: "qualified (not compared)",
  taps: "taps (not calls)",
  other: "not compared",
};

const n1 = (n: number) => (Number.isInteger(Math.round(n * 10) / 10) ? String(Math.round(n)) : n.toFixed(1));

function Cell({ c }: { c: Comparison | undefined }) {
  if (!c) return <td className={TD} />;
  const flagged = c.status === "missing" || c.status === "over" || c.status === "not_imported";
  const muted = c.status === "info" || c.status === "no_data" || c.status === "no_tags";
  return (
    <td
      className={cn(
        TD,
        "whitespace-nowrap tabular-nums",
        flagged && "font-medium text-amber-700 dark:text-amber-400",
        muted && "text-muted-foreground",
      )}
      title={c.text}
    >
      {n1(c.google)} <span className="text-muted-foreground">/</span> {c.callrail === null ? "—" : c.callrail}
    </td>
  );
}

// Automatic reconciliation for every account — no setup. Google's counted
// conversions (sorted by each action's type and category) against CallRail,
// worst first. Google's side is pulled live per account, a few at a time.
export function GoogleAdsReconciliationAuto({
  accounts,
  callrail,
  from,
  to,
}: {
  accounts: Account[];
  callrail: Record<string, CallrailSide>;
  from: string;
  to: string;
}) {
  const [loaded, setLoaded] = useState<Record<string, Loaded>>({});
  const [open, setOpen] = useState<Set<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    const queue = [...accounts];
    setLoaded(Object.fromEntries(accounts.map((a) => [a.id, { state: "loading" } as Loaded])));
    const worker = async () => {
      for (let a = queue.shift(); a && !cancelled; a = queue.shift()) {
        const acc = a;
        try {
          const r = await fetchJson<{ google: GoogleBuckets; forms: number | null; formError: string | null }>(
            `/api/ads/reconciliation/auto?clientId=${acc.id}&from=${from}&to=${to}`,
          );
          const cr = callrail[acc.id];
          const rows = compareAccount(r.google, {
            calls: acc.hasCallrail ? (cr?.calls ?? 0) : null,
            junk: acc.hasCallrail ? (cr?.junk ?? 0) : null,
            hasJunkTags: acc.junkTags.length > 0,
            signed: acc.hasCallrail ? (cr?.signed ?? 0) : null,
            forms: acc.hasCallrail ? r.forms : null,
          });
          if (!cancelled) setLoaded((p) => ({ ...p, [acc.id]: { state: "done", google: r.google, rows, formError: r.formError } }));
        } catch (e) {
          if (!cancelled) setLoaded((p) => ({ ...p, [acc.id]: { state: "error", error: e instanceof Error ? e.message : String(e) } }));
        }
      }
    };
    void Promise.all(Array.from({ length: CONCURRENCY }, worker));
    return () => {
      cancelled = true;
    };
  }, [accounts, callrail, from, to]);

  // Worst first; within a status, the biggest call gap; loading rows last.
  const ordered = useMemo(() => {
    const key = (a: Account) => {
      const l = loaded[a.id];
      if (!l || l.state !== "done") return [9, 0] as const;
      const calls = l.rows.find((r) => r.metric === "calls");
      return [severity(worstStatus(l.rows)), -((calls?.callrail ?? 0) - (calls?.google ?? 0))] as const;
    };
    return [...accounts].sort((a, b) => {
      const [sa, ga] = key(a);
      const [sb, gb] = key(b);
      return sa - sb || ga - gb || a.name.localeCompare(b.name);
    });
  }, [accounts, loaded]);

  const done = accounts.filter((a) => loaded[a.id]?.state === "done").length;

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-xs text-muted-foreground">
        <span>Google / CallRail, {from} → {to}</span>
        {done < accounts.length ? (
          <ThinkingShimmer>{`Reading Google Ads… ${done} of ${accounts.length} accounts`}</ThinkingShimmer>
        ) : (
          <span>{accounts.length} accounts</span>
        )}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-b">
            <tr>
              <th className={cn(TH, "pl-4")}>Account</th>
              <th className={TH}>Finding</th>
              <th className={TH}>Real calls</th>
              <th className={TH}>Signed</th>
              <th className={TH}>Forms*</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {ordered.map((a) => {
              const l = loaded[a.id];
              const isOpen = open.has(a.id);
              const rows = l?.state === "done" ? l.rows : [];
              const worst = l?.state === "done" ? worstStatus(rows) : null;
              const byMetric = (m: Comparison["metric"]) => rows.find((r) => r.metric === m);
              return (
                <Fragment key={a.id}>
                  <tr
                    className={cn(l?.state === "done" && "cursor-pointer hover:bg-muted/40")}
                    onClick={() =>
                      l?.state === "done" &&
                      setOpen((p) => {
                        const n = new Set(p);
                        if (n.has(a.id)) n.delete(a.id);
                        else n.add(a.id);
                        return n;
                      })
                    }
                  >
                    <td className={cn(TD, "min-w-[14rem] pl-4 font-medium")}>
                      <span className="inline-flex items-center gap-1.5">
                        <ChevronRight
                          className={cn(
                            "h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform",
                            isOpen && "rotate-90",
                            l?.state !== "done" && "invisible",
                          )}
                        />
                        {a.name}
                      </span>
                    </td>
                    <td className={TD}>
                      {l?.state === "loading" && (
                        <span className="text-xs">
                          <ThinkingShimmer>Reading…</ThinkingShimmer>
                        </span>
                      )}
                      {l?.state === "error" && <span className="text-xs text-red-700 dark:text-red-400">{l.error}</span>}
                      {worst && (
                        <span className={cn("rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide", STATUS[worst].cls)}>
                          {STATUS[worst].label}
                        </span>
                      )}
                    </td>
                    <Cell c={byMetric("calls")} />
                    <Cell c={byMetric("signed")} />
                    <Cell c={byMetric("forms")} />
                  </tr>
                  {isOpen && l?.state === "done" && (
                    <tr className="bg-muted/20">
                      <td className={TD} />
                      <td colSpan={4} className="space-y-2 px-3 py-3 text-xs">
                        <ul className="space-y-1">
                          {rows.map((r) => (
                            <li key={r.metric}>
                              <span className="font-medium capitalize">{r.metric === "calls" ? "Real calls" : r.metric}:</span> {r.text}
                            </li>
                          ))}
                        </ul>
                        <div className="text-muted-foreground">
                          Counted by Google in this window —{" "}
                          {BUCKETS
                            .filter((b) => l.google[b].actions.length > 0)
                            .map((b) => (
                              <span key={b} className="mr-3 inline-block">
                                <span className="font-medium text-foreground">
                                  {BUCKET_LABEL[b]}:
                                </span>{" "}
                                {l.google[b].actions
                                  .map((x) => `${x.name} ${n1(x.count)}${x.counted ? "" : " (secondary, not counted)"}`)
                                  .join(", ")}
                              </span>
                            ))}
                          {Object.values(l.google).every((b) => b.actions.length === 0) && "nothing."}
                        </div>
                        <div className="text-muted-foreground">
                          CallRail side (from the PPC client setup): first-time calls on trackers named{" "}
                          {a.trackerFilters.length ? a.trackerFilters.map((f) => `“${f}”`).join(", ") : "— none set, so nothing counts"}
                          , plus GMB-tracker calls Google matched to one of this account&apos;s ads.
                          {a.junkTags.length > 0 && <> Junk = calls tagged {a.junkTags.map((t) => `“${t}”`).join(", ")}.</>}
                        </div>
                        {a.gmbCountedAsPpc && (
                          <div className="text-amber-700 dark:text-amber-400">
                            GMB trackers are in that list but this client has no GMB filter for them, so organic GMB calls
                            count as PPC here. Set the GMB filter on the PPC client.
                          </div>
                        )}
                        {a.sharesCallrailWith.length > 0 && (
                          <div className="text-amber-700 dark:text-amber-400">
                            Same CallRail company as {a.sharesCallrailWith.join(", ")} — unless the tracker names above are
                            specific to this account, the other account&apos;s calls are counted here too.
                          </div>
                        )}
                        {l.formError && <div className="text-amber-700 dark:text-amber-400">CallRail forms: {l.formError}</div>}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
