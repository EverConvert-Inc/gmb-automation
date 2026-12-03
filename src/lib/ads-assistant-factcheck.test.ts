import { describe, expect, it } from "vitest";
import { factCheck } from "./ads-assistant-factcheck";

const DATA = [
  "PORTFOLIO — this week",
  "McDougall Law Firm | $1193 [$1050] | 10 [8] | 0.5 [1] | $119 | $339 | $1052",
  "- Walterboro Map: $120, 9 clicks, 0 conv | $612, 0 conv",
].join("\n");

describe("factCheck", () => {
  it("matches figures written with commas, cents or rounding", () => {
    expect(factCheck("McDougall spent $1,193 ($119 per call); Walterboro $612 in 30 days.", DATA)).toEqual({
      checked: 3,
      matched: 3,
      unmatched: [],
    });
    expect(factCheck("about $1,192.60", DATA).matched).toBe(1);
  });

  it("flags figures that aren't in the data — invented or added up", () => {
    const r = factCheck("Together they wasted $6,937; McDougall alone $1,052.", DATA);
    expect(r).toEqual({ checked: 2, matched: 1, unmatched: ["$6,937"] });
  });

  it("is empty for an answer with no dollar figures", () => {
    expect(factCheck("Anytime.", DATA)).toEqual({ checked: 0, matched: 0, unmatched: [] });
  });
});
