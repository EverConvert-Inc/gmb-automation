import { describe, expect, it } from "vitest";
import {
  decodeBuildFile,
  fileBlocked,
  prunePlan,
  hasErrors,
  negativeBlocks,
  parseBuildFile,
  parseDelimited,
  parseLocation,
  parseSchedule,
  planCounts,
} from "./ads-build-csv";

// A small file in the shape of the GMV build (Google Ads Editor import).
const HEADER = [
  "Campaign", "Campaign Type", "Networks", "Budget", "Budget type", "Bid Strategy Type", "Languages",
  "Targeting method", "Exclusion method", "Broad match keywords", "Final URL suffix", "Location",
  "Ad Group", "Max CPC", "Ad Group Type", "Keyword", "Criterion Type", "Ad type", "Final URL", "Path 1", "Path 2",
  "Headline 1", "Headline 1 position", "Headline 2", "Headline 2 position", "Headline 3", "Headline 3 position",
  "Description 1", "Description 2", "Campaign Status", "Ad Group Status", "Status",
];

type Row = Partial<Record<string, string>>;
// `header` relabels columns (same order as HEADER when the same length).
const csv = (rows: Row[], header = HEADER) =>
  [header, ...rows.map((r) => header.map((h, i) => r[h] ?? r[HEADER[i]] ?? ""))]
    .map((r) => r.map((c) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(","))
    .join("\r\n");

const C = "GMV | Kennesaw | NB | Search";
const campaignRow: Row = {
  Campaign: C,
  "Campaign Type": "Search",
  Networks: "Google search",
  Budget: "45.00",
  "Budget type": "Daily",
  "Bid Strategy Type": "Maximize conversions",
  Languages: "en",
  "Targeting method": "Location of presence",
  "Exclusion method": "Location of presence",
  "Broad match keywords": "Off",
  "Final URL suffix": "utm_source=google&utm_medium=cpc",
  "Campaign Status": "Paused",
};
const base: Row[] = [
  campaignRow,
  { Campaign: C, Location: "Georgia, United States" },
  { Campaign: C, "Ad Group": "Car Accident - Kennesaw", "Ad Group Type": "Standard", "Ad Group Status": "Enabled" },
  { Campaign: C, "Ad Group": "Car Accident - Kennesaw", Keyword: "car accident lawyer kennesaw", "Criterion Type": "Phrase", Status: "Enabled" },
  { Campaign: C, "Ad Group": "Car Accident - Kennesaw", Keyword: "kennesaw car wreck attorney", "Criterion Type": "Exact", Status: "Enabled" },
  { Campaign: C, Keyword: "jobs", "Criterion Type": "Negative Phrase", Status: "Enabled" },
  { Campaign: C, Keyword: "free legal aid", "Criterion Type": "Negative Exact", Status: "Enabled" },
  {
    Campaign: C,
    "Ad Group": "Car Accident - Kennesaw",
    "Ad type": "Responsive search ad",
    "Final URL": "https://gmvlawgeorgia.com/kennesaw/car-accident-lawyer/",
    "Path 1": "car-accident",
    "Path 2": "kennesaw",
    "Headline 1": "Kennesaw Car Accident Lawyer",
    "Headline 1 position": "1",
    "Headline 2": "GMV Law Group",
    "Headline 3": "Free Case Review",
    "Description 1": "Hurt in a crash in Kennesaw? Talk with our team today.",
    "Description 2": "Car accident lawyers with offices in Kennesaw and Atlanta.",
    Status: "Enabled",
  },
];

const parse = (rows: Row[], header?: string[]) => parseBuildFile(csv(rows, header));
const messages = (rows: Row[]) => parse(rows).issues.map((i) => `${i.level}: ${i.message}`);

describe("parseBuildFile", () => {
  it("reads a clean Editor file into campaigns, ad groups, keywords, negatives and ads", () => {
    const plan = parse(base);
    expect(plan.issues).toEqual([]);
    expect(planCounts(plan)).toEqual({ campaigns: 1, adGroups: 1, keywords: 2, negatives: 2, ads: 1, locations: 1 });
    const c = plan.campaigns[0];
    expect(c).toMatchObject({
      name: C,
      budget: 45,
      bidding: "MAXIMIZE_CONVERSIONS",
      networks: { googleSearch: true, searchPartners: false, display: false },
      languages: ["en"],
      positiveGeo: "PRESENCE",
      negativeGeo: "PRESENCE",
      fileStatus: "PAUSED",
      locations: [{ kind: "place", name: "Georgia, United States", row: 3 }],
    });
    expect(c.adGroups[0].keywords.map((k) => [k.text, k.match])).toEqual([
      ["car accident lawyer kennesaw", "PHRASE"],
      ["kennesaw car wreck attorney", "EXACT"],
    ]);
    expect(c.adGroups[0].ads[0].headlines[0]).toEqual({ text: "Kennesaw Car Accident Lawyer", pin: 1 });
  });

  it("reads Editor's UTF-16 tab-separated export", () => {
    const tsv = [HEADER, ...base.map((r) => HEADER.map((h) => r[h] ?? ""))].map((r) => r.join("\t")).join("\r\n");
    const bytes = new Uint8Array([0xff, 0xfe, ...new Uint8Array(new Uint16Array([...tsv].map((ch) => ch.charCodeAt(0))).buffer)]);
    const plan = parseBuildFile(decodeBuildFile(bytes));
    expect(plan.issues).toEqual([]);
    expect(planCounts(plan).keywords).toBe(2);
  });

  it("reads headers regardless of capitals and spacing", () => {
    const header = HEADER.map((h) => (h === "Campaign Status" ? "campaign  status" : h === "Criterion Type" ? "CRITERION TYPE" : h));
    expect(parse(base, header).issues).toEqual([]);
  });

  it("refuses a column it doesn't handle when it has values — never drops it", () => {
    const header = [...HEADER, "Ad Schedule Bid", "Labels"];
    const rows = base.map((r, i) => (i === 0 ? { ...r, Labels: "new" } : r));
    const plan = parse(rows, header);
    expect(hasErrors(plan)).toBe(true);
    expect(plan.issues.map((i) => i.message).join(" ")).toContain('Column "Labels" isn\'t supported by the builder yet, so its values aren\'t built');
    // An unsupported column that's empty everywhere is fine.
    expect(parse(base, header).issues).toEqual([]);
  });

  it("refuses a row that mixes two entities", () => {
    const rows = [...base, { Campaign: C, "Ad Group": "Car Accident - Kennesaw", Keyword: "x y", "Criterion Type": "Exact", Budget: "10" }];
    expect(messages(rows).join(" ")).toMatch(/is a keyword but also fills "Budget"/);
  });

  it("creates campaigns paused even when the file says Enabled, and says so", () => {
    const rows = [{ ...campaignRow, "Campaign Status": "Enabled" }, ...base.slice(1)];
    const plan = parse(rows);
    expect(plan.campaigns[0].fileStatus).toBe("ENABLED");
    expect(messages(rows)).toContain(`warning: "${C}" is Enabled in the file — it will be created Paused.`);
  });

  it("checks ad text against Google's limits", () => {
    const ad = base[7];
    const rows = [
      ...base.slice(0, 7),
      { ...ad, "Headline 2": "This headline is far too long for Google", "Path 1": "a-path-that-is-too-long" },
    ];
    const m = messages(rows).join(" | ");
    expect(m).toContain("is 40 characters (max 30)");
    expect(m).toContain("Path 1");
    const short = [...base.slice(0, 7), { ...ad, "Headline 3": "", "Description 2": "" }];
    expect(messages(short).join(" | ")).toMatch(/2 headlines — at least 3.*1 descriptions — at least 2|1 descriptions/);
  });

  it("refuses pins that leave a headline position empty", () => {
    const ad = { ...base[7], "Headline 2 position": "1", "Headline 3 position": "1" };
    expect(messages([...base.slice(0, 7), ad]).join(" ")).toContain("none to position 2");
  });

  it("refuses keyword characters Google rejects, and * outside negatives", () => {
    const rows = [
      ...base,
      { Campaign: C, "Ad Group": "Car Accident - Kennesaw", Keyword: "lawyer (kennesaw)", "Criterion Type": "Phrase" },
      { Campaign: C, "Ad Group": "Car Accident - Kennesaw", Keyword: "lawyer*", "Criterion Type": "Exact" },
      { Campaign: C, Keyword: "free*", "Criterion Type": "Negative Broad" },
    ];
    const m = messages(rows).join(" | ");
    expect(m).toContain('"lawyer (kennesaw)" contains a character');
    expect(m).toContain('"lawyer*" contains "*"');
    expect(m).not.toContain('"free*"');
  });

  it("strips Editor match punctuation and lower-cases keywords", () => {
    const rows = [...base, { Campaign: C, "Ad Group": "Car Accident - Kennesaw", Keyword: "[Kennesaw  Injury Lawyer]", "Criterion Type": "Exact" }];
    expect(parse(rows).campaigns[0].adGroups[0].keywords.at(-1)?.text).toBe("kennesaw injury lawyer");
  });

  it("warns when a negative blocks one of the campaign's own keywords", () => {
    const rows = [...base, { Campaign: C, Keyword: "accident lawyer", "Criterion Type": "Negative Phrase" }];
    expect(messages(rows).join(" ")).toContain('"car accident lawyer kennesaw" in "Car Accident - Kennesaw" is blocked by the negative "accident lawyer"');
  });

  it("refuses ad group rows for a campaign with no settings row (only new campaigns)", () => {
    expect(messages(base.slice(1)).join(" ")).toContain("has no campaign settings row");
  });

  it("refuses keywords and ads for an ad group with no ad group row", () => {
    const rows = base.filter((_, i) => i !== 2);
    expect(messages(rows).join(" ")).toContain('Ad group "Car Accident - Kennesaw" in "GMV | Kennesaw | NB | Search" has no ad group row');
  });

  it("refuses a campaign with no location (it would target everywhere)", () => {
    expect(messages(base.filter((_, i) => i !== 1)).join(" ")).toContain("has no locations");
  });

  it("refuses Broad match keywords: On (the API no longer sets it)", () => {
    expect(messages([{ ...campaignRow, "Broad match keywords": "On" }, ...base.slice(1)]).join(" ")).toContain("can't be set through the API");
  });

  it("refuses non-Search campaigns, non-daily budgets and unknown bid strategies", () => {
    const m = messages([{ ...campaignRow, "Campaign Type": "Performance Max", "Budget type": "Campaign total", "Bid Strategy Type": "Target ROAS" }, ...base.slice(1)]).join(" | ");
    expect(m).toContain("only creates Search campaigns");
    expect(m).toContain("only Daily budgets");
    expect(m).toContain('Bid strategy "Target ROAS"');
  });

  it("reads Editor's 'Search' network as Google Search + Search Partners", () => {
    expect(parse([{ ...campaignRow, Networks: "Search" }, ...base.slice(1)]).campaigns[0].networks).toEqual({
      googleSearch: true,
      searchPartners: true,
      display: false,
    });
  });

  it("drops Max CPC under Maximize conversions with a warning, and requires it under Manual CPC", () => {
    const withCpc = [...base.slice(0, 2), { ...base[2], "Max CPC": "4.50" }, ...base.slice(3)];
    expect(parse(withCpc).campaigns[0].adGroups[0].maxCpc).toBeNull();
    expect(messages(withCpc).join(" ")).toContain("Max CPC is ignored");
    const manual = [{ ...campaignRow, "Bid Strategy Type": "Manual CPC" }, ...base.slice(1)];
    expect(messages(manual).join(" ")).toContain("needs a Max CPC");
  });

  it("dedupes repeated keywords and negatives with a warning", () => {
    const rows = [...base, base[3], base[5]];
    const plan = parse(rows);
    expect(planCounts(plan)).toMatchObject({ keywords: 2, negatives: 2 });
    expect(plan.issues.filter((i) => i.level === "warning")).toHaveLength(2);
  });

  it("refuses two campaigns whose names differ only in capitals", () => {
    const rows = [...base, { ...campaignRow, Campaign: C.toUpperCase() }];
    expect(messages(rows).join(" ")).toContain("differs only in capitals");
  });
});

describe("parseDelimited", () => {
  it("handles quoted commas, quotes and newlines", () => {
    expect(parseDelimited('a,b\r\n"x, y","say ""hi""\nthere"\r\n')).toEqual([
      ["a", "b"],
      ["x, y", 'say "hi"\nthere'],
    ]);
  });
});

describe("parseLocation", () => {
  it("reads a place, a location id and Editor's radius form", () => {
    expect(parseLocation(2, "Kennesaw, Georgia, United States", "")).toEqual({ row: 2, kind: "place", name: "Kennesaw, Georgia, United States" });
    expect(parseLocation(2, "", "1015116")).toEqual({ row: 2, kind: "place", name: "1015116" });
    expect(parseLocation(2, "(10mi:34.023:-84.615)", "")).toEqual({ row: 2, kind: "radius", radius: 10, units: "MILES", lat: 34.023, lng: -84.615 });
    expect(parseLocation(2, "(20km:34.023:-84.615)", "")).toMatchObject({ units: "KILOMETERS" });
    expect(typeof parseLocation(2, "(10 miles around Kennesaw)", "")).toBe("string");
  });
});

describe("parseSchedule", () => {
  it("reads Editor's schedule form", () => {
    expect(parseSchedule("(Monday[09:00-17:00]);(Saturday[10:30-24:00])")).toEqual([
      { day: "MONDAY", startHour: 9, startMinute: 0, endHour: 17, endMinute: 0 },
      { day: "SATURDAY", startHour: 10, startMinute: 30, endHour: 24, endMinute: 0 },
    ]);
  });
  it("refuses bid adjustments, odd minutes, reversed times and overlaps", () => {
    expect(parseSchedule("(Monday@80%[09:00-17:00])")).toMatch(/bid adjustments/);
    expect(parseSchedule("(Monday[09:10-17:00])")).toMatch(/minutes/);
    expect(parseSchedule("(Monday[17:00-09:00])")).toMatch(/ends before/);
    expect(parseSchedule("(Monday[09:00-12:00]);(Monday[11:00-13:00])")).toMatch(/overlaps/);
  });
});

describe("negativeBlocks", () => {
  it("matches like Google's negatives (no close variants)", () => {
    expect(negativeBlocks({ text: "accident lawyer", match: "PHRASE" }, "car accident lawyer")).toBe(true);
    expect(negativeBlocks({ text: "lawyer accident", match: "PHRASE" }, "car accident lawyer")).toBe(false);
    expect(negativeBlocks({ text: "lawyer accident", match: "BROAD" }, "car accident lawyer")).toBe(true);
    expect(negativeBlocks({ text: "car accident", match: "EXACT" }, "car accident lawyer")).toBe(false);
    expect(negativeBlocks({ text: "car accident lawyer", match: "EXACT" }, "car accident lawyer")).toBe(true);
    expect(negativeBlocks({ text: "lawyers", match: "PHRASE" }, "car accident lawyer")).toBe(false);
  });
});

describe("notes", () => {
  it("notes a keyword that sits in more than one ad group", () => {
    const rows = [
      ...base,
      { Campaign: C, "Ad Group": "Truck", "Ad Group Type": "Standard" },
      { Campaign: C, "Ad Group": "Truck", Keyword: "car accident lawyer kennesaw", "Criterion Type": "Phrase" },
    ];
    const plan = parse(rows);
    expect(plan.notes).toHaveLength(1);
    expect(plan.notes[0].title).toBe("1 keyword is in more than one ad group");
    expect(plan.notes[0].detail).toContain('"car accident lawyer kennesaw": Car Accident - Kennesaw, Truck');
    // Different match types aren't the same keyword.
    expect(parse(base).notes).toEqual([]);
  });
});

describe("prunePlan", () => {
  const C2 = "GMV | Atlanta | NB | Search";
  const second: Row[] = [
    { ...campaignRow, Campaign: C2 },
    { Campaign: C2, Location: "Georgia, United States" },
    { Campaign: C2, "Ad Group": "Empty", "Ad Group Type": "Standard" },
    { Campaign: C2, "Ad Group": "Empty", Keyword: "atlanta car accident lawyer", "Criterion Type": "Phrase" },
  ];

  it("everything mode: leaves out rows with errors, builds flagged items", () => {
    const rows = [...base, { ...base[3], Keyword: "lawyer (kennesaw)" }, ...second];
    const plan = parse(rows);
    prunePlan(plan, "all");
    expect(plan.campaigns.map((c) => c.name)).toEqual([C, C2]);
    expect(plan.campaigns[0].adGroups[0].keywords.map((k) => k.text)).toEqual(["car accident lawyer kennesaw", "kennesaw car wreck attorney"]);
    // "Empty" has no ads — flagged, still built in this mode.
    expect(plan.campaigns[1].adGroups.map((g) => g.name)).toEqual(["Empty"]);
  });

  it("clean mode: leaves out flagged items and whatever they leave empty", () => {
    const plan = parse([...base, ...second]);
    prunePlan(plan, "clean");
    expect(plan.campaigns.map((c) => c.name)).toEqual([C]);
    expect(plan.issues.map((i) => i.message)).toContain(`"${C2}" isn't built: after leaving out flagged items it has no ad groups.`);
  });

  it("leaves out a whole campaign with an error on its own row, and one that loses every location", () => {
    const bad = parse([{ ...campaignRow, Budget: "abc" }, ...base.slice(1)]);
    prunePlan(bad, "all");
    expect(bad.campaigns).toEqual([]);
    const noLoc = parse([campaignRow, { Campaign: C, Location: "(10 miles)" }, ...base.slice(2)]);
    prunePlan(noLoc, "all");
    expect(noLoc.campaigns).toEqual([]);
    expect(noLoc.issues.map((i) => i.message).join(" ")).toContain("Without one it would target every country");
  });

  it("an unsupported column only loses its values", () => {
    const header = [...HEADER, "Labels"];
    const plan = parse(base.map((r, i) => (i === 3 ? { ...r, Labels: "x" } : r)), header);
    prunePlan(plan, "all");
    expect(planCounts(plan).keywords).toBe(2);
  });

  it("a file-wide problem blocks everything", () => {
    expect(fileBlocked(parseBuildFile("Campaign\n"))).toBe(true);
    expect(fileBlocked(parse(base))).toBe(false);
  });
});
