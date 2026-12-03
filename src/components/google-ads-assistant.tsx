"use client";

import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Check, Copy, MessageCircle, RotateCcw, X } from "lucide-react";
import { BrandMark } from "@/components/brand-mark";
import { ThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { STREAM_ERROR_MARK } from "@/lib/ads-assistant-stream";
import { cn } from "@/lib/utils";

type Question = { role: "user"; text: string };
type Reply = { role: "assistant"; text: string; status: "streaming" | "complete" | "error"; error?: string };
type Msg = Question | Reply;
type Turn = { question: Question; answer: Reply | null; index: number };

// Stages the thinking indicator steps through (it stops on the last one).
const THINKING_STEPS = ["Reading the accounts…", "Connecting the numbers…", "Thinking it through…", "Forming an answer…"];

const STARTERS = [
  "Which accounts wasted the most this week, and on what?",
  "Which accounts' calls aren't showing up as Google conversions?",
  "Where should we add budget?",
];

// Reveal speed for streamed text: at least MIN_CPS characters a second, and
// faster when text is waiting (a share of the backlog per frame), so the
// answer flows evenly instead of landing in network-sized bursts and never
// trails far behind what has arrived.
const MIN_CPS = 240;
const BACKLOG_SHARE = 0.18;

// Dollar amounts and percentages read as figures: tabular, a touch heavier.
function Figures({ text }: { text: string }) {
  const parts = text.split(/(\$\d[\d,]*\d(?:\.\d+)?(?:\/day)?|\$\d(?:\.\d+)?(?:\/day)?|\d+(?:\.\d+)?%)/g);
  return (
    <>
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <span key={i} className="font-semibold tabular-nums text-foreground">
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
function AnswerText({ text }: { text: string }) {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  return (
    <div className="space-y-2 text-[13.5px] leading-relaxed text-foreground/90">
      {lines.map((l, i) =>
        l.startsWith("- ") ? (
          <div key={i} className="flex gap-2.5 pl-0.5">
            <span aria-hidden className="mt-[0.62em] h-1 w-1 shrink-0 rounded-full bg-brand" />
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

function ActionButton({ onClick, label, children }: { onClick: () => void; label: string; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
    >
      {children}
    </button>
  );
}

// The Google Ads assistant: chat in the corner of every /ads page. Answers
// stream from /api/ads/ask (stored dashboard data + Gemini); it can't change
// anything in Google Ads. The conversation lives in this tab only.
//
// Thread: the person's question is the scroll anchor — on send it settles at
// the top and the answer streams in under it (the latest turn is given at
// least a viewport of height so it can); the view follows the answer only
// while you're at the bottom, with a "Latest" button otherwise. Copy and
// Retry appear once an answer is complete.
export function GoogleAdsAssistant() {
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [atBottom, setAtBottom] = useState(true);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [copied, setCopied] = useState<number | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const atBottomRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);

  const busy = messages.some((m) => m.role === "assistant" && m.status === "streaming");

  const turns: Turn[] = [];
  messages.forEach((m, index) => {
    if (m.role === "user") turns.push({ question: m, answer: null, index });
    else if (turns.length) turns[turns.length - 1].answer = m;
  });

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

  useEffect(() => () => abortRef.current?.abort(), []);

  // A new question: settle it at the top of the thread.
  const questions = messages.filter((m) => m.role === "user").length;
  useEffect(() => {
    if (questions === 0) return;
    const vp = viewportRef.current;
    const anchor = anchorRef.current;
    if (vp && anchor) vp.scrollTo({ top: anchor.offsetTop - 12, behavior: "smooth" });
  }, [questions]);

  // While the answer grows, follow it — only if you're at the live edge.
  const lastText = messages[messages.length - 1]?.text ?? "";
  useEffect(() => {
    const vp = viewportRef.current;
    if (vp && atBottomRef.current && busy) vp.scrollTop = vp.scrollHeight;
  }, [lastText, busy]);

  const onScroll = useCallback(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const bottom = vp.scrollHeight - vp.scrollTop - vp.clientHeight < 24;
    atBottomRef.current = bottom;
    setAtBottom(bottom);
  }, []);

  function patchReply(patch: Partial<Reply>) {
    setMessages((m) => {
      const last = m[m.length - 1];
      if (!last || last.role !== "assistant") return m;
      return [...m.slice(0, -1), { ...last, ...patch }];
    });
  }

  // `history` is the thread to ask on top of (a retry passes the thread
  // before that question, so nothing is duplicated).
  async function ask(question: string, history: Msg[] = messages) {
    const q = question.trim();
    if (!q || busy) return;
    // Only finished answers go back to the model as context.
    const context = history.filter((m) => m.role === "user" || m.status === "complete");
    setMessages([...history, { role: "user", text: q }, { role: "assistant", text: "", status: "streaming" }]);
    setInput("");

    const controller = new AbortController();
    abortRef.current = controller;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let received = "";
    let shown = 0;
    let streamDone = false;
    let streamError: string | null = null;
    let frame = 0;
    let last = performance.now();

    // Reveal loop: eases the shown text toward what has arrived.
    const tick = (now: number) => {
      const dt = Math.min(64, now - last);
      last = now;
      const backlog = received.length - shown;
      if (backlog > 0) {
        const step = reduce
          ? backlog
          : Math.max(Math.ceil((MIN_CPS * dt) / 1000), Math.ceil(backlog * BACKLOG_SHARE));
        shown = Math.min(received.length, shown + step);
        patchReply({ text: received.slice(0, shown) });
      }
      if (streamDone && shown >= received.length) {
        patchReply(
          streamError
            ? { text: received, status: "error", error: streamError }
            : received.trim()
              ? { text: received, status: "complete" }
              : { text: "", status: "error", error: "Empty answer — try rephrasing." },
        );
        inputRef.current?.focus();
        return;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);

    try {
      const res = await fetch("/api/ads/ask", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          messages: [...context, { role: "user", text: q }].slice(-20).map((m) => ({ role: m.role, text: m.text })),
        }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body || !(res.headers.get("content-type") ?? "").startsWith("text/plain")) {
        const text = await res.text().catch(() => "");
        let message = `Request failed (${res.status})`;
        try {
          message = (JSON.parse(text) as { error?: string }).error ?? message;
        } catch {
          if (res.redirected || res.url.includes("/login")) {
            message = "Your session expired — reload the page to sign in again.";
          }
        }
        throw new Error(message);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += decoder.decode(value, { stream: true });
        const cut = received.indexOf(STREAM_ERROR_MARK);
        if (cut !== -1) {
          streamError = `The answer was cut off: ${received.slice(cut + STREAM_ERROR_MARK.length)}`;
          received = received.slice(0, cut);
          break;
        }
      }
    } catch (e) {
      if (controller.signal.aborted) {
        cancelAnimationFrame(frame);
        return;
      }
      streamError = e instanceof Error ? e.message : String(e);
    } finally {
      streamDone = true;
    }
  }

  async function copy(text: string, index: number) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(index);
      setTimeout(() => setCopied((c) => (c === index ? null : c)), 1500);
    } catch {
      // Clipboard blocked: the text is on screen to select by hand.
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
            const a = t.answer;
            return (
              <div
                key={t.index}
                className="space-y-3 py-4"
                // The latest turn fills the viewport so its question can sit at the top.
                style={last && viewportHeight ? { minHeight: viewportHeight } : undefined}
              >
                <div ref={last ? anchorRef : undefined} className="flex justify-end">
                  <div className="max-w-[85%] rounded-2xl rounded-br-md bg-muted px-3.5 py-2 text-[13.5px] text-foreground">
                    {t.question.text}
                  </div>
                </div>

                {a && (
                  <div aria-live="polite" aria-busy={a.status === "streaming"}>
                    {a.status === "streaming" && !a.text ? (
                      <div className="text-[13.5px]">
                        <ThinkingShimmer phrases={THINKING_STEPS} />
                      </div>
                    ) : (
                      a.text && <AnswerText text={a.text} />
                    )}
                    {a.status === "error" && (
                      <p className="mt-2 text-[13px] text-red-700 dark:text-red-400">{a.error}</p>
                    )}
                    {a.status !== "streaming" && (
                      <div className="answer-actions-in -ml-1.5 mt-2 flex items-center gap-0.5">
                        {a.status === "complete" && (
                          <ActionButton onClick={() => void copy(a.text, t.index)} label="Copy answer">
                            {copied === t.index ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                            {copied === t.index ? "Copied" : "Copy"}
                          </ActionButton>
                        )}
                        {last && (
                          <ActionButton
                            onClick={() => void ask(t.question.text, messages.slice(0, t.index))}
                            label="Retry answer"
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                            {a.status === "error" ? "Try again" : "Retry"}
                          </ActionButton>
                        )}
                      </div>
                    )}
                  </div>
                )}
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
