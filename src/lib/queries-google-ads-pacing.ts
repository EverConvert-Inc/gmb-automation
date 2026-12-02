import { and, asc, desc, eq, gte, isNotNull, lte } from "drizzle-orm";
import { db } from "./db/client";
import { ppcAccountHealthDaily, ppcClients } from "./db/schema";
import {
  addDays,
  daysBetween,
  monthToDateWindow,
  pairSpendWithBudget,
  readPacing,
  TRIAGE,
  type PacingRead,
} from "./ads-account-health";

// Read side of Google Ads Pacing (/ads/pacing): per-account budget vs spend
// for the month, from the stored ppc_account_health_daily snapshots.
//
// Pace is never month-to-date spend against today's budget — budgets are
// edited mid-month and that reads every cut as overspending. It is the same
// reading the account-health triage uses (readPacing): average daily spend
// over the most recent run of days at the CURRENT budget, each day paired
// with the budget in force that day (pairSpendWithBudget), and not judged
// until there are enough such days. The expandable per-campaign view lives
// in queries-ads-dashboard.ts and reuses this account's run window.

export type PacingStatus =
  | "hot"
  | "on_track"
  | "cold"
  | "settling" // budget changed recently: too few days at the current budget
  | "no_budget"
  | "non_daily" // a running campaign has a campaign-total budget
  | "stale"; // no snapshot recent enough to stand for this month

export type PacingRow = {
  clientId: string;
  name: string;
  status: PacingStatus;
  asOf: string | null; // date of the snapshot these numbers came from
  dailyBudget: number | null; // current, null when none
  monthlyBudget: number | null; // current daily budget x days in the month
  spend: number; // month to date
  pace: number | null; // avg daily spend over the run / current daily budget
  avgDailySpend: number | null; // over the run
  runFrom: string | null; // first day of the run pace was read over
  runDays: number; // days in that run (or recorded so far, when settling)
  projected: number | null; // spend + run-rate x days left
  vsBudget: number | null; // projected - monthly budget
  neededPerDay: number | null; // to land on the monthly budget over the days left
};

export type PacingTotals = {
  monthlyBudget: number;
  spend: number;
  pace: number | null; // over judged accounts: sum avg daily spend / sum daily budget
  projected: number; // judged accounts only
  neededPerDay: number;
  hot: number;
  cold: number;
  judged: number;
};

export type PacingOverview = {
  monthStart: string;
  through: string;
  daysInMonth: number;
  daysElapsed: number;
  rows: PacingRow[];
  totals: PacingTotals;
};

// Over budget at >=110% of the current daily budget, under at <=85%.
const HOT = 1.1;
const COLD = 0.85;

const micros = (v: bigint | string | number | null) => Number(v ?? 0) / 1_000_000;

export function daysInMonthOf(monthStart: string): number {
  const [y, m] = monthStart.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function statusFromPacing(read: PacingRead): PacingStatus {
  if (!read.judged) {
    if (read.reason === "non_daily_budget") return "non_daily";
    if (read.reason === "no_budget") return "no_budget";
    return "settling";
  }
  return read.ratio >= HOT ? "hot" : read.ratio <= COLD ? "cold" : "on_track";
}

// One account's row from its current snapshot and its pacing read. Pure, so
// the arithmetic is tested on its own.
export function pacingRow(args: {
  clientId: string;
  name: string;
  asOf: string;
  dailyBudget: number;
  spend: number;
  read: PacingRead;
  daysInMonth: number;
  daysElapsed: number;
}): PacingRow {
  const { read, daysInMonth, daysElapsed, spend } = args;
  const daily = args.dailyBudget > 0 ? args.dailyBudget : null;
  const monthlyBudget = daily === null ? null : daily * daysInMonth;
  const remaining = Math.max(0, daysInMonth - daysElapsed);
  const projected = read.judged ? spend + read.avgDailySpend * remaining : null;
  return {
    clientId: args.clientId,
    name: args.name,
    status: statusFromPacing(read),
    asOf: args.asOf,
    dailyBudget: daily,
    monthlyBudget,
    spend,
    pace: read.judged ? read.ratio : null,
    avgDailySpend: read.judged ? read.avgDailySpend : null,
    runFrom: read.judged ? read.from : null,
    runDays: read.days,
    projected,
    vsBudget: projected !== null && monthlyBudget !== null ? projected - monthlyBudget : null,
    neededPerDay:
      monthlyBudget === null ? null : remaining > 0 ? Math.max(0, monthlyBudget - spend) / remaining : 0,
  };
}

// `through` is the last complete day (yesterday, Eastern). Anchoring the
// month on it means the 1st still shows the whole previous month, never an
// empty page.
export async function getPacingOverview(through: string): Promise<PacingOverview> {
  const w = monthToDateWindow(through);
  const daysInMonth = daysInMonthOf(w.monthStart);
  // One day before the pacing window, for the budget pairing.
  const from = addDays(through, -TRIAGE.pacingWindowDays);

  const [clients, snapshots] = await Promise.all([
    db
      .select({ id: ppcClients.id, name: ppcClients.name })
      .from(ppcClients)
      .where(
        and(
          eq(ppcClients.isActive, true),
          isNotNull(ppcClients.googleAdsOauthTokenId),
          isNotNull(ppcClients.googleAdsCustomerId),
        ),
      )
      .orderBy(asc(ppcClients.name)),
    db
      .select({
        clientId: ppcAccountHealthDaily.ppcClientId,
        date: ppcAccountHealthDaily.date,
        monthStart: ppcAccountHealthDaily.monthStart,
        dailyBudgetMicros: ppcAccountHealthDaily.dailyBudgetMicros,
        mtdSpendMicros: ppcAccountHealthDaily.mtdSpendMicros,
        daySpendMicros: ppcAccountHealthDaily.daySpendMicros,
        excludedBudgetCount: ppcAccountHealthDaily.excludedBudgetCount,
      })
      .from(ppcAccountHealthDaily)
      .where(and(gte(ppcAccountHealthDaily.date, from), lte(ppcAccountHealthDaily.date, through)))
      .orderBy(asc(ppcAccountHealthDaily.ppcClientId), desc(ppcAccountHealthDaily.date)),
  ]);

  const byClient = new Map<string, typeof snapshots>();
  for (const s of snapshots) {
    const list = byClient.get(s.clientId) ?? [];
    list.push(s);
    byClient.set(s.clientId, list);
  }

  const rows: PacingRow[] = clients.map((c): PacingRow => {
    const snaps = byClient.get(c.id) ?? [];
    const s = snaps[0];
    // A snapshot from another month, or too old, can't stand for this month.
    if (!s || s.monthStart !== w.monthStart || daysBetween(s.date, through) > TRIAGE.staleDays) {
      return {
        clientId: c.id,
        name: c.name,
        status: "stale",
        asOf: s?.date ?? null,
        dailyBudget: null,
        monthlyBudget: null,
        spend: 0,
        pace: null,
        avgDailySpend: null,
        runFrom: null,
        runDays: 0,
        projected: null,
        vsBudget: null,
        neededPerDay: null,
      };
    }
    const dailyBudget = micros(s.dailyBudgetMicros);
    const read = readPacing(
      pairSpendWithBudget(
        snaps.map((x) => ({
          date: x.date,
          dailyBudget: micros(x.dailyBudgetMicros),
          spend: x.daySpendMicros === null ? null : micros(x.daySpendMicros),
        })),
      ),
      dailyBudget,
      s.excludedBudgetCount,
    );
    return pacingRow({
      clientId: c.id,
      name: c.name,
      asOf: s.date,
      dailyBudget,
      spend: micros(s.mtdSpendMicros),
      read,
      daysInMonth,
      daysElapsed: w.daysElapsed,
    });
  });

  // Accounts with current data first, then by spend.
  rows.sort((a, b) => Number(a.status === "stale") - Number(b.status === "stale") || b.spend - a.spend);
  return { monthStart: w.monthStart, through, daysInMonth, daysElapsed: w.daysElapsed, rows, totals: pacingTotals(rows) };
}

// Totals over accounts with current data. Budget figures only add accounts
// that have a budget; pace and projected only add accounts whose pace was
// judged, so neither mixes in an account it can't speak for.
export function pacingTotals(rows: PacingRow[]): PacingTotals {
  const current = rows.filter((r) => r.status !== "stale");
  const budgeted = current.filter((r) => r.monthlyBudget !== null);
  const judged = current.filter((r) => r.pace !== null);
  const judgedBudget = judged.reduce((n, r) => n + (r.dailyBudget ?? 0), 0);
  const judgedAvg = judged.reduce((n, r) => n + (r.avgDailySpend ?? 0), 0);
  return {
    monthlyBudget: budgeted.reduce((n, r) => n + (r.monthlyBudget ?? 0), 0),
    spend: current.reduce((n, r) => n + r.spend, 0),
    pace: judgedBudget > 0 ? judgedAvg / judgedBudget : null,
    projected: judged.reduce((n, r) => n + (r.projected ?? 0), 0),
    neededPerDay: budgeted.reduce((n, r) => n + (r.neededPerDay ?? 0), 0),
    hot: current.filter((r) => r.status === "hot").length,
    cold: current.filter((r) => r.status === "cold").length,
    judged: judged.length,
  };
}
