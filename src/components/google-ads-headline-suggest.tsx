"use client";

import { useState } from "react";
import { Check, Copy, RotateCcw, Sparkles } from "lucide-react";
import { ThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { fetchJson } from "@/lib/fetch-json";
import { HEADLINE_MAX } from "@/lib/ads-headlines";
import { relativeTime } from "@/lib/ads-assistant-history";
import type { HeadlineRound } from "@/lib/queries-ads-headline-suggestions";
import { cn } from "@/lib/utils";

const btn =
  "inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors hover:bg-muted/50 disabled:opacity-50";

// Headline ideas for one account's best live search ad. Drafts come from
// Gemini, re-checked server-side (length, bar-rule claims, repeats of the ad's
// headlines and of earlier rounds). Each round is saved for the account, so
// the latest shows after a refresh, for the whole team; "Regenerate" asks for
// new angles. Copy-only: nothing is sent to Google Ads.
export function GoogleAdsHeadlineSuggest({
  clientId,
  initial,
}: {
  clientId: string;
  initial?: (HeadlineRound & { rounds: number }) | null;
}) {
  const [round, setRound] = useState<HeadlineRound | null>(initial ?? null);
  const [rounds, setRounds] = useState(initial?.rounds ?? 0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  async function generate() {
    setLoading(true);
    setError(null);
    try {
      const json = await fetchJson<{ round: HeadlineRound }>("/api/ads/headlines", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ clientId }),
      });
      setRound(json.round);
      setRounds((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(text);
      setTimeout(() => setCopied((c) => (c === text ? null : c)), 1500);
    } catch {
      // Clipboard blocked: the text is on screen to select by hand.
    }
  }

  if (!round) {
    return (
      <div className="flex items-center justify-end gap-3">
        {error && <span className="text-xs text-red-700 dark:text-red-400">{error}</span>}
        {loading ? (
          <span className="text-xs">
            <ThinkingShimmer>Writing headlines…</ThinkingShimmer>
          </span>
        ) : (
          <button type="button" onClick={() => void generate()} className={btn}>
            <Sparkles className="h-3.5 w-3.5" />
            {error ? "Try again" : "Suggest headlines for the best ad"}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-2 rounded-lg border bg-muted/20 p-3 text-sm">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 text-xs text-muted-foreground">
          Headline ideas for the best live ad — {round.ad.campaignName} · {round.ad.adGroupName} (
          {Math.round(round.ad.conversions * 10) / 10} conversions in 30 days, {round.ad.headlines.length} headlines today)
          <span className="ml-1 whitespace-nowrap">
            · {relativeTime(Date.parse(round.createdAt), Date.now()).toLowerCase()}
            {rounds > 1 && ` · round ${rounds}`}
          </span>
        </div>
        {loading ? (
          <span className="shrink-0 text-xs">
            <ThinkingShimmer>Writing new headlines…</ThinkingShimmer>
          </span>
        ) : (
          <button
            type="button"
            onClick={() => void generate()}
            className={cn(btn, "shrink-0")}
            title="New headlines, different from earlier rounds"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Regenerate
          </button>
        )}
      </div>
      {error && <div className="text-xs text-red-700 dark:text-red-400">{error}</div>}
      {round.suggestions.length === 0 ? (
        <div className="text-xs text-muted-foreground">No draft passed the checks this time — try Regenerate.</div>
      ) : (
        <ul className={cn("space-y-1.5 transition-opacity", loading && "opacity-50")}>
          {round.suggestions.map((h) => (
            <li key={h.text} className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <span className="font-medium">{h.text}</span>
                <span className="ml-2 text-[10px] tabular-nums text-muted-foreground">
                  {h.text.length}/{HEADLINE_MAX}
                </span>
                {h.why && <div className="text-xs text-muted-foreground">{h.why}</div>}
              </div>
              <button
                type="button"
                onClick={() => void copy(h.text)}
                className="rounded-md border p-1.5 text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                aria-label={`Copy “${h.text}”`}
              >
                {copied === h.text ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              </button>
            </li>
          ))}
        </ul>
      )}
      {round.rejected.length > 0 && (
        <div className="text-[11px] text-muted-foreground">
          Dropped {round.rejected.length}: {round.rejected.map((r) => `“${r.text}” (${r.reason})`).join(" · ")}
        </div>
      )}
      <div className="text-[11px] text-muted-foreground">Copy what you like; nothing is changed in Google Ads.</div>
    </div>
  );
}
