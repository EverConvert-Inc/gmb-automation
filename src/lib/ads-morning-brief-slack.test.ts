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
    opps7: 2,
    oppsPrior7: 2,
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
    totals: { spendYesterday: 580, spend7: 4000, conv7: 12, calls7: 18, opps7: 4, signed7: 2 },
    accounts: [account("Atlanta", true), account("Quiet Co", false)],
  };
  const json = JSON.stringify(briefToSlack(b, "https://gmb-automation.vercel.app/"));

  it("groups by what to do, one short line per account, quiet ones only counted", () => {
    // Titled by the morning it's sent; the day it reports is named.
    expect(json).toContain("Google Ads morning brief · Thu, Dec 3");
    expect(json).toContain("*Spent Wed, Dec 2*\\n$580");
    expect(json).toContain("*Last 7 days (Nov 26 – Dec 2)*\\n$4,000");
    expect(json).toContain("*First-time calls*\\n18");
    expect(json).toContain("*Opportunities*\\n4 · $1,000 each");
    expect(json).toContain("*Signed*\\n2 · $2,000 each");
    expect(json).toContain("*Add as negatives*");
    expect(json).toContain("<https://gmb-automation.vercel.app/ads/overview?account=Atlanta|Atlanta>  “free lawyer” — $500");
    expect(json).not.toContain("Quiet Co");
    expect(json).toContain("1 of 2 accounts flagged · 1 quiet");
    expect(json).toContain("https://gmb-automation.vercel.app/ads/brief|Open the brief");
  });

  it("escapes Slack control characters in names", () => {
    const amp = { ...b, accounts: [account("Hartley, Rowe & Fowler", true)] };
    expect(JSON.stringify(briefToSlack(amp, "https://x"))).toContain("Hartley, Rowe &amp; Fowler");
  });

  it("stays inside Slack's block limit", () => {
    const many = { ...b, accounts: Array.from({ length: 80 }, (_, i) => account(`A${i}`, true)) };
    expect(briefToSlack(many, "https://x").blocks.length).toBeLessThanOrEqual(50);
  });
});
