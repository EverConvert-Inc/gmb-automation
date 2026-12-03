import type { Metadata } from "next";
import Link from "next/link";
import { Card, CardContent } from "@/components/ui/card";
import { GoogleAdsHeadlineSuggest } from "@/components/google-ads-headline-suggest";
import { getMorningBrief } from "@/lib/queries-ads-morning-brief";
import { BRIEF, type AccountBrief } from "@/lib/ads-morning-brief";
import { yesterdayIsoEastern } from "@/lib/date-utils";
import { fmtDay } from "@/components/ads-dashboard-ui";
import { money0 } from "@/lib/google-ads-format";
import { cn } from "@/lib/utils";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Google Ads — Morning brief" };

const conv = (n: number) => (Number.isInteger(Math.round(n * 10) / 10) ? String(Math.round(n)) : n.toFixed(1));

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <Card>
      <CardContent className="p-4">
        <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</div>
        <div className="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
      </CardContent>
    </Card>
  );
}

function statLine(a: AccountBrief): string {
  const parts = [
    `Yesterday ${money0(a.spendYesterday)}`,
    `7 days ${money0(a.spend7)}`,
    `${conv(a.conv7)} conversions`,
  ];
  if (a.calls7 !== null) parts.push(`${a.calls7} calls`);
  if (a.signed7 !== null) parts.push(`${a.signed7} signed`);
  if (a.costPerLead !== null) parts.push(`${money0(a.costPerLead)} per lead (30 days)`);
  return parts.join(" · ");
}

function Section({ tone, title, children }: { tone: "red" | "amber" | "green"; title: string; children: React.ReactNode }) {
  const dot = { red: "bg-red-500", amber: "bg-amber-500", green: "bg-emerald-500" }[tone];
  return (
    <div>
      <div className="mb-1 flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
        <span className={cn("h-1.5 w-1.5 rounded-full", dot)} aria-hidden />
        {title}
      </div>
      <ul className="space-y-1 pl-3 text-sm">{children}</ul>
    </div>
  );
}

// Morning brief for every Google Ads account: what was spent, what came of
// it, and one line each on what to pause, what's getting more expensive and
// what to scale. Stored data only (synced overnight); read-only.
export default async function MorningBriefPage() {
  const b = await getMorningBrief(yesterdayIsoEastern());
  const active = b.accounts.filter((a) => a.pause.length > 0 || a.costUp || a.scale);
  const quiet = b.accounts.filter((a) => !(a.pause.length > 0 || a.costUp || a.scale));

  return (
    <div className="space-y-6">
      <header>
        <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">Google Ads</div>
        <h1 className="font-display text-3xl font-bold tracking-tight">Morning brief</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Through {fmtDay(b.through)} · last 7 days from {fmtDay(b.windowFrom)}. Suggestions only — nothing here changes
          anything in Google Ads.
        </p>
      </header>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <Kpi label="Spent yesterday" value={money0(b.totals.spendYesterday)} />
        <Kpi label="Spent, 7 days" value={money0(b.totals.spend7)} />
        <Kpi label="Conversions, 7 days" value={conv(b.totals.conv7)} />
        <Kpi label="Calls, 7 days" value={String(b.totals.calls7)} />
        <Kpi label="Signed, 7 days" value={String(b.totals.signed7)} />
      </div>

      {active.length === 0 && (
        <Card>
          <CardContent className="p-6 text-sm text-muted-foreground">Nothing to pause, no cost spikes, nothing to scale.</CardContent>
        </Card>
      )}

      {active.map((a) => (
        <Card key={a.clientId}>
          <CardContent className="space-y-3 p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <Link href={`/ads/${a.clientId}/search-terms`} className="font-medium hover:underline">
                {a.name}
              </Link>
              <span className="text-xs text-muted-foreground">{statLine(a)}</span>
            </div>
            {a.pause.length > 0 && (
              <Section tone="red" title="Pause">
                {a.pause.map((p) => (
                  <li key={p.text}>{p.text}</li>
                ))}
              </Section>
            )}
            {a.costUp && (
              <Section tone="amber" title="Getting more expensive">
                <li>{a.costUp.text}</li>
              </Section>
            )}
            {a.scale && (
              <Section tone="green" title="Scale">
                <li>{a.scale}</li>
              </Section>
            )}
            {a.notes.map((n) => (
              <p key={n} className="text-xs text-muted-foreground">
                {n}
              </p>
            ))}
            <GoogleAdsHeadlineSuggest clientId={a.clientId} />
          </CardContent>
        </Card>
      ))}

      {quiet.length > 0 && (
        <Card>
          <CardContent className="p-0">
            <div className="border-b px-4 py-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Nothing flagged ({quiet.length})
            </div>
            <ul className="divide-y">
              {quiet.map((a) => (
                <li key={a.clientId} className="space-y-1 px-4 py-2">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                    <Link href={`/ads/${a.clientId}/search-terms`} className="text-sm hover:underline">
                      {a.name}
                    </Link>
                    <span className="text-xs text-muted-foreground">{statLine(a)}</span>
                  </div>
                  {a.notes.map((n) => (
                    <p key={n} className="text-xs text-muted-foreground">
                      {n}
                    </p>
                  ))}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <p className="text-xs text-muted-foreground">
        Pause: a search term or campaign that spent at least {BRIEF.pauseMultiple}× the account&apos;s own cost per lead
        (last {BRIEF.baselineDays} days) with no conversion in {BRIEF.windowDays} days. Getting more expensive: cost per
        lead up {Math.round(BRIEF.cplRiseShare * 100)}%+ week over week, on {BRIEF.cplMinConversions}+ conversions in both
        weeks. Scale: losing Search impressions to budget while signing cases cheaper than the portfolio. Conversions are
        Google Ads&apos;; calls and signed cases are CallRail&apos;s (PPC + PMax).
      </p>
    </div>
  );
}
