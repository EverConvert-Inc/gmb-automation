import { describe, expect, it } from "vitest";
import { quickIntent } from "./ads-assistant-intent";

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
