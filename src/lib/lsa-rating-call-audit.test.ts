import { describe, expect, it, vi } from "vitest";

vi.mock("./db/client", () => ({ db: {} }));
vi.mock("./google-ads", () => ({ getCustomer: vi.fn() }));
vi.mock("./lsa-lead-rating", () => ({ fetchCallrailCalls: vi.fn() }));

import {
  findCallsByExcerpt,
  digits10,
  shiftIsoDate,
  toCsv,
  EXCERPT_LENGTH,
  type AuditCall,
  type AuditRow,
} from "./lsa-rating-call-audit";

function call(id: string, transcription: string | null, extra: Partial<AuditCall> = {}): AuditCall {
  return {
    id,
    startTime: "2026-10-19T12:07:00.000-04:00",
    trackerName: "LSA 9593 Roswell",
    customerPhone: "+14782933806",
    customerName: null,
    durationSec: 177,
    transcription,
    ...extra,
  };
}

describe("findCallsByExcerpt", () => {
  // The real case: two calls in the same minute, different callers. Time
  // can't tell them apart; the stored excerpt can.
  const pablo = "Agent: Thank you for calling the Weinstein Firm. ".repeat(20);
  const other = "Agent: Weinstein Firm, how can I help? Caller: I was in a wreck. ".repeat(20);
  const calls = [
    call("CAL_pablo", pablo),
    call("CAL_main", other, { trackerName: "Main Number Forwarding", customerPhone: "+14782348170" }),
  ];

  it("finds the call whose transcript starts with the stored excerpt", () => {
    const hits = findCallsByExcerpt(pablo.slice(0, EXCERPT_LENGTH), calls);
    expect(hits.map((c) => c.id)).toEqual(["CAL_pablo"]);
  });

  it("ignores whitespace differences from storage", () => {
    const stored = pablo.slice(0, EXCERPT_LENGTH).replace(/ /g, "  ") + "\n";
    expect(findCallsByExcerpt(stored, calls).map((c) => c.id)).toEqual(["CAL_pablo"]);
  });

  it("does not match a call that merely shares an opening line", () => {
    const sameOpening = "Agent: Thank you for calling the Weinstein Firm. Caller: something else entirely";
    expect(findCallsByExcerpt(pablo.slice(0, EXCERPT_LENGTH), [call("x", sameOpening)])).toEqual([]);
  });

  it("returns every match when two calls share a transcript", () => {
    const robo = "Caller: Press one to lower your rate.";
    const hits = findCallsByExcerpt(robo, [call("a", robo), call("b", robo)]);
    expect(hits).toHaveLength(2);
  });

  it("matches a short transcript stored whole", () => {
    const short = "Agent: Hello? Hello?";
    expect(findCallsByExcerpt(short, [call("s", short)])).toHaveLength(1);
  });

  it("never matches an empty excerpt or an untranscribed call", () => {
    expect(findCallsByExcerpt("", calls)).toEqual([]);
    expect(findCallsByExcerpt("anything", [call("n", null)])).toEqual([]);
  });
});

describe("digits10", () => {
  it("normalises formatted and E.164 numbers to the same ten digits", () => {
    expect(digits10("+14782348170")).toBe("4782348170");
    expect(digits10("478-234-8170")).toBe("4782348170");
  });
  it("rejects short or empty values", () => {
    expect(digits10("12345")).toBeNull();
    expect(digits10(null)).toBeNull();
  });
});

describe("shiftIsoDate", () => {
  it("crosses month and year boundaries", () => {
    expect(shiftIsoDate("2026-11-01", -1)).toBe("2026-10-31");
    expect(shiftIsoDate("2026-12-31", 1)).toBe("2027-01-01");
  });
});

describe("toCsv", () => {
  it("quotes cells with commas, quotes and newlines, and leaves nulls empty", () => {
    const row = {
      client: 'Smith, "Jones" & Co',
      leadId: "1",
      leadCreated: null,
      leadType: "PHONE_CALL",
      rating: "SATISFIED",
      reason: null,
      submittedAt: "2026-10-19T16:20:47.616Z",
      evidence: "call_transcript",
      googleContactName: "A\nB",
      googleContactPhone: null,
      callFound: "exact",
      callId: "CAL1",
      callStart: null,
      callTracker: null,
      callerPhone: "+14782933806",
      callerIdName: null,
      callDurationSec: 177,
      sameNumberAsGoogle: false,
    } satisfies AuditRow;
    const csv = toCsv([row]);
    const cut = csv.indexOf("\n");
    const header = csv.slice(0, cut);
    const line = csv.slice(cut + 1);
    expect(header.startsWith("client,leadId,")).toBe(true);
    expect(line.startsWith('"Smith, ""Jones"" & Co",1,,PHONE_CALL,SATISFIED,,')).toBe(true);
    expect(line).toContain('"A\nB"');
    expect(line).toContain(",false,CAL1");
  });
});

describe("mapLimit", () => {
  it("visits every item and never exceeds the limit", async () => {
    const { mapLimit } = await import("./lsa-rating-call-audit");
    let inFlight = 0;
    let peak = 0;
    const seen: number[] = [];
    await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      seen.push(n);
      inFlight -= 1;
    });
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(peak).toBeLessThanOrEqual(3);
  });
});
