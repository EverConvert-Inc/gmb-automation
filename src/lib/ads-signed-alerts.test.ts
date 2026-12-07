import { describe, expect, it } from "vitest";
import { campaignCaseCost, pickOwner, signedAlertToSlack, type SignedAlert } from "./ads-signed-alerts";
import { costPerCase, isSignedCall, personKey, type SignedCase } from "./ads-cost-per-case";

describe("campaignCaseCost", () => {
  it("first case: everything the campaign spent since tracking started", () => {
    expect(campaignCaseCost(1476.2, [])).toBe(1476.2);
  });
  it("later case: spend since tracking started minus what earlier cases took — no gap, no double count", () => {
    // Case 1 found Dec 10 at 9am took $500 (spend to that moment); by case 2 the campaign has spent $1,300.
    expect(campaignCaseCost(1300, [500])).toBe(800);
    expect(campaignCaseCost(1300, [500, 800])).toBe(0); // two found in the same hour
  });
  it("a credit-back that dips below what was already taken reads as $0", () => {
    expect(campaignCaseCost(495, [500])).toBe(0);
  });
});

describe("pickOwner (accounts sharing a CallRail company)", () => {
  const k = (campaign: boolean, fromAds = true) =>
    ({ key: "1", signedAt: "", fromAds, campaign: campaign ? { ids: ["9"], name: "C" } : null, firstTouch: { at: "", source: "", form: false } }) as SignedCase;
  it("the account with the case on a campaign owns it over one reading it as no-campaign ads", () => {
    expect(pickOwner([{ id: "A", case: k(false) }, { id: "B", case: k(true) }])?.id).toBe("B");
  });
  it("nobody owns a case that isn't ads for anyone", () => {
    expect(pickOwner([{ id: "A", case: k(false, false) }, { id: "B", case: undefined }])).toBeNull();
  });
});

describe("signedAlertToSlack", () => {
  const base: SignedAlert = {
    clientId: "c1",
    account: "The Weinstein Firm",
    sharedWith: [],
    campaign: "Watkinsville Map 11.23",
    firstTouch: { at: "2026-12-02T10:00:00-05:00", source: "PPC - Watkinsville Extension", form: false },
    cost: 1240.4,
    since: "previous_case",
    sinceDate: "2026-12-10",
    nth: 2,
    trackingStart: "2026-12-07",
  };
  const body = (a: SignedAlert) => JSON.stringify(signedAlertToSlack(a, "https://app.test").blocks);

  it("campaign case: account, campaign, cost since its last case, first contact", () => {
    const m = signedAlertToSlack(base, "https://app.test");
    expect(m.text).toBe("Signed case · The Weinstein Firm · Watkinsville Map 11.23 · $1,240");
    expect(body(base)).toContain("<https://app.test/ads/overview?account=c1&status=all|The Weinstein Firm>");
    expect(body(base)).toContain("*$1,240* — what this campaign spent since its last signed case (Dec 10)");
    expect(body(base)).toContain("Call on PPC - Watkinsville Extension · Dec 2");
    expect(body(base)).toContain("2nd signed case from this campaign since Dec 7");
  });
  it("first case of a campaign: since tracking started; $0 says it spent nothing", () => {
    expect(body({ ...base, since: "tracking_start", sinceDate: "2026-12-07", nth: 1 })).toContain("since tracking started (Dec 7)");
    expect(body({ ...base, cost: 0 })).toContain("*$0* — this campaign spent nothing since its last signed case (Dec 10)");
  });
  it("no campaign on the call: the account's cost per case, and who else shares the CallRail", () => {
    const b = body({ ...base, campaign: null, cost: 9000, nth: 3, sharedWith: ["AAL Lawrenceville"], firstTouch: { ...base.firstTouch, form: true, source: "Google Ads" } });
    expect(b).toContain("not on the call");
    expect(b).toContain("*$3,000 per case* — the account spent $9,000 since Dec 7 for 3 signed cases from ads");
    expect(b).toContain("Shares its CallRail with AAL Lawrenceville");
    expect(b).toContain("Form on Google Ads");
    expect(b).toContain("3rd signed case from ads for this account since Dec 7");
  });
  it("no campaign and no spend: says to check the linked account", () => {
    expect(body({ ...base, campaign: null, cost: 0, nth: 1 })).toContain("no spend in this client's linked Google Ads account since Dec 7; check it's the right account");
  });
});

describe("signed cases listed by costPerCase", () => {
  const opts = { signedTags: ["Signed"], junkTags: ["Client", "Spam"], opportunityTag: "Opportunity", ppcTrackers: ["PPC"], gmbTrackers: ["GMB"], windowFrom: "2026-11-01" };
  it("one entry per signed person, keyed the way the job finds them", () => {
    const calls = [
      { id: "A1", campaign: "Camp", source: "PPC - LP", firstCall: true, tags: ["Opportunity"], startTime: "2026-12-01T09:00:00-05:00", phone: "4045550101" },
      { id: "A2", campaign: null, source: "OUTBOUND", firstCall: false, tags: ["Signed"], startTime: "2026-12-03T09:00:00-05:00", phone: "4045550101", outbound: true },
      { id: "B1", campaign: null, source: "GMB - Atlanta", firstCall: true, tags: ["Signed"], startTime: "2026-12-04T09:00:00-05:00", phone: null },
    ];
    const r = costPerCase([{ id: "9", name: "Camp", type: "SEARCH", cost: 1000 }], calls, opts);
    expect(r.cases).toEqual([
      expect.objectContaining({ key: "4045550101", fromAds: true, campaign: { ids: ["9"], name: "Camp" }, firstTouch: { at: "2026-12-01T09:00:00-05:00", source: "PPC - LP", form: false } }),
      expect.objectContaining({ key: "call:B1", fromAds: false, campaign: null }),
    ]);
    expect(calls.filter((c) => isSignedCall(c, ["signed"])).map(personKey)).toEqual(["4045550101", "call:B1"]);
  });
  it("Signed + a junk tag isn't a case (Junk > Real, as the daily sync reads it)", () => {
    const call = { id: "C1", campaign: "Camp", source: "PPC - LP", firstCall: true, tags: ["Opportunity", "Signed", "Client"], startTime: "2026-12-01T09:00:00-05:00", phone: "4045550199" };
    expect(isSignedCall(call, opts.signedTags, opts.junkTags)).toBe(false);
    expect(costPerCase([{ id: "9", name: "Camp", type: "SEARCH", cost: 1000 }], [call], opts).signed).toBe(0);
  });
  it("a renamed campaign isn't dropped: an unknown name falls back to the tracker; another account's campaign is never ours", () => {
    const camps = [{ id: "9", name: "Watkinsville Map 12.1", type: "SEARCH", cost: 1000 }];
    const renamed = { id: "D1", campaign: "Watkinsville Map 11.23", source: "PPC - LP", firstCall: true, tags: ["Signed"], startTime: "2026-12-01T09:00:00-05:00", phone: "4045550111" };
    const theirs = { ...renamed, id: "D2", campaign: "Lawrenceville Search", phone: "4045550112" };
    const lsa = { ...renamed, id: "D3", campaign: "LSA Atlanta", phone: "4045550113" };
    const r = costPerCase(camps, [renamed, theirs, lsa], { ...opts, foreignCampaigns: [{ id: "77", name: "Lawrenceville Search" }, { id: "88", name: "LSA Atlanta" }] });
    expect(r.signed).toBe(1);
    expect(r.signedUnplaced).toBe(1);
    expect(r.cases.find((x) => x.key === "4045550111")?.fromAds).toBe(true);
  });
});
