import { describe, expect, it } from "vitest";
import { reconToSlack } from "./ads-reconciliation-slack";
import type { ReconReportRow } from "./queries-google-ads-reconciliation";

const row = (name: string, statuses: Array<[string, string]>): ReconReportRow => ({
  id: name,
  name,
  ok: true,
  rows: statuses.map(([status, text]) => ({ metric: "calls", google: 0, callrail: 0, status, text }) as never),
});

describe("reconToSlack", () => {
  const report: ReconReportRow[] = [
    row("Weinstein", [
      ["ok", "fine"],
      ["not_imported", "3 signed cases in CallRail; 2 reached Google on a secondary action."],
    ]),
    row("McDougall", [
      ["ok", "fine"],
      ["taps", "Google counts 203 taps on the phone number as conversions."],
    ]),
    row("Quiet Firm", [["ok", "fine"]]),
    row("No Tags Firm", [["no_tags", "Can't judge"]]),
    { id: "x", name: "Broken Firm", ok: false, error: "auth" },
  ];

  it("groups problems by finding, signed first, and counts the rest", () => {
    const m = reconToSlack(report, "2026-11-04", "2026-12-03", "https://app.test/");
    const text = JSON.stringify(m.blocks);
    expect(m.flagged).toBe(2);
    expect(text.indexOf("Signed not in Google")).toBeLessThan(text.indexOf("Bidding on taps"));
    expect(text).toContain("*Weinstein* — 3 signed cases");
    expect(text).toContain("2 accounts have tracking to fix · 1 in line.");
    expect(text).toContain("Can't judge calls (no junk tags set up): No Tags Firm.");
    expect(text).toContain("Couldn't read Google Ads for: Broken Firm.");
    expect(text).toContain("https://app.test/ads/reconciliation");
    expect(text).not.toContain("Quiet Firm");
  });

  it("says so when everything is in line", () => {
    const m = reconToSlack([row("Quiet Firm", [["ok", "fine"]])], "2026-11-04", "2026-12-03", "https://app.test");
    expect(m.flagged).toBe(0);
    expect(m.text).toContain("in line");
  });
});
