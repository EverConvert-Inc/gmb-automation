import { describe, expect, it } from "vitest";
import { costPerCase } from "./ads-cost-per-case";

const opts = { signedTags: ["Signed"], opportunityTag: "Opportunity" };
const call = (campaign: string | null, tags: string[], firstCall = true) => ({ campaign, firstCall, tags });

describe("costPerCase", () => {
  // Shaped on Weinstein, Sep–Dec 2026: CallRail's campaign field carries the
  // Google Ads campaign name ("Watkinsville Map 11.23" had 2 signed).
  const campaigns = [
    { name: "Watkinsville Map 11.23", type: "SEARCH", cost: 1800 },
    { name: "Low Income Zip Codes South Carolina - Sponsored Maps - Leads - 10.7.26", type: "SEARCH", cost: 3000 },
    { name: "PM GA Zip Map 11.23", type: "PERFORMANCE_MAX", cost: 4200 },
    { name: "Tiny test", type: "SEARCH", cost: 120 },
  ];
  const calls = [
    call("Watkinsville Map 11.23", ["Opportunity", "MVA", "Signed"]),
    call("watkinsville map 11.23 ", ["Signed", "Opportunity"]), // case and spacing differ
    call("Low Income Zip Codes South Carolina - Sponsored Maps - Leads - 10.7.26", ["Opportunity", "Signed"]),
    call("PM GA Zip Map 11.23", ["Opportunity", "No Case"]),
    call("PM GA Zip Map 11.23", ["Wrong Number"]),
    call(null, ["Opportunity", "Signed"]), // no campaign on the call
    call("Lawrenceville Search", ["Signed"]), // another account on the same CallRail company
    call("PM GA Zip Map 11.23", ["Opportunity"], false), // repeat call isn't an opportunity
  ];
  const r = costPerCase(campaigns, calls, opts);

  it("ties cases to campaigns by name, keeps unplaced ones in the account total, drops other accounts'", () => {
    expect(r.campaigns.find((c) => c.name === "Watkinsville Map 11.23")).toMatchObject({ signed: 2, opportunities: 2, costPerCase: 900 });
    expect(r.signed).toBe(4); // 2 + 1 + 1 unplaced, not the Lawrenceville one
    expect(r.signedUnplaced).toBe(1);
    expect(r.opportunities).toBe(5);
    expect(r.costPerCase).toBe(9120 / 4);
  });

  it("flags a campaign that spent 1.5x the account's cost per case with no case, ignores small spend", () => {
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({ kind: "no_case", campaign: "PM GA Zip Map 11.23" });
    expect(r.findings[0].text).toBe("$4,200 in 90 days, no signed case (1 opportunity) — the account's cost per case is $2,280.");
  });

  it("flags a campaign at 2x the account's cost per case", () => {
    const x = costPerCase(
      [
        { name: "A", type: null, cost: 1000 },
        { name: "B", type: null, cost: 9000 },
      ],
      [call("A", ["Signed"]), call("A", ["Signed"]), call("A", ["Signed"]), call("B", ["Signed"])],
      opts,
    );
    expect(x.findings[0]).toMatchObject({ kind: "expensive", campaign: "B" });
  });

  it("an account with spend and no case at all is one account-level finding", () => {
    const x = costPerCase([{ name: "A", type: null, cost: 3000 }], [call("A", ["Opportunity"])], opts);
    expect(x.findings).toEqual([expect.objectContaining({ kind: "account_no_case", campaign: null })]);
  });
});
