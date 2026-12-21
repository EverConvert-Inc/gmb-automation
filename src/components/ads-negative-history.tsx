"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { History, Undo2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { SectionCard } from "@/components/ui/section-card";
import { ThinkingShimmer } from "@/components/ui/thinking-shimmer";
import type { NegativeBatch, UndoResult } from "@/lib/google-ads-negatives";

// Every batch of negative keywords added from this page, newest first, with
// undo: one negative or the whole batch. Undo removes only what the app
// itself added — it can't touch a negative someone made in Google Ads.

type Item = NegativeBatch["items"][number];
type Pending = { batchId: string; resourceNames: string[] | null; label: string };
type Outcome = { batchId: string; result: UndoResult };

function when(iso: string): string {
  return new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

const line = (x: { text: string; matchType: string; where: string }) => `${x.text} (${x.matchType.toLowerCase()}) → ${x.where}`;

export function NegativeHistory({ clientId, batches }: { clientId: string; batches: NegativeBatch[] }) {
  const router = useRouter();
  const [open, setOpen] = useState<string | null>(batches[0]?.id ?? null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  if (batches.length === 0) return null;

  const undo = async (p: Pending) => {
    setBusy(true);
    setOutcome(null);
    let result: UndoResult;
    try {
      const res = await fetch(`/api/ads/${clientId}/negatives`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "undo", sendId: p.batchId, ...(p.resourceNames ? { resourceNames: p.resourceNames } : {}) }),
      });
      const json = await res.json().catch(() => null);
      result = (json?.undo as UndoResult | undefined) ?? { ok: false, error: json?.error ?? "No answer from the server — check Google Ads before trying again.", unknown: !json };
    } catch (e) {
      result = { ok: false, unknown: true, error: e instanceof Error ? e.message : "No answer — check Google Ads before trying again." };
    }
    setOutcome({ batchId: p.batchId, result });
    setPending(null);
    setBusy(false);
    router.refresh();
  };

  return (
    <SectionCard icon={<History className="h-4 w-4" />} title="Negatives added from here" eyebrow="Undo any of them">
      <p className="mb-3 text-xs text-muted-foreground">
        The last 20 batches added to this account from the app. Undo removes that negative keyword in Google Ads, so the search can match
        again. It only ever removes negatives the app added — ones made in Google Ads are never touched.
      </p>
      <div className="divide-y rounded-md border">
        {batches.map((b) => {
          const left = b.items.filter((i) => !i.undoneAt && i.resourceName);
          const isOpen = open === b.id;
          const mine = outcome?.batchId === b.id ? outcome.result : null;
          return (
            <div key={b.id} className="p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button type="button" className="text-left text-sm" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : b.id)}>
                  <span className="font-medium">
                    {b.items.length} negative keyword{b.items.length === 1 ? "" : "s"}
                  </span>
                  <span className="text-muted-foreground">
                    {" "}
                    · {when(b.createdAt)}
                    {b.createdBy ? ` · ${b.createdBy}` : ""}
                  </span>
                  {left.length < b.items.length && (
                    <Badge variant="slate" size="sm" className="ml-2">
                      {left.length === 0 ? "all undone" : `${b.items.length - left.length} undone`}
                    </Badge>
                  )}
                </button>
                {left.length > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      setOpen(b.id);
                      setPending({ batchId: b.id, resourceNames: null, label: left.length === 1 ? "this negative keyword" : `all ${left.length} still in place` });
                    }}
                  >
                    <Undo2 className="mr-1.5 h-3.5 w-3.5" />
                    Undo {left.length === 1 ? "" : `all ${left.length}`}
                  </Button>
                )}
              </div>

              {pending?.batchId === b.id && (
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-100">
                  <span>Remove {pending.label} from Google Ads? Those searches can show your ads again.</span>
                  <span className="flex items-center gap-2">
                    {busy && <ThinkingShimmer>Removing in Google Ads…</ThinkingShimmer>}
                    <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setPending(null)}>
                      Keep them
                    </Button>
                    <Button type="button" size="sm" disabled={busy} onClick={() => void undo(pending)}>
                      Yes, remove
                    </Button>
                  </span>
                </div>
              )}

              {mine && (
                <div className="mt-3 space-y-2">
                  {!mine.ok ? (
                    <Banner tone="error" title={mine.unknown ? "Not confirmed — check Google Ads" : "Nothing was removed"}>
                      {mine.error}
                    </Banner>
                  ) : (
                    <>
                      {mine.removed.length > 0 && (
                        <Banner tone="success" title={`Removed ${mine.removed.length} negative keyword${mine.removed.length === 1 ? "" : "s"} in Google Ads`}>
                          Those searches can match again.
                        </Banner>
                      )}
                      {mine.alreadyGone.length > 0 && (
                        <Banner tone="info" title={`${mine.alreadyGone.length} had already been removed in Google Ads`}>
                          Marked as undone here.
                        </Banner>
                      )}
                      {mine.kept.length > 0 && (
                        <Banner tone="warning" title={`${mine.kept.length} left in place`}>
                          <ul className="mt-1 space-y-0.5 text-xs">
                            {mine.kept.map((k, i) => (
                              <li key={i}>
                                {line(k)}: {k.message}
                              </li>
                            ))}
                          </ul>
                        </Banner>
                      )}
                    </>
                  )}
                </div>
              )}

              {isOpen && (
                <ul className="mt-3 space-y-1 text-xs">
                  {b.items.map((i: Item, n) => (
                    <li key={i.resourceName ?? n} className="flex flex-wrap items-center justify-between gap-2">
                      <span className={i.undoneAt ? "text-muted-foreground line-through" : undefined}>{line(i)}</span>
                      {i.undoneAt ? (
                        <span className="text-muted-foreground">undone {when(i.undoneAt)}</span>
                      ) : i.resourceName ? (
                        <button
                          type="button"
                          disabled={busy}
                          className="font-medium underline disabled:opacity-50"
                          onClick={() => setPending({ batchId: b.id, resourceNames: [i.resourceName!], label: `“${i.text}” (${i.where})` })}
                        >
                          Undo
                        </button>
                      ) : (
                        <span className="text-muted-foreground" title="Google's answer didn't name it, so it has to be removed in Google Ads">
                          remove in Google Ads
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
    </SectionCard>
  );
}
