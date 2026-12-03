import { describe, expect, it } from "vitest";
import { buildEvalCases, gradeAnswer } from "./ads-assistant-eval";
import type { PortfolioRow } from "./ads-assistant-context";

const row = (name: string, o: Partial<PortfolioRow>): PortfolioRow => ({
  name,
  spend7: 0,
  spendP7: 0,
  calls7: 0,
  callsP7: 0,
  conv7: 0,
  convP7: 0,
  deadTermSpend7: 0,
  deadCampaignSpend7: 0,
  ...o,
});

const rows: PortfolioRow[] = [
  row("The Weinstein Firm", { spend7: 2324, spendP7: 1900, calls7: 29, conv7: 5 }),
  row("Atlanta Accident Lawyers", { spend7: 2104, spendP7: 2000, calls7: 22, conv7: 1 }),
  row("McDougall Law Firm", { spend7: 1193, spendP7: 1100, calls7: 10, conv7: 0.5 }),
  row("NC Injury Law", { spend7: 1181, spendP7: 600, calls7: 1, conv7: 2 }),
  row("Ross Moore", { spend7: 213, spendP7: 200, calls7: 0, conv7: 0 }),
  row("SC Car Accident Lawyer", { spend7: 495, spendP7: 480, calls7: 7, conv7: 17 }),
];
const names = rows.map((r) => r.name);
const cases = Object.fromEntries(buildEvalCases(rows).map((c) => [c.id, c]));

describe("buildEvalCases", () => {
  it("computes the right answers from the rows", () => {
    expect(cases["top-spend"].expectedNames).toEqual(["The Weinstein Firm", "Atlanta Accident Lawyers", "McDougall Law Firm"]);
    expect(cases["highest-cost-per-call"].first).toBe("NC Injury Law");
    expect(cases["single-account"].question).toContain("NC Injury Law");
    expect(cases["tracking-gap"].expectedNames).toEqual(["The Weinstein Firm", "Atlanta Accident Lawyers", "McDougall Law Firm"]);
    expect(cases["tracking-gap"].forbiddenNames).toEqual(["SC Car Accident Lawyer"]);
    expect(cases["spend-no-calls"].expectedNames).toEqual(["Ross Moore"]);
    expect(cases["biggest-increase"].first).toBe("NC Injury Law");
  });
});

describe("gradeAnswer", () => {
  it("passes a correct answer", () => {
    const a = "The Weinstein Firm spent the most ($2,324), then Atlanta Accident Lawyers ($2,104) and McDougall Law Firm ($1,193).";
    expect(gradeAnswer(cases["top-spend"], a, names)).toEqual({ id: "top-spend", pass: true, problems: [] });
  });
  it("fails a wrong ranking, a wrong figure and an over-inclusive list", () => {
    const wrongOrder = "Atlanta Accident Lawyers ($2,104) led, then The Weinstein Firm ($2,324) and McDougall Law Firm ($1,193).";
    expect(gradeAnswer(cases["top-spend"], wrongOrder, names).problems).toEqual([
      "named Atlanta Accident Lawyers first, expected The Weinstein Firm",
    ]);
    const wrongFigure = "The Weinstein Firm $2,400, Atlanta Accident Lawyers $2,104, McDougall Law Firm $1,193.";
    expect(gradeAnswer(cases["top-spend"], wrongFigure, names).problems).toEqual(["missing $2,324"]);
    const tooMany = "The Weinstein Firm, Atlanta Accident Lawyers, McDougall Law Firm and SC Car Accident Lawyer.";
    expect(gradeAnswer(cases["tracking-gap"], tooMany, names).problems).toEqual(["wrongly included SC Car Accident Lawyer"]);
  });
  it("checks a single account's figures and count", () => {
    expect(gradeAnswer(cases["single-account"], "NC Injury Law spent $1,181 and got 1 call.", names).pass).toBe(true);
    expect(gradeAnswer(cases["single-account"], "NC Injury Law spent $1,181 and got 3 calls.", names).problems).toEqual([
      "missing the count 1",
    ]);
  });
});
