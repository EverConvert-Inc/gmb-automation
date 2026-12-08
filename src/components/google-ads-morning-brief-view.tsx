import Link from "next/link";
import { Card, CardContent } from "@/components/ui/card";
import { GoogleAdsHeadlineSuggest } from "@/components/google-ads-headline-suggest";
import { BRIEF, BRIEF_SECTIONS, OPPORTUNITIES_COUNTED_FROM, callLine, type AccountBrief } from "@/lib/ads-morning-brief";
import type { MorningBrief } from "@/lib/queries-ads-morning-brief";
import type { HeadlineRound } from "@/lib/queries-ads-headline-suggestions";
import { fmtDay } from "@/components/ads-dashboard-ui";
import { money0 } from "@/lib/google-ads-format";
import { cn } from "@/lib/utils";

const conv = (n: number) => (Number.isInteger(Math.round(n * 10) / 10) ? String(Math.round(n)) : n.toFixed(1));

// The evidence line under an account's name: spend against its usual day,
// then leads (CallRail calls first — they're the leads), Google's count, and
// signed cases only when there are any.
function statLine(a: AccountBrief): string {
  const parts = [`Yesterday ${money0(a.spendYesterday)} (usual ${money0(a.spendUsual)}/day)`, `7 days ${money0(a.spend7)}`];
  const calls = callLine(a, OPPORTUNITIES_COUNTED_FROM);
  if (calls) parts.push(calls);
  parts.push(`${conv(a.conv7)} Google conversion${a.conv7 === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

const DOT = { red: "bg-red-500", amber: "bg-amber-500", green: "bg-emerald-500", muted: "bg-muted-foreground/40" };

type Rounds = Record<string, HeadlineRound & { rounds: number }>;

function AccountCard({ a, round }: { a: AccountBrief; round?: (HeadlineRound & { rounds: number }) | null }) {
  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <Link href={`/ads/${a.clientId}/search-terms`} className="font-medium hover:underline">
            {a.name}
          </Link>
          <span className="text-xs text-muted-foreground">{statLine(a)}</span>
        </div>
        {BRIEF_SECTIONS.map((s) => {
          const list = a.items.filter((x) => x.kind === s.kind);
          if (list.length === 0) return null;
          return (
            <div key={s.kind}>
              <div className="mb-1 flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                <span className={cn("h-1.5 w-1.5 rounded-full", DOT[s.tone])} aria-hidden />
                {s.title}
              </div>
              <ul className="space-y-1 pl-3 text-sm">
                {list.map((x) => (
                  <li key={x.text}>{x.text}</li>
                ))}
              </ul>
            </div>
          );
        })}
        {a.notes.map((n) => (
          <p key={n} className="text-xs text-muted-foreground">
            {n}
          </p>
        ))}
        <GoogleAdsHeadlineSuggest clientId={a.clientId} initial={round ?? null} />
      </CardContent>
    </Card>
  );
}

export function GoogleAdsMorningBriefView({ b, headlineRounds = {} }: { b: MorningBrief; headlineRounds?: Rounds }) {
  const active = b.accounts.filter((a) => a.items.length > 0);
  const quiet = b.accounts.filter((a) => a.items.length === 0);
  const urgent = active.filter((a) => a.urgency === 0).length;
  const t = b.totals;
  const leads =
    t.opps7 === null
      ? `${t.calls7} first-time calls (opportunities counted from ${OPPORTUNITIES_COUNTED_FROM}) and ${t.signed7} signed`
      : `${t.calls7} first-time calls, ${t.opps7} opportunities and ${t.signed7} signed`;

  return (
    <div className="space-y-6">
      <header>
        <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">Google Ads</div>
        <h1 className="font-display text-3xl font-bold tracking-tight">Morning brief</h1>
        <p className="mt-2 max-w-3xl text-base">
          {b.accounts.length} accounts spent <span className="font-semibold">{money0(b.totals.spendYesterday)}</span> yesterday
          and {money0(b.totals.spend7)} this week: <span className="font-semibold">{leads}</span>.{" "}
          {active.length === 0
            ? "Nothing needs doing."
            : `${active.length} need${active.length === 1 ? "s" : ""} something${urgent > 0 ? `, ${urgent} urgently` : ""}.`}
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          Through {fmtDay(b.through)} · week from {fmtDay(b.windowFrom)}. Suggestions only — nothing here changes anything
          in Google Ads.
        </p>
      </header>

      {active.map((a) => (
        <AccountCard key={a.clientId} a={a} round={headlineRounds[a.clientId]} />
      ))}

      {quiet.length > 0 && (
        <Card>
          <CardContent className="p-0">
            <div className="border-b px-4 py-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Nothing to do ({quiet.length})
            </div>
            <ul className="divide-y">
              {quiet.map((a) => (
                <li key={a.clientId} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 py-2">
                  <Link href={`/ads/${a.clientId}/search-terms`} className="text-sm hover:underline">
                    {a.name}
                  </Link>
                  <span className="text-xs text-muted-foreground">{statLine(a)}</span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer">How this is decided</summary>
        <ul className="mt-2 list-disc space-y-1 pl-5">
          <li>
            When Google records under {Math.round(BRIEF.trackingShare * 100)}% of the account&apos;s CallRail calls as
            conversions (on {BRIEF.trackingMinCalls}+ calls), search terms and campaigns aren&apos;t judged on Google
            conversions for it. Whether its real calls reach Google is checked weekly on Reconciliation. Check tracking:
            spending with no conversion in 30 days and no CallRail linked.
          </li>
          <li>
            Spent far less / far more than usual: yesterday at or below {Math.round(BRIEF.dropShare * 100)}% of the account&apos;s usual day, or
            {" "}{BRIEF.spikeMultiple}×+ above it (and ${BRIEF.spikeMinDollars}+ more).
          </li>
          <li>
            Add as negatives: search terms that spent {BRIEF.pauseMultiple}× the account&apos;s cost per lead (last{" "}
            {BRIEF.baselineDays} days) with no conversion this week. Campaigns past the same bar are listed for review —
            never to pause.
          </li>
          <li>
            Getting more expensive: cost per call (or per conversion without CallRail) up{" "}
            {Math.round(BRIEF.costRiseShare * 100)}%+ on last week, on {BRIEF.costMinLeads}+ leads in both weeks.
          </li>
          <li>Room to scale: losing Search impressions to budget while signing cases cheaper than the other accounts.</li>
        </ul>
      </details>
    </div>
  );
}
