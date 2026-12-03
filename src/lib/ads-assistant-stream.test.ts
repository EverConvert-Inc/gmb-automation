import { describe, expect, it } from "vitest";
import { splitStream, statusLine } from "./ads-assistant-stream";

describe("splitStream", () => {
  it("takes the latest status and leaves the answer text", () => {
    expect(splitStream(statusLine("Reading the accounts…"))).toEqual({ status: "Reading the accounts…", text: "" });
    expect(splitStream(statusLine("Reading…") + statusLine("Thinking it through…") + "Hodgins")).toEqual({
      status: "Thinking it through…",
      text: "Hodgins",
    });
    expect(splitStream("Anytime.")).toEqual({ status: null, text: "Anytime." });
  });
  it("waits for a status line that's only partly arrived", () => {
    expect(splitStream("\u0001Readi")).toEqual({ status: null, text: "" });
  });
});
