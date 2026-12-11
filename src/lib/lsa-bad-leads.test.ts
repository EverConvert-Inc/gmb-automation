import { describe, expect, it, vi } from "vitest";

vi.mock("./db/client", () => ({ db: {} }));

import { badLeadsCsv, matchCall, matchText, type BadLeadRow, type Conversation, type GoogleLead } from "./lsa-bad-leads";

const lead = (id: string, type = "PHONE_CALL"): GoogleLead => ({
  id,
  type,
  createdAt: "2026-12-03 10:00:00",
  status: "ACTIVE",
  charged: true,
  feedbackSubmitted: false,
});
const T0 = Date.parse("2026-12-03T15:00:00Z");
const s = (sec: number) => T0 + sec * 1000;
const conv = (over: Partial<Conversation> & { lead: GoogleLead }): Conversation => ({
  phone: "9195550100",
  channel: "PHONE_CALL",
  consumer: true,
  at: T0,
  lengthSec: 54,
  text: null,
  ...over,
});

describe("matchCall", () => {
  it("matches on same number, ~10s after Google, CallRail ~6s longer (live pattern)", () => {
    const m = matchCall({ at: s(11), phone: "9195550100", lengthSec: 60 }, [conv({ lead: lead("L1") })]);
    expect(m).toMatchObject({ kind: "matched", lead: { id: "L1" }, gapSec: 11, lengthDiffSec: 6 });
  });

  it("never matches a different number, however close in time", () => {
    const m = matchCall({ at: s(10), phone: "9195550199", lengthSec: 60 }, [conv({ lead: lead("L1") })]);
    expect(m).toEqual({ kind: "not_in_google" });
  });

  it("gives no ID when the number matches but the length doesn't", () => {
    const m = matchCall({ at: s(10), phone: "9195550100", lengthSec: 300 }, [conv({ lead: lead("L1") })]);
    expect(m.kind).toBe("check");
  });

  it("tells a quick redial from the first call by length", () => {
    const first = conv({ lead: lead("L1"), at: s(0), lengthSec: 4 });
    const redial = conv({ lead: lead("L1"), at: s(20), lengthSec: 52 });
    expect(matchCall({ at: s(10), phone: "9195550100", lengthSec: 10 }, [first, redial])).toMatchObject({ kind: "matched", gapSec: 10 });
    expect(matchCall({ at: s(30), phone: "9195550100", lengthSec: 58 }, [first, redial])).toMatchObject({ kind: "matched", gapSec: 10 });
  });

  it("gives no ID when two Google calls from the number fit equally", () => {
    const a = conv({ lead: lead("L1"), at: s(0) });
    const b = conv({ lead: lead("L2"), at: s(5) });
    expect(matchCall({ at: s(12), phone: "9195550100", lengthSec: 60 }, [a, b]).kind).toBe("check");
  });

  it("gives the lead when several of the number's calls fit but all sit on one lead", () => {
    const a = conv({ lead: lead("L1"), at: s(0) });
    const b = conv({ lead: lead("L1"), at: s(5) });
    expect(matchCall({ at: s(12), phone: "9195550100", lengthSec: 60 }, [a, b])).toMatchObject({ kind: "matched", lead: { id: "L1" }, gapSec: 7 });
  });

  it("says check by hand, with no ID, when Google's lead at that moment has no number", () => {
    const m = matchCall({ at: s(10), phone: "9195550100", lengthSec: 60 }, [conv({ lead: lead("L1"), phone: null })]);
    expect(m.kind).toBe("check");
  });

  it("says not in Google only when the number is on no Google lead within a day", () => {
    const sameDayOtherTime = conv({ lead: lead("L1"), at: s(-3 * 3600) });
    expect(matchCall({ at: s(10), phone: "9195550100", lengthSec: 60 }, [sameDayOtherTime]).kind).toBe("check");
    const twoDaysAway = conv({ lead: lead("L1"), at: s(-2 * 86_400) });
    expect(matchCall({ at: s(10), phone: "9195550100", lengthSec: 60 }, [twoDaysAway])).toEqual({ kind: "not_in_google" });
  });

  it("ignores message conversations and calls with no number", () => {
    // The number is on a Google lead (a message) the same day: not a call match, and not "not in Google".
    expect(matchCall({ at: s(10), phone: "9195550100", lengthSec: 60 }, [conv({ lead: lead("M1", "MESSAGE"), channel: "MESSAGE" })]).kind).toBe("check");
    expect(matchCall({ at: s(10), phone: null, lengthSec: 60 }, [conv({ lead: lead("L1") })])).toEqual({ kind: "no_number" });
  });

  it("is an hour off if Google's clock were read in the wrong zone — times here are real instants", () => {
    // A Central account's 9:00 is Eastern's 10:00: same instant, gap 10s.
    const m = matchCall({ at: s(10), phone: "9195550100", lengthSec: 60 }, [conv({ lead: lead("L1"), at: s(0) })]);
    expect(m.kind).toBe("matched");
    expect(matchCall({ at: s(3610), phone: "9195550100", lengthSec: 60 }, [conv({ lead: lead("L1"), at: s(0) })]).kind).toBe("check");
  });
});

describe("matchText", () => {
  it("matches the customer's message on the same number", () => {
    const m = matchText({ phone: "9195550100", sender: "Google Local Services Ads", inboundAt: [s(14)], inboundText: [] }, [conv({ lead: lead("M1", "MESSAGE"), channel: "MESSAGE" })]);
    expect(m).toMatchObject({ kind: "matched", lead: { id: "M1" }, gapSec: 14 });
  });

  it("ignores the firm's own messages and other numbers", () => {
    const firm = conv({ lead: lead("M1", "MESSAGE"), channel: "MESSAGE", consumer: false });
    const other = conv({ lead: lead("M2", "MESSAGE"), channel: "SMS", phone: "9195550199" });
    expect(matchText({ phone: "9195550100", sender: "Google Local Services Ads", inboundAt: [s(14)], inboundText: [] }, [firm, other]).kind).not.toBe("matched");
  });

  it("says check by hand, with no ID, when Google's message lead has no number", () => {
    const m = matchText({ phone: "9195550100", sender: "Google Local Services Ads", inboundAt: [s(10)], inboundText: [] }, [conv({ lead: lead("M1", "MESSAGE"), channel: "MESSAGE", phone: null })]);
    expect(m.kind).toBe("check");
  });

  const relay = "Google Local Services Ads";
  const said = "My boyfriend is a very violent person and I need help";

  it("matches a message-only customer when Google's whole message is inside CallRail's (live pattern)", () => {
    const g = conv({ lead: lead("M1", "MESSAGE"), channel: "MESSAGE", phone: null, text: said });
    const m = matchText(
      {
        phone: "6692543844", // Google's relay number, not stored on this lead
        sender: relay,
        inboundAt: [s(10), s(12)],
        inboundText: ["This customer requested only message replies (no calls).", `New message: ${said}\n\nReply here or via your LSA dashboard`],
      },
      [g],
    );
    expect(m).toMatchObject({ kind: "matched", lead: { id: "M1" }, via: "text" });
  });

  it("never matches text that is only mostly the same", () => {
    const g = conv({ lead: lead("M1", "MESSAGE"), channel: "MESSAGE", phone: null, text: said });
    const m = matchText({ phone: "6692543844", sender: relay, inboundAt: [s(10)], inboundText: ["My boyfriend is a violent person and I need help"] }, [g]);
    expect(m.kind).not.toBe("matched");
  });

  it("never matches by text unless the text came through Google's relay", () => {
    const g = conv({ lead: lead("M1", "MESSAGE"), channel: "MESSAGE", phone: null, text: said });
    const m = matchText({ phone: "7065550100", sender: "WIRELESS CALLER", inboundAt: [s(10)], inboundText: [said] }, [g]);
    expect(m.kind).not.toBe("matched");
  });

  it("never matches a text too short to be unique", () => {
    const g = conv({ lead: lead("M1", "MESSAGE"), channel: "MESSAGE", phone: null, text: "need help" });
    expect(matchText({ phone: "6692543844", sender: relay, inboundAt: [s(10)], inboundText: ["need help"] }, [g]).kind).not.toBe("matched");
  });

  it("gives no ID when the exact text fits two leads", () => {
    const a = conv({ lead: lead("M1", "MESSAGE"), channel: "MESSAGE", phone: null, text: said, at: s(0) });
    const b = conv({ lead: lead("M2", "MESSAGE"), channel: "MESSAGE", phone: null, text: said, at: s(5) });
    expect(matchText({ phone: "6692543844", sender: relay, inboundAt: [s(12)], inboundText: [said] }, [a, b]).kind).toBe("check");
  });

  it("gives no ID when the number's messages sit on two leads", () => {
    const a = conv({ lead: lead("M1", "MESSAGE"), channel: "MESSAGE", at: s(0) });
    const b = conv({ lead: lead("M2", "MESSAGE"), channel: "SMS", at: s(30) });
    expect(matchText({ phone: "9195550100", sender: "Google Local Services Ads", inboundAt: [s(10), s(40)], inboundText: [] }, [a, b]).kind).toBe("check");
  });
});

describe("badLeadsCsv", () => {
  const base: Omit<BadLeadRow, "match" | "callrailId"> = {
    client: "Acme Law",
    customerId: "1234567890",
    kind: "Call",
    at: "2026-12-03 10:00:11",
    tracker: "LSA 4848 Raleigh",
    customerPhone: "9195550100",
    durationSec: 60,
    tags: ["Bad Lead", "Spam"],
  };
  const report = {
    rows: [
      { ...base, callrailId: "CAL1", match: { kind: "matched" as const, lead: lead("4800001"), gapSec: 11, lengthDiffSec: 6, via: "number" as const } },
      { ...base, callrailId: "CAL2", match: { kind: "check" as const, reason: "2 Google calls from this number fit" } },
      { ...base, callrailId: "CAL3", match: { kind: "not_in_google" as const } },
    ],
    errors: [{ client: "Beta Law", error: "CallRail 500" }],
  };

  it("by default has Google's columns, one Type, and every Bad Lead row", () => {
    const csv = badLeadsCsv(report).split("\r\n");
    expect(csv[0]).toBe("Client,Google Ads account ID,Lead ID,Date & time,Type,Caller number,Charged");
    expect(csv[1]).toBe("Acme Law,1234567890,4800001,2026-12-03 10:00:11,Call,(919) 555-0100,Yes");
    // No lead in Google: still in the file, with the number and time to find it.
    expect(csv[2]).toBe("Acme Law,1234567890,,2026-12-03 10:00:11,Call,(919) 555-0100,");
    // On no Google lead within a day: says so in the Lead ID column.
    expect(csv[3]).toBe("Acme Law,1234567890,Not in Google LSA — checked by API,2026-12-03 10:00:11,Call,(919) 555-0100,");
    expect(csv.join("\n")).not.toContain("Beta Law"); // failed clients go to the button, not Google's file
  });

  it("adds picked internal columns in fixed order, and can keep only rows with a lead ID", () => {
    const csv = badLeadsCsv(report, { columns: ["match", "lead_id", "feedback"], onlyWithLeadId: true }).split("\r\n");
    expect(csv[0]).toBe("Lead ID,Feedback already sent,How it was matched");
    expect(csv[1]).toContain("4800001,No,");
    expect(csv).toHaveLength(3);
  });
});
