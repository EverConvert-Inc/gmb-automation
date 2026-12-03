import { describe, expect, it } from "vitest";
import { splitStream, statusLine } from "./ads-assistant-stream";

describe("splitStream", () => {
  it("takes the latest status and leaves the answer text", () => {
    expect(splitStream(statusLine("Reading the accounts…"))).toEqual({ status: "Reading the accounts…", text: "", check: null });
    expect(splitStream(statusLine("Reading…") + statusLine("Thinking it through…") + "Hodgins")).toEqual({
      status: "Thinking it through…",
      text: "Hodgins",
      check: null,
    });
    expect(splitStream("Anytime.")).toEqual({ status: null, text: "Anytime.", check: null });
  });
  it("waits for a status line that's only partly arrived", () => {
    expect(splitStream("\u0001Readi")).toEqual({ status: null, text: "", check: null });
  });
  it("separates the fact-check sent after the answer", () => {
    const check = { checked: 2, matched: 1, unmatched: ["$6,937"] };
    expect(splitStream(`Answer $1,193.\u0002${JSON.stringify(check)}`)).toEqual({ status: null, text: "Answer $1,193.", check });
  });
});
