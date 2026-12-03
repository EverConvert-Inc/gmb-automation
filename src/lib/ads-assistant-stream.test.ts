import { describe, expect, it } from "vitest";
import { splitStream, statusLine, stripSourceMarkers } from "./ads-assistant-stream";

describe("splitStream", () => {
  it("takes the latest status and leaves the answer text", () => {
    expect(splitStream(statusLine("Reading the accounts…"))).toEqual({ status: "Reading the accounts…", text: "", meta: null });
    expect(splitStream(statusLine("Reading…") + statusLine("Thinking it through…") + "Hodgins")).toEqual({
      status: "Thinking it through…",
      text: "Hodgins",
      meta: null,
    });
    expect(splitStream("Anytime.")).toEqual({ status: null, text: "Anytime.", meta: null });
  });
  it("waits for a status line that's only partly arrived", () => {
    expect(splitStream("\u0001Readi")).toEqual({ status: null, text: "", meta: null });
  });
  it("separates the meta (fact-check + sources) sent after the answer", () => {
    const meta = { check: { checked: 2, matched: 1, unmatched: ["$6,937"] }, sources: [] };
    expect(splitStream(`Answer $1,193.\u0002${JSON.stringify(meta)}`)).toEqual({ status: null, text: "Answer $1,193.", meta });
  });
});

describe("stripSourceMarkers", () => {
  it("removes [P] / [A3] / [T12] markers", () => {
    expect(stripSourceMarkers("Spent $1,181 [A4] and got 1 call [C4].")).toBe("Spent $1,181 and got 1 call.");
  });
});
