import { describe, expect, it } from "vitest";
import {
  decideReply,
  parseReplyClassification,
  replyTextFor,
  TAKE_REPLY,
  DECLINE_REPLY,
  type ReplyAction,
  type ReplyClassification,
} from "./lsa-lead-reply";

function cls(over: Partial<ReplyClassification>): ReplyClassification {
  return {
    matter: "",
    classification: "GENUINE",
    fitsIntake: "unclear",
    reasoning: "",
    language: "English",
    takeReply: "",
    declineReply: "",
    ...over,
  };
}

describe("decideReply", () => {
  it("takes a genuine matter that fits the firm's intake policy", () => {
    expect(decideReply(cls({ classification: "GENUINE", fitsIntake: "yes" }))).toEqual({
      action: "take",
      reason: "fits_intake",
    });
  });

  it("declines a genuine matter the policy excludes", () => {
    expect(decideReply(cls({ classification: "GENUINE", fitsIntake: "no" }))).toEqual({
      action: "decline",
      reason: "outside_intake",
    });
  });

  it("skips a genuine matter the policy can't resolve", () => {
    expect(decideReply(cls({ classification: "GENUINE", fitsIntake: "unclear" }))).toEqual({
      action: "skip",
      reason: "intake_unclear",
    });
  });

  it("declines spam so Google sees it was a bad lead", () => {
    expect(decideReply(cls({ classification: "SPAM" }))).toEqual({
      action: "decline",
      reason: "spam",
    });
  });

  it("declines a solicitation", () => {
    expect(decideReply(cls({ classification: "SOLICITATION" }))).toEqual({
      action: "decline",
      reason: "solicitation",
    });
  });

  it("skips a duplicate / existing client", () => {
    expect(decideReply(cls({ classification: "DUPLICATE" }))).toEqual({
      action: "skip",
      reason: "duplicate_or_existing_client",
    });
  });

  it("skips a genuine-but-not-ready lead", () => {
    expect(decideReply(cls({ classification: "NOT_READY_TO_BOOK" }))).toEqual({
      action: "skip",
      reason: "genuine_not_ready",
    });
  });

  it("never lets intake-fit rescue spam", () => {
    // Even if the model marked fits_intake yes, SPAM wins.
    expect(decideReply(cls({ classification: "SPAM", fitsIntake: "yes" })).action).toBe("decline");
  });
});

describe("parseReplyClassification", () => {
  it("parses a well-formed verdict", () => {
    const c = parseReplyClassification(
      '{"matter":"car wreck with injuries","classification":"GENUINE","fits_intake":"yes","reasoning":"Rear-ended, hurt."}',
    );
    expect(c).toEqual({
      matter: "car wreck with injuries",
      classification: "GENUINE",
      fitsIntake: "yes",
      reasoning: "Rear-ended, hurt.",
      language: "English",
      takeReply: "",
      declineReply: "",
    });
  });

  it("captures the detected language and the localized replies", () => {
    const c = parseReplyClassification(
      '{"classification":"GENUINE","fits_intake":"yes","language":"Spanish","take_reply":"Gracias por comunicarse, si podemos ayudar.","decline_reply":"Gracias por comunicarse, no podemos ayudar."}',
    );
    expect(c?.language).toBe("Spanish");
    expect(c?.takeReply).toContain("Gracias");
    expect(c?.declineReply).toContain("no podemos");
  });

  it("defaults language to English and leaves localized copy blank when absent", () => {
    const c = parseReplyClassification('{"classification":"GENUINE","fits_intake":"yes"}');
    expect(c?.language).toBe("English");
    expect(c?.takeReply).toBe("");
    expect(c?.declineReply).toBe("");
  });

  it("normalizes fits_intake and defaults the unknown to unclear", () => {
    expect(parseReplyClassification('{"classification":"GENUINE","fits_intake":"NO"}')?.fitsIntake).toBe("no");
    expect(parseReplyClassification('{"classification":"GENUINE"}')?.fitsIntake).toBe("unclear");
    expect(parseReplyClassification('{"classification":"GENUINE","fits_intake":"maybe"}')?.fitsIntake).toBe("unclear");
  });

  it("rejects an invalid classification", () => {
    expect(parseReplyClassification('{"classification":"TAKE_IT"}')).toBeNull();
  });

  it("extracts JSON embedded in surrounding text", () => {
    const c = parseReplyClassification('ok: {"classification":"SPAM","fits_intake":"unclear"} done');
    expect(c?.classification).toBe("SPAM");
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
    expect(actions.filter((a) => replyTextFor(a) !== null)).toEqual(["take", "decline"]);
  });

  it("uses the client's-language copy when the model provided it", () => {
    expect(replyTextFor("take", { take: "Hola, si podemos ayudar." })).toBe(
      "Hola, si podemos ayudar.",
    );
    expect(replyTextFor("decline", { decline: "Lo sentimos, no podemos ayudar." })).toBe(
      "Lo sentimos, no podemos ayudar.",
    );
  });

  it("falls back to the English original when the localized copy is blank or missing", () => {
    expect(replyTextFor("take", { take: "   " })).toBe(TAKE_REPLY);
    expect(replyTextFor("decline", {})).toBe(DECLINE_REPLY);
    expect(replyTextFor("take")).toBe(TAKE_REPLY);
  });

  it("never replies on skip even when localized copy is supplied", () => {
    expect(replyTextFor("skip", { take: "x", decline: "y" })).toBeNull();
  });
});
