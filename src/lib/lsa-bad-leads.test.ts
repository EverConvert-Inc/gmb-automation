import { describe, expect, it, vi } from "vitest";

vi.mock("./db/client", () => ({ db: {} }));

import { badLeadsCsv, matchCalls, matchMessage, type BadLeadRow, type GoogleLead } from "./lsa-bad-leads";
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
const call = (id: string, startTime: string, tags: string[] = [], firstCall = true) => ({
  id,
  startTime,
  transcription: null,
  trackerName: "LSA 4848 Raleigh",
  firstCall,
  tags,
  phone: "9195550100",
  durationSec: 60,
});

describe("matchCalls", () => {
  it("ties a call to the phone lead created within 60s, never a message lead", () => {
    const bad = call("CAL1", "2026-12-03T10:00:20.000-05:00", ["Bad Lead"]);
    const m = matchCalls([lead("L1", "PHONE_CALL", "2026-12-03 10:00:05"), lead("M1", "MESSAGE", "2026-12-03 10:00:20")], [bad]);
    expect(m.get(bad)?.lead.id).toBe("L1");
  });

  it("matches over every LSA call, so a repeat caller's other call can't take the bad call's lead", () => {
    // Two calls 40s apart: the earlier first-time call is the lead's call.
    const first = call("CAL1", "2026-12-03T10:00:00.000-05:00", [], true);
    const repeat = call("CAL2", "2026-12-03T10:00:40.000-05:00", ["Bad Lead"], false);
    const m = matchCalls([lead("L1", "PHONE_CALL", "2026-12-03 10:00:10")], [first, repeat]);
    expect(m.get(first)?.lead.id).toBe("L1");
    expect(m.has(repeat)).toBe(false);
  });

  it("leaves a call with no lead inside 60s unmatched", () => {
    const bad = call("CAL1", "2026-12-03T10:05:00.000-05:00", ["Bad Lead"]);
    expect(matchCalls([lead("L1", "PHONE_CALL", "2026-12-03 10:00:00")], [bad]).has(bad)).toBe(false);
  });
});

describe("matchMessage", () => {
  it("takes the nearest message lead within 10 minutes, each lead once", () => {
    const leads = [lead("M1", "MESSAGE", "2026-12-03 09:58:00"), lead("M2", "MESSAGE", "2026-12-03 10:30:00"), lead("P1", "PHONE_CALL", "2026-12-03 10:00:00")];
    const claimed = new Set<string>();
    expect(matchMessage(epochLocal("2026-12-03 10:00:00")!, leads, claimed).lead?.id).toBe("M1");
    expect(matchMessage(epochLocal("2026-12-03 10:01:00")!, leads, claimed).lead).toBeNull();
  });

  it("flags two equally near message leads as ambiguous", () => {
    const leads = [lead("M1", "MESSAGE", "2026-12-03 09:58:00"), lead("M2", "MESSAGE", "2026-12-03 10:02:00")];
    expect(matchMessage(epochLocal("2026-12-03 10:00:00")!, leads, new Set()).ambiguous).toBe(true);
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
