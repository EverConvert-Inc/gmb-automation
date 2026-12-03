import { describe, expect, it } from "vitest";
import { quickIntent, quickReply } from "./ads-assistant-intent";

describe("quickIntent", () => {
  it("catches acknowledgements, however they're written", () => {
    for (const t of ["okay thanks", "Ok", "thanks!", "thank you so much", "bet", "got it 👍", "sounds good", "ight", "👍", "perfect, thanks", "good"]) {
      expect(quickIntent(t)).toBe("ack");
    }
  });
  it("catches greetings", () => {
    for (const t of ["hi", "hey there", "Good morning", "yo"]) expect(quickIntent(t)).toBe("greeting");
  });
  it("leaves real questions to the model", () => {
    for (const t of [
      "thanks, and McDougall?",
      "ok what about Atlanta",
      "Which accounts wasted the most this week?",
      "it",
      "okay so why did NC spend less",
    ]) {
      expect(quickIntent(t)).toBeNull();
    }
  });
});

describe("quickReply", () => {
  it("doesn't repeat itself, and goes quiet on a second 'thanks' in a row", () => {
    const first = quickReply("ack", ["Hodgins wasted $370."]);
    expect(first).toBe("Anytime.");
    expect(quickReply("ack", ["Hodgins wasted $370.", first])).toBe("👍");
    expect(quickReply("ack", ["👍"])).toBe("👍");
    // after a real answer again, the next line in the pool
    expect(quickReply("ack", ["Anytime.", "👍", "McDougall: 10 calls."])).toBe("You got it.");
  });
  it("greets", () => {
    expect(quickReply("greeting", [])).toMatch(/^Hey/);
  });
});
