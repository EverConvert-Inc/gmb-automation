import { describe, expect, it } from "vitest";
import {
  assertNegativesOnly,
  buildNegativeOps,
  buildRemoveOps,
  cleanNegativeText,
  negativeResourceKind,
  planNegatives,
  type KnownPlaces,
  type NegativeRequestItem,
} from "./ads-negative-ops";
import type { Negative } from "./ads-negative-match";

const known: KnownPlaces = {
  campaigns: new Map([["11", { name: "Atlanta" }], ["12", { name: "Athens" }]]),
  adGroups: new Map([["21", { name: "Car accident", campaignId: "11" }]]),
  lists: new Map([["31", { name: "Competitors" }]]),
};
const item = (over: Partial<NegativeRequestItem> = {}): NegativeRequestItem => ({ text: "geico claims", matchType: "EXACT", campaignIds: ["11"], adGroupIds: ["21"], ...over });

describe("cleanNegativeText", () => {
  it("normalises and rejects what Google would", () => {
    expect(cleanNegativeText("  Geico   Claims ")).toEqual({ text: "geico claims" });
    expect(cleanNegativeText("[geico claims]")).toEqual({ text: "geico claims" });
    expect(cleanNegativeText("   ")).toHaveProperty("error");
    expect(cleanNegativeText("what is a lawyer?")).toHaveProperty("error");
    expect(cleanNegativeText("a b c d e f g h i j k")).toHaveProperty("error");
    expect(cleanNegativeText("x".repeat(81))).toHaveProperty("error");
  });
});

describe("planNegatives", () => {
  it("campaign destination: one negative per campaign the term ran in", () => {
    const { planned, skipped } = planNegatives([item({ campaignIds: ["11", "12", "11"] })], { kind: "campaign" }, known, []);
    expect(planned.map((p) => p.where)).toEqual(["campaign Atlanta", "campaign Athens"]);
    expect(skipped).toEqual([]);
  });
  it("ad group and list destinations", () => {
    expect(planNegatives([item()], { kind: "ad_group" }, known, []).planned[0].target).toEqual({ kind: "ad_group", adGroupId: "21", campaignId: "11" });
    expect(planNegatives([item()], { kind: "list", sharedSetId: "31" }, known, []).planned[0].where).toBe("list Competitors");
  });
  it("skips a negative that already exists in the same place, same match type", () => {
    const existing: Negative[] = [{ level: "campaign", campaignId: "11", adGroupId: "", sharedSetId: "", text: "Geico Claims", matchType: "EXACT" }];
    const r = planNegatives([item({ campaignIds: ["11", "12"] })], { kind: "campaign" }, known, existing);
    expect(r.planned.map((p) => p.where)).toEqual(["campaign Athens"]);
    expect(r.skipped[0].reason).toBe("Already a negative there.");
    // A different match type, or a different place, is not a duplicate.
    expect(planNegatives([item({ matchType: "PHRASE" })], { kind: "campaign" }, known, existing).planned).toHaveLength(1);
    expect(planNegatives([item()], { kind: "list", sharedSetId: "31" }, known, existing).planned).toHaveLength(1);
  });
  it("never plans the same negative twice in one batch", () => {
    expect(planNegatives([item(), item({ text: "GEICO claims" })], { kind: "campaign" }, known, []).planned).toHaveLength(1);
  });
  it("skips, with a reason, what it can't place", () => {
    expect(planNegatives([item({ campaignIds: ["99"] })], { kind: "campaign" }, known, []).skipped[0].reason).toMatch(/removed/);
    expect(planNegatives([item({ adGroupIds: [] })], { kind: "ad_group" }, known, []).skipped[0].reason).toMatch(/No ad group/);
    expect(planNegatives([item()], { kind: "list", sharedSetId: "404" }, known, []).skipped[0].reason).toMatch(/isn't in this account/);
    expect(planNegatives([item({ text: "bad?" })], { kind: "campaign" }, known, []).planned).toEqual([]);
  });
});

describe("buildNegativeOps", () => {
  const planned = [
    ...planNegatives([item()], { kind: "campaign" }, known, []).planned,
    ...planNegatives([item({ matchType: "PHRASE" })], { kind: "ad_group" }, known, []).planned,
    ...planNegatives([item({ matchType: "BROAD" })], { kind: "list", sharedSetId: "31" }, known, []).planned,
  ];
  it("builds create-only negative keyword operations", () => {
    expect(buildNegativeOps("801-082-2450", planned)).toEqual([
      { campaignCriterionOperation: { create: { campaign: "customers/8010822450/campaigns/11", negative: true, keyword: { text: "geico claims", matchType: "EXACT" } } } },
      { adGroupCriterionOperation: { create: { adGroup: "customers/8010822450/adGroups/21", negative: true, keyword: { text: "geico claims", matchType: "PHRASE" } } } },
      { sharedCriterionOperation: { create: { sharedSet: "customers/8010822450/sharedSets/31", keyword: { text: "geico claims", matchType: "BROAD" } } } },
    ]);
  });
  it("refuses anything that is not a negative keyword", () => {
    const kw = { text: "x", matchType: "EXACT" };
    expect(() => assertNegativesOnly([{ campaignCriterionOperation: { create: { campaign: "c", keyword: kw } } }])).toThrow(/not a negative/);
    expect(() => assertNegativesOnly([{ adGroupCriterionOperation: { create: { adGroup: "g", negative: false, keyword: kw } } }])).toThrow(/not a negative/);
    expect(() => assertNegativesOnly([{ campaignOperation: { create: { name: "x", keyword: kw } } }])).toThrow(/not a negative keyword/);
    expect(() => assertNegativesOnly([{ campaignCriterionOperation: { create: { campaign: "c", negative: true, location: {} } } }])).toThrow(/not a keyword/);
  });
});

describe("undo — buildRemoveOps", () => {
  const a = "customers/8010822450/campaignCriteria/11~900";
  const b = "customers/8010822450/adGroupCriteria/21~901";
  const c = "customers/8010822450/sharedCriteria/31~902";
  const own = new Set([a, b, c]);

  it("recognises only this account's criteria", () => {
    expect(negativeResourceKind(a, "801-082-2450")).toBe("campaignCriteria");
    expect(negativeResourceKind(b, "8010822450")).toBe("adGroupCriteria");
    expect(negativeResourceKind(c, "8010822450")).toBe("sharedCriteria");
    expect(negativeResourceKind(a, "1112223333")).toBeNull();
    expect(negativeResourceKind("customers/8010822450/campaigns/11", "8010822450")).toBeNull();
    expect(negativeResourceKind("customers/8010822450/campaignCriteria/11~900 ", "8010822450")).toBeNull();
  });
  it("builds one remove per recorded negative", () => {
    expect(buildRemoveOps("801-082-2450", [a, b, c, a], own)).toEqual([
      { campaignCriterionOperation: { remove: a } },
      { adGroupCriterionOperation: { remove: b } },
      { sharedCriterionOperation: { remove: c } },
    ]);
  });
  it("refuses anything the batch didn't add", () => {
    expect(() => buildRemoveOps("8010822450", ["customers/8010822450/campaignCriteria/11~999"], own)).toThrow(/not added by this batch/);
  });
  it("refuses another account's resource, or one that isn't a criterion, even if recorded", () => {
    const other = "customers/1112223333/campaignCriteria/11~900";
    expect(() => buildRemoveOps("8010822450", [other], new Set([other]))).toThrow(/not a negative keyword of this account/);
    const campaign = "customers/8010822450/campaigns/11";
    expect(() => buildRemoveOps("8010822450", [campaign], new Set([campaign]))).toThrow(/not a negative keyword of this account/);
  });
});
