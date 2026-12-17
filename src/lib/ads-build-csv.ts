// Reads a Google Ads Editor import file (the CSV a build is written in) into
// a build plan: new Search campaigns with their budgets, locations,
// languages, negatives, ad groups, keywords and responsive search ads. Pure.
//
// Strict on purpose — the plan is what gets created in a client's account:
//   - a column this reader doesn't handle, with a value in it, is an error
//     naming the column (never silently dropped);
//   - an unknown value in a known column is an error;
//   - every Google limit we know of is checked here, before Google sees it.
// Errors block the build; warnings are shown and don't.

export type IssueLevel = "error" | "warning";
// row = the spreadsheet row number (header is row 1), null = file-wide.
// flag: Google would accept the item, but it's probably wrong — built in
// "everything" mode (listed to fix), left out in "clean only" mode.
export type BuildIssue = { row: number | null; level: IssueLevel; message: string; flag?: boolean };

export type MatchType = "EXACT" | "PHRASE" | "BROAD";
export type EntityStatus = "ENABLED" | "PAUSED";
export type Bidding = "MAXIMIZE_CONVERSIONS" | "MAXIMIZE_CLICKS" | "MANUAL_CPC";
export type GeoTargetType = "PRESENCE" | "PRESENCE_OR_INTEREST";

export type PlanKeyword = { row: number; text: string; match: MatchType; status: EntityStatus };
export type PlanNegative = { row: number; text: string; match: MatchType };
export type PlanAsset = { text: string; pin: number | null };
export type PlanAd = {
  row: number;
  finalUrl: string;
  path1: string;
  path2: string;
  headlines: PlanAsset[];
  descriptions: PlanAsset[];
  status: EntityStatus;
};
export type PlanAdGroup = {
  row: number;
  name: string;
  status: EntityStatus;
  maxCpc: number | null;
  keywords: PlanKeyword[];
  negatives: PlanNegative[];
  ads: PlanAd[];
};
// A named place / Google location id, or a radius around a point.
export type PlanLocation =
  | { row: number; kind: "place"; name: string }
  | { row: number; kind: "radius"; radius: number; units: "MILES" | "KILOMETERS"; lat: number; lng: number };
export type DayOfWeek = "MONDAY" | "TUESDAY" | "WEDNESDAY" | "THURSDAY" | "FRIDAY" | "SATURDAY" | "SUNDAY";
export type PlanSchedule = { day: DayOfWeek; startHour: number; startMinute: number; endHour: number; endMinute: number };
export type PlanCampaign = {
  row: number;
  name: string;
  budget: number; // daily, account currency
  networks: { googleSearch: boolean; searchPartners: boolean; display: boolean };
  bidding: Bidding;
  languages: string[]; // as written: codes ("en") or names ("English")
  positiveGeo: GeoTargetType;
  negativeGeo: GeoTargetType;
  finalUrlSuffix: string;
  schedule: PlanSchedule[]; // empty = all day, every day
  fileStatus: EntityStatus; // what the file says; the build always creates PAUSED
  locations: PlanLocation[];
  negatives: PlanNegative[];
  adGroups: PlanAdGroup[];
};
// Facts worth knowing, never blocking.
export type PlanNote = { row: number | null; title: string; detail: string };
export type BuildPlan = { campaigns: PlanCampaign[]; issues: BuildIssue[]; notes: PlanNote[]; rowCount: number };

// ---------------------------------------------------------------------------
// Limits (Google Ads API / Help Center; see the build route's notes)
// ---------------------------------------------------------------------------

export const LIMITS = {
  headline: 30,
  description: 90,
  path: 15,
  minHeadlines: 3,
  maxHeadlines: 15,
  minDescriptions: 2,
  maxDescriptions: 4,
  keywordChars: 80,
  keywordWords: 10,
  enabledAdsPerAdGroup: 3,
  campaignName: 255,
  adGroupName: 255,
};

// ---------------------------------------------------------------------------
// File decoding: Editor writes UTF-16 tab-separated files on export, and
// spreadsheets write UTF-8 comma-separated ones. Read either.
// ---------------------------------------------------------------------------

export function decodeBuildFile(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  }
  const text = new TextDecoder("utf-8").decode(bytes);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// RFC 4180 reader (quoted cells may hold the delimiter, quotes and newlines).
export function parseDelimited(text: string): string[][] {
  const firstLine = text.slice(0, text.search(/\r?\n|$/));
  const delim = (firstLine.match(/\t/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? "\t" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === delim) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

// ---------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------

const HEADLINE_COLS = Array.from({ length: LIMITS.maxHeadlines }, (_, i) => `Headline ${i + 1}`);
const DESCRIPTION_COLS = Array.from({ length: LIMITS.maxDescriptions }, (_, i) => `Description ${i + 1}`);

const CAMPAIGN_COLS = [
  "Campaign Type",
  "Networks",
  "Budget",
  "Budget type",
  "Bid Strategy Type",
  "Languages",
  "Targeting method",
  "Exclusion method",
  "Broad match keywords",
  "Final URL suffix",
  "Ad Schedule",
  "Campaign Status",
];
const AD_GROUP_COLS = ["Max CPC", "Ad Group Type", "Ad Group Status"];
const KEYWORD_COLS = ["Keyword", "Criterion Type", "Status"];
const AD_COLS = [
  "Ad type",
  "Final URL",
  "Path 1",
  "Path 2",
  ...HEADLINE_COLS.flatMap((h) => [h, `${h} position`]),
  ...DESCRIPTION_COLS.flatMap((d) => [d, `${d} position`]),
  "Status",
];
const LOCATION_COLS = ["Location", "Location ID"];

export const SUPPORTED_COLUMNS = new Set([
  "Campaign",
  "Ad Group",
  ...CAMPAIGN_COLS,
  ...AD_GROUP_COLS,
  ...KEYWORD_COLS,
  ...AD_COLS,
  ...LOCATION_COLS,
]);

type Kind = "campaign" | "adGroup" | "keyword" | "ad" | "location";
const KIND_COLS: Record<Kind, string[]> = {
  campaign: CAMPAIGN_COLS,
  adGroup: AD_GROUP_COLS,
  keyword: KEYWORD_COLS,
  ad: AD_COLS,
  location: LOCATION_COLS,
};
const KIND_LABEL: Record<Kind, string> = {
  campaign: "campaign settings",
  adGroup: "ad group settings",
  keyword: "a keyword",
  ad: "an ad",
  location: "a location",
};

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

function status(v: string): EntityStatus | null {
  const n = norm(v);
  if (n === "" || n === "enabled" || n === "active") return "ENABLED";
  if (n === "paused") return "PAUSED";
  return null;
}

// Editor's match-type values (Help Center "Keyword match types"); a bare
// "Negative" is a negative broad, as in Editor.
const CRITERION: Record<string, { match: MatchType; negative: boolean }> = {
  exact: { match: "EXACT", negative: false },
  phrase: { match: "PHRASE", negative: false },
  broad: { match: "BROAD", negative: false },
  negative: { match: "BROAD", negative: true },
  "negative exact": { match: "EXACT", negative: true },
  "negative phrase": { match: "PHRASE", negative: true },
  "negative broad": { match: "BROAD", negative: true },
  "campaign negative": { match: "BROAD", negative: true },
  "campaign negative exact": { match: "EXACT", negative: true },
  "campaign negative phrase": { match: "PHRASE", negative: true },
  "campaign negative broad": { match: "BROAD", negative: true },
};

const BIDDING: Record<string, Bidding> = {
  "maximize conversions": "MAXIMIZE_CONVERSIONS",
  "maximize clicks": "MAXIMIZE_CLICKS",
  "manual cpc": "MANUAL_CPC",
  "manual: cpc": "MANUAL_CPC",
  cpc: "MANUAL_CPC",
};

const GEO_TYPE: Record<string, GeoTargetType> = {
  "location of presence": "PRESENCE",
  presence: "PRESENCE",
  "location of presence or area of interest": "PRESENCE_OR_INTEREST",
  "presence or interest": "PRESENCE_OR_INTEREST",
};

// Editor's network values; "Search" alone is Google Search + Search Partners.
const NETWORK: Record<string, Array<"googleSearch" | "searchPartners" | "display">> = {
  "google search": ["googleSearch"],
  "search partners": ["searchPartners"],
  search: ["googleSearch", "searchPartners"],
  display: ["display"],
  "display network": ["display"],
  "google display network": ["display"],
};

function money(v: string): number | null {
  const n = Number(v.replace(/[$,\s]/g, ""));
  return Number.isFinite(n) ? n : null;
}

// Keyword text as Google stores it: lower-cased, single-spaced. Editor
// files sometimes carry match-type punctuation ("[x]", "\"x\"", "+x").
export function cleanKeyword(text: string): string {
  let t = text.trim();
  if ((t.startsWith("[") && t.endsWith("]")) || (t.startsWith('"') && t.endsWith('"'))) t = t.slice(1, -1);
  return t.trim().replace(/\s+/g, " ").toLowerCase();
}

// Characters Google rejects in keyword text (Help Center answer 2453981):
// @ \ ^ , = ! ` < > [ ] ( ) % | ? ; ~ — and * outside negatives.
const BAD_KEYWORD_CHARS = /[@\\^,=!`<>[\]()%|?;~]/;

const words = (s: string) => s.split(" ").filter(Boolean);

function isHttpUrl(v: string): boolean {
  try {
    const u = new URL(v);
    return (u.protocol === "https:" || u.protocol === "http:") && !!u.hostname.includes(".");
  } catch {
    return false;
  }
}

// Location column: a place name ("Kennesaw, Georgia, United States"), or a
// radius in Editor's form "(10mi:33.728536:-118.084102)" / "(20km:…)".
export function parseLocation(row: number, value: string, id: string): PlanLocation | string {
  if (id) {
    if (!/^\d+$/.test(id)) return `Location ID "${id}" isn't a number.`;
    return { row, kind: "place", name: id };
  }
  const m = value.match(/^\(\s*([\d.]+)\s*(mi|km)\s*:\s*(-?[\d.]+)\s*:\s*(-?[\d.]+)\s*\)$/i);
  if (m) {
    const radius = Number(m[1]);
    const lat = Number(m[3]);
    const lng = Number(m[4]);
    if (!(radius > 0) || !(Math.abs(lat) <= 90) || !(Math.abs(lng) <= 180)) return `Radius "${value}" isn't a valid distance and point.`;
    return { row, kind: "radius", radius, units: m[2].toLowerCase() === "mi" ? "MILES" : "KILOMETERS", lat, lng };
  }
  if (value.startsWith("(")) return `Location "${value}" looks like a radius but isn't in Editor's form "(10mi:latitude:longitude)".`;
  return { row, kind: "place", name: value };
}

const DAYS: Record<string, DayOfWeek> = {
  monday: "MONDAY",
  tuesday: "TUESDAY",
  wednesday: "WEDNESDAY",
  thursday: "THURSDAY",
  friday: "FRIDAY",
  saturday: "SATURDAY",
  sunday: "SUNDAY",
};

// Ad schedule in Editor's form: "(Monday[09:00-17:00]);(Tuesday[09:00-17:00])".
// Minutes must be :00, :15, :30 or :45; 24:00 ends a day. Bid adjustments
// ("Monday@80%[…]") aren't supported — they're refused, not dropped.
export function parseSchedule(value: string): PlanSchedule[] | string {
  const out: PlanSchedule[] = [];
  for (const part of value.split(";").map((p) => p.trim()).filter(Boolean)) {
    const m = part.match(/^\(?\s*([a-z]+)\s*(@[^\[]*)?\[\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*\]\s*\)?$/i);
    if (!m) return `Ad schedule entry "${part}" isn't in Editor's form "(Monday[09:00-17:00])".`;
    const day = DAYS[m[1].toLowerCase()];
    if (!day) return `"${m[1]}" isn't a day of the week.`;
    if (m[2]) return `Ad schedule bid adjustments ("${part}") aren't supported. Remove the @ part.`;
    const [sh, sm, eh, em] = [m[3], m[4], m[5], m[6]].map(Number);
    if (![0, 15, 30, 45].includes(sm) || ![0, 15, 30, 45].includes(em)) return `Ad schedule "${part}": minutes must be 00, 15, 30 or 45.`;
    if (sh > 23 || eh > 24 || (eh === 24 && em !== 0)) return `Ad schedule "${part}" has an hour out of range.`;
    if (eh * 60 + em <= sh * 60 + sm) return `Ad schedule "${part}" ends before it starts.`;
    const clash = out.find((o) => o.day === day && sh * 60 + sm < o.endHour * 60 + o.endMinute && o.startHour * 60 + o.startMinute < eh * 60 + em);
    if (clash) return `Ad schedule "${part}" overlaps another ${m[1]} entry.`;
    out.push({ day, startHour: sh, startMinute: sm, endHour: eh, endMinute: em });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Negative vs own keyword: a campaign or ad group negative that matches the
// exact text of one of its own keywords blocks that keyword's main search.
// Negatives match without close variants, so this is a token comparison.
// ---------------------------------------------------------------------------

export function negativeBlocks(neg: { text: string; match: MatchType }, keyword: string): boolean {
  const n = words(neg.text);
  const k = words(keyword);
  if (n.length === 0) return false;
  if (neg.match === "EXACT") return n.join(" ") === k.join(" ");
  if (neg.match === "BROAD") return n.every((w) => k.includes(w));
  for (let i = 0; i + n.length <= k.length; i++) {
    if (n.every((w, j) => k[i + j] === w)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------

export function parseBuildFile(text: string): BuildPlan {
  const issues: BuildIssue[] = [];
  const err = (row: number | null, message: string) => issues.push({ row, level: "error", message });
  const warn = (row: number | null, message: string) => issues.push({ row, level: "warning", message });
  const flag = (row: number, message: string) => issues.push({ row, level: "warning", message, flag: true });

  const table = parseDelimited(text);
  if (table.length < 2) {
    err(null, "The file has no rows under the header.");
    return { campaigns: [], issues, notes: [], rowCount: 0 };
  }
  // Editor reads headers without regard to capitals or spacing.
  const canonical = new Map([...SUPPORTED_COLUMNS].map((c) => [norm(c), c]));
  const header = table[0].map((h) => canonical.get(norm(h)) ?? h.trim());
  const seen = new Set<string>();
  for (const h of header) {
    if (h && seen.has(h)) err(1, `Column "${h}" appears twice.`);
    seen.add(h);
  }
  if (!header.includes("Campaign")) {
    err(1, 'No "Campaign" column — this doesn\'t look like a Google Ads Editor file.');
    return { campaigns: [], issues, notes: [], rowCount: table.length - 1 };
  }

  const campaigns = new Map<string, PlanCampaign>();
  const campaignKeys = new Map<string, string>(); // lower-case name -> name as written
  type Pending = { row: number; kind: Kind; get: (c: string) => string };
  const pending: Pending[] = [];

  // Unsupported columns: reported once each, with the first row using them.
  const unsupported = new Map<string, number>();

  for (let r = 1; r < table.length; r++) {
    const rowNo = r + 1;
    const cells = table[r];
    if (cells.length > header.length && cells.slice(header.length).some((c) => c.trim())) {
      err(rowNo, "This row has more cells than the header has columns.");
      continue;
    }
    const values = new Map<string, string>();
    header.forEach((h, i) => {
      const v = (cells[i] ?? "").trim();
      if (h && v) values.set(h, v);
    });
    for (const h of values.keys()) {
      if (!SUPPORTED_COLUMNS.has(h) && !unsupported.has(h)) unsupported.set(h, rowNo);
    }
    const get = (c: string) => values.get(c) ?? "";
    if (!get("Campaign")) {
      err(rowNo, "No campaign name on this row.");
      continue;
    }
    // Which entity the row describes: the deepest one it names.
    const kind: Kind = get("Keyword") || get("Criterion Type")
      ? "keyword"
      : get("Ad type")
        ? "ad"
        : get("Location") || get("Location ID")
          ? "location"
          : get("Ad Group")
            ? "adGroup"
            : "campaign";
    // A row that also sets another entity's columns is ambiguous — Editor
    // reads these one entity per row, and we won't guess which was meant.
    const allowed = new Set(["Campaign", "Ad Group", ...KIND_COLS[kind]]);
    if (kind === "location" || kind === "campaign") allowed.delete("Ad Group");
    const stray = [...values.keys()].filter((h) => SUPPORTED_COLUMNS.has(h) && !allowed.has(h));
    if (stray.length) {
      err(rowNo, `This row is ${KIND_LABEL[kind]} but also fills ${stray.map((s) => `"${s}"`).join(", ")}. Put each on its own row.`);
      continue;
    }
    pending.push({ row: rowNo, kind, get });
  }

  for (const [col, row] of unsupported) {
    err(row, `Column "${col}" isn't supported by the builder yet, so its values aren't built — set them in Google Ads.`);
  }

  // Pass 1: campaigns.
  for (const p of pending.filter((x) => x.kind === "campaign")) {
    const { row, get } = p;
    const name = get("Campaign");
    const key = name.toLowerCase();
    if (campaignKeys.has(key)) {
      err(row, campaignKeys.get(key) === name
        ? `Campaign "${name}" has settings on more than one row.`
        : `Campaign "${name}" differs only in capitals from "${campaignKeys.get(key)}".`);
      continue;
    }
    campaignKeys.set(key, name);
    if (name.length > LIMITS.campaignName) err(row, `Campaign name is over ${LIMITS.campaignName} characters.`);

    const type = norm(get("Campaign Type"));
    if (type !== "search") err(row, `Campaign type "${get("Campaign Type") || "(blank)"}" — the builder only creates Search campaigns.`);

    const networks = { googleSearch: false, searchPartners: false, display: false };
    const netRaw = get("Networks");
    if (!netRaw) err(row, "Networks is blank. Use \"Google search\" (optionally with \"Search Partners\").");
    for (const part of netRaw.split(";").map(norm).filter(Boolean)) {
      const ks = NETWORK[part];
      if (!ks) err(row, `Unknown network "${part}".`);
      else for (const k of ks) networks[k] = true;
    }
    if (netRaw && !networks.googleSearch) err(row, "Networks must include \"Google search\".");

    const budget = money(get("Budget"));
    if (budget === null || budget <= 0) err(row, `Budget "${get("Budget") || "(blank)"}" isn't a positive amount.`);
    const btype = norm(get("Budget type"));
    if (btype !== "daily") err(row, `Budget type "${get("Budget type") || "(blank)"}" — only Daily budgets are supported.`);

    const bidding = BIDDING[norm(get("Bid Strategy Type"))];
    if (!bidding) err(row, `Bid strategy "${get("Bid Strategy Type") || "(blank)"}" isn't supported. Use Maximize conversions, Maximize clicks or Manual CPC.`);

    const languages = get("Languages").split(";").map((s) => s.trim()).filter(Boolean);
    if (languages.length === 0) err(row, "Languages is blank.");

    const pos = GEO_TYPE[norm(get("Targeting method") || "Location of presence")];
    if (!pos) err(row, `Targeting method "${get("Targeting method")}" isn't recognised.`);
    const neg = GEO_TYPE[norm(get("Exclusion method") || "Location of presence")];
    if (!neg) err(row, `Exclusion method "${get("Exclusion method")}" isn't recognised.`);
    if (!get("Targeting method")) warn(row, "Targeting method is blank — using Location of presence.");

    // The campaign-wide broad match setting is gone from the API (Google
    // rejects it); "Off" is what a new campaign already is.
    const bm = norm(get("Broad match keywords") || "off");
    if (bm === "on") err(row, "Broad match keywords: On can't be set through the API any more. Use broad match keywords instead, or turn it on in Google Ads after the build.");
    else if (bm !== "off") err(row, `Broad match keywords "${get("Broad match keywords")}" — use Off.`);

    let schedule: PlanSchedule[] = [];
    if (get("Ad Schedule")) {
      const parsed = parseSchedule(get("Ad Schedule"));
      if (typeof parsed === "string") err(row, parsed);
      else schedule = parsed;
    }

    const suffix = get("Final URL suffix");
    if (suffix.startsWith("?")) err(row, "Final URL suffix must not start with \"?\".");
    if (/\s/.test(suffix)) err(row, "Final URL suffix contains a space.");

    const st = status(get("Campaign Status"));
    if (!st) err(row, `Campaign status "${get("Campaign Status")}" isn't recognised.`);

    campaigns.set(name, {
      row,
      name,
      budget: budget ?? 0,
      networks,
      bidding: bidding ?? "MAXIMIZE_CONVERSIONS",
      languages,
      positiveGeo: pos ?? "PRESENCE",
      negativeGeo: neg ?? "PRESENCE",
      finalUrlSuffix: suffix,
      schedule,
      fileStatus: st ?? "PAUSED",
      locations: [],
      negatives: [],
      adGroups: [],
    });
  }

  const campaignFor = (row: number, name: string): PlanCampaign | null => {
    const c = campaigns.get(name);
    if (c) return c;
    const other = campaignKeys.get(name.toLowerCase());
    err(row, other
      ? `Campaign "${name}" differs only in capitals from "${other}".`
      : `Campaign "${name}" has no campaign settings row — the builder only creates new campaigns, so every campaign needs one.`);
    return null;
  };

  // Pass 2: ad groups.
  for (const p of pending.filter((x) => x.kind === "adGroup")) {
    const { row, get } = p;
    const c = campaignFor(row, get("Campaign"));
    if (!c) continue;
    const name = get("Ad Group");
    const dup = c.adGroups.find((g) => g.name.toLowerCase() === name.toLowerCase());
    if (dup) {
      err(row, `Ad group "${name}" appears twice in "${c.name}" (also row ${dup.row}).`);
      continue;
    }
    if (name.length > LIMITS.adGroupName) err(row, `Ad group name is over ${LIMITS.adGroupName} characters.`);
    const type = norm(get("Ad Group Type") || "standard");
    if (type !== "standard" && type !== "default") err(row, `Ad group type "${get("Ad Group Type")}" — only Standard ad groups are supported.`);
    const st = status(get("Ad Group Status"));
    if (!st) err(row, `Ad group status "${get("Ad Group Status")}" isn't recognised.`);
    let maxCpc: number | null = null;
    if (get("Max CPC")) {
      maxCpc = money(get("Max CPC"));
      if (maxCpc === null || maxCpc <= 0) err(row, `Max CPC "${get("Max CPC")}" isn't a positive amount.`);
      else if (c.bidding !== "MANUAL_CPC") {
        warn(row, `Max CPC is ignored: "${c.name}" uses ${c.bidding === "MAXIMIZE_CONVERSIONS" ? "Maximize conversions" : "Maximize clicks"}, which sets its own bids.`);
        maxCpc = null;
      }
    } else if (c.bidding === "MANUAL_CPC") {
      err(row, `Ad group "${name}" needs a Max CPC — "${c.name}" uses Manual CPC.`);
    }
    c.adGroups.push({ row, name, status: st ?? "ENABLED", maxCpc, keywords: [], negatives: [], ads: [] });
  }

  const adGroupFor = (row: number, c: PlanCampaign, name: string): PlanAdGroup | null => {
    const g = c.adGroups.find((x) => x.name === name);
    if (g) return g;
    err(row, `Ad group "${name}" in "${c.name}" has no ad group row. Add one so its settings aren't guessed.`);
    return null;
  };

  // Pass 3: locations, keywords, ads.
  for (const p of pending.filter((x) => x.kind !== "campaign" && x.kind !== "adGroup")) {
    const { row, get, kind } = p;
    const c = campaignFor(row, get("Campaign"));
    if (!c) continue;

    if (kind === "location") {
      const loc = parseLocation(row, get("Location"), get("Location ID"));
      if (typeof loc === "string") {
        err(row, loc);
        continue;
      }
      const key = (l: PlanLocation) => (l.kind === "place" ? `p:${norm(l.name)}` : `r:${l.radius}${l.units}:${l.lat}:${l.lng}`);
      if (c.locations.some((l) => key(l) === key(loc))) warn(row, `A location is listed twice for "${c.name}"; added once.`);
      else c.locations.push(loc);
      continue;
    }

    if (kind === "keyword") {
      const crit = CRITERION[norm(get("Criterion Type"))];
      const text = cleanKeyword(get("Keyword"));
      if (!crit) {
        err(row, `Criterion type "${get("Criterion Type") || "(blank)"}" isn't recognised.`);
        continue;
      }
      if (!text) {
        err(row, "Keyword is blank.");
        continue;
      }
      if (text.length > LIMITS.keywordChars) err(row, `Keyword "${text}" is over ${LIMITS.keywordChars} characters.`);
      if (words(text).length > LIMITS.keywordWords) err(row, `Keyword "${text}" has more than ${LIMITS.keywordWords} words.`);
      if (BAD_KEYWORD_CHARS.test(text)) err(row, `Keyword "${text}" contains a character Google doesn't allow in keywords.`);
      if (!crit.negative && text.includes("*")) err(row, `Keyword "${text}" contains "*", which Google only allows in negatives.`);
      const st = status(get("Status"));
      if (!st) err(row, `Status "${get("Status")}" isn't recognised.`);
      const adGroupName = get("Ad Group");
      if (crit.negative) {
        const list = adGroupName ? adGroupFor(row, c, adGroupName)?.negatives : c.negatives;
        if (!list) continue;
        if (list.some((n) => n.text === text && n.match === crit.match)) {
          warn(row, `Negative "${text}" (${crit.match.toLowerCase()}) is listed twice; added once.`);
          continue;
        }
        list.push({ row, text, match: crit.match });
      } else {
        if (!adGroupName) {
          err(row, `Keyword "${text}" has no ad group. Only negative keywords can sit at campaign level.`);
          continue;
        }
        const g = adGroupFor(row, c, adGroupName);
        if (!g) continue;
        if (g.keywords.some((k) => k.text === text && k.match === crit.match)) {
          warn(row, `Keyword "${text}" (${crit.match.toLowerCase()}) is listed twice in "${g.name}"; added once.`);
          continue;
        }
        g.keywords.push({ row, text, match: crit.match, status: st ?? "ENABLED" });
      }
      continue;
    }

    // Ad
    const adGroupName = get("Ad Group");
    if (!adGroupName) {
      err(row, "This ad has no ad group.");
      continue;
    }
    const g = adGroupFor(row, c, adGroupName);
    if (!g) continue;
    if (norm(get("Ad type")) !== "responsive search ad") {
      err(row, `Ad type "${get("Ad type")}" — only Responsive search ads are supported.`);
      continue;
    }
    const finalUrl = get("Final URL");
    if (!finalUrl) err(row, "Ad has no Final URL.");
    else if (!isHttpUrl(finalUrl)) err(row, `Final URL "${finalUrl}" isn't a valid web address.`);
    const path1 = get("Path 1");
    const path2 = get("Path 2");
    if (path1.length > LIMITS.path) err(row, `Path 1 "${path1}" is over ${LIMITS.path} characters.`);
    if (path2.length > LIMITS.path) err(row, `Path 2 "${path2}" is over ${LIMITS.path} characters.`);
    if (path2 && !path1) err(row, "Path 2 is set but Path 1 is blank.");

    const assets = (cols: string[], max: number, maxPin: number, label: string): PlanAsset[] => {
      const out: PlanAsset[] = [];
      for (const col of cols) {
        const t = get(col);
        const posRaw = get(`${col} position`);
        if (!t) {
          if (posRaw) err(row, `${col} position is set but ${col} is blank.`);
          continue;
        }
        if (t.length > max) err(row, `${col} "${t}" is ${t.length} characters (max ${max}).`);
        let pin: number | null = null;
        if (posRaw) {
          const n = Number(posRaw);
          if (!Number.isInteger(n) || n < 1 || n > maxPin) err(row, `${col} position "${posRaw}" — use 1 to ${maxPin}, or leave it blank.`);
          else pin = n;
        }
        if (out.some((a) => a.text.toLowerCase() === t.toLowerCase())) err(row, `${label} "${t}" is used twice in this ad.`);
        out.push({ text: t, pin });
      }
      return out;
    };
    const headlines = assets(HEADLINE_COLS, LIMITS.headline, 3, "Headline");
    const descriptions = assets(DESCRIPTION_COLS, LIMITS.description, 2, "Description");
    if (headlines.length < LIMITS.minHeadlines) err(row, `Ad has ${headlines.length} headlines — at least ${LIMITS.minHeadlines} are needed.`);
    if (descriptions.length < LIMITS.minDescriptions) err(row, `Ad has ${descriptions.length} descriptions — at least ${LIMITS.minDescriptions} are needed.`);
    // An ad always shows headline positions 1–2 and description position 1.
    // When every asset is pinned, those positions must each have one.
    const uncovered = (list: PlanAsset[], required: number[]) =>
      list.length > 0 && list.every((a) => a.pin !== null)
        ? required.filter((p) => !list.some((a) => a.pin === p))
        : [];
    const hGap = uncovered(headlines, [1, 2]);
    if (hGap.length) err(row, `Every headline is pinned, but none to position ${hGap.join(" or ")}, so the ad can't fill it.`);
    const dGap = uncovered(descriptions, [1]);
    if (dGap.length) err(row, "Every description is pinned, but none to position 1, so the ad can't fill it.");
    const st = status(get("Status"));
    if (!st) err(row, `Status "${get("Status")}" isn't recognised.`);
    g.ads.push({ row, finalUrl, path1, path2, headlines, descriptions, status: st ?? "ENABLED" });
  }

  // Whole-plan checks.
  if (campaigns.size === 0 && !issues.some((i) => i.level === "error")) err(null, "The file has no campaign settings rows.");
  const domains = new Set<string>();
  for (const c of campaigns.values()) {
    if (c.fileStatus === "ENABLED") warn(c.row, `"${c.name}" is Enabled in the file — it will be created Paused.`);
    if (c.locations.length === 0) err(c.row, `"${c.name}" has no locations. Without one it would target every country.`);
    if (c.adGroups.length === 0) flag(c.row, `"${c.name}" has no ad groups.`);
    if (c.networks.display) warn(c.row, `"${c.name}" includes the Display Network.`);
    for (const g of c.adGroups) {
      if (g.keywords.length === 0) flag(g.row, `Ad group "${g.name}" has no keywords.`);
      if (g.ads.length === 0) flag(g.row, `Ad group "${g.name}" has no ads, so it can't serve.`);
      const enabledAds = g.ads.filter((a) => a.status === "ENABLED").length;
      if (enabledAds > LIMITS.enabledAdsPerAdGroup) {
        err(g.row, `Ad group "${g.name}" has ${enabledAds} enabled responsive search ads — Google allows ${LIMITS.enabledAdsPerAdGroup}.`);
      }
      for (const a of g.ads) {
        try {
          domains.add(new URL(a.finalUrl).hostname.replace(/^www\./, ""));
        } catch {
          /* reported above */
        }
      }
      for (const k of g.keywords) {
        const blocker = [...c.negatives, ...g.negatives].find((n) => negativeBlocks(n, k.text));
        if (blocker) {
          flag(k.row, `Keyword "${k.text}" in "${g.name}" is blocked by the negative "${blocker.text}" (${blocker.match.toLowerCase()}, row ${blocker.row}).`);
        }
      }
    }
  }
  if (domains.size > 1) warn(null, `Ads point to more than one website: ${[...domains].join(", ")}.`);

  // The same keyword (text and match type) in more than one ad group: the
  // ad groups bid against each other for that search, and Google picks
  // which one serves.
  const notes: PlanNote[] = [];
  const where = new Map<string, Array<{ row: number; campaign: string; adGroup: string }>>();
  for (const c of campaigns.values()) {
    for (const g of c.adGroups) {
      for (const k of g.keywords) {
        const key = `${k.match}|${k.text}`;
        where.set(key, [...(where.get(key) ?? []), { row: k.row, campaign: c.name, adGroup: g.name }]);
      }
    }
  }
  const dupes = [...where.entries()].filter(([, v]) => v.length > 1);
  if (dupes.length) {
    const fmt = (key: string) => {
      const [match, text] = key.split("|");
      return match === "EXACT" ? `[${text}]` : match === "PHRASE" ? `"${text}"` : text;
    };
    notes.push({
      row: null,
      title: `${dupes.length} keyword${dupes.length === 1 ? " is" : "s are"} in more than one ad group`,
      detail: dupes
        .slice(0, 12)
        .map(([key, v]) => `${fmt(key)}: ${v.map((x) => (v.every((y) => y.campaign === x.campaign) ? x.adGroup : `${x.campaign} › ${x.adGroup}`)).join(", ")}`)
        .join(" · ") + (dupes.length > 12 ? ` · and ${dupes.length - 12} more` : "") + ". Those ad groups compete for the same searches; Google picks which one serves.",
    });
  }

  issues.sort((a, b) => (a.level === b.level ? (a.row ?? 0) - (b.row ?? 0) : a.level === "error" ? -1 : 1));
  return { campaigns: [...campaigns.values()], issues, notes, rowCount: table.length - 1 };
}

export const hasErrors = (plan: { issues: BuildIssue[] }) => plan.issues.some((i) => i.level === "error");

export function planCounts(plan: BuildPlan) {
  let adGroups = 0, keywords = 0, negatives = 0, ads = 0, locations = 0;
  for (const c of plan.campaigns) {
    negatives += c.negatives.length;
    locations += c.locations.length;
    for (const g of c.adGroups) {
      adGroups++;
      keywords += g.keywords.length;
      negatives += g.negatives.length;
      ads += g.ads.length;
    }
  }
  return { campaigns: plan.campaigns.length, adGroups, keywords, negatives, ads, locations };
}

// ---------------------------------------------------------------------------
// What gets built
//
// "all" (default): everything Google accepts. A row with an error is left
// out; flagged items (Google accepts them, but they're probably wrong) are
// built and listed to fix before enabling.
// "clean": flagged items are left out too, and anything left empty by that
// (an ad group with no keywords or ads, a campaign with no ad groups).
//
// Either way, a campaign with an error on its own row is left out whole —
// nothing is built with a wrong campaign setting — and so is one that loses
// all its locations (it would target every country). A column the builder
// doesn't handle only loses its values. Mutates the plan; what it leaves
// out because of a cascade is added to the issues.
// ---------------------------------------------------------------------------

export type BuildMode = "all" | "clean";

// A problem that stops the whole file (nothing can be built from it).
export const fileBlocked = (plan: BuildPlan) =>
  plan.campaigns.length === 0 || plan.issues.some((i) => i.level === "error" && (i.row === null || i.row === 1));

export function prunePlan(plan: BuildPlan, mode: BuildMode): void {
  const out = new Set(
    plan.issues
      .filter((i) => (i.level === "error" && !i.message.startsWith('Column "')) || (mode === "clean" && i.flag))
      .map((i) => i.row),
  );
  const leftOut = (row: number, message: string) => plan.issues.push({ row, level: "error", message });
  plan.campaigns = plan.campaigns.filter((c) => {
    if (out.has(c.row)) return false;
    const hadLocations = c.locations.length > 0;
    c.locations = c.locations.filter((x) => !out.has(x.row));
    if (hadLocations && c.locations.length === 0) {
      leftOut(c.row, `"${c.name}" isn't built: none of its locations could be used, and without one it would target every country.`);
      return false;
    }
    c.negatives = c.negatives.filter((x) => !out.has(x.row));
    c.adGroups = c.adGroups.filter((g) => {
      if (out.has(g.row)) return false;
      g.keywords = g.keywords.filter((x) => !out.has(x.row));
      g.negatives = g.negatives.filter((x) => !out.has(x.row));
      g.ads = g.ads.filter((x) => !out.has(x.row));
      if (mode === "clean" && (g.keywords.length === 0 || g.ads.length === 0)) {
        leftOut(g.row, `Ad group "${g.name}" isn't built: after leaving out flagged items it has no ${g.keywords.length === 0 ? "keywords" : "ads"}.`);
        return false;
      }
      return true;
    });
    if (mode === "clean" && c.adGroups.length === 0) {
      leftOut(c.row, `"${c.name}" isn't built: after leaving out flagged items it has no ad groups.`);
      return false;
    }
    return true;
  });
}
