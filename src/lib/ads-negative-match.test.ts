import { describe, expect, it } from "vitest";
import {
  blockingNegative,
  buildNegativeIndex,
  describeNegative,
  negativeMatches,
  termWords,
  wouldBlock,
  type Negative,
  type NegativeList,
} from "./ads-negative-match";

const neg = (over: Partial<Negative>): Negative => ({ level: "campaign", campaignId: "c1", adGroupId: "", sharedSetId: "", text: "geico", matchType: "BROAD", ...over });

describe("termWords", () => {
  it("lower-cases and drops punctuation and match-type marks", () => {
    expect(termWords('[Geico Claims]')).toEqual(["geico", "claims"]);
    expect(termWords('"state farm"')).toEqual(["state", "farm"]);
    expect(termWords("langley still & foss")).toEqual(["langley", "still", "&", "foss"]);
    expect(termWords("abogados  cerca de mí")).toEqual(["abogados", "cerca", "de", "mí"]);
  });
});

describe("negativeMatches — Google's negative match rules", () => {
  const w = termWords;
  it("exact blocks only the same words in the same order", () => {
    expect(negativeMatches(w("legal aid"), "EXACT", w("legal aid"))).toBe(true);
    expect(negativeMatches(w("legal aid"), "EXACT", w("legal aid atlanta"))).toBe(false);
    expect(negativeMatches(w("legal aid"), "EXACT", w("aid legal"))).toBe(false);
  });
  it("phrase blocks the words together, in order, anywhere in the search", () => {
    expect(negativeMatches(w("legal aid"), "PHRASE", w("free legal aid atlanta"))).toBe(true);
    expect(negativeMatches(w("legal aid"), "PHRASE", w("legal first aid"))).toBe(false);
    expect(negativeMatches(w("legal aid"), "PHRASE", w("aid legal"))).toBe(false);
  });
  it("broad blocks when every word is present, in any order", () => {
    expect(negativeMatches(w("legal aid"), "BROAD", w("aid for legal problems"))).toBe(true);
    expect(negativeMatches(w("legal aid"), "BROAD", w("legal help"))).toBe(false);
  });
  it("doesn't match plurals or other close variants (nor misspellings — Google blocks those, this can't know them)", () => {
    expect(negativeMatches(w("lawyer"), "BROAD", w("lawyers near me"))).toBe(false);
    expect(negativeMatches(w("geico"), "PHRASE", w("gieco claims"))).toBe(false);
  });
  it("an empty negative blocks nothing", () => {
    expect(negativeMatches([], "BROAD", w("anything"))).toBe(false);
  });
});

describe("blockingNegative — where a negative applies", () => {
  const lists = new Map<string, NegativeList>([
    ["L1", { name: "Competitors", campaignIds: new Set(["c1"]), accountLevel: false }],
    ["L2", { name: "Account list", campaignIds: new Set(), accountLevel: true }],
    ["L3", { name: "Unattached", campaignIds: new Set(), accountLevel: false }],
  ]);
  const find = (negatives: Negative[], term: string, campaignId: string, adGroupId = "g1") =>
    blockingNegative(buildNegativeIndex(negatives), lists, term, { campaignId, adGroupId });

  it("a campaign negative blocks only in its campaign", () => {
    const n = [neg({ text: "geico" })];
    expect(find(n, "geico claims", "c1")).not.toBeNull();
    expect(find(n, "geico claims", "c2")).toBeNull();
  });
  it("an ad group negative blocks only in its ad group", () => {
    const n = [neg({ level: "ad_group", adGroupId: "g1", text: "geico" })];
    expect(find(n, "geico claims", "c1", "g1")).not.toBeNull();
    expect(find(n, "geico claims", "c1", "g2")).toBeNull();
    // Performance Max has no ad group.
    expect(find(n, "geico claims", "c1", "")).toBeNull();
  });
  it("a list blocks in the campaigns it is attached to", () => {
    const n = [neg({ level: "list", campaignId: "", sharedSetId: "L1", text: "morgan and morgan", matchType: "PHRASE" })];
    expect(find(n, "morgan and morgan reviews", "c1")).not.toBeNull();
    expect(find(n, "morgan and morgan reviews", "c2")).toBeNull();
  });
  it("an account-level list blocks everywhere; an unattached list nowhere", () => {
    expect(find([neg({ level: "list", campaignId: "", sharedSetId: "L2", text: "jobs" })], "lawyer jobs", "c9")).not.toBeNull();
    expect(find([neg({ level: "list", campaignId: "", sharedSetId: "L3", text: "jobs" })], "lawyer jobs", "c1")).toBeNull();
    expect(find([neg({ level: "list", campaignId: "", sharedSetId: "gone", text: "jobs" })], "lawyer jobs", "c1")).toBeNull();
  });
  it("finds a negative whose first word is not the term's first word", () => {
    expect(find([neg({ text: "claims number", matchType: "PHRASE" })], "geico claims number", "c1")).not.toBeNull();
  });
  it("describes where the block comes from", () => {
    expect(describeNegative(neg({ level: "list", sharedSetId: "L1", text: "geico", matchType: "PHRASE" }), lists)).toBe('"geico" phrase · list Competitors');
    expect(describeNegative(neg({ text: "geico", matchType: "EXACT" }), lists)).toBe('"geico" exact · campaign negative');
  });
});

describe("wouldBlock", () => {
  it("warns when a phrase negative would catch a converting term", () => {
    expect(wouldBlock("lawyer", "PHRASE", "car accident lawyer atlanta")).toBe(true);
    expect(wouldBlock("car accident lawyer", "EXACT", "car accident lawyer atlanta")).toBe(false);
  });
});

describe("audit fixes", () => {
  it("looks at the first 16 words of a search only, like Google", () => {
    const long = "a b c d e f g h i j k l m n o p q free";
    expect(wouldBlock("free", "BROAD", long)).toBe(false);
    expect(wouldBlock("free", "PHRASE", long)).toBe(false);
    expect(wouldBlock("p", "BROAD", long)).toBe(true); // the 16th word
  });
  it("punctuation at a word's edge is not part of the word", () => {
    expect(termWords("slip - fall lawyer")).toEqual(["slip", "fall", "lawyer"]);
    expect(termWords("'personal injury'")).toEqual(["personal", "injury"]);
    expect(termWords("women's t-shirt")).toEqual(["women's", "t-shirt"]);
    expect(wouldBlock("slip fall", "PHRASE", "slip - fall lawyer")).toBe(true);
  });
});
