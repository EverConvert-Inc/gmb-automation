import Link from "next/link";
import type { Metadata } from "next";
import {
  BadgeCheck,
  CircleDollarSign,
  MessageSquare,
  PhoneCall,
  Settings as SettingsIcon,
} from "lucide-react";
import { buttonClasses } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { SectionCard } from "@/components/ui/section-card";
import { StatTile } from "@/components/ui/stat-tile";
import { DeltaPill } from "@/components/charts";
import { PpcDateRangeFilter } from "@/components/ppc-date-range-filter";
import { LsaReportTable } from "@/components/lsa-report-table";
import { StateBreakdownSection } from "@/components/state-breakdown-section";
import { EmailLsaReportButton } from "@/components/email-lsa-report-button";
import { SyncLsaNowButton } from "@/components/sync-lsa-now-button";
import { LsaBadLeadsButton } from "@/components/lsa-bad-leads-button";
import { getLsaReport, listLsaClients } from "@/lib/queries-lsa";
import { pickDefaultExpandedState } from "@/lib/report-grouping";
import { todayIsoEastern, firstOfMonthIsoEastern } from "@/lib/date-utils";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "LSA report",
};

const NUMBER_FMT = new Intl.NumberFormat();
function fmtNumber(n: number): string {
  return NUMBER_FMT.format(n);
}

function fmtUsdFromMicros(micros: bigint): string {
  const dollars = Number(micros / 10_000n) / 100;
  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: "USD",
  }).format(dollars);
}

function fmtUsdFromDollars(dollars: number): string {
  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: "USD",
  }).format(dollars);
}

export default async function LsaReportPage({
  searchParams,
}: {
  searchParams: Promise<{ from?: string; to?: string }>;
}) {
  const { from: fromParam, to: toParam } = await searchParams;
  // Same rationale as /ppc: "to" defaults to today (Eastern) so same-day
  // calls and late-tagged signed cases are visible by default, at the cost
  // of a partial final day until the next morning's cron.
  const from = fromParam || firstOfMonthIsoEastern();
  const to = toParam || todayIsoEastern();

  const [report, lsaClients] = await Promise.all([
    getLsaReport({ from, to }),
    listLsaClients(),
  ]);

  const noClientsYet = lsaClients.length === 0;
  const costDollars = Number(report.kpis.costMicros / 10_000n) / 100;
  const costDollarsPrior = Number(report.kpisPrior.costMicros / 10_000n) / 100;
  const defaultExpandedState = pickDefaultExpandedState(report.stateGroups, (r) => r.signedCases);

  if (noClientsYet) {
    return (
      <div className="space-y-6">
        <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between sm:gap-4">
          <div>
            <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
              Local Services
            </div>
            <h1 className="font-display text-3xl font-bold tracking-tight">
              LSA report
            </h1>
          </div>
        </header>
        <Card className="surface-brand-tint">
          <CardContent className="flex flex-col items-center gap-4 py-14 text-center">
            <div className="rounded-full bg-brand/10 p-4 ring-1 ring-brand/20">
              <PhoneCall className="h-7 w-7 text-brand" />
            </div>
            <div className="max-w-md space-y-1.5">
              <p className="text-sm font-semibold">No LSA clients yet</p>
              <p className="text-xs text-muted-foreground">
                Add your first LSA client to start tracking Local Services
                Ads leads and CallRail signed cases. Each client connects to
                Google Ads via OAuth and to CallRail by selecting a company.
              </p>
            </div>
            <Link href="/lsa/clients/new" className={buttonClasses()}>
              Add your first LSA client
            </Link>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between sm:gap-4">
        <div>
          <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
            Local Services
          </div>
          <h1 className="font-display text-3xl font-bold tracking-tight">
            LSA report
          </h1>
        </div>
        <div className="flex flex-wrap items-start gap-2">
          <SyncLsaNowButton from={from} to={to} />
          <EmailLsaReportButton from={from} to={to} />
          <LsaBadLeadsButton from={from} to={to} />
          <Link href="/lsa/replies" className={buttonClasses("outline")}>
            <MessageSquare className="mr-2 h-4 w-4" /> Message replies
          </Link>
          <Link href="/lsa/clients" className={buttonClasses("outline")}>
            <SettingsIcon className="mr-2 h-4 w-4" /> Manage LSA clients
          </Link>
        </div>
      </header>

      <Card>
        <CardContent className="p-4">
          <PpcDateRangeFilter from={from} to={to} />
        </CardContent>
      </Card>

      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <StatTile
          label="Phone calls"
          value={new Intl.NumberFormat().format(report.kpis.phoneCallCount)}
          sublabel={
            <DeltaPill
              current={report.kpis.phoneCallCount}
              prior={report.kpisPrior.phoneCallCount}
            />
          }
          icon={<PhoneCall className="h-4 w-4" />}
          tone="brand"
        />
        <StatTile
          label="Messages"
          value={new Intl.NumberFormat().format(report.kpis.messageCount)}
          sublabel={
            <DeltaPill
              current={report.kpis.messageCount}
              prior={report.kpisPrior.messageCount}
            />
          }
          icon={<MessageSquare className="h-4 w-4" />}
          tone="brand"
        />
        <StatTile
          label="Signed"
          value={new Intl.NumberFormat().format(report.kpis.signedCases)}
          sublabel={
            <DeltaPill
              current={report.kpis.signedCases}
              prior={report.kpisPrior.signedCases}
            />
          }
          icon={<BadgeCheck className="h-4 w-4" />}
          tone="brand"
        />
        <StatTile
          label="Cost"
          value={fmtUsdFromMicros(report.kpis.costMicros)}
          sublabel={
            <DeltaPill
              current={Math.round(costDollars)}
              prior={Math.round(costDollarsPrior)}
              invert
            />
          }
          icon={<CircleDollarSign className="h-4 w-4" />}
        />
      </div>

      <SectionCard
        icon={<PhoneCall className="h-4 w-4" />}
        title="State breakdown"
        eyebrow="Per-client breakdown"
      >
        <div className="space-y-3">
          {report.stateGroups.map((group) => (
            <StateBreakdownSection
              key={group.state}
              state={group.state}
              defaultOpen={group.state === defaultExpandedState}
              kpis={[
                { label: "Phone calls", value: fmtNumber(group.rollup.phoneCallCount) },
                { label: "Messages", value: fmtNumber(group.rollup.messageCount) },
                { label: "Signed", value: fmtNumber(group.rollup.signedCases) },
                { label: "Cost", value: fmtUsdFromMicros(group.rollup.costMicros) },
                {
                  label: "Cost/signed",
                  value:
                    group.rollup.costPerSignedCase != null
                      ? fmtUsdFromDollars(group.rollup.costPerSignedCase)
                      : "—",
                },
              ]}
            >
              <LsaReportTable rows={group.clients} />
            </StateBreakdownSection>
          ))}
        </div>
      </SectionCard>
    </div>
  );
}
