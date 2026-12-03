// Saved conversations for the Google Ads assistant chat — kept in the
// browser's localStorage, so they survive a refresh and can be reopened, on
// this browser only (no server copy). Pure helpers; the chat does the I/O.

export type SavedQuestion = { role: "user"; text: string };
export type SavedReply = { role: "assistant"; text: string; status: "streaming" | "complete" | "error"; error?: string };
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
export const MAX_THREADS = 30;
const TITLE_MAX = 60;

export const EMPTY_HISTORY: History = { threads: [], activeId: null };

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

// Saves a thread's messages (creating it on its first question), newest
// first, keeping at most MAX_THREADS.
export function upsertThread(h: History, id: string, messages: SavedMsg[], now: number): History {
  if (messages.length === 0) return h;
  const existing = h.threads.find((t) => t.id === id);
  const firstQuestion = messages.find((m) => m.role === "user")?.text ?? "Untitled";
  const thread: Thread = existing
    ? { ...existing, messages, updatedAt: now }
    : { id, title: titleFrom(firstQuestion), createdAt: now, updatedAt: now, messages };
  const others = h.threads.filter((t) => t.id !== id);
  return { threads: [thread, ...others].slice(0, MAX_THREADS), activeId: id };
}

export function deleteThread(h: History, id: string): History {
  return { threads: h.threads.filter((t) => t.id !== id), activeId: h.activeId === id ? null : h.activeId };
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
