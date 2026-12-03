"use client";

import { useEffect, useRef, useState } from "react";
import { MessageCircle, Send, X } from "lucide-react";
import { fetchJson } from "@/lib/fetch-json";
import { cn } from "@/lib/utils";

type Msg = { role: "user" | "assistant"; text: string };

const STARTERS = [
  "Which accounts wasted the most this week, and on what?",
  "Which accounts' calls aren't showing up as Google conversions?",
  "Where should we add budget?",
];

// Plain-text answer with "- " bullets, rendered without any HTML injection.
function Answer({ text }: { text: string }) {
  const lines = text.split("\n").filter((l, i, all) => l.trim() || (i > 0 && all[i - 1].trim()));
  return (
    <div className="space-y-1">
      {lines.map((l, i) =>
        l.trim().startsWith("- ") ? (
          <div key={i} className="flex gap-1.5 pl-1">
            <span aria-hidden>•</span>
            <span>{l.trim().slice(2)}</span>
          </div>
        ) : l.trim() ? (
          <p key={i}>{l}</p>
        ) : null,
      )}
    </div>
  );
}

// The Google Ads assistant: a chat bubble bottom-right on every /ads page.
// Answers come from the stored dashboard data (see /api/ads/ask); it can't
// change anything in Google Ads. The conversation lives in this tab only.
export function GoogleAdsAssistant() {
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [messages, busy, open]);
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  async function ask(question: string) {
    const q = question.trim();
    if (!q || busy) return;
    const next = [...messages, { role: "user" as const, text: q }];
    setMessages(next);
    setInput("");
    setBusy(true);
    setError(null);
    try {
      const { answer } = await fetchJson<{ answer: string }>("/api/ads/ask", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: next.slice(-20) }),
      });
      setMessages((m) => [...m, { role: "assistant", text: answer }]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {!open && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="fixed bottom-5 right-5 z-40 inline-flex items-center gap-2 rounded-full bg-brand px-4 py-3 text-sm font-medium text-brand-foreground shadow-lg hover:opacity-90"
        >
          <MessageCircle className="h-4 w-4" />
          Ask about your accounts
        </button>
      )}
      {open && (
        <div
          role="dialog"
          aria-label="Google Ads assistant"
          className="fixed bottom-5 right-5 z-40 flex h-[min(36rem,calc(100vh-2.5rem))] w-[min(26rem,calc(100vw-2.5rem))] flex-col rounded-xl border bg-background shadow-2xl"
        >
          <div className="flex items-center justify-between border-b px-4 py-3">
            <div>
              <div className="text-sm font-medium">Ask about your accounts</div>
              <div className="text-[11px] text-muted-foreground">Answers from the dashboard&apos;s data · can&apos;t change Google Ads</div>
            </div>
            <button type="button" onClick={() => setOpen(false)} aria-label="Close" className="rounded p-1 hover:bg-muted">
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex-1 space-y-3 overflow-y-auto px-4 py-3 text-sm">
            {messages.length === 0 && (
              <div className="space-y-2">
                <p className="text-muted-foreground">Ask anything about spend, calls, campaigns or search terms. For example:</p>
                {STARTERS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => void ask(s)}
                    className="block w-full rounded-md border px-3 py-2 text-left text-sm hover:bg-muted/50"
                  >
                    {s}
                  </button>
                ))}
              </div>
            )}
            {messages.map((m, i) => (
              <div key={i} className={cn("flex", m.role === "user" ? "justify-end" : "justify-start")}>
                <div
                  className={cn(
                    "max-w-[85%] rounded-lg px-3 py-2",
                    m.role === "user" ? "bg-brand/15 text-foreground" : "bg-muted text-foreground",
                  )}
                >
                  {m.role === "user" ? m.text : <Answer text={m.text} />}
                </div>
              </div>
            ))}
            {busy && <div className="text-xs text-muted-foreground">Reading the accounts and thinking it through — can take up to a minute…</div>}
            {error && <div className="text-xs text-red-700 dark:text-red-400">{error}</div>}
            <div ref={endRef} />
          </div>

          <form
            className="flex items-end gap-2 border-t p-3"
            onSubmit={(e) => {
              e.preventDefault();
              void ask(input);
            }}
          >
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void ask(input);
                }
              }}
              rows={2}
              maxLength={4000}
              placeholder="e.g. Why did NC Car Accident Lawyers spend so little yesterday?"
              className="min-h-[2.5rem] flex-1 resize-none rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
            <button
              type="submit"
              disabled={busy || !input.trim()}
              aria-label="Send"
              className="rounded-md bg-brand p-2.5 text-brand-foreground disabled:opacity-50"
            >
              <Send className="h-4 w-4" />
            </button>
          </form>
        </div>
      )}
    </>
  );
}
