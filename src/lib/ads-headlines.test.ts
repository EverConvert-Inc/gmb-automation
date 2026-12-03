import { describe, expect, it } from "vitest";
import { checkHeadlines, headlinePrompt } from "./ads-headlines";

describe("checkHeadlines", () => {
  const existing = ["Atlanta Car Accident Lawyer", "Free Consultation"];
  it("keeps three that pass, and says why the others were dropped", () => {
    const { kept, rejected } = checkHeadlines(
      {
        headlines: [
          { text: "Hurt in a Crash in Kennesaw?", why: "location + question" },
          { text: "Best Car Accident Lawyer GA", why: "x" },
          { text: "We Win or You Don't Pay", why: "x" },
          { text: "Talk to an Injury Expert", why: "x" },
          { text: "free consultation", why: "x" },
          { text: "This headline is far too long to fit Google's limit", why: "x" },
          { text: "Rear-Ended? Call Us Today", why: "matches 'rear ended' searches" },
          { text: "Injured on I-75 or I-285?", why: "local roads" },
          { text: "Spanish-Speaking Attorneys", why: "extra" },
        ],
      },
      existing,
    );
    expect(kept.map((k) => k.text)).toEqual(["Hurt in a Crash in Kennesaw?", "Rear-Ended? Call Us Today", "Injured on I-75 or I-285?"]);
    expect(rejected.map((r) => r.reason)).toEqual([
      "superlative claim",
      "outcome promise",
      "specialist/expert claim",
      "repeats an existing headline",
      "51 characters (max 30)",
    ]);
  });
  it("survives a malformed reply", () => {
    expect(checkHeadlines(null, [])).toEqual({ kept: [], rejected: [] });
    expect(checkHeadlines({ headlines: "nope" }, [])).toEqual({ kept: [], rejected: [] });
  });
});

describe("headlinePrompt", () => {
  it("includes the ad's headlines and the converting terms", () => {
    const p = headlinePrompt({
      firmName: "Atlanta Accident Lawyers",
      campaignName: "Kennesaw Map 1123",
      adGroupName: "car accident",
      existingHeadlines: ["Free Consultation"],
      convertingTerms: [{ term: "car accident lawyer kennesaw", conversions: 3 }],
      conversions30: 4,
    });
    expect(p).toContain("- Free Consultation");
    expect(p).toContain("- car accident lawyer kennesaw (3)");
  });
});
