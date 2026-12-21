"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Ban, ChevronDown, ChevronUp, Download, KeyRound, ListFilter, Search, ShieldCheck, Type } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { SectionCard } from "@/components/ui/section-card";
import { SelectMenu } from "@/components/ui/select-menu";
import { ThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { wouldBlock, type NegativeMatchType } from "@/lib/ads-negative-match";
import type { NegativeDestination, NegativeRequestItem } from "@/lib/ads-negative-ops";
import {
  hasLead,
  INTENTS,
  MATCH_TYPE_LABEL,
  type IntentKey,
  type KeywordRollupRow,
  type OtherAccount,
  type ReviewSummary,
  type ReviewTerm,
  type TermVerdict,
  type WordRow,
} from "@/lib/ads-search-term-review";
import type { NegativeListOption, NegativesCheck, NegativesResult } from "@/lib/google-ads-negatives";
import { cn } from "@/lib/utils";

// The search-terms review: every term with what it cost and whether it
// brought a lead, sorted into what to look at, what to leave for now, what
// works and what is already blocked. Tick terms (or words) and send them to
// Google Ads as negative keywords — checked with Google first, add-only.

const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const INT = new Intl.NumberFormat("en-US");
const num = (n: number) => (Number.isInteger(Math.round(n * 100) / 100) ? INT.format(Math.round(n)) : n.toFixed(2));

const TH = "px-3 py-2 text-left font-medium";
const THR = "px-3 py-2 text-right font-medium";
const TD = "px-3 py-2 align-top";
const TDR = "px-3 py-2 text-right align-top tabular-nums";
const THEAD = "border-b bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground";

type View = TermVerdict | "all";
type SortKey = "cost" | "clicks" | "leads" | "term";
type Channel = "search" | "pmax";

const VIEWS: Array<{ key: View; label: string; hint: string }> = [
  { key: "review", label: "To review", hint: "No lead, and enough clicks, cost or a clear reason to look" },
  { key: "hold", label: "Too early", hint: "No lead yet, but too few or too recent clicks to judge" },
  { key: "lead", label: "Brought leads", hint: "A call, form, qualified or signed case came from it" },
  { key: "blocked", label: "Already blocked", hint: "A negative keyword already stops it everywhere it ran" },
  { key: "all", label: "All", hint: "Every term with a click in this date range" },
];

type Selected = { key: string; kind: "term" | "word"; text: string; cost: number; campaignIds: string[]; adGroupIds: string[] };

const PAGE = 50;

function pctChange(current: number, prior: number | null): string | null {
  if (prior === null) return "new";
  if (prior < 1) return null;
  const pct = ((current - prior) / prior) * 100;
  if (Math.abs(pct) < 1) return null;
  return `${pct > 0 ? "+" : "−"}${Math.abs(pct).toFixed(0)}%`;
}

// Search terms are text typed by strangers: a cell that starts with = + - @
// would run as a formula in Excel, so it gets a leading apostrophe.
function csvCell(v: string | number): string {
  const raw = String(v);
  const s = typeof v === "string" && /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function SearchTermsReview({
  clientId,
  channel,
  terms,
  summary,
  words,
  keywords,
  campaigns,
  comparable,
  negativesKnown,
  others,
  fileStem,
}: {
  clientId: string;
  channel: Channel;
  terms: ReviewTerm[];
  summary: ReviewSummary;
  words: WordRow[];
  keywords: KeywordRollupRow[];
  campaigns: Array<{ id: string; name: string; cost: number }>;
  // Both windows fully synced, so a cost change means something.
  comparable: boolean;
  negativesKnown: boolean;
  // Other clients' accounts each term also ran in, by term.
  others: Record<string, OtherAccount[]>;
  fileStem: string;
}) {
  const [view, setView] = useState<View>("review");
  const [campaign, setCampaign] = useState("");
  const [intent, setIntent] = useState<IntentKey | "">("");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "cost", desc: true });
  const [shown, setShown] = useState(PAGE);
  const [selected, setSelected] = useState<Map<string, Selected>>(new Map());

  const inCampaign = useMemo(
    () => (campaign ? terms.filter((t) => t.places.some((p) => p.campaignId === campaign)) : terms),
    [terms, campaign],
  );
  const counts = useMemo(() => {
    const c: Record<View, number> = { review: 0, hold: 0, lead: 0, blocked: 0, all: inCampaign.length };
    for (const t of inCampaign) c[t.verdict] += 1;
    return c;
  }, [inCampaign]);
  const intents = useMemo(() => {
    const m = new Map<IntentKey, { terms: number; cost: number }>();
    for (const t of inCampaign) {
      if (!t.intent || t.verdict !== "review") continue;
      const row = m.get(t.intent) ?? { terms: 0, cost: 0 };
      row.terms += 1;
      row.cost += t.openCost;
      m.set(t.intent, row);
    }
    return [...m.entries()].sort((a, b) => b[1].cost - a[1].cost);
  }, [inCampaign]);

  // The intent chips only show on these two tabs, and only for groups this
  // campaign has — a filter that can't be seen must not be filtering.
  const showIntents = view === "review" || view === "all";
  const activeIntent = showIntents && intents.some(([k]) => k === intent) ? intent : "";
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = inCampaign.filter(
      (t) =>
        (view === "all" || t.verdict === view) &&
        (!activeIntent || t.intent === activeIntent) &&
        (!q || t.searchTerm.includes(q) || t.keywords.some((k) => k.text.toLowerCase().includes(q))),
    );
    const dir = sort.desc ? -1 : 1;
    const value = (t: ReviewTerm) =>
      sort.key === "cost" ? t.cost : sort.key === "clicks" ? t.clicks : t.leads + t.signed + t.qualified + t.unsplit;
    return [...list].sort((a, b) =>
      sort.key === "term" ? dir * a.searchTerm.localeCompare(b.searchTerm) : dir * (value(a) - value(b)) || b.cost - a.cost,
    );
  }, [inCampaign, view, activeIntent, query, sort]);

  const visible = rows.slice(0, shown);
  // Not tickable: already blocked everywhere, or one of the account's own
  // keywords (blocking a term you bid on fights the keyword — pause or
  // change the keyword instead).
  const selectable = (t: ReviewTerm) => t.state !== "blocked" && !t.isKeyword;
  const termItem = (t: ReviewTerm): Selected => {
    const open = t.places.filter((p) => !p.blockedBy && (!campaign || p.campaignId === campaign));
    return {
      key: `t:${t.searchTerm}`,
      kind: "term",
      text: t.searchTerm,
      cost: t.openCost,
      campaignIds: [...new Set(open.map((p) => p.campaignId))],
      adGroupIds: [...new Set(open.map((p) => p.adGroupId).filter(Boolean))],
    };
  };
  const toggle = (item: Selected) =>
    setSelected((prev) => {
      const next = new Map(prev);
      if (next.has(item.key)) next.delete(item.key);
      else next.set(item.key, item);
      return next;
    });
  // "Select all" leaves out terms that brought a lead; those can only be
  // ticked one at a time, on purpose.
  const pickable = visible.filter((t) => selectable(t) && !hasLead(t));
  const allPicked = pickable.length > 0 && pickable.every((t) => selected.has(`t:${t.searchTerm}`));
  const toggleAll = () =>
    setSelected((prev) => {
      const next = new Map(prev);
      for (const t of pickable) {
        if (allPicked) next.delete(`t:${t.searchTerm}`);
        else next.set(`t:${t.searchTerm}`, termItem(t));
      }
      return next;
    });

  const sortBy = (key: SortKey) => setSort((s) => (s.key === key ? { key, desc: !s.desc } : { key, desc: key !== "term" }));
  const SortHead = ({ k, label, right = true }: { k: SortKey; label: string; right?: boolean }) => (
    <th className={right ? THR : TH} aria-sort={sort.key === k ? (sort.desc ? "descending" : "ascending") : undefined}>
      <button type="button" onClick={() => sortBy(k)} className="inline-flex items-center gap-1 uppercase tracking-wide hover:text-foreground">
        {label}
        {sort.key === k && (sort.desc ? <ChevronDown className="h-3 w-3" /> : <ChevronUp className="h-3 w-3" />)}
      </button>
    </th>
  );

  const download = () => {
    const head = ["Search term", "Verdict", "Why", "Clicks", "Cost", "Leads", "Phone taps", "Signed", "Qualified", "Google conversions", "Keywords", "Matched as", "Campaigns", "Blocked by"];
    const lines = rows.map((t) =>
      [
        t.searchTerm,
        VIEWS.find((v) => v.key === t.verdict)?.label ?? t.verdict,
        t.reason,
        t.clicks,
        t.cost.toFixed(2),
        num(t.leads + t.unsplit),
        num(t.taps),
        num(t.signed),
        num(t.qualified),
        num(t.conversions),
        t.keywords.map((k) => k.text).join(" | "),
        t.matchTypes.map((m) => MATCH_TYPE_LABEL[m] ?? m).join(" | "),
        [...new Set(t.places.map((p) => p.campaignName))].join(" | "),
        [...new Set(t.places.map((p) => p.blockedBy).filter(Boolean))].join(" | "),
      ]
        .map(csvCell)
        .join(","),
    );
    // The BOM makes Excel read accents (Spanish terms) correctly.
    const blob = new Blob(["\ufeff", [head.join(","), ...lines].join("\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${fileStem}-${view}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const leadTerms = useMemo(() => terms.filter((t) => hasLead(t) && t.state !== "blocked"), [terms]);

  return (
    <div className="space-y-6">
      <SectionCard
        icon={<Search className="h-4 w-4" />}
        title={channel === "pmax" ? "Performance Max search terms" : "Search terms"}
        eyebrow={`${INT.format(summary.review.terms)} to review · ${USD.format(summary.review.cost)}`}
        actions={
          <Button type="button" variant="outline" size="sm" onClick={download} disabled={rows.length === 0}>
            <Download className="mr-1.5 h-3.5 w-3.5" />
            CSV
          </Button>
        }
      >
        <div className="space-y-4">
          {!negativesKnown && (
            <Banner tone="info" title="Negative keywords haven't been read for this account yet">
              Until the next sync, “Already blocked” only knows the terms Google itself marks as excluded — not the ones a negative list or a
              phrase negative covers.
            </Banner>
          )}
          {summary.blockedWithLeads.terms > 0 && (
            <Banner
              tone="warning"
              title={`${summary.blockedWithLeads.terms} blocked term${summary.blockedWithLeads.terms === 1 ? "" : "s"} brought a lead in this date range`}
            >
              A negative keyword now stops {summary.blockedWithLeads.terms === 1 ? "a search" : "searches"} that turned into a call, form or case. Open
              “Already blocked” and sort by Leads to see which negative is doing it — removing one is done in Google Ads.
            </Banner>
          )}
          <div role="tablist" aria-label="Which terms" className="flex flex-wrap gap-1.5">
            {VIEWS.map((v) => (
              <button
                key={v.key}
                type="button"
                role="tab"
                aria-selected={view === v.key}
                title={v.hint}
                onClick={() => {
                  setView(v.key);
                  setShown(PAGE);
                }}
                className={cn(
                  "rounded-full border px-3 py-1 text-xs font-medium",
                  view === v.key ? "border-brand bg-brand/10 text-foreground" : "border-border bg-background text-muted-foreground hover:border-foreground/40 hover:text-foreground",
                )}
              >
                {v.label} <span className="tabular-nums opacity-70">{INT.format(counts[v.key])}</span>
              </button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">{VIEWS.find((v) => v.key === view)?.hint}.</p>

          <div className="flex flex-wrap items-center gap-2">
            <div className="w-full sm:w-72">
              <SelectMenu
                aria-label="Campaign"
                value={campaign}
                onChange={(e) => {
                  // What a ticked term is added to depends on the campaign
                  // in view, so the selection starts over with it.
                  setCampaign(e.target.value);
                  setSelected(new Map());
                  setShown(PAGE);
                }}
              >
                <option value="">All campaigns</option>
                {campaigns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </SelectMenu>
            </div>
            <label className="relative w-full sm:w-64">
              <span className="sr-only">Find a term or keyword</span>
              <ListFilter className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setShown(PAGE);
                }}
                placeholder="Find a term or keyword"
                className="h-9 w-full rounded-md border bg-background pl-8 pr-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </label>
          </div>
          {campaign && (
            <p className="text-xs text-muted-foreground">
              Clicks and cost are for this campaign. Leads and the status are for the term across the whole account, and a ticked term is added
              to this campaign only.
            </p>
          )}

          {intents.length > 0 && showIntents && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="text-muted-foreground">Grouped by what the search was for (our grouping):</span>
              {intents.map(([key, g]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={activeIntent === key}
                  onClick={() => {
                    setIntent(activeIntent === key ? "" : key);
                    setShown(PAGE);
                  }}
                  className={cn(
                    "rounded-full border px-2.5 py-1",
                    activeIntent === key ? "border-brand bg-brand/10 text-foreground" : "border-border text-muted-foreground hover:border-foreground/40 hover:text-foreground",
                  )}
                >
                  {INTENTS[key].label} · {g.terms} · {USD.format(g.cost)}
                </button>
              ))}
            </div>
          )}

          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-sm">
              <thead className={THEAD}>
                <tr>
                  <th className="w-8 px-3 py-2">
                    <input type="checkbox" className="h-4 w-4" aria-label="Select all shown" checked={allPicked} onChange={toggleAll} disabled={pickable.length === 0} />
                  </th>
                  <SortHead k="term" label="Search term" right={false} />
                  <SortHead k="clicks" label="Clicks" />
                  <SortHead k="cost" label="Cost" />
                  <th className={THR}>Change</th>
                  <SortHead k="leads" label="Leads" />
                  <th className={TH}>Status</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {visible.map((t) => (
                  <TermRow
                    key={t.searchTerm}
                    t={t}
                    campaign={campaign}
                    comparable={comparable}
                    checked={selected.has(`t:${t.searchTerm}`)}
                    others={others[t.searchTerm]}
                    onToggle={selectable(t) ? () => toggle(termItem(t)) : undefined}
                  />
                ))}
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-3 py-6 text-center text-muted-foreground">
                      {terms.length === 0 ? "No search terms in this date range." : "Nothing here with these filters."}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {rows.length > shown && (
            <Button type="button" variant="outline" size="sm" onClick={() => setShown((n) => n + 100)}>
              Show more ({INT.format(rows.length - shown)} left)
            </Button>
          )}
        </div>
      </SectionCard>

      {words.length > 0 && (
        <SectionCard
          icon={<Type className="h-4 w-4" />}
          title="Words that keep turning up"
          eyebrow="Across terms that aren't blocked yet"
        >
          <p className="mb-3 text-xs text-muted-foreground">
            One-click terms mean little on their own; the same word across many of them does. Tick a word to add it as a phrase negative — it
            blocks every search containing it, so look at the “brought leads” column first.
          </p>
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-sm">
              <thead className={THEAD}>
                <tr>
                  <th className="w-8 px-3 py-2" />
                  <th className={TH}>Word or pair</th>
                  <th className={THR}>Terms</th>
                  <th className={THR}>Clicks</th>
                  <th className={THR}>Cost</th>
                  <th className={THR}>Of those, brought leads</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {words.map((w) => {
                  const key = `w:${w.words}`;
                  // With a campaign in view, a word is added to that campaign only.
                  const wordCampaigns = campaign ? w.campaignIds.filter((id) => id === campaign) : w.campaignIds;
                  return (
                    <tr key={w.words}>
                      <td className="px-3 py-2">
                        <input
                          type="checkbox"
                          className="h-4 w-4"
                          aria-label={`Select ${w.words}`}
                          checked={selected.has(key)}
                          disabled={wordCampaigns.length === 0}
                          title={wordCampaigns.length === 0 ? "No open terms with this word in the campaign in view" : undefined}
                          onChange={() => toggle({ key, kind: "word", text: w.words, cost: w.cost - w.leadCost, campaignIds: wordCampaigns, adGroupIds: [] })}
                        />
                      </td>
                      <td className={cn(TD, "font-medium")}>{w.words}</td>
                      <td className={TDR}>{INT.format(w.terms)}</td>
                      <td className={TDR}>{INT.format(w.clicks)}</td>
                      <td className={TDR}>{USD.format(w.cost)}</td>
                      <td className={TDR}>
                        {w.leadTerms === 0 ? (
                          <span className="text-muted-foreground">none</span>
                        ) : (
                          <Badge variant="amber" size="sm">
                            {w.leadTerms} of {w.terms} · {USD.format(w.leadCost)}
                          </Badge>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </SectionCard>
      )}

      {keywords.length > 0 && (
        <SectionCard icon={<KeyRound className="h-4 w-4" />} title="Which keywords let them in" eyebrow="Search terms by the keyword that matched">
          <p className="mb-3 text-xs text-muted-foreground">
            “Loosely matched” is cost from searches Google matched as a close variant, broad match or AI Max — not the keyword as written.
          </p>
          <KeywordTable rows={keywords} />
        </SectionCard>
      )}

      {selected.size > 0 && (
        <SendPanel
          clientId={clientId}
          channel={channel}
          selected={[...selected.values()]}
          leadTerms={leadTerms}
          others={others}
          onRemove={(key) =>
            setSelected((prev) => {
              const next = new Map(prev);
              next.delete(key);
              return next;
            })
          }
          onClear={() => setSelected(new Map())}
        />
      )}
    </div>
  );
}

function TermRow({
  t,
  campaign,
  comparable,
  checked,
  others,
  onToggle,
}: {
  t: ReviewTerm;
  campaign: string;
  comparable: boolean;
  checked: boolean;
  others?: OtherAccount[];
  onToggle?: () => void;
}) {
  // With one campaign in view, clicks and cost are that campaign's; the
  // change, the leads and the verdict stay the term's across the account.
  const inView = campaign ? t.places.filter((p) => p.campaignId === campaign) : null;
  const clicks = inView ? inView.reduce((n, p) => n + p.clicks, 0) : t.clicks;
  const cost = inView ? inView.reduce((n, p) => n + p.cost, 0) : t.cost;
  const change = comparable && !inView ? pctChange(t.cost, t.prior?.cost ?? null) : null;
  const campaignNames = [...new Set(t.places.filter((p) => !campaign || p.campaignId === campaign).map((p) => p.campaignName))];
  const blockers = [...new Set(t.places.map((p) => p.blockedBy).filter(Boolean))];
  const leadTotal = t.leads + t.unsplit;
  return (
    <tr className={checked ? "bg-brand/[0.06]" : undefined}>
      <td className="px-3 py-2 align-top">
        <input
          type="checkbox"
          className="mt-0.5 h-4 w-4"
          aria-label={`Select ${t.searchTerm}`}
          checked={checked}
          disabled={!onToggle}
          onChange={onToggle}
          title={onToggle ? undefined : t.isKeyword && t.state !== "blocked" ? "This is one of your own keywords — pause or change the keyword instead of blocking the term" : "Already a negative everywhere it ran"}
        />
      </td>
      <td className={cn(TD, "min-w-[16rem]")}>
        <div className="font-medium">{t.searchTerm}</div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-muted-foreground">
          {t.keywords.length > 0 && (
            <span>
              Keyword: {t.keywords.slice(0, 3).map((k) => k.text).join(", ")}
              {t.keywords.length > 3 ? ` +${t.keywords.length - 3}` : ""}
            </span>
          )}
          {t.hasKeywordless && (
            <Badge variant="outline" size="sm">
              no keyword
            </Badge>
          )}
          {t.matchTypes.map((m) => (
            <Badge key={m} variant={m === "EXACT" || m === "PHRASE" ? "outline" : "amber"} size="sm">
              {MATCH_TYPE_LABEL[m] ?? m.toLowerCase()}
            </Badge>
          ))}
          {t.intent && (
            <Badge variant="violet" size="sm">
              {INTENTS[t.intent].label}
            </Badge>
          )}
          {t.isKeyword && (
            <Badge variant="blue" size="sm">
              is one of your keywords
            </Badge>
          )}
        </div>
        <div className="mt-0.5 text-[11px] text-muted-foreground">
          {campaignNames.slice(0, 2).join(" · ")}
          {campaignNames.length > 2 ? ` · +${campaignNames.length - 2} more` : ""}
        </div>
        {others && others.length > 0 && (
          <div className="mt-0.5 text-[11px] text-muted-foreground">
            Also in{" "}
            {others.slice(0, 4).map((o, i) => (
              <span key={o.clientId}>
                {i > 0 ? ", " : ""}
                <span className="font-medium text-foreground/80">{o.name}</span> ({USD.format(o.cost)}
                {o.lead ? ", brought a lead" : o.openCost === 0 ? ", blocked there" : ""})
              </span>
            ))}
            {others.length > 4 ? ` and ${others.length - 4} more` : ""}
          </div>
        )}
      </td>
      <td className={TDR}>{INT.format(clicks)}</td>
      <td className={TDR}>{USD.format(cost)}</td>
      <td className={TDR}>
        {change === null ? (
          <span className="text-[11px] text-muted-foreground">—</span>
        ) : (
          <Badge variant={change === "new" ? "blue" : change.startsWith("+") ? "amber" : "green"} size="sm" className="rounded-full">
            {change}
          </Badge>
        )}
      </td>
      <td className={TDR}>
        <div>{leadTotal > 0 ? num(leadTotal) : <span className="text-muted-foreground">0</span>}</div>
        {(t.signed > 0 || t.qualified > 0) && (
          <div className="text-[11px] text-green-800 dark:text-green-400">
            {[t.signed > 0 ? `${num(t.signed)} signed` : null, t.qualified > 0 ? `${num(t.qualified)} qualified` : null].filter(Boolean).join(" · ")}
          </div>
        )}
        {t.taps > 0 && <div className="text-[11px] text-muted-foreground">+{num(t.taps)} phone tap{t.taps === 1 ? "" : "s"}</div>}
        {t.otherConversions > 0 && <div className="text-[11px] text-muted-foreground">+{num(t.otherConversions)} other</div>}
      </td>
      <td className={cn(TD, "min-w-[14rem] text-xs")}>
        {t.verdict === "blocked" ? (
          <Badge variant="slate" size="sm">
            Blocked
          </Badge>
        ) : t.verdict === "lead" ? (
          <Badge variant="green" size="sm">
            Brought leads
          </Badge>
        ) : t.verdict === "review" ? (
          <Badge variant="amber" size="sm">
            Review
          </Badge>
        ) : (
          <Badge variant="outline" size="sm">
            Too early
          </Badge>
        )}
        {t.state === "partly_blocked" && (
          <Badge variant="slate" size="sm" className="ml-1">
            blocked in part
          </Badge>
        )}
        <div className="mt-1 text-muted-foreground">{t.verdict === "blocked" ? blockers.slice(0, 2).join("; ") : t.reason}</div>
        {t.verdict !== "blocked" && blockers.length > 0 && <div className="mt-0.5 text-muted-foreground">Blocked elsewhere by {blockers[0]}</div>}
      </td>
    </tr>
  );
}

function KeywordTable({ rows }: { rows: KeywordRollupRow[] }) {
  const [all, setAll] = useState(false);
  const list = all ? rows : rows.slice(0, 15);
  return (
    <>
      <div className="overflow-x-auto rounded-md border">
        <table className="w-full text-sm">
          <thead className={THEAD}>
            <tr>
              <th className={TH}>Keyword</th>
              <th className={THR}>Terms</th>
              <th className={THR}>Cost</th>
              <th className={THR}>Terms with no lead</th>
              <th className={THR}>Their cost</th>
              <th className={THR}>Loosely matched</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {list.map((k) => (
              <tr key={`${k.keyword}\u0000${k.matchType}`}>
                <td className={cn(TD, "min-w-[14rem]")}>
                  <span className="font-medium">{k.keyword || "(no keyword)"}</span>{" "}
                  {k.matchType && (
                    <Badge variant="outline" size="sm">
                      {k.matchType.toLowerCase()}
                    </Badge>
                  )}
                </td>
                <td className={TDR}>{INT.format(k.terms)}</td>
                <td className={TDR}>{USD.format(k.cost)}</td>
                <td className={TDR}>{INT.format(k.noLeadTerms)}</td>
                <td className={TDR}>{USD.format(k.noLeadCost)}</td>
                <td className={TDR}>{k.cost > 0 ? `${Math.round((k.closeVariantCost / k.cost) * 100)}%` : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > 15 && (
        <Button type="button" variant="outline" size="sm" className="mt-3" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${rows.length}`}
        </Button>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Send to negatives
// ---------------------------------------------------------------------------

const MATCH_CHOICES: Array<{ key: NegativeMatchType; label: string; detail: string }> = [
  { key: "EXACT", label: "Exact", detail: "Blocks only that exact search" },
  { key: "PHRASE", label: "Phrase", detail: "Blocks any search containing it, in that order" },
  { key: "BROAD", label: "Broad", detail: "Blocks any search with all its words, in any order" },
];

type DestKind = NegativeDestination["kind"];

// One other client's account in a cross-account batch: the selected terms
// that ran there, added to the campaign(s) they ran in there.
type OtherBatch = { clientId: string; name: string; items: NegativeRequestItem[] };
type OtherCheck = OtherBatch & { check: NegativesCheck | null; error: string | null };
type OtherDone = {
  clientId: string;
  name: string;
  created: number;
  unconfirmed: number;
  refused: Array<{ text: string; where: string; message: string }>;
  error: string | null;
  unknown?: boolean;
};

type SendState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "checked"; check: NegativesCheck; others: OtherCheck[] }
  | { kind: "creating"; check: NegativesCheck; others: OtherCheck[] }
  | { kind: "done"; result: Extract<NegativesResult, { ok: true }>; others: OtherDone[] }
  | { kind: "error"; message: string; unknown?: boolean };

function SendPanel({
  clientId,
  channel,
  selected,
  leadTerms,
  others,
  onRemove,
  onClear,
}: {
  clientId: string;
  channel: Channel;
  selected: Selected[];
  leadTerms: ReviewTerm[];
  others: Record<string, OtherAccount[]>;
  onRemove: (key: string) => void;
  onClear: () => void;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [match, setMatch] = useState<NegativeMatchType>("EXACT");
  const [dest, setDest] = useState<DestKind>("campaign");
  const [listId, setListId] = useState("");
  const [lists, setLists] = useState<NegativeListOption[] | null>(null);
  const [listsError, setListsError] = useState<string | null>(null);
  const [state, setState] = useState<SendState>({ kind: "idle" });
  const [everywhere, setEverywhere] = useState(false);

  const hasWords = selected.some((s) => s.kind === "word");
  const cost = selected.reduce((n, s) => n + s.cost, 0);
  // A word is always a phrase negative; a term uses the chosen match type.
  const matchOf = (s: Selected): NegativeMatchType => (s.kind === "word" ? "PHRASE" : match);
  const items: NegativeRequestItem[] = selected.map((s) => ({ text: s.text, matchType: matchOf(s), campaignIds: s.campaignIds, adGroupIds: s.adGroupIds }));
  // Words and Performance Max terms have no ad group to go to; if that was
  // chosen before one was ticked, they go to the campaign and the buttons
  // show it.
  const destKind: DestKind = dest === "ad_group" && (hasWords || channel !== "search") ? "campaign" : dest;
  const destination: NegativeDestination | null =
    destKind === "list" ? (listId ? { kind: "list", sharedSetId: listId } : null) : { kind: destKind };

  // Anything that changes what would be sent makes an earlier check stale.
  const selectionKey = selected.map((x) => `${x.key}|${x.campaignIds.join(",")}`).join("\n");
  useEffect(() => {
    setState((st) => (st.kind === "checked" || st.kind === "error" ? { kind: "idle" } : st));
  }, [selectionKey]);

  // The other accounts the selected terms also ran in. A term is added
  // there only where it is still open, brought no lead in that account and
  // isn't one of that account's own keywords — and always as an EXACT
  // negative: this page can't see what else a phrase or broad negative
  // would block over there, and exact blocks that one search only.
  const { otherBatches, otherLeads, otherKeywords } = useMemo(() => {
    const byClient = new Map<string, OtherBatch>();
    const leads: Array<{ term: string; name: string }> = [];
    const keywords: Array<{ term: string; name: string }> = [];
    for (const s of selected) {
      if (s.kind !== "term") continue;
      for (const o of others[s.text] ?? []) {
        if (o.lead) {
          leads.push({ term: s.text, name: o.name });
          continue;
        }
        if (o.isKeyword) {
          keywords.push({ term: s.text, name: o.name });
          continue;
        }
        if (o.openCost <= 0 || o.campaignIds.length === 0) continue;
        const b = byClient.get(o.clientId) ?? { clientId: o.clientId, name: o.name, items: [] };
        b.items.push({ text: s.text, matchType: "EXACT", campaignIds: o.campaignIds, adGroupIds: [] });
        byClient.set(o.clientId, b);
      }
    }
    return { otherBatches: [...byClient.values()].sort((a, b) => a.name.localeCompare(b.name)), otherLeads: leads, otherKeywords: keywords };
  }, [selected, others]);
  const otherTermCount = otherBatches.reduce((n, b) => n + b.items.length, 0);

  // Would any of these also block a term that brought a lead?
  const conflicts = useMemo(() => {
    const out: Array<{ negative: string; term: string }> = [];
    for (const s of selected) {
      const m = s.kind === "word" ? "PHRASE" : match;
      for (const t of leadTerms) {
        if (t.searchTerm === s.text && s.kind === "term") continue;
        if (wouldBlock(s.text, m, t.searchTerm)) out.push({ negative: s.text, term: t.searchTerm });
      }
    }
    return out;
  }, [selected, match, leadTerms]);
  const selfLeads = selected.filter((s) => s.kind === "term" && leadTerms.some((t) => t.searchTerm === s.text));

  const post = async (body: unknown, forClient = clientId) => {
    const res = await fetch(`/api/ads/${forClient}/negatives`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const json = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, json };
  };
  const reset = () => setState({ kind: "idle" });

  const loadLists = async () => {
    if (lists) return;
    setListsError(null);
    try {
      const r = await post({ action: "destinations" });
      if (!r.ok) throw new Error(r.json?.error ?? "Couldn't read the account's negative lists.");
      setLists(r.json.lists as NegativeListOption[]);
    } catch (e) {
      setListsError(e instanceof Error ? e.message : "Couldn't read the account's negative lists.");
    }
  };

  const check = async () => {
    if (!destination) return;
    setState({ kind: "checking" });
    try {
      const r = await post({ action: "check", items, destination });
      if (!r.ok) throw new Error(r.json?.error ?? "The check failed.");
      // Each other account is checked on its own: its own live read, its own
      // Google dry run. One failing never hides the rest.
      const otherChecks: OtherCheck[] = [];
      for (const b of everywhere ? otherBatches : []) {
        try {
          const o = await post({ action: "check", items: b.items, destination: { kind: "campaign" } }, b.clientId);
          if (!o.ok) throw new Error(o.json?.error ?? "The check failed.");
          otherChecks.push({ ...b, check: o.json.check as NegativesCheck, error: null });
        } catch (e) {
          otherChecks.push({ ...b, check: null, error: e instanceof Error ? e.message : "The check failed." });
        }
      }
      setState({ kind: "checked", check: r.json.check as NegativesCheck, others: otherChecks });
    } catch (e) {
      setState({ kind: "error", message: e instanceof Error ? e.message : "The check failed." });
    }
  };

  const create = async (c: NegativesCheck, otherChecks: OtherCheck[]) => {
    if (!destination) return;
    setState({ kind: "creating", check: c, others: otherChecks });
    try {
      // Nothing to add in this account (all already negatives) but something
      // in another: this account is skipped, not sent.
      let result: NegativesResult = { ok: true, created: [], refused: [], skipped: c.skipped, unconfirmed: [] };
      if (c.ready && c.fingerprint) {
        const r = await post({ action: "create", items, destination, fingerprint: c.fingerprint });
        const got = r.json?.result as NegativesResult | undefined;
        if (!got) {
          // An error the server put into words came before anything was
          // sent to Google; no readable answer at all means it isn't known.
          setState(
            typeof r.json?.error === "string"
              ? { kind: "error", message: `${r.json.error} Nothing was added.` }
              : { kind: "error", unknown: true, message: "No answer from the server — check Google Ads before trying again." },
          );
          return;
        }
        result = got;
      }
      if (!result.ok) {
        setState({ kind: "error", message: result.error, unknown: result.unknown });
        return;
      }
      // This account is done. Now each other account, one at a time; a
      // failure in one is reported and the rest still run.
      const done: OtherDone[] = [];
      for (const o of otherChecks) {
        if (!o.check?.ready || !o.check.fingerprint) continue;
        try {
          const or = await post({ action: "create", items: o.items, destination: { kind: "campaign" }, fingerprint: o.check.fingerprint }, o.clientId);
          const res = or.json?.result as NegativesResult | undefined;
          const base = { clientId: o.clientId, name: o.name, created: 0, unconfirmed: 0, refused: [] };
          if (!res) {
            done.push(
              typeof or.json?.error === "string"
                ? { ...base, error: `${or.json.error} Nothing was added.` }
                : { ...base, unknown: true, error: "No answer from the server — check Google Ads for that account." },
            );
            continue;
          }
          done.push(
            res.ok
              ? { ...base, created: res.created.length, unconfirmed: res.unconfirmed.length, refused: res.refused, error: null }
              : { ...base, error: res.error, unknown: res.unknown },
          );
        } catch (e) {
          done.push({ clientId: o.clientId, name: o.name, created: 0, unconfirmed: 0, refused: [], unknown: true, error: e instanceof Error ? e.message : "No answer — check Google Ads for that account." });
        }
      }
      setState({ kind: "done", result, others: done });
      router.refresh();
    } catch (e) {
      setState({ kind: "error", unknown: true, message: e instanceof Error ? e.message : "No answer — check Google Ads before trying again." });
    }
  };

  if (state.kind === "done") {
    const r = state.result;
    return (
      <div className="sticky bottom-4 z-10 space-y-3 rounded-lg border bg-card p-4 shadow-lg">
        {r.created.length > 0 ? (
          <Banner tone="success" title={`Added ${r.created.length} negative keyword${r.created.length === 1 ? "" : "s"} in Google Ads`}>
            They take effect right away, and the searches they block now show as blocked above. Added one by mistake? “Negatives added from
            here” further down this page can undo any of them.
          </Banner>
        ) : (
          <Banner tone="info" title="Nothing was added in this account">
            {r.refused.length > 0 || r.unconfirmed.length > 0 ? "See below." : "Everything selected was already a negative here."}
          </Banner>
        )}
        {r.unconfirmed.length > 0 && (
          <Banner tone="error" title={`${r.unconfirmed.length} not confirmed — check Google Ads`}>
            Google neither confirmed nor refused these, so it isn&apos;t known whether they were added.
            <LineList lines={r.unconfirmed.map((x) => `${x.text} (${x.matchType.toLowerCase()}) → ${x.where}`)} />
          </Banner>
        )}
        {r.refused.length > 0 && (
          <Banner tone="warning" title={`Google refused ${r.refused.length} — not added`}>
            <LineList lines={r.refused.map((x) => `${x.text} (${x.matchType.toLowerCase()}) → ${x.where}: ${x.message}`)} />
          </Banner>
        )}
        {r.skipped.length > 0 && <p className="text-xs text-muted-foreground">{r.skipped.length} left out because they were already negatives there.</p>}
        {state.others.map((o) =>
          o.error ? (
            <Banner key={o.clientId} tone="error" title={`${o.name}: ${o.unknown ? "not confirmed — check Google Ads" : "not added"}`}>
              {o.error}
            </Banner>
          ) : (
            <Banner
              key={o.clientId}
              tone={o.unconfirmed > 0 ? "error" : o.refused.length > 0 || o.created === 0 ? "warning" : "success"}
              title={`${o.name}: added ${o.created}${o.refused.length > 0 ? `, Google refused ${o.refused.length}` : ""}${o.unconfirmed > 0 ? `, ${o.unconfirmed} not confirmed — check Google Ads` : ""}`}
            >
              {o.refused.length > 0 && <LineList lines={o.refused.map((x) => `${x.text} → ${x.where}: ${x.message}`)} />}
            </Banner>
          ),
        )}
        {state.others.some((o) => o.created > 0) && (
          <p className="text-xs text-muted-foreground">
            To undo one added in another account, open that account&apos;s search terms page — each account keeps its own “Negatives added from
            here”.
          </p>
        )}
        <Button
          type="button"
          onClick={() => {
            onClear();
            reset();
            setOpen(false);
          }}
        >
          Done
        </Button>
      </div>
    );
  }

  if (!open) {
    return (
      <div className="sticky bottom-4 z-10 flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-4 shadow-lg">
        <div className="text-sm">
          <span className="font-medium">{selected.length} selected</span>
          <span className="text-muted-foreground"> · {USD.format(cost)} spent on them</span>
        </div>
        <div className="flex gap-2">
          <Button type="button" variant="outline" onClick={onClear}>
            Clear
          </Button>
          <Button type="button" onClick={() => setOpen(true)}>
            <Ban className="mr-1.5 h-4 w-4" />
            Add as negative keywords…
          </Button>
        </div>
      </div>
    );
  }

  const busy = state.kind === "checking" || state.kind === "creating";
  const checked = state.kind === "checked" || state.kind === "creating" ? state.check : null;
  const checkedOthers = state.kind === "checked" || state.kind === "creating" ? state.others : [];
  const otherReady = checkedOthers.reduce((n, o) => n + (o.check?.ready ? o.check.willCreate.length : 0), 0);

  return (
    <div className="sticky bottom-4 z-10 max-h-[80vh] space-y-4 overflow-y-auto rounded-lg border bg-card p-4 shadow-lg">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="font-display text-base font-semibold">Add {selected.length} as negative keywords</h3>
          <p className="text-xs text-muted-foreground">
            This only adds negative keywords — nothing else in the account is touched. Google checks them first, nothing is added until you
            confirm, and anything added can be undone afterwards.
          </p>
        </div>
        <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)} disabled={busy}>
          Close
        </Button>
      </div>

      <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
        {selected.map((s) => (
          <button
            key={s.key}
            type="button"
            disabled={busy}
            onClick={() => {
              onRemove(s.key);
              reset();
            }}
            title="Remove from this batch"
            className="rounded-full border px-2.5 py-1 text-xs hover:border-foreground/40"
          >
            {s.text} <span className="text-muted-foreground">· {matchOf(s).toLowerCase()} ×</span>
          </button>
        ))}
      </div>

      <div>
        <div className="mb-1.5 text-xs font-medium">How search terms should match{hasWords ? " (words are always added as phrase)" : ""}</div>
        <div role="radiogroup" aria-label="Match type" className="grid gap-2 sm:grid-cols-3">
          {MATCH_CHOICES.map((m) => (
            <button
              key={m.key}
              type="button"
              role="radio"
              aria-checked={match === m.key}
              disabled={busy}
              onClick={() => {
                setMatch(m.key);
                reset();
              }}
              className={cn(
                "rounded-lg border px-3 py-2 text-left disabled:opacity-50",
                match === m.key ? "border-brand bg-brand/10" : "border-border bg-card hover:border-foreground/40",
              )}
            >
              <div className="text-sm font-medium">{m.label}</div>
              <div className="text-xs text-muted-foreground">{m.detail}</div>
            </button>
          ))}
        </div>
      </div>

      <div>
        <div className="mb-1.5 text-xs font-medium">Where to add them</div>
        <div role="radiogroup" aria-label="Destination" className="grid gap-2 sm:grid-cols-3">
          {(
            [
              { key: "campaign", label: "The campaign it ran in", detail: "Each term is blocked in its own campaign(s)" },
              ...(channel === "search" && !hasWords
                ? [{ key: "ad_group", label: "The ad group it ran in", detail: "Blocked only in that ad group — the term can still match elsewhere" }]
                : []),
              { key: "list", label: "A negative keyword list", detail: "Blocked in every campaign the list is attached to" },
            ] as Array<{ key: DestKind; label: string; detail: string }>
          ).map((d) => (
            <button
              key={d.key}
              type="button"
              role="radio"
              aria-checked={destKind === d.key}
              disabled={busy}
              onClick={() => {
                setDest(d.key);
                reset();
                if (d.key === "list") void loadLists();
              }}
              className={cn(
                "rounded-lg border px-3 py-2 text-left disabled:opacity-50",
                destKind === d.key ? "border-brand bg-brand/10" : "border-border bg-card hover:border-foreground/40",
              )}
            >
              <div className="text-sm font-medium">{d.label}</div>
              <div className="text-xs text-muted-foreground">{d.detail}</div>
            </button>
          ))}
        </div>
        {destKind === "list" && (
          <div className="mt-2">
            {listsError ? (
              <Banner tone="error" title="Couldn't read the account's negative lists">
                {listsError}
              </Banner>
            ) : !lists ? (
              <ThinkingShimmer>Reading the account&apos;s negative lists…</ThinkingShimmer>
            ) : lists.length === 0 ? (
              <p className="text-xs text-muted-foreground">This account has no negative keyword lists. Create one in Google Ads, or add to the campaign instead.</p>
            ) : (
              <>
                <div className="w-full sm:w-96">
                  <SelectMenu
                    aria-label="Negative keyword list"
                    value={listId}
                    disabled={busy}
                    onChange={(e) => {
                      setListId(e.target.value);
                      reset();
                    }}
                  >
                    <option value="" hidden>
                      Choose a list…
                    </option>
                    {lists.map((l) => (
                      <option key={l.sharedSetId} value={l.sharedSetId} disabled={!l.canAdd}>
                        {l.name} — {l.canAdd ? (l.accountLevel ? "whole account" : `${l.campaigns} campaign${l.campaigns === 1 ? "" : "s"}`) : "managed in the manager account"}
                      </option>
                    ))}
                  </SelectMenu>
                </div>
                {lists.some((l) => !l.canAdd) && (
                  <p className="mt-1.5 text-xs text-muted-foreground">
                    Lists managed in the manager account are shared across clients and can only be edited there, so they can&apos;t be picked here.
                  </p>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {channel === "search" && (otherBatches.length > 0 || otherLeads.length > 0 || otherKeywords.length > 0) && (
        <div className="rounded-lg border p-3">
          {otherBatches.length > 0 ? (
            <label className="flex cursor-pointer items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4"
                checked={everywhere}
                disabled={busy}
                onChange={(e) => {
                  setEverywhere(e.target.checked);
                  reset();
                }}
              />
              <span>
                <span className="font-medium">
                  Also add in {otherBatches.length} other account{otherBatches.length === 1 ? "" : "s"} where {otherTermCount === 1 ? "this term" : "these terms"} ran
                </span>
                <span className="mt-0.5 block text-xs text-muted-foreground">
                  {otherBatches.map((b) => `${b.name} (${b.items.length})`).join(" · ")}. Each term goes on the campaign it ran in there, always as
                  an exact negative — it blocks that one search and nothing else, whatever match type is chosen above. Each account is checked
                  with Google separately. Words are never added in other accounts.
                </span>
              </span>
            </label>
          ) : (
            <p className="text-xs text-muted-foreground">These terms also ran in other accounts, but nowhere they can be added.</p>
          )}
          {otherKeywords.length > 0 && (
            <p className="mt-2 text-xs text-muted-foreground">
              Left out of other accounts because it is one of their own keywords:{" "}
              {otherKeywords.slice(0, 6).map((l) => `“${l.term}” in ${l.name}`).join("; ")}
              {otherKeywords.length > 6 ? ` and ${otherKeywords.length - 6} more` : ""}.
            </p>
          )}
          {otherLeads.length > 0 && (
            <p className="mt-2 text-xs text-amber-800 dark:text-amber-400">
              Left out of other accounts because the term brought a lead there:{" "}
              {otherLeads.slice(0, 6).map((l) => `“${l.term}” in ${l.name}`).join("; ")}
              {otherLeads.length > 6 ? ` and ${otherLeads.length - 6} more` : ""}.
            </p>
          )}
        </div>
      )}

      {selfLeads.length > 0 && (
        <Banner tone="warning" title={`${selfLeads.length} of these brought a lead`}>
          <LineList lines={selfLeads.map((s) => s.text)} />
        </Banner>
      )}
      {conflicts.length > 0 && (
        <Banner tone="warning" title={`These would also block ${new Set(conflicts.map((c) => c.term)).size} search term${new Set(conflicts.map((c) => c.term)).size === 1 ? "" : "s"} that brought leads`}>
          <LineList lines={conflicts.map((c) => `“${c.negative}” blocks “${c.term}”`)} />
          <p className="mt-1">Remove them from the batch above, or use Exact so only the term itself is blocked.</p>
        </Banner>
      )}

      {state.kind === "error" && (
        <Banner tone="error" title={state.unknown ? "Not confirmed — check Google Ads" : "Not added"}>
          {state.message}
        </Banner>
      )}

      {checked && (
        <div className="space-y-2 text-sm">
          {checked.willCreate.length > 0 ? (
            <Banner tone="success" title={`Google accepts ${checked.willCreate.length} — ready to add`}>
              <LineList lines={checked.willCreate.map((x) => `${x.text} (${x.matchType.toLowerCase()}) → ${x.where}`)} />
            </Banner>
          ) : (
            <Banner tone="info" title="Nothing to add">
              Everything selected is already a negative there, or was refused.
            </Banner>
          )}
          {checked.skipped.length > 0 && (
            <Banner tone="info" title={`${checked.skipped.length} left out`}>
              <LineList lines={checked.skipped.map((x) => `${x.text}${x.where ? ` → ${x.where}` : ""}: ${x.reason}`)} />
            </Banner>
          )}
          {checked.refused.length > 0 && (
            <Banner tone="warning" title={`Google refuses ${checked.refused.length} — they won't be added`}>
              <LineList lines={checked.refused.map((x) => `${x.text} → ${x.where}: ${x.message}`)} />
            </Banner>
          )}
          {checkedOthers.map((o) =>
            o.error || !o.check ? (
              <Banner key={o.clientId} tone="error" title={`${o.name}: couldn't be checked — it will be skipped`}>
                {o.error}
              </Banner>
            ) : o.check.ready ? (
              <Banner key={o.clientId} tone="success" title={`${o.name}: Google accepts ${o.check.willCreate.length}`}>
                <LineList
                  lines={[
                    ...o.check.willCreate.map((x) => `${x.text} (${x.matchType.toLowerCase()}) → ${x.where}`),
                    ...o.check.skipped.map((x) => `Left out — ${x.text}${x.where ? ` → ${x.where}` : ""}: ${x.reason}`),
                    ...o.check.refused.map((x) => `Refused — ${x.text} → ${x.where}: ${x.message}`),
                  ]}
                />
              </Banner>
            ) : (
              <Banner key={o.clientId} tone="info" title={`${o.name}: nothing to add`}>
                Already negatives there, or refused by Google.
              </Banner>
            ),
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {busy && <ThinkingShimmer>{state.kind === "checking" ? "Checking with Google…" : "Adding in Google Ads…"}</ThinkingShimmer>}
        {checked && (checked.ready || otherReady > 0) ? (
          <Button type="button" disabled={busy} onClick={() => void create(checked, checkedOthers)}>
            <ShieldCheck className="mr-1.5 h-4 w-4" />
            Add {(checked.ready ? checked.willCreate.length : 0) + otherReady} negative keyword
            {(checked.ready ? checked.willCreate.length : 0) + otherReady === 1 ? "" : "s"}
            {otherReady > 0 ? ` across ${(checked.ready ? 1 : 0) + checkedOthers.filter((o) => o.check?.ready).length} account${(checked.ready ? 1 : 0) + checkedOthers.filter((o) => o.check?.ready).length === 1 ? "" : "s"}` : ""}
          </Button>
        ) : (
          <Button type="button" disabled={busy || !destination} onClick={() => void check()}>
            Check with Google
          </Button>
        )}
      </div>
    </div>
  );
}

function LineList({ lines }: { lines: string[] }) {
  const [all, setAll] = useState(false);
  const list = all ? lines : lines.slice(0, 6);
  return (
    <>
      <ul className="mt-1 space-y-0.5 text-xs">
        {list.map((l, i) => (
          <li key={i}>{l}</li>
        ))}
      </ul>
      {lines.length > 6 && (
        <button type="button" className="mt-1 text-xs underline" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${lines.length}`}
        </button>
      )}
    </>
  );
}
