// Comparison windows for the Ads Dashboard. Pure date-string math (no Date
// "now", no time zones): every input and output is a YYYY-MM-DD calendar
// date, already Eastern by the time it gets here.

export type CompareMode = "wow" | "mom" | "yoy";

export const COMPARE_MODES: Array<{ key: CompareMode; label: string; versus: string }> = [
  { key: "wow", label: "WoW", versus: "vs 7 days earlier" },
  { key: "mom", label: "MoM", versus: "vs a month earlier" },
  { key: "yoy", label: "YoY", versus: "vs a year earlier" },
];

export function parseCompareMode(raw: string | undefined): CompareMode {
  return raw === "wow" || raw === "yoy" ? raw : "mom";
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isIsoDate(s: string | undefined): s is string {
  if (!s) return false;
  const m = ISO.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === s;
}

function shiftDays(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

// Same day-of-month N months back, clamped to the target month's last day
// (Mar 31 -> Feb 28/29), so a shifted date never spills into the next month.
function shiftMonths(iso: string, months: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, lastDay));
  return first.toISOString().slice(0, 10);
}

function lastDayOfMonth(iso: string): string {
  const [y, m] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

function dayCount(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000) + 1;
}

// The window a range is compared against. Every metric compared is a sum,
// so both windows must cover the same number of days or the change is
// biased by the day count alone:
//   - WoW: the same range 7 days earlier.
//   - MoM / YoY on whole calendar months (1st to last day): the same whole
//     months one month / one year back — that is what a month-over-month
//     report means, even when the months differ in length.
//   - MoM / YoY on any other range: a window of the same length ending on
//     the same day one month / one year back (clamped to that month's last
//     day, e.g. Mar 31 -> Feb 28).
export function comparisonRange(
  from: string,
  to: string,
  mode: CompareMode,
): { from: string; to: string } {
  if (mode === "wow") return { from: shiftDays(from, -7), to: shiftDays(to, -7) };
  const months = mode === "mom" ? -1 : -12;
  if (from.endsWith("-01") && to === lastDayOfMonth(to)) {
    return { from: shiftMonths(from, months), to: lastDayOfMonth(shiftMonths(to, months)) };
  }
  const priorTo = shiftMonths(to, months);
  return { from: shiftDays(priorTo, -(dayCount(from, to) - 1)), to: priorTo };
}

// Percent change, or null when there is no baseline to divide by.
export function pctChange(current: number, prior: number): number | null {
  if (prior === 0) return null;
  return ((current - prior) / prior) * 100;
}

// What a Change cell should say. A percentage is only printed when the
// baseline can carry one: a prior of 0 is "new", and a prior so small that
// the change would be 1,000% or more (179 against 1) is "n/a" — that ratio
// says nothing beyond "the baseline was almost empty".
export const MAX_MEANINGFUL_PCT = 1000;

export type ChangeKind =
  | { kind: "new" }
  | { kind: "none" }
  | { kind: "na" }
  | { kind: "pct"; pct: number };

export function describeChange(current: number, prior: number | null): ChangeKind {
  if (prior === null) return { kind: "new" };
  // A negative baseline (only the derived gap rows can be negative) flips
  // the sign of a percentage, so none is printed.
  if (prior < 0) return { kind: "na" };
  const pct = pctChange(current, prior);
  if (pct === null) return current === 0 ? { kind: "none" } : { kind: "new" };
  if (!Number.isFinite(pct)) return { kind: "na" };
  if (Math.abs(pct) < 0.5) return { kind: "none" };
  if (Math.abs(pct) >= MAX_MEANINGFUL_PCT) return { kind: "na" };
  return { kind: "pct", pct };
}

// Every calendar date in an inclusive ISO range. Pure calendar arithmetic
// (UTC noon), so no time zone can shift a day.
export function eachIsoDate(from: string, to: string): string[] {
  const out: string[] = [];
  const end = Date.parse(`${to}T12:00:00Z`);
  for (let t = Date.parse(`${from}T12:00:00Z`); t <= end; t += 86_400_000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

// How much of a window the search-terms sync has actually pulled.
export type WindowCoverage = { syncedDays: number; totalDays: number };

export function isFullySynced(c: WindowCoverage): boolean {
  return c.totalDays > 0 && c.syncedDays >= c.totalDays;
}

export type AdsDashboardWindow = {
  from: string;
  to: string;
  mode: CompareMode;
  prior: { from: string; to: string };
};

// Resolves a page's ?from=&to=&compare= into a validated window. Dates end
// up inside GAQL strings, so anything that isn't a real YYYY-MM-DD date is
// replaced by the default rather than passed through.
export function resolveWindow(
  params: { from?: string; to?: string; compare?: string },
  defaults: { from: string; to: string },
): AdsDashboardWindow {
  let from = isIsoDate(params.from) ? params.from : defaults.from;
  let to = isIsoDate(params.to) ? params.to : defaults.to;
  if (from > to) [from, to] = [to, from];
  const mode = parseCompareMode(params.compare);
  return { from, to, mode, prior: comparisonRange(from, to, mode) };
}
