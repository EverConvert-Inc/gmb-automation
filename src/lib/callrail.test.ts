import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createGmbAdMatcher,
  isNonGoogleTracker,
  matchesAnyFilter,
  pullCallsForCompany,
  pullTextMessagesForCompany,
} from "./callrail";
import type { CallViewRow } from "./google-ads";

type MockCall = {
  id: string;
  start_time: string;
  duration: number | null;
  tags: string[];
  source_name?: string | null;
  first_call?: boolean | null;
  customer_phone_number?: string | null;
};

function mockCallsResponse(calls: MockCall[]) {
  return {
    ok: true,
    json: async () => ({ calls, total_pages: 1 }),
    text: async () => "",
  };
}

const TAG_CATEGORIES = [
  { label: "Signed", callrailTagName: "Signed", rollup: "real" as const },
];

describe("pullCallsForCompany — CallRail's medium decides ad calls", () => {
  beforeEach(() => {
    process.env.CALLRAIL_API_KEY = "test-key";
    process.env.CALLRAIL_ACCOUNT_ID = "AC1";
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.CALLRAIL_API_KEY;
    delete process.env.CALLRAIL_ACCOUNT_ID;
  });

  // Schuerger's signed Dec 10, 2026 call: first call on "PPC - GBP - Raleigh"
  // (GBP puts it under the GMB filter), CallRail source Google Ads / cpc,
  // campaign = the id of the account's PMax campaign. Not in call_view's
  // tolerance, so it used to land in GMB and drop out of signed cases.
  const call = (over: Record<string, unknown>) => ({
    id: "c1",
    start_time: "2026-12-10T15:26:28-05:00",
    duration: 867,
    tags: ["Signed"],
    source_name: "PPC - GBP - Raleigh",
    first_call: true,
    customer_phone_number: "+19195550000",
    medium: "cpc",
    campaign: "23791153910",
    ...over,
  });
  const campaigns = [
    { id: "23791153910", name: "Local PMAX | Phone Calls | 4.24.2026", type: "PERFORMANCE_MAX" },
    { id: "111", name: "Raleigh Search", type: "SEARCH" },
  ];
  const pull = async (c: Record<string, unknown>, ownChannel: "PPC" | "LSA" = "PPC") => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockCallsResponse([c] as unknown as MockCall[])));
    const [day] = await pullCallsForCompany("CO", "2026-12-10", "2026-12-10", ["PPC"], TAG_CATEGORIES, ["GBP", "GMB"], ownChannel, [], campaigns);
    return day;
  };

  it("counts a cpc call as an ad call (PMax for a PMax campaign) whatever the tracker is named", async () => {
    const day = await pull(call({}));
    expect(day.channelBreakdown?.PMax?.rollupCounts.real).toBe(1);
    expect(day.channelBreakdown?.GMB).toBeUndefined();
    expect(day.signedCases).toBe(1);
  });

  it("PPC for a non-PMax campaign, a name, an unknown campaign or none; CPC in any case", async () => {
    expect((await pull(call({ campaign: "111" }))).channelBreakdown?.PPC?.totalCalls).toBe(1);
    expect((await pull(call({ campaign: "raleigh search", medium: "CPC" }))).channelBreakdown?.PPC?.totalCalls).toBe(1);
    expect((await pull(call({ campaign: null, medium: "PPC" }))).channelBreakdown?.PPC?.totalCalls).toBe(1);
  });

  it("leaves GMB (search) and LSA (local) calls on a GMB number in GMB", async () => {
    for (const medium of ["search", "local", "", null]) {
      const day = await pull(call({ medium, campaign: null }));
      expect(day.channelBreakdown?.GMB?.totalCalls).toBe(1);
      expect(day.signedCases).toBe(0);
    }
  });

  it("never applies in the LSA sync", async () => {
    const day = await pull(call({}), "LSA");
    expect(day.channelBreakdown?.PPC).toBeUndefined();
    expect(day.channelBreakdown?.PMax).toBeUndefined();
    expect(day.channelBreakdown?.GMB?.totalCalls).toBe(1);
  });
});

describe("pullCallsForCompany — GMB/PMax reclassification", () => {
  beforeEach(() => {
    process.env.CALLRAIL_API_KEY = "test-key";
    process.env.CALLRAIL_ACCOUNT_ID = "AC1"; // skip the accounts.json lookup
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.CALLRAIL_API_KEY;
    delete process.env.CALLRAIL_ACCOUNT_ID;
  });

  it("reclassifies a call_view-matched GMB-tracker call into PMax (with full tag/rollup structure), leaves an unmatched one in GMB, never double-consumes a call_view row, and leaves PPC untouched", async () => {
    const calls: MockCall[] = [
      {
        // Exact match — same shape as the real confirmed Hodgins & Kiber
        // call. Tagged "Signed" to prove PMax gets the full
        // tagCategoryBreakdown/rollupCounts treatment, not a stripped one.
        id: "call-a",
        start_time: "2026-07-28T14:10:05-04:00",
        duration: 249,
        tags: ["Signed"],
        source_name: "GMB - Raleigh",
        first_call: true,
        customer_phone_number: "+16787049350",
      },
      {
        // Different area code — no call_view row matches → stays GMB (organic).
        id: "call-b",
        start_time: "2026-07-28T15:00:00-04:00",
        duration: 60,
        tags: [],
        source_name: "GMB - Raleigh",
        first_call: true,
        customer_phone_number: "+14045551234",
      },
      {
        // Same area code as call-a and within tolerance of its call_view
        // row, but call-a already consumed the only 678-area row — must
        // NOT double-match into PMax, falls back to GMB (organic).
        id: "call-c",
        start_time: "2026-07-28T14:10:07-04:00",
        duration: 250,
        tags: [],
        source_name: "GMB - Raleigh",
        first_call: true,
        customer_phone_number: "+16787049350",
      },
      {
        // PPC tracker — now also checked against call_view (see the
        // cross-tracker reclassification test below), but doesn't match
        // either row here (time mismatch), so it stays PPC unchanged.
        id: "call-d",
        start_time: "2026-07-28T16:00:00-04:00",
        duration: 30,
        tags: [],
        source_name: "PPC - Brand",
        first_call: true,
        customer_phone_number: "+16787049350",
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(mockCallsResponse(calls)),
    );

    const callViewRows: CallViewRow[] = [
      {
        startCallDateTime: "2026-07-28 14:10:05",
        callDurationSeconds: 249,
        callerAreaCode: "678",
        campaignId: "1",
        campaignName: "Local PMax Map | Calls",
        callTrackingDisplayLocation: "AD",
        campaignAdvertisingChannelType: "PERFORMANCE_MAX",
      },
      {
        // Different time/area — present in the pool but shouldn't match
        // call-b (time mismatch) despite existing.
        startCallDateTime: "2026-07-28 09:00:00",
        callDurationSeconds: 30,
        callerAreaCode: "404",
        campaignId: "2",
        campaignName: "Other Campaign",
        callTrackingDisplayLocation: "AD",
        campaignAdvertisingChannelType: "PERFORMANCE_MAX",
      },
    ];

    const [day] = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-28",
      ["PPC"],
      TAG_CATEGORIES,
      ["GMB"],
      "PPC",
      callViewRows,
    );

    // call-a moved entirely into PMax, not counted in GMB at all.
    expect(day.channelBreakdown?.PMax.totalCalls).toBe(1);
    expect(day.channelBreakdown?.PMax.firstTimeCalls).toBe(1);
    expect(day.channelBreakdown?.PMax.tagCategoryBreakdown).toEqual({ Signed: 1 });
    expect(day.channelBreakdown?.PMax.rollupCounts).toEqual({
      real: 1,
      junk: 0,
      unclassified: 0,
    });

    // call-b (area mismatch) + call-c (pool exhausted) stay organic GMB.
    expect(day.channelBreakdown?.GMB.totalCalls).toBe(2);

    // call-d untouched (checked against call_view, didn't match).
    expect(day.channelBreakdown?.PPC.totalCalls).toBe(1);
  });

  it("reclassifies a PPC-tracker call into PMax when it matches a call_view row — tracker naming doesn't gate PMax eligibility, only call_view cross-reference does", async () => {
    const calls: MockCall[] = [
      {
        // Confirmed real case: a call on a "PPC - Google Map" tracker
        // that Google Ads' call_view independently labels "Ad" source
        // for the same PMax campaign — a tracker-naming mistake, not a
        // real PPC click. Exact timestamp/duration match.
        id: "call-ppc-match",
        start_time: "2026-07-28T13:02:12-04:00",
        duration: 103,
        tags: [],
        source_name: "PPC - Google Map",
        first_call: true,
        customer_phone_number: "+19197718904",
      },
      {
        // Genuine PPC call — no call_view row anywhere near it, stays PPC.
        id: "call-ppc-nomatch",
        start_time: "2026-07-28T09:00:00-04:00",
        duration: 30,
        tags: [],
        source_name: "PPC - Brand",
        first_call: true,
        customer_phone_number: "+16787049350",
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(mockCallsResponse(calls)),
    );

    const callViewRows: CallViewRow[] = [
      {
        startCallDateTime: "2026-07-28 13:02:12",
        callDurationSeconds: 102,
        callerAreaCode: "919",
        campaignId: "1",
        campaignName: "Local PMAX | Phone Calls",
        callTrackingDisplayLocation: "AD",
        campaignAdvertisingChannelType: "PERFORMANCE_MAX",
      },
    ];

    const [day] = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-28",
      ["PPC"],
      TAG_CATEGORIES,
      ["GMB"],
      "PPC",
      callViewRows,
    );

    expect(day.channelBreakdown?.PMax.totalCalls).toBe(1);
    expect(day.channelBreakdown?.PPC.totalCalls).toBe(1);
    expect(day.channelBreakdown?.GMB).toBeUndefined();
  });

  it("leaves every GMB-tracker call in GMB (no PMax key at all) when callViewRows is omitted", async () => {
    const calls: MockCall[] = [
      {
        id: "call-a",
        start_time: "2026-07-28T14:10:05-04:00",
        duration: 249,
        tags: [],
        source_name: "GMB - Raleigh",
        first_call: true,
        customer_phone_number: "+16787049350",
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(mockCallsResponse(calls)),
    );

    const [day] = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-28",
      ["PPC"],
      [],
      ["GMB"],
      "PPC",
      undefined,
    );

    expect(day.channelBreakdown?.GMB.totalCalls).toBe(1);
    expect(day.channelBreakdown?.PMax).toBeUndefined();
  });
});

describe("pullCallsForCompany — PMax vs PPC by matched campaign type", () => {
  beforeEach(() => {
    process.env.CALLRAIL_API_KEY = "test-key";
    process.env.CALLRAIL_ACCOUNT_ID = "AC1";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.CALLRAIL_API_KEY;
    delete process.env.CALLRAIL_ACCOUNT_ID;
  });

  it("classifies a GMB-tracker call matching a non-PMax (SEARCH) call_view row as PPC, not PMax — matched campaign type wins over tracker name/original channel", async () => {
    const calls: MockCall[] = [
      {
        id: "call-a",
        start_time: "2026-07-28T14:10:05-04:00",
        duration: 249,
        tags: [],
        source_name: "GMB - Raleigh",
        first_call: true,
        customer_phone_number: "+16787049350",
      },
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockCallsResponse(calls)));

    const callViewRows: CallViewRow[] = [
      {
        startCallDateTime: "2026-07-28 14:10:05",
        callDurationSeconds: 249,
        callerAreaCode: "678",
        campaignId: "1",
        campaignName: "Brand Search Terms",
        callTrackingDisplayLocation: "AD",
        campaignAdvertisingChannelType: "SEARCH",
      },
    ];

    const [day] = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-28",
      ["PPC"],
      TAG_CATEGORIES,
      ["GMB"],
      "PPC",
      callViewRows,
    );

    expect(day.channelBreakdown?.PPC?.totalCalls).toBe(1);
    expect(day.channelBreakdown?.GMB).toBeUndefined();
    // A PMax key can still exist (call_view reconciliation always records
    // the row's consumption there — see the third test below), but no
    // call actually landed in it.
    expect(day.channelBreakdown?.PMax?.totalCalls ?? 0).toBe(0);
  });

  it("classifies a non-GMB-tracker (own-channel) call matching a non-PMax call_view row as PPC too — same outcome as its tracker-name fallback would've given, just confirming the matched path agrees", async () => {
    const calls: MockCall[] = [
      {
        id: "call-a",
        start_time: "2026-07-28T09:00:00-04:00",
        duration: 30,
        tags: [],
        source_name: "PPC - Brand",
        first_call: true,
        customer_phone_number: "+16787049350",
      },
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockCallsResponse(calls)));

    const callViewRows: CallViewRow[] = [
      {
        startCallDateTime: "2026-07-28 09:00:00",
        callDurationSeconds: 30,
        callerAreaCode: "678",
        campaignId: "1",
        campaignName: "Brand Search Terms",
        callTrackingDisplayLocation: "AD",
        campaignAdvertisingChannelType: "SEARCH",
      },
    ];

    const [day] = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-28",
      ["PPC"],
      TAG_CATEGORIES,
      ["GMB"],
      "PPC",
      callViewRows,
    );

    expect(day.channelBreakdown?.PPC?.totalCalls).toBe(1);
    expect(day.channelBreakdown?.PMax?.totalCalls ?? 0).toBe(0);
  });

  it("still counts a SEARCH-matched call_view row as 'matched' in the PMax bucket's reconciliation fields, even though the call itself lands in PPC — reconciliation tracks call_view-row consumption, not resulting channel label", async () => {
    const calls: MockCall[] = [
      {
        id: "call-a",
        start_time: "2026-07-28T14:10:05-04:00",
        duration: 249,
        tags: [],
        source_name: "GMB - Raleigh",
        first_call: true,
        customer_phone_number: "+16787049350",
      },
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockCallsResponse(calls)));

    const callViewRows: CallViewRow[] = [
      {
        startCallDateTime: "2026-07-28 14:10:05",
        callDurationSeconds: 249,
        callerAreaCode: "678",
        campaignId: "1",
        campaignName: "Brand Search Terms",
        callTrackingDisplayLocation: "AD",
        campaignAdvertisingChannelType: "SEARCH",
      },
    ];

    const [day] = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-28",
      ["PPC"],
      TAG_CATEGORIES,
      ["GMB"],
      "PPC",
      callViewRows,
    );

    expect(day.channelBreakdown?.PPC?.totalCalls).toBe(1);
    expect(day.channelBreakdown?.PMax?.callViewRowsTotal).toBe(1);
    expect(day.channelBreakdown?.PMax?.callViewRowsMatched).toBe(1);
    expect(day.channelBreakdown?.PMax?.callViewRowsUnmatched).toBe(0);
  });

  it("still falls back to tracker-name classification unchanged when nothing in call_view matches at all — regression guard for the untouched non-match branch", async () => {
    const calls: MockCall[] = [
      {
        id: "call-gmb",
        start_time: "2026-07-28T14:10:05-04:00",
        duration: 249,
        tags: [],
        source_name: "GMB - Raleigh",
        first_call: true,
        customer_phone_number: "+16787049350",
      },
      {
        id: "call-ppc",
        start_time: "2026-07-28T09:00:00-04:00",
        duration: 30,
        tags: [],
        source_name: "PPC - Brand",
        first_call: true,
        customer_phone_number: "+16787049350",
      },
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockCallsResponse(calls)));

    // No call_view rows at all near either call — both must fall back to
    // tracker-name classification exactly as before this change.
    const callViewRows: CallViewRow[] = [
      {
        startCallDateTime: "2026-07-28 23:00:00",
        callDurationSeconds: 10,
        callerAreaCode: "404",
        campaignId: "9",
        campaignName: "Unrelated Campaign",
        callTrackingDisplayLocation: "AD",
        campaignAdvertisingChannelType: "SEARCH",
      },
    ];

    const [day] = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-28",
      ["PPC"],
      TAG_CATEGORIES,
      ["GMB"],
      "PPC",
      callViewRows,
    );

    expect(day.channelBreakdown?.GMB?.totalCalls).toBe(1);
    expect(day.channelBreakdown?.PPC?.totalCalls).toBe(1);
    expect(day.channelBreakdown?.PMax?.totalCalls ?? 0).toBe(0);
  });
});

describe("pullCallsForCompany — Real/Junk scoped differently", () => {
  beforeEach(() => {
    process.env.CALLRAIL_API_KEY = "test-key";
    process.env.CALLRAIL_ACCOUNT_ID = "AC1";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.CALLRAIL_API_KEY;
    delete process.env.CALLRAIL_ACCOUNT_ID;
  });

  const TAG_CATEGORIES_WITH_JUNK = [
    { label: "Signed", callrailTagName: "Signed", rollup: "real" as const },
    { label: "Junk", callrailTagName: "Junk", rollup: "junk" as const },
  ];

  it("counts a repeat caller's Signed tag toward `real` (not scoped to first-time), but a repeat caller's Junk tag NOT toward `junk` (stays first-time-only)", async () => {
    const calls: MockCall[] = [
      {
        id: "call-first",
        start_time: "2026-07-28T09:00:00-04:00",
        duration: 30,
        tags: [],
        source_name: "PPC - Brand",
        first_call: true,
      },
      {
        // The customer called before, didn't sign, then converted on a
        // later call — this is the exact scenario this scoping fix is
        // for. Should count toward `real` even though it isn't first-time.
        id: "call-repeat-signed",
        start_time: "2026-07-28T10:00:00-04:00",
        duration: 90,
        tags: ["Signed"],
        source_name: "PPC - Brand",
        first_call: false,
      },
      {
        // A repeat caller's junk/spam call should NOT inflate `junk` —
        // that stays scoped to first-time calls only, same as before.
        id: "call-repeat-junk",
        start_time: "2026-07-28T11:00:00-04:00",
        duration: 5,
        tags: ["Junk"],
        source_name: "PPC - Brand",
        first_call: false,
      },
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockCallsResponse(calls)));

    const [day] = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-28",
      ["PPC"],
      TAG_CATEGORIES_WITH_JUNK,
    );

    expect(day.firstTimeCalls).toBe(1);
    expect(day.rollupCounts).toEqual({ real: 1, junk: 0, unclassified: 0 });
    // tagCategoryBreakdown stays first-time-only — neither repeat call
    // contributes, unlike rollupCounts.real above.
    expect(day.tagCategoryBreakdown).toEqual({});
  });

  it("counts neither real nor junk for a repeat call tagged both Signed and Junk — Junk still disqualifies Real via priority, regardless of first-time status, but isn't itself counted since it's not first-time", async () => {
    const calls: MockCall[] = [
      {
        id: "call-repeat-both",
        start_time: "2026-07-28T10:00:00-04:00",
        duration: 90,
        tags: ["Signed", "Junk"],
        source_name: "PPC - Brand",
        first_call: false,
      },
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockCallsResponse(calls)));

    const [day] = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-28",
      ["PPC"],
      TAG_CATEGORIES_WITH_JUNK,
    );

    expect(day.firstTimeCalls).toBe(0);
    expect(day.rollupCounts).toEqual({ real: 0, junk: 0, unclassified: 0 });
  });

  it("still counts a first-time call's Junk tag toward `junk` — unchanged behavior, Junk stays ⊆ firstTimeCalls so it can never exceed it", async () => {
    const calls: MockCall[] = [
      {
        id: "call-first-junk",
        start_time: "2026-07-28T09:00:00-04:00",
        duration: 5,
        tags: ["Junk"],
        source_name: "PPC - Brand",
        first_call: true,
      },
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockCallsResponse(calls)));

    const [day] = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-28",
      ["PPC"],
      TAG_CATEGORIES_WITH_JUNK,
    );

    expect(day.firstTimeCalls).toBe(1);
    expect(day.rollupCounts).toEqual({ real: 0, junk: 1, unclassified: 0 });
  });

  it("applies the same differently-scoped Real/Junk treatment to the per-channel breakdown, not just the flat rollup", async () => {
    const calls: MockCall[] = [
      {
        // Repeat caller, PPC tracker, Signed — should land in
        // channelBreakdown.PPC.rollupCounts.real despite not being
        // first-time, same as the flat-bucket case above.
        id: "call-repeat-signed",
        start_time: "2026-07-28T10:00:00-04:00",
        duration: 90,
        tags: ["Signed"],
        source_name: "PPC - Brand",
        first_call: false,
      },
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockCallsResponse(calls)));

    const [day] = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-28",
      ["PPC"],
      TAG_CATEGORIES_WITH_JUNK,
      ["GMB"], // gmbNameFilters — enables the channel split
      "PPC",
    );

    expect(day.channelBreakdown?.PPC.firstTimeCalls).toBe(0);
    expect(day.channelBreakdown?.PPC.rollupCounts).toEqual({
      real: 1,
      junk: 0,
      unclassified: 0,
    });
  });
});

describe("pullCallsForCompany — opportunities", () => {
  beforeEach(() => {
    process.env.CALLRAIL_API_KEY = "test-key";
    process.env.CALLRAIL_ACCOUNT_ID = "AC1";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.CALLRAIL_API_KEY;
    delete process.env.CALLRAIL_ACCOUNT_ID;
  });

  it("counts first-time calls tagged Opportunity per channel (any case), not repeat calls or other tags", async () => {
    const call = (id: string, tags: string[], first: boolean, source = "PPC - Landing Page"): MockCall => ({
      id,
      start_time: "2026-12-07T10:00:00-05:00",
      duration: 300,
      tags,
      source_name: source,
      first_call: first,
    });
    const calls: MockCall[] = [
      call("a", ["Opportunity", "MVA", "No Case"], true),
      call("b", ["opportunity", "MVA", "Signed"], true),
      call("c", ["Opportunity", "MVA"], false), // repeat call
      call("d", ["Wrong Number"], true),
      call("e", ["Abandoned"], true),
      call("f", ["Opportunity"], true, "GMB - Atlanta"),
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockCallsResponse(calls)));

    const [day] = await pullCallsForCompany("COMPANY1", "2026-12-07", "2026-12-07", ["PPC", "GMB"], [], ["GMB"], "PPC");

    expect(day.channelBreakdown?.PPC.firstTimeCalls).toBe(4);
    expect(day.channelBreakdown?.PPC.opportunities).toBe(2);
    expect(day.channelBreakdown?.GMB.opportunities).toBe(1);
  });
});

describe("pullCallsForCompany — signedRealCandidates (LSA true-sign-date correction)", () => {
  beforeEach(() => {
    process.env.CALLRAIL_API_KEY = "test-key";
    process.env.CALLRAIL_ACCOUNT_ID = "AC1";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.CALLRAIL_API_KEY;
    delete process.env.CALLRAIL_ACCOUNT_ID;
  });

  it("records a candidate (no channel) for a call matching a rollup=real category", async () => {
    const calls: MockCall[] = [
      {
        id: "call-both",
        start_time: "2026-07-28T09:00:00-04:00",
        duration: 30,
        tags: ["Signed"],
        source_name: "LSA - Roswell",
        first_call: true,
      },
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockCallsResponse(calls)));

    const [day] = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-28",
      ["LSA"],
      TAG_CATEGORIES,
    );

    expect(day.signedRealCandidates).toEqual([
      {
        callId: "call-both",
        date: "2026-07-28",
        channel: null,
        tagCategoryLabels: ["Signed"],
      },
    ]);
  });

  it("records no candidate when no tag category resolves the call to real, regardless of the tag's own name", async () => {
    const calls: MockCall[] = [
      {
        id: "call-tag-only",
        start_time: "2026-07-28T09:00:00-04:00",
        duration: 30,
        tags: ["Signed"],
        source_name: "LSA - Roswell",
        first_call: true,
      },
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockCallsResponse(calls)));

    const [day] = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-28",
      ["LSA"],
      [], // no tag categories configured at all
    );

    // No tag categories configured at all — nothing resolves real, so
    // there's no candidate no matter what the call's own tag says.
    expect(day.signedRealCandidates).toEqual([]);
  });

  it("resolves real via a differently-named tag category, never hardcoded to a literal 'Signed' tag", async () => {
    const calls: MockCall[] = [
      {
        id: "call-category-only",
        start_time: "2026-07-28T09:00:00-04:00",
        duration: 30,
        tags: ["Won"],
        source_name: "LSA - Roswell",
        first_call: true,
      },
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockCallsResponse(calls)));

    const [day] = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-28",
      ["LSA"],
      [{ label: "Won", callrailTagName: "Won", rollup: "real" as const }],
    );

    expect(day.signedRealCandidates).toEqual([
      {
        callId: "call-category-only",
        date: "2026-07-28",
        channel: null,
        // The real-rollup label is "Won" here, not "Signed" — confirms
        // tagCategoryLabels reflects whatever the call's tags actually
        // matched, never a hardcoded label.
        tagCategoryLabels: ["Won"],
      },
    ]);
  });

  it("records the channel a call's rollupReal contribution landed in, when channel splitting is active", async () => {
    const calls: MockCall[] = [
      {
        id: "call-ppc-real",
        start_time: "2026-07-28T09:00:00-04:00",
        duration: 30,
        tags: ["Signed"],
        source_name: "PPC - Brand",
        first_call: true,
      },
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockCallsResponse(calls)));

    const [day] = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-28",
      ["PPC"],
      TAG_CATEGORIES,
      ["GMB"], // enables channel splitting
      "PPC",
    );

    expect(day.signedRealCandidates).toEqual([
      {
        callId: "call-ppc-real",
        date: "2026-07-28",
        channel: "PPC",
        tagCategoryLabels: ["Signed"],
      },
    ]);
  });

  it("records the channel classification for a GMB-tracker call, even one that doesn't match this client's own name filters", async () => {
    const calls: MockCall[] = [
      {
        // GMB tracker — not relevant-for-report under this client's own
        // "LSA" filter, but still classified into the GMB channel bucket
        // (see the channel block's isGmbTracker-OR-isRelevantForReport
        // gate) and resolved real there.
        id: "call-gmb-real",
        start_time: "2026-07-28T09:00:00-04:00",
        duration: 30,
        tags: ["Signed"],
        source_name: "GMB - Roswell",
        first_call: true,
      },
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockCallsResponse(calls)));

    const [day] = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-28",
      ["LSA"],
      TAG_CATEGORIES,
      ["GMB"],
      "LSA",
    );

    expect(day.signedRealCandidates).toEqual([
      {
        callId: "call-gmb-real",
        date: "2026-07-28",
        channel: "GMB",
        tagCategoryLabels: ["Signed"],
      },
    ]);
  });

  it("records no candidate at all for a call that qualifies for neither metric", async () => {
    const calls: MockCall[] = [
      {
        id: "call-nothing",
        start_time: "2026-07-28T09:00:00-04:00",
        duration: 30,
        tags: ["Opportunity"],
        source_name: "LSA - Roswell",
        first_call: true,
      },
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockCallsResponse(calls)));

    const [day] = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-28",
      ["LSA"],
      TAG_CATEGORIES,
    );

    expect(day.signedRealCandidates).toEqual([]);
  });

  it("tagCategoryLabels is empty for a repeat caller even though the call still resolves real — tagCategoryBreakdown is first-time-calls-only", async () => {
    const calls: MockCall[] = [
      {
        id: "call-repeat-real",
        start_time: "2026-07-28T09:00:00-04:00",
        duration: 30,
        tags: ["Signed"],
        source_name: "LSA - Roswell",
        first_call: false,
      },
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockCallsResponse(calls)));

    const [day] = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-28",
      ["LSA"],
      TAG_CATEGORIES,
    );

    expect(day.signedRealCandidates).toEqual([
      {
        callId: "call-repeat-real",
        date: "2026-07-28",
        channel: null,
        // Real/junk counts regardless of first-time status, but
        // tagCategoryBreakdown never got incremented for this call at all
        // — nothing for a redirect to remove/add on that field.
        tagCategoryLabels: [],
      },
    ]);
  });
});

describe("createGmbAdMatcher — diagnostic delta reporting", () => {
  const callViewRows: CallViewRow[] = [
    {
      startCallDateTime: "2026-07-28 14:10:05",
      callDurationSeconds: 249,
      callerAreaCode: "678",
      campaignId: "1",
      campaignName: "Local PMax Map | Calls",
      callTrackingDisplayLocation: "AD",
      campaignAdvertisingChannelType: "PERFORMANCE_MAX",
    },
  ];

  it("reports zero deltas for an exact match", () => {
    const matcher = createGmbAdMatcher(callViewRows);
    const result = matcher.match(
      "2026-07-28",
      "2026-07-28T14:10:05-04:00",
      249,
      "+16787049350",
    );
    expect(result.matched).toBe(true);
    expect(result.bestCandidate).toMatchObject({
      timeDeltaSeconds: 0,
      durationDeltaSeconds: 0,
      withinTolerance: true,
      alreadyConsumed: false,
    });
  });

  it("still matches near the tolerance edge, reporting the real deltas", () => {
    const matcher = createGmbAdMatcher(callViewRows);
    // 5s time delta (at the limit), 3s duration delta (at the limit).
    const result = matcher.match(
      "2026-07-28",
      "2026-07-28T14:10:10-04:00",
      252,
      "+16787049350",
    );
    expect(result.matched).toBe(true);
    expect(result.bestCandidate).toMatchObject({
      timeDeltaSeconds: 5,
      durationDeltaSeconds: 3,
      withinTolerance: true,
    });
  });

  it("reports a near-miss (outside tolerance) instead of a silent non-match", () => {
    const matcher = createGmbAdMatcher(callViewRows);
    // 8s time delta — outside the 5s tolerance.
    const result = matcher.match(
      "2026-07-28",
      "2026-07-28T14:10:13-04:00",
      249,
      "+16787049350",
    );
    expect(result.matched).toBe(false);
    expect(result.bestCandidate).toMatchObject({
      timeDeltaSeconds: 8,
      durationDeltaSeconds: 0,
      withinTolerance: false,
      alreadyConsumed: false,
    });
  });

  it("reports alreadyConsumed on the closest candidate when it was claimed by an earlier call", () => {
    const matcher = createGmbAdMatcher(callViewRows);
    const first = matcher.match(
      "2026-07-28",
      "2026-07-28T14:10:05-04:00",
      249,
      "+16787049350",
    );
    expect(first.matched).toBe(true);

    // Same area code, same date, close in time — but the only call_view
    // row for this area code is already consumed.
    const second = matcher.match(
      "2026-07-28",
      "2026-07-28T14:10:07-04:00",
      250,
      "+16787049350",
    );
    expect(second.matched).toBe(false);
    expect(second.bestCandidate).toMatchObject({
      alreadyConsumed: true,
      withinTolerance: true, // would have matched, if not for consumption
    });
  });

  it("unconsumedRows() reports only rows never claimed by any match, reflecting final state after all calls are processed", () => {
    const matcher = createGmbAdMatcher(callViewRows);
    expect(matcher.unconsumedRows()).toEqual(callViewRows); // nothing matched yet

    matcher.match("2026-07-28", "2026-07-28T14:10:05-04:00", 249, "+16787049350");
    expect(matcher.unconsumedRows()).toEqual([]); // the only row got consumed
  });
});

describe("createGmbAdMatcher — blank call_view area code fallback", () => {
  const blankAreaCodeRow: CallViewRow[] = [
    {
      startCallDateTime: "2026-07-28 14:10:05",
      callDurationSeconds: 249,
      callerAreaCode: "", // Google's UI shows "--" for these
      campaignId: "1",
      campaignName: "Local PMax Map | Calls",
      callTrackingDisplayLocation: "LANDING_PAGE",
      campaignAdvertisingChannelType: "PERFORMANCE_MAX",
    },
  ];

  it("matches within the tighter 2s time / 3s duration tolerance when call_view's area code is blank", () => {
    const matcher = createGmbAdMatcher(blankAreaCodeRow);
    const result = matcher.match(
      "2026-07-28",
      "2026-07-28T14:10:07-04:00", // 2s delta
      250, // 1s duration delta
      "+16787049350", // CallRail's own area code (678) — never checked against blank row
    );
    expect(result.matched).toBe(true);
    expect(result.bestCandidate).toMatchObject({
      timeDeltaSeconds: 2,
      durationDeltaSeconds: 1,
      withinTolerance: true,
      callViewAreaCodeAvailable: false,
    });
  });

  it("matches a blank-area-code row at 1-2s time delta / 2-3s duration delta (the confirmed real-world near-miss pattern from short/abandoned calls)", () => {
    const matcher = createGmbAdMatcher(blankAreaCodeRow);
    const result = matcher.match(
      "2026-07-28",
      "2026-07-28T14:10:06-04:00", // 1s time delta
      252, // 3s duration delta — was rejected under the old 1s duration tolerance
      "+16787049350",
    );
    expect(result.matched).toBe(true);
    expect(result.bestCandidate).toMatchObject({
      timeDeltaSeconds: 1,
      durationDeltaSeconds: 3,
      withinTolerance: true,
      callViewAreaCodeAvailable: false,
    });
  });

  it("does NOT match a blank-area-code row outside the tighter tolerance, even though it's within the normal 5s/3s window", () => {
    const matcher = createGmbAdMatcher(blankAreaCodeRow);
    const result = matcher.match(
      "2026-07-28",
      "2026-07-28T14:10:08-04:00", // 3s delta — inside 5s, outside the 2s no-area-code tolerance
      249,
      "+16787049350",
    );
    expect(result.matched).toBe(false);
    expect(result.bestCandidate).toMatchObject({
      timeDeltaSeconds: 3,
      withinTolerance: false,
      callViewAreaCodeAvailable: false,
    });
  });

  it("still excludes a call_view row with a real but DIFFERENT area code, regardless of proximity", () => {
    const matcher = createGmbAdMatcher([
      {
        startCallDateTime: "2026-07-28 14:10:05",
        callDurationSeconds: 249,
        callerAreaCode: "404", // real area code, but disagrees with the caller's 678
        campaignId: "1",
        campaignName: "Local PMax Map | Calls",
        callTrackingDisplayLocation: "AD",
        campaignAdvertisingChannelType: "PERFORMANCE_MAX",
      },
    ]);
    const result = matcher.match(
      "2026-07-28",
      "2026-07-28T14:10:05-04:00", // exact time/duration match otherwise
      249,
      "+16787049350", // area code 678
    );
    expect(result.matched).toBe(false);
    expect(result.bestCandidate).toBeUndefined();
  });
});

describe("pullCallsForCompany — PMax call_view reconciliation", () => {
  beforeEach(() => {
    process.env.CALLRAIL_API_KEY = "test-key";
    process.env.CALLRAIL_ACCOUNT_ID = "AC1";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.CALLRAIL_API_KEY;
    delete process.env.CALLRAIL_ACCOUNT_ID;
  });

  it("reports per-day callViewRows total/matched/unmatched on the PMax bucket, including a day with zero CallRail calls at all", async () => {
    const calls: MockCall[] = [
      {
        // Matches callViewRows[0] exactly — the only call in this fixture.
        id: "call-a",
        start_time: "2026-07-28T14:10:05-04:00",
        duration: 249,
        tags: [],
        source_name: "GMB - Raleigh",
        first_call: true,
        customer_phone_number: "+16787049350",
      },
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockCallsResponse(calls)));

    const callViewRows: CallViewRow[] = [
      {
        startCallDateTime: "2026-07-28 14:10:05",
        callDurationSeconds: 249,
        callerAreaCode: "678",
        campaignId: "1",
        campaignName: "Local PMax Map | Calls",
        callTrackingDisplayLocation: "AD",
        campaignAdvertisingChannelType: "PERFORMANCE_MAX",
      },
      {
        // Same day, no CallRail call anywhere near it — stays unmatched.
        startCallDateTime: "2026-07-28 09:00:00",
        callDurationSeconds: 30,
        callerAreaCode: "404",
        campaignId: "2",
        campaignName: "Other Campaign",
        callTrackingDisplayLocation: "AD",
        campaignAdvertisingChannelType: "PERFORMANCE_MAX",
      },
      {
        // A day with a call_view row but ZERO CallRail calls at all —
        // must still surface as an unmatched row, not silently vanish.
        startCallDateTime: "2026-07-29 10:00:00",
        callDurationSeconds: 60,
        callerAreaCode: "555",
        campaignId: "3",
        campaignName: "Other Campaign",
        callTrackingDisplayLocation: "LANDING_PAGE",
        campaignAdvertisingChannelType: "PERFORMANCE_MAX",
      },
    ];

    const days = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-29",
      ["PPC"],
      TAG_CATEGORIES,
      ["GMB"],
      "PPC",
      callViewRows,
    );
    const byDate = new Map(days.map((d) => [d.date, d]));

    const day28 = byDate.get("2026-07-28");
    expect(day28?.channelBreakdown?.PMax.totalCalls).toBe(1); // call-a reclassified
    expect(day28?.channelBreakdown?.PMax.callViewRowsTotal).toBe(2);
    expect(day28?.channelBreakdown?.PMax.callViewRowsMatched).toBe(1);
    expect(day28?.channelBreakdown?.PMax.callViewRowsUnmatched).toBe(1);

    // A bucket exists for 07-29 even though CallRail returned no calls
    // that day at all — created purely to carry the unmatched call_view row.
    const day29 = byDate.get("2026-07-29");
    expect(day29?.totalCalls).toBe(0);
    expect(day29?.channelBreakdown?.PMax.totalCalls).toBe(0);
    expect(day29?.channelBreakdown?.PMax.callViewRowsTotal).toBe(1);
    expect(day29?.channelBreakdown?.PMax.callViewRowsMatched).toBe(0);
    expect(day29?.channelBreakdown?.PMax.callViewRowsUnmatched).toBe(1);
  });

  it("excludes call_view rows outside the requested [fromDate, toDate] window from the reconciliation counts", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockCallsResponse([])));

    const callViewRows: CallViewRow[] = [
      {
        // Outside the requested window — pullCallViewRows pulls the most
        // recent rows unbounded by date, so this must not leak in.
        startCallDateTime: "2026-06-01 10:00:00",
        callDurationSeconds: 60,
        callerAreaCode: "555",
        campaignId: "1",
        campaignName: "Old Campaign",
        callTrackingDisplayLocation: "LANDING_PAGE",
        campaignAdvertisingChannelType: "PERFORMANCE_MAX",
      },
    ];

    const days = await pullCallsForCompany(
      "COMPANY1",
      "2026-07-28",
      "2026-07-29",
      ["PPC"],
      TAG_CATEGORIES,
      ["GMB"],
      "PPC",
      callViewRows,
    );

    expect(days).toEqual([]);
  });
});

type MockConversation = {
  id: string;
  tracker_name?: string | null;
};

function mockListResponse(conversations: MockConversation[]) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ conversations, total_pages: 1 }),
    text: async () => "",
  };
}

function mockDetailResponse(
  messages: Array<{ created_at: string; sms_thread?: { tags?: string[] } }>,
) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ messages }),
    text: async () => "",
  };
}

const failingDetailResponse = {
  ok: false,
  status: 500,
  json: async () => ({}),
  text: async () => "server error",
};

// Routes to the list response for /text-messages.json and a per-
// conversation-id detail response for /text-messages/{id}.json — every
// tracker-relevant conversation gets its own detail fetch now (no more
// "only if the list preview looks Real" shortcut, since tags aren't
// conversation-constant — see pullTextMessagesForCompany's comment).
function mockTextMessageFetch(
  listResponse: ReturnType<typeof mockListResponse>,
  detailResponses: Record<
    string,
    ReturnType<typeof mockDetailResponse> | typeof failingDetailResponse
  > = {},
) {
  return vi.fn(async (url: string) => {
    if (url.includes("/text-messages.json")) return listResponse;
    for (const [id, response] of Object.entries(detailResponses)) {
      if (url.includes(`/text-messages/${id}.json`)) return response;
    }
    throw new Error(`Unmocked fetch: ${url}`);
  });
}

const TAG_CATEGORIES_MESSAGES = [
  { label: "Signed", callrailTagName: "Signed", rollup: "real" as const },
  { label: "Spam", callrailTagName: "Spam", rollup: "junk" as const },
];

describe("pullTextMessagesForCompany — Signed message conversations", () => {
  beforeEach(() => {
    process.env.CALLRAIL_API_KEY = "test-key";
    process.env.CALLRAIL_ACCOUNT_ID = "AC1";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.CALLRAIL_API_KEY;
    delete process.env.CALLRAIL_ACCOUNT_ID;
  });

  it("counts a conversation as real when an OLDER message resolves real even though the NEWEST message doesn't — Weinstein's exact real-world shape (older 'Signed' thread, newer 'Duplicate' thread with no Signed tag)", async () => {
    const listResponse = mockListResponse([
      { id: "convo-1", tracker_name: "LSA 9593 Roswell" },
    ]);
    const fetchMock = mockTextMessageFetch(listResponse, {
      "convo-1": mockDetailResponse([
        {
          created_at: "2026-07-24T20:31:00.000-04:00",
          sms_thread: { tags: ["Opportunity", "MVA", "Lenny", "Signed", "SC"] },
        },
        {
          created_at: "2026-07-24T21:07:00.000-04:00",
          sms_thread: { tags: ["Duplicate"] },
        },
      ]),
    });
    vi.stubGlobal("fetch", fetchMock);

    const { dailyRollups, conversationRollups } = await pullTextMessagesForCompany(
      "COMPANY1",
      "2026-07-24",
      "2026-07-24",
      ["LSA"],
      TAG_CATEGORIES_MESSAGES,
    );

    expect(dailyRollups).toEqual([{ date: "2026-07-24", real: 1, labels: ["Signed"] }]);
    expect(conversationRollups).toEqual([
      { conversationId: "convo-1", rollup: "real" },
    ]);
  });

  it("counts a conversation as real when the NEWEST message resolves real and an older one doesn't — order-independent", async () => {
    const listResponse = mockListResponse([
      { id: "convo-1", tracker_name: "LSA 9593 Roswell" },
    ]);
    const fetchMock = mockTextMessageFetch(listResponse, {
      "convo-1": mockDetailResponse([
        { created_at: "2026-07-20T09:00:00.000-04:00", sms_thread: { tags: ["Opportunity"] } },
        { created_at: "2026-07-24T20:31:00.000-04:00", sms_thread: { tags: ["Signed"] } },
      ]),
    });
    vi.stubGlobal("fetch", fetchMock);

    const { dailyRollups } = await pullTextMessagesForCompany(
      "COMPANY1",
      "2026-07-20",
      "2026-07-24",
      ["LSA"],
      TAG_CATEGORIES_MESSAGES,
    );

    expect(dailyRollups).toEqual([{ date: "2026-07-24", real: 1, labels: ["Signed"] }]);
  });

  it("a Junk-tagged later message does NOT retroactively suppress an earlier genuinely Real message — Junk > Real priority applies within a message's own tags only, never across messages", async () => {
    const listResponse = mockListResponse([
      { id: "convo-1", tracker_name: "LSA 9593 Roswell" },
    ]);
    const fetchMock = mockTextMessageFetch(listResponse, {
      "convo-1": mockDetailResponse([
        { created_at: "2026-07-24T20:31:00.000-04:00", sms_thread: { tags: ["Signed"] } },
        { created_at: "2026-07-24T21:07:00.000-04:00", sms_thread: { tags: ["Spam"] } },
      ]),
    });
    vi.stubGlobal("fetch", fetchMock);

    const { dailyRollups } = await pullTextMessagesForCompany(
      "COMPANY1",
      "2026-07-24",
      "2026-07-24",
      ["LSA"],
      TAG_CATEGORIES_MESSAGES,
    );

    expect(dailyRollups).toEqual([{ date: "2026-07-24", real: 1, labels: ["Signed"] }]);
  });

  it("a single message tagged both Signed and Spam still resolves Junk for THAT message (intra-message priority unchanged) — not counted when no other message is real", async () => {
    const listResponse = mockListResponse([
      { id: "convo-1", tracker_name: "LSA 9593 Roswell" },
    ]);
    const fetchMock = mockTextMessageFetch(listResponse, {
      "convo-1": mockDetailResponse([
        {
          created_at: "2026-07-24T20:31:00.000-04:00",
          sms_thread: { tags: ["Signed", "Spam"] },
        },
      ]),
    });
    vi.stubGlobal("fetch", fetchMock);

    const { dailyRollups, conversationRollups } = await pullTextMessagesForCompany(
      "COMPANY1",
      "2026-07-24",
      "2026-07-24",
      ["LSA"],
      TAG_CATEGORIES_MESSAGES,
    );

    expect(dailyRollups).toEqual([]);
    expect(conversationRollups).toEqual([
      { conversationId: "convo-1", rollup: "junk" },
    ]);
  });

  it("excludes a conversation where no message ever resolves real", async () => {
    const listResponse = mockListResponse([
      { id: "convo-1", tracker_name: "LSA 9593 Roswell" },
    ]);
    const fetchMock = mockTextMessageFetch(listResponse, {
      "convo-1": mockDetailResponse([
        { created_at: "2026-07-24T20:31:00.000-04:00", sms_thread: { tags: ["Opportunity"] } },
        { created_at: "2026-07-24T21:07:00.000-04:00", sms_thread: { tags: ["Duplicate"] } },
      ]),
    });
    vi.stubGlobal("fetch", fetchMock);

    const { dailyRollups, conversationRollups } = await pullTextMessagesForCompany(
      "COMPANY1",
      "2026-07-24",
      "2026-07-24",
      ["LSA"],
      TAG_CATEGORIES_MESSAGES,
    );

    expect(dailyRollups).toEqual([]);
    expect(conversationRollups).toEqual([
      { conversationId: "convo-1", rollup: "unclassified" },
    ]);
  });

  it("skips a conversation whose tracker doesn't match nameFilters — no detail call made at all", async () => {
    const listResponse = mockListResponse([
      { id: "convo-1", tracker_name: "PPC - Brand" },
    ]);
    const fetchMock = mockTextMessageFetch(listResponse);
    vi.stubGlobal("fetch", fetchMock);

    const { dailyRollups, conversationRollups } = await pullTextMessagesForCompany(
      "COMPANY1",
      "2026-07-01",
      "2026-07-31",
      ["LSA"],
      TAG_CATEGORIES_MESSAGES,
    );

    expect(dailyRollups).toEqual([]);
    expect(conversationRollups).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1); // list only
  });

  it("logs a warning and skips (without crashing) when a tracker-relevant conversation's detail fetch fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const listResponse = mockListResponse([
      { id: "convo-1", tracker_name: "LSA 9593 Roswell" },
    ]);
    const fetchMock = mockTextMessageFetch(listResponse, {
      "convo-1": failingDetailResponse,
    });
    vi.stubGlobal("fetch", fetchMock);

    const { dailyRollups, conversationRollups } = await pullTextMessagesForCompany(
      "COMPANY1",
      "2026-07-01",
      "2026-07-31",
      ["LSA"],
      TAG_CATEGORIES_MESSAGES,
    );

    expect(dailyRollups).toEqual([]);
    expect(conversationRollups).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("detail fetch failed for conversation convo-1"),
    );
    warnSpy.mockRestore();
  });

  it("sums multiple Real conversations landing on the same date", async () => {
    const listResponse = mockListResponse([
      { id: "convo-1", tracker_name: "LSA 9593 Roswell" },
      { id: "convo-2", tracker_name: "LSA 9593 Roswell" },
    ]);
    const fetchMock = mockTextMessageFetch(listResponse, {
      "convo-1": mockDetailResponse([
        { created_at: "2026-07-15T09:00:00.000-04:00", sms_thread: { tags: ["Signed"] } },
      ]),
      "convo-2": mockDetailResponse([
        { created_at: "2026-07-15T11:00:00.000-04:00", sms_thread: { tags: ["Signed"] } },
      ]),
    });
    vi.stubGlobal("fetch", fetchMock);

    const { dailyRollups, conversationRollups } = await pullTextMessagesForCompany(
      "COMPANY1",
      "2026-07-01",
      "2026-07-31",
      ["LSA"],
      TAG_CATEGORIES_MESSAGES,
    );

    expect(dailyRollups).toEqual([{ date: "2026-07-15", real: 2, labels: ["Signed", "Signed"] }]);
    expect(conversationRollups).toEqual([
      { conversationId: "convo-1", rollup: "real" },
      { conversationId: "convo-2", rollup: "real" },
    ]);
  });
});

// Tracker names below are real ones seen in the live pmax-match-audit run
// (Sep 1 – Oct 4, 2026); callers always pass both sides lowercased.
describe("matchesAnyFilter (whole-word)", () => {
  const ppcFilters = ["ppc", "ads", "gmb"];
  const m = (name: string, filters: string[]) =>
    matchesAnyFilter(name.toLowerCase(), filters);

  it("no longer matches 'ads' inside 'leads'", () => {
    expect(m("Findlaw Leads", ppcFilters)).toBe(false);
    expect(m("Chat Leads", ppcFilters)).toBe(false);
    expect(m("Chat Lead Number", ppcFilters)).toBe(false);
  });

  it("still matches 'ads' as a whole word — dropping Yelp/FB needs 'ads' removed from config", () => {
    expect(m("Yelp - Paid Ads", ppcFilters)).toBe(true);
    expect(m(" FB Ads - Car Accident", ppcFilters)).toBe(true);
    expect(m("FB Ads-Car Accident", ppcFilters)).toBe(true);
    expect(m("Yelp - Paid Ads", ["ppc", "gmb"])).toBe(false);
    expect(m("FB Ads-Car Accident", ["ppc", "gmb"])).toBe(false);
  });

  it("keeps every real PPC tracker name in scope", () => {
    for (const name of [
      "PPC - Facebook Car Accident",
      "PPC - Lawrenceville Pool",
      "PPC -  Atlanta Extension",
      "PPC Text Line - GA",
      "PPC - Landing Page SC",
      "PPC ",
      "PPC - LP English",
    ]) {
      expect(m(name, ["ppc", "gmb"])).toBe(true);
    }
  });

  it("matches GMB/GBP trackers once the word is in the GMB filters", () => {
    expect(m("GBP - Augusta", ["gmb"])).toBe(false);
    expect(m("GBP - Augusta", ["gmb", "gbp"])).toBe(true);
    expect(m("GBP - Alpharetta", ["gmb", "gbp"])).toBe(true);
    expect(m("SC - GMB - Greenville", ["gmb"])).toBe(true);
    expect(m("GMB", ["gmb"])).toBe(true);
  });

  it("handles multi-word and punctuated filters, and treats regex characters literally", () => {
    expect(m("Columbus - Google Map", ["google map"])).toBe(true);
    expect(m("PPC - Landing Page", ["ppc -"])).toBe(true);
    expect(m("LSA 4780 Peachtree  ", ["lsa"])).toBe(true);
    expect(m("PPC (Brand)", ["ppc (brand)"])).toBe(true);
    expect(m("PPCX", ["ppc"])).toBe(false);
    expect(m("anything", ["."])).toBe(false);
    expect(m("anything", [""])).toBe(false);
  });
});

describe("isNonGoogleTracker", () => {
  const types = new Map([
    ["TRK_yelp", "yelp_paid"],
    ["TRK_fb", "facebook_paid"],
    ["TRK_fball", "facebook_all"],
    ["TRK_ads", "google_ad_extension"],
    ["TRK_gmb", "google_my_business"],
  ]);

  it("excludes Facebook and Yelp configured numbers whatever they are named", () => {
    expect(isNonGoogleTracker("TRK_yelp", types)).toBe(true);
    expect(isNonGoogleTracker("TRK_fb", types)).toBe(true);
    expect(isNonGoogleTracker("TRK_fball", types)).toBe(true);
  });

  it("keeps Google-configured numbers", () => {
    expect(isNonGoogleTracker("TRK_ads", types)).toBe(false);
    expect(isNonGoogleTracker("TRK_gmb", types)).toBe(false);
  });

  it("falls back to including the call when config is missing or unknown", () => {
    expect(isNonGoogleTracker("TRK_unknown", types)).toBe(false);
    expect(isNonGoogleTracker(null, types)).toBe(false);
    expect(isNonGoogleTracker("TRK_yelp", new Map())).toBe(false);
    expect(isNonGoogleTracker("TRK_yelp", undefined)).toBe(false);
  });
});
