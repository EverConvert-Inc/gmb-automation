import { describe, expect, it } from "vitest";
import {
  deleteThread,
  EMPTY_HISTORY,
  MAX_THREADS,
  parseHistory,
  relativeTime,
  titleFrom,
  upsertThread,
  type SavedMsg,
} from "./ads-assistant-history";

const q = (text: string): SavedMsg => ({ role: "user", text });
const a = (text: string, status: "complete" | "streaming" | "error" = "complete"): SavedMsg => ({ role: "assistant", text, status });

describe("ads assistant history", () => {
  it("creates a thread titled by its first question, then updates it in place", () => {
    let h = upsertThread(EMPTY_HISTORY, "t1", [q("Which accounts wasted the most this week?")], 1000);
    expect(h.threads[0]).toMatchObject({ id: "t1", title: "Which accounts wasted the most this week?", createdAt: 1000 });
    h = upsertThread(h, "t1", [q("Which accounts wasted the most this week?"), a("Hodgins.")], 2000);
    expect(h.threads).toHaveLength(1);
    expect(h.threads[0]).toMatchObject({ createdAt: 1000, updatedAt: 2000 });
    expect(h.activeId).toBe("t1");
  });

  it("keeps the newest first and at most MAX_THREADS", () => {
    let h = EMPTY_HISTORY;
    for (let i = 0; i < MAX_THREADS + 5; i++) h = upsertThread(h, `t${i}`, [q(`question ${i}`)], i);
    expect(h.threads).toHaveLength(MAX_THREADS);
    expect(h.threads[0].id).toBe(`t${MAX_THREADS + 4}`);
  });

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

  it("deletes a thread and clears it if active", () => {
    const h = upsertThread(EMPTY_HISTORY, "t1", [q("x")], 1);
    expect(deleteThread(h, "t1")).toEqual(EMPTY_HISTORY);
  });

  it("says when, briefly", () => {
    const now = Date.parse("2026-12-03T15:00:00Z");
    expect(relativeTime(now - 20_000, now)).toBe("Just now");
    expect(relativeTime(now - 12 * 60_000, now)).toBe("12 min ago");
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe("3 h ago");
    expect(relativeTime(now - 30 * 3_600_000, now)).toBe("Yesterday");
  });
});
