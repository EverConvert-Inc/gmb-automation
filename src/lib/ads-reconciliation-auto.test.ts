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

describe("secondary actions", () => {
  it("tells 'not reaching Google' apart from 'reaching Google but not counted'", () => {
    const sec = { ...action("CallRail Calls", "UPLOAD_CLICKS", "DEFAULT", 0), allConversions: 9 };
    const g = googleBuckets([action("Calls from ads", "AD_CALL", "PHONE_CALL_LEAD", 1), sec]);
    expect(g.calls).toMatchObject({ count: 1, recorded: 9 });
    const [calls] = compareAccount(g, { calls: 10, signed: 0, forms: 0 });
    expect(calls.status).toBe("missing");
    expect(calls.text).toContain("Another 9 reached Google on a secondary action");
  });
});

describe("compareAccount", () => {
  const g = (calls: number, forms = 0, signed = 0) =>
    googleBuckets([
      action("Calls from ads", "AD_CALL", "PHONE_CALL_LEAD", calls),
      action("Form", "WEBPAGE", "SUBMIT_LEAD_FORM", forms),
      action("Signed import", "UPLOAD_CLICKS", "CONVERTED_LEAD", signed),
      action("Tap", "CLICK_TO_CALL", "PHONE_CALL_LEAD", 9),
    ]);

  it("McDougall: 0.5 of 10 calls is missing", () => {
    const [calls] = compareAccount(g(0.5), { calls: 10, signed: 0, forms: 3 });
    expect(calls).toMatchObject({ status: "missing", google: 0.5, callrail: 10 });
    expect(calls.text).toBe("Google counted 0.5 of 10 calls (95% missing) — calls aren't reaching Google.");
  });

  it("taps never count as calls", () => {
    expect(g(0).calls.count).toBe(0);
    expect(g(0).taps.count).toBe(9);
  });

  it("flags double counting, and signed cases that aren't imported", () => {
    const r = compareAccount(g(20, 0, 0), { calls: 10, signed: 2, forms: 0 });
    expect(r.map((x) => x.status)).toEqual(["over", "not_imported", "info"]);
    expect(worstStatus(r)).toBe("over");
  });

  it("calls a slightly lower Google count in line, and only flags forms when Google counts more", () => {
    const r = compareAccount(g(8, 2, 1), { calls: 10, signed: 1, forms: 12 });
    expect(r.map((x) => x.status)).toEqual(["ok", "ok", "info"]);
    expect(compareAccount(g(8, 9), { calls: 10, signed: 0, forms: 2 })[2].status).toBe("over");
  });

  it("no CallRail linked", () => {
    expect(compareAccount(g(3), { calls: null, signed: null, forms: null }).map((x) => x.status)).toEqual([
      "no_data",
      "no_data",
      "no_data",
    ]);
  });
});
