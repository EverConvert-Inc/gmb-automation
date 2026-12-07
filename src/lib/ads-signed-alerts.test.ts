import { describe, expect, it } from "vitest";
import { costWindowStart, signedAlertToSlack, type SignedAlert } from "./ads-signed-alerts";
import { costPerCase, isSignedCall, personKey } from "./ads-cost-per-case";

describe("costWindowStart", () => {
  it("first case: from the day tracking started", () => {
    expect(costWindowStart(null, "2026-12-07", "2026-12-20")).toEqual({ from: "2026-12-07", since: "tracking_start" });
  });
  it("later case: from the day after the campaign's previous case", () => {
    expect(costWindowStart("2026-12-10", "2026-12-07", "2026-12-20")).toEqual({ from: "2026-12-11", since: "previous_case" });
  });
  it("two cases found the same day: the second costs nothing extra", () => {
    expect(costWindowStart("2026-12-20", "2026-12-07", "2026-12-20")).toEqual({ from: "2026-12-20", since: "same_day" });
  });
});

describe("signedAlertToSlack", () => {
  const base: SignedAlert = {
    clientId: "c1",
    accounts: ["The Weinstein Firm"],
    campaign: "Watkinsville Map 11.23",
    firstTouch: { at: "2026-12-02T10:00:00-05:00", source: "PPC - Watkinsville Extension", form: false },
    cost: 1240.4,
    costFrom: "2026-12-11",
    costTo: null,
    since: "previous_case",
    nth: 2,
    trackingStart: "2026-12-07",
  };
  it("says the account, campaign, cost and where they first came from", () => {
    const m = signedAlertToSlack(base, "https://app.test");
    expect(m.text).toBe("Signed case · The Weinstein Firm · Watkinsville Map 11.23 · $1,240");
    const body = JSON.stringify(m.blocks);
    expect(body).toContain("<https://app.test/ads/overview?account=c1&status=all|The Weinstein Firm>");
    expect(body).toContain("*$1,240* — what this campaign spent since its last signed case (Dec 11 – now)");
    expect(body).toContain("Call on PPC - Watkinsville Extension · Dec 2");
    expect(body).toContain("2nd signed case from this campaign since Dec 7");
  });
  it("spend read from storage when Google Ads can't be reached says where it stops", () => {
    const body = JSON.stringify(signedAlertToSlack({ ...base, costTo: "2026-12-19", costStale: true }, "https://app.test").blocks);
    expect(body).toContain("(Dec 11 – Dec 19, today's spend not in yet)");
  });
  it("no spend says so instead of reading as a free case", () => {
    const noCampaign = JSON.stringify(signedAlertToSlack({ ...base, campaign: null, cost: 0 }, "https://app.test").blocks);
    expect(noCampaign).toContain("*$0* — no spend in this client's linked Google Ads account (Dec 11 – now); check it's the right account");
    expect(JSON.stringify(signedAlertToSlack({ ...base, cost: 0 }, "https://app.test").blocks)).toContain("*$0* — this campaign spent nothing (Dec 11 – now)");
  });
  it("first case since tracking, no campaign on the call, a form", () => {
    const m = signedAlertToSlack(
      { ...base, campaign: null, since: "tracking_start", costFrom: "2026-12-07", nth: 1, firstTouch: { ...base.firstTouch, form: true, source: "Google Ads" } },
      "https://app.test",
    );
    const body = JSON.stringify(m.blocks);
    expect(body).toContain("not on the call");
    expect(body).toContain("what the account spent since tracking started (Dec 7 – now)");
    expect(body).toContain("Form on Google Ads");
    expect(body).toContain("1st signed case from ads with no campaign on the call");
  });
});

describe("signed cases listed by costPerCase", () => {
  it("one entry per signed person, keyed the way the job finds them", () => {
    const calls = [
      { id: "A1", campaign: "Camp", source: "PPC - LP", firstCall: true, tags: ["Opportunity"], startTime: "2026-12-01T09:00:00-05:00", phone: "4045550101" },
      { id: "A2", campaign: null, source: "OUTBOUND", firstCall: false, tags: ["Signed"], startTime: "2026-12-03T09:00:00-05:00", phone: "4045550101", outbound: true },
      { id: "B1", campaign: null, source: "GMB - Atlanta", firstCall: true, tags: ["Signed"], startTime: "2026-12-04T09:00:00-05:00", phone: null },
    ];
    const r = costPerCase([{ id: "9", name: "Camp", type: "SEARCH", cost: 1000 }], calls, {
      signedTags: ["Signed"],
      opportunityTag: "Opportunity",
      ppcTrackers: ["PPC"],
      gmbTrackers: ["GMB"],
      windowFrom: "2026-11-01",
    });
    expect(r.cases).toEqual([
      expect.objectContaining({ key: "4045550101", fromAds: true, campaign: { ids: ["9"], name: "Camp" }, firstTouch: { at: "2026-12-01T09:00:00-05:00", source: "PPC - LP", form: false } }),
      expect.objectContaining({ key: "call:B1", fromAds: false, campaign: null }),
    ]);
    expect(calls.filter((c) => isSignedCall(c, ["signed"])).map(personKey)).toEqual(["4045550101", "call:B1"]);
  });
});
