import { describe, expect, it } from "vitest";
import {
  decideReply,
  replyTextFor,
  TAKE_REPLY,
  DECLINE_REPLY,
  type ReplyAction,
} from "./lsa-lead-reply";
import type { Classification } from "./lsa-lead-rating";

function cls(over: Partial<Classification>): Classification {
  return {
    requestedService: "UNKNOWN",
    classification: "GENUINE",
    meetsClientDefinition: false,
    usedLabelHint: false,
    reasoning: "",
    ...over,
  };
}

const ENABLED = ["auto_accidents", "slip_and_fall"];

describe("decideReply", () => {
  it("takes a genuine lead whose service is switched on", () => {
    const d = decideReply(cls({ classification: "GENUINE", requestedService: "auto_accidents" }), ENABLED);
    expect(d).toEqual({ action: "take", reason: "service_enabled" });
  });

  it("declines a genuine lead whose service is NOT switched on", () => {
    const d = decideReply(cls({ classification: "GENUINE", requestedService: "slip_and_fall" }), ["auto_accidents"]);
    expect(d).toEqual({ action: "decline", reason: "service_not_enabled" });
  });

  it("declines a genuine legal matter the firm does not offer at all", () => {
    const d = decideReply(cls({ classification: "GENUINE", requestedService: "OTHER_NOT_LISTED" }), ENABLED);
    expect(d).toEqual({ action: "decline", reason: "service_not_offered" });
  });

  it("declines spam so Google sees it was a bad lead", () => {
    expect(decideReply(cls({ classification: "SPAM" }), ENABLED)).toEqual({
      action: "decline",
      reason: "spam",
    });
  });

  it("declines a solicitation", () => {
    expect(decideReply(cls({ classification: "SOLICITATION" }), ENABLED)).toEqual({
      action: "decline",
      reason: "solicitation",
    });
  });

  it("takes an unidentifiable service only when it meets the firm's definition", () => {
    expect(
      decideReply(cls({ requestedService: "UNKNOWN", meetsClientDefinition: true }), ENABLED),
    ).toEqual({ action: "take", reason: "genuine_meets_client_definition" });
  });

  it("skips an unidentifiable service that does not meet the firm's definition", () => {
    expect(
      decideReply(cls({ requestedService: "UNKNOWN", meetsClientDefinition: false }), ENABLED),
    ).toEqual({ action: "skip", reason: "service_unclear" });
  });

  it("skips a duplicate / existing client rather than canning a reply", () => {
    expect(decideReply(cls({ classification: "DUPLICATE" }), ENABLED)).toEqual({
      action: "skip",
      reason: "duplicate_or_existing_client",
    });
  });

  it("skips a genuine-but-not-ready lead", () => {
    expect(decideReply(cls({ classification: "NOT_READY_TO_BOOK" }), ENABLED)).toEqual({
      action: "skip",
      reason: "genuine_not_ready",
    });
  });

  it("does not let an enabled service rescue a spam message", () => {
    // Even if the model tagged a service, SPAM/SOLICITATION win — the firm
    // never wants to engage those.
    const d = decideReply(
      cls({ classification: "SPAM", requestedService: "auto_accidents" }),
      ENABLED,
    );
    expect(d.action).toBe("decline");
  });
});

describe("replyTextFor", () => {
  it("sends the take copy, the decline copy, and nothing on skip", () => {
    expect(replyTextFor("take")).toBe(TAKE_REPLY);
    expect(replyTextFor("decline")).toBe(DECLINE_REPLY);
    expect(replyTextFor("skip")).toBeNull();
  });

  it("only ever auto-replies on take or decline", () => {
    const actions: ReplyAction[] = ["take", "decline", "skip"];
    const replied = actions.filter((a) => replyTextFor(a) !== null);
    expect(replied).toEqual(["take", "decline"]);
  });
});
