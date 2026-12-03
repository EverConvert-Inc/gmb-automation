"use client";

import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, MessageCircle, X } from "lucide-react";
import { BrandMark } from "@/components/brand-mark";
import { ThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { fetchJson } from "@/lib/fetch-json";
import { cn } from "@/lib/utils";

type Msg = { role: "user" | "assistant"; text: string };
type Turn = { question: Msg; answer: Msg | null };

// Stages the thinking indicator steps through (it stops on the last one).
const THINKING_STEPS = ["Reading the accounts…", "Connecting the numbers…", "Thinking it through…", "Forming an answer…"];

const STARTERS = [
  "Which accounts wasted the most this week, and on what?",
  "Which accounts' calls aren't showing up as Google conversions?",
  "Where should we add budget?",
];

// Dollar amounts and percentages read as figures: tabular, a touch heavier.
function Figures({ text }: { text: string }) {
  const parts = text.split(/(\$\d[\d,]*\d(?:\.\d+)?(?:\/day)?|\$\d(?:\.\d+)?(?:\/day)?|\d+(?:\.\d+)?%)/g);
  return (
    <>
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <span key={i} className="font-medium tabular-nums text-foreground">
            {p}
          </span>
        ) : (
          <Fragment key={i}>{p}</Fragment>
        ),
      )}
    </>
  );
}

// Plain-text answer with "- " bullets. No HTML is ever injected.
function Answer({ text }: { text: string }) {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  return (
    <div className="space-y-1.5 border-l-2 border-brand/70 pl-3 text-[13.5px] leading-relaxed text-foreground/90">
      {lines.map((l, i) =>
        l.startsWith("- ") ? (
          <div key={i} className="flex gap-2">
            <span aria-hidden className="mt-[0.6em] h-1 w-1 shrink-0 rounded-full bg-brand" />
            <span>
              <Figures text={l.slice(2)} />
            </span>
          </div>
        ) : (
          <p key={i}>
            <Figures text={l} />
          </p>
        ),
      )}
    </div>
  );
}

// The Google Ads assistant: chat in the corner of every /ads page. Answers
// come from the stored dashboard data (see /api/ads/ask); it can't change
// anything in Google Ads. The conversation lives in this tab only.
//
// Thread behaviour: the person's question is the scroll anchor — on send it
// settles at the top of the thread and the answer arrives underneath (the
// latest turn is given at least a full viewport of height so it can). The
// view only follows new content while you're at the bottom; scroll up and a
// "Latest" button brings you back.
export function GoogleAdsAssistant() {
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [viewportHeight, setViewportHeight] = useState(0);
  const viewportRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const turns: Turn[] = [];
  for (const m of messages) {
    if (m.role === "user") turns.push({ question: m, answer: null });
    else if (turns.length) turns[turns.length - 1].answer = m;
  }

  // Track the viewport's height (the latest turn fills at least that much).
  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewportHeight(el.clientHeight));
    ro.observe(el);
    setViewportHeight(el.clientHeight);
    return () => ro.disconnect();
  }, [open]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  // A new question: settle it at the top of the thread.
  const lastRole = messages[messages.length - 1]?.role;
  useEffect(() => {
    if (lastRole !== "user") return;
    const vp = viewportRef.current;
    const anchor = anchorRef.current;
    if (vp && anchor) vp.scrollTo({ top: anchor.offsetTop - 12, behavior: "smooth" });
  }, [messages.length, lastRole]);

  const onScroll = useCallback(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    setAtBottom(vp.scrollHeight - vp.scrollTop - vp.clientHeight < 24);
  }, []);

  // `history` is the thread to ask on top of (a retry drops the failed
  // question first, so it isn't added twice).
  async function ask(question: string, history: Msg[] = messages) {
    const q = question.trim();
    if (!q || busy) return;
    const next = [...history, { role: "user" as const, text: q }];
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
      inputRef.current?.focus();
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="fixed bottom-5 right-5 z-40 inline-flex items-center gap-2 rounded-full bg-brand px-4 py-3 text-sm font-medium text-brand-foreground shadow-lg ring-1 ring-black/5 transition hover:brightness-105"
      >
        <MessageCircle className="h-4 w-4" />
        Ask about your accounts
      </button>
    );
  }

  return (
    <div
      role="dialog"
      aria-label="Google Ads assistant"
      className="fixed bottom-5 right-5 z-40 flex h-[min(40rem,calc(100vh-2.5rem))] w-[min(28rem,calc(100vw-2.5rem))] flex-col overflow-hidden rounded-2xl border bg-background shadow-2xl"
    >
      <div className="flex items-center justify-between border-b px-4 py-3">
        <div className="flex items-center gap-2.5">
          <BrandMark className="h-3.5" />
          <span className="h-3.5 w-px bg-border" aria-hidden />
          <span className="text-sm font-medium">Ads assistant</span>
        </div>
        <button
          type="button"
          onClick={() => setOpen(false)}
          aria-label="Close"
          className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="relative min-h-0 flex-1">
        <div ref={viewportRef} onScroll={onScroll} className="h-full overflow-y-auto px-4">
          {turns.length === 0 && (
            <div className="space-y-3 py-5">
              <p className="text-sm text-muted-foreground">
                Ask about spend, calls, campaigns or search terms across your accounts. It answers from the dashboard&apos;s
                data and can&apos;t change anything in Google Ads.
              </p>
              <div className="flex flex-col items-start gap-2">
                {STARTERS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => void ask(s)}
                    className="rounded-full border px-3 py-1.5 text-left text-[13px] text-foreground/90 transition hover:border-brand/60 hover:bg-brand/5"
                  >
                    {s}
                  </button>
                ))}
              </div>
            </div>
          )}

          {turns.map((t, i) => {
            const last = i === turns.length - 1;
            return (
              <div
                key={i}
                className="space-y-3 py-4"
                // The latest turn fills the viewport so its question can sit at the top.
                style={last && viewportHeight ? { minHeight: viewportHeight } : undefined}
              >
                <div ref={last ? anchorRef : undefined} className="flex justify-end">
                  <div className="max-w-[85%] rounded-2xl rounded-br-md bg-muted px-3.5 py-2 text-[13.5px] text-foreground">
                    {t.question.text}
                  </div>
                </div>
                {t.answer ? (
                  <Answer text={t.answer.text} />
                ) : last && busy ? (
                  <div className="border-l-2 border-brand/40 pl-3 text-[13.5px]">
                    <ThinkingShimmer phrases={THINKING_STEPS} />
                  </div>
                ) : last && error ? (
                  <div className="border-l-2 border-red-500/60 pl-3 text-[13px] text-red-700 dark:text-red-400">
                    {error}{" "}
                    <button
                      type="button"
                      onClick={() =>
                        void ask(t.question.text, messages[messages.length - 1]?.role === "user" ? messages.slice(0, -1) : messages)
                      }
                      className="underline"
                    >
                      Try again
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>

        {!atBottom && turns.length > 0 && (
          <button
            type="button"
            onClick={() => viewportRef.current?.scrollTo({ top: viewportRef.current.scrollHeight, behavior: "smooth" })}
            className="absolute bottom-3 left-1/2 inline-flex -translate-x-1/2 items-center gap-1 rounded-full border bg-background px-3 py-1 text-xs text-muted-foreground shadow-md hover:text-foreground"
          >
            <ArrowDown className="h-3 w-3" />
            Latest
          </button>
        )}
      </div>

      <form
        className="p-3 pt-2"
        onSubmit={(e) => {
          e.preventDefault();
          void ask(input);
        }}
      >
        <div
          className={cn(
            "flex items-end gap-2 rounded-2xl border bg-background px-3 py-2 shadow-sm transition",
            "focus-within:border-brand/60 focus-within:ring-2 focus-within:ring-brand/20",
          )}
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
            rows={1}
            maxLength={4000}
            placeholder="Ask about your accounts…"
            className="max-h-32 min-h-[1.75rem] flex-1 resize-none bg-transparent py-1 text-[13.5px] placeholder:text-muted-foreground focus:outline-none"
          />
          <button
            type="submit"
            disabled={busy || !input.trim()}
            aria-label="Send"
            className="mb-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full bg-brand text-brand-foreground transition hover:brightness-105 disabled:bg-muted disabled:text-muted-foreground"
          >
            <ArrowUp className="h-4 w-4" />
          </button>
        </div>
        <p className="mt-1.5 px-1 text-[10.5px] text-muted-foreground">Enter to send · Shift+Enter for a new line</p>
      </form>
    </div>
  );

}
