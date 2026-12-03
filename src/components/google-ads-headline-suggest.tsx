"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { fetchJson } from "@/lib/fetch-json";
import { HEADLINE_MAX, type HeadlineSuggestion, type RejectedHeadline } from "@/lib/ads-headlines";
import type { BestSearchAd } from "@/lib/queries-ads-dashboard";

type State =
  | { state: "idle" }
  | { state: "loading" }
  | { state: "error"; error: string }
  | { state: "done"; ad: BestSearchAd; suggestions: HeadlineSuggestion[]; rejected: RejectedHeadline[] };

const btn = "rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted/50 disabled:opacity-50";

// "Suggest headlines" for one account's best live search ad. Drafts come
// from Gemini and are re-checked server-side (length, bar-rule claims,
// repeats). Copy-only: nothing is sent to Google Ads.
export function GoogleAdsHeadlineSuggest({ clientId }: { clientId: string }) {
  const [s, setS] = useState<State>({ state: "idle" });
  const [copied, setCopied] = useState<string | null>(null);

  async function load() {
    setS({ state: "loading" });
    try {
      const json = await fetchJson<{ ad: BestSearchAd; suggestions: HeadlineSuggestion[]; rejected: RejectedHeadline[] }>(
        "/api/ads/headlines",
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientId }) },
      );
      setS({ state: "done", ...json });
    } catch (e) {
      setS({ state: "error", error: e instanceof Error ? e.message : String(e) });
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

  if (s.state === "idle" || s.state === "loading") {
    return (
      <button type="button" onClick={() => void load()} disabled={s.state === "loading"} className={btn}>
        {s.state === "loading" ? "Writing headlines…" : "Suggest headlines for the best ad"}
      </button>
    );
  }
  if (s.state === "error") {
    return (
      <div className="text-xs">
        <span className="text-red-700 dark:text-red-400">{s.error}</span>{" "}
        <button type="button" onClick={() => void load()} className="underline">
          Try again
        </button>
      </div>
    );
  }
  return (
    <div className="space-y-2 rounded-md border bg-muted/20 p-3 text-sm">
      <div className="text-xs text-muted-foreground">
        For the best live ad — {s.ad.campaignName} · {s.ad.adGroupName} ({Math.round(s.ad.conversions * 10) / 10}{" "}
        conversions in 30 days, {s.ad.headlines.length} headlines today). Copy what you like; nothing is changed in Google
        Ads.
      </div>
      {s.suggestions.length === 0 ? (
        <div className="text-xs text-muted-foreground">No draft passed the checks this time.</div>
      ) : (
        <ul className="space-y-1.5">
          {s.suggestions.map((h) => (
            <li key={h.text} className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <span className="font-medium">{h.text}</span>
                <span className="ml-2 text-[10px] tabular-nums text-muted-foreground">
                  {h.text.length}/{HEADLINE_MAX}
                </span>
                {h.why && <div className="text-xs text-muted-foreground">{h.why}</div>}
              </div>
              <button type="button" onClick={() => void copy(h.text)} className={btn} aria-label={`Copy “${h.text}”`}>
                {copied === h.text ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              </button>
            </li>
          ))}
        </ul>
      )}
      {s.rejected.length > 0 && (
        <div className="text-[11px] text-muted-foreground">
          Dropped {s.rejected.length}: {s.rejected.map((r) => `“${r.text}” (${r.reason})`).join(" · ")}
        </div>
      )}
    </div>
  );
}
