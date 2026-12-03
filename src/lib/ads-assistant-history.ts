// Saved conversations for the Google Ads assistant chat. They live in the
// database per signed-in user (ads_assistant_threads, see
// queries-ads-assistant-threads.ts). This file is the pure part: message
// types, titles, times, and marking an answer that never finished. The
// localStorage shape (HISTORY_KEY / parseHistory) is kept only to move chats
// saved by the first, browser-only version into the user's account once.

export type SavedQuestion = { role: "user"; text: string };
export type SavedReply = {
  role: "assistant";
  text: string;
  status: "streaming" | "complete" | "error";
  error?: string;
  check?: { checked: number; matched: number; unmatched: string[] };
  sources?: Array<{ id: string; kind: string; title: string; url: string }>;
};
export type SavedMsg = SavedQuestion | SavedReply;

export type Thread = {
  id: string;
  title: string; // the first question, shortened
  createdAt: number;
  updatedAt: number;
  messages: SavedMsg[];
};

export type History = { threads: Thread[]; activeId: string | null };

export const HISTORY_KEY = "ads-assistant:v1";
const TITLE_MAX = 60;

export const EMPTY_HISTORY: History = { threads: [], activeId: null };

// An answer still "streaming" in a saved thread was cut off (refresh, closed
// tab, switched chat) — show it as interrupted, with Try again.
export function normalizeMessages(messages: SavedMsg[]): SavedMsg[] {
  return messages.map((m) =>
    m.role === "assistant" && m.status === "streaming"
      ? { ...m, status: "error", error: "Interrupted — the answer didn't finish." }
      : m,
  );
}

export function titleFrom(question: string): string {
  const q = question.trim().replace(/\s+/g, " ");
  return q.length > TITLE_MAX ? `${q.slice(0, TITLE_MAX - 1).trimEnd()}…` : q;
}

// Reads what was saved, tolerating anything malformed. An answer that was
// still streaming when the page went away is marked interrupted.
export function parseHistory(raw: string | null): History {
  if (!raw) return EMPTY_HISTORY;
  try {
    const data = JSON.parse(raw) as Partial<History>;
    const threads = (Array.isArray(data.threads) ? data.threads : [])
      .filter((t): t is Thread => Boolean(t && typeof t.id === "string" && Array.isArray(t.messages)))
      .map((t) => ({
        ...t,
        messages: t.messages
          .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.text === "string")
          .map((m): SavedMsg =>
            m.role === "assistant" && m.status === "streaming"
              ? { ...m, status: "error", error: "Interrupted — the page was closed before the answer finished." }
              : m,
          ),
      }))
      .filter((t) => t.messages.length > 0);
    const activeId = threads.some((t) => t.id === data.activeId) ? (data.activeId as string) : null;
    return { threads, activeId };
  } catch {
    return EMPTY_HISTORY;
  }
}

// "Just now", "12 min ago", "3 h ago", "Yesterday", "Nov 28".
export function relativeTime(then: number, now: number): string {
  const min = Math.round((now - then) / 60_000);
  if (min < 1) return "Just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  if (h < 48) return "Yesterday";
  return new Date(then).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}
