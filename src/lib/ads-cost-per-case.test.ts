import { describe, expect, it } from "vitest";
import { costPerCase, matchAdCalls } from "./ads-cost-per-case";
import type { CallViewRow } from "./google-ads";

const opts = {
  signedTags: ["Signed"],
  opportunityTag: "Opportunity",
  ppcTrackers: ["PPC", "Ads", "GMB"],
  gmbTrackers: ["GMB"],
  windowFrom: "2026-09-08",
};
let seq = 0;
const call = (
  campaign: string | null,
  tags: string[],
  firstCall = true,
  source = "PPC - Landing Page",
  extra: { phone?: string | null; startTime?: string } = {},
) => ({
  campaign,
  source,
  firstCall,
  tags,
  startTime: extra.startTime ?? `2026-11-${String(10 + (seq % 15)).padStart(2, "0")}T10:00:0${seq++ % 10}-05:00`,
  phone: extra.phone ?? null,
});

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
    call("Watkinsville Map 11.23", ["Opportunity", "MVA", "Signed"], true, "PPC - Watkinsville Extension"),
    call("watkinsville map 11.23 ", ["Signed", "Opportunity"]), // case and spacing differ
    call("Low Income Zip Codes South Carolina - Sponsored Maps - Leads - 10.7.26", ["Opportunity", "Signed"]),
    call("PM GA Zip Map 11.23", ["Opportunity", "No Case"]),
    call("PM GA Zip Map 11.23", ["Wrong Number"]),
    call(null, ["Opportunity", "Signed"]), // PPC tracker, no campaign on the call
    call("Lawrenceville Search", ["Signed"]), // another account on the same CallRail company
    call("PM GA Zip Map 11.23", ["Opportunity"], false), // repeat call isn't an opportunity
    // Not ads calls: LSA, GMB and organic signed cases in the same company.
    call(null, ["Opportunity", "Signed"], true, "LSA 9593 Roswell"),
    call(null, ["Opportunity", "Signed"], true, "GMB - Roswell - Atlanta"),
    call(null, ["Signed"], true, "Main Number Forward To"),
  ];
  // "Lawrenceville Search" belongs to another account on the same CallRail company.
  const r = costPerCase(campaigns, calls, { ...opts, foreignCampaigns: [{ name: "Lawrenceville Search" }] });

  it("ties cases to campaigns by name; keeps PPC-tracker calls without a campaign; drops other accounts', LSA, GMB and organic", () => {
    expect(r.campaigns.find((c) => c.name === "Watkinsville Map 11.23")).toMatchObject({ signed: 2, opportunities: 2, costPerCase: 900 });
    expect(r.signed).toBe(4); // 2 + 1 + 1 unplaced PPC
    expect(r.signedUnplaced).toBe(1);
    expect(r.opportunities).toBe(5);
    expect(r.costPerCase).toBe(9120 / 4);
  });

  it("matches CallRail's campaign by Google Ads id as well as by name (Humberto's calls carry the id)", () => {
    const x = costPerCase(
      [{ id: "24264779449", name: "Cumming Map 11.23.26", type: "SEARCH", cost: 2000 }],
      [call("24264779449", ["Opportunity", "Signed"], true, "PPC - Landing Page")],
      opts,
    );
    expect(x.campaigns[0]).toMatchObject({ name: "Cumming Map 11.23.26", signed: 1, opportunities: 1 });
  });

  it("a GMB-tracker call credited to one of the account's campaigns (PMax via the profile) counts", () => {
    const x = costPerCase([{ name: "PM Maps All", type: "PERFORMANCE_MAX", cost: 2000 }], [call("PM Maps All", ["Signed"], true, "GMB - Atlanta")], opts);
    expect(x.signed).toBe(1);
  });

  it("flags a campaign that spent 1.5x the account's cost per case with no case, ignores small spend", () => {
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({ kind: "no_case", campaign: "PM GA Zip Map 11.23" });
    expect(r.findings[0].text).toBe("$4,200 in 90 days, no signed case (1 opportunity) — the account's cost per case is $2,280.");
  });

  it("credits a signed case to the caller's first call — the Signed tag lands on a later callback", () => {
    const x = costPerCase(
      [{ name: "Watkinsville Map 11.23", type: "SEARCH", cost: 1800 }],
      [
        call("Watkinsville Map 11.23", ["Opportunity", "MVA"], true, "PPC - Watkinsville Extension", { phone: "4045550101", startTime: "2026-11-02T10:00:00-05:00" }),
        call(null, ["Signed", "Opportunity"], false, "OUTBOUND - Weinstein", { phone: "4045550101", startTime: "2026-11-04T15:00:00-05:00" }),
        call(null, ["Signed"], false, "Main Number Forward To", { phone: "4045550101", startTime: "2026-11-06T09:00:00-05:00" }), // same person again: once
        // Organic caller signed: not an ads case.
        call(null, ["Opportunity"], true, "GMB - Roswell - Atlanta", { phone: "7705550199", startTime: "2026-11-03T10:00:00-05:00" }),
        call(null, ["Signed"], false, "OUTBOUND - Weinstein", { phone: "7705550199", startTime: "2026-11-05T10:00:00-05:00" }),
      ],
      opts,
    );
    expect(x.campaigns[0]).toMatchObject({ signed: 1, opportunities: 1 });
    expect(x.signed).toBe(1);
  });

  it("a form fill is a first touch too: form from an ad, intake calls back and signs", () => {
    const x = costPerCase(
      [{ id: "111", name: "Atlanta Map", type: "SEARCH", cost: 3000 }],
      [
        { ...call("111", ["Opportunity"], true, "Google Ads", { phone: "4045550123", startTime: "2026-11-01T09:00:00-05:00" }), form: true },
        call(null, ["Signed"], false, "OUTBOUND - Firm", { phone: "4045550123", startTime: "2026-11-02T09:00:00-05:00" }),
        // A paid-Google form with no campaign counts for the account; an organic one doesn't.
        { ...call(null, ["Signed"], true, "Google Ads", { phone: "4045550124" }), form: true },
        { ...call(null, ["Signed"], true, "Google Organic", { phone: "4045550125" }), form: true },
      ],
      opts,
    );
    expect(x.campaigns[0]).toMatchObject({ signed: 1, opportunities: 1 });
    expect(x.signed).toBe(2);
    expect(x.signedUnplaced).toBe(1);
  });

  it("finds a first call from before the window, but only counts cases signed inside it", () => {
    const x = costPerCase(
      [{ name: "A", type: null, cost: 1000 }],
      [
        call("A", ["Opportunity"], true, "PPC - LP", { phone: "1112223333", startTime: "2026-08-20T10:00:00-05:00" }), // before window
        call(null, ["Signed"], false, "OUTBOUND", { phone: "1112223333", startTime: "2026-09-15T10:00:00-05:00" }),
        call("A", ["Signed"], true, "PPC - LP", { phone: "9998887777", startTime: "2026-08-25T10:00:00-05:00" }), // signed before window
      ],
      opts,
    );
    expect(x.campaigns[0]).toMatchObject({ signed: 1, opportunities: 0, firstTimeCalls: 0 });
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

  describe("Google's call records (call_view) and the sync's exclusions", () => {
    const view = (start: string, dur: number, id: string, type = "PERFORMANCE_MAX"): CallViewRow =>
      ({
        startCallDateTime: start,
        callDurationSeconds: dur,
        callerAreaCode: "404",
        campaignId: id,
        campaignName: `c${id}`,
        callTrackingDisplayLocation: "AD",
        campaignAdvertisingChannelType: type,
      }) as CallViewRow;
    const trackers = { ppcTrackers: opts.ppcTrackers, gmbTrackers: opts.gmbTrackers };
    const gmbCall = (phone: string, time: string, duration: number, tags: string[], extra = {}) => ({
      ...call(null, tags, true, "GMB - Roswell - Atlanta", { phone, startTime: `2026-11-10T${time}-05:00` }),
      duration,
      ...extra,
    });

    it("a Business Profile call Google matched to a campaign is that campaign's case; an unmatched one stays organic", () => {
      const calls = matchAdCalls(
        [
          gmbCall("4045550101", "10:00:00", 120, ["Opportunity", "Signed"]), // Google has it: 2s off, same length
          gmbCall("4045550102", "11:00:00", 60, ["Opportunity", "Signed"]), // Google doesn't
        ],
        [view("2026-11-10 10:00:02", 120, "555")],
        trackers,
      );
      const x = costPerCase([{ id: "555", name: "PM Maps", type: "PERFORMANCE_MAX", cost: 4000 }], calls, opts);
      expect(x.campaigns[0]).toMatchObject({ signed: 1, opportunities: 1, firstTimeCalls: 1 });
      expect(x.signed).toBe(1);
    });

    it("a match on an LSA campaign is never an ads case; one Google record backs one call", () => {
      const calls = matchAdCalls(
        [
          gmbCall("4045550103", "10:00:00", 90, ["Signed"]),
          gmbCall("4045550104", "10:00:01", 90, ["Signed"]), // same moment: the record is taken
        ],
        [view("2026-11-10 10:00:00", 90, "777", "LOCAL_SERVICES")],
        trackers,
      );
      expect(calls.filter((c) => c.adCampaignId)).toHaveLength(1);
      expect(costPerCase([{ id: "1", name: "S", type: "SEARCH", cost: 1000 }], calls, opts).signed).toBe(0);
    });

    it("outbound calls and Facebook/Yelp numbers are never matched or credited", () => {
      const calls = matchAdCalls(
        [
          gmbCall("4045550105", "10:00:00", 120, ["Signed"], { outbound: true }),
          { ...call(null, ["Opportunity", "Signed"], true, "PPC - Facebook Car Accident", { phone: "4045550106" }), trackerId: "TRK1" },
        ],
        [view("2026-11-10 10:00:00", 120, "555")],
        trackers,
        new Map([["TRK1", "facebook_paid"]]),
      );
      expect(calls[0].adCampaignId).toBeUndefined();
      expect(calls[1].nonGoogle).toBe(true);
      const x = costPerCase([{ id: "555", name: "PM Maps", type: "PERFORMANCE_MAX", cost: 4000 }], calls, opts);
      expect(x.signed).toBe(0);
      expect(x.opportunities).toBe(0);
    });
  });

  it("the firm calling someone first isn't where they came from: the first inbound call is", () => {
    const x = costPerCase(
      [{ name: "A", type: null, cost: 2000 }],
      [
        { ...call(null, [], false, "PPC - LP", { phone: "4045550110", startTime: "2026-11-01T09:00:00-05:00" }), outbound: true },
        call("A", ["Opportunity"], true, "PPC - LP", { phone: "4045550110", startTime: "2026-11-02T09:00:00-05:00" }),
        call(null, ["Signed"], false, "OUTBOUND", { phone: "4045550110", startTime: "2026-11-03T09:00:00-05:00" }),
      ],
      opts,
    );
    expect(x.campaigns[0].signed).toBe(1);
    expect(x.signedUnplaced).toBe(0);
  });

  it("tracker filters are whole words: 'Ads' doesn't match 'Chat Leads'", () => {
    const x = costPerCase([{ name: "A", type: null, cost: 2000 }], [call(null, ["Opportunity", "Signed"], true, "Chat Leads")], opts);
    expect(x.signed).toBe(0);
  });

  it("a case first touched on a campaign with no spend in the window still counts for that campaign", () => {
    const x = costPerCase(
      [
        { name: "Live", type: null, cost: 3000 },
        { name: "Paused in August", type: null, cost: 0 },
      ],
      [call("Paused in August", ["Signed"])],
      opts,
    );
    expect(x.campaigns.find((c) => c.name === "Paused in August")).toMatchObject({ signed: 1, cost: 0 });
    expect(x.signed).toBe(1);
  });
});
