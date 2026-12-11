import { describe, expect, it, vi } from "vitest";

vi.mock("./db/client", () => ({ db: {} }));

import { badLeadsCsv, matchToLeads, type BadLeadRow, type GoogleLead, type MatchItem } from "./lsa-bad-leads";
import { epochLocal } from "./lsa-lead-rating";

const lead = (id: string, type: string, createdAt: string): GoogleLead & { epoch: number } => ({
  id,
  type,
  createdAt,
  status: "ACTIVE",
  charged: true,
  feedbackSubmitted: false,
  epoch: epochLocal(createdAt)!,
});
const item = (key: string, at: string, phone: string | null, group = key): MatchItem => ({ key, group, epoch: epochLocal(at)!, phone });

describe("matchToLeads", () => {
  it("matches a call logged 0–30s after Google created the phone lead (live: 9–22s)", () => {
    const m = matchToLeads([item("CAL1", "2026-12-03 10:00:10", "9195550100")], [lead("L1", "PHONE_CALL", "2026-12-03 10:00:00")], "PHONE_CALL");
    expect(m.get("CAL1")).toMatchObject({ lead: { id: "L1" }, match: "matched" });
  });

  it("never matches a call logged before the lead, or more than 30s after it", () => {
    const leads = [lead("L1", "PHONE_CALL", "2026-12-03 10:00:00")];
    const m = matchToLeads([item("EARLY", "2026-12-03 09:59:55", "1"), item("LATE", "2026-12-03 10:00:31", "2")], leads, "PHONE_CALL");
    expect(m.get("EARLY")).toEqual({ lead: null, match: "no_lead" });
    expect(m.get("LATE")).toEqual({ lead: null, match: "no_lead" });
  });

  it("gives no ID when two different callers sit in the lead's window", () => {
    const m = matchToLeads(
      [item("CAL1", "2026-12-03 10:00:10", "9195550100"), item("CAL2", "2026-12-03 10:00:20", "9195550199")],
      [lead("L1", "PHONE_CALL", "2026-12-03 10:00:00")],
      "PHONE_CALL",
    );
    expect(m.get("CAL1")).toEqual({ lead: null, match: "ambiguous" });
    expect(m.get("CAL2")).toEqual({ lead: null, match: "ambiguous" });
  });

  it("gives no ID when two leads sit in the call's window", () => {
    const m = matchToLeads(
      [item("CAL1", "2026-12-03 10:00:25", "9195550100")],
      [lead("L1", "PHONE_CALL", "2026-12-03 10:00:00"), lead("L2", "PHONE_CALL", "2026-12-03 10:00:15")],
      "PHONE_CALL",
    );
    expect(m.get("CAL1")).toEqual({ lead: null, match: "ambiguous" });
  });

  it("gives a same-number redial inside the window the same lead (live: Charlotte, 10s then 29s)", () => {
    const m = matchToLeads(
      [item("CAL1", "2026-12-03 17:49:39", "7045550100"), item("CAL2", "2026-12-03 17:49:58", "7045550100")],
      [lead("L1", "PHONE_CALL", "2026-12-03 17:49:29")],
      "PHONE_CALL",
    );
    expect(m.get("CAL1")).toMatchObject({ lead: { id: "L1" }, match: "matched" });
    expect(m.get("CAL2")).toMatchObject({ lead: { id: "L1" }, match: "same_caller" });
  });

  it("only matches leads of the asked type", () => {
    const m = matchToLeads([item("CAL1", "2026-12-03 10:00:10", "1")], [lead("M1", "MESSAGE", "2026-12-03 10:00:00")], "PHONE_CALL");
    expect(m.get("CAL1")).toEqual({ lead: null, match: "no_lead" });
  });

  it("reads a conversation's own messages as the same conversation, not a redial", () => {
    const m = matchToLeads(
      [item("CONV1", "2026-12-03 10:00:10", "1", "CONV1"), item("msg:CONV1:0", "2026-12-03 10:00:08", "1", "CONV1")],
      [lead("M1", "MESSAGE", "2026-12-03 10:00:00")],
      "MESSAGE",
    );
    expect(m.get("CONV1")).toMatchObject({ lead: { id: "M1" }, match: "matched" });
  });

  it("gives no ID when someone else texted in the same window", () => {
    const m = matchToLeads(
      [item("CONV1", "2026-12-03 10:00:10", "1", "CONV1"), item("msg:CONV2:0", "2026-12-03 10:00:12", "2", "CONV2")],
      [lead("M1", "MESSAGE", "2026-12-03 10:00:00")],
      "MESSAGE",
    );
    expect(m.get("CONV1")).toEqual({ lead: null, match: "ambiguous" });
  });
});

describe("badLeadsCsv", () => {
  it("writes the lead ID per row and lists unreadable clients instead of dropping them", () => {
    const row: BadLeadRow = {
      client: "Acme Law",
      customerId: "1234567890",
      kind: "Call",
      at: "2026-12-03 10:00:20",
      tracker: "LSA 4848 Raleigh",
      customerPhone: "9195550100",
      durationSec: 42,
      tags: ["Bad Lead", "Spam"],
      callrailId: "CAL1",
      lead: lead("4800001", "PHONE_CALL", "2026-12-03 10:00:05"),
      match: "matched",
    };
    const csv = badLeadsCsv({ rows: [row], errors: [{ client: "Beta Law", error: "CallRail 500" }] }).split("\r\n");
    expect(csv[1]).toBe(
      'Acme Law,1234567890,Call,2026-12-03 10:00:20,LSA 4848 Raleigh,(919) 555-0100,42,"Bad Lead, Spam",CAL1,4800001,2026-12-03 10:00:05,PHONE_CALL,Yes,ACTIVE,No,Matched',
    );
    expect(csv[2]).toContain("Beta Law");
    expect(csv[2]).toContain("Could not be read");
  });
});
