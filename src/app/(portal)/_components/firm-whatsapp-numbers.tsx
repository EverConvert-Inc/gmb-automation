"use client";

import { useState } from "react";
import { Check, Copy, MessageCircle, Share2 } from "lucide-react";
import type { FirmNumber } from "@/lib/portal/whatsapp";
import { cn } from "@/lib/utils";
import { portalButton } from "./ui";

// The firm's own WhatsApp number(s), shown as a leads-style tile so they can
// copy it or share a "message us" link — "if ever needed for themselves".
export function FirmWhatsappNumbers({ numbers }: { numbers: FirmNumber[] }) {
  if (numbers.length === 0) return null;
  return (
    <div className={cn("grid gap-3 sm:gap-4", numbers.length > 1 && "sm:grid-cols-2")}>
      {numbers.map((n, i) => (
        <NumberCard key={`${n.display}-${i}`} number={n} />
      ))}
    </div>
  );
}

function NumberCard({ number }: { number: FirmNumber }) {
  const [copied, setCopied] = useState<"number" | "link" | null>(null);
  const shareLink = number.e164 ? `https://wa.me/${number.e164}` : null;

  function flash(which: "number" | "link") {
    setCopied(which);
    setTimeout(() => setCopied((c) => (c === which ? null : c)), 1600);
  }

  async function copyNumber() {
    try {
      await navigator.clipboard.writeText(number.display);
      flash("number");
    } catch {
      /* clipboard blocked — nothing to do */
    }
  }

  async function share() {
    if (!shareLink) return;
    // Prefer the native share sheet (phones); fall back to copying the link.
    if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
      try {
        await navigator.share({ title: "Message us on WhatsApp", url: shareLink });
        return;
      } catch {
        return; // the person dismissed the sheet
      }
    }
    try {
      await navigator.clipboard.writeText(shareLink);
      flash("link");
    } catch {
      /* clipboard blocked */
    }
  }

  return (
    <div className="rounded-xl border bg-card px-4 py-3 shadow-sm sm:px-5 sm:py-4">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground sm:text-sm">
            <MessageCircle aria-hidden className="h-4 w-4 text-[var(--portal-green-text)]" />
            Your WhatsApp number
          </p>
          <p className="mt-1 truncate font-display text-xl font-bold tabular-nums text-foreground sm:text-2xl">
            {number.display}
          </p>
        </div>
        <div className="flex flex-shrink-0 items-center gap-2">
          <button type="button" onClick={copyNumber} className={portalButton("secondary", "sm")}>
            {copied === "number" ? <Check aria-hidden className="h-4 w-4" /> : <Copy aria-hidden className="h-4 w-4" />}
            {copied === "number" ? "Copied" : "Copy"}
          </button>
          {shareLink && (
            <button type="button" onClick={share} className={portalButton("secondary", "sm")}>
              {copied === "link" ? <Check aria-hidden className="h-4 w-4" /> : <Share2 aria-hidden className="h-4 w-4" />}
              {copied === "link" ? "Copied" : "Share"}
            </button>
          )}
        </div>
      </div>
      {shareLink && (
        <p className="mt-2 text-xs text-muted-foreground">
          Share link: <span className="font-mono text-foreground">wa.me/{number.e164}</span>
        </p>
      )}
    </div>
  );
}
