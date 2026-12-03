import { describe, expect, it } from "vitest";
import { EMPTY_HISTORY, normalizeMessages, parseHistory, relativeTime, titleFrom, type SavedMsg } from "./ads-assistant-history";

const q = (text: string): SavedMsg => ({ role: "user", text });
const a = (text: string, status: "complete" | "streaming" | "error" = "complete"): SavedMsg => ({ role: "assistant", text, status });

describe("ads assistant history", () => {
  it("shortens long titles", () => {
    expect(titleFrom("a ".repeat(80)).length).toBeLessThanOrEqual(60);
    expect(titleFrom("  Where   should we add budget? ")).toBe("Where should we add budget?");
  });

  it("restores saved threads, marking an answer cut off by a refresh as interrupted", () => {
    const saved = JSON.stringify({ threads: [{ id: "t", title: "x", createdAt: 1, updatedAt: 1, messages: [q("x"), a("half", "streaming")] }], activeId: "t" });
    const h = parseHistory(saved);
    expect(h.activeId).toBe("t");
    expect(h.threads[0].messages[1]).toMatchObject({ status: "error", text: "half" });
  });

  it("survives anything malformed", () => {
    expect(parseHistory(null)).toEqual(EMPTY_HISTORY);
    expect(parseHistory("{nope")).toEqual(EMPTY_HISTORY);
    expect(parseHistory(JSON.stringify({ threads: [{ id: 3 }, null, { id: "ok", messages: [] }], activeId: "gone" }))).toEqual(EMPTY_HISTORY);
  });

  it("marks an unfinished answer as interrupted", () => {
    expect(normalizeMessages([q("x"), a("half", "streaming")])[1]).toMatchObject({ status: "error", text: "half" });
    expect(normalizeMessages([q("x"), a("done")])[1]).toMatchObject({ status: "complete" });
  });

  it("says when, briefly", () => {
    const now = Date.parse("2026-12-03T15:00:00Z");
    expect(relativeTime(now - 20_000, now)).toBe("Just now");
    expect(relativeTime(now - 12 * 60_000, now)).toBe("12 min ago");
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe("3 h ago");
    expect(relativeTime(now - 30 * 3_600_000, now)).toBe("Yesterday");
  });
});
