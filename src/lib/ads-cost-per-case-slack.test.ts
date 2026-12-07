import { describe, expect, it } from "vitest";
import { costPerCaseToSlack } from "./ads-cost-per-case-slack";
import { costPerCase } from "./ads-cost-per-case";
import type { CostPerCaseRow } from "./queries-ads-cost-per-case";

const opts = { signedTags: ["Signed"], opportunityTag: "Opportunity", ppcTrackers: ["PPC"], gmbTrackers: ["GMB"], windowFrom: "2026-09-08" };
const src = "PPC - Landing Page";
const when = { startTime: "2026-11-10T10:00:00-05:00", phone: null };

describe("costPerCaseToSlack", () => {
  const weinstein: CostPerCaseRow = {
    id: "w",
    name: "The Weinstein Firm",
    ok: true,
    result: costPerCase(
      [
        { name: "Watkinsville Map 11.23", type: "SEARCH", cost: 1800 },
        { name: "PM GA Zip Map 11.23", type: "PERFORMANCE_MAX", cost: 4200 },
      ],
      [
        { campaign: "Watkinsville Map 11.23", ...when, source: src, firstCall: true, tags: ["Opportunity", "Signed"] },
        { campaign: "Watkinsville Map 11.23", ...when, source: src, firstCall: true, tags: ["Signed"] },
        { campaign: null, ...when, source: src, firstCall: true, tags: ["Signed"] },
      ],
      opts,
    ),
  };
  const quiet: CostPerCaseRow = {
    id: "q",
    name: "Quiet & Co",
    ok: true,
    result: costPerCase([{ name: "A", type: null, cost: 1000 }], [{ campaign: "A", ...when, source: src, firstCall: true, tags: ["Signed"] }], opts),
  };
  const noCallrail: CostPerCaseRow = { id: "n", name: "No CR", ok: false, error: "No CallRail linked." };

  it("its own message: one line per flagged campaign with the account linked, quiet accounts counted", () => {
    const m = costPerCaseToSlack([weinstein, quiet, noCallrail], "2026-09-08", "2026-12-06", "https://app.test/");
    const json = JSON.stringify(m.blocks);
    expect(m.flagged).toBe(1);
    expect(json).toContain("Cost per case · Sep 8 – Dec 6");
    expect(json).toContain("*Campaigns spending with no case*");
    expect(json).toContain(
      "<https://app.test/ads/overview?account=w&status=all&from=2026-09-08&to=2026-12-06|The Weinstein Firm> — PM GA Zip Map 11.23  $4,200 in 90 days, no signed case",
    );
    expect(json).toContain("1 signed case had no campaign on the CallRail call");
    expect(json).not.toContain("Quiet &amp; Co");
    expect(json).not.toContain("Couldn't read"); // no CallRail isn't a failure
    expect(json).toContain("1 of 2 accounts flagged");
  });
});
