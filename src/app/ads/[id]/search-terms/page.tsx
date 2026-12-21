import { notFound } from "next/navigation";
import type { Metadata } from "next";
import Link from "next/link";
import { Ban, CircleDollarSign, EyeOff, Scale, ShieldCheck, Target } from "lucide-react";
import { SearchTermsReview } from "@/components/ads-search-terms-review";
import { NegativeHistory } from "@/components/ads-negative-history";
import { negativeHistory } from "@/lib/google-ads-negatives";
import { SectionCard } from "@/components/ui/section-card";
import { StatTile } from "@/components/ui/stat-tile";
import {
  AdsDashboardHeader,
  Change,
  fmtConv,
  fmtDay,
  fmtInt,
  fmtUsd,
  StoredDataBanners,
  TD,
  TDR,
  TH,
  THEAD,
  THR,
} from "@/components/ads-dashboard-ui";
import {
  getAdsDashboardClient,
  getSearchTermsReport,
  getSearchTermsReview,
  type SearchTermChannel,
  type Totals,
} from "@/lib/queries-ads-dashboard";
import { isFullySynced, resolveWindow } from "@/lib/ads-dashboard-compare";
import { daysAgoIsoEastern, yesterdayIsoEastern } from "@/lib/date-utils";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Search terms" };

function ReconRow({
  label,
  note,
  t,
  prior,
  total,
  comparable,
  gap = false,
  bold = false,
}: {
  comparable: boolean;
  label: string;
  note?: string;
  t: Totals;
  prior: Totals;
  total: Totals;
  gap?: boolean;
  bold?: boolean;
}) {
  return (
    <tr className={gap ? "bg-amber-500/[0.06]" : bold ? "bg-muted/40 font-semibold" : undefined}>
      <td className={TD}>
        <div className={bold ? undefined : "font-medium"}>{label}</div>
        {note && <div className="text-[10px] font-normal text-muted-foreground">{note}</div>}
      </td>
      <td className={TDR}>{fmtInt(t.clicks)}</td>
      <td className={TDR}>{fmtUsd(t.cost)}</td>
      <td className={TDR}>{total.cost > 0 ? `${((t.cost / total.cost) * 100).toFixed(0)}%` : "—"}</td>
      <td className={TDR}>{fmtConv(t.conversions)}</td>
      <td className={TDR}>
        <Change current={t.cost} prior={prior.cost} invert comparable={comparable} />
      </td>
    </tr>
  );
}

// Search terms for one client. The review list on top is what people act
// on: each term with its cost, whether it brought a lead (conversions split
// by action, so a phone tap isn't a lead), whether a negative already
// blocks it, and checkboxes to send terms to Google Ads as negatives.
// Below it, the reconciliation of listed terms against Search campaign
// totals with its two gap rows. ?channel=pmax shows Performance Max terms
// (stored apart; they have no ad group, keyword or reconciliation).
export default async function SearchTermsPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ from?: string; to?: string; compare?: string; channel?: string }>;
}) {
  const { id } = await params;
  const client = await getAdsDashboardClient(id);
  if (!client) notFound();
  const sp = await searchParams;
  const channel: SearchTermChannel = sp.channel === "pmax" ? "pmax" : "search";
  const through = yesterdayIsoEastern();
  const w = resolveWindow(sp, { from: daysAgoIsoEastern(30), to: through });
  const range = { from: w.from, to: w.to };
  const [report, review, history] = await Promise.all([
    getSearchTermsReport(id, range, w.prior),
    getSearchTermsReview(id, range, w.prior, through, channel),
    negativeHistory(id),
  ]);
  const rec = report.reconciliation;
  const prior = report.priorReconciliation;
  const comparable = isFullySynced(report.coverage) && isFullySynced(report.priorCoverage);
  const listedCost = rec.listedKeyworded.cost + rec.listedKeywordless.cost;
  const eyebrow = `Search campaigns · ${fmtDay(w.from)} – ${fmtDay(w.to)}`;
  const s = review.summary;
  const termSpend = s.review.cost + s.hold.cost + s.lead.cost + s.blocked.cost;
  const channelHref = (c: SearchTermChannel) =>
    `/ads/${client.id}/search-terms?from=${w.from}&to=${w.to}&compare=${w.mode}${c === "pmax" ? "&channel=pmax" : ""}`;

  return (
    <div className="space-y-6">
      <AdsDashboardHeader client={client} tab="search-terms" window={w} />
      <StoredDataBanners coverage={report.coverage} priorCoverage={report.priorCoverage} window={w} />

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-muted-foreground">Campaign type</span>
        {(
          [
            { key: "search", label: "Search" },
            { key: "pmax", label: "Performance Max" },
          ] as const
        ).map((c) => (
          <Link
            key={c.key}
            href={channelHref(c.key)}
            aria-current={channel === c.key ? "true" : undefined}
            className={
              channel === c.key
                ? "rounded-full border border-brand bg-brand/10 px-2.5 py-1 font-medium text-foreground"
                : "rounded-full border border-border bg-background px-2.5 py-1 text-muted-foreground hover:border-foreground/40 hover:text-foreground"
            }
          >
            {c.label}
          </Link>
        ))}
      </div>

      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <StatTile
          label="To review"
          value={fmtUsd(s.review.cost)}
          sublabel={`${fmtInt(s.review.terms)} terms with no lead`}
          icon={<Ban className="h-4 w-4" />}
          tone="brand"
        />
        <StatTile
          label="Already blocked"
          value={fmtUsd(s.blocked.cost)}
          sublabel={`${fmtInt(s.blocked.terms)} terms — a negative stops them now`}
          icon={<ShieldCheck className="h-4 w-4" />}
        />
        <StatTile
          label="Leads from listed terms"
          value={fmtConv(review.leads)}
          sublabel={review.costPerLead !== null ? `${fmtUsd(review.costPerLead)} per lead · phone taps not counted` : "phone taps not counted"}
          icon={<Target className="h-4 w-4" />}
        />
        {channel === "search" ? (
          <StatTile
            label="Spend with a visible term"
            value={rec.campaign.cost > 0 ? `${((listedCost / rec.campaign.cost) * 100).toFixed(0)}%` : "—"}
            sublabel={`${fmtUsd(listedCost)} of ${fmtUsd(rec.campaign.cost)}`}
            icon={<EyeOff className="h-4 w-4" />}
          />
        ) : (
          <StatTile
            label="Spend on listed terms"
            value={fmtUsd(termSpend)}
            sublabel="Terms with a click; Google lists only part of Performance Max"
            icon={<CircleDollarSign className="h-4 w-4" />}
          />
        )}
      </div>

      <SearchTermsReview
        key={`${channel}:${w.from}:${w.to}`}
        clientId={client.id}
        channel={channel}
        terms={review.terms}
        summary={review.summary}
        words={review.words}
        keywords={review.keywords}
        campaigns={review.campaigns}
        comparable={comparable}
        negativesKnown={review.negativesKnown}
        others={review.others}
        fileStem={`search-terms-${w.from}-to-${w.to}`}
      />

      <NegativeHistory clientId={client.id} batches={history} />

      {channel === "search" && (
      <SectionCard icon={<Scale className="h-4 w-4" />} title="Where the Search spend went" eyebrow={eyebrow}>
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-sm">
            <thead className={THEAD}>
              <tr>
                <th className={TH}> </th>
                <th className={THR}>Clicks</th>
                <th className={THR}>Cost</th>
                <th className={THR}>% of spend</th>
                <th className={THR}>Conversions</th>
                <th className={THR}>Cost change</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              <ReconRow comparable={comparable}
                label="Listed terms — triggered by a keyword"
                t={rec.listedKeyworded}
                prior={prior.listedKeyworded}
                total={rec.campaign}
              />
              <ReconRow comparable={comparable}
                label="Listed terms — no keyword"
                note="Shown by Google without any keyword of yours triggering them"
                t={rec.listedKeywordless}
                prior={prior.listedKeywordless}
                total={rec.campaign}
              />
              <ReconRow comparable={comparable}
                gap
                label="Gap 1 · Privacy-hidden terms"
                note="Keyword clicks whose search term Google withholds. Keyword totals minus the listed keyword-triggered terms."
                t={rec.privacyHidden}
                prior={prior.privacyHidden}
                total={rec.campaign}
              />
              <ReconRow comparable={comparable}
                gap
                label="Gap 2 · No-keyword clicks with no term reported"
                note={`Search campaign totals minus keyword totals (${fmtInt(rec.keywordlessAll.clicks)} clicks, ${fmtUsd(rec.keywordlessAll.cost)} had no keyword), minus the no-keyword terms listed above.`}
                t={rec.keywordlessUnlisted}
                prior={prior.keywordlessUnlisted}
                total={rec.campaign}
              />
            </tbody>
            <tfoot className="border-t">
              <ReconRow comparable={comparable} bold label="Search campaign total" t={rec.campaign} prior={prior.campaign} total={rec.campaign} />
            </tfoot>
          </table>
        </div>
        <p className="mt-3 text-xs text-muted-foreground">
          The four rows add up to the Search campaign total. Only terms with at least one click are
          stored, so impressions are not reconciled here.
        </p>
      </SectionCard>
      )}
    </div>
  );
}
