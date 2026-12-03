import { describe, expect, it } from "vitest";
import { buildBrief, orderBriefs, type BriefInputs } from "./ads-morning-brief";

const base = (over: Partial<BriefInputs> = {}): BriefInputs => ({
  clientId: "c",
  name: "Atlanta Accident Lawyers",
  spendYesterday: 290,
  spend7: 2000,
  spendPrior7: 1800,
  conv7: 6,
  convPrior7: 6,
  cost30: 9000,
  conv30: 50, // $180 cost per lead
  calls7: 9,
  signed7: 1,
  candidates: [],
  searchTermsSynced: true,
  scale: null,
  ...over,
});

const term = (name: string, cost: number, conversions = 0, costYesterday = 0) => ({
  kind: "search term" as const,
  name,
  context: "Kennesaw Map 1123",
  cost,
  costYesterday,
  clicks: 9,
  conversions,
});

describe("pause", () => {
  it("flags terms that spent 2× the account's cost per lead with no conversion", () => {
    const b = buildBrief(base({ candidates: [term("free lawyer near me", 412, 0, 96), term("cheap", 300), term("ok", 500, 1)] }));
    expect(b.costPerLead).toBe(180);
    expect(b.pause.map((p) => p.dollars)).toEqual([412]);
    expect(b.pause[0].text).toBe(
      "“free lawyer near me” · Kennesaw Map 1123 — $412 in 7 days ($96 yesterday), 9 clicks, 0 conversions; over 2× your $180 cost per lead.",
    );
  });

  it("doesn't judge terms when the window isn't fully synced, but still checks campaigns", () => {
    const camp = { ...term("Brand", 900), kind: "campaign" as const, context: "Search" };
    const b = buildBrief(base({ searchTermsSynced: false, candidates: [term("x", 900), camp] }));
    expect(b.pause.map((p) => p.dollars)).toEqual([900]);
    expect(b.pause[0].text.startsWith("Brand · Search")).toBe(true);
    expect(b.notes[0]).toMatch(/aren't fully synced/);
  });

  it("flags the whole account when nothing converted in 30 days", () => {
    const b = buildBrief(base({ conv30: 0, cost30: 8000, conv7: 0, convPrior7: 0 }));
    expect(b.pause[0].text).toMatch(/^The whole account: \$2,000 in 7 days and no conversion in 30 days/);
  });

  it("stays quiet without a baseline rather than guessing", () => {
    const b = buildBrief(base({ conv30: 2, candidates: [term("x", 5000)] }));
    expect(b.pause).toEqual([]);
    expect(b.notes[0]).toMatch(/Too few conversions/);
  });
});

describe("cost per lead up", () => {
  it("flags a 30%+ rise on enough conversions in both weeks", () => {
    const b = buildBrief(base({ spend7: 2100, conv7: 7, spendPrior7: 1500, convPrior7: 7 }));
    expect(b.costUp?.text).toBe("Cost per lead up 40% this week: $300 vs $214 (7 vs 7 conversions).");
  });
  it("ignores a rise on a handful of conversions", () => {
    expect(buildBrief(base({ spend7: 2000, conv7: 1, spendPrior7: 1000, convPrior7: 2 })).costUp).toBeNull();
  });
});

describe("orderBriefs", () => {
  it("puts accounts with something to act on first, by dollars at stake", () => {
    const quiet = buildBrief(base({ clientId: "q", spend7: 9000, spendPrior7: 9000 }));
    const scale = buildBrief(base({ clientId: "s", scale: "Budget-limited" }));
    const small = buildBrief(base({ clientId: "p1", candidates: [term("a", 400)] }));
    const big = buildBrief(base({ clientId: "p2", candidates: [term("b", 900)] }));
    expect(orderBriefs([quiet, scale, small, big]).map((b) => b.clientId)).toEqual(["p2", "p1", "s", "q"]);
  });
});
