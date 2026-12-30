"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { AlertCircle, ArrowLeft, Check, CheckCheck, Clock, Megaphone, Send, User, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  easternDayKey,
  fmtDateTime,
  fmtDayLabel,
  fmtListTime,
  INBOX_TZ,
  type ConversationItem,
  type ThreadData,
  type ThreadMessage,
} from "@/lib/whatsapp-display";
import { portalSelected } from "./ui";

const POLL_MS = 10_000;

// The Cloud API never exposes a customer's profile photo, so every contact
// gets the same neutral placeholder (no colour, no initials).
function Avatar({ size = "md" }: { size?: "md" | "lg" }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex flex-shrink-0 items-center justify-center overflow-hidden rounded-full bg-muted text-muted-foreground",
        size === "lg" ? "h-10 w-10" : "h-9 w-9",
      )}
    >
      <User className={size === "lg" ? "h-5 w-5" : "h-4 w-4"} />
    </span>
  );
}

// ---------------------------------------------------------------------------
// Portal inbox: the firm's conversation list + the open thread. Read + reply,
// white-labelled — a reply goes out on the firm's own number and the thread
// never shows who at EverConvert replied. No delete, no cross-number filter:
// a client sees only their own firm's chats.
// ---------------------------------------------------------------------------

export function PortalWhatsappInbox({
  conversations,
  initialThread,
  nowIso,
}: {
  conversations: ConversationItem[];
  initialThread: ThreadData | null;
  nowIso: string;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const selectedId = searchParams.get("c");

  const cache = useRef(new Map<string, ThreadData>(initialThread ? [[initialThread.id, initialThread]] : []));
  const inFlight = useRef(new Set<string>());
  const [, setVersion] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadThread = useCallback(async (id: string, markRead = false) => {
    if (inFlight.current.has(id)) return;
    inFlight.current.add(id);
    try {
      // read=1 only on a genuine open / while the thread is open — never on the
      // hover prefetch below, so hovering a chat doesn't clear its unread badge.
      const res = await fetch(`/api/portal/whatsapp/conversations/${id}${markRead ? "?read=1" : ""}`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { thread: ThreadData };
      cache.current.set(id, body.thread);
      setVersion((v) => v + 1);
    } catch (err) {
      if (!cache.current.has(id)) setLoadError((err as Error).message);
    } finally {
      inFlight.current.delete(id);
    }
  }, []);

  const href = (convId: string | null) => (convId ? `/portal/whatsapp?c=${convId}` : "/portal/whatsapp");

  function open(id: string | null) {
    setLoadError(null);
    window.history.pushState(null, "", href(id));
  }

  // Fetch (or refresh) whatever is selected, including after back/forward. An
  // open thread marks itself read, then we refresh the list so its unread badge
  // clears right away instead of waiting for the next poll.
  useEffect(() => {
    if (selectedId) loadThread(selectedId, true).then(() => router.refresh());
  }, [selectedId, loadThread, router]);

  // Poll while the tab is visible: the list via a server re-render, the open
  // thread via its API (read=1, so new messages arriving while you watch stay read).
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState !== "visible") return;
      router.refresh();
      if (selectedId) loadThread(selectedId, true);
    };
    const id = setInterval(tick, POLL_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [router, selectedId, loadThread]);

  const thread = selectedId ? (cache.current.get(selectedId) ?? null) : null;
  const now = new Date(nowIso);

  // The phone line is only worth showing when the firm has more than one.
  const showNumber = new Set(conversations.map((c) => c.numberName)).size > 1;

  return (
    <div className="grid h-[calc(100dvh-15rem)] min-h-[30rem] overflow-hidden rounded-xl border bg-card shadow-sm md:grid-cols-[20rem_1fr]">
      {/* Conversation list */}
      <aside className={cn("flex min-h-0 flex-col border-r", selectedId && "hidden md:flex")}>
        <ul className="flex-1 overflow-y-auto">
          {conversations.length === 0 && (
            <li className="p-4 text-sm text-muted-foreground">No conversations yet.</li>
          )}
          {conversations.map((conv) => {
            const active = conv.id === selectedId;
            // An open conversation is being read, so never badge the one you're in.
            const unread = active ? 0 : conv.unreadCount;
            return (
              <li key={conv.id}>
                <a
                  href={href(conv.id)}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                    e.preventDefault();
                    open(conv.id);
                  }}
                  onMouseEnter={() => !cache.current.has(conv.id) && loadThread(conv.id)}
                  onFocus={() => !cache.current.has(conv.id) && loadThread(conv.id)}
                  className={cn(
                    "relative flex gap-3 border-b border-border/60 px-4 py-3 text-sm transition-colors",
                    active ? portalSelected : "hover:bg-muted/50",
                  )}
                >
                  <Avatar />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className={cn("truncate", unread > 0 ? "font-semibold" : "font-medium")}>
                        {conv.name}
                      </span>
                      <span
                        className={cn(
                          "flex-shrink-0 text-[11px]",
                          unread > 0 ? "font-semibold text-[var(--portal-green-text)]" : "text-muted-foreground",
                        )}
                      >
                        {fmtListTime(conv.lastMessageAt, now)}
                      </span>
                    </div>
                    <div className="mt-0.5 flex items-center gap-2">
                      <div
                        className={cn(
                          "min-w-0 flex-1 truncate text-xs",
                          unread > 0 ? "font-medium text-foreground" : "text-muted-foreground",
                        )}
                      >
                        {conv.preview}
                      </div>
                      {unread > 0 && (
                        <span
                          className="flex h-5 min-w-[1.25rem] flex-shrink-0 items-center justify-center rounded-full bg-[var(--portal-green-solid)] px-1.5 text-[11px] font-semibold text-white"
                          aria-label={`${unread} new message${unread === 1 ? "" : "s"}`}
                        >
                          {unread > 99 ? "99+" : unread}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                      {showNumber && <span className="truncate">{conv.numberName}</span>}
                      {conv.isAd && (
                        <span className="flex-shrink-0 rounded bg-[var(--portal-green-soft)] px-1 font-medium text-[var(--portal-green-text)]">
                          Ad
                        </span>
                      )}
                    </div>
                  </div>
                </a>
              </li>
            );
          })}
        </ul>
      </aside>

      {/* Thread */}
      <section className={cn("flex min-h-0 flex-col", !selectedId && "hidden md:flex")}>
        {!selectedId ? (
          <div className="m-auto p-6 text-sm text-muted-foreground">Pick a conversation.</div>
        ) : !thread ? (
          <div className="m-auto p-6 text-sm text-muted-foreground">
            {loadError ? `Couldn't load this conversation: ${loadError}` : "Loading…"}
          </div>
        ) : (
          <>
            <header className="flex items-center justify-between gap-3 border-b px-4 py-3">
              <div className="flex min-w-0 items-center gap-3">
                <button
                  type="button"
                  onClick={() => open(null)}
                  aria-label="Back to conversations"
                  className="-ml-1 rounded-md p-1 text-muted-foreground hover:text-foreground md:hidden"
                >
                  <ArrowLeft className="h-4 w-4" />
                </button>
                <Avatar size="lg" />
                <div className="min-w-0">
                  <div className="truncate font-semibold">{thread.name}</div>
                  <div className="truncate text-xs text-muted-foreground">{thread.subtitle}</div>
                </div>
              </div>
              {thread.windowClosesAt && new Date(thread.windowClosesAt) > now && (
                <span className="flex flex-shrink-0 items-center gap-1.5 rounded-full bg-[var(--portal-green-soft)] px-2.5 py-1 text-xs font-medium text-[var(--portal-green-text)]">
                  <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-[var(--portal-green-solid)]" />
                  Can reply until {fmtDateTime(thread.windowClosesAt)}
                </span>
              )}
            </header>
            <PortalThread
              conversationId={thread.id}
              messages={thread.messages}
              startedAt={thread.startedAt}
              nowIso={nowIso}
              disabledReason={thread.disabledReason}
              onSent={() => {
                loadThread(thread.id);
                router.refresh();
              }}
            />
          </>
        )}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Thread messages + composer
// ---------------------------------------------------------------------------

type Pending = { key: string; body: string; sentAt: string; serverId: string | null };

function fmtTime(iso: string, nowIso: string): string {
  const d = new Date(iso);
  const sameDay =
    d.toLocaleDateString("en-US", { timeZone: INBOX_TZ }) ===
    new Date(nowIso).toLocaleDateString("en-US", { timeZone: INBOX_TZ });
  return sameDay ? d.toLocaleString("en-US", { timeZone: INBOX_TZ, timeStyle: "short" }) : fmtDateTime(d);
}

function StatusIcon({ status }: { status: string }) {
  const cls = "h-3.5 w-3.5";
  switch (status) {
    case "read":
      return <CheckCheck className={cls} aria-label="Read" />;
    case "delivered":
      return <CheckCheck className={cn(cls, "opacity-70")} aria-label="Delivered" />;
    case "sent":
      return <Check className={cls} aria-label="Sent" />;
    case "failed":
      return <XCircle className={cn(cls, "text-destructive")} aria-label="Not delivered" />;
    default:
      return <Clock className={cls} aria-label="Sending" />;
  }
}

function MessageBody({ m }: { m: ThreadMessage }) {
  const src = m.mediaId ? `/api/portal/whatsapp/media/${encodeURIComponent(m.mediaId)}` : null;
  return (
    <>
      {src && m.type === "image" && (
        // eslint-disable-next-line @next/next/no-img-element -- authenticated proxy, not optimisable
        <img src={src} alt={m.body ?? "Photo"} className="mb-1 max-h-72 rounded-md" loading="lazy" />
      )}
      {src && m.type === "sticker" && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt="Sticker" className="h-28 w-28" loading="lazy" />
      )}
      {src && m.type === "audio" && <audio controls preload="none" src={src} className="max-w-full" />}
      {src && m.type === "video" && <video controls preload="none" src={src} className="mb-1 max-h-72 rounded-md" />}
      {src && m.type === "document" && (
        <a href={src} target="_blank" rel="noreferrer" className="mb-1 block underline">
          {m.mediaFilename ?? "Document"}
        </a>
      )}
      {m.body ? (
        <p className="whitespace-pre-wrap break-words">{m.body}</p>
      ) : (
        !src && <p className="italic opacity-70">[{m.type}]</p>
      )}
    </>
  );
}

// Inbound: white card. Outbound: solid portal green with white text. Both
// greens are portal tokens.
const BUBBLE_IN = "border bg-card";
const BUBBLE_OUT = "bg-[var(--portal-green-solid)] text-white";
const META_OUT = "text-white/70";

function Bubble({ m, nowIso, pending }: { m: ThreadMessage; nowIso: string; pending?: boolean }) {
  const out = m.direction === "out";
  return (
    <div className={cn("flex", out ? "justify-end" : "justify-start")}>
      <div
        className={cn(
          "max-w-[80%] rounded-2xl px-3.5 py-2 text-sm shadow-sm",
          out ? cn(BUBBLE_OUT, "rounded-br-md") : cn(BUBBLE_IN, "rounded-bl-md"),
          pending && "opacity-80",
        )}
      >
        {m.referral && (
          <div className="mb-1.5 flex items-center gap-1 text-[11px] opacity-75">
            <Megaphone className="h-3 w-3 flex-shrink-0" />
            <span className="truncate">
              From {m.referral.source_type === "ad" ? "ad" : (m.referral.source_type ?? "referral")}
              {m.referral.headline ? `: ${m.referral.headline}` : ""}
            </span>
          </div>
        )}
        <MessageBody m={m} />
        <div
          className={cn(
            "mt-0.5 flex items-center justify-end gap-1 text-[10px]",
            out ? META_OUT : "text-muted-foreground",
          )}
        >
          <span title={fmtDateTime(m.sentAt)}>{fmtTime(m.sentAt, nowIso)}</span>
          {out && <StatusIcon status={m.status} />}
        </div>
      </div>
    </div>
  );
}

function DateChip({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex justify-center py-1">
      <span className="rounded-full border bg-card px-3 py-0.5 text-[11px] text-muted-foreground">{children}</span>
    </div>
  );
}

function PortalThread({
  conversationId,
  messages,
  startedAt,
  nowIso,
  disabledReason,
  onSent,
}: {
  conversationId: string;
  messages: ThreadMessage[];
  startedAt: string;
  nowIso: string;
  disabledReason: string | null;
  onSent: () => void;
}) {
  const [text, setText] = useState("");
  const [pending, setPending] = useState<Pending[]>([]);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const serverIds = new Set(messages.map((m) => m.id));
  const visiblePending = pending.filter((p) => !p.serverId || !serverIds.has(p.serverId));

  const rows: Array<{ key: string; m: ThreadMessage; pending: boolean }> = [
    ...messages.map((m) => ({ key: m.id, m, pending: false })),
    ...visiblePending.map((p) => ({
      key: p.key,
      pending: true,
      m: {
        id: p.key,
        direction: "out" as const,
        type: "text",
        body: p.body,
        mediaId: null,
        mediaFilename: null,
        referral: null,
        status: p.serverId ? "sent" : "sending",
        errorMessage: null,
        sentByEmail: null,
        sentAt: p.sentAt,
      },
    })),
  ];

  const lastId = messages.at(-1)?.id;
  const pendingCount = visiblePending.length;
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [conversationId, lastId, pendingCount]);

  useEffect(() => {
    setPending([]);
    setError(null);
    setText("");
  }, [conversationId]);

  async function send() {
    const body = text.trim();
    if (!body) return;
    const key = `p${Date.now()}${Math.random()}`;
    setPending((prev) => [...prev, { key, body, sentAt: new Date().toISOString(), serverId: null }]);
    setText("");
    setError(null);
    inputRef.current?.focus();
    try {
      const res = await fetch("/api/portal/whatsapp/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId, body }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string; message?: { id?: string } };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setPending((prev) => prev.map((p) => (p.key === key ? { ...p, serverId: json.message?.id ?? key } : p)));
      onSent();
    } catch (err) {
      setPending((prev) => prev.filter((p) => p.key !== key));
      setText((cur) => cur || body);
      setError((err as Error).message);
    }
  }

  return (
    <>
      <div className="flex-1 space-y-1.5 overflow-y-auto bg-muted/20 px-4 py-4">
        <DateChip>
          Chat started{" "}
          {new Date(startedAt).toLocaleString("en-US", {
            timeZone: INBOX_TZ,
            weekday: "short",
            month: "short",
            day: "numeric",
            year: "numeric",
            hour: "numeric",
            minute: "2-digit",
          })}
        </DateChip>
        {rows.map((row, i) => {
          const day = easternDayKey(row.m.sentAt);
          const prevDay = i === 0 ? easternDayKey(startedAt) : easternDayKey(rows[i - 1].m.sentAt);
          return (
            <div key={row.key} className="space-y-1.5">
              {day !== prevDay && <DateChip>{fmtDayLabel(row.m.sentAt, new Date(nowIso))}</DateChip>}
              <Bubble m={row.m} nowIso={nowIso} pending={row.pending} />
            </div>
          );
        })}
        <div ref={endRef} aria-hidden />
      </div>

      {disabledReason ? (
        <div className="border-t bg-card px-4 py-3 text-xs text-muted-foreground">{disabledReason}</div>
      ) : (
        <div className="border-t bg-card p-3">
          {error && (
            <p className="mb-2 flex items-center gap-1 text-xs text-destructive">
              <AlertCircle className="h-3.5 w-3.5" /> Not sent: {error}
            </p>
          )}
          <div className="flex items-end gap-2">
            <textarea
              ref={inputRef}
              aria-label="Reply"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  send();
                }
              }}
              rows={1}
              maxLength={4096}
              placeholder="Message"
              className="max-h-40 min-h-[2.5rem] flex-1 resize-none rounded-2xl border bg-background px-4 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--portal-green-ring)]"
            />
            <button
              type="button"
              onClick={send}
              aria-label="Send"
              disabled={!text.trim()}
              className={cn(
                "flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--portal-green-ring)]",
                text.trim()
                  ? "bg-[var(--portal-green-solid)] text-white hover:bg-[var(--portal-green-solid-hover)]"
                  : "bg-muted text-muted-foreground",
              )}
            >
              <Send className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </>
  );
}
