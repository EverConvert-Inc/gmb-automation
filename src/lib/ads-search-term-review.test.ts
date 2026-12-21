import { describe, expect, it } from "vitest";
import {
  buildReviewTerms,
  intentOf,
  keywordRollup,
  ownKeywordWords,
  REVIEW_RULES,
  summarize,
  wordRollup,
  type TermConversionRow,
  type TermPlaceRow,
} from "./ads-search-term-review";

const THROUGH = "2026-12-20";
const row = (over: Partial<TermPlaceRow> = {}): TermPlaceRow => ({
  searchTerm: "car accident lawyer",
  campaignId: "c1",
  campaignName: "Atlanta",
  adGroupId: "g1",
  adGroupName: "Car",
  keywordText: "car accident lawyer",
  keywordMatchType: "PHRASE",
  searchTermMatchType: "PHRASE",
  status: "NONE",
  blockedBy: "",
  clicks: 1,
  impressions: 5,
  cost: 20,
  conversions: 0,
  lastDate: "2026-12-01",
  ...over,
});
const conv = (searchTerm: string, bucket: string, conversions: number, allConversions = conversions): TermConversionRow => ({ searchTerm, bucket, conversions, allConversions });
const build = (rows: TermPlaceRow[], convs: TermConversionRow[] = [], costPerLead: number | null = 200) =>
  buildReviewTerms(rows, convs, new Map(), { through: THROUGH, costPerLead });
const one = (rows: TermPlaceRow[], convs: TermConversionRow[] = [], costPerLead: number | null = 200) => build(rows, convs, costPerLead)[0];

describe("intentOf", () => {
  it("names searches that aren't someone looking to hire these firms", () => {
    expect(intentOf("probono lawyers in georgia")).toBe("free");
    expect(intentOf("asesoria legal gratuita")).toBe("free");
    expect(intentOf("abogados gratis cerca de mi en español")).toBe("free");
    expect(intentOf("personal injury paralegal jobs")).toBe("jobs");
    expect(intentOf("geico claims phone number 24 7")).toBe("insurance");
    expect(intentOf("gwinnett county police accident report")).toBe("records");
    expect(intentOf("georgia bar association")).toBe("directory");
    expect(intentOf("avvo attorney")).toBe("directory");
    expect(intentOf("divorce lawyer near me")).toBe("other_law");
    expect(intentOf("small claims court")).toBe("other_law");
    expect(intentOf("car accident settlement calculator")).toBe("diy");
  });
  it("leaves real prospects alone", () => {
    expect(intentOf("car accident lawyer near me")).toBeNull();
    expect(intentOf("lawyer for accident with geico driver")).toBeNull();
    expect(intentOf("will a lawyer take my case")).toBeNull();
    expect(intentOf("can i sue after a car accident")).toBeNull();
    expect(intentOf("handle bar motorcycle accident attorney")).toBeNull();
    expect(intentOf("attorney to review police report after crash")).toBeNull();
    expect(intentOf("workers comp lawyer")).toBeNull();
  });
});

describe("buildReviewTerms — leads", () => {
  it("a phone tap is not a lead", () => {
    const t = one([row({ clicks: 4, cost: 90, conversions: 2 })], [conv("car accident lawyer", "taps", 2)]);
    expect(t.leads).toBe(0);
    expect(t.taps).toBe(2);
    expect(t.verdict).toBe("review");
    expect(t.reason).toMatch(/phone taps/);
  });
  it("a call or form is a lead", () => {
    const t = one([row({ conversions: 1 })], [conv("car accident lawyer", "calls", 1)]);
    expect(t.leads).toBe(1);
    expect(t.verdict).toBe("lead");
  });
  it("a signed or qualified upload counts even when the account doesn't count it as a conversion", () => {
    const t = one([row({ clicks: 5, cost: 300, conversions: 0 })], [conv("car accident lawyer", "signed", 0, 1)]);
    expect(t.signed).toBe(1);
    expect(t.verdict).toBe("lead");
    expect(t.reason).toBe("1 signed");
  });
  it("conversions with no action split stored are never treated as waste", () => {
    const t = one([row({ clicks: 5, cost: 300, conversions: 2 })]);
    expect(t.unsplit).toBe(2);
    expect(t.verdict).toBe("lead");
  });
  it("fractional attribution that sums to the total leaves nothing unsplit", () => {
    const t = one([row({ conversions: 0.33 })], [conv("car accident lawyer", "calls", 0.33)]);
    expect(t.unsplit).toBe(0);
  });
});

describe("buildReviewTerms — blocked", () => {
  it("blocked everywhere it ran is not a candidate", () => {
    const t = one([row({ clicks: 9, cost: 400, blockedBy: '"geico" phrase · list Competitors' })]);
    expect(t.state).toBe("blocked");
    expect(t.verdict).toBe("blocked");
    expect(t.openCost).toBe(0);
  });
  it("Google's own EXCLUDED status blocks too", () => {
    expect(one([row({ status: "EXCLUDED" })]).verdict).toBe("blocked");
    expect(one([row({ status: "ADDED_EXCLUDED" })]).verdict).toBe("blocked");
  });
  it("blocked in one campaign and open in another is still open, counting only the open spend", () => {
    const t = one([
      row({ clicks: 3, cost: 100, blockedBy: "x" }),
      row({ campaignId: "c2", campaignName: "Athens", adGroupId: "g2", clicks: 3, cost: 60 }),
    ]);
    expect(t.state).toBe("partly_blocked");
    expect(t.openCost).toBe(60);
    expect(t.verdict).toBe("review");
  });
  it("marks a term that is already one of the account's keywords", () => {
    expect(one([row({ status: "ADDED" })]).isKeyword).toBe(true);
  });
});

describe("buildReviewTerms — evidence", () => {
  it("one cheap click is held, not suggested", () => {
    const t = one([row({ clicks: 1, cost: 20 })]);
    expect(t.verdict).toBe("hold");
  });
  it("enough clicks is evidence", () => {
    expect(one([row({ clicks: REVIEW_RULES.minClicks, cost: 30 })]).verdict).toBe("review");
  });
  it("cost over half the account's cost per lead is evidence", () => {
    expect(one([row({ clicks: 1, cost: 101 })], [], 200).verdict).toBe("review");
    expect(one([row({ clicks: 1, cost: 99 })], [], 200).verdict).toBe("hold");
  });
  it("with no lead to price against, a flat dollar bar applies", () => {
    expect(one([row({ clicks: 1, cost: REVIEW_RULES.minCostNoLeads })], [], null).verdict).toBe("review");
    expect(one([row({ clicks: 1, cost: REVIEW_RULES.minCostNoLeads - 1 })], [], null).verdict).toBe("hold");
  });
  it("a term whose clicks are all recent is held: a lead can still be credited", () => {
    const t = one([row({ clicks: 6, cost: 500, lastDate: "2026-12-18" })]);
    expect(t.verdict).toBe("hold");
    expect(t.reason).toMatch(/can still be credited/);
  });
  it("a search that plainly isn't a client is suggested whatever the evidence", () => {
    const t = one([row({ searchTerm: "legal aid", clicks: 1, cost: 5, lastDate: THROUGH })]);
    expect(t.verdict).toBe("review");
    expect(t.intent).toBe("free");
  });
  it("…but never when it brought a lead", () => {
    const t = one([row({ searchTerm: "legal aid", conversions: 1 })], [conv("legal aid", "calls", 1)]);
    expect(t.verdict).toBe("lead");
  });
});

describe("buildReviewTerms — shape", () => {
  it("merges a term's rows across keywords and sorts by cost", () => {
    const terms = build([
      row({ searchTerm: "a", cost: 10 }),
      row({ searchTerm: "b", cost: 50, keywordText: "k1" }),
      row({ searchTerm: "b", cost: 25, keywordText: "", keywordMatchType: "", searchTermMatchType: "" }),
    ]);
    expect(terms.map((t) => t.searchTerm)).toEqual(["b", "a"]);
    expect(terms[0].cost).toBe(75);
    expect(terms[0].hasKeywordless).toBe(true);
    expect(terms[0].keywords).toEqual([{ text: "k1", matchType: "PHRASE" }]);
    expect(terms[0].places).toHaveLength(1);
  });
  it("summarize counts each verdict once, with open cost", () => {
    const s = summarize(
      build([
        row({ searchTerm: "a", clicks: 5, cost: 100 }),
        row({ searchTerm: "b", clicks: 1, cost: 10 }),
        row({ searchTerm: "c", cost: 40, blockedBy: "x" }),
      ]),
    );
    expect(s.review).toEqual({ terms: 1, cost: 100 });
    expect(s.hold).toEqual({ terms: 1, cost: 10 });
    expect(s.blocked).toEqual({ terms: 1, cost: 40 });
    expect(s.blockedWithLeads).toEqual({ terms: 0, cost: 0 });
  });
  it("summarize calls out blocked terms that brought a lead", () => {
    const s = summarize(
      build(
        [row({ searchTerm: "langley still & foss", cost: 47, conversions: 1, blockedBy: "x" }), row({ searchTerm: "wilson pc", cost: 128, blockedBy: "x" })],
        [conv("langley still & foss", "calls", 1), conv("langley still & foss", "signed", 0, 1)],
      ),
    );
    expect(s.blocked.terms).toBe(2);
    expect(s.blockedWithLeads).toEqual({ terms: 1, cost: 47 });
  });
});

describe("rollups", () => {
  const rows = [
    row({ searchTerm: "aaron marks attorney", cost: 12, searchTermMatchType: "NEAR_EXACT", keywordText: "atlanta attorney" }),
    row({ searchTerm: "adam malone attorney", cost: 7, searchTermMatchType: "NEAR_EXACT", keywordText: "atlanta attorney" }),
    row({ searchTerm: "atlanta injury attorney", cost: 30, conversions: 1, keywordText: "atlanta attorney" }),
    row({ searchTerm: "legal aid atlanta", cost: 9, blockedBy: "x", keywordText: "atlanta attorney" }),
  ];
  const terms = build(rows, [conv("atlanta injury attorney", "calls", 1)]);
  it("words: counts open terms per word and shows how many brought leads", () => {
    const words = wordRollup(terms);
    const attorney = words.find((w) => w.words === "attorney")!;
    expect(attorney.terms).toBe(3);
    expect(attorney.cost).toBe(49);
    expect(attorney.leadTerms).toBe(1);
    expect(attorney.leadCost).toBe(30);
    // The blocked term contributes nothing.
    expect(words.find((w) => w.words === "legal aid")).toBeUndefined();
    // A word in a single term is below the bar.
    expect(words.find((w) => w.words === "injury")).toBeUndefined();
  });
  it("words: leaves out words the account bids on", () => {
    const own = ownKeywordWords(rows);
    expect([...own].sort()).toEqual(["atlanta", "attorney"]);
    const words = wordRollup(terms, own).map((w) => w.words);
    expect(words).not.toContain("attorney");
    expect(words).not.toContain("atlanta");
    expect(words).not.toContain("atlanta attorney");
  });
  it("words: a pair needs two real words, and one the account doesn't bid on", () => {
    const t = build([
      row({ searchTerm: "abogados cerca de mi", keywordText: "abogado" }),
      row({ searchTerm: "oficinas de abogados cerca de mi", keywordText: "abogado" }),
      row({ searchTerm: "legal aid atlanta", keywordText: "atlanta lawyer" }),
      row({ searchTerm: "legal aid number", keywordText: "atlanta lawyer" }),
    ]);
    const words = wordRollup(t, new Set(["abogado", "atlanta", "lawyer"])).map((w) => w.words);
    expect(words).not.toContain("cerca de");
    expect(words).not.toContain("de mi");
    expect(words).toContain("legal aid");
    expect(words).toContain("abogados");
  });
  it("keywords: no-lead cost and loosely matched cost per keyword", () => {
    const [k] = keywordRollup(rows, terms);
    expect(k.keyword).toBe("atlanta attorney");
    expect(k.terms).toBe(4);
    expect(k.noLeadTerms).toBe(3);
    expect(k.noLeadCost).toBe(28);
    expect(k.closeVariantCost).toBe(19);
  });
});
