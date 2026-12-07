import { describe, expect, it } from "vitest";
import { sumOpportunities } from "./queries-callrail-opportunities";

const day = (b: unknown) => ({ tagCategoryBreakdown: b });

describe("sumOpportunities", () => {
  it("sums PPC + PMax, not GMB", () => {
    expect(
      sumOpportunities([
        day({ PPC: { firstTimeCalls: 5, opportunities: 2 }, PMax: { firstTimeCalls: 1, opportunities: 1 }, GMB: { opportunities: 4 } }),
        day({ PPC: { firstTimeCalls: 3, opportunities: 0 } }),
      ]),
    ).toBe(3);
  });

  it("a day synced before the count makes the window unknown, not zero", () => {
    expect(sumOpportunities([day({ PPC: { firstTimeCalls: 5, opportunities: 2 } }), day({ PPC: { firstTimeCalls: 4 } })])).toBeNull();
  });

  it("days without calls are a true zero", () => {
    expect(sumOpportunities([day({}), day(null)])).toBe(0);
  });
});
