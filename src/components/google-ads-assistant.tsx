"use client";

import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  Copy,
  HeartPulse,
  History as HistoryIcon,
  LayoutDashboard,
  MessageCircle,
  Newspaper,
  Phone,
  RotateCcw,
  Search,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import { BrandMark } from "@/components/brand-mark";
import { ThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { SOURCE_MARKER, splitStream, STREAM_ERROR_MARK, stripSourceMarkers, type CitedSource } from "@/lib/ads-assistant-stream";
import { isQuickReply } from "@/lib/ads-assistant-intent";
import { HISTORY_KEY, normalizeMessages, parseHistory, relativeTime, type SavedMsg } from "@/lib/ads-assistant-history";
import type { ThreadSummary } from "@/lib/queries-ads-assistant-threads";
import { cn } from "@/lib/utils";

type Question = { role: "user"; text: string };
type Reply = {
  role: "assistant";
  text: string;
  status: "streaming" | "complete" | "error";
  error?: string;
  // What the server says it's doing before the first words (shown shimmering).
  activity?: string;
  // The fact-check of the answer's dollar figures against the data.
  check?: { checked: number; matched: number; unmatched: string[] };
  // Dashboard pages the answer cited, numbered in order of first use.
  sources?: CitedSource[];
};
type Msg = Question | Reply;
type Phase = "closed" | "open" | "closing";

// sessionStorage: reopen the panel, and the chat that was showing, after a refresh.
const STATE_KEY = "ads-assistant:state";
const newId = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `t${Date.now()}`);

// Browser storage can be missing or full (private windows) — never fatal.
function readStorage(storage: "local" | "session", key: string): string | null {
  try {
    return (storage === "local" ? window.localStorage : window.sessionStorage).getItem(key);
  } catch {
    return null;
  }
}
function writeStorage(storage: "local" | "session", key: string, value: string | null) {
  try {
    const s = storage === "local" ? window.localStorage : window.sessionStorage;
    if (value === null) s.removeItem(key);
    else s.setItem(key, value);
  } catch {
    // ignore
  }
}
type Turn = { question: Question; answer: Reply | null; index: number };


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

const SOURCE_ICON: Record<string, typeof Search> = {
  portfolio: Newspaper,
  overview: LayoutDashboard,
  "search-terms": Search,
  calls: Phone,
  health: HeartPulse,
};

type Citing = {
  // Citation number per source id, in order of first appearance.
  numbers: Map<string, number>;
  // Known once the answer completes; until then markers aren't links yet.
  sources: Map<string, CitedSource> | null;
};

// A line of answer text with its source markers ("[T3]") turned into small
// numbered links. Ids the server didn't recognise are dropped once complete.
function CitedText({ text, citing }: { text: string; citing: Citing }) {
  const parts = text.split(/\s?\[([A-Z]{1,2}\d{0,3})\]/g);
  return (
    <>
      {parts.map((p, i) => {
        if (i % 2 === 0) return <Figures key={i} text={p} />;
        const n = citing.numbers.get(p);
        const src = citing.sources?.get(p);
        if (!n || (citing.sources && !src)) return null;
        const chip =
          "ml-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-muted px-1 align-[1px] text-[10px] font-medium tabular-nums text-muted-foreground";
        return src ? (
          <Link key={i} href={src.url} title={src.title} aria-label={`Source ${n}: ${src.title}`} className={cn(chip, "hover:bg-brand/15 hover:text-foreground")}>
            {n}
          </Link>
        ) : (
          <span key={i} className={chip}>
            {n}
          </span>
        );
      })}
    </>
  );
}

// Plain-text answer with "- " bullets and cited sources. No HTML is ever injected.
function AnswerText({ text, sources, streaming }: { text: string; sources?: CitedSource[]; streaming: boolean }) {
  // While streaming, hide a marker that's only partly arrived ("[T").
  const shown = streaming ? text.replace(/\[[A-Z]{0,2}\d{0,3}$/, "") : text;
  const known = sources ? new Map(sources.map((s) => [s.id, s])) : null;
  const numbers = new Map<string, number>();
  for (const m of shown.matchAll(SOURCE_MARKER)) {
    if (known && !known.has(m[1])) continue;
    if (!numbers.has(m[1])) numbers.set(m[1], numbers.size + 1);
  }
  const citing: Citing = { numbers, sources: streaming ? null : known ?? new Map() };
  const lines = shown.split("\n").map((l) => l.trim()).filter(Boolean);
  return (
    <div className="space-y-2 text-[13.5px] leading-relaxed text-foreground/90">
      {lines.map((l, i) =>
        l.startsWith("- ") ? (
          <div key={i} className="flex gap-2.5 pl-0.5">
            <span aria-hidden className="mt-[0.62em] h-1 w-1 shrink-0 rounded-full bg-brand" />
            <span>
              <CitedText text={l.slice(2)} citing={citing} />
            </span>
          </div>
        ) : (
          <p key={i}>
            <CitedText text={l} citing={citing} />
          </p>
        ),
      )}
    </div>
  );
}

// "Sources · 3" under a finished answer; opens into the dashboard pages the
// answer cited, numbered like its markers.
function SourcesList({ sources }: { sources: CitedSource[] }) {
  const [open, setOpen] = useState(false);
  if (sources.length === 0) return null;
  return (
    <div className="mt-2">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="-ml-1.5 inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[11.5px] text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <span className="flex -space-x-1">
          {sources.slice(0, 3).map((s) => {
            const Icon = SOURCE_ICON[s.kind] ?? LayoutDashboard;
            return (
              <span key={s.id} className="grid h-4 w-4 place-items-center rounded-full border bg-background">
                <Icon aria-hidden className="h-2.5 w-2.5" />
              </span>
            );
          })}
        </span>
        Sources · {sources.length}
        <ChevronDown aria-hidden className={cn("h-3 w-3 transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <ol className="mt-1 space-y-0.5">
          {sources.map((s, i) => {
            const Icon = SOURCE_ICON[s.kind] ?? LayoutDashboard;
            return (
              <li key={s.id}>
                <Link href={s.url} className="flex items-center gap-2 rounded-md px-1.5 py-1 text-[12px] hover:bg-muted">
                  <span className="w-3 text-right text-[10px] tabular-nums text-muted-foreground">{i + 1}</span>
                  <Icon aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{s.title}</span>
                  <span className="ml-auto shrink-0 text-[10.5px] text-muted-foreground">EverConvert dashboard</span>
                </Link>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

// Under each answer: did its dollar figures come from the data?
function FactCheckLine({ check }: { check: NonNullable<Reply["check"]> }) {
  if (check.checked === 0) return null;
  if (check.unmatched.length === 0) {
    return (
      <p className="mt-2 flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
        <Check aria-hidden className="h-3.5 w-3.5 text-brand" />
        {check.checked === 1 ? "The dollar figure matches" : `All ${check.checked} dollar figures match`} the dashboard data
      </p>
    );
  }
  return (
    <p className="mt-2 text-[11.5px] text-amber-700 dark:text-amber-400">
      {check.unmatched.length} of {check.checked} dollar figures aren&apos;t in the data — totals it worked out itself, or
      wrong: {check.unmatched.join(", ")}. Double-check before using them.
    </p>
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
  const [phase, setPhase] = useState<Phase>("closed");
  const open = phase !== "closed";
  const [view, setView] = useState<"chat" | "history">("chat");
  const [messages, setMessages] = useState<Msg[]>([]);
  const [threads, setThreads] = useState<ThreadSummary[] | null>(null);
  const [threadsError, setThreadsError] = useState<string | null>(null);
  const [threadId, setThreadId] = useState<string>("");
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

  // Chats are saved to the signed-in user's account (/api/ads/assistant/threads).
  const saveThreadRemote = useCallback((id: string, msgs: Msg[]) => {
    if (!id || msgs.length === 0) return;
    void fetch(`/api/ads/assistant/threads/${id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: msgs }),
    }).catch(() => {
      // A failed save only costs history; the chat itself keeps working.
    });
  }, []);

  // After a refresh: reopen the panel and the chat that was showing. Also
  // moves chats saved by the first, browser-only version into the account
  // (once), then clears that browser copy.
  useEffect(() => {
    let saved: { open?: boolean; threadId?: string } = {};
    try {
      saved = JSON.parse(readStorage("session", STATE_KEY) ?? "{}");
    } catch {
      saved = {};
    }
    const id = typeof saved.threadId === "string" ? saved.threadId : newId();
    setThreadId(id);
    if (saved.open) setPhase("open");
    if (typeof saved.threadId === "string") {
      void fetch(`/api/ads/assistant/threads/${saved.threadId}`)
        .then((r) => (r.ok ? (r.json() as Promise<{ messages: SavedMsg[] }>) : null))
        .then((t) => {
          if (t) setMessages((m) => (m.length === 0 ? (normalizeMessages(t.messages) as Msg[]) : m));
        })
        .catch(() => {});
    }
    const legacy = readStorage("local", HISTORY_KEY);
    if (legacy) {
      const old = parseHistory(legacy);
      void Promise.all(
        old.threads.map((t) =>
          fetch(`/api/ads/assistant/threads/${t.id}`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ messages: t.messages }),
          }).catch(() => null),
        ),
      ).then(() => writeStorage("local", HISTORY_KEY, null));
    }
  }, []);

  // Remember what's open in this tab (for a refresh).
  useEffect(() => {
    if (!threadId) return;
    writeStorage("session", STATE_KEY, JSON.stringify({ open: phase === "open", threadId }));
  }, [phase, threadId]);

  // Save the thread when a question is asked and when its answer settles —
  // not on every streamed character.
  const streaming = messages.some((m) => m.role === "assistant" && m.status === "streaming");
  useEffect(() => {
    saveThreadRemote(threadId, messages);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- save points only
  }, [threadId, messages.length, streaming]);

  const loadThreads = useCallback(async () => {
    setThreadsError(null);
    try {
      const r = await fetch("/api/ads/assistant/threads");
      const json = (await r.json()) as { threads?: ThreadSummary[]; error?: string };
      if (!r.ok) throw new Error(json.error ?? `Couldn't load past chats (${r.status})`);
      setThreads(json.threads ?? []);
    } catch (e) {
      setThreadsError(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => {
    if (view === "history") void loadThreads();
  }, [view, loadThreads]);

  function openPanel() {
    setPhase("open");
  }
  function closePanel() {
    setPhase("closing");
  }
  // Stop an answer that's still arriving and save it as stopped, so the
  // saved chat never sits on "streaming".
  function stopCurrent() {
    if (!streaming) return;
    abortRef.current?.abort();
    saveThreadRemote(
      threadId,
      messages.map((m) =>
        m.role === "assistant" && m.status === "streaming"
          ? { ...m, status: "error" as const, error: "Stopped — you switched chats before the answer finished." }
          : m,
      ),
    );
  }
  function newChat() {
    stopCurrent();
    setMessages([]);
    setThreadId(newId());
    setView("chat");
    inputRef.current?.focus();
  }
  async function openThread(id: string) {
    stopCurrent();
    try {
      const r = await fetch(`/api/ads/assistant/threads/${id}`);
      if (!r.ok) throw new Error(`Couldn't open that chat (${r.status})`);
      const t = (await r.json()) as { messages: SavedMsg[] };
      setThreadId(id);
      setMessages(normalizeMessages(t.messages) as Msg[]);
      setView("chat");
    } catch (e) {
      setThreadsError(e instanceof Error ? e.message : String(e));
    }
  }
  async function removeThread(id: string) {
    setThreads((list) => list?.filter((t) => t.id !== id) ?? list);
    await fetch(`/api/ads/assistant/threads/${id}`, { method: "DELETE" }).catch(() => null);
    if (id === threadId) {
      setMessages([]);
      setThreadId(newId());
    }
  }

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
    let check: Reply["check"] | undefined;
    let sources: CitedSource[] | undefined;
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
              ? { text: received, status: "complete", ...(check ? { check } : {}), ...(sources ? { sources } : {}) }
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
      let raw = "";
      let activity: string | null = null;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        raw += decoder.decode(value, { stream: true });
        const cut = raw.indexOf(STREAM_ERROR_MARK);
        const parts = splitStream(cut === -1 ? raw : raw.slice(0, cut));
        received = parts.text;
        if (parts.meta) {
          check = parts.meta.check;
          sources = parts.meta.sources;
        }
        if (parts.status && parts.status !== activity) {
          activity = parts.status;
          patchReply({ activity });
        }
        if (cut !== -1) {
          const reason = raw.slice(cut + STREAM_ERROR_MARK.length);
          streamError = received ? `The answer was cut off: ${reason}` : reason;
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
        onClick={openPanel}
        className="assistant-launcher-in fixed bottom-5 right-5 z-40 inline-flex items-center gap-2 rounded-full bg-brand px-4 py-3 text-sm font-medium text-brand-foreground shadow-lg ring-1 ring-black/5 transition hover:brightness-105"
      >
        <MessageCircle className="h-4 w-4" />
        Ask about the accounts
      </button>
    );
  }

  return (
    <div
      role="dialog"
      aria-label="Google Ads assistant"
      onAnimationEnd={(e) => {
        if (e.target === e.currentTarget && phase === "closing") setPhase("closed");
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") closePanel();
      }}
      className={cn(
        "fixed bottom-5 right-5 z-40 flex h-[min(40rem,calc(100vh-2.5rem))] w-[min(28rem,calc(100vw-2.5rem))] flex-col overflow-hidden rounded-2xl border bg-background shadow-2xl",
        phase === "closing" ? "assistant-panel-out" : "assistant-panel-in",
      )}
    >
      <div className="flex items-center justify-between border-b px-4 py-3">
        <div className="flex items-center gap-2.5">
          <BrandMark className="h-3.5" />
          <span className="h-3.5 w-px bg-border" aria-hidden />
          <span className="text-sm font-medium">Ads assistant</span>
        </div>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => setView((v) => (v === "history" ? "chat" : "history"))}
            aria-label="Past chats"
            aria-pressed={view === "history"}
            title="Past chats"
            className={cn(
              "rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground",
              view === "history" && "bg-muted text-foreground",
            )}
          >
            <HistoryIcon className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={newChat}
            aria-label="New chat"
            title="New chat"
            className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <SquarePen className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={closePanel}
            aria-label="Close"
            title="Close"
            className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {view === "history" && (
        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          <div className="px-2 pb-2 pt-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            Your past chats
          </div>
          {threadsError && <p className="px-2 text-sm text-red-700 dark:text-red-400">{threadsError}</p>}
          {threads === null && !threadsError && (
            <div className="px-2 text-sm">
              <ThinkingShimmer>Loading your chats…</ThinkingShimmer>
            </div>
          )}
          {threads?.length === 0 && <p className="px-2 text-sm text-muted-foreground">No saved chats yet.</p>}
          <ul className="space-y-0.5">
            {(threads ?? []).map((t) => (
              <li key={t.id} className="group flex items-center gap-1 rounded-lg hover:bg-muted/60">
                <button
                  type="button"
                  onClick={() => void openThread(t.id)}
                  className={cn("min-w-0 flex-1 px-2 py-2 text-left", t.id === threadId && "font-medium")}
                >
                  <div className="truncate text-[13px]">{t.title}</div>
                  <div className="text-[11px] text-muted-foreground">
                    {relativeTime(Date.parse(t.updatedAt), Date.now())} · {t.questions} question
                    {t.questions === 1 ? "" : "s"}
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => void removeThread(t.id)}
                  aria-label={`Delete “${t.title}”`}
                  className="mr-1 rounded-md p-1.5 text-muted-foreground opacity-0 transition hover:bg-background hover:text-red-700 focus:opacity-100 group-hover:opacity-100 dark:hover:text-red-400"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className={cn("relative min-h-0 flex-1", view === "history" && "hidden")}>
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
                        <ThinkingShimmer>{a.activity ?? "Thinking…"}</ThinkingShimmer>
                      </div>
                    ) : (
                      a.text && <AnswerText text={a.text} sources={a.sources} streaming={a.status === "streaming"} />
                    )}
                    {a.status === "complete" && a.sources && <SourcesList sources={a.sources} />}
                    {a.status === "complete" && a.check && <FactCheckLine check={a.check} />}
                    {a.status === "error" && (
                      <p className="mt-2 text-[13px] text-red-700 dark:text-red-400">{a.error}</p>
                    )}
                    {a.status !== "streaming" && !(a.status === "complete" && isQuickReply(a.text)) && (
                      <div className="answer-actions-in -ml-1.5 mt-2 flex items-center gap-0.5">
                        {a.status === "complete" && (
                          <ActionButton onClick={() => void copy(stripSourceMarkers(a.text), t.index)} label="Copy answer">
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
        className={cn("p-3 pt-2", view === "history" && "hidden")}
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
