// Evaluation of the Google Ads assistant: questions whose right answer is
// computed straight from the same portfolio rows the assistant is given, and
// a grader that checks the reply names the right accounts and quotes the
// right figures. Pure — the route (/api/cron/ads-assistant-eval) asks the
// model and reports. It measures reading and ranking accuracy on the data;
// it can't judge advice.

import type { PortfolioRow } from "./ads-assistant-context";

export type EvalCase = {
  id: string;
  question: string;
  expectedNames: string[]; // accounts the answer must name
  // When set, this account must be the first account the answer names.
  first?: string;
  // Dollar figures (whole dollars) the answer must quote, within $1.
  expectedDollars?: number[];
  // Whole numbers the answer must quote (e.g. a call count).
  expectedCounts?: number[];
  // For "which accounts…" questions: names that must NOT be claimed.
  forbiddenNames?: string[];
  expectedSummary: string; // human-readable, for the report
};

export type EvalResult = { id: string; pass: boolean; problems: string[] };

const money = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

export function buildEvalCases(rows: PortfolioRow[]): EvalCase[] {
  const cases: EvalCase[] = [];
  const bySpend = [...rows].filter((r) => r.spend7 > 0).sort((a, b) => b.spend7 - a.spend7);

  if (bySpend.length >= 3) {
    const top = bySpend.slice(0, 3);
    cases.push({
      id: "top-spend",
      question: "Which three accounts spent the most this week, and how much did each spend?",
      expectedNames: top.map((r) => r.name),
      first: top[0].name,
      expectedDollars: top.map((r) => r.spend7),
      expectedSummary: top.map((r) => `${r.name} ${money(r.spend7)}`).join(", "),
    });
  }

  const withCalls = rows.filter((r) => r.calls7 !== null && r.calls7 > 0 && r.spend7 > 0);
  if (withCalls.length >= 2) {
    const worst = [...withCalls].sort((a, b) => b.spend7 / (b.calls7 ?? 1) - a.spend7 / (a.calls7 ?? 1))[0];
    cases.push({
      id: "highest-cost-per-call",
      question: "Which account had the highest cost per call this week, among accounts that got at least one call?",
      expectedNames: [worst.name],
      first: worst.name,
      expectedDollars: [worst.spend7 / (worst.calls7 ?? 1)],
      expectedSummary: `${worst.name} at ${money(worst.spend7 / (worst.calls7 ?? 1))} per call`,
    });
  }

  if (bySpend.length >= 4) {
    const r = bySpend[3];
    cases.push({
      id: "single-account",
      question: `How much did ${r.name} spend this week, and how many calls did it get?`,
      expectedNames: [r.name],
      expectedDollars: [r.spend7],
      expectedCounts: r.calls7 !== null ? [r.calls7] : [],
      expectedSummary: `${money(r.spend7)}${r.calls7 !== null ? `, ${r.calls7} calls` : ", no CallRail"}`,
    });
  }

  const gap = rows.filter((r) => r.calls7 !== null && r.calls7 >= 3 && r.conv7 < r.calls7 * 0.5);
  if (gap.length > 0) {
    cases.push({
      id: "tracking-gap",
      question:
        "Which accounts recorded fewer than half as many Google conversions as CallRail calls this week (counting only accounts with at least 3 calls)?",
      expectedNames: gap.map((r) => r.name),
      forbiddenNames: rows.filter((r) => r.calls7 !== null && r.calls7 >= 3 && r.conv7 >= r.calls7 * 0.5).map((r) => r.name),
      expectedSummary: gap.map((r) => `${r.name} (${r.conv7} conv vs ${r.calls7} calls)`).join(", "),
    });
  }

  const silent = rows.filter((r) => r.calls7 === 0 && r.spend7 > 0);
  if (silent.length > 0) {
    cases.push({
      id: "spend-no-calls",
      question: "Which accounts spent money this week but got zero CallRail calls?",
      expectedNames: silent.map((r) => r.name),
      forbiddenNames: rows.filter((r) => (r.calls7 ?? 0) > 0).map((r) => r.name),
      expectedSummary: silent.map((r) => `${r.name} ${money(r.spend7)}`).join(", "),
    });
  }

  const rise = [...rows].sort((a, b) => b.spend7 - b.spendP7 - (a.spend7 - a.spendP7))[0];
  if (rise && rise.spend7 - rise.spendP7 > 0) {
    cases.push({
      id: "biggest-increase",
      question: "Which account's spend went up the most in dollars this week compared with last week?",
      expectedNames: [rise.name],
      first: rise.name,
      expectedDollars: [rise.spend7, rise.spendP7],
      expectedSummary: `${rise.name}: ${money(rise.spendP7)} → ${money(rise.spend7)}`,
    });
  }
  return cases;
}

const dollarsIn = (text: string) =>
  [...text.matchAll(/\$\s?(\d[\d,]*)(?:\.\d+)?/g)].map((m) => Number(m[1].replace(/,/g, "")));
// Standalone whole numbers, ignoring the digits inside dollar amounts
// ("$1,181" is not a count of 1) and decimals.
const countsIn = (text: string) =>
  [...text.replace(/\$\s?\d[\d,]*(?:\.\d+)?/g, " ").matchAll(/(?<![\d.,])(\d+)(?![\d.,]\d)/g)].map((m) =>
    Number(m[1]),
  );

// Where each account is first named in the answer (case-insensitive), so the
// "first named" check isn't fooled by one name being part of another.
function firstMentions(answer: string, names: string[]): Array<{ name: string; at: number }> {
  const lower = answer.toLowerCase();
  return names
    .map((name) => ({ name, at: lower.indexOf(name.toLowerCase()) }))
    .filter((m) => m.at !== -1)
    .sort((a, b) => a.at - b.at || b.name.length - a.name.length);
}

export function gradeAnswer(c: EvalCase, answer: string, allNames: string[]): EvalResult {
  const problems: string[] = [];
  const lower = answer.toLowerCase();
  for (const n of c.expectedNames) if (!lower.includes(n.toLowerCase())) problems.push(`didn't name ${n}`);
  if (c.first) {
    const firstNamed = firstMentions(answer, allNames)[0]?.name;
    if (firstNamed !== c.first) problems.push(`named ${firstNamed ?? "no account"} first, expected ${c.first}`);
  }
  const dollars = dollarsIn(answer);
  for (const d of c.expectedDollars ?? []) {
    if (!dollars.some((x) => Math.abs(x - d) <= 1)) problems.push(`missing ${money(d)}`);
  }
  const counts = countsIn(answer);
  for (const n of c.expectedCounts ?? []) if (!counts.includes(n)) problems.push(`missing the count ${n}`);
  for (const n of c.forbiddenNames ?? []) {
    if (lower.includes(n.toLowerCase())) problems.push(`wrongly included ${n}`);
  }
  return { id: c.id, pass: problems.length === 0, problems };
}
