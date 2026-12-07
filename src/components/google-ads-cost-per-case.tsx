"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { ThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { fetchJson } from "@/lib/fetch-json";
import type { AccountCases, CaseFinding } from "@/lib/ads-cost-per-case";
import { enumLabel } from "@/lib/google-ads-format";
import { cn } from "@/lib/utils";

type Account = { id: string; name: string };
type Loaded = { state: "loading" } | { state: "error"; error: string } | { state: "done"; r: AccountCases };

const CONCURRENCY = 3;
const TH = "whitespace-nowrap px-3 py-2 text-left text-xs font-medium uppercase tracking-wide text-muted-foreground";
const THR = cn(TH, "text-right");
const TD = "px-3 py-2";
const TDR = "px-3 py-2 text-right tabular-nums whitespace-nowrap";
const WARN = "bg-amber-500/10 text-amber-700 dark:text-amber-400";

const usd = (n: number | null) => (n === null ? "—" : `$${Math.round(n).toLocaleString("en-US")}`);
const LABEL: Record<CaseFinding["kind"], string> = {
  account_no_case: "No signed case",
  no_case: "Spending with no case",
  expensive: "2× cost per case",
};

// Cost per case by campaign, every account, read live (CallRail credits each
// call to a Google Ads campaign by name). Worst first; expand an account for
// its campaigns.
export function GoogleAdsCostPerCase({
  accounts,
  from,
  to,
  focus,
}: {
  accounts: Account[];
  from: string;
  to: string;
  focus: string | null;
}) {
  const [loaded, setLoaded] = useState<Record<string, Loaded>>({});
  const [open, setOpen] = useState<Set<string>>(new Set(focus ? [focus] : []));

  useEffect(() => {
    let cancelled = false;
    // The linked account first, then the rest.
    const queue = [...accounts].sort((a, b) => Number(b.id === focus) - Number(a.id === focus));
    setLoaded(Object.fromEntries(accounts.map((a) => [a.id, { state: "loading" } as Loaded])));
    const worker = async () => {
      for (let a = queue.shift(); a && !cancelled; a = queue.shift()) {
        const acc = a;
        try {
          const r = await fetchJson<AccountCases>(`/api/ads/cost-per-case?clientId=${acc.id}&from=${from}&to=${to}`);
          if (!cancelled) setLoaded((p) => ({ ...p, [acc.id]: { state: "done", r } }));
        } catch (e) {
          if (!cancelled) setLoaded((p) => ({ ...p, [acc.id]: { state: "error", error: e instanceof Error ? e.message : String(e) } }));
        }
      }
    };
    void Promise.all(Array.from({ length: CONCURRENCY }, worker));
    return () => {
      cancelled = true;
    };
  }, [accounts, from, to, focus]);

  // Flagged accounts first (most spend at stake), then by spend; loading last.
  const ordered = useMemo(() => {
    const key = (a: Account): [number, number] => {
      const l = loaded[a.id];
      if (!l || l.state !== "done") return [3, 0];
      const atStake = l.r.findings.reduce((s, f) => s + f.cost, 0);
      return [l.r.findings.length ? 0 : 1, -(atStake || l.r.cost)];
    };
    return [...accounts].sort((a, b) => {
      const [x1, x2] = key(a);
      const [y1, y2] = key(b);
      return x1 - y1 || x2 - y2 || a.name.localeCompare(b.name);
    });
  }, [accounts, loaded]);

  const done = accounts.filter((a) => loaded[a.id]?.state === "done").length;
  const toggle = (id: string) =>
    setOpen((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-xs text-muted-foreground">
        <span>
          {from} → {to}
        </span>
        {done < accounts.length ? (
          <ThinkingShimmer>{`Reading CallRail… ${done} of ${accounts.length} accounts`}</ThinkingShimmer>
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
              <th className={THR}>Spend</th>
              <th className={THR}>Opportunities</th>
              <th className={THR}>Signed</th>
              <th className={THR}>Cost per case</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {ordered.map((a) => {
              const l = loaded[a.id];
              const r = l?.state === "done" ? l.r : null;
              const isOpen = open.has(a.id) && r !== null;
              const worst = r?.findings[0];
              const flagged = new Map(r?.findings.filter((f) => f.campaign).map((f) => [f.campaign as string, f]) ?? []);
              return (
                <Fragment key={a.id}>
                  <tr className={cn(r && "cursor-pointer hover:bg-muted/40")} onClick={() => r && toggle(a.id)}>
                    <td className={cn(TD, "min-w-[14rem] pl-4 font-medium")}>
                      <span className="inline-flex items-center gap-1.5">
                        <ChevronRight
                          className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform", isOpen && "rotate-90", !r && "invisible")}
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
                      {l?.state === "error" && <span className="text-xs text-muted-foreground">{l.error}</span>}
                      {worst && (
                        <span className={cn("rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide", WARN)}>
                          {LABEL[worst.kind]}
                          {r && r.findings.length > 1 ? ` +${r.findings.length - 1}` : ""}
                        </span>
                      )}
                      {r && !worst && <span className="text-xs text-muted-foreground">In range</span>}
                    </td>
                    <td className={TDR}>{r ? usd(r.cost) : ""}</td>
                    <td className={TDR}>{r ? r.opportunities : ""}</td>
                    <td className={TDR}>{r ? r.signed : ""}</td>
                    <td className={cn(TDR, "font-medium")}>{r ? usd(r.costPerCase) : ""}</td>
                  </tr>
                  {isOpen && r && (
                    <tr className="bg-muted/20">
                      <td colSpan={6} className="px-4 py-3">
                        {r.findings.some((f) => f.kind === "account_no_case") && (
                          <p className="mb-2 text-xs text-amber-700 dark:text-amber-400">
                            {r.findings.find((f) => f.kind === "account_no_case")?.text}
                          </p>
                        )}
                        <table className="w-full text-xs">
                          <thead>
                            <tr className="border-b">
                              <th className={TH}>Campaign</th>
                              <th className={THR}>Spend</th>
                              <th className={THR}>First-time calls</th>
                              <th className={THR}>Opportunities</th>
                              <th className={THR}>Signed</th>
                              <th className={THR}>Per opportunity</th>
                              <th className={THR}>Per case</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y">
                            {r.campaigns.map((c) => {
                              const f = flagged.get(c.name);
                              return (
                                <tr key={c.name}>
                                  <td className={cn(TD, "min-w-[16rem]")}>
                                    <div className="font-medium">{c.name}</div>
                                    <div className="text-muted-foreground">
                                      {c.type ? enumLabel(c.type) : "Campaign"}
                                      {f && <span className="ml-2 text-amber-700 dark:text-amber-400">{f.text}</span>}
                                    </div>
                                  </td>
                                  <td className={TDR}>{usd(c.cost)}</td>
                                  <td className={TDR}>{c.firstTimeCalls}</td>
                                  <td className={TDR}>{c.opportunities}</td>
                                  <td className={TDR}>{c.signed}</td>
                                  <td className={TDR}>{usd(c.costPerOpportunity)}</td>
                                  <td className={cn(TDR, "font-medium", f && "text-amber-700 dark:text-amber-400")}>{usd(c.costPerCase)}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                        {r.signedUnplaced > 0 && (
                          <p className="mt-2 text-xs text-muted-foreground">
                            {r.signedUnplaced} signed case{r.signedUnplaced === 1 ? "" : "s"} had no campaign on the CallRail call —
                            counted in the account&apos;s cost per case, not in any campaign&apos;s.
                          </p>
                        )}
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
