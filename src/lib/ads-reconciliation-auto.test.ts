import { describe, expect, it } from "vitest";
import { bucketFor, compareAccount, googleBuckets, worstStatus } from "./ads-reconciliation-auto";
import type { AuditActionInput } from "./ads-conversion-audit";

const action = (name: string, type: string, category: string, conversions: number): AuditActionInput => ({
  id: name,
  name,
  listed: true,
  status: "ENABLED",
  type,
  category,
  origin: "",
  primaryForGoal: true,
  includeInConversionsMetric: true,
  conversions,
  allConversions: conversions,
  priorConversions: 0,
  byChannel: {},
});

describe("bucketFor", () => {
  it("sorts actions by what they count", () => {
    expect(bucketFor({ type: "AD_CALL", category: "PHONE_CALL_LEAD" })).toBe("calls");
    expect(bucketFor({ type: "WEBSITE_CALL", category: "PHONE_CALL_LEAD" })).toBe("calls");
    expect(bucketFor({ type: "UPLOAD_CALLS", category: "DEFAULT" })).toBe("calls");
    expect(bucketFor({ type: "CLICK_TO_CALL", category: "PHONE_CALL_LEAD" })).toBe("taps");
    expect(bucketFor({ type: "WEBPAGE", category: "CONTACT" })).toBe("taps");
    expect(bucketFor({ type: "WEBPAGE", category: "SUBMIT_LEAD_FORM" })).toBe("forms");
    expect(bucketFor({ type: "LEAD_FORM_SUBMIT", category: "DEFAULT" })).toBe("other"); // Google-hosted, never in CallRail
    expect(bucketFor({ type: "UPLOAD_CLICKS", category: "CONVERTED_LEAD" })).toBe("signed");
    expect(bucketFor({ type: "UPLOAD_CLICKS", category: "QUALIFIED_LEAD" })).toBe("qualified");
    expect(bucketFor({ type: "WEBPAGE", category: "PAGE_VIEW" })).toBe("other");
  });

  // The actual actions in Weinstein / McDougall / Atlanta, Nov 2026.
  it("sorts the real accounts' actions right", () => {
    const up = (name: string, category: string) => bucketFor({ type: "UPLOAD_CLICKS", category, name });
    expect(up("First Time Phone Call", "CONTACT")).toBe("calls"); // CallRail import, not a tap
    expect(up("Repeat Phone Call", "DEFAULT")).toBe("other"); // not a first-time call
    expect(up("CallRail – Qualified", "QUALIFIED_LEAD")).toBe("qualified"); // qualified isn't signed
    expect(up("CallRail - Signed", "CONVERTED_LEAD")).toBe("signed");
    expect(up("Form Capture", "DEFAULT")).toBe("forms");
    expect(bucketFor({ type: "AD_CALL", category: "PHONE_CALL_LEAD", name: "Calls from ads" })).toBe("calls");
    expect(bucketFor({ type: "WEBPAGE", category: "CONTACT", name: "Website Click to Call" })).toBe("taps");
    expect(bucketFor({ type: "CLICK_TO_CALL", category: "CONTACT", name: "Clicks to call" })).toBe("taps");
    expect(bucketFor({ type: "WEBPAGE", category: "SUBMIT_LEAD_FORM", name: "Form submission" })).toBe("forms");
    expect(
      bucketFor({ type: "GOOGLE_HOSTED", category: "SUBMIT_LEAD_FORM", name: "Lead form - Submit", origin: "GOOGLE_HOSTED" }),
    ).toBe("other");
    expect(bucketFor({ type: "WEBPAGE", category: "DEFAULT", name: "Phone number click" })).toBe("taps");
  });
});

const cr = (calls: number, junk: number, signed = 0, forms = 0) => ({ calls, junk, hasJunkTags: true, signed, forms });

describe("secondary actions", () => {
  it("tells 'not reaching Google' apart from 'reaching Google but not counted'", () => {
    const sec = { ...action("CallRail Calls", "UPLOAD_CLICKS", "DEFAULT", 0), allConversions: 9 };
    const g = googleBuckets([action("Calls from ads", "AD_CALL", "PHONE_CALL_LEAD", 1), sec]);
    expect(g.calls).toMatchObject({ count: 1, recorded: 9 });
    const [calls] = compareAccount(g, cr(12, 2));
    expect(calls.status).toBe("missing");
    expect(calls.text).toContain("Another 9 reached Google on a secondary action");
  });
});

describe("compareAccount", () => {
  const g = (calls: number, forms = 0, signed = 0, taps = 0) =>
    googleBuckets([
      action("Calls from ads", "AD_CALL", "PHONE_CALL_LEAD", calls),
      action("Form", "WEBPAGE", "SUBMIT_LEAD_FORM", forms),
      action("Signed import", "UPLOAD_CLICKS", "CONVERTED_LEAD", signed),
      action("Website Click to Call", "WEBPAGE", "CONTACT", taps),
    ]);
  const status = (rows: ReturnType<typeof compareAccount>, m: string) => rows.find((r) => r.metric === m)?.status;

  // Live McDougall, Nov 2026: 54 first-time PPC calls, ~47 junk (wrong numbers,
  // hang-ups…), Google counted 8 calls and 203 taps.
  it("McDougall: junk out, calls are in line — the real issue is taps", () => {
    const rows = compareAccount(g(8, 0, 0, 203), cr(54, 47));
    expect(rows[0]).toMatchObject({ metric: "calls", status: "ok", google: 8, callrail: 7 });
    expect(rows[0].text).toContain("54 first-time calls, 47 tagged junk → 7 real");
    expect(status(rows, "taps")).toBe("taps");
    expect(worstStatus(rows)).toBe("taps");
  });

  it("flags real calls not reaching Google", () => {
    const rows = compareAccount(g(1), cr(30, 10));
    expect(rows[0]).toMatchObject({ status: "missing", callrail: 20 });
  });

  it("can't judge calls without junk tags", () => {
    const rows = compareAccount(g(1), { ...cr(30, 0), hasJunkTags: false });
    expect(rows[0]).toMatchObject({ status: "no_tags", callrail: null });
  });

  it("taps never count as calls", () => {
    expect(g(0, 0, 0, 9).calls.count).toBe(0);
    expect(g(0, 0, 0, 9).taps.count).toBe(9);
  });

  it("signed not in Google outranks everything", () => {
    const rows = compareAccount(g(20, 0, 0, 50), cr(12, 2, 2));
    expect(status(rows, "calls")).toBe("over");
    expect(status(rows, "signed")).toBe("not_imported");
    expect(worstStatus(rows)).toBe("not_imported");
  });

  it("only flags forms when Google counts more than CallRail saw", () => {
    expect(status(compareAccount(g(8, 2, 1), cr(12, 2, 1, 12)), "forms")).toBe("info");
    expect(status(compareAccount(g(8, 9), cr(12, 2, 0, 2)), "forms")).toBe("over");
  });

  it("no CallRail linked", () => {
    const rows = compareAccount(g(3), { calls: null, junk: null, hasJunkTags: false, signed: null, forms: null });
    expect(rows.map((x) => x.status)).toEqual(["no_data", "no_data", "no_data"]);
  });
});

describe("bucketFor — checked against stored actions (Dec 2026)", () => {
  it("a call from an ad is a call even when filed under Contact", () => {
    expect(bucketFor({ type: "AD_CALL", category: "CONTACT", name: "Calls from ads (1)", origin: "CALL_FROM_ADS" })).toBe("calls");
  });
  it("a click_to_call event is a tap even when filed as a phone call lead", () => {
    expect(bucketFor({ type: "GOOGLE_ANALYTICS_4_CUSTOM", category: "PHONE_CALL_LEAD", name: "example.com (web) click_to_call", origin: "WEBSITE" })).toBe("taps");
    expect(bucketFor({ type: "", category: "PHONE_CALL_LEAD", name: "Business profile - Tracked call" })).toBe("calls");
  });
});
