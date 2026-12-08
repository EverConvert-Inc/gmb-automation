import { describe, expect, it } from "vitest";
import { buildBrief, callLine, orderBriefs, type BriefInputs } from "./ads-morning-brief";

const base = (over: Partial<BriefInputs> = {}): BriefInputs => ({
  clientId: "c",
  name: "Atlanta Accident Lawyers",
  spendYesterday: 290,
  spendUsual: 280,
  spend7: 2000,
  spendPrior7: 1900,
  conv7: 8,
  convPrior7: 8,
  cost30: 9000,
  conv30: 50, // $180 cost per lead
  calls7: 10,
  callsPrior7: 10,
  opps7: 3,
  oppsPrior7: 3,
  signed7: 0,
  candidates: [],
  searchTermsSynced: true,
  scale: null,
  ...over,
});

const term = (name: string, cost: number, conversions = 0) => ({
  kind: "search term" as const,
  name,
  context: "Kennesaw Map 1123",
  cost,
  costYesterday: 0,
  clicks: 9,
  conversions,
});
const campaign = (name: string, cost: number) => ({ ...term(name, cost), kind: "campaign" as const, context: "Search" });
const kinds = (b: ReturnType<typeof buildBrief>) => b.items.map((x) => x.kind);

describe("the screenshot cases", () => {
  it("McDougall: 0.5 conversions vs 10 calls — no campaign judged on Google conversions, and no daily alarm", () => {
    const b = buildBrief(
      base({ conv7: 0.5, calls7: 10, conv30: 43, candidates: [campaign("Greenville Map", 194), campaign("PM Maps All", 300)] }),
    );
    expect(kinds(b)).toEqual([]);
    expect(b.notes[0]).toMatch(/^Google recorded 0\.5 conversions against 10 CallRail calls this week/);
    expect(b.costPerLead).toBeNull();
  });

  it("GMV: no conversions but calls — never 'scale' on numbers that can't be read", () => {
    const b = buildBrief(base({ conv7: 0, conv30: 0, calls7: 4, scale: "Budget-limited (62% lost)" }));
    expect(kinds(b)).toEqual([]);
  });

  it("no CallRail and no conversions in 30 days is still a tracking check", () => {
    const b = buildBrief(base({ conv7: 0, conv30: 0, calls7: null, callsPrior7: null }));
    expect(kinds(b)).toEqual(["tracking"]);
    expect(b.items[0].short).toContain("no CallRail linked");
  });
});

describe("spend against the usual day", () => {
  it("flags a stop", () => {
    const b = buildBrief(base({ spendYesterday: 12, spendUsual: 150 }));
    expect(b.items[0]).toMatchObject({ kind: "spend_drop" });
    expect(b.items[0].text).toBe("Spent $12 yesterday against a usual $150/day — check billing, disapprovals or a paused campaign.");
  });
  it("flags a spike", () => {
    expect(kinds(buildBrief(base({ spendYesterday: 520, spendUsual: 150 })))).toEqual(["spend_up"]);
  });
  it("ignores normal days and tiny accounts", () => {
    expect(kinds(buildBrief(base({ spendYesterday: 260, spendUsual: 280 })))).toEqual([]);
    expect(kinds(buildBrief(base({ spendYesterday: 2, spendUsual: 20, calls7: 0, conv7: 0, conv30: 5 })))).toEqual([]);
  });
});

describe("negatives and campaigns (tracking OK)", () => {
  it("suggests terms as negatives and lists campaigns for review, never pause", () => {
    const b = buildBrief(base({ candidates: [term("free lawyer near me", 412), term("ok", 500, 1), campaign("Greenville Map", 400)] }));
    expect(kinds(b)).toEqual(["negative", "campaign"]);
    expect(b.items[0].text).toBe("“free lawyer near me” (Kennesaw Map 1123) — $412 this week, 9 clicks, no conversions; your cost per lead is $180.");
    expect(b.items.some((x) => /pause/i.test(x.text))).toBe(false);
  });
  it("no negatives when the week's terms aren't fully synced", () => {
    const b = buildBrief(base({ searchTermsSynced: false, candidates: [term("x", 900)] }));
    expect(kinds(b)).toEqual([]);
    expect(b.notes[0]).toMatch(/aren't fully synced/);
  });
});

describe("getting more expensive", () => {
  it("judges cost per opportunity when CallRail is linked — never raw first-time calls", () => {
    const b = buildBrief(base({ spend7: 2100, calls7: 30, opps7: 7, spendPrior7: 1500, callsPrior7: 30, oppsPrior7: 7 }));
    expect(b.items.find((x) => x.kind === "cost")?.text).toBe("Cost per opportunity up 40% this week: $300 vs $214 (7 opportunities vs 7).");
  });
  it("doesn't judge cost until both weeks' opportunities are counted", () => {
    const b = buildBrief(base({ spend7: 2100, opps7: 7, spendPrior7: 1500, oppsPrior7: null }));
    expect(b.items.find((x) => x.kind === "cost")).toBeUndefined();
  });
  it("falls back to Google conversions without CallRail, and ignores thin weeks", () => {
    const noCallrail = base({ calls7: null, callsPrior7: null, opps7: null, oppsPrior7: null, spend7: 2100, conv7: 7, spendPrior7: 1500, convPrior7: 7 });
    expect(buildBrief(noCallrail).items.find((x) => x.kind === "cost")?.text).toMatch(/^Cost per conversion up 40%/);
    expect(buildBrief(base({ spend7: 2000, opps7: 2, spendPrior7: 1000, oppsPrior7: 6 })).items.find((x) => x.kind === "cost")).toBeUndefined();
  });
});

describe("callLine", () => {
  it("first-time calls, opportunities, signed and the cost of each", () => {
    expect(callLine({ spend7: 2461, calls7: 35, opps7: 3, signed7: 1 }, "Dec 7")).toBe(
      "35 first-time calls · 3 opportunities · 1 signed · $820 per opportunity · $2,461 per signed",
    );
  });
  it("says when opportunities aren't counted yet, and skips costs it can't compute", () => {
    expect(callLine({ spend7: 500, calls7: 12, opps7: null, signed7: 0 }, "Dec 7")).toBe(
      "12 first-time calls · opportunities counted from Dec 7 · 0 signed",
    );
    expect(callLine({ spend7: 500, calls7: null, opps7: null, signed7: null }, "Dec 7")).toBeNull();
  });
});

describe("orderBriefs", () => {
  it("urgent (tracking / spend) first, then by dollars, quiet last", () => {
    const quiet = buildBrief(base({ clientId: "q", spend7: 9000, spendPrior7: 9000 }));
    const scale = buildBrief(base({ clientId: "s", scale: "Budget-limited" }));
    const negative = buildBrief(base({ clientId: "n", candidates: [term("a", 900)] }));
    const tracking = buildBrief(base({ clientId: "t", spendYesterday: 5, spendUsual: 150 }));
    expect(orderBriefs([quiet, scale, negative, tracking]).map((b) => b.clientId)).toEqual(["t", "n", "s", "q"]);
  });
});
