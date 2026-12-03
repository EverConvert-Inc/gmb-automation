import { describe, expect, it } from "vitest";
import { briefToSlack } from "./ads-morning-brief-slack";
import { buildBrief } from "./ads-morning-brief";

const account = (name: string, flagged: boolean) =>
  buildBrief({
    clientId: name,
    name,
    spendYesterday: 290,
    spendUsual: 280,
    spend7: 2000,
    spendPrior7: 1900,
    conv7: 6,
    convPrior7: 6,
    cost30: 9000,
    conv30: 50,
    calls7: 9,
    callsPrior7: 9,
    signed7: 1,
    searchTermsSynced: true,
    scale: null,
    candidates: flagged
      ? [{ kind: "search term", name: "free lawyer", context: "Kennesaw", cost: 500, costYesterday: 80, clicks: 9, conversions: 0 }]
      : [],
  });

describe("briefToSlack", () => {
  const b = {
    through: "2026-12-02",
    windowFrom: "2026-11-26",
    totals: { spendYesterday: 580, spend7: 4000, conv7: 12, calls7: 18, signed7: 2 },
    accounts: [account("Atlanta", true), account("Quiet Co", false)],
  };
  const json = JSON.stringify(briefToSlack(b, "https://gmb-automation.vercel.app/"));

  it("headlines the day and totals, lists only flagged accounts, counts the quiet ones", () => {
    expect(json).toContain("Google Ads morning brief — Wed, Dec 2");
    expect(json).toContain("2 accounts spent $580 yesterday and $4,000 this week for 18 calls. 1 needs something.");
    expect(json).toContain("*Atlanta*");
    expect(json).toContain(":large_orange_circle: Add as negatives: “free lawyer”");
    expect(json).not.toContain("*Quiet Co*");
    expect(json).toContain("1 account with nothing flagged");
    expect(json).toContain("https://gmb-automation.vercel.app/ads/brief|Open the brief");
  });

  it("stays inside Slack's block limit", () => {
    const many = { ...b, accounts: Array.from({ length: 80 }, (_, i) => account(`A${i}`, true)) };
    expect(briefToSlack(many, "https://x").blocks.length).toBeLessThanOrEqual(50);
  });
});
